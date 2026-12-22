import { episodeCodeFromFileName, episodeCodeNamesSeason, parseEpisodeCode } from "./episode-code.js";

export type EpisodeFileParseStatus = "exact" | "candidate" | "ambiguous" | "unmatched";

export interface EpisodeFileParseIdentity {
  status: EpisodeFileParseStatus;
  episodeCode: string | null;
  seasonNumber: number;
  episodeNumber: number | null;
  endEpisodeNumber?: number | undefined;
  /** 0-100；exact=100，紧凑中文候选=80，ambiguous/unmatched=0 */
  confidence: number;
  /** 文件名本身是否显式携带季号（SxxExx / 第N季） */
  explicitSeason: boolean;
  source: "standard" | "compact-chinese" | null;
  reason?: string | undefined;
}

export const EPISODE_PARSE_CONFIDENCE_THRESHOLD = 70;

const EXCLUDED_EPISODE_NUMBERS = new Set([480, 576, 720, 1080, 2160, 4320]);
const VIDEO_EXTENSION_PATTERN = /\.(?:mp4|mkv|avi|flv|ts|m2ts|mov|wmv|rmvb|rm|webm|m4v|mpg|mpeg|iso|3gp)$/i;
const CJK_CHAR_PATTERN = /[一-鿿]/;
const DATE_LIKE_PATTERN = /(?:19|20)\d{2}[-._/]\d{1,2}(?!\d)(?:[-._/]\d{1,2}(?!\d))?/;
const DASH_NUMBER_TOKEN_PATTERN = /[-–—]\s*(\d{1,4})(?:v\d+)?/g;
const SEASON_OR_DATE_FOLLOW_CHARS = new Set([..."季集话話年月日版部期代折分秒"]);

function isReliableEpisodeNumber(num: number): boolean {
  return (
    Number.isInteger(num) &&
    num > 0 &&
    !EXCLUDED_EPISODE_NUMBERS.has(num) &&
    !(num >= 1900 && num <= 2099)
  );
}

function isCjkChar(ch: string | undefined): boolean {
  return Boolean(ch && CJK_CHAR_PATTERN.test(ch));
}

interface DashNumberToken {
  number: number;
  dashIndex: number;
  endIndex: number;
}

function isInvalidTokenFollowingChar(maskedStem: string, endIndex: number): boolean {
  const nextChar = maskedStem[endIndex];
  if (nextChar && /[A-Za-z0-9]/.test(nextChar)) return true;
  return nextChar === "." && /\d/.test(maskedStem[endIndex + 1] ?? "");
}

function collectDashNumberTokens(maskedStem: string): DashNumberToken[] {
  const tokens: DashNumberToken[] = [];
  DASH_NUMBER_TOKEN_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DASH_NUMBER_TOKEN_PATTERN.exec(maskedStem)) !== null) {
    const numRaw = match[1];
    if (!numRaw) continue;
    const endIndex = match.index + match[0].length;
    if (isInvalidTokenFollowingChar(maskedStem, endIndex)) continue;
    tokens.push({
      number: Number(numRaw),
      dashIndex: match.index,
      endIndex,
    });
  }
  return tokens;
}

function rejectedIdentity(
  status: Exclude<EpisodeFileParseStatus, "exact" | "candidate">,
  reason: string,
  seasonNumber: number,
): EpisodeFileParseIdentity {
  return {
    status,
    episodeCode: null,
    seasonNumber,
    episodeNumber: null,
    confidence: 0,
    explicitSeason: false,
    source: null,
    reason,
  };
}

function compactCandidate(
  stem: string,
  maskedStem: string,
  token: DashNumberToken | undefined,
  fallbackSeason: number,
): EpisodeFileParseIdentity {
  if (!CJK_CHAR_PATTERN.test(stem)) {
    return rejectedIdentity("unmatched", "no-cjk-compact-episode-context", fallbackSeason);
  }

  if (!token) {
    return rejectedIdentity("unmatched", "no-dash-episode-candidate", fallbackSeason);
  }

  if (!isReliableEpisodeNumber(token.number)) {
    return rejectedIdentity("ambiguous", "excluded-number", fallbackSeason);
  }

  const yearPrefix = maskedStem.slice(Math.max(0, token.dashIndex - 4), token.dashIndex);
  if (/^(?:19|20)\d{2}$/.test(yearPrefix)) {
    return rejectedIdentity("ambiguous", "year-before-dash", fallbackSeason);
  }

  const boundaryChar = maskedStem[token.endIndex];
  if (boundaryChar !== undefined && !isCjkChar(boundaryChar)) {
    return rejectedIdentity("unmatched", "compact-episode-not-before-title-or-end", fallbackSeason);
  }
  if (boundaryChar !== undefined && SEASON_OR_DATE_FOLLOW_CHARS.has(boundaryChar)) {
    return rejectedIdentity("ambiguous", "season-or-date-follow-char", fallbackSeason);
  }

  const seasonPrefix = String(fallbackSeason).padStart(2, "0");
  return {
    status: "candidate",
    episodeCode: `S${seasonPrefix}E${String(token.number).padStart(2, "0")}`,
    seasonNumber: fallbackSeason,
    episodeNumber: token.number,
    confidence: 80,
    explicitSeason: false,
    source: "compact-chinese",
  };
}

/**
 * 可复用的文件名集号判定纯函数（扫描、播放回退、后续历史修复与详情共用）。
 *
 * - exact：现有标准规则（SxxExx、第N季/第N集、带空白动漫短横线、[02]、EP04、行首裸集号）；
 * - candidate：保守紧凑中文形式 `剧名-22标题`（横线后数字位于标题/扩展名前）；
 * - ambiguous：多候选数字、日期/年份/分辨率等冲突语境；
 * - unmatched：无法可靠确定集号。
 */
export function parseEpisodeFileIdentity(
  name: string,
  options?: { fallbackSeason?: number | undefined },
): EpisodeFileParseIdentity {
  const fallbackSeason = options?.fallbackSeason ?? 1;
  const baseName = name.split(/[\\/]/).filter(Boolean).pop() ?? name;
  const exactCode = episodeCodeFromFileName(baseName, fallbackSeason);
  if (exactCode) {
    const parsed = parseEpisodeCode(exactCode);
    if (parsed) {
      return {
        status: "exact",
        episodeCode: exactCode,
        seasonNumber: parsed.seasonNumber,
        episodeNumber: parsed.episodeNumber,
        ...(parsed.endEpisodeNumber !== undefined
          ? { endEpisodeNumber: parsed.endEpisodeNumber }
          : {}),
        confidence: 100,
        explicitSeason: episodeCodeNamesSeason(baseName),
        source: "standard",
      };
    }
  }

  const stem = baseName.replace(VIDEO_EXTENSION_PATTERN, "");
  const maskedStem = stem.replace(/\[[^\]]*\]|\([^)]*\)|\{[^}]*\}/g, (match) =>
    " ".repeat(match.length),
  );

  const tokens = collectDashNumberTokens(maskedStem);
  if (tokens.length > 1) {
    return rejectedIdentity("ambiguous", "multiple-dash-candidates", fallbackSeason);
  }
  if (DATE_LIKE_PATTERN.test(maskedStem)) {
    return rejectedIdentity("ambiguous", "date-like-context", fallbackSeason);
  }

  return compactCandidate(stem, maskedStem, tokens[0], fallbackSeason);
}

export interface LibraryEpisodeFileMatch {
  accepted: boolean;
  episodeNumber: number | null;
  parse: EpisodeFileParseIdentity;
  reason?: string | undefined;
}

/**
 * 读取侧集号护栏/历史污染修正纯函数：
 * 仅在同一季内按可靠文件名映射集号（不跨季、不猜播），供未追踪回退与后续历史修复复用。
 */
export function resolveLibraryEpisodeFileMatch(input: {
  fileName: string;
  seasonNumber: number;
  mediaType: "tv" | "anime";
}): LibraryEpisodeFileMatch {
  const parse = parseEpisodeFileIdentity(input.fileName, {
    fallbackSeason: input.seasonNumber,
  });

  if (input.mediaType === "anime") {
    // 动漫仅接受文件名显式携带季集映射的证据，避免绝对集数被当同号精确集。
    if (parse.status !== "exact" || !parse.explicitSeason) {
      return {
        accepted: false,
        episodeNumber: null,
        parse,
        reason: "anime-requires-explicit-season-mapping",
      };
    }
  } else if (parse.status !== "exact" && parse.status !== "candidate") {
    return {
      accepted: false,
      episodeNumber: null,
      parse,
      reason: `parse-${parse.status}`,
    };
  }

  if (parse.confidence < EPISODE_PARSE_CONFIDENCE_THRESHOLD || parse.episodeNumber === null) {
    return {
      accepted: false,
      episodeNumber: null,
      parse,
      reason: "low-confidence",
    };
  }

  // 不跨季：文件名显式季号与所在季不一致时拒绝，而不是映射到另一季。
  if (parse.explicitSeason && parse.seasonNumber !== input.seasonNumber) {
    return {
      accepted: false,
      episodeNumber: null,
      parse,
      reason: "season-mismatch",
    };
  }

  return {
    accepted: true,
    episodeNumber: parse.episodeNumber,
    parse,
  };
}
