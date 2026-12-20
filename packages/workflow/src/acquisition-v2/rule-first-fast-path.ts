/**
 * Rule-First, LLM-Escalation 执行策略与置信度门控。
 *
 * 目标：将确定性规则引擎从「503/审查崩溃兜底」提升为默认 Fast Path——
 *   - 常规高置信命中（片名+年份+清晰度+无毒无预告）直接 1 步入库、0 Token、跳过 Reflection；
 *   - 复杂/歧义/未命中/替代请求自动无缝升级给 LLM Agent。
 *
 * 可通过环境变量 MEDIA_TRACK_ACQUISITION_MODE=agent-first 一键切回旧模式。
 */

import {
  executeDeterministicFallback,
  explainCandidateScore,
  type CandidateLike,
  type PackArbitrationContext,
} from "./deterministic-selector.js";
import type { AcquisitionAgentResult } from "./agent-loop.js";
import type { ResourceSnapshotV2 } from "./fake-provider.js";
import type { TaskSandbox } from "./sandbox.js";

export type AcquisitionExecutionMode = "rule-first" | "agent-first";

export const FAST_PATH_MIN_SCORE = 50;

export function resolveAcquisitionExecutionMode(
  explicit?: AcquisitionExecutionMode,
  env: Record<string, string | undefined> = process.env,
): AcquisitionExecutionMode {
  if (explicit === "rule-first" || explicit === "agent-first") return explicit;
  const raw = env["MEDIA_TRACK_ACQUISITION_MODE"]?.trim().toLowerCase();
  if (raw === "agent-first" || raw === "agent") return "agent-first";
  return "rule-first";
}

function normalizeMatchText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[\s._\-:：·•,，。！？!?()（）[\]【】《》/\\]/g, "");
}

function matchesAnyTargetTitle(candidateTitle: string, titles: readonly string[]): boolean {
  const normCand = normalizeMatchText(candidateTitle);
  if (!normCand) return false;
  return titles.some((t) => {
    const normTitle = normalizeMatchText(t);
    return normTitle.length >= 2 && normCand.includes(normTitle);
  });
}

function matchesMovieYear(candidateTitle: string, targetYear: number): boolean {
  if (!Number.isInteger(targetYear) || targetYear < 1900) return true;
  const years = [...candidateTitle.matchAll(/(?:^|[^\d])((?:19|20)\d{2})(?:[^\d]|$)/g)]
    .map((m) => Number(m[1]))
    .filter((y) => y >= 1900 && y <= 2100);
  if (years.length === 0) return true;
  return years.some((y) => Math.abs(y - targetYear) <= 1);
}

export interface FastPathEvaluation {
  eligible: boolean;
  snapshotId?: string;
  candidateId?: string;
  candidateTitle?: string;
  score?: number;
  reasons: string[];
  skipReason?: string;
}

function pickBestFastPathCandidate(input: {
  allCandidates: ReadonlyArray<{ snapshotId: string; candidate: CandidateLike }>;
  targetTitles: readonly string[];
  year: number;
  movie: boolean;
  quality: string;
  minScore: number;
  packContext: PackArbitrationContext | undefined;
}): { snapshotId: string; candidate: CandidateLike; score: number; reasons: string[] } | null {
  let best: { snapshotId: string; candidate: CandidateLike; score: number; reasons: string[] } | null = null;
  for (const item of input.allCandidates) {
    if (!matchesAnyTargetTitle(item.candidate.title, input.targetTitles)) continue;
    if (input.movie && !matchesMovieYear(item.candidate.title, input.year)) continue;
    const breakdown = explainCandidateScore(item.candidate, input.quality, input.packContext);
    if (breakdown.rejectedReason || breakdown.score < input.minScore) continue;
    if (!best || breakdown.score > best.score) {
      best = { snapshotId: item.snapshotId, candidate: item.candidate, score: breakdown.score, reasons: breakdown.reasons };
    }
  }
  return best;
}

export function evaluateFastPathEligibility(input: {
  snapshots: readonly ResourceSnapshotV2[];
  title: string;
  aliases?: readonly string[] | undefined;
  year?: number | undefined;
  movie: boolean;
  qualityPreference?: string | undefined;
  stagingRecovery?: boolean | undefined;
  hasUserRequest?: boolean | undefined;
  packContext?: PackArbitrationContext | undefined;
  minScore?: number | undefined;
}): FastPathEvaluation {
  if (input.stagingRecovery) return { eligible: false, reasons: [], skipReason: "staging_recovery" };
  if (input.hasUserRequest) return { eligible: false, reasons: [], skipReason: "user_request_replace" };
  const allCandidates = input.snapshots.flatMap((snap) =>
    snap.candidates.map((candidate) => ({ snapshotId: snap.id, candidate })),
  );
  if (allCandidates.length === 0) return { eligible: false, reasons: [], skipReason: "no_prefetched_candidates" };

  const best = pickBestFastPathCandidate({
    allCandidates,
    targetTitles: [input.title, ...(input.aliases ?? [])].filter((t) => t.trim().length > 0),
    year: input.year ?? 0,
    movie: input.movie,
    quality: input.qualityPreference ?? "1080p",
    minScore: input.minScore ?? FAST_PATH_MIN_SCORE,
    packContext: input.packContext,
  });
  if (!best) return { eligible: false, reasons: [], skipReason: "no_high_confidence_match" };
  return {
    eligible: true,
    snapshotId: best.snapshotId,
    candidateId: best.candidate.id,
    candidateTitle: best.candidate.title,
    score: best.score,
    reasons: best.reasons,
  };
}

export interface RuleFirstFastPathResult extends AcquisitionAgentResult {
  fastPath: true;
  fastPathReasons: string[];
}

export async function tryOrchestratorFastPath(input: {
  executionMode?: AcquisitionExecutionMode | undefined;
  sandbox: TaskSandbox;
  target: {
    kind: "movie" | "tv";
    title: string;
    aliases?: readonly string[] | undefined;
    year?: number | undefined;
    qualityPreference?: string | undefined;
    seasons?: readonly number[] | undefined;
    missingEpisodes?: readonly string[] | undefined;
  };
  stagingRecovery?: boolean | undefined;
  hasUserRequest?: boolean | undefined;
}): Promise<RuleFirstFastPathResult | null> {
  if (input.executionMode !== "rule-first") return null;
  const movie = input.target.kind === "movie";
  const missingCount = input.target.missingEpisodes?.length ?? 0;
  return tryRuleFirstFastPath({
    sandbox: input.sandbox,
    title: input.target.title,
    aliases: input.target.aliases,
    year: input.target.year,
    movie,
    season: movie ? undefined : input.target.seasons?.[0],
    qualityPreference: input.target.qualityPreference,
    stagingRecovery: input.stagingRecovery,
    hasUserRequest: input.hasUserRequest,
    ...(missingCount > 0 ? { packContext: { missingEpisodesCount: missingCount, totalEpisodesCount: Math.max(missingCount, 12) } } : {}),
  });
}

export async function tryRuleFirstFastPath(input: {
  sandbox: TaskSandbox;
  title: string;
  aliases?: readonly string[] | undefined;
  year?: number | undefined;
  movie: boolean;
  season?: number | undefined;
  qualityPreference?: string | undefined;
  stagingRecovery?: boolean | undefined;
  hasUserRequest?: boolean | undefined;
  packContext?: PackArbitrationContext | undefined;
}): Promise<RuleFirstFastPathResult | null> {
  const snapshots = input.sandbox.getObservedSnapshots?.() ?? [];
  const verdict = evaluateFastPathEligibility({
    snapshots,
    title: input.title,
    aliases: input.aliases,
    year: input.year,
    movie: input.movie,
    qualityPreference: input.qualityPreference,
    stagingRecovery: input.stagingRecovery,
    hasUserRequest: input.hasUserRequest,
    packContext: input.packContext,
  });
  if (!verdict.eligible || !verdict.snapshotId || !verdict.candidateId) {
    return null;
  }

  const outcome = await executeDeterministicFallback(input.sandbox, {
    movie: input.movie,
    qualityPreference: input.qualityPreference ?? "1080p",
    keyword: input.title,
    ...(input.season === undefined ? {} : { season: input.season }),
    ...(input.packContext === undefined ? {} : { packContext: input.packContext }),
    preferredCandidate: {
      snapshotId: verdict.snapshotId,
      candidateId: verdict.candidateId,
    },
  });
  if (!outcome.success) return null;

  const coverage = await input.sandbox.finish();
  if (!coverage.coverageMet) return null;

  const reasonSummary = verdict.reasons.join(", ");
  return {
    text: `[Rule-First Fast Path] 规则引擎高置信命中并完成入库（0 Token，score=${verdict.score ?? 0}${reasonSummary ? `，${reasonSummary}` : ""}）：${outcome.candidateTitle ?? verdict.candidateTitle ?? ""}`,
    steps: 1,
    coverage,
    stopReason: "coverage_met",
    fastPath: true,
    fastPathReasons: verdict.reasons,
  };
}
