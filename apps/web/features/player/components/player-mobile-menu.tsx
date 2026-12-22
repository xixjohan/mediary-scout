"use client";

import { useEffect, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, ExternalLink, MoreVertical, RefreshCw, RotateCcw, X } from "lucide-react";
import { buildExternalPlayerLinks, diagnosePlaybackFailure } from "../external-player-links";

export type CopyState = "idle" | "copied" | "failed";

export interface PlayerMobileTopBarProps {
  title: string;
  visible: boolean;
  onOpenMenu: () => void;
  onClose: () => void;
}

/** 移动端单行顶部栏：仅保留「更多」与「关闭」两个 44px 触控按钮。 */
export function PlayerMobileTopBar({ title, visible, onOpenMenu, onClose }: PlayerMobileTopBarProps) {
  const iconButton: CSSProperties = {
    width: 44,
    height: 44,
    minWidth: 44,
    minHeight: 44,
    padding: 0,
    borderRadius: 10,
    border: "1px solid rgba(255, 255, 255, 0.15)",
    background: "rgba(255, 255, 255, 0.12)",
    color: "#f4f4f5",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    cursor: "pointer",
  };

  return (
    <div
      style={{
        position: "absolute",
        top: "env(safe-area-inset-top, 0px)",
        left: "env(safe-area-inset-left, 0px)",
        right: "env(safe-area-inset-right, 0px)",
        height: 56,
        padding: "0 0.5rem",
        boxSizing: "border-box",
        background: "linear-gradient(to bottom, rgba(0, 0, 0, 0.88) 0%, rgba(0, 0, 0, 0.45) 60%, transparent 100%)",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "0.5rem",
        zIndex: 9999,
        opacity: visible ? 1 : 0,
        pointerEvents: visible ? "auto" : "none",
        transition: "opacity 0.3s cubic-bezier(0.4, 0, 0.2, 1)",
      }}
    >
      <span
        title={title}
        style={{
          flex: 1,
          minWidth: 0,
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
          fontSize: "1rem",
          fontWeight: 600,
          color: "#ffffff",
          letterSpacing: "-0.01em",
        }}
      >
        {title}
      </span>
      <div style={{ display: "flex", alignItems: "center", gap: "0.35rem", flexShrink: 0 }}>
        <button type="button" onClick={onOpenMenu} aria-label="更多播放选项" title="更多" style={iconButton}>
          <MoreVertical size={20} />
        </button>
        <button type="button" onClick={onClose} aria-label="关闭播放器" title="关闭播放器" style={iconButton}>
          <X size={20} />
        </button>
      </div>
    </div>
  );
}

export interface PlayerMobileMenuProps {
  decisionText: string;
  deliveryMode: "redirect" | "proxy";
  canToggle: boolean;
  canReset: boolean;
  absoluteStreamUrl: string;
  copyState: CopyState;
  onToggleMode: () => void;
  onReset: () => void;
  onCopyLink: () => void;
  onClose: () => void;
}

const externalLinkButton: CSSProperties = {
  minHeight: 44,
  padding: "0.6rem 0.75rem",
  boxSizing: "border-box",
  borderRadius: 10,
  border: "1px solid rgba(255, 255, 255, 0.15)",
  background: "rgba(255, 255, 255, 0.1)",
  color: "#f4f4f5",
  fontSize: "0.88rem",
  fontWeight: 500,
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  gap: "0.35rem",
  textDecoration: "none",
};

/** 移动端底部 Sheet：收纳投送决策、模式切换、恢复默认、复制链接与关闭。 */
export function PlayerMobileMenu({
  decisionText,
  deliveryMode,
  canToggle,
  canReset,
  absoluteStreamUrl,
  copyState,
  onToggleMode,
  onReset,
  onCopyLink,
  onClose,
}: PlayerMobileMenuProps) {
  const externalLinks = buildExternalPlayerLinks(absoluteStreamUrl);
  const actionButton: CSSProperties = {
    width: "100%",
    minHeight: 44,
    padding: "0.6rem 0.9rem",
    boxSizing: "border-box",
    borderRadius: 10,
    border: "1px solid rgba(255, 255, 255, 0.15)",
    background: "rgba(255, 255, 255, 0.1)",
    color: "#f4f4f5",
    fontSize: "0.9rem",
    fontWeight: 500,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    gap: "0.45rem",
    textAlign: "center",
    whiteSpace: "normal",
    overflowWrap: "anywhere",
    cursor: "pointer",
  };

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label="播放器更多选项"
      data-testid="player-mobile-menu"
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 10020,
        background: "rgba(0, 0, 0, 0.55)",
        display: "flex",
        alignItems: "flex-end",
        justifyContent: "center",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "100%",
          maxWidth: "100vw",
          maxHeight: "85dvh",
          overflowY: "auto",
          boxSizing: "border-box",
          padding:
            "0.85rem calc(1rem + env(safe-area-inset-right, 0px)) calc(1rem + env(safe-area-inset-bottom, 0px)) calc(1rem + env(safe-area-inset-left, 0px))",
          borderTopLeftRadius: 16,
          borderTopRightRadius: 16,
          background: "rgba(24, 24, 27, 0.98)",
          borderTop: "1px solid rgba(255, 255, 255, 0.14)",
          color: "#f4f4f5",
          display: "flex",
          flexDirection: "column",
          gap: "0.6rem",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.5rem" }}>
          <strong style={{ fontSize: "1rem", fontWeight: 600 }}>播放设置</strong>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭菜单"
            style={{
              width: 44,
              height: 44,
              minWidth: 44,
              minHeight: 44,
              padding: 0,
              borderRadius: 10,
              border: "1px solid rgba(255, 255, 255, 0.15)",
              background: "rgba(255, 255, 255, 0.1)",
              color: "#f4f4f5",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
              cursor: "pointer",
            }}
          >
            <X size={18} />
          </button>
        </div>

        <div
          data-testid="player-mobile-delivery-reason"
          style={{
            padding: "0.55rem 0.75rem",
            borderRadius: 10,
            background: "rgba(255, 255, 255, 0.06)",
            border: "1px solid rgba(255, 255, 255, 0.1)",
            color: "rgba(255, 255, 255, 0.78)",
            fontSize: "0.8rem",
            lineHeight: 1.5,
            whiteSpace: "normal",
            overflowWrap: "anywhere",
          }}
        >
          <span style={{ color: "#a1a1aa" }}>投送决策：</span>
          {decisionText}
        </div>

        {canToggle && (
          <button type="button" onClick={onToggleMode} style={actionButton}>
            <RefreshCw size={16} />
            切为{deliveryMode === "redirect" ? "服务器分片代理" : "302 直连"}
          </button>
        )}

        {canReset && (
          <button type="button" onClick={onReset} style={actionButton}>
            <RotateCcw size={16} />
            恢复默认投送模式
          </button>
        )}

        <button
          type="button"
          onClick={onCopyLink}
          style={{
            ...actionButton,
            background:
              copyState === "copied"
                ? "rgba(34, 197, 94, 0.2)"
                : copyState === "failed"
                  ? "rgba(239, 68, 68, 0.2)"
                  : actionButton.background,
            color: copyState === "copied" ? "#4ade80" : copyState === "failed" ? "#f87171" : "#f4f4f5",
          }}
        >
          {copyState === "copied" ? <Check size={16} /> : <Copy size={16} />}
          {copyState === "copied" ? "已复制链接" : copyState === "failed" ? "请手动复制链接" : "复制播放链接"}
        </button>

        {externalLinks.length > 0 && (
          <div data-testid="player-mobile-external-links" style={{ display: "flex", flexDirection: "column", gap: "0.45rem" }}>
            <span style={{ fontSize: "0.78rem", color: "#a1a1aa" }}>手动用外部播放器打开</span>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "0.45rem" }}>
              {externalLinks.map((item) => (
                <a key={item.id} href={item.href} style={externalLinkButton}>
                  <ExternalLink size={15} />
                  {item.label}
                </a>
              ))}
            </div>
          </div>
        )}

        <button type="button" onClick={onClose} style={actionButton}>
          关闭菜单
        </button>
      </div>
    </div>,
    document.body
  );
}

export interface PlaybackErrorOverlayProps {
  fileName?: string;
  errorCode: number | null;
  absoluteStreamUrl: string;
  copyState: CopyState;
  onCopyLink: () => void;
  onDismiss: () => void;
}

/** 播放失败诊断浮层：所有外部播放器入口均为用户手动点击的 <a href>，绝不自动唤起。 */
export function PlaybackErrorOverlay({
  fileName,
  errorCode,
  absoluteStreamUrl,
  copyState,
  onCopyLink,
  onDismiss,
}: PlaybackErrorOverlayProps) {
  const [userAgent, setUserAgent] = useState("");
  useEffect(() => {
    setUserAgent(window.navigator.userAgent);
  }, []);
  const diagnosis = diagnosePlaybackFailure({
    ...(fileName ? { fileName } : {}),
    userAgent,
    errorCode,
  });
  const externalLinks = buildExternalPlayerLinks(absoluteStreamUrl);

  return (
    <div
      role="alertdialog"
      aria-label="播放失败诊断"
      data-testid="playback-error-overlay"
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 10010,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "1rem",
        background: "rgba(0, 0, 0, 0.78)",
      }}
    >
      <div
        style={{
          width: "min(440px, 100%)",
          maxHeight: "100%",
          overflowY: "auto",
          boxSizing: "border-box",
          padding: "1.1rem",
          borderRadius: 14,
          background: "rgba(24, 24, 27, 0.98)",
          border: "1px solid rgba(255, 255, 255, 0.14)",
          color: "#f4f4f5",
          display: "flex",
          flexDirection: "column",
          gap: "0.75rem",
        }}
      >
        <strong style={{ fontSize: "1rem", fontWeight: 600 }}>{diagnosis.title}</strong>
        <p style={{ margin: 0, fontSize: "0.84rem", lineHeight: 1.55, color: "rgba(255, 255, 255, 0.78)" }}>
          {diagnosis.detail}
        </p>
        {externalLinks.length > 0 && (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "0.5rem" }}>
            {externalLinks.map((item) => (
              <a key={item.id} href={item.href} style={externalLinkButton}>
                <ExternalLink size={15} />
                {item.label}
              </a>
            ))}
          </div>
        )}
        <button
          type="button"
          onClick={onCopyLink}
          style={{
            ...externalLinkButton,
            background:
              copyState === "copied"
                ? "rgba(34, 197, 94, 0.2)"
                : copyState === "failed"
                  ? "rgba(239, 68, 68, 0.2)"
                  : externalLinkButton.background,
            color: copyState === "copied" ? "#4ade80" : copyState === "failed" ? "#f87171" : "#f4f4f5",
            cursor: "pointer",
          }}
        >
          {copyState === "copied" ? <Check size={16} /> : <Copy size={16} />}
          {copyState === "copied" ? "已复制链接" : copyState === "failed" ? "请手动复制链接" : "复制播放链接"}
        </button>
        <button
          type="button"
          onClick={onDismiss}
          style={{ ...externalLinkButton, background: "rgba(255, 255, 255, 0.06)", cursor: "pointer" }}
        >
          关闭提示
        </button>
      </div>
    </div>
  );
}
