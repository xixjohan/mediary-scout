import {
  adoptExistingMovie,
  ensureMediaLibraryDirectory,
  type TrackedSeasonState,
} from "@media-track/workflow";
import { getWorkflowRepository } from "../../../../lib/workflow-runtime";

export async function resolveCanonicalMovieDirectory(
  storage: any,
  moviesParentDirectoryId: string | undefined,
  title: TrackedSeasonState["title"],
  fallbackDirId: string,
): Promise<string> {
  if (!moviesParentDirectoryId) return fallbackDirId;
  try {
    const canonicalDirId = await ensureMediaLibraryDirectory({
      executor: storage,
      parentId: moviesParentDirectoryId,
      title: title.title,
      year: title.year ?? "—",
      tmdbId: title.tmdbId,
    });
    return canonicalDirId || fallbackDirId;
  } catch {
    return fallbackDirId;
  }
}

export async function persistReconciledMovieDirectory(input: {
  accountId: string;
  connectedStorageId?: string | null | undefined;
  title: TrackedSeasonState["title"];
  season: TrackedSeasonState["season"];
  targetMovieDirectoryId: string;
}): Promise<void> {
  try {
    const repo = getWorkflowRepository();
    await repo.saveWorkflowRunSnapshot({
      accountId: input.accountId,
      connectedStorageId: input.connectedStorageId ?? null,
      title: input.title as any,
      season: {
        ...input.season,
        storageDirectoryId: input.targetMovieDirectoryId,
      },
      workflowRun: {
        id: crypto.randomUUID(),
        kind: "title_organize",
        status: "succeeded",
        trackedSeasonId: input.season.id,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        auditEvents: [
          {
            type: "movie_directory_reconciled",
            message: `自愈校准电影主目录: ${input.targetMovieDirectoryId}`,
          },
        ],
      },
      episodes: [],
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
      keepCurrentEpisodes: true,
    });
  } catch (e) {
    console.warn("[organize] Failed to persist reconciled movie directory:", e);
  }
}

export async function resolveCanonicalTvDirectory(
  storage: any,
  tvParentDirectoryId: string | undefined,
  title: TrackedSeasonState["title"],
  fallbackDirId: string,
): Promise<string> {
  if (!tvParentDirectoryId) return fallbackDirId;
  try {
    const canonicalDirId = await ensureMediaLibraryDirectory({
      executor: storage,
      parentId: tvParentDirectoryId,
      title: title.title,
      year: title.year ?? "—",
      tmdbId: title.tmdbId,
    });
    return canonicalDirId || fallbackDirId;
  } catch {
    return fallbackDirId;
  }
}

export function memoizeListChildDirectories(storage: any): any {
  const cache = new Map<string, Promise<Array<{ id: string; name: string }>>>();
  return new Proxy(storage, {
    get(target, prop, receiver) {
      if (prop === "listChildDirectories" && typeof target.listChildDirectories === "function") {
        return (dirId: string) => {
          const cached = cache.get(dirId);
          if (cached) return cached;
          const pending = Promise.resolve(target.listChildDirectories(dirId)).catch((err) => {
            cache.delete(dirId);
            throw err;
          });
          cache.set(dirId, pending);
          return pending;
        };
      }
      if (prop === "createDirectory" && typeof target.createDirectory === "function") {
        return async (input: { name: string; parentId: string }) => {
          const id = await target.createDirectory(input);
          cache.delete(input.parentId);
          return id;
        };
      }
      if (prop === "removeDirectory" && typeof target.removeDirectory === "function") {
        return async (dirId: string) => {
          const res = await target.removeDirectory(dirId);
          cache.clear();
          return res;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export async function findTvStagingDirectories(
  storage: any,
  showDirectoryId: string,
  sourceDirectoryId: string,
): Promise<Array<{ id: string; name: string }>> {
  const stagingDirs: Array<{ id: string; name: string }> = [];

  let childDirs: Array<{ id: string; name: string }> = [];
  try {
    childDirs = await storage.listChildDirectories(showDirectoryId);
    console.log("[findTvStagingDirectories] showDirectoryId:", showDirectoryId, "childDirs:", childDirs);
  } catch (err) {
    console.warn("[organize] listChildDirectories failed:", err);
    return stagingDirs;
  }

  if (sourceDirectoryId !== showDirectoryId) {
    const isStaging = childDirs.some(
      (d) => d.id === sourceDirectoryId && d.name.toLowerCase().startsWith("staging-"),
    );
    if (isStaging) {
      stagingDirs.push({ id: sourceDirectoryId, name: "staging" });
    }
  }

  for (const child of childDirs) {
    if (child.name.toLowerCase().startsWith("staging-") && !stagingDirs.some((s) => s.id === child.id)) {
      stagingDirs.push({ id: child.id, name: child.name });
    }
  }

  return stagingDirs;
}

export async function adoptOrganizedMovieIfPresent(input: {
  title: TrackedSeasonState["title"];
  accountId: string;
  connectedStorageId?: string | null | undefined;
  directoryId: string;
  primaryMovie?: { id: string; name: string; sizeBytes?: number | undefined } | undefined;
  effectiveMovieFileName?: string | undefined;
}): Promise<void> {
  if (!input.primaryMovie || !input.effectiveMovieFileName) return;
  try {
    const repo = getWorkflowRepository();
    await adoptExistingMovie({
      title: input.title as any,
      repository: repo,
      accountId: input.accountId,
      connectedStorageId: input.connectedStorageId ?? null,
      directoryId: input.directoryId,
      videoFiles: [
        {
          id: input.primaryMovie.id,
          name: input.effectiveMovieFileName,
          ...(input.primaryMovie.sizeBytes !== undefined ? { sizeBytes: input.primaryMovie.sizeBytes } : {}),
        },
      ],
    });
  } catch (e) {
    console.warn("[organize] Failed to adopt organized movie:", e);
  }
}
