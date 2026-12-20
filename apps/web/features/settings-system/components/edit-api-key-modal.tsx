"use client";

import { useEffect, useState, useTransition } from "react";
import { createPortal } from "react-dom";
import { KeyRound, X } from "lucide-react";
import type { ApiKeyPermissionModule, ApiKeyV2Entity } from "@media-track/shared";
import { ApiKeyPermissionMatrix } from "./api-key-permission-matrix";

export type ApiKeySafeItem = Omit<ApiKeyV2Entity, "keyHash"> & {
  hasExpired?: boolean;
};

export interface EditApiKeyModalProps {
  apiKey: ApiKeySafeItem;
  catalog: ApiKeyPermissionModule[];
  onClose: () => void;
  onSuccess: (updated: ApiKeySafeItem) => void;
}

export function EditApiKeyModal({
  apiKey,
  catalog,
  onClose,
  onSuccess,
}: EditApiKeyModalProps) {
  const [name, setName] = useState(apiKey.name);
  const [expiresOption, setExpiresOption] = useState<string>("keep");
  const [allowApi, setAllowApi] = useState(apiKey.allowApi !== false);
  const [allowMcp, setAllowMcp] = useState(apiKey.allowMcp !== false);
  const [selectedPermissions, setSelectedPermissions] = useState<string[]>(
    apiKey.permissions || []
  );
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
    if (!name.trim()) {
      setError("请输入 API Key 名称");
      return;
    }
    if (!allowApi && !allowMcp) {
      setError("必须至少启用 REST API 或 MCP 协议中的一个访问通道");
      return;
    }

    startTransition(async () => {
      setError(null);
      try {
        let nextExpiresAt: number | null | undefined = undefined;
        if (expiresOption === "keep") {
          nextExpiresAt = apiKey.expiresAt;
        } else if (expiresOption === "never") {
          nextExpiresAt = null;
        } else {
          const days = parseInt(expiresOption, 10);
          nextExpiresAt = Date.now() + days * 24 * 60 * 60 * 1000;
        }

        const res = await fetch(`/api/settings/api-keys/${apiKey.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: name.trim(),
            permissions: selectedPermissions,
            allowApi,
            allowMcp,
            expiresAt: nextExpiresAt,
          }),
        });

        if (!res.ok) {
          const err = await res.json().catch(() => null);
          throw new Error(err?.error || "更新 API Key 失败");
        }

        const data = await res.json();
        onSuccess(data.entity);
        onClose();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    });
  };

  if (!mounted) return null;

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 9999,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: "rgba(0,0,0,0.75)",
        backdropFilter: "blur(4px)",
        padding: "1rem",
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="card"
        style={{
          width: "100%",
          maxWidth: "760px",
          maxHeight: "90vh",
          display: "flex",
          flexDirection: "column",
          gap: "1rem",
          padding: "1.5rem",
          backgroundColor: "var(--bg-surface)",
          borderRadius: "0.75rem",
          boxShadow: "0 20px 25px -5px rgba(0,0,0,0.5)",
          overflow: "hidden",
        }}
      >
        {/* 标题栏 */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
            <KeyRound size={20} style={{ color: "var(--accent)" }} />
            <h3 style={{ margin: 0, fontSize: "1.2rem", fontWeight: 600 }}>编辑 API Key 授权</h3>
          </div>
          <button
            type="button"
            className="btn btn-icon btn-ghost"
            onClick={onClose}
            aria-label="关闭编辑窗口"
          >
            <X size={18} />
          </button>
        </div>

        {/* 凭据信息提示条 */}
        <div
          style={{
            padding: "0.75rem 1rem",
            borderRadius: "0.5rem",
            backgroundColor: "rgba(255,255,255,0.04)",
            border: "1px solid var(--border-subtle)",
            fontSize: "0.85rem",
            color: "var(--text-muted)",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <span>
            目标凭据: <strong style={{ color: "var(--text)" }}>{apiKey.maskedKey}</strong>
          </span>
          <span style={{ fontSize: "0.75rem", color: "var(--accent)" }}>
            ⚡ 密钥保持不变 · 客户端免重新配置
          </span>
        </div>

        {error && (
          <div
            style={{
              padding: "0.75rem 1rem",
              borderRadius: "0.5rem",
              backgroundColor: "rgba(239, 68, 68, 0.15)",
              color: "#ef4444",
              fontSize: "0.875rem",
            }}
          >
            {error}
          </div>
        )}

        {/* 表单滚动容器 */}
        <div
          style={{
            overflowY: "auto",
            display: "flex",
            flexDirection: "column",
            gap: "1.25rem",
            paddingRight: "0.5rem",
          }}
        >
          {/* Key 名称 */}
          <div>
            <label
              style={{ display: "block", marginBottom: "0.4rem", fontSize: "0.875rem", fontWeight: 500 }}
            >
              Key 名称
            </label>
            <input
              type="text"
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如: Cursor AI Agent / 自动化同步脚本"
              style={{ width: "100%" }}
            />
          </div>

          {/* 有效期续期设置 */}
          <div>
            <label
              style={{ display: "block", marginBottom: "0.4rem", fontSize: "0.875rem", fontWeight: 500 }}
            >
              有效期调整
            </label>
            <select
              className="input"
              value={expiresOption}
              onChange={(e) => setExpiresOption(e.target.value)}
              style={{ width: "100%" }}
            >
              <option value="keep">保持现有有效期不变</option>
              <option value="7">延长至 7 天后</option>
              <option value="30">延长至 30 天后 (推荐)</option>
              <option value="90">延长至 90 天后</option>
              <option value="never">永久有效 (无到期时间)</option>
            </select>
          </div>

          {/* 访问通道 Scope */}
          <div>
            <label
              style={{ display: "block", marginBottom: "0.4rem", fontSize: "0.875rem", fontWeight: 500 }}
            >
              协议通道权限 (Channel Scope)
            </label>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0.75rem" }}>
              <label
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  gap: "0.5rem",
                  padding: "0.6rem 0.8rem",
                  borderRadius: "0.5rem",
                  border: "1px solid var(--border-subtle)",
                  backgroundColor: allowApi ? "rgba(16, 185, 129, 0.08)" : "transparent",
                  cursor: "pointer",
                }}
              >
                <input
                  type="checkbox"
                  checked={allowApi}
                  onChange={(e) => setAllowApi(e.target.checked)}
                  style={{ marginTop: "0.2rem" }}
                />
                <div>
                  <div style={{ fontWeight: 600, fontSize: "0.85rem" }}>REST API 访问</div>
                  <div style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>
                    允许调用 <code>/api/*</code> 标准 HTTP REST 接口
                  </div>
                </div>
              </label>

              <label
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  gap: "0.5rem",
                  padding: "0.6rem 0.8rem",
                  borderRadius: "0.5rem",
                  border: "1px solid var(--border-subtle)",
                  backgroundColor: allowMcp ? "rgba(16, 185, 129, 0.08)" : "transparent",
                  cursor: "pointer",
                }}
              >
                <input
                  type="checkbox"
                  checked={allowMcp}
                  onChange={(e) => setAllowMcp(e.target.checked)}
                  style={{ marginTop: "0.2rem" }}
                />
                <div>
                  <div style={{ fontWeight: 600, fontSize: "0.85rem" }}>MCP 协议服务</div>
                  <div style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>
                    允许接入 AI Agent (Cursor, Claude, Cline)
                  </div>
                </div>
              </label>
            </div>
          </div>

          <ApiKeyPermissionMatrix
            catalog={catalog}
            selectedPermissions={selectedPermissions}
            onChange={setSelectedPermissions}
          />

        </div>

        {/* 弹窗底部操作 */}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: "0.75rem", marginTop: "0.5rem" }}>
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={isPending}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={isPending || !name.trim()}
            onClick={handleSubmit}
          >
            {isPending ? "保存中..." : "保存修改"}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
