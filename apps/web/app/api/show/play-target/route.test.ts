import { describe, expect, it, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { sortPlaybackVersions, normalizePlayTargetEpisodeCode, resolvePlayTarget } from "@media-track/workflow";
import { parsePlayTargetSearchParams } from "../../../../features/player/play-target-query";

const gateState: {
  value: unknown;
} = { value: null };
const scopeState = {
  accountId: "acct_default",
  connectedStorageId: "cs_1",
  basePath: "/",
  activeStorageId: undefined,
};
const repoState: { value: unknown } = { value: null };

vi.mock("../../../../lib/auth-chain", () => ({
  requirePermission: vi.fn(async () => gateState.value),
}));
vi.mock("../../../../lib/workflow-runtime", () => ({
  getActiveWorkspaceScope: vi.fn(async () => scopeState),
  getWorkflowRepository: vi.fn(() => repoState.value),
}));
vi.mock("@media-track/workflow", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@media-track/workflow")>();
  return { ...actual, findLibraryContextBySeasonId: () => null };
});

import { GET } from "./route";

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
    subtitles: [{ id: "sub1", language: "zh", title: "中字", format: "srt", type: "external", fileId: "sub_file" }],
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeRepo(input: {
  trackedStates?: unknown[];
  activeRuns?: unknown[];
  episodes?: ReturnType<typeof episode>[];
  libraryEpisodes?: Map<string, ReturnType<typeof episode>>;
}) {
  const episodes = input.episodes ?? [episode()];
  const byStorageFile = input.libraryEpisodes ?? new Map<string, ReturnType<typeof episode>>();
  const defaultMap = new Map<string, ReturnType<typeof episode>>();
  for (const ep of episodes) defaultMap.set(`${ep.storageId}:${ep.fileId}`, ep);
  const lookup = byStorageFile.size > 0 ? byStorageFile : defaultMap;
  const item = {
    id: "item_1",
    libraryId: "lib_1",
    tmdbId: 100,
    mediaType: "tv",
    title: "Test Show",
    genres: [],
    isMetadataLocked: false,
    reviewStatus: "auto_accepted",
    createdAt: "",
    updatedAt: "",
  };
  const store = {
    listLibraries: (accountId: string) => (accountId === "acct_default" ? [{ id: "lib_1", accountId, name: "L", libraryType: "tv", posterStyle: "poster", isPinned: false, sortOrder: 0, defaultDeliveryMode: "redirect", createdAt: "", updatedAt: "" }] : []),
    listPathBindings: () => [{ id: "bind_1", libraryId: "lib_1", storageId: "cs_1", deliveryMode: "inherit" }],
    findMediaItemByTmdb: (libraryId: string, tmdbId: number) => (libraryId === "lib_1" && tmdbId === 100 ? item : null),
    getMediaItem: () => item,
    getLibrary: () => ({ id: "lib_1", accountId: "acct_default", name: "L", libraryType: "tv", posterStyle: "poster", isPinned: false, sortOrder: 0, defaultDeliveryMode: "redirect", createdAt: "", updatedAt: "" }),
    getPathBinding: () => ({ id: "bind_1", libraryId: "lib_1", storageId: "cs_1", deliveryMode: "inherit" }),
    listSeasons: () => [{ id: "season_1", mediaItemId: "item_1", seasonNumber: 1, name: "S1", totalEpisodes: 1 }],
    listEpisodes: () => episodes,
    findEpisodeByStorageFile: (storageId: string, fileId: string) => lookup.get(`${storageId}:${fileId}`) ?? null,
  };
  return {
    listTrackedSeasonStates: async () => input.trackedStates ?? [],
    listActiveWorkflowRuns: async () => input.activeRuns ?? [],
    mediaLibraryStore: store,
    getConnectedStorageById: async () => ({ id: "cs_1", provider: "pan115" }),
    getAccountSetting: async () => null,
  };
}

vi.mock("../../../../lib/auth-chain", () => ({
  requirePermission: vi.fn(async () => gateState.value),
}));

beforeEach(() => {
  gateState.value = { accountId: "acct_default", isMaster: false, roleId: "role_member", permissions: new Set(["media:play"]) };
  repoState.value = makeRepo({});
});

describe("play-target pure helpers", () => {
  it("normalizes episode codes and rejects season mismatch", () => {
    expect(normalizePlayTargetEpisodeCode(2, "3")).toBe("S02E03");
    expect(normalizePlayTargetEpisodeCode(2, "s02e03")).toBe("S02E03");
    expect(normalizePlayTargetEpisodeCode(2, "S01E03")).toBeNull();
    expect(normalizePlayTargetEpisodeCode(2, "abc")).toBeNull();
  });

  it("sorts default version first then resolution desc", () => {
    const base = { storageId: "cs", fileId: "f", fileName: "a", subtitles: [] };
    const sorted = sortPlaybackVersions([
      { ...base, fileId: "f1", resolution: "720p", isDefault: false },
      { ...base, fileId: "f2", resolution: "2160p", isDefault: true },
      { ...base, fileId: "f3", resolution: "1080p", isDefault: false },
    ]);
    expect(sorted.map((v) => v.fileId)).toEqual(["f2", "f3", "f1"]);
  });

  it("parses and validates query params", () => {
    const ok = parsePlayTargetSearchParams(new URLSearchParams({ tmdbId: "100", mediaType: "tv", season: "1", episode: "S01E02", w: "cs_1" }));
    expect(ok).toMatchObject({ ok: true, query: { tmdbId: 100, mediaType: "tv", season: 1, episode: "S01E02", storageId: "cs_1" } });
    expect(parsePlayTargetSearchParams(new URLSearchParams({ tmdbId: "0", mediaType: "tv", season: "1", episode: "1" })).ok).toBe(false);
    expect(parsePlayTargetSearchParams(new URLSearchParams({ tmdbId: "100", mediaType: "bad", season: "1", episode: "1" })).ok).toBe(false);
    expect(parsePlayTargetSearchParams(new URLSearchParams({ tmdbId: "100", mediaType: "tv", season: "x", episode: "1" })).ok).toBe(false);
    expect(parsePlayTargetSearchParams(new URLSearchParams({ tmdbId: "100", mediaType: "movie" })).ok).toBe(true);
  });
});

describe("resolvePlayTarget mapping", () => {
  it("maps tracked verifiedFileIds to library versions and sorts default first", async () => {
    const ep1 = episode({ id: "ep_1", fileId: "file_1", versionTag: "v1", isDefaultVersion: false, resolution: "720p" });
    const ep2 = episode({ id: "ep_2", fileId: "file_2", versionTag: "v2", isDefaultVersion: true, resolution: "1080p" });
    const repo = makeRepo({
      trackedStates: [{
        accountId: "acct_default", connectedStorageId: "cs_1",
        title: { id: "t1", tmdbId: 100, type: "tv", title: "Test Show", originalTitle: "", year: 2020, aliases: [] },
        season: { id: "s1", mediaTitleId: "t1", seasonNumber: 1, status: "active", qualityPreference: "1080p", storageDirectoryId: "d1", totalEpisodes: 1, latestAiredEpisode: 1 },
        episodes: [{ episodeCode: "S01E01", verifiedFileIds: ["file_1", "file_2"] }],
      }],
      episodes: [ep1, ep2],
    }) as never;
    const res = await resolvePlayTarget({ repository: repo, scope: { accountId: "acct_default", connectedStorageId: "cs_1" }, query: { tmdbId: 100, mediaType: "tv", season: 1, episode: "S01E01" } });
    expect(res.status).toBe("ok");
    expect(res.versions.map((v) => v.fileId)).toEqual(["file_2", "file_1"]);
    expect(res.primaryEpisode?.id).toBe("ep_2");
  });

  it("distinguishes not_indexed, missing_file, organizing, and untracked indexed fallback", async () => {
    const tracked = [{
      accountId: "acct_default", connectedStorageId: "cs_1",
      title: { id: "t1", tmdbId: 100, type: "tv", title: "Test Show", originalTitle: "", year: 2020, aliases: [] },
      season: { id: "s1", mediaTitleId: "t1", seasonNumber: 1, status: "active", qualityPreference: "1080p", storageDirectoryId: "d1", totalEpisodes: 1, latestAiredEpisode: 1 },
      episodes: [{ episodeCode: "S01E01", verifiedFileIds: ["missing_row_file"] }],
    }];
    const notIndexed = await resolvePlayTarget({ repository: makeRepo({ trackedStates: tracked, episodes: [] }) as never, scope: { accountId: "acct_default", connectedStorageId: "cs_1" }, query: { tmdbId: 100, mediaType: "tv", season: 1, episode: "S01E01" } });
    expect(notIndexed.status).toBe("not_indexed");

    const missing = await resolvePlayTarget({ repository: makeRepo({ trackedStates: tracked, episodes: [episode({ fileId: "missing_row_file", status: "missing" })] }) as never, scope: { accountId: "acct_default", connectedStorageId: "cs_1" }, query: { tmdbId: 100, mediaType: "tv", season: 1, episode: "S01E01" } });
    expect(missing.status).toBe("missing_file");

    const organizing = await resolvePlayTarget({ repository: makeRepo({ trackedStates: [], episodes: [], activeRuns: [{ title: { tmdbId: 100, type: "tv" }, workflowRun: { trackedSeasonId: "t1_s1" } }] }) as never, scope: { accountId: "acct_default", connectedStorageId: "cs_1" }, query: { tmdbId: 100, mediaType: "tv", season: 1, episode: "S01E01" } });
    expect(organizing.status).toBe("organizing");

    const untracked = await resolvePlayTarget({ repository: makeRepo({ trackedStates: [], episodes: [episode()] }) as never, scope: { accountId: "acct_default", connectedStorageId: "cs_1" }, query: { tmdbId: 100, mediaType: "tv", season: 1, episode: "S01E01" } });
    expect(untracked.status).toBe("ok");
    expect(untracked.title).toBe("Test Show");

    const otherDrive = await resolvePlayTarget({ repository: makeRepo({ trackedStates: [], episodes: [episode()] }) as never, scope: { accountId: "acct_default", connectedStorageId: "cs_other" }, query: { tmdbId: 100, mediaType: "tv", season: 1, episode: "S01E01" } });
    expect(otherDrive.status).toBe("not_indexed");
  });

  it("anime returns not_indexed instead of guessing mismatched episode", async () => {
    const res = await resolvePlayTarget({ repository: makeRepo({ trackedStates: [], episodes: [] }) as never, scope: { accountId: "acct_default", connectedStorageId: "cs_1" }, query: { tmdbId: 100, mediaType: "anime", season: 2, episode: "S02E01" } });
    expect(res.status).toBe("not_indexed");
    expect(res.message).toContain("避免播错集");
  });
});

describe("GET /api/show/play-target", () => {
  it("returns 400 for invalid params", async () => {
    const res = await GET(new NextRequest("http://localhost/api/show/play-target?tmdbId=0&mediaType=tv&season=1&episode=1"));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBeTruthy();
  });

  it("returns ok contract with stream urls, proxy subtitles, delivery and modeLocked", async () => {
    const repo = makeRepo({ trackedStates: [], episodes: [episode()] });
    repoState.value = repo;
    const res = await GET(new NextRequest("http://localhost/api/show/play-target?tmdbId=100&mediaType=tv&season=1&episode=S01E01&w=cs_1"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("ok");
    expect(body.title).toBe("Test Show");
    expect(body.episodeLabel).toBe("S01E01");
    expect(body.versions).toHaveLength(1);
    expect(body.versions[0].subtitles[0].url).toContain("/api/strm/play/cs_1/sub_file?name=");
    expect(body.versions[0].subtitles[0].url).toContain("&delivery=proxy");
    expect(body.selected.streamUrl).toContain("/api/strm/play/cs_1/file_1?name=");
    expect(body.selected.streamUrl).toContain("&pickCode=pc1");
    expect(body.selected.modeLocked).toBe(true);
    expect(body.selected.deliveryMode).toBe("proxy");
  });

  it("returns 200 non-ok contract for not_indexed", async () => {
    repoState.value = makeRepo({ trackedStates: [], episodes: [] });
    const res = await GET(new NextRequest("http://localhost/api/show/play-target?tmdbId=100&mediaType=tv&season=1&episode=S01E01&w=cs_1"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("not_indexed");
    expect(body.versions).toEqual([]);
    expect(body.selected).toBeUndefined();
  });

  it("passes through auth gate response and locks mode only for members", async () => {
    gateState.value = Response.json({ error: "权限不足" }, { status: 403 });
    const denied = await GET(new NextRequest("http://localhost/api/show/play-target?tmdbId=100&mediaType=tv&season=1&episode=1"));
    expect(denied.status).toBe(403);

    gateState.value = { accountId: "acct_default", isMaster: false, roleId: "role_member", permissions: new Set(["media:play", "storage:browse_any"]) };
    repoState.value = makeRepo({ trackedStates: [], episodes: [episode()] });
    const res = await GET(new NextRequest("http://localhost/api/show/play-target?tmdbId=100&mediaType=tv&season=1&episode=1"));
    const body = await res.json();
    expect(body.selected.modeLocked).toBe(false);
  });
});
