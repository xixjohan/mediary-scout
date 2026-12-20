// 直连具体模块，不走 barrel：index.ts 会导出本文件，从 barrel 导入会成环
// （dependency-cruiser 的 no-circular 会拦下）。
import { claimNextQueuedRun } from "../persistence/repository.js";
import type { QueueClaimOptions, WorkflowRepository } from "../persistence/repository.js";
import type { PersistedWorkflowRunSnapshot } from "../persistence/repository.js";
import { ensureMediaLibraryDirectory } from "../domain/media-library-folder.js";
import { triggerPostIngestSyncIfSucceeded } from "../strm/pinpoint-ingest-sync.js";
import { MANUAL_IMPORT_KIND } from "./manual-import-command.js";
import { MANUAL_IMPORT_TTL_MS, resolveManualImportCandidate } from "./manual-import-resolver.js";
import type { MediaType, ResourceCandidate, TransferAttempt } from "../domain/domain.js";
import type { StorageExecutor } from "../domain/ports.js";
import { isBrandStorageAuthError } from "../storage/storage-auth-error.js";
import type { AccountWorkerContext, ResolveAccountWorkerContext } from "./worker.js";
import type { MediaServerCoordinator } from "../mediaserver/coordinator.js";

/**
 * The worker half of manual import (batch 3, ①).
 *
 * The HTTP route queues the run; this is what actually transfers. It exists because a
 * `manual_import` run left `queued` is not merely useless — `queued` counts as an active
 * status, and the run was reserved with `blockIfTitleHasActiveRun`, so an unclaimed one
 * blocks its title's other work indefinitely. The repository's own crash-recovery notes
 * exactly that trap for kinds with no claimer.
 *
 * Three things this deliberately re-does rather than trusts:
 *
 *  1. **Membership and TTL, again.** The route validated them; the run then sat in
 *     SQLite. Time passes, the snapshot's window closes. A transfer started on a
 *     candidate whose share link has expired fails on the drive, in the middle of a
 *     write — the one place a failure is expensive to explain. Re-check first.
 *
 *  2. **The payload, from the DB.** The candidate's share link never crossed HTTP
 *     (plan §3.3); it was persisted with the run and is read back here.
 *
 *  3. **The target directory, from the canonical structure.** `Title (Year) {tmdb-N}`
 *     under the TV parent, then `Season NN` — the same helpers the acquisition uses, so
 *     a manually imported season lands beside (not beside-and-duplicated-from) an
 *     automatically acquired one. A movie goes straight into the title dir.
 */

export interface ManualImportWorkerResult {
  status: "idle" | "succeeded" | "failed" | "rejected";
  workflowRunId?: string;
  reason?: string;
  error?: string;
}

export function resolveManualImportCategoryParent(input: {
  titleType: MediaType;
  ctx: AccountWorkerContext;
  fallbackCategoryParentDirectoryId: string;
  storageParentDirectoryId?: string | undefined;
  animeStorageParentDirectoryId?: string | undefined;
  moviesParentDirectoryId?: string | undefined;
}): string {
  const tvParent = input.ctx.storageParentDirectoryId ?? input.storageParentDirectoryId ?? input.fallbackCategoryParentDirectoryId;
  const animeParent = input.ctx.animeStorageParentDirectoryId ?? input.animeStorageParentDirectoryId ?? tvParent;
  const moviesParent = input.ctx.moviesParentDirectoryId ?? input.moviesParentDirectoryId ?? input.fallbackCategoryParentDirectoryId;
  if (input.titleType === "movie") return moviesParent;
  if (input.titleType === "anime") return animeParent;
  return tvParent;
}

async function notifyFreezeIfBrandAuthError(input: {
  connectedStorageId: string | null | undefined;
  error: unknown;
  onAuthErrorFreeze?: ((storageId: string, reason: string) => Promise<void>) | undefined;
}): Promise<void> {
  const { connectedStorageId, error, onAuthErrorFreeze } = input;
  if (!onAuthErrorFreeze || !connectedStorageId || !isBrandStorageAuthError(error)) {
    return;
  }
  const reason = error instanceof Error ? error.message : String(error);
  try {
    await onAuthErrorFreeze(connectedStorageId, reason);
  } catch (freezeError) {
    console.error(`[media-track] manual-import onAuthErrorFreeze failed for ${connectedStorageId}: ${String(freezeError)}`);
  }
}

/**
 * Pure finite-state transition guard for a claimed workflow run:
 * only a run in `running` state may transition to a terminal `succeeded` or `failed` state.
 */
export function transitionClaimedRunStatus(
  run: PersistedWorkflowRunSnapshot["workflowRun"],
  nextStatus: "succeeded" | "failed",
  finishedAt: string,
): PersistedWorkflowRunSnapshot["workflowRun"] {
  if (run.status !== "running") {
    throw new Error(
      `Illegal workflow run state transition: cannot transition run ${run.id} from '${run.status}' to '${nextStatus}'`,
    );
  }
  return {
    ...run,
    status: nextStatus,
    finishedAt,
  };
}

export async function runQueuedManualImport(input: {
  repository: WorkflowRepository;
  /** The default account's executor; overridden per run when a resolver is given. */
  storage: StorageExecutor;
  /** Legacy fallback TV/movie category parent on the drive. */
  categoryParentDirectoryId: string;
  /** Optional explicit category parents for the default account. */
  storageParentDirectoryId?: string;
  animeStorageParentDirectoryId?: string;
  moviesParentDirectoryId?: string;
  now?: () => string;
  ttlMs?: number;
  /**
   * §7 form B: the claimed run's account credentials. Manual import writes to a
   * drive, so it may not run on the default account's storage when the run belongs
   * to someone else — bob's import must land in bob's 115.
   */
  resolveAccountContext?: ResolveAccountWorkerContext;
  onAuthErrorFreeze?: (storageId: string, reason: string) => Promise<void>;
  claim?: QueueClaimOptions;
}): Promise<ManualImportWorkerResult> {
  const now = input.now ?? (() => new Date().toISOString());
  const claimed = await claimNextQueuedRun(input.repository, MANUAL_IMPORT_KIND, now(), input.claim);
  if (claimed === null) {
    return { status: "idle" };
  }
  // Per-account drive + category parents. Resolved after the claim (claim-first)
  // INSIDE a try/catch so a throw during credential/context resolution never strands
  // the run in `running`.
  let ctx: AccountWorkerContext;
  try {
    ctx =
      input.resolveAccountContext === undefined
        ? {}
        : await input.resolveAccountContext(claimed.accountId, claimed.connectedStorageId);
  } catch (error) {
    await notifyFreezeIfBrandAuthError({
      connectedStorageId: claimed.connectedStorageId,
      error,
      onAuthErrorFreeze: input.onAuthErrorFreeze,
    });
    return await failRun(
      input,
      claimed,
      "transfer_error",
      `转存失败：${error instanceof Error ? error.message : String(error)}`,
      now,
    );
  }
  const storage = ctx.storage ?? input.storage;
  const categoryParentDirectoryId = resolveManualImportCategoryParent({
    titleType: claimed.title.type,
    ctx,
    fallbackCategoryParentDirectoryId: input.categoryParentDirectoryId,
    storageParentDirectoryId: input.storageParentDirectoryId,
    animeStorageParentDirectoryId: input.animeStorageParentDirectoryId,
    moviesParentDirectoryId: input.moviesParentDirectoryId,
  });

  // (1) Re-validate against the DB copy, not the request that queued it.
  const validated = validateClaimedManualImport({
    claimed,
    nowMs: Date.parse(now()),
    ...(input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs }),
  });
  if (validated.kind !== "ok") {
    return await failRun(input, claimed, validated.kind, manualImportFailureCopy(validated.kind), now);
  }
  const candidate: ResourceCandidate = validated.candidate;

  // (3) Canonical target + (2) Transfer inside guarded try/catch so no error ever leaves the run `running`.
  let attempt: TransferAttempt;
  try {
    const targetDirectoryId = await manualImportTargetDirectory({
      storage,
      title: claimed.title,
      season: claimed.season,
      categoryParentDirectoryId,
    });
    attempt = await storage.transfer({
      workflowRunId: claimed.workflowRun.id,
      directoryId: targetDirectoryId,
      candidate,
    });
  } catch (error) {
    await notifyFreezeIfBrandAuthError({
      connectedStorageId: claimed.connectedStorageId,
      error,
      onAuthErrorFreeze: input.onAuthErrorFreeze,
    });
    return await failRun(
      input,
      claimed,
      "transfer_error",
      `转存失败：${error instanceof Error ? error.message : String(error)}`,
      now,
    );
  }

  if (attempt.status !== "succeeded") {
    return await failRun(
      input,
      claimed,
      "transfer_failed",
      attempt.providerMessage.length > 0 ? attempt.providerMessage : "网盘未接受这次转存",
      now,
    );
  }

  await input.repository.saveWorkflowRunSnapshot({
    accountId: claimed.accountId,
    ...(claimed.connectedStorageId ? { connectedStorageId: claimed.connectedStorageId } : {}),
    title: claimed.title,
    season: claimed.season,
    workflowRun: transitionClaimedRunStatus(claimed.workflowRun, "succeeded", now()),
    episodes: claimed.episodes,
    resourceSnapshots: claimed.resourceSnapshots,
    decisions: claimed.decisions,
    transferAttempts: [attempt],
    notifications: [],
  });

  await triggerPostIngestSyncIfSucceeded("succeeded", {
    accountId: claimed.accountId,
    connectedStorageId: claimed.connectedStorageId,
    repository: input.repository,
    storage,
    title: claimed.title,
    categoryParentId: categoryParentDirectoryId,
    baseUrl: ctx.baseUrl,
    mediaServerCoordinator: ctx.mediaServerCoordinator,
  });

  return { status: "succeeded", workflowRunId: claimed.workflowRun.id };
}

/** Terminal-fail the claimed run. Never leaves it `running` — that would strand the title. */
async function failRun(
  input: { repository: WorkflowRepository },
  claimed: PersistedWorkflowRunSnapshot,
  reason: string,
  message: string,
  now: () => string,
): Promise<ManualImportWorkerResult> {
  // Mirror owner-ingest-worker: if status is already terminal (defensive), keep it
  // instead of throwing and stranding the run in `running`.
  const transitioned =
    claimed.workflowRun.status === "running"
      ? transitionClaimedRunStatus(claimed.workflowRun, "failed", now())
      : claimed.workflowRun;
  const base = {
    accountId: claimed.accountId,
    ...(claimed.connectedStorageId ? { connectedStorageId: claimed.connectedStorageId } : {}),
    title: claimed.title,
    season: claimed.season,
    workflowRun: {
      ...transitioned,
      auditEvents: [
        ...claimed.workflowRun.auditEvents,
        {
          type: "manual_import_failed",
          message,
          data: { reason },
        },
      ],
    },
    episodes: claimed.episodes,
    transferAttempts: [],
    notifications: [],
  };
  try {
    await input.repository.saveWorkflowRunSnapshot({
      ...base,
      resourceSnapshots: claimed.resourceSnapshots,
      decisions: claimed.decisions,
    });
  } catch (error) {
    console.error(
      `[media-track] manual-import terminal write rejected for ${claimed.workflowRun.id}, retrying without children: ${String(error)}`,
    );
    await input.repository.saveWorkflowRunSnapshot({
      ...base,
      resourceSnapshots: [],
      decisions: [],
    });
  }
  return {
    status: reason === "expired" ? "rejected" : "failed",
    workflowRunId: claimed.workflowRun.id,
    reason,
    error: message,
  };
}

function manualImportFailureCopy(reason: string): string {
  switch (reason) {
    case "not_found":
      return "这次搜索里找不到该候选，请重新查询";
    case "expired":
      return "搜索结果已超过 30 分钟，请重新查询后再入库";
    default:
      return "快照记录不完整，请重新查询后再入库";
  }
}

/**
 * Canonical target for a manual import: `Title (Year) {tmdb-N}` under the category
 * parent, then `Season NN` for TV. The SAME helpers the acquisition uses, so a
 * manually imported season lands beside an automatically acquired one instead of
 * forking a second folder. A movie goes straight into the title dir.
 */
async function manualImportTargetDirectory(input: {
  storage: StorageExecutor;
  title: PersistedWorkflowRunSnapshot["title"];
  season: PersistedWorkflowRunSnapshot["season"];
  categoryParentDirectoryId: string;
}): Promise<string> {
  const showDirectoryId = await ensureMediaLibraryDirectory({
    executor: input.storage,
    parentId: input.categoryParentDirectoryId,
    title: input.title.title,
    year: input.title.year,
    tmdbId: input.title.tmdbId,
  });
  if (input.title.type === "movie" || input.season === undefined) {
    return showDirectoryId;
  }
  const seasonDirName = `Season ${String(input.season.seasonNumber).padStart(2, "0")}`;
  const children = await input.storage.listChildDirectories(showDirectoryId);
  const existing = children.find((child) => child.name === seasonDirName);
  if (existing) {
    return existing.id;
  }
  return input.storage.createDirectory({
    name: seasonDirName,
    parentId: showDirectoryId,
  });
}

/**
 * Re-check the run's own persisted copy: the decision must name a candidate that is
 * really in the snapshot it names, and the snapshot's window must still be open.
 * The HTTP route validated both before queueing; time then passed in SQLite.
 */
function validateClaimedManualImport(input: {
  claimed: PersistedWorkflowRunSnapshot;
  nowMs: number;
  ttlMs?: number;
}):
  | { kind: "ok"; candidate: ResourceCandidate }
  | { kind: "invalid_run" }
  | { kind: "not_found" }
  | { kind: "expired" }
  | { kind: "invalid_snapshot" } {
  const decision = input.claimed.decisions[0];
  const candidateId = decision?.selectedCandidateIds[0];
  const snapshot = input.claimed.resourceSnapshots.find((entry) => entry.id === decision?.snapshotId);
  if (snapshot === undefined || candidateId === undefined) {
    return { kind: "invalid_run" };
  }
  const resolution = resolveManualImportCandidate({
    snapshot,
    candidateId,
    now: input.nowMs,
    ...(input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs }),
  });
  if (resolution.kind === "ok") {
    return { kind: "ok", candidate: resolution.candidate };
  }
  return { kind: resolution.kind };
}
