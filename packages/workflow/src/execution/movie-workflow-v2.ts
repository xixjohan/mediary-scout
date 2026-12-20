import type { AgentMemoryStore } from "../domain/agent-memory.js";
import type { LanguageModel } from "ai";
import {
  createEpisodeStates,
  movieAnchorSeason,
  type AgentDecision,
  type AuditEvent,
  type EpisodeState,
  type MediaTitle,
  type MovieWorkflowResult,
  type NotificationEvent,
  type ResourceSnapshot,
  type TrackedSeason,
  type TransferAttempt,
  type WorkflowStatus,
} from "../domain/domain.js";
import { buildMovieReport, buildReplacementReport, emptyRunOutcome, formatReportPushText } from "../domain/notification-report.js";
import { classifyTransferBlock, isSystemicTransferBlockMessage } from "../acquisition-v2/transfer-block.js";
import { isBrandStorageAuthError } from "../storage/storage-auth-error.js";
import { classifySearchSourceFault } from "../acquisition-v2/search-source-fault.js";
import { classifyAgentFault } from "../acquisition-v2/agent-fault.js";
import { searchFilterFailureReason } from "../acquisition-v2/search-filter-diagnostics.js";
import type { ResourceProvider, StorageExecutor } from "../domain/ports.js";
import type { DeadLinkStore } from "../acquisition-v2/dead-links.js";
import { readLandedSize, type LandedSize } from "../acquisition-v2/landed-size.js";
import type { AgentToolEvent } from "../acquisition-v2/activity.js";
import { runAcquisitionV2, type RunAcquisitionV2Request, type RunAcquisitionV2Result } from "../acquisition-v2/orchestrator.js";
import { resolveAcquisitionExecutionMode } from "../acquisition-v2/rule-first-fast-path.js";
import type { AcquisitionOperationsSession } from "../acquisition-v2/operations-session.js";
import type { JevJudge } from "../providers/jev-judge.js";
import { getQualityGuidance, getSearchRecipe } from "../acquisition-v2/search-profile.js";
import { ensureMediaLibraryDirectory } from "../domain/media-library-folder.js";
import { StorageArchiveAdapter } from "../storage/storage-archive-adapter.js";
import { MediaOrganizer } from "./media-organizer.js";

function defaultNowIso(): string {
  return new Date().toISOString();
}

function resolveMovieQualityPreference(preference: "high" | "medium" | undefined): string {
  return preference === "medium" ? "1080p" : "4K";
}

function isFatalPreflightError(error: unknown): boolean {
  if (isBrandStorageAuthError(error)) return true;
  if (error !== null && typeof error === "object") {
    const obj = error as { statusCode?: unknown; responseStatus?: unknown; status?: unknown };
    const code =
      typeof obj.statusCode === "number"
        ? obj.statusCode
        : typeof obj.responseStatus === "number"
          ? obj.responseStatus
          : typeof obj.status === "number"
            ? obj.status
            : null;
    if (code === 401 || code === 403 || code === 429) return true;
  }
  const msg =
    error instanceof Error
      ? `${error.name} ${error.message}`
      : typeof error === "string"
        ? error
        : "";
  if (isSystemicTransferBlockMessage(msg)) return true;
  return /(?:429|rate[_ ]?limit|too many requests|频繁|访问过快|unauthorized|forbidden)/i.test(msg);
}

/**
 * Phase 7d — movie acquisition on the V2 engine. Same effect as the old
 * runMovieAcquisition (verify-or-create Movies/Title (Year), agent confirms the
 * one film and transfers it, mark, clean staging) but the semantic loop is the
 * strong movie task agent inside the sandbox. Produces the existing
 * MovieWorkflowResult so runner/web/UI are unchanged.
 */
export interface RunMovieAcquisitionV2Request {
  title: MediaTitle;
  resourceProvider: ResourceProvider;
  storage: StorageExecutor;
  model: LanguageModel;
  workflowRunId: string;
  moviesParentDirectoryId: string;
  searchBudget?: number;
  maxSteps?: number;
  preferredLanguage?: string;
  /** Global quality preference ("high"/"medium"); undefined = 不限 (no guidance). */
  qualityPreference?: "high" | "medium";
  /** The run's drive brand ("pan115" | "quark") — selects brand-specific skill. */
  storageProvider?: string;
  /** assrt token (Settings → 字幕来源). Undefined = 字幕流程不触发。 */
  assrtToken?: string;
  /** Optional Jev candidate prefilter (see orchestrator.jevJudge). */
  jevJudge?: JevJudge;
  deadLinkStore?: DeadLinkStore;
  /** Durable side-effect ledger session (see orchestrator.operations). */
  operations?: AcquisitionOperationsSession;
  /** Agent memory (see orchestrator.memory). */
  memory?: { store: AgentMemoryStore; accountId: string; drive?: string };
  /** A replace_request run (see orchestrator.userRequest; requestedEpisodes ["MOVIE"]). */
  userRequest?: RunAcquisitionV2Request["userRequest"];
  /** Replace runs: the film was obtained before the run (its old file is there), so
   *  it stays obtained whether or not a replacement landed. Default false. */
  priorObtained?: boolean;
  /** See orchestrator.protectExisting (episodes ["MOVIE"] when the film has a kept replacement). */
  protectExisting?: RunAcquisitionV2Request["protectExisting"];
  /** See orchestrator.rejectedLookup. */
  rejectedLookup?: RunAcquisitionV2Request["rejectedLookup"];
  /** See orchestrator.linkHistory. */
  linkHistory?: RunAcquisitionV2Request["linkHistory"];
  policyFilter?: RunAcquisitionV2Request["policyFilter"];
  policyFileValidator?: RunAcquisitionV2Request["policyFileValidator"];
  subscriptionSearchKeywords?: RunAcquisitionV2Request["subscriptionSearchKeywords"];
  /** Web-reference tools (alternate titles for a film). */
  titleResearch?: RunAcquisitionV2Request["titleResearch"];
  onProgress?: (event: AgentToolEvent) => void;
  now?: () => string;
}

/** The movie result plus the replace outcome of a replace_request run. */
export type MovieAcquisitionV2Result = MovieWorkflowResult & { replacement?: RunAcquisitionV2Result["replacement"] };

export async function runMovieAcquisitionV2(
  request: RunMovieAcquisitionV2Request,
): Promise<MovieAcquisitionV2Result> {
  const now = request.now ?? defaultNowIso;

  // verify-or-create Movies/Title (Year) {tmdb-N} (legacy Title (Year) reused).
  // For a movie this dir IS the staging, the flatten target, and the final
  // location — there is NO separate staging (§5): transfer lands here, the
  // wrapper is flattened in place, mark. So stagingDirectoryId ===
  // targetMovieDirectoryId === the movie dir.
  const movieDirectoryId = await ensureMediaLibraryDirectory({
    executor: request.storage,
    parentId: request.moviesParentDirectoryId,
    title: request.title.title,
    year: request.title.year ?? "—",
    tmdbId: request.title.tmdbId,
  });

  const archiveAdapter = new StorageArchiveAdapter({
    storage: request.storage,
    rootCid: request.moviesParentDirectoryId,
  });
  const organizer = new MediaOrganizer({
    storage: request.storage,
    archiveAdapter,
  });

  if (!request.userRequest) {
    try {
      const preflight = await organizer.organizeMovieDirectory({
        movieDirectoryId,
        title: request.title.title,
        year: request.title.year,
        tmdbId: request.title.tmdbId,
        fallbackCategoryParentId: request.moviesParentDirectoryId,
      });

      if (preflight.status === "organized" && preflight.primaryMovie) {
        const landed = await readLandedSize(request.storage, [movieDirectoryId]);
        return buildResult({
          request,
          movieDirectoryId,
          obtained: true,
          status: "succeeded",
          kind: "movie_init",
          snapshots: [],
          attempts: [],
          decisions: [],
          auditEvents: [
            {
              type: "preflight_existing_hit",
              message: `Movie already exists in library (${preflight.primaryMovie.name}), skipped redundant search/transfer.`,
              data: {
                file: preflight.primaryMovie.name,
                archivedCount: preflight.archivedCount,
              },
            },
          ],
          subtitleFallback: false,
          ...(landed ? { landed } : {}),
          now,
        });
      }
    } catch (preflightError) {
      if (isFatalPreflightError(preflightError)) {
        throw preflightError;
      }
      console.warn(
        `[movie-workflow-v2] preflight organize skipped for ${request.title.title}:`,
        preflightError,
      );
    }
  }

  const resolvedQualityPreference = resolveMovieQualityPreference(request.qualityPreference);

  const v2 = await runAcquisitionV2({
    executionMode: resolveAcquisitionExecutionMode(),
    provider: request.resourceProvider,
    executor: request.storage,
    model: request.model,
    workflowRunId: request.workflowRunId,
    target: {
      kind: "movie",
      title: request.title.title,
      aliases: request.title.aliases,
      year: request.title.year ?? 0,
      qualityPreference: resolvedQualityPreference,
      tmdbId: request.title.tmdbId,
    },
    stagingDirectoryId: movieDirectoryId,
    targetMovieDirectoryId: movieDirectoryId,
    searchHints: getSearchRecipe("movie"), // movie search is origin-independent
    searchProfile: "movie",
    ...(getQualityGuidance("movie", request.qualityPreference) === ""
      ? {}
      : { qualityGuidance: getQualityGuidance("movie", request.qualityPreference) }),
    ...(request.searchBudget === undefined ? {} : { searchBudget: request.searchBudget }),
    ...(request.maxSteps === undefined ? {} : { maxSteps: request.maxSteps }),
    ...(request.preferredLanguage === undefined ? {} : { preferredLanguage: request.preferredLanguage }),
    // 国产片(CN origin)→ 电影 prompt 跳过中文字幕 floor(原生中文对白,无中字可寻)。
    ...(request.title.originCountries === undefined ? {} : { originCountries: request.title.originCountries }),
    ...(request.storageProvider === undefined ? {} : { storageProvider: request.storageProvider }),
    ...(request.assrtToken === undefined ? {} : { assrtToken: request.assrtToken }),
    ...(request.jevJudge === undefined ? {} : { jevJudge: request.jevJudge }),
    ...(request.deadLinkStore ? { deadLinkStore: request.deadLinkStore } : {}),
    ...(request.operations ? { operations: request.operations } : {}),
    ...(request.memory ? { memory: request.memory } : {}),
    ...(request.userRequest ? { userRequest: request.userRequest } : {}),
    ...(request.protectExisting ? { protectExisting: request.protectExisting } : {}),
    ...(request.rejectedLookup ? { rejectedLookup: request.rejectedLookup } : {}),
    ...(request.linkHistory ? { linkHistory: request.linkHistory } : {}),
    ...(request.policyFilter ? { policyFilter: request.policyFilter } : {}),
    ...(request.policyFileValidator ? { policyFileValidator: request.policyFileValidator } : {}),
    ...(request.subscriptionSearchKeywords === undefined
      ? {}
      : { subscriptionSearchKeywords: request.subscriptionSearchKeywords }),
    ...(request.titleResearch === undefined ? {} : { titleResearch: request.titleResearch }),
    ...(request.onProgress ? { onProgress: request.onProgress } : {}),
  }).finally(() => request.operations?.release());

  // Truth = the AGENT'S coverage (its markObtained), NOT a mechanical file scan
  // (§1.13/§7b). The agent looked at the real files and declared coverage; the
  // workflow records that, it does not re-derive obtained by counting files.
  // A replace run never un-obtains the film: the old file stays in the directory
  // whether or not a replacement landed (spec §4.5). One that was never obtained
  // is obtained only by what landed now.
  const obtained = v2.coverage.coverageMet || (request.userRequest !== undefined && request.priorObtained === true);

  if (obtained) {
    try {
      await organizer.organizeMovieDirectory({
        movieDirectoryId,
        title: request.title.title,
        year: request.title.year,
        tmdbId: request.title.tmdbId,
        fallbackCategoryParentId: request.moviesParentDirectoryId,
      });
    } catch {
      // Best-effort post-organization
    }
  }

  // Real landed volume for the push (best-effort; never fails the run). The
  // movie dir IS the staging+final location, so its video file(s) are the film.
  // Not on a replace run: the dir holds the old AND the new film (double count).
  const landed =
    obtained && !request.userRequest ? await readLandedSize(request.storage, [movieDirectoryId]) : undefined;

  const result = buildResult({
    request,
    movieDirectoryId,
    obtained,
    status: obtained ? "succeeded" : "no_coverage",
    kind: obtained ? "movie_init" : "no_coverage",
    snapshots: v2.outcome.resourceSnapshots,
    attempts: v2.outcome.transferAttempts,
    decisions: v2.outcome.decisions,
    auditEvents: v2.auditEvents,
    // 中文字幕软兜底: the agent landed a raw match with no confirmed 中字 → flag it.
    subtitleFallback: obtained && v2.coverage.subtitleFallback,
    ...(landed ? { landed } : {}),
    ...(v2.replacement ? { replacementResults: v2.replacement.results } : {}),
    now,
  });
  return v2.replacement ? { ...result, replacement: v2.replacement } : result;
}

function buildResult(input: {
  request: RunMovieAcquisitionV2Request;
  movieDirectoryId: string;
  obtained: boolean;
  status: WorkflowStatus;
  kind: string;
  snapshots: ResourceSnapshot[];
  attempts: TransferAttempt[];
  decisions: AgentDecision[];
  auditEvents: AuditEvent[];
  /** Landed via the 中文字幕 last-resort fallback (no confirmed 中字) → notification flag. */
  subtitleFallback?: boolean;
  landed?: LandedSize;
  /** A replace_request run: the notification reports the replacement, not "入库". */
  replacementResults?: Array<{ episode: string; outcome: "replaced" | "not_found" }>;
  now: () => string;
}): MovieWorkflowResult {
  const season: TrackedSeason = movieAnchorSeason({
    titleId: input.request.title.id,
    qualityPreference: resolveMovieQualityPreference(input.request.qualityPreference),
    storageDirectoryId: input.movieDirectoryId,
  });
  const episodes: EpisodeState[] = createEpisodeStates({
    trackedSeasonId: season.id,
    seasonNumber: 1,
    totalEpisodes: 1,
    latestAiredEpisode: 1,
  }).map((episode) => ({ ...episode, obtained: input.obtained }));

  const t = input.request.title;
  const meta = { posterPath: t.posterPath ?? null, tmdbId: t.tmdbId, mediaType: t.type, year: t.year };
  if (input.request.userRequest) {
    const report = buildReplacementReport({
      titleName: t.title,
      movie: true,
      results: input.replacementResults ?? [],
      transferBlockReason: classifyTransferBlock(input.attempts)?.reason ?? null,
      searchSourceFaultReason: classifySearchSourceFault(input.auditEvents)?.reason ?? null,
      agentFaultReason: classifyAgentFault(input.auditEvents)?.reason ?? null,
      meta,
    });
    const notification: NotificationEvent = {
      id: `notification_${input.request.workflowRunId}`,
      workflowRunId: input.request.workflowRunId,
      kind:
        report.status === "failed"
          ? classifyTransferBlock(input.attempts)?.reason?.trim() ||
            classifySearchSourceFault(input.auditEvents)?.reason?.trim()
            ? "transfer_failed"
            : "agent_error"
          : "replacement_done",
      title: t.title,
      body: formatReportPushText(report),
      createdAt: input.now(),
      trigger: "user",
      report,
    };
    const resolvedStatus: WorkflowStatus =
      !input.obtained && report.status === "failed" ? "failed" : input.status;
    return {
      status: resolvedStatus,
      title: t,
      season,
      episodes,
      resourceSnapshots: input.snapshots,
      transferAttempts: input.attempts,
      decisions: input.decisions,
      notification,
      notifications: [notification],
      auditEvents: input.auditEvents,
    };
  }
  const baseReport = buildMovieReport(
    t.title,
    meta,
    input.landed,
    input.subtitleFallback ?? false,
  );
  // 别甩锅: nothing landed could mean truly no resource (no_coverage), the account
  // was systemically blocked (115 云下载配额不足/登录过期), OR the search source
  // itself was down all run (源挂了 6 天却报「暂未找到资源」的那个真实案例) — say which.
  // 电影与剧集共用 emptyRunOutcome,所以这两条必须同时接,否则电影仍在撒谎。
  const report = input.obtained
    ? baseReport
    : {
        ...baseReport,
        ...emptyRunOutcome(
          classifyTransferBlock(input.attempts)?.reason ?? null,
          classifySearchSourceFault(input.auditEvents)?.reason ?? null,
          searchFilterFailureReason(input.auditEvents),
          classifyAgentFault(input.auditEvents)?.reason ?? null,
        ),
      };
  const notification: NotificationEvent = {
    id: `notification_${input.request.workflowRunId}`,
    workflowRunId: input.request.workflowRunId,
    // A systemic transfer block → report.status "failed" → distinct kind so the
    // leading icon + daily-digest don't count it as 暂无资源. 智能体崩了单列
    // `agent_error`：它的处置动作（查 AI 配置/稍后重试）与账号配额问题不同。
    kind:
      report.status === "failed"
        ? classifyTransferBlock(input.attempts)?.reason?.trim() ||
          classifySearchSourceFault(input.auditEvents)?.reason?.trim() ||
          searchFilterFailureReason(input.auditEvents)?.trim()
          ? "transfer_failed"
          : "agent_error"
        : input.kind,
    title: input.request.title.title,
    body: formatReportPushText(report),
    createdAt: input.now(),
    trigger: "user",
    report,
  };

  const resolvedStatus: WorkflowStatus =
    !input.obtained && report.status === "failed" ? "failed" : input.status;

  return {
    status: resolvedStatus,
    title: input.request.title,
    season,
    episodes,
    resourceSnapshots: input.snapshots,
    transferAttempts: input.attempts,
    decisions: input.decisions,
    notification,
    notifications: [notification],
    auditEvents: input.auditEvents,
  };
}
