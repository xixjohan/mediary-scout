import {
  openSqliteRootCauseStores,
  sqliteDbPathFromEnv,
  type DriveTreeStore,
  type ResourceCandidateView,
  type RootCauseSqliteStores,
  type SearchIndexStore,
} from "@media-track/workflow";

let stores: RootCauseSqliteStores | null = null;

function getStores(): RootCauseSqliteStores {
  if (!stores) {
    stores = openSqliteRootCauseStores(sqliteDbPathFromEnv(process.env));
  }
  return stores;
}

export function getSearchIndexStore(): SearchIndexStore {
  return getStores().searchIndex;
}

export function getDriveTreeStore(): DriveTreeStore {
  return getStores().driveTree;
}

/** Best-effort write into the shared SQLite FTS5 candidate pool + negative cache. */
export function recordResourcesInSearchIndex(input: {
  queryKey: string;
  candidates: readonly ResourceCandidateView[];
  tmdbId?: number;
  year?: number | null | undefined;
}): void {
  try {
    getSearchIndexStore().recordSearchResults({
      queryKey: input.queryKey,
      backend: "merged",
      items: input.candidates.map((candidate) => ({
        candidateId: candidate.candidateId,
        rawName: candidate.title,
        sourceBackend: candidate.source,
        tmdbHint: input.tmdbId ?? null,
        yearHint: input.year ?? null,
      })),
    });
  } catch (error) {
    console.warn(
      "[search-index] failed to persist search candidates:",
      error instanceof Error ? error.message : String(error),
    );
  }
}
