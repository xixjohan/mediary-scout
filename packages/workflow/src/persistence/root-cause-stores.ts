/**
 * Turbopack-safe factory for the root-cause SQLite stores (`SearchIndexStore` + `DriveTreeStore`).
 *
 * Uses lazy `createNativeRequire` (identical to `sqlite-json-cache.ts`) so static `node:fs` /
 * `node:path` / `better-sqlite3` edges never enter Next.js client chunks.
 */
import type Database from "better-sqlite3";
import { createNativeRequire } from "../domain/native-require.js";
import { runSqliteMigrations } from "./sqlite/sqlite-migrations.js";
import { SearchIndexStore } from "./search-index-store.js";
import { DriveTreeStore } from "./drive-tree-store.js";

type FsLike = typeof import("node:fs");
type PathLike = typeof import("node:path");

const requireNative = createNativeRequire(import.meta.url);

export interface RootCauseSqliteStores {
  searchIndex: SearchIndexStore;
  driveTree: DriveTreeStore;
  close(): void;
}

export function openSqliteRootCauseStores(dbPath: string): RootCauseSqliteStores {
  const fs = requireNative("node:fs") as FsLike;
  const nodePath = requireNative("node:path") as PathLike;
  const DatabaseCtor = requireNative("better-sqlite3") as typeof import("better-sqlite3");
  fs.mkdirSync(nodePath.dirname(nodePath.resolve(dbPath)), { recursive: true });
  const db: Database.Database = new DatabaseCtor(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  runSqliteMigrations(db);
  return {
    searchIndex: new SearchIndexStore(db),
    driveTree: new DriveTreeStore(db),
    close: () => db.close(),
  };
}
