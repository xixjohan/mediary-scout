import { mapWithConcurrency } from "@media-track/shared";
import type { StorageExecutor } from "../domain/ports.js";
import type { PackageTreeFile } from "../domain/domain.js";
import {
  canonicalEpisodeFileName,
  episodeCodeFromFileName,
  normalizeSubtitleSuffix,
} from "../domain/episode-code.js";
import { canonicalMovieFileName } from "../domain/movie-file-name.js";
import { findMediaLibraryDirectoryAcrossCategories } from "../domain/media-library-folder.js";
import {
  isSafeStagingRemnant,
  isVideoFile,
  rankMovieCandidates,
  rankTvCandidates,
  type MediaCandidateItem,
} from "./version-ranker.js";
import {
  isSubtitleFile,
  loadSeasonSiblingNames,
  stripLastExtension,
  type RenameFailure,
} from "./media-organizer-tv-helpers.js";

export interface DirectoryRenamePlanItem {
  fileId: string;
  directoryId: string;
  directoryName: string;
  from: string;
  to: string;
  kind: "video" | "subtitle";
  episodeCode?: string | undefined;
}

export interface DirectoryCleanupPlanItem {
  directoryId: string;
  name: string;
  reason: "staging_empty_or_junk" | "empty_wrapper" | "junk_wrapper";
}

export interface DirectoryArchivePlanItem {
  id: string;
  name: string;
  sourceDirectoryId: string;
  sourceDirectoryName: string;
  reason: "redundant_version";
}

export interface CategoryMismatchInfo {
  currentParentId: string;
  expectedParentId: string;
  currentCategory: "TV" | "Anime";
  expectedCategory: "TV" | "Anime";
  duplicateCount: number;
  allMatches: Array<{ directoryId: string; folderName: string; parentId: string }>;
}

export interface DirectoryMaintenancePlan {
  renames: DirectoryRenamePlanItem[];
  cleanups: DirectoryCleanupPlanItem[];
  archives: DirectoryArchivePlanItem[];
  stagingWithVideos: Array<{ directoryId: string; name: string }>;
  categoryMismatch?: CategoryMismatchInfo | undefined;
  conflicts: string[];
  hasActions: boolean;
}

export interface RenamedFileRecord {
  fileId: string;
  directoryId: string;
  from: string;
  to: string;
}

export interface SeasonBatchRenameResult {
  seasonsScanned: number;
  renamed: RenamedFileRecord[];
  conflicts: string[];
  errors: RenameFailure[];
}

export interface CleanupExtraDirectoriesResult {
  removed: string[];
  remaining: string[];
}

const SEASON_DIR_PATTERN = /^Season\s+(\d+)$/i;
const PREVIEW_EXTRA_DIR_CONCURRENCY = 4;
const PREVIEW_SEASON_DIR_CONCURRENCY = 2;
const PREVIEW_EXTRA_DIR_MAX_DEPTH = 6;
const MAX_PREVIEW_EXTRA_DIRS = 40;

function isSafeToRemoveDirectory(tree: PackageTreeFile[]): "empty" | "junk" | null {
  if (tree.length === 0) return "empty";
  if (tree.some((file) => isVideoFile(file.path))) return null;
  const allSafe = tree.every((file) => {
    const name = file.path.split("/").filter(Boolean).pop() ?? "";
    return isSafeStagingRemnant(name, file.sizeBytes);
  });
  if (!allSafe) return null;
  const totalBytes = tree.reduce((sum, file) => sum + (file.sizeBytes ?? 0), 0);
  return totalBytes < 100 * 1024 * 1024 ? "junk" : null;
}

function collectSeasonRenameItems(input: {
  directoryId: string;
  directoryName: string;
  seasonNumber: number;
  title: string;
  tree: PackageTreeFile[];
}): {
  renames: DirectoryRenamePlanItem[];
  archives: DirectoryArchivePlanItem[];
  conflicts: string[];
} {
  const rootFiles = input.tree
    .filter((file) => !file.path.includes("/"))
    .map((file) => ({ id: file.providerFileId, name: file.path.trim(), sizeBytes: file.sizeBytes }));

  const videos: MediaCandidateItem[] = rootFiles
    .filter((file) => isVideoFile(file.name))
    .map((file) => ({ id: file.id, name: file.name, sizeBytes: file.sizeBytes }));

  const { primary, redundant } = rankTvCandidates(videos, input.seasonNumber);
  const keepIds = new Set(Array.from(primary.values()).map((item) => item.id));
  const archives: DirectoryArchivePlanItem[] = redundant
    .filter((item) => !keepIds.has(item.id))
    .map((item) => ({
      id: item.id,
      name: item.name,
      sourceDirectoryId: input.directoryId,
      sourceDirectoryName: input.directoryName,
      reason: "redundant_version",
    }));

  const plannedNames = new Set(rootFiles.map((file) => file.name));
  const renames: DirectoryRenamePlanItem[] = [];
  const conflicts: string[] = [];
  const videoStemMap = new Map<string, string>();

  for (const [code, video] of primary.entries()) {
    const targetName = canonicalEpisodeFileName({
      title: input.title,
      episodeCode: code,
      sourceName: video.name,
      preserveMetadata: true,
      technicalOnly: true,
    });
    const { stem: oldStem } = stripLastExtension(video.name);
    if (!targetName || targetName === video.name) {
      videoStemMap.set(oldStem.toLowerCase(), oldStem);
      continue;
    }
    if (plannedNames.has(targetName)) {
      conflicts.push(targetName);
      videoStemMap.set(oldStem.toLowerCase(), oldStem);
      continue;
    }
    plannedNames.delete(video.name);
    plannedNames.add(targetName);
    const { stem: newStem } = stripLastExtension(targetName);
    videoStemMap.set(oldStem.toLowerCase(), newStem);
    renames.push({
      fileId: video.id,
      directoryId: input.directoryId,
      directoryName: input.directoryName,
      from: video.name,
      to: targetName,
      kind: "video",
      episodeCode: code,
    });
  }

  const subtitles = rootFiles.filter((file) => isSubtitleFile(file.name));
  for (const sub of subtitles) {
    let targetName: string | null = null;
    for (const [oldStemLower, newStem] of videoStemMap.entries()) {
      if (sub.name.toLowerCase().startsWith(`${oldStemLower}.`)) {
        const suffix = sub.name.slice(oldStemLower.length);
        targetName = `${newStem}${normalizeSubtitleSuffix(suffix)}`;
        break;
      }
    }
    if (!targetName) {
      const { stem, ext } = stripLastExtension(sub.name);
      const normalized = normalizeSubtitleSuffix(sub.name);
      if (normalized !== sub.name) targetName = normalized;
      else if (ext && episodeCodeFromFileName(stem, input.seasonNumber)) continue;
    }
    if (!targetName || targetName === sub.name) continue;
    if (plannedNames.has(targetName)) {
      conflicts.push(targetName);
      continue;
    }
    plannedNames.delete(sub.name);
    plannedNames.add(targetName);
    renames.push({
      fileId: sub.id,
      directoryId: input.directoryId,
      directoryName: input.directoryName,
      from: sub.name,
      to: targetName,
      kind: "subtitle",
    });
  }

  return { renames, archives, conflicts };
}

async function detectCategoryMismatch(input: {
  storage: Pick<StorageExecutor, "listChildDirectories">;
  type: "tv" | "anime";
  title: string;
  year?: number | string | null | undefined;
  tmdbId: number;
  expectedParentId?: string | undefined;
  siblingParentId?: string | undefined;
}): Promise<CategoryMismatchInfo | undefined> {
  if (!input.expectedParentId || !input.siblingParentId || input.expectedParentId === input.siblingParentId) {
    return undefined;
  }
  const match = await findMediaLibraryDirectoryAcrossCategories({
    executor: input.storage,
    parentId: input.expectedParentId,
    alternateParentIds: [input.siblingParentId],
    title: input.title,
    year: input.year,
    tmdbId: input.tmdbId,
  });
  if (!match) return undefined;
  if (!match.isCategoryMismatch && match.allMatches.length <= 1) return undefined;
  const expectedCategory = input.type === "anime" ? "Anime" : "TV";
  const currentCategory = match.isCategoryMismatch
    ? input.type === "anime"
      ? "TV"
      : "Anime"
    : expectedCategory;
  return {
    currentParentId: match.parentId,
    expectedParentId: input.expectedParentId,
    currentCategory,
    expectedCategory,
    duplicateCount: match.allMatches.length,
    allMatches: match.allMatches,
  };
}

/**
 * Pure dry-run planner for a TV/Anime show directory.
 * Inspects staging leftovers, empty/junk wrapper dirs, redundant episode versions,
 * unrenamed raw video/subtitle files inside Season NN, and TV↔Anime category drift.
 */
export async function planTvDirectoryMaintenance(input: {
  storage: Pick<StorageExecutor, "listChildDirectories" | "listTree">;
  showDirectoryId: string;
  title: string;
  type: "tv" | "anime";
  year?: number | string | null | undefined;
  tmdbId: number;
  expectedCategoryParentId?: string | undefined;
  siblingCategoryParentId?: string | undefined;
}): Promise<DirectoryMaintenancePlan> {
  const childDirs = await input.storage.listChildDirectories(input.showDirectoryId);
  const renames: DirectoryRenamePlanItem[] = [];
  const cleanups: DirectoryCleanupPlanItem[] = [];
  const archives: DirectoryArchivePlanItem[] = [];
  const stagingWithVideos: Array<{ directoryId: string; name: string }> = [];
  const conflicts: string[] = [];

  const seasonDirs: Array<{ id: string; name: string; seasonNumber: number }> = [];
  const extraDirs: Array<{ id: string; name: string; isStaging: boolean }> = [];
  for (const dir of childDirs) {
    const trimmed = dir.name.trim();
    const seasonMatch = SEASON_DIR_PATTERN.exec(trimmed);
    if (seasonMatch?.[1]) {
      seasonDirs.push({ id: dir.id, name: trimmed, seasonNumber: Number(seasonMatch[1]) });
    } else if (extraDirs.length < MAX_PREVIEW_EXTRA_DIRS) {
      extraDirs.push({
        id: dir.id,
        name: dir.name,
        isStaging: trimmed.toLowerCase().startsWith("staging-"),
      });
    }
  }

  const [seasonResults, extraResults, categoryMismatch] = await Promise.all([
    mapWithConcurrency(seasonDirs, PREVIEW_SEASON_DIR_CONCURRENCY, async (dir) => {
      const tree = await input.storage.listTree({ directoryId: dir.id }).catch(() => []);
      return collectSeasonRenameItems({
        directoryId: dir.id,
        directoryName: dir.name,
        seasonNumber: dir.seasonNumber,
        title: input.title,
        tree,
      });
    }),
    mapWithConcurrency(extraDirs, PREVIEW_EXTRA_DIR_CONCURRENCY, async (dir) => {
      const tree = await input.storage
        .listTree({ directoryId: dir.id, maxDepth: PREVIEW_EXTRA_DIR_MAX_DEPTH })
        .catch(() => null);
      if (!tree) return null;
      const safeKind = isSafeToRemoveDirectory(tree);
      if (safeKind) {
        const reason: DirectoryCleanupPlanItem["reason"] = dir.isStaging
          ? "staging_empty_or_junk"
          : safeKind === "empty"
            ? "empty_wrapper"
            : "junk_wrapper";
        return { kind: "cleanup" as const, item: { directoryId: dir.id, name: dir.name, reason } };
      }
      if (dir.isStaging && tree.some((file) => isVideoFile(file.path))) {
        return { kind: "staging_video" as const, item: { directoryId: dir.id, name: dir.name } };
      }
      return null;
    }),
    detectCategoryMismatch({
      storage: input.storage,
      type: input.type,
      title: input.title,
      year: input.year,
      tmdbId: input.tmdbId,
      expectedParentId: input.expectedCategoryParentId,
      siblingParentId: input.siblingCategoryParentId,
    }),
  ]);

  for (const seasonPlan of seasonResults) {
    renames.push(...seasonPlan.renames);
    archives.push(...seasonPlan.archives);
    conflicts.push(...seasonPlan.conflicts);
  }
  for (const entry of extraResults) {
    if (!entry) continue;
    if (entry.kind === "cleanup") cleanups.push(entry.item);
    else stagingWithVideos.push(entry.item);
  }

  const hasActions =
    renames.length > 0 || cleanups.length > 0 || archives.length > 0 || stagingWithVideos.length > 0;

  return {
    renames,
    cleanups,
    archives,
    stagingWithVideos,
    ...(categoryMismatch ? { categoryMismatch } : {}),
    conflicts,
    hasActions,
  };
}

async function collectEmptyWrapperCleanups(
  storage: Pick<StorageExecutor, "listTree">,
  childDirs: Array<{ id: string; name: string }>,
): Promise<DirectoryCleanupPlanItem[]> {
  const results = await mapWithConcurrency(
    childDirs.slice(0, MAX_PREVIEW_EXTRA_DIRS),
    PREVIEW_EXTRA_DIR_CONCURRENCY,
    async (dir): Promise<DirectoryCleanupPlanItem | null> => {
      const subTree = await storage
        .listTree({ directoryId: dir.id, maxDepth: PREVIEW_EXTRA_DIR_MAX_DEPTH })
        .catch(() => null);
      if (!subTree) return null;
      const safeKind = isSafeToRemoveDirectory(subTree);
      if (!safeKind) return null;
      const reason = dir.name.toLowerCase().startsWith("staging-")
        ? "staging_empty_or_junk"
        : safeKind === "empty"
          ? "empty_wrapper"
          : "junk_wrapper";
      return { directoryId: dir.id, name: dir.name, reason };
    },
  );
  return results.filter((item): item is DirectoryCleanupPlanItem => item !== null);
}

function collectMovieCandidates(
  tree: PackageTreeFile[],
  childDirByName: Map<string, string>,
): MediaCandidateItem[] {
  const candidates: MediaCandidateItem[] = [];
  for (const file of tree) {
    const parts = file.path.split("/").filter(Boolean);
    const name = parts[parts.length - 1] ?? "";
    if (!isVideoFile(name)) continue;
    const wrapperFolderName = parts.length > 1 ? parts[0] : undefined;
    candidates.push({
      id: file.providerFileId,
      name,
      sizeBytes: file.sizeBytes,
      wrapperFolderName,
      wrapperFolderId: wrapperFolderName ? childDirByName.get(wrapperFolderName) : undefined,
    });
  }
  return candidates;
}

/** Pure dry-run planner for a Movie directory. */
export async function planMovieDirectoryMaintenance(input: {
  storage: Pick<StorageExecutor, "listChildDirectories" | "listTree">;
  movieDirectoryId: string;
  title: string;
  year?: number | string | null | undefined;
}): Promise<DirectoryMaintenancePlan> {
  const childDirs = await input.storage.listChildDirectories(input.movieDirectoryId);
  const childDirByName = new Map(childDirs.map((dir) => [dir.name, dir.id]));
  const tree = await input.storage.listTree({ directoryId: input.movieDirectoryId }).catch(() => []);
  const { primary, redundant } = rankMovieCandidates(collectMovieCandidates(tree, childDirByName));

  const renames: DirectoryRenamePlanItem[] = [];
  const conflicts: string[] = [];
  if (primary) {
    const targetName = canonicalMovieFileName({
      title: input.title,
      year: input.year,
      sourceName: primary.name,
      preserveMetadata: true,
      technicalOnly: true,
    });
    const rootNames = new Set(tree.filter((f) => !f.path.includes("/")).map((f) => f.path.trim()));
    if (targetName && targetName !== primary.name) {
      if (rootNames.has(targetName)) {
        conflicts.push(targetName);
      } else {
        renames.push({
          fileId: primary.id,
          directoryId: input.movieDirectoryId,
          directoryName: input.title,
          from: primary.name,
          to: targetName,
          kind: "video",
        });
      }
    }
  }

  const archives: DirectoryArchivePlanItem[] = redundant.map((item) => ({
    id: item.id,
    name: item.name,
    sourceDirectoryId: input.movieDirectoryId,
    sourceDirectoryName: input.title,
    reason: "redundant_version",
  }));
  const cleanups = await collectEmptyWrapperCleanups(input.storage, childDirs);

  return {
    renames,
    cleanups,
    archives,
    stagingWithVideos: [],
    conflicts,
    hasActions: renames.length > 0 || cleanups.length > 0 || archives.length > 0,
  };
}

/**
 * Safely batch-rename already-landed video and sidecar subtitle files inside
 * existing `Season NN` directories (e.g. `[DBD-Raws][Clevatess][01]...mkv` and `.sc.ass`).
 */
export async function applySeasonFileRenames(input: {
  storage: StorageExecutor;
  showDirectoryId: string;
  title: string;
  log?: ((line: string) => void) | undefined;
}): Promise<SeasonBatchRenameResult> {
  const childDirs = await input.storage.listChildDirectories(input.showDirectoryId);
  const seasonDirs = childDirs.filter((dir) => SEASON_DIR_PATTERN.test(dir.name.trim()));
  const renamed: RenamedFileRecord[] = [];
  const conflicts: string[] = [];
  const errors: RenameFailure[] = [];
  const cache = new Map<string, Set<string>>();

  const seasonTrees = await mapWithConcurrency(seasonDirs, 4, async (dir) => {
    const tree = await input.storage.listTree({ directoryId: dir.id }).catch(() => []);
    return { dir, tree };
  });

  for (const { dir, tree } of seasonTrees) {
    const match = SEASON_DIR_PATTERN.exec(dir.name.trim());
    const seasonNumber = match?.[1] ? Number(match[1]) : 1;
    const plan = collectSeasonRenameItems({
      directoryId: dir.id,
      directoryName: dir.name.trim(),
      seasonNumber,
      title: input.title,
      tree,
    });
    conflicts.push(...plan.conflicts);
    if (plan.renames.length === 0) continue;

    const siblingNames = await loadSeasonSiblingNames(input.storage, dir.id, cache, input.log);
    for (const item of plan.renames) {
      if (siblingNames.has(item.to)) {
        conflicts.push(item.to);
        continue;
      }
      try {
        await input.storage.renameFile({
          directoryId: dir.id,
          fileId: item.fileId,
          newName: item.to,
        });
        siblingNames.delete(item.from);
        siblingNames.add(item.to);
        renamed.push({
          fileId: item.fileId,
          directoryId: dir.id,
          from: item.from,
          to: item.to,
        });
      } catch (err) {
        errors.push({
          fileId: item.fileId,
          from: item.from,
          to: item.to,
          error: String(err),
        });
      }
    }
  }

  return { seasonsScanned: seasonDirs.length, renamed, conflicts, errors };
}

/**
 * Remove empty or safe-junk-only subdirectories under a show or movie root
 * (covers `staging-*` leftovers as well as empty wrapper folders).
 * Never removes `Season NN` directories or folders holding videos/unknown files.
 */
export async function cleanupExtraDirectories(input: {
  storage: Pick<StorageExecutor, "listChildDirectories" | "listTree" | "removeDirectory"> &
    Partial<Pick<StorageExecutor, "removeDirectories">>;
  parentDirectoryId: string;
}): Promise<CleanupExtraDirectoriesResult> {
  const childDirs = await input.storage.listChildDirectories(input.parentDirectoryId);
  const removed: string[] = [];
  const remaining: string[] = [];

  const candidateDirs = childDirs.filter((dir) => !SEASON_DIR_PATTERN.test(dir.name.trim()));
  const probedDirs = await mapWithConcurrency(candidateDirs, 4, async (dir) => {
    try {
      const tree = await input.storage.listTree({ directoryId: dir.id });
      return { dir, tree, ok: true as const };
    } catch {
      return { dir, tree: [] as PackageTreeFile[], ok: false as const };
    }
  });

  const safeToRemove: Array<{ id: string; name: string }> = [];
  for (const { dir, tree, ok } of probedDirs) {
    if (!ok || !isSafeToRemoveDirectory(tree)) {
      remaining.push(dir.name);
      continue;
    }
    safeToRemove.push(dir);
  }

  if (safeToRemove.length > 1 && typeof input.storage.removeDirectories === "function") {
    try {
      const batch = await input.storage.removeDirectories(safeToRemove.map((d) => d.id));
      const removedSet = new Set(batch.removed);
      for (const dir of safeToRemove) {
        if (removedSet.has(dir.id)) removed.push(dir.name);
        else remaining.push(dir.name);
      }
      return { removed, remaining };
    } catch {
      // Fallback to sequential per-directory removal if batch API fails.
    }
  }

  for (const dir of safeToRemove) {
    try {
      const res = await input.storage.removeDirectory(dir.id);
      if (res.removed !== false) removed.push(dir.name);
      else remaining.push(dir.name);
    } catch {
      remaining.push(dir.name);
    }
  }

  return { removed, remaining };
}
