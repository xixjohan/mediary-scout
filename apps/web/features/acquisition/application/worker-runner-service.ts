import { createHash } from "node:crypto";
import { BoundedTtlMap } from "@media-track/shared";
import {
  DEFAULT_ACCOUNT_ID,
} from "@media-track/contracts";
import {
  type WorkflowRepository,
  type ResolveAccountWorkerContext,
  type QueueClaimOptions,
  type ResourceProvider,
  type StorageExecutor,
  type StagingJanitorDrive,
  type SeasonMetadataSync,
  type NotificationEvent,
  type StorageProvider,
  type MediaTitle,
  type VerifiedFile,
  CompositeResourceProvider,
  HaisouResourceProvider,
  PanSouResourceProvider,
  ProwlarrResourceProvider,
  SearchProviderRegistry,
  createProtectedPan115CookieStorageExecutorFromEnv,
  createBootstrapPan115CookieStorageExecutor,
  createExecutorForBrand,
  buildBootstrapExecutorForBrand,
  getStorageBrand,
  isRegisteredStorageProvider,
  allowedResourceTypesForKinds,
  type SearchBackend,
  type ResourceType,
  runQueuedManualImport,
  runQueuedOwnerIngest,
  runQueuedMovieAcquisition,
  runQueuedReplaceRequest,
  runQueuedStagingRecovery,
  runQueuedSeriesInitialization,
  runQueuedType3Monitoring,
  runQueuedType2Workflow,
  enqueueUrgentReplaceRequests,
  runScheduledType3Monitoring,
  sweepOrphanStagingDirs,
  sendPushNotifications,
  resolveDriveSourceLabels,
  scheduledDigestItems,
  isRunOrItsSeasonRecord,
  FINISHED_RUN_RETENTION_MS,
  FakeResourceProvider,
  FakeStorageExecutor,
  episodeCode,
  formatDailyDigestPushText,
  prepareTrackingTarget,
  createTmdbMetadataProvider,
  resolveEffectiveStrmBaseUrl,
  ensureStagingRootDirectory,
} from "@media-track/workflow";
import {
  buildResourceProviderCacheKey,
  claimDueSweepSlots,
  createSearchProviderRegistry,
  getOrBuildCachedResourceProvider,
  hasClaimableQueuedRun,
  LAST_PATROL_SUMMARY_SETTING_KEY,
  PATROL_MAX_MONITORED_SEASONS_SETTING_KEY,
  persistPatrolSummarySetting,
  releaseSweepClaims,
  resolveProviderSelection,
  runPatrolMaintenance,
  type PatrolScopeSummary,
} from "./worker-runner-helpers";
import {
  getCurrentAccountId,
  getWorkflowRepository,
  getMediaServerCoordinator,
  hydratePan115CookieFromDb,
  isPan115CookieHydrated,
  setPan115CookieHydrated,
  getExtensionManager,
} from "../../../composition/runtime-container";
import {
  getAccountStorageCredentials,
  resolveQueueStorage,
  frozenDriveMessage,
  STORAGE_PROBES,
  makeTokenPersister,
  makePan115OpenOAuthPersister,
  makePan115OpenOAuthRefreshCoordinator,
  defaultDriveIdOf,
  freezeConnectedStorage,
  testConnection,
  workerHasConfiguredDrive,
  getAccountDriveFileManager,
  customDirNamesFromEnv,
} from "../../storage-drives";
import {
  getAccountScopedSettings,
  UpdateInProgressError,
  isUpdateInProgress,
} from "../../settings-system/application/system-settings-service";
import { runStartupMigrations } from "../../settings-system/application/system-settings-service";
import { seedDemoWorkflowRepository } from "../../../lib/demo-workflow";
import type { ForeignWorkFinding, ForeignWorkReview } from "../../catalog/contracts/catalog-types";
import {
  ASSRT_TOKEN_SETTING_KEY,
  AUTO_UPDATE_ENABLED_SETTING_KEY,
  AUTO_UPDATE_FAIL_STREAK_SETTING_KEY,
  AUTO_UPDATE_TIME_SETTING_KEY,
  beijingDateTime,
  getAgentModel,
  getAssrtToken,
  getAutoUpdateTime,
  getDailySweepTimes,
  getHaisouApiKey,
  getPatrolConcurrency,
  getPreferredLanguage,
  getProwlarrConfig,
  getQualityPreference,
  getTmdbAccesses,
  isAutoUpdateEnabled,
  JEV_BASE_URL_SETTING_KEY,
  LAST_SWEEP_CLAIMS_SETTING_KEY,
  LAST_SWEEP_COMPLETED_AT_SETTING_KEY,
  LLM_API_KEY_SETTING_KEY,
  LLM_BASE_URL_SETTING_KEY,
  LLM_MODEL_ID_SETTING_KEY,
  MAX_DAILY_SWEEP_TIMES,
  MAX_PATROL_CONCURRENCY,
  PANSOU_BASE_URL_SETTING_KEY,
  PANSOU_HEALTH_SETTING_KEY,
  parseAutoUpdateFailStreak,
  PATROL_CONCURRENCY_SETTING_KEY,
  PREFERRED_LANGUAGE_SETTING_KEY,
  PROWLARR_API_KEY_SETTING_KEY,
  PROWLARR_BASE_URL_SETTING_KEY,
  QUALITY_PREFERENCE_SETTING_KEY,
  readSweepClaims,
  resolveAgentModelConfig,
  resolveJevJudge,
  resolveTitleResearchOptions,
  TMDB_API_KEY_SETTING_KEY,
} from "../../../lib/runtime/settings-readers";
import { isDemoMode } from "../../settings-system/core/demo-mode";
import { isAgentMemoryEnabled } from "../../../lib/agent-memory-server";
import { isUpdateHoldActive, whileInFlight } from "../../settings-system/core/update-hold";
import { resolveIsDesktop } from "../../../lib/desktop-flag";
import { isLiveSearch } from "../../../lib/search-provider";
import {
  DEFAULT_PANSOU_BASE_URL,
  normalizePanSouBaseUrl,
  buildPanSouProviderChain,
  resolveUserPanSouBaseUrl,
  getPanSouAuth,
} from "../core/pansou-chain";
import { recordPanSouHealth } from "./pansou-health";

export function defaultQuality(): string {
  return "4K";
}

export { LAST_PATROL_SUMMARY_SETTING_KEY, PATROL_MAX_MONITORED_SEASONS_SETTING_KEY };

let fakeResourceProvider: ResourceProvider | null = null;
let fakeStorageExecutor: StorageExecutor | null = null;
const mayStartRun = () => !isUpdateHoldActive(Date.now());

export async function recoverOrphanedRuns(): Promise<number> {
  return getWorkflowRepository().requeueRunningWorkflowRuns();
}

/**
 * §7 P0 startup migration (idempotent): move a pre-multi-account deployment's
 * single global 115 cookie into a `connected_storages` row owned by the implicit
 * default account, with CIDs from the env the worker used to read. Single-user
 * deployments see no behavior change — the worker resolves the same cookie, just
 * from the per-account connection record. Best-effort; logged, never throws.
 */
export { runStartupMigrations };

/**
 * §7 form B: resolve the per-account worker context for a CLAIMED run. The worker
 * drains a cross-account queue; for each run it calls this with the run's owner so
 * the acquisition transfers to THAT account's 115 (cookie + landing CIDs), not a
 * shared one. model/resourceProvider/language stay global (shared author LLM/
 * PanSou) for v1 — per-account LLM/Prowlarr is a later refinement.
 */
export function buildAccountContextResolver(): ResolveAccountWorkerContext {
  return async (accountId: string, connectedStorageId?: string | null) => {
    // Per-account settings (account_settings → global → env) drive the agent
    // model, resource providers, language and quality — so each user's
    // acquisition searches with THEIR config (operator's global/env is the
    // shared fallback when an account hasn't set its own). The 115 storage +
    // landing CIDs are resolved per (account, storage) so the run lands on the
    // specific drive it was queued onto.
    const scoped = getAccountScopedSettings(accountId);
    const creds = await getAccountStorageCredentials(accountId, connectedStorageId);
    const parents = await getWorkerStorageParents(accountId, connectedStorageId, creds);
    const driveProvider = creds?.provider ?? "pan115";
    const [
      { model, llmConfig, preferredLanguage, qualityPreference },
      assrtToken,
      titleResearch,
      jevJudge,
      agentMemory,
      storage,
      resourceProvider,
      effectiveBaseUrl,
    ] = await Promise.all([
      getAgentModel(scoped),
      getAssrtToken(scoped),
      resolveTitleResearchOptions(scoped),
      resolveJevJudge(scoped),
      isAgentMemoryEnabled(getWorkflowRepository(), accountId).catch((error: unknown) => {
        console.log(
          `[memory] agent_memory_enabled read failed (defaulting on): ${error instanceof Error ? error.message : String(error)}`,
        );
        return true;
      }),
      getWorkerStorageExecutor(accountId, connectedStorageId, creds),
      getWorkerResourceProvider(scoped, driveProvider, accountId),
      resolveEffectiveStrmBaseUrl(getWorkflowRepository()),
    ]);
    let stagingRootParentId: string | undefined;
    if (parents.root && process.env.MEDIA_TRACK_STORAGE_ADAPTER !== "fake") {
      const stagingCacheKey = `${connectedStorageId ?? accountId}:${parents.root}`;
      const cachedStagingRoot = stagingRootCache.get(stagingCacheKey);
      if (cachedStagingRoot) {
        stagingRootParentId = cachedStagingRoot;
      } else {
        try {
          stagingRootParentId = await ensureStagingRootDirectory(storage, parents.root);
          stagingRootCache.set(stagingCacheKey, stagingRootParentId);
        } catch (error) {
          console.warn(
            `[worker] failed to ensure .staging root under ${parents.root}:`,
            error instanceof Error ? error.message : String(error),
          );
        }
      }
    }
    return {
      storage,
      resourceProvider,
      storageProvider: driveProvider,
      model,
      // The worker uses this ONLY to pick the free-preset failure copy for THIS
      // account's acquisitions (isFreeLlmPreset) — multi-user accounts each get
      // their own Kilo/BYO verdict.
      llmConfig,
      ...(assrtToken === undefined ? {} : { assrtToken }),
      titleResearch,
      ...(jevJudge === undefined ? {} : { jevJudge }),
      agentMemory,
      ...(preferredLanguage === undefined ? {} : { preferredLanguage }),
      ...(qualityPreference === undefined ? {} : { qualityPreference }),
      storageParentDirectoryId: parents.tv,
      animeStorageParentDirectoryId: parents.anime,
      moviesParentDirectoryId: parents.movies,
      ...(stagingRootParentId ? { stagingRootParentId } : {}),
      baseUrl: effectiveBaseUrl,
      mediaServerCoordinator: getMediaServerCoordinator(),
    };
  };
}



const stagingRootCache = new BoundedTtlMap<string, string>({
  maxEntries: 64,
  ttlMs: 30 * 60 * 1000,
});

/** Claim and run the next queued run. The in-process worker passes `claim` (its drive
 *  filter and claim callback) so several runs can go at once, never two on one drive;
 *  without it the oldest claimable run is taken, as before. */
export async function runNextQueuedWorkflow(claim?: QueueClaimOptions) {
  // An update is about to replace this process: start nothing new. Queued runs stay
  // queued and run on the new version.
  if (isUpdateHoldActive(Date.now())) {
    return { status: "idle" as const };
  }
  // In flight for the updater's busy check, from here to the claim it guards.
  return whileInFlight(() => runNextQueuedWorkflowNow(claim));
}

async function enqueueUrgentReplacements(repository: WorkflowRepository): Promise<void> {
  try {
    await enqueueUrgentReplaceRequests({ repository });
  } catch (error) {
    console.error(`[user-message] urgent scan failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function finalizeQueuedRun(
  repository: WorkflowRepository,
  startedAt: string,
  result: { status: string; workflowRunId?: string },
  completeRequest: boolean,
): Promise<boolean> {
  if (result.status === "idle") return false;
  if (result.workflowRunId) {
    if (completeRequest) {
      await repository.completeMediaRequestsForRun(
        result.workflowRunId,
        result.status === "ran" ? "ready" : "failed",
      );
    }
    await pushNotificationsSince(repository, startedAt, { workflowRunId: result.workflowRunId });
  }
  return true;
}

async function runNextQueuedWorkflowNow(claim: QueueClaimOptions | undefined) {
  const repository = getWorkflowRepository();
  await enqueueUrgentReplacements(repository);
  if (!(await hasClaimableQueuedRun(repository, claim))) {
    return { status: "idle" as const };
  }
  const accountId = DEFAULT_ACCOUNT_ID;
  await hydratePan115CookieFromDb();
  const [
    { model, llmConfig, preferredLanguage, qualityPreference },
    baseCreds,
    resourceProvider,
  ] = await Promise.all([
    getAgentModel(getAccountScopedSettings(accountId)),
    getAccountStorageCredentials(accountId),
    getWorkerResourceProvider(getAccountScopedSettings(accountId), undefined, accountId),
  ]);
  const [storage, parents] = await Promise.all([
    getWorkerStorageExecutor(accountId, undefined, baseCreds),
    getWorkerStorageParents(accountId, undefined, baseCreds),
  ]);
  const resolveAccountContext = buildAccountContextResolver();
  const startedAt = new Date().toISOString();
  const onAuthErrorFreeze = (id: string, reason: string) => freezeConnectedStorage(id, reason);
  const baseOpts = {
    repository,
    resourceProvider,
    storage,
    model,
    llmConfig,
    ...(preferredLanguage === undefined ? {} : { preferredLanguage }),
    ...(qualityPreference === undefined ? {} : { qualityPreference }),
    resolveAccountContext,
    onAuthErrorFreeze,
    mayStartRun,
    ...(claim === undefined ? {} : { claim }),
  };

  const type2 = await runQueuedType2Workflow({
    ...baseOpts,
    storageParentDirectoryId: parents.tv,
    animeStorageParentDirectoryId: parents.anime,
  });
  if (await finalizeQueuedRun(repository, startedAt, type2, true)) return type2;

  const series = await runQueuedSeriesInitialization({
    ...baseOpts,
    storageParentDirectoryId: parents.tv,
    animeStorageParentDirectoryId: parents.anime,
  });
  if (await finalizeQueuedRun(repository, startedAt, series, true)) return series;

  const movie = await runQueuedMovieAcquisition({
    ...baseOpts,
    moviesParentDirectoryId: parents.movies,
  });
  if (await finalizeQueuedRun(repository, startedAt, movie, true)) return movie;

  const sync = syncOption();
  const manualSearch = await runQueuedType3Monitoring({
    ...baseOpts,
    storageParentDirectoryId: parents.tv,
    animeStorageParentDirectoryId: parents.anime,
    moviesParentDirectoryId: parents.movies,
    ...sync,
  });
  if (await finalizeQueuedRun(repository, startedAt, manualSearch, false)) return manualSearch;

  const replace = await runQueuedReplaceRequest({
    ...baseOpts,
    storageParentDirectoryId: parents.tv,
    animeStorageParentDirectoryId: parents.anime,
    moviesParentDirectoryId: parents.movies,
    ...sync,
  });
  if (await finalizeQueuedRun(repository, startedAt, replace, false)) return replace;

  const claimOption = claim === undefined ? {} : { claim };
  const manualImport = await runQueuedManualImport({
    repository,
    storage,
    categoryParentDirectoryId: parents.tv,
    storageParentDirectoryId: parents.tv,
    animeStorageParentDirectoryId: parents.anime,
    moviesParentDirectoryId: parents.movies,
    resolveAccountContext,
    onAuthErrorFreeze,
    ...claimOption,
  });
  if (manualImport.status !== "idle") return manualImport;

  const ownerIngest = await runQueuedOwnerIngest({
    repository,
    storage,
    resolveAccountContext,
    onAuthErrorFreeze,
    ...claimOption,
  });
  if (ownerIngest.status !== "idle") return ownerIngest;

  return runQueuedStagingRecovery(baseOpts);
}

/** The in-process worker's limit on queued runs going at once (same setting as the patrol). */
export async function getWorkerConcurrency(): Promise<number> {
  return getPatrolConcurrency(getWorkflowRepository());
}



async function pushNotificationsSince(
  targetRepository: WorkflowRepository,
  sinceIso: string,
  /** The sweep always sends its digest; a queue drain (a patrol-queued replace run)
   *  skips one that would only say nothing changed (see scheduledDigestItems).
   *  `workflowRunId`: push only that run's notifications (its own record or its
   *  per-season ones). A queued run passes its own id, since other runs going beside
   *  it write notifications in the same window and each pushes its own when it finishes. */
  opts: { sweep?: boolean; workflowRunId?: string } = {},
): Promise<void> {
  try {
    // Cross-account: the drain/sweep may have completed runs for several accounts.
    // Each notification is tagged with its owning account so it goes to THAT
    // user's channels (push config resolved per-account: account → global → env).
    // since is applied in the repository BEFORE the limit so a large sweep's
    // earliest notifications are not crowded out by newer already_current noise.
    // Cap is high enough for a full patrol of a large library; still bounded.
    const recent = (
      await targetRepository.listRecentNotificationsWithAccount({
        since: sinceIso,
        limit: 10_000,
      })
    ).filter(
      (entry) =>
        opts.workflowRunId === undefined || isRunOrItsSeasonRecord(entry.notification.workflowRunId, opts.workflowRunId),
    );
    if (recent.length === 0) {
      return;
    }

    type RecentEntry = { connectedStorageId: string | null; notification: NotificationEvent };
    const byAccount = new Map<string, RecentEntry[]>();
    for (const { accountId, connectedStorageId, notification } of recent) {
      const list = byAccount.get(accountId) ?? [];
      list.push({ connectedStorageId, notification });
      byAccount.set(accountId, list);
    }

    for (const [accountId, entries] of byAccount) {
      const settings = getAccountScopedSettings(accountId);
      // Source-drive tags: only when this account has ≥2 drives mounted (else the
      // map is empty and no message carries a source). Resolution is null/unknown
      // safe (legacy run or unbound drive → that entry is simply not tagged).
      const drives = await targetRepository.listConnectedStorages(accountId);
      const sourceLabels = resolveDriveSourceLabels(entries, drives);

      const notifications = entries.map((entry) => entry.notification);
      // A scheduled sweep touches many shows; collapse this account's into ONE
      // digest. User-triggered events stay per-resource — each its own message.
      const scheduled = scheduledDigestItems(notifications, { skipIfOnlyRoutine: opts.sweep !== true });
      const individual = notifications.filter((notification) => notification.trigger !== "scheduled");

      for (const notification of individual) {
        const sourceLabel = sourceLabels.get(notification.id);
        try {
          await sendPushNotifications({ repository: settings, notification, ...(sourceLabel ? { sourceLabel } : {}) });
        } catch (error) {
          console.error(
            `[media-track] push for ${notification.id} failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      if (scheduled.length > 0) {
        const digest: NotificationEvent = {
          id: `digest_${accountId}_${sinceIso}`,
          workflowRunId: scheduled[0]!.workflowRunId,
          kind: "daily_digest",
          title: "每日巡检",
          body: formatDailyDigestPushText(scheduled, { sourceLabelById: sourceLabels }),
          createdAt: new Date().toISOString(),
          trigger: "scheduled",
        };
        try {
          await sendPushNotifications({ repository: settings, notification: digest });
        } catch (error) {
          console.error(
            `[media-track] digest push failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
  } catch (error) {
    console.error(`[media-track] notification push batch failed: ${String(error)}`);
  }
}

/**
 * 把 media-identity 的解析失败翻译成用户可见的 `unsupported` 结果。
 *
 * 抽出来是因为「畸形 id」与「不是这个种类的 id」必须给不同文案，而这个判断在两个入口
 * （预定/获取）都要用。内联到两个函数里会把它们的复杂度各推高 2——ESLint 上限 15，
 * `queueCandidateSeries` 已经因此红过一次。
 */

type ScheduledType3Result = {
  outcomes: Awaited<ReturnType<typeof runScheduledType3Monitoring>>;
  skipped?: "already_swept_today" | "before_scheduled_time" | "update_in_progress";
  scheduledFor?: string;
};

export async function runScheduledType3(options?: { force?: boolean }): Promise<ScheduledType3Result> {
  // Checked before any slot is claimed, so a scheduled patrol skipped here still runs
  // on the new version once the update is done.
  if (isUpdateHoldActive(Date.now())) {
    return { skipped: "update_in_progress", outcomes: [] };
  }
  // In flight for the updater's busy check: reservations and staging cleanup must not
  // be cut by a swap. The manual 立即巡检 and cron routes come through here too.
  return whileInFlight(() => runScheduledType3Now(options));
}

async function runScheduledJanitorSafe(repository: WorkflowRepository): Promise<boolean> {
  try {
    const janitor = await sweepOrphanStagingDirs({
      repository,
      drives: await stagingJanitorDrives(),
      now: new Date().toISOString(),
      mayStartRun,
    });
    return janitor.held;
  } catch (error) {
    console.error(
      `[patrol] staging janitor failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}

async function resolveConfiguredMaxSeasons(repository: WorkflowRepository): Promise<string | undefined> {
  const fromDb = (await repository.getSetting(PATROL_MAX_MONITORED_SEASONS_SETTING_KEY))?.trim();
  return fromDb || process.env.MEDIA_TRACK_MAX_MONITORED_SEASONS?.trim() || undefined;
}

async function runScheduledType3Now(options?: { force?: boolean }): Promise<ScheduledType3Result> {
  const repository = getWorkflowRepository();
  const times = await getDailySweepTimes(repository);
  const claimDecision = await claimDueSweepSlots(repository, times, Boolean(options?.force));
  if (claimDecision.skipped !== null) {
    return claimDecision.skipped === "before_scheduled_time"
      ? { skipped: "before_scheduled_time", scheduledFor: claimDecision.scheduledFor, outcomes: [] }
      : { skipped: "already_swept_today", outcomes: [] };
  }
  const { claimDate, priorClaims, claimedNow } = claimDecision;
  const startedAt = new Date().toISOString();
  await runPatrolMaintenance(repository, startedAt);

  let heldBack = false;
  let scopeSummary: PatrolScopeSummary | null = null;
  const saveSummary = (
    outcomes: Awaited<ReturnType<typeof runScheduledType3Monitoring>>,
    topLevelError?: unknown,
  ) =>
    persistPatrolSummarySetting({ repository, startedAt, outcomes, scopeSummary, topLevelError });

  try {
    await hydratePan115CookieFromDb();
    const sync = tmdbSeasonMetadataSync();
    const accountId = await getCurrentAccountId();
    const scoped = getAccountScopedSettings(accountId);
    const { model, llmConfig, preferredLanguage, qualityPreference } = await getAgentModel(scoped);
    const parents = await getWorkerStorageParents(accountId);
    const configuredMaxRaw = await resolveConfiguredMaxSeasons(repository);
    const result = await runScheduledType3Monitoring({
      repository,
      resourceProvider: await getWorkerResourceProvider(scoped, undefined, accountId),
      storage: await getWorkerStorageExecutor(accountId),
      model,
      llmConfig,
      ...(preferredLanguage === undefined ? {} : { preferredLanguage }),
      ...(qualityPreference === undefined ? {} : { qualityPreference }),
      storageParentDirectoryId: parents.tv,
      animeStorageParentDirectoryId: parents.anime,
      moviesParentDirectoryId: parents.movies,
      staleActiveRunTimeoutMs: 30 * 60 * 1000,
      maxConcurrentRuns: await getPatrolConcurrency(repository),
      ...(configuredMaxRaw ? { configuredMaxMonitoredSeasons: configuredMaxRaw } : {}),
      patrolsPerDay: times.length,
      onScopeDecision: (summary) => {
        scopeSummary = summary;
      },
      resolveDriveId: defaultDriveIdOf,
      resolveAccountContext: buildAccountContextResolver(),
      onAuthErrorFreeze: (id, reason) => freezeConnectedStorage(id, reason),
      mayStartRun: () => {
        const allowed = mayStartRun();
        if (!allowed) heldBack = true;
        return allowed;
      },
      ...(sync ? { syncSeasonMetadata: sync } : {}),
    });

    const stopForUpdate = async (): Promise<ScheduledType3Result> => {
      await releaseSweepClaims(repository, claimDate, priorClaims, claimedNow);
      await saveSummary(result);
      await pushNotificationsSince(repository, startedAt, { sweep: true });
      return { skipped: "update_in_progress", outcomes: result };
    };

    if (heldBack) return await stopForUpdate();
    if (await runScheduledJanitorSafe(repository)) heldBack = true;
    if (heldBack || !mayStartRun()) return await stopForUpdate();

    await saveSummary(result);
    await repository.setSetting(LAST_SWEEP_COMPLETED_AT_SETTING_KEY, new Date().toISOString());
    await pushNotificationsSince(repository, startedAt, { sweep: true });
    return { outcomes: result };
  } catch (error) {
    await saveSummary([], error);
    await releaseSweepClaims(repository, claimDate, priorClaims, claimedNow, true);
    throw error;
  }
}

/**
 * The Type 3 sweep's TMDB re-sync (the GUI's `sync_all`): refresh each tracked
 * season's aired/total from TMDB so the sweep discovers episodes that aired
 * after tracking began. Returns undefined when TMDB isn't configured, leaving
 * the sweep on stored counts.
 */
function syncOption(): { syncSeasonMetadata?: SeasonMetadataSync } {
  const sync = tmdbSeasonMetadataSync();
  return sync ? { syncSeasonMetadata: sync } : {};
}

function tmdbSeasonMetadataSync(): SeasonMetadataSync | undefined {
  if (!isLiveSearch()) {
    return undefined;
  }
  return async ({ tmdbId, seasonNumber, accountId }) => {
    const target = await prepareTrackingTarget({
      tmdbId,
      mediaType: "tv",
      seasonNumber,
      qualityPreference: defaultQuality(),
      metadataProvider: createTmdbMetadataProvider(await getTmdbAccesses(getAccountScopedSettings(accountId))),
    });
    return {
      latestAiredEpisode: target.season.latestAiredEpisode,
      totalEpisodes: target.season.totalEpisodes,
    };
  };
}

/** One fresh executor per connected drive. Frozen drives are handed over with an
 *  empty executor — the janitor skips them before any call. A drive whose
 *  executor cannot be built is omitted; the rest of the patrol still runs. */
async function stagingJanitorDrives(): Promise<StagingJanitorDrive[]> {
  const repository = getWorkflowRepository();
  const drives: StagingJanitorDrive[] = [];
  for (const account of await repository.listAccounts()) {
    for (const storage of await repository.listConnectedStorages(account.id)) {
      if (storage.status !== "active") {
        drives.push({
          accountId: account.id,
          storageId: storage.id,
          status: storage.status,
          provider: storage.provider,
          tvCid: storage.tvCid,
          animeCid: storage.animeCid,
          executor: {},
        });
        continue;
      }
      try {
        drives.push({
          accountId: account.id,
          storageId: storage.id,
          status: storage.status,
          provider: storage.provider,
          tvCid: storage.tvCid,
          animeCid: storage.animeCid,
          libraryRootCid: storage.rootCid,
          executor: await getWorkerStorageExecutor(account.id, storage.id),
        });
      } catch (error) {
        console.error(
          `[patrol] staging janitor: executor for ${storage.id} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  return drives;
}

async function seedDemoIfEmpty(targetRepository: WorkflowRepository): Promise<void> {
  const tracked = await targetRepository.listTrackedSeasonStates();
  if (tracked.length > 0) {
    return;
  }
  await seedDemoWorkflowRepository(targetRepository);
}


export async function getWorkerResourceProvider(
  settings?: { getSetting(key: string): Promise<string | null> },
  provider: string = "pan115",
  accountId?: string,
  options?: { backends?: readonly SearchBackend[] | undefined; searchMode?: "full" | "preview" | undefined },
): Promise<ResourceProvider> {
  if (process.env.MEDIA_TRACK_WORKFLOW_ADAPTER === "pansou") {
    const effectiveAccountId = accountId ?? (await getCurrentAccountId());
    const effectiveSettings = settings ?? getAccountScopedSettings(effectiveAccountId);
    const { allowedTypes, wantsPanSou, wantsProwlarr, wantsHaisou, sortedBackends } =
      resolveProviderSelection(provider, options?.backends);

    const [resolvedPanSouBaseUrl, panSouAuth, prowlarr, haisouApiKey] = await Promise.all([
      wantsPanSou
        ? effectiveSettings.getSetting(PANSOU_BASE_URL_SETTING_KEY).then(resolveUserPanSouBaseUrl)
        : Promise.resolve(""),
      wantsPanSou ? getPanSouAuth(effectiveSettings) : Promise.resolve(undefined),
      wantsProwlarr ? getProwlarrConfig(effectiveSettings) : Promise.resolve(undefined),
      wantsHaisou ? getHaisouApiKey(effectiveSettings) : Promise.resolve(undefined),
    ]);

    const cacheKey = buildResourceProviderCacheKey({
      accountId: effectiveAccountId,
      provider,
      sortedBackends,
      allowedTypes,
      resolvedPanSouBaseUrl,
      panSouAuth,
      prowlarr,
      haisouApiKey,
      searchMode: options?.searchMode,
    });

    return getOrBuildCachedResourceProvider(cacheKey, () =>
      createSearchProviderRegistry({
        extensionManager: getExtensionManager(),
        effectiveAccountId,
        allowedTypes,
        wantsPanSou,
        resolvedPanSouBaseUrl,
        panSouAuth,
        prowlarr,
        haisouApiKey,
        searchMode: options?.searchMode,
      }),
    );
  }
  fakeResourceProvider ??= new FakeResourceProvider({
    keywordResults: {
      "翘楚 4K": [{ title: "翘楚 S01E01-S01E12 4K" }],
      "绝命毒师 4K": [{ title: "绝命毒师 S01E01-S01E07 4K" }],
    },
  });
  return fakeResourceProvider;
}

/** Opaque credential blob for token-auth brands (authKind "token"):
 *  光鸭 {accessToken,refreshToken,deviceId?}; 天翼 {sessionKey,accessToken,
 *  refreshToken,familySessionKey?}. Deliberately untyped here — each brand's
 *  client validates its own shape downstream. ⚠️ 天翼's durable identity lives at
 *  payload.meta.loginName, NOT in this blob: makeTokenPersister replaces the
 *  payload with blob+meta on every renewal, so a top-level loginName the client
 *  happens to include is transient and must not be relied on. */
type TokenCredential = Record<string, unknown>;

/** §7: the account's 115 credentials (cookie + category CIDs) from its
 *  connected_storages record. null when the account hasn't connected a 115 yet
 *  (then the worker falls back to the legacy env cookie / env CIDs). */
interface AccountStorageCredentials {
  id: string;
  /** The drive's brand — drives executor/probe/resource dispatch (tree model). */
  provider: string;
  status: "active" | "frozen";
  /** Cookie credential for cookie-auth brands (115/夸克). Empty for token-auth
   *  brands (光鸭/天翼), which carry their token blob in `credential` instead. */
  cookie: string;
  /** Token blob for token-auth brands (光鸭/天翼). null for cookie-auth brands. */
  credential: TokenCredential | null;
  rootCid: string | null;
  moviesCid: string | null;
  tvCid: string | null;
  animeCid: string | null;
}

/** Pull a drive's brand-appropriate credential out of its connected_storage
 *  payload. Cookie brands (115/夸克) store a cookie string; token brands (光鸭/
 *  天翼) store a token blob — routed by the registry's authKind (unregistered
 *  providers fall back to the cookie shape). Returns a presence flag the
 *  resolver uses the SAME way it used a non-empty cookie. */
function extractStorageCredential(
  provider: string,
  payload: unknown,
): { cookie: string; credential: TokenCredential | null } {
  const brand = isRegisteredStorageProvider(provider) ? getStorageBrand(provider) : null;
  if (brand?.authKind === "token") {
    // Token brands store an opaque credential blob. It counts as "connected" iff
    // every brand-required key (registry: requiredCredentialKeys) is a non-empty
    // string — 光鸭 needs accessToken+refreshToken (deviceId optional, rides along
    // in the blob); 天翼 needs the sessionKey/accessToken/refreshToken trio. Return
    // the raw blob as-is (the brand client trims/validates the rest downstream);
    // any required key missing → not-connected, exactly like an empty cookie.
    const blob = (payload ?? {}) as Record<string, unknown>;
    // A token brand with no requiredCredentialKeys is a REGISTRY MISCONFIG, not a
    // connected drive: `[].every(...)` is vacuously true, so without this guard any
    // payload (even {}) would silently pass. Require a non-empty key list.
    const requiredKeys = brand.requiredCredentialKeys ?? [];
    const ok =
      requiredKeys.length > 0 &&
      requiredKeys.every((key) => typeof blob[key] === "string" && (blob[key] as string).trim().length > 0);
    return ok ? { cookie: "", credential: blob } : { cookie: "", credential: null };
  }
  const cookie = (payload as { cookie?: string } | null)?.cookie?.trim() ?? "";
  return { cookie, credential: null };
}

/**
 * Provision a drive's media tree (Mediary Scout/{Movies,TV,Anime}) under the
 * account root and return the CIDs. Uses an UNRESTRICTED bootstrap executor — a
 * fresh drive has no write scope yet, and the scope is meant to come FROM these
 * dirs (the catch-22 that left 115 drives stuck "目录待建"). Bounded, idempotent
 * (find-or-create, no deletes). 115 root and 夸克 root are both "0"; 光鸭 root is
 * ""; 天翼 personal-cloud root is "-11".
 */
// Storage drive provisioning, probes and credential resolution re-exported from features/storage-drives
export {
  testConnection,
  STORAGE_PROBES,
  workerHasConfiguredDrive,
  getAccountDriveFileManager,
  customDirNamesFromEnv,
};

async function getWorkerStorageExecutor(
  accountId: string = DEFAULT_ACCOUNT_ID,
  connectedStorageId?: string | null,
  preloadedCreds?: AccountStorageCredentials | null,
): Promise<StorageExecutor> {
  const adapter = process.env.MEDIA_TRACK_STORAGE_ADAPTER;
  if (adapter === "fake") {
    fakeStorageExecutor ??= new FakeStorageExecutor({
      transferOutcomes: fakeTransferOutcomes(),
    });
    return fakeStorageExecutor;
  }
  const creds =
    preloadedCreds !== undefined
      ? preloadedCreds
      : await getAccountStorageCredentials(accountId, connectedStorageId);
  if (creds) {
    return createExecutorForConnectedStorage(accountId, creds);
  }
  if (adapter === "115") {
    // No drive bound yet → legacy env-cookie 115 path (fresh deploy bootstrap).
    return createProtectedPan115CookieStorageExecutorFromEnv({ env: process.env });
  }
  if (adapter !== undefined && adapter !== "fake" && adapter !== "115") {
    throw new Error(`MEDIA_TRACK_STORAGE_ADAPTER_UNSUPPORTED: ${adapter}`);
  }
  fakeStorageExecutor ??= new FakeStorageExecutor({
    transferOutcomes: fakeTransferOutcomes(),
  });
  return fakeStorageExecutor;
}

function createExecutorForConnectedStorage(
  accountId: string,
  creds: AccountStorageCredentials,
): StorageExecutor {
  // Scope writes to this drive's own provisioned dirs, never the global env CIDs.
  const scopeCids = [creds.rootCid, creds.moviesCid, creds.tvCid, creds.animeCid].filter(
    (cid): cid is string => Boolean(cid),
  );
  if (creds.provider === "pan115") {
    return createExecutorForBrand({
      provider: creds.provider,
      cookie: creds.cookie,
      credential: creds.credential ?? {},
      scopeCids,
      scopeSource: "connected-storage",
      env: process.env,
      onOpenCredentialsPersist: makePan115OpenOAuthPersister(accountId, creds.id),
      coordinateOpenTokenRefresh: makePan115OpenOAuthRefreshCoordinator(accountId, creds.id),
    });
  }
  if (isRegisteredStorageProvider(creds.provider) && getStorageBrand(creds.provider).authKind === "token") {
    return createExecutorForBrand({
      provider: creds.provider,
      credential: creds.credential ?? {},
      scopeCids,
      scopeSource: "connected-storage",
      env: process.env,
      onCredentialRefresh: makeTokenPersister(accountId, creds.id, creds.provider),
    });
  }
  return createExecutorForBrand({
    provider: creds.provider,
    cookie: creds.cookie,
    scopeCids,
    scopeSource: "connected-storage",
    env: process.env,
  });
}

/**
 * The landing parent CIDs for a run's account. Sourced from the account's
 * connected_storage (set at connect-time directory provision); falls back to the
 * env CIDs when the account has no connected drive or the adapter is fake.
 */
async function getWorkerStorageParents(
  accountId: string = DEFAULT_ACCOUNT_ID,
  connectedStorageId?: string | null,
  preloadedCreds?: AccountStorageCredentials | null,
): Promise<{
  root: string;
  tv: string;
  anime: string;
  movies: string;
}> {
  const creds =
    process.env.MEDIA_TRACK_STORAGE_ADAPTER !== "fake"
      ? preloadedCreds !== undefined
        ? preloadedCreds
        : await getAccountStorageCredentials(accountId, connectedStorageId)
      : null;
  return {
    root: creds?.rootCid ?? "",
    tv: creds?.tvCid || storageParentDirectoryId(),
    anime: creds?.animeCid || creds?.tvCid || animeParentDirectoryId(),
    movies: creds?.moviesCid || moviesParentDirectoryId(),
  };
}

/** Acquire-time LLM pre-check (issue #52)，随出厂免费预设收窄：对**生效配置**
 *  （resolveAgentModelConfig：DB → env → FREE_LLM_PRESET 回落）跑 llmConfigError。
 *  零配置 → 回落补齐 baseURL/modelId → 校验通过 → 返 null 不拦（开箱即用语义
 *  保留，#52 原先拦的「完全没配」场景已不存在）；半截配置（DB 或 env 的
 *  baseURL/modelId 一空一非空——saveLlmConfigAction 允许存这种行）→ 回落不
 *  触发（回落只认两键全空）→ 返回可行动文案，点击获取时友好拦截。不拦的话
 *  run 会入队，单用户（默认账号）路径的 getAgentModel 在 claim 之前抛
 *  llmConfigError，异常传出 drain（background-worker 只 console.error）→ run
 *  永久 queued、无失败卡、无通知 —— ghost run。fake/demo adapter 不需要 LLM
 *  → 恒 null（永不拦 demo/fake）。签名与 actions.ts 的调用点保持不变。 */

function fakeTransferOutcomes() {
  const outcomes: Record<string, { status: "succeeded"; providerMessage: string; files: VerifiedFile[] }> = {};
  for (let snapshotNumber = 1; snapshotNumber <= 20; snapshotNumber += 1) {
    const candidateId = `snapshot_${snapshotNumber}_candidate_1`;
    outcomes[candidateId] = {
      status: "succeeded",
      providerMessage: "fake transfer completed",
      files: episodeCodes(1, 24).map((code) => fakeVerifiedFile(candidateId, code)),
    };
  }
  return outcomes;
}

function fakeVerifiedFile(candidateId: string, code: string): VerifiedFile {
  return {
    id: `${candidateId}_${code}`,
    storageDirectoryId: "assigned_by_fake_storage",
    name: `Demo.${code}.mkv`,
    sizeBytes: 1_000_000_000,
    episodeCode: code,
    providerFileId: `provider_${candidateId}_${code}`,
  };
}

function episodeCodes(seasonNumber: number, count: number): string[] {
  return Array.from({ length: count }, (_, index) => episodeCode(seasonNumber, index + 1));
}

export function storageDirectoryIdForCandidate(_candidateId: string): string {
  // Empty means "let the Type 2 workflow create the canonical
  // `Title (Year)/Season N` directory under the configured parent".
  return "";
}

function storageParentDirectoryId(): string {
  return (
    process.env.MEDIA_TRACK_TV_PARENT_CID ??
    process.env.MEDIA_TRACK_115_TEST_ROOT_CID ??
    "fake_library_root"
  );
}

/**
 * Separate 115 landing parent for anime. Falls back to the TV parent when
 * MEDIA_TRACK_ANIME_PARENT_CID is unset, so anime simply co-locates with TV
 * until a dedicated Anime directory is configured.
 */
function animeParentDirectoryId(): string {
  return process.env.MEDIA_TRACK_ANIME_PARENT_CID ?? storageParentDirectoryId();
}

export type { ForeignWorkFinding, ForeignWorkReview };

function moviesParentDirectoryId(): string {
  return (
    process.env.MEDIA_TRACK_MOVIES_PARENT_CID ??
    process.env.MEDIA_TRACK_115_TEST_ROOT_CID ??
    "fake_movies_root"
  );
}

export {
  getWorkerStorageExecutor,
  getWorkerStorageParents,
};
