/**
 * Batch 5: the patrol's cost gate (plan §4.1 成本模型).
 *
 * The plan is explicit about the cost model: 国内网盘搜索没有可靠增量游标, so this project
 * can only do 「周期全量重搜 + 指纹去重 + 冷却」, and the real cost is
 * `监控季数 × 每日搜索次数 × 单次延迟`. Two guards follow from that, and BOTH were pure
 * functions with tests but **no callers** until this module wired them into the sweep:
 *
 *   1. **monitored-season budget** (`checkMonitoredSeasonBudget`) — a cap so a season
 *      count nobody configured cannot quietly drag the patrol down. Default conservative
 *      (50), over-limit says so out loud instead of silently slowing every sweep.
 *   2. **per-work cooldown** (`withinCooldown`) — qBittorrent's "Ignore subsequent
 *      matches for". A work whose policy matched something N days ago is not searched
 *      again until the window passes.
 *
 * ## Why the decision is a pure function
 *
 * It decides which works get searched today, and it must be testable at boundaries
 * (exactly N days, an unreadable timestamp, a work with no policy). Inlined into the
 * sweep, only the logging would be testable — and the logging is not the part that
 * spends the user's rate-limit budget.
 *
 * ## The one ordering decision
 *
 * The budget is checked BEFORE the cooldown, and an over-budget sweep still runs the
 * works that are inside it. Skipping everything would stop every subscription; the plan
 * says 「超限明确告知而非默默拖垮巡检」 — tell, and keep going within the cap.
 */

import {
  checkMonitoredSeasonBudget,
  type MonitoredSeasonBudget,
} from "./monitor-budget.js";
import {
  withinCooldown,
  type SubscriptionPolicy,
} from "./subscription-policy.js";
import type { StoredSubscriptionPolicy } from "../persistence/subscription-policy-store.js";

/** One work the sweep is considering. */
export interface PatrolCandidate {
  accountId: string;
  /** The title's identity as `subscription_policies.title_key` stores it. */
  titleKey: string;
  /** For the message: which show was skipped, in the user's words. */
  titleName: string;
  /** Optional priority hint: higher missing episode count is prioritized when over budget. */
  missingCount?: number;
  /** Optional priority hint: oldest last-checked/taken ISO timestamp (null/undefined = never, highest priority). */
  lastCheckedAt?: string | null;
  /** Trailing consecutive `no_coverage` patrol count (resets on success/partial or new aired ep). */
  consecutiveNoCoverage?: number;
  /** ISO timestamp of the latest `no_coverage` patrol run. */
  lastNoCoverageAt?: string | null;
  /** 作品类型（用于电影院线窗口期分级退避）。 */
  mediaType?: "movie" | "tv" | "anime";
  /** 上映/首播日期 YYYY-MM-DD（用于电影院线窗口期判定）。 */
  releaseDate?: string | null;
}

/**
 * Why a candidate did not get swept.
 * - `cooldown`: matched recently within the configured `cooldownDays` window.
 * - `no_coverage_backoff`: repeated consecutive `no_coverage` runs backed off to avoid daily churn.
 * - `budget_limit`: eligible, but deferred because the sweep exceeded `budget.limit`.
 */
export type PatrolSkipReason = "cooldown" | "no_coverage_backoff" | "budget_limit";

export type NoCoverageCategory =
  | "offline_duplicate"
  | "unverified_on_disk"
  | "not_yet_released"
  | "no_chinese_subs"
  | "prefilter_dropped"
  | "no_source";

const DAY_MS = 24 * 60 * 60 * 1000;
/** 电影院线上映至数字流媒体发行前的典型空窗期（45 天，参考 Radarr Minimum Availability）。 */
const MOVIE_THEATRICAL_WINDOW_MS = 45 * DAY_MS;

function isWithinMovieTheatricalWindow(
  mediaType: "movie" | "tv" | "anime" | undefined,
  releaseDate: string | null | undefined,
  now: string | undefined,
): boolean {
  if (mediaType !== "movie" || !releaseDate || !now) return false;
  const releaseMs = Date.parse(releaseDate);
  const nowMs = Date.parse(now);
  if (!Number.isFinite(releaseMs) || !Number.isFinite(nowMs)) return false;
  const ageMs = nowMs - releaseMs;
  return ageMs >= 0 && ageMs < MOVIE_THEATRICAL_WINDOW_MS;
}

/**
 * 连续 `no_coverage` 退避策略（对齐 Sonarr/Radarr 退避思路）：
 * - 电影院线窗口期（上映 <45 天）：1~2 次未命中即降频为 3 天一次，3 次及以上 7 天一次；
 * - 常规剧集/老片：0~2 次每天巡检，3~5 次 2 天一次，6 次及以上 7 天一次。
 */
export function computeNoCoverageBackoffMs(
  consecutiveNoCoverage: number,
  options?: {
    mediaType?: "movie" | "tv" | "anime" | undefined;
    releaseDate?: string | null | undefined;
    now?: string | undefined;
  },
): number {
  if (!Number.isFinite(consecutiveNoCoverage) || consecutiveNoCoverage <= 0) return 0;
  if (isWithinMovieTheatricalWindow(options?.mediaType, options?.releaseDate, options?.now)) {
    return consecutiveNoCoverage <= 2 ? 3 * DAY_MS : 7 * DAY_MS;
  }
  if (consecutiveNoCoverage <= 2) return 0;
  if (consecutiveNoCoverage <= 5) return 2 * DAY_MS;
  return 7 * DAY_MS;
}

export function isInNoCoverageBackoff(input: {
  consecutiveNoCoverage?: number | undefined;
  lastNoCoverageAt?: string | null | undefined;
  mediaType?: "movie" | "tv" | "anime" | undefined;
  releaseDate?: string | null | undefined;
  now: string;
}): boolean {
  const backoffMs = computeNoCoverageBackoffMs(input.consecutiveNoCoverage ?? 0, {
    mediaType: input.mediaType,
    releaseDate: input.releaseDate,
    now: input.now,
  });
  if (backoffMs <= 0 || !input.lastNoCoverageAt) return false;
  const lastMs = Date.parse(input.lastNoCoverageAt);
  const nowMs = Date.parse(input.now);
  if (!Number.isFinite(lastMs) || !Number.isFinite(nowMs)) return false;
  return nowMs - lastMs < backoffMs;
}

/** 将自由文本 `no_coverage` 原因分类为前端可读的结构化类别。 */
export function classifyNoCoverageReason(rawReason: string): NoCoverageCategory {
  const text = rawReason.trim();
  if (/DUPLICATE_OFFLINE_TASK|任务已存在|already exists/i.test(text)) {
    return "offline_duplicate";
  }
  if (/SANDBOX_OBTAINED_NOT_VERIFIED|已在第.+季目录|已在.*目录中/.test(text)) {
    return "unverified_on_disk";
  }
  if (/预定.*播出|才播出|尚未播出|刚播|not yet aired|unreleased/i.test(text)) {
    return "not_yet_released";
  }
  if (/无中文字幕|无中字|生肉/.test(text)) {
    return "no_chinese_subs";
  }
  if (/预筛剔除|预筛丢|prefilter.*drop/i.test(text)) {
    return "prefilter_dropped";
  }
  return "no_source";
}

export interface PatrolSkip {
  /** Which account's cooldown this was. A title is shared across accounts, so the
   *  key is (account, title) — never the title alone. */
  accountId: string;
  titleKey: string;
  titleName: string;
  reason: PatrolSkipReason;
  /** Human-readable, for the sweep's log line. */
  detail: string;
}

/** The (account, title) key a cooldown is scoped to. Exported so the sweep's filter
 *  and the decision cannot disagree about what "the same work" means. */
export function patrolSkipKey(entry: { accountId: string; titleKey: string }): string {
  return `${entry.accountId}\u0000${entry.titleKey}`;
}

export interface PatrolScopeDecision {
  /** Works to search this sweep (capped at `budget.limit` when over budget). */
  included: PatrolCandidate[];
  /** Works deliberately left out (cooldown + budget_limit), with why. */
  skipped: PatrolSkip[];
  /** Eligible works deferred strictly because the sweep exceeded `budget.limit`. */
  overBudgetSkipped: PatrolSkip[];
  /** The budget verdict for the whole sweep. Non-null only when over the cap. */
  overBudget: { limit: number; overBy: number; message: string } | null;
}

/** A policy as the gate reads it: `null` means this work has no rule configured. */
export type PolicyLookup = (candidate: PatrolCandidate) => Promise<StoredSubscriptionPolicy | null>;

function parseTimestampForPriority(ts: string | null | undefined): number {
  if (ts === null || ts === undefined || ts === "") return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function sortByPatrolPriority(eligible: readonly PatrolCandidate[]): PatrolCandidate[] {
  const hasHints = eligible.some(
    (c) => c.missingCount !== undefined || c.lastCheckedAt !== undefined,
  );
  if (!hasHints) {
    return [...eligible];
  }
  return eligible
    .map((candidate, index) => ({ candidate, index }))
    .sort((a, b) => {
      const missingDiff = (b.candidate.missingCount ?? 0) - (a.candidate.missingCount ?? 0);
      if (missingDiff !== 0) return missingDiff;
      const checkedDiff =
        parseTimestampForPriority(a.candidate.lastCheckedAt) -
        parseTimestampForPriority(b.candidate.lastCheckedAt);
      if (checkedDiff !== 0) return checkedDiff;
      return a.index - b.index;
    })
    .map((entry) => entry.candidate);
}

/**
 * Decide what this sweep searches.
 *
 * A work with **no policy** is included, not skipped: an unconfigured work is the common
 * case (the user tracks a show and has not written a rule yet), and skipping it would
 * mean the strategy layer silently turns off subscriptions for everyone who has not
 * opted in. The policy is a filter on top of the patrol, not a gate in front of it.
 */
async function evaluatePatrolCandidate(
  candidate: PatrolCandidate,
  input: {
    lookupPolicy: PolicyLookup;
    preloadedPolicies?: ReadonlyMap<string, StoredSubscriptionPolicy | null>;
    now: string;
  },
): Promise<{ skip: PatrolSkip } | { eligible: PatrolCandidate }> {
  if (
    isInNoCoverageBackoff({
      consecutiveNoCoverage: candidate.consecutiveNoCoverage,
      lastNoCoverageAt: candidate.lastNoCoverageAt,
      mediaType: candidate.mediaType,
      releaseDate: candidate.releaseDate,
      now: input.now,
    })
  ) {
    const days = Math.round(
      computeNoCoverageBackoffMs(candidate.consecutiveNoCoverage ?? 0, {
        mediaType: candidate.mediaType,
        releaseDate: candidate.releaseDate,
        now: input.now,
      }) / DAY_MS,
    );
    return {
      skip: {
        accountId: candidate.accountId,
        titleKey: candidate.titleKey,
        titleName: candidate.titleName,
        reason: "no_coverage_backoff",
        detail: `${candidate.titleName}：连续 ${candidate.consecutiveNoCoverage} 次无可用资源，退避 ${days} 天后再巡`,
      },
    };
  }
  const key = patrolSkipKey(candidate);
  const policy = input.preloadedPolicies?.has(key)
    ? (input.preloadedPolicies.get(key) ?? null)
    : await input.lookupPolicy(candidate);
  if (policy === null) {
    return { eligible: candidate };
  }
  if (withinCooldown({ policy, lastTakenAt: policy.lastTakenAt, now: input.now })) {
    const days = policy.cooldownDays;
    return {
      skip: {
        accountId: candidate.accountId,
        titleKey: candidate.titleKey,
        titleName: candidate.titleName,
        reason: "cooldown",
        detail: `冷却中（${days} 天内已匹配过，${policy.lastTakenAt ?? "?"}）`,
      },
    };
  }
  return {
    eligible:
      candidate.lastCheckedAt !== undefined
        ? candidate
        : { ...candidate, lastCheckedAt: policy.lastTakenAt },
  };
}

export async function planPatrolScope(input: {
  candidates: readonly PatrolCandidate[];
  lookupPolicy: PolicyLookup;
  /** Optional preloaded policies keyed by `patrolSkipKey` to avoid N+1 lookups. */
  preloadedPolicies?: ReadonlyMap<string, StoredSubscriptionPolicy | null>;
  /** Configured cap; unset/invalid falls back to the conservative default. */
  configuredMaxSeasons?: number | string | null;
  /** Patrols per day, for the cost estimate in the over-budget message. */
  searchesPerDay?: number;
  now: string;
}): Promise<PatrolScopeDecision> {
  const budget = checkMonitoredSeasonBudget({
    count: input.candidates.length,
    ...(input.configuredMaxSeasons === undefined ? {} : { configured: input.configuredMaxSeasons }),
    ...(input.searchesPerDay === undefined ? {} : { searchesPerDay: input.searchesPerDay }),
  });

  const eligible: PatrolCandidate[] = [];
  const skipped: PatrolSkip[] = [];

  for (const candidate of input.candidates) {
    const outcome = await evaluatePatrolCandidate(candidate, input);
    if ("skip" in outcome) {
      skipped.push(outcome.skip);
    } else {
      eligible.push(outcome.eligible);
    }
  }

  let included: PatrolCandidate[] = eligible;
  const overBudgetSkipped: PatrolSkip[] = [];
  if (!budget.withinBudget && eligible.length > budget.limit) {
    const prioritized = sortByPatrolPriority(eligible);
    included = prioritized.slice(0, budget.limit);
    for (const candidate of prioritized.slice(budget.limit)) {
      const skipEntry: PatrolSkip = {
        accountId: candidate.accountId,
        titleKey: candidate.titleKey,
        titleName: candidate.titleName,
        reason: "budget_limit",
        detail: `超出监控季数上限 ${budget.limit}，本次顺延`,
      };
      overBudgetSkipped.push(skipEntry);
      skipped.push(skipEntry);
    }
  }

  return {
    included,
    skipped,
    overBudgetSkipped,
    overBudget: budget.withinBudget
      ? null
      : { limit: budget.limit, overBy: budget.overBy, message: budget.message },
  };
}

/** The sweep's log line for an over-budget sweep. Says what to do, not just that it is over. */
export function overBudgetLogLine(decision: PatrolScopeDecision): string | null {
  if (decision.overBudget === null) return null;
  const deferred = decision.overBudgetSkipped?.length ?? decision.skipped.filter((entry) => entry.reason === "budget_limit").length;
  const deferredText = deferred > 0 ? `，顺延 ${deferred} 部` : "";
  return `[patrol] ${decision.overBudget.message} 本次仍巡检上限内的 ${decision.included.length} 部${deferredText}。`;
}

/** The sweep's log line for the works it left out this round. */
export function cooldownLogLine(skipped: readonly PatrolSkip[]): string | null {
  const cooling = skipped.filter((entry) => entry.reason === "cooldown");
  if (cooling.length === 0) return null;
  const names = cooling.map((entry) => `${entry.titleName}（${entry.detail}）`).join("、");
  return `[patrol] 冷却中，跳过 ${cooling.length} 部：${names}`;
}

/** Exported for the gate's own tests: the policy shape the cooldown reads. */
export type { SubscriptionPolicy, StoredSubscriptionPolicy, MonitoredSeasonBudget };
