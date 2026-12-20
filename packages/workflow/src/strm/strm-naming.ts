import { escapeRegExp } from "@media-track/shared";
import { nativePath as path } from "../domain/native-require.js";
import { safeDirSegments, safeStem } from "./strm-writer.js";
import { cleanMediaTitle, episodeCodeFromFileName, extractReleaseTags } from "../domain/episode-code.js";

/**
 * 安全构建排除关键词正则：若用户输入非法正则元字符，退化为字面量匹配（`escapeRegExp`），
 * 避免扫描或入库联动直接崩溃。
 */
export function buildExcludeRegex(raw?: string | null): RegExp | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    return new RegExp(trimmed, "i");
  } catch {
    return new RegExp(escapeRegExp(trimmed), "i");
  }
}

/**
 * 为视频文件推导规范的 `.strm` 文件名（不含扩展名）。
 * 若位于 `Season N` 目录且可识别出集号，则归一化为 `Title - SxxExx`（无剧名时为 `SxxExx`），
 * 以对齐 Emby/Jellyfin/Plex 刮削规范；否则保留安全化后的原文件名 stem。
 */
export function canonicalStrmStem(rfName: string, safeSegments: string[]): string {
  const originalStem = path.parse(rfName).name;

  // Detect if inside a Season directory (e.g. "Season 01")
  let seasonNumber = 1;
  let titleSegment = "";
  for (let i = 0; i < safeSegments.length; i++) {
    const seg = safeSegments[i] ?? "";
    const seasonMatch = /^Season\s+(\d+)$/i.exec(seg);
    if (seasonMatch && seasonMatch[1]) {
      seasonNumber = Number(seasonMatch[1]);
      titleSegment = safeSegments[i - 1] ?? "";
      break;
    }
  }

  const epCode = episodeCodeFromFileName(rfName, seasonNumber);
  if (!epCode) {
    return safeStem(originalStem);
  }

  const cleanTitle = titleSegment ? cleanMediaTitle(titleSegment) : "";
  if (cleanTitle) {
    return safeStem(`${cleanTitle} - ${epCode}`);
  }
  return safeStem(epCode);
}

const VERSION_OR_RESOLUTION_TOKEN =
  /(?:^|[\s._\-\[(])(4k|8k|2160p|1080p|1080i|720p|576p|480p|remux|hdr10\+?|hdr|dv|dovi|web-?dl|webrip|bluray|blu-ray|bdrip|hdtv|hevc|x265|x264|av1|v[2-9]|repack|proper)(?=$|[\s._\-\])])/gi;

/**
 * 当同一季目录下存在多个文件映射到相同规范集号时，提取版本/分辨率标签附加到 stem 后，
 * 避免 4K / 1080p 多版本互相覆盖。
 */
export function disambiguateStrmStem(baseStem: string, rfName: string): string {
  const tokens: string[] = [];
  const seen = new Set<string>();

  for (const match of rfName.matchAll(VERSION_OR_RESOLUTION_TOKEN)) {
    const tok = match[1]?.trim();
    if (!tok) continue;
    const key = tok.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      tokens.push(tok);
    }
  }

  if (tokens.length > 0) {
    return safeStem(`${baseStem} [${tokens.slice(0, 3).join(" ")}]`);
  }

  const releaseTags = extractReleaseTags(rfName)
    .map((tag) => tag.replace(/^\[|\]$/g, "").trim())
    .filter(Boolean);
  if (releaseTags.length > 0) {
    return safeStem(`${baseStem} [${releaseTags.slice(0, 2).join(" ")}]`);
  }

  const originalStem = safeStem(path.parse(rfName).name);
  if (originalStem && originalStem !== baseStem) {
    return safeStem(`${baseStem} - ${originalStem}`);
  }
  return baseStem;
}

export interface ResolvedStrmRelativePath {
  safeSegments: string[];
  stem: string;
  strmFileName: string;
  relStrmPath: string;
}

/**
 * 统一解析远端视频文件在本地 STRM 目录下的安全相对路径（供 `StrmScanner` 与
 * `pinpoint-ingest-sync` 共享，确保两者命名完全一致，不产生删建抖动）。
 */
export function resolveStrmRelativePath(
  rfName: string,
  relativeDirOrPath?: string,
  options?: { isDirectoryPath?: boolean; stemOverride?: string },
): ResolvedStrmRelativePath {
  const rawDir = options?.isDirectoryPath
    ? (relativeDirOrPath ?? "")
    : (relativeDirOrPath ? path.dirname(relativeDirOrPath) : "");
  const safeSegments = rawDir && rawDir !== "." ? safeDirSegments(rawDir) : [];
  const stem = options?.stemOverride ?? canonicalStrmStem(rfName, safeSegments);
  const strmFileName = `${stem}.strm`;
  const relStrmPath = safeSegments.length > 0
    ? `${safeSegments.join("/")}/${strmFileName}`
    : strmFileName;
  return { safeSegments, stem, strmFileName, relStrmPath };
}
