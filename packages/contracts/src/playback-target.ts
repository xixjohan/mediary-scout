import type { SubtitleTrackInfo } from "./media-library.js";

/** 详情页按需播放目标解析结果状态。 */
export type PlaybackTargetStatus = "ok" | "not_indexed" | "missing_file" | "organizing";

/** 单个可播放文件版本（同一集可能存在多版本）。 */
export interface PlaybackVersion {
  /** library_episodes.id（来自影视库映射时存在）。 */
  episodeId?: string;
  storageId: string;
  fileId: string;
  fileName: string;
  pickCode?: string | null;
  versionTag?: string | null;
  resolution?: string | null;
  videoCodec?: string | null;
  sizeBytes?: number;
  isDefault?: boolean;
  subtitles: SubtitleTrackInfo[];
}

export interface PlaybackTargetSelected {
  streamUrl: string;
  proxyUrl: string;
  deliveryMode: "redirect" | "proxy";
  deliverySource: string;
  deliveryReason: string;
  subtitles: SubtitleTrackInfo[];
  modeLocked: boolean;
}

export interface PlaybackTargetResponse {
  status: PlaybackTargetStatus;
  title: string;
  episodeLabel?: string;
  versions: PlaybackVersion[];
  selected?: PlaybackTargetSelected;
  message?: string;
}
