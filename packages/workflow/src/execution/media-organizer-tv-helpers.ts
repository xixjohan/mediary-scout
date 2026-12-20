import type { StorageExecutor } from "../domain/ports.js";
import type { PackageTreeFile } from "../domain/domain.js";
import type { MediaCandidateItem } from "./version-ranker.js";
import {
  parseEpisodeCode,
  canonicalEpisodeFileName,
  normalizeSubtitleSuffix,
} from "../domain/episode-code.js";

export interface RenameFailure {
  fileId: string;
  from: string;
  to: string;
  error: string;
}

export const SUBTITLE_EXTENSIONS = new Set(["srt", "ass", "ssa", "vtt", "sub", "idx", "sup"]);

function splitPathParts(filePath: string): { dirPrefix: string; fileName: string } {
  const normalized = filePath.replace(/\\/g, "/");
  const lastSlash = normalized.lastIndexOf("/");
  if (lastSlash === -1) return { dirPrefix: "", fileName: normalized };
  return {
    dirPrefix: normalized.slice(0, lastSlash),
    fileName: normalized.slice(lastSlash + 1),
  };
}

export function stripLastExtension(fileName: string): { stem: string; ext: string } {
  const match = /^(.+?)(\.[A-Za-z0-9]+)$/.exec(fileName);
  if (!match?.[1] || !match[2]) return { stem: fileName, ext: "" };
  return { stem: match[1], ext: match[2] };
}

export function isSubtitleFile(fileName: string): boolean {
  const ext = fileName.split(".").pop()?.toLowerCase();
  return ext !== undefined && SUBTITLE_EXTENSIONS.has(ext);
}

interface SidecarSubtitle {
  id: string;
  name: string;
  suffix: string;
}

function findMatchingSidecarSubtitles(
  stagingTree: PackageTreeFile[],
  item: MediaCandidateItem,
): SidecarSubtitle[] {
  const expectedDir = item.wrapperFolderName ?? "";
  const { stem } = stripLastExtension(item.name);
  if (!stem) return [];
  const lowerPrefix = `${stem}.`.toLowerCase();

  const matches: SidecarSubtitle[] = [];
  for (const file of stagingTree) {
    const { dirPrefix, fileName } = splitPathParts(file.path);
    if (dirPrefix !== expectedDir) continue;
    if (!isSubtitleFile(fileName)) continue;
    if (fileName.toLowerCase().startsWith(lowerPrefix)) {
      matches.push({
        id: file.providerFileId,
        name: fileName,
        suffix: fileName.slice(stem.length),
      });
    }
  }
  return matches;
}

export async function loadSeasonSiblingNames(
  storage: StorageExecutor,
  seasonDirId: string,
  cache: Map<string, Set<string>>,
  log?: ((line: string) => void) | undefined,
): Promise<Set<string>> {
  const cached = cache.get(seasonDirId);
  if (cached) return cached;

  const names = new Set<string>();
  try {
    const tree = await storage.listTree({ directoryId: seasonDirId });
    for (const file of tree) {
      if (!file.path.includes("/")) {
        names.add(file.path.trim());
      }
    }
  } catch (err) {
    log?.(`[MediaOrganizer] 读取季目录文件列表失败（跳过预检查）: ${seasonDirId}: ${String(err)}`);
  }
  cache.set(seasonDirId, names);
  return names;
}

async function moveSidecarsWithFallback<T extends { id: string; name: string; suffix: string }>(params: {
  storage: StorageExecutor;
  sidecars: T[];
  seasonDirId: string;
  targetVideoStem: string;
  renameErrors: RenameFailure[];
  log?: ((line: string) => void) | undefined;
}): Promise<T[]> {
  const { storage, sidecars, seasonDirId, targetVideoStem, renameErrors, log } = params;
  if (sidecars.length > 1) {
    try {
      await storage.moveFiles({
        fileIds: sidecars.map((sub) => sub.id),
        targetDirectoryId: seasonDirId,
      });
      return [...sidecars];
    } catch (batchErr) {
      log?.(`[MediaOrganizer] 批量移动字幕失败，回退逐个移动: ${String(batchErr)}`);
    }
  }
  const moved: T[] = [];
  for (const sub of sidecars) {
    try {
      await storage.moveFiles({
        fileIds: [sub.id],
        targetDirectoryId: seasonDirId,
      });
      moved.push(sub);
    } catch (err) {
      log?.(`[MediaOrganizer] 移动字幕失败: ${sub.name}: ${String(err)}`);
      renameErrors.push({
        fileId: sub.id,
        from: sub.name,
        to: `${targetVideoStem}${sub.suffix}`,
        error: String(err),
      });
    }
  }
  return moved;
}

async function placeSidecarSubtitles(input: {
  storage: StorageExecutor;
  stagingTree: PackageTreeFile[];
  item: MediaCandidateItem;
  seasonDirId: string;
  actualVideoName: string;
  siblingNames: Set<string>;
  renameConflicts: string[];
  renameErrors: RenameFailure[];
  log?: ((line: string) => void) | undefined;
}): Promise<void> {
  const sidecars = findMatchingSidecarSubtitles(input.stagingTree, input.item);
  if (sidecars.length === 0) return;

  const { stem: targetVideoStem } = stripLastExtension(input.actualVideoName);
  const movedSidecars = await moveSidecarsWithFallback({
    storage: input.storage,
    sidecars,
    seasonDirId: input.seasonDirId,
    targetVideoStem,
    renameErrors: input.renameErrors,
    log: input.log,
  });

  for (const sub of movedSidecars) {
    const targetSubName = `${targetVideoStem}${normalizeSubtitleSuffix(sub.suffix)}`;
    if (!targetSubName || targetSubName === sub.name) {
      input.siblingNames.add(sub.name);
      continue;
    }
    if (input.siblingNames.has(targetSubName)) {
      input.log?.(`[MediaOrganizer] 目标字幕文件名已存在，跳过重命名: ${targetSubName}`);
      input.renameConflicts.push(targetSubName);
      input.siblingNames.add(sub.name);
      continue;
    }
    try {
      await input.storage.renameFile({
        directoryId: input.seasonDirId,
        fileId: sub.id,
        newName: targetSubName,
      });
      input.siblingNames.delete(sub.name);
      input.siblingNames.add(targetSubName);
    } catch (err) {
      input.log?.(`[MediaOrganizer] 重命名字幕失败: ${sub.name} -> ${targetSubName}: ${String(err)}`);
      input.renameErrors.push({
        fileId: sub.id,
        from: sub.name,
        to: targetSubName,
        error: String(err),
      });
    }
  }
}

async function ensureSeasonDirectory(input: {
  storage: StorageExecutor;
  showDirectoryId: string;
  seasonNumber: number;
  seasonDirMap: Map<number, string>;
  seasonSiblingCache: Map<string, Set<string>>;
}): Promise<string> {
  const existing = input.seasonDirMap.get(input.seasonNumber);
  if (existing) return existing;

  const seasonName = `Season ${String(input.seasonNumber).padStart(2, "0")}`;
  const seasonDirId = await input.storage.createDirectory({
    name: seasonName,
    parentId: input.showDirectoryId,
  });
  input.seasonDirMap.set(input.seasonNumber, seasonDirId);
  input.seasonSiblingCache.set(seasonDirId, new Set<string>());
  return seasonDirId;
}

async function renameEpisodeFile(input: {
  storage: StorageExecutor;
  item: MediaCandidateItem;
  code: string;
  titleName: string;
  seasonDirId: string;
  siblingNames: Set<string>;
  renameConflicts: string[];
  renameErrors: RenameFailure[];
  log?: ((line: string) => void) | undefined;
}): Promise<string> {
  // 规范化重命名（防同名覆盖，失败显式记录），同时保留高质量/发布组画质标签
  const canonicalName = canonicalEpisodeFileName({
    title: input.titleName,
    episodeCode: input.code,
    sourceName: input.item.name,
    preserveMetadata: true,
    technicalOnly: true,
  });
  if (!canonicalName || canonicalName === input.item.name) {
    input.siblingNames.add(input.item.name);
    return input.item.name;
  }
  if (input.siblingNames.has(canonicalName)) {
    input.log?.(`[MediaOrganizer] 目标剧集文件名已存在，跳过重命名: ${canonicalName}`);
    input.renameConflicts.push(canonicalName);
    input.siblingNames.add(input.item.name);
    return input.item.name;
  }
  try {
    await input.storage.renameFile({
      directoryId: input.seasonDirId,
      fileId: input.item.id,
      newName: canonicalName,
    });
    input.siblingNames.delete(input.item.name);
    input.siblingNames.add(canonicalName);
    return canonicalName;
  } catch (err) {
    input.log?.(`[MediaOrganizer] 剧集重命名失败: ${input.item.name} -> ${canonicalName}: ${String(err)}`);
    input.renameErrors.push({
      fileId: input.item.id,
      from: input.item.name,
      to: canonicalName,
      error: String(err),
    });
    input.siblingNames.add(input.item.name);
    return input.item.name;
  }
}

export async function placePrimaryTvEpisodes(input: {
  storage: StorageExecutor;
  showDirectoryId: string;
  primary: Map<string, MediaCandidateItem>;
  titleName: string;
  stagingTree?: PackageTreeFile[];
  log?: ((line: string) => void) | undefined;
}): Promise<{
  placedEpisodes: string[];
  extractedByWrapper: Map<string, number>;
  renameConflicts: string[];
  renameErrors: RenameFailure[];
}> {
  const stagingTree = input.stagingTree ?? [];
  const showChildDirs = await input.storage.listChildDirectories(input.showDirectoryId);
  const seasonDirMap = new Map<number, string>();
  for (const dir of showChildDirs) {
    const match = /^Season\s+(\d+)$/i.exec(dir.name);
    if (match?.[1]) {
      seasonDirMap.set(Number(match[1]), dir.id);
    }
  }

  const placedEpisodes: string[] = [];
  const extractedByWrapper = new Map<string, number>();
  const renameConflicts: string[] = [];
  const renameErrors: RenameFailure[] = [];
  const seasonSiblingCache = new Map<string, Set<string>>();

  for (const [code, item] of input.primary.entries()) {
    const parts = parseEpisodeCode(code);
    if (!parts) continue;

    const seasonDirId = await ensureSeasonDirectory({
      storage: input.storage,
      showDirectoryId: input.showDirectoryId,
      seasonNumber: parts.seasonNumber,
      seasonDirMap,
      seasonSiblingCache,
    });
    const siblingNames = await loadSeasonSiblingNames(input.storage, seasonDirId, seasonSiblingCache, input.log);

    await input.storage.moveFiles({
      fileIds: [item.id],
      targetDirectoryId: seasonDirId,
    });

    const actualVideoName = await renameEpisodeFile({
      storage: input.storage,
      item,
      code,
      titleName: input.titleName,
      seasonDirId,
      siblingNames,
      renameConflicts,
      renameErrors,
      log: input.log,
    });

    await placeSidecarSubtitles({
      storage: input.storage,
      stagingTree,
      item,
      seasonDirId,
      actualVideoName,
      siblingNames,
      renameConflicts,
      renameErrors,
      log: input.log,
    });

    placedEpisodes.push(code);
    if (item.wrapperFolderId) {
      extractedByWrapper.set(
        item.wrapperFolderId,
        (extractedByWrapper.get(item.wrapperFolderId) ?? 0) + 1,
      );
    }
  }

  return { placedEpisodes, extractedByWrapper, renameConflicts, renameErrors };
}
