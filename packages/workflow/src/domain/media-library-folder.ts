import { mapWithConcurrency } from "@media-track/shared";
import type { StorageExecutor } from "./ports.js";
import { sanitizeFileSegment } from "./movie-file-name.js";

function normalizeFolderYear(year: number | string | null | undefined): string | null {
  if (year === null || year === undefined || year === 0) {
    return null;
  }
  const text = String(year).trim();
  if (!text || text === "0" || text === "—") {
    return null;
  }
  return text;
}

/** Canonical cloud folder name for a title root under Movies/TV/Anime. */
export function mediaLibraryFolderName(input: {
  title: string;
  year: number | string | null | undefined;
  tmdbId: number;
}): string {
  const title = sanitizeFileSegment(input.title);
  const year = normalizeFolderYear(input.year);
  return year ? `${title} (${year}) {tmdb-${input.tmdbId}}` : `${title} {tmdb-${input.tmdbId}}`;
}

/** The `{tmdb-N}` suffix of a new-style folder, or null for a legacy name. */
export function tmdbIdFromMediaLibraryFolderName(name: string): number | null {
  const match = /\{tmdb-(\d+)\}$/.exec(name.trim());
  if (!match?.[1]) return null;
  const tmdbId = Number(match[1]);
  return Number.isSafeInteger(tmdbId) ? tmdbId : null;
}

/** Pre-tmdb-suffix name. Kept so existing pan folders are reused, not duplicated. */
export function legacyMediaLibraryFolderName(input: {
  title: string;
  year: number | string | null | undefined;
}): string {
  const title = sanitizeFileSegment(input.title);
  const year = normalizeFolderYear(input.year);
  return year ? `${title} (${year})` : title;
}

export interface CrossCategoryDirectoryMatch {
  directoryId: string;
  folderName: string;
  parentId: string;
  /** True when the matched folder lives under a sibling category (not the preferred primary). */
  isCategoryMismatch: boolean;
  /** Every matching folder found across all scanned category parents (for conflict/twin detection). */
  allMatches: Array<{ directoryId: string; folderName: string; parentId: string }>;
}

function buildLibraryFolderCandidates(input: {
  title: string;
  year: number | string | null | undefined;
  tmdbId: number;
}): { preferred: string; fallbackCandidates: string[] } {
  const sanitizedTitle = sanitizeFileSegment(input.title);
  const year = normalizeFolderYear(input.year);
  const preferred = mediaLibraryFolderName({
    title: input.title,
    year: input.year,
    tmdbId: input.tmdbId,
  });
  const legacy = legacyMediaLibraryFolderName({ title: input.title, year: input.year });
  const fallbackCandidates = year
    ? [preferred, legacy]
    : [preferred, legacy, `${sanitizedTitle} (—) {tmdb-${input.tmdbId}}`, `${sanitizedTitle} (—)`];
  return { preferred, fallbackCandidates };
}

/**
 * Scan the preferred category parent plus any sibling category parents (e.g. TV ↔ Anime)
 * for an existing folder matching `{tmdb-N}` or legacy exact folder names.
 */
export async function findMediaLibraryDirectoryAcrossCategories(input: {
  executor: Pick<StorageExecutor, "listChildDirectories">;
  parentId: string;
  alternateParentIds?: readonly string[];
  title: string;
  year: number | string | null | undefined;
  tmdbId: number;
}): Promise<CrossCategoryDirectoryMatch | null> {
  const uniqueParents = Array.from(
    new Set([input.parentId, ...(input.alternateParentIds ?? [])].filter((id) => Boolean(id))),
  );
  const { fallbackCandidates } = buildLibraryFolderCandidates(input);
  const matchesByParent = await mapWithConcurrency(
    uniqueParents,
    Math.min(3, Math.max(1, uniqueParents.length)),
    async (parentId) => {
      let children: Array<{ id: string; name: string }>;
      try {
        children = await input.executor.listChildDirectories(parentId);
      } catch (error) {
        console.warn(`[media-library-folder] listChildDirectories failed for parent ${parentId}`, error);
        return null;
      }
      const tmdbHit = children.find((child) => tmdbIdFromMediaLibraryFolderName(child.name) === input.tmdbId);
      if (tmdbHit) {
        return { directoryId: tmdbHit.id, folderName: tmdbHit.name, parentId };
      }
      for (const candidate of fallbackCandidates) {
        const legacyHit = children.find((child) => child.name === candidate);
        if (legacyHit) {
          return { directoryId: legacyHit.id, folderName: legacyHit.name, parentId };
        }
      }
      return null;
    },
  );
  const allMatches = matchesByParent.filter(
    (m): m is { directoryId: string; folderName: string; parentId: string } => m !== null,
  );

  if (allMatches.length === 0) return null;
  const primaryHit = allMatches.find((m) => m.parentId === input.parentId) ?? allMatches[0]!;
  return {
    directoryId: primaryHit.directoryId,
    folderName: primaryHit.folderName,
    parentId: primaryHit.parentId,
    isCategoryMismatch: primaryHit.parentId !== input.parentId,
    allMatches,
  };
}

/**
 * Find-or-create the title root under a category parent.
 * Prefer the new `{tmdb-N}` name; if only a legacy folder (`Title (Year)`, `Title`,
 * or older `Title (—) {tmdb-N}` / `Title (—)`), or an existing match under a sibling
 * category (e.g. TV ↔ Anime), reuse it without duplicating.
 */
export async function ensureMediaLibraryDirectory(input: {
  executor: Pick<StorageExecutor, "createDirectory" | "listChildDirectories">;
  parentId: string;
  alternateParentIds?: readonly string[];
  title: string;
  year: number | string | null | undefined;
  tmdbId: number;
}): Promise<string> {
  const { preferred, fallbackCandidates } = buildLibraryFolderCandidates(input);
  const children = await input.executor.listChildDirectories(input.parentId);
  for (const candidate of fallbackCandidates) {
    const hit = children.find((child) => child.name === candidate);
    if (hit) return hit.id;
  }
  const tmdbHit = children.find((child) => tmdbIdFromMediaLibraryFolderName(child.name) === input.tmdbId);
  if (tmdbHit) return tmdbHit.id;

  if (input.alternateParentIds && input.alternateParentIds.length > 0) {
    const crossHit = await findMediaLibraryDirectoryAcrossCategories({
      executor: input.executor,
      parentId: input.parentId,
      alternateParentIds: input.alternateParentIds,
      title: input.title,
      year: input.year,
      tmdbId: input.tmdbId,
    });
    if (crossHit) return crossHit.directoryId;
  }

  return input.executor.createDirectory({ name: preferred, parentId: input.parentId });
}
