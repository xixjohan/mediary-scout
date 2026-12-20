import {
  cleanupExtraDirectories,
  scanUnrecognizedMedia,
  type MediaOrganizer,
  type StorageExecutor,
  type TrackedSeasonState,
} from "@media-track/workflow";

/** 把「归档重复版本 / 清理临时与多余目录 / 规范重命名」拼成可选后缀，供整理结果文案复用。 */
export function buildCleanupSuffix(archived: number, removed: number, renamed = 0): string {
  const parts: string[] = [];
  if (archived > 0) parts.push(`归档重复版本 ${archived} 个`);
  if (removed > 0) parts.push(`清理多余目录 ${removed} 个`);
  if (renamed > 0) parts.push(`规范重命名 ${renamed} 个文件`);
  return parts.length > 0 ? `，${parts.join("，")}` : "";
}

/**
 * 整理季目录内的重复版本 + 清理残留 staging/空包装壳目录。
 *
 * 背景：多次转存/多次整理会让同一集在 Season 目录里留下
 * `S01E01.mp4` / `S01E01(1).mp4` 并存；而 staging-* 与空壳目录在失败后无人回收。
 */
export async function dedupeAndCleanupShow(input: {
  organizer: MediaOrganizer;
  storage?: Pick<StorageExecutor, "listChildDirectories" | "listTree" | "removeDirectory"> &
    Partial<Pick<StorageExecutor, "removeDirectories">>;
  title: TrackedSeasonState["title"];
  showDirectoryId: string;
  fallbackCategoryParentId?: string | undefined;
}): Promise<{ archived: number; removed: number; suffix: string }> {
  const dedupe = await input.organizer.dedupeSeasonDirectories({
    showDirectoryId: input.showDirectoryId,
    title: input.title.title,
    type: input.title.type === "anime" ? "anime" : "tv",
    year: input.title.year,
    tmdbId: input.title.tmdbId,
    fallbackCategoryParentId: input.fallbackCategoryParentId,
  });
  const cleanup = input.storage
    ? await cleanupExtraDirectories({
        storage: input.storage,
        parentDirectoryId: input.showDirectoryId,
      })
    : await input.organizer.cleanupStagingDirectories({
        showDirectoryId: input.showDirectoryId,
      });
  return {
    archived: dedupe.archivedCount,
    removed: cleanup.removed.length,
    suffix: buildCleanupSuffix(dedupe.archivedCount, cleanup.removed.length),
  };
}

/** 「N 个文件缺少扩展名未参与整理」的后缀文案；为 0 时返回空串。 */
export function buildUnrecognizedSuffix(count: number): string {
  return count > 0 ? `，另有 ${count} 个文件缺少扩展名未参与整理` : "";
}

/**
 * 扫描「缺扩展名的疑似正片」并给出结果文案后缀。
 *
 * 扫描失败不应让整理整体失败，因此这里吞掉异常并返回 0 —— 整理的主要目的
 * （对齐正片、归档冗余）已经完成，缺扩展名只是附带信息。
 */
export async function scanUnrecognizedSummary(input: {
  storage: StorageExecutor;
  showDirectoryId: string;
}): Promise<{ count: number; suffix: string }> {
  const items = await scanUnrecognizedMedia(input).catch(() => []);
  return { count: items.length, suffix: buildUnrecognizedSuffix(items.length) };
}
