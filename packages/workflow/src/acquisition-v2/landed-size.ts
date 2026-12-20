import { mapWithConcurrency } from "@media-track/shared";
import type { StorageExecutor } from "../domain/ports.js";

export interface LandedSize {
  fileCount: number;
  totalBytes: number;
}

/**
 * Best-effort sum of the landed video files across the given storage dirs, so a
 * notification can show the TRUE per-episode size (总字节 / 文件数) instead of a
 * claimed quality tag.
 *
 * Returns undefined on ANY read failure — most importantly the per-run 115 call
 * budget being exhausted on a heavy run (`Pan115RiskControlError`): the
 * size is a notification nicety read AFTER the acquisition already succeeded, so
 * it must never throw and fail an otherwise-good run. Also undefined when no
 * videos are found (omit the line rather than report 0 bytes).
 */
export async function readLandedSize(
  executor: Pick<StorageExecutor, "listVideoFiles">,
  directoryIds: string[],
): Promise<LandedSize | undefined> {
  try {
    const validIds = directoryIds.filter(Boolean);
    const perDir = await mapWithConcurrency(
      validIds,
      Math.min(3, Math.max(1, validIds.length)),
      (directoryId) => executor.listVideoFiles(directoryId),
    );
    let fileCount = 0;
    let totalBytes = 0;
    for (const files of perDir) {
      for (const file of files) {
        fileCount += 1;
        totalBytes += file.sizeBytes;
      }
    }
    return fileCount > 0 ? { fileCount, totalBytes } : undefined;
  } catch {
    // Expected: optional landed-size inspection cannot fail acquisition outcome.
    return undefined;
  }
}
