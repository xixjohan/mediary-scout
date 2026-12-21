import type { EpisodeState, TrackedSeason } from "../domain/domain.js";
import type { WorkflowRepository } from "../persistence/repository.js";
import {
  classifyNoCoverageReason,
  cooldownLogLine,
  overBudgetLogLine,
  patrolSkipKey,
  planPatrolScope,
  type StoredSubscriptionPolicy,
} from "./patrol-scope.js";
import { isQualityCutoffMet } from "./subscription-policy.js";
import { syncSeasonAgainstMetadata } from "./season-sync.js";

export const PATROL_NO_COVERAGE_STREAKS_KEY = "patrol_no_coverage_streaks";

export interface NoCoverageStreakEntry {
  count: number;
  lastAt: string;
  lastAired: number;
  category?: string;
}

export interface PatrolScopeSummary {
  includedCount: number;
  skippedCooldownCount: number;
  skippedBudgetCount: number;
  skippedNoCoverageBackoffCount?: number;
  frozenDriveCount: number;
  overBudget: { limit: number; overBy: number; message: string } | null;
}

function streakEntryKey(seasonId: string, connectedStorageId: string | null): string {
  return `${seasonId}::${connectedStorageId ?? ""}`;
}

export async function loadNoCoverageStreaks(
  repository: WorkflowRepository,
  accountId: string,
): Promise<Record<string, NoCoverageStreakEntry>> {
  try {
    const raw = await repository.getAccountSetting(accountId, PATROL_NO_COVERAGE_STREAKS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, NoCoverageStreakEntry>)
      : {};
  } catch (err) {
    console.warn("[patrol] loadPatrolNoCoverageStreaks failed, resetting backoff view:", err instanceof Error ? err.message : String(err));
    return {};
  }
}

export async function recordPatrolNoCoverageOutcome(input: {
  repository: WorkflowRepository;
  accountId: string;
  seasonId: string;
  connectedStorageId: string | null;
  status: string;
  latestAiredEpisode: number;
  now: string;
  reason?: string | undefined;
}): Promise<void> {
  try {
    const streaks = await loadNoCoverageStreaks(input.repository, input.accountId);
    const key = streakEntryKey(input.seasonId, input.connectedStorageId);
    if (input.status === "no_coverage") {
      const prev = streaks[key];
      const sameAired = prev && prev.lastAired === input.latestAiredEpisode;
      streaks[key] = {
        count: sameAired ? prev.count + 1 : 1,
        lastAt: input.now,
        lastAired: input.latestAiredEpisode,
        category: input.reason ? classifyNoCoverageReason(input.reason) : "no_source",
      };
    } else if (input.status === "succeeded" || input.status === "partial") {
      if (!(key in streaks)) return;
      delete streaks[key];
    } else {
      return;
    }
    await input.repository.setAccountSetting(
      input.accountId,
      PATROL_NO_COVERAGE_STREAKS_KEY,
      JSON.stringify(streaks),
    );
  } catch {
    // Best-effort bookkeeping — never break a completed patrol run.
  }
}

type TrackedSeasonStateItem = Awaited<ReturnType<WorkflowRepository["listAllTrackedSeasonStates"]>>[number];

/**
 * 预加载每个账号的策略，消除 planPatrolScope 循环内的 N+1 getSubscriptionPolicy 查询。
 */
export async function preloadSubscriptionPolicies(
  repository: WorkflowRepository,
  patrolStates: readonly TrackedSeasonStateItem[],
): Promise<Map<string, StoredSubscriptionPolicy | null>> {
  const preloadedPolicies = new Map<string, StoredSubscriptionPolicy | null>();
  const uniquePolicyKeys = new Map<string, { accountId: string; titleKey: string }>();
  for (const state of patrolStates) {
    const key = patrolSkipKey({ accountId: state.accountId, titleKey: state.title.id });
    if (!uniquePolicyKeys.has(key)) {
      uniquePolicyKeys.set(key, { accountId: state.accountId, titleKey: state.title.id });
    }
  }
  await Promise.all(
    Array.from(uniquePolicyKeys.entries()).map(async ([key, pair]) => {
      const policy = await repository.getSubscriptionPolicy(pair);
      preloadedPolicies.set(key, policy);
    }),
  );
  return preloadedPolicies;
}

/**
 * 批次 5 成本门（plan §4.1）：监控季数上限 + 每部作品的冷却期。
 * 返回需跳过的 `(accountId, titleKey)` 键集合。
 */
export async function evaluatePatrolScope(input: {
  repository: WorkflowRepository;
  patrolStates: readonly TrackedSeasonStateItem[];
  preloadedPolicies: Map<string, StoredSubscriptionPolicy | null>;
  configuredMaxMonitoredSeasons?: number | string | null | undefined;
  patrolsPerDay?: number | undefined;
  frozenDriveCount: number;
  now: string;
  onScopeDecision?: ((summary: PatrolScopeSummary) => void) | undefined;
}): Promise<Set<string>> {
  const accountIds = new Set(input.patrolStates.map((state) => state.accountId));
  const streaksByAccount = new Map<string, Record<string, NoCoverageStreakEntry>>();
  await Promise.all(
    Array.from(accountIds).map(async (accountId) => {
      streaksByAccount.set(accountId, await loadNoCoverageStreaks(input.repository, accountId));
    }),
  );
  const scopeDecision = await planPatrolScope({
    candidates: input.patrolStates.map((state) => {
      const key = patrolSkipKey({ accountId: state.accountId, titleKey: state.title.id });
      const policy = input.preloadedPolicies.get(key) ?? null;
      const missingCount =
        state.title.type === "movie"
          ? state.episodes.some((e) => e.obtained)
            ? 0
            : 1
          : state.episodes.filter((e) => e.airStatus === "aired" && !e.obtained).length;
      const streak = streaksByAccount.get(state.accountId)?.[
        streakEntryKey(state.season.id, state.connectedStorageId)
      ];
      // 新集播出后立刻清零退避计数，确保新更新不被旧的连续无源状态延迟。
      const activeStreak =
        streak && state.season.latestAiredEpisode <= streak.lastAired ? streak : undefined;
      return {
        accountId: state.accountId,
        titleKey: state.title.id,
        titleName: state.title.title,
        missingCount,
        lastCheckedAt: policy?.lastTakenAt ?? null,
        mediaType: state.title.type,
        releaseDate: state.title.releaseDate ?? null,
        ...(activeStreak
          ? { consecutiveNoCoverage: activeStreak.count, lastNoCoverageAt: activeStreak.lastAt }
          : {}),
      };
    }),
    lookupPolicy: async (candidate) =>
      input.repository.getSubscriptionPolicy({
        accountId: candidate.accountId,
        titleKey: candidate.titleKey,
      }),
    preloadedPolicies: input.preloadedPolicies,
    ...(input.configuredMaxMonitoredSeasons === undefined
      ? {}
      : { configuredMaxSeasons: input.configuredMaxMonitoredSeasons }),
    ...(input.patrolsPerDay === undefined ? {} : { searchesPerDay: input.patrolsPerDay }),
    now: input.now,
  });
  const budgetLine = overBudgetLogLine(scopeDecision);
  if (budgetLine !== null) console.log(budgetLine);
  const coolingLine = cooldownLogLine(scopeDecision.skipped);
  if (coolingLine !== null) console.log(coolingLine);
  const skippedCooldownCount = scopeDecision.skipped.filter((entry) => entry.reason === "cooldown").length;
  const skippedNoCoverageBackoffCount = scopeDecision.skipped.filter(
    (entry) => entry.reason === "no_coverage_backoff",
  ).length;
  const skippedBudgetCount = scopeDecision.overBudgetSkipped.length;
  input.onScopeDecision?.({
    includedCount: scopeDecision.included.length,
    skippedCooldownCount,
    skippedBudgetCount,
    skippedNoCoverageBackoffCount,
    frozenDriveCount: input.frozenDriveCount,
    overBudget: scopeDecision.overBudget,
  });
  // 键是 (account, title)，不是 title：标题跨账号共享（同一部剧两个用户都订），
  // 只按 title 过滤会让一家的冷却静默停掉另一家的订阅。
  return new Set(scopeDecision.skipped.map((entry) => patrolSkipKey(entry)));
}

/**
 * 画质截止线保护：仅当策略显式配置且不允许洗版、且所有已播集已入库时跳过重复升级探测。
 */
export function shouldSkipByQualityCutoff(
  policy: StoredSubscriptionPolicy | null,
  season: TrackedSeason,
  episodes: readonly EpisodeState[],
): boolean {
  return Boolean(
    policy?.qualityCutoff &&
      policy.qualityCutoff !== "none" &&
      !policy.allowUpgrade &&
      !episodes.some((episode) => episode.airStatus === "aired" && !episode.obtained) &&
      isQualityCutoffMet(season.qualityPreference, policy.qualityCutoff),
  );
}

/**
 * 安全刷新季元数据（TMDB 同步失败仅告警并保留原有状态）。
 */
export async function syncSeasonMetadataSafe(input: {
  syncSeasonMetadata?: ((args: {
    tmdbId: number;
    seasonNumber: number;
    accountId: string;
  }) => Promise<{ latestAiredEpisode: number; totalEpisodes: number } | null>) | undefined;
  tmdbId: number;
  seasonNumber: number;
  accountId: string;
  season: TrackedSeason;
  episodes: EpisodeState[];
  logPrefix: string;
}): Promise<{ season: TrackedSeason; episodes: EpisodeState[] }> {
  let season = input.season;
  let episodes = input.episodes;
  if (!input.syncSeasonMetadata) return { season, episodes };

  try {
    const meta = await input.syncSeasonMetadata({
      tmdbId: input.tmdbId,
      seasonNumber: input.seasonNumber,
      accountId: input.accountId,
    });
    if (meta) {
      const synced = syncSeasonAgainstMetadata({
        season,
        episodes,
        latestAiredEpisode: meta.latestAiredEpisode,
        totalEpisodes: meta.totalEpisodes,
      });
      season = synced.season;
      episodes = synced.episodes;
    }
  } catch (error) {
    console.warn(
      `${input.logPrefix} metadata sync failed tmdbId=${input.tmdbId} season=${input.seasonNumber}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { season, episodes };
}

/**
 * 在单次巡检内按 (accountId, connectedStorageId) 记忆化 resolveAccountContext，
 * 避免同一账号同一网盘的多部剧重复查库/构建 executor 与 resourceProvider。
 * 若解析出的 storage 支持 forkForRun()，则每次返回共享盘级限速/熔断但拥有独立
 * 调用预算（callCount=0）的视图，防止单轮巡检跨作品耗尽 295 次额度导致后续作品连坐失败。
 */
export function memoizeAccountContextResolver<T>(
  resolve: ((accountId: string, connectedStorageId?: string | null) => Promise<T>) | undefined,
): ((accountId: string, connectedStorageId?: string | null) => Promise<T>) | undefined {
  if (!resolve) return undefined;
  const contextCache = new Map<string, Promise<T>>();
  return async (accountId, connectedStorageId) => {
    const key = `${accountId}\u0000${connectedStorageId ?? ""}`;
    let cached = contextCache.get(key);
    if (!cached) {
      cached = resolve(accountId, connectedStorageId);
      contextCache.set(key, cached);
    }
    const resolved = await cached;
    if (resolved && typeof resolved === "object" && "storage" in resolved) {
      const storage = (resolved as { storage?: { forkForRun?: () => unknown } }).storage;
      if (typeof storage?.forkForRun === "function") {
        return { ...resolved, storage: storage.forkForRun() } as T;
      }
    }
    return resolved;
  };
}
