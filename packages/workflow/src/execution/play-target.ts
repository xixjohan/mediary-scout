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
import { resolveLibraryEpisodeFileMatch } from "../domain/episode-file-identity.js";
import type { WorkflowScope } from "../domain/workflow-scope.js";
import type { TrackedSeasonState, WorkflowRepository } from "../persistence/repository.js";
import {
  buildUnindexedVerifiedPlayback,
  dedupeEpisodes,
  episodeCodeForQuery,
  isMovieQuery,
  isPlayableStatus,
  sortPlaybackVersions,
  targetEpisodeLabel,
  toPlaybackVersion,
} from "./playback-versions.js";
import type { PlayTargetMediaType, PlayTargetQuery } from "./playback-versions.js";

export type { PlayTargetMediaType, PlayTargetQuery } from "./playback-versions.js";

export {
  normalizePlayTargetEpisodeCode,
  sortPlaybackVersions,
  toPlaybackVersion,
} from "./playback-versions.js";

export {
  EPISODE_PARSE_CONFIDENCE_THRESHOLD,
  parseEpisodeFileIdentity,
  resolveLibraryEpisodeFileMatch,
} from "../domain/episode-file-identity.js";
export type {
  EpisodeFileParseIdentity,
  EpisodeFileParseStatus,
  LibraryEpisodeFileMatch,
} from "../domain/episode-file-identity.js";

export interface PlayTargetMediaLibraryStore {
  listLibraries(accountId: string): MediaLibrary[];
  listPathBindings(libraryId: string): LibraryPathBinding[];
  findMediaItemByTmdb(libraryId: string, tmdbId: number): LibraryMediaItem | null;
  listSeasons(mediaItemId: string): LibrarySeason[];
  listEpisodes(seasonId: string): LibraryEpisode[];
  findEpisodeByStorageFile(storageId: string, fileId: string): LibraryEpisode | null;
}

export interface IndexedLibraryPlaybackEpisode {
  seasonNumber: number;
  episodeNumber: number;
  episodeCode: string;
}

export interface IndexedLibraryPlaybackSummary {
  /** 当前范围内是否存在可播的 active 索引行（TV/anime 还需通过文件名集号校验）。 */
  playable: boolean;
  /** 仅返回季/集元数据，不携带 fileId、pickCode 或原始文件名。 */
  episodes: IndexedLibraryPlaybackEpisode[];
}

function libraryInStorageScope(
  store: PlayTargetMediaLibraryStore,
  libraryId: string,
  scopeStorageId: string | null,
): boolean {
  if (!scopeStorageId) return true;
  const bindings = store.listPathBindings(libraryId);
  return bindings.length === 0 || bindings.some((binding) => binding.storageId === scopeStorageId);
}

function findExpectedLibraryItem(
  store: PlayTargetMediaLibraryStore,
  library: MediaLibrary,
  tmdbId: number,
  movieQuery: boolean,
): LibraryMediaItem | null {
  const item = store.findMediaItemByTmdb(library.id, tmdbId);
  if (!item) return null;
  const expectedItemType = movieQuery ? "movie" : "tv";
  return item.mediaType === expectedItemType ? item : null;
}

function isScopedPlayableEpisode(episode: LibraryEpisode, scopeStorageId: string | null): boolean {
  if (scopeStorageId && episode.storageId !== scopeStorageId) return false;
  return isPlayableStatus(episode);
}

function collectIndexedEpisodes(input: {
  store: PlayTargetMediaLibraryStore;
  item: LibraryMediaItem;
  query: PlayTargetQuery;
  scopeStorageId: string | null;
  allowedSeasons: Set<number> | null;
  found: Map<string, IndexedLibraryPlaybackEpisode>;
}): boolean {
  const movieQuery = isMovieQuery(input.query);
  let moviePlayable = false;
  for (const season of input.store.listSeasons(input.item.id)) {
    if (input.allowedSeasons && !input.allowedSeasons.has(season.seasonNumber)) continue;
    for (const episode of input.store.listEpisodes(season.id)) {
      if (!isScopedPlayableEpisode(episode, input.scopeStorageId)) continue;
      if (movieQuery) {
        moviePlayable = true;
        continue;
      }
      const match = resolveLibraryEpisodeFileMatch({
        fileName: episode.fileName,
        seasonNumber: season.seasonNumber,
        mediaType: input.query.mediaType === "anime" ? "anime" : "tv",
      });
      if (!match.accepted || match.episodeNumber === null) continue;
      const episodeCode = buildEpisodeCode(season.seasonNumber, match.episodeNumber);
      input.found.set(`${season.seasonNumber}:${match.episodeNumber}`, {
        seasonNumber: season.seasonNumber,
        episodeNumber: match.episodeNumber,
        episodeCode,
      });
    }
  }
  return moviePlayable;
}

/**
 * 服务端按账号/存储范围批量查询某 TMDB 条目的已入库可播集。
 *
 * TV/anime 复用 resolveLibraryEpisodeFileMatch：即使历史索引把整季写成 E01，
 * 也只按可靠文件名映射到真实集号；ambiguous/unmatched 或动漫无显式季号时不参与入口展示。
 */
export function findIndexedLibraryPlayback(input: {
  store: PlayTargetMediaLibraryStore;
  accountId: string;
  scopeStorageId: string | null;
  tmdbId: number;
  mediaType: PlayTargetMediaType;
  seasonNumbers?: readonly number[] | undefined;
}): IndexedLibraryPlaybackSummary {
  const { store, accountId, scopeStorageId, tmdbId, mediaType, seasonNumbers } = input;
  const query: PlayTargetQuery = { tmdbId, mediaType };
  const movieQuery = isMovieQuery(query);
  const allowedSeasons = !movieQuery && seasonNumbers ? new Set(seasonNumbers) : null;
  const found = new Map<string, IndexedLibraryPlaybackEpisode>();
  let moviePlayable = false;

  for (const library of store.listLibraries(accountId)) {
    if (library.accountId !== accountId) continue;
    if (!libraryInStorageScope(store, library.id, scopeStorageId)) continue;
    const item = findExpectedLibraryItem(store, library, tmdbId, movieQuery);
    if (!item) continue;
    if (
      collectIndexedEpisodes({
        store,
        item,
        query,
        scopeStorageId,
        allowedSeasons,
        found,
      })
    ) {
      moviePlayable = true;
    }
  }

  const episodes = [...found.values()].sort(
    (a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber,
  );
  return {
    playable: movieQuery ? moviePlayable : episodes.length > 0,
    episodes,
  };
}

export interface PlayTargetRepository extends Pick<
  WorkflowRepository,
  "listTrackedSeasonStates" | "listActiveWorkflowRuns"
> {
  mediaLibraryStore: PlayTargetMediaLibraryStore;
}

export type PlayTargetSource = "tracked" | "library" | "none";

export interface PlayTargetResolution {
  status: PlaybackTargetStatus;
  title: string;
  episodeLabel?: string;
  versions: PlaybackVersion[];
  primaryEpisode: LibraryEpisode | null;
  message?: string;
  source?: PlayTargetSource | undefined;
}

function trackedStatesForQuery(states: TrackedSeasonState[], query: PlayTargetQuery): TrackedSeasonState[] {
  return states.filter((state) => {
    if (state.title.tmdbId !== query.tmdbId) return false;
    if (isMovieQuery(query)) return state.title.type === "movie";
    return state.title.type !== "movie" && state.season.seasonNumber === (query.season ?? 1);
  });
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
  rejectedIndexRows: number;
}

function episodesFromLibraryItem(
  store: PlayTargetMediaLibraryStore,
  item: LibraryMediaItem,
  query: PlayTargetQuery,
  storageId: string | null,
): { active: LibraryEpisode[]; missing: LibraryEpisode[]; rejectedIndexRows: number } {
  const seasonNumber = query.season ?? 1;
  const episodeCodeValue = episodeCodeForQuery(query);
  const parsed = episodeCodeValue ? parseEpisodeCode(episodeCodeValue) : null;

  const seasons = store.listSeasons(item.id);
  const targetSeasons = isMovieQuery(query)
    ? seasons
    : seasons.filter((season) => season.seasonNumber === seasonNumber);
  const candidates: LibraryEpisode[] = [];
  let rejectedIndexRows = 0;
  for (const season of targetSeasons) {
    for (const episode of store.listEpisodes(season.id)) {
      if (storageId && episode.storageId !== storageId) continue;
      if (!isMovieQuery(query)) {
        if (!parsed) continue;
        const match = resolveLibraryEpisodeFileMatch({
          fileName: episode.fileName,
          seasonNumber: season.seasonNumber,
          mediaType: query.mediaType === "anime" ? "anime" : "tv",
        });
        if (!match.accepted) {
          rejectedIndexRows++;
          continue;
        }
        if (match.episodeNumber !== parsed.episodeNumber) {
          continue;
        }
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
  return { active, missing, rejectedIndexRows };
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
  let rejectedIndexRows = 0;

  for (const library of store.listLibraries(accountId)) {
    if (!libraryInStorageScope(store, library.id, scopeStorageId)) continue;
    const item = findExpectedLibraryItem(store, library, query.tmdbId, isMovieQuery(query));
    if (!item) continue;

    const found = episodesFromLibraryItem(store, item, query, scopeStorageId);
    rejectedIndexRows += found.rejectedIndexRows;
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
    rejectedIndexRows,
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
  versions?: PlaybackVersion[];
  primaryEpisode?: LibraryEpisode | null;
  message?: string;
  source?: PlayTargetSource | undefined;
}): PlayTargetResolution {
  const activeEpisodes = dedupeEpisodes(input.activeEpisodes ?? []);
  const versions =
    input.versions ?? sortPlaybackVersions(activeEpisodes.map(toPlaybackVersion));
  const primaryEpisode = input.versions
    ? (input.primaryEpisode ?? null)
    : ((versions[0]?.episodeId
        ? activeEpisodes.find((episode) => episode.id === versions[0]!.episodeId)
        : null) ?? activeEpisodes[0] ?? null);
  const episodeLabel = targetEpisodeLabel(input.query);
  return {
    status: input.status,
    title: input.title,
    ...(episodeLabel ? { episodeLabel } : {}),
    versions,
    primaryEpisode,
    ...(input.message ? { message: input.message } : {}),
    ...(input.source ? { source: input.source } : {}),
  };
}

interface TrackedPlaybackRows {
  activeEpisodes: LibraryEpisode[];
  missingEpisodes: LibraryEpisode[];
  unindexedVerifiedCount: number;
  unindexedFileIds: string[];
}

function collectTrackedPlaybackRows(input: {
  store: PlayTargetMediaLibraryStore;
  tracked: { title: string; fileIds: string[] } | null;
  trackedStorageId: string | null;
}): TrackedPlaybackRows {
  const activeEpisodes: LibraryEpisode[] = [];
  const missingEpisodes: LibraryEpisode[] = [];
  const unindexedFileIds: string[] = [];
  if (!input.tracked || input.tracked.fileIds.length === 0) {
    return { activeEpisodes, missingEpisodes, unindexedVerifiedCount: 0, unindexedFileIds };
  }
  if (!input.trackedStorageId) {
    return {
      activeEpisodes,
      missingEpisodes,
      unindexedVerifiedCount: input.tracked.fileIds.length,
      unindexedFileIds: [...input.tracked.fileIds],
    };
  }
  for (const fileId of input.tracked.fileIds) {
    const row = input.store.findEpisodeByStorageFile(input.trackedStorageId, fileId);
    if (!row) {
      unindexedFileIds.push(fileId);
      continue;
    }
    if (isPlayableStatus(row)) activeEpisodes.push(row);
    else missingEpisodes.push(row);
  }
  return {
    activeEpisodes,
    missingEpisodes,
    unindexedVerifiedCount: unindexedFileIds.length,
    unindexedFileIds,
  };
}

function applyLibraryFallback(input: {
  store: PlayTargetMediaLibraryStore;
  accountId: string;
  query: PlayTargetQuery;
  scopeStorageId: string | null;
  tracked: { title: string; fileIds: string[] } | null;
  hasTrackedFiles: boolean;
  activeEpisodes: LibraryEpisode[];
  missingEpisodes: LibraryEpisode[];
}): { fallback: LibraryLookupResult; usedLibraryFallback: boolean } {
  if (input.activeEpisodes.length === 0 && !input.hasTrackedFiles) {
    const fallback = findIndexedLibraryEpisodes({
      store: input.store,
      accountId: input.accountId,
      query: input.query,
      scopeStorageId: input.scopeStorageId,
    });
    input.activeEpisodes.push(...fallback.active);
    input.missingEpisodes.push(...fallback.missing);
    return { fallback, usedLibraryFallback: fallback.active.length > 0 };
  }
  return {
    fallback: {
      title: input.tracked?.title ?? null,
      active: [],
      missing: [],
      rejectedIndexRows: 0,
    },
    usedLibraryFallback: false,
  };
}

function resolvePlayTargetSource(
  activeCount: number,
  hasTrackedFiles: boolean,
  usedLibraryFallback: boolean,
): PlayTargetSource {
  if (activeCount > 0 && hasTrackedFiles) return "tracked";
  return usedLibraryFallback ? "library" : "none";
}

async function resolveUnavailablePlayTarget(input: {
  repository: PlayTargetRepository;
  scope: WorkflowScope;
  query: PlayTargetQuery;
  trackedStates: TrackedSeasonState[];
  title: string;
  trackedTitle: string | null;
  fallback: LibraryLookupResult;
  missingEpisodes: LibraryEpisode[];
  unindexedVerifiedCount: number;
  unindexedFileIds: string[];
  trackedStorageId: string | null;
  source: PlayTargetSource;
  label: string;
}): Promise<PlayTargetResolution> {
  if (input.missingEpisodes.length > 0) {
    return toResolution({
      status: "missing_file",
      title: input.title,
      query: input.query,
      source: input.source,
      message: "影视库记录显示该集文件已缺失或被标记失效，请重新扫描影视库。",
    });
  }

  const organizing = await detectActiveRun({
    repository: input.repository,
    scope: input.scope,
    query: input.query,
    trackedStates: input.trackedStates,
  });
  if (organizing) {
    return toResolution({
      status: "organizing",
      title: input.title,
      query: input.query,
      source: input.source,
      message: "该条目正在整理或替换中，请稍后再试。",
    });
  }

  if (input.unindexedFileIds.length > 0 && input.trackedStorageId) {
    const playback = buildUnindexedVerifiedPlayback({
      query: input.query,
      title: input.title,
      label: input.label,
      seasonId: input.trackedStates[0]?.season.id ?? "",
      storageId: input.trackedStorageId,
      fileIds: input.unindexedFileIds,
    });
    if (playback.versions.length > 0) {
      return toResolution({
        status: "ok",
        title: input.title,
        query: input.query,
        versions: playback.versions,
        primaryEpisode: playback.primaryEpisode,
        source: "tracked",
      });
    }
  }

  if (input.unindexedVerifiedCount > 0) {
    return toResolution({
      status: "not_indexed",
      title: input.title,
      query: input.query,
      source: input.source,
      message: "已追踪到已获取文件，但尚未完成影视库入库索引，请稍后重试或重新扫描。",
    });
  }

  if (input.fallback.rejectedIndexRows > 0 && input.query.mediaType !== "anime") {
    return toResolution({
      status: "not_indexed",
      title: input.trackedTitle ?? input.title,
      query: input.query,
      source: input.source,
      message:
        "影视库索引中的集号无法可靠确认（可能为旧索引污染），已停止自动播放；请重新扫描或修复索引。",
    });
  }

  const notFoundMessage =
    input.query.mediaType === "anime"
      ? "未找到精确匹配的已入库文件（可能涉及绝对集数或多季编号映射），已停止猜测以避免播错集。"
      : "未找到该条目对应的已入库文件。";
  return toResolution({
    status: "not_indexed",
    title: input.trackedTitle ?? input.title,
    query: input.query,
    source: input.source,
    message: input.label ? `${notFoundMessage}（${input.label}）` : notFoundMessage,
  });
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

  const {
    activeEpisodes,
    missingEpisodes,
    unindexedVerifiedCount,
    unindexedFileIds,
  } = collectTrackedPlaybackRows({
    store,
    tracked,
    trackedStorageId,
  });
  const hasTrackedFiles = Boolean(tracked && tracked.fileIds.length > 0);

  // 追踪状态已给出版本时优先使用；只有追踪未关联任何 verifiedFileIds 时才回退到「未追踪但已入库」查询。
  const { fallback, usedLibraryFallback } = applyLibraryFallback({
    store,
    accountId: scope.accountId,
    query,
    scopeStorageId,
    tracked,
    hasTrackedFiles,
    activeEpisodes,
    missingEpisodes,
  });

  const title = fallback.title ?? tracked?.title ?? `TMDB ${query.tmdbId}`;
  const source = resolvePlayTargetSource(
    activeEpisodes.length,
    hasTrackedFiles,
    usedLibraryFallback,
  );

  if (activeEpisodes.length > 0) {
    return toResolution({ status: "ok", title, query, activeEpisodes, source });
  }

  return resolveUnavailablePlayTarget({
    repository,
    scope,
    query,
    trackedStates,
    title,
    trackedTitle: tracked?.title ?? null,
    fallback,
    missingEpisodes,
    unindexedVerifiedCount,
    unindexedFileIds,
    trackedStorageId,
    source,
    label,
  });
}
