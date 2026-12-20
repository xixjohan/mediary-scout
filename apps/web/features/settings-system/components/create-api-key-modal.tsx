"use client";

import { useEffect, useState, useTransition } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import {
  ApiKeyPermissionPreset,
  type ApiKeyPermissionModule,
} from "@media-track/shared";
import { ApiKeyPermissionMatrix } from "./api-key-permission-matrix";

export function CreateApiKeyModal({
  catalog,
  onClose,
  onSuccess,
}: {
  catalog: ApiKeyPermissionModule[];
  onClose: () => void;
  onSuccess: (
    plainTextKey: string,
    keyName: string,
    permissions: string[],
    allowApi?: boolean,
    allowMcp?: boolean
  ) => void;
}) {
  const [createName, setCreateName] = useState("");
  const [createExpiresDays, setCreateExpiresDays] = useState<string>("30");
  const [allowApi, setAllowApi] = useState(true);
  const [allowMcp, setAllowMcp] = useState(true);
  const [selectedPermissions, setSelectedPermissions] = useState<string[]>(() => {
    const leaves = ApiKeyPermissionPreset.applyStrategy("safe_automation", catalog);
    const allowed = new Set(
      catalog.flatMap((m) => m.leaves.filter((l) => l.isAllowed !== false).map((l) => l.id))
    );
    return leaves.filter((id) => allowed.has(id));
  });
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, []);

  const handleSubmit = () => {
    if (!createName.trim()) {
      setError("请输入 API Key 名称");
      return;
    }

    if (!allowApi && !allowMcp) {
      setError("请至少开启一种协议通道权限（REST API 或 MCP 服务）");
      return;
    }

    startTransition(async () => {
      try {
        let expiresAt: number | null = null;
        if (createExpiresDays !== "never") {
          const days = parseInt(createExpiresDays, 10);
          if (!isNaN(days) && days > 0) {
            expiresAt = Date.now() + days * 24 * 60 * 60 * 1000;
          }
        }

        const res = await fetch("/api/settings/api-keys", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: createName.trim(),
            permissions: selectedPermissions,
            expiresAt,
            allowApi,
            allowMcp,
          }),
        });

        const data = await res.json();
        if (!res.ok) {
          setError(data.error || "创建失败");
          return;
        }

        onSuccess(data.plainTextKey, createName.trim(), selectedPermissions, allowApi, allowMcp);
      } catch (err) {
        setError(String(err));
      }
    });
  };

  if (!mounted) return null;

  return createPortal(
    <div
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0,0,0,0.7)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 9999,
      }}
    >
      <div
        style={{
          background: "var(--bg-surface)",
          border: "1px solid var(--border)",
          borderRadius: "12px",
          padding: "1.5rem",
          width: "100%",
          maxWidth: "680px",
          maxHeight: "90vh",
          overflowY: "auto",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "1rem" }}>
          <h3 style={{ margin: 0, fontSize: "1.15rem", fontWeight: 600 }}>新建细粒度 API Key</h3>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onClose}
            style={{ padding: "0.2rem" }}
          >
            <X size={16} />
          </button>
        </div>

        {error && (
          <div className="notice is-error" style={{ marginBottom: "1rem", fontSize: "0.85rem" }}>
            {error}
          </div>
        )}

        <div style={{ display: "grid", gap: "1rem" }}>
          {/* 基本信息 */}
          <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: "0.75rem" }}>
            <div>
              <label style={{ display: "block", fontSize: "0.85rem", marginBottom: "0.3rem" }}>Key 名称</label>
              <input
                type="text"
                className="input"
                value={createName}
                onChange={(e) => setCreateName(e.target.value)}
                placeholder="例如: Cursor AI Agent / 自动化同步脚本"
                style={{ width: "100%" }}
              />
            </div>
            <div>
              <label style={{ display: "block", fontSize: "0.85rem", marginBottom: "0.3rem" }}>有效期</label>
              <select
                className="input"
                value={createExpiresDays}
                onChange={(e) => setCreateExpiresDays(e.target.value)}
                style={{ width: "100%" }}
              >
                <option value="7">7 天</option>
                <option value="30">30 天 (推荐)</option>
                <option value="90">90 天</option>
                <option value="never">永久有效</option>
              </select>
            </div>
          </div>

          {/* 协议通道权限 (Channel Scope) */}
          <div
            style={{
              background: "var(--bg-hover)",
              border: "1px solid var(--border-subtle)",
              borderRadius: "8px",
              padding: "0.75rem 1rem",
            }}
          >
            <label style={{ display: "block", fontSize: "0.85rem", fontWeight: 600, marginBottom: "0.4rem" }}>
              协议通道权限 (Channel Scope)
            </label>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0.75rem" }}>
              <label
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  gap: "0.5rem",
                  cursor: "pointer",
                  fontSize: "0.85rem",
                  padding: "0.35rem 0.5rem",
                  borderRadius: "6px",
                  background: allowApi ? "var(--bg-surface)" : "transparent",
                  border: `1px solid ${allowApi ? "var(--border)" : "transparent"}`,
                }}
              >
                <input
                  type="checkbox"
                  checked={allowApi}
                  onChange={(e) => setAllowApi(e.target.checked)}
                  style={{ marginTop: "0.2rem" }}
                />
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: "0.4rem" }}>
                    <strong>REST API 访问</strong>
                    <span
                      className="badge"
                      style={{
                        fontSize: "0.7rem",
                        padding: "0.05rem 0.35rem",
                        background: "rgba(59, 130, 246, 0.15)",
                        color: "#3b82f6",
                        border: "1px solid rgba(59, 130, 246, 0.3)",
                      }}
                    >
                      HTTP API
                    </span>
                  </div>
                  <div style={{ fontSize: "0.75rem", color: "var(--text-muted)", marginTop: "0.15rem" }}>
                    允许调用 <code>/api/*</code> 标准 HTTP REST 接口 (供第三方程序、脚本自动化使用)
                  </div>
                </div>
              </label>

              <label
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  gap: "0.5rem",
                  cursor: "pointer",
                  fontSize: "0.85rem",
                  padding: "0.35rem 0.5rem",
                  borderRadius: "6px",
                  background: allowMcp ? "var(--bg-surface)" : "transparent",
                  border: `1px solid ${allowMcp ? "var(--border)" : "transparent"}`,
                }}
              >
                <input
                  type="checkbox"
                  checked={allowMcp}
                  onChange={(e) => setAllowMcp(e.target.checked)}
                  style={{ marginTop: "0.2rem" }}
                />
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: "0.4rem" }}>
                    <strong>MCP 协议服务</strong>
                    <span
                      className="badge"
                      style={{
                        fontSize: "0.7rem",
                        padding: "0.05rem 0.35rem",
                        background: "rgba(168, 85, 247, 0.15)",
                        color: "#a855f7",
                        border: "1px solid rgba(168, 85, 247, 0.3)",
                      }}
                    >
                      Agent MCP
                    </span>
                  </div>
                  <div style={{ fontSize: "0.75rem", color: "var(--text-muted)", marginTop: "0.15rem" }}>
                    允许通过 <code>/api/mcp</code> 接入 AI Agent (Cursor, Claude, Cline, Antigravity)
                  </div>
                </div>
              </label>
            </div>
            {!allowApi && !allowMcp && (
              <div style={{ color: "var(--color-danger, #ef4444)", fontSize: "0.75rem", marginTop: "0.4rem" }}>
                ⚠️ 必须至少保留一个协议通道，否则外部客户端将无法调用任何接口。
              </div>
            )}
          </div>

          <ApiKeyPermissionMatrix
            catalog={catalog}
            selectedPermissions={selectedPermissions}
            onChange={setSelectedPermissions}
          />

          {/* 弹窗底部操作 */}
          <div style={{ display: "flex", justifyContent: "flex-end", gap: "0.75rem", marginTop: "0.5rem" }}>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={onClose}
            >
              取消
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={isPending || !createName.trim()}
              onClick={handleSubmit}
            >
              {isPending ? "创建中..." : "确认生成"}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
