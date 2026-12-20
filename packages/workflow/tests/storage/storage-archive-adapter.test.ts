import { describe, it, expect, vi } from "vitest";
import { StorageArchiveAdapter } from "../../src/storage/storage-archive-adapter.js";

describe("StorageArchiveAdapter", () => {
  it("idempotently creates Archive/Category/Title directory structure", async () => {
    const existingDirs = new Map<string, Array<{ id: string; name: string }>>();
    existingDirs.set("root_1", []); // root has no children initially

    let nextId = 100;
    const createDirectory = vi.fn(async ({ name, parentId }: { name: string; parentId: string }) => {
      const id = `dir_${nextId++}`;
      const list = existingDirs.get(parentId) ?? [];
      list.push({ id, name });
      existingDirs.set(parentId, list);
      existingDirs.set(id, []);
      return id;
    });

    const listChildDirectories = vi.fn(async (parentId: string) => {
      return existingDirs.get(parentId) ?? [];
    });

    const moveFiles = vi.fn(async ({ fileIds }: { fileIds: string[]; targetDirectoryId: string }) => {
      return { moved: fileIds };
    });

    const renameFile = vi.fn(async () => {});

    const adapter = new StorageArchiveAdapter({
      storage: {
        createDirectory,
        listChildDirectories,
        moveFiles,
        renameFile,
      },
      rootCid: "root_1",
    });

    // 1. First call: creates Archive, Movies, and the Title folder
    const titleFolderId1 = await adapter.getOrCreateTitleArchiveFolder(
      "Movies",
      "The Hotel New Hampshire (1984) {tmdb-11308}",
    );

    expect(titleFolderId1).toBe("dir_102"); // 100 = Archive, 101 = Movies, 102 = Title
    expect(createDirectory).toHaveBeenCalledTimes(3);

    // 2. Second call: uses cache / finds existing
    const titleFolderId2 = await adapter.getOrCreateTitleArchiveFolder(
      "Movies",
      "The Hotel New Hampshire (1984) {tmdb-11308}",
    );
    expect(titleFolderId2).toBe("dir_102");
    expect(createDirectory).toHaveBeenCalledTimes(3); // No new directories created

    // 3. Archive items into the folder
    const archiveResult = await adapter.archiveItems({
      targetArchiveDirectoryId: titleFolderId2,
      items: [
        { id: "redundant_file_1", name: "movie_rarbg.mp4" },
        { id: "redundant_dir_2", name: "movie_amiable_dir", isFolder: true },
      ],
    });

    expect(archiveResult.archivedCount).toBe(2);
    expect(moveFiles).toHaveBeenCalledWith({
      fileIds: ["redundant_file_1", "redundant_dir_2"],
      targetDirectoryId: "dir_102",
    });
  });

  it("detects collisions against sibling files, uses precise timestamp + counter, and calls renameDirectory for folders", async () => {
    const listChildDirectories = vi.fn(async () => [{ id: "existing_dir", name: "pack_a" }]);
    const listTree = vi.fn(async () => [
      { providerFileId: "existing_file", path: "movie.mkv", sizeBytes: 1000 },
    ]);
    const renameFile = vi.fn(async () => {});
    const renameDirectory = vi.fn(async () => {});
    const moveFiles = vi.fn(async ({ fileIds }: { fileIds: string[]; targetDirectoryId: string }) => ({
      moved: fileIds,
    }));

    const adapter = new StorageArchiveAdapter({
      storage: {
        createDirectory: vi.fn(),
        listChildDirectories,
        listTree,
        moveFiles,
        renameFile,
        renameDirectory,
      },
      rootCid: "root_1",
    });

    await adapter.archiveItems({
      targetArchiveDirectoryId: "archive_title",
      sourceDirectoryId: "source_dir",
      items: [
        { id: "f1", name: "movie.mkv", isFolder: false },
        { id: "f2", name: "movie.mkv", isFolder: false },
        { id: "d1", name: "pack_a", isFolder: true },
      ],
    });

    expect(renameFile).toHaveBeenCalledTimes(2);
    const firstFileRename = (renameFile.mock.calls[0] as unknown as [{ newName: string }])[0].newName;
    const secondFileRename = (renameFile.mock.calls[1] as unknown as [{ newName: string }])[0].newName;
    expect(firstFileRename).toMatch(/^movie \(archive-\d{8}-\d{6}\)\.mkv$/);
    expect(secondFileRename).toMatch(/^movie \(archive-\d{8}-\d{6}-1\)\.mkv$/);
    expect(secondFileRename).not.toBe(firstFileRename);

    expect(renameDirectory).toHaveBeenCalledTimes(1);
    const folderRename = (renameDirectory.mock.calls[0] as unknown as [{ newName: string }])[0].newName;
    expect(folderRename).toMatch(/^pack_a \(archive-\d{8}-\d{6}\)$/);
  });
});
