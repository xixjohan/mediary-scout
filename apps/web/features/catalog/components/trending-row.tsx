import Link from "next/link";
import { Suspense } from "react";
import { Film, RefreshCw, Search, Star } from "lucide-react";
import { showHref } from "@media-track/workflow";
import { getDiscoverFeedWithMeta, type TrendingCard, type TrendingKind } from "../../../lib/trending";
import { getDoubanRatings } from "../core/douban-rating";
import { getInProgressTitles } from "../../../lib/title-hub";
import { getActiveWorkspaceScope, getWorkflowRepository } from "../../../lib/workflow-runtime";
import { PaginationBar } from "../../../components/ui/pagination-bar";
import { QuickSubscribeButton, type QuickSubscribeInitialState } from "./quick-subscribe-button";

const POSTER = "https://image.tmdb.org/t/p/w342";

function cardMediaTypeLabel(genreIds?: number[], mediaType?: string, title?: string): string {
  if (genreIds?.includes(16) || (title && /[\u3040-\u309F\u30A0-\u30FF]/.test(title))) {
    return "动漫";
  }
  if (genreIds?.includes(99)) {
    return "纪录片";
  }
  return mediaType === "movie" ? "电影" : "剧集";
}

function isFilterSpecified(p?: { type?: string; country?: string; genre?: string; year?: string; sort?: string; page?: number }): boolean {
  if (!p) return false;
  if (p.type && p.type !== "all") return true;
  if (p.country && p.country !== "all") return true;
  if (p.genre && p.genre !== "all") return true;
  if (p.year && p.year !== "all") return true;
  if (p.sort && p.sort !== "popularity") return true;
  return Boolean(p.page && p.page > 1);
}

function TrendingRatingBadge({
  douban,
  voteAverage,
}: {
  douban?: { score: number } | undefined;
  voteAverage?: number | undefined;
}) {
  if (douban) {
    return (
      <span className="douban-badge" title={`豆瓣评分 ${douban.score}`}>
        <span className="douban-dot" aria-hidden="true" /> {douban.score.toFixed(1)}
      </span>
    );
  }
  if (voteAverage) {
    return (
      <span className="douban-badge" title={`TMDB评分 ${voteAverage.toFixed(1)}`}>
        <Star size={11} aria-hidden="true" fill="currentColor" strokeWidth={0} /> {voteAverage.toFixed(1)}
      </span>
    );
  }
  return null;
}

function resolveCardMediaType(card: TrendingCard): "movie" | "tv" | "anime" {
  if (card.mediaType === "movie") return "movie";
  if (card.genreIds?.includes(16) || /[\u3040-\u309F\u30A0-\u30FF]/.test(card.title)) {
    return "anime";
  }
  return "tv";
}

function TrendingCardItem({
  card,
  index,
  basePath,
  storageId,
  douban,
  initialState = "none",
}: {
  card: TrendingCard;
  index: number;
  basePath: string;
  storageId?: string | undefined;
  douban?: { score: number } | undefined;
  initialState?: QuickSubscribeInitialState | undefined;
}) {
  const typeLabel = cardMediaTypeLabel(card.genreIds, card.mediaType, card.title);
  // 海报直达优化：持有 tmdbId 时直接直达详情页，避免按片名二次重新搜索的冗余跳转与混淆
  // 保持当前网盘工作区参数，防止进入详情页后网盘状态漂移
  const activeStorageId = storageId ?? (/^\/w\/([^/]+)/.exec(basePath)?.[1]);
  const href = card.tmdbId
    ? showHref(card.tmdbId, "search", activeStorageId, card.mediaType)
    : `${basePath}?q=${encodeURIComponent(card.title)}`;
  const resolvedType = resolveCardMediaType(card);

  return (
    <div className="trending-card-wrap">
      <Link
        prefetch={false}
        className="trending-card"
        href={href}
      >
        <div className="trending-poster">
          {card.posterPath ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={`${POSTER}${card.posterPath}`} alt="" loading="lazy" />
          ) : (
            <Film size={24} aria-hidden />
          )}
          <span className="trending-rank">#{index + 1}</span>
        </div>
        <span className="trending-title">{card.title}</span>
        <span className="trending-meta">
          {card.year ?? "—"} · {typeLabel}
          <TrendingRatingBadge douban={douban} voteAverage={card.voteAverage} />
        </span>
      </Link>
      {card.tmdbId ? (
        <QuickSubscribeButton
          tmdbId={card.tmdbId}
          title={card.title}
          year={card.year}
          mediaType={resolvedType}
          posterPath={card.posterPath}
          storageId={activeStorageId}
          initialState={initialState}
        />
      ) : null}
    </div>
  );
}

function buildFilterQueryParams(
  filterParams?: { type?: string; country?: string; genre?: string; year?: string; sort?: string; pageSize?: number } | undefined,
) {
  if (!filterParams) return {};
  const query: Record<string, string | undefined> = {};
  if (filterParams.type && filterParams.type !== "all") query.type = filterParams.type;
  if (filterParams.country && filterParams.country !== "all") query.country = filterParams.country;
  if (filterParams.genre && filterParams.genre !== "all") query.genre = filterParams.genre;
  if (filterParams.year && filterParams.year !== "all") query.year = filterParams.year;
  if (filterParams.sort && filterParams.sort !== "popularity") query.sort = filterParams.sort;
  if (filterParams.pageSize && filterParams.pageSize !== 30) query.pageSize = String(filterParams.pageSize);
  return query;
}

function TrendingRowPagination({
  filterParams,
  count,
  basePath,
}: {
  filterParams?: { type?: string; country?: string; genre?: string; year?: string; sort?: string; page?: number; pageSize?: number } | undefined;
  count: number;
  basePath: string;
}) {
  const page = filterParams?.page ?? 1;
  const pageSize = filterParams?.pageSize ?? 30;
  if (count === 0 && page <= 1) {
    return null;
  }
  const totalPages = count >= pageSize ? Math.min(50, Math.max(page + 4, 5)) : page;

  return (
    <PaginationBar
      currentPage={page}
      totalPages={totalPages}
      pageSize={pageSize}
      basePath={basePath}
      queryParams={buildFilterQueryParams(filterParams)}
    />
  );
}

function TrendingCardsGrid({
  cards,
  basePath,
  storageId,
  doubanMap,
  trackedKeys,
  acquiringKeys,
}: {
  cards: TrendingCard[];
  basePath: string;
  storageId?: string | undefined;
  doubanMap?: Map<string, { score: number }>;
  trackedKeys?: Set<string> | undefined;
  acquiringKeys?: Set<string> | undefined;
}) {
  return (
    <div className="trending-grid">
      {cards.map((card, index) => {
        const key = `${card.mediaType}_${card.tmdbId}`;
        const initialState: QuickSubscribeInitialState = acquiringKeys?.has(key)
          ? "acquiring"
          : trackedKeys?.has(key)
            ? "tracked"
            : "none";
        return (
          <TrendingCardItem
            key={key}
            card={card}
            index={index}
            basePath={basePath}
            storageId={storageId}
            douban={doubanMap?.get(`${card.title}_${card.year ?? ""}`)}
            initialState={initialState}
          />
        );
      })}
    </div>
  );
}

async function RatedTrendingCards({
  cards,
  basePath,
  storageId,
  pageSize,
  trackedKeys,
  acquiringKeys,
}: {
  cards: TrendingCard[];
  basePath: string;
  storageId?: string | undefined;
  pageSize: number;
  trackedKeys: Set<string>;
  acquiringKeys: Set<string>;
}) {
  const doubanMap = await getDoubanRatings(
    cards.slice(0, pageSize).map((card) => ({ title: card.title, year: card.year })),
  );
  return (
    <TrendingCardsGrid
      cards={cards}
      basePath={basePath}
      storageId={storageId}
      doubanMap={doubanMap}
      trackedKeys={trackedKeys}
      acquiringKeys={acquiringKeys}
    />
  );
}

async function loadQuickSubscribeStates(storageId?: string): Promise<{
  trackedKeys: Set<string>;
  acquiringKeys: Set<string>;
}> {
  const trackedKeys = new Set<string>();
  const acquiringKeys = new Set<string>();
  try {
    const scope = await getActiveWorkspaceScope(storageId);
    const [tracked, inProgress] = await Promise.all([
      getWorkflowRepository().listTrackedSeasonStates(scope),
      getInProgressTitles(storageId),
    ]);
    for (const s of tracked) {
      const kind = s.title.type === "movie" ? "movie" : "tv";
      trackedKeys.add(`${kind}_${s.title.tmdbId}`);
    }
    for (const t of inProgress) {
      const kind = t.type === "movie" ? "movie" : "tv";
      acquiringKeys.add(`${kind}_${t.tmdbId}`);
    }
  } catch {
    // Non-fatal: cards still render with default quick-add state.
  }
  return { trackedKeys, acquiringKeys };
}

export async function TrendingRow({
  activeKind,
  basePath,
  filterParams,
  storageId,
}: {
  activeKind: TrendingKind;
  basePath: string;
  filterParams?: { type?: string; country?: string; genre?: string; year?: string; sort?: string; page?: number; pageSize?: number } | undefined;
  storageId?: string | undefined;
}) {
  const pageSize = filterParams?.pageSize ?? 30;
  const [{ cards, status }, { trackedKeys, acquiringKeys }] = await Promise.all([
    getDiscoverFeedWithMeta({ ...filterParams, pageSize, trending: activeKind }),
    loadQuickSubscribeStates(storageId),
  ]);
  if (cards.length === 0) {
    if (status === "timeout" || status === "error") {
      return (
        <div className="quiet-state">
          <Search size={24} aria-hidden />
          <strong>暂时无法获取 TMDB 发现列表</strong>
          <span>TMDB 上游响应超时或代理节点不可用，请检查代理连通性或稍后重试。</span>
          <Link prefetch={false} className="primary-button" href="/settings" style={{ marginTop: "0.75rem" }}>
            前往设置检查代理
          </Link>
        </div>
      );
    }
    const hasFilter = isFilterSpecified(filterParams);
    return (
      <div className="quiet-state">
        <Search size={24} aria-hidden />
        <strong>{hasFilter ? "未找到符合筛选条件的作品" : "输入目标名称"}</strong>
        <span>
          {hasFilter
            ? "可以尝试放宽题材或年份限制，或直接在上方搜索框输入关键词。"
            : "搜索后才会请求元数据。"}
        </span>
        {filterParams?.page && filterParams.page > 1 ? (
          <Link prefetch={false} className="primary-button" href={basePath} style={{ marginTop: "0.75rem" }}>
            返回第 1 页
          </Link>
        ) : null}
      </div>
    );
  }

  return (
    <section className="trending" aria-label="发现精选">
      <div className="trending-head">
        <div className="trending-tabs">
          <h2>发现 · 精选推荐</h2>
          <span className="panel-note" style={{ alignSelf: "center", margin: 0 }}>
            {cards.length} 部
          </span>
        </div>
        <span className="trending-note">
          <RefreshCw size={12} aria-hidden /> 每日更新 · 权威双评分
        </span>
      </div>
      <Suspense
        fallback={
          <TrendingCardsGrid
            cards={cards}
            basePath={basePath}
            storageId={storageId}
            trackedKeys={trackedKeys}
            acquiringKeys={acquiringKeys}
          />
        }
      >
        <RatedTrendingCards
          cards={cards}
          basePath={basePath}
          storageId={storageId}
          pageSize={pageSize}
          trackedKeys={trackedKeys}
          acquiringKeys={acquiringKeys}
        />
      </Suspense>
      <TrendingRowPagination filterParams={filterParams} count={cards.length} basePath={basePath} />
    </section>
  );
}
