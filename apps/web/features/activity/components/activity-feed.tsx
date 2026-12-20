"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { CheckCircle2, ChevronDown, ChevronRight, Clock3, Loader2, RotateCcw, TriangleAlert, X } from "lucide-react";
import { showHref } from "@media-track/workflow/scope";
import type {
  ActivityActiveRun,
  ActivityCompletedItem,
  ActivityView,
  RetryRefusalReason,
} from "../core/activity-view";
import { AgentTimeline } from "./agent-timeline";
import { AppConfirmDialog, type ConfirmDialogSpec } from "../../../components/ui/app-confirm-dialog";
// The run kind via the view type, NOT the workflow root barrel: the barrel `export *`s
// is server-heavy, and a type-only barrel import can drag server-only code into this client bundle
// (see request-track-button.tsx).
type RunKind = ActivityActiveRun["kind"];
import { activeRunLabel } from "../core/activity-season-label";
import { isDemoModeClient } from "../../settings-system/core/demo-mode";
import { demoCompletedItems, demoInProgressActivityItems } from "../../../lib/demo-session";
import { useDemoAcquisitions, useDemoInProgress } from "../../../lib/use-demo-session";

const POLL_MS = 2600;
const POSTER = "https://image.tmdb.org/t/p/w185";

export function ActivityFeed({ storageId }: { storageId?: string | undefined }) {
  // 已完成 is session-scoped by OBSERVATION: the runIds this browser saw active.
  // Robust to notification createdAt timing (a since-filter wrongly dropped runs
  // the user opened the page after — createdAt ≈ run-start, not finish).
  const seenActive = useRef<Set<string>>(new Set());
  const [view, setView] = useState<ActivityView>({ active: [], recentCompleted: [] });

  useEffect(() => {
    let alive = true;
    const poll = async () => {
      try {
        const url = storageId ? `/api/activity?w=${encodeURIComponent(storageId)}` : "/api/activity";
        const res = await fetch(url, { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as ActivityView;
        for (const run of data.active) {
          seenActive.current.add(run.runId);
        }
        if (alive) setView(data);
      } catch {
        // transient — keep the last view, retry next tick
      }
    };
    void poll(); // immediate first load (the page renders this client component in the static shell)
    const id = setInterval(() => void poll(), POLL_MS);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [storageId]);

  const running = view.active.filter((run) => run.status === "running");
  const queued = view.active
    .filter((run) => run.status === "queued")
    .sort((a, b) => (a.queuePosition ?? 0) - (b.queuePosition ?? 0));
  // Only show completions for runs THIS session watched go active → done.
  const completed = view.recentCompleted;
  // Demo: acquisitions are client-only (no DB run) → surface this session's
  // acquired titles as completed items, and in-progress playbacks as live 获取中
  // rows, so the activity page reflects them like production.
  const demoAcq = useDemoAcquisitions();
  const isDemo = isDemoModeClient();
  const demoDone = isDemo ? demoCompletedItems(demoAcq) : [];
  const demoActive = demoInProgressActivityItems(useDemoInProgress());
  const allCompleted = [...demoDone, ...completed];

  return (
    <div className="activity">
      <section className="act-section">
        <div className="act-section-head act-section-head-static">获取中</div>
        {running.length === 0 && demoActive.length === 0 ? (
          <p className="act-empty">当前没有正在处理的任务。</p>
        ) : (
          <>
            {demoActive.map((item) => (
              <DemoRunningRow item={item} key={item.id} />
            ))}
            {running.map((run) => (
              <RunningRow run={run} storageId={storageId} key={run.runId} />
            ))}
          </>
        )}
      </section>

      <CollapsibleSection title="排队中" count={queued.length} defaultOpen>
        {queued.length === 0 ? (
          <p className="act-empty">没有排队的任务。</p>
        ) : (
          queued.map((run) => <QueuedRow run={run} storageId={storageId} key={run.runId} />)
        )}
      </CollapsibleSection>

      <CollapsibleSection title="已完成" count={allCompleted.length} note="已持久化" defaultOpen>
        {allCompleted.length === 0 ? (
          <p className="act-empty">暂无已完成的任务记录。</p>
        ) : (
          allCompleted.map((item) => <CompletedRow item={item} storageId={storageId} key={item.workflowRunId} />)
        )}
      </CollapsibleSection>
    </div>
  );
}

function poster(posterPath: string | null, title: string, tone: string) {
  return posterPath ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img className="act-poster" src={`${POSTER}${posterPath}`} alt="" loading="lazy" />
  ) : (
    <span className={`act-poster act-poster-fallback tone-${tone}`}>{title.slice(0, 2)}</span>
  );
}

/** 「第 1/2 季」, or 「换源」 for a replace run (title-level). */
function seasonLabel(run: ActivityActiveRun): string {
  return activeRunLabel({ ...run, seasonNumbers: run.seasonNumbers ?? [] });
}

function RunningRow({ run, storageId }: { run: ActivityActiveRun; storageId?: string | undefined }) {
  const percent = Math.max(3, Math.min(100, run.progress?.percent ?? 3));
  const headline =
    run.progress?.needed && run.progress.needed > 0
      ? `已确认 ${run.progress.obtained ?? 0} / ${run.progress.needed} 集`
      : null;
  return (
      // Not a bare <Link>: the timeline is a <details> INSIDE the row, and nesting
      // interactive content inside an anchor is invalid (and unkeyboardable). The
      // poster/title stay the link; the timeline sits beside it, not inside it.
      <div className="act-row-wrap">
        <Link className="act-row act-row-active" href={showHref(run.tmdbId, "library", storageId, run.type)} prefetch={false}>
      {poster(run.posterPath, run.title, "info")}
      <div className="act-row-body">
        <div className="act-row-head">
          <strong>{run.title}</strong>
          {seasonLabel(run) ? <span className="act-sub">{seasonLabel(run)}</span> : null}
          {headline ? <span className="act-frac">{headline}</span> : null}
        </div>
        <div className="act-bar">
          <div className="act-bar-fill" style={{ width: `${percent}%` }} />
        </div>
        <div className="act-ticker-row">
          <Loader2 size={14} className="act-spin" aria-hidden />
          <Ticker text={run.progress?.activity ?? "正在准备…"} />
        </div>
      </div>
      </Link>
      <AgentTimeline steps={run.steps ?? []} />
    </div>
  );
}

function Ticker({ text }: { text: string }) {
  // Two absolutely-stacked lines: the outgoing slides up & out, the incoming slides
  // up into place. On collapse we keep ONLY the incoming — its key is stable, so
  // React preserves the element (no remount) and it's already at rest (translateY
  // 0 = the is-in end state) → seamless, no "jump in from the top" flash.
  const idRef = useRef(0);
  const [lines, setLines] = useState<{ id: number; text: string }[]>([{ id: 0, text }]);
  const prev = useRef(text);

  useEffect(() => {
    if (text === prev.current) {
      return;
    }
    prev.current = text;
    idRef.current += 1;
    const id = idRef.current;
    setLines((current) => {
      const outgoing = current[current.length - 1];
      return outgoing ? [outgoing, { id, text }] : [{ id, text }];
    });
    const timer = setTimeout(() => setLines([{ id, text }]), 380);
    return () => clearTimeout(timer);
  }, [text]);

  return (
    <div className="act-ticker" aria-live="polite">
      {lines.map((line, index) => (
        <div
          key={line.id}
          className={`act-ticker-line${lines.length > 1 ? (index === 0 ? " is-out" : " is-in") : ""}`}
        >
          {line.text}
        </div>
      ))}
    </div>
  );
}

type DemoActivityItem = ReturnType<typeof demoInProgressActivityItems>[number];

/** Demo-only 获取中 row: clock-driven progress, no DB run (not a link). Mirrors
 *  RunningRow's poster + progress bar + step layout. */
function DemoRunningRow({ item }: { item: DemoActivityItem }) {
  const percent = Math.max(3, Math.min(100, item.progress));
  return (
    <div className="act-row act-row-active">
      {poster(item.posterPath, item.title, "info")}
      <div className="act-row-body">
        <div className="act-row-head">
          <strong>{item.title}</strong>
        </div>
        <div className="act-bar">
          <div className="act-bar-fill" style={{ width: `${percent}%` }} />
        </div>
        <div className="act-ticker-row">
          <Loader2 size={14} className="act-spin" aria-hidden />
          <Ticker text={item.step} />
        </div>
      </div>
    </div>
  );
}

function QueuedRow({ run, storageId }: { run: ActivityActiveRun; storageId?: string | undefined }) {
  const href = showHref(run.tmdbId, "library", storageId, run.type);
  return (
    <div className="act-row act-row-queued">
      <Link className="act-media-link" href={href} prefetch={false} aria-label={`查看 ${run.title} 详情`}>
        {poster(run.posterPath, run.title, "muted")}
      </Link>
      <div className="act-row-body act-row-inline">
        <Link className="act-title-link" href={href} prefetch={false}>
          <strong>{run.title}</strong>
        </Link>
        {seasonLabel(run) ? <span className="act-sub">{seasonLabel(run)}</span> : null}
        <span className="act-pill">
          <Clock3 size={12} aria-hidden />第 {run.queuePosition} 位{run.missingCount > 0 ? ` · 缺 ${run.missingCount} 集` : ""}
        </span>
        <CancelButton runId={run.runId} title={run.title} kind={run.kind} />
      </div>
    </div>
  );
}

/** 「AI 异常」与「获取失败」必须分开：前者是模型/网关的问题（去查 AI 配置或稍后
 *  重试），后者通常是转存受阻。两者都归在 report.status = failed 下，只有
 *  notification.kind 能区分——所以这里读 kind，不只读 status。 */
function completedPillLabel(item: Pick<ActivityCompletedItem, "status" | "kind">): string {
  if (item.kind === "agent_error") return "AI 异常";
  switch (item.status) {
    case "no_coverage":
      return "暂无资源";
    case "partial":
      return "部分入库";
    case "failed":
      return "获取失败";
    case "retrying":
      return "重试中…";
    case "replaced":
      return "已换源";
    default:
      return "已入库";
  }
}

function OptionalDetailLink({
  href,
  className,
  ariaLabel,
  children,
}: {
  href: string | null;
  className: string;
  ariaLabel?: string;
  children: React.ReactNode;
}) {
  if (!href) return <>{children}</>;
  return (
    <Link className={className} href={href} prefetch={false} {...(ariaLabel ? { "aria-label": ariaLabel } : {})}>
      {children}
    </Link>
  );
}

function CompletedRow({ item, storageId }: { item: ActivityCompletedItem; storageId?: string | undefined }) {
  const ok =
    item.status === "complete" || item.status === "acquired" || item.status === "airing" || item.status === "replaced";
  const failed = item.status === "failed";
  const detailHref = item.tmdbId != null
    ? showHref(item.tmdbId, "library", storageId, item.type ?? undefined)
    : null;
  return (
    <div className="act-row-wrap">
      <div className="act-row act-row-done">
        <OptionalDetailLink href={detailHref} className="act-media-link" ariaLabel={`查看 ${item.title} 详情`}>
          {poster(item.posterPath, item.title, ok ? "success" : "warn")}
        </OptionalDetailLink>
        <div className="act-row-body act-row-inline">
          <OptionalDetailLink href={detailHref} className="act-title-link">
            <strong>{item.title}</strong>
          </OptionalDetailLink>
          {item.seasonLabel ? <span className="act-sub">{item.seasonLabel}</span> : null}
          <span className={`act-pill ${ok ? "tone-success" : "tone-warn"}`}>
            {ok ? <CheckCircle2 size={12} aria-hidden /> : <TriangleAlert size={12} aria-hidden />}
            {completedPillLabel(item)}
          </span>
          {item.sizeText ? <span className="act-sub">{item.sizeText}</span> : null}
          {failed ? <RetryButton runId={item.workflowRunId} title={item.title} /> : null}
        </div>
      </div>
      {item.steps && item.steps.length > 0 && <AgentTimeline steps={item.steps} />}
    </div>
  );
}

function RetryButton({ runId, title }: { runId: string; title: string }) {
  const [busy, setBusy] = useState(false);
  const [dialogSpec, setDialogSpec] = useState<ConfirmDialogSpec | null>(null);

  const retry = async () => {
    setBusy(true);
    try {
      const res = await fetch("/api/activity/retry", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runId }),
      });
      const result = (await res.json()) as {
        status?: string;
        reason?: RetryRefusalReason;
        message?: string;
      };
      if (result.status === "queued" || result.status === "already_running") {
        setDialogSpec({
          title: result.status === "queued" ? "已加入补搜队列" : "已有任务正在处理",
          description: result.message ?? `「${title}」的订阅补搜任务已受理，可在活动页查看进度。`,
          confirmLabel: "知道了",
          hideCancel: true,
        });
      } else if (result.status !== "retried") {
        setDialogSpec({
          title: result.status === "no_missing" ? "没有待补搜资源" : "无法重试",
          description:
            result.message ?? (result.reason === "kind_not_retriable"
              ? `「${title}」对应的任务类型不能直接重试，请从对应页面重新触发。`
              : `「${title}」无法重试（可能已在处理）。`),
          confirmLabel: "知道了",
          hideCancel: true,
        });
      }
    } catch {
      setDialogSpec({
        title: "重试失败",
        description: "重试失败，请稍后再试。",
        confirmLabel: "知道了",
        hideCancel: true,
        isDanger: true,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {busy ? (
        <span className="act-cancel act-cancel-busy">
          <Loader2 size={14} className="act-spin" aria-hidden />
        </span>
      ) : (
        <button type="button" className="act-retry" aria-label={`重试获取 ${title}`} onClick={retry}>
          <RotateCcw size={13} aria-hidden /> 重试
        </button>
      )}
      <AppConfirmDialog
        spec={dialogSpec}
        onConfirm={() => setDialogSpec(null)}
        onCancel={() => setDialogSpec(null)}
      />
    </>
  );
}

/** What the cancel control says. A queued acquisition takes its title out of the
 *  library with it; a replace run only drops this attempt — the library stays, and the
 *  swap waits for the next patrol (a patrol-queued replace run may carry only 待换
 *  episodes and no message, so the note speaks of the swap). */
export function cancelCopy(kind: RunKind): { action: string; confirm: string; note: string | null } {
  return kind === "replace_request"
    ? { action: "取消这次换源", confirm: "取消这次换源", note: "等下次巡检再换" }
    : { action: "取消获取", confirm: "取消并移出", note: null };
}

function CancelButton({ runId, title, kind }: { runId: string; title: string; kind: RunKind }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [dialogSpec, setDialogSpec] = useState<ConfirmDialogSpec | null>(null);
  const copy = cancelCopy(kind);

  const cancel = async () => {
    setBusy(true);
    try {
      const res = await fetch("/api/activity/cancel", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runId, allowRunning: true }),
      });
      const result = (await res.json()) as { status?: string };
      if (result.status !== "cancelled") {
        setDialogSpec({
          title: "取消未成功",
          description: `未能取消「${title}」，请稍后再试。`,
          confirmLabel: "知道了",
          hideCancel: true,
        });
      }
    } catch {
      setDialogSpec({
        title: "取消失败",
        description: "取消失败，请重试。",
        confirmLabel: "知道了",
        hideCancel: true,
        isDanger: true,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {busy ? (
        <span className="act-cancel act-cancel-busy"><Loader2 size={14} className="act-spin" aria-hidden /></span>
      ) : confirming ? (
        <span className="act-confirm">
          {copy.note ? <span className="act-confirm-note">{copy.note}</span> : null}
          <span className="act-confirm-buttons">
            <button type="button" className="act-confirm-yes" onClick={cancel}>{copy.confirm}</button>
            <button type="button" className="act-confirm-no" onClick={() => setConfirming(false)}>留着</button>
          </span>
        </span>
      ) : (
        <button type="button" className="act-cancel" aria-label={`${copy.action} ${title}`} onClick={() => setConfirming(true)}>
          <X size={15} aria-hidden />
        </button>
      )}
      <AppConfirmDialog
        spec={dialogSpec}
        onConfirm={() => setDialogSpec(null)}
        onCancel={() => setDialogSpec(null)}
      />
    </>
  );
}

function CollapsibleSection({
  title,
  count,
  note,
  defaultOpen,
  children,
}: {
  title: string;
  count: number;
  note?: string;
  defaultOpen?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen ?? true);
  return (
    <section className="act-section">
      <button type="button" className="act-section-head" onClick={() => setOpen((value) => !value)}>
        {open ? <ChevronDown size={15} aria-hidden /> : <ChevronRight size={15} aria-hidden />}
        {title} · {count}
        {note ? <span className="act-section-note">{note}</span> : null}
      </button>
      {open ? <div className="act-rows">{children}</div> : null}
    </section>
  );
}
