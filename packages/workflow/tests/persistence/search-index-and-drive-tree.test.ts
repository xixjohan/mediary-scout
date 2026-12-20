import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { runSqliteMigrations, SQLITE_SCHEMA_VERSION } from "../../src/persistence/sqlite/sqlite-migrations.js";
import { SearchIndexStore } from "../../src/persistence/search-index-store.js";
import { DriveTreeStore } from "../../src/persistence/drive-tree-store.js";
import {
  ensureSeasonAcquisitionDirectories,
  ensureStagingRootDirectory,
  STAGING_ROOT_FOLDER_NAME,
} from "../../src/acquisition-v2/directory-lifecycle.js";

describe("Phase 2 — SQLite FTS5 SearchIndexStore, DriveTreeStore, and quarantined .staging", () => {
  it("applies migration v2 cleanly and indexes CJK/mixed terms with FTS5 trigram + short-query fallback + negative cache", () => {
    const db = new Database(":memory:");
    const version = runSqliteMigrations(db);
    expect(version).toBe(SQLITE_SCHEMA_VERSION);
    expect(version).toBeGreaterThanOrEqual(2);

    const store = new SearchIndexStore(db);
    store.recordSearchResults({
      queryKey: "dune2",
      backend: "pansou",
      items: [
        {
          candidateId: "c1",
          rawName: "沙丘2 (2024) 2160p HDR 简中字幕",
          sourceBackend: "pansou",
          sizeBytes: 12_000_000_000,
          yearHint: 2024,
        },
        {
          candidateId: "c2",
          rawName: "Dune.Part.Two.2024.1080p.WEB-DL.mkv",
          sourceBackend: "pansou",
          yearHint: 2024,
        },
      ],
      now: 1_000,
    });

    // >= 3 codepoints -> FTS5 trigram
    expect(store.searchLocal("沙丘2").map((r) => r.candidateId)).toEqual(["c1"]);
    expect(store.searchLocal("Part.Two").map((r) => r.candidateId)).toEqual(["c2"]);
    // Traditional Chinese normalized to simplified
    expect(store.searchLocal("沙丘2 簡中").map((r) => r.candidateId)).toEqual(["c1"]);
    // 1-2 chars -> LIKE fallback
    expect(store.searchLocal("沙丘").map((r) => r.candidateId)).toEqual(["c1"]);

    // Negative cache
    store.recordSearchResults({
      queryKey: "unreleased-2099",
      backend: "pansou",
      items: [],
      negativeTtlMs: 5_000,
      now: 1_000,
    });
    expect(store.getQueryCache("unreleased-2099", 2_000)?.status).toBe("empty");
    expect(store.getQueryCache("unreleased-2099", 7_000)).toBeNull();
    db.close();
  });

  it("maintains DriveTreeStore mirror with local BFS and incremental mutations", () => {
    const db = new Database(":memory:");
    runSqliteMigrations(db);
    const tree = new DriveTreeStore(db);

    tree.replaceChildren("cs_1", "show", [
      { fileId: "s1", name: "Season 01", isDir: true },
      { fileId: "stg1", name: "staging-old", isDir: true },
    ]);
    tree.replaceChildren("cs_1", "s1", [
      { fileId: "v1", name: "Show.S01E01.mkv", isDir: false, sizeBytes: 500_000_000 },
    ]);

    expect(tree.listChildDirectories("cs_1", "show")).toEqual([
      { id: "s1", name: "Season 01" },
      { id: "stg1", name: "staging-old" },
    ]);
    expect(tree.listTree("cs_1", "show")).toEqual([
      { path: "Season 01/Show.S01E01.mkv", providerFileId: "v1", sizeBytes: 500_000_000 },
    ]);

    tree.renameNode("cs_1", "v1", "Show - S01E01.mkv");
    tree.removeNodes("cs_1", ["stg1"]);
    expect(tree.listChildDirectories("cs_1", "show")).toEqual([{ id: "s1", name: "Season 01" }]);
    expect(tree.listTree("cs_1", "show")[0]?.path).toBe("Season 01/Show - S01E01.mkv");
    db.close();
  });

  it("creates staging-<runId> under quarantined .staging root instead of inside show directory", async () => {
    const created: Array<{ name: string; parentId: string }> = [];
    const executor = {
      listChildDirectories: async () => [],
      createDirectory: async (input: { name: string; parentId: string }) => {
        created.push(input);
        return `id:${input.parentId}/${input.name}`;
      },
    };

    const stagingRootId = await ensureStagingRootDirectory(executor, "lib_root");
    expect(stagingRootId).toBe(`id:lib_root/${STAGING_ROOT_FOLDER_NAME}`);

    const dirs = await ensureSeasonAcquisitionDirectories({
      executor,
      categoryParentId: "anime_root",
      showName: "新蝙蝠侠",
      year: 2004,
      tmdbId: 2022,
      seasons: [1],
      workflowRunId: "run-abc",
      stagingRootParentId: stagingRootId,
    });

    expect(dirs.stagingParentDirectoryId).toBe(stagingRootId);
    expect(created).toContainEqual({ name: "staging-run-abc", parentId: stagingRootId });
    expect(created.some((c) => c.name === "staging-run-abc" && c.parentId === dirs.showDirectoryId)).toBe(false);
  });
});
