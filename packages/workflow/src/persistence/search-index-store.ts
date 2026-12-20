/**
 * SQLite FTS5 (`trigram`) 共享检索候选池与负缓存存储。
 *
 * 复用 `better-sqlite3` 原生内置 FTS5：
 * - >= 3 字符走 trigram 倒排索引（无分词器依赖，支持中文/中英混排子串匹配）；
 * - 1–2 字符短词自动安全回退 `LIKE '%term%'`。
 * - `search_query_cache` 统一承载正向 TTL 缓存与无结果负缓存（避免空转检索）。
 */
import type Database from "better-sqlite3";
import { toSimplifiedChinese } from "../domain/title-match-utils.js";

export interface IndexedResourceInput {
  candidateId: string;
  rawName: string;
  shareUrl?: string | null | undefined;
  sourceBackend: string;
  sizeBytes?: number | null | undefined;
  tmdbHint?: number | null | undefined;
  yearHint?: number | null | undefined;
}

export interface IndexedResourceRow {
  candidateId: string;
  normalizedName: string;
  rawName: string;
  shareUrl: string | null;
  sourceBackend: string;
  sizeBytes: number | null;
  tmdbHint: number | null;
  yearHint: number | null;
  firstSeenAt: number;
  lastSeenAt: number;
}

export interface QueryCacheEntry {
  queryKey: string;
  backend: string;
  fetchedAt: number;
  expiresAt: number;
  resultCount: number;
  status: "ok" | "empty";
}

function normalizeForIndex(raw: string): string {
  return toSimplifiedChinese(raw)
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, "\\$&");
}

function quoteFtsPhrase(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

export class SearchIndexStore {
  private readonly upsertResourceStmt: Database.Statement;
  private readonly deleteFtsStmt: Database.Statement;
  private readonly insertFtsStmt: Database.Statement;
  private readonly upsertQueryStmt: Database.Statement;
  private readonly getQueryStmt: Database.Statement;
  private readonly searchFtsStmt: Database.Statement;
  private readonly searchLikeStmt: Database.Statement;

  constructor(private readonly db: Database.Database) {
    this.upsertResourceStmt = db.prepare(`
      INSERT INTO resource_index (
        candidate_id, normalized_name, raw_name, share_url, source_backend,
        size_bytes, tmdb_hint, year_hint, first_seen_at, last_seen_at
      ) VALUES (
        @candidateId, @normalizedName, @rawName, @shareUrl, @sourceBackend,
        @sizeBytes, @tmdbHint, @yearHint, @now, @now
      )
      ON CONFLICT(candidate_id) DO UPDATE SET
        normalized_name = excluded.normalized_name,
        raw_name = excluded.raw_name,
        share_url = COALESCE(excluded.share_url, resource_index.share_url),
        source_backend = excluded.source_backend,
        size_bytes = COALESCE(excluded.size_bytes, resource_index.size_bytes),
        tmdb_hint = COALESCE(excluded.tmdb_hint, resource_index.tmdb_hint),
        year_hint = COALESCE(excluded.year_hint, resource_index.year_hint),
        last_seen_at = excluded.last_seen_at
    `);
    this.deleteFtsStmt = db.prepare(`DELETE FROM resource_index_fts WHERE candidate_id = ?`);
    this.insertFtsStmt = db.prepare(
      `INSERT INTO resource_index_fts (candidate_id, normalized_name) VALUES (?, ?)`,
    );
    this.upsertQueryStmt = db.prepare(`
      INSERT INTO search_query_cache (query_key, backend, fetched_at, expires_at, result_count, status)
      VALUES (@queryKey, @backend, @fetchedAt, @expiresAt, @resultCount, @status)
      ON CONFLICT(query_key) DO UPDATE SET
        backend = excluded.backend,
        fetched_at = excluded.fetched_at,
        expires_at = excluded.expires_at,
        result_count = excluded.result_count,
        status = excluded.status
    `);
    this.getQueryStmt = db.prepare(`
      SELECT query_key AS queryKey, backend, fetched_at AS fetchedAt,
             expires_at AS expiresAt, result_count AS resultCount, status
      FROM search_query_cache
      WHERE query_key = ?
    `);
    this.searchFtsStmt = db.prepare(`
      SELECT r.candidate_id AS candidateId, r.normalized_name AS normalizedName,
             r.raw_name AS rawName, r.share_url AS shareUrl,
             r.source_backend AS sourceBackend, r.size_bytes AS sizeBytes,
             r.tmdb_hint AS tmdbHint, r.year_hint AS yearHint,
             r.first_seen_at AS firstSeenAt, r.last_seen_at AS lastSeenAt
      FROM resource_index_fts f
      JOIN resource_index r ON r.candidate_id = f.candidate_id
      WHERE resource_index_fts MATCH ?
      ORDER BY r.last_seen_at DESC
      LIMIT ?
    `);
    this.searchLikeStmt = db.prepare(`
      SELECT candidate_id AS candidateId, normalized_name AS normalizedName,
             raw_name AS rawName, share_url AS shareUrl,
             source_backend AS sourceBackend, size_bytes AS sizeBytes,
             tmdb_hint AS tmdbHint, year_hint AS yearHint,
             first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt
      FROM resource_index
      WHERE normalized_name LIKE ? ESCAPE '\\'
      ORDER BY last_seen_at DESC
      LIMIT ?
    `);
  }

  recordSearchResults(input: {
    queryKey: string;
    backend: string;
    items: readonly IndexedResourceInput[];
    ttlMs?: number;
    negativeTtlMs?: number;
    now?: number;
  }): void {
    const now = input.now ?? Date.now();
    const isEmpty = input.items.length === 0;
    const ttl = isEmpty ? (input.negativeTtlMs ?? 15 * 60 * 1000) : (input.ttlMs ?? 30 * 60 * 1000);
    const write = this.db.transaction(() => {
      for (const item of input.items) {
        if (!item.candidateId || !item.rawName) continue;
        const normalizedName = normalizeForIndex(item.rawName);
        this.upsertResourceStmt.run({
          candidateId: item.candidateId,
          normalizedName,
          rawName: item.rawName,
          shareUrl: item.shareUrl ?? null,
          sourceBackend: item.sourceBackend,
          sizeBytes: item.sizeBytes ?? null,
          tmdbHint: item.tmdbHint ?? null,
          yearHint: item.yearHint ?? null,
          now,
        });
        this.deleteFtsStmt.run(item.candidateId);
        this.insertFtsStmt.run(item.candidateId, normalizedName);
      }
      this.upsertQueryStmt.run({
        queryKey: input.queryKey,
        backend: input.backend,
        fetchedAt: now,
        expiresAt: now + ttl,
        resultCount: input.items.length,
        status: isEmpty ? "empty" : "ok",
      });
    });
    write();
  }

  getQueryCache(queryKey: string, now = Date.now()): QueryCacheEntry | null {
    const row = this.getQueryStmt.get(queryKey) as QueryCacheEntry | undefined;
    if (!row || row.expiresAt <= now) {
      return null;
    }
    return row;
  }

  searchLocal(query: string, limit = 50): IndexedResourceRow[] {
    const normalized = normalizeForIndex(query);
    if (!normalized) return [];
    const safeLimit = Math.max(1, Math.min(200, limit));
    const tokens = normalized.split(" ").filter(Boolean);
    const ftsTokens = tokens.filter((t) => [...t].length >= 3);
    const shortTokens = tokens.filter((t) => [...t].length < 3);

    // trigram tokenizer requires >= 3 codepoints per phrase; AND-combine multi-term tokens
    // and apply short-token LIKE filtering for 1–2 character Chinese terms.
    if (ftsTokens.length > 0) {
      const ftsQuery = ftsTokens.map(quoteFtsPhrase).join(" AND ");
      const rows = this.searchFtsStmt.all(ftsQuery, shortTokens.length > 0 ? Math.max(safeLimit * 3, 200) : safeLimit) as IndexedResourceRow[];
      if (shortTokens.length === 0) return rows;
      return rows.filter((row) => shortTokens.every((t) => row.normalizedName.includes(t))).slice(0, safeLimit);
    }
    const first = tokens[0]!;
    const rows = this.searchLikeStmt.all(`%${escapeLikePattern(first)}%`, tokens.length > 1 ? Math.max(safeLimit * 3, 200) : safeLimit) as IndexedResourceRow[];
    if (tokens.length === 1) return rows;
    return rows.filter((row) => tokens.every((t) => row.normalizedName.includes(t))).slice(0, safeLimit);
  }
}
