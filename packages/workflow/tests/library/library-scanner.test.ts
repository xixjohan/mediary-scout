import Database from "better-sqlite3";
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { SQLITE_SCHEMA, upgradeMediaLibraryShape } from "../../src/persistence/sqlite/sqlite-schema.js";
import { SqliteMediaLibraryRepository } from "../../src/persistence/sqlite/sqlite-media-library.js";
import { MediaLibraryScanner } from "../../src/library/library-scanner.js";
import type { DriveFileManager, DriveDirectoryListing } from "../../src/storage/drive-file-manager-types.js";
import type { LibraryScanProgressEvent } from "@media-track/contracts";

describe("MediaLibraryScanner", () => {
  let db: Database.Database;
  let repo: SqliteMediaLibraryRepository;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    db.exec(SQLITE_SCHEMA);
    upgradeMediaLibraryShape(db);

    repo = new SqliteMediaLibraryRepository({
      db,
      now: () => "2026-11-12T10:00:00.000Z",
      transaction: <T>(fn: () => T) => db.transaction(fn),
    });
  });

  afterEach(() => {
    db.close();
  });

  it("should perform full scan, extract seasons/episodes and associate external subtitles", async () => {
    const lib = repo.createLibrary({
      accountId: "acct_default",
      name: "动画媒体库",
      libraryType: "anime",
    });

    const binding = repo.createPathBinding({
      libraryId: lib.id,
      storageId: "pan115_mock",
      remoteFolderId: "cid_root",
      remotePath: "/动漫",
      minFileSizeMb: 50,
      excludeKeywords: ["sample"],
    });

    // Mock DriveFileManager
    const baseListing = {
      storageId: "pan115_mock",
      provider: "pan115",
      currentDirectoryId: "cid_root",
      currentDirectoryName: "Root",
      folderCount: 1,
      fileCount: 0,
      totalSizeBytes: 0,
      breadcrumbs: [],
      rootCid: null,
      moviesCid: null,
      tvCid: null,
      animeCid: null,
    };

    const mockFileManager: DriveFileManager = {
      listDirectory: async (folderId?: string): Promise<DriveDirectoryListing> => {
        if (!folderId || folderId === "cid_root") {
          return {
            ...baseListing,
            items: [
              {
                id: "cid_frieren",
                name: "葬送的芙莉莲 (2023) {tmdb-209867}",
                isFolder: true,
                sizeBytes: 0,
                extension: "",
                updatedAt: "2026-10-01",
                type: "folder",
              },
            ],
            totalCount: 1,
          };
        }
        if (folderId === "cid_frieren") {
          return {
            ...baseListing,
            currentDirectoryId: "cid_frieren",
            items: [
              {
                id: "cid_s1",
                name: "Season 01",
                isFolder: true,
                sizeBytes: 0,
                extension: "",
                updatedAt: "2026-10-01",
                type: "folder",
              },
            ],
            totalCount: 1,
          };
        }
        if (folderId === "cid_s1") {
          return {
            ...baseListing,
            currentDirectoryId: "cid_s1",
            items: [
              {
                id: "file_ep1",
                name: "Frieren - S01E01.1080p.mkv",
                isFolder: false,
                sizeBytes: 500 * 1024 * 1024,
                extension: ".mkv",
                updatedAt: "2026-10-01",
                type: "video",
              },
              {
                id: "sub_ep1",
                name: "Frieren - S01E01.1080p.zh-CN.ass",
                isFolder: false,
                sizeBytes: 100 * 1024,
                extension: ".ass",
                updatedAt: "2026-10-01",
                type: "subtitle",
              },
              {
                id: "file_sample",
                name: "Frieren - sample.mp4",
                isFolder: false,
                sizeBytes: 10 * 1024 * 1024,
                extension: ".mp4",
                updatedAt: "2026-10-01",
                type: "video",
              },
            ],
            totalCount: 3,
          };
        }
        return { ...baseListing, items: [], totalCount: 0 };
      },
      renameItem: async () => {},
      moveItems: async () => ({ movedCount: 1 }),
      copyItems: async () => ({ copiedCount: 1 }),
      deleteItems: async () => ({ deletedCount: 1 }),
      createFolder: async () => ({ id: "cid_new", name: "new" }),
    };

    const events: LibraryScanProgressEvent[] = [];
    const scanner = new MediaLibraryScanner({
      repo,
      getFileManager: async () => mockFileManager,
      searchMetadata: async () => ({
        tmdbId: 209867,
        title: "葬送的芙莉莲",
        rating: 9.0,
        overview: "魔王打倒后，精灵芙莉莲的旅途...",
        genres: ["动画", "奇幻"],
      }),
    });

    const result = await scanner.scanBinding(binding.id, {
      onProgress: (ev) => events.push(ev),
    });

    // 验证结果
    expect(result.ingestedEpisodes).toBe(1);
    expect(events.length).toBeGreaterThan(3);
    expect(events[events.length - 1]?.stage).toBe("COMPLETED");

    // 检查 DB 数据
    const items = repo.listMediaItems({ libraryId: lib.id });
    expect(items.total).toBe(1);
    const frieren = items.items[0]!;
    expect(frieren.title).toBe("葬送的芙莉莲");
    expect(frieren.tmdbId).toBe(209867);

    const seasons = repo.listSeasons(frieren.id);
    expect(seasons.length).toBe(1);
    expect(seasons[0]?.seasonNumber).toBe(1);

    const episodes = repo.listEpisodes(seasons[0]!.id);
    expect(episodes.length).toBe(1);
    expect(episodes[0]?.episodeNumber).toBe(1);
    expect(episodes[0]?.fileName).toBe("Frieren - S01E01.1080p.mkv");
    // 验证字幕关联
    expect(episodes[0]?.subtitles.length).toBe(1);
    expect(episodes[0]?.subtitles[0]?.format).toBe("ass");
    expect(episodes[0]?.subtitles[0]?.type).toBe("external");

    // 验证重入保护
    expect(scanner.isBindingRunning(binding.id)).toBe(false);
  });

  it("should escape regex metacharacters in excludeKeywords, tighten subtitle boundaries, hash episodeIds/snapshots, and negative-cache failed TMDB lookups", async () => {
    const lib = repo.createLibrary({
      accountId: "acct_default",
      name: "综合库",
      libraryType: "movie",
    });

    const binding = repo.createPathBinding({
      libraryId: lib.id,
      storageId: "pan115_mock",
      remoteFolderId: "cid_root",
      remotePath: "/电影",
      minFileSizeMb: 50,
      excludeKeywords: ["[sample]+(v2)?"],
    });

    const baseListing = {
      storageId: "pan115_mock",
      provider: "pan115",
      currentDirectoryId: "cid_root",
      currentDirectoryName: "Root",
      folderCount: 0,
      fileCount: 5,
      totalSizeBytes: 0,
      breadcrumbs: [],
      rootCid: null,
      moviesCid: null,
      tvCid: null,
      animeCid: null,
    };

    const mockFileManager: DriveFileManager = {
      listDirectory: async (): Promise<DriveDirectoryListing> => ({
        ...baseListing,
        items: [
          {
            id: "alpha_SAME6X",
            name: "Movie.mkv",
            isFolder: false,
            sizeBytes: 500 * 1024 * 1024,
            extension: ".mkv",
            updatedAt: "2026-10-01",
            type: "video",
          },
          {
            id: "beta_SAME6X",
            name: "Movie 2.mkv",
            isFolder: false,
            sizeBytes: 500 * 1024 * 1024,
            extension: ".mkv",
            updatedAt: "2026-10-01",
            type: "video",
          },
          {
            id: "gamma_excl",
            name: "Excluded.[sample]+(v2)?.mkv",
            isFolder: false,
            sizeBytes: 500 * 1024 * 1024,
            extension: ".mkv",
            updatedAt: "2026-10-01",
            type: "video",
          },
          {
            id: "sub_m1",
            name: "Movie.zh-CN.ass",
            isFolder: false,
            sizeBytes: 50 * 1024,
            extension: ".ass",
            updatedAt: "2026-10-01",
            type: "subtitle",
          },
          {
            id: "sub_m2",
            name: "Movie 2.ass",
            isFolder: false,
            sizeBytes: 50 * 1024,
            extension: ".ass",
            updatedAt: "2026-10-01",
            type: "subtitle",
          },
        ],
        totalCount: 5,
      }),
      renameItem: async () => {},
      moveItems: async () => ({ movedCount: 1 }),
      copyItems: async () => ({ copiedCount: 1 }),
      deleteItems: async () => ({ deletedCount: 1 }),
      createFolder: async () => ({ id: "cid_new", name: "new" }),
    };

    const metadataCalls: string[] = [];
    const scanner = new MediaLibraryScanner({
      repo,
      getFileManager: async () => mockFileManager,
      searchMetadata: async (query) => {
        metadataCalls.push(query);
        return null;
      },
    });

    const result = await scanner.scanBinding(binding.id);
    // Excluded.[sample]+(v2)?.mkv must be excluded without throwing RegExp SyntaxError
    expect(result.ingestedEpisodes).toBe(2);

    const snapshot = repo.getScanSnapshot(binding.id, "cid_root");
    expect(snapshot?.lastModifiedHash).toMatch(/^[a-f0-9]{64}$/);

    const allEpisodes = repo.listEpisodesByBinding(binding.id);
    expect(allEpisodes).toHaveLength(2);
    // Distinct deterministic hashed episodeIds even though file.id ends with identical 6 chars
    expect(new Set(allEpisodes.map((e) => e.id)).size).toBe(2);

    const movieEp = allEpisodes.find((e) => e.fileName === "Movie.mkv")!;
    expect(movieEp.subtitles.map((s) => s.title)).toEqual(["Movie.zh-CN.ass"]);

    const movie2Ep = allEpisodes.find((e) => e.fileName === "Movie 2.mkv")!;
    expect(movie2Ep.subtitles.map((s) => s.title)).toEqual(["Movie 2.ass"]);

    // Negative cache: repeated unmatched titles should only query searchMetadata once per key
    const dupLib = repo.createLibrary({
      accountId: "acct_default",
      name: "剧集未匹配库",
      libraryType: "tv",
    });
    const dupBinding = repo.createPathBinding({
      libraryId: dupLib.id,
      storageId: "pan115_dup",
      remoteFolderId: "cid_dup",
      remotePath: "/剧集",
      minFileSizeMb: 50,
    });
    metadataCalls.length = 0;
    const dupScanner = new MediaLibraryScanner({
      repo,
      getFileManager: async () => ({
        ...mockFileManager,
        listDirectory: async (folderId?: string): Promise<DriveDirectoryListing> => {
          if (!folderId || folderId === "cid_dup") {
            return {
              ...baseListing,
              storageId: "pan115_dup",
              currentDirectoryId: "cid_dup",
              items: [
                {
                  id: "cid_unknown_show",
                  name: "UnknownShow (2024)",
                  isFolder: true,
                  sizeBytes: 0,
                  extension: "",
                  updatedAt: "2026-10-01",
                  type: "folder",
                },
              ],
              totalCount: 1,
            };
          }
          return {
            ...baseListing,
            storageId: "pan115_dup",
            currentDirectoryId: "cid_unknown_show",
            items: [
              {
                id: "dup_e1",
                name: "UnknownShow.S01E01.mkv",
                isFolder: false,
                sizeBytes: 300 * 1024 * 1024,
                extension: ".mkv",
                updatedAt: "2026-10-01",
                type: "video",
              },
              {
                id: "dup_e2",
                name: "UnknownShow.S01E02.mkv",
                isFolder: false,
                sizeBytes: 300 * 1024 * 1024,
                extension: ".mkv",
                updatedAt: "2026-10-01",
                type: "video",
              },
              {
                id: "dup_e3",
                name: "UnknownShow.S01E03.mkv",
                isFolder: false,
                sizeBytes: 300 * 1024 * 1024,
                extension: ".mkv",
                updatedAt: "2026-10-01",
                type: "video",
              },
            ],
            totalCount: 3,
          };
        },
      }),
      searchMetadata: async (query) => {
        metadataCalls.push(query);
        return null;
      },
    });
    await dupScanner.scanBinding(dupBinding.id);
    expect(metadataCalls).toHaveLength(1);
  });
});
