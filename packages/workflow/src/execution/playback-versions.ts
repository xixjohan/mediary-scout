import type { LibraryEpisode, PlaybackVersion } from "@media-track/contracts";
import { episodeCode as buildEpisodeCode } from "../domain/domain.js";
import { parseEpisodeCode } from "../domain/episode-code.js";

export type PlayTargetMediaType = "movie" | "tv" | "anime";

export interface PlayTargetQuery {
  tmdbId: number;
  mediaType: PlayTargetMediaType;
  /** 仅 tv/anime 使用 */
  season?: number | undefined;
  /** 规范化后的集号（SxxExx 或数字） */
  episode?: string | number | undefined;
}

export function isMovieQuery(query: PlayTargetQuery): boolean {
  return query.mediaType === "movie";
}

export function normalizePlayTargetEpisodeCode(
  season: number,
  episode: string | number,
): string | null {
  if (typeof episode === "number") {
    if (!Number.isInteger(episode) || episode <= 0) return null;
    return buildEpisodeCode(season, episode);
  }
  const raw = episode.trim();
  if (/^\d{1,4}$/.test(raw)) {
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0) return null;
    return buildEpisodeCode(season, n);
  }
  const parsed = parseEpisodeCode(raw.toUpperCase());
  if (!parsed || parsed.seasonNumber !== season) return null;
  return buildEpisodeCode(parsed.seasonNumber, parsed.episodeNumber);
}

export function targetEpisodeLabel(query: PlayTargetQuery): string | undefined {
  if (isMovieQuery(query)) return "正片";
  const season = query.season ?? 1;
  const code = normalizePlayTargetEpisodeCode(season, query.episode ?? 1);
  return code ?? undefined;
}

export function episodeCodeForQuery(query: PlayTargetQuery): string | null {
  if (isMovieQuery(query)) return null;
  return normalizePlayTargetEpisodeCode(query.season ?? 1, query.episode ?? 1);
}

export function toPlaybackVersion(episode: LibraryEpisode): PlaybackVersion {
  return {
    episodeId: episode.id,
    storageId: episode.storageId,
    fileId: episode.fileId,
    fileName: episode.fileName,
    pickCode: episode.pickCode ?? null,
    versionTag: episode.versionTag ?? null,
    resolution: episode.resolution ?? null,
    videoCodec: episode.videoCodec ?? null,
    sizeBytes: episode.sizeBytes,
    isDefault: Boolean(episode.isDefaultVersion),
    subtitles: episode.subtitles ?? [],
  };
}

function resolutionRank(resolution: string | null | undefined): number {
  const value = (resolution ?? "").toLowerCase();
  if (/2160|4k|uhd/.test(value)) return 4;
  if (/1440/.test(value)) return 3;
  if (/1080/.test(value)) return 2;
  if (/720/.test(value)) return 1;
  if (/480|576/.test(value)) return 0;
  return -1;
}

/**
 * 版本排序：显式默认版本优先，其次分辨率、体积降序，最后用稳定字段兜底。
 * 首条即默认选中版本。
 */
export function sortPlaybackVersions(versions: PlaybackVersion[]): PlaybackVersion[] {
  return [...versions].sort((a, b) => {
    if (Boolean(a.isDefault) !== Boolean(b.isDefault)) return a.isDefault ? -1 : 1;
    const resDiff = resolutionRank(b.resolution) - resolutionRank(a.resolution);
    if (resDiff !== 0) return resDiff;
    const sizeDiff = (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0);
    if (sizeDiff !== 0) return sizeDiff;
    const tagDiff = (a.versionTag ?? "").localeCompare(b.versionTag ?? "");
    if (tagDiff !== 0) return tagDiff;
    const fileDiff = a.fileName.localeCompare(b.fileName);
    if (fileDiff !== 0) return fileDiff;
    return a.fileId.localeCompare(b.fileId);
  });
}

export function isPlayableStatus(episode: LibraryEpisode): boolean {
  return episode.status !== "missing" && episode.status !== "tombstoned";
}

export function dedupeEpisodes(episodes: LibraryEpisode[]): LibraryEpisode[] {
  const seen = new Set<string>();
  const out: LibraryEpisode[] = [];
  for (const episode of episodes) {
    const key = episode.id || `${episode.storageId}:${episode.fileId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(episode);
  }
  return out;
}


export function buildUnindexedVerifiedPlayback(input: {
  query: PlayTargetQuery;
  title: string;
  label: string;
  seasonId: string;
  storageId: string;
  fileIds: string[];
}): { versions: PlaybackVersion[]; primaryEpisode: LibraryEpisode | null } {
  const uniqueFileIds = [...new Set(input.fileIds)];
  const fileName =
    input.query.mediaType === "movie" || !input.label
      ? input.title
      : `${input.title} ${input.label}`.trim();
  const episodeNumber =
    parseEpisodeCode(episodeCodeForQuery(input.query) ?? "")?.episodeNumber ?? 0;
  const episodes: LibraryEpisode[] = uniqueFileIds.map((fileId, index) => ({
    id: `tracked_unindexed:${input.storageId}:${fileId}`,
    seasonId: input.seasonId,
    episodeNumber,
    storageId: input.storageId,
    fileId,
    fileName,
    versionTag: null,
    isDefaultVersion: index === 0,
    pickCode: null,
    sizeBytes: 0,
    videoCodec: null,
    resolution: null,
    subtitles: [],
    status: "active",
    createdAt: "",
    updatedAt: "",
  }));
  const versions = sortPlaybackVersions(episodes.map(toPlaybackVersion));
  const firstId = versions[0]?.episodeId;
  const primaryEpisode =
    (firstId ? episodes.find((episode) => episode.id === firstId) : null) ??
    episodes[0] ??
    null;
  return { versions, primaryEpisode };
}
