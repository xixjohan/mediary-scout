import { describe, expect, it, vi } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import type { LibraryMediaItem } from "@media-track/contracts";
import type { SqliteMediaLibraryRepository } from "../../src/persistence/sqlite/sqlite-media-library.js";
import type { TmdbSearchProvider } from "../../src/providers/tmdb-provider.js";
import { matchMediaItemsWithAi } from "../../src/library/ai-media-matcher.js";

const USAGE = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
} as const;

function makeItem(overrides: Partial<LibraryMediaItem> = {}): LibraryMediaItem {
  return {
    id: "item-1",
    libraryId: "lib-1",
    accountId: "acc-1",
    mediaType: "movie",
    title: "Raw.Title.2023.1080p",
    originalTitle: "",
    releaseYear: 2023,
    tmdbId: null,
    overview: "",
    posterPath: null,
    backdropPath: null,
    rating: null,
    genres: [],
    isMetadataLocked: false,
    reviewStatus: "needs_review",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  } as LibraryMediaItem;
}

describe("matchMediaItemsWithAi", () => {
  it("parses fenced JSON with brackets inside prose/strings safely and validates via zod", async () => {
    const item = makeItem({ id: "m1", rawTitle: "Oppenheimer.2023" } as any);
    const upserted: LibraryMediaItem[] = [];
    const repo = {
      getMediaItem: () => item,
      upsertMediaItem: (next: LibraryMediaItem) => {
        upserted.push(next);
        return next;
      },
    } as unknown as SqliteMediaLibraryRepository;

    const tmdbProvider = {
      searchMedia: vi.fn().mockResolvedValue([
        {
          tmdbId: 872585,
          mediaType: "movie",
          title: "奥本海默",
          originalTitle: "Oppenheimer",
          year: 2023,
          overview: "",
          posterPath: null,
          backdropPath: null,
          seasons: [],
        },
      ]),
    } as unknown as TmdbSearchProvider;

    const model = new MockLanguageModelV3({
      doGenerate: async () => ({
        content: [
          {
            type: "text" as const,
            text: `Here is your result [note]:\n\`\`\`json\n[{"id":"m1","standardTitle":"奥本海默","originalTitle":"Oppenheimer [IMAX]","year":2023,"mediaType":"movie","suggestedQuery":"Oppenheimer"},{"bad":true}]\n\`\`\`\nTrailing [text].`,
          },
        ],
        finishReason: { unified: "stop" as const, raw: "stop" as const },
        usage: USAGE,
        warnings: [],
      }),
    });

    const result = await matchMediaItemsWithAi({
      model,
      repo,
      tmdbProvider,
      items: [{ id: "m1", rawTitle: "Oppenheimer.2023", mediaType: "movie" }],
    });

    expect(result.succeeded).toBe(1);
    expect(upserted[0]?.tmdbId).toBe(872585);
    expect(upserted[0]?.isMetadataLocked).toBe(true);
    expect(upserted[0]?.reviewStatus).toBe("auto_accepted");
  });

  it("rejects candidates with mismatched mediaType or year instead of blindly picking candidates[0]", async () => {
    const item = makeItem({ id: "m2", mediaType: "movie", releaseYear: 2024 });
    const upsertSpy = vi.fn();
    const repo = {
      getMediaItem: () => item,
      upsertMediaItem: upsertSpy,
    } as unknown as SqliteMediaLibraryRepository;

    const tmdbProvider = {
      searchMedia: vi.fn().mockResolvedValue([
        {
          tmdbId: 100,
          mediaType: "tv",
          title: "同名剧集",
          originalTitle: "SameName",
          year: 2024,
          overview: "",
          posterPath: null,
          backdropPath: null,
          seasons: [],
        },
        {
          tmdbId: 101,
          mediaType: "movie",
          title: "老版电影",
          originalTitle: "SameName",
          year: 1995,
          overview: "",
          posterPath: null,
          backdropPath: null,
          seasons: [],
        },
      ]),
    } as unknown as TmdbSearchProvider;

    const model = new MockLanguageModelV3({
      doGenerate: async () => ({
        content: [
          {
            type: "text" as const,
            text: JSON.stringify([
              { id: "m2", standardTitle: "同名", year: 2024, mediaType: "movie", suggestedQuery: "SameName" },
            ]),
          },
        ],
        finishReason: { unified: "stop" as const, raw: "stop" as const },
        usage: USAGE,
        warnings: [],
      }),
    });

    const result = await matchMediaItemsWithAi({
      model,
      repo,
      tmdbProvider,
      items: [{ id: "m2", rawTitle: "SameName.2024", mediaType: "movie" }],
    });

    expect(result.failed).toBe(1);
    expect(upsertSpy).not.toHaveBeenCalled();
  });

  it("leaves isMetadataLocked=false and reviewStatus='needs_review' on weak no-year matches", async () => {
    const item = makeItem({ id: "m3", mediaType: "movie", releaseYear: null as any });
    const upserted: LibraryMediaItem[] = [];
    const repo = {
      getMediaItem: () => item,
      upsertMediaItem: (next: LibraryMediaItem) => {
        upserted.push(next);
        return next;
      },
    } as unknown as SqliteMediaLibraryRepository;

    const tmdbProvider = {
      searchMedia: vi.fn().mockResolvedValue([
        {
          tmdbId: 201,
          mediaType: "movie",
          title: "相似片A",
          originalTitle: "Similar A",
          year: 2018,
          overview: "",
          posterPath: null,
          backdropPath: null,
          seasons: [],
        },
        {
          tmdbId: 202,
          mediaType: "movie",
          title: "相似片B",
          originalTitle: "Similar B",
          year: 2021,
          overview: "",
          posterPath: null,
          backdropPath: null,
          seasons: [],
        },
      ]),
    } as unknown as TmdbSearchProvider;

    const model = new MockLanguageModelV3({
      doGenerate: async () => ({
        content: [
          {
            type: "text" as const,
            text: JSON.stringify([
              { id: "m3", standardTitle: "模糊片", year: null, mediaType: "movie", suggestedQuery: "相似片" },
            ]),
          },
        ],
        finishReason: { unified: "stop" as const, raw: "stop" as const },
        usage: USAGE,
        warnings: [],
      }),
    });

    const result = await matchMediaItemsWithAi({
      model,
      repo,
      tmdbProvider,
      items: [{ id: "m3", rawTitle: "模糊片", mediaType: "movie" }],
    });

    expect(result.succeeded).toBe(1);
    expect(upserted[0]?.isMetadataLocked).toBe(false);
    expect(upserted[0]?.reviewStatus).toBe("needs_review");
  });
});
