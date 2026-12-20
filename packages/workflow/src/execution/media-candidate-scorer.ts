/**
 * 统一确定性候选评分器（对标 Sonarr / TRaSH Guides Custom Formats）。
 *
 * 复用：
 *   - `parseMediaFileName`（anitomy + PTN addHandler + 中文正则层）
 *   - `arbitrateReleasePack`（缺集/整季包裁决）
 * 输出完全可解释的 `breakdown: [{ rule, delta }]`，供 Fast Path、Dry-Run 预览与规则筛选共用。
 */

import { parseMediaFileName, type MediaFileNameParse } from "../providers/media-title-parser.js";
import { arbitrateReleasePack } from "./pack-episode-arbitrator.js";

export interface ScoreBreakdownItem {
  rule: string;
  delta: number;
}

export interface UnifiedCandidateScore {
  score: number;
  parsed: MediaFileNameParse;
  breakdown: ScoreBreakdownItem[];
  rejectedReason?: "poison_or_archive" | "trailer_or_sample" | "low_score" | undefined;
}

export interface UnifiedScorerInput {
  title: string;
  qualityPreference?: string | undefined;
  sizeBytes?: number | undefined;
  seeders?: number | undefined;
  missingEpisodesCount?: number | undefined;
  totalEpisodesCount?: number | undefined;
}

const POISON_RE = /(?:解压密码|有密码|带密码|密码在|password|解压码|\.(?:exe|bat|cmd|apk|iso|scr)\b|最新网址|澳门|博彩|荷官|发布页)/i;
const ARCHIVE_RE = /\.(?:rar|zip|7z)\b/i;
const VIDEO_HINT_RE = /(?:mkv|mp4|avi|ts|mov)/i;
const NEGATIVE_RE = /(?:trailer|预告|sample|花絮)/i;
const MIN_REASONABLE_VIDEO_BYTES = 100 * 1024 * 1024;

const RESOLUTION_TABLE: Record<string, Record<string, number>> = {
  "4K": { "2160p": 60, "1080p": 40, "720p": 20 },
  "1080p": { "1080p": 60, "2160p": 45, "720p": 20 },
  DEFAULT: { "2160p": 50, "1080p": 40, "720p": 20 },
};

const SOURCE_BONUS: Record<string, number> = {
  Remux: 18,
  BluRay: 15,
  "WEB-DL": 10,
  WEBRip: 6,
};

function addRule(breakdown: ScoreBreakdownItem[], rule: string, delta: number): number {
  if (delta !== 0) breakdown.push({ rule, delta });
  return delta;
}

function deriveRejection(score: number, poisonPenalty: number, negPenalty: number): UnifiedCandidateScore["rejectedReason"] {
  if (poisonPenalty <= -500) return "poison_or_archive";
  if (negPenalty <= -100) return "trailer_or_sample";
  if (score <= -100) return "low_score";
  return undefined;
}

function scorePoisonAndNegative(
  raw: string,
  sizeBytes: number | undefined,
  breakdown: ScoreBreakdownItem[],
): { negPenalty: number; poisonPenalty: number } {
  const negPenalty = NEGATIVE_RE.test(raw) ? addRule(breakdown, "trailer_or_sample", -100) : 0;
  let poisonPenalty = 0;
  if (POISON_RE.test(raw)) poisonPenalty += addRule(breakdown, "poison", -1000);
  else if (ARCHIVE_RE.test(raw) && !VIDEO_HINT_RE.test(raw)) poisonPenalty += addRule(breakdown, "archive_only", -500);
  if (typeof sizeBytes === "number" && sizeBytes > 0 && sizeBytes < MIN_REASONABLE_VIDEO_BYTES) {
    poisonPenalty += addRule(breakdown, "too_small", -200);
  }
  return { negPenalty, poisonPenalty };
}

function scoreQualityAndSub(
  parsed: MediaFileNameParse,
  qualityPreference: string | undefined,
  breakdown: ScoreBreakdownItem[],
): number {
  const resTable = RESOLUTION_TABLE[qualityPreference ?? "1080p"] ?? RESOLUTION_TABLE["DEFAULT"]!;
  let total = parsed.resolution ? addRule(breakdown, `res:${parsed.resolution}`, resTable[parsed.resolution] ?? 0) : 0;
  if (parsed.quality && SOURCE_BONUS[parsed.quality]) {
    total += addRule(breakdown, `src:${parsed.quality}`, SOURCE_BONUS[parsed.quality]!);
  }
  if (parsed.hasChineseSub) total += addRule(breakdown, "zh_sub", 15);
  return total;
}

function scoreMetaAndPack(input: UnifiedScorerInput, raw: string, breakdown: ScoreBreakdownItem[]): number {
  let total = 0;
  if (typeof input.seeders === "number" && input.seeders > 0) {
    total += addRule(breakdown, "seeders", Math.min(input.seeders * 2, 20));
  }
  if (typeof input.sizeBytes === "number") {
    const gb = input.sizeBytes / 1024 ** 3;
    if (gb >= 1 && gb <= 60) total += addRule(breakdown, "size_sane", 10);
  }
  if (
    typeof input.totalEpisodesCount === "number" &&
    input.totalEpisodesCount > 0 &&
    typeof input.missingEpisodesCount === "number"
  ) {
    const verdict = arbitrateReleasePack({
      resourceName: raw,
      missingEpisodesCount: input.missingEpisodesCount,
      totalEpisodesCount: input.totalEpisodesCount,
    });
    total += addRule(breakdown, "pack_arbitration", verdict.scoreModifier);
  }
  return total;
}

export function scoreMediaCandidate(input: UnifiedScorerInput): UnifiedCandidateScore {
  const raw = input.title || "";
  const parsed = parseMediaFileName(raw);
  const breakdown: ScoreBreakdownItem[] = [];
  const { negPenalty, poisonPenalty } = scorePoisonAndNegative(raw, input.sizeBytes, breakdown);
  const score =
    negPenalty +
    poisonPenalty +
    scoreQualityAndSub(parsed, input.qualityPreference, breakdown) +
    scoreMetaAndPack(input, raw, breakdown);
  const rejectedReason = deriveRejection(score, poisonPenalty, negPenalty);
  return { score, parsed, breakdown, ...(rejectedReason ? { rejectedReason } : {}) };
}
