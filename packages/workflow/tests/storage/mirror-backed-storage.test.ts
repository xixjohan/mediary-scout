import { describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { runSqliteMigrations } from "../../src/persistence/sqlite/sqlite-migrations.js";
import { DriveTreeStore } from "../../src/persistence/drive-tree-store.js";
import { createMirrorBackedStorage } from "../../src/storage/mirror-backed-storage.js";
import type { StorageExecutor } from "../../src/domain/ports.js";

describe("Phase 4 — createMirrorBackedStorage read-through & write-through", () => {
  it("serves fresh reads from SQLite mirror and incrementally applies writes", async () => {
    const db = new Database(":memory:");
    runSqliteMigrations(db);
    const treeStore = new DriveTreeStore(db);
    let clock = Date.parse("2026-12-20T00:00:00Z");

    treeStore.replaceChildren(
      "cs_1",
      "show",
      [
        { fileId: "s1", name: "Season 01", isDir: true },
        { fileId: "stg1", name: "staging-old", isDir: true },
      ],
      new Date(clock).toISOString(),
    );
    treeStore.replaceChildren(
      "cs_1",
      "s1",
      [{ fileId: "v1", name: "Show.S01E01.mkv", isDir: false, sizeBytes: 500 }],
      new Date(clock).toISOString(),
    );

    const listChildDirectories = vi.fn(async () => [{ id: "remote", name: "RemoteDir" }]);
    const listTree = vi.fn(async () => []);
    const removeDirectories = vi.fn(async (ids: string[]) => ({ removed: ids, failed: [] }));
    const renameFile = vi.fn(async () => undefined);
    const raw = {
      listChildDirectories,
      listTree,
      removeDirectories,
      renameFile,
      createDirectory: vi.fn(async () => "new_dir"),
      moveFiles: vi.fn(async (input: { fileIds: string[] }) => ({ moved: input.fileIds })),
      deleteFiles: vi.fn(async (input: { fileIds: string[] }) => ({ deleted: input.fileIds })),
      removeDirectory: vi.fn(async () => ({ removed: true })),
    } as unknown as StorageExecutor;

    const mirrored = createMirrorBackedStorage({
      storageId: "cs_1",
      storage: raw,
      treeStore,
      maxAgeMs: 60_000,
      now: () => clock,
    });

    // Fresh mirror hit -> zero remote calls
    expect(await mirrored.listChildDirectories("show")).toEqual([
      { id: "s1", name: "Season 01" },
      { id: "stg1", name: "staging-old" },
    ]);
    expect(await mirrored.listTree({ directoryId: "show" })).toEqual([
      { path: "Season 01/Show.S01E01.mkv", providerFileId: "v1", sizeBytes: 500 },
    ]);
    expect(listChildDirectories).not.toHaveBeenCalled();
    expect(listTree).not.toHaveBeenCalled();

    // Write-through updates mirror immediately
    await mirrored.renameFile({ directoryId: "s1", fileId: "v1", newName: "Show - S01E01.mkv" });
    await mirrored.removeDirectories!(["stg1"]);
    expect(await mirrored.listChildDirectories("show")).toEqual([{ id: "s1", name: "Season 01" }]);
    expect((await mirrored.listTree({ directoryId: "show" }))[0]?.path).toBe("Season 01/Show - S01E01.mkv");

    // Expired mirror falls back to live
    clock += 120_000;
    expect(await mirrored.listChildDirectories("show")).toEqual([{ id: "remote", name: "RemoteDir" }]);
    expect(listChildDirectories).toHaveBeenCalledTimes(1);
    db.close();
  });
});
