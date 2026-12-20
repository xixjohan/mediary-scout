"use client";

import { useEffect, useState, useCallback, useRef, useTransition } from "react";
import { useRouter } from "next/navigation";
import { CheckSquare } from "lucide-react";
import type {
  MediaLibrary,
  LibraryMediaItem,
  LibraryPathBinding,
  BatchRematchResponse,
} from "@media-track/contracts";
import {
  buildLibraryItemsSearchParams,
  useLibraryScanSync,
} from "./use-library-scan-sync";
import type { ConnectedStorageView } from "../../../lib/workflow-runtime";
import { LibraryGrid } from "./library-grid";
import { LibraryItemModal } from "./library-item-modal";
import { CreateLibraryModal } from "./create-library-modal";
import { LibrarySettingsModal } from "./library-settings-modal";
import { LibraryFolderExplorer } from "./library-folder-explorer";
import { ScanProgressBar } from "./scan-progress-bar";
import { LibraryTabsBar } from "./library-tabs-bar";
import { LibraryToolbar } from "./library-toolbar";
import { LibraryBatchBar } from "./library-batch-bar";
import { AiBatchReportModal } from "./ai-batch-report-modal";

export interface LibraryViewProps {
  initialLibraries: MediaLibrary[];
  storages: ConnectedStorageView[];
  /** 影视库管理面（新建/扫描/路径绑定/批量改删）。成员只看内容，不持有它。
   *  注意：隐藏入口只是体验；真正的关闭点是 API 上的 library:manage 断言。 */
  canManage?: boolean;
}

function computeCategories(currentLibrary: MediaLibrary | null, activeLibraryId: string) {
  const libraryType = currentLibrary?.libraryType;
  return [
    { id: "all", label: "全部" },
    ...(activeLibraryId === "all"
      ? [
          { id: "movie", label: "电影" },
          { id: "tv", label: "剧集/动漫" },
        ]
      : libraryType === "movie"
        ? [{ id: "movie", label: "电影" }]
        : libraryType === "tv"
          ? [{ id: "tv", label: "剧集" }]
          : libraryType === "anime"
            ? [{ id: "anime", label: "动漫" }]
            : [
                { id: "movie", label: "电影" },
                { id: "tv", label: "剧集" },
              ]),
    { id: "folder", label: "文件夹" },
    { id: "needs_review", label: "待审核" },
  ];
}

export function LibraryView({ initialLibraries, storages, canManage = true }: LibraryViewProps) {
  const router = useRouter();
  const [libraries, setLibraries] = useState<MediaLibrary[]>(initialLibraries);
  const [activeLibraryId, setActiveLibraryId] = useState<string>(
    initialLibraries[0]?.id || "all",
  );

  const [items, setItems] = useState<LibraryMediaItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [currentBindings, setCurrentBindings] = useState<LibraryPathBinding[]>([]);

  // 动态分类视图: "all" | "movie" | "tv" | "anime" | "folder" | "needs_review"
  const [viewCategory, setViewCategory] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState("");
  const [, startTransition] = useTransition();

  // 批量多选状态
  const [isSelecting, setIsSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [batchProcessing, setBatchProcessing] = useState(false);
  const [batchResult, setBatchResult] = useState<BatchRematchResponse | null>(null);
  const [batchError, setBatchError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const confirmDeleteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 弹窗状态
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      if (confirmDeleteTimerRef.current) {
        clearTimeout(confirmDeleteTimerRef.current);
        confirmDeleteTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!searchQuery.trim()) {
      setDebouncedSearchQuery("");
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedSearchQuery(searchQuery);
    }, 250);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  const fetchLibraries = useCallback(async () => {
    try {
      const res = await fetch("/api/library");
      if (res.ok) {
        const json = await res.json();
        setLibraries(json.libraries || []);
      }
    } catch (err) {
      console.error("加载影视库列表失败:", err);
    }
  }, []);

  const fetchBindings = useCallback(async () => {
    if (activeLibraryId === "all") {
      setCurrentBindings([]);
      return;
    }
    try {
      const res = await fetch(`/api/library/${activeLibraryId}/paths`);
      if (res.ok) {
        const json = await res.json();
        setCurrentBindings(json.bindings || []);
      }
    } catch (err) {
      console.warn("加载当前库绑定路径失败:", err);
    }
  }, [activeLibraryId]);

  useEffect(() => {
    void fetchBindings();
  }, [fetchBindings]);

  const fetchItems = useCallback(async (signal?: AbortSignal) => {
    if (viewCategory === "folder") return;

    try {
      setLoading(true);
      const params = buildLibraryItemsSearchParams(viewCategory, debouncedSearchQuery);
      const res = await fetch(
        `/api/library/${activeLibraryId}/items?${params.toString()}`,
        signal ? { signal } : undefined,
      );
      if (res.ok) {
        const json = await res.json();
        if (!signal?.aborted) {
          setItems(json.items || []);
        }
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      console.error("加载影视条目失败:", err);
    } finally {
      if (!signal?.aborted) {
        setLoading(false);
      }
    }
  }, [activeLibraryId, viewCategory, debouncedSearchQuery]);

  useEffect(() => {
    const controller = new AbortController();
    void fetchItems(controller.signal);
    return () => {
      controller.abort();
    };
  }, [fetchItems]);

  const handleScanComplete = useCallback(() => {
    void fetchLibraries();
    void fetchBindings();
    void fetchItems();
    router.refresh();
  }, [fetchLibraries, fetchBindings, fetchItems, router]);

  const {
    scanning,
    scanError,
    scanEvent,
    handleTriggerScan,
    handleCancelScan,
  } = useLibraryScanSync({
    activeLibraryId,
    canManage,
    onScanComplete: handleScanComplete,
  });

  const handleToggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSelectAll = () => {
    setSelectedIds(new Set(items.map((i) => i.id)));
  };

  const handleInvertSelect = () => {
    setSelectedIds((prev) => {
      const next = new Set<string>();
      for (const item of items) {
        if (!prev.has(item.id)) next.add(item.id);
      }
      return next;
    });
  };

  const handleBatchRematch = async () => {
    if (selectedIds.size === 0) return;
    setBatchProcessing(true);
    setBatchError(null);
    try {
      const res = await fetch("/api/library/items/batch-rematch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ itemIds: Array.from(selectedIds) }),
      });
      const data = (await res.json().catch(() => null)) as (BatchRematchResponse & { error?: string }) | null;
      if (!res.ok || !data || !Array.isArray(data.results)) {
        setBatchError(data?.error || `批量 AI 匹配失败 (HTTP ${res.status})`);
        return;
      }
      setBatchResult(data);
      setSelectedIds(new Set());
      setIsSelecting(false);
      void fetchItems();
    } catch (err) {
      setBatchError(err instanceof Error ? err.message : "批量 AI 匹配网络异常");
      console.error("批量 AI 匹配错误:", err);
    } finally {
      setBatchProcessing(false);
    }
  };

  const handleBatchAccept = async () => {
    if (selectedIds.size === 0) return;
    setBatchProcessing(true);
    setBatchError(null);
    try {
      const res = await fetch("/api/library/items/batch-action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ itemIds: Array.from(selectedIds), action: "accept" }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        setBatchError(data?.error || `批量审核通过失败 (HTTP ${res.status})`);
        return;
      }
      setSelectedIds(new Set());
      setIsSelecting(false);
      void fetchItems();
    } catch (err) {
      setBatchError(err instanceof Error ? err.message : "批量审核通过网络异常");
    } finally {
      setBatchProcessing(false);
    }
  };

  const handleBatchDelete = async () => {
    if (selectedIds.size === 0) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      if (confirmDeleteTimerRef.current) clearTimeout(confirmDeleteTimerRef.current);
      confirmDeleteTimerRef.current = setTimeout(() => {
        confirmDeleteTimerRef.current = null;
        setConfirmDelete(false);
      }, 4000);
      return;
    }
    if (confirmDeleteTimerRef.current) {
      clearTimeout(confirmDeleteTimerRef.current);
      confirmDeleteTimerRef.current = null;
    }
    setConfirmDelete(false);
    setBatchProcessing(true);
    setBatchError(null);
    try {
      const res = await fetch("/api/library/items/batch-action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ itemIds: Array.from(selectedIds), action: "delete" }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        setBatchError(data?.error || `批量删除失败 (HTTP ${res.status})`);
        return;
      }
      setSelectedIds(new Set());
      setIsSelecting(false);
      void fetchItems();
    } catch (err) {
      setBatchError(err instanceof Error ? err.message : "批量删除网络异常");
    } finally {
      setBatchProcessing(false);
    }
  };

  const currentLibrary = libraries.find((l) => l.id === activeLibraryId) || null;
  const categories = computeCategories(currentLibrary, activeLibraryId);

  return (
    <div style={{ padding: "0 0 4rem 0", position: "relative" }}>
      <LibraryTabsBar
        libraries={libraries}
        activeLibraryId={activeLibraryId}
        onSelectLibrary={(id) => {
          setActiveLibraryId(id);
          setViewCategory("all");
        }}
        onCreateLibrary={() => setShowCreateModal(true)}
        canManage={canManage}
      />

      <LibraryToolbar
        currentLibrary={currentLibrary}
        scanning={scanning}
        onTriggerScan={() => void handleTriggerScan(false)}
        onCancelScan={() => void handleCancelScan()}
        onOpenSettings={() => setShowSettingsModal(true)}
        categories={categories}
        viewCategory={viewCategory}
        onSelectCategory={setViewCategory}
        isSelecting={isSelecting}
        onToggleSelectMode={() => {
          setIsSelecting((prev) => !prev);
          setSelectedIds(new Set());
        }}
        searchQuery={searchQuery}
        onSearchChange={(val) => {
          startTransition(() => {
            setSearchQuery(val);
          });
        }}
        canManage={canManage}
      />

      {isSelecting && viewCategory !== "folder" && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "0.75rem",
            marginBottom: "1rem",
            padding: "0.5rem 1rem",
            background: "rgba(34, 197, 94, 0.08)",
            border: "1px dashed rgba(34, 197, 94, 0.35)",
            borderRadius: "8px",
            fontSize: "0.85rem",
          }}
        >
          <span style={{ color: "var(--accent, #22c55e)", fontWeight: 600, display: "inline-flex", alignItems: "center", gap: "0.35rem" }}>
            <CheckSquare size={15} /> 批量管理模式
          </span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={handleSelectAll} style={{ fontSize: "0.75rem", padding: "0.2rem 0.5rem" }}>
            全选本页 ({items.length})
          </button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={handleInvertSelect} style={{ fontSize: "0.75rem", padding: "0.2rem 0.5rem" }}>
            反选
          </button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSelectedIds(new Set())} style={{ fontSize: "0.75rem", padding: "0.2rem 0.5rem" }}>
            清空已选
          </button>
        </div>
      )}

      {batchError && (
        <div style={{ marginBottom: "1rem", padding: "0.75rem 1rem", background: "rgba(239, 68, 68, 0.15)", border: "1px solid rgba(239, 68, 68, 0.3)", color: "#ef4444", borderRadius: "8px", fontSize: "0.85rem" }}>
          批量操作异常: {batchError}
        </div>
      )}

      {scanError && (
        <div style={{ marginBottom: "1rem", padding: "0.75rem 1rem", background: "rgba(239, 68, 68, 0.15)", border: "1px solid rgba(239, 68, 68, 0.3)", color: "#ef4444", borderRadius: "8px", fontSize: "0.85rem" }}>
          扫描异常: {scanError}
        </div>
      )}

      {scanning && scanEvent && (
        <div style={{ marginBottom: "1.5rem" }}>
          <ScanProgressBar event={scanEvent} />
        </div>
      )}

      {viewCategory === "folder" ? (
        <LibraryFolderExplorer
          libraryId={activeLibraryId}
          bindings={currentBindings}
          storages={storages}
          defaultDeliveryMode={currentLibrary?.defaultDeliveryMode ?? "redirect"}
        />
      ) : activeLibraryId !== "all" && currentBindings.length === 0 ? (
        <div
          style={{
            padding: "4rem 2rem",
            textAlign: "center",
            background: "rgba(255, 255, 255, 0.02)",
            border: "1px dashed var(--border-color, rgba(255, 255, 255, 0.15))",
            borderRadius: "12px",
            marginTop: "1rem",
          }}
        >
          <div style={{ fontSize: "3rem", marginBottom: "1rem" }}>📂</div>
          <h3
            style={{
              fontSize: "1.15rem",
              fontWeight: 600,
              color: "var(--text, #fff)",
              marginBottom: "0.5rem",
            }}
          >
            当前影视库尚未绑定网盘目录
          </h3>
          <p
            style={{
              color: "var(--text-muted, #888)",
              fontSize: "0.875rem",
              maxWidth: "520px",
              margin: "0 auto 1.5rem",
              lineHeight: 1.6,
            }}
          >
            请点击下方或顶栏的“库设置与路径”绑定 115 或夸克等云端目录。系统将自动建立多版本索引、递归刮削海报并识别音画质规格。
          </p>
          {canManage && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setShowSettingsModal(true)}
              style={{ padding: "0.6rem 1.5rem", fontSize: "0.9rem" }}
            >
              ⚙️ 立即绑定网盘目录
            </button>
          )}
        </div>
      ) : (
        <LibraryGrid
          items={items}
          onSelectItem={(item) => setSelectedItemId(item.id)}
          loading={loading}
          isSelecting={isSelecting}
          selectedIds={selectedIds}
          onToggleSelect={handleToggleSelect}
        />
      )}

      {isSelecting && (
        <LibraryBatchBar
          selectedCount={selectedIds.size}
          batchProcessing={batchProcessing}
          confirmDelete={confirmDelete}
          onBatchRematch={() => { void handleBatchRematch(); }}
          onBatchAccept={() => { void handleBatchAccept(); }}
          onBatchDelete={() => { void handleBatchDelete(); }}
          onCancel={() => {
            if (confirmDeleteTimerRef.current) {
              clearTimeout(confirmDeleteTimerRef.current);
              confirmDeleteTimerRef.current = null;
            }
            setConfirmDelete(false);
            setBatchError(null);
            setSelectedIds(new Set());
            setIsSelecting(false);
          }}
        />
      )}

      {batchResult && (
        <AiBatchReportModal report={batchResult} onClose={() => setBatchResult(null)} />
      )}

      {showCreateModal && (
        <CreateLibraryModal
          onClose={() => setShowCreateModal(false)}
          onCreated={() => {
            void fetchLibraries();
          }}
        />
      )}

      {showSettingsModal && currentLibrary && (
        <LibrarySettingsModal
          library={currentLibrary}
          storages={storages}
          onClose={() => setShowSettingsModal(false)}
          onUpdated={() => {
            void fetchLibraries();
            void fetchBindings();
            void fetchItems();
          }}
          onTriggerScan={(bindingId) => {
            void handleTriggerScan(false, bindingId);
          }}
        />
      )}

      {selectedItemId && (
        <LibraryItemModal
          itemId={selectedItemId}
          onClose={() => setSelectedItemId(null)}
          onRefresh={fetchItems}
        />
      )}
    </div>
  );
}
