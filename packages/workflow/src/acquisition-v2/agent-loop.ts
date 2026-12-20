import { AGENT_MEMORY_WRITE_KINDS, fenceMemory, stripMemoryFence } from "../domain/agent-memory.js";
import { AgentContentFilterError } from "../domain/agent-error.js";
import type { AuditEvent } from "../domain/domain.js";
import { generateText, stepCountIs, type LanguageModel, type ToolSet } from "ai";
import { createAgentTurnDiagnostics, peakInputTokensOf } from "./agent-turn-diagnostics.js";
import { z } from "zod";
import type { SearchHistoryEntry, TaskSandbox } from "./sandbox.js";
import { readSkillSection, SKILL_SECTION_NAMES } from "./skill.js";
import {
  DEFAULT_MAX_STEPS,
  buildRepetitionStop,
  buildSystemicBlockStop,
  buildFinishStop,
  buildNoCoverageStop,
  prepareStepSystemOverride,
} from "./agent-loop-guards.js";
import { interpretTool, type AgentToolEvent } from "./activity.js";
import { wrapTools, type ToolCallMeta } from "./agent-tool-wrap.js";
import { deriveLoopStopReason, type LoopStopReason } from "./agent-stop-reason.js";
import { LINK_HISTORY_PROMPT } from "./link-history.js";
import { createTitleResearchTools, type TitleResearchConfig } from "./title-research.js";
import { stagingKeptUnmovedOf } from "./directory-lifecycle.js";
import {
  CONTENT_SAFETY_PREAMBLE,
  injectSafetyPreamble,
  isContentBlockedError,
  isGatewayServerError,
  sanitizePromptText,
} from "./prompt-sanitizer.js";
import { executeDeterministicFallback } from "./deterministic-selector.js";
import { readMemoryFenced } from "./agent-reflection.js";

/**
 * Phase 3 — the agent loop harness. The strong agent drives its own
 * observe-act-verify loop through the sandbox tools; the system only orchestrates
 * the AI SDK tool-loop and feeds each tool's result (which the sandbox already
 * force-rereads) straight back into the model context. The sandbox stays the
 * permission cage: every guard refusal comes back to the model as `{ error }`
 * text it must read and adapt to — never a crash that aborts the loop.
 */

/** Wrap a sandbox call so a guard refusal becomes evidence, not an exception. */
async function asEvidence(run: () => Promise<unknown>): Promise<unknown> {
  try {
    return await run();
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** The video-acquisition surface: searching for and transferring new resources.
 *  Pointless once every needed token is confirmed obtained — the sandbox already
 *  refuses transferCandidate/transferUntilLanded post-coverage, so hiding these
 *  stops the model burning steps on refused calls and steers it to organize →
 *  mark → finish (§9.1 状态门控). The soft subtitle goal and guidance tools are
 *  deliberately NOT gated. */
const ACQUISITION_TOOL_NAMES: ReadonlySet<string> = new Set([
  "viewResourceSnapshot",
  "searchResources",
  "transferCandidate",
  "transferUntilLanded",
]);

/** Per-step activeTools override: once coverage is met, drop the acquisition
 *  tools so only observe/organize/commit/finish remain. Returns undefined when
 *  nothing should change (coverage not met, or no acquisition tool present — e.g.
 *  the finish-only recovery turn). */
export function coverageGatedActiveTools(
  toolNames: readonly string[],
  coverageMet: boolean,
): string[] | undefined {
  if (!coverageMet) return undefined;
  const gated = toolNames.filter((name) => !ACQUISITION_TOOL_NAMES.has(name));
  return gated.length === toolNames.length ? undefined : gated;
}

/** Build the AI SDK ToolSet that exposes the sandbox to the model. Each tool's
 *  execute drives the sandbox and returns its (already reread) evidence. The
 *  movie-only `transferUntilLanded` is included only when `options.movie` — the
 *  TV/anime agent must NOT get it (it would confuse with multi-resource season
 *  coverage). */
export function buildSandboxToolSet(
  sandbox: TaskSandbox,
  options: {
    movie?: boolean;
    /** When true, register viewSubtitleSnapshot + transferSubtitle (the "tool
     *  exists = this run needs subtitles" signal). Set by the orchestrator only
     *  when assrtToken is configured AND the title is non-CN AND the executor
     *  can land external subtitle urls (transferSubtitleUrl capability probe —
     *  today 115; any brand lights up by implementing the method). */
    subtitle?: boolean;
    onToolCall?: (toolName: string, args: Record<string, unknown>, meta: ToolCallMeta) => void;
    /** The run's drive brand — selects the brand-specific dead-links section. */
    storageProvider?: string;
    /** Leftover staging: no search, no transfer, no subtitle landing.
     *  renameSubtitle stays: a leftover .ass/.srt may not match its video. */
    stagingRecovery?: boolean;
    /** Web-reference tools (alternate titles + fan-season ↔ TMDB episode mapping).
     *  Absent = no web access. Never registered on a recovery run. */
    titleResearch?: TitleResearchConfig;
  } = {},
): ToolSet {
  const recover = options.stagingRecovery === true;
  const tools: Record<string, unknown> = {
    // Web reference only: both tools return untrusted evidence, never a
    // transferable candidate, and never touch storage.
    ...(!recover && options.titleResearch ? createTitleResearchTools(options.titleResearch) : {}),
    readSkill: {
      description:
        // Section list derived from SKILL_SECTION_NAMES — the single source of
        // truth — so adding a section can never leave this description stale.
        `Read a section of your domain skill manual ON DEMAND — the hard-won playbook for HOW to act. Sections: ${SKILL_SECTION_NAMES.join(", ")}. Read your sections before you act, and re-read the relevant one the moment its situation arises. Acting from memory instead of the skill is how the old agent hammered the drive and corrupted libraries.`,
      inputSchema: z.object({ section: z.string() }),
      execute: (args: { section: string }) =>
        Promise.resolve({ section: args.section, body: readSkillSection(args.section, options.storageProvider) }),
    },
    ...(recover
      ? {}
      : {
    viewResourceSnapshot: {
      description:
        "View the system's pre-warmed raw snapshot (活期文档). Read-only, free, repeatable — does NOT consume search budget. The system already searched the raw keyword (bare title) for you; this returns all those candidates (id + title, and · 发布 YYYY-MM-DD when the post date is known). Use this FIRST to see what's available. Do NOT use searchResources to re-search the raw keyword — searchResources is ONLY for 繁体/英文 upgrades when the raw snapshot is insufficient. " +
        LINK_HISTORY_PROMPT,
      inputSchema: z.object({}),
      execute: () => Promise.resolve(sandbox.viewResourceSnapshot()),
    },
    searchResources: {
      description:
        "Search the resource provider with ONE keyword. Read-only. Returns the full snapshot of candidates (no slicing); each has id, title, postedAt (YYYY-MM-DD) when the post date is known, and linkHistory when this work has transferred that same link. Repeats are deduped; the search budget is capped — decide from gathered evidence when refused. NOTE: raw keyword already pre-searched (see viewResourceSnapshot). Use searchResources for alternate names or the configured subscription search terms when the raw snapshot is insufficient. " +
        LINK_HISTORY_PROMPT,
      inputSchema: z.object({ keyword: z.string() }),
      execute: (args: { keyword: string }) => asEvidence(() => sandbox.searchResources(args.keyword)),
    },
        }),
    inspectStaging: {
      description: "Read-only: the full raw file tree currently in this task's staging. Judge identity/dupes/extras from these real files.",
      inputSchema: z.object({}),
      execute: () => asEvidence(() => sandbox.inspectStaging()),
    },
    inspectTargetDir: {
      description:
        "Read-only ground truth for what has landed. Pass `season` to see that season's directory (so you know what it already holds before moving/deduping); omit it to see all target seasons at once. Multi-season tasks: check each season here.",
      inputSchema: z.object({ season: z.number().int().positive().optional() }),
      execute: (args: { season?: number }) => asEvidence(() => sandbox.inspectTargetDir(args)),
    },
    ...(recover
      ? {}
      : {
    transferCandidate: {
      description:
        "Transfer ONE snapshot-bound candidate into staging, then read back the TRUE materialized files. The candidate must come from a snapshot you searched this task. Refused once coverage is already met.",
      inputSchema: z.object({ snapshotId: z.string(), candidateId: z.string() }),
      execute: (args: { snapshotId: string; candidateId: string }) =>
        asEvidence(() => sandbox.transferCandidate(args)),
    },
      }),
    moveToSeason: {
      description:
        "Submit your WHOLE distribution plan in ONE call: `{moves:[{season,fileIds},...]}` — which files go into which season's directory. Each video's SUBTITLES go in the SAME season's fileIds (never leave subtitles behind — they must land beside their video). Move ONLY still-missing episodes; never recopy a season the library already has. A movie move OMITS `season` (the file lands in the movie directory). Returns every touched season dir + the remaining staging so you verify the whole distribution at once and fix any misplacement with another call. Every fileId must currently be in staging.",
      inputSchema: z.object({
        moves: z.array(z.object({ season: z.number().int().positive().optional(), fileIds: z.array(z.string()) })),
      }),
      execute: (args: { moves: Array<{ season?: number; fileIds: string[] }> }) =>
        asEvidence(() => sandbox.moveToSeason(args)),
    },
    deleteFiles: {
      description:
        "Delete files you confirmed (dedup keep-larger, or residue) from a named scoped directory. For directory='season' on a multi-season task, pass `season` to name which season's dir. Every id must currently be in that directory. Rereads it.",
      inputSchema: z.object({
        directory: z.enum(["staging", "season"]),
        season: z.number().int().positive().optional(),
        fileIds: z.array(z.string()),
      }),
      execute: (args: { directory: "staging" | "season"; season?: number; fileIds: string[] }) =>
        asEvidence(() => sandbox.deleteFiles(args)),
    },
    flattenMovie: {
      description:
        'Movie only — AUTOMATIC: pull every video AND subtitle file out of the resource wrapper(s) up into the movie directory and remove the wrappers, in one call (subtitles included). Then delete any extras (trailers/花絮) and any redundant quality/resolution copies of the same movie (keep ONLY the single version best matching the user\'s quality preference) with deleteFiles, and markObtained(["MOVIE"]).',
      inputSchema: z.object({}),
      execute: () => asEvidence(() => sandbox.flattenMovie()),
    },
    discardStaging: {
      description:
        "TV/anime clean-up, your final step: after every needed episode (with its subtitles) is moved into its season directory and marked, wipe the WHOLE staging directory — leftovers you didn't need are discarded. You may only delete your own staging (never a season/show/root dir).",
      inputSchema: z.object({}),
      execute: () => asEvidence(() => sandbox.discardStaging()),
    },
    markObtained: {
      description:
        "Your FINAL action: declare the episode codes you have obtained (e.g. [\"S01E13\"], or [\"MOVIE\"] for a film). Do this LAST — only after you have moved the files into the target dir, flattened the wrapper, and confirmed from your inspect that the real films are in place. Pure agent judgment: no fileId, the system does not re-read to second-guess you. MOVIE last-resort fallback: if you landed a raw-name match of the correct film WITHOUT a confirmed 中文 sub track (中字 budget exhausted), pass subtitleFallback:true so the system flags 可能无中文字幕." +
        // `?.` like the replace tools below: partial test doubles typed as TaskSandbox.
        (sandbox.hasReplace?.()
          ? " User request run: not the last call — reportReplacement for the requested episodes, then finish, come after it."
          : ""),
      inputSchema: z.object({ codes: z.array(z.string()), subtitleFallback: z.boolean().optional() }),
      execute: (args: { codes: string[]; subtitleFallback?: boolean }) =>
        asEvidence(() => sandbox.markObtained(args)),
    },
    finish: {
      description:
        "Declare the task done. Returns the honest coverage summary (what is obtained, what remains). TERMINAL: a successful finish ENDS the task immediately — do all clean-up BEFORE calling it, and never call it twice." +
        // `?.` like the replace tools below: partial test doubles typed as TaskSandbox.
        (sandbox.hasReplace?.()
          ? " User request run: refused until every requested episode has a reportReplacement — and, for a message that names no episode, until you have worked out from its words which episode(s) the user means and passed them to rejectCurrentSource (a group with fileIds: [] for an episode with no file)."
          : ""),
      inputSchema: z.object({}),
      execute: () => asEvidence(() => sandbox.declareFinish()),
    },
    reportNoCoverage: {
      description:
        "Honestly report you cannot cover the target. Valid only after a real search ran; backs the report with real provider evidence. TERMINAL: a successful report ENDS the task immediately — do NOT call finish after it, and do NOT report twice.",
      inputSchema: z.object({ reason: z.string() }),
      execute: (args: { reason: string }) => asEvidence(() => sandbox.reportNoCoverage(args.reason)),
    },
  };
  if (options.movie && !recover) {
    tools["transferUntilLanded"] = {
      description:
        'Movie only. Transfer a PRIORITY-ORDERED list of candidates you judged to be the SAME target film (best resource first), stopping at the FIRST that 秒传-lands; the rest are abandoned. FAIL-LOUD SHARE LINKS ONLY (115/夸克/天翼/123/光鸭 转存分享 all qualify) — magnets do NOT fail loud, so for a magnet use transferCandidate and verify via inspectStaging. YOU pick the set (a keyword search returns same-named DIFFERENT works — never hand it everything); the system just burns through the dead links for you (链接已过期/分享已取消/错误的链接 are common). Returns {landed, transferredCandidateId, attempts}. If an attempt reports no_target_change with nothing landed (a large share\'s async server-side copy can outlast the settle window — a possible FALSE miss), the tool STOPS instead of burning the next candidate: re-read via inspectStaging first, then decide. Use this when several shares for the one film may be dead/black-box; for a single obvious share, transferCandidate is fine. User request run: a candidate that is a copy of what the user rejected is skipped (not transferred) and listed as a failed attempt "user rejected".',
      inputSchema: z.object({ candidateIds: z.array(z.string()) }),
      execute: (args: { candidateIds: string[] }) => asEvidence(() => sandbox.transferUntilLanded(args)),
    };
  }
  // User replace request: registered only when the run carries one (like memory below).
  // `?.` like hasMemory below: partial test doubles typed as TaskSandbox build a tool set too.
  if (sandbox.hasReplace?.()) {
    tools["rejectCurrentSource"] = {
      description:
        "User request run only. Reject the CURRENT file(s) of the episodes the user complained about, one group per episode: rejectCurrentSource({ rejections: [{ episode: \"S01E13\", fileIds: [\"<id of E13's file>\"] }, { episode: \"S01E24\", fileIds: [\"<id>\"] }], reason }) — each fileIds list is ALL of that episode's file ids from inspectTargetDir (the video and its subtitles); a second group for the same episode is refused. A movie is one group with episode omitted or \"MOVIE\": rejectCurrentSource({ rejections: [{ fileIds: [...] }], reason }). The system records name+size (+link when known) of each video (a subtitle beside a video is left in place but not recorded; a group with no video still records its files) and from then on hides every copy of it from your searches and refuses to transfer one. The files stay in place — never delete them. Transfers stay refused until EVERY requested episode is rejected; for an episode that has no file in the library, that group's fileIds is [] (nothing is rejected, the episode is just cleared for transfer).",
      inputSchema: z.object({
        rejections: z.array(z.object({ episode: z.string().optional(), fileIds: z.array(z.string()) })),
        reason: z.string(),
      }),
      execute: (args: { rejections: Array<{ episode?: string; fileIds: string[] }>; reason: string }) =>
        asEvidence(() => sandbox.rejectCurrentSource(args)),
    };
    tools["reportReplacement"] = {
      description:
        'User request run only. Report, per requested episode, whether you replaced it: {episode, outcome:"replaced", candidateId, fileIds, note} — ONLY after the new file has been MOVED into that episode\'s season directory with moveToSeason (movie: it already lands in the movie directory) AND marked obtained; a file still sitting in staging is NOT replaced. fileIds = the id(s) of THAT episode\'s own NEW video file(s) (from the transfer\'s materializedFileIds / the moved files; movie: the new film). Subtitles are optional and not checked — name the video (a subtitle alone is refused). Otherwise {episode, outcome:"not_found", note} with one 中文 sentence on why. For a "replaced" the system checks that the episode was marked, and that every named video was downloaded THIS run by that candidateId (never the old file) and backs only this one episode (E24 can never be "replaced" by E13\'s file) — a refused check refuses the whole call. It then lists the season/movie directories: a named file that is not there now (still in staging, or deleted since) records that episode not_found (listed in notInTarget: if it is still in staging, move it in, then report it again). A video reported replaced stays: it can no longer be deleted this run.',
      inputSchema: z.object({
        results: z.array(
          z.object({
            episode: z.string(),
            outcome: z.enum(["replaced", "not_found"]),
            candidateId: z.string().optional(),
            fileIds: z.array(z.string()).optional(),
            note: z.string(),
          }),
        ),
      }),
      execute: (args: {
        results: Array<{ episode: string; outcome: "replaced" | "not_found"; candidateId?: string; fileIds?: string[]; note: string }>;
      }) => asEvidence(() => sandbox.reportReplacement(args)),
    };
  }
  // Read-only memory access DURING acquisition: the prompt shows the global memory as
  // an index, so the agent needs a way to read a body. Writes/deletes stay in the
  // post-run reflection turn only.
  // `?.` so a partial sandbox (test doubles typed as TaskSandbox) builds a tool set too.
  if (sandbox.hasMemory?.()) {
    tools["readMemory"] = {
      description:
        'Read the full body of one agent-memory entry (a lesson an earlier run wrote down). scope "title" = this work, "global" = shared lessons listed in GLOBAL MEMORY INDEX. Read-only; memory is a snapshot of the past — the live tool evidence wins when they disagree.',
      inputSchema: z.object({ scope: z.enum(["title", "global"]), name: z.string() }),
      execute: (args: { scope: "title" | "global"; name: string }) => asEvidence(() => readMemoryFenced(sandbox, args)),
    };
  }
  if (options.subtitle && !recover) {
    tools["viewSubtitleSnapshot"] = {
      description:
        "View the system's pre-warmed assrt.net subtitle snapshot (活期文档). Read-only, free, repeatable. The system already searched assrt for this title's bare name; this returns the candidate subtitle packages (id + title + language tag, plus community evidence when available: ★vote score / 字幕组 / upload time). THIS TOOL APPEARING IN YOUR TOOLSET means this run needs external Chinese subtitles — read it and pick a package whose language covers your need (简/繁/双语), weighing higher ★ and a known 字幕组 as community-validated quality, then transferSubtitle to land its files.",
      inputSchema: z.object({}),
      execute: () => Promise.resolve(sandbox.viewSubtitleSnapshot()),
    };
    tools["transferSubtitle"] = {
      description:
        "Land a chosen assrt subtitle package's files into staging. Pass the candidateId from viewSubtitleSnapshot. The system resolves the package's filelist (per-episode .ass/.srt with SxxExx filenames) and lands them ALL in ONE batch via the drive's offline-task path (one call regardless of package size — do not split a package into multiple transferSubtitle calls). Returns the filenames that landed. Then RENAME each landed subtitle to match its video (same prefix, different extension) — subtitles are the ONLY files you may rename (a documented exception to the keep-original-name rule) so the scraper auto-loads them. Subtitle miss/empty filelist is a SOFT fail — it does NOT block video coverage; just proceed without subtitles.",
      inputSchema: z.object({ candidateId: z.number().int().positive() }),
      execute: (args: { candidateId: number }) =>
        asEvidence(() => sandbox.transferSubtitle({ candidateId: args.candidateId })),
    };
  }
  // Recovery has no assrt token, so `options.subtitle` is unset, but a leftover
  // subtitle often does not share its video's name. Rename needs only the staging
  // listing — no subtitle snapshot.
  if (recover || options.subtitle) {
    tools["renameSubtitle"] = {
      description:
        "Rename landed subtitle files to match their videos, in ONE BATCH: decide EVERY subtitle↔episode pairing first (fileIds from inspectStaging), then submit them all as renames:[{fileId,newName},…] — same filename prefix as each episode's video, keep the subtitle extension (video Show.S02E01.mkv → subtitle Show.S02E01.ass; 简/繁 variants keep their .sc/.tc infix). NEVER rename one file per call — at 77 episodes that collapses; the batch is one call regardless of count. Note: in moveToSeason, the system automatically normalizes video filenames to media library standards ({Show} - S{ss}E{ee} [{quality}].ext) and deduplicates episode conflicts. Then move each subtitle into its season with its video via moveToSeason.",
      inputSchema: z.object({
        renames: z.array(z.object({ fileId: z.string(), newName: z.string() })).min(1),
      }),
      execute: (args: { renames: Array<{ fileId: string; newName: string }> }) =>
        asEvidence(() => sandbox.renameSubtitle(args)),
    };
  }
  const toolSet = tools as ToolSet;
  return wrapTools(toolSet, {
    ...(options.onToolCall ? { onToolCall: options.onToolCall } : {}),
    log: process.env.MEDIA_TRACK_AGENT_LOG === "1",
  });
}

export interface AcquisitionAgentRequest {
  sandbox: TaskSandbox;
  model: LanguageModel;
  system: string;
  prompt: string;
  /** Hard ceiling on tool-loop steps. The loop also ends earlier when the model
   *  stops calling tools, or when a stop fires (repetition / systemic block /
   *  successful reportNoCoverage — the terminal no-coverage declaration). */
  maxSteps?: number;
  /** Movie task → expose the movie-only transferUntilLanded tool. */
  movie?: boolean;
  /** When true, register the subtitle tools (viewSubtitleSnapshot + transferSubtitle).
   *  Set by the orchestrator only when the subtitle gates pass. */
  subtitle?: boolean;
  /** The run's drive brand — selects the brand-specific dead-links skill section. */
  storageProvider?: string;
  /** Leftover staging: the tool set has no search or transfer tools. */
  stagingRecovery?: boolean;
  /** Web-reference tools (alternate titles, fan-season ↔ TMDB episode mapping).
   *  Requires the user's LLM endpoint so web search can route (DeepSeek's own
   *  engine when configured, anonymous otherwise). Absent = no web access. */
  titleResearch?: TitleResearchConfig;
  /** Per-tool-call live progress for the activity page (cleaned activity + phase
   *  + raw name/args). Best-effort; absent in tests/headless. */
  onProgress?: (event: AgentToolEvent) => void;
  /** Cumulative 115 API calls so far (real 115 only). Lets prepareStep inject the
   *  budget soft-warning, the same way it injects the step-cap wind-down. Absent
   *  (fakes/sim) → no budget nudge. */
  apiCallCount?: () => number | undefined;
  /** SOFT-warning threshold, derived from the configured HARD budget upstream
   *  (budgetSoftThreshold). Absent → falls back to BUDGET_SOFT_REMIND_AT. */
  budgetSoftAt?: number;
  /** Agent-facing HARD budget (apiCallBudget). Lets the stop-reason derivation
   *  label an exhausted-budget run io_budget. Absent (fakes/sim) → not derivable. */
  hardBudget?: number;
}

export interface AcquisitionAgentResult {
  /** The model's final free text (after it stopped calling tools). */
  text: string;
  /** Number of loop steps the model took. */
  steps: number;
  /** Final honest coverage picture, read from the sandbox after the loop. */
  coverage: { coverageMet: boolean; obtained: string[]; missing: string[]; subtitleFallback: boolean };
  /** Why the loop ended (业务停止原因, separate from the SDK finishReason). */
  stopReason: LoopStopReason;
  diagnosticEvents?: AuditEvent[];
}

/** Run the strong agent's self-driven loop over the sandbox tools. */
export async function runAcquisitionAgent(
  request: AcquisitionAgentRequest,
): Promise<AcquisitionAgentResult> {
  const onProgress = request.onProgress;
  const tools = buildSandboxToolSet(request.sandbox, {
    movie: request.movie ?? false,
    ...(request.subtitle ? { subtitle: true } : {}),
    ...(request.stagingRecovery ? { stagingRecovery: true } : {}),
    ...(request.titleResearch === undefined ? {} : { titleResearch: request.titleResearch }),
    ...(request.storageProvider === undefined ? {} : { storageProvider: request.storageProvider }),
    ...(onProgress
      ? {
          onToolCall: (toolName: string, args: Record<string, unknown>, meta: ToolCallMeta) =>
            onProgress({ toolName, args, ...interpretTool(toolName, args), ...meta }),
        }
      : {}),
  });
  const maxSteps = request.maxSteps ?? DEFAULT_MAX_STEPS;
  const diagnostics = createAgentTurnDiagnostics(request.model);
  const { diagnosticEvents } = diagnostics;
  const generateAgentTurn = (system: string, prompt: string, toolSet: ToolSet, stepLimit: number) =>
    diagnostics.runTurn(() => generateText({
      model: request.model,
      system,
      prompt,
      tools: toolSet,
      onStepFinish: diagnostics.observeStep,
      // Five stops: step cap (cost/runaway), repetition (agent crazy), systemic
      // transfer block (account quota/auth — every candidate will fail, stop grinding),
      // successful reportNoCoverage (terminal declaration — no second report), and
      // successful finish (the symmetric terminal declaration — 复联4 live showed
      // finish ×3 tail steps without a mechanical stop). The stops are independent
      // and OR'd — each fires under disjoint conditions, so ordering is not semantic.
      stopWhen: [
        stepCountIs(stepLimit),
        buildRepetitionStop(),
        buildSystemicBlockStop(),
        buildNoCoverageStop(),
        buildFinishStop(),
      ],
      // Last ~10 steps before the cap: inject a calm "wrap up + clean staging" nudge
      // so a step-capped run doesn't leave the 一人之下-style half-done mess.
      prepareStep: ({ stepNumber }) => {
        const spent = request.apiCallCount?.();
        const overriddenSystem = prepareStepSystemOverride({
          stepNumber,
          maxSteps: stepLimit,
          baseSystem: system,
          ...(typeof spent === "number" ? { apiCallsSpent: spent } : {}),
          ...(typeof request.budgetSoftAt === "number" ? { budgetSoftAt: request.budgetSoftAt } : {}),
          ...(request.stagingRecovery ? { stagingRecovery: true } : {}),
        });
        // Once coverage is met, hide the acquisition surface so the model only
        // observes/organizes/commits (§9.1). `?.` guards partial test doubles.
        const activeTools = coverageGatedActiveTools(
          Object.keys(toolSet),
          request.sandbox.isCoverageMet?.() ?? false,
        );
        if (!overriddenSystem && !activeTools) return undefined;
        return {
          ...(overriddenSystem ? { system: overriddenSystem } : {}),
          ...(activeTools ? { activeTools } : {}),
        };
      },
    }));

  const sanitizedSystem = injectSafetyPreamble(request.system);
  const sanitizedPrompt = sanitizePromptText(request.prompt);

  let result: Awaited<ReturnType<typeof generateAgentTurn>>;
  try {
    result = await generateAgentTurn(sanitizedSystem, sanitizedPrompt, tools, maxSteps);
  } catch (error) {
    if (isGatewayServerError(error)) {
      if (stagingKeptUnmovedOf(error).length > 0) {
        throw error;
      }
      await new Promise((r) => setTimeout(r, 1000));
      try {
        result = await generateAgentTurn(sanitizedSystem, sanitizedPrompt, tools, maxSteps);
      } catch (retryError) {
        const fallback = await executeDeterministicFallback(request.sandbox, {
          movie: request.movie ?? false,
        });
        if (fallback.success) {
          const coverage = await request.sandbox.finish();
          return {
            text: `[Deterministic Fallback] 上游 AI 网关 503 异常，已自动切换规则降级${coverage.coverageMet ? "完成获取" : "（未完全覆盖）"}：${fallback.candidateTitle ?? ""}`,
            steps: 1,
            coverage,
            stopReason: coverage.coverageMet ? "coverage_met" : "candidate_exhausted",
            diagnosticEvents,
          };
        }
        throw retryError;
      }
    } else if (isContentBlockedError(error)) {
      const cleanSystem = `${CONTENT_SAFETY_PREAMBLE}\nExecute media acquisition with tools.`;
      const cleanPrompt = sanitizePromptText(request.prompt).slice(0, 8000);
      try {
        result = await generateAgentTurn(cleanSystem, cleanPrompt, tools, maxSteps);
      } catch (blockedRetryError) {
        const fallback = await executeDeterministicFallback(request.sandbox, {
          movie: request.movie ?? false,
        });
        if (fallback.success) {
          const coverage = await request.sandbox.finish();
          return {
            text: `[Deterministic Fallback] 上游 AI 内容审查阻断，已自动切换规则降级${coverage.coverageMet ? "完成获取" : "（未完全覆盖）"}：${fallback.candidateTitle ?? ""}`,
            steps: 1,
            coverage,
            stopReason: coverage.coverageMet ? "coverage_met" : "candidate_exhausted",
            diagnosticEvents,
          };
        }
        const blocked = new AgentContentFilterError();
        diagnostics.rememberFailure(blocked);
        throw blocked;
      }
    } else {
      throw error;
    }
  }

  let steps = Math.max(result.steps?.length ?? 0, result.finishReason === "content-filter" ? 1 : 0);
  let totalUsageTokens = result.totalUsage?.totalTokens;
  let peakInputTokens = peakInputTokensOf(result);
  let diagnosedResult: typeof result | undefined;
  // A provider content filter can terminate a model response after it has already
  // transferred a resource and inspected the landing point (the Guangya movie
  // incident). One fresh turn gets the live sandbox state and a chance to perform
  // the mandatory flatten/mark/finish sequence. Never loop this recovery: a second
  // content filter remains an honest incomplete run rather than burning calls.
  if (result.finishReason === "content-filter") {
    diagnostics.recordReturnedDiagnostic(result);
    diagnosedResult = result;
    // The finish-only recovery below can only tidy up what already landed. With no
    // transfer attempted at all it has nothing to finish and could only end in a
    // false no-coverage (《出入平安》) — so fail loud and name the model instead.
    if (!(await request.sandbox.hasTransferEvidence())) {
      const fallback = await executeDeterministicFallback(request.sandbox, {
        movie: request.movie ?? false,
      });
      if (fallback.success) {
        const coverage = await request.sandbox.finish();
        return {
          text: `[Deterministic Fallback] 智能体回答被模型内容审查切断，已自动通过确定性规则${coverage.coverageMet ? "完成优质资源转存" : "执行转存（未完全覆盖）"}：${fallback.candidateTitle ?? ""}`,
          steps,
          coverage,
          stopReason: coverage.coverageMet ? "coverage_met" : "candidate_exhausted",
          diagnosticEvents,
        };
      }
      const blocked = new AgentContentFilterError();
      diagnostics.rememberFailure(blocked);
      throw blocked;
    }
    const remainingSteps = maxSteps - steps;
    if (remainingSteps > 0) {
      // Recovery may inspect, organize, mark, finish, or honestly report no
      // coverage. Search and transfer are deliberately absent: the current
      // sandbox is the evidence, and a retry must not duplicate side effects.
      const recoveryToolNames = new Set([
        "readSkill",
        "inspectStaging",
        "inspectTargetDir",
        "moveToSeason",
        "deleteFiles",
        "flattenMovie",
        "renameSubtitle",
        "markObtained",
        "finish",
        "reportNoCoverage",
      ]);
      if (!request.movie) recoveryToolNames.add("discardStaging");
      // A user request run must still be able to report its per-episode outcome — and to
      // identify an untagged message's episodes (finish is refused until it has). Neither
      // transfers anything: rejectCurrentSource only records the current file (or
      // declares there is none).
      if (request.sandbox.hasReplace?.()) {
        recoveryToolNames.add("reportReplacement");
        recoveryToolNames.add("rejectCurrentSource");
      }
      const recoveryTools = Object.fromEntries(
        Object.entries(tools).filter(([name]) => recoveryToolNames.has(name)),
      ) as ToolSet;
      try {
        const recoverySystem = injectSafetyPreamble(sanitizePromptText(request.system));
        const recoveryResult = await generateAgentTurn(
          `${recoverySystem}\n\n【恢复】上一次回答被模型内容过滤中断。请从当前 sandbox 的真实状态继续：只使用当前状态完成观察、整理、核对、markObtained 和 finish；不要重新搜索或重复转存。若没有可用落盘，按证据如实收尾。`,
          `${sanitizedPrompt}\n\nContinue the interrupted acquisition from the current sandbox state and reach an honest terminal action. Read the relevant skill section first. Do not search or transfer again; use only the current sandbox evidence and the recovery tools to finish the original task.`,
          recoveryTools,
          remainingSteps,
        );
        result = recoveryResult;
        steps += Math.max(
          recoveryResult.steps?.length ?? 0,
          recoveryResult.finishReason === "content-filter" ? 1 : 0,
        );
        const recoveryTokens = recoveryResult.totalUsage?.totalTokens;
        if (typeof recoveryTokens === "number") {
          totalUsageTokens = (totalUsageTokens ?? 0) + recoveryTokens;
        }
        const recoveryPeak = peakInputTokensOf(recoveryResult);
        if (typeof recoveryPeak === "number") {
          peakInputTokens = Math.max(peakInputTokens ?? 0, recoveryPeak);
        }
      } catch (recoveryError) {
        console.warn("[agent] content-filter recovery turn failed:", recoveryError);
        return {
          text: "",
          steps,
          coverage: await request.sandbox.finish(),
          stopReason: "model_error",
          ...(diagnosticEvents.length > 0 ? { diagnosticEvents } : {}),
        };
      }
    }
  }
  if (process.env.MEDIA_TRACK_AGENT_LOG === "1") {
    const total = totalUsageTokens;
    const perStep = total ? ` ~${Math.round(total / Math.max(steps, 1))}/step` : "";
    // peakContext = the maximum observed step input — the largest single-request
    // window usage that decides whether context condensation/compact is ever needed
    // (vs the 1M window). totalTokens above is the cumulative BILLED count, not window usage.
    const peak = peakInputTokens;
    const peakStr = peak ? ` peakContext=${peak}` : "";
    console.log(
      `[agent] loop done: steps=${steps} tokens=${total ?? "n/a"}${perStep}${peakStr} finish=${result.finishReason}`,
    );
  }
  const apiCallsSpent = request.apiCallCount?.();
  const stopReason = deriveLoopStopReason({
    steps: result.steps ?? [],
    ...(result.finishReason === undefined ? {} : { finishReason: result.finishReason }),
    stepLimit: maxSteps,
    ...(typeof apiCallsSpent === "number" ? { apiCallsSpent } : {}),
    ...(typeof request.hardBudget === "number" ? { hardBudget: request.hardBudget } : {}),
  });
  await diagnostics.recordFinalResult(result, stopReason, diagnosedResult, tools.viewResourceSnapshot);
  return {
    text: result.text,
    steps,
    coverage: await request.sandbox.finish(),
    stopReason,
    ...(diagnosticEvents.length > 0 ? { diagnosticEvents } : {}),
  };
}

// ── Agent memory reflection ─────────────────────────────────────────────────
export * from "./agent-reflection.js";
