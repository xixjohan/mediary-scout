import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseEpisodeFileIdentity,
  resolveLibraryEpisodeFileMatch,
  resolvePlayTarget,
} from "../../src/execution/play-target.js";
import { MediaLibraryScanner } from "../../src/library/library-scanner.js";
import { SQLITE_SCHEMA, upgradeMediaLibraryShape } from "../../src/persistence/sqlite/sqlite-schema.js";
import { SqliteMediaLibraryRepository } from "../../src/persistence/sqlite/sqlite-media-library.js";
import type { DriveDirectoryListing, DriveFileManager } from "../../src/storage/drive-file-manager-types.js";

function episode(overrides: Record<string, unknown> = {}) {
  return {
    id: "ep_1",
    seasonId: "season_1",
    bindingId: "bind_1",
    episodeNumber: 1,
    storageId: "cs_1",
    fileId: "file_1",
    fileName: "Show - S01E01 - 1080p.mp4",
    versionTag: "v1",
    isDefaultVersion: false,
    pickCode: "pc1",
    sizeBytes: 1000,
    resolution: "1080p",
    videoCodec: "h264",
    subtitles: [],
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makePlayRepo(input: {
  tmdbId?: number;
  mediaType?: "movie" | "tv";
  trackedStates?: unknown[];
  seasons?: Array<{ seasonNumber: number; episodes: ReturnType<typeof episode>[] }>;
}) {
  const tmdbId = input.tmdbId ?? 100;
  const mediaType = input.mediaType ?? "tv";
  const seasons = input.seasons ?? [{ seasonNumber: 1, episodes: [episode()] }];
  const allEpisodes = seasons.flatMap((s) => s.episodes);
  const item = {
    id: "item_1",
    libraryId: "lib_1",
    tmdbId,
    mediaType,
    title: "Test Show",
    genres: [],
    isMetadataLocked: false,
    reviewStatus: "auto_accepted",
    createdAt: "",
    updatedAt: "",
  };
  const library = {
    id: "lib_1",
    accountId: "acct_default",
    name: "L",
    libraryType: "tv",
    posterStyle: "poster",
    isPinned: false,
    sortOrder: 0,
    defaultDeliveryMode: "redirect",
    createdAt: "",
    updatedAt: "",
  };
  const store = {
    listLibraries: (accountId: string) => (accountId === "acct_default" ? [library] : []),
    listPathBindings: () => [{ id: "bind_1", libraryId: "lib_1", storageId: "cs_1", deliveryMode: "inherit" }],
    findMediaItemByTmdb: (libraryId: string, id: number) =>
      libraryId === "lib_1" && id === tmdbId ? item : null,
    listSeasons: () =>
      seasons.map((s) => ({
        id: `season_${s.seasonNumber}`,
        mediaItemId: "item_1",
        seasonNumber: s.seasonNumber,
        name: `S${s.seasonNumber}`,
        totalEpisodes: s.episodes.length,
      })),
    listEpisodes: (seasonId: string) => {
      const season = seasons.find((s) => `season_${s.seasonNumber}` === seasonId);
      return season?.episodes ?? [];
    },
    findEpisodeByStorageFile: (storageId: string, fileId: string) =>
      allEpisodes.find((ep) => ep.storageId === storageId && ep.fileId === fileId) ?? null,
  };
  return {
    listTrackedSeasonStates: async () => input.trackedStates ?? [],
    listActiveWorkflowRuns: async () => [],
    mediaLibraryStore: store,
  };
}

describe("parseEpisodeFileIdentity", () => {
  it("parses compact Chinese episode numbers without mistaking years", () => {
    expect(parseEpisodeFileIdentity("1986.西游记-01猴王初问世.mp4", { fallbackSeason: 1 })).toMatchObject({
      status: "candidate",
      seasonNumber: 1,
      episodeNumber: 1,
      source: "compact-chinese",
    });
    expect(parseEpisodeFileIdentity("1986.西游记-22四探无底洞.mp4", { fallbackSeason: 1 })).toMatchObject({
      status: "candidate",
      seasonNumber: 1,
      episodeNumber: 22,
    });
    expect(parseEpisodeFileIdentity("2000.西游记续集-16观灯金平府.mp4", { fallbackSeason: 2 })).toMatchObject({
      status: "candidate",
      seasonNumber: 2,
      episodeNumber: 16,
    });
  });

  it("marks ambiguous and unmatched names instead of guessing", () => {
    for (const name of [
      "Show-2024",
      "Movie-1080p",
      "Show-01-02.mp4",
      "1986.西游记.mp4",
      "西游记-2024.mp4",
      "2024-01-02西游记.mp4",
      "西游记-01-02标题.mp4",
    ]) {
      const parsed = parseEpisodeFileIdentity(name, { fallbackSeason: 1 });
      expect(parsed.episodeNumber, name).toBeNull();
      expect(["ambiguous", "unmatched"]).toContain(parsed.status);
    }
    expect(parseEpisodeFileIdentity("Show-01-02.mp4").status).toBe("ambiguous");
    expect(parseEpisodeFileIdentity("西游记-2024.mp4").status).toBe("ambiguous");
  });

  it("keeps existing exact forms reliable and season-explicit", () => {
    expect(parseEpisodeFileIdentity("Show.S02E12.2160p.mkv")).toMatchObject({
      status: "exact",
      seasonNumber: 2,
      episodeNumber: 12,
      explicitSeason: true,
    });
    expect(parseEpisodeFileIdentity("01 - 标题.mp4", { fallbackSeason: 2 })).toMatchObject({
      status: "exact",
      seasonNumber: 2,
      episodeNumber: 1,
      explicitSeason: false,
    });
    expect(parseEpisodeFileIdentity("第19集.mp4", { fallbackSeason: 4 })).toMatchObject({
      status: "exact",
      seasonNumber: 4,
      episodeNumber: 19,
    });
  });
});

describe("resolveLibraryEpisodeFileMatch", () => {
  it("maps polluted rows by reliable filename within the same season only", () => {
    expect(
      resolveLibraryEpisodeFileMatch({
        fileName: "1986.西游记-22四探无底洞.mp4",
        seasonNumber: 1,
        mediaType: "tv",
      }),
    ).toMatchObject({ accepted: true, episodeNumber: 22 });

    expect(
      resolveLibraryEpisodeFileMatch({
        fileName: "Show.S02E05.mkv",
        seasonNumber: 1,
        mediaType: "tv",
      }),
    ).toMatchObject({ accepted: false, reason: "season-mismatch" });
  });

  it("keeps anime conservative unless filename has explicit season mapping", () => {
    expect(
      resolveLibraryEpisodeFileMatch({
        fileName: "[Group] Show - 05 [1080p].mkv",
        seasonNumber: 1,
        mediaType: "anime",
      }).accepted,
    ).toBe(false);
    expect(
      resolveLibraryEpisodeFileMatch({
        fileName: "1986.西游记-05标题.mp4",
        seasonNumber: 1,
        mediaType: "anime",
      }).accepted,
    ).toBe(false);
    expect(
      resolveLibraryEpisodeFileMatch({
        fileName: "Show - S01E05 - 1080p.mp4",
        seasonNumber: 1,
        mediaType: "anime",
      }),
    ).toMatchObject({ accepted: true, episodeNumber: 5 });
  });
});

describe("resolvePlayTarget episode safety", () => {
  const scope = { accountId: "acct_default", connectedStorageId: "cs_1" };

  it("maps historically polluted E01 rows to their real episodes on read", async () => {
    const repo = makePlayRepo({
      seasons: [
        {
          seasonNumber: 1,
          episodes: [
            episode({ id: "e1", fileId: "f1", episodeNumber: 1, fileName: "1986.西游记-01猴王初问世.mp4" }),
            episode({ id: "e2", fileId: "f2", episodeNumber: 1, fileName: "1986.西游记-02官封弼马温.mp4" }),
            episode({ id: "e22", fileId: "f22", episodeNumber: 1, fileName: "1986.西游记-22四探无底洞.mp4" }),
          ],
        },
        {
          seasonNumber: 2,
          episodes: [
            episode({ id: "e16", fileId: "f16", episodeNumber: 1, fileName: "2000.西游记续集-16观灯金平府.mp4" }),
          ],
        },
      ],
    });

    const e1 = await resolvePlayTarget({
      repository: repo as never,
      scope,
      query: { tmdbId: 100, mediaType: "tv", season: 1, episode: 1 },
    });
    expect(e1.status).toBe("ok");
    expect(e1.versions.map((v) => v.fileId)).toEqual(["f1"]);

    const e22 = await resolvePlayTarget({
      repository: repo as never,
      scope,
      query: { tmdbId: 100, mediaType: "tv", season: 1, episode: 22 },
    });
    expect(e22.versions.map((v) => v.fileId)).toEqual(["f22"]);

    const s2e16 = await resolvePlayTarget({
      repository: repo as never,
      scope,
      query: { tmdbId: 100, mediaType: "tv", season: 2, episode: 16 },
    });
    expect(s2e16.status).toBe("ok");
    expect(s2e16.versions.map((v) => v.fileId)).toEqual(["f16"]);

    const noCrossSeason = await resolvePlayTarget({
      repository: repo as never,
      scope,
      query: { tmdbId: 100, mediaType: "tv", season: 1, episode: 16 },
    });
    expect(noCrossSeason.status).toBe("not_indexed");
  });

  it("keeps legitimate multi-versions on the same episode", async () => {
    const repo = makePlayRepo({
      seasons: [
        {
          seasonNumber: 1,
          episodes: [
            episode({ id: "m1", fileId: "m1", episodeNumber: 1, resolution: "1080p", fileName: "Show - S01E01 - 1080p.mp4" }),
            episode({ id: "m2", fileId: "m2", episodeNumber: 1, resolution: "2160p", fileName: "Show - S01E01 - 2160p.mp4" }),
          ],
        },
      ],
    });
    const res = await resolvePlayTarget({
      repository: repo as never,
      scope,
      query: { tmdbId: 100, mediaType: "tv", season: 1, episode: 1 },
    });
    expect(res.status).toBe("ok");
    expect(res.versions.map((v) => v.fileId)).toEqual(["m2", "m1"]);
  });

  it("plays tracked verifiedFileIds directly when unindexed instead of arbitrary library files", async () => {
    const tracked = [
      {
        accountId: "acct_default",
        connectedStorageId: "cs_1",
        title: { id: "t1", tmdbId: 100, type: "tv", title: "Test Show", originalTitle: "", year: 2020, aliases: [] },
        season: { id: "s1", mediaTitleId: "t1", seasonNumber: 1, status: "active", qualityPreference: "1080p", storageDirectoryId: "d1", totalEpisodes: 1, latestAiredEpisode: 1 },
        episodes: [{ episodeCode: "S01E01", verifiedFileIds: ["verified_not_indexed"] }],
      },
    ];
    const repo = makePlayRepo({
      trackedStates: tracked,
      seasons: [{ seasonNumber: 1, episodes: [episode({ id: "other", fileId: "other_file" })] }],
    });
    const res = await resolvePlayTarget({
      repository: repo as never,
      scope,
      query: { tmdbId: 100, mediaType: "tv", season: 1, episode: 1 },
    });
    expect(res.status).toBe("ok");
    expect(res.versions.map((v) => v.fileId)).toEqual(["verified_not_indexed"]);
    expect(res.versions.map((v) => v.fileId)).not.toContain("other_file");
  });

  it("plays tracked obtained files with verifiedFileIds and connectedStorageId before library indexing", async () => {
    const tracked = [
      {
        accountId: "acct_default",
        connectedStorageId: "cs_zhuxian",
        title: { id: "t4", tmdbId: 206484, type: "tv", title: "诛仙", originalTitle: "", year: 2022, aliases: [] },
        season: { id: "s4", mediaTitleId: "t4", seasonNumber: 4, status: "active", qualityPreference: "1080p", storageDirectoryId: "d4", totalEpisodes: 1, latestAiredEpisode: 1 },
        episodes: [
          { episodeCode: "S04E01", obtained: true, verifiedFileIds: ["file_zx_401", "file_zx_401"], airStatus: "aired", metadataStatus: "complete" },
        ],
      },
    ];
    const emptyStore = {
      listLibraries: () => [],
      listPathBindings: () => [],
      findMediaItemByTmdb: () => null,
      listSeasons: () => [],
      listEpisodes: () => [],
      findEpisodeByStorageFile: () => null,
    };
    const repo = {
      listTrackedSeasonStates: async () => tracked,
      listActiveWorkflowRuns: async () => [],
      mediaLibraryStore: emptyStore,
    };
    const res = await resolvePlayTarget({
      repository: repo as never,
      scope: { accountId: "acct_default", connectedStorageId: null },
      query: { tmdbId: 206484, mediaType: "tv", season: 4, episode: 1 },
    });
    expect(res.status).toBe("ok");
    expect(res.source).toBe("tracked");
    expect(res.versions).toHaveLength(1);
    expect(res.versions[0]?.fileId).toBe("file_zx_401");
    expect(res.versions[0]?.storageId).toBe("cs_zhuxian");
    expect(res.versions[0]?.fileName).toBe("诛仙 S04E01");
  });

  it("preserves verifiedFileIds tracked playback even with polluted filenames", async () => {
    const tracked = [
      {
        accountId: "acct_default",
        connectedStorageId: "cs_1",
        title: { id: "t1", tmdbId: 100, type: "tv", title: "Test Show", originalTitle: "", year: 2020, aliases: [] },
        season: { id: "s1", mediaTitleId: "t1", seasonNumber: 1, status: "active", qualityPreference: "1080p", storageDirectoryId: "d1", totalEpisodes: 1, latestAiredEpisode: 1 },
        episodes: [{ episodeCode: "S01E01", verifiedFileIds: ["f22"] }],
      },
    ];
    const repo = makePlayRepo({
      trackedStates: tracked,
      seasons: [
        {
          seasonNumber: 1,
          episodes: [
            episode({ id: "e22", fileId: "f22", episodeNumber: 1, fileName: "1986.西游记-22四探无底洞.mp4" }),
          ],
        },
      ],
    });
    const res = await resolvePlayTarget({
      repository: repo as never,
      scope,
      query: { tmdbId: 100, mediaType: "tv", season: 1, episode: 1 },
    });
    expect(res.status).toBe("ok");
    expect(res.versions.map((v) => v.fileId)).toEqual(["f22"]);
    expect(res.source).toBe("tracked");
  });

  it("excludes ambiguous/unmatched TV rows instead of returning E01 versions", async () => {
    const repo = makePlayRepo({
      seasons: [
        {
          seasonNumber: 1,
          episodes: [
            episode({ id: "bad1", fileId: "bad1", episodeNumber: 1, fileName: "Show-01-02.mp4" }),
            episode({ id: "bad2", fileId: "bad2", episodeNumber: 0, fileName: "无法识别.mp4" }),
          ],
        },
      ],
    });
    const res = await resolvePlayTarget({
      repository: repo as never,
      scope,
      query: { tmdbId: 100, mediaType: "tv", season: 1, episode: 1 },
    });
    expect(res.status).toBe("not_indexed");
    expect(res.versions).toEqual([]);
    expect(res.message).toContain("索引");
  });

  it("keeps anime conservative for absolute numbering but allows explicit season mapping", async () => {
    const repo = makePlayRepo({
      seasons: [
        {
          seasonNumber: 1,
          episodes: [
            episode({ id: "abs", fileId: "abs", episodeNumber: 5, fileName: "[Group] Show - 05 [1080p].mkv" }),
            episode({ id: "explicit", fileId: "explicit", episodeNumber: 5, fileName: "Show - S01E05 - 1080p.mp4" }),
          ],
        },
      ],
    });
    const res = await resolvePlayTarget({
      repository: repo as never,
      scope,
      query: { tmdbId: 100, mediaType: "anime", season: 1, episode: 5 },
    });
    expect(res.status).toBe("ok");
    expect(res.versions.map((v) => v.fileId)).toEqual(["explicit"]);
  });
});

describe("MediaLibraryScanner episode parsing safety", () => {
  let db: Database.Database;

  afterEach(() => {
    db?.close();
  });

  it("does not default unmatched TV files to episode 1 and parses compact Chinese episodes", async () => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    db.exec(SQLITE_SCHEMA);
    upgradeMediaLibraryShape(db);
    const repo = new SqliteMediaLibraryRepository({
      db,
      now: () => "2026-12-22T10:00:00.000Z",
      transaction: <T>(fn: () => T) => db.transaction(fn),
    });

    const lib = repo.createLibrary({ accountId: "acct_default", name: "剧集库", libraryType: "tv" });
    const binding = repo.createPathBinding({
      libraryId: lib.id,
      storageId: "pan115_mock",
      remoteFolderId: "cid_root",
      remotePath: "/西游记",
      minFileSizeMb: 0,
      excludeKeywords: [],
    });

    const baseListing = {
      storageId: "pan115_mock",
      provider: "pan115",
      currentDirectoryId: "cid_root",
      currentDirectoryName: "Root",
      folderCount: 0,
      fileCount: 3,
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
            id: "f1",
            name: "1986.西游记-01猴王初问世.mp4",
            isFolder: false,
            sizeBytes: 100 * 1024 * 1024,
            extension: ".mp4",
            updatedAt: "2026-12-01",
            type: "video",
          },
          {
            id: "f22",
            name: "1986.西游记-22四探无底洞.mp4",
            isFolder: false,
            sizeBytes: 100 * 1024 * 1024,
            extension: ".mp4",
            updatedAt: "2026-12-01",
            type: "video",
          },
          {
            id: "fbad",
            name: "西游记-01-02标题.mp4",
            isFolder: false,
            sizeBytes: 100 * 1024 * 1024,
            extension: ".mp4",
            updatedAt: "2026-12-01",
            type: "video",
          },
        ],
        totalCount: 3,
      }),
      renameItem: async () => {},
      moveItems: async () => ({ movedCount: 1 }),
      copyItems: async () => ({ copiedCount: 1 }),
      deleteItems: async () => ({ deletedCount: 1 }),
      createFolder: async () => ({ id: "cid_new", name: "new" }),
    };

    const scanner = new MediaLibraryScanner({
      repo,
      getFileManager: async () => mockFileManager,
      searchMetadata: async () => ({ tmdbId: 13923, title: "西游记" }),
    });
    await scanner.scanBinding(binding.id);

    const item = repo.listMediaItems({ libraryId: lib.id }).items[0]!;
    const season = repo.listSeasons(item.id)[0]!;
    const episodes = repo.listEpisodes(season.id);
    expect(episodes.map((e) => [e.fileName, e.episodeNumber])).toEqual([
      ["西游记-01-02标题.mp4", 0],
      ["1986.西游记-01猴王初问世.mp4", 1],
      ["1986.西游记-22四探无底洞.mp4", 22],
    ]);
  });
});
