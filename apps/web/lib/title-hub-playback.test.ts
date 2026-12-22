import { beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRepository, type MediaTitle } from "@media-track/workflow";

// tmdb-cache (imported by title-hub) marks itself server-only; plain Node has no such package.
// @ts-expect-error Vitest's runtime supports virtual mocks, but its v4 typings omit the option.
vi.mock("server-only", () => ({}), { virtual: true });

const scope = { accountId: "acct_playback", connectedStorageId: "cs_playback" };

const movieTitle: MediaTitle = {
  id: "tmdb_movie_2487",
  tmdbId: 2487,
  type: "movie",
  title: "修罗雪姬",
  originalTitle: "修羅雪姫",
  year: 1973,
  aliases: [],
  releaseDate: "1973-12-01",
};

const tvTitle: MediaTitle = {
  id: "tmdb_tv_13923",
  tmdbId: 13923,
  type: "tv",
  title: "西游记",
  originalTitle: "西游记",
  year: 1986,
  aliases: [],
};

const tvTarget = {
  title: tvTitle,
  keyword: "西游记",
  seasons: [
    { seasonNumber: 1, totalEpisodes: 25, latestAiredEpisode: 25 },
    { seasonNumber: 2, totalEpisodes: 16, latestAiredEpisode: 16 },
  ],
};

function seedLibrary(
  repo: InMemoryWorkflowRepository,
  input: {
    libraryType: "movie" | "tv";
    tmdbId: number;
    title: string;
    seasons: Array<{ seasonNumber: number; episodes: Array<{ fileId: string; fileName: string }> }>;
  },
) {
  const store = repo.mediaLibraryStore;
  const library = store.createLibrary({
    accountId: scope.accountId,
    name: `${input.title} 库`,
    libraryType: input.libraryType,
  });
  store.createPathBinding({
    libraryId: library.id,
    storageId: scope.connectedStorageId,
    remoteFolderId: "cid_root",
    remotePath: "/",
    minFileSizeMb: 0,
    excludeKeywords: [],
  });
  const item = store.upsertMediaItem({
    id: `item_${input.tmdbId}`,
    libraryId: library.id,
    tmdbId: input.tmdbId,
    mediaType: input.libraryType,
    title: input.title,
  });
  input.seasons.forEach((seasonInput) => {
    const season = store.upsertSeason({
      id: `season_${input.tmdbId}_${seasonInput.seasonNumber}`,
      mediaItemId: item.id,
      seasonNumber: seasonInput.seasonNumber,
      name: `第 ${seasonInput.seasonNumber} 季`,
      totalEpisodes: seasonInput.episodes.length,
    });
    seasonInput.episodes.forEach((episodeInput, index) => {
      store.upsertEpisode({
        id: `ep_${input.tmdbId}_${seasonInput.seasonNumber}_${index}`,
        seasonId: season.id,
        episodeNumber: 1,
        storageId: scope.connectedStorageId,
        fileId: episodeInput.fileId,
        fileName: episodeInput.fileName,
        sizeBytes: 1024,
        status: "active",
      });
    });
  });
}

describe("detail view playback entries", () => {
  let repository: InMemoryWorkflowRepository;
  let titleHub: typeof import("./title-hub");

  beforeEach(async () => {
    repository = new InMemoryWorkflowRepository();
    vi.resetModules();
    vi.doMock("./workflow-runtime", async () => {
      const actual = await vi.importActual<typeof import("./workflow-runtime")>("./workflow-runtime");
      return {
        ...actual,
        getWorkflowRepository: () => repository,
        getActiveWorkspaceScope: async () => scope,
        ensureDemoSeeded: async () => undefined,
        movieTargetFromTmdbId: async (tmdbId: number) =>
          tmdbId === 2487 ? { title: movieTitle } : null,
      };
    });
    vi.doMock("./series-target", () => ({
      seriesTargetFor: async (tmdbId: number) => (tmdbId === 13923 ? tvTarget : null),
      loadSeriesTargetWithCache: async (tmdbId: number) => (tmdbId === 13923 ? tvTarget : null),
    }));
    titleHub = await import("./title-hub");
  }, 30_000);

  it("marks an untracked movie with an active indexed file as libraryPlayable without faking tracked state", async () => {
    seedLibrary(repository, {
      libraryType: "movie",
      tmdbId: 2487,
      title: movieTitle.title,
      seasons: [{ seasonNumber: 1, episodes: [{ fileId: "f_movie", fileName: "修罗雪姬.1973.mp4" }] }],
    });

    const view = await titleHub.getDetailView(2487, scope.connectedStorageId, "movie");

    expect(view).toMatchObject({
      kind: "movie",
      state: "untracked",
      obtained: false,
      libraryPlayable: true,
    });
  });

  it("does not mark an untracked movie playable when the scoped library has no file", async () => {
    const view = await titleHub.getDetailView(2487, scope.connectedStorageId, "movie");

    expect(view).toMatchObject({ kind: "movie", state: "untracked", obtained: false });
    expect((view as { libraryPlayable?: boolean }).libraryPlayable).toBeUndefined();
  });

  it("derives untracked TV playable episodes from reliable filenames and forwards typeHint", async () => {
    seedLibrary(repository, {
      libraryType: "tv",
      tmdbId: 13923,
      title: tvTitle.title,
      seasons: [
        {
          seasonNumber: 1,
          episodes: [
            { fileId: "f1", fileName: "1986.西游记-01猴王初问世.mp4" },
            { fileId: "f22", fileName: "1986.西游记-22四探无底洞.mp4" },
          ],
        },
        {
          seasonNumber: 2,
          episodes: [{ fileId: "f16", fileName: "2000.西游记续集-16观灯金平府.mp4" }],
        },
      ],
    });

    const tvView = await titleHub.getDetailView(13923, scope.connectedStorageId, "tv");
    expect(tvView).toMatchObject({ kind: "tv", mediaType: "tv" });
    if (tvView?.kind !== "tv") throw new Error("expected tv view");
    const season1 = tvView.seasons.find((season) => season.seasonNumber === 1);
    const season2 = tvView.seasons.find((season) => season.seasonNumber === 2);
    expect(season1?.playableEpisodes).toEqual(["S01E01", "S01E22"]);
    expect(season2?.playableEpisodes).toEqual(["S02E16"]);

    // typeHint=anime must reach getTitleHubView: compact Chinese rows are rejected for anime
    // because anime requires explicit season mapping.
    const animeView = await titleHub.getDetailView(13923, scope.connectedStorageId, "anime");
    expect(animeView).toMatchObject({ kind: "tv", mediaType: "anime" });
    if (animeView?.kind !== "tv") throw new Error("expected tv view");
    expect(animeView.seasons.every((season) => (season.playableEpisodes ?? []).length === 0)).toBe(true);
  });
});
