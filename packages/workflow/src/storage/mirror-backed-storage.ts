/**
 * 基于 `DriveTreeStore` 的云端目录镜像装饰器（Read-Through + Write-Through）。
 *
 * - 读操作（`listChildDirectories` / `listTree`）：在 `maxAgeMs` 内直接返回本地 SQLite 镜像（<50ms）；
 * - 写操作（`createDirectory` / `moveFiles` / `renameFile` / `deleteFiles` / `removeDirectory` / `removeDirectories`）：
 *   成功后同步增量更新本地镜像，避免整树失效或重复全量扫盘；
 * - 破坏性执行前可传 `preferLive: true` 跳过镜像做实时二次核验。
 */
import type { StorageExecutor } from "../domain/ports.js";
import type { DriveTreeStore } from "../persistence/drive-tree-store.js";

export interface MirrorBackedStorageOptions {
  storageId: string;
  storage: StorageExecutor;
  treeStore: DriveTreeStore;
  maxAgeMs?: number;
  preferLive?: boolean;
  now?: () => number;
}

export function createMirrorBackedStorage(options: MirrorBackedStorageOptions): StorageExecutor {
  const maxAgeMs = options.maxAgeMs ?? 5 * 60 * 1000;
  const now = options.now ?? Date.now;
  const { storageId, storage, treeStore } = options;

  const isFresh = (directoryId: string): boolean => {
    if (options.preferLive) return false;
    const scannedAt = treeStore.lastScannedAt(storageId, directoryId);
    if (!scannedAt) return false;
    const scannedMs = Date.parse(scannedAt);
    return Number.isFinite(scannedMs) && now() - scannedMs < maxAgeMs;
  };

  return new Proxy(storage, {
    get(target, prop, receiver) {
      if (prop === "listChildDirectories") {
        return async (directoryId: string) => {
          if (isFresh(directoryId)) {
            return treeStore.listChildDirectories(storageId, directoryId);
          }
          const dirs = await target.listChildDirectories(directoryId);
          const nowIso = new Date(now()).toISOString();
          for (const d of dirs) {
            treeStore.upsertNode(storageId, { fileId: d.id, parentId: directoryId, name: d.name, isDir: true }, nowIso);
          }
          return dirs;
        };
      }
      if (prop === "listTree") {
        return async (input: { directoryId: string; maxDepth?: number }) => {
          if (isFresh(input.directoryId)) {
            return treeStore.listTree(storageId, input.directoryId, input.maxDepth);
          }
          const files = await target.listTree(input);
          const nowIso = new Date(now()).toISOString();
          if (files.length === 0) {
            treeStore.replaceChildren(storageId, input.directoryId, [], nowIso);
          } else if (files.every((file) => !file.path.includes("/"))) {
            treeStore.replaceChildren(
              storageId,
              input.directoryId,
              files.map((file) => ({
                fileId: file.providerFileId,
                name: file.path,
                isDir: false,
                sizeBytes: file.sizeBytes,
              })),
              nowIso,
            );
          }
          return files;
        };
      }
      if (prop === "createDirectory") {
        return async (input: { name: string; parentId: string }) => {
          const id = await target.createDirectory(input);
          if (typeof id === "string" && id.length > 0) {
            treeStore.upsertNode(
              storageId,
              { fileId: id, parentId: input.parentId, name: input.name, isDir: true },
              new Date(now()).toISOString(),
            );
          }
          return id;
        };
      }
      if (prop === "moveFiles") {
        return async (input: { fileIds: string[]; targetDirectoryId: string }) => {
          const res = await target.moveFiles(input);
          treeStore.moveNodes(storageId, res.moved ?? input.fileIds, input.targetDirectoryId, new Date(now()).toISOString());
          return res;
        };
      }
      if (prop === "renameFile") {
        return async (input: { directoryId: string; fileId: string; newName: string }) => {
          const res = await target.renameFile(input);
          treeStore.renameNode(storageId, input.fileId, input.newName, new Date(now()).toISOString());
          return res;
        };
      }
      if (prop === "deleteFiles") {
        return async (input: { directoryId: string; fileIds: string[] }) => {
          const res = await target.deleteFiles(input);
          treeStore.removeNodes(storageId, res.deleted ?? input.fileIds);
          return res;
        };
      }
      if (prop === "removeDirectory") {
        return async (dirId: string) => {
          const res = await target.removeDirectory(dirId);
          if (res.removed !== false) {
            treeStore.removeNodes(storageId, [dirId]);
          }
          return res;
        };
      }
      if (prop === "removeDirectories" && typeof target.removeDirectories === "function") {
        return async (dirIds: string[]) => {
          const res = await target.removeDirectories!(dirIds);
          if (res.removed.length > 0) {
            treeStore.removeNodes(storageId, res.removed);
          }
          return res;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
