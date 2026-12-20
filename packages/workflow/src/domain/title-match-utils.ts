/**
 * 确定性片名归一化与近似匹配工具。
 * - 复用 `opencc-js`（懒初始化单例）进行繁体 → 简体统一，解决字幕组/港台译名漏命中；
 * - 复用 `fastest-levenshtein`（Myers 位并行）做小规模候选集合的容错校验。
 */

import { distance } from "fastest-levenshtein";
import { Converter } from "opencc-js";

let t2sConverter: ((input: string) => string) | null = null;

function getT2S(): (input: string) => string {
  const converter = t2sConverter ?? Converter({ from: "t", to: "cn" });
  t2sConverter = converter;
  return converter;
}

/** 仅在包含非 ASCII 字符时调用 opencc-js，避免英文片名承担任何额外开销。 */
export function toSimplifiedChinese(input: string): string {
  if (!input || !/[^\x00-\x7f]/.test(input)) return input;
  return getT2S()(input);
}

/** 归一化用于身份对齐与 Fast Path 匹配的片名串（简繁统一 + 小写 + 去标点空白）。 */
export function normalizeTitleForMatch(raw: string): string {
  return toSimplifiedChinese(raw)
    .toLowerCase()
    .replace(/[\s._\-:：·•,，。！？!?()（）[\]【】《》/\\]/g, "");
}

/**
 * 校验候选标题是否包含目标片名，或在长度足够且非纯数字时满足编辑距离容错。
 */
export function titleMatchesTarget(
  candidateTitle: string,
  targetTitle: string,
  maxDistanceRatio = 0.2,
): boolean {
  const normCand = normalizeTitleForMatch(candidateTitle);
  const normTarget = normalizeTitleForMatch(targetTitle);
  if (normTarget.length < 2 || normCand.length === 0) return false;
  if (normCand.includes(normTarget)) return true;

  // 纯数字或过短片名禁止模糊匹配，防止误撞。
  if (normTarget.length < 4 || /^\d+$/.test(normTarget)) return false;

  // 仅当候选片名与目标长度接近时直接比较编辑距离，避免长发布名误判。
  if (Math.abs(normCand.length - normTarget.length) <= Math.ceil(normTarget.length * 0.35)) {
    const maxLen = Math.max(normCand.length, normTarget.length);
    return distance(normCand, normTarget) / maxLen <= maxDistanceRatio;
  }
  return false;
}
