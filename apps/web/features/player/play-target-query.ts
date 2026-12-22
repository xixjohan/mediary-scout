import { normalizePlayTargetEpisodeCode, type PlayTargetMediaType } from "@media-track/workflow";

export interface ParsedPlayTargetQuery {
  tmdbId: number;
  mediaType: PlayTargetMediaType;
  season?: number;
  episode?: string;
  storageId?: string;
}

export type ParsePlayTargetResult =
  | { ok: true; query: ParsedPlayTargetQuery }
  | { ok: false; error: string };

const MEDIA_TYPES = new Set<PlayTargetMediaType>(["movie", "tv", "anime"]);

function parseTmdbId(params: URLSearchParams): number | null {
  const rawTmdbId = params.get("tmdbId")?.trim() ?? "";
  if (!/^\d+$/.test(rawTmdbId)) return null;
  const tmdbId = Number(rawTmdbId);
  if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) return null;
  return tmdbId;
}

function parseMediaType(params: URLSearchParams): PlayTargetMediaType | null {
  const rawMediaType = (params.get("mediaType") ?? params.get("t") ?? "").trim().toLowerCase();
  if (!MEDIA_TYPES.has(rawMediaType as PlayTargetMediaType)) return null;
  return rawMediaType as PlayTargetMediaType;
}

function parseStorageId(params: URLSearchParams): string | undefined {
  const storageRaw = params.get("w")?.trim();
  return storageRaw ? storageRaw : undefined;
}

function parseSeason(params: URLSearchParams): number | null {
  const rawSeason = params.get("season")?.trim() ?? "";
  if (!/^\d{1,2}$/.test(rawSeason)) return null;
  const season = Number(rawSeason);
  if (!Number.isInteger(season) || season < 0) return null;
  return season;
}

type EpisodeParseResult =
  | { ok: true; episode: string }
  | { ok: false; error: string };

function parseEpisode(params: URLSearchParams, season: number): EpisodeParseResult {
  const rawEpisode = params.get("episode")?.trim() ?? "";
  if (!rawEpisode) {
    return { ok: false, error: "episode 不能为空（支持集号数字或 SxxExx）" };
  }
  const episode = normalizePlayTargetEpisodeCode(season, rawEpisode);
  if (!episode) {
    return { ok: false, error: "episode 格式无效（支持正整数集号或与 season 匹配的 SxxExx）" };
  }
  return { ok: true, episode };
}

/**
 * 解析 GET /api/show/play-target 查询参数（纯函数，便于单测）。
 * 严格校验 tmdbId、mediaType、季/集编号，避免模糊输入导致播错集。
 */
export function parsePlayTargetSearchParams(params: URLSearchParams): ParsePlayTargetResult {
  const tmdbId = parseTmdbId(params);
  if (tmdbId === null) {
    return { ok: false, error: "tmdbId 必须为正整数" };
  }

  const mediaType = parseMediaType(params);
  if (!mediaType) {
    return { ok: false, error: "mediaType 必须为 movie / tv / anime 之一" };
  }

  const storageId = parseStorageId(params);

  if (mediaType === "movie") {
    return {
      ok: true,
      query: {
        tmdbId,
        mediaType,
        ...(storageId ? { storageId } : {}),
      },
    };
  }

  const season = parseSeason(params);
  if (season === null) {
    return { ok: false, error: "season 必须为非负整数" };
  }

  const episodeResult = parseEpisode(params, season);
  if (!episodeResult.ok) {
    return { ok: false, error: episodeResult.error };
  }

  return {
    ok: true,
    query: {
      tmdbId,
      mediaType,
      season,
      episode: episodeResult.episode,
      ...(storageId ? { storageId } : {}),
    },
  };
}
