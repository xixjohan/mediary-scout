"use client";

import { useEffect, useRef, useState } from "react";

/** Small live count of active (queued + running) acquisitions, shown on the 活动
 *  nav entry. When mounted in both mobile nav and desktop footer, pass `visibleWhen`
 *  so only the instance matching the current 860px breakpoint polls (mirroring
 *  `SettingsAttentionBadge`). Hidden at zero. */
export function ActivityNavBadge({
  storageId,
  visibleWhen,
}: {
  storageId?: string | undefined;
  visibleWhen?: "mobile" | "desktop" | undefined;
}) {
  const [visible, setVisible] = useState(visibleWhen === undefined);
  const [count, setCount] = useState(0);
  const epochRef = useRef(0);

  useEffect(() => {
    if (visibleWhen === undefined) {
      setVisible(true);
      return;
    }
    const mq = window.matchMedia("(max-width: 860px)");
    const sync = () => {
      const next = visibleWhen === "mobile" ? mq.matches : !mq.matches;
      setVisible(next);
      if (!next) {
        epochRef.current += 1;
        setCount(0);
      }
    };
    sync();
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", sync);
      return () => mq.removeEventListener("change", sync);
    }
    mq.addListener(sync);
    return () => mq.removeListener(sync);
  }, [visibleWhen]);

  useEffect(() => {
    if (!visible) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const epochAtStart = epochRef.current;

    const poll = async () => {
      const controller = new AbortController();
      const abortTimer = setTimeout(() => controller.abort(), 10000);
      try {
        const params = new URLSearchParams({ since: new Date().toISOString() });
        if (storageId) params.set("w", storageId);
        const res = await fetch(`/api/activity?${params.toString()}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!res.ok) return;
        const data = (await res.json()) as { active?: unknown[] };
        if (alive && epochRef.current === epochAtStart) {
          setCount(Array.isArray(data.active) ? data.active.length : 0);
        }
      } catch {
        // transient — keep the last count
      } finally {
        clearTimeout(abortTimer);
        if (alive && epochRef.current === epochAtStart) {
          timer = setTimeout(() => void poll(), 5000);
        }
      }
    };
    void poll();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [storageId, visible]);

  if (!visible || count === 0) {
    return null;
  }
  return <span className="nav-badge">{count}</span>;
}
