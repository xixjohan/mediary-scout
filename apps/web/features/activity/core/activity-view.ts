import {
  isUserVisibleWorkflowKind,
  landedSize,
  tailAgentStepViews,
  type AgentStepView,
  type MediaType,
  type NotificationReportStatus,
  type WorkflowKind,
  type WorkflowRepository,
  type WorkflowRunProgress,
  type ScopeArg,
} from "@media-track/workflow";
import { activeRunLabel, distinctSeasons, seasonLabelText } from "./activity-season-label";

// Re-export the pure season-label helpers so existing server-side imports from
// this module keep working. The CANONICAL home is the runtime-free
// `activity-season-label.ts` — the "use client" activity-feed must import from
// there (not here), since this module pulls the server-only runtime.
export { activeRunLabel, distinctSeasons, seasonLabelText };

/** One title currently in the pipeline (queued or running). */
export interface ActivityActiveRun {
  runId: string;
  /** What the run does. Cancelling a queued acquisition takes the title out of the
   *  library; cancelling a replace_request only drops that attempt (the feed says so). */
  kind: WorkflowKind;
  tmdbId: number;
  title: string;
  year: number | null;
  type: MediaType;
  posterPath: string | null;
  /** The snapshot's primary/placeholder season number (`snapshot.season`). May
   *  be a real number even for a whole-show ("全季") run, where it's just the
   *  scope's anchor season — NOT the full set of covered seasons. null for
   *  movies / season-less snapshots, and for a replace_request run (title-level:
   *  its snapshot season is only where the title lock sits). For display, prefer
   *  `seasonNumbers` (activeRunLabel). */
  seasonNumber: number | null;
  /** The distinct, sorted seasons the run actually covers, derived from its
   *  episode set. This is what the UI labels (e.g. "第 1/2/3/4 季"); a 全季 run
   *  spans many seasons even though `seasonNumber` is a single anchor value.
   *  [] for a replace_request run, which reads 「换源」 instead. */
  seasonNumbers: number[];
  status: "queued" | "running";
  /** 1-based position among queued items; null for the running one. */
  queuePosition: number | null;
  /** Aired-but-not-obtained episodes still needed. 0 for a replace_request run:
   *  its snapshot holds only the lock season's episodes, not what it looks for. */
  missingCount: number;
  /** Live agent progress (running only). */
  progress: WorkflowRunProgress | null;
  /** Redacted agent tool-call timeline (W4 L1). Bounded to the tail; `args` has
   *  credentials/URLs stripped at the read boundary (see agent-step-view.ts).
   *  Empty for a queued run — it has not started, so there is no trace yet. */
  steps: AgentStepView[];
}

/** A recently-finished run. The client session-scopes 已完成 by matching these
 *  against the runIds it observed active (see ActivityView.recentCompleted). */
export interface ActivityCompletedItem {
  workflowRunId: string;
  tmdbId?: number | null;
  type?: MediaType | null;
  title: string;
  seasonLabel: string | null;
  status: NotificationReportStatus;
  /** 通知 kind。`report.status` 只有 failed，kind 才说得清「是账号被封锁还是 AI 崩了」。 */
  kind: string;
  posterPath: string | null;
  /** "每集 约 410 MB" / "体积 1.4 GB"; null when unknown. */
  sizeText: string | null;
  createdAt: string;
  /** Redacted agent tool-call timeline for the completed run (if available). */
  steps?: AgentStepView[];
}

export interface ActivityView {
  active: ActivityActiveRun[];
  /** Recently-finished runs (newest first). The CLIENT scopes 已完成 to this
   *  browser session by only showing the ones whose runId it observed active —
   *  robust to notification createdAt timing (which ≈ run-start, not finish). */
  recentCompleted: ActivityCompletedItem[];
}

/**
 * Assemble the activity page view: the live queue+running set, plus the recent
 * completed runs (the client decides which to show in 已完成 by matching against
 * runs it watched go active → done; history lives in 通知).
 */
/**
 * Redacted agent tool-call timeline for one run (W4 L1).
 *
 * `listAgentSteps(workflowRunId, scope)` is itself scope-gated (fail-closed), so
 * passing the view's scope means a run the account doesn't own yields [] rather
 * than someone else's trace. Only called for RUNNING runs: a queued run has no
 * trace yet, and calling it would spend a DB read per queued item on every
 * 8-second poll for a list that is always empty.
 */
async function stepsFor(
  repository: Pick<WorkflowRepository, "listAgentSteps">,
  workflowRunId: string,
  scope: ScopeArg | undefined,
  status: "queued" | "running",
): Promise<AgentStepView[]> {
  if (status !== "running") return [];
  return tailAgentStepViews(await repository.listAgentSteps(workflowRunId, scope));
}

async function fetchActiveRunsWithUnscopedFallback(
  repository: Pick<WorkflowRepository, "listActiveWorkflowRuns">,
  accountId?: string,
  connectedStorageId?: string | null,
): Promise<Array<Awaited<ReturnType<WorkflowRepository["listActiveWorkflowRuns"]>>[number]>> {
  const scope =
    accountId === undefined
      ? undefined
      : { accountId, connectedStorageId: connectedStorageId ?? null };
  const scopedRuns = await repository.listActiveWorkflowRuns(scope);

  // If a specific drive was targeted, also include account-level unscoped runs (connectedStorageId: null)
  // so untracked title imports or legacy runs aren't hidden from the activity view.
  // Cross-drive runs (connectedStorageId belonging to another drive) stay strictly isolated.
  if (connectedStorageId != null && accountId != null) {
    const allAccountRuns = await repository.listActiveWorkflowRuns({
      accountId,
      connectedStorageId: null,
    });
    const seenIds = new Set(scopedRuns.map((r) => r.workflowRun.id));
    for (const run of allAccountRuns) {
      if (run.connectedStorageId == null && !seenIds.has(run.workflowRun.id)) {
        scopedRuns.push(run);
        seenIds.add(run.workflowRun.id);
      }
    }
  }

  return scopedRuns.filter((snapshot) => isUserVisibleWorkflowKind(snapshot.workflowRun.kind));
}

async function fetchNotificationsWithUnscopedFallback(
  repository: Pick<WorkflowRepository, "listNotifications">,
  accountId?: string,
  connectedStorageId?: string | null,
): Promise<Array<Awaited<ReturnType<WorkflowRepository["listNotifications"]>>[number]>> {
  const notifications = await repository.listNotifications({
    limit: 30,
    ...(accountId ? { accountId, connectedStorageId: connectedStorageId ?? null } : {}),
  });

  if (connectedStorageId != null && accountId != null) {
    const allNotifs = await repository.listNotifications({
      limit: 30,
      accountId,
      connectedStorageId: null,
    });
    const seenIds = new Set(notifications.map((n) => n.workflowRunId));
    for (const notif of allNotifs) {
      if (!seenIds.has(notif.workflowRunId)) {
        notifications.push(notif);
        seenIds.add(notif.workflowRunId);
      }
    }
  }

  return notifications;
}

export async function getActivityView(input: {
  repository: Pick<
    WorkflowRepository,
    "listActiveWorkflowRuns" | "listNotifications" | "listTrackedSeasonStates" | "listAgentSteps"
  >;
  /** Scope the queue/notifications to one account (§7). Omitted → default. */
  accountId?: string;
  /** Tree model: scope queue/completed to one drive. Omitted/null → account-wide. */
  connectedStorageId?: string | null;
}): Promise<ActivityView> {
  const scope =
    input.accountId === undefined
      ? undefined
      : { accountId: input.accountId, connectedStorageId: input.connectedStorageId ?? null };

  const activeRuns = await fetchActiveRunsWithUnscopedFallback(
    input.repository,
    input.accountId,
    input.connectedStorageId,
  );

  // Poster backfill source: older notifications predate report.posterPath, so a
  // completed item can lack a poster. The title is still tracked → source the
  // poster from it (by tmdbId, falling back to title name) so 已完成 shows the
  // real poster instead of the text fallback.
  const trackedStates = await input.repository.listTrackedSeasonStates(scope);
  const metaByTmdb = new Map<number, { tmdbId: number; type: MediaType; posterPath: string | null }>();
  const metaByName = new Map<string, { tmdbId: number; type: MediaType; posterPath: string | null }>();
  for (const state of trackedStates) {
    const meta = {
      tmdbId: state.title.tmdbId,
      type: state.title.type,
      posterPath: state.title.posterPath ?? null,
    };
    metaByTmdb.set(state.title.tmdbId, meta);
    metaByName.set(state.title.title, meta);
  }

  // Queue positions: oldest-queued is position 1 (FIFO, matching the worker).
  const queuedOrder = activeRuns
    .filter((snapshot) => snapshot.workflowRun.status === "queued")
    .sort((a, b) => a.workflowRun.startedAt.localeCompare(b.workflowRun.startedAt))
    .map((snapshot) => snapshot.workflowRun.id);

  // L1: the running runs' agent timelines. Fetched CONCURRENTLY, not awaited
  // inside the map below — a sequential await there would serialise one DB read
  // per run on every 8-second poll.
  const timelines = await Promise.all(
    activeRuns.map((snapshot) =>
      // status here is the run's raw status; only "running" has a trace to read.
      stepsFor(
        input.repository,
        snapshot.workflowRun.id,
        scope,
        snapshot.workflowRun.status === "running" ? "running" : "queued",
      ),
    ),
  );

  const active: ActivityActiveRun[] = activeRuns.map((snapshot, index) => {
    const status = snapshot.workflowRun.status === "running" ? "running" : "queued";
    // A replace run covers the whole title; its snapshot is only the lock season's
    // (an S02E01 request would read 「第 1 季」 with S01's missing count).
    const titleLevel = snapshot.workflowRun.kind === "replace_request";
    const missingCount = titleLevel
      ? 0
      : snapshot.episodes.filter((episode) => episode.airStatus === "aired" && !episode.obtained).length;
    const queueIndex = queuedOrder.indexOf(snapshot.workflowRun.id);
    return {
      runId: snapshot.workflowRun.id,
      kind: snapshot.workflowRun.kind,
      tmdbId: snapshot.title.tmdbId,
      title: snapshot.title.title,
      year: snapshot.title.year ?? null,
      type: snapshot.title.type,
      posterPath: snapshot.title.posterPath ?? null,
      seasonNumber: titleLevel ? null : snapshot.season.seasonNumber ?? null,
      seasonNumbers: titleLevel ? [] : distinctSeasons(snapshot.episodes),
      status,
      queuePosition: status === "queued" && queueIndex >= 0 ? queueIndex + 1 : null,
      missingCount,
      progress: snapshot.workflowRun.progress ?? null,
      steps: timelines[index]!,
    };
  });

  // recentCompleted = recent finished-run notifications (one per run), skipping
  // no-op patrol checks. NO time filter — the client session-scopes by matching
  // against the runIds it observed active (notification createdAt ≈ run-start, so
  // a server-side since filter wrongly drops runs the user opened the page after).
  const notifications = await fetchNotificationsWithUnscopedFallback(
    input.repository,
    input.accountId,
    input.connectedStorageId,
  );
  const eligibleNotifications = notifications.filter(
    (notification) => notification.kind !== "already_current" && notification.report !== undefined,
  );
  const completedTimelines = await Promise.all(
    eligibleNotifications.map((n) =>
      input.repository
        .listAgentSteps(n.workflowRunId, scope)
        .then((steps) => tailAgentStepViews(steps))
        .catch(() => [] as AgentStepView[]),
    ),
  );
  const recentCompleted: ActivityCompletedItem[] = eligibleNotifications.map((notification, index) => {
    const report = notification.report!;
    const size = landedSize(report);
    const meta =
      (report.tmdbId != null ? metaByTmdb.get(report.tmdbId) : undefined) ??
      metaByName.get(report.titleName);
    const posterPath = report.posterPath ?? meta?.posterPath ?? null;
    const tmdbId = report.tmdbId ?? meta?.tmdbId ?? null;
    const type = report.mediaType ?? meta?.type ?? null;
    return {
      workflowRunId: notification.workflowRunId,
      tmdbId,
      type,
      title: report.titleName,
      seasonLabel: report.seasonLabel,
      status: report.status,
      kind: notification.kind,
      posterPath,
      sizeText: size ? `${size.label} ${size.value}` : null,
      createdAt: notification.createdAt,
      steps: completedTimelines[index] ?? [],
    };
  });

  return { active, recentCompleted };
}

/** Why `POST /api/activity/retry` refused. Shared by the route and the activity
 *  feed so both sides compare against the same literals — a hand-written string
 *  on either side would fall silently into the generic message. */
export type RetryRefusalReason = "kind_not_retriable" | "not_failed";
