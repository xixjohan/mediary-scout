"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { LibraryScanProgressEvent } from "@media-track/contracts";
import {
  SCAN_JOB_POLL_INTERVAL_MS,
  isActiveScanJobStatus,
  isTerminalScanJobStatus,
  mapJobToProgressEvent,
  type LibraryScanJob,
} from "../library-scan-job";

export function buildLibraryItemsSearchParams(
  viewCategory: string,
  debouncedSearchQuery: string,
): URLSearchParams {
  const params = new URLSearchParams();
  // Backend library_media_items.media_type only stores "movie" | "tv" (no "anime" column value).
  if (viewCategory === "movie") params.set("type", "movie");
  else if (viewCategory === "tv" || viewCategory === "anime") params.set("type", "tv");
  else if (viewCategory === "needs_review") params.set("review", "needs_review");

  const trimmed = debouncedSearchQuery.trim();
  if (trimmed) params.set("q", trimmed);
  params.set("limit", "150");
  return params;
}

interface UseLibraryScanSyncOptions {
  activeLibraryId: string;
  canManage: boolean;
  onScanComplete: () => void;
}

/** 扫描与进度状态：DB 作业为唯一事实源，SSE 仅加速通知。 */
export function useLibraryScanSync({
  activeLibraryId,
  canManage,
  onScanComplete,
}: UseLibraryScanSyncOptions) {
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [scanEvent, setScanEvent] = useState<LibraryScanProgressEvent | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [scanUnauthorized, setScanUnauthorized] = useState(false);
  const jobIdRef = useRef<string | null>(null);
  const finalizedJobIdRef = useRef<string | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const eventSourceRef = useRef<EventSource | null>(null);

  useEffect(() => {
    jobIdRef.current = jobId;
  }, [jobId]);

  /** 终态统一失效：RSC 库列表 + 绑定路径 + 条目，一次性触发，杜绝循环刷新。 */
  const finalizeScan = useCallback(
    (job: LibraryScanJob) => {
      if (finalizedJobIdRef.current === job.id) return;
      finalizedJobIdRef.current = job.id;
      setScanning(false);
      setJobId(null);
      setScanEvent(mapJobToProgressEvent(job));
      setScanError(job.status === "failed" ? job.error || job.message || "扫描失败" : null);
      onScanComplete();
    },
    [onScanComplete],
  );

  /** 权威状态查询：轮询的裁判，SSE 只负责触发它提前执行。 */
  const pollJob = useCallback(
    async (activeJobId: string) => {
      if (!canManage || activeLibraryId === "all") return;
      try {
        const res = await fetch(
          `/api/library/${activeLibraryId}/scan?jobId=${encodeURIComponent(activeJobId)}`,
          { cache: "no-store" },
        );
        if (res.status === 401 || res.status === 403) {
          setScanUnauthorized(true);
          eventSourceRef.current?.close();
          eventSourceRef.current = null;
          setScanning(false);
          setJobId(null);
          return;
        }
        if (!res.ok) return;
        const json = (await res.json()) as { job: LibraryScanJob | null };
        const job = json.job;
        if (!job) return;
        setScanEvent(mapJobToProgressEvent(job));
        if (isTerminalScanJobStatus(job.status)) {
          finalizeScan(job);
        } else {
          setScanning(true);
        }
      } catch (err) {
        console.warn("[LibraryView] 轮询扫描作业失败:", err);
      }
    },
    [canManage, activeLibraryId, finalizeScan],
  );

  // 刷新页面后恢复进行中的扫描作业（进度已落库，不再只能靠内存事件）。
  useEffect(() => {
    setScanUnauthorized(false);
    if (!canManage || activeLibraryId === "all") return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(`/api/library/${activeLibraryId}/scan`, { cache: "no-store" });
        if (cancelled) return;
        if (res.status === 401 || res.status === 403) {
          setScanUnauthorized(true);
          eventSourceRef.current?.close();
          eventSourceRef.current = null;
          return;
        }
        if (!res.ok) return;
        const json = (await res.json()) as { job: LibraryScanJob | null };
        const job = json.job;
        if (!job || cancelled || !isActiveScanJobStatus(job.status)) return;
        finalizedJobIdRef.current = null;
        setJobId(job.id);
        setScanning(true);
        setScanEvent(mapJobToProgressEvent(job));
      } catch (err) {
        console.warn("[LibraryView] 恢复扫描作业失败:", err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [canManage, activeLibraryId]);

  // 以 DB 状态为准的定时轮询（终态即停）。
  useEffect(() => {
    if (!canManage || !jobId || activeLibraryId === "all") return;
    let cancelled = false;
    const tick = async () => {
      if (cancelled || finalizedJobIdRef.current === jobId) return;
      await pollJob(jobId);
      if (!cancelled && finalizedJobIdRef.current !== jobId) {
        pollTimerRef.current = setTimeout(() => void tick(), SCAN_JOB_POLL_INTERVAL_MS);
      }
    };
    void tick();
    return () => {
      cancelled = true;
      if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
    };
  }, [canManage, jobId, activeLibraryId, pollJob]);

  // SSE 低延迟加速通道：只触发一次权威回查，不据此判定终态。
  // 瞬时网络错误交给浏览器自动重连；一旦探测到 401/403 立即 close 终止无限重试风暴。
  useEffect(() => {
    if (!canManage || scanUnauthorized || activeLibraryId === "all") return;
    let cancelled = false;
    let checkingAuth = false;
    let es: EventSource | null = null;
    try {
      es = new EventSource(`/api/library/${activeLibraryId}/scan?stream=1`);
      eventSourceRef.current = es;
      es.onmessage = () => {
        const active = jobIdRef.current;
        if (active) void pollJob(active);
      };
      es.onerror = () => {
        if (cancelled || checkingAuth || !es) return;
        checkingAuth = true;
        void (async () => {
          try {
            const probe = await fetch(`/api/library/${activeLibraryId}/scan`, { cache: "no-store" });
            if (cancelled) return;
            if (probe.status === 401 || probe.status === 403) {
              setScanUnauthorized(true);
              es?.close();
              if (eventSourceRef.current === es) eventSourceRef.current = null;
            }
          } catch {
            // 瞬时网络抖动：保持 EventSource 由浏览器按规范重连。
          } finally {
            checkingAuth = false;
          }
        })();
      };
    } catch (err) {
      console.warn("[LibraryView] SSE 通道不可用，回退到轮询:", err);
    }
    return () => {
      cancelled = true;
      es?.close();
      if (eventSourceRef.current === es) eventSourceRef.current = null;
    };
  }, [canManage, scanUnauthorized, activeLibraryId, pollJob]);

  const handleTriggerScan = useCallback(
    async (forceFull = false, bindingId?: string) => {
      if (activeLibraryId === "all") return;
      setScanning(true);
      setScanError(null);
      finalizedJobIdRef.current = null;
      try {
        const res = await fetch(`/api/library/${activeLibraryId}/scan`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            forceFullScan: forceFull,
            ...(bindingId ? { bindingId } : {}),
          }),
        });
        const json = (await res.json()) as { jobId?: string; error?: string };
        if (!res.ok || !json.jobId) {
          setScanError(json.error || "启动扫描失败");
          setScanning(false);
          return;
        }
        setJobId(json.jobId);
      } catch (err) {
        setScanError(err instanceof Error ? err.message : "启动扫描网络异常");
        setScanning(false);
      }
    },
    [activeLibraryId],
  );

  const handleCancelScan = useCallback(async () => {
    const active = jobId;
    if (!active || activeLibraryId === "all") return;
    try {
      await fetch(
        `/api/library/${activeLibraryId}/scan?jobId=${encodeURIComponent(active)}`,
        { method: "DELETE" },
      );
      await pollJob(active);
    } catch (err) {
      console.warn("[LibraryView] 取消扫描失败:", err);
    }
  }, [jobId, activeLibraryId, pollJob]);

  return {
    scanning,
    scanError,
    scanEvent,
    handleTriggerScan,
    handleCancelScan,
  };
}
