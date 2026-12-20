import { scoreMediaCandidate } from "../execution/media-candidate-scorer.js";
import {
  canonicalEpisodeFileName,
  episodeCodeFromFileName,
  parseEpisodeCode,
} from "../domain/episode-code.js";
import type { ResourceSnapshotV2 } from "./fake-provider.js";
import type { TaskSandbox } from "./sandbox.js";

export interface CandidateLike {
  id: string;
  title: string;
  seeders?: number;
  sizeBytes?: number;
}

export interface PackArbitrationContext {
  missingEpisodesCount: number;
  totalEpisodesCount: number;
}

/**
 * 确定性规则降级选择器（复用统一评分器 media-candidate-scorer）。
 */

export interface CandidateScoreBreakdown {
  score: number;
  matchedResolution: "4k" | "1080p" | "720p" | "other";
  hasChineseSub: boolean;
  reasons: string[];
  rejectedReason?: string | undefined;
}

export function explainCandidateScore(
  candidate: CandidateLike,
  qualityPreference = "4K",
  packContext?: PackArbitrationContext,
): CandidateScoreBreakdown {
  const unified = scoreMediaCandidate({
    title: candidate.title,
    qualityPreference,
    sizeBytes: candidate.sizeBytes,
    seeders: candidate.seeders,
    missingEpisodesCount: packContext?.missingEpisodesCount,
    totalEpisodesCount: packContext?.totalEpisodesCount,
  });
  const res = unified.parsed.resolution;
  const matchedResolution: CandidateScoreBreakdown["matchedResolution"] =
    res === "2160p" ? "4k" : res === "1080p" ? "1080p" : res === "720p" ? "720p" : "other";
  return {
    score: unified.score,
    matchedResolution,
    hasChineseSub: Boolean(unified.parsed.hasChineseSub),
    reasons: unified.breakdown.map((b) => `${b.rule}:${b.delta > 0 ? `+${b.delta}` : b.delta}`),
    ...(unified.rejectedReason ? { rejectedReason: unified.rejectedReason } : {}),
  };
}

export function scoreCandidate(
  candidate: CandidateLike,
  qualityPreference = "4K",
  packContext?: PackArbitrationContext,
): number {
  return explainCandidateScore(candidate, qualityPreference, packContext).score;
}

export function pickBestCandidate<T extends CandidateLike>(
  candidates: readonly T[],
  qualityPreference = "4K",
  packContext?: PackArbitrationContext,
): T | null {
  if (candidates.length === 0) return null;
  let bestCandidate: T | null = null;
  let highestScore = -Infinity;

  for (const c of candidates) {
    const score = scoreCandidate(c, qualityPreference, packContext);
    if (score > highestScore) {
      highestScore = score;
      bestCandidate = c;
    }
  }

  return highestScore > 0 ? bestCandidate : null;
}

const VIDEO_EXT_RE = /\.(mkv|mp4|avi|ts|mov)$/i;
const SUBTITLE_EXT_RE = /\.(ass|ssa|srt|sub|sup|vtt)$/i;

function isVideoFile(file: { path: string; isVideo?: boolean }): boolean {
  return file.isVideo === true || VIDEO_EXT_RE.test(file.path);
}

function isSubtitleFile(file: { path: string; isSubtitle?: boolean }): boolean {
  return file.isSubtitle === true || SUBTITLE_EXT_RE.test(file.path);
}

function fileStemOf(filePath: string): string {
  const base = basenameOf(filePath);
  const dot = base.lastIndexOf(".");
  return (dot > 0 ? base.slice(0, dot) : base).toLowerCase();
}

type TransferResultShape = {
  systemicBlock?: { reason?: string };
  attempt?: { status?: string; providerMessage?: string; materializedFileIds?: ReadonlyArray<unknown> };
  staging?: ReadonlyArray<unknown>;
};

function extractFailedAttemptReason(res: TransferResultShape): string | null {
  const attempt = res.attempt;
  if (!attempt || attempt.status !== "failed") return null;
  const stagingCount = res.staging?.length ?? 0;
  const materializedCount = attempt.materializedFileIds?.length ?? 0;
  if (stagingCount > 0 || materializedCount > 0) return null;
  return attempt.providerMessage?.trim() || "转存失败且暂存目录无文件落盘";
}

function transferResultFailedWithNoFiles(transferResult: unknown): string | null {
  if (!transferResult || typeof transferResult !== "object") return null;
  const res = transferResult as TransferResultShape;
  if (res.systemicBlock) {
    return res.systemicBlock.reason?.trim() || "网盘账号存在系统性限制，转存失败";
  }
  return extractFailedAttemptReason(res);
}

async function handleMovieMedia(
  sandbox: TaskSandbox,
): Promise<{ success: boolean; reason?: string }> {
  let flattenResult: { movie?: ReadonlyArray<{ path: string; isVideo?: boolean }> } | undefined;
  if (typeof sandbox.flattenMovie === "function") {
    try {
      flattenResult = await sandbox.flattenMovie();
    } catch (err) {
      return {
        success: false,
        reason: err instanceof Error ? err.message : "电影目录整理失败",
      };
    }
  }

  let movieFiles: ReadonlyArray<{ path: string; isVideo?: boolean }> | undefined =
    flattenResult && Array.isArray(flattenResult.movie) ? flattenResult.movie : undefined;
  if (movieFiles === undefined && typeof sandbox.inspectStaging === "function") {
    try {
      const staging = await sandbox.inspectStaging();
      if (Array.isArray(staging)) {
        movieFiles = staging;
      }
    } catch {
      // inspectStaging unavailable or failed; handled below only when confirmed empty
    }
  }
  if (movieFiles !== undefined && !movieFiles.some((f) => isVideoFile(f))) {
    return { success: false, reason: "转存整理后未发现可用电影视频文件，未标记已获取" };
  }

  await sandbox.markObtained({ codes: ["MOVIE"] });
  await sandbox.finish();
  return { success: true };
}

function basenameOf(filePath: string): string {
  return filePath.split(/[\\/]/).pop() ?? filePath;
}

async function performEpisodeRenames(
  sandbox: TaskSandbox,
  videoFiles: Array<{ id: string; path: string; episodeCode: string }>,
  title: string,
  season: number,
): Promise<void> {
  if (typeof sandbox.renameTargetFiles !== "function") return;
  try {
    const renames: Array<{ fileId: string; newName: string }> = [];
    for (const vf of videoFiles) {
      const fileName = basenameOf(vf.path);
      const newName = canonicalEpisodeFileName({
        title,
        episodeCode: vf.episodeCode,
        sourceName: fileName,
        preserveMetadata: true,
      });
      if (newName && newName !== fileName) {
        renames.push({ fileId: vf.id, newName });
      }
    }
    if (renames.length > 0) {
      await sandbox.renameTargetFiles({ renames, season });
    }
  } catch (err) {
    // 重命名异常安全略过，绝不阻断主流程
    console.warn("[DeterministicSelector] renameTargetFiles failed:", err);
  }
}

interface ParsedEpisodeVideo {
  id: string;
  path: string;
  episodeCode: string;
  season: number;
}

type SeasonGroup = {
  videos: Array<{ id: string; path: string; episodeCode: string }>;
  fileIds: string[];
};

function collectParsedVideos(
  staging: ReadonlyArray<{ id: string; path: string; isVideo?: boolean }>,
  targetSeason: number,
): ParsedEpisodeVideo[] {
  const parsedVideos: ParsedEpisodeVideo[] = [];
  for (const file of staging) {
    if (!isVideoFile(file)) continue;
    const code = episodeCodeFromFileName(basenameOf(file.path), targetSeason);
    if (!code) continue; // 不再按数组下标伪造 S01E01/S01E02
    const season = parseEpisodeCode(code)?.seasonNumber ?? targetSeason;
    parsedVideos.push({ id: file.id, path: file.path, episodeCode: code, season });
  }
  return parsedVideos;
}

function groupVideosBySeason(parsedVideos: readonly ParsedEpisodeVideo[]): {
  seasonGroups: Map<number, SeasonGroup>;
  codeToSeason: Map<string, number>;
  stemToSeason: Map<string, number>;
} {
  const seasonGroups = new Map<number, SeasonGroup>();
  const codeToSeason = new Map<string, number>();
  const stemToSeason = new Map<string, number>();

  for (const pv of parsedVideos) {
    const group = seasonGroups.get(pv.season) ?? { videos: [], fileIds: [] };
    group.videos.push({ id: pv.id, path: pv.path, episodeCode: pv.episodeCode });
    group.fileIds.push(pv.id);
    seasonGroups.set(pv.season, group);
    codeToSeason.set(pv.episodeCode, pv.season);
    stemToSeason.set(fileStemOf(pv.path), pv.season);
  }
  return { seasonGroups, codeToSeason, stemToSeason };
}

function matchSubtitleSeason(
  filePath: string,
  codeToSeason: Map<string, number>,
  stemToSeason: Map<string, number>,
  onlySeason: number | undefined,
  targetSeason: number,
): number | undefined {
  const subCode = episodeCodeFromFileName(basenameOf(filePath), onlySeason ?? targetSeason);
  const byCode = subCode ? codeToSeason.get(subCode) : undefined;
  if (byCode !== undefined) return byCode;

  const subStem = fileStemOf(filePath);
  for (const [stem, s] of stemToSeason) {
    if (subStem === stem || subStem.startsWith(`${stem}.`)) {
      return s;
    }
  }
  return onlySeason;
}

function attachMatchingSubtitles(
  staging: ReadonlyArray<{ id: string; path: string; isSubtitle?: boolean }>,
  seasonGroups: Map<number, SeasonGroup>,
  codeToSeason: Map<string, number>,
  stemToSeason: Map<string, number>,
  targetSeason: number,
): void {
  // 保留并随对应视频一起迁入季目录的有效字幕文件（不再在移动前丢弃）
  const onlySeason = seasonGroups.size === 1 ? [...seasonGroups.keys()][0] : undefined;
  for (const file of staging) {
    if (!isSubtitleFile(file)) continue;
    const matchedSeason = matchSubtitleSeason(
      file.path,
      codeToSeason,
      stemToSeason,
      onlySeason,
      targetSeason,
    );
    if (matchedSeason !== undefined) {
      seasonGroups.get(matchedSeason)?.fileIds.push(file.id);
    }
  }
}

async function organizeMediaAfterTransfer(
  sandbox: TaskSandbox,
  isMovie: boolean,
  preferredTitle?: string,
  targetSeason = 1,
): Promise<{ success: boolean; reason?: string }> {
  if (isMovie) {
    return handleMovieMedia(sandbox);
  }

  const staging = await sandbox.inspectStaging();
  const parsedVideos = collectParsedVideos(staging, targetSeason);
  if (parsedVideos.length === 0) {
    return { success: false, reason: "未能从转存视频文件名解析出有效剧集编号" };
  }

  const { seasonGroups, codeToSeason, stemToSeason } = groupVideosBySeason(parsedVideos);
  attachMatchingSubtitles(staging, seasonGroups, codeToSeason, stemToSeason, targetSeason);

  const moves = [...seasonGroups.entries()].map(([season, group]) => ({
    season,
    fileIds: group.fileIds,
  }));
  await sandbox.moveToSeason({ moves });

  const title = sandbox.getPrimaryTitle?.() || preferredTitle || "Video";
  for (const [season, group] of seasonGroups) {
    await performEpisodeRenames(sandbox, group.videos, title, season);
  }

  await sandbox.markObtained({
    codes: parsedVideos.map((pv) => pv.episodeCode),
  });

  try {
    await sandbox.discardStaging?.();
  } catch {
    // 暂存清空保护略过
  }
  await sandbox.finish();
  return { success: true };
}

async function resolveSnapshots(sandbox: TaskSandbox, keyword?: string): Promise<readonly ResourceSnapshotV2[]> {
  let snapshots = sandbox.getObservedSnapshots?.() ?? [];
  if (snapshots.length === 0 && keyword?.trim()) {
    try {
      await sandbox.searchResources(keyword.trim());
      snapshots = sandbox.getObservedSnapshots?.() ?? [];
    } catch {
      // 搜索失败忽略
    }
  }
  return snapshots;
}

/**
 * 执行确定性规则降级转存流程。
 */
export async function executeDeterministicFallback(
  sandbox: TaskSandbox,
  options: {
    movie: boolean;
    qualityPreference?: string;
    keyword?: string;
    season?: number;
    packContext?: PackArbitrationContext;
    preferredCandidate?: { snapshotId: string; candidateId: string };
  },
): Promise<{ success: boolean; candidateTitle?: string; reason?: string }> {
  try {
    const snapshots = await resolveSnapshots(sandbox, options.keyword);
    if (snapshots.length === 0) {
      return { success: false, reason: "沙盒内暂无可用的资源快照进行规则降级" };
    }

    const allCandidates = snapshots.flatMap((snap) =>
      snap.candidates.map((cand) => ({ snapshot: snap, candidate: cand })),
    );
    if (allCandidates.length === 0) {
      return { success: false, reason: "快照中候选资源为空" };
    }

    const matched = options.preferredCandidate
      ? allCandidates.find(
          (i) =>
            i.snapshot.id === options.preferredCandidate!.snapshotId &&
            i.candidate.id === options.preferredCandidate!.candidateId,
        )
      : (() => {
          const best = pickBestCandidate(
            allCandidates.map((i) => i.candidate),
            options.qualityPreference ?? "4K",
            options.packContext,
          );
          return best ? allCandidates.find((i) => i.candidate.id === best.id) : undefined;
        })();
    if (!matched) {
      return { success: false, reason: "未找到评分合格的候选资源" };
    }
    const best = matched.candidate;

    const transferResult = await sandbox.transferCandidate({
      snapshotId: matched.snapshot.id,
      candidateId: best.id,
    });
    const transferError = transferResultFailedWithNoFiles(transferResult);
    if (transferError) {
      return { success: false, reason: transferError };
    }

    const organized = await organizeMediaAfterTransfer(
      sandbox,
      options.movie,
      options.keyword,
      options.season ?? 1,
    );
    if (!organized.success) {
      return { success: false, reason: organized.reason ?? "转存后整理失败" };
    }

    return { success: true, candidateTitle: best.title };
  } catch (err) {
    return { success: false, reason: err instanceof Error ? err.message : String(err) };
  }
}
