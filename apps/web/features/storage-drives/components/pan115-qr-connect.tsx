"use client";

import { Check, LoaderCircle, QrCode, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "../../../lib/use-router";

type Session = { uid: string; time: number; sign: string; qrcodeContent: string };
type Phase = "idle" | "loading" | "waiting" | "scanned" | "confirming" | "done" | "expired" | "error";

const APP_OPTIONS = [
  { value: "tv", label: "电视端（推荐，长效且不挤掉手机/网页）" },
  { value: "qandroid", label: "Android 备用通道（长效）" },
  { value: "android", label: "Android 官方客户端" },
  { value: "ios", label: "iOS 官方客户端" },
  { value: "web", label: "网页端（不推荐，易失效）" },
  { value: "alipaymini", label: "支付宝小程序（备选自适应）" },
  { value: "wechatmini", label: "微信小程序（备选自适应）" },
] as const;

function getScanHint(app: string): string {
  switch (app) {
    case "tv":
      return "请使用 115生活 App 扫码（推荐TV通道）";
    case "qandroid":
      return "请使用 115 Android App 扫码";
    case "android":
      return "请使用 115 Android App 扫码";
    case "ios":
      return "请使用 115 iOS App 扫码";
    default:
      return "请使用 115生活 App / 支付宝 / 微信 扫码";
  }
}

export function Pan115QrConnect() {
  const router = useRouter();
  const [phase, setPhase] = useState<Phase>("idle");
  const [app, setApp] = useState<string>("tv");
  const [session, setSession] = useState<Session | null>(null);
  const [message, setMessage] = useState<string>("");
  const generation = useRef(0);

  // Unmount: bump the generation so any in-flight poll loop stops instead of
  // hammering the QR status endpoint until the 5-minute deadline.
  useEffect(() => {
    return () => {
      generation.current += 1;
    };
  }, []);

  async function start() {
    const myGeneration = ++generation.current;
    setPhase("loading");
    setMessage("");
    try {
      const response = await fetch("/api/115/qrcode", {
        method: "POST",
        signal: AbortSignal.timeout(15_000),
      });
      const data = (await response.json()) as { ok: boolean; session?: Session; error?: string };
      if (!data.ok || !data.session) {
        throw new Error(data.error ?? "无法获取二维码");
      }
      if (generation.current !== myGeneration) return;
      setSession(data.session);
      setPhase("waiting");
      await pollLoop(data.session, myGeneration);
    } catch (error) {
      if (generation.current !== myGeneration) return;
      setPhase("error");
      setMessage(error instanceof Error ? error.message : String(error));
    }
  }

  async function pollLoop(currentSession: Session, myGeneration: number) {
    const deadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() < deadline && generation.current === myGeneration) {
      const query = new URLSearchParams({
        uid: currentSession.uid,
        time: String(currentSession.time),
        sign: currentSession.sign,
      });
      let status = "waiting";
      try {
        const response = await fetch(`/api/115/qrcode/status?${query.toString()}`, {
          signal: AbortSignal.timeout(25_000),
        });
        const data = (await response.json()) as { ok: boolean; status?: string };
        if (data.ok && data.status) {
          status = data.status;
        }
      } catch {
        // transient network issue: wait briefly before retrying
        await new Promise((r) => setTimeout(r, 2000));
      }
      if (generation.current !== myGeneration) return;
      if (status === "scanned") {
        setPhase("scanned");
        // 115 的 status===1 (scanned) 端点立即返回不挂起，需延时避免狂发请求造成风控/拥塞
        await new Promise((r) => setTimeout(r, 1500));
      } else if (status === "confirmed") {
        setPhase("confirming");
        await confirm(currentSession, myGeneration);
        return;
      } else if (status === "expired" || status === "canceled") {
        setPhase("expired");
        setMessage(status === "canceled" ? "已在手机上取消。" : "二维码已过期，请重新生成。");
        return;
      }
    }
    if (generation.current === myGeneration) {
      setPhase("expired");
      setMessage("等待超时，请重新生成二维码。");
    }
  }

  async function confirm(currentSession: Session, myGeneration: number) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25_000);
    try {
      const response = await fetch("/api/115/qrcode/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session: currentSession, app }),
        signal: controller.signal,
      });
      const data = (await response.json()) as { ok: boolean; userName?: string; error?: string };
      if (!data.ok) {
        if (generation.current !== myGeneration) return;
        setPhase("error");
        setMessage(data.error ?? "登录失败");
        return;
      }
      if (generation.current !== myGeneration) return;
      setPhase("done");
      setMessage(data.userName ? `已连接为 ${data.userName}` : "已连接");
      router.refresh();
    } catch (error) {
      // Anything here is NOT a clean API error (those returned in `data` above):
      // a network failure (fetch threw), timeout, or JSON decode failure.
      if (generation.current !== myGeneration) return;
      setPhase("error");
      const isTimeout = error instanceof Error && error.name === "AbortError";
      setMessage(isTimeout ? "登录确认超时，请重试或使用下方手动 Cookie 绑定。" : "网络异常，请重试。");
    } finally {
      clearTimeout(timer);
    }
  }

  return (
    <div className="qr-connect">
      <div className="qr-connect-controls">
        <label className="qr-app-select">
          客户端类型
          <select
            className="setting-control"
            value={app}
            onChange={(event) => setApp(event.target.value)}
            disabled={phase === "confirming"}
          >
            {APP_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <button
          className="primary-button"
          type="button"
          onClick={start}
          disabled={phase === "loading" || phase === "confirming"}
        >
          {phase === "loading" ? (
            <LoaderCircle size={14} className="spin" aria-hidden />
          ) : phase === "waiting" || phase === "scanned" || phase === "expired" ? (
            <RefreshCw size={14} aria-hidden />
          ) : (
            <QrCode size={14} aria-hidden />
          )}
          {phase === "idle" || phase === "done" ? "生成二维码" : "重新生成"}
        </button>
      </div>

      <p className="qr-hint">
        推荐使用【电视端】通道配合【115生活 App】扫码（独立会话免挤下线）。系统已启用多客户端自适应协议，不同 App 扫码均可自动匹配并绑定。
      </p>

      {session && (phase === "waiting" || phase === "scanned" || phase === "confirming") ? (
        <div className="qr-frame">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={`/api/115/qrcode/image?uid=${encodeURIComponent(session.uid)}`} alt="115 登录二维码" />
          <span className={`qr-status ${phase}`}>
            {phase === "waiting"
              ? getScanHint(app)
              : phase === "scanned"
                ? "已扫码，请在手机上确认"
                : "正在完成登录…"}
          </span>
        </div>
      ) : null}

      {phase === "done" ? (
        <p className="import-result success">
          <Check size={14} aria-hidden style={{ verticalAlign: "-2px" }} /> {message}
        </p>
      ) : null}
      {(phase === "error" || phase === "expired") && message ? (
        <p className="import-result failed">{message}</p>
      ) : null}
    </div>
  );
}
