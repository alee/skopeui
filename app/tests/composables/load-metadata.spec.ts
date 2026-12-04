import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useRuntimeConfig } from "nuxt/app";

import { useDatasetMetadata } from "@/composables/useDatasetMetadata";
import { useDatasetStore } from "@/stores/dataset";
import { useMetadataStore } from "@/stores/metadata";
import metadataFixture from "@/tests/fixtures/metadata-1.0.0.json";

import currentFixture from "@/tests/fixtures/metadata-1.1.0.json";
import type { Dataset } from "@/types/metadata";

function serve(body: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })),
  );
}

describe("loadAllDatasetMetadata", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses the runtime API base including a path prefix", async () => {
    vi.mocked(useRuntimeConfig).mockReturnValue({
      public: { apiBase: "https://runtime.example.test/v3/" },
    } as ReturnType<typeof useRuntimeConfig>);
    serve(metadataFixture);
    await useDatasetMetadata().loadAllDatasetMetadata();
    expect(fetch).toHaveBeenCalledWith(
      "https://runtime.example.test/v3/metadata",
      expect.anything(),
    );
  });

  it("stores the datasets of a 1.0.0 response", async () => {
    serve(metadataFixture);
    await useDatasetMetadata().loadAllDatasetMetadata();

    const store = useMetadataStore();
    expect(store.allDatasetMetadata.map((d) => d.id)).toEqual(["paleocar_v3"]);
    expect(store.updateRequired).toBe(false);
  });

  it("flags an update when the API serves another major version", async () => {
    serve({ ...metadataFixture, schema_version: "2.0.0" });
    await expect(useDatasetMetadata().loadAllDatasetMetadata()).rejects.toThrow(
      "this UI reads 1.x",
    );

    const store = useMetadataStore();
    expect(store.updateRequired).toBe(true);
    expect(store.allDatasetMetadata).toEqual([]);
  });

  it.each(["older release", "unsupported major", "network failure"])(
    "ignores a delayed %s after a newer refresh",
    async (kind) => {
      const previous = currentFixture.datasets[0] as Dataset;
      const current = {
        ...previous,
        release_id: previous.release_id + "-2",
        variables: previous.variables.map((v) => ({
          ...v,
          tile_url_template: "/tiles/new/{timestep}/{z}/{x}/{y}",
        })),
      };
      const dataset = useDatasetStore();
      dataset.setMetadata(previous);
      let finish!: (response: Response) => void;
      let fail!: (reason: Error) => void;
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockImplementationOnce(
            () =>
              new Promise<Response>((resolve, reject) => {
                finish = resolve;
                fail = reject;
              }),
          )
          .mockResolvedValueOnce(
            new Response(
              JSON.stringify({ ...currentFixture, datasets: [current] }),
            ),
          ),
      );
      const slow = useDatasetMetadata().loadAllDatasetMetadata();
      await useDatasetMetadata().loadAllDatasetMetadata();
      if (kind === "network failure") fail(new Error("offline"));
      else
        finish(
          new Response(
            JSON.stringify(
              kind === "unsupported major"
                ? { schema_version: "2.0.0" }
                : currentFixture,
            ),
          ),
        );
      expect(await slow).toBe(false);
      expect(useMetadataStore().updateRequired).toBe(false);
      expect(useMetadataStore().find(current.id)).toEqual(current);
      expect(dataset.metadata).toEqual(current);
    },
  );

  it("finishes navigation with a newer background catalog", async () => {
    const current = currentFixture.datasets[0]!;
    let finish!: (response: Response) => void;
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<Response>((resolve) => {
              finish = resolve;
            }),
        )
        .mockResolvedValueOnce(new Response(JSON.stringify(currentFixture))),
    );
    const navigation = useDatasetMetadata().initializeDataset(current.id);
    await useDatasetMetadata().loadAllDatasetMetadata();
    finish(
      new Response(JSON.stringify({ schema_version: "1.1.0", datasets: [] })),
    );
    expect(await navigation).toBe(true);
    expect(useDatasetStore().metadata).toEqual(current);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("fetches again on every call, so a changed API is noticed", async () => {
    serve(metadataFixture);
    const actions = useDatasetMetadata();
    await actions.loadAllDatasetMetadata();
    await actions.loadAllDatasetMetadata();

    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe("initializeDataset", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("selects the dataset's default variable when the URL names none", async () => {
    const [paleocar] = metadataFixture.datasets;
    serve({
      ...metadataFixture,
      datasets: [{ ...paleocar, default_variable: "gdd_cotton_annual" }],
    });
    await useDatasetMetadata().initializeDataset("paleocar_v3");

    expect(useDatasetStore().variable.id).toBe("gdd_cotton_annual");
  });

  it("falls back to the first variable without a default", async () => {
    const [paleocar] = metadataFixture.datasets;
    serve({
      ...metadataFixture,
      datasets: [{ ...paleocar, default_variable: null }],
    });
    await useDatasetMetadata().initializeDataset("paleocar_v3");

    expect(useDatasetStore().variable.id).toBe("ppt_annual");
  });

  it("doesn't wait for metadata between a loaded dataset's steps", async () => {
    // The request can sit behind a running extraction; the next page shouldn't.
    serve(metadataFixture);
    const actions = useDatasetMetadata();
    await actions.initializeDataset("paleocar_v3");
    let answer: (response: Response) => void = () => undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))),
    );

    await actions.initializeDataset("paleocar_v3");

    expect(fetch).toHaveBeenCalledTimes(1);
    answer(new Response(JSON.stringify(metadataFixture), { status: 200 }));
  });

  it("still notices a changed API between a loaded dataset's steps", async () => {
    serve(metadataFixture);
    const actions = useDatasetMetadata();
    await actions.initializeDataset("paleocar_v3");
    serve({ ...metadataFixture, schema_version: "2.0.0" });

    await actions.initializeDataset("paleocar_v3");
    await vi.waitFor(() =>
      expect(useMetadataStore().updateRequired).toBe(true),
    );
  });

  it("keeps the variable the URL names", async () => {
    serve(metadataFixture);
    await useDatasetMetadata().initializeDataset(
      "paleocar_v3",
      "gdd_cotton_annual",
    );

    expect(useDatasetStore().variable.id).toBe("gdd_cotton_annual");
  });
});
