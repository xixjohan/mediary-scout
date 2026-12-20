"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Folder, HardDrive, X } from "lucide-react";
import type { StrmDeliveryMode, StrmScanMode, StrmTask } from "@media-track/workflow";
import { RemoteFolderPickerModal } from "./remote-folder-picker-modal";
import { LocalFolderPickerModal } from "./local-folder-picker-modal";

export interface StrmTaskStorageItem {
  id: string;
  name: string;
  provider: string;
}

interface MediaServerConfigItem {
  id: string;
  name: string;
  serverType: string;
  detectedLibraries?: Array<{ id: string; name: string; type: string; locations: string[] }>;
}

interface StrmTaskFormState {
  name: string;
  storageId: string;
  remoteFolderId: string;
  remotePath: string;
  localOutputDir: string;
  scanMode: StrmScanMode;
  deliveryMode: StrmDeliveryMode;
  scanIntervalMinutes: number;
  extensions: string;
  minFileSizeMb: number;
  excludeKeywords: string;
  mediaServerId: string;
  mediaLibraryId: string;
  mediaLibraryName: string;
  isActive?: boolean | undefined;
}

const INPUT_STYLE = {
  width: "100%",
  padding: "0.5rem",
  borderRadius: "6px",
  background: "#222",
  border: "1px solid #444",
  color: "#fff",
} as const;

function buildInitialForm(storages: StrmTaskStorageItem[], task?: StrmTask): StrmTaskFormState {
  if (task) {
    return {
      name: task.name,
      storageId: task.storageId,
      remoteFolderId: task.remoteFolderId,
      remotePath: task.remotePath,
      localOutputDir: task.localOutputDir,
      scanMode: task.scanMode,
      deliveryMode: task.deliveryMode ?? "redirect",
      scanIntervalMinutes: task.scanIntervalMinutes,
      extensions: task.extensions,
      minFileSizeMb: task.minFileSizeMb,
      excludeKeywords: task.excludeKeywords || "",
      mediaServerId: task.mediaServerId || "",
      mediaLibraryId: task.mediaLibraryId || "",
      mediaLibraryName: task.mediaLibraryName || "",
      isActive: task.isActive,
    };
  }
  return {
    name: "",
    storageId: storages[0]?.id || "",
    remoteFolderId: "0",
    remotePath: "/Media/Movies",
    localOutputDir: "data/strm/movies",
    scanMode: "incremental_missing",
    deliveryMode: storages[0]?.provider === "pan115" ? "proxy" : "redirect",
    scanIntervalMinutes: 360,
    extensions: "mp4;mkv;ts;avi;mov;wmv;iso;flv",
    minFileSizeMb: 100,
    excludeKeywords: "",
    mediaServerId: "",
    mediaLibraryId: "",
    mediaLibraryName: "",
  };
}

function strmSubmitLabel(isEdit: boolean, saving: boolean): string {
  if (saving) return isEdit ? "正在保存..." : "创建中...";
  return isEdit ? "保存修改" : "保存并启用";
}

function libTypeLabel(type: string): string {
  if (type === "movie") return "电影";
  if (type === "show") return "剧集";
  return "其它";
}

export function StrmTaskFormModal({
  mode,
  task,
  storages,
  onClose,
  onSuccess,
}: {
  mode: "create" | "edit";
  task?: StrmTask;
  storages: StrmTaskStorageItem[];
  onClose: () => void;
  onSuccess: (name: string) => void;
}) {
  const isEdit = mode === "edit" && task !== undefined;
  const [mounted, setMounted] = useState(false);
  const [mediaServers, setMediaServers] = useState<MediaServerConfigItem[]>([]);
  const [form, setForm] = useState<StrmTaskFormState>(() => buildInitialForm(storages, task));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showRemotePicker, setShowRemotePicker] = useState(false);
  const [showLocalPicker, setShowLocalPicker] = useState(false);

  useEffect(() => {
    setMounted(true);
    const controller = new AbortController();
    fetch("/api/mediaserver/configs", { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : []))
      .then((data) => {
        if (!controller.signal.aborted && Array.isArray(data)) setMediaServers(data);
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const url = isEdit ? `/api/strm/tasks/${task.id}` : "/api/strm/tasks";
      const res = await fetch(url, {
        method: isEdit ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || (isEdit ? "更新任务失败" : "创建任务失败"));
      onSuccess(data.name || form.name);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  if (!mounted) return null;
  const selectedServer = mediaServers.find((s) => s.id === form.mediaServerId);
  const isPan115 = storages.find((s) => s.id === form.storageId)?.provider === "pan115";

  return createPortal(
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.75)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 9999, backdropFilter: "blur(6px)" }}>
      <div style={{ background: "var(--bg-base, #18181b)", border: "1px solid var(--border, #333)", borderRadius: "12px", padding: "1.5rem", width: "100%", maxWidth: "580px", maxHeight: "90vh", overflowY: "auto" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "1rem" }}>
          <h3 style={{ margin: 0, fontSize: "1.2rem", fontWeight: 600 }}>
            {isEdit ? "编辑 STRM 同步任务" : "新建 STRM 任务计划"}
          </h3>
          <button type="button" onClick={onClose} className="btn btn-ghost" style={{ padding: "0.25rem" }}>
            <X size={18} />
          </button>
        </div>

        {error && (
          <div style={{ padding: "0.75rem", background: "rgba(239, 68, 68, 0.15)", borderRadius: "6px", color: "#ef4444", fontSize: "0.85rem", marginBottom: "1rem" }}>
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} style={{ display: "grid", gap: "0.85rem" }}>
          <div>
            <label style={{ display: "block", fontSize: "0.85rem", marginBottom: "0.25rem", color: "#ccc" }}>任务名称</label>
            <input
              type="text"
              required
              className="input"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              placeholder={isEdit ? undefined : "如：115 电影库"}
              style={INPUT_STYLE}
            />
          </div>

          <div>
            <label style={{ display: "block", fontSize: "0.85rem", marginBottom: "0.25rem", color: "#ccc" }}>关联网盘</label>
            <select
              className="input"
              value={form.storageId}
              onChange={(e) => {
                const sel = storages.find((s) => s.id === e.target.value);
                setForm({
                  ...form,
                  storageId: e.target.value,
                  deliveryMode: !isEdit && sel?.provider === "pan115" ? "proxy" : form.deliveryMode,
                });
              }}
              style={INPUT_STYLE}
            >
              {storages.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({s.provider})
                </option>
              ))}
            </select>
          </div>

          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.25rem" }}>
              <label style={{ fontSize: "0.85rem", color: "#ccc" }}>远端网盘目录</label>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setShowRemotePicker(true)}
                style={{ display: "inline-flex", alignItems: "center", gap: "0.25rem", fontSize: "0.75rem", color: "#60a5fa", padding: "0.15rem 0.4rem" }}
              >
                <HardDrive size={13} /> 可视化选择网盘目录
              </button>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 2fr", gap: "0.5rem" }}>
              <input
                type="text"
                required
                className="input"
                value={form.remoteFolderId}
                onChange={(e) => setForm({ ...form, remoteFolderId: e.target.value })}
                placeholder={isEdit ? "目录 ID" : "如 0 或 cid"}
                style={INPUT_STYLE}
              />
              <input
                type="text"
                required
                className="input"
                value={form.remotePath}
                onChange={(e) => setForm({ ...form, remotePath: e.target.value })}
                placeholder={isEdit ? "路径展示，如 /Media/Movies" : "如 /Media/Movies"}
                style={INPUT_STYLE}
              />
            </div>
          </div>

          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "0.25rem" }}>
              <label style={{ fontSize: "0.85rem", color: "#ccc" }}>本地 STRM 输出目录（程序相对路径，如 data/strm/movies）</label>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setShowLocalPicker(true)}
                style={{ display: "inline-flex", alignItems: "center", gap: "0.25rem", fontSize: "0.75rem", color: "#34d399", padding: "0.15rem 0.4rem" }}
              >
                <Folder size={13} /> 可视化选择本地目录
              </button>
            </div>
            <input
              type="text"
              required
              className="input"
              value={form.localOutputDir}
              onChange={(e) => setForm({ ...form, localOutputDir: e.target.value })}
              placeholder="如 data/strm/movies"
              style={INPUT_STYLE}
            />
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0.5rem" }}>
            <div>
              <label style={{ display: "block", fontSize: "0.85rem", marginBottom: "0.25rem", color: "#ccc" }}>扫描模式</label>
              <select
                className="input"
                value={form.scanMode}
                onChange={(e) => setForm({ ...form, scanMode: e.target.value as StrmScanMode })}
                style={INPUT_STYLE}
              >
                <option value="incremental_missing">增量同步（补新增 + 清已删除）</option>
                <option value="incremental_update">增量同步（补新增 + 覆盖 + 清已删除）</option>
                <option value="full_sync">全量镜像（强制对齐，含空盘保护）</option>
              </select>
            </div>
            <div>
              <label style={{ display: "block", fontSize: "0.85rem", marginBottom: "0.25rem", color: "#ccc" }}>串流访问方式</label>
              <select
                className="input"
                value={form.deliveryMode}
                onChange={(e) => setForm({ ...form, deliveryMode: e.target.value as StrmDeliveryMode })}
                style={INPUT_STYLE}
              >
                <option value="proxy">服务端代理（推荐，支持 HTTP 206 中继，全平台高兼容）</option>
                <option value="redirect">302 重定向（客户端直连 CDN，适合 Infuse 等原生播放器）</option>
              </select>
              {isPan115 && (
                <div style={{ fontSize: "0.75rem", color: "#f59e0b", marginTop: "0.35rem", lineHeight: 1.4 }}>
                  115网盘严格绑定 UA 与防盗链，推荐使用「服务端代理」，302重定向可能导致 PotPlayer/浏览器 403 或弹下载
                </div>
              )}
            </div>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: "0.5rem" }}>
            <div>
              <label style={{ display: "block", fontSize: "0.85rem", marginBottom: "0.25rem", color: "#ccc" }}>包含后缀（分号分隔）</label>
              <input
                type="text"
                className="input"
                value={form.extensions}
                onChange={(e) => setForm({ ...form, extensions: e.target.value })}
                style={INPUT_STYLE}
              />
            </div>
            <div>
              <label style={{ display: "block", fontSize: "0.85rem", marginBottom: "0.25rem", color: "#ccc" }}>最小体积 (MB)</label>
              <input
                type="number"
                className="input"
                value={form.minFileSizeMb}
                onChange={(e) => setForm({ ...form, minFileSizeMb: Number(e.target.value) })}
                style={INPUT_STYLE}
              />
            </div>
          </div>

          <div style={{ padding: "0.75rem", background: "#222", border: "1px dashed #444", borderRadius: "8px" }}>
            <label style={{ display: "block", fontSize: "0.85rem", fontWeight: 600, marginBottom: "0.4rem", color: "#60a5fa" }}>
              关联远程影视库 (可选，生成后精准触发刷新)
            </label>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0.5rem" }}>
              <div>
                <span style={{ display: "block", fontSize: "0.75rem", color: "#aaa", marginBottom: "0.2rem" }}>媒体服务器</span>
                <select
                  className="input"
                  value={form.mediaServerId}
                  onChange={(e) => {
                    const serverId = e.target.value;
                    const server = mediaServers.find((s) => s.id === serverId);
                    const firstLib = server?.detectedLibraries?.[0];
                    setForm({
                      ...form,
                      mediaServerId: serverId,
                      mediaLibraryId: firstLib ? firstLib.id : "",
                      mediaLibraryName: firstLib ? firstLib.name : "",
                    });
                  }}
                  style={{ width: "100%", padding: "0.45rem", borderRadius: "6px", background: "#18181b", border: "1px solid #444", color: "#fff", fontSize: "0.85rem" }}
                >
                  <option value="">-- 未关联 (独立生成) --</option>
                  {mediaServers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} ({s.serverType.toUpperCase()})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <span style={{ display: "block", fontSize: "0.75rem", color: "#aaa", marginBottom: "0.2rem" }}>目标影视库</span>
                <select
                  className="input"
                  disabled={!form.mediaServerId}
                  value={form.mediaLibraryId}
                  onChange={(e) => {
                    const libId = e.target.value;
                    const lib = selectedServer?.detectedLibraries?.find((l) => l.id === libId);
                    setForm({
                      ...form,
                      mediaLibraryId: libId,
                      mediaLibraryName: lib ? lib.name : "",
                    });
                  }}
                  style={{ width: "100%", padding: "0.45rem", borderRadius: "6px", background: "#18181b", border: "1px solid #444", color: form.mediaServerId ? "#fff" : "#666", fontSize: "0.85rem" }}
                >
                  <option value="">-- 自适应推导 --</option>
                  {selectedServer?.detectedLibraries?.map((lib) => (
                    <option key={lib.id} value={lib.id}>
                      {lib.name} ({libTypeLabel(lib.type)})
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div style={{ fontSize: "0.72rem", color: "#888", marginTop: "0.35rem" }}>
              一个影视库（如 Plex 电影库）支持关联多个 STRM 任务；任务生成 .strm 后将精准通知该库进行局部路径扫描。
            </div>
          </div>

          <div style={{ display: "flex", justifyContent: "flex-end", gap: "0.5rem", marginTop: "1rem" }}>
            <button type="button" className="btn btn-secondary" onClick={onClose}>
              取消
            </button>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              {strmSubmitLabel(isEdit, saving)}
            </button>
          </div>
        </form>

        {showRemotePicker && (
          <RemoteFolderPickerModal
            storageId={form.storageId}
            initialFolderId={form.remoteFolderId}
            onSelect={(folderId, fullPath) => {
              setForm((prev) => ({ ...prev, remoteFolderId: folderId, remotePath: fullPath }));
            }}
            onClose={() => setShowRemotePicker(false)}
          />
        )}

        {showLocalPicker && (
          <LocalFolderPickerModal
            initialPath={form.localOutputDir}
            onSelect={(selectedPath) => {
              setForm((prev) => ({ ...prev, localOutputDir: selectedPath }));
            }}
            onClose={() => setShowLocalPicker(false)}
          />
        )}
      </div>
    </div>,
    document.body,
  );
}
