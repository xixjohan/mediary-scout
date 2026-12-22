"use client";

import { Eye } from "lucide-react";
import { diagnoseEmptyPreview, type PreviewOutcome, type PreviewProgress } from "../core/policy-preview";

function EmptyDiagnosisHint({ diagnosis }: { diagnosis: NonNullable<ReturnType<typeof diagnoseEmptyPreview>> }) {
  const copy: Record<typeof diagnosis, string> = {
    source_error: "检索源响应异常，这次「0 命中」不代表没有资源；请稍后重试或让站长检查检索源。",
    unreleased: "该作品尚未上线数字版，公开源通常还没有可转存的高清资源。",
    no_candidates: "本次检索没有拿到任何候选，可以精简搜索词后重试。",
    priority_unmatched: "所有候选都没命中优先级组，被优先级组整体过滤了。",
    wrong_title: "搜到的大多是别的作品，不是这部——换个更完整的片名、加年份或改用原名重搜。",
    rule_excludes_all: "这条规则排除了全部候选——检查一下是不是写得过严。",
  };
  return <span style={{ color: "var(--text-muted)" }}>{copy[diagnosis]}</span>;
}

function previewStatusStyle(isExcludedAll: boolean) {
  return {
    padding: "6px 10px",
    borderRadius: 6,
    fontSize: 12,
    display: "flex",
    flexDirection: "column" as const,
    gap: 4,
    background: isExcludedAll ? "rgba(244,63,94,0.1)" : "rgba(99,102,241,0.08)",
    border: "1px solid",
    borderColor: isExcludedAll ? "rgba(244,63,94,0.2)" : "rgba(99,102,241,0.15)",
  };
}

function previewProgressMessage(progress: PreviewProgress): string {
  const total = progress.total || "?";
  const current = progress.currentKeyword ? `（当前：${progress.currentKeyword}）` : "";
  const found =
    typeof progress.foundCount === "number" && progress.foundCount > 0
      ? ` · 已发现 ${progress.foundCount} 条，当前命中 ${progress.matchedCount ?? 0} 条`
      : "";
  return `正在检索 ${progress.done} / ${total} 个关键词${current}${found}`;
}

function previewSummarySuffixes(preview: PreviewOutcome) {
  return {
    subtitle:
      preview.matchedWithSubtitleCount > 0
        ? `，其中 ${preview.matchedWithSubtitleCount} 个带中文字幕`
        : "",
    cached: preview.cached ? "，缓存结果" : "",
  };
}

function PreviewStatusBody({
  preview,
  previewProgress,
  previewError,
}: {
  preview: PreviewOutcome | null;
  previewProgress: PreviewProgress | null;
  previewError: string | null;
}) {
  if (previewProgress !== null) return <span>{previewProgressMessage(previewProgress)}</span>;
  if (preview === null || previewError !== null) return null;
  const suffixes = previewSummarySuffixes(preview);
  return (
    <span>
      预计命中 <strong>{preview.matchedCount}</strong> 个资源（共检索 {preview.total} 个，已过滤 {preview.excludedCount} 个
      {suffixes.subtitle}
      {suffixes.cached}）
    </span>
  );
}

/** 进度 / 结果 / 0 命中诊断（诊断顺序由 core/policy-preview 决定）。 */
export function PreviewStatusCard({
  preview,
  previewProgress,
  previewError,
  diagnosis,
  isExcludedAll,
}: {
  preview: PreviewOutcome | null;
  previewProgress: PreviewProgress | null;
  previewError: string | null;
  diagnosis: ReturnType<typeof diagnoseEmptyPreview>;
  isExcludedAll: boolean;
}) {
  if (previewProgress === null && preview === null && previewError === null) return null;
  return (
    <div style={previewStatusStyle(isExcludedAll)} role="status" aria-live="polite">
      <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <Eye size={14} aria-hidden />
        <PreviewStatusBody preview={preview} previewProgress={previewProgress} previewError={previewError} />
      </span>
      {previewError !== null ? <span style={{ color: "var(--text-muted)" }}>{previewError}</span> : null}
      {diagnosis !== null ? <EmptyDiagnosisHint diagnosis={diagnosis} /> : null}
    </div>
  );
}
