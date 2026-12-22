import type {
  LibraryEpisode,
  LibraryMediaItem,
  LibraryPathBinding,
  LibrarySeason,
  MediaLibrary,
  PlaybackTargetStatus,
  PlaybackVersion,
} from "@media-track/contracts";
import { episodeCode as buildEpisodeCode } from "../domain/domain.js";
import { parseEpisodeCode } from "../domain/episode-code.js";
import type { WorkflowScope } from "../domain/workflow-scope.js";
import type { TrackedSeasonState, WorkflowRepository } from "../persistence/repository.js";

export type PlayTargetMediaType = "movie" | "tv" | "anime";

export interface PlayTargetQuery {
  tmdbId: number;
  mediaType: PlayTargetMediaType;
  /** 仅 tv/anime 使用 */
  season?: number | undefined;
  /** 规范化后的集号（SxxExx 或数字） */
  episode?: string | number | undefined;
}

export interface PlayTargetMediaLibraryStore {
  listLibraries(accountId: string): MediaLibrary[];
  listPathBindings(libraryId: string): LibraryPathBinding[];
  findMediaItemByTmdb(libraryId: string, tmdbId: number): LibraryMediaItem | null;
  listSeasons(mediaItemId: string): LibrarySeason[];
  listEpisodes(seasonId: string): LibraryEpisode[];
  findEpisodeByStorageFile(storageId: string, fileId: string): LibraryEpisode | null;
}

export interface PlayTargetRepository extends Pick<
  WorkflowRepository,
  "listTrackedSeasonStates" | "listActiveWorkflowRuns"
> {
  mediaLibraryStore: PlayTargetMediaLibraryStore;
}

export interface PlayTargetResolution {
  status: PlaybackTargetStatus;
  title: string;
  episodeLabel?: string;
  versions: PlaybackVersion[];
  primaryEpisode: LibraryEpisode | null;
  message?: string;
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

function isPlayableStatus(episode: LibraryEpisode): boolean {
  return episode.status !== "missing" && episode.status !== "tombstoned";
}

function dedupeEpisodes(episodes: LibraryEpisode[]): LibraryEpisode[] {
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

function isMovieQuery(query: PlayTargetQuery): boolean {
  return query.mediaType === "movie";
}

function targetEpisodeLabel(query: PlayTargetQuery): string | undefined {
  if (isMovieQuery(query)) return "正片";
  const season = query.season ?? 1;
  const code = normalizePlayTargetEpisodeCode(season, query.episode ?? 1);
  return code ?? undefined;
}

function trackedStatesForQuery(states: TrackedSeasonState[], query: PlayTargetQuery): TrackedSeasonState[] {
  return states.filter((state) => {
    if (state.title.tmdbId !== query.tmdbId) return false;
    if (isMovieQuery(query)) return state.title.type === "movie";
    return state.title.type !== "movie" && state.season.seasonNumber === (query.season ?? 1);
  });
}

function episodeCodeForQuery(query: PlayTargetQuery): string | null {
  if (isMovieQuery(query)) return null;
  return normalizePlayTargetEpisodeCode(query.season ?? 1, query.episode ?? 1);
}

function collectTrackedEpisodeFileIds(
  states: TrackedSeasonState[],
  query: PlayTargetQuery,
): { title: string; fileIds: string[] } | null {
  if (states.length === 0) return null;
  const state = states[0]!;
  if (isMovieQuery(query)) {
    const fileIds = state.episodes.flatMap((episode) => episode.verifiedFileIds);
    return { title: state.title.title, fileIds: [...new Set(fileIds)] };
  }
  const code = episodeCodeForQuery(query);
  if (!code) return { title: state.title.title, fileIds: [] };
  const episode = state.episodes.find((item) => item.episodeCode === code);
  return { title: state.title.title, fileIds: [...new Set(episode?.verifiedFileIds ?? [])] };
}

interface LibraryLookupResult {
  title: string | null;
  active: LibraryEpisode[];
  missing: LibraryEpisode[];
}

function episodesFromLibraryItem(
  store: PlayTargetMediaLibraryStore,
  item: LibraryMediaItem,
  query: PlayTargetQuery,
  storageId: string | null,
): { active: LibraryEpisode[]; missing: LibraryEpisode[] } {
  const seasonNumber = query.season ?? 1;
  const episodeCodeValue = episodeCodeForQuery(query);
  const parsed = episodeCodeValue ? parseEpisodeCode(episodeCodeValue) : null;

  const seasons = store.listSeasons(item.id);
  const targetSeasons = isMovieQuery(query)
    ? seasons
    : seasons.filter((season) => season.seasonNumber === seasonNumber);
  const candidates: LibraryEpisode[] = [];
  for (const season of targetSeasons) {
    for (const episode of store.listEpisodes(season.id)) {
      if (storageId && episode.storageId !== storageId) continue;
      if (!isMovieQuery(query) && parsed && episode.episodeNumber !== parsed.episodeNumber) {
        continue;
      }
      candidates.push(episode);
    }
  }
  const active: LibraryEpisode[] = [];
  const missing: LibraryEpisode[] = [];
  for (const episode of dedupeEpisodes(candidates)) {
    if (isPlayableStatus(episode)) active.push(episode);
    else missing.push(episode);
  }
  return { active, missing };
}

function findIndexedLibraryEpisodes(input: {
  store: PlayTargetMediaLibraryStore;
  accountId: string;
  query: PlayTargetQuery;
  scopeStorageId: string | null;
}): LibraryLookupResult {
  const { store, accountId, query, scopeStorageId } = input;
  const active: LibraryEpisode[] = [];
  const missing: LibraryEpisode[] = [];
  let title: string | null = null;
  let firstMissingTitle: string | null = null;

  for (const library of store.listLibraries(accountId)) {
    if (scopeStorageId) {
      const bindings = store.listPathBindings(library.id);
      if (bindings.length > 0 && !bindings.some((binding) => binding.storageId === scopeStorageId)) {
        continue;
      }
    }
    const item = store.findMediaItemByTmdb(library.id, query.tmdbId);
    if (!item) continue;
    const expectedItemType = isMovieQuery(query) ? "movie" : "tv";
    if (item.mediaType !== expectedItemType) continue;

    const found = episodesFromLibraryItem(store, item, query, scopeStorageId);
    if (found.active.length > 0) {
      title = title ?? item.title;
      active.push(...found.active);
    }
    if (found.missing.length > 0) {
      firstMissingTitle = firstMissingTitle ?? item.title;
      missing.push(...found.missing);
    }
  }

  return {
    title: title ?? firstMissingTitle,
    active: dedupeEpisodes(active),
    missing: dedupeEpisodes(missing),
  };
}

function isTargetActiveRun(
  snapshot: Awaited<ReturnType<WorkflowRepository["listActiveWorkflowRuns"]>>[number],
  query: PlayTargetQuery,
  trackedSeasonId: string | null,
): boolean {
  if (snapshot.title.tmdbId !== query.tmdbId) return false;
  const runSeasonId = snapshot.workflowRun.trackedSeasonId;
  if (isMovieQuery(query)) {
    return snapshot.title.type === "movie" && runSeasonId.endsWith("_movie");
  }
  if (snapshot.title.type === "movie") return false;
  if (trackedSeasonId) return runSeasonId === trackedSeasonId;
  return runSeasonId.endsWith(`_s${query.season ?? 1}`);
}

async function detectActiveRun(input: {
  repository: PlayTargetRepository;
  scope: WorkflowScope;
  query: PlayTargetQuery;
  trackedStates: TrackedSeasonState[];
}): Promise<boolean> {
  const runs = await input.repository.listActiveWorkflowRuns(input.scope);
  const trackedSeasonId = input.trackedStates[0]?.season.id ?? null;
  return runs.some((snapshot) => isTargetActiveRun(snapshot, input.query, trackedSeasonId));
}

function toResolution(input: {
  status: PlaybackTargetStatus;
  title: string;
  query: PlayTargetQuery;
  activeEpisodes?: LibraryEpisode[];
  message?: string;
}): PlayTargetResolution {
  const activeEpisodes = dedupeEpisodes(input.activeEpisodes ?? []);
  const versions = sortPlaybackVersions(activeEpisodes.map(toPlaybackVersion));
  const primaryEpisode =
    (versions[0]?.episodeId
      ? activeEpisodes.find((episode) => episode.id === versions[0]!.episodeId)
      : null) ?? activeEpisodes[0] ?? null;
  const episodeLabel = targetEpisodeLabel(input.query);
  return {
    status: input.status,
    title: input.title,
    ...(episodeLabel ? { episodeLabel } : {}),
    versions,
    primaryEpisode,
    ...(input.message ? { message: input.message } : {}),
  };
}

export async function resolvePlayTarget(input: {
  repository: PlayTargetRepository;
  query: PlayTargetQuery;
  scope: WorkflowScope;
}): Promise<PlayTargetResolution> {
  const { repository, query, scope } = input;
  const store = repository.mediaLibraryStore;
  const scopeStorageId = scope.connectedStorageId;
  const label = targetEpisodeLabel(query) ?? "";

  const states = await repository.listTrackedSeasonStates(scope);
  const trackedStates = trackedStatesForQuery(states, query);
  const tracked = collectTrackedEpisodeFileIds(trackedStates, query);
  const trackedStorageId = scopeStorageId ?? trackedStates[0]?.connectedStorageId ?? null;

  const activeEpisodes: LibraryEpisode[] = [];
  const missingEpisodes: LibraryEpisode[] = [];
  let unindexedVerifiedCount = 0;

  if (tracked && tracked.fileIds.length > 0 && trackedStorageId) {
    for (const fileId of tracked.fileIds) {
      const row = store.findEpisodeByStorageFile(trackedStorageId, fileId);
      if (!row) {
        unindexedVerifiedCount++;
        continue;
      }
      if (isPlayableStatus(row)) activeEpisodes.push(row);
      else missingEpisodes.push(row);
    }
  } else if (tracked && tracked.fileIds.length > 0) {
    unindexedVerifiedCount = tracked.fileIds.length;
  }

  // 追踪状态已给出版本时优先使用；否则回退到「未追踪但已入库」的按作品查询。
  let fallback: LibraryLookupResult = { title: null, active: [], missing: [] };
  if (activeEpisodes.length === 0) {
    fallback = findIndexedLibraryEpisodes({
      store,
      accountId: scope.accountId,
      query,
      scopeStorageId,
    });
    activeEpisodes.push(...fallback.active);
    missingEpisodes.push(...fallback.missing);
  } else {
    // 版本已解析，标题取追踪记录。
    fallback.title = tracked?.title ?? null;
  }

  const title = fallback.title ?? tracked?.title ?? `TMDB ${query.tmdbId}`;

  if (activeEpisodes.length > 0) {
    return toResolution({ status: "ok", title, query, activeEpisodes });
  }

  if (missingEpisodes.length > 0) {
    return toResolution({
      status: "missing_file",
      title,
      query,
      message: "影视库记录显示该集文件已缺失或被标记失效，请重新扫描影视库。",
    });
  }

  const organizing = await detectActiveRun({
    repository,
    scope,
    query,
    trackedStates,
  });
  if (organizing) {
    return toResolution({
      status: "organizing",
      title,
      query,
      message: "该条目正在整理或替换中，请稍后再试。",
    });
  }

  if (unindexedVerifiedCount > 0) {
    return toResolution({
      status: "not_indexed",
      title,
      query,
      message: "已追踪到已获取文件，但尚未完成影视库入库索引，请稍后重试或重新扫描。",
    });
  }

  const notFoundMessage =
    query.mediaType === "anime"
      ? "未找到精确匹配的已入库文件（可能涉及绝对集数或多季编号映射），已停止猜测以避免播错集。"
      : "未找到该条目对应的已入库文件。";
  return toResolution({
    status: "not_indexed",
    title: tracked?.title ?? title,
    query,
    message: label ? `${notFoundMessage}（${label}）` : notFoundMessage,
  });
}
