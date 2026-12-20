import { describe, expect, it } from "vitest";
import {
  canonicalSubscriptionKey,
  groupSubscriptionsForPatrol,
  nextPatrolBackoffMs,
  shouldSkipPatrolSearch,
  transitionSubscriptionState,
} from "../../src/execution/subscription-lifecycle-machine.js";

describe("Phase 3 — subscription lifecycle state machine, canonical key, backoff, and patrol dedup", () => {
  it("normalizes tv and anime under the same series canonical key", () => {
    expect(canonicalSubscriptionKey({ storageId: "cs_1", tmdbId: 2022, type: "tv" })).toBe("cs_1:2022:series");
    expect(canonicalSubscriptionKey({ storageId: "cs_1", tmdbId: 2022, type: "anime" })).toBe("cs_1:2022:series");
    expect(canonicalSubscriptionKey({ storageId: "cs_1", tmdbId: 155, type: "movie" })).toBe("cs_1:155:movie");
  });

  it("transitions cleanly through xstate lifecycle states", () => {
    expect(transitionSubscriptionState("awaiting_release", { type: "RELEASED" })).toBe("actively_hunting");
    expect(transitionSubscriptionState("actively_hunting", { type: "MISS_THRESHOLD_REACHED" })).toBe("backoff");
    expect(transitionSubscriptionState("backoff", { type: "USER_POLICY_UPDATED" })).toBe("actively_hunting");
    expect(transitionSubscriptionState("actively_hunting", { type: "ALL_SATISFIED" })).toBe("satisfied");
    expect(transitionSubscriptionState("satisfied", { type: "NEW_EPISODE_AIRED" })).toBe("actively_hunting");
    expect(transitionSubscriptionState("satisfied", { type: "ARCHIVE" })).toBe("archived");
    expect(transitionSubscriptionState("archived", { type: "RESUME" })).toBe("actively_hunting");
  });

  it("skips patrol searches for unreleased titles and enforces exponential backoff", () => {
    const now = Date.parse("2026-12-20T00:00:00Z");
    expect(
      shouldSkipPatrolSearch({
        lifecycleState: "actively_hunting",
        releaseDate: "2027-01-15",
        consecutiveMisses: 0,
        nowMs: now,
      }),
    ).toMatchObject({ skip: true, reason: "awaiting_release" });

    expect(nextPatrolBackoffMs(1)).toBe(6 * 60 * 60 * 1000);
    expect(nextPatrolBackoffMs(5)).toBe(7 * 24 * 60 * 60 * 1000);

    expect(
      shouldSkipPatrolSearch({
        lifecycleState: "backoff",
        consecutiveMisses: 2,
        lastSearchedAtMs: now - 3 * 60 * 60 * 1000,
        nowMs: now,
      }),
    ).toMatchObject({ skip: true, reason: "backoff" });

    expect(
      shouldSkipPatrolSearch({
        lifecycleState: "backoff",
        consecutiveMisses: 1,
        lastSearchedAtMs: now - 7 * 60 * 60 * 1000,
        nowMs: now,
      }),
    ).toEqual({ skip: false });
  });

  it("merges duplicate multi-account subscriptions by (tmdbId, mediaKind)", () => {
    const groups = groupSubscriptionsForPatrol([
      { accountId: "a1", storageId: "cs_1", tmdbId: 2022, type: "anime" },
      { accountId: "a2", storageId: "cs_2", tmdbId: 2022, type: "tv" },
      { accountId: "a1", storageId: "cs_1", tmdbId: 155, type: "movie" },
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.groupKey).toBe("2022:series");
    expect(groups[0]?.subscriptions).toHaveLength(2);
    expect(groups[1]?.groupKey).toBe("155:movie");
  });
});
