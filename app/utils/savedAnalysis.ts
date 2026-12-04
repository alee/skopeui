import Ajv2020 from "ajv/dist/2020";
import schema from "@/contracts/timeseries.schema.json";
import type { TimeseriesRequest, TimeRange } from "@/types/timeseries";
import type { SavedAnalysisRequest } from "@/types/api";
import type { Dataset } from "@/types/metadata";
import { defaultAnalysisOptions } from "@/types/api";
import {
  annualAxisMessage,
  annualRangeKey,
  axisYears,
  timeSpan,
} from "@/utils/timeAxis";
import { readReleaseProvenance } from "@/utils/releaseProvenance";
import { parseImportedStudyArea } from "@/utils/studyArea";

// OpenAPI's discriminator is an annotation here; oneOf enforces the variants.
const validate = new Ajv2020({
  allErrors: true,
  strict: false,
  strictNumbers: true,
}).compile<TimeseriesRequest>({
  $schema: schema.$schema,
  $defs: schema.$defs,
  $ref: "#/$defs/TimeseriesRequest",
});

export class SavedAnalysisValidationError extends Error {}
function invalid(message: string): never {
  throw new SavedAnalysisValidationError(message);
}

/** Validate a detached JSON snapshot; never coerce input or mutate its source. */
export function parseTimeseriesRequest(input: unknown): TimeseriesRequest {
  if (!input || typeof input !== "object" || Array.isArray(input))
    invalid("The saved request must be a JSON object.");
  const candidate: unknown = {
    ...defaultAnalysisOptions(),
    ...JSON.parse(JSON.stringify(input)),
  };
  if (!validate(candidate)) {
    const details = validate.errors
      ?.slice(0, 3)
      .map((error) => `${error.instancePath || "/"} ${error.message}`)
      .join("; ");
    invalid(`Invalid request: ${details}`);
  }
  if (
    !candidate.transform.type ||
    candidate.requested_series_options.some((option) => !option.smoother.type)
  ) {
    invalid("Every transform and smoother must identify its type.");
  }
  // Like the backend, ignore unknown top-level fields. Do not store arbitrary
  // file contents in application state.
  const {
    dataset_id,
    variable_id,
    selected_area,
    time_range,
    zonal_statistic,
    transform,
    requested_series_options,
    max_processing_time,
  } = candidate;
  return {
    dataset_id,
    variable_id,
    selected_area,
    time_range,
    zonal_statistic,
    transform,
    requested_series_options,
    max_processing_time,
  };
}

function rangeYears(range: TimeRange): [number, number] {
  const start = annualRangeKey(range.gte);
  const end = annualRangeKey(range.lte);
  if (!start || !end)
    invalid("Annual range bounds must identify the start of a calendar year.");
  if (start > end)
    invalid("The start of the time range must not follow its end.");
  return [Number(start), Number(end)];
}

export function parseSavedAnalysis(input: unknown): SavedAnalysisRequest {
  const request = parseTimeseriesRequest(input);
  if (!request.time_range)
    invalid("The saved analysis must include a time range.");
  rangeYears(request.time_range);
  if (
    request.transform.type === "ZScoreFixedInterval" &&
    request.transform.time_range
  )
    rangeYears(request.transform.time_range);
  try {
    // Use the GeoJSON upload rules while preserving the exported wrapper.
    parseImportedStudyArea(request.selected_area);
  } catch (error) {
    invalid((error as Error).message);
  }
  const names = new Set<string>();
  for (const option of request.requested_series_options) {
    if (names.has(option.name)) invalid("Series names must be unique.");
    names.add(option.name);
    if (
      option.smoother.type === "MovingAverageSmoother" &&
      option.smoother.method === "centered" &&
      option.smoother.width % 2 === 0
    )
      invalid("Centered smoothing requires an odd window width.");
  }
  const saved = { ...request, time_range: request.time_range };
  if (input && typeof input === "object" && "provenance" in input) {
    const provenance = readReleaseProvenance(input.provenance);
    if (!provenance)
      invalid("The saved analysis has invalid release provenance.");
    return { ...saved, provenance };
  }
  return saved;
}

/** Validate against fresh metadata before any selected dataset or area changes. */
export function validateSavedAnalysisDataset(
  request: SavedAnalysisRequest,
  dataset: Dataset | undefined,
): asserts dataset is Dataset {
  if (
    !dataset ||
    !dataset.variables.some((variable) => variable.id === request.variable_id)
  )
    invalid(
      "Unable to initialize the saved analysis: its dataset or variable is unavailable.",
    );
  if (
    request.provenance &&
    (request.provenance.release_id !== dataset.release_id ||
      request.provenance.declaration_digest !== dataset.declaration_digest)
  )
    invalid(
      "The saved analysis was computed from a different dataset release. Its release ID or declaration digest differs from the current catalog.",
    );
  if (dataset.time.precision !== "year") invalid(annualAxisMessage);
  const [start, end] = rangeYears(request.time_range);
  const [minimum, maximum] = timeSpan(dataset.time);
  if (
    start < minimum ||
    end > maximum ||
    !axisYears(dataset.time).some((step) => step >= start && step <= end)
  )
    invalid(
      "The saved time range must select timesteps within the dataset's coverage.",
    );
  if (
    request.transform.type === "ZScoreMovingInterval" &&
    request.transform.width >= dataset.time.count
  )
    invalid("The z-score window must be shorter than the dataset.");
  if (
    request.requested_series_options.some(
      (option) =>
        option.smoother.type === "MovingAverageSmoother" &&
        option.smoother.width > dataset.time.count,
    )
  )
    invalid("The smoothing window must fit within the dataset.");
}
