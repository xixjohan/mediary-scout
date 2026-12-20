/**
 * AI 智能影视匹配与批量元数据识别服务 (AI Media Matcher)
 *
 * 采用 Prompt-Batching 策略（每批 15 项），调用结构化 LLM 提取纯净片名与检索关键词，
 * 并结合规则责任链与 TMDB 权威库进行双重校准与批量对齐。
 */

import { generateText, Output } from "ai";
import type { LanguageModel } from "ai";
import { z } from "zod";
import { mapWithConcurrency } from "@media-track/shared";
import type {
  BatchRematchItemResult,
  BatchRematchResponse,
  LibraryMediaItem,
} from "@media-track/contracts";
import type { MediaSearchCandidate } from "../domain/search-view.js";
import type { SqliteMediaLibraryRepository } from "../persistence/sqlite/sqlite-media-library.js";
import type { TmdbSearchProvider } from "../providers/tmdb-provider.js";
import { parseTitleWithChain } from "../domain/title-parse-chain.js";

export interface AiMatchTargetItem {
  id: string;
  rawTitle: string;
  sampleFiles?: string[];
  mediaType?: "movie" | "tv";
}

export interface AiMatchOptions {
  model: LanguageModel;
  repo: SqliteMediaLibraryRepository;
  tmdbProvider: TmdbSearchProvider;
  items: AiMatchTargetItem[];
  signal?: AbortSignal;
}

const ParsedAiResultSchema = z.object({
  id: z.string().min(1),
  standardTitle: z.string().min(1),
  originalTitle: z.string().optional(),
  year: z.number().int().min(1880).max(2100).nullable().optional(),
  seasonNumber: z.number().int().positive().optional(),
  mediaType: z.enum(["movie", "tv"]).optional(),
  suggestedQuery: z.string().optional(),
});

type ParsedAiResult = z.infer<typeof ParsedAiResultSchema>;

function stripMarkdownFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(trimmed);
  return fenced?.[1]?.trim() ?? trimmed;
}

/**
 * Safely extract and parse the first balanced JSON array from LLM output,
 * ignoring stray brackets inside string literals or surrounding prose.
 */
function extractJsonArray(raw: string): unknown[] | null {
  const cleaned = stripMarkdownFences(raw);
  try {
    const direct: unknown = JSON.parse(cleaned);
    if (Array.isArray(direct)) return direct;
  } catch {
    // Fall through to balanced bracket scanner
  }

  for (let start = cleaned.indexOf("["); start !== -1; start = cleaned.indexOf("[", start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < cleaned.length; i++) {
      const ch = cleaned[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "[") {
        depth += 1;
      } else if (ch === "]") {
        depth -= 1;
        if (depth === 0) {
          const slice = cleaned.slice(start, i + 1);
          try {
            const parsed: unknown = JSON.parse(slice);
            if (Array.isArray(parsed)) return parsed;
          } catch {
            // Try the next opening bracket
          }
          break;
        }
      }
    }
  }
  return null;
}

const AI_PARSER_SYSTEM_PROMPT = `你是一个专业的影视与动漫元数据解析专家。
从给定的杂乱网盘文件名或文件夹名中，剔除发版组标签、压制参数、字幕组标签、各种杂音，提取出纯净的标准片名、年份、季度编号以及针对 TMDB 检索最有效率的关键词。
输出必须是严格的 JSON 数组，禁止任何 markdown 标签或多余解释文字。
JSON 数组每个元素格式：
{
  "id": "与输入的 id 严格一致",
  "standardTitle": "标准中文片名 (如 奥本海默 或 某科学的超电磁炮T)",
  "originalTitle": "原始片名 (如 Oppenheimer)",
  "year": 2023,
  "seasonNumber": 1,
  "mediaType": "movie 或 tv",
  "suggestedQuery": "最适合在 TMDB 检索的核心关键词 (如 某科学的超电磁炮)"
}`;

const ParsedAiBatchSchema = z.object({
  items: z.array(ParsedAiResultSchema),
});

async function parseBatchWithAi(
  model: LanguageModel,
  slice: AiMatchTargetItem[],
  signal?: AbortSignal,
): Promise<Map<string, ParsedAiResult>> {
  const aiParsedMap = new Map<string, ParsedAiResult>();
  const promptItems = slice.map((item) => ({
    id: item.id,
    rawTitle: item.rawTitle,
    sampleFiles: item.sampleFiles?.slice(0, 3) || [],
    mediaType: item.mediaType || "movie",
  }));
  try {
    const result = await generateText({
      model,
      output: Output.object({ schema: ParsedAiBatchSchema }),
      system: AI_PARSER_SYSTEM_PROMPT,
      prompt: JSON.stringify(promptItems),
      ...(signal ? { abortSignal: signal } : {}),
    });
    for (const entry of result.output.items) {
      aiParsedMap.set(entry.id, entry);
    }
    return aiParsedMap;
  } catch {
    // Compatible proxy without JSON schema mode → fall back to raw text extraction
  }
  try {
    const { text } = await generateText({
      model,
      system: AI_PARSER_SYSTEM_PROMPT,
      prompt: JSON.stringify(promptItems),
      ...(signal ? { abortSignal: signal } : {}),
    });

    const rawArray = extractJsonArray(text);
    if (rawArray) {
      for (const entry of rawArray) {
        const validated = ParsedAiResultSchema.safeParse(entry);
        if (validated.success) {
          aiParsedMap.set(validated.data.id, validated.data);
        }
      }
    }
  } catch (err) {
    console.warn("[AiMediaMatcher] LLM 批量解析异常，将降级使用规则链匹配:", err);
  }
  return aiParsedMap;
}

function resolveSearchTarget(
  item: AiMatchTargetItem,
  existing: LibraryMediaItem,
  aiInfo?: ParsedAiResult,
): { queryTitle: string; queryYear: number | null | undefined; queryType: "movie" | "tv" } {
  let queryTitle = aiInfo?.suggestedQuery || aiInfo?.standardTitle;
  let queryYear = aiInfo?.year ?? existing.releaseYear;
  const queryType = (aiInfo?.mediaType || existing.mediaType || "movie") as "movie" | "tv";

  if (!queryTitle) {
    const ruleParsed = parseTitleWithChain({ folderName: item.rawTitle });
    if (ruleParsed && ruleParsed.title) {
      queryTitle = ruleParsed.title;
      if (ruleParsed.year) queryYear = ruleParsed.year;
    } else {
      queryTitle = item.rawTitle.replace(/[._\[\]()（）]/g, " ").trim();
    }
  }

  return { queryTitle: queryTitle || item.rawTitle || "Untitled", queryYear, queryType };
}

function normalizeMatchTitle(title: string): string {
  return title.toLowerCase().replace(/[\s\-_:：·.。,，!！?？()（）\[\]【】]/g, "");
}

function titlesMatchExactly(candidate: MediaSearchCandidate, targetTitle: string): boolean {
  const normTarget = normalizeMatchTitle(targetTitle);
  if (!normTarget) return false;
  return (
    normalizeMatchTitle(candidate.title) === normTarget ||
    normalizeMatchTitle(candidate.originalTitle) === normTarget
  );
}

function pickBestCandidate(
  candidates: MediaSearchCandidate[],
  queryType: "movie" | "tv",
  targetYear: number | null | undefined,
  queryTitle: string,
): { candidate: MediaSearchCandidate; confident: boolean } | undefined {
  const typeMatched = candidates.filter((c) => c.mediaType === queryType);
  if (typeMatched.length === 0) return undefined;

  if (targetYear) {
    const exactYear = typeMatched.filter((r) => r.year === targetYear);
    if (exactYear.length > 0) {
      const exactTitle = exactYear.find((r) => titlesMatchExactly(r, queryTitle));
      if (exactTitle) return { candidate: exactTitle, confident: true };
      return { candidate: exactYear[0]!, confident: exactYear.length === 1 };
    }
    const nearYear = typeMatched.filter((r) => r.year && Math.abs(r.year - targetYear) <= 1);
    if (nearYear.length > 0) {
      const exactTitle = nearYear.find((r) => titlesMatchExactly(r, queryTitle));
      if (exactTitle) return { candidate: exactTitle, confident: true };
      return { candidate: nearYear[0]!, confident: nearYear.length === 1 };
    }
    // Never blindly fall back to a candidate with a mismatched year.
    return undefined;
  }

  const exactTitleMatches = typeMatched.filter((r) => titlesMatchExactly(r, queryTitle));
  if (exactTitleMatches.length === 1) {
    return { candidate: exactTitleMatches[0]!, confident: true };
  }
  return { candidate: exactTitleMatches[0] ?? typeMatched[0]!, confident: false };
}

async function matchSingleMediaItem(
  item: AiMatchTargetItem,
  existing: LibraryMediaItem,
  aiInfo: ParsedAiResult | undefined,
  repo: SqliteMediaLibraryRepository,
  tmdbProvider: TmdbSearchProvider,
): Promise<BatchRematchItemResult> {
  const { queryTitle, queryYear, queryType } = resolveSearchTarget(item, existing, aiInfo);

  try {
    const searchResults = await tmdbProvider.searchMedia({ query: queryTitle });
    const picked = pickBestCandidate(searchResults, queryType, queryYear, queryTitle);

    if (!picked) {
      return {
        id: item.id,
        success: false,
        error: `TMDB 未搜寻到与「${queryTitle}」(${queryType}${queryYear ? `, ${queryYear}` : ""}) 匹配的影视`,
      };
    }

    const top = picked.candidate;
    const updated = repo.upsertMediaItem({
      ...existing,
      tmdbId: top.tmdbId,
      mediaType: top.mediaType || queryType,
      title: top.title || existing.title,
      originalTitle: top.originalTitle || existing.originalTitle,
      releaseYear: top.year ?? existing.releaseYear,
      overview: top.overview ?? existing.overview,
      posterPath: top.posterPath ?? existing.posterPath,
      backdropPath: top.backdropPath ?? existing.backdropPath,
      rating: top.voteAverage ?? existing.rating,
      genres: existing.genres,
      isMetadataLocked: picked.confident,
      reviewStatus: picked.confident ? "auto_accepted" : "needs_review",
    });

    return {
      id: item.id,
      success: true,
      title: updated.title,
      tmdbId: updated.tmdbId ?? undefined,
    };
  } catch (err: unknown) {
    return {
      id: item.id,
      success: false,
      error: err instanceof Error ? err.message : "匹配失败",
    };
  }
}

const TMDB_MATCH_CONCURRENCY = 3;

export async function matchMediaItemsWithAi(options: AiMatchOptions): Promise<BatchRematchResponse> {
  const { model, repo, tmdbProvider, items, signal } = options;
  if (items.length === 0) {
    return { total: 0, succeeded: 0, failed: 0, results: [] };
  }

  const results: BatchRematchItemResult[] = [];
  const BATCH_SIZE = 15;

  for (let offset = 0; offset < items.length; offset += BATCH_SIZE) {
    if (signal?.aborted) break;

    const slice = items.slice(offset, offset + BATCH_SIZE);
    const aiParsedMap = await parseBatchWithAi(model, slice, signal);

    const sliceResults = await mapWithConcurrency(
      slice,
      TMDB_MATCH_CONCURRENCY,
      async (item): Promise<BatchRematchItemResult> => {
        if (signal?.aborted) {
          return { id: item.id, success: false, error: "任务已取消" };
        }
        const existing = repo.getMediaItem(item.id);
        if (!existing) {
          return { id: item.id, success: false, error: "条目不存在" };
        }

        return matchSingleMediaItem(
          item,
          existing,
          aiParsedMap.get(item.id),
          repo,
          tmdbProvider,
        );
      },
    );
    results.push(...sliceResults);
  }

  const succeeded = results.filter((r) => r.success).length;
  return {
    total: results.length,
    succeeded,
    failed: results.length - succeeded,
    results,
  };
}
