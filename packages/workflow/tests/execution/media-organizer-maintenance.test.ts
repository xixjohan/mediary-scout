import { describe, expect, it, vi } from "vitest";
import {
  applySeasonFileRenames,
  cleanupExtraDirectories,
  planMovieDirectoryMaintenance,
  planTvDirectoryMaintenance,
} from "../../src/execution/media-organizer-maintenance.js";
import type { StorageExecutor } from "../../src/domain/ports.js";

describe("media-organizer-maintenance", () => {
  it("plans TV dry-run renames (including .sc/.tc -> .zh-CN/.zh-TW), cleanups, and category mismatch", async () => {
    const mockStorage: Pick<StorageExecutor, "listChildDirectories" | "listTree"> = {
      listChildDirectories: vi.fn(async (dirId: string) => {
        if (dirId === "show_root") {
          return [
            { id: "s1", name: "Season 01" },
            { id: "stg_empty", name: "staging-07db2fc1" },
            { id: "wrap_empty", name: "EmptyWrapper" },
            { id: "stg_video", name: "staging-has-video" },
          ];
        }
        if (dirId === "anime_root") return [];
        if (dirId === "tv_root") return [{ id: "show_root", name: "克雷瓦提斯 (2025) {tmdb-258348}" }];
        return [];
      }),
      listTree: vi.fn(async ({ directoryId }) => {
        if (directoryId === "s1") {
          return [
            {
              providerFileId: "v1",
              path: "[DBD-Raws][Clevatess][01][1080P][BDRip][HEVC-10bit][FLAC].mkv",
              sizeBytes: 1_500_000_000,
            },
            {
              providerFileId: "sub_sc",
              path: "[DBD-Raws][Clevatess][01][1080P][BDRip][HEVC-10bit][FLAC].sc.ass",
              sizeBytes: 80_000,
            },
            {
              providerFileId: "sub_tc",
              path: "[DBD-Raws][Clevatess][01][1080P][BDRip][HEVC-10bit][FLAC].tc.ass",
              sizeBytes: 80_000,
            },
          ];
        }
        if (directoryId === "stg_empty" || directoryId === "wrap_empty") return [];
        if (directoryId === "stg_video") {
          return [{ providerFileId: "v2", path: "ep2.mkv", sizeBytes: 500_000_000 }];
        }
        return [];
      }),
    };

    const plan = await planTvDirectoryMaintenance({
      storage: mockStorage,
      showDirectoryId: "show_root",
      title: "克雷瓦提斯",
      type: "anime",
      year: 2025,
      tmdbId: 258348,
      expectedCategoryParentId: "anime_root",
      siblingCategoryParentId: "tv_root",
    });

    expect(plan.hasActions).toBe(true);
    expect(plan.renames).toEqual([
      {
        fileId: "v1",
        directoryId: "s1",
        directoryName: "Season 01",
        from: "[DBD-Raws][Clevatess][01][1080P][BDRip][HEVC-10bit][FLAC].mkv",
        to: "克雷瓦提斯 - S01E01 [DBD-Raws] [1080P] [BDRip] [HEVC-10bit] [FLAC].mkv",
        kind: "video",
        episodeCode: "S01E01",
      },
      {
        fileId: "sub_sc",
        directoryId: "s1",
        directoryName: "Season 01",
        from: "[DBD-Raws][Clevatess][01][1080P][BDRip][HEVC-10bit][FLAC].sc.ass",
        to: "克雷瓦提斯 - S01E01 [DBD-Raws] [1080P] [BDRip] [HEVC-10bit] [FLAC].zh-CN.ass",
        kind: "subtitle",
      },
      {
        fileId: "sub_tc",
        directoryId: "s1",
        directoryName: "Season 01",
        from: "[DBD-Raws][Clevatess][01][1080P][BDRip][HEVC-10bit][FLAC].tc.ass",
        to: "克雷瓦提斯 - S01E01 [DBD-Raws] [1080P] [BDRip] [HEVC-10bit] [FLAC].zh-TW.ass",
        kind: "subtitle",
      },
    ]);
    expect(plan.cleanups.map((d) => d.name)).toEqual(["staging-07db2fc1", "EmptyWrapper"]);
    expect(plan.stagingWithVideos.map((d) => d.name)).toEqual(["staging-has-video"]);
    expect(plan.categoryMismatch?.currentCategory).toBe("TV");
    expect(plan.categoryMismatch?.expectedCategory).toBe("Anime");
    expect(mockStorage.listTree).toHaveBeenCalledWith({ directoryId: "stg_empty", maxDepth: 6 });
    expect(mockStorage.listTree).toHaveBeenCalledWith({ directoryId: "stg_video", maxDepth: 6 });
  });

  it("plans movie rename stripping piracy watermark tag", async () => {
    const plan = await planMovieDirectoryMaintenance({
      storage: {
        listChildDirectories: vi.fn(async () => []),
        listTree: vi.fn(async () => [
          {
            providerFileId: "m1",
            path: "蝙蝠侠：黑暗骑士 (2008) [66影视www.66Ys.Co].mp4",
            sizeBytes: 3_000_000_000,
          },
        ]),
      },
      movieDirectoryId: "movie_root",
      title: "蝙蝠侠：黑暗骑士",
      year: 2008,
    });

    expect(plan.renames).toHaveLength(1);
    expect(plan.renames[0]?.to).toBe("蝙蝠侠：黑暗骑士 (2008).mp4");
  });

  it("executes applySeasonFileRenames and cleanupExtraDirectories safely", async () => {
    const renamed: Array<{ fileId: string; newName: string }> = [];
    const removed: string[] = [];

    const mockStorage: Partial<StorageExecutor> = {
      listChildDirectories: vi.fn(async () => [
        { id: "s1", name: "Season 01" },
        { id: "stg_1", name: "staging-old" },
        { id: "empty_wrap", name: "JunkDir" },
        { id: "video_wrap", name: "KeepMe" },
      ]),
      listTree: vi.fn(async ({ directoryId }) => {
        if (directoryId === "s1") {
          return [
            { providerFileId: "v1", path: "[DBD-Raws][Clevatess][01][1080P].mkv", sizeBytes: 1_000_000_000 },
            { providerFileId: "sub1", path: "[DBD-Raws][Clevatess][01][1080P].sc.ass", sizeBytes: 50_000 },
          ];
        }
        if (directoryId === "stg_1") return [];
        if (directoryId === "empty_wrap") {
          return [{ providerFileId: "j1", path: "readme.url", sizeBytes: 120 }];
        }
        if (directoryId === "video_wrap") {
          return [{ providerFileId: "v2", path: "movie.mkv", sizeBytes: 500_000_000 }];
        }
        return [];
      }),
      renameFile: vi.fn(async (input) => {
        renamed.push({ fileId: input.fileId, newName: input.newName });
      }),
      removeDirectory: vi.fn(async (id: string) => {
        removed.push(id);
        return { removed: true };
      }),
    };

    const renameRes = await applySeasonFileRenames({
      storage: mockStorage as StorageExecutor,
      showDirectoryId: "show_root",
      title: "克雷瓦提斯",
    });
    expect(renameRes.renamed).toHaveLength(2);
    expect(renamed).toEqual([
      { fileId: "v1", newName: "克雷瓦提斯 - S01E01 [DBD-Raws] [1080P].mkv" },
      { fileId: "sub1", newName: "克雷瓦提斯 - S01E01 [DBD-Raws] [1080P].zh-CN.ass" },
    ]);

    const cleanRes = await cleanupExtraDirectories({
      storage: mockStorage as StorageExecutor,
      parentDirectoryId: "show_root",
    });
    expect(cleanRes.removed).toEqual(["staging-old", "JunkDir"]);
    expect(cleanRes.remaining).toEqual(["KeepMe"]);
    expect(removed).toEqual(["stg_1", "empty_wrap"]);
  });

  it("scans nested staging dirs past depth 2 so deep videos are not falsely marked empty", async () => {
    const requestedDepths: Array<number | undefined> = [];
    const mockStorage: Pick<StorageExecutor, "listChildDirectories" | "listTree"> = {
      listChildDirectories: vi.fn(async () => [{ id: "stg_deep", name: "staging-deep" }]),
      listTree: vi.fn(async ({ directoryId, maxDepth }) => {
        requestedDepths.push(maxDepth);
        if (directoryId === "stg_deep" && (maxDepth === undefined || maxDepth >= 3)) {
          return [{ providerFileId: "v_deep", path: "Show/Season 1/ep01.mkv", sizeBytes: 500_000_000 }];
        }
        return [];
      }),
    };

    const plan = await planTvDirectoryMaintenance({
      storage: mockStorage,
      showDirectoryId: "show_root",
      title: "新蝙蝠侠",
      type: "anime",
      tmdbId: 2022,
    });

    expect(requestedDepths[0]).toBeGreaterThanOrEqual(6);
    expect(plan.cleanups).toEqual([]);
    expect(plan.stagingWithVideos).toEqual([{ directoryId: "stg_deep", name: "staging-deep" }]);
  });
});
