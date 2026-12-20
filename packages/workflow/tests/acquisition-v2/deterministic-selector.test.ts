import { describe, expect, it, vi } from "vitest";
import {
  executeDeterministicFallback,
  pickBestCandidate,
  scoreCandidate,
  type CandidateLike,
} from "../../src/acquisition-v2/deterministic-selector.js";

describe("scoreCandidate", () => {
  it("根据 4K 偏好优先给 2160p 打高分", () => {
    const c4k: CandidateLike = {
      id: "1",
      title: "流浪地球2 2023 2160p UHD HDR 内嵌中字",
      seeders: 10,
      sizeBytes: 15 * 1024 * 1024 * 1024,
    };
    const c1080p: CandidateLike = {
      id: "2",
      title: "流浪地球2 2023 1080p HD",
    };

    expect(scoreCandidate(c4k, "4K")).toBeGreaterThan(scoreCandidate(c1080p, "4K"));
  });


  it("密码压缩包与可执行木马假种被严重扣分并淘汰", () => {
    const passwordJunk: CandidateLike = {
      id: "junk1",
      title: "流浪地球2 2160p 密码在压缩包内.rar",
    };
    const exeJunk: CandidateLike = {
      id: "junk2",
      title: "流浪地球2 setup.exe 播放器安装",
    };

    expect(scoreCandidate(passwordJunk, "4K")).toBeLessThan(-200);
    expect(scoreCandidate(exeJunk, "4K")).toBeLessThan(-500);
  });

  it("当仅缺 1 集 (1/12) 时，裁决器联动导致整季大包被扣分并淘汰", () => {
    const completePack: CandidateLike = {
      id: "pack",
      title: "剧名 S01 Complete 1080p BDRip",
    };
    const singleEp: CandidateLike = {
      id: "single",
      title: "剧名 S01E11 1080p WebRip",
    };

    const candidates = [completePack, singleEp];
    const best = pickBestCandidate(candidates, "1080p", {
      missingEpisodesCount: 1,
      totalEpisodesCount: 12,
    });

    expect(best?.id).toBe("single");
  });

  it("预告片/花絮被严重扣分", () => {
    const trailer: CandidateLike = {
      id: "3",
      title: "流浪地球2 预告片 Trailer 1080p",
    };
    expect(scoreCandidate(trailer, "1080p")).toBeLessThan(0);
  });
});

describe("pickBestCandidate", () => {
  it("从候选池中挑出最优项", () => {
    const candidates: CandidateLike[] = [
      {
        id: "low",
        title: "流浪地球2 720p",
      },
      {
        id: "best",
        title: "流浪地球2 2160p 4K 内嵌中字",
        seeders: 25,
      },
    ];

    const best = pickBestCandidate(candidates, "4K");
    expect(best?.id).toBe("best");
  });

  it("空列表返回 null", () => {
    expect(pickBestCandidate([], "4K")).toBeNull();
  });

  it("所有候选均为负分/毒种时返回 null，绝不兜底返回 candidates[0]", () => {
    const poisoned: CandidateLike[] = [
      { id: "p1", title: "流浪地球2 2160p 密码在压缩包内.rar" },
      { id: "p2", title: "流浪地球2 setup.exe 木马安装包" },
      { id: "p3", title: "流浪地球2 预告片 Trailer 1080p" },
    ];
    expect(pickBestCandidate(poisoned, "4K")).toBeNull();
  });
});

describe("executeDeterministicFallback", () => {
  it("转存剧集后自动执行规范化重命名并保留技术标签", async () => {
    const renamesSpy = vi.fn().mockResolvedValue({ success: true, count: 1 });
    const fakeSandbox = {
      getObservedSnapshots: () => [
        {
          id: "snap1",
          keyword: "桃源暗鬼",
          searchedAt: new Date().toISOString(),
          candidates: [
            {
              id: "cand1",
              title: "[LoliHouse] TOUGEN ANKI - 02 [WebRip 1080p HEVC-10bit AAC].mkv",
              seeders: 5,
              sizeBytes: 600 * 1024 * 1024,
            },
          ],
        },
      ],
      transferCandidate: vi.fn().mockResolvedValue(undefined),
      inspectStaging: vi.fn().mockResolvedValue([
        { id: "f1", path: "/staging/[LoliHouse] TOUGEN ANKI - 02 [WebRip 1080p HEVC-10bit AAC].mkv", size: 600 * 1024 * 1024 },
      ]),
      moveToSeason: vi.fn().mockResolvedValue(undefined),
      getPrimaryTitle: () => "桃源暗鬼",
      renameTargetFiles: renamesSpy,
      markObtained: vi.fn().mockResolvedValue(undefined),
      discardStaging: vi.fn().mockResolvedValue(undefined),
      finish: vi.fn().mockResolvedValue(undefined),
    } as any;

    const result = await executeDeterministicFallback(fakeSandbox, {
      movie: false,
      qualityPreference: "1080p",
      keyword: "桃源暗鬼",
    });

    expect(result.success).toBe(true);
    expect(fakeSandbox.moveToSeason).toHaveBeenCalledWith({
      moves: [{ season: 1, fileIds: ["f1"] }],
    });
    expect(renamesSpy).toHaveBeenCalledWith({
      season: 1,
      renames: [
        {
          fileId: "f1",
          newName: "桃源暗鬼 - S01E02 [LoliHouse] [WebRip 1080p HEVC-10bit AAC].mkv",
        },
      ],
    });
    expect(fakeSandbox.markObtained).toHaveBeenCalledWith({
      codes: ["S01E02"],
    });
  });

  it("使用实际 target season 并将匹配字幕一起迁入季目录，不按数组下标伪造集数", async () => {
    const renamesSpy = vi.fn().mockResolvedValue({ success: true, count: 1 });
    const fakeSandbox = {
      getObservedSnapshots: () => [
        {
          id: "snap1",
          keyword: "测试剧",
          searchedAt: new Date().toISOString(),
          candidates: [
            {
              id: "cand1",
              title: "测试剧 第二季 1080p 中字",
              seeders: 10,
              sizeBytes: 2 * 1024 * 1024 * 1024,
            },
          ],
        },
      ],
      transferCandidate: vi.fn().mockResolvedValue({
        attempt: { status: "succeeded", materializedFileIds: ["v1", "s1", "u1"] },
        staging: [{ id: "v1" }, { id: "s1" }, { id: "u1" }],
      }),
      inspectStaging: vi.fn().mockResolvedValue([
        { id: "v1", path: "/staging/Show - 05 [1080p].mkv", size: 900 * 1024 * 1024, isVideo: true },
        { id: "s1", path: "/staging/Show - 05 [1080p].ass", size: 100_000, isSubtitle: true },
        { id: "u1", path: "/staging/random-bonus-no-episode.mkv", size: 50_000_000, isVideo: true },
      ]),
      moveToSeason: vi.fn().mockResolvedValue(undefined),
      getPrimaryTitle: () => "测试剧",
      renameTargetFiles: renamesSpy,
      markObtained: vi.fn().mockResolvedValue(undefined),
      discardStaging: vi.fn().mockResolvedValue(undefined),
      finish: vi.fn().mockResolvedValue(undefined),
    } as any;

    const result = await executeDeterministicFallback(fakeSandbox, {
      movie: false,
      season: 2,
      qualityPreference: "1080p",
      keyword: "测试剧",
    });

    expect(result.success).toBe(true);
    expect(fakeSandbox.moveToSeason).toHaveBeenCalledWith({
      moves: [{ season: 2, fileIds: ["v1", "s1"] }],
    });
    expect(renamesSpy).toHaveBeenCalledWith({
      season: 2,
      renames: [
        {
          fileId: "v1",
          newName: "测试剧 - S02E05 [1080p].mkv",
        },
      ],
    });
    expect(fakeSandbox.markObtained).toHaveBeenCalledWith({
      codes: ["S02E05"],
    });
  });

  it("电影降级转存或 flattenMovie 失败时绝不调用 markObtained(['MOVIE'])", async () => {
    const failedTransferSandbox = {
      getObservedSnapshots: () => [
        {
          id: "snap1",
          keyword: "测试电影",
          searchedAt: new Date().toISOString(),
          candidates: [{ id: "c1", title: "测试电影 2024 4K 中字", seeders: 5 }],
        },
      ],
      transferCandidate: vi.fn().mockResolvedValue({
        attempt: { status: "failed", providerMessage: "链接已过期", materializedFileIds: [] },
        staging: [],
      }),
      flattenMovie: vi.fn(),
      markObtained: vi.fn(),
      finish: vi.fn(),
    } as any;

    const r1 = await executeDeterministicFallback(failedTransferSandbox, {
      movie: true,
      keyword: "测试电影",
    });
    expect(r1.success).toBe(false);
    expect(failedTransferSandbox.markObtained).not.toHaveBeenCalled();

    const failedFlattenSandbox = {
      getObservedSnapshots: () => [
        {
          id: "snap1",
          keyword: "测试电影",
          searchedAt: new Date().toISOString(),
          candidates: [{ id: "c1", title: "测试电影 2024 4K 中字", seeders: 5 }],
        },
      ],
      transferCandidate: vi.fn().mockResolvedValue({
        attempt: { status: "succeeded", materializedFileIds: ["m1"] },
        staging: [{ id: "m1" }],
      }),
      flattenMovie: vi.fn().mockRejectedValue(new Error("FLATTEN_NOT_DONE")),
      markObtained: vi.fn(),
      finish: vi.fn(),
    } as any;

    const r2 = await executeDeterministicFallback(failedFlattenSandbox, {
      movie: true,
      keyword: "测试电影",
    });
    expect(r2.success).toBe(false);
    expect(failedFlattenSandbox.markObtained).not.toHaveBeenCalled();
  });
});
