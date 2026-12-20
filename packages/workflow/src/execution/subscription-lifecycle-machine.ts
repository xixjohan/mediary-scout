/**
 * 订阅生命周期状态机（复用 xstate v5）+ 权威主键 + 退避策略 + 巡检去重分组器。
 *
 * 与 `run-state-machine.ts` 保持同一分工：
 * - xstate 机器只定义合法状态迁移；
 * - 纯函数提供权威主键、指数退避间隔、未上映跳过判定与按作品合并去重搜索。
 */
import { createActor, setup } from "xstate";

export type SubscriptionLifecycleState =
  | "awaiting_release"
  | "actively_hunting"
  | "backoff"
  | "satisfied"
  | "archived";

export type SubscriptionLifecycleEvent =
  | { type: "RELEASED" }
  | { type: "MATCH_FOUND" }
  | { type: "MISS_THRESHOLD_REACHED" }
  | { type: "USER_POLICY_UPDATED" }
  | { type: "NEW_EPISODE_AIRED" }
  | { type: "ALL_SATISFIED" }
  | { type: "ARCHIVE" }
  | { type: "RESUME" };

export type CanonicalMediaKind = "movie" | "series";

/** 唯一权威主键：`tv` 与 `anime` 均归一为 `series`，分类只是派生目录标签。 */
export function canonicalSubscriptionKey(input: {
  storageId: string;
  tmdbId: number;
  type: "movie" | "tv" | "anime";
}): string {
  const mediaKind: CanonicalMediaKind = input.type === "movie" ? "movie" : "series";
  return `${input.storageId}:${input.tmdbId}:${mediaKind}`;
}

export const PATROL_BACKOFF_SCHEDULE_MS: readonly number[] = [
  6 * 60 * 60 * 1000, // 6h
  12 * 60 * 60 * 1000, // 12h
  24 * 60 * 60 * 1000, // 24h
  72 * 60 * 60 * 1000, // 72h
  7 * 24 * 60 * 60 * 1000, // 7d
];

export function nextPatrolBackoffMs(consecutiveMisses: number): number {
  if (consecutiveMisses <= 0) return 0;
  const idx = Math.min(consecutiveMisses - 1, PATROL_BACKOFF_SCHEDULE_MS.length - 1);
  return PATROL_BACKOFF_SCHEDULE_MS[idx]!;
}

const subscriptionLifecycleSetup = setup({
  types: {
    events: {} as SubscriptionLifecycleEvent,
  },
}).createMachine({
  id: "subscriptionLifecycle",
  initial: "actively_hunting",
  states: {
    awaiting_release: {
      on: {
        RELEASED: "actively_hunting",
        USER_POLICY_UPDATED: "actively_hunting",
        ARCHIVE: "archived",
      },
    },
    actively_hunting: {
      on: {
        MISS_THRESHOLD_REACHED: "backoff",
        ALL_SATISFIED: "satisfied",
        ARCHIVE: "archived",
      },
    },
    backoff: {
      on: {
        MATCH_FOUND: "actively_hunting",
        USER_POLICY_UPDATED: "actively_hunting",
        NEW_EPISODE_AIRED: "actively_hunting",
        ALL_SATISFIED: "satisfied",
        ARCHIVE: "archived",
      },
    },
    satisfied: {
      on: {
        NEW_EPISODE_AIRED: "actively_hunting",
        USER_POLICY_UPDATED: "actively_hunting",
        ARCHIVE: "archived",
      },
    },
    archived: {
      on: {
        RESUME: "actively_hunting",
      },
    },
  },
});

export function transitionSubscriptionState(
  current: SubscriptionLifecycleState,
  event: SubscriptionLifecycleEvent,
): SubscriptionLifecycleState {
  const actor = createActor(subscriptionLifecycleSetup, {
    snapshot: subscriptionLifecycleSetup.resolveState({ value: current, context: {} }),
  });
  actor.start();
  actor.send(event);
  const next = actor.getSnapshot().value as SubscriptionLifecycleState;
  actor.stop();
  return next;
}

export interface PatrolDecisionInput {
  lifecycleState: SubscriptionLifecycleState;
  releaseDate?: string | null | undefined;
  consecutiveMisses: number;
  lastSearchedAtMs?: number | null | undefined;
  nowMs?: number | undefined;
}

/** 判断后台巡检是否应跳过资源检索（未上映只刷 TMDB，连续未命中按指数退避）。 */
export function shouldSkipPatrolSearch(input: PatrolDecisionInput): {
  skip: boolean;
  reason?: "awaiting_release" | "satisfied" | "archived" | "backoff";
  nextEligibleAtMs?: number;
} {
  const nowMs = input.nowMs ?? Date.now();
  if (input.lifecycleState === "archived") return { skip: true, reason: "archived" };
  if (input.lifecycleState === "satisfied") return { skip: true, reason: "satisfied" };
  if (input.lifecycleState === "awaiting_release") return { skip: true, reason: "awaiting_release" };
  if (input.releaseDate) {
    const releaseMs = Date.parse(input.releaseDate);
    if (Number.isFinite(releaseMs) && releaseMs > nowMs) {
      return { skip: true, reason: "awaiting_release", nextEligibleAtMs: releaseMs };
    }
  }
  if (input.lifecycleState === "backoff" && input.lastSearchedAtMs && input.consecutiveMisses > 0) {
    const delay = nextPatrolBackoffMs(input.consecutiveMisses);
    const eligibleAt = input.lastSearchedAtMs + delay;
    if (nowMs < eligibleAt) {
      return { skip: true, reason: "backoff", nextEligibleAtMs: eligibleAt };
    }
  }
  return { skip: false };
}

export interface PatrolSubscriptionItem {
  accountId: string;
  storageId: string;
  tmdbId: number;
  type: "movie" | "tv" | "anime";
}

export interface PatrolSearchGroup<T extends PatrolSubscriptionItem> {
  groupKey: string;
  tmdbId: number;
  mediaKind: CanonicalMediaKind;
  subscriptions: T[];
}

/** 按 `(tmdbId, mediaKind)` 合并多账号订阅：同一作品每轮巡检仅向索引端搜索 1 次。 */
export function groupSubscriptionsForPatrol<T extends PatrolSubscriptionItem>(
  items: readonly T[],
): PatrolSearchGroup<T>[] {
  const map = new Map<string, PatrolSearchGroup<T>>();
  for (const item of items) {
    const mediaKind: CanonicalMediaKind = item.type === "movie" ? "movie" : "series";
    const groupKey = `${item.tmdbId}:${mediaKind}`;
    let group = map.get(groupKey);
    if (!group) {
      group = { groupKey, tmdbId: item.tmdbId, mediaKind, subscriptions: [] };
      map.set(groupKey, group);
    }
    group.subscriptions.push(item);
  }
  return [...map.values()];
}
