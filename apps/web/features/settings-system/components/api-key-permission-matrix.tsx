"use client";

import { useState } from "react";
import { ChevronDown, ChevronUp, Shield, Sparkles } from "lucide-react";
import {
  ApiKeyPermissionPreset,
  type ApiKeyPermissionModule,
  type PermissionStrategyType,
} from "@media-track/shared";

export interface ApiKeyPermissionMatrixProps {
  catalog: ApiKeyPermissionModule[];
  selectedPermissions: string[];
  onChange: (next: string[]) => void;
}

export function ApiKeyPermissionMatrix({
  catalog,
  selectedPermissions,
  onChange,
}: ApiKeyPermissionMatrixProps) {
  const [expandedModules, setExpandedModules] = useState<Record<string, boolean>>({
    media: true,
    storage: true,
    workflow: true,
    assistant: true,
    system: true,
    strm: true,
    mediaserver: true,
    extensions: true,
  });

  const handleApplyStrategy = (strategy: PermissionStrategyType) => {
    const leaves = ApiKeyPermissionPreset.applyStrategy(strategy, catalog);
    const allowed = new Set(
      catalog.flatMap((m) => m.leaves.filter((l) => l.isAllowed !== false).map((l) => l.id)),
    );
    onChange(leaves.filter((id) => allowed.has(id)));
  };

  const handleToggleModule = (module: ApiKeyPermissionModule) => {
    const currentSet = new Set(selectedPermissions);
    const allowedIds = module.leaves.filter((l) => l.isAllowed !== false).map((l) => l.id);
    if (allowedIds.length === 0) return;
    if (allowedIds.every((id) => currentSet.has(id))) {
      onChange(selectedPermissions.filter((id) => !allowedIds.includes(id)));
    } else {
      onChange(Array.from(new Set([...selectedPermissions, ...allowedIds])));
    }
  };

  const handleToggleLeaf = (leafId: string) => {
    onChange(
      selectedPermissions.includes(leafId)
        ? selectedPermissions.filter((id) => id !== leafId)
        : [...selectedPermissions, leafId],
    );
  };

  const toggleAccordion = (modId: string) => {
    setExpandedModules((prev) => ({ ...prev, [modId]: !(prev[modId] ?? true) }));
  };

  const selectedSet = new Set(selectedPermissions);

  return (
    <>
      <div>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.4rem" }}>
          <span style={{ fontSize: "0.875rem", fontWeight: 500 }}>快速策略预设</span>
          <span style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>
            已选 {selectedPermissions.length} 项能力
          </span>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem" }}>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => handleApplyStrategy("safe_automation")} style={{ display: "inline-flex", alignItems: "center", gap: "0.3rem" }}>
            <Shield size={13} /> 安全自动化 (推荐)
          </button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => handleApplyStrategy("readonly")} style={{ display: "inline-flex", alignItems: "center", gap: "0.3rem" }}>
            <Sparkles size={13} /> 只读模式
          </button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => handleApplyStrategy("full")}>
            完整权限 (排除高危)
          </button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => handleApplyStrategy("clear")}>
            清空选择
          </button>
        </div>
      </div>

      <div>
        <label style={{ display: "block", fontSize: "0.875rem", marginBottom: "0.5rem", fontWeight: 600 }}>
          权限范围与功能模块勾选
        </label>
        <div style={{ display: "grid", gap: "0.65rem" }}>
          {catalog.map((module) => {
            const hasAllowed = module.leaves.some((l) => l.isAllowed !== false);
            const moduleState = ApiKeyPermissionPreset.calculateModuleState(module, selectedSet);
            const isExpanded = expandedModules[module.id] ?? true;

            return (
              <div key={module.id} style={{ border: "1px solid var(--border-subtle)", borderRadius: "0.5rem", overflow: "hidden" }}>
                <div style={{ background: "var(--bg-hover)", padding: "0.55rem 0.8rem", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: "0.5rem", cursor: hasAllowed ? "pointer" : "not-allowed", opacity: hasAllowed ? 1 : 0.6, fontWeight: 600, fontSize: "0.9rem" }}>
                    <input
                      type="checkbox"
                      checked={moduleState === "checked"}
                      disabled={!hasAllowed}
                      ref={(el) => {
                        if (el) el.indeterminate = moduleState === "indeterminate";
                      }}
                      onChange={() => handleToggleModule(module)}
                    />
                    <span>{module.name}</span>
                    <span style={{ fontSize: "0.8rem", fontWeight: 400, color: "var(--text-muted)" }}>
                      ({module.description})
                    </span>
                  </label>
                  <button
                    type="button"
                    className="btn btn-icon btn-ghost btn-sm"
                    onClick={() => toggleAccordion(module.id)}
                    aria-label={isExpanded ? "收起模块" : "展开模块"}
                  >
                    {isExpanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                  </button>
                </div>

                {isExpanded && (
                  <div style={{ padding: "0.6rem 0.9rem", display: "grid", gap: "0.45rem", background: "var(--bg-surface)" }}>
                    {module.leaves.map((leaf) => {
                      const isAllowed = leaf.isAllowed !== false;
                      const checked = selectedSet.has(leaf.id);
                      return (
                        <label
                          key={leaf.id}
                          style={{
                            display: "flex",
                            justifyContent: "space-between",
                            alignItems: "center",
                            fontSize: "0.85rem",
                            cursor: isAllowed ? "pointer" : "not-allowed",
                            opacity: isAllowed ? 1 : 0.45,
                            padding: "0.25rem 0.4rem",
                            borderRadius: "0.375rem",
                          }}
                        >
                          <span style={{ display: "inline-flex", alignItems: "center", gap: "0.5rem" }}>
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={!isAllowed}
                              onChange={() => isAllowed && handleToggleLeaf(leaf.id)}
                            />
                            <strong>{leaf.name}</strong>
                            <span style={{ color: "var(--text-muted)", fontSize: "0.8rem" }}>{leaf.description}</span>
                          </span>
                          <span style={{ display: "inline-flex", alignItems: "center", gap: "0.35rem" }}>
                            {leaf.supportsMcp && (
                              <span className="badge is-on" style={{ fontSize: "0.7rem", padding: "0.1rem 0.4rem" }} title="此权限支持通过 MCP Server 向 AI Agent 动态投影">
                                MCP
                              </span>
                            )}
                            {!isAllowed && (
                              <span className="badge is-error" style={{ fontSize: "0.7rem", padding: "0.1rem 0.4rem" }} title="超出您当前角色的权限委派边界">
                                超出当前角色
                              </span>
                            )}
                            <span className={`badge ${leaf.riskLevel === "Dangerous" ? "is-error" : leaf.riskLevel === "Execute" ? "is-warn" : "is-on"}`} style={{ fontSize: "0.7rem", padding: "0.1rem 0.4rem" }}>
                              {leaf.riskLevel}
                            </span>
                          </span>
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </>
  );
}
