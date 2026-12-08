import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useDatasetMetadata } from "@/composables/useDatasetMetadata";
import { useSavedAnalysis } from "@/composables/useSavedAnalysis";
import { useDatasetStore } from "@/stores/dataset";
import { useMetadataStore } from "@/stores/metadata";
import { useMessagesStore } from "@/stores/messages";
import { useAnalysisStore } from "@/stores/analysis";
import metadataFixture from "@/tests/fixtures/metadata-1.0.0.json";
import multipolygonRequest from "@/tests/fixtures/saved-analysis-multipolygon.json";
import type { Dataset } from "@/types/metadata";
import {
  defaultAnalysisForm,
  analysisFormFromRequest,
  analysisOptionsFromForm,
  TRANSFORM_OPTIONS,
  SMOOTHING_OPTIONS,
} from "@/utils/analysisOptions";
import { captureAnalysisExport } from "@/utils/analysisExport";
import { parseTimeseriesRequest } from "@/utils/savedAnalysis";
import { parseImportedStudyArea } from "@/utils/studyArea";
import { extractionGeometry } from "@/utils/extractionIdentity";
import {
  timeSeriesResponseFixture,
  provenanceFixture,
} from "@/tests/fixtures/page-fixtures";
import type { SavedAnalysisRequest } from "@/types/api";

const request = {
  dataset_id: "paleocar_v3",
  variable_id: "gdd_cotton_annual",
  selected_area: { type: "Point", coordinates: [-108, 37] },
  time_range: { gte: "1500", lte: "1600" },
  zonal_statistic: "median",
  transform: { type: "NoTransform" },
  requested_series_options: [
    { name: "Original", smoother: { type: "NoSmoother" } },
  ],
};

beforeEach(() => {
  setActivePinia(createPinia());
  localStorage.clear();
  vi.stubGlobal("alert", vi.fn());
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(metadataFixture))),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("saved analysis restoration", () => {
  it("verifies a saved release against the fresh catalog before restoring", async () => {
    const saved = { ...request, provenance: provenanceFixture };
    const restored = await useSavedAnalysis().restore(saved);
    expect(restored.provenance).toEqual(saved.provenance);
    expect(useDatasetStore().metadata?.release_id).toBe(
      saved.provenance.release_id,
    );
    expect(useAnalysisStore().requestData).not.toHaveProperty("provenance");
    expect(useMessagesStore().messages).toEqual([]);
  });

  it.each([
    { ...provenanceFixture, release_id: "earlier-release" },
    { ...provenanceFixture, declaration_digest: "0".repeat(64) },
  ])(
    "refuses a changed source before replacing any selection or requesting results",
    async (provenance) => {
      const dataset = useDatasetStore();
      const analysis = useAnalysisStore();
      dataset.setGeoJson({ type: "Point", coordinates: [1, 2] });
      const before = JSON.stringify([
        dataset.$state,
        analysis.$state,
        useMetadataStore().$state,
      ]);
      await expect(
        useSavedAnalysis().restore({ ...request, provenance }),
      ).rejects.toThrow("different dataset release");
      expect(
        JSON.stringify([
          dataset.$state,
          analysis.$state,
          useMetadataStore().$state,
        ]),
      ).toBe(before);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(vi.mocked(fetch).mock.calls[0]?.[0]).toMatch(/\/metadata$/);
    },
  );

  it("restores a legacy request and keeps its unverified-source warning across navigation", async () => {
    await useSavedAnalysis().restore(request);
    expect(useDatasetStore().metadata?.id).toBe(request.dataset_id);
    const messages = useMessagesStore();
    messages.clearOnNavigation();
    expect(messages.messages).toEqual([
      { type: "warning", message: expect.stringContaining("unverified") },
    ]);
  });

  it.each([
    null,
    { release_id: "r1" },
    { ...provenanceFixture, declaration_digest: "" },
  ])(
    "rejects malformed provenance instead of treating it as legacy",
    async (provenance) => {
      await expect(
        useSavedAnalysis().restore({ ...request, provenance }),
      ).rejects.toThrow("invalid release provenance");
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  const geometry = multipolygonRequest.selected_area.geometry;
  const shapes = [
    { name: "point", area: request.selected_area },
    {
      name: "polygon",
      area: { type: "Polygon", coordinates: geometry.coordinates[0] },
    },
    { name: "multipolygon", area: multipolygonRequest.selected_area },
  ];
  const cases = shapes.flatMap((shape) =>
    TRANSFORM_OPTIONS.flatMap((transform) =>
      SMOOTHING_OPTIONS.flatMap((smoothing) =>
        [false, true].map((existing) => ({
          ...shape,
          transform: transform.id,
          smoothing: smoothing.id,
          existing,
        })),
      ),
    ),
  );

  it.each(cases)(
    "round trips $name / $transform / $smoothing (existing session: $existing)",
    async ({ area, transform, smoothing, existing }) => {
      const form = {
        ...defaultAnalysisForm(),
        transformOption: transform,
        smoothingOption: smoothing,
        timeRange: { lb: { year: 700, month: 1 }, ub: { year: 800, month: 1 } },
      };
      const original = parseTimeseriesRequest({
        ...multipolygonRequest,
        selected_area: area,
        ...analysisOptionsFromForm(form, [600, 900]),
        max_processing_time: 1234,
      }) as SavedAnalysisRequest;
      const snapshot = captureAnalysisExport(
        original,
        timeSeriesResponseFixture,
      );
      const file = JSON.parse(JSON.stringify(snapshot.request));
      const analysis = useAnalysisStore();
      const dataset = useDatasetStore();
      if (existing) {
        dataset.setMetadata(metadataFixture.datasets[0] as Dataset);
        dataset.setVariable(request.variable_id);
        dataset.setGeoJson(request.selected_area);
        dataset.setTemporalRange([1500, 1600]);
        analysis.setRequestData(parseTimeseriesRequest(request));
        analysis.formDrafts[`${original.dataset_id}:${original.variable_id}`] =
          {
            ...defaultAnalysisForm(),
            smoothingTimeStep: 31,
          };
      }
      await useSavedAnalysis().restore(file);
      expect(analysis.requestData).toEqual(original);
      expect(analysis.formDrafts).not.toHaveProperty(
        `${original.dataset_id}:${original.variable_id}`,
      );
      const restoredForm = analysisFormFromRequest(
        defaultAnalysisForm(),
        original,
      );
      expect(
        analysisOptionsFromForm(restoredForm, dataset.temporalRange),
      ).toEqual(analysisOptionsFromForm(form, [600, 900]));
      expect(
        extractionGeometry(parseImportedStudyArea(file.selected_area)),
      ).toEqual(extractionGeometry(dataset.geoJson));
    },
  );

  it.each([
    { gte: "0103-01-01", lte: "0103" },
    { gte: "0103", lte: "0103-01-01" },
  ])(
    "restores equivalent annual output and reference bounds %o",
    async (range) => {
      const transform = { type: "ZScoreFixedInterval", time_range: range };
      await useSavedAnalysis().restore({
        ...request,
        time_range: range,
        transform,
      });
      expect(useDatasetStore().temporalRange).toEqual([103, 103]);
      expect(useAnalysisStore().requestData.transform).toEqual(transform);
    },
  );

  it.each([
    { gte: "1501-01", lte: "1500" },
    { gte: "1500", lte: "1501-02-01" },
  ])("rejects invalid annual bounds %o in either range", async (range) => {
    for (const options of [
      { time_range: range },
      { transform: { type: "ZScoreFixedInterval", time_range: range } },
    ]) {
      await expect(
        useSavedAnalysis().restore({ ...request, ...options }),
      ).rejects.toThrow();
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("restores a downloaded MultiPolygon analysis without changing its geometry or options", async () => {
    await useSavedAnalysis().restore(multipolygonRequest);
    expect(useAnalysisStore().requestData).toEqual(multipolygonRequest);
    expect(useDatasetStore().hasGeoJson).toBe(true);
    expect(useDatasetStore().temporalRange).toEqual([600, 900]);
  });

  it("discards the imported analysis's stale form draft while preserving other drafts", async () => {
    const analysis = useAnalysisStore();
    const key = `${multipolygonRequest.dataset_id}:${multipolygonRequest.variable_id}`;
    analysis.formDrafts[key] = {
      ...defaultAnalysisForm(),
      smoothingTimeStep: 31,
    };
    analysis.formDrafts.other = defaultAnalysisForm();
    await useSavedAnalysis().restore(multipolygonRequest);
    expect(analysis.formDrafts).not.toHaveProperty(key);
    expect(analysis.formDrafts.other).toEqual(defaultAnalysisForm());
    expect(analysis.requestData).toEqual(multipolygonRequest);
  });

  it("restores dataset, variable, range, geometry and options without overwriting the saved area", async () => {
    const previousArea = { type: "Point", coordinates: [0, 0] };
    localStorage.setItem("geojson:paleocar_v3", JSON.stringify(previousArea));
    await useSavedAnalysis().restore(request);
    const dataset = useDatasetStore();
    expect(dataset.metadata?.id).toBe(request.dataset_id);
    expect(dataset.variable.id).toBe(request.variable_id);
    expect(dataset.temporalRange).toEqual([1500, 1600]);
    expect(dataset.geoJson).toEqual(request.selected_area);
    expect(useAnalysisStore().requestData).toMatchObject({
      ...request,
      time_range: { gte: "1500-01-01", lte: "1600-01-01" },
    });
    expect(JSON.parse(localStorage.getItem("geojson:paleocar_v3")!)).toEqual(
      previousArea,
    );
  });

  it("rejects an unavailable variable before applying the imported selection", async () => {
    await expect(
      useSavedAnalysis().restore({ ...request, variable_id: "missing" }),
    ).rejects.toThrow("Unable to initialize");
    expect(useDatasetStore().geoJson).toBeNull();
    expect(useAnalysisStore().requestData).toEqual({});
  });

  it("rejects an unavailable dataset before applying the imported selection", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ ...metadataFixture, datasets: [] })),
    );
    await expect(useSavedAnalysis().restore(request)).rejects.toThrow(
      "Unable to initialize",
    );
    expect(useDatasetStore().metadata).toBeNull();
    expect(useAnalysisStore().requestData).toEqual({});
  });

  it.each(["import first", "refresh first"])(
    "orders import and background refresh across separate callers: %s",
    async (order) => {
      let finish!: (response: Response) => void;
      vi.mocked(fetch).mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            finish = resolve;
          }),
      );
      const actions = useDatasetMetadata();
      const importer = useSavedAnalysis();
      const old = {
        ...metadataFixture,
        datasets: metadataFixture.datasets.map((d) => ({
          ...d,
          release_id: "old",
        })),
      };
      if (order === "import first") {
        const pending = importer.restore(request);
        const rejected = expect(pending).rejects.toThrow("superseded");
        await actions.loadAllDatasetMetadata();
        finish(new Response(JSON.stringify(old)));
        await rejected;
        expect(useDatasetStore().metadata).toBeNull();
      } else {
        const pending = actions.loadAllDatasetMetadata();
        await importer.restore({ ...request, provenance: provenanceFixture });
        finish(new Response(JSON.stringify(old)));
        expect(await pending).toBe(false);
        expect(useDatasetStore().metadata?.release_id).toBe(
          provenanceFixture.release_id,
        );
      }
      expect(useMetadataStore().find(request.dataset_id)?.release_id).toBe(
        provenanceFixture.release_id,
      );
    },
  );

  it("does not apply an import whose metadata initialization was superseded", async () => {
    let reply!: (response: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            reply = resolve;
          }),
      ),
    );
    const pending = useSavedAnalysis().restore(request);
    const rejected = expect(pending).rejects.toThrow("Unable to initialize");
    const other = { ...metadataFixture.datasets[0], id: "other" } as Dataset;
    const dataset = useDatasetStore();
    dataset.setMetadata(other);
    const otherArea = { type: "Point", coordinates: [1, 2] };
    dataset.setGeoJson(otherArea);
    dataset.setTemporalRange([1700, 1800]);
    reply(
      new Response(
        JSON.stringify({
          ...metadataFixture,
          datasets: [...metadataFixture.datasets, other],
        }),
      ),
    );
    await rejected;
    expect(dataset.metadata?.id).toBe("other");
    expect(dataset.geoJson).toEqual(otherArea);
    expect(dataset.temporalRange).toEqual([1700, 1800]);
    expect(useAnalysisStore().requestData).toEqual({});
  });
  it.each([
    [
      "malformed geometry",
      {
        ...request,
        selected_area: { type: "Point", coordinates: ["bad", 37] },
      },
    ],
    [
      "reversed range",
      { ...request, time_range: { gte: "1600", lte: "1500" } },
    ],
    ["unavailable dataset", { ...request, dataset_id: "missing" }],
    ["unavailable variable", { ...request, variable_id: "missing" }],
    [
      "out-of-coverage range",
      { ...request, time_range: { gte: "0001", lte: "1500" } },
    ],
  ])("keeps all active state unchanged for %s", async (_description, input) => {
    const dataset = useDatasetStore();
    dataset.setMetadata(metadataFixture.datasets[0] as Dataset);
    dataset.setGeoJson({ type: "Point", coordinates: [1, 2] });
    dataset.setTemporalRange([1700, 1800]);
    const analysis = useAnalysisStore();
    analysis.setRequestData({ zonal_statistic: "median" });
    analysis.formDrafts[`${request.dataset_id}:${request.variable_id}`] =
      defaultAnalysisForm();
    const catalog = useMetadataStore();
    catalog.setAllDatasetMetadata(metadataFixture.datasets as Dataset[]);
    const snapshot = () =>
      JSON.stringify([dataset.$state, analysis.$state, catalog.$state]);
    const previous = snapshot();
    await expect(useSavedAnalysis().restore(input)).rejects.toThrow();
    expect(snapshot()).toBe(previous);
    if (
      _description === "malformed geometry" ||
      _description === "reversed range"
    )
      expect(fetch).not.toHaveBeenCalled();
  });
});
