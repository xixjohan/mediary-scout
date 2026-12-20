import { BoundedTtlMap } from "@media-track/shared";
import { fetchTmdbList, calculatePageWindow, normalizePageSize } from "@media-track/workflow";
import { getTmdbAccesses, getAccountScopedSettings, getCurrentAccountId } from "../../../lib/workflow-runtime";
import {
  TMDB_GENRE_MAP,
  TMDB_COUNTRY_CONFIG,
  matchesItemCountry,
  matchesItemGenre,
  matchesItemType,
  matchesItemYear,
  sortItems,
} from "../../../lib/media-filters";

export type TrendingKind = "movie" | "tv" | "anime";

export interface TrendingCard {
  tmdbId: number;
  title: string;
  year: number | null;
  posterPath: string | null;
  mediaType: "movie" | "tv";
  genreIds?: number[];
  overview?: string;
  voteAverage?: number;
  originCountry?: string[];
  originalLanguage?: string;
}

export interface DiscoverFilterParams {
  type?: string | undefined;
  country?: string | undefined;
  genre?: string | undefined;
  year?: string | undefined;
  sort?: string | undefined;
  trending?: TrendingKind | undefined;
  page?: number | undefined;
  pageSize?: number | undefined;
}

/** The three discovery feeds, aligned to the app's 电影/剧集/动漫 library types.
 *  path + query MUST match workers/tmdb-proxy TRENDING_FEEDS so the proxy serves
 *  the Cron-warmed KV entry (cacheKey = path + sorted query). */
export const TRENDING_KINDS: Record<
  TrendingKind,
  { label: string; path: string; query: Record<string, string>; mediaType: "movie" | "tv" }
> = {
  movie: { label: "热门电影", path: "trending/movie/week", query: { language: "zh-CN" }, mediaType: "movie" },
  tv: { label: "热门剧集", path: "trending/tv/week", query: { language: "zh-CN" }, mediaType: "tv" },
  anime: {
    label: "热门动漫",
    path: "discover/tv",
    query: {
      include_adult: "false",
      language: "zh-CN",
      sort_by: "popularity.desc",
      "vote_count.gte": "50",
      with_genres: "16",
      with_original_language: "ja",
    },
    mediaType: "tv",
  },
};

export const TRENDING_KIND_ORDER: TrendingKind[] = ["movie", "tv", "anime"];

/** Last-calendar-year floor (rolls yearly): the anime feed shows RECENT seasons,
 *  not TMDB's all-time-popularity classics (全职猎人1999/死神2004…). MUST match
 *  workers/tmdb-proxy handler.ts animeFirstAirDateFloor. */
export function animeFirstAirDateFloor(now: Date = new Date()): string {
  return `${now.getUTCFullYear() - 1}-01-01`;
}

/** The query for a feed, with the rolling first_air_date.gte injected for anime.
 *  MUST match workers/tmdb-proxy getTrendingFeeds for the same `now` — cacheKeyFor
 *  sorts params, so the param SET (not order) is the contract. */
export function trendingFeedQuery(kind: TrendingKind, now: Date = new Date()): Record<string, string> {
  const query = { ...TRENDING_KINDS[kind].query };
  if (kind === "anime") {
    query["first_air_date.gte"] = animeFirstAirDateFloor(now);
  }
  return query;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function yearOf(value: unknown): number | null {
  if (typeof value !== "string" || value.length < 4) return null;
  const year = Number(value.slice(0, 4));
  return Number.isFinite(year) ? year : null;
}

function extractCardTitle(item: Record<string, unknown>): string | null {
  if (typeof item.title === "string" && item.title.trim()) return item.title.trim();
  if (typeof item.name === "string" && item.name.trim()) return item.name.trim();
  return null;
}

function extractCardMetadata(card: TrendingCard, item: Record<string, unknown>): void {
  if (Array.isArray(item.genre_ids)) {
    const gids = item.genre_ids.filter((id): id is number => typeof id === "number" && Number.isFinite(id));
    if (gids.length > 0) card.genreIds = gids;
  }
  if (typeof item.overview === "string" && item.overview.trim()) {
    card.overview = item.overview.trim();
  }
  if (typeof item.vote_average === "number" && Number.isFinite(item.vote_average)) {
    card.voteAverage = item.vote_average;
  }
  if (Array.isArray(item.origin_country)) {
    const countries = item.origin_country.filter((c): c is string => typeof c === "string");
    if (countries.length > 0) card.originCountry = countries;
  }
  if (typeof item.original_language === "string") {
    card.originalLanguage = item.original_language;
  }
}

function extractCard(item: unknown, mediaType: "movie" | "tv"): TrendingCard | null {
  if (!isRecord(item)) return null;
  const tmdbId = typeof item.id === "number" ? item.id : null;
  const title = extractCardTitle(item);
  if (tmdbId === null || !title) return null;

  const poster = typeof item.poster_path === "string" ? item.poster_path : null;
  const card: TrendingCard = {
    tmdbId,
    title,
    year: yearOf(item.release_date) ?? yearOf(item.first_air_date),
    posterPath: poster,
    mediaType,
  };
  extractCardMetadata(card, item);
  return card;
}

/** Pure: TMDB list body → cards. Tolerates movie(title/release_date) and
 *  tv(name/first_air_date); drops idless/titleless rows; [] on any bad shape. */
export function mapTrendingResults(raw: unknown, kind: TrendingKind): TrendingCard[] {
  const results = isRecord(raw) && Array.isArray(raw.results) ? raw.results : [];
  const mediaType = TRENDING_KINDS[kind].mediaType;
  const cards: TrendingCard[] = [];
  for (const item of results) {
    const card = extractCard(item, mediaType);
    if (card) cards.push(card);
  }
  return cards;
}

export async function fetchFeedCards(
  accesses: unknown,
  kind: TrendingKind,
  page = 1,
  deadAccesses = new Set<string>(),
): Promise<TrendingCard[]> {
  try {
    const query = trendingFeedQuery(kind);
    if (page > 1) {
      query.page = String(page);
    }
    const raw = await fetchTmdbList(
      accesses as Parameters<typeof fetchTmdbList>[0],
      TRENDING_KINDS[kind].path,
      query,
      { deadAccesses },
    );
    return mapTrendingResults(raw, kind);
  } catch (err) {
    console.warn(`[trending] fetchFeedCards(${kind}, page=${page}) failed:`, err instanceof Error ? err.message : String(err));
    return [];
  }
}

export type DiscoverFeedStatus = "ok" | "timeout" | "error";

export interface DiscoverFeedResult {
  cards: TrendingCard[];
  status: DiscoverFeedStatus;
}

const TRENDING_CACHE_TTL_MS = 15 * 60 * 1000;
const TRENDING_FAILURE_BACKOFF_MS = 15 * 1000;
const TRENDING_FETCH_TIMEOUT_MS = 5000;
const DISCOVER_FETCH_TIMEOUT_MS = 10_000;
const discoverFeedCache = new BoundedTtlMap<string, TrendingCard[]>({
  maxEntries: 100,
  ttlMs: TRENDING_CACHE_TTL_MS,
});
const trendingFeedCache = new BoundedTtlMap<string, TrendingCard[]>({
  maxEntries: 30,
  ttlMs: TRENDING_CACHE_TTL_MS,
});

function withFeedTimeout<T>(task: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), timeoutMs);
  });
  return Promise.race([task, timeoutPromise]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** Fetch + map one feed. Any failure → [] (silent degrade; the row hides and the
 *  search page falls back to its original empty state). Never throws. */
export async function getTrending(kind: TrendingKind): Promise<TrendingCard[]> {
  try {
    const accountId = await getCurrentAccountId();
    const cacheKey = `${accountId}:${kind}`;
    const cached = trendingFeedCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const accesses = await getTmdbAccesses(getAccountScopedSettings(accountId));
    const cards = await withFeedTimeout(fetchFeedCards(accesses, kind), TRENDING_FETCH_TIMEOUT_MS, []);
    const sliced = cards.slice(0, 12);
    trendingFeedCache.set(
      cacheKey,
      sliced,
      sliced.length > 0 ? TRENDING_CACHE_TTL_MS : TRENDING_FAILURE_BACKOFF_MS,
    );
    return sliced;
  } catch (err) {
    console.warn(`[trending] getTrending(${kind}) failed:`, err instanceof Error ? err.message : String(err));
    return [];
  }
}

function interleaveFeeds(feeds: TrendingCard[][]): TrendingCard[] {
  const seen = new Set<string>();
  const merged: TrendingCard[] = [];
  const maxLen = Math.max(...feeds.map((f) => f.length), 0);
  for (let i = 0; i < maxLen; i++) {
    for (const list of feeds) {
      const item = list[i];
      if (item) {
        const key = `${item.mediaType}_${item.tmdbId}`;
        if (!seen.has(key)) {
          seen.add(key);
          merged.push(item);
        }
      }
    }
  }
  return merged;
}

function applyYearRange(query: Record<string, string>, mediaType: "movie" | "tv", year: string): void {
  const gteKey = mediaType === "movie" ? "primary_release_date.gte" : "first_air_date.gte";
  const lteKey = mediaType === "movie" ? "primary_release_date.lte" : "first_air_date.lte";
  const yearKey = mediaType === "movie" ? "primary_release_year" : "first_air_date_year";

  if (year === "2020s") {
    query[gteKey] = "2020-01-01";
    query[lteKey] = "2029-12-31";
  } else if (year === "2010s") {
    query[gteKey] = "2010-01-01";
    query[lteKey] = "2019-12-31";
  } else if (year === "2000s") {
    query[gteKey] = "2000-01-01";
    query[lteKey] = "2009-12-31";
  } else if (year === "90s") {
    query[gteKey] = "1990-01-01";
    query[lteKey] = "1999-12-31";
  } else if (year === "80s") {
    query[lteKey] = "1989-12-31";
  } else {
    query[yearKey] = year;
  }
}

function applySortOption(
  query: Record<string, string>,
  mediaType: "movie" | "tv",
  sort?: string,
): void {
  if (sort === "rating") {
    query["sort_by"] = "vote_average.desc";
    query["vote_count.gte"] = mediaType === "movie" ? "100" : "50";
  } else if (sort === "release") {
    query["sort_by"] = mediaType === "movie" ? "primary_release_date.desc" : "first_air_date.desc";
  } else {
    query["sort_by"] = "popularity.desc";
  }
}

function applyCountryOption(query: Record<string, string>, country?: string): void {
  if (!country || country === "all") return;
  const cfg = TMDB_COUNTRY_CONFIG[country];
  if (cfg && cfg.code) {
    query["with_origin_country"] = cfg.code;
  }
}

function resolveGenreQuery(
  mediaType: "movie" | "tv",
  params?: DiscoverFilterParams,
): string | undefined {
  const ids: number[] = [];
  if (params?.type === "documentary") {
    ids.push(99);
  } else if (params?.type === "variety" && mediaType === "tv") {
    ids.push(10764, 10767);
  } else if (params?.type === "anime") {
    ids.push(16);
  }
  if (params?.genre && params.genre !== "all") {
    const genreIds = TMDB_GENRE_MAP[params.genre];
    if (genreIds) {
      ids.push(...genreIds);
    }
  }
  return ids.length > 0 ? Array.from(new Set(ids)).join("|") : undefined;
}

export function buildDiscoverQuery(
  mediaType: "movie" | "tv",
  params?: DiscoverFilterParams,
): Record<string, string> {
  const query: Record<string, string> = {
    language: "zh-CN",
    include_adult: "false",
  };

  applySortOption(query, mediaType, params?.sort);

  if (params?.page && params.page > 1) {
    query["page"] = String(params.page);
  }

  const withGenres = resolveGenreQuery(mediaType, params);
  if (withGenres) {
    query["with_genres"] = withGenres;
  }

  if (params?.country && params.country !== "all") {
    applyCountryOption(query, params.country);
  } else if (params?.type === "anime") {
    query["with_original_language"] = "ja|zh|ko";
  }

  if (params?.year && params.year !== "all") {
    applyYearRange(query, mediaType, params.year);
  }

  return query;
}

async function fetchDiscoverCardsWithStatus(
  accesses: unknown,
  mediaType: "movie" | "tv",
  params?: DiscoverFilterParams,
  deadAccesses = new Set<string>(),
): Promise<DiscoverFeedResult> {
  try {
    const path = mediaType === "movie" ? "discover/movie" : "discover/tv";
    const page = params?.page ?? 1;
    const pageSize = normalizePageSize(params?.pageSize);
    const { startPage, endPage, sliceStart, sliceEnd } = calculatePageWindow(page, pageSize, 20);

    const pageNumbers: number[] = [];
    for (let p = startPage; p <= endPage; p++) {
      pageNumbers.push(p);
    }

    const settled = await Promise.allSettled(
      pageNumbers.map((p) => {
        const query = buildDiscoverQuery(mediaType, { ...params, page: p });
        return fetchTmdbList(accesses as Parameters<typeof fetchTmdbList>[0], path, query, { deadAccesses });
      }),
    );

    const fulfilled = settled.filter(
      (item): item is PromiseFulfilledResult<unknown> => item.status === "fulfilled",
    );
    const allCards = fulfilled.flatMap((res) =>
      mapTrendingResults(res.value, mediaType === "movie" ? "movie" : "tv"),
    );

    if (fulfilled.length === 0 && settled.length > 0) {
      const rejected = settled.find((item): item is PromiseRejectedResult => item.status === "rejected");
      const msg = String(rejected?.reason ?? "");
      return { cards: [], status: /timeout|abort/i.test(msg) ? "timeout" : "error" };
    }

    return { cards: allCards.slice(sliceStart, sliceEnd), status: "ok" };
  } catch (error) {
    const msg = String(error ?? "");
    return { cards: [], status: /timeout|abort/i.test(msg) ? "timeout" : "error" };
  }
}

export async function fetchDiscoverCards(
  accesses: unknown,
  mediaType: "movie" | "tv",
  params?: DiscoverFilterParams,
  deadAccesses = new Set<string>(),
): Promise<TrendingCard[]> {
  const result = await fetchDiscoverCardsWithStatus(accesses, mediaType, params, deadAccesses);
  return result.cards;
}

function hasDynamicFilter(params?: DiscoverFilterParams): boolean {
  if (!params) return false;
  return (
    (Boolean(params.country) && params.country !== "all") ||
    (Boolean(params.year) && params.year !== "all") ||
    (Boolean(params.genre) && params.genre !== "all") ||
    (Boolean(params.sort) && params.sort !== "popularity")
  );
}

function hasCustomFilter(params: DiscoverFilterParams): boolean {
  if (params.type && params.type !== "all") return true;
  if (params.country && params.country !== "all") return true;
  if (params.genre && params.genre !== "all") return true;
  if (params.year && params.year !== "all") return true;
  return Boolean(params.sort && params.sort !== "popularity");
}

function shouldServeTrendingOnly(params?: DiscoverFilterParams): boolean {
  if (!params) return false;
  const isFirstSmallPage = (params.page ?? 1) === 1 && normalizePageSize(params.pageSize) <= 20;
  if (!isFirstSmallPage || hasCustomFilter(params)) return false;
  return params.trending === "tv" || params.trending === "anime";
}

function shouldUseDiscoverFeed(filterParams?: DiscoverFilterParams): boolean {
  if (hasDynamicFilter(filterParams)) return true;
  const page = filterParams?.page ?? 1;
  const pageSize = normalizePageSize(filterParams?.pageSize);
  return page > 1 || pageSize > 20;
}

function mergeFeedStatuses(results: DiscoverFeedResult[]): DiscoverFeedStatus {
  if (results.some((r) => r.cards.length > 0)) return "ok";
  if (results.some((r) => r.status === "timeout")) return "timeout";
  if (results.some((r) => r.status === "error")) return "error";
  return "ok";
}

function perTypeParamsForInterleave(filterParams?: DiscoverFilterParams): DiscoverFilterParams | undefined {
  if (!filterParams) return undefined;
  if ((filterParams.page ?? 1) !== 1) return filterParams;
  // Interleaving movie + tv page 1 already yields up to 40 items (> default pageSize 30),
  // avoiding doubling proxy load with unnecessary page=2 requests.
  return { ...filterParams, pageSize: Math.min(normalizePageSize(filterParams.pageSize), 20) };
}

async function fetchMediaFeed(
  accesses: unknown,
  mediaType: "movie" | "tv",
  filterParams?: DiscoverFilterParams,
  deadAccesses = new Set<string>(),
): Promise<DiscoverFeedResult> {
  if (shouldUseDiscoverFeed(filterParams)) {
    return fetchDiscoverCardsWithStatus(accesses, mediaType, filterParams, deadAccesses);
  }
  const cards = await fetchFeedCards(accesses, mediaType, filterParams?.page ?? 1, deadAccesses);
  return { cards, status: "ok" };
}

async function fetchTypedFeedCards(
  accesses: unknown,
  filterParams?: DiscoverFilterParams,
  deadAccesses = new Set<string>(),
): Promise<DiscoverFeedResult | null> {
  const type = filterParams?.type;
  if (!type || type === "all") return null;

  if (type === "documentary" || type === "anime") {
    const perType = perTypeParamsForInterleave(filterParams);
    const [movieRes, tvRes] = await Promise.all([
      fetchDiscoverCardsWithStatus(accesses, "movie", perType, deadAccesses),
      fetchDiscoverCardsWithStatus(accesses, "tv", perType, deadAccesses),
    ]);
    return {
      cards: interleaveFeeds([movieRes.cards, tvRes.cards]),
      status: mergeFeedStatuses([movieRes, tvRes]),
    };
  }
  if (type === "variety") {
    return fetchDiscoverCardsWithStatus(accesses, "tv", filterParams, deadAccesses);
  }
  if (type === "movie" || type === "tv") {
    return fetchMediaFeed(accesses, type, filterParams, deadAccesses);
  }
  return null;
}

async function fetchRawFeedPool(
  accesses: unknown,
  filterParams?: DiscoverFilterParams,
): Promise<DiscoverFeedResult> {
  const deadAccesses = new Set<string>();
  const typedResult = await fetchTypedFeedCards(accesses, filterParams, deadAccesses);
  if (typedResult !== null) {
    return typedResult;
  }

  const page = filterParams?.page ?? 1;

  if (hasDynamicFilter(filterParams)) {
    const perType = perTypeParamsForInterleave(filterParams);
    const [movieRes, tvRes] = await Promise.all([
      fetchDiscoverCardsWithStatus(accesses, "movie", perType, deadAccesses),
      fetchDiscoverCardsWithStatus(accesses, "tv", perType, deadAccesses),
    ]);
    return {
      cards: interleaveFeeds([movieRes.cards, tvRes.cards]),
      status: mergeFeedStatuses([movieRes, tvRes]),
    };
  }

  if (shouldServeTrendingOnly(filterParams) && filterParams?.trending) {
    const cards = await fetchFeedCards(accesses, filterParams.trending, page, deadAccesses);
    return { cards, status: "ok" };
  }

  const [movieCards, tvCards, animeCards] = await Promise.all([
    fetchFeedCards(accesses, "movie", page, deadAccesses),
    fetchFeedCards(accesses, "tv", page, deadAccesses),
    fetchFeedCards(accesses, "anime", page, deadAccesses),
  ]);
  return { cards: interleaveFeeds([movieCards, tvCards, animeCards]), status: "ok" };
}

/**
 * 复合发现流（含上游状态）：区分“真正无匹配结果”与“TMDB/代理超时或错误”，
 * 避免上游抖动时页面误导提示“未找到符合筛选条件的作品”。
 */
function resolveDiscoverTimeoutMs(filterParams?: DiscoverFilterParams): number {
  const type = filterParams?.type;
  if (hasDynamicFilter(filterParams) || type === "documentary" || type === "variety" || type === "anime") {
    return DISCOVER_FETCH_TIMEOUT_MS;
  }
  return TRENDING_FETCH_TIMEOUT_MS;
}

function filterDiscoverCards(cards: TrendingCard[], filterParams?: DiscoverFilterParams): TrendingCard[] {
  if (!filterParams) return cards;
  return cards.filter((card) => {
    if (filterParams.type && !matchesItemType(card, filterParams.type)) return false;
    if (filterParams.country && !matchesItemCountry(card, filterParams.country)) return false;
    if (filterParams.genre && !matchesItemGenre(card, filterParams.genre)) return false;
    if (filterParams.year && !matchesItemYear(card, filterParams.year)) return false;
    return true;
  });
}

function cacheDiscoverResult(
  cacheKey: string,
  sorted: TrendingCard[],
  status: DiscoverFeedStatus,
): void {
  if (sorted.length > 0) {
    discoverFeedCache.set(cacheKey, sorted, TRENDING_CACHE_TTL_MS);
  } else if (status === "ok") {
    discoverFeedCache.set(cacheKey, [], TRENDING_FAILURE_BACKOFF_MS);
  }
}

export async function getDiscoverFeedWithMeta(
  filterParams?: DiscoverFilterParams,
  doubanMap?: Map<string, { score: number }>,
): Promise<DiscoverFeedResult> {
  try {
    const accountId = await getCurrentAccountId();
    const canCache = !doubanMap || doubanMap.size === 0;
    const cacheKey = `${accountId}:${JSON.stringify(filterParams ?? {})}`;
    const cached = canCache ? discoverFeedCache.get(cacheKey) : undefined;
    if (cached && cached.length > 0) {
      return { cards: cached, status: "ok" };
    }
    const accesses = await getTmdbAccesses(getAccountScopedSettings(accountId));
    const rawResult = await withFeedTimeout<DiscoverFeedResult>(
      fetchRawFeedPool(accesses, filterParams),
      resolveDiscoverTimeoutMs(filterParams),
      { cards: [], status: "timeout" },
    );
    const pageSize = normalizePageSize(filterParams?.pageSize);
    const filtered = filterDiscoverCards(rawResult.cards, filterParams);
    const sorted = sortItems(filtered, filterParams?.sort, doubanMap).slice(0, pageSize);
    if (canCache) cacheDiscoverResult(cacheKey, sorted, rawResult.status);
    return { cards: sorted, status: sorted.length > 0 ? "ok" : rawResult.status };
  } catch {
    return { cards: [], status: "error" };
  }
}

/**
 * 复合发现流（Discover Feed）：当搜索词为空时，根据用户在 MediaFilterBar 中选中的
 * 类型（电影/剧集/动漫/纪录片/综艺）、题材（科幻/悬疑/动作等）、年代与排序维度，
 * 从 TMDB 预热推荐流中多路召回、精准过滤与高分重排。
 */
export async function getDiscoverFeed(
  filterParams?: DiscoverFilterParams,
  doubanMap?: Map<string, { score: number }>,
): Promise<TrendingCard[]> {
  const result = await getDiscoverFeedWithMeta(filterParams, doubanMap);
  return result.cards;
}
