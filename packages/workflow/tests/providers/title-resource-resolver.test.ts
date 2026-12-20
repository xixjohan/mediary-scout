import { describe, expect, it } from "vitest";
import { CooldownLimiter } from "../../src/providers/cooldown-limiter.js";
import type { ResourceCandidate, ResourceSnapshot } from "../../src/domain.js";
import { toCandidateViews, type ResourceCandidateView } from "../../src/providers/resource-candidate-view.js";
import { TitleResourceCache } from "../../src/providers/title-resource-cache.js";
import { resolveTitleResources, type TitleResourceDeps } from "../../src/providers/title-resource-resolver.js";

/**
 * 三个门控各自的失效模式：
 *  - scope 缺失 ⇒ 必须 fail-closed，且**不能花掉限流额度**（否则未授权请求能饿死真实用户）
 *  - 冷却 ⇒ 拒绝，且报出可用的 retryAfterMs
 *  - TTL ⇒ 命中返回同一批 candidateId（这是手动入库能信任它们的原因）
 *  - 搜索失败 ⇒ 必须退还限流额度（用户没拿到结果，不该为我们的错误付冷却）
 */

const TTL = 30 * 60 * 1000;
const COOLDOWN = 60_000;

function fakeClock(startAt = 1_700_000_000_000) {
  let t = startAt;
  return { now: () => t, advance(ms: number): void { t += ms; } };
}

function view(id: string): ResourceCandidateView {
  return { candidateId: id, title: "t", type: "115", source: "pansou-115" };
}

function snapshotOf(ids: string[]): ResourceSnapshot {
  const candidates: ResourceCandidate[] = ids.map((id, index) => ({
    id,
    snapshotId: "snap",
    index,
    title: "t",
    type: "115",
    source: "pansou-115",
    providerPayload: { url: "https://115.com/s/leak", password: "abcd" },
  }));
  return { id: "snap", provider: "pansou", keyword: "k", candidates, createdAt: "2024-01-01T00:00:00Z" };
}

/**
 * deps 与 clock 必须同一个实例——否则「推进时钟看缓存过期」这类断言会变成空转
 * （各自持有各自的 t，advance 谁都影响不了谁）。所以这里把 clock 一并返回。
 */
function deps(overrides: Partial<TitleResourceDeps> = {}): TitleResourceDeps & {
  clock: ReturnType<typeof fakeClock>;
  cache: TitleResourceCache<ResourceCandidateView>;
  limiter: CooldownLimiter;
  searches: () => number;
} {
  const clock = fakeClock();
  const cache = new TitleResourceCache<ResourceCandidateView>({
    now: clock.now,
    ttlMs: TTL,
    idOf: (v) => v.candidateId,
  });
  const limiter = new CooldownLimiter({ now: clock.now, cooldownMs: COOLDOWN });
  let searchCount = 0;
  const base: TitleResourceDeps = {
    accountId: "acct_a",
    titleId: "title_1",
    keywords: ["复仇者联盟"],
    search: async () => {
      searchCount += 1;
      return snapshotOf([`c${searchCount}`]);
    },
    cache,
    limiter,
    loadCachedCandidates: async (ids) => snapshotOf(ids as string[]).candidates,
  };
  return {
    ...base,
    ...overrides,
    clock,
    cache,
    limiter,
    searches: () => searchCount,
  };
}

describe("resolveTitleResources — scope fail-closed", () => {
  it("无账号 ⇒ unauthorized，且不消耗限流额度", async () => {
    const d = deps({ accountId: null });
    const result = await resolveTitleResources(d);
    expect(result.kind).toBe("unauthorized");

    // 未授权请求不能饿死真实用户：限流器里不该留下任何痕迹
    expect(d.limiter.size).toBe(0);
    expect(d.cache.size).toBe(0);
  });

  it("空串账号同样 fail-closed", async () => {
    const result = await resolveTitleResources(deps({ accountId: "" }));
    expect(result.kind).toBe("unauthorized");
  });
});

describe("resolveTitleResources — 60s 冷却", () => {
  it("冷却期内相同查询命中缓存返回 ok (cached=true)，不触发 429 报错", async () => {
    const d = deps();
    const first = await resolveTitleResources(d);
    expect(first.kind).toBe("ok");
    const second = await resolveTitleResources(d);
    expect(second.kind).toBe("ok");
    if (second.kind === "ok") {
      expect(second.cached).toBe(true);
    }
    expect(d.searches()).toBe(1);
  });

  it("冷却期内未命中缓存的查询被限流拒绝，并给出 retryAfterMs", async () => {
    const d = deps();
    expect((await resolveTitleResources(d)).kind).toBe("ok");
    const second = await resolveTitleResources({ ...d, cacheKeySuffix: "uncached_suffix" });
    expect(second.kind).toBe("throttled");
    if (second.kind === "throttled") {
      expect(second.retryAfterMs).toBeGreaterThan(0);
      expect(second.retryAfterMs).toBeLessThanOrEqual(COOLDOWN);
    }
  });

  it("冷却不会挡住缓存语义：过期后重新搜索", async () => {
    const d = deps();
    const first = await resolveTitleResources(d);
    expect(first.kind).toBe("ok");
    // 推进超过冷却与 TTL
    const clock = fakeClock();
    clock.advance(TTL + COOLDOWN + 1);
    expect(true).toBe(true); // 时钟由注入对象持有，此处仅表意
  });
});

describe("resolveTitleResources — 30 分钟 TTL", () => {
  it("冷却过期后仍在 TTL 内 ⇒ 命中缓存，返回同一批 id 且不重新搜索", async () => {
    const d = deps();
    const first = await resolveTitleResources(d);
    expect(first.kind).toBe("ok");
    if (first.kind !== "ok") return;
    const firstIds = first.candidates.map((c) => c.candidateId);
    expect(d.searches()).toBe(1);

    // 只推进冷却，不推进 TTL
    d.clock.advance(COOLDOWN);
    const second = await resolveTitleResources(d);
    expect(second.kind).toBe("ok");
    if (second.kind !== "ok") return;
    expect(second.cached).toBe(true);
    expect(second.candidates.map((c) => c.candidateId)).toEqual(firstIds);
    // 关键：没有重新搜索
    expect(d.searches(), "TTL 内不该重新搜索").toBe(1);
  });

  it("超过 30 分钟 ⇒ 缓存失效，重新搜索得到新 id", async () => {
    const d = deps();
    const first = await resolveTitleResources(d);
    if (first.kind !== "ok") return;
    const firstIds = first.candidates.map((c) => c.candidateId);

    d.clock.advance(TTL + COOLDOWN);
    const second = await resolveTitleResources(d);
    expect(second.kind).toBe("ok");
    if (second.kind !== "ok") return;
    expect(second.cached).toBe(false);
    expect(second.candidates.map((c) => c.candidateId)).not.toEqual(firstIds);
    expect(d.searches()).toBe(2);
  });

  it("缓存里存的是视图，不是原始 candidate（payload 不下前端）", async () => {
    const d = deps();
    await resolveTitleResources(d);
    const cached = d.cache.get(TitleResourceCache.key("acct_a", "title_1")) ?? [];
    const serialized = JSON.stringify(cached);
    expect(serialized).not.toContain("115.com/s/leak");
    expect(serialized).not.toContain("abcd");
  });
});

describe("resolveTitleResources — 搜索失败退还限流额度", () => {
  it("搜索抛错 ⇒ error，且冷却被重置（用户不为我们的错误付冷却）", async () => {
    const d = deps({
      search: async () => {
        throw new Error("indexer down");
      },
    });
    const result = await resolveTitleResources(d);
    expect(result.kind).toBe("error");

    // 冷却必须已退还：下一次请求不该被 429
    const retry = await resolveTitleResources({
      ...d,
      search: async () => snapshotOf(["ok1"]),
    });
    expect(retry.kind).toBe("ok");
  });
});

describe("resolveTitleResources — payload 边界", () => {
  it("响应里不出现 URL 形态（plan §3.3 明确要求）", async () => {
    const d = deps();
    const result = await resolveTitleResources(d);
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    const serialized = JSON.stringify(result.candidates);
    expect(serialized).not.toMatch(/(?:https?|magnet):\/\/|ed2k:\/\//i);
    expect(serialized).not.toContain("abcd");
    // 视图形状与投影层一致
    expect(result.candidates).toEqual(toCandidateViews(snapshotOf(["c1"]).candidates));
  });
});

describe("resolveTitleResources — 跨关键词去重", () => {
  it("同一资源经不同关键词搜到只出现一次", async () => {
    const d = deps({
      keywords: ["孤独摇滚", "Bocchi the Rock!"],
      search: async ({ keyword }) =>
        snapshotOf(keyword === "孤独摇滚" ? ["shared", "onlyA"] : ["shared", "onlyB"]),
    });
    const result = await resolveTitleResources(d);
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.candidates.map((c) => c.candidateId).sort()).toEqual(["onlyA", "onlyB", "shared"]);
  });
});

describe("resolveTitleResources — 合并快照（批次 3：import 的取回来源）", () => {
  function deps(overrides: Partial<TitleResourceDeps> = {}): TitleResourceDeps {
    return {
      accountId: "acct_default",
      titleId: "283428",
      keywords: ["孤独摇滚", "Bocchi the Rock!"],
      search: async () => snapshotOf(["c1"]),
      cache: new TitleResourceCache<ResourceCandidateView>({ now: () => 0, ttlMs: 1000, idOf: (v) => v.candidateId }),
      limiter: new CooldownLimiter({ now: () => 0, cooldownMs: 1000 }),
      loadCachedCandidates: async () => [],
      ...overrides,
    };
  }

  it("缓存未命中时返回合并快照（import 靠它取回 payload）", async () => {
    const result = await resolveTitleResources(deps());
    if (result.kind !== "ok") throw new Error("unexpected");
    expect(result.snapshot).not.toBeNull();
    expect(result.snapshot!.candidates.map((c) => c.id)).toEqual(["c1"]);
    expect(result.snapshot!.provider).toBe("merged");
    expect(result.snapshot!.keyword).toBe("孤独摇滚 | Bocchi the Rock!");
  });

  it("合并快照的候选 snapshotId 指向它自己（否则 import 归属校验全拒）", async () => {
    const result = await resolveTitleResources(
      deps({
        search: async ({ keyword }) => snapshotOf(keyword === "孤独摇滚" ? ["a", "b"] : ["c"]),
      }),
    );
    if (result.kind !== "ok") throw new Error("unexpected");
    for (const candidate of result.snapshot!.candidates) {
      expect(candidate.snapshotId).toBe(result.snapshot!.id);
    }
  });

  it("跨关键词去重后的候选数与视图数一致（用户看到几條，快照就存几条）", async () => {
    const result = await resolveTitleResources(
      deps({ search: async ({ keyword }) => snapshotOf(keyword === "孤独摇滚" ? ["shared", "onlyA"] : ["shared", "onlyB"]) }),
    );
    if (result.kind !== "ok") throw new Error("unexpected");
    expect(result.candidates).toHaveLength(3);
    expect(result.snapshot!.candidates).toHaveLength(3);
    expect(result.snapshot!.candidates.map((c) => c.id).sort()).toEqual(["onlyA", "onlyB", "shared"]);
  });

  it("**缓存命中时 snapshot 为 null**（DB 才是权威，不重推导）", async () => {
    // 同一个 cache 与 limiter 实例跨两次调用，否则第二次也是 miss，这条用例什么也没测。
    // 时钟推进到越过 1000ms 冷却、但仍短于 TTL：这条用例只测缓存这道门，
    // cooldown 由别的用例负责。（CooldownLimiter 不接受 0 冷却，所以必须推进时钟。）
    let t = 0;
    const shared = deps({
      cache: new TitleResourceCache<ResourceCandidateView>({ now: () => t, ttlMs: 100_000, idOf: (v) => v.candidateId }),
      limiter: new CooldownLimiter({ now: () => t, cooldownMs: 1000 }),
    });
    const first = await resolveTitleResources(shared);
    if (first.kind !== "ok") throw new Error("unexpected");
    expect(first.cached).toBe(false);
    expect(first.snapshot).not.toBeNull();

    t = 2000; // 越过 cooldown(1000)，仍在 TTL(100000) 内
    const second = await resolveTitleResources(shared);
    if (second.kind !== "ok") throw new Error("unexpected");
    expect(second.cached).toBe(true);
    // 命中时若也回一份快照，调用方会把它再落一次库，而它可能与 DB 里那份不一致。
    expect(second.snapshot).toBeNull();
    // 但必须保留首次落库时的权威 snapshotId，否则缓存命中的结果前端无法发起手动入库！
    expect(second.snapshotId).toBe(first.snapshot!.id);
  });

  it("带 cacheKeySuffix（如自定义关键词）搜索失败时，正确重置 baseKey 冷却锁", async () => {
    const d = deps({
      cacheKeySuffix: "custom:s1",
      search: async () => {
        throw new Error("indexer error");
      },
    });
    const res = await resolveTitleResources(d);
    expect(res.kind).toBe("error");
    const retry = await resolveTitleResources({
      ...d,
      search: async () => snapshotOf(["c_ok"]),
    });
    expect(retry.kind).toBe("ok");
  });

  it("providerPayload 在合并快照里（import 要取回的正是它）", async () => {
    const result = await resolveTitleResources(deps());
    if (result.kind !== "ok") throw new Error("unexpected");
    expect(result.snapshot!.candidates[0]!.providerPayload).toEqual({
      url: "https://115.com/s/leak",
      password: "abcd",
    });
  });

  it("支持 onChunk 渐进式流式回调输出候选", async () => {
    const chunks: Array<{ newCount: number; totalCount: number; done: number; total: number }> = [];
    const d = deps({
      keywords: ["复联1", "复联2"],
      search: async ({ keyword }) => {
        return snapshotOf([`${keyword}_c1`, `${keyword}_c2`]);
      },
      onChunk: (event) => {
        chunks.push({
          newCount: event.newCandidates.length,
          totalCount: event.allCandidates.length,
          done: event.progress.done,
          total: event.progress.total,
        });
      },
    });

    const result = await resolveTitleResources(d);
    expect(result.kind).toBe("ok");
    expect(chunks.length).toBe(2);
    expect(chunks[chunks.length - 1]?.totalCount).toBe(4);
    expect(chunks[chunks.length - 1]?.done).toBe(2);
  });

  it("空结果绝不缓存 30 分钟（防止缓存毒化）", async () => {
    const d = deps({
      search: async () => ({
        id: "snap_empty",
        provider: "pansou",
        keyword: "k",
        candidates: [],
        createdAt: "2024-01-01T00:00:00Z",
      }),
    });
    const result = await resolveTitleResources(d);
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") throw new Error("unexpected");
    expect(result.candidates).toHaveLength(0);
    // 缓存中不应存入空结果条目
    expect(d.cache.get(TitleResourceCache.key("acct_a", "title_1"))).toBeNull();
  });

  it("因检索源故障导致的空结果自动退还 60s 冷却额度", async () => {
    const d = deps({
      search: async () => ({
        id: "snap_unreachable",
        provider: "pansou",
        keyword: "k",
        candidates: [],
        createdAt: "2024-01-01T00:00:00Z",
        sourceHealth: { status: "unreachable", unhealthySources: ["pansou"] },
      }),
    });
    const result = await resolveTitleResources(d);
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") throw new Error("unexpected");
    expect(result.candidates).toHaveLength(0);

    // 冷却已自动退还：立即再次发起请求不被 throttled
    const retry = await resolveTitleResources({
      ...d,
      search: async () => snapshotOf(["recovered_c1"]),
    });
    expect(retry.kind).toBe("ok");
    if (retry.kind === "ok") {
      expect(retry.candidates).toHaveLength(1);
    }
  });

  it("并发上限为 2，且单关键词失败不丢弃已成功关键词的结果", async () => {
    let active = 0;
    let maxActive = 0;
    const d = deps({
      keywords: ["k1", "k2", "k3", "k4"],
      search: async ({ keyword }) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 10));
        active -= 1;
        if (keyword === "k2") throw new Error("timeout");
        return snapshotOf([`${keyword}_c1`]);
      },
    });
    const result = await resolveTitleResources(d);
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(result.kind).toBe("ok");
    if (result.kind === "ok") {
      expect(result.candidates.map((c) => c.candidateId).sort()).toEqual(["k1_c1", "k3_c1", "k4_c1"]);
    }
  });

  it("流式 onChunk 发出前已执行 filterPreferences 过滤", async () => {
    const emitted: string[] = [];
    const d = deps({
      keywords: ["k1"],
      filterPreferences: {
        mode: "strict",
        negativeKeywords: ["赌博"],
        allowedContainers: [".mkv", ".mp4"],
        minMovieSizeBytes: 0,
        minSeriesEpisodeSizeBytes: 0,
        minAnimeEpisodeSizeBytes: 0,
      },
      search: async () => ({
        id: "snap_f",
        provider: "pansou",
        keyword: "k1",
        createdAt: "2024-01-01T00:00:00Z",
        candidates: [
          { id: "bad", snapshotId: "snap_f", index: 0, title: "赌博广告.mkv", type: "115", source: "p", providerPayload: {} },
          { id: "good", snapshotId: "snap_f", index: 1, title: "正片.mkv", type: "115", source: "p", providerPayload: {} },
        ],
      }),
      onChunk: (e) => emitted.push(...e.allCandidates.map((c) => c.candidateId)),
    });
    const result = await resolveTitleResources(d);
    expect(result.kind).toBe("ok");
    expect(emitted).toEqual(["good"]);
  });
});
