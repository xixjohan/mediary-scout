/**
 * 本地 SQLite 云端目录镜像（Virtual Cloud Tree Index）。
 *
 * 目标：浏览与整理预览优先读取本地毫秒级索引（<50ms），避免反复对 115
 * 发起串行递归遍历；写操作（建目录/移动/重命名/删除）后定向增量维护对应节点。
 * 真正执行删除前仍需对目标节点做轻量实时复核，保证安全性不打折。
 */
import type Database from "better-sqlite3";
import type { PackageTreeFile } from "../domain/domain.js";

export interface DriveTreeNodeInput {
  fileId: string;
  parentId: string;
  name: string;
  isDir: boolean;
  sizeBytes?: number | undefined;
  updatedAt?: string | null | undefined;
}

export interface DriveTreeNode {
  storageId: string;
  fileId: string;
  parentId: string;
  name: string;
  isDir: boolean;
  sizeBytes: number;
  updatedAt: string | null;
  scannedAt: string;
}

interface RawNodeRow {
  storage_id: string;
  file_id: string;
  parent_id: string;
  name: string;
  is_dir: number;
  size_bytes: number;
  updated_at: string | null;
  scanned_at: string;
}

function mapNode(row: RawNodeRow): DriveTreeNode {
  return {
    storageId: row.storage_id,
    fileId: row.file_id,
    parentId: row.parent_id,
    name: row.name,
    isDir: row.is_dir === 1,
    sizeBytes: row.size_bytes,
    updatedAt: row.updated_at,
    scannedAt: row.scanned_at,
  };
}

export class DriveTreeStore {
  private readonly deleteChildrenStmt: Database.Statement;
  private readonly upsertStmt: Database.Statement;
  private readonly listChildrenStmt: Database.Statement;
  private readonly listChildDirsStmt: Database.Statement;
  private readonly deleteNodeStmt: Database.Statement;
  private readonly moveNodeStmt: Database.Statement;
  private readonly renameNodeStmt: Database.Statement;
  private readonly lastScannedStmt: Database.Statement;
  private readonly scannedAtByDir = new Map<string, string>();

  constructor(private readonly db: Database.Database) {
    this.deleteChildrenStmt = db.prepare(
      `DELETE FROM drive_tree_nodes WHERE storage_id = ? AND parent_id = ?`,
    );
    this.upsertStmt = db.prepare(`
      INSERT INTO drive_tree_nodes (
        storage_id, file_id, parent_id, name, is_dir, size_bytes, updated_at, scanned_at
      ) VALUES (
        @storageId, @fileId, @parentId, @name, @isDir, @sizeBytes, @updatedAt, @scannedAt
      )
      ON CONFLICT(storage_id, file_id) DO UPDATE SET
        parent_id = excluded.parent_id,
        name = excluded.name,
        is_dir = excluded.is_dir,
        size_bytes = excluded.size_bytes,
        updated_at = COALESCE(excluded.updated_at, drive_tree_nodes.updated_at),
        scanned_at = excluded.scanned_at
    `);
    this.listChildrenStmt = db.prepare(`
      SELECT storage_id, file_id, parent_id, name, is_dir, size_bytes, updated_at, scanned_at
      FROM drive_tree_nodes
      WHERE storage_id = ? AND parent_id = ?
      ORDER BY is_dir DESC, name ASC
    `);
    this.listChildDirsStmt = db.prepare(`
      SELECT file_id, name
      FROM drive_tree_nodes
      WHERE storage_id = ? AND parent_id = ? AND is_dir = 1
      ORDER BY name ASC
    `);
    this.deleteNodeStmt = db.prepare(
      `DELETE FROM drive_tree_nodes WHERE storage_id = ? AND (file_id = ? OR parent_id = ?)`,
    );
    this.moveNodeStmt = db.prepare(
      `UPDATE drive_tree_nodes SET parent_id = ?, scanned_at = ? WHERE storage_id = ? AND file_id = ?`,
    );
    this.renameNodeStmt = db.prepare(
      `UPDATE drive_tree_nodes SET name = ?, scanned_at = ? WHERE storage_id = ? AND file_id = ?`,
    );
    this.lastScannedStmt = db.prepare(
      `SELECT MAX(scanned_at) AS scannedAt FROM drive_tree_nodes WHERE storage_id = ? AND parent_id = ?`,
    );
  }

  replaceChildren(
    storageId: string,
    parentId: string,
    entries: readonly Omit<DriveTreeNodeInput, "parentId">[],
    scannedAt = new Date().toISOString(),
  ): void {
    const sync = this.db.transaction(() => {
      this.deleteChildrenStmt.run(storageId, parentId);
      for (const entry of entries) {
        this.upsertStmt.run({
          storageId,
          fileId: entry.fileId,
          parentId,
          name: entry.name,
          isDir: entry.isDir ? 1 : 0,
          sizeBytes: entry.sizeBytes ?? 0,
          updatedAt: entry.updatedAt ?? null,
          scannedAt,
        });
      }
    });
    sync();
    this.scannedAtByDir.set(`${storageId}:${parentId}`, scannedAt);
  }

  recordDirectoryScan(storageId: string, parentId: string, scannedAt = new Date().toISOString()): void {
    this.scannedAtByDir.set(`${storageId}:${parentId}`, scannedAt);
  }

  upsertNode(storageId: string, node: DriveTreeNodeInput, scannedAt = new Date().toISOString()): void {
    this.upsertStmt.run({
      storageId,
      fileId: node.fileId,
      parentId: node.parentId,
      name: node.name,
      isDir: node.isDir ? 1 : 0,
      sizeBytes: node.sizeBytes ?? 0,
      updatedAt: node.updatedAt ?? null,
      scannedAt,
    });
  }

  listChildren(storageId: string, parentId: string): DriveTreeNode[] {
    return (this.listChildrenStmt.all(storageId, parentId) as RawNodeRow[]).map(mapNode);
  }

  listChildDirectories(storageId: string, parentId: string): Array<{ id: string; name: string }> {
    const rows = this.listChildDirsStmt.all(storageId, parentId) as Array<{ file_id: string; name: string }>;
    return rows.map((row) => ({ id: row.file_id, name: row.name }));
  }

  /** Local BFS tree projection matching `StorageExecutor.listTree` shape. */
  listTree(storageId: string, rootDirectoryId: string, maxDepth = 6): PackageTreeFile[] {
    const results: PackageTreeFile[] = [];
    const visited = new Set<string>([rootDirectoryId]);
    const queue: Array<{ dirId: string; prefix: string; depth: number }> = [
      { dirId: rootDirectoryId, prefix: "", depth: 1 },
    ];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current.depth > maxDepth) continue;
      const children = this.listChildren(storageId, current.dirId);
      for (const child of children) {
        const relPath = `${current.prefix}${child.name}`;
        if (child.isDir) {
          if (!visited.has(child.fileId)) {
            visited.add(child.fileId);
            queue.push({ dirId: child.fileId, prefix: `${relPath}/`, depth: current.depth + 1 });
          }
        } else {
          results.push({
            path: relPath,
            providerFileId: child.fileId,
            sizeBytes: child.sizeBytes,
          });
        }
      }
    }
    return results;
  }

  moveNodes(storageId: string, fileIds: readonly string[], targetParentId: string, now = new Date().toISOString()): void {
    const run = this.db.transaction(() => {
      for (const fileId of fileIds) {
        this.moveNodeStmt.run(targetParentId, now, storageId, fileId);
      }
    });
    run();
  }

  renameNode(storageId: string, fileId: string, newName: string, now = new Date().toISOString()): void {
    this.renameNodeStmt.run(newName, now, storageId, fileId);
  }

  removeNodes(storageId: string, fileIds: readonly string[]): void {
    const run = this.db.transaction(() => {
      for (const fileId of fileIds) {
        this.deleteNodeStmt.run(storageId, fileId, fileId);
      }
    });
    run();
  }

  lastScannedAt(storageId: string, parentId: string): string | null {
    const memo = this.scannedAtByDir.get(`${storageId}:${parentId}`);
    if (memo) return memo;
    const row = this.lastScannedStmt.get(storageId, parentId) as { scannedAt: string | null } | undefined;
    return row?.scannedAt ?? null;
  }
}
