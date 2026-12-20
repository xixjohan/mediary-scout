import type { LanguageModel } from "ai";
import type { TitleResearchOptions } from "../acquisition-v2/title-research.js";
import type { MediaType, WorkflowStatus } from "../domain/domain.js";
import type { ResourceProvider, StorageExecutor } from "../domain/ports.js";
import type { MediaServerCoordinator } from "../mediaserver/coordinator.js";
import type { JevJudge } from "../providers/jev-judge.js";

/**
 * Pick the landing parent directory for a title. Anime lands under its own parent
 * (when configured) so the 动漫 library shelf is a physically separate tree,
 * never intermixed with TV shows; everything else uses the default parent.
 */
let warnedMissingAnimeParent = false;
export function storageParentForTitle(
  title: { type: MediaType },
  storageParentDirectoryId: string | undefined,
  animeStorageParentDirectoryId: string | undefined,
): string | undefined {
  if (title.type === "anime") {
    if (animeStorageParentDirectoryId !== undefined) return animeStorageParentDirectoryId;
    if (!warnedMissingAnimeParent && storageParentDirectoryId !== undefined) {
      warnedMissingAnimeParent = true;
      console.warn(
        "[worker] animeStorageParentDirectoryId 未配置，动漫目录临时回退至 TV 目录；请在设置中指定独立动漫目录以避免分类混放",
      );
    }
  }
  return storageParentDirectoryId;
}

/**
 * The V2 directory lifecycle must verify-or-create the library category parent
 * (Movies/TV/Anime); a missing parent is a misconfiguration, not a silent
 * account-root fallback (fail loud — see acquisition-hard-details).
 */
export function requireCategoryParent(parent: string | undefined): string {
  if (parent === undefined || parent === "") {
    throw new Error(
      "MEDIA_TRACK_CATEGORY_PARENT_REQUIRED: a library category parent (Movies/TV/Anime) is required for directory verify-or-create",
    );
  }
  return parent;
}

/**
 * Shared base dependencies resolved by worker runs and replace-request runs.
 */
export interface BaseWorkerDeps {
  storage: StorageExecutor;
  resourceProvider: ResourceProvider;
  model: LanguageModel;
  llmConfig?: { baseURL?: string; modelId?: string };
  preferredLanguage?: string;
  qualityPreference?: "high" | "medium";
  storageProvider?: string;
  assrtToken?: string;
  jevJudge?: JevJudge;
  agentMemory?: boolean;
  titleResearch?: TitleResearchOptions;
  storageParentDirectoryId?: string;
  animeStorageParentDirectoryId?: string;
  moviesParentDirectoryId?: string;
  stagingRootParentId?: string;
  baseUrl?: string;
  mediaServerCoordinator?: MediaServerCoordinator;
}

function mergeDirectoryDeps(ctx: AccountWorkerContext, base: BaseWorkerDeps) {
  return {
    storageParentDirectoryId:
      ctx.storageParentDirectoryId ?? base.storageParentDirectoryId,
    animeStorageParentDirectoryId:
      ctx.animeStorageParentDirectoryId ?? base.animeStorageParentDirectoryId,
    moviesParentDirectoryId:
      ctx.moviesParentDirectoryId ?? base.moviesParentDirectoryId,
    stagingRootParentId: ctx.stagingRootParentId ?? base.stagingRootParentId,
    baseUrl: ctx.baseUrl ?? base.baseUrl,
    mediaServerCoordinator: ctx.mediaServerCoordinator ?? base.mediaServerCoordinator,
  };
}

/**
 * Merge the per-account worker context (resolved from the run's owner) over the
 * globally-passed deps. Per-account fields (storage + landing CIDs) win;
 * everything else falls through to the base. No resolver → base unchanged.
 */
export async function resolveWorkerDeps(
  resolve: ResolveAccountWorkerContext | undefined,
  accountId: string,
  connectedStorageId: string | null,
  base: BaseWorkerDeps,
): Promise<{
  storage: StorageExecutor;
  resourceProvider: ResourceProvider;
  model: LanguageModel;
  llmConfig: { baseURL?: string; modelId?: string } | undefined;
  preferredLanguage: string | undefined;
  qualityPreference: "high" | "medium" | undefined;
  storageProvider: string | undefined;
  assrtToken: string | undefined;
  jevJudge: JevJudge | undefined;
  agentMemory: boolean | undefined;
  titleResearch: TitleResearchOptions | undefined;
  storageParentDirectoryId: string | undefined;
  animeStorageParentDirectoryId: string | undefined;
  moviesParentDirectoryId: string | undefined;
  stagingRootParentId: string | undefined;
  baseUrl: string | undefined;
  mediaServerCoordinator: MediaServerCoordinator | undefined;
}> {
  const ctx = resolve ? await resolve(accountId, connectedStorageId) : {};
  return {
    storage: ctx.storage ?? base.storage,
    resourceProvider: ctx.resourceProvider ?? base.resourceProvider,
    model: ctx.model ?? base.model,
    llmConfig: ctx.model !== undefined ? ctx.llmConfig : base.llmConfig,
    preferredLanguage: ctx.preferredLanguage ?? base.preferredLanguage,
    qualityPreference: ctx.qualityPreference ?? base.qualityPreference,
    storageProvider: ctx.storageProvider ?? base.storageProvider,
    assrtToken: ctx.assrtToken ?? base.assrtToken,
    jevJudge: resolve ? ctx.jevJudge : base.jevJudge,
    agentMemory: ctx.agentMemory ?? base.agentMemory,
    titleResearch: resolve ? ctx.titleResearch : base.titleResearch,
    ...mergeDirectoryDeps(ctx, base),
  };
}

/**
 * Refresh a tracked season's aired/total counts from TMDB. Returning null (or
 * throwing) leaves the season on its stored counts — the sweep still runs, it
 * just won't discover episodes aired since tracking began.
 */
export type SeasonMetadataSync = (input: {
  tmdbId: number;
  seasonNumber: number;
  accountId: string;
}) => Promise<{ latestAiredEpisode: number; totalEpisodes: number } | null>;

/** Asked right before a run is claimed or reserved as running. False = start nothing now. */
export type MayStartRun = () => boolean;

export interface AccountWorkerContext extends Partial<BaseWorkerDeps> {}

export type ResolveAccountWorkerContext = (
  accountId: string,
  connectedStorageId?: string | null,
) => Promise<AccountWorkerContext>;

export type QueuedType2WorkerResult =
  | {
      status: "idle";
    }
  | {
      status: "ran";
      workflowRunId: string;
      workflowStatus: WorkflowStatus;
    }
  | {
      status: "failed";
      workflowRunId: string;
      errorMessage: string;
    };
