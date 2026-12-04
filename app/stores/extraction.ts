import { defineStore } from "pinia";
import { ref, watch } from "vue";
import { useDatasetStore } from "@/stores/dataset";
import { extractionIdentity, stableJson } from "@/utils/extractionIdentity";
import { annualRangeKey } from "@/utils/timeAxis";
import { RequestFailure } from "@/utils/requestJson";
import { createTimeSeriesApi } from "@/utils/timeSeriesApi";
import { useRuntimeConfig } from "nuxt/app";

import {
  defaultAnalysisOptions,
  type AcceptedJob,
  type SourcedTimeseries,
} from "@/types/api";
import type { TimeseriesRequest, TimeseriesResponse } from "@/types/timeseries";
type RequestData = TimeseriesRequest;
type ExtractionResult = {
  job: AcceptedJob;
  response: TimeseriesResponse;
};

// The annual UI sends January 1 dates; the API returns canonical year keys.
function matchesBaseResult(request: RequestData, result: TimeseriesResponse) {
  const series = result.series[0];
  if (!series) return false;
  const range = request.time_range;
  function matchesBound(bound: string, key: string) {
    return bound === key || (key.length === 4 && annualRangeKey(bound) === key);
  }
  return (
    request.zonal_statistic === result.zonal_statistic &&
    stableJson(request.transform) === stableJson(result.transform) &&
    stableJson(request.requested_series_options) ===
      stableJson(result.series.map((entry) => entry.options)) &&
    (!range ||
      (matchesBound(range.gte, series.time_range.gte) &&
        matchesBound(range.lte, series.time_range.lte)))
  );
}

export const useExtractionStore = defineStore("extraction", () => {
  const {
    submitTimeSeriesRequest,
    pollTimeSeriesStatus,
    refineTimeSeriesAnalysis,
  } = createTimeSeriesApi(useRuntimeConfig().public.apiBase);
  const dataset = useDatasetStore();
  const acceptedJobs = ref<Record<string, AcceptedJob>>({});
  // Promises stay within this Pinia instance, outside serializable store state.
  const pendingExtractions = new Map<string, Promise<ExtractionResult>>();
  const pendingRequests = new Map<string, Promise<SourcedTimeseries>>();
  const pendingPolls = new Map<
    string,
    ReturnType<typeof pollTimeSeriesStatus>
  >();
  // Replay the exact neutral submission after an uncertain acceptance.
  const attempts = new Map<
    string,
    {
      key: string;
      request: RequestData;
      releaseId?: string;
      declarationDigest?: string;
    }
  >();
  let controller = new AbortController();
  let generation = 0;
  let latestRequest = 0;

  function clear() {
    controller.abort();
    controller = new AbortController();
    attempts.clear();
    generation++;
    latestRequest++;
    acceptedJobs.value = {};
    pendingExtractions.clear();
    pendingRequests.clear();
    pendingPolls.clear();
  }

  function contextKey() {
    return stableJson([
      extractionIdentity(
        {
          dataset_id: dataset.metadata?.id,
          variable_id: dataset.variable?.id,
          selected_area: dataset.geoJson,
        },
        dataset.metadata,
      ),
      dataset.temporalRange,
    ]);
  }

  // Invalidate consumers synchronously, including an area changing away and
  // back before its old response arrives. Cached jobs still have full identities.
  watch(
    contextKey,
    () => {
      latestRequest++;
    },
    { flush: "sync" },
  );

  // A new source or study area retires cached and queued work. Variable
  // switches keep jobs reusable under their separate extraction identities.
  watch(
    () =>
      extractionIdentity(
        {
          dataset_id: dataset.metadata?.id,
          selected_area: dataset.geoJson,
        },
        dataset.metadata,
      ),
    clear,
    { flush: "sync" },
  );

  function beginRequest() {
    const token = ++latestRequest;
    return () => token === latestRequest;
  }

  function poll(jobId: string) {
    let pending = pendingPolls.get(jobId);
    if (!pending) {
      pending = pollTimeSeriesStatus(jobId, controller.signal).finally(() => {
        if (pendingPolls.get(jobId) === pending) pendingPolls.delete(jobId);
      });
      pendingPolls.set(jobId, pending);
    }
    return pending;
  }

  async function extract(key: string, request: RequestData, epoch: number) {
    let pending = pendingExtractions.get(key);
    if (!pending) {
      pending = (async () => {
        if (epoch !== generation)
          throw new RequestFailure(
            "SUPERSEDED",
            "Extraction request superseded",
          );
        let attempt = attempts.get(key);
        if (!attempt) {
          attempt = {
            key: crypto.randomUUID(),
            request: {
              ...request,
              ...defaultAnalysisOptions(),
              time_range: null,
              max_processing_time: request.max_processing_time,
            },
            releaseId: dataset.metadata?.release_id,
            declarationDigest: dataset.metadata?.declaration_digest,
          };
          attempts.set(key, attempt);
        }
        const job = await submitTimeSeriesRequest(attempt.request, {
          ...attempt,
          signal: controller.signal,
        });
        if (epoch !== generation)
          throw new RequestFailure(
            "SUPERSEDED",
            "Extraction request superseded",
          );
        acceptedJobs.value[key] = job;
        const result = await poll(job.job_id);
        return {
          job,
          response: result.result,
        };
      })()
        .catch((error) => {
          if (
            epoch === generation &&
            (terminal(error) ||
              (error instanceof RequestFailure &&
                [400, 404, 410, 422].includes(error.response?.status ?? 0)))
          ) {
            attempts.delete(key);
            delete acceptedJobs.value[key];
          }
          throw error;
        })
        .finally(() => {
          if (pendingExtractions.get(key) === pending)
            pendingExtractions.delete(key);
        });
      pendingExtractions.set(key, pending);
    }
    return pending;
  }

  function terminal(error: unknown) {
    return (
      error instanceof RequestFailure &&
      [
        "PROCESSING_TIMEOUT",
        "WORKER_LOST",
        "SCHEDULING_FAILED",
        "EXTRACTION_FAILED",
        "INVALID_EXTRACTION",
        "UPSTREAM_FAILURE",
        "RESULT_EXPIRED",
        "SOURCE_CHANGED",
        "IDEMPOTENCY_CONFLICT",
      ].includes(error.code)
    );
  }

  async function analyze(
    jobId: string,
    request: RequestData,
    signal: AbortSignal,
  ) {
    try {
      return await refineTimeSeriesAnalysis(jobId, request, signal);
    } catch (error) {
      if (
        !(error instanceof RequestFailure) ||
        error.response?.status !== 409 ||
        terminal(error)
      )
        throw error;
    }
    // Reconnect after a polling timeout left the accepted job running.
    if (signal.aborted)
      throw new RequestFailure("SUPERSEDED", "Extraction request superseded");
    await poll(jobId);
    return refineTimeSeriesAnalysis(jobId, request, signal);
  }

  async function resolve(key: string, request: RequestData, epoch: number) {
    const signal = controller.signal;
    for (let attempt = 0; ; attempt++) {
      let job = acceptedJobs.value[key];
      if (!job || pendingExtractions.has(key)) {
        const fresh = await extract(key, request, epoch);
        if (epoch !== generation)
          throw new RequestFailure(
            "SUPERSEDED",
            "Extraction request superseded",
          );
        job = fresh.job;
        if (matchesBaseResult(request, fresh.response))
          return { ...fresh.response, provenance: job.provenance };
      }
      try {
        const response = await analyze(job.job_id, request, signal);
        return { ...response, provenance: job.provenance };
      } catch (error) {
        if (epoch !== generation)
          throw new RequestFailure(
            "SUPERSEDED",
            "Extraction request superseded",
          );
        if (!(error instanceof RequestFailure)) throw error;
        const stale = [404, 410].includes(error.response?.status ?? 0);
        if (!stale && !terminal(error)) throw error;
        if (acceptedJobs.value[key]?.job_id === job.job_id) {
          delete acceptedJobs.value[key];
          attempts.delete(key);
        }
        if (!stale || attempt > 0) throw error;
      }
    }
  }

  function resolveTimeSeries(data: RequestData): Promise<SourcedTimeseries> {
    // Snapshot reactive input before any asynchronous work.
    const request = JSON.parse(JSON.stringify(data));
    const key = extractionIdentity(request, dataset.metadata);
    const requestKey = stableJson([key, request]);
    let pending = pendingRequests.get(requestKey);
    if (!pending) {
      pending = resolve(key, request, generation).finally(() => {
        if (pendingRequests.get(requestKey) === pending)
          pendingRequests.delete(requestKey);
      });
      pendingRequests.set(requestKey, pending);
    }
    return pending;
  }

  return { acceptedJobs, clear, beginRequest, resolveTimeSeries };
});
