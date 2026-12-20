import type { StorageExecutor } from "../domain/ports.js";

export type ArchiveCategory = "Movies" | "TV" | "Anime";

export interface ArchiveItemInput {
  id: string;
  name: string;
  isFolder?: boolean;
}

export interface StorageArchiveAdapterOptions {
  storage: Pick<StorageExecutor, "createDirectory" | "listChildDirectories" | "moveFiles" | "renameFile"> & {
    listTree?: StorageExecutor["listTree"];
    listVideoFiles?: StorageExecutor["listVideoFiles"];
    renameDirectory?: (input: { directoryId: string; fileId: string; newName: string }) => Promise<void>;
  };
  /** Root CID (e.g. "Mediary Scout" root folder ID). If absent, category parent can be used as fallback */
  rootCid?: string | null;
  /** Name of the archive root folder. Defaults to "Archive". */
  archiveRootName?: string;
}

function formatArchiveTimestamp(now = new Date()): string {
  const iso = now.toISOString();
  const date = iso.slice(0, 10).replace(/-/g, "");
  const time = iso.slice(11, 19).replace(/:/g, "");
  return `${date}-${time}`;
}

function buildArchiveCollisionName(name: string, isFolder: boolean | undefined, timestamp: string, counter: number): string {
  const suffix = counter > 0 ? `archive-${timestamp}-${counter}` : `archive-${timestamp}`;
  const dotIndex = name.lastIndexOf(".");
  return dotIndex > 0 && !isFolder
    ? `${name.slice(0, dotIndex)} (${suffix})${name.slice(dotIndex)}`
    : `${name} (${suffix})`;
}

/**
 * StorageArchiveAdapter manages the archive structure:
 *   /Mediary Scout/Archive/Movies/<TitleFolder>/
 *   /Mediary Scout/Archive/TV/<TitleFolder>/
 *   /Mediary Scout/Archive/Anime/<TitleFolder>/
 *
 * It provides idempotent creation and atomic moving of redundant files and directories
 * to prevent duplicate files while strictly preserving user assets (Zero-destructive deletion).
 */
export class StorageArchiveAdapter {
  private readonly storage: StorageArchiveAdapterOptions["storage"];
  private readonly rootCid: string | null;
  private readonly archiveRootName: string;

  // Cached directory IDs to minimize API roundtrips
  private archiveRootId: string | null = null;
  private categoryDirIds = new Map<ArchiveCategory, string>();
  private titleDirIds = new Map<string, string>();

  constructor(opts: StorageArchiveAdapterOptions) {
    this.storage = opts.storage;
    this.rootCid = opts.rootCid ?? null;
    this.archiveRootName = opts.archiveRootName || "Archive";
  }

  /**
   * Resolves or creates the Archive root folder (under rootCid).
   */
  async getOrCreateArchiveRoot(fallbackParentId?: string): Promise<string> {
    if (this.archiveRootId) {
      return this.archiveRootId;
    }

    const parentId = this.rootCid || fallbackParentId;
    if (!parentId) {
      throw new Error("ARCHIVE_ADAPTER_ERROR: Neither rootCid nor fallbackParentId was provided.");
    }

    const children = await this.storage.listChildDirectories(parentId);
    const existing = children.find(
      (c) => c.name.toLowerCase() === this.archiveRootName.toLowerCase(),
    );

    if (existing) {
      this.archiveRootId = existing.id;
      return existing.id;
    }

    const createdId = await this.storage.createDirectory({
      name: this.archiveRootName,
      parentId,
    });
    this.archiveRootId = createdId;
    return createdId;
  }

  /**
   * Resolves or creates a category directory under Archive (Movies / TV / Anime).
   */
  async getOrCreateCategoryFolder(category: ArchiveCategory, fallbackParentId?: string): Promise<string> {
    const cached = this.categoryDirIds.get(category);
    if (cached) {
      return cached;
    }

    const archiveRoot = await this.getOrCreateArchiveRoot(fallbackParentId);
    const children = await this.storage.listChildDirectories(archiveRoot);
    const existing = children.find((c) => c.name.toLowerCase() === category.toLowerCase());

    if (existing) {
      this.categoryDirIds.set(category, existing.id);
      return existing.id;
    }

    const createdId = await this.storage.createDirectory({
      name: category,
      parentId: archiveRoot,
    });
    this.categoryDirIds.set(category, createdId);
    return createdId;
  }

  /**
   * Resolves or creates the title-specific archive directory:
   * /Mediary Scout/Archive/<category>/<titleFolderName>/
   */
  async getOrCreateTitleArchiveFolder(
    category: ArchiveCategory,
    titleFolderName: string,
    fallbackParentId?: string,
  ): Promise<string> {
    const cacheKey = `${category}:${titleFolderName}`;
    const cached = this.titleDirIds.get(cacheKey);
    if (cached) {
      return cached;
    }

    const categoryId = await this.getOrCreateCategoryFolder(category, fallbackParentId);
    const children = await this.storage.listChildDirectories(categoryId);
    const existing = children.find(
      (c) => c.name.trim().toLowerCase() === titleFolderName.trim().toLowerCase(),
    );

    if (existing) {
      this.titleDirIds.set(cacheKey, existing.id);
      return existing.id;
    }

    const createdId = await this.storage.createDirectory({
      name: titleFolderName,
      parentId: categoryId,
    });
    this.titleDirIds.set(cacheKey, createdId);
    return createdId;
  }

  private async listExistingArchiveNames(directoryId: string): Promise<Set<string>> {
    const existingNames = new Set<string>();
    try {
      const existingDirs = await this.storage.listChildDirectories(directoryId);
      for (const d of existingDirs) {
        existingNames.add(d.name.toLowerCase());
      }
    } catch {
      // Best-effort check; continue if listing fails
    }

    if (typeof this.storage.listTree === "function") {
      try {
        const tree = await this.storage.listTree({ directoryId });
        for (const file of tree) {
          if (!file.path.includes("/")) {
            existingNames.add(file.path.trim().toLowerCase());
          }
        }
      } catch {
        // Best-effort check; continue if listing fails
      }
    } else if (typeof this.storage.listVideoFiles === "function") {
      try {
        const files = await this.storage.listVideoFiles(directoryId);
        for (const f of files) {
          existingNames.add(f.name.trim().toLowerCase());
        }
      } catch {
        // Best-effort check; continue if listing fails
      }
    }
    return existingNames;
  }

  private async renameForArchiveCollision(
    item: ArchiveItemInput,
    sourceDirectoryId: string,
    existingNames: Set<string>,
    timestamp: string,
  ): Promise<string> {
    let counter = 0;
    let newName = buildArchiveCollisionName(item.name, item.isFolder, timestamp, counter);
    while (existingNames.has(newName.toLowerCase())) {
      counter += 1;
      newName = buildArchiveCollisionName(item.name, item.isFolder, timestamp, counter);
    }

    try {
      if (item.isFolder === true && typeof this.storage.renameDirectory === "function") {
        await this.storage.renameDirectory({
          directoryId: sourceDirectoryId,
          fileId: item.id,
          newName,
        });
      } else {
        await this.storage.renameFile({
          directoryId: sourceDirectoryId,
          fileId: item.id,
          newName,
        });
      }
      return newName;
    } catch {
      // If rename fails, try moving anyway
      return item.name;
    }
  }

  /**
   * Safely moves redundant items (files or wrapper folders) to the target archive folder.
   * If collision occurs, renames before moving.
   */
  async archiveItems(input: {
    targetArchiveDirectoryId: string;
    items: ArchiveItemInput[];
    sourceDirectoryId?: string;
  }): Promise<{ archivedCount: number; archivedIds: string[] }> {
    if (input.items.length === 0) {
      return { archivedCount: 0, archivedIds: [] };
    }

    // Check existing child items (directories AND sibling files) in target to avoid name collision
    const existingNames = await this.listExistingArchiveNames(input.targetArchiveDirectoryId);
    const fileIdsToMove: string[] = [];
    const archivedIds: string[] = [];
    const timestamp = formatArchiveTimestamp();

    for (const item of input.items) {
      if (!item.id) continue;

      const hasCollision = existingNames.has(item.name.toLowerCase()) && input.sourceDirectoryId;
      const effectiveName = hasCollision
        ? await this.renameForArchiveCollision(item, input.sourceDirectoryId!, existingNames, timestamp)
        : item.name;

      existingNames.add(effectiveName.toLowerCase());
      fileIdsToMove.push(item.id);
    }

    if (fileIdsToMove.length > 0) {
      const moveResult = await this.storage.moveFiles({
        fileIds: fileIdsToMove,
        targetDirectoryId: input.targetArchiveDirectoryId,
      });
      archivedIds.push(...(moveResult.moved || []));
    }

    return {
      archivedCount: archivedIds.length,
      archivedIds,
    };
  }
}
