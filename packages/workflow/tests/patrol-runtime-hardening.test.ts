import { describe, expect, it, vi } from "vitest";
import { Pan115OpenClient } from "../src/storage/pan115-open-client.js";
import { Pan115ApiGuard, Pan115RiskControlError, Storage115Executor } from "../src/storage/storage-115-executor.js";
import { memoizeAccountContextResolver } from "../src/execution/worker-patrol-helpers.js";
import { sweepOrphanStagingDirs } from "../src/execution/staging-janitor.js";
import { RealResourceProviderV2 } from "../src/acquisition-v2/real-provider-adapter.js";
import { CandidateRegistry } from "../src/acquisition-v2/candidate-registry.js";
import { JevPrefilterProvider } from "../src/providers/jev-prefilter-provider.js";
import { searchFilterFailureReason } from "../src/acquisition-v2/search-filter-diagnostics.js";
import { computeNoCoverageBackoffMs, isInNoCoverageBackoff } from "../src/execution/patrol-scope.js";
import type { ResourceProvider } from "../src/domain/ports.js";
import type { ResourceSnapshot } from "../src/domain/domain.js";

describe("patrol runtime hardening (2026-12-21 production audit fixes)", () => {
  it("Pan115OpenClient.ensureValidToken honors custom minValidityMs for proactive keep-alive", async () => {
    const now = Date.now();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          state: true,
          code: 0,
          data: {
            access_token: "fresh-access",
            refresh_token: "fresh-refresh",
            expires_in: 7200,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const client = new Pan115OpenClient({
      credentials: {
        accessToken: "old-access",
        refreshToken: "old-refresh",
        expiresAt: now + 15 * 60 * 1000, // 15 min left (>5m default, <=25m keep-alive threshold)
      },
      fetchImpl: fetchMock,
    });

    // Default 5m buffer does not refresh
    expect(await client.ensureValidToken()).toBe("old-access");
    expect(fetchMock).toHaveBeenCalledTimes(0);

    // Explicit 25m proactive window triggers refresh immediately
    expect(await client.ensureValidToken(25 * 60 * 1000)).toBe("fresh-access");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(client.getCredentials().expiresAt).toBeGreaterThan(now + 60 * 60 * 1000);
  });

  it("Pan115OpenClient.addOfflineTask treats code=10008 (任务已存在) as idempotent alreadyTransferred", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          state: false,
          code: 10008,
          message: "任务已存在，请勿输入重复的链接地址",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const client = new Pan115OpenClient({
      credentials: {
        accessToken: "valid-token",
        refreshToken: "valid-refresh",
        expiresAt: Date.now() + 60 * 60 * 1000,
      },
      fetchImpl: fetchMock,
    });

    const result = await client.addOfflineTask({
      url: "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567",
      directoryId: "12345",
    });
    expect(result.ok).toBe(true);
    expect(result.alreadyTransferred).toBe(true);
    expect(result.message).toContain("任务已存在");
  });

  it("Pan115ApiGuard.forkForRun isolates per-run call budgets while sharing circuit-breaker state", async () => {
    const baseGuard = new Pan115ApiGuard({ maxCallsPerOperation: 2, minDelayMs: 0 });
    const run1 = baseGuard.forkForRun();
    const run2 = baseGuard.forkForRun();

    await run1.run("listItems", async () => []);
    await run1.run("listItems", async () => []);
    await expect(run1.run("listItems", async () => [])).rejects.toThrow(Pan115RiskControlError);

    // Run 2 has its own fresh call budget
    expect(run2.callsSpent()).toBe(0);
    await expect(run2.run("listItems", async () => [])).resolves.toEqual([]);

    // Risk-control circuit breaker opened in run 2 propagates to run 3 immediately
    await expect(
      run2.run("listItems", async () => {
        throw new Error("已达到当前访问上限");
      }),
    ).rejects.toThrow(Pan115RiskControlError);
    const run3 = baseGuard.forkForRun();
    await expect(run3.run("listItems", async () => [])).rejects.toThrow(/circuit breaker open/);
  });

  it("memoizeAccountContextResolver forks Storage115Executor per call while caching context", async () => {
    const api = {
      listItems: vi.fn(async () => []),
      createFolder: vi.fn(async () => "1"),
      receiveShare: vi.fn(async () => ({ ok: true, message: "" })),
      addOfflineTask: vi.fn(async () => ({ ok: true, message: "" })),
      removeOfflineTask: vi.fn(async () => ({ ok: true, message: "" })),
      listOfflineTasks: vi.fn(async () => []),
      moveItems: vi.fn(async () => ({ ok: true, message: "" })),
      deleteItems: vi.fn(async () => ({ ok: true, message: "" })),
      renameFile: vi.fn(async () => ({ ok: true, message: "" })),
      getDirectoryInfo: vi.fn(async () => null),
    };
    const resolve = vi.fn(async () => ({
      storage: new Storage115Executor({ api, apiGuardOptions: { maxCallsPerOperation: 5, minDelayMs: 0 } }),
      tag: "cached",
    }));
    const memoized = memoizeAccountContextResolver(resolve)!;

    const ctx1 = await memoized("acc1", "cs1");
    const ctx2 = await memoized("acc1", "cs1");
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(ctx1.storage).not.toBe(ctx2.storage);
  });

  it("staging-janitor yields gracefully at budget headroom and saves cursor instead of failing", async () => {
    const settings = new Map<string, string>();
    let calls = 0;
    const logs: string[] = [];
    const result = await sweepOrphanStagingDirs({
      now: "2026-12-21T12:00:00.000Z",
      log: (line) => logs.push(line),
      repository: {
        getWorkflowRunSnapshot: async () => null,
        getAccountSetting: async (_acc, key) => settings.get(key) ?? null,
        setAccountSetting: async (_acc, key, value) => {
          settings.set(key, value);
        },
        listTrackedSeasonStates: async () => [],
        listActiveWorkflowRuns: async () => [],
        findActiveStagingRecovery: async () => null,
        reserveWorkflowRun: async () => ({ status: "reserved" }) as never,
      },
      drives: [
        {
          accountId: "acc1",
          storageId: "cs1",
          status: "active",
          provider: "pan115",
          tvCid: "tv-root",
          animeCid: null,
          executor: {
            listChildDirectories: async (dirId) => {
              calls += 1;
              if (dirId === "tv-root") {
                return [
                  { id: "show-1", name: "Show 1" },
                  { id: "show-2", name: "Show 2" },
                  { id: "show-3", name: "Show 3" },
                ];
              }
              return [];
            },
            listTree: async () => [],
            removeDirectory: async () => ({ removed: true, message: "" }),
            apiCallCount: () => 255 + calls, // >= 295 - 40 headroom after show-1
            apiCallBudget: () => 295,
          },
        },
      ],
    });

    expect(result.held).toBe(false);
    expect(settings.get("staging_janitor_cursor:cs1")).toBe("show-1");
    expect(logs.some((line) => line.includes("paused at cursor"))).toBe(true);
    expect(logs.some((line) => line.includes("failed:"))).toBe(false);
  });

  it("RealResourceProviderV2 skips Jev LLM prefilter when deterministic policy drops all candidates", async () => {
    const rawSnapshot: ResourceSnapshot = {
      id: "snap-1",
      provider: "pansou",
      keyword: "凡人修仙传",
      createdAt: "2026-12-21T00:00:00.000Z",
      candidates: [
        { id: "c1", snapshotId: "snap-1", index: 0, title: "凡人修仙传 E01-E20 1080p", type: "115", source: "pansou", providerPayload: { url: "https://115.com/s/aaa" } },
        { id: "c2", snapshotId: "snap-1", index: 1, title: "凡人修仙传 E21-E40 1080p", type: "115", source: "pansou", providerPayload: { url: "https://115.com/s/bbb" } },
      ],
    };
    const rawProvider: ResourceProvider = { search: vi.fn(async () => rawSnapshot) };
    const judgeMock = { judgeCandidates: vi.fn() };
    const jevPrefilter = new JevPrefilterProvider({
      inner: rawProvider,
      target: { title: "凡人修仙传", aliases: [], kind: "tv", year: 2020 },
      judge: judgeMock,
      log: () => undefined,
    });
    const providerV2 = new RealResourceProviderV2({
      provider: rawProvider,
      registry: new CandidateRegistry(),
      workflowRunId: "run-1",
      policyFilter: {
        accept: () => false,
        rejectReason: () => "episode_filtered",
      },
      prefilter: jevPrefilter,
    });

    const v2Snap = await providerV2.search("凡人修仙传");
    expect(v2Snap.candidates).toHaveLength(0);
    expect(judgeMock.judgeCandidates).not.toHaveBeenCalled();
    expect(v2Snap.filterSummary?.policyDropped).toBe(2);
  });

  it("searchFilterFailureReason returns null when all policy rejections are wrong_title", () => {
    const wrongTitleOnly = searchFilterFailureReason([
      {
        type: "resource_filter_applied",
        message: "候选准入结果",
        data: {
          inputCount: 30,
          keptCount: 0,
          policyDropped: 30,
          policyReasons: { wrong_title: 30 },
          sourceStatus: "healthy",
        },
      },
    ]);
    expect(wrongTitleOnly).toBeNull();

    const mixedWithMissingTerm = searchFilterFailureReason([
      {
        type: "resource_filter_applied",
        message: "候选准入结果",
        data: {
          inputCount: 35,
          keptCount: 0,
          policyDropped: 35,
          policyReasons: { wrong_title: 30, missing_term: 5 },
          sourceStatus: "healthy",
        },
      },
    ]);
    expect(mixedWithMissingTerm).toContain("未满足包含条件");
  });

  it("computeNoCoverageBackoffMs applies 3d/7d theatrical backoff for recent movies", () => {
    const now = "2026-12-21T00:00:00.000Z";
    const dayMs = 24 * 60 * 60 * 1000;
    expect(
      computeNoCoverageBackoffMs(1, { mediaType: "movie", releaseDate: "2026-12-18", now }),
    ).toBe(3 * dayMs);
    expect(
      computeNoCoverageBackoffMs(3, { mediaType: "movie", releaseDate: "2026-12-18", now }),
    ).toBe(7 * dayMs);
    expect(
      isInNoCoverageBackoff({
        consecutiveNoCoverage: 1,
        lastNoCoverageAt: "2026-12-20T00:00:00.000Z",
        mediaType: "movie",
        releaseDate: "2026-12-18",
        now,
      }),
    ).toBe(true);
    // Older movie (>45d) keeps standard 0d backoff for 1 miss
    expect(
      computeNoCoverageBackoffMs(1, { mediaType: "movie", releaseDate: "2025-01-01", now }),
    ).toBe(0);
  });
});
