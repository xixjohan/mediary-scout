"use client";

import { useEffect, useState, useTransition } from "react";
import { createPortal } from "react-dom";
import { Check, LoaderCircle, Plus, SlidersHorizontal, X } from "lucide-react";
import { useAuth } from "../../auth/hooks/use-auth";
import { SubscriptionModal } from "../../acquisition/components/subscription-modal";
import { quickSubscribeAction } from "../../../app/actions/quick-subscribe-action";
import { runAction } from "../../acquisition/core/run-action";

export type QuickSubscribeInitialState = "none" | "tracked" | "acquiring";

export interface QuickSubscribeButtonProps {
  tmdbId: number;
  title: string;
  year: number | null;
  mediaType: "movie" | "tv" | "anime";
  posterPath?: string | null | undefined;
  storageId?: string | undefined;
  initialState?: QuickSubscribeInitialState | undefined;
}

interface ToastState {
  message: string;
  tone: "ok" | "warn";
  seasonNumbers: number[];
}

function quickSubscribeLabel(state: QuickSubscribeInitialState, isPending: boolean): string {
  if (state === "tracked") return "已订阅";
  if (state === "acquiring") return "获取中";
  return isPending ? "添加中" : "快速订阅";
}

function QuickSubscribeIcon({
  state,
  isPending,
}: {
  state: QuickSubscribeInitialState;
  isPending: boolean;
}) {
  if (isPending || state === "acquiring") {
    return <LoaderCircle size={14} className="spin" aria-hidden />;
  }
  return state === "tracked" ? <Check size={14} aria-hidden /> : <Plus size={15} aria-hidden />;
}

function QuickSubscribeToast({
  toast,
  onEdit,
  onClose,
}: {
  toast: ToastState;
  onEdit: () => void;
  onClose: () => void;
}) {
  return (
    <div
      className={`quick-sub-toast ${toast.tone === "warn" ? "is-warn" : ""}`}
      role="status"
      aria-live="polite"
    >
      <span>{toast.message}</span>
      {toast.tone === "ok" ? (
        <button type="button" className="quick-sub-toast-action" onClick={onEdit}>
          <SlidersHorizontal size={13} aria-hidden /> 修改策略
        </button>
      ) : null}
      <button
        type="button"
        className="quick-sub-toast-close"
        aria-label="关闭提示"
        onClick={onClose}
      >
        <X size={14} aria-hidden />
      </button>
    </div>
  );
}

function resolveSubscribeFeedback(
  title: string,
  res: Awaited<ReturnType<typeof quickSubscribeAction>>,
): { nextState?: QuickSubscribeInitialState; toast: ToastState } {
  if (res.status === "requested" || res.status === "active_workflow") {
    const message =
      res.seasonNumbers.length > 0
        ? `已将「${title}」第 ${res.seasonNumbers[0]} 季加入获取队列`
        : `已将「${title}」加入获取队列`;
    return { nextState: "acquiring", toast: { message, tone: "ok", seasonNumbers: res.seasonNumbers } };
  }
  if (res.status === "already_tracked") {
    return {
      nextState: "tracked",
      toast: { message: `「${title}」已在订阅列表中`, tone: "ok", seasonNumbers: res.seasonNumbers },
    };
  }
  return { toast: { message: res.message || "无法添加订阅", tone: "warn", seasonNumbers: res.seasonNumbers } };
}

export function QuickSubscribeButton({
  tmdbId,
  title,
  year,
  mediaType,
  posterPath,
  storageId,
  initialState = "none",
}: QuickSubscribeButtonProps) {
  const { can } = useAuth();
  const [state, setState] = useState<QuickSubscribeInitialState>(initialState);
  const [isPending, startTransition] = useTransition();
  const [toast, setToast] = useState<ToastState | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [modalSeasons, setModalSeasons] = useState<number[]>([1]);
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    setState(initialState);
  }, [initialState]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 6500);
    return () => clearTimeout(timer);
  }, [toast]);

  if (!can("media:subscribe")) return null;

  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (isPending || state !== "none") return;

    startTransition(async () => {
      const outcome = await runAction(
        () => quickSubscribeAction({ tmdbId, mediaType, storageId }),
        (message) => setToast({ message, tone: "warn", seasonNumbers: [] }),
      );
      if (!outcome.ok) return;
      const feedback = resolveSubscribeFeedback(title, outcome.value);
      if (feedback.nextState) setState(feedback.nextState);
      if (outcome.value.seasonNumbers.length > 0) setModalSeasons(outcome.value.seasonNumbers);
      setToast(feedback.toast);
    });
  };

  const buttonLabel = quickSubscribeLabel(state, isPending);

  return (
    <>
      <button
        type="button"
        className={`trending-quick-sub is-${state}`}
        onClick={handleClick}
        disabled={isPending || state !== "none"}
        title={buttonLabel}
        aria-label={`${buttonLabel} ${title}`}
      >
        <QuickSubscribeIcon state={state} isPending={isPending} />
      </button>
      {mounted && toast
        ? createPortal(
            <QuickSubscribeToast
              toast={toast}
              onEdit={() => {
                setToast(null);
                setModalOpen(true);
              }}
              onClose={() => setToast(null)}
            />,
            document.body,
          )
        : null}
      {modalOpen ? (
        <SubscriptionModal
          isOpen={modalOpen}
          onClose={() => setModalOpen(false)}
          tmdbId={tmdbId}
          title={title}
          year={year ?? 0}
          mediaType={mediaType}
          posterPath={posterPath}
          initialStorageId={storageId}
          initialTracked={state !== "none"}
          seasonNumbers={mediaType === "movie" ? undefined : modalSeasons}
        />
      ) : null}
    </>
  );
}
