"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ConnectedStorageView } from "../../../../lib/workflow-runtime";
import type { ResourceCandidateView } from "@media-track/workflow";
import { RemoteFolderPickerModal } from "./remote-folder-picker-modal";
import {
  DEFAULT_FILTER_CRITERIA,
  extractFacets,
  filterCandidates,
  paginateCandidates,
  sortCandidates,
  type ResourceFilterCriteria,
} from "../../../acquisition/contracts/resource-filter-model";
import type { SearchBackendView } from "../../../storage-drives/application/owner-ingest-service";
import {
  BackendPicker,
  CandidateList,
  SearchRow,
  StatusBanner,
  SubmitRow,
  SubmissionsPanel,
  TargetRow,
  mapRunStatusToPhase,
  type InspectionState,
  type InspectionStatus,
  type SubmissionState,
} from "./owner-ingest-console-parts";

/**
 * 站长「关键字投放」控制台（有状态部分）。
 *
 * 设计要点（对应 docs 方案 §5）：
 *  - **服务端判定**：候选的可提交性由服务端能力决定；这里只渲染 verdict，不再
 *    本地过滤「哪些行能提交」（那是上一轮 storage-offline 弹窗的缺陷）。
 *  - **可视化目录**：复用 `RemoteFolderPickerModal`（盘上树形下钻）。
 *  - **落盘才算入库**：提交后逐条轮询 `/api/owner/ingest/status`，状态来自
 *    `workflow_runs`（DB 唯一事实源），不是本地计时器。
 *  - **结果筛选是纯展示**：类型/分辨率/体积/关键词过滤与分页只作用于已取回的
 *    候选（`ResourceFilterBar` 同一套契约），不改服务端判定、不重发检索。
 *  - **分享存活校验**：勾选后点「校验链接」，服务端按目标盘的账号去列分享
 *    根目录；`unknown` 就是未校验，绝不冒充「有效」。
 *  - 纯展示的子组件在 `owner-ingest-console-parts.tsx`（单文件行数门禁）。
 */

interface BackendsResponse {
  backendsByStorage?: Record<string, SearchBackendView[]>;
}

function formatSearchErrorMessage(
  status: number,
  data: { error?: string; retryAfterMs?: number },
): string {
  if (status === 429 && typeof data.retryAfterMs === "number") {
    const waitSeconds = Math.max(1, Math.ceil(data.retryAfterMs / 1000));
    return `${data.error ?? "检索过于频繁"}（还需等待 ${waitSeconds} 秒）`;
  }
  return data.error ?? "检索失败";
}

export function OwnerIngestConsole({ storages }: { storages: ConnectedStorageView[] }) {
  const [storageId, setStorageId] = useState<string>("");
  const [keyword, setKeyword] = useState<string>("");
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchRunId, setSearchRunId] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<ResourceCandidateView[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [criteria, setCriteria] = useState<ResourceFilterCriteria>(DEFAULT_FILTER_CRITERIA);
  // 分页只作用于「已取回的候选」：改变筛选 / 翻页都不会重发检索。
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [backends, setBackends] = useState<SearchBackendView[]>([]);
  const [selectedBackends, setSelectedBackends] = useState<Set<string>>(new Set());
  const [inspections, setInspections] = useState<Record<string, InspectionState>>({});

  const [targetDir, setTargetDir] = useState<string>("");
  const [targetPath, setTargetPath] = useState<string>("");
  const [pickerOpen, setPickerOpen] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submissions, setSubmissions] = useState<SubmissionState[]>([]);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollErrorCountRef = useRef(0);
  const prevStorageIdRef = useRef<string>("");

  const activeStorage = useMemo(
    () => storages.find((entry) => entry.id === storageId),
    [storages, storageId],
  );

  useEffect(() => {
    if (storageId === "" && storages.length > 0) {
      setStorageId(storages[0]!.id);
    }
  }, [storages, storageId]);

  // 换盘时清空旧盘检索结果/选择/后端，防止把 A 盘的候选提交到 B 盘。
  useEffect(() => {
    if (prevStorageIdRef.current !== "" && prevStorageIdRef.current !== storageId) {
      setCandidates([]);
      setSearchRunId(null);
      setSelectedIds(new Set());
      setSelectedBackends(new Set());
      setInspections({});
      setSearchError(null);
      setSubmitError(null);
      setPage(1);
    }
    prevStorageIdRef.current = storageId;
  }, [storageId]);

  // 可用后端按盘取（GET 端点返回 backendsByStorage）。换盘 = 换后端列表。
  useEffect(() => {
    if (storageId === "") {
      setBackends([]);
      return;
    }
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await fetch("/api/owner/ingest/search", { signal: controller.signal });
        if (!res.ok || controller.signal.aborted) return;
        const data = (await res.json().catch(() => ({}))) as BackendsResponse;
        if (controller.signal.aborted) return;
        setBackends(data.backendsByStorage?.[storageId] ?? []);
      } catch {
        // Expected: keep default all-backends behavior on transient failure or abort.
      }
    })();
    return () => {
      controller.abort();
    };
  }, [storageId]);

  const facets = useMemo(() => extractFacets(candidates), [candidates]);
  // 两个数字分开算：`filtered` 只含当前页，`filteredTotal` 才是筛选后的总数。
  const filteredTotalItems = useMemo(
    () => sortCandidates(filterCandidates(candidates, criteria), criteria.sortBy).length,
    [candidates, criteria],
  );
  const filtered = useMemo(() => {
    const matches = filterCandidates(candidates, criteria);
    return paginateCandidates(sortCandidates(matches, criteria.sortBy), page, pageSize);
  }, [candidates, criteria, page, pageSize]);

  const toggleBackend = useCallback(
    (backend: string) => {
      setSelectedBackends((prev) => {
        const next = new Set(prev);
        if (next.has(backend)) next.delete(backend);
        else next.add(backend);
        // 全部取消/全选都等于「全用」：空集合就是「不限制」，不制造无法检索的死状态。
        if (next.size === backends.length) next.clear();
        return next;
      });
    },
    [backends.length],
  );

  const inspectSelected = useCallback(async () => {
    if (searchRunId === null || selectedIds.size === 0 || storageId === "") return;
    const ids = [...selectedIds];
    setInspections((prev) => {
      const next = { ...prev };
      for (const id of ids) next[id] = { status: "probing", loading: true };
      return next;
    });
    try {
      const res = await fetch("/api/owner/ingest/inspect", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ storageId, searchRunId, candidateIds: ids }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        inspections?: Array<{ candidateId: string; status: InspectionStatus; message?: string; fileCount?: number }>;
      };
      if (!res.ok) {
        // 整体失败也不谎报「有效」：一律落成 unknown（未校验）。
        setInspections((prev) => {
          const next = { ...prev };
          for (const id of ids) next[id] = { status: "unknown", loading: false, message: data.error ?? "校验失败" };
          return next;
        });
        return;
      }
      setInspections((prev) => {
        const next = { ...prev };
        for (const item of data.inspections ?? []) {
          next[item.candidateId] = {
            status: item.status,
            loading: false,
            ...(item.message === undefined ? {} : { message: item.message }),
            ...(item.fileCount === undefined ? {} : { fileCount: item.fileCount }),
          };
        }
        return next;
      });
    } catch (error) {
      setInspections((prev) => {
        const next = { ...prev };
        for (const id of ids) {
          next[id] = { status: "unknown", loading: false, message: error instanceof Error ? error.message : "校验请求异常" };
        }
        return next;
      });
    }
  }, [searchRunId, selectedIds, storageId]);

  const handleSearch = useCallback(async () => {
    if (searching) return;
    if (keyword.trim().length === 0) {
      setSearchError("请输入检索关键词");
      return;
    }
    if (storageId === "") {
      setSearchError("请先选择目标网盘");
      return;
    }
    setSearching(true);
    setSearchError(null);
    try {
      const res = await fetch("/api/owner/ingest/search", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          keyword: keyword.trim(),
          storageId,
          backends: selectedBackends.size === 0 ? undefined : [...selectedBackends],
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        retryAfterMs?: number;
        searchRunId?: string;
        candidates?: ResourceCandidateView[];
      };
      if (!res.ok || data.searchRunId === undefined) {
        // 429 带 retryAfterMs：只说「稍后再试」会让站长反复点击、每点一次都撞同一把锁。
        setSearchError(formatSearchErrorMessage(res.status, data));
        // 429 限流时保留当前已有的候选与 searchRunId，不冲掉用户正在浏览/勾选的结果。
        if (res.status !== 429) {
          setCandidates([]);
          setSearchRunId(null);
          setSelectedIds(new Set());
          setInspections({});
          setPage(1);
        }
        return;
      }
      setSearchRunId(data.searchRunId);
      setCandidates(data.candidates ?? []);
      setSelectedIds(new Set());
      setInspections({});
      setPage(1);
    } catch (error) {
      setSearchError(error instanceof Error ? error.message : "检索请求异常");
    } finally {
      setSearching(false);
    }
  }, [keyword, searching, selectedBackends, storageId]);

  const toggleCandidate = useCallback((candidateId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(candidateId)) next.delete(candidateId);
      else next.add(candidateId);
      return next;
    });
  }, []);

  const handleSubmit = useCallback(async () => {
    if (submitting) return;
    if (searchRunId === null) {
      setSubmitError("请先检索出候选资源");
      return;
    }
    if (targetDir === "") {
      setSubmitError("请选择入库目录");
      return;
    }
    if (selectedIds.size === 0) {
      setSubmitError("请至少勾选一个候选");
      return;
    }
    setSubmitting(true);
    setSubmitError(null);
    try {
      const res = await fetch("/api/owner/ingest/submit", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          storageId,
          searchRunId,
          directoryId: targetDir,
          displayPath: targetPath,
          candidateIds: [...selectedIds],
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        submissions?: Array<{ candidateId: string; status: string; workflowRunId?: string; message?: string; reason?: string }>;
      };
      if (!res.ok) {
        setSubmitError(data.error ?? "提交失败");
        return;
      }
      const titleById = new Map(candidates.map((entry) => [entry.candidateId, entry.title]));
      const incoming: SubmissionState[] = (data.submissions ?? []).map((entry) => ({
        candidateId: entry.candidateId,
        candidateTitle: titleById.get(entry.candidateId) ?? entry.candidateId,
        ...(entry.workflowRunId === undefined ? {} : { workflowRunId: entry.workflowRunId }),
        phase:
          entry.status === "queued" ? "queued" : entry.status === "already_running" ? "already_running" : "rejected",
        message: entry.message ?? entry.reason,
      }));
      // 合并新提交与进行中的既有任务，避免新一批提交覆盖正在轮询的进度。
      setSubmissions((prev) => {
        const merged = [...prev];
        for (const nextItem of incoming) {
          const idx = merged.findIndex((existing) =>
            nextItem.workflowRunId !== undefined && existing.workflowRunId !== undefined
              ? existing.workflowRunId === nextItem.workflowRunId
              : existing.candidateId === nextItem.candidateId,
          );
          if (idx >= 0) {
            const current = merged[idx]!;
            const keepActivePhase =
              (current.phase === "queued" || current.phase === "running") &&
              nextItem.phase === "already_running";
            merged[idx] = {
              ...current,
              ...nextItem,
              phase: keepActivePhase ? current.phase : nextItem.phase,
              landedFileCount: current.landedFileCount,
            };
          } else {
            merged.push(nextItem);
          }
        }
        return merged;
      });
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : "提交请求异常");
    } finally {
      setSubmitting(false);
    }
  }, [candidates, searchRunId, selectedIds, storageId, submitting, targetDir, targetPath]);

  const pendingRunIdsKey = useMemo(
    () =>
      submissions
        .filter((entry) => entry.workflowRunId !== undefined && (entry.phase === "queued" || entry.phase === "running"))
        .map((entry) => entry.workflowRunId!)
        .sort()
        .join(","),
    [submissions],
  );

  // 逐条轮询状态：数据来自 DB（workflow_runs），终态后停止；瞬时错误按退避策略持续重试。
  useEffect(() => {
    if (!pendingRunIdsKey) {
      pollErrorCountRef.current = 0;
      return;
    }
    let cancelled = false;

    const scheduleNext = (delayMs: number) => {
      if (cancelled) return;
      if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
      pollTimerRef.current = setTimeout(() => {
        void pollOnce();
      }, delayMs);
    };

    const pollOnce = async () => {
      if (cancelled) return;
      try {
        const res = await fetch(`/api/owner/ingest/status?workflowRunIds=${encodeURIComponent(pendingRunIdsKey)}`);
        if (!res.ok) {
          pollErrorCountRef.current += 1;
          const backoff = Math.min(15000, 2000 * 2 ** Math.min(pollErrorCountRef.current, 3));
          scheduleNext(backoff);
          return;
        }
        const data = (await res.json().catch(() => ({}))) as {
          submissions?: Array<{
            workflowRunId: string;
            status: string;
            landedFileCount?: number | null;
            error?: string | null;
          }>;
        };
        if (cancelled) return;
        pollErrorCountRef.current = 0;
        setSubmissions((prev) =>
          prev.map((entry) => {
            const hit = data.submissions?.find((item) => item.workflowRunId === entry.workflowRunId);
            if (!hit) return entry;
            return {
              ...entry,
              phase: mapRunStatusToPhase(hit.status),
              landedFileCount: hit.landedFileCount ?? entry.landedFileCount,
              message: hit.error ?? entry.message,
            };
          }),
        );
        scheduleNext(2000);
      } catch {
        // 网络抖动退避重试；终态由 DB 决定，不因一次失败永久停止轮询。
        pollErrorCountRef.current += 1;
        const backoff = Math.min(15000, 2000 * 2 ** Math.min(pollErrorCountRef.current, 3));
        scheduleNext(backoff);
      }
    };

    scheduleNext(2000);
    return () => {
      cancelled = true;
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [pendingRunIdsKey]);

  if (storages.length === 0) {
    return (
      <section className="panel">
        <div className="panel-header">
          <span className="panel-title">关键字投放</span>
        </div>
        <p className="panel-note">还没有已连接的网盘。请先在「网盘管理」中连接至少一块盘。</p>
      </section>
    );
  }

  return (
    <section className="panel" style={{ display: "grid", gap: "1rem" }}>
      <div className="panel-header" style={{ justifyContent: "space-between" }}>
        <div>
          <span className="panel-title">关键字投放（站长）</span>
          <p className="panel-note">
            只按关键字检索，不走影视搜索；勾选结果、选好盘上目录后排队转存。落盘确认后才计入入库。
          </p>
        </div>
      </div>

      <SearchRow
        storages={storages}
        storageId={storageId}
        onStorageChange={(id) => {
          setStorageId(id);
          setTargetDir("");
          setTargetPath("");
          setCandidates([]);
          setSearchRunId(null);
          setSelectedIds(new Set());
          setSelectedBackends(new Set());
          setInspections({});
          setSearchError(null);
          setSubmitError(null);
          setPage(1);
        }}
        keyword={keyword}
        onKeywordChange={setKeyword}
        searching={searching}
        onSearch={() => void handleSearch()}
      />

      <BackendPicker views={backends} selected={selectedBackends} onToggle={toggleBackend} />

      {searchError !== null && <StatusBanner text={searchError} />}

      {candidates.length > 0 && (
        <CandidateList
          candidates={candidates}
          filteredItems={filtered.items}
          filteredTotal={filteredTotalItems}
          selectedIds={selectedIds}
          onToggle={toggleCandidate}
          criteria={criteria}
          onCriteriaChange={(updater) => {
            setCriteria(updater);
            setPage(1);
          }}
          facets={facets}
          inspections={inspections}
          onInspect={() => void inspectSelected()}
          pagination={filtered}
          onPageChange={setPage}
          onPageSizeChange={(size) => {
            setPageSize(size);
            setPage(1);
          }}
          onResetCriteria={() => {
            setCriteria(DEFAULT_FILTER_CRITERIA);
            setPage(1);
          }}
        />
      )}

      {candidates.length === 0 && searchRunId !== null && !searching && (
        <p className="panel-note">这次检索没有返回可用候选。换个关键字或换一块盘再试。</p>
      )}

      <TargetRow targetPath={targetPath} onOpenPicker={() => setPickerOpen(true)} />

      {submitError !== null && <StatusBanner text={submitError} />}

      <SubmitRow
        submitting={submitting}
        selectedCount={selectedIds.size}
        canSubmit={targetDir !== ""}
        onSubmit={() => void handleSubmit()}
      />

      {submissions.length > 0 && <SubmissionsPanel submissions={submissions} />}

      {pickerOpen && (
        <RemoteFolderPickerModal
          storageId={storageId}
          initialFolderId={targetDir || "0"}
          title={`选择入库目录（${activeStorage?.label ?? activeStorage?.provider ?? ""}）`}
          onSelect={(folderId, fullPath) => {
            setTargetDir(folderId);
            setTargetPath(fullPath);
          }}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </section>
  );
}
