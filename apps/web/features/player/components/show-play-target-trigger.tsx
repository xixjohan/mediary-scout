"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { MouseEvent, ReactNode } from "react";
import type {
  PlaybackTargetResponse,
  PlaybackTargetSelected,
  PlaybackTargetStatus,
  PlaybackVersion,
  SubtitleTrackInfo,
} from "@media-track/contracts";
import { buildPlayStreamUrls } from "../play-stream-url";
import { MediaryPlayerModal } from "./mediary-player-modal";

export type ShowPlayTargetMediaType = "movie" | "tv" | "anime";

export interface BuildPlayTargetRequestUrlInput {
  tmdbId: number;
  mediaType: ShowPlayTargetMediaType;
  season?: number | undefined;
  episode?: string | undefined;
  storageId?: string | undefined;
}

/**
 * 构造详情页按需播放目标解析接口地址。
 * 空的可选参数不写入查询串，避免服务端把空串误判为非法季/集号。
 */
export function buildPlayTargetRequestUrl(input: BuildPlayTargetRequestUrlInput): string {
  const pairs: Array<[string, string]> = [
    ["tmdbId", String(input.tmdbId)],
    ["mediaType", input.mediaType],
  ];
  if (input.season !== undefined) {
    pairs.push(["season", String(input.season)]);
  }
  const episode = input.episode?.trim();
  if (episode) {
    pairs.push(["episode", episode]);
  }
  const storageId = input.storageId?.trim();
  if (storageId) {
    pairs.push(["w", storageId]);
  }
  return `/api/show/play-target?${pairs
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .join("&")}`;
}

export type PlayTargetMessageSource = Partial<PlaybackTargetResponse> & {
  error?: string | undefined;
};

const PLAY_TARGET_STATUS_MESSAGES: Record<PlaybackTargetStatus, string> = {
  ok: "暂无可播放文件，请稍后重试。",
  not_indexed: "该条目尚未完成影视库入库索引，请稍后重试或重新扫描。",
  missing_file: "影视库记录显示文件已缺失或失效，请重新扫描影视库。",
  organizing: "该条目正在整理或替换中，请稍后再试。",
};

const DEFAULT_PLAY_TARGET_ERROR_MESSAGE = "解析播放目标失败，请稍后重试。";

/**
 * 统一解析服务端错误/状态文案：优先使用服务端 message/error，
 * 其次按状态给用户可读说明，最后回退到通用错误提示。
 */
export function resolvePlayTargetErrorMessage(
  data: PlayTargetMessageSource | null | undefined,
  fallbackStatus?: PlaybackTargetStatus,
): string {
  const message = typeof data?.message === "string" ? data.message.trim() : "";
  if (message) return message;
  const error = typeof data?.error === "string" ? data.error.trim() : "";
  if (error) return error;
  const status = data?.status && data.status !== "ok" ? data.status : fallbackStatus;
  if (status) return PLAY_TARGET_STATUS_MESSAGES[status] ?? DEFAULT_PLAY_TARGET_ERROR_MESSAGE;
  return DEFAULT_PLAY_TARGET_ERROR_MESSAGE;
}

export interface PlaybackVersionUrls {
  streamUrl: string;
  proxyUrl: string;
  subtitles: SubtitleTrackInfo[];
}

/**
 * 将单个可播放版本映射为播放器所需的直链/代理地址与字幕列表。
 */
export function buildVersionPlaybackUrls(version: PlaybackVersion): PlaybackVersionUrls {
  const urls = buildPlayStreamUrls({
    storageId: version.storageId,
    fileId: version.fileId,
    fileName: version.fileName,
    pickCode: version.pickCode,
  });
  return {
    streamUrl: urls.streamUrl,
    proxyUrl: urls.proxyUrl,
    subtitles: version.subtitles ?? [],
  };
}

export interface ShowPlayTargetTriggerProps {
  tmdbId: number;
  mediaType: ShowPlayTargetMediaType;
  season?: number | undefined;
  episode?: string | undefined;
  storageId?: string | undefined;
  ariaLabel: string;
  className?: string | undefined;
  title?: string | undefined;
  children: ReactNode;
}

interface OpenPlayerState {
  title: string;
  episodeLabel?: string | undefined;
  versions: PlaybackVersion[];
  selected: PlaybackTargetSelected;
  selectedIndex: number;
}

interface NoticeState {
  title?: string | undefined;
  message: string;
}

type PlaybackTargetPayload = PlayTargetMessageSource;

function findInitialVersionIndex(
  versions: PlaybackVersion[],
  selected: PlaybackTargetSelected,
): number {
  const index = versions.findIndex(
    (version) => buildVersionPlaybackUrls(version).proxyUrl === selected.proxyUrl,
  );
  return index >= 0 ? index : 0;
}

function describeVersion(version: PlaybackVersion, index: number): string {
  const labelParts = [version.versionTag, version.resolution, version.videoCodec]
    .map((part) => (typeof part === "string" ? part.trim() : ""))
    .filter(Boolean);
  const label = labelParts.length > 0 ? labelParts.join(" · ") : version.fileName.trim();
  const base = label || `版本 ${index + 1}`;
  return version.isDefault ? `${base}（默认）` : base;
}

function trimOptionalText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function parsePlaybackTargetJson(json: unknown): PlaybackTargetPayload | null {
  return json && typeof json === "object" ? (json as PlaybackTargetPayload) : null;
}

async function readPlaybackTargetPayload(response: Response): Promise<PlaybackTargetPayload | null> {
  try {
    return parsePlaybackTargetJson(await response.json());
  } catch {
    return null;
  }
}

function buildNoticeState(
  payload: PlaybackTargetPayload | null,
  title: string | undefined,
): NoticeState {
  return {
    ...(title ? { title } : {}),
    message: resolvePlayTargetErrorMessage(payload, payload?.status),
  };
}

function buildOpenPlayerState(
  payload: PlaybackTargetPayload,
  title: string | undefined,
): OpenPlayerState | null {
  const versions = Array.isArray(payload.versions) ? payload.versions : [];
  if (payload.status !== "ok" || !payload.selected || versions.length === 0) {
    return null;
  }
  const episodeLabel = trimOptionalText(payload.episodeLabel);
  return {
    title: title ?? "正在播放",
    ...(episodeLabel ? { episodeLabel } : {}),
    versions,
    selected: payload.selected,
    selectedIndex: findInitialVersionIndex(versions, payload.selected),
  };
}

function isAbortedRequest(controller: AbortController, error: unknown): boolean {
  return controller.signal.aborted || (error instanceof Error && error.name === "AbortError");
}

function resolveVersionSelected(state: OpenPlayerState): PlaybackTargetSelected {
  const version = state.versions[state.selectedIndex] ?? state.versions[0];
  if (!version) return state.selected;
  const urls = buildVersionPlaybackUrls(version);
  return {
    ...state.selected,
    streamUrl: state.selected.deliveryMode === "proxy" ? urls.proxyUrl : urls.streamUrl,
    proxyUrl: urls.proxyUrl,
    subtitles: urls.subtitles,
  };
}

interface VersionBarProps {
  versions: PlaybackVersion[];
  selectedIndex: number;
  onSelect: (index: number) => void;
}

function VersionBar({ versions, selectedIndex, onSelect }: VersionBarProps) {
  return (
    <div
      data-testid="show-play-target-version-bar"
      role="group"
      aria-label="切换播放版本"
      onClick={(event) => event.stopPropagation()}
      style={{
        position: "fixed",
        left: "50%",
        bottom: "1.25rem",
        transform: "translateX(-50%)",
        zIndex: 10002,
        display: "flex",
        alignItems: "center",
        gap: "0.4rem",
        maxWidth: "min(92vw, 720px)",
        overflowX: "auto",
        padding: "0.45rem 0.6rem",
        borderRadius: "9999px",
        background: "rgba(24, 24, 27, 0.92)",
        border: "1px solid rgba(255, 255, 255, 0.16)",
        boxShadow: "0 12px 36px rgba(0, 0, 0, 0.55)",
        backdropFilter: "blur(12px)",
        color: "#f4f4f5",
        fontSize: "0.78rem",
      }}
    >
      <span style={{ color: "#a1a1aa", padding: "0 0.35rem", whiteSpace: "nowrap" }}>
        版本
      </span>
      {versions.map((version, index) => {
        const active = index === selectedIndex;
        return (
          <button
            key={`${version.episodeId ?? ""}:${version.storageId}:${version.fileId}`}
            type="button"
            aria-pressed={active}
            title={version.fileName}
            onClick={(event) => {
              event.stopPropagation();
              onSelect(index);
            }}
            style={{
              border: active
                ? "1px solid rgba(34, 197, 94, 0.65)"
                : "1px solid rgba(255, 255, 255, 0.14)",
              background: active ? "rgba(34, 197, 94, 0.2)" : "rgba(255, 255, 255, 0.06)",
              color: active ? "#4ade80" : "#e4e4e7",
              borderRadius: "9999px",
              padding: "0.3rem 0.65rem",
              cursor: "pointer",
              whiteSpace: "nowrap",
              fontSize: "0.76rem",
            }}
          >
            {describeVersion(version, index)}
          </button>
        );
      })}
    </div>
  );
}

interface NoticeOverlayProps {
  notice: NoticeState;
  onClose: () => void;
  onRetry: () => void;
}

function NoticeOverlay({ notice, onClose, onRetry }: NoticeOverlayProps) {
  return (
    <div
      onClick={(event) => event.stopPropagation()}
      style={{
        position: "fixed",
        top: "1.25rem",
        left: "50%",
        transform: "translateX(-50%)",
        zIndex: 10002,
        width: "min(480px, calc(100vw - 2rem))",
      }}
    >
      <div
        role="alert"
        style={{
          padding: "0.9rem 1rem",
          borderRadius: "12px",
          background: "rgba(24, 24, 27, 0.96)",
          border: "1px solid rgba(255, 255, 255, 0.16)",
          boxShadow: "0 16px 40px rgba(0, 0, 0, 0.5)",
          color: "#f4f4f5",
          fontSize: "0.84rem",
          lineHeight: 1.55,
        }}
      >
        <div style={{ fontWeight: 600, marginBottom: "0.35rem" }}>
          {notice.title ? `${notice.title} 暂时无法播放` : "暂时无法播放"}
        </div>
        <div style={{ color: "#d4d4d8", marginBottom: "0.7rem" }}>{notice.message}</div>
        <div style={{ display: "flex", justifyContent: "flex-end", gap: "0.5rem" }}>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onClose();
            }}
            style={{
              background: "rgba(255, 255, 255, 0.08)",
              border: "1px solid rgba(255, 255, 255, 0.16)",
              color: "#e4e4e7",
              borderRadius: "8px",
              padding: "0.3rem 0.7rem",
              cursor: "pointer",
              fontSize: "0.78rem",
            }}
          >
            关闭
          </button>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onRetry();
            }}
            style={{
              background: "rgba(34, 197, 94, 0.2)",
              border: "1px solid rgba(34, 197, 94, 0.45)",
              color: "#4ade80",
              borderRadius: "8px",
              padding: "0.3rem 0.7rem",
              cursor: "pointer",
              fontSize: "0.78rem",
            }}
          >
            重试
          </button>
        </div>
      </div>
    </div>
  );
}

export function ShowPlayTargetTrigger({
  tmdbId,
  mediaType,
  season,
  episode,
  storageId,
  ariaLabel,
  className,
  title,
  children,
}: ShowPlayTargetTriggerProps) {
  const [mounted, setMounted] = useState(false);
  const [portalRoot, setPortalRoot] = useState<HTMLElement | null>(null);
  const [loading, setLoading] = useState(false);
  const [openPlayer, setOpenPlayer] = useState<OpenPlayerState | null>(null);
  const [notice, setNotice] = useState<NoticeState | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const inFlightRef = useRef(false);

  useEffect(() => {
    setMounted(true);
    setPortalRoot(document.body);
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
      inFlightRef.current = false;
    };
  }, []);

  const requestPlayTarget = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setNotice(null);

    try {
      const url = buildPlayTargetRequestUrl({
        tmdbId,
        mediaType,
        season,
        episode,
        storageId,
      });
      const response = await fetch(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        cache: "no-store",
        signal: controller.signal,
      });
      const payload = await readPlaybackTargetPayload(response);

      if (controller.signal.aborted) return;

      const payloadTitle = trimOptionalText(payload?.title);
      if (response.ok && payload) {
        const player = buildOpenPlayerState(payload, payloadTitle);
        if (player) {
          setNotice(null);
          setOpenPlayer(player);
          return;
        }
      }

      setNotice(buildNoticeState(payload, payloadTitle));
    } catch (error) {
      if (isAbortedRequest(controller, error)) return;
      setNotice({ message: DEFAULT_PLAY_TARGET_ERROR_MESSAGE });
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        inFlightRef.current = false;
        setLoading(false);
      }
    }
  }, [tmdbId, mediaType, season, episode, storageId]);

  const handleTriggerClick = (event: MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    void requestPlayTarget();
  };

  const activeSelected = openPlayer ? resolveVersionSelected(openPlayer) : null;
  const portalTarget = mounted ? portalRoot : null;

  return (
    <>
      <button
        type="button"
        className={className}
        aria-label={ariaLabel}
        aria-busy={loading || undefined}
        title={title}
        disabled={loading}
        onClick={handleTriggerClick}
      >
        {children}
      </button>

      {portalTarget && openPlayer && activeSelected
        ? createPortal(
            <>
              <div onClick={(event) => event.stopPropagation()}>
                <MediaryPlayerModal
                  title={
                    openPlayer.episodeLabel
                      ? `${openPlayer.title} · ${openPlayer.episodeLabel}`
                      : openPlayer.title
                  }
                  streamUrl={activeSelected.streamUrl}
                  proxyUrl={activeSelected.proxyUrl}
                  subtitles={activeSelected.subtitles}
                  deliveryMode={activeSelected.deliveryMode}
                  deliverySource={activeSelected.deliverySource}
                  deliveryReason={activeSelected.deliveryReason}
                  modeLocked={activeSelected.modeLocked}
                  onClose={() => setOpenPlayer(null)}
                />
              </div>

              {openPlayer.versions.length > 1 && (
                <VersionBar
                  versions={openPlayer.versions}
                  selectedIndex={openPlayer.selectedIndex}
                  onSelect={(index) => {
                    setOpenPlayer((prev) =>
                      prev ? { ...prev, selectedIndex: index } : prev,
                    );
                  }}
                />
              )}
            </>,
            portalTarget,
          )
        : null}

      {portalTarget && notice
        ? createPortal(
            <NoticeOverlay
              notice={notice}
              onClose={() => setNotice(null)}
              onRetry={() => {
                void requestPlayTarget();
              }}
            />,
            portalTarget,
          )
        : null}
    </>
  );
}
