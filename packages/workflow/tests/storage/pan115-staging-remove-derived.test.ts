import { describe, expect, it, vi } from "vitest";
import { Storage115Executor } from "../../src/storage/storage-115-executor.js";
import type { Pan115StorageApi } from "../../src/storage/pan115-types.js";

describe("Storage115Executor — derivedScopeIds vs immutable root writeScopeDirectoryIds", () => {
  it("allows removing staging-* dirs created or listed under scope, while still protecting root scope", async () => {
    const deleted: string[] = [];
    const api = {
      createFolder: vi.fn(async (input: { name: string }) =>
        input.name === "Show" ? "show_id" : "stg_id",
      ),
      listItems: vi.fn(async (input: { directoryId: string }) => {
        if (input.directoryId === "show_id") {
          return [{ cid: "stg_id", n: "staging-run1", isDirectory: true }];
        }
        return [];
      }),
      getDirectoryInfo: vi.fn(async (input: { directoryId: string }) => ({
        state: true,
        path: [
          { cid: "root_anime", name: "Anime" },
          { cid: "show_id", name: "Show" },
          ...(input.directoryId === "stg_id" ? [{ cid: "stg_id", name: "staging-run1" }] : []),
        ],
      })),
      deleteItems: vi.fn(async (input: { fileIds: string[] }) => {
        deleted.push(...input.fileIds);
        return { ok: true, message: "ok" };
      }),
    } as unknown as Pan115StorageApi;

    const executor = new Storage115Executor({
      api,
      writeScopeDirectoryIds: ["root_anime"],
    });

    const showId = await executor.createDirectory({ name: "Show", parentId: "root_anime" });
    const stagingId = await executor.createDirectory({ name: "staging-run1", parentId: showId });
    await executor.listChildDirectories(showId);

    // Regression: previously stagingId was added to writeScopeDirectoryIds and threw SAFETY_VIOLATION!
    await expect(executor.removeDirectory(stagingId)).resolves.toEqual({ removed: true });
    expect(deleted).toEqual(["stg_id"]);

    // Immutable root scope MUST still refuse removal.
    await expect(executor.removeDirectory("root_anime")).rejects.toThrow(/SAFETY_VIOLATION/);
  });
});
