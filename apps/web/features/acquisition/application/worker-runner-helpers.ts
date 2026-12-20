import { createHash } from "node:crypto";
import { BoundedTtlMap } from "@media-track/shared";
import { DEFAULT_ACCOUNT_ID } from "@media-track/contracts";
import {
  FINISHED_RUN_RETENTION_MS,
  HaisouResourceProvider,
  ProwlarrResourceProvider,
  SearchProviderRegistry,
  allowedResourceTypesForKinds,
  getStorageBrand,
  isRegisteredStorageProvider,
  type PanSouAuth,
  type QueueClaimOptions,
  type ResourceType,
  type SearchBackend,
  type WorkflowRepository,
  type runScheduledType3Monitoring,
} from "@media-track/workflow";
import { makeBackendSelector } from "./search-backend-selector";
import {
  beijingDateTime,
  LAST_SWEEP_CLAIMS_SETTING_KEY,
  readSweepClaims,
} from "../../../lib/runtime/settings-readers";
import { buildPanSouProviderChain } from "../core/pansou-chain";
import { recordPanSouHealth } from "./pansou-health";

export const LAST_PATROL_SUMMARY_SETTING_KEY = "last_patrol_summary";
export const PATROL_MAX_MONITORED_SEASONS_SETTING_KEY = "patrol_max_monitored_seasons";

const RESOURCE_PROVIDER_CACHE_MAX_ENTRIES = 64;
const RESOURCE_PROVIDER_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const resourceProviderCache = new BoundedTtlMap<string, Promise<SearchProviderRegistry>>({
  maxEntries: RESOURCE_PROVIDER_CACHE_MAX_ENTRIES,
  ttlMs: RESOURCE_PROVIDER_CACHE_TTL_MS,
});

const QUEUE_CLAIMABLE_KINDS = new Set<string>([
  "type2_init",
  "type1_package_init",
  "movie_init",
  "type3_monitor",
  "replace_request",
  "manual_import",
  "owner_ingest",
  "staging_recovery",
]);

function matchesDriveFilter(
  connectedStorageId: string | null,
  claim: QueueClaimOptions | undefined,
): boolean {
  if (!claim) return true;
  const drive = connectedStorageId === "__unscoped__" ? null : connectedStorageId;
  if (drive === null) return claim.excludeUnbound !== true;
  return !(claim.excludeConnectedStorageIds ?? []).includes(drive);
}

export async function hasClaimableQueuedRun(
  repository: WorkflowRepository,
  claim: QueueClaimOptions | undefined,
): Promise<boolean> {
  const accounts = await repository.listAccounts();
  const accountIds = accounts.length > 0 ? accounts.map((a) => a.id) : [DEFAULT_ACCOUNT_ID];
  for (const accountId of accountIds) {
    const activeRuns = await repository.listActiveWorkflowRuns({
      accountId,
      connectedStorageId: null,
    });
    for (const run of activeRuns) {
      if (run.workflowRun.status !== "queued") continue;
      if (!QUEUE_CLAIMABLE_KINDS.has(run.workflowRun.kind)) continue;
      if (matchesDriveFilter(run.connectedStorageId, claim)) {
        return true;
      }
    }
  }
  return false;
}

export interface PatrolScopeSummary {
  includedCount: number;
  skippedCooldownCount: number;
  skippedBudgetCount: number;
  frozenDriveCount: number;
  overBudget: { limit: number; overBy: number; message: string } | null;
}

type PatrolOutcomes = Awaited<ReturnType<typeof runScheduledType3Monitoring>>;

function collectPatrolOutcomeStats(outcomes: PatrolOutcomes, topLevelError?: unknown) {
  const errors: Array<{ trackedSeasonId: string; message: string }> = [];
  let ran = 0;
  let failed = 0;
  let skippedActive = 0;
  let skippedUntracked = 0;
  for (const outcome of outcomes) {
    if (outcome.status === "ran") ran += 1;
    else if (outcome.status === "failed") {
      failed += 1;
      if (errors.length < 5) {
        errors.push({ trackedSeasonId: outcome.trackedSeasonId, message: outcome.errorMessage.slice(0, 240) });
      }
    } else if (outcome.status === "skipped_active") skippedActive += 1;
    else if (outcome.status === "skipped_untracked") skippedUntracked += 1;
  }
  if (topLevelError !== undefined && errors.length < 5) {
    const message = topLevelError instanceof Error ? topLevelError.message : String(topLevelError);
    errors.push({ trackedSeasonId: "__sweep__", message: message.slice(0, 240) });
  }
  return { counts: { ran, failed, skippedActive, skippedUntracked }, errors };
}

export function buildPatrolSummaryPayload(input: {
  startedAt: string;
  outcomes: PatrolOutcomes;
  scopeSummary: PatrolScopeSummary | null;
  topLevelError?: unknown;
}): string {
  const { counts, errors } = collectPatrolOutcomeStats(input.outcomes, input.topLevelError);
  const scope = input.scopeSummary;
  return JSON.stringify({
    startedAt: input.startedAt,
    completedAt: new Date().toISOString(),
    includedCount: scope ? scope.includedCount : input.outcomes.length,
    skippedCooldownCount: scope ? scope.skippedCooldownCount : 0,
    skippedBudgetCount: scope ? scope.skippedBudgetCount : 0,
    frozenDriveCount: scope ? scope.frozenDriveCount : 0,
    overBudget: scope ? scope.overBudget : null,
    outcomes: counts,
    errors,
  });
}

export async function persistPatrolSummarySetting(input: {
  repository: WorkflowRepository;
  startedAt: string;
  outcomes: PatrolOutcomes;
  scopeSummary: PatrolScopeSummary | null;
  topLevelError?: unknown;
}): Promise<void> {
  try {
    await input.repository.setSetting(
      LAST_PATROL_SUMMARY_SETTING_KEY,
      buildPatrolSummaryPayload(input),
    );
  } catch (summaryError) {
    console.error(
      `[patrol] failed to persist ${LAST_PATROL_SUMMARY_SETTING_KEY}: ${
        summaryError instanceof Error ? summaryError.message : String(summaryError)
      }`,
    );
  }
}

export async function runPatrolMaintenance(
  repository: WorkflowRepository,
  startedAt: string,
): Promise<void> {
  // Opportunistic history GC: drop finished runs (and children) older than 30d.
  try {
    const cutoff = new Date(Date.parse(startedAt) - FINISHED_RUN_RETENTION_MS).toISOString();
    const pruned = await repository.pruneFinishedWorkflowRuns(cutoff);
    if (pruned > 0) {
      console.log(`[patrol] pruned ${pruned} finished workflow run(s) older than 30d`);
    }
  } catch (error) {
    console.error(
      `[patrol] pruneFinishedWorkflowRuns failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // 机会性死链回收（任务单 S3.4，P8）：过期软链回收，永久链永不回收。
  try {
    const reaped = await repository.reapExpiredDeadLinks();
    if (reaped > 0) {
      console.log(`[patrol] reaped ${reaped} expired soft dead-link(s)`);
    }
    const stats = await repository.deadLinkStats();
    if (stats.softExpired > 0 || stats.permanent > 50) {
      console.log(
        `[patrol] dead-links: total=${stats.total} permanent=${stats.permanent} ` +
          `softActive=${stats.softActive} softExpired=${stats.softExpired}`,
      );
    }
  } catch (error) {
    console.error(
      `[patrol] dead-link reap failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export type SweepClaimDecision =
  | { skipped: "before_scheduled_time"; scheduledFor: string }
  | { skipped: "already_swept_today" }
  | { skipped: null; claimDate: string; priorClaims: string[]; claimedNow: string[] };

export async function claimDueSweepSlots(
  repository: WorkflowRepository,
  times: string[],
  force: boolean,
): Promise<SweepClaimDecision> {
  if (force) {
    return { skipped: null, claimDate: "", priorClaims: [], claimedNow: [] };
  }
  const { date, hhmm } = beijingDateTime();
  const priorClaims = await readSweepClaims(repository, date);
  const due = times.filter((slot) => hhmm >= slot && !priorClaims.includes(slot));
  if (due.length === 0) {
    const next = times.find((slot) => slot > hhmm);
    return next
      ? { skipped: "before_scheduled_time", scheduledFor: next }
      : { skipped: "already_swept_today" };
  }
  await repository.setSetting(
    LAST_SWEEP_CLAIMS_SETTING_KEY,
    JSON.stringify({ date, slots: [...new Set([...priorClaims, ...due])].sort() }),
  );
  return { skipped: null, claimDate: date, priorClaims, claimedNow: due };
}

export async function releaseSweepClaims(
  repository: WorkflowRepository,
  claimDate: string,
  priorClaims: string[],
  claimedNow: string[],
  bestEffort = false,
): Promise<void> {
  if (claimedNow.length === 0) return;
  try {
    await repository.setSetting(
      LAST_SWEEP_CLAIMS_SETTING_KEY,
      JSON.stringify({ date: claimDate, slots: priorClaims }),
    );
  } catch (error) {
    if (!bestEffort) throw error;
  }
}

export function resolveProviderSelection(
  provider: string,
  backends?: readonly SearchBackend[] | undefined,
): {
  allowedTypes: ResourceType[];
  wantsPanSou: boolean;
  wantsProwlarr: boolean;
  wantsHaisou: boolean;
  sortedBackends: string;
} {
  const kinds: readonly string[] = isRegisteredStorageProvider(provider)
    ? getStorageBrand(provider).resourceProviderKinds
    : ["pansou-115", "prowlarr"];
  const allowedTypes: ResourceType[] = allowedResourceTypesForKinds(kinds);
  const wants = makeBackendSelector(backends);
  return {
    allowedTypes,
    wantsPanSou: wants("pansou"),
    wantsProwlarr: kinds.includes("prowlarr") && wants("prowlarr"),
    wantsHaisou: wants("haisou"),
    sortedBackends: backends ? [...backends].sort().join(",") : "*",
  };
}

export function buildResourceProviderCacheKey(input: {
  accountId: string;
  provider: string;
  sortedBackends: string;
  allowedTypes: ResourceType[];
  resolvedPanSouBaseUrl: string;
  panSouAuth: PanSouAuth | undefined;
  prowlarr: { baseURL?: string | undefined; apiKey?: string | undefined } | undefined;
  haisouApiKey: string | undefined;
  searchMode?: "full" | "preview" | undefined;
}): string {
  const configHash = createHash("sha256")
    .update(
      JSON.stringify({
        allowedTypes: input.allowedTypes,
        resolvedPanSouBaseUrl: input.resolvedPanSouBaseUrl,
        panSouAuth: input.panSouAuth ?? null,
        prowlarrBaseUrl: input.prowlarr?.baseURL ?? null,
        prowlarrApiKey: input.prowlarr?.apiKey ?? null,
        haisouApiKey: input.haisouApiKey ?? null,
        searchMode: input.searchMode ?? "full",
      }),
    )
    .digest("hex")
    .slice(0, 24);
  return `${input.accountId}\u0000${input.provider}\u0000${input.sortedBackends}\u0000${configHash}`;
}

export function getOrBuildCachedResourceProvider(
  cacheKey: string,
  build: () => Promise<SearchProviderRegistry>,
): Promise<SearchProviderRegistry> {
  const existing = resourceProviderCache.get(cacheKey);
  if (existing) return existing;

  const buildPromise = build();
  resourceProviderCache.set(cacheKey, buildPromise);
  buildPromise.catch(() => {
    resourceProviderCache.delete(cacheKey);
  });
  return buildPromise;
}

export async function createSearchProviderRegistry(input: {
  extensionManager: NonNullable<ConstructorParameters<typeof SearchProviderRegistry>[0]>["extensionManager"];
  effectiveAccountId: string;
  allowedTypes: ResourceType[];
  wantsPanSou: boolean;
  resolvedPanSouBaseUrl: string;
  panSouAuth: PanSouAuth | undefined;
  prowlarr: { baseURL?: string | undefined; apiKey?: string | undefined } | undefined;
  haisouApiKey: string | undefined;
  searchMode?: "full" | "preview" | undefined;
}): Promise<SearchProviderRegistry> {
  const registry = new SearchProviderRegistry({
    strategy: "parallel",
    extensionManager: input.extensionManager,
  });

  if (input.wantsPanSou && input.panSouAuth !== undefined) {
    registry.registerProvider({
      id: "pansou",
      name: "pansou",
      provider: buildPanSouProviderChain({
        userBaseURL: input.resolvedPanSouBaseUrl,
        allowedTypes: input.allowedTypes,
        auth: input.panSouAuth,
        mode: input.searchMode ?? "full",
        onSourceHealth: (healthy) => {
          void recordPanSouHealth(healthy, input.effectiveAccountId);
        },
      }),
    });
  }

  if (input.prowlarr?.baseURL && input.prowlarr.apiKey) {
    registry.registerProvider({
      id: "prowlarr",
      name: "prowlarr",
      provider: new ProwlarrResourceProvider({
        baseURL: input.prowlarr.baseURL,
        apiKey: input.prowlarr.apiKey,
      }),
    });
  }

  if (input.haisouApiKey) {
    registry.registerProvider({
      id: "haisou",
      name: "haisou",
      provider: new HaisouResourceProvider({
        apiKey: input.haisouApiKey,
        allowedTypes: input.allowedTypes,
        ...(input.searchMode === "preview" ? { timeoutMs: 3_500 } : {}),
      }),
    });
  }

  await registry.syncExtensions();
  return registry;
}
