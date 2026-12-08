import { createApiEndpoints } from "@/utils/apiEndpoints";
import { useRuntimeConfig } from "nuxt/app";
import { requestJson } from "@/utils/requestJson";
import {
  datasetsFromMetadata,
  UnsupportedMetadataVersionError,
} from "@/utils/metadataResponse";
import { useDatasetStore } from "@/stores/dataset";
import { useMetadataStore } from "@/stores/metadata";
import { useStudyArea } from "@/composables/useStudyArea";
import type { Dataset } from "@/types/metadata";

// Each Pinia instance orders all catalog consumers, including saved imports.
const latestRefresh = new WeakMap<
  ReturnType<typeof useMetadataStore>,
  Promise<Dataset[]>
>();

export function useDatasetMetadata() {
  const endpoints = createApiEndpoints(useRuntimeConfig().public.apiBase);
  const metadataStore = useMetadataStore();
  const datasetStore = useDatasetStore();
  const studyArea = useStudyArea();

  // Fetched on every page change, not cached, so a UI left open across an API
  // deploy notices a changed schema version on its next navigation (CUT-001).
  async function refreshCatalog(
    apply: (catalog: Dataset[]) => void,
    navigationIsCurrent?: () => boolean,
  ) {
    let read = requestJson(endpoints.metadata, { cache: "no-cache" }).then(
      datasetsFromMetadata,
    );
    latestRefresh.set(metadataStore, read);
    for (;;) {
      try {
        const catalog = await read;
        if (latestRefresh.get(metadataStore) === read) {
          if (navigationIsCurrent && !navigationIsCurrent()) return false;
          apply(catalog);
          return true;
        }
      } catch (error) {
        if (latestRefresh.get(metadataStore) === read) {
          if (error instanceof UnsupportedMetadataVersionError)
            metadataStore.setUpdateRequired();
          throw error;
        }
      }
      // Only an active navigation needs the newer read to finish selecting
      // its dataset. Background refreshes and superseded imports can stop.
      if (!navigationIsCurrent?.()) return false;
      read = latestRefresh.get(metadataStore)!;
    }
  }

  function loadAllDatasetMetadata() {
    return refreshCatalog((catalog) => {
      metadataStore.setAllDatasetMetadata(catalog);
      const activeId = datasetStore.metadata?.id;
      if (activeId) datasetStore.setMetadata(metadataStore.find(activeId));
    });
  }

  async function initializeDataset(
    metadataId: string,
    variableId?: string | null,
  ) {
    // Already loaded (moving between its steps): don't wait for the metadata
    // request, which can sit behind a running extraction and held up the next
    // page. Still send it, so a changed API is noticed (CUT-001); a version
    // mismatch flags the update screen, and other failures can wait for the
    // next page.
    if (metadataId === datasetStore.metadata?.id) {
      datasetStore.beginInitialization();
      if (variableId != null) datasetStore.setVariable(variableId);
      loadAllDatasetMetadata().catch(() => undefined);
      return true;
    }

    // A different dataset must not display or submit the previous selection
    // while its metadata is loading.
    datasetStore.setMetadata(null);
    const isCurrent = datasetStore.beginInitialization();
    let found = false;
    await refreshCatalog((catalog) => {
      metadataStore.setAllDatasetMetadata(catalog);
      const selected = metadataStore.find(metadataId);
      datasetStore.setMetadata(selected);
      if (!selected) return;
      found = true;
      if (variableId != null) datasetStore.setVariable(variableId);
      if (typeof window !== "undefined") studyArea.restore();
    }, isCurrent);
    return found;
  }

  return { loadAllDatasetMetadata, initializeDataset, refreshCatalog };
}
