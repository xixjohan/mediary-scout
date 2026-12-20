/**
 * Unified SQLite schema migration runner (`PRAGMA user_version`).
 *
 * Kept intentionally synchronous so `new SqliteWorkflowRepository(db)` stays
 * synchronous and deterministic across both production boot and `:memory:` tests.
 * Kysely's `Migrator` is async-only and therefore unsuitable inside a sync constructor.
 */
import type Database from "better-sqlite3";

export interface ColumnSpec {
  name: string;
  definition: string;
}

export interface SqliteMigration {
  version: number;
  description: string;
  up: (db: Database.Database) => void;
}

/**
 * Idempotently adds missing columns to an existing table.
 * No-ops when the table does not exist yet (fresh DBs get the final DDL from SQLITE_SCHEMA).
 */
export function ensureColumns(db: Database.Database, table: string, columns: readonly ColumnSpec[]): void {
  const existing = new Set(
    (db.pragma(`table_info(${table})`) as Array<{ name: string }>).map((col) => col.name),
  );
  if (existing.size === 0) {
    return;
  }
  for (const col of columns) {
    if (!existing.has(col.name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col.name} ${col.definition}`);
    }
  }
}

export const LIBRARY_EPISODES_COLUMNS: readonly ColumnSpec[] = [
  { name: "binding_id", definition: "text NOT NULL DEFAULT ''" },
  { name: "version_tag", definition: "text DEFAULT ''" },
  { name: "is_default_version", definition: "integer NOT NULL DEFAULT 0" },
  { name: "status", definition: "text NOT NULL DEFAULT 'active'" },
  { name: "missing_since", definition: "text" },
  { name: "last_seen_at", definition: "text" },
];

export const SUBSCRIPTION_POLICY_COLUMNS: readonly ColumnSpec[] = [
  { name: "last_taken_at", definition: "text" },
  { name: "custom_keywords", definition: "text NOT NULL DEFAULT '[]'" },
  { name: "priority_groups", definition: "text NOT NULL DEFAULT '[]'" },
  { name: "season_episode_ranges", definition: "text NOT NULL DEFAULT '[]'" },
  { name: "subtitle_preference", definition: "text NOT NULL DEFAULT '{\"terms\":[],\"require\":false}'" },
];

export const STRM_TASKS_COLUMNS: readonly ColumnSpec[] = [
  { name: "delivery_mode", definition: "text DEFAULT 'redirect'" },
  { name: "media_server_id", definition: "text" },
  { name: "media_library_id", definition: "text" },
  { name: "media_library_name", definition: "text" },
];

export const MEDIASERVER_CONFIGS_COLUMNS: readonly ColumnSpec[] = [
  { name: "detected_libraries_json", definition: "text DEFAULT '[]'" },
];

export const SQLITE_MIGRATIONS: readonly SqliteMigration[] = [
  {
    version: 1,
    description: "Backfill baseline columns on library_episodes, subscription_policies, strm_tasks, mediaserver_configs",
    up: (db) => {
      ensureColumns(db, "library_episodes", LIBRARY_EPISODES_COLUMNS);
      ensureColumns(db, "subscription_policies", SUBSCRIPTION_POLICY_COLUMNS);
      ensureColumns(db, "strm_tasks", STRM_TASKS_COLUMNS);
      ensureColumns(db, "mediaserver_configs", MEDIASERVER_CONFIGS_COLUMNS);
    },
  },
];

export const SQLITE_SCHEMA_VERSION = SQLITE_MIGRATIONS[SQLITE_MIGRATIONS.length - 1]!.version;

/**
 * Runs any pending migrations atomically and updates `PRAGMA user_version`.
 * Fast-paths in O(1) when the database is already at `SQLITE_SCHEMA_VERSION`.
 */
export function runSqliteMigrations(
  db: Database.Database,
  options?: { ensureMediaLibraryTables?: (db: Database.Database) => void },
): number {
  const currentVersion = Number(db.pragma("user_version", { simple: true }) ?? 0);
  if (currentVersion >= SQLITE_SCHEMA_VERSION) {
    return currentVersion;
  }

  const applyPending = db.transaction(() => {
    for (const migration of SQLITE_MIGRATIONS) {
      if (migration.version <= currentVersion) {
        continue;
      }
      migration.up(db);
      if (migration.version === 1 && options?.ensureMediaLibraryTables) {
        options.ensureMediaLibraryTables(db);
      }
      db.pragma(`user_version = ${migration.version}`);
    }
  });
  applyPending();
  return SQLITE_SCHEMA_VERSION;
}

/**
 * Re-verifies baseline column presence even if `user_version` was already stamped
 * (e.g. partial table restore or manually re-created legacy table).
 */
export function ensureBaselineColumns(db: Database.Database): void {
  SQLITE_MIGRATIONS[0]!.up(db);
}
