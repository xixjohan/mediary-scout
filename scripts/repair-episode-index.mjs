#!/usr/bin/env node
/**
 * 电视剧/动漫影视库历史集号索引修复 CLI（P1）。
 *
 * 默认只读预览；必须用 --library + --tmdb + --season 明确限定范围。
 * 应用修复时：在线备份 → 单事务更新 + 审计表 → 写出变更清单。
 * 只修改 SQLite 索引（library_episodes.episode_number），不改网盘文件。
 *
 * 解析函数来自已构建模块 packages/workflow/dist/execution/play-target.js，
 * 因此执行前需先运行 `npm run build:workflow`。
 */
import Database from "better-sqlite3";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_DIST_ENTRY = path.join(repoRoot, "packages/workflow/dist/execution/play-target.js");
const AUDIT_TABLE = "library_episodes_repair_backup";

const AUDIT_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS ${AUDIT_TABLE} (
    batch_id TEXT NOT NULL,
    episode_id TEXT NOT NULL,
    season_id TEXT NOT NULL,
    binding_id TEXT,
    storage_id TEXT,
    file_id TEXT,
    file_name TEXT,
    old_episode_number INTEGER NOT NULL,
    new_episode_number INTEGER NOT NULL,
    old_episode_name TEXT,
    old_updated_at TEXT,
    new_updated_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    rolled_back_at TEXT,
    rollback_batch_id TEXT,
    PRIMARY KEY (batch_id, episode_id)
  );
`;

function usage() {
  return [
    "用法:",
    "  node scripts/repair-episode-index.mjs --db <DB_PATH> --library <LIB_ID|NAME> --tmdb <TMDB_ID> --season <SEASON> [--json]",
    "  node scripts/repair-episode-index.mjs --db <DB_PATH> --library <LIB_ID|NAME> --tmdb <TMDB_ID> --season <SEASON> --apply [--backup-dir <DIR>] [--manifest <FILE>]",
    "  node scripts/repair-episode-index.mjs --db <DB_PATH> --rollback <BATCH_ID> [--backup-dir <DIR>] [--manifest <FILE>] [--json]",
    "",
    "说明:",
    "  - 默认只读预览，不会修改数据库；显式传 --apply 才会写入。",
    "  - 必须同时指定 --library、--tmdb、--season，且只处理该影视库内的 TV/动漫季。",
    "  - 冲突或低置信/歧义/无法解析的行会跳过，不会被猜测集号。",
    "  - --rollback 只回滚指定批次，且仅在行仍保持上次修复结果时恢复。",
  ].join("\n");
}

function fail(message, code = "REPAIR_ERROR") {
  const err = new Error(message);
  err.code = code;
  throw err;
}

function parsePositiveInt(raw, flag) {
  if (!/^\d+$/.test(String(raw ?? "").trim())) {
    fail(`${flag} 需要正整数，收到: ${raw}`, "INVALID_ARGUMENT");
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    fail(`${flag} 需要正整数，收到: ${raw}`, "INVALID_ARGUMENT");
  }
  return value;
}

function parseNonNegativeInt(raw, flag) {
  if (!/^\d+$/.test(String(raw ?? "").trim())) {
    fail(`${flag} 需要非负整数，收到: ${raw}`, "INVALID_ARGUMENT");
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    fail(`${flag} 需要非负整数，收到: ${raw}`, "INVALID_ARGUMENT");
  }
  return value;
}

export function parseRepairArgs(argv) {
  const options = {
    dbPath: null,
    library: null,
    tmdbId: null,
    season: null,
    apply: false,
    rollbackBatch: null,
    backupDir: null,
    manifestPath: null,
    json: false,
    help: false,
  };
  const needsValue = new Set([
    "--db",
    "--library",
    "--tmdb",
    "--season",
    "--rollback",
    "--backup-dir",
    "--manifest",
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apply") {
      options.apply = true;
      continue;
    }
    if (arg === "--json") {
      options.json = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (needsValue.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        fail(`${arg} 缺少参数值`, "INVALID_ARGUMENT");
      }
      i += 1;
      if (arg === "--db") options.dbPath = value;
      else if (arg === "--library") options.library = value;
      else if (arg === "--tmdb") options.tmdbId = parsePositiveInt(value, arg);
      else if (arg === "--season") options.season = parseNonNegativeInt(value, arg);
      else if (arg === "--rollback") options.rollbackBatch = value;
      else if (arg === "--backup-dir") options.backupDir = value;
      else if (arg === "--manifest") options.manifestPath = value;
      continue;
    }
    fail(`未知参数: ${arg}`, "INVALID_ARGUMENT");
  }
  if (options.help) return options;

  if (!options.dbPath) {
    const envPath = process.env.MEDIA_TRACK_SQLITE_PATH?.trim();
    options.dbPath = envPath || path.resolve(repoRoot, "data/mediary.db");
  }
  if (options.apply && options.rollbackBatch) {
    fail("--apply 与 --rollback 不能同时使用", "INVALID_ARGUMENT");
  }
  if (!options.rollbackBatch) {
    if (!options.library) fail("缺少必填参数 --library", "INVALID_ARGUMENT");
    if (options.tmdbId === null) fail("缺少必填参数 --tmdb", "INVALID_ARGUMENT");
    if (options.season === null) fail("缺少必填参数 --season", "INVALID_ARGUMENT");
  }
  return options;
}

export async function loadPlayTargetParser(distEntry = DEFAULT_DIST_ENTRY) {
  if (!existsSync(distEntry)) {
    fail(
      `未找到已构建模块 ${distEntry}；请先在仓库根目录执行 npm run build:workflow`,
      "DIST_NOT_FOUND",
    );
  }
  let mod;
  try {
    mod = await import(pathToFileURL(distEntry).href);
  } catch (err) {
    fail(
      `加载 ${distEntry} 失败：${err instanceof Error ? err.message : String(err)}；请重新执行 npm run build:workflow`,
      "DIST_LOAD_FAILED",
    );
  }
  if (typeof mod.parseEpisodeFileIdentity !== "function") {
    fail(`模块 ${distEntry} 未导出 parseEpisodeFileIdentity`, "DIST_INVALID");
  }
  return {
    parseEpisodeFileIdentity: mod.parseEpisodeFileIdentity,
    confidenceThreshold:
      typeof mod.EPISODE_PARSE_CONFIDENCE_THRESHOLD === "number"
        ? mod.EPISODE_PARSE_CONFIDENCE_THRESHOLD
        : 70,
  };
}

function normalizeParser(parser) {
  if (!parser) return null;
  if (typeof parser.parseEpisodeFileIdentity !== "function") {
    fail("parser 必须提供 parseEpisodeFileIdentity", "INVALID_PARSER");
  }
  const threshold =
    typeof parser.confidenceThreshold === "number"
      ? parser.confidenceThreshold
      : typeof parser.EPISODE_PARSE_CONFIDENCE_THRESHOLD === "number"
        ? parser.EPISODE_PARSE_CONFIDENCE_THRESHOLD
        : 70;
  return {
    parseEpisodeFileIdentity: parser.parseEpisodeFileIdentity,
    confidenceThreshold: threshold,
  };
}

function openReadOnly(dbPath) {
  if (!existsSync(dbPath)) fail(`数据库不存在: ${dbPath}`, "DB_NOT_FOUND");
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  db.pragma("busy_timeout = 5000");
  return db;
}

function openWritable(dbPath) {
  if (!existsSync(dbPath)) fail(`数据库不存在: ${dbPath}`, "DB_NOT_FOUND");
  const db = new Database(dbPath, { fileMustExist: true });
  db.pragma("busy_timeout = 5000");
  db.pragma("foreign_keys = ON");
  return db;
}

function resolveLibrary(db, libraryRef) {
  const byId = db.prepare("SELECT id, name, library_type FROM media_libraries WHERE id = ?").get(libraryRef);
  if (byId) return byId;
  const byName = db
    .prepare("SELECT id, name, library_type FROM media_libraries WHERE name = ? ORDER BY id")
    .all(libraryRef);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) {
    fail(
      `影视库名称 "${libraryRef}" 匹配到多个库（${byName.map((l) => l.id).join(", ")}），请改用 --library <ID>`,
      "AMBIGUOUS_LIBRARY",
    );
  }
  fail(`未找到影视库: ${libraryRef}`, "LIBRARY_NOT_FOUND");
}

function loadRepairRows(db, scope) {
  return db
    .prepare(
      `SELECT e.id AS episode_id, e.season_id, e.binding_id, e.episode_number,
              e.episode_name, e.storage_id, e.file_id, e.file_name, e.status, e.updated_at,
              s.season_number, m.id AS media_item_id, m.title, m.media_type, m.library_id
         FROM library_episodes e
         JOIN library_seasons s ON s.id = e.season_id
         JOIN library_media_items m ON m.id = s.media_item_id
        WHERE m.library_id = ? AND m.tmdb_id = ? AND s.season_number = ?
        ORDER BY s.id, e.episode_number, e.file_name, e.id`,
    )
    .all(scope.libraryId, scope.tmdbId, scope.seasonNumber);
}

function loadScopedItems(db, scope) {
  return db
    .prepare(
      "SELECT id, title, media_type, library_id FROM library_media_items WHERE library_id = ? AND tmdb_id = ? ORDER BY id",
    )
    .all(scope.libraryId, scope.tmdbId);
}

function skipEntry(row, decision, reason) {
  return {
    episodeId: row.episode_id,
    seasonId: row.season_id,
    fileId: row.file_id,
    fileName: row.file_name,
    currentEpisodeNumber: row.episode_number,
    status: row.status,
    parseStatus: decision?.identity?.status ?? null,
    parseConfidence: decision?.identity?.confidence ?? null,
    parseSource: decision?.identity?.source ?? null,
    parseReason: decision?.identity?.reason ?? null,
    reason,
  };
}

function computeRepairPlan(rows, scope, parser) {
  const activeRows = rows.filter((row) => row.status === "active");
  const skipped = [];
  const decisions = new Map();

  for (const row of rows) {
    if (row.status !== "active") {
      skipped.push(skipEntry(row, null, "non-active-status"));
    }
  }

  const fileIdCounts = new Map();
  for (const row of activeRows) {
    const key = `${row.storage_id}\u0000${row.file_id}`;
    fileIdCounts.set(key, (fileIdCounts.get(key) ?? 0) + 1);
  }

  let unchanged = 0;
  const pending = new Map();

  for (const row of activeRows) {
    const identity = parser.parseEpisodeFileIdentity(row.file_name, {
      fallbackSeason: scope.seasonNumber,
    });
    const decision = {
      row,
      identity,
      eligible: false,
      desired: null,
    };
    decisions.set(row.episode_id, decision);

    if ((fileIdCounts.get(`${row.storage_id}\u0000${row.file_id}`) ?? 0) > 1) {
      skipped.push(skipEntry(row, decision, "duplicate-file-id"));
      continue;
    }

    if (scope.mediaType === "anime") {
      if (identity.status !== "exact" || !identity.explicitSeason) {
        skipped.push(skipEntry(row, decision, "anime-requires-explicit-season-mapping"));
        continue;
      }
    }

    if (identity.status !== "exact" && identity.status !== "candidate") {
      skipped.push(skipEntry(row, decision, `parse-${identity.status}`));
      continue;
    }
    if (
      identity.episodeNumber === null ||
      !Number.isInteger(identity.episodeNumber) ||
      identity.episodeNumber <= 0 ||
      identity.confidence < parser.confidenceThreshold
    ) {
      skipped.push(skipEntry(row, decision, "low-confidence"));
      continue;
    }
    if (identity.seasonNumber !== scope.seasonNumber) {
      skipped.push(skipEntry(row, decision, "season-mismatch"));
      continue;
    }

    decision.eligible = true;
    decision.desired = identity.episodeNumber;
    if (identity.episodeNumber === row.episode_number) {
      unchanged += 1;
      continue;
    }
    pending.set(row.episode_id, {
      row,
      identity,
      desired: identity.episodeNumber,
    });
  }

  // 迭代收敛：移除与“不会移动”的同季行在目标集号上冲突的候选修复。
  let removedAny = true;
  while (removedAny && pending.size > 0) {
    removedAny = false;
    for (const [episodeId, candidate] of [...pending.entries()]) {
      const conflict = activeRows.some((other) => {
        if (other.id === episodeId || pending.has(other.id)) return false;
        if (other.episode_number !== candidate.desired) return false;
        const otherDecision = decisions.get(other.id);
        // 合法多版本：另一行稳定停留在同一集且解析结果也指向同一集。
        return !(otherDecision?.eligible && otherDecision.desired === candidate.desired);
      });
      if (conflict) {
        pending.delete(episodeId);
        skipped.push(skipEntry(candidate.row, { identity: candidate.identity }, "conflict-target-occupied"));
        removedAny = true;
      }
    }
  }

  const changes = [...pending.values()]
    .map(({ row, identity, desired }) => ({
      episodeId: row.episode_id,
      seasonId: row.season_id,
      bindingId: row.binding_id,
      storageId: row.storage_id,
      fileId: row.file_id,
      fileName: row.file_name,
      oldEpisodeNumber: row.episode_number,
      newEpisodeNumber: desired,
      oldEpisodeName: row.episode_name,
      oldUpdatedAt: row.updated_at,
      parseStatus: identity.status,
      parseConfidence: identity.confidence,
      parseSource: identity.source,
      parseReason: identity.reason ?? null,
    }))
    .sort(
      (a, b) =>
        a.seasonId.localeCompare(b.seasonId) ||
        a.oldEpisodeNumber - b.oldEpisodeNumber ||
        a.newEpisodeNumber - b.newEpisodeNumber ||
        a.fileName.localeCompare(b.fileName),
    );

  skipped.sort(
    (a, b) =>
      a.seasonId.localeCompare(b.seasonId) ||
      a.currentEpisodeNumber - b.currentEpisodeNumber ||
      a.fileName.localeCompare(b.fileName),
  );

  return {
    activeRows: activeRows.length,
    unchanged,
    changes,
    skipped,
  };
}

function makeBatchId(nowIso) {
  const stamp = nowIso.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `${stamp}-${randomBytes(4).toString("hex")}`;
}

async function sha256File(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

function ensureFileDoesNotExist(filePath, label) {
  if (existsSync(filePath)) {
    fail(`${label} 已存在，拒绝覆盖: ${filePath}`, "FILE_EXISTS");
  }
}

function writeManifest(manifestPath, manifest) {
  mkdirSync(path.dirname(manifestPath), { recursive: true });
  const tmpPath = `${manifestPath}.tmp-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmpPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  renameSync(tmpPath, manifestPath);
}

async function createBackup(db, batchId, backupDir) {
  mkdirSync(backupDir, { recursive: true });
  const backupPath = path.join(backupDir, `episode-index-${batchId}.db`);
  ensureFileDoesNotExist(backupPath, "备份文件");
  await db.backup(backupPath);
  let integrityDb;
  try {
    integrityDb = new Database(backupPath, { readonly: true, fileMustExist: true });
    const rows = integrityDb.pragma("quick_check");
    const result = rows.map((row) => Object.values(row)[0]).join("; ");
    if (result !== "ok") fail(`备份校验失败: ${result}`, "BACKUP_INVALID");
  } finally {
    integrityDb?.close();
  }
  return {
    path: backupPath,
    bytes: statSync(backupPath).size,
    sha256: await sha256File(backupPath),
    integrity: "ok",
  };
}

function defaultArtifactsDir(dbPath, backupDir) {
  return backupDir ?? path.join(path.dirname(path.resolve(dbPath)), "repair-artifacts");
}

export async function repairEpisodeIndex(input) {
  const dbPath = path.resolve(input.dbPath);
  const db = input.apply ? openWritable(dbPath) : openReadOnly(dbPath);
  try {
    const library = resolveLibrary(db, input.library);
    const items = loadScopedItems(db, {
      libraryId: library.id,
      tmdbId: input.tmdbId,
    });
    if (items.length === 0) {
      fail(
        `影视库 ${library.name} (${library.id}) 中未找到 TMDB ${input.tmdbId} 的媒体条目`,
        "MEDIA_ITEM_NOT_FOUND",
      );
    }
    if (items.every((item) => item.media_type !== "tv")) {
      fail(
        `TMDB ${input.tmdbId} 在该影视库中不是 TV/动漫条目（media_type=${items.map((i) => i.media_type).join(",")}），不支持此修复`,
        "UNSUPPORTED_MEDIA_TYPE",
      );
    }
    const mediaType = library.library_type === "anime" ? "anime" : "tv";
    const scope = {
      libraryId: library.id,
      libraryName: library.name,
      libraryType: library.library_type,
      tmdbId: input.tmdbId,
      seasonNumber: input.season,
      mediaType,
      mediaItemTitle: items[0].title,
    };

    const parser = normalizeParser(input.parser) ?? (await loadPlayTargetParser(input.distEntry));
    const rows = loadRepairRows(db, scope);
    const plan = computeRepairPlan(rows, scope, parser);

    const baseResult = {
      mode: input.apply ? "apply" : "preview",
      database: dbPath,
      scope,
      applied: false,
      batchId: null,
      backup: null,
      manifestPath: null,
      summary: {
        totalRows: rows.length,
        activeRows: plan.activeRows,
        unchanged: plan.unchanged,
        plannedChanges: plan.changes.length,
        appliedChanges: 0,
        skipped: plan.skipped.length,
        conflictSkipped: plan.skipped.filter((s) => s.reason === "conflict-target-occupied").length,
      },
      changes: plan.changes,
      skipped: plan.skipped,
    };

    if (!input.apply || plan.changes.length === 0) {
      return baseResult;
    }

    const nowFn = input.now ?? (() => new Date().toISOString());
    const batchId = input.batchId ?? makeBatchId(nowFn());
    const artifactsDir = defaultArtifactsDir(dbPath, input.backupDir);
    const manifestPath = input.manifestPath
      ? path.resolve(input.manifestPath)
      : path.join(artifactsDir, `episode-index-${batchId}.json`);
    ensureFileDoesNotExist(manifestPath, "变更清单");

    const backup = await createBackup(db, batchId, artifactsDir);

    const applyTransaction = db.transaction((appliedAt) => {
      db.exec(AUDIT_TABLE_SQL);
      const updateEpisode = db.prepare(
        `UPDATE library_episodes
            SET episode_number = ?, updated_at = ?
          WHERE id = ? AND season_id = ? AND episode_number = ? AND updated_at = ?`,
      );
      const insertAudit = db.prepare(
        `INSERT INTO ${AUDIT_TABLE} (
           batch_id, episode_id, season_id, binding_id, storage_id, file_id, file_name,
           old_episode_number, new_episode_number, old_episode_name, old_updated_at,
           new_updated_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const change of plan.changes) {
        const updateResult = updateEpisode.run(
          change.newEpisodeNumber,
          appliedAt,
          change.episodeId,
          change.seasonId,
          change.oldEpisodeNumber,
          change.oldUpdatedAt,
        );
        if (updateResult.changes !== 1) {
          fail(`更新行失败或发生并发变更: ${change.episodeId}`, "EPISODE_UPDATE_CONFLICT");
        }
        insertAudit.run(
          batchId,
          change.episodeId,
          change.seasonId,
          change.bindingId,
          change.storageId,
          change.fileId,
          change.fileName,
          change.oldEpisodeNumber,
          change.newEpisodeNumber,
          change.oldEpisodeName,
          change.oldUpdatedAt,
          appliedAt,
          appliedAt,
        );
      }
    });

    const appliedAt = nowFn();
    applyTransaction(appliedAt);

    const manifest = {
      type: "episode-index-repair",
      batchId,
      appliedAt,
      database: dbPath,
      scope,
      backup,
      summary: {
        ...baseResult.summary,
        appliedChanges: plan.changes.length,
      },
      changes: plan.changes,
      skipped: plan.skipped,
    };
    writeManifest(manifestPath, manifest);

    return {
      ...baseResult,
      applied: true,
      batchId,
      backup,
      manifestPath,
      summary: {
        ...baseResult.summary,
        appliedChanges: plan.changes.length,
      },
    };
  } finally {
    db.close();
  }
}

export function rollbackEpisodeIndex(input) {
  const dbPath = path.resolve(input.dbPath);
  const db = openWritable(dbPath);
  try {
    const batchId = String(input.batchId ?? "").trim();
    if (!batchId) fail("缺少回滚批次号", "INVALID_ARGUMENT");

    const auditTableExists = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(AUDIT_TABLE);
    if (!auditTableExists) {
      fail(`未找到审计表 ${AUDIT_TABLE}，无可回滚批次`, "AUDIT_TABLE_NOT_FOUND");
    }
    const auditRows = db
      .prepare(`SELECT * FROM ${AUDIT_TABLE} WHERE batch_id = ? ORDER BY episode_id`)
      .all(batchId);
    if (auditRows.length === 0) {
      fail(`未找到修复批次: ${batchId}`, "BATCH_NOT_FOUND");
    }

    const nowFn = input.now ?? (() => new Date().toISOString());
    const rollbackBatchId = input.rollbackBatchId ?? makeBatchId(nowFn());
    const artifactsDir = defaultArtifactsDir(dbPath, input.backupDir);
    const manifestPath = input.manifestPath
      ? path.resolve(input.manifestPath)
      : null;
    if (manifestPath) {
      ensureFileDoesNotExist(manifestPath, "回滚清单");
    }

    const restored = [];
    const skipped = [];
    let appliedAt = null;

    const rollbackTransaction = db.transaction(() => {
      const getEpisode = db.prepare(
        "SELECT id, season_id, episode_number, episode_name, updated_at FROM library_episodes WHERE id = ?",
      );
      const restoreEpisode = db.prepare(
        `UPDATE library_episodes
            SET episode_number = ?, episode_name = ?, updated_at = ?
          WHERE id = ? AND season_id = ? AND episode_number = ? AND updated_at = ?`,
      );
      const markRolledBack = db.prepare(
        `UPDATE ${AUDIT_TABLE}
            SET rolled_back_at = ?, rollback_batch_id = ?
          WHERE batch_id = ? AND episode_id = ? AND rolled_back_at IS NULL`,
      );

      for (const audit of auditRows) {
        if (audit.rolled_back_at) {
          skipped.push({
            episodeId: audit.episode_id,
            fileId: audit.file_id,
            fileName: audit.file_name,
            reason: "already-rolled-back",
            rolledBackAt: audit.rolled_back_at,
          });
          continue;
        }
        const current = getEpisode.get(audit.episode_id);
        if (!current) {
          skipped.push({
            episodeId: audit.episode_id,
            fileId: audit.file_id,
            fileName: audit.file_name,
            reason: "missing-episode",
          });
          continue;
        }
        if (current.season_id !== audit.season_id) {
          skipped.push({
            episodeId: audit.episode_id,
            fileId: audit.file_id,
            fileName: audit.file_name,
            reason: "season-changed",
            currentSeasonId: current.season_id,
          });
          continue;
        }
        if (
          current.episode_number !== audit.new_episode_number ||
          (current.updated_at ?? null) !== (audit.new_updated_at ?? null)
        ) {
          skipped.push({
            episodeId: audit.episode_id,
            fileId: audit.file_id,
            fileName: audit.file_name,
            reason: "changed-since-repair",
            currentEpisodeNumber: current.episode_number,
            expectedEpisodeNumber: audit.new_episode_number,
          });
          continue;
        }
        const result = restoreEpisode.run(
          audit.old_episode_number,
          audit.old_episode_name,
          audit.old_updated_at,
          audit.episode_id,
          audit.season_id,
          audit.new_episode_number,
          audit.new_updated_at,
        );
        if (result.changes !== 1) {
          fail(`回滚行失败或发生并发变更: ${audit.episode_id}`, "ROLLBACK_CONFLICT");
        }
        const markResult = markRolledBack.run(appliedAt, rollbackBatchId, batchId, audit.episode_id);
        if (markResult.changes !== 1) {
          fail(`标记回滚审计失败: ${audit.episode_id}`, "ROLLBACK_AUDIT_CONFLICT");
        }
        restored.push({
          episodeId: audit.episode_id,
          seasonId: audit.season_id,
          fileId: audit.file_id,
          fileName: audit.file_name,
          fromEpisodeNumber: audit.new_episode_number,
          toEpisodeNumber: audit.old_episode_number,
        });
      }
    });

    // appliedAt 在事务前确定并供内部标记使用；先做一次预检决定是否需要写操作。
    const hasWork = auditRows.some((audit) => !audit.rolled_back_at);
    if (!hasWork) {
      return {
        mode: "rollback",
        database: dbPath,
        targetBatchId: batchId,
        rollbackBatchId: null,
        applied: false,
        appliedAt: null,
        manifestPath: null,
        summary: { batchRows: auditRows.length, restored: 0, skipped: auditRows.length },
        restored: [],
        skipped: auditRows.map((audit) => ({
          episodeId: audit.episode_id,
          fileId: audit.file_id,
          fileName: audit.file_name,
          reason: "already-rolled-back",
          rolledBackAt: audit.rolled_back_at,
        })),
      };
    }

    appliedAt = nowFn();
    rollbackTransaction();
    if (restored.length === 0) {
      return {
        mode: "rollback",
        database: dbPath,
        targetBatchId: batchId,
        rollbackBatchId: null,
        applied: false,
        appliedAt: null,
        manifestPath: null,
        summary: { batchRows: auditRows.length, restored: 0, skipped: skipped.length },
        restored: [],
        skipped,
      };
    }

    const finalManifestPath =
      manifestPath ?? path.join(artifactsDir, `episode-index-rollback-${rollbackBatchId}.json`);
    const manifest = {
      type: "episode-index-repair-rollback",
      targetBatchId: batchId,
      rollbackBatchId,
      appliedAt,
      database: dbPath,
      summary: { batchRows: auditRows.length, restored: restored.length, skipped: skipped.length },
      restored,
      skipped,
    };
    writeManifest(finalManifestPath, manifest);

    return {
      mode: "rollback",
      database: dbPath,
      targetBatchId: batchId,
      rollbackBatchId,
      applied: true,
      appliedAt,
      manifestPath: finalManifestPath,
      summary: { batchRows: auditRows.length, restored: restored.length, skipped: skipped.length },
      restored,
      skipped,
    };
  } finally {
    db.close();
  }
}

function printRepairResult(result) {
  const scope = result.scope;
  console.log(`模式: ${result.mode === "apply" ? "应用修复" : "只读预览（未修改数据库）"}`);
  console.log(`数据库: ${result.database}`);
  console.log(
    `范围: 库=${scope.libraryName} (${scope.libraryId}) TMDB=${scope.tmdbId} 季=${scope.seasonNumber} 类型=${scope.mediaType} 条目=${scope.mediaItemTitle}`,
  );
  console.log(
    `统计: 总行=${result.summary.totalRows} active=${result.summary.activeRows} 已正确=${result.summary.unchanged} 待修复=${result.summary.plannedChanges} 跳过=${result.summary.skipped}`,
  );
  if (result.changes.length > 0) {
    console.log("变更:");
    for (const c of result.changes) {
      console.log(
        `  E${String(c.oldEpisodeNumber).padStart(2, "0")} -> E${String(c.newEpisodeNumber).padStart(2, "0")}  fileId=${c.fileId}  ${c.fileName}  (${c.parseStatus}/${c.parseConfidence})`,
      );
    }
  }
  if (result.skipped.length > 0) {
    console.log("跳过:");
    for (const s of result.skipped) {
      console.log(
        `  ${s.reason}  当前E${String(s.currentEpisodeNumber).padStart(2, "0")}  fileId=${s.fileId ?? "-"}  ${s.fileName ?? "-"}`,
      );
    }
  }
  if (result.mode === "preview" && result.changes.length > 0) {
    console.log("提示: 当前为只读预览；确认范围后追加 --apply 执行备份+事务修复。");
  }
  if (result.mode === "apply") {
    if (result.applied) {
      console.log(`批次号: ${result.batchId}`);
      console.log(`备份: ${result.backup.path} (${result.backup.bytes} bytes, sha256=${result.backup.sha256}, ${result.backup.integrity})`);
      console.log(`变更清单: ${result.manifestPath}`);
    } else {
      console.log("无需修复（0 项变更），未创建备份或写入数据库。");
    }
  }
}

function printRollbackResult(result) {
  console.log(`模式: 批次定向回滚 (${result.targetBatchId})`);
  console.log(`数据库: ${result.database}`);
  console.log(`统计: 批次行=${result.summary.batchRows} 已恢复=${result.summary.restored} 跳过=${result.summary.skipped}`);
  for (const r of result.restored) {
    console.log(
      `  恢复 E${String(r.fromEpisodeNumber).padStart(2, "0")} -> E${String(r.toEpisodeNumber).padStart(2, "0")}  fileId=${r.fileId}  ${r.fileName}`,
    );
  }
  for (const s of result.skipped) {
    console.log(`  跳过 ${s.reason}  fileId=${s.fileId ?? "-"}  ${s.fileName ?? "-"}`);
  }
  if (result.applied) {
    console.log(`回滚批次号: ${result.rollbackBatchId}`);
    console.log(`回滚清单: ${result.manifestPath}`);
  } else {
    console.log("没有可安全回滚的行（可能是重复执行或行已被后续修改）。");
  }
}

async function main() {
  const options = parseRepairArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return;
  }
  if (options.rollbackBatch) {
    const result = rollbackEpisodeIndex({
      dbPath: options.dbPath,
      batchId: options.rollbackBatch,
      backupDir: options.backupDir,
      manifestPath: options.manifestPath,
    });
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else printRollbackResult(result);
    return;
  }
  const result = await repairEpisodeIndex({
    dbPath: options.dbPath,
    library: options.library,
    tmdbId: options.tmdbId,
    season: options.season,
    apply: options.apply,
    backupDir: options.backupDir,
    manifestPath: options.manifestPath,
  });
  if (options.json) console.log(JSON.stringify(result, null, 2));
  else printRepairResult(result);
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main().catch((err) => {
    console.error(`错误: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(err?.code === "INVALID_ARGUMENT" ? 2 : 1);
  });
}
