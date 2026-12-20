"use client";

import type { DirectoryMaintenancePlan } from "@media-track/workflow";

export interface OrganizePreviewPromptProps {
  prompt: { copy: string; plan: DirectoryMaintenancePlan } | null;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

const MAX_PREVIEW_ROWS = 12;

export function OrganizePreviewPrompt({
  prompt,
  busy,
  onConfirm,
  onCancel,
}: OrganizePreviewPromptProps) {
  if (!prompt) return null;
  const { copy, plan } = prompt;
  const videoRenames = plan.renames.filter((r) => r.kind === "video");
  const subtitleRenames = plan.renames.filter((r) => r.kind === "subtitle");
  const renames = [
    ...videoRenames.slice(0, 6),
    ...subtitleRenames.slice(0, 6),
  ];
  const extraRenames = Math.max(0, plan.renames.length - renames.length);
  const renameBreakdown =
    videoRenames.length > 0 && subtitleRenames.length > 0
      ? `：视频 ${videoRenames.length} · 字幕 ${subtitleRenames.length}`
      : "";
  const cleanups = plan.cleanups.slice(0, MAX_PREVIEW_ROWS);
  const extraCleanups = Math.max(0, plan.cleanups.length - cleanups.length);
  const archives = plan.archives.slice(0, MAX_PREVIEW_ROWS);
  const extraArchives = Math.max(0, plan.archives.length - archives.length);

  return (
    <div
      className="storage-adopt-prompt"
      data-testid="organize-preview-prompt"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "0.65rem",
        padding: "0.85rem 1rem",
        margin: "0.75rem 0",
        borderRadius: "10px",
        border: "1px solid rgba(59, 130, 246, 0.35)",
        background: "rgba(59, 130, 246, 0.08)",
        color: "#dbeafe",
        fontSize: "0.84rem",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: "0.75rem", flexWrap: "wrap" }}>
        <strong style={{ color: "#eff6ff" }}>整理预览（Dry-Run）</strong>
        <span style={{ opacity: 0.92 }}>{copy}</span>
        <span style={{ display: "inline-flex", gap: "0.5rem", marginLeft: "auto" }}>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={onConfirm}
            disabled={busy || !plan.hasActions}
            style={{ fontSize: "0.8rem" }}
          >
            {busy ? "执行中…" : "确认执行"}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onCancel}
            disabled={busy}
            style={{ fontSize: "0.8rem" }}
          >
            取消
          </button>
        </span>
      </div>

      {plan.categoryMismatch ? (
        <div
          style={{
            padding: "0.45rem 0.65rem",
            borderRadius: "6px",
            background: "rgba(250, 204, 21, 0.12)",
            color: "#fde68a",
            fontSize: "0.8rem",
          }}
        >
          {plan.categoryMismatch.duplicateCount > 1
            ? `提示：该作品同时存在于 TV/ 与 Anime/ 两个分类下（共 ${plan.categoryMismatch.duplicateCount} 个目录），建议合并保留至 ${plan.categoryMismatch.expectedCategory}/。`
            : `提示：该作品当前位于 ${plan.categoryMismatch.currentCategory}/ 下，按分类规则应归属 ${plan.categoryMismatch.expectedCategory}/。`}
        </div>
      ) : null}

      {renames.length > 0 ? (
        <div style={{ fontSize: "0.78rem", lineHeight: 1.55 }}>
          <div style={{ fontWeight: 600, color: "#bfdbfe", marginBottom: "0.2rem" }}>
            待规范重命名（{plan.renames.length}{renameBreakdown}）
          </div>
          {renames.map((item) => (
            <div key={item.fileId} style={{ wordBreak: "break-all", opacity: 0.92 }}>
              <span style={{ opacity: 0.7 }}>{item.from}</span>
              <span style={{ margin: "0 0.35rem", color: "#93c5fd" }}>→</span>
              <span style={{ color: "#bbf7d0" }}>{item.to}</span>
            </div>
          ))}
          {extraRenames > 0 ? <div style={{ opacity: 0.7 }}>… 另有 {extraRenames} 个文件</div> : null}
        </div>
      ) : null}

      {cleanups.length > 0 ? (
        <div style={{ fontSize: "0.78rem", lineHeight: 1.55 }}>
          <div style={{ fontWeight: 600, color: "#bfdbfe", marginBottom: "0.2rem" }}>
            待清理多余/空目录（{plan.cleanups.length}）
          </div>
          {cleanups.map((dir) => (
            <div key={dir.directoryId} style={{ opacity: 0.9 }}>
              {dir.name}
            </div>
          ))}
          {extraCleanups > 0 ? <div style={{ opacity: 0.7 }}>… 另有 {extraCleanups} 个目录</div> : null}
        </div>
      ) : null}

      {archives.length > 0 ? (
        <div style={{ fontSize: "0.78rem", lineHeight: 1.55 }}>
          <div style={{ fontWeight: 600, color: "#bfdbfe", marginBottom: "0.2rem" }}>
            待归档重复版本（{plan.archives.length}）
          </div>
          {archives.map((item) => (
            <div key={item.id} style={{ opacity: 0.9 }}>
              {item.sourceDirectoryName}/{item.name}
            </div>
          ))}
          {extraArchives > 0 ? <div style={{ opacity: 0.7 }}>… 另有 {extraArchives} 个文件</div> : null}
        </div>
      ) : null}
    </div>
  );
}
