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
  const childCache = new Map<string, Promise<Array<{ id: string; name: string }>>>();
  const treeCache = new Map<string, Promise<Array<{ path: string; providerFileId: string; sizeBytes: number }>>>();
  const parentOf = new Map<string, string>();
  const invalidateTreeOnly = (dirId: string | undefined) => {
    if (!dirId) return;
    treeCache.delete(dirId);
    for (const key of treeCache.keys()) {
      if (key.startsWith(`${dirId}:`)) treeCache.delete(key);
    }
  };
  const invalidateDir = (dirId: string | undefined) => {
    if (!dirId) return;
    invalidateTreeOnly(dirId);
    childCache.delete(dirId);
  };
  const overrides = new Map<PropertyKey, unknown>();
  if (typeof storage.listChildDirectories === "function") {
    overrides.set("listChildDirectories", (dirId: string) => {
      const cached = childCache.get(dirId);
      if (cached) return cached;
      const pending = Promise.resolve(storage.listChildDirectories(dirId))
        .then((dirs: Array<{ id: string; name: string }>) => {
          for (const child of dirs) parentOf.set(child.id, dirId);
          return dirs;
        })
        .catch((err) => {
          childCache.delete(dirId);
          throw err;
        });
      childCache.set(dirId, pending);
      return pending;
    });
  }
  if (typeof storage.listTree === "function") {
    overrides.set("listTree", (input: { directoryId: string; maxDepth?: number }) => {
      const key = input.maxDepth === undefined ? input.directoryId : `${input.directoryId}:d${input.maxDepth}`;
      const cached = treeCache.get(key) ?? (input.maxDepth !== undefined ? treeCache.get(input.directoryId) : undefined);
      if (cached) return cached;
      const pending = Promise.resolve(storage.listTree(input)).catch((err) => {
        treeCache.delete(key);
        throw err;
      });
      treeCache.set(key, pending);
      return pending;
    });
  }
  if (typeof storage.createDirectory === "function") {
    overrides.set("createDirectory", async (input: { name: string; parentId: string }) => {
      const id = await storage.createDirectory(input);
      invalidateDir(input.parentId);
      if (typeof id === "string") parentOf.set(id, input.parentId);
      return id;
    });
  }
  if (typeof storage.moveFiles === "function") {
    overrides.set("moveFiles", async (input: { fileIds: string[]; targetDirectoryId: string }) => {
      const res = await storage.moveFiles(input);
      invalidateTreeOnly(input.targetDirectoryId);
      return res;
    });
  }
  if (typeof storage.renameFile === "function") {
    overrides.set("renameFile", async (input: { directoryId: string; fileId: string; newName: string }) => {
      const res = await storage.renameFile(input);
      invalidateTreeOnly(input.directoryId);
      return res;
    });
  }
  if (typeof storage.deleteFiles === "function") {
    overrides.set("deleteFiles", async (input: { directoryId: string; fileIds: string[] }) => {
      const res = await storage.deleteFiles(input);
      invalidateTreeOnly(input.directoryId);
      return res;
    });
  }
  if (typeof storage.removeDirectory === "function") {
    overrides.set("removeDirectory", async (dirId: string) => {
      const res = await storage.removeDirectory(dirId);
      invalidateDir(dirId);
      invalidateDir(parentOf.get(dirId));
      return res;
    });
  }
  if (typeof storage.removeDirectories === "function") {
    overrides.set("removeDirectories", async (dirIds: string[]) => {
      const res = await storage.removeDirectories(dirIds);
      for (const id of res.removed ?? dirIds) {
        invalidateDir(id);
        invalidateDir(parentOf.get(id));
      }
      return res;
    });
  }
  return new Proxy(storage, {
    get(target, prop, receiver) {
      if (overrides.has(prop)) return overrides.get(prop);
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
