/**
 * Shared directory listing and recursive walk helpers for StorageExecutor implementations.
 *
 * Security invariant for derived-scope executors (123/天翼/光鸭/115):
 * `isWithinWriteScope(parentDirId)` is ALWAYS evaluated BEFORE `listItems(parentDirId)`.
 * Listing an out-of-scope directory never widens write scope (read != write).
 */

export interface ScopedChildDirectoryOptions<TItem> {
  directoryId: string;
  listItems: (dirId: string) => Promise<TItem[]>;
  isDirectory: (item: TItem) => boolean;
  idOf: (item: TItem) => string | undefined;
  nameOf: (item: TItem) => string;
  isWithinWriteScope?: (dirId: string) => boolean;
  registerDerivedScopeId?: (childId: string) => void;
}

export interface WalkScopedSubdirectoriesOptions<TItem>
  extends Omit<ScopedChildDirectoryOptions<TItem>, "directoryId"> {
  rootDirectoryId: string;
  maxDepth?: number | undefined;
}

export async function listScopedChildDirectories<TItem>(
  options: ScopedChildDirectoryOptions<TItem>,
): Promise<Array<{ id: string; name: string }>> {
  const {
    directoryId,
    listItems,
    isDirectory,
    idOf,
    nameOf,
    isWithinWriteScope,
    registerDerivedScopeId,
  } = options;
  const parentInScope = isWithinWriteScope ? isWithinWriteScope(directoryId) : false;
  const items = await listItems(directoryId);
  const dirs: Array<{ id: string; name: string }> = [];
  for (const item of items) {
    if (!isDirectory(item)) {
      continue;
    }
    const id = idOf(item);
    if (!id) {
      continue;
    }
    if (parentInScope && registerDerivedScopeId) {
      registerDerivedScopeId(id);
    }
    dirs.push({ id, name: nameOf(item) });
  }
  return dirs;
}

export async function walkScopedSubdirectories<TItem>(
  options: WalkScopedSubdirectoriesOptions<TItem>,
): Promise<Array<{ id: string; path: string }>> {
  const {
    rootDirectoryId,
    maxDepth = 6,
    listItems,
    isDirectory,
    idOf,
    nameOf,
    isWithinWriteScope,
    registerDerivedScopeId,
  } = options;
  const results: Array<{ id: string; path: string }> = [];
  const walk = async (dirId: string, prefix: string, depth: number): Promise<void> => {
    if (depth > maxDepth) {
      return;
    }
    const parentInScope = isWithinWriteScope ? isWithinWriteScope(dirId) : false;
    const items = await listItems(dirId);
    for (const item of items) {
      if (!isDirectory(item)) {
        continue;
      }
      const childId = idOf(item);
      if (!childId) {
        continue;
      }
      if (parentInScope && registerDerivedScopeId) {
        registerDerivedScopeId(childId);
      }
      const path = `${prefix}${nameOf(item)}`;
      results.push({ id: childId, path });
      await walk(childId, `${path}/`, depth + 1);
    }
  };
  await walk(rootDirectoryId, "", 1);
  return results;
}
