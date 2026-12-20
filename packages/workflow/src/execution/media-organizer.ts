import { mapWithConcurrency } from "@media-track/shared";
import type { StorageExecutor } from "../domain/ports.js";
import type { PackageTreeFile } from "../domain/domain.js";
import { mediaLibraryFolderName } from "../domain/media-library-folder.js";
import {
  rankMovieCandidates,
  rankTvCandidates,
  isVideoFile,
  isJunkFile,
  isSafeStagingRemnant,
  type MediaCandidateItem,
} from "./version-ranker.js";
import {
  StorageArchiveAdapter,
  type ArchiveCategory,
} from "../storage/storage-archive-adapter.js";
import { canonicalMovieFileName } from "../domain/movie-file-name.js";
import { placePrimaryTvEpisodes, type RenameFailure } from "./media-organizer-tv-helpers.js";
import { candidateIdentityOf } from "./title-identity.js";

export type { RenameFailure };

export interface OrganizeMovieInput {
  movieDirectoryId: string;
  title: string;
  year?: number | string | null | undefined;
  tmdbId: number;
  fallbackCategoryParentId?: string | undefined;
}

export interface OrganizeMovieResult {
  status: "organized" | "no_media" | "already_clean";
  primaryMovie?: MediaCandidateItem | undefined;
  archivedCount: number;
  archivedItems: string[];
  /** 主版本被重命名后的文件名；未改名或冲突跳过时为 undefined。 */
  renamedTo?: string | undefined;
  /** 目标文件名已被占用时的冲突名（跳过重命名，绝不覆盖）。 */
  renameConflict?: string | undefined;
}

export interface OrganizeStagingTvInput {
  stagingDirectoryId: string;
  showDirectoryId: string;
  title: string;
  type: "tv" | "anime";
  year?: number | string | null | undefined;
  tmdbId: number;
  fallbackCategoryParentId?: string | undefined;
}

export interface OrganizeTvResult {
  status: "organized" | "no_media" | "already_clean";
  placedEpisodes: string[];
  archivedCount: number;
  archivedItems: string[];
  stagingRemoved: boolean;
  renameConflicts?: string[] | undefined;
  renameErrors?: RenameFailure[] | undefined;
}

export interface DedupeSeasonsInput {
  showDirectoryId: string;
  title: string;
  type: "tv" | "anime";
  year?: number | string | null | undefined;
  tmdbId: number;
  fallbackCategoryParentId?: string | undefined;
}

export interface DedupeSeasonsResult {
  seasonsScanned: number;
  archivedCount: number;
  archivedItems: string[];
}

export interface CleanupStagingResult {
  removed: string[];
  remaining: string[];
}

/**
 * staging 目录是否"可以安全删除"。
 *
 * 只按扩展名判断是危险的：转存常把后缀弄丢（如 `...[第175集]...ColorTV`），
 * 这类文件 `isVideoFile()` 认不出，却可能是 1GB+ 的正片。
 * 因此这里采用白名单式判定——**空目录**，或**全部是已知垃圾且总体积很小**才删。
 */
function isSafeToRemoveStaging(tree: PackageTreeFile[]): boolean {
  if (tree.length === 0) return true;
  const hasVideo = tree.some((file) => isVideoFile(file.path));
  if (hasVideo) return false;

  const allRemnantsSafe = tree.every((file) => {
    const name = file.path.split("/").filter(Boolean).pop() ?? "";
    return isSafeStagingRemnant(name, file.sizeBytes);
  });
  if (!allRemnantsSafe) return false;

  const totalBytes = tree.reduce((sum, file) => sum + (file.sizeBytes ?? 0), 0);
  return totalBytes < 100 * 1024 * 1024;
}

async function removeDirsBatchSafe(
  storage: Pick<StorageExecutor, "removeDirectory"> & Partial<Pick<StorageExecutor, "removeDirectories">>,
  dirIds: string[],
): Promise<{ removedIds: string[]; failedIds: string[] }> {
  if (dirIds.length === 0) return { removedIds: [], failedIds: [] };
  if (dirIds.length > 1 && typeof storage.removeDirectories === "function") {
    try {
      const batch = await storage.removeDirectories(dirIds);
      return { removedIds: batch.removed, failedIds: batch.failed };
    } catch {
      // Expected: fall back to per-directory removal if batch API fails.
    }
  }
  const removedIds: string[] = [];
  const failedIds: string[] = [];
  for (const id of dirIds) {
    try {
      const res = await storage.removeDirectory(id);
      if (res.removed !== false) removedIds.push(id);
      else failedIds.push(id);
    } catch {
      // Expected: single directory removal error is tracked in failedIds.
      failedIds.push(id);
    }
  }
  return { removedIds, failedIds };
}

export class MediaOrganizer {
  private readonly storage: StorageExecutor;
  private readonly archiveAdapter: StorageArchiveAdapter;
  private readonly log?: ((line: string) => void) | undefined;

  constructor(opts: {
    storage: StorageExecutor;
    archiveAdapter: StorageArchiveAdapter;
    log?: ((line: string) => void) | undefined;
  }) {
    this.storage = opts.storage;
    this.archiveAdapter = opts.archiveAdapter;
    this.log = opts.log;
  }

  private collectCandidatesFromTree(
    tree: PackageTreeFile[],
    childDirByName: Map<string, string>,
  ): { candidates: MediaCandidateItem[]; totalVideosByWrapper: Map<string, number> } {
    const candidates: MediaCandidateItem[] = [];
    const totalVideosByWrapper = new Map<string, number>();
    for (const file of tree) {
      const parts = file.path.split("/").filter(Boolean);
      const fileName = parts[parts.length - 1] ?? "";
      if (!isVideoFile(fileName)) continue;

      let wrapperFolderId: string | undefined;
      let wrapperFolderName: string | undefined;
      if (parts.length > 1) {
        wrapperFolderName = parts[0];
        wrapperFolderId = wrapperFolderName ? childDirByName.get(wrapperFolderName) : undefined;
      }

      if (wrapperFolderId) {
        totalVideosByWrapper.set(wrapperFolderId, (totalVideosByWrapper.get(wrapperFolderId) ?? 0) + 1);
      }

      candidates.push({
        id: file.providerFileId,
        name: fileName,
        sizeBytes: file.sizeBytes,
        wrapperFolderId,
        wrapperFolderName,
      });
    }
    return { candidates, totalVideosByWrapper };
  }

  private async archiveRedundantMovieItems(
    movieDirectoryId: string,
    canonicalFolderName: string,
    fallbackCategoryParentId: string | undefined,
    primary: MediaCandidateItem,
    redundant: MediaCandidateItem[],
    childDirs: Array<{ id: string; name: string }>,
  ): Promise<{ archivedCount: number; archivedItems: string[] }> {
    const shouldArchive =
      redundant.length > 0 ||
      (childDirs.length > 0 && !(childDirs.length === 1 && childDirs[0]?.id === primary.wrapperFolderId));

    if (!shouldArchive) {
      return { archivedCount: 0, archivedItems: [] };
    }

    const targetArchiveFolderId = await this.archiveAdapter.getOrCreateTitleArchiveFolder(
      "Movies",
      canonicalFolderName,
      fallbackCategoryParentId,
    );

    let archivedCount = 0;
    const archivedItems: string[] = [];

    const wrapperFoldersToArchive = childDirs.filter((d) => d.id !== primary.wrapperFolderId);
    const archivedFolderIds = new Set(wrapperFoldersToArchive.map((d) => d.id));

    if (wrapperFoldersToArchive.length > 0) {
      const res = await this.archiveAdapter.archiveItems({
        targetArchiveDirectoryId: targetArchiveFolderId,
        items: wrapperFoldersToArchive.map((d) => ({ id: d.id, name: d.name, isFolder: true })),
        sourceDirectoryId: movieDirectoryId,
      });
      archivedCount += res.archivedCount;
      archivedItems.push(...wrapperFoldersToArchive.map((d) => d.name));
    }

    const looseRedundantFiles = redundant.filter(
      (r) => !r.wrapperFolderId || !archivedFolderIds.has(r.wrapperFolderId),
    );
    if (looseRedundantFiles.length > 0) {
      const res = await this.archiveAdapter.archiveItems({
        targetArchiveDirectoryId: targetArchiveFolderId,
        items: looseRedundantFiles.map((f) => ({ id: f.id, name: f.name, isFolder: false })),
        sourceDirectoryId: movieDirectoryId,
      });
      archivedCount += res.archivedCount;
      archivedItems.push(...looseRedundantFiles.map((f) => f.name));
    }

    return { archivedCount, archivedItems };
  }

  /**
   * Organizes a Movie directory:
   * 1. Finds all video files across root and wrapper subfolders.
   * 2. Ranks them to pick the single best version as primary.
   * 3. Moves primary file to movie directory root if nested.
   * 4. Archives all redundant version packages / files to /Mediary Scout/Archive/Movies/<TitleFolder>/
   * 5. Cleans up empty wrapper folders and junk files.
   */
  /**
   * 把主版本重命名为规范名（`Title (Year).ext`）。
   * 冲突一律跳过：重命名是破坏性操作，绝不覆盖同目录已有文件。
   */
  private async renamePrimaryMovie(input: {
    movieDirectoryId: string;
    title: string;
    year?: number | string | null | undefined;
    primary: MediaCandidateItem;
    tree: PackageTreeFile[];
  }): Promise<{ renamedTo?: string | undefined; renameConflict?: string | undefined }> {
    const targetName = canonicalMovieFileName({
      title: input.title,
      year: input.year,
      sourceName: input.primary.name,
      preserveMetadata: true,
      technicalOnly: true,
    });
    if (!targetName || targetName === input.primary.name) return {};

    const siblingNames = new Set(
      input.tree
        .map((file) => file.path)
        .filter((path) => !path.includes("/"))
        .map((path) => path.trim()),
    );
    if (siblingNames.has(targetName)) {
      this.log?.(`[MediaOrganizer] 目标文件名已存在，跳过重命名: ${targetName}`);
      return { renameConflict: targetName };
    }

    try {
      await this.storage.renameFile({
        directoryId: input.movieDirectoryId,
        fileId: input.primary.id,
        newName: targetName,
      });
      this.log?.(`[MediaOrganizer] Renamed movie: ${input.primary.name} -> ${targetName}`);
      return { renamedTo: targetName };
    } catch (err) {
      this.log?.(`[MediaOrganizer] 重命名失败（不阻断整理）: ${String(err)}`);
      return {};
    }
  }

  async organizeMovieDirectory(input: OrganizeMovieInput): Promise<OrganizeMovieResult> {
    const canonicalFolderName = mediaLibraryFolderName({
      title: input.title,
      year: input.year,
      tmdbId: input.tmdbId,
    });

    const childDirs = await this.storage.listChildDirectories(input.movieDirectoryId);
    const childDirByName = new Map(childDirs.map((d) => [d.name, d.id]));

    const tree = await this.storage.listTree({ directoryId: input.movieDirectoryId });
    if (tree.length === 0) {
      return { status: "no_media", archivedCount: 0, archivedItems: [] };
    }

    const { candidates } = this.collectCandidatesFromTree(tree, childDirByName);
    if (candidates.length === 0) {
      return { status: "no_media", archivedCount: 0, archivedItems: [] };
    }

    const { primary, redundant } = rankMovieCandidates(candidates);
    if (!primary) {
      return { status: "no_media", archivedCount: 0, archivedItems: [] };
    }

    this.log?.(`[MediaOrganizer] Selected primary movie: ${primary.name}`);

    if (primary.wrapperFolderId) {
      await this.storage.moveFiles({
        fileIds: [primary.id],
        targetDirectoryId: input.movieDirectoryId,
      });
    }

    // 电影文件同样要落到规范名（剧集侧早已如此，电影侧此前只搬不改名）。
    const { renamedTo, renameConflict } = await this.renamePrimaryMovie({
      movieDirectoryId: input.movieDirectoryId,
      title: input.title,
      year: input.year,
      primary,
      tree,
    });

    const { archivedCount, archivedItems } = await this.archiveRedundantMovieItems(
      input.movieDirectoryId,
      canonicalFolderName,
      input.fallbackCategoryParentId,
      primary,
      redundant,
      childDirs,
    );

    if (primary.wrapperFolderId) {
      try {
        await this.storage.removeDirectory(primary.wrapperFolderId);
      } catch {
        // Safe to ignore if not empty
      }
    }

    return {
      status: "organized",
      primaryMovie: primary,
      archivedCount,
      archivedItems,
      ...(renamedTo ? { renamedTo } : {}),
      ...(renameConflict ? { renameConflict } : {}),
    };
  }

  private async placePrimaryTvEpisodes(
    showDirectoryId: string,
    primary: Map<string, MediaCandidateItem>,
    titleName: string,
    stagingTree: PackageTreeFile[] = [],
  ) {
    return placePrimaryTvEpisodes({
      storage: this.storage,
      showDirectoryId,
      primary,
      titleName,
      stagingTree,
      log: this.log,
    });
  }

  private async archiveRedundantTvPackages(
    stagingDirectoryId: string,
    canonicalFolderName: string,
    category: ArchiveCategory,
    fallbackCategoryParentId: string | undefined,
    redundant: MediaCandidateItem[],
    stagingChildDirs: Array<{ id: string; name: string }>,
    extractedByWrapper: Map<string, number>,
    totalVideosByWrapper: Map<string, number>,
  ): Promise<{ archivedCount: number; archivedItems: string[] }> {
    const targetArchiveFolderId = await this.archiveAdapter.getOrCreateTitleArchiveFolder(
      category,
      canonicalFolderName,
      fallbackCategoryParentId,
    );

    let archivedCount = 0;
    const archivedItems: string[] = [];
    const handledWrapperIds = new Set<string>();

    const emptiedWrapperIds: string[] = [];
    for (const dir of stagingChildDirs) {
      const total = totalVideosByWrapper.get(dir.id) ?? 0;
      const extracted = extractedByWrapper.get(dir.id) ?? 0;

      if (total > 0 && extracted >= total) {
        // 视频全部被抽空的包装壳文件夹，收集后批量删除清理
        emptiedWrapperIds.push(dir.id);
        handledWrapperIds.add(dir.id);
      } else {
        // 含有落败多余版本或未被提取的包，整包归档到 Archive 目录
        const res = await this.archiveAdapter.archiveItems({
          targetArchiveDirectoryId: targetArchiveFolderId,
          items: [{ id: dir.id, name: dir.name, isFolder: true }],
          sourceDirectoryId: stagingDirectoryId,
        });
        archivedCount += res.archivedCount;
        archivedItems.push(dir.name);
        handledWrapperIds.add(dir.id);
      }
    }
    if (emptiedWrapperIds.length > 0) {
      await removeDirsBatchSafe(this.storage, emptiedWrapperIds);
    }

    // 处理散落（不在任何包装文件夹内）的落败视频文件
    const looseRedundantFiles = redundant.filter(
      (r) => !r.wrapperFolderId || !handledWrapperIds.has(r.wrapperFolderId),
    );
    if (looseRedundantFiles.length > 0) {
      const res = await this.archiveAdapter.archiveItems({
        targetArchiveDirectoryId: targetArchiveFolderId,
        items: looseRedundantFiles.map((f) => ({ id: f.id, name: f.name, isFolder: false })),
        sourceDirectoryId: stagingDirectoryId,
      });
      archivedCount += res.archivedCount;
      archivedItems.push(...looseRedundantFiles.map((f) => f.name));
    }

    return { archivedCount, archivedItems };
  }

  /**
   * Organizes a TV / Anime staging directory or show directory:
   * 1. Finds all video files in staging (and existing Season folders).
   * 2. Ranks candidates per episode (SxxExx) to find the best version.
   * 3. Moves primary episodes into standard Season XX folders.
   * 4. Archives redundant version packages / files to /Mediary Scout/Archive/TV(or Anime)/<TitleFolder>/
   * 5. Deletes the staging directory once clean.
   */
  /**
   * 清理「季目录内」的重复版本：每个 SxxExx 只保留一个正片，其余归档。
   *
   * 背景：多次转存/多次整理会让同一集在 Season 目录里留下
   * `S01E01.mp4` / `S01E01(1).mp4` / `S01E01(2).mp4` 这类并存文件。
   * 之前的去重只发生在 staging 目录，已落地的季目录从不复查，于是重复永久堆积。
   */
  async dedupeSeasonDirectories(input: DedupeSeasonsInput): Promise<DedupeSeasonsResult> {
    const category: ArchiveCategory = input.type === "anime" ? "Anime" : "TV";
    const canonicalFolderName = mediaLibraryFolderName({
      title: input.title,
      year: input.year,
      tmdbId: input.tmdbId,
    });

    const seasonDirs = (await this.storage.listChildDirectories(input.showDirectoryId)).filter((dir) =>
      /^Season\s+\d+$/i.test(dir.name.trim()),
    );

    let archivedCount = 0;
    const archivedItems: string[] = [];

    const seasonTrees = await mapWithConcurrency(seasonDirs, 4, async (dir) => ({
      dir,
      tree: await this.storage.listTree({ directoryId: dir.id }),
    }));
    for (const { dir, tree } of seasonTrees) {
      const videos: MediaCandidateItem[] = tree
        .map((file) => {
          const parts = file.path.split("/").filter(Boolean);
          return {
            id: file.providerFileId,
            name: parts[parts.length - 1] ?? "",
            sizeBytes: file.sizeBytes,
          };
        })
        .filter((item) => isVideoFile(item.name));
      if (videos.length === 0) continue;

      const seasonMatch = /^Season\s+(\d+)$/i.exec(dir.name.trim());
      const seasonNumber = seasonMatch?.[1] ? Number(seasonMatch[1]) : 1;
      const { primary, redundant } = rankTvCandidates(videos, seasonNumber);
      const keep = new Set(Array.from(primary.values()).map((item) => item.id));
      const toArchive = redundant.filter((item) => !keep.has(item.id));
      if (toArchive.length === 0) continue;

      const targetArchiveFolderId = await this.archiveAdapter.getOrCreateTitleArchiveFolder(
        category,
        canonicalFolderName,
        input.fallbackCategoryParentId,
      );
      const res = await this.archiveAdapter.archiveItems({
        targetArchiveDirectoryId: targetArchiveFolderId,
        items: toArchive.map((item) => ({ id: item.id, name: item.name, isFolder: false })),
        sourceDirectoryId: dir.id,
      });
      archivedCount += res.archivedCount;
      archivedItems.push(...toArchive.map((item) => `${dir.name}/${item.name}`));
    }

    return { seasonsScanned: seasonDirs.length, archivedCount, archivedItems };
  }

  /**
   * 清理残留的 staging 临时目录。
   * 含视频的目录交给 organizeStagingDirectory 处理（不在这里删），
   * 只删除「已经空掉」的残留壳，避免误删待整理内容。
   */
  async cleanupStagingDirectories(input: { showDirectoryId: string }): Promise<CleanupStagingResult> {
    const stagingDirs = (await this.storage.listChildDirectories(input.showDirectoryId)).filter((dir) =>
      dir.name.trim().toLowerCase().startsWith("staging-"),
    );

    const removed: string[] = [];
    const remaining: string[] = [];
    const probedStaging = await mapWithConcurrency(stagingDirs, 4, async (dir) => {
      try {
        const tree = await this.storage.listTree({ directoryId: dir.id });
        return { dir, tree, ok: true as const };
      } catch {
        return { dir, tree: [] as PackageTreeFile[], ok: false as const };
      }
    });
    const safeToRemove: Array<{ id: string; name: string }> = [];
    for (const { dir, tree, ok } of probedStaging) {
      if (!ok || !isSafeToRemoveStaging(tree)) {
        remaining.push(dir.name);
        continue;
      }
      safeToRemove.push(dir);
    }
    const { removedIds, failedIds } = await removeDirsBatchSafe(
      this.storage,
      safeToRemove.map((d) => d.id),
    );
    const removedSet = new Set(removedIds);
    const failedSet = new Set(failedIds);
    for (const dir of safeToRemove) {
      if (removedSet.has(dir.id) && !failedSet.has(dir.id)) removed.push(dir.name);
      else remaining.push(dir.name);
    }
    return { removed, remaining };
  }

  async organizeStagingDirectory(input: OrganizeStagingTvInput): Promise<OrganizeTvResult> {
    const category: ArchiveCategory = input.type === "anime" ? "Anime" : "TV";
    const canonicalFolderName = mediaLibraryFolderName({
      title: input.title,
      year: input.year,
      tmdbId: input.tmdbId,
    });

    const stagingChildDirs = await this.storage.listChildDirectories(input.stagingDirectoryId);
    const stagingChildByName = new Map(stagingChildDirs.map((d) => [d.name, d.id]));

    const stagingTree = await this.storage.listTree({ directoryId: input.stagingDirectoryId });
    if (stagingTree.length === 0) {
      try {
        await this.storage.removeDirectory(input.stagingDirectoryId);
      } catch {
        // ignore
      }
      return { status: "no_media", placedEpisodes: [], archivedCount: 0, archivedItems: [], stagingRemoved: true };
    }

    const { candidates: rawCandidates, totalVideosByWrapper } = this.collectCandidatesFromTree(
      stagingTree,
      stagingChildByName,
    );
    const showYear = typeof input.year === "number" && input.year > 0 ? input.year : Number(input.year) || 0;
    const candidates = rawCandidates.filter((c) => {
      const ident = candidateIdentityOf(c.name);
      if (ident.tmdbId !== null && input.tmdbId > 0 && ident.tmdbId !== input.tmdbId) return false;
      if (showYear > 0 && ident.year !== null && (ident.year < showYear - 1 || ident.year > showYear + 10)) return false;
      return true;
    });
    if (candidates.length === 0) {
      return { status: "no_media", placedEpisodes: [], archivedCount: 0, archivedItems: [], stagingRemoved: false };
    }

    const { primary, redundant } = rankTvCandidates(candidates);
    const { placedEpisodes, extractedByWrapper, renameConflicts, renameErrors } =
      await this.placePrimaryTvEpisodes(
        input.showDirectoryId,
        primary,
        input.title,
        stagingTree,
      );

    const { archivedCount, archivedItems } = await this.archiveRedundantTvPackages(
      input.stagingDirectoryId,
      canonicalFolderName,
      category,
      input.fallbackCategoryParentId,
      redundant,
      stagingChildDirs,
      extractedByWrapper,
      totalVideosByWrapper,
    );

    let stagingRemoved = false;
    try {
      const removeResult = await this.storage.removeDirectory(input.stagingDirectoryId);
      stagingRemoved = removeResult.removed;
    } catch {
      // Best-effort cleanup
    }

    return {
      status: "organized",
      placedEpisodes,
      archivedCount,
      archivedItems,
      stagingRemoved,
      ...(renameConflicts.length > 0 ? { renameConflicts } : {}),
      ...(renameErrors.length > 0 ? { renameErrors } : {}),
    };
  }
}
