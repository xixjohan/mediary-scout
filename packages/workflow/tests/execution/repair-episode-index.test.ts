import Database from "better-sqlite3";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  EPISODE_PARSE_CONFIDENCE_THRESHOLD,
  parseEpisodeFileIdentity,
} from "../../src/execution/play-target.js";
import { SQLITE_SCHEMA, upgradeMediaLibraryShape } from "../../src/persistence/sqlite/sqlite-schema.js";

const parser = { parseEpisodeFileIdentity, EPISODE_PARSE_CONFIDENCE_THRESHOLD };

interface RepairResult {
  mode: "preview" | "apply";
  database: string;
  applied: boolean;
  batchId: string | null;
  backup: { path: string; bytes: number; sha256: string; integrity: string } | null;
  manifestPath: string | null;
  summary: {
    totalRows: number;
    activeRows: number;
    unchanged: number;
    plannedChanges: number;
    appliedChanges: number;
    skipped: number;
    conflictSkipped: number;
  };
  changes: Array<{
    episodeId: string;
    oldEpisodeNumber: number;
    newEpisodeNumber: number;
    fileName: string;
  }>;
  skipped: Array<{ episodeId: string; reason: string }>;
}

interface RollbackResult {
  applied: boolean;
  targetBatchId: string;
  rollbackBatchId: string | null;
  manifestPath: string | null;
  summary: { batchRows: number; restored: number; skipped: number };
  restored: Array<{ episodeId: string; fromEpisodeNumber: number; toEpisodeNumber: number }>;
  skipped: Array<{ episodeId: string; reason: string }>;
}

interface RepairModule {
  parseRepairArgs: (argv: string[]) => {
    apply: boolean;
    rollbackBatch: string | null;
    library: string | null;
    tmdbId: number | null;
    season: number | null;
  };
  repairEpisodeIndex: (input: {
    dbPath: string;
    library: string;
    tmdbId: number;
    season: number;
    apply?: boolean;
    backupDir?: string;
    manifestPath?: string;
    parser?: unknown;
    now?: () => string;
  }) => Promise<RepairResult>;
  rollbackEpisodeIndex: (input: {
    dbPath: string;
    batchId: string;
    backupDir?: string;
    manifestPath?: string;
    now?: () => string;
  }) => RollbackResult;
}

const scriptPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../scripts/repair-episode-index.mjs",
);

let repairModule: RepairModule | null = null;

async function loadRepairModule(): Promise<RepairModule> {
  if (!repairModule) {
    const loaded = await import(/* @vite-ignore */ pathToFileURL(scriptPath).href);
    repairModule = loaded as RepairModule;
  }
  return repairModule;
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createFixtureDb(): { dir: string; dbPath: string; backupDir: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "mediary-repair-"));
  tempDirs.push(dir);
  const dbPath = path.join(dir, "mediary.db");
  const backupDir = path.join(dir, "artifacts");

  const db = new Database(dbPath);
  try {
    db.exec(SQLITE_SCHEMA);
    upgradeMediaLibraryShape(db);
    const insertLibrary = db.prepare(
      `INSERT INTO media_libraries (id, account_id, name, library_type, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    insertLibrary.run("lib_tv", "acct_default", "剧集库", "tv", "2026-01-01", "2026-01-01");
    insertLibrary.run("lib_other", "acct_default", "其他库", "tv", "2026-01-01", "2026-01-01");

    const insertItem = db.prepare(
      `INSERT INTO library_media_items (id, library_id, tmdb_id, media_type, title, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    insertItem.run("item_wukong", "lib_tv", 13923, "tv", "西游记", "2026-01-01", "2026-01-01");
    insertItem.run("item_other", "lib_other", 13923, "tv", "西游记(其他库)", "2026-01-01", "2026-01-01");
    insertItem.run("item_conflict", "lib_tv", 99999, "tv", "冲突样例", "2026-01-01", "2026-01-01");

    const insertSeason = db.prepare(
      `INSERT INTO library_seasons (id, media_item_id, season_number, name)
       VALUES (?, ?, ?, ?)`,
    );
    insertSeason.run("s1", "item_wukong", 1, "第 1 季");
    insertSeason.run("s2", "item_wukong", 2, "第 2 季");
    insertSeason.run("s_other", "item_other", 1, "第 1 季");
    insertSeason.run("s_conflict", "item_conflict", 1, "第 1 季");

    const insertEpisode = db.prepare(
      `INSERT INTO library_episodes (
         id, season_id, binding_id, episode_number, episode_name, storage_id, file_id,
         file_name, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const add = (
      id: string,
      seasonId: string,
      episodeNumber: number,
      fileId: string,
      fileName: string,
      status = "active",
    ) => {
      insertEpisode.run(
        id,
        seasonId,
        "bind_1",
        episodeNumber,
        "canonical",
        "cs_1",
        fileId,
        fileName,
        status,
        "2026-01-01T00:00:00.000Z",
        "2026-01-01T00:00:00.000Z",
      );
    };

    // 西游记 1986 第 1 季（历史污染：全部落成 E01）
    add("e01", "s1", 1, "f01", "1986.西游记-01猴王初问世.mp4");
    add("e02", "s1", 1, "f02", "1986.西游记-02官封弼马温.mp4");
    add("e22", "s1", 1, "f22", "1986.西游记-22四探无底洞.mp4");
    add("ebad", "s1", 1, "fbad", "西游记-01-02标题.mp4");
    add("eun", "s1", 1, "fun", "西游记特别篇.mp4");
    add("emissing", "s1", 1, "fmiss", "1986.西游记-05猴王保唐僧.mp4", "missing");
    // 西游记 2000 续集第 2 季
    add("e16", "s2", 1, "f16", "2000.西游记续集-16观灯金平府.mp4");
    // 其他库同 TMDB 不得被跨库修改
    add("eo1", "s_other", 1, "fo1", "1986.西游记-09其他库.mp4");
    // 冲突样例：目标 E22 已被一个无法解析的稳定行占用
    add("c_occupy", "s_conflict", 22, "fc_occupy", "冲突特别篇.mp4");
    add("c_move", "s_conflict", 1, "fc_move", "1986.西游记-22冲突行.mp4");
    add("c_ok", "s_conflict", 1, "fc_ok", "1986.西游记-02可修复.mp4");
  } finally {
    db.close();
  }
  return { dir, dbPath, backupDir };
}

function episodeNumbers(dbPath: string, seasonId: string): Record<string, number> {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const rows = db
      .prepare("SELECT id, episode_number FROM library_episodes WHERE season_id = ? ORDER BY id")
      .all(seasonId) as Array<{ id: string; episode_number: number }>;
    return Object.fromEntries(rows.map((row) => [row.id, row.episode_number]));
  } finally {
    db.close();
  }
}

function tableExists(dbPath: string, table: string): boolean {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return Boolean(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
    );
  } finally {
    db.close();
  }
}

const FIXED_NOW = () => "2026-12-22T10:00:00.000Z";

describe("repair-episode-index CLI", () => {
  it("requires explicit library + tmdb + season and defaults to read-only preview", async () => {
    const mod = await loadRepairModule();
    expect(() => mod.parseRepairArgs(["--db", "x.db", "--tmdb", "13923", "--season", "1"])).toThrow(
      /--library/,
    );
    expect(() => mod.parseRepairArgs(["--db", "x.db", "--library", "lib_tv", "--season", "1"])).toThrow(
      /--tmdb/,
    );
    const parsed = mod.parseRepairArgs([
      "--db",
      "x.db",
      "--library",
      "lib_tv",
      "--tmdb",
      "13923",
      "--season",
      "1",
    ]);
    expect(parsed).toMatchObject({
      apply: false,
      rollbackBatch: null,
      library: "lib_tv",
      tmdbId: 13923,
      season: 1,
    });
  });

  it("previews polluted rows without mutating the database or creating backups", async () => {
    const { dbPath, backupDir } = createFixtureDb();
    const mod = await loadRepairModule();
    const result = await mod.repairEpisodeIndex({
      dbPath,
      library: "剧集库",
      tmdbId: 13923,
      season: 1,
      apply: false,
      backupDir,
      parser,
      now: FIXED_NOW,
    });

    expect(result.mode).toBe("preview");
    expect(result.applied).toBe(false);
    expect(result.batchId).toBeNull();
    expect(result.changes.map((c) => [c.fileName, c.oldEpisodeNumber, c.newEpisodeNumber])).toEqual([
      ["1986.西游记-02官封弼马温.mp4", 1, 2],
      ["1986.西游记-22四探无底洞.mp4", 1, 22],
    ]);
    const skippedReasons = Object.fromEntries(
      result.skipped.map((s) => [s.episodeId, s.reason]),
    );
    expect(skippedReasons).toMatchObject({
      ebad: "parse-ambiguous",
      eun: "parse-unmatched",
      emissing: "non-active-status",
    });
    expect(episodeNumbers(dbPath, "s1").e22).toBe(1);
    expect(episodeNumbers(dbPath, "s_other").eo1).toBe(1);
    expect(tableExists(dbPath, "library_episodes_repair_backup")).toBe(false);
    expect(existsSync(backupDir)).toBe(false);
  });

  it("applies scoped repair with backup, transaction, audit rows, manifest and idempotence", async () => {
    const { dbPath, backupDir } = createFixtureDb();
    const mod = await loadRepairModule();
    const applied = await mod.repairEpisodeIndex({
      dbPath,
      library: "lib_tv",
      tmdbId: 13923,
      season: 1,
      apply: true,
      backupDir,
      parser,
      now: FIXED_NOW,
    });

    expect(applied.applied).toBe(true);
    expect(applied.batchId).toBeTruthy();
    expect(applied.summary.appliedChanges).toBe(2);
    expect(applied.backup).toMatchObject({ integrity: "ok" });
    expect(applied.backup?.bytes).toBeGreaterThan(0);
    expect(applied.backup?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(applied.backup?.path ?? "")).toBe(true);
    expect(existsSync(applied.manifestPath ?? "")).toBe(true);

    const manifest = JSON.parse(readFileSync(applied.manifestPath ?? "", "utf8")) as {
      batchId: string;
      scope: { libraryId: string; tmdbId: number; seasonNumber: number };
      changes: unknown[];
    };
    expect(manifest.batchId).toBe(applied.batchId);
    expect(manifest.scope).toMatchObject({ libraryId: "lib_tv", tmdbId: 13923, seasonNumber: 1 });
    expect(manifest.changes).toHaveLength(2);

    expect(episodeNumbers(dbPath, "s1")).toMatchObject({
      e01: 1,
      e02: 2,
      e22: 22,
      ebad: 1,
      emissing: 1,
    });
    expect(episodeNumbers(dbPath, "s_other").eo1).toBe(1);
    expect(episodeNumbers(dbPath, "s2").e16).toBe(1);

    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      const audit = db
        .prepare("SELECT episode_id, old_episode_number, new_episode_number FROM library_episodes_repair_backup WHERE batch_id = ? ORDER BY episode_id")
        .all(applied.batchId) as Array<{ episode_id: string; old_episode_number: number; new_episode_number: number }>;
      expect(audit).toEqual([
        { episode_id: "e02", old_episode_number: 1, new_episode_number: 2 },
        { episode_id: "e22", old_episode_number: 1, new_episode_number: 22 },
      ]);
    } finally {
      db.close();
    }

    const second = await mod.repairEpisodeIndex({
      dbPath,
      library: "lib_tv",
      tmdbId: 13923,
      season: 1,
      apply: true,
      backupDir,
      parser,
      now: FIXED_NOW,
    });
    expect(second.applied).toBe(false);
    expect(second.summary.plannedChanges).toBe(0);
    expect(second.summary.unchanged).toBe(3);
    expect(second.backup).toBeNull();
    expect(second.manifestPath).toBeNull();

    const season2 = await mod.repairEpisodeIndex({
      dbPath,
      library: "lib_tv",
      tmdbId: 13923,
      season: 2,
      apply: true,
      backupDir,
      parser,
      now: () => "2026-12-22T10:05:00.000Z",
    });
    expect(season2.changes.map((c) => [c.fileName, c.oldEpisodeNumber, c.newEpisodeNumber])).toEqual([
      ["2000.西游记续集-16观灯金平府.mp4", 1, 16],
    ]);
    expect(episodeNumbers(dbPath, "s2").e16).toBe(16);
    expect(episodeNumbers(dbPath, "s1").ebad).toBe(1);
  });

  it("skips conflicting target episodes instead of overwriting ambiguous rows", async () => {
    const { dbPath, backupDir } = createFixtureDb();
    const mod = await loadRepairModule();
    const result = await mod.repairEpisodeIndex({
      dbPath,
      library: "lib_tv",
      tmdbId: 99999,
      season: 1,
      apply: true,
      backupDir,
      parser,
      now: FIXED_NOW,
    });

    expect(result.changes.map((c) => [c.fileName, c.newEpisodeNumber])).toEqual([
      ["1986.西游记-02可修复.mp4", 2],
    ]);
    const skipped = Object.fromEntries(result.skipped.map((s) => [s.episodeId, s.reason]));
    expect(skipped).toMatchObject({
      c_occupy: "parse-unmatched",
      c_move: "conflict-target-occupied",
    });
    expect(episodeNumbers(dbPath, "s_conflict")).toMatchObject({
      c_occupy: 22,
      c_move: 1,
      c_ok: 2,
    });
    expect(result.summary.conflictSkipped).toBe(1);
  });

  it("rolls back a specific batch safely and is idempotent", async () => {
    const { dbPath, backupDir } = createFixtureDb();
    const mod = await loadRepairModule();
    const applied = await mod.repairEpisodeIndex({
      dbPath,
      library: "lib_tv",
      tmdbId: 13923,
      season: 1,
      apply: true,
      backupDir,
      parser,
      now: FIXED_NOW,
    });
    expect(episodeNumbers(dbPath, "s1")).toMatchObject({ e02: 2, e22: 22 });

    const rolledBack = mod.rollbackEpisodeIndex({
      dbPath,
      batchId: applied.batchId ?? "",
      backupDir,
      now: () => "2026-12-22T10:10:00.000Z",
    });
    expect(rolledBack.applied).toBe(true);
    expect(rolledBack.summary).toMatchObject({ batchRows: 2, restored: 2, skipped: 0 });
    expect(episodeNumbers(dbPath, "s1")).toMatchObject({ e02: 1, e22: 1 });
    expect(existsSync(rolledBack.manifestPath ?? "")).toBe(true);

    const repeated = mod.rollbackEpisodeIndex({
      dbPath,
      batchId: applied.batchId ?? "",
      backupDir,
    });
    expect(repeated.applied).toBe(false);
    expect(repeated.summary).toMatchObject({ batchRows: 2, restored: 0, skipped: 2 });
    expect(repeated.skipped.every((s) => s.reason === "already-rolled-back")).toBe(true);
    expect(episodeNumbers(dbPath, "s1")).toMatchObject({ e02: 1, e22: 1 });
  });

  it("refuses to roll back rows changed after repair", async () => {
    const { dbPath, backupDir } = createFixtureDb();
    const mod = await loadRepairModule();
    const applied = await mod.repairEpisodeIndex({
      dbPath,
      library: "lib_tv",
      tmdbId: 13923,
      season: 1,
      apply: true,
      backupDir,
      parser,
      now: FIXED_NOW,
    });

    const db = new Database(dbPath);
    try {
      db.prepare(
        "UPDATE library_episodes SET episode_number = 23, updated_at = ? WHERE id = ?",
      ).run("2026-12-22T11:00:00.000Z", "e22");
    } finally {
      db.close();
    }

    const rolledBack = mod.rollbackEpisodeIndex({
      dbPath,
      batchId: applied.batchId ?? "",
      backupDir,
    });
    expect(rolledBack.summary).toMatchObject({ batchRows: 2, restored: 1, skipped: 1 });
    expect(rolledBack.skipped).toEqual([
      expect.objectContaining({ episodeId: "e22", reason: "changed-since-repair" }),
    ]);
    expect(episodeNumbers(dbPath, "s1")).toMatchObject({ e02: 1, e22: 23 });
  });
});
