/**
 * 单轮结构化 LLM 升级器（替代开放式 60 步 ReAct 工具循环）。
 *
 * 复用 `ai@6` 原生 `Output.object` + `zod`，只在 Rule-First Fast Path 未命中或
 * 存在高分歧义时发起 1 次有界调用：
 *   1. `suggestAlternateKeywords`：0 命中 / 未覆盖时产出 1–3 个更易命中的别名/检索词；
 *   2. `pickAmbiguousCandidate`：仅向模型展示 Top-10 候选标题与分值摘要，强校验返回 ID 必须来自候选集。
 */

import { generateText, Output, type LanguageModel } from "ai";
import { z } from "zod";

/** 升级进入 ReAct Agent 循环时的建议步数上限（保留 DEFAULT_MAX_STEPS=60 兼容长尾契约）。 */
export const ESCALATION_MAX_STEPS = 15;

export const KeywordEscalationSchema = z.object({
  keywords: z.array(z.string().min(1).max(60)).max(6),
  reason: z.string().max(160),
});

export const CandidatePickEscalationSchema = z.object({
  selectedCandidateId: z.string().nullable(),
  confidence: z.enum(["high", "medium", "low"]),
  reason: z.string().max(160),
});

export async function suggestAlternateKeywords(input: {
  model: LanguageModel;
  title: string;
  aliases?: readonly string[] | undefined;
  year?: number | undefined;
  movie: boolean;
  previousKeywords?: readonly string[] | undefined;
  signal?: AbortSignal | undefined;
}): Promise<{ keywords: string[]; reason: string }> {
  const seen = new Set(
    [input.title, ...(input.previousKeywords ?? [])].map((s) => s.trim().toLowerCase()).filter(Boolean),
  );
  try {
    const result = await generateText({
      model: input.model,
      output: Output.object({ schema: KeywordEscalationSchema }),
      system:
        "你是影视资源检索专家。仅输出 1~3 个在中文网盘检索中最容易命中的简短片名变体（官方译名/原名/常用简称/繁体名），禁止附加年份或废话。",
      prompt: JSON.stringify({
        title: input.title,
        aliases: input.aliases ?? [],
        year: input.year ?? null,
        kind: input.movie ? "movie" : "tv",
        alreadyTried: input.previousKeywords ?? [],
      }),
      ...(input.signal ? { abortSignal: input.signal } : {}),
    });
    const unique = result.output.keywords
      .map((k) => k.trim())
      .filter((k) => k.length > 0 && !seen.has(k.toLowerCase()));
    return { keywords: unique.slice(0, 3), reason: result.output.reason };
  } catch (err) {
    return {
      keywords: [],
      reason: `escalation_failed:${err instanceof Error ? err.message.slice(0, 80) : "unknown"}`,
    };
  }
}

export interface EscalationCandidateSummary {
  id: string;
  title: string;
  score: number;
  reasons: readonly string[];
}

export async function pickAmbiguousCandidate(input: {
  model: LanguageModel;
  title: string;
  aliases?: readonly string[] | undefined;
  year?: number | undefined;
  movie: boolean;
  candidates: readonly EscalationCandidateSummary[];
  signal?: AbortSignal | undefined;
}): Promise<{ selectedCandidateId: string | null; confidence: "high" | "medium" | "low"; reason: string }> {
  const top = input.candidates.slice(0, 10);
  if (top.length === 0) {
    return { selectedCandidateId: null, confidence: "low", reason: "no_candidates" };
  }
  const allowedIds = new Set(top.map((c) => c.id));
  try {
    const result = await generateText({
      model: input.model,
      output: Output.object({ schema: CandidatePickEscalationSchema }),
      system:
        "你是影视资源甄别专家。只允许从给定候选列表中选择最匹配目标作品的一个 id；若都不匹配或可能是错片/预告/合集错季，返回 selectedCandidateId: null。",
      prompt: JSON.stringify({
        target: {
          title: input.title,
          aliases: input.aliases ?? [],
          year: input.year ?? null,
          kind: input.movie ? "movie" : "tv",
        },
        candidates: top,
      }),
      ...(input.signal ? { abortSignal: input.signal } : {}),
    });
    const id = result.output.selectedCandidateId;
    if (id !== null && !allowedIds.has(id)) {
      return { selectedCandidateId: null, confidence: "low", reason: "hallucinated_candidate_id" };
    }
    return {
      selectedCandidateId: id,
      confidence: result.output.confidence,
      reason: result.output.reason,
    };
  } catch (err) {
    return {
      selectedCandidateId: null,
      confidence: "low",
      reason: `escalation_failed:${err instanceof Error ? err.message.slice(0, 80) : "unknown"}`,
    };
  }
}
