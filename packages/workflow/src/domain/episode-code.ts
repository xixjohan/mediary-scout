/** 去掉文件名里不允许的字符，避免不同网盘之间的兼容性问题。 */
export function sanitizeFileSegment(name: string): string {
  return name
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The episode-identity contract between storage listings and workflow state:
 * a file is "visible" as an episode exactly when its FILE NAME alone exposes
 * an episode code. Path context (season folders) does not survive moves, so
 * anything the workflow lands in a canonical season directory must carry its
 * code in the name.
 */

const NON_EPISODE_NUMBERS = new Set([480, 576, 720, 1080, 2160, 4320]);

function isLikelyYear(num: number): boolean {
  return num >= 1900 && num <= 2099;
}

function isValidEpisodeNumber(num: number): boolean {
  return num > 0 && !NON_EPISODE_NUMBERS.has(num) && !isLikelyYear(num);
}

function matchStandardSeasonEpisode(name: string): string | null {
  const match = /[Ss](\d{1,2})[Ee](\d{1,4})(?:\s*[-–~]\s*[Ee]?(\d{1,4})|[Ee](\d{1,4}))?(?![0-9A-Za-z])/i.exec(name);
  if (match?.[1] && match[2]) {
    const season = match[1].padStart(2, "0");
    const firstEp = match[2].padStart(2, "0");
    const secondEpRaw = match[3] ?? match[4];
    if (secondEpRaw) {
      const firstNum = Number(match[2]);
      const secondNum = Number(secondEpRaw);
      if (secondNum > firstNum && isValidEpisodeNumber(secondNum)) {
        return `S${season}E${firstEp}-E${secondEpRaw.padStart(2, "0")}`;
      }
    }
    return `S${season}E${firstEp}`;
  }
  return null;
}

const CN_DIGIT_MAP: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

function parseChineseOrArabicNumber(raw: string): number | null {
  if (/^\d+$/.test(raw)) {
    const n = Number(raw);
    return Number.isSafeInteger(n) ? n : null;
  }
  if (raw === "十") return 10;
  if (raw.includes("十")) {
    const [tensRaw, onesRaw] = raw.split("十");
    const tens = tensRaw ? (CN_DIGIT_MAP[tensRaw] ?? NaN) : 1;
    const ones = onesRaw ? (CN_DIGIT_MAP[onesRaw] ?? NaN) : 0;
    const total = tens * 10 + ones;
    return Number.isFinite(total) && total > 0 ? total : null;
  }
  let value = 0;
  for (const ch of raw) {
    const d = CN_DIGIT_MAP[ch];
    if (d === undefined) return null;
    value = value * 10 + d;
  }
  return value > 0 ? value : null;
}

function matchChineseSeasonEpisode(name: string): string | null {
  // 例："诛仙动画[第四季] - 第四季19.1080p.HD国语中字无水印.mp4" → S04E19
  const match = /第\s*([零〇一二两三四五六七八九十\d]{1,3})\s*季[\s._-]*(\d{1,4})(?:v\d+)?(?=\.|[\s_[\]()]|$)/i.exec(name);
  if (!match?.[1] || !match[2]) return null;
  const seasonNum = parseChineseOrArabicNumber(match[1]);
  const epNum = Number(match[2]);
  if (seasonNum === null || seasonNum < 0 || seasonNum > 99 || !isValidEpisodeNumber(epNum)) {
    return null;
  }
  return `S${String(seasonNum).padStart(2, "0")}E${String(epNum).padStart(2, "0")}`;
}

function matchLeadingBareEpisode(name: string, seasonPrefix: string): string | null {
  // 例："19.1080p.HD国语中字无水印[...].mp4" / "201.1080p.mkv" / "01 - 标题.mp4"
  // 严格限定后随分辨率/画质/容器或破折号，且经 isValidEpisodeNumber 过滤年份与分辨率数字。
  const match = /^(\d{1,4})(?:v\d+)?(?:\.(?:480p?|576p?|720p?|1080p?|2160p?|4320p?|4k|hd|bd|web|blu-?ray|mp4|mkv|ts|avi|flv)|[.\s]+(?:\d{3,4}p|4k|hd|bd|web)|\s+[-–—]\s+)/i.exec(name);
  if (!match?.[1]) return null;
  const epNum = Number(match[1]);
  if (!isValidEpisodeNumber(epNum)) return null;
  return `${seasonPrefix}E${String(epNum).padStart(2, "0")}`;
}

function matchChineseEpisode(name: string, seasonPrefix: string): string | null {
  const match = /第\s*(\d{1,4})\s*[集话話]/.exec(name);
  return match?.[1] ? `${seasonPrefix}E${match[1].padStart(2, "0")}` : null;
}

function matchAnimeDashEpisode(name: string, seasonPrefix: string): string | null {
  const match = /(?:^|\s+)-\s+(\d{1,4})(?:v\d+)?(?:\s+|\[|\.|$)/i.exec(name);
  if (match?.[1]) {
    const epNum = Number(match[1]);
    if (isValidEpisodeNumber(epNum)) {
      return `${seasonPrefix}E${String(epNum).padStart(2, "0")}`;
    }
  }
  return null;
}

function matchBracketEpisode(name: string, seasonPrefix: string): string | null {
  const bracketMatches = name.matchAll(/\[(\d{1,4})(?:v\d+)?\]/gi);
  for (const match of bracketMatches) {
    if (match?.[1]) {
      const epNum = Number(match[1]);
      if (isValidEpisodeNumber(epNum)) {
        return `${seasonPrefix}E${String(epNum).padStart(2, "0")}`;
      }
    }
  }
  return null;
}

function matchEpToken(name: string, seasonPrefix: string): string | null {
  const match = /(?:^|\b|\s|\[)EP?(\d{1,4})(?:v\d+)?(?:\b|\s|\]|\.|$)/i.exec(name);
  if (match?.[1]) {
    const epNum = Number(match[1]);
    if (isValidEpisodeNumber(epNum)) {
      return `${seasonPrefix}E${String(epNum).padStart(2, "0")}`;
    }
  }
  return null;
}

/**
 * Parse an episode code (e.g. S01E02) from a file name.
 * Supports standard SxxExx, Chinese 第N集, Anime dash ` - 02 `, bracketed `[02]`, and EP tokens.
 *
 * @param name File name to parse
 * @param fallbackSeason Fallback season number if not stated in the name (defaults to 1)
 */
export function episodeCodeFromFileName(name: string, fallbackSeason = 1): string | null {
  const baseName = name.split(/[\\/]/).filter(Boolean).pop() ?? name;
  const standard = matchStandardSeasonEpisode(baseName);
  if (standard) return standard;

  const cnSeasonEp = matchChineseSeasonEpisode(baseName);
  if (cnSeasonEp) return cnSeasonEp;

  const seasonPrefix = `S${String(fallbackSeason).padStart(2, "0")}`;
  return (
    matchChineseEpisode(baseName, seasonPrefix) ??
    matchAnimeDashEpisode(baseName, seasonPrefix) ??
    matchBracketEpisode(baseName, seasonPrefix) ??
    matchEpToken(baseName, seasonPrefix) ??
    matchLeadingBareEpisode(baseName, seasonPrefix)
  );
}

/**
 * Whether the file name itself names a season (an `SxxEyy` or `第N季` token).
 */
export function episodeCodeNamesSeason(name: string): boolean {
  return /[Ss]\d{1,2}[Ee]\d{1,4}/.test(name) || /第\s*[零〇一二两三四五六七八九十\d]{1,3}\s*季/.test(name);
}

const AD_OR_WATERMARK_PATTERN =
  /(?:^|[\s._-])(?:www\.|https?:\/\/|qq\s*群?|vx|wechat|tg|telegram)/i;
const AD_DOMAIN_PATTERN =
  /[A-Za-z0-9-]+\.(?:com|co|cn|net|org|tv|me|cc|xyz|info|top|vip|club|site|fun|pro|icu|la|io|uk|jp|hk|tw)(?:\b|$)/i;
const AD_KEYWORD_PATTERN =
  /(?:影视|电影网|电影天堂|最新电影|高清剧集|资源网|字幕站|发布页|永久地址|防走失|关注公众号|公众号|免费下载|无水印|网盘资源|百度云|夸克网盘|阿里云盘|迅雷下载|收藏本站|首发)/;

/**
 * 判断方括号内的标签是否为盗版站点水印/网址/推广广告。
 * 例："66影视www.66Ys.Co"、"最新电影www.dyg7.com" -> true
 */
export function isAdOrWatermarkTag(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed) return true;
  if (AD_OR_WATERMARK_PATTERN.test(trimmed)) return true;
  if (AD_DOMAIN_PATTERN.test(trimmed)) return true;
  if (AD_KEYWORD_PATTERN.test(trimmed)) return true;
  return false;
}

const TECHNICAL_TAG_PATTERN =
  /\b(?:480p?|576p?|720p?|1080p?|2160p?|4320p?|4k|8k|hdr10\+?|hdr|dv|dovi|dolby[\s._-]*vision|hlg|sdr|blu-?ray|bdrip|bdremux|remux|bd|uhd|web-?dl|webrip|web|hdtv|dvdrip|dvd|baha|nf|amzn|dsnp|atvp|cr|linetv|hulu|max|x264|x265|h\.?264|h\.?265|hevc|avc|av1|vp9|mpeg2|10bit|8bit|hi10p|yuv420p?|flac|aac|ac3|eac3|ddp|dd\+|dts(?:-hd)?|truehd|atmos|lpcm|pcm|opus|mp3|ma|2\.0|5\.1|7\.1|chs|cht|sc|tc|gb|big5|jpsc|jptc|eng|jpn|sub|srt(?:x\d+)?|ass(?:x\d+)?|dual|multi|imax|unrated|extended|repack|proper|v\d+)\b|(?:国语|粤语|日语|英语|双语|多音轨|中字|简中|繁中|简繁|简体|繁体|简日|繁日|内封|内嵌|外挂|无删减|导剪|修正|合集|高码)/i;

const RELEASE_GROUP_HINT_PATTERN =
  /(?:raws|sub|subs|studio|team|rip|fansub|enc)$/i;

/**
 * 判断方括号内的标签是否为有效技术规格标签（分辨率/片源/编码/音轨/字幕）
 * 或前置合法发布组名（如 `[DBD-Raws]`、`[VCB-Studio]`）。
 */
export function isTechnicalReleaseTag(content: string, index: number): boolean {
  const trimmed = content.trim();
  if (!trimmed || isAdOrWatermarkTag(trimmed)) return false;
  if (TECHNICAL_TAG_PATTERN.test(trimmed)) return true;
  if (index === 0 && /^[A-Za-z0-9][A-Za-z0-9._&-]{1,28}$/.test(trimmed)) return true;
  if (RELEASE_GROUP_HINT_PATTERN.test(trimmed) && /^[A-Za-z0-9._&-]+$/.test(trimmed)) return true;
  return false;
}

/**
 * Extract technical / release metadata tags from source name in brackets.
 * Always excludes pure numeric episode brackets (e.g. [02], [02v2]) and piracy/ad
 * watermark tags (e.g. [66影视www.66Ys.Co], [最新电影www.dyg7.com]).
 * When `technicalOnly` is true, drops non-technical tokens such as romanized show names.
 */
export function extractReleaseTags(
  sourceName: string,
  options?: { technicalOnly?: boolean },
): string[] {
  const tags: string[] = [];
  const bracketMatches = sourceName.matchAll(/\[([^\]]+)\]/g);
  let index = 0;
  for (const match of bracketMatches) {
    const content = match[1]?.trim();
    const currentIndex = index;
    index += 1;
    if (!content || /^\d{1,4}(?:v\d+)?$/i.test(content)) continue;
    if (isAdOrWatermarkTag(content)) continue;
    if (options?.technicalOnly && !isTechnicalReleaseTag(content, currentIndex)) continue;
    tags.push(`[${content}]`);
  }
  return tags;
}

const SUBTITLE_LANG_MAP: Record<string, string> = {
  sc: "zh-CN",
  chs: "zh-CN",
  gb: "zh-CN",
  "zh-sc": "zh-CN",
  "zh_sc": "zh-CN",
  简: "zh-CN",
  简体: "zh-CN",
  简中: "zh-CN",
  tc: "zh-TW",
  cht: "zh-TW",
  big5: "zh-TW",
  "zh-tc": "zh-TW",
  "zh_tc": "zh-TW",
  繁: "zh-TW",
  繁体: "zh-TW",
  繁中: "zh-TW",
  "sc&tc": "zh",
  sc_tc: "zh",
  "chs&cht": "zh",
  chs_cht: "zh",
  简繁: "zh",
};

/**
 * Normalize non-standard Chinese subtitle language suffixes to Emby/Plex/Jellyfin
 * BCP-47 tags (e.g. `.sc.ass` -> `.zh-CN.ass`, `.tc.ass` -> `.zh-TW.ass`).
 * Leaves already-standard tags (`.zh-CN.ass`, `.en.srt`, `.ass`) untouched.
 */
export function normalizeSubtitleSuffix(suffix: string): string {
  const match = /^((?:\.[^.]+)*)\.([^.]+)(\.[A-Za-z0-9]+)$/.exec(suffix);
  if (!match?.[2] || !match?.[3]) return suffix;
  const prefix = match[1] ?? "";
  const langToken = match[2].trim();
  const ext = match[3];
  const mapped = SUBTITLE_LANG_MAP[langToken.toLowerCase()];
  if (!mapped) return suffix;
  return `${prefix}.${mapped}${ext}`;
}

/**
 * Clean a series title by removing year and tmdb-id suffixes if present.
 * e.g. "桃源暗鬼 (2025) {tmdb-253811}" -> "桃源暗鬼"
 */
export function cleanMediaTitle(rawTitle: string): string {
  return rawTitle
    .replace(/\{tmdb-\d+\}/gi, "")
    .trim()
    .replace(/\s*[(（]\s*\d{4}\s*[)）]\s*$/, "")
    .trim();
}

/**
 * Canonical episode file name generator.
 *
 * Supports:
 * - Clean standard naming: `Title - S01E02.ext`
 * - Metadata-preserved standard naming: `Title - S01E02 [ReleaseGroup] [1080p].ext`
 */
export function canonicalEpisodeFileName(input: {
  title: string;
  episodeCode: string;
  sourceName: string;
  preserveMetadata?: boolean;
  technicalOnly?: boolean;
}): string {
  const extensionMatch = /\.[A-Za-z0-9]+$/.exec(input.sourceName);
  const extension = extensionMatch?.[0] ?? "";
  const cleanTitle = sanitizeFileSegment(cleanMediaTitle(input.title));

  if (!input.preserveMetadata) {
    return `${cleanTitle} - ${input.episodeCode}${extension}`;
  }

  const tags = extractReleaseTags(
    input.sourceName,
    input.technicalOnly === undefined ? undefined : { technicalOnly: input.technicalOnly },
  );
  const tagsSuffix = tags.length > 0 ? ` ${tags.join(" ")}` : "";
  return `${cleanTitle} - ${input.episodeCode}${tagsSuffix}${extension}`;
}

export function parseEpisodeCode(
  code: string,
): { seasonNumber: number; episodeNumber: number; endEpisodeNumber?: number } | null {
  const match = /^S(\d{1,2})E(\d{1,4})(?:-?E(\d{1,4}))?$/i.exec(code.trim());
  if (!match?.[1] || !match?.[2]) return null;
  const seasonNumber = Number(match[1]);
  const episodeNumber = Number(match[2]);
  if (match[3]) {
    return {
      seasonNumber,
      episodeNumber,
      endEpisodeNumber: Number(match[3]),
    };
  }
  return {
    seasonNumber,
    episodeNumber,
  };
}

