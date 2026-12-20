import { describe, it, expect, vi } from "vitest";
import { MediaOrganizer } from "../../src/execution/media-organizer.js";
import { StorageArchiveAdapter } from "../../src/storage/storage-archive-adapter.js";
import type { StorageExecutor } from "../../src/domain/ports.js";

describe("MediaOrganizer", () => {
  it("organizes a movie directory by flattening primary and archiving redundant packages", async () => {
    const movedFiles: Array<{ fileIds: string[]; targetDirectoryId: string }> = [];
    const removedDirs: string[] = [];

    const mockStorage: Partial<StorageExecutor> = {
      listChildDirectories: vi.fn(async (dirId: string) => {
        if (dirId === "movie_root") {
          return [
            { id: "dir_yts", name: "The Hotel New Hampshire (1984) [1080p] [BluRay YTS.MX]" },
            { id: "dir_rarbg", name: "The.Hotel.New.Hampshire.1984.1080p.BluRay.H264-RARBG" },
            { id: "dir_amiable", name: "The.Hotel.New.Hampshire.1984.1080p.BluRay.X264-AMIABLE" },
          ];
        }
        if (dirId === "archive_root" || dirId === "archive_movies") {
          return [];
        }
        return [];
      }),
      listTree: vi.fn(async () => [
        {
          providerFileId: "f_yts",
          path: "The Hotel New Hampshire (1984) [1080p] [BluRay YTS.MX]/hotel.yts.1080p.mp4",
          sizeBytes: 2_000_000_000,
        },
        {
          providerFileId: "f_rarbg",
          path: "The.Hotel.New.Hampshire.1984.1080p.BluRay.H264-RARBG/hotel.rarbg.1080p.mp4",
          sizeBytes: 8_000_000_000,
        },
        {
          providerFileId: "f_amiable",
          path: "The.Hotel.New.Hampshire.1984.1080p.BluRay.X264-AMIABLE/hotel.amiable.1080p.mkv",
          sizeBytes: 10_000_000_000,
        },
      ]),
      createDirectory: vi.fn(async ({ name }) => `created_${name}`),
      moveFiles: vi.fn(async (input) => {
        movedFiles.push(input);
        return { moved: input.fileIds };
      }),
      removeDirectory: vi.fn(async (id) => {
        removedDirs.push(id);
        return { removed: true };
      }),
      renameFile: vi.fn(async () => {}),
    };

    const archiveAdapter = new StorageArchiveAdapter({
      storage: mockStorage as any,
      rootCid: "archive_root",
    });

    const organizer = new MediaOrganizer({
      storage: mockStorage as StorageExecutor,
      archiveAdapter,
    });

    const result = await organizer.organizeMovieDirectory({
      movieDirectoryId: "movie_root",
      title: "新汉普夏饭店",
      year: 1984,
      tmdbId: 11308,
    });

    expect(result.status).toBe("organized");
    // Primary is amiable (highest score based on 10GB size + mkv + amiable)
    expect(result.primaryMovie?.name).toBe("hotel.amiable.1080p.mkv");

    // Primary was lifted from its wrapper to movie_root
    expect(movedFiles).toContainEqual({
      fileIds: ["f_amiable"],
      targetDirectoryId: "movie_root",
    });

    // The other wrapper directories (yts, rarbg) were archived to archive folder
    expect(result.archivedCount).toBeGreaterThanOrEqual(2);
    expect(result.archivedItems).toContain("The Hotel New Hampshire (1984) [1080p] [BluRay YTS.MX]");
    expect(result.archivedItems).toContain("The.Hotel.New.Hampshire.1984.1080p.BluRay.H264-RARBG");

    // Primary's wrapper dir was cleaned up
    expect(removedDirs).toContain("dir_amiable");

    // 电影文件本身也要落到规范名（此前只搬不改名）
    expect(result.renamedTo).toBe("新汉普夏饭店 (1984).mkv");
    expect(mockStorage.renameFile).toHaveBeenCalledWith({
      directoryId: "movie_root",
      fileId: "f_amiable",
      newName: "新汉普夏饭店 (1984).mkv",
    });
  });

  it("目标文件名已被占用时跳过重命名，绝不覆盖", async () => {
    const mockStorage: Partial<StorageExecutor> = {
      listChildDirectories: vi.fn(async () => []),
      listTree: vi.fn(async () => [
        { providerFileId: "f_primary", path: "Movie.2020.1080p.mkv", sizeBytes: 3_000_000_000 },
        { providerFileId: "f_other", path: "电影 (2020).mkv", sizeBytes: 1_000_000 },
      ]),
      createDirectory: vi.fn(async ({ name }) => `created_${name}`),
      moveFiles: vi.fn(async (input) => ({ moved: input.fileIds })),
      removeDirectory: vi.fn(async () => ({ removed: true })),
      renameFile: vi.fn(async () => {}),
    };
    const archiveAdapter = new StorageArchiveAdapter({
      storage: mockStorage as any,
      rootCid: "archive_root",
    });
    const organizer = new MediaOrganizer({
      storage: mockStorage as StorageExecutor,
      archiveAdapter,
    });

    const result = await organizer.organizeMovieDirectory({
      movieDirectoryId: "movie_root",
      title: "电影",
      year: 2020,
      tmdbId: 1,
    });

    expect(result.renameConflict).toBe("电影 (2020).mkv");
    expect(result.renamedTo).toBeUndefined();
    expect(mockStorage.renameFile).not.toHaveBeenCalled();
  });

  it("organizes a TV staging directory into Season folders and archives redundant packages", async () => {
    const movedFiles: Array<{ fileIds: string[]; targetDirectoryId: string }> = [];
    let stagingRemoved = false;

    const mockStorage: Partial<StorageExecutor> = {
      listChildDirectories: vi.fn(async (dirId: string) => {
        if (dirId === "show_root") {
          return [{ id: "season_01_id", name: "Season 01" }];
        }
        if (dirId === "staging_id") {
          return [
            { id: "dir_pack_24", name: "【高清剧集网】桃源暗鬼[全24集].Tougen.Anki.S01.1080p" },
          ];
        }
        return [];
      }),
      listTree: vi.fn(async (input) => {
        if (input.directoryId === "staging_id") {
          return [
            {
              providerFileId: "f_baha_01",
              path: "[ANI] 桃源暗鬼 - 01 [1080P][Baha][WEB-DL].mp4",
              sizeBytes: 1_200_000_000,
            },
            {
              providerFileId: "f_baha_02",
              path: "[ANI] 桃源暗鬼 - 02 [1080P][Baha][WEB-DL].mp4",
              sizeBytes: 1_200_000_000,
            },
            {
              providerFileId: "f_pack_01",
              path: "【高清剧集网】桃源暗鬼[全24集].Tougen.Anki.S01.1080p/Tougen.Anki.S01E01.mp4",
              sizeBytes: 800_000_000,
            },
            {
              providerFileId: "f_pack_02",
              path: "【高清剧集网】桃源暗鬼[全24集].Tougen.Anki.S01.1080p/Tougen.Anki.S01E02.mp4",
              sizeBytes: 800_000_000,
            },
          ];
        }
        return [];
      }),
      createDirectory: vi.fn(async ({ name }) => `created_${name}`),
      moveFiles: vi.fn(async (input) => {
        movedFiles.push(input);
        return { moved: input.fileIds };
      }),
      removeDirectory: vi.fn(async (id) => {
        if (id === "staging_id") stagingRemoved = true;
        return { removed: true };
      }),
      renameFile: vi.fn(async () => {}),
    };

    const archiveAdapter = new StorageArchiveAdapter({
      storage: mockStorage as any,
      rootCid: "archive_root",
    });

    const organizer = new MediaOrganizer({
      storage: mockStorage as StorageExecutor,
      archiveAdapter,
    });

    const result = await organizer.organizeStagingDirectory({
      stagingDirectoryId: "staging_id",
      showDirectoryId: "show_root",
      title: "桃源暗鬼",
      type: "anime",
      year: 2025,
      tmdbId: 253811,
    });

    expect(result.status).toBe("organized");
    expect(result.placedEpisodes).toContain("S01E01");
    expect(result.placedEpisodes).toContain("S01E02");

    // Highest quality (Baha 1.2GB) was moved to Season 01
    expect(movedFiles).toContainEqual({
      fileIds: ["f_baha_01"],
      targetDirectoryId: "season_01_id",
    });
    expect(movedFiles).toContainEqual({
      fileIds: ["f_baha_02"],
      targetDirectoryId: "season_01_id",
    });

    // Redundant pack was archived
    expect(result.archivedCount).toBeGreaterThanOrEqual(1);

    // Staging was removed
    expect(stagingRemoved).toBe(true);
  });

  it("moves and renames matching sidecar subtitles, skips colliding renames, and records rename errors", async () => {
    const movedFiles: Array<{ fileIds: string[]; targetDirectoryId: string }> = [];
    const renamedFiles: Array<{ directoryId: string; fileId: string; newName: string }> = [];

    const mockStorage: Partial<StorageExecutor> = {
      listChildDirectories: vi.fn(async (dirId: string) => {
        if (dirId === "show_root") return [{ id: "season_01_id", name: "Season 01" }];
        return [];
      }),
      listTree: vi.fn(async ({ directoryId }) => {
        if (directoryId === "staging_id") {
          return [
            { providerFileId: "ep1", path: "[Group] Show - 01 [1080p].mkv", sizeBytes: 1_000_000_000 },
            { providerFileId: "ep1_sub_zh", path: "[Group] Show - 01 [1080p].zh.ass", sizeBytes: 120_000 },
            { providerFileId: "ep2", path: "[Group] Show - 02 [1080p].mkv", sizeBytes: 1_000_000_000 },
            { providerFileId: "ep3", path: "[Group] Show - 03 [1080p].mkv", sizeBytes: 1_000_000_000 },
          ];
        }
        if (directoryId === "season_01_id") {
          return [
            { providerFileId: "existing_ep2", path: "Show - S01E02 [Group] [1080p].mkv", sizeBytes: 900_000_000 },
          ];
        }
        return [];
      }),
      createDirectory: vi.fn(async ({ name }) => `created_${name}`),
      moveFiles: vi.fn(async (input) => {
        movedFiles.push(input);
        return { moved: input.fileIds };
      }),
      removeDirectory: vi.fn(async () => ({ removed: true })),
      renameFile: vi.fn(async (input) => {
        if (input.fileId === "ep3") {
          throw new Error("upstream rename failed");
        }
        renamedFiles.push(input);
      }),
    };

    const organizer = new MediaOrganizer({
      storage: mockStorage as StorageExecutor,
      archiveAdapter: new StorageArchiveAdapter({ storage: mockStorage as any, rootCid: "archive_root" }),
    });

    const result = await organizer.organizeStagingDirectory({
      stagingDirectoryId: "staging_id",
      showDirectoryId: "show_root",
      title: "Show",
      type: "anime",
      year: 2025,
      tmdbId: 123,
    });

    expect(renamedFiles).toContainEqual({
      directoryId: "season_01_id",
      fileId: "ep1",
      newName: "Show - S01E01 [Group] [1080p].mkv",
    });
    expect(renamedFiles).toContainEqual({
      directoryId: "season_01_id",
      fileId: "ep1_sub_zh",
      newName: "Show - S01E01 [Group] [1080p].zh.ass",
    });
    expect(movedFiles).toContainEqual({
      fileIds: ["ep1_sub_zh"],
      targetDirectoryId: "season_01_id",
    });
    expect(result.renameConflicts).toContain("Show - S01E02 [Group] [1080p].mkv");
    expect(result.renameErrors).toHaveLength(1);
    expect(result.renameErrors?.[0]?.fileId).toBe("ep3");
    expect(result.renameErrors?.[0]?.error).toContain("upstream rename failed");
  });

  describe("cleanupStagingDirectories", () => {
    it("safely removes empty staging directories and directories with only safe metadata/junk remnants", async () => {
      const removedDirs: string[] = [];
      const mockStorage: Partial<StorageExecutor> = {
        listChildDirectories: vi.fn(async (dirId: string) => {
          if (dirId === "show_root") {
            return [
              { id: "stg_empty", name: "staging-empty-123" },
              { id: "stg_junk", name: "staging-junk-456" },
              { id: "stg_has_video", name: "staging-has-video-789" },
              { id: "season_1", name: "Season 01" },
            ];
          }
          return [];
        }),
        listTree: vi.fn(async ({ directoryId }: { directoryId: string }) => {
          if (directoryId === "stg_empty") {
            return [];
          }
          if (directoryId === "stg_junk") {
            return [
              { providerFileId: "j1", path: "download.url", sizeBytes: 150 },
              { providerFileId: "j2", path: "poster.jpg", sizeBytes: 250000 },
              { providerFileId: "j3", path: "info.nfo", sizeBytes: 1200 },
              { providerFileId: "j4", path: "sub.ass", sizeBytes: 80000 },
            ];
          }
          if (directoryId === "stg_has_video") {
            return [
              { providerFileId: "v1", path: "Episode_01.mp4", sizeBytes: 500_000_000 },
            ];
          }
          return [];
        }),
        removeDirectory: vi.fn(async (id: string) => {
          removedDirs.push(id);
          return { removed: true };
        }),
      };

      const organizer = new MediaOrganizer({
        storage: mockStorage as StorageExecutor,
        archiveAdapter: {} as StorageArchiveAdapter,
      });

      const res = await organizer.cleanupStagingDirectories({ showDirectoryId: "show_root" });

      // 空目录和纯杂质/元数据目录均被安全清理
      expect(res.removed).toContain("staging-empty-123");
      expect(res.removed).toContain("staging-junk-456");
      expect(removedDirs).toContain("stg_empty");
      expect(removedDirs).toContain("stg_junk");

      // 包含真实视频文件的 staging 目录被严正保留
      expect(res.remaining).toContain("staging-has-video-789");
      expect(removedDirs).not.toContain("stg_has_video");
    });
  });
});
