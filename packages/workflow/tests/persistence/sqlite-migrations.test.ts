import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { SQLITE_SCHEMA_VERSION, runSqliteMigrations } from "../../src/persistence/sqlite/sqlite-migrations.js";
import { initializeSqliteSchema } from "../../src/persistence/sqlite/sqlite-schema.js";

function columnNames(db: Database.Database, table: string): Set<string> {
  return new Set((db.pragma(`table_info(${table})`) as Array<{ name: string }>).map((c) => c.name));
}

describe("sqlite-migrations", () => {
  it("initializes a fresh database and advances PRAGMA user_version", () => {
    const db = new Database(":memory:");
    try {
      initializeSqliteSchema(db);
      expect(db.pragma("user_version", { simple: true })).toBe(SQLITE_SCHEMA_VERSION);
      expect(columnNames(db, "subscription_policies").has("last_taken_at")).toBe(true);
      expect(columnNames(db, "strm_tasks").has("media_library_name")).toBe(true);
      expect(columnNames(db, "library_episodes").has("last_seen_at")).toBe(true);
      expect(columnNames(db, "mediaserver_configs").has("detected_libraries_json")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("backfills missing columns on a user_version=0 legacy database without losing rows", () => {
    const db = new Database(":memory:");
    try {
      db.exec(`
        CREATE TABLE subscription_policies (
          account_id text NOT NULL,
          title_key text NOT NULL,
          created_at text NOT NULL DEFAULT '2026-01-01T00:00:00.000Z',
          PRIMARY KEY (account_id, title_key)
        );
        INSERT INTO subscription_policies (account_id, title_key) VALUES ('acct_default', 'demo-title');
        CREATE TABLE strm_tasks (
          id text PRIMARY KEY,
          account_id text NOT NULL,
          status text NOT NULL DEFAULT 'active',
          created_at text NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
        );
        INSERT INTO strm_tasks (id, account_id) VALUES ('strm_1', 'acct_default');
        CREATE TABLE mediaserver_configs (
          id text PRIMARY KEY,
          account_id text NOT NULL,
          created_at text NOT NULL DEFAULT '2026-01-01T00:00:00.000Z'
        );
        CREATE TABLE library_episodes (
          id text PRIMARY KEY,
          season_id text NOT NULL,
          episode_number integer NOT NULL,
          storage_id text NOT NULL,
          file_id text NOT NULL,
          file_name text NOT NULL,
          created_at text NOT NULL,
          updated_at text NOT NULL
        );
      `);
      expect(db.pragma("user_version", { simple: true })).toBe(0);

      initializeSqliteSchema(db);

      expect(db.pragma("user_version", { simple: true })).toBe(SQLITE_SCHEMA_VERSION);
      const row = db
        .prepare("SELECT title_key, last_taken_at, custom_keywords FROM subscription_policies WHERE title_key = ?")
        .get("demo-title") as { title_key: string; last_taken_at: string | null; custom_keywords: string };
      expect(row).toEqual({ title_key: "demo-title", last_taken_at: null, custom_keywords: "[]" });

      expect(columnNames(db, "strm_tasks").has("delivery_mode")).toBe(true);
      expect(columnNames(db, "mediaserver_configs").has("detected_libraries_json")).toBe(true);
      expect(columnNames(db, "library_episodes").has("binding_id")).toBe(true);
      expect(columnNames(db, "library_episodes").has("status")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("fast-paths when PRAGMA user_version is already current", () => {
    const db = new Database(":memory:");
    try {
      initializeSqliteSchema(db);
      let callbackInvoked = false;
      const version = runSqliteMigrations(db, {
        ensureMediaLibraryTables: () => {
          callbackInvoked = true;
        },
      });
      expect(version).toBe(SQLITE_SCHEMA_VERSION);
      expect(callbackInvoked).toBe(false);
    } finally {
      db.close();
    }
  });
});
