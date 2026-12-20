import { NextResponse } from "next/server";
import { mapWithConcurrency } from "@media-track/shared";
import {
  buildOrganizeRun,
  executeOrganizePlan,
  organizeDriftCopy,
  organizePlanCopy,
  planOrganizeMoves,
  isVideoFile,
  MediaOrganizer,
  StorageArchiveAdapter,
  ensureMediaLibraryDirectory,
  adoptExistingTvSeason,
  applySeasonFileRenames,
  cleanupExtraDirectories,
  episodeCodeFromFileName,
  planMovieDirectoryMaintenance,
  planTvDirectoryMaintenance,
  type OrganizePlan,
  type TrackedSeasonState,
  type ExistingEpisodeItem,
  type TrackedSeason,
} from "@media-track/workflow";
import { getWorkflowRepository } from "../../../../lib/workflow-runtime";
import { seriesTargetFor } from "../../../../lib/series-target";
import { buildCleanupSuffix, dedupeAndCleanupShow, scanUnrecognizedSummary } from "./organize-cleanup";
import { buildTvOrganizeResponse } from "./organize-tv-response";
import {
  adoptOrganizedMovieIfPresent,
  findTvStagingDirectories,
  memoizeListChildDirectories,
  persistReconciledMovieDirectory,
  resolveCanonicalMovieDirectory,
  resolveCanonicalTvDirectory,
} from "./organize-directory-helpers";

export {
  findTvStagingDirectories,
  persistReconciledMovieDirectory,
  resolveCanonicalMovieDirectory,
  resolveCanonicalTvDirectory,
};

export const NO_STORE = { "Cache-Control": "no-store" } as const;

export function reviewPayload(plan: Extract<OrganizePlan, { kind: "manual_review" }>) {
  return {
    copy: organizePlanCopy(plan),
    review: {
      placeable: plan.moves.map((move) => ({
        fileId: move.fileId,
        fileName: move.fileName,
        episodeCode: move.episodeCode,
        seasonNumber: move.seasonNumber,
      })),
      unresolved: plan.unresolved.map((entry) => ({
        fileId: entry.fileId,
        fileName: entry.fileName,
        reason: entry.reason,
        ...(entry.suggestedSeasonNumber === undefined
          ? {}
          : { suggestedSeasonNumber: entry.suggestedSeasonNumber }),
        ...(entry.suggestedEpisodeCode === undefined
          ? {}
          : { suggestedEpisodeCode: entry.suggestedEpisodeCode }),
      })),
    },
  };
}

function collectSeasonExistingEpisodes(
  videoFiles: Array<{ id: string; name: string; sizeBytes?: number }>,
  seasonNum: number,
): ExistingEpisodeItem[] {
  const existingEpisodes: ExistingEpisodeItem[] = [];
  for (const v of videoFiles) {
    const code = episodeCodeFromFileName(v.name, seasonNum);
    if (!code) continue;
    const epMatch = /[Ss](\d{1,2})[Ee](\d{1,4})/i.exec(code);
    if (epMatch && Number(epMatch[1]) === seasonNum) {
      existingEpisodes.push({
        episodeCode: code,
        seasonNumber: seasonNum,
        episodeNumber: Number(epMatch[2]),
        fileId: v.id,
        fileName: v.name,
        sizeBytes: v.sizeBytes ?? 0,
      });
    }
  }
  return existingEpisodes;
}

function resolveSeasonEpisodeCounts(
  targetSeason?: { totalEpisodes: number; latestAiredEpisode: number },
  matchedState?: TrackedSeasonState,
  existingCount = 0,
): { totalEpisodes: number; latestAired: number } {
  const fallback = Math.max(existingCount, 1);
  const total = targetSeason?.totalEpisodes ?? matchedState?.season.totalEpisodes ?? fallback;
  const aired = targetSeason?.latestAiredEpisode ?? matchedState?.season.latestAiredEpisode ?? total;
  return { totalEpisodes: total, latestAired: aired };
}

async function reconcileSingleTvSeason(input: {
  storage: any;
  repo: any;
  accountId: string;
  connectedStorageId?: string | null | undefined;
  title: TrackedSeasonState["title"];
  seasonDir: { id: string; name: string };
  matchedState?: TrackedSeasonState | undefined;
  targetSeason?: { seasonNumber: number; totalEpisodes: number; latestAiredEpisode: number } | undefined;
}): Promise<number> {
  const match = /^Season\s+(\d+)$/i.exec(input.seasonDir.name);
  if (!match?.[1]) return 0;
  const seasonNum = Number(match[1]);

  let videoFiles: Array<{ id: string; name: string; sizeBytes?: number }> = [];
  try {
    videoFiles = await input.storage.listVideoFiles(input.seasonDir.id);
  } catch (err) {
    console.warn(`[organize] listVideoFiles failed for season dir ${input.seasonDir.id}:`, err);
  }

  const existingEpisodes = collectSeasonExistingEpisodes(videoFiles, seasonNum);
  const { totalEpisodes, latestAired } = resolveSeasonEpisodeCounts(
    input.targetSeason,
    input.matchedState,
    existingEpisodes.length,
  );

  const seasonId = input.matchedState?.season.id ?? `${input.title.id}_s${seasonNum}`;
  const targetCoverage = latestAired > 0 ? latestAired : totalEpisodes;
  const isFull = existingEpisodes.length >= targetCoverage && targetCoverage > 0;

  const seasonObj: TrackedSeason = {
    id: seasonId,
    mediaTitleId: input.title.id,
    seasonNumber: seasonNum,
    status: isFull ? "completed" : "active",
    qualityPreference: input.matchedState?.season.qualityPreference ?? "1080p",
    storageDirectoryId: input.seasonDir.id,
    totalEpisodes,
    latestAiredEpisode: latestAired,
    latestAiredSource: "metadata",
  };

  await adoptExistingTvSeason({
    title: input.title as any,
    season: seasonObj,
    repository: input.repo,
    accountId: input.accountId,
    connectedStorageId: input.connectedStorageId ?? null,
    directoryId: input.seasonDir.id,
    existingEpisodes,
    isFull,
  });

  return existingEpisodes.length;
}

export async function reconcileTvSeasonDirectories(input: {
  storage: any;
  accountId: string;
  connectedStorageId?: string | null;
  title: TrackedSeasonState["title"];
  showDirectoryId: string;
  currentSeasonNumber?: number | undefined;
}): Promise<{ totalReconciledSeasons: number; totalReconciledEpisodes: number }> {
  let totalReconciledSeasons = 0;
  let totalReconciledEpisodes = 0;
  try {
    const repo = getWorkflowRepository();
    const states = await repo.listTrackedSeasonStates({
      accountId: input.accountId,
      connectedStorageId: input.connectedStorageId ?? null,
    });
    let showChildren: Array<{ id: string; name: string }> = [];
    try {
      showChildren = await input.storage.listChildDirectories(input.showDirectoryId);
    } catch (error) {
      console.warn("[organize] listChildDirectories failed; falling back to currentSeasonNumber", error);
    }
    let seasonDirs = showChildren.filter((d: { name: string }) => /^Season\s+\d+$/i.test(d.name));

    if (seasonDirs.length === 0 && input.currentSeasonNumber !== undefined) {
      seasonDirs = [{ id: input.showDirectoryId, name: `Season ${input.currentSeasonNumber}` }];
    }

    let targetSeasons: Array<{ seasonNumber: number; totalEpisodes: number; latestAiredEpisode: number }> = [];
    try {
      const target = await seriesTargetFor(input.title.tmdbId);
      if (target?.seasons) {
        targetSeasons = target.seasons;
      }
    } catch (error) {
      console.warn("[organize] seriesTargetFor failed; continuing without TMDB season targets", error);
    }

    for (const seasonDir of seasonDirs) {
      const match = /^Season\s+(\d+)$/i.exec(seasonDir.name);
      if (!match?.[1]) continue;
      const seasonNum = Number(match[1]);
      const matchedState = states.find(
        (s) => s.title.tmdbId === input.title.tmdbId && s.season?.seasonNumber === seasonNum,
      );
      const targetSeason = targetSeasons.find((s) => s.seasonNumber === seasonNum);

      const count = await reconcileSingleTvSeason({
        storage: input.storage,
        repo,
        accountId: input.accountId,
        connectedStorageId: input.connectedStorageId,
        title: input.title,
        seasonDir,
        matchedState,
        targetSeason,
      });
      totalReconciledEpisodes += count;
      totalReconciledSeasons++;
    }
  } catch (err) {
    console.warn("[organize] Reconcile tv seasons failed:", err);
  }
  return { totalReconciledSeasons, totalReconciledEpisodes };
}

export async function handleTvDeterministicExecution(input: {
  storage: any;
  plan: Extract<OrganizePlan, { kind: "deterministic" }>;
  run: ReturnType<typeof buildOrganizeRun>;
}): Promise<NextResponse> {
  const { storage, plan, run } = input;
  const recordedEvents = [...run.workflowRun.auditEvents];
  const execution = await executeOrganizePlan({
    storage,
    plan,
    persist: async (event) => {
      recordedEvents.push(event);
      await getWorkflowRepository().saveWorkflowRunSnapshot({
        ...run,
        workflowRun: {
          ...run.workflowRun,
          auditEvents: [...recordedEvents],
        },
        keepCurrentEpisodes: true,
      });
    },
  });

  if (execution.status !== "organized") {
    const failureCopy =
      execution.status === "drift"
        ? organizeDriftCopy(execution.drift)
        : execution.status === "failed"
          ? execution.error
          : organizePlanCopy(plan);
    await getWorkflowRepository().saveWorkflowRunSnapshot({
      ...run,
      workflowRun: {
        ...run.workflowRun,
        status: "failed",
        auditEvents: [...recordedEvents],
      },
      keepCurrentEpisodes: true,
    });
    return NextResponse.json(
      {
        status: execution.status,
        copy: failureCopy,
      },
      { status: 409, headers: NO_STORE },
    );
  }

  await getWorkflowRepository().saveWorkflowRunSnapshot({
    ...run,
    workflowRun: {
      ...run.workflowRun,
      auditEvents: [...recordedEvents],
    },
    keepCurrentEpisodes: true,
  });
  return NextResponse.json(
    {
      status: "organized",
      copy: organizePlanCopy(plan),
      moves: plan.moves.map((move) => ({
        fileId: move.fileId,
        fileName: move.fileName,
        episodeCode: move.episodeCode,
        seasonNumber: move.seasonNumber,
      })),
    },
    { status: 200, headers: NO_STORE },
  );
}

export async function handleMovieOrganize(input: {
  storage: any;
  title: TrackedSeasonState["title"];
  sourceDirectoryId: string;
  connectedStorageId?: string | null;
  moviesParentDirectoryId?: string | undefined;
  season?: TrackedSeasonState["season"] | undefined;
  accountId: string;
  dryRun?: boolean | undefined;
}): Promise<NextResponse> {
  const targetMovieDirectoryId = await resolveCanonicalMovieDirectory(
    input.storage,
    input.moviesParentDirectoryId,
    input.title,
    input.sourceDirectoryId,
  );

  if (input.dryRun) {
    const plan = await planMovieDirectoryMaintenance({
      storage: input.storage,
      movieDirectoryId: targetMovieDirectoryId,
      title: input.title.title,
      year: input.title.year,
    });
    const copy = plan.hasActions
      ? `预览完成：待重命名 ${plan.renames.length} 个、待归档 ${plan.archives.length} 个、待清理空/垃圾目录 ${plan.cleanups.length} 个。`
      : "当前电影目录已整齐，无需额外操作。";
    return NextResponse.json({ status: "preview", copy, plan }, { status: 200, headers: NO_STORE });
  }

  const archiveAdapter = new StorageArchiveAdapter({
    storage: input.storage,
    rootCid: input.moviesParentDirectoryId ?? input.connectedStorageId ?? null,
  });
  const organizer = new MediaOrganizer({
    storage: input.storage,
    archiveAdapter,
  });

  const result = await organizer.organizeMovieDirectory({
    movieDirectoryId: targetMovieDirectoryId,
    title: input.title.title,
    year: input.title.year,
    tmdbId: input.title.tmdbId,
    fallbackCategoryParentId: input.moviesParentDirectoryId ?? targetMovieDirectoryId,
  });

  if (result.status === "no_media") {
    return NextResponse.json(
      {
        status: "manual_review",
        copy: "目录中未找到可整理的电影视频文件。",
        review: { placeable: [], unresolved: [] },
      },
      { status: 200, headers: NO_STORE },
    );
  }

  if (targetMovieDirectoryId !== input.sourceDirectoryId && input.season) {
    await persistReconciledMovieDirectory({
      accountId: input.accountId,
      connectedStorageId: input.connectedStorageId,
      title: input.title,
      season: input.season,
      targetMovieDirectoryId,
    });
  }

  const effectiveMovieFileName = result.primaryMovie
    ? (result.renamedTo ?? result.primaryMovie.name)
    : undefined;

  await adoptOrganizedMovieIfPresent({
    title: input.title,
    accountId: input.accountId,
    connectedStorageId: input.connectedStorageId,
    directoryId: targetMovieDirectoryId,
    primaryMovie: result.primaryMovie,
    effectiveMovieFileName,
  });

  const moves =
    result.primaryMovie && effectiveMovieFileName
      ? [
          {
            fileId: result.primaryMovie.id,
            fileName: effectiveMovieFileName,
            ...(result.renamedTo
              ? { fromFileName: result.primaryMovie.name, toFileName: result.renamedTo }
              : {}),
            episodeCode: "MOVIE",
            seasonNumber: 1,
          },
        ]
      : [];

  return NextResponse.json(
    {
      status: "organized",
      copy: `电影已整理就绪（最优正片：${effectiveMovieFileName ?? "已放置"}），已自动归档 ${result.archivedCount} 个多余版本。`,
      moves,
    },
    { status: 200, headers: NO_STORE },
  );
}

function formatTvPreviewCopy(plan: Awaited<ReturnType<typeof planTvDirectoryMaintenance>>): string {
  const parts: string[] = [];
  if (plan.cleanups.length > 0) parts.push(`待清理多余目录 ${plan.cleanups.length} 个`);
  if (plan.stagingWithVideos.length > 0) parts.push(`待整理 staging 目录 ${plan.stagingWithVideos.length} 个`);
  if (plan.renames.length > 0) parts.push(`待规范重命名 ${plan.renames.length} 个文件`);
  if (plan.archives.length > 0) parts.push(`待归档重复版本 ${plan.archives.length} 个`);
  if (plan.categoryMismatch) {
    parts.push(
      plan.categoryMismatch.duplicateCount > 1
        ? `检测到 TV/Anime 双目录重复`
        : `当前位于 ${plan.categoryMismatch.currentCategory}/（期望 ${plan.categoryMismatch.expectedCategory}/）`,
    );
  }
  return parts.length > 0 ? `预览完成：${parts.join("、")}。` : "当前目录已整齐，无需额外操作。";
}

async function organizeNonEmptyStagingDirs(input: {
  storage: any;
  organizer: MediaOrganizer;
  stagingDirs: Array<{ id: string; name: string }>;
  showDirectoryId: string;
  title: TrackedSeasonState["title"];
  fallbackCategoryParentId: string;
}): Promise<{ placedEpisodes: string[]; archivedCount: number; organizedCount: number }> {
  const placedEpisodes: string[] = [];
  let archivedCount = 0;
  let organizedCount = 0;
  const probed = await mapWithConcurrency(input.stagingDirs, 4, async (st) => {
    const stTree = await input.storage.listTree({ directoryId: st.id }).catch(() => null);
    const hasVideo = !stTree || stTree.some((f: { path: string }) => isVideoFile(f.path));
    return { st, hasVideo };
  });
  for (const { st, hasVideo } of probed) {
    if (!hasVideo) {
      continue;
    }
    organizedCount += 1;
    const res = await input.organizer.organizeStagingDirectory({
      stagingDirectoryId: st.id,
      showDirectoryId: input.showDirectoryId,
      title: input.title.title,
      type: input.title.type === "anime" ? "anime" : "tv",
      year: input.title.year,
      tmdbId: input.title.tmdbId,
      fallbackCategoryParentId: input.fallbackCategoryParentId,
    });
    if (res.status === "organized") {
      placedEpisodes.push(...res.placedEpisodes);
      archivedCount += res.archivedCount;
    }
  }
  return { placedEpisodes, archivedCount, organizedCount };
}

export async function handleTvOrganize(input: {
  storage: any;
  title: TrackedSeasonState["title"];
  sourceDirectoryId: string;
  connectedStorageId?: string | null;
  tvParentDirectoryId?: string | undefined;
  siblingCategoryParentId?: string | undefined;
  season?: TrackedSeasonState["season"] | undefined;
  accountId: string;
  currentSeasonNumber?: number | undefined;
  dryRun?: boolean | undefined;
}): Promise<NextResponse> {
  const storage = memoizeListChildDirectories(input.storage);
  let showDirectoryId = input.sourceDirectoryId;

  let childDirsOfSource: Array<{ id: string; name: string }> = [];
  try {
    childDirsOfSource = await storage.listChildDirectories(input.sourceDirectoryId);
  } catch (err) {
    console.warn("[organize] listChildDirectories for source failed:", err);
  }

  const hasStagingOrSeason = childDirsOfSource.some(
    (d) => d.name.toLowerCase().startsWith("staging-") || /^Season\s+\d+$/i.test(d.name),
  );

  if (!hasStagingOrSeason) {
    showDirectoryId = await resolveCanonicalTvDirectory(
      storage,
      input.tvParentDirectoryId,
      input.title,
      input.sourceDirectoryId,
    );
  }

  if (input.dryRun) {
    const plan = await planTvDirectoryMaintenance({
      storage,
      showDirectoryId,
      title: input.title.title,
      type: input.title.type === "anime" ? "anime" : "tv",
      year: input.title.year,
      tmdbId: input.title.tmdbId,
      expectedCategoryParentId: input.tvParentDirectoryId,
      siblingCategoryParentId: input.siblingCategoryParentId,
    });
    return NextResponse.json(
      { status: "preview", copy: formatTvPreviewCopy(plan), plan },
      { status: 200, headers: NO_STORE },
    );
  }

  const archiveAdapter = new StorageArchiveAdapter({
    storage,
    rootCid: input.tvParentDirectoryId ?? input.connectedStorageId ?? null,
  });
  const organizer = new MediaOrganizer({
    storage,
    archiveAdapter,
  });

  const stagingDirs = await findTvStagingDirectories(storage, showDirectoryId, input.sourceDirectoryId);
  const stagingResult = await organizeNonEmptyStagingDirs({
    storage,
    organizer,
    stagingDirs,
    showDirectoryId,
    title: input.title,
    fallbackCategoryParentId: input.tvParentDirectoryId ?? showDirectoryId,
  });
  const allPlaced = stagingResult.placedEpisodes;
  let totalArchived = stagingResult.archivedCount;
  const organizedStagingCount = stagingResult.organizedCount;

  // 季目录内的重复版本统一归档 + 批量清理残留 staging/空包装壳目录
  const cleanupResult = await dedupeAndCleanupShow({
    organizer,
    storage,
    title: input.title,
    showDirectoryId,
    fallbackCategoryParentId: input.tvParentDirectoryId ?? showDirectoryId,
  });
  totalArchived += cleanupResult.archived;

  // 对已落盘 Season 目录执行规范化批量重命名（复用已缓存 listTree）
  const batchRename = await applySeasonFileRenames({
    storage,
    showDirectoryId,
    title: input.title.title,
  });

  // 仅当本次真正整理过非空 staging 时才收尾再扫一次
  const finalCleanup = organizedStagingCount > 0
    ? await cleanupExtraDirectories({ storage, parentDirectoryId: showDirectoryId })
    : { removed: [] as string[], remaining: [] as string[] };

  // 缺扩展名的正片整理器认不出（如 `...AAC-ColorTV`），如实告知并支持一键补后缀。
  const unrecognized = await scanUnrecognizedSummary({ storage, showDirectoryId });

  const reconciled = await reconcileTvSeasonDirectories({
    storage,
    accountId: input.accountId,
    connectedStorageId: input.connectedStorageId ?? null,
    title: input.title,
    showDirectoryId,
    currentSeasonNumber: input.currentSeasonNumber,
  });

  const mediaLabel = input.title.type === "anime" ? "动漫" : "剧集";

  const cleanupSuffix =
    buildCleanupSuffix(
      cleanupResult.archived,
      cleanupResult.removed + finalCleanup.removed.length,
      batchRename.renamed.length,
    ) + unrecognized.suffix;

  return buildTvOrganizeResponse({
    mediaLabel,
    title: input.title.title,
    cleanupSuffix,
    unrecognizedCount: unrecognized.count,
    placedEpisodes: allPlaced,
    totalArchived,
    reconciled,
    currentSeasonNumber: input.currentSeasonNumber,
  });
}

export async function handleLegacyTvOrganize(input: {
  storage: any;
  title: TrackedSeasonState["title"];
  season: TrackedSeasonState["season"];
  sourceDirectoryId: string;
  accountId: string;
  connectedStorageId?: string | null;
}): Promise<NextResponse> {
  const { storage, title, season, sourceDirectoryId, accountId, connectedStorageId } = input;
  const files = await storage.listVideoFiles(sourceDirectoryId);

  const targetSeasons = season === undefined ? [] : [season.seasonNumber];
  const plan: OrganizePlan =
    targetSeasons.length === 0
      ? { kind: "manual_review", moves: [], unresolved: [] }
      : planOrganizeMoves({
          files: files.map((file: any) => ({ fileId: file.id, fileName: file.name })),
          targetSeasons,
          resolveTargetDirectory: () => sourceDirectoryId,
        });

  const run = buildOrganizeRun({
    title: title as unknown as Parameters<typeof buildOrganizeRun>[0]["title"],
    season: season as unknown as Parameters<typeof buildOrganizeRun>[0]["season"],
    sourceDirectoryId,
    plan,
    accountId,
    connectedStorageId: connectedStorageId ?? null,
    now: new Date().toISOString(),
  });

  if (plan.kind !== "deterministic") {
    await getWorkflowRepository().saveWorkflowRunSnapshot({ ...run, keepCurrentEpisodes: true });
    return NextResponse.json(
      { status: "manual_review", ...reviewPayload(plan) },
      { status: 200, headers: NO_STORE },
    );
  }

  return handleTvDeterministicExecution({ storage, plan, run });
}
