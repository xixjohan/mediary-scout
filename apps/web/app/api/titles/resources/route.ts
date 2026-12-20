import { connection, NextResponse, type NextRequest } from "next/server";
import type { AcquisitionFilterPreferences } from "@media-track/contracts";
import {
  resolveTitleResources,
  buildTitleSearchKeywords,
  buildResourceSearchRun,
  movieAnchorSeason,
  type MediaTitle,
  type ResourceSnapshot,
  type TrackedSeason,
  type TitleResourceResult,
} from "@media-track/workflow";
import { requirePermission } from "../../../../lib/auth-chain";
import {
  getAccountScopedSettings,
  getAccountStorageCredentials,
  getWorkflowRepository,
  getWorkerResourceProvider,
  getAcquisitionFilterPreferences,
  movieTargetFromTmdbId,
  resolveGlobalWorkspace,
} from "../../../../lib/workflow-runtime";
import { seriesTargetFor } from "../../../../lib/title-hub";
import { recordResourcesInSearchIndex, getSearchIndexStore } from "../../../../lib/root-cause-stores";
import { buildSearchCacheKey, resourceCache, resourceLimiter } from "./cache";

/**
 * POST /api/titles/resources — resource search (W2, batch 2 + enhancements).
 *
 * Supports searching resources for both tracked titles and untracked titles
 * viewed from the search results page. Supports custom keywords, specific seasons,
 * and specific episodes via the SearchKeywordStrategy.
 *
 * Gates:
 *   1. scope    — no resolvable account ⇒ 401
 *   2. cooldown — 60s per (account, title) ⇒ 429 + Retry-After
 *   3. TTL      — 30 min per (account, title, queryKey) ⇒ cached candidates
 */

const NO_STORE = { "Cache-Control": "no-store" } as const;

interface ParsedResourceRequest {
  tmdbId: number;
  customKeyword?: string | undefined;
  seasonNumber?: number | undefined;
  episodeNumber?: number | undefined;
  typeHint?: "movie" | "tv" | "anime" | undefined;
  storageId?: string | undefined;
}

function parsePositiveInt(val: unknown): number | undefined {
  return typeof val === "number" && Number.isInteger(val) && val > 0 ? val : undefined;
}

function parseOptionalString(val: unknown): string | undefined {
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseTypeHint(val: unknown): "movie" | "tv" | "anime" | undefined {
  if (val === "movie" || val === "tv" || val === "anime") return val;
  return undefined;
}

async function parseRequestBody(request: NextRequest): Promise<ParsedResourceRequest | NextResponse> {
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "invalid body" }, { status: 400, headers: NO_STORE });
  }

  const tmdbId = typeof body["tmdbId"] === "number" ? body["tmdbId"] : Number.NaN;
  if (!Number.isInteger(tmdbId) || tmdbId <= 0) {
    return NextResponse.json({ error: "tmdbId must be a positive integer" }, { status: 400, headers: NO_STORE });
  }

  return {
    tmdbId,
    customKeyword: parseOptionalString(body["customKeyword"]),
    seasonNumber: parsePositiveInt(body["seasonNumber"]),
    episodeNumber: parsePositiveInt(body["episodeNumber"]),
    typeHint: parseTypeHint(body["type"]),
    storageId: parseOptionalString(body["storageId"]),
  };
}

interface ResolvedTitleContext {
  title: MediaTitle;
  season: TrackedSeason;
  connectedStorageId: string | null;
}

function buildSyntheticSeason(title: MediaTitle, seasonNumber?: number, target?: unknown): TrackedSeason {
  if (title.type === "movie") {
    return movieAnchorSeason({
      titleId: title.id,
      qualityPreference: "4K",
      storageDirectoryId: "",
    });
  }
  const sNum = seasonNumber ?? 1;
  const targetSeasons =
    target && typeof target === "object" && "seasons" in target && Array.isArray(target.seasons)
      ? target.seasons
      : [];
  const targetSeason = targetSeasons.find(
    (s) => typeof s === "object" && s !== null && "seasonNumber" in s && s.seasonNumber === sNum,
  ) as { totalEpisodes?: number; latestAiredEpisode?: number } | undefined;

  return {
    id: `${title.id}_s${sNum}`,
    mediaTitleId: title.id,
    seasonNumber: sNum,
    status: "active",
    qualityPreference: "4K",
    storageDirectoryId: "",
    totalEpisodes: targetSeason?.totalEpisodes ?? 1,
    latestAiredEpisode: targetSeason?.latestAiredEpisode ?? 1,
    latestAiredSource: "metadata",
  };
}

function findMatchingTrackedState(
  states: Awaited<ReturnType<ReturnType<typeof getWorkflowRepository>["listTrackedSeasonStates"]>>,
  tmdbId: number,
  typeHint?: "movie" | "tv" | "anime",
  seasonNumber?: number,
  storageId?: string,
) {
  const byTmdb = states.filter((state) => {
    if (state.title.tmdbId !== tmdbId) return false;
    if (typeHint === "movie") return state.title.type === "movie";
    if (typeHint === "tv" || typeHint === "anime") return state.title.type !== "movie";
    return true;
  });
  if (byTmdb.length === 0) return { exact: null, titleMatch: null };

  const byStorage = storageId ? byTmdb.filter((state) => state.connectedStorageId === storageId) : byTmdb;
  if (byStorage.length === 0) return { exact: null, titleMatch: null };

  if (seasonNumber !== undefined) {
    const exactSeason = byStorage.find((state) => state.season.seasonNumber === seasonNumber) ?? null;
    return { exact: exactSeason, titleMatch: byStorage[0] ?? null };
  }
  return { exact: byStorage[0] ?? null, titleMatch: byStorage[0] ?? null };
}

async function resolveTitleContext(
  accountId: string,
  tmdbId: number,
  typeHint?: "movie" | "tv" | "anime",
  seasonNumber?: number,
  storageId?: string,
): Promise<ResolvedTitleContext | null> {
  const states = await getWorkflowRepository().listTrackedSeasonStates(accountId);
  const { exact, titleMatch } = findMatchingTrackedState(states, tmdbId, typeHint, seasonNumber, storageId);
  if (exact) {
    return {
      title: exact.title,
      season: exact.season,
      connectedStorageId: exact.connectedStorageId,
    };
  }
  if (titleMatch && seasonNumber !== undefined) {
    return {
      title: titleMatch.title,
      season: buildSyntheticSeason(titleMatch.title, seasonNumber),
      connectedStorageId: titleMatch.connectedStorageId,
    };
  }

  const defaultStorageId =
    storageId ?? (await resolveGlobalWorkspace(undefined)).connectedStorageId;

  if (typeHint === "movie") {
    const movieTarget = await movieTargetFromTmdbId(tmdbId);
    if (!movieTarget) return null;
    return {
      title: movieTarget.title,
      season: buildSyntheticSeason(movieTarget.title),
      connectedStorageId: defaultStorageId,
    };
  }

  const target = (await seriesTargetFor(tmdbId)) ?? (await movieTargetFromTmdbId(tmdbId));
  if (!target) return null;
  return {
    title: target.title,
    season: buildSyntheticSeason(target.title, seasonNumber, target),
    connectedStorageId: defaultStorageId,
  };
}

async function handleResourceResult(
  result: TitleResourceResult,
  context: {
    accountId: string;
    tmdbId: number;
    title: MediaTitle;
    season: TrackedSeason;
    connectedStorageId: string | null;
  },
): Promise<NextResponse> {
  if (result.kind === "unauthorized") {
    return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE });
  }
  if (result.kind === "throttled") {
    return NextResponse.json(
      { error: "too many requests", retryAfterMs: result.retryAfterMs },
      { status: 429, headers: { ...NO_STORE, "Retry-After": String(Math.ceil(result.retryAfterMs / 1000)) } },
    );
  }
  if (result.kind === "error") {
    return NextResponse.json({ error: "search failed", detail: result.message }, { status: 502, headers: NO_STORE });
  }

  let resolvedSnapshotId: string | undefined = result.snapshot?.id ?? result.snapshotId;
  if (result.snapshot !== null) {
    try {
      await getWorkflowRepository().saveWorkflowRunSnapshot({
        ...buildResourceSearchRun({
          snapshot: result.snapshot,
          title: context.title,
          season: context.season,
          accountId: context.accountId,
          connectedStorageId: context.connectedStorageId,
          now: result.snapshot.createdAt,
        }),
        keepCurrentEpisodes: true,
      });
    } catch (error) {
      resolvedSnapshotId = undefined;
      console.error("[titles/resources] snapshot persist failed", error);
    }
  }

  const sourceHealth = result.sourceHealth ?? result.snapshot?.sourceHealth;
  return NextResponse.json(
    {
      tmdbId: context.tmdbId,
      cached: result.cached,
      count: result.candidates.length,
      candidates: result.candidates,
      ...(sourceHealth ? { sourceHealth } : {}),
      ...(resolvedSnapshotId === undefined ? {} : { snapshotId: resolvedSnapshotId }),
    },
    { headers: NO_STORE },
  );
}

function formatStreamErrorEvent(result: Exclude<TitleResourceResult, { kind: "ok" }>) {
  if (result.kind === "throttled") {
    return {
      type: "error",
      kind: result.kind,
      retryAfterMs: result.retryAfterMs,
      detail: "too many requests",
      message: "too many requests",
    };
  }
  const msg = result.kind === "error" ? result.message : result.kind;
  return {
    type: "error",
    kind: result.kind,
    detail: msg,
    message: msg,
  };
}

function indexFreshSearchResult(input: {
  result: Extract<TitleResourceResult, { kind: "ok" }>;
  accountId: string;
  tmdbId: number;
  cacheKeySuffix?: string | undefined;
  year?: number | null | undefined;
}): void {
  if (input.result.cached) return;
  recordResourcesInSearchIndex({
    queryKey: `${input.accountId}:${input.tmdbId}${input.cacheKeySuffix ? `:${input.cacheKeySuffix}` : ""}`,
    candidates: input.result.candidates,
    tmdbId: input.tmdbId,
    year: input.year,
  });
}

function createResourceNdjsonStream(options: {
  filterPreferences?: AcquisitionFilterPreferences | undefined;
  accountId: string;
  tmdbId: number;
  keywords: string[];
  provider: { search: (input: { keyword: string }) => Promise<ResourceSnapshot> };
  cacheKeySuffix?: string | undefined;
  title: MediaTitle;
  season: TrackedSeason;
  connectedStorageId: string | null;
  signal?: AbortSignal | undefined;
}): Response {
  const { accountId, tmdbId, keywords, provider, cacheKeySuffix, title, season, connectedStorageId, filterPreferences, signal } = options;
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const enqueue = (payload: unknown) => {
        try {
          controller.enqueue(encoder.encode(JSON.stringify(payload) + "\n"));
        } catch {
          // Expected: client may abort or close the stream early.
        }
      };
      try {
        const result = await resolveTitleResources({
          accountId,
          titleId: String(tmdbId),
          keywords,
          search: ({ keyword }) => provider.search({ keyword }),
          cache: resourceCache,
          limiter: resourceLimiter,
          loadCachedCandidates: async () => [],
          concurrency: 3,
          ...(signal ? { signal } : {}),
          ...(cacheKeySuffix ? { cacheKeySuffix } : {}),
          ...(filterPreferences ? { filterPreferences } : {}),
          onChunk: (event) => {
            enqueue({
              type: "chunk",
              newCandidates: event.newCandidates,
              allCandidates: event.allCandidates,
              progress: event.progress,
            });
          },
        });

        if (result.kind === "ok") {
          indexFreshSearchResult({ result, accountId, tmdbId, cacheKeySuffix, year: title.year });
          let snapshotId: string | undefined = result.snapshotId;
          if (result.snapshot !== null) {
            try {
              await getWorkflowRepository().saveWorkflowRunSnapshot({
                ...buildResourceSearchRun({
                  snapshot: result.snapshot,
                  title,
                  season,
                  accountId,
                  connectedStorageId,
                  now: result.snapshot.createdAt,
                }),
                keepCurrentEpisodes: true,
              });
              snapshotId = result.snapshot.id;
            } catch (error) {
              snapshotId = undefined;
              console.error("[titles/resources] snapshot persist failed", error);
            }
          }
          controller.enqueue(
            encoder.encode(
              JSON.stringify({
                type: "done",
                tmdbId,
                cached: result.cached,
                count: result.candidates.length,
                candidates: result.candidates,
                ...(result.sourceHealth ?? result.snapshot?.sourceHealth ? { sourceHealth: result.sourceHealth ?? result.snapshot?.sourceHealth } : {}),
                ...(snapshotId === undefined ? {} : { snapshotId }),
              }) + "\n",
            ),
          );
        } else {
          controller.enqueue(encoder.encode(JSON.stringify(formatStreamErrorEvent(result)) + "\n"));
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        controller.enqueue(
          encoder.encode(
            JSON.stringify({
              type: "error",
              kind: "error",
              detail: msg,
              message: msg,
            }) + "\n",
          ),
        );
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

async function resolveDriveProvider(
  accountId: string,
  connectedStorageId: string | null,
  storageId?: string,
): Promise<string> {
  const targetId = connectedStorageId || storageId;
  const creds = await getAccountStorageCredentials(accountId, targetId || undefined);
  return creds?.provider || "pan115";
}

function isStreamRequested(request: NextRequest): boolean {
  if (request.nextUrl.searchParams.get("stream") === "1") return true;
  const accept = request.headers.get("accept");
  return Boolean(accept && accept.includes("application/x-ndjson"));
}

/**
 * GET /api/titles/resources?q=<keyword>&limit=30 — FTS5 (`trigram`) local candidate pool fast lookup (<10ms).
 */
export async function GET(request: NextRequest) {
  await connection();
  const gate = await requirePermission(request, "media:search");
  if (gate instanceof Response) return gate;

  const q = request.nextUrl.searchParams.get("q")?.trim() ?? "";
  if (q.length === 0) {
    return NextResponse.json({ error: "q is required" }, { status: 400, headers: NO_STORE });
  }
  const rawLimit = Number(request.nextUrl.searchParams.get("limit") ?? 30);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.floor(rawLimit))) : 30;
  try {
    const t0 = Date.now();
    const items = getSearchIndexStore().searchLocal(q, limit);
    return NextResponse.json(
      { query: q, count: items.length, elapsedMs: Date.now() - t0, items },
      { headers: NO_STORE },
    );
  } catch (error) {
    return NextResponse.json(
      { error: "search index unavailable", detail: error instanceof Error ? error.message : String(error) },
      { status: 500, headers: NO_STORE },
    );
  }
}

export async function POST(request: NextRequest) {
  await connection();

  const gate = await requirePermission(request, "media:search");
  if (gate instanceof Response) return gate;
  const accountId = gate.accountId;

  const parsed = await parseRequestBody(request);
  if (parsed instanceof Response) return parsed;
  const { tmdbId, customKeyword, seasonNumber, episodeNumber, typeHint } = parsed;

  const resolved = await resolveTitleContext(accountId, tmdbId, typeHint, seasonNumber, parsed.storageId);
  if (!resolved) {
    return NextResponse.json({ error: "title not found" }, { status: 404, headers: NO_STORE });
  }
  const { title, season, connectedStorageId } = resolved;

  const policy = await getWorkflowRepository().getSubscriptionPolicy({
    accountId,
    titleKey: title.id,
  });

  const keywords = buildTitleSearchKeywords(title, {
    customKeyword,
    customKeywords: policy?.customKeywords,
    seasonNumber,
    episodeNumber,
  }).map((entry) => entry.keyword.replace(/[:：/]/g, " ").replace(/\s+/g, " ").trim());
  const dedupedKeywords = [...new Set(keywords.filter((kw) => kw.length > 0))];

  const cacheKeySuffix = buildSearchCacheKey(customKeyword, seasonNumber, episodeNumber);
  const filterPreferences = await getAcquisitionFilterPreferences(getAccountScopedSettings(accountId));
  const driveProvider = await resolveDriveProvider(accountId, connectedStorageId, parsed.storageId);
  const provider = await getWorkerResourceProvider(
    getAccountScopedSettings(accountId),
    driveProvider,
    accountId,
    { searchMode: "preview" },
  );

  if (isStreamRequested(request)) {
    return createResourceNdjsonStream({
      accountId,
      tmdbId,
      keywords: dedupedKeywords,
      provider,
      ...(cacheKeySuffix ? { cacheKeySuffix } : {}),
      title,
      season,
      connectedStorageId,
      filterPreferences,
      signal: request.signal,
    });
  }

  const result = await resolveTitleResources({
    accountId,
    titleId: String(tmdbId),
    keywords: dedupedKeywords,
    search: ({ keyword }) => provider.search({ keyword }),
    cache: resourceCache,
    limiter: resourceLimiter,
    loadCachedCandidates: async () => [],
    concurrency: 3,
    signal: request.signal,
    ...(cacheKeySuffix ? { cacheKeySuffix } : {}),
    // 流式与非流式必须看到同一份列表：不传它，非流式路径就绕过了排毒过滤。
    filterPreferences,
  });

  if (result.kind === "ok") {
    indexFreshSearchResult({ result, accountId, tmdbId, cacheKeySuffix, year: title.year });
  }
  return handleResourceResult(result, {
    accountId,
    tmdbId,
    title,
    season,
    connectedStorageId,
  });
}
