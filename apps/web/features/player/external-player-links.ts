export type ExternalPlayerLink = {
  id: "infuse" | "vidhub" | "senplayer" | "vlc";
  label: string;
  href: string;
};

const IOS_USER_AGENT_RE = /iPhone|iPad|iPod/i;
const MKV_EXTENSION_RE = /\.mkv(?:$|[?#\s])/i;
const HEVC_CODEC_RE = /HEVC|H\.?265|x265|10bit/i;

function externalPlayerHint(): string {
  return "请点击下方按钮手动选择外部播放器，或复制播放链接到其他播放器打开。";
}

/**
 * 生成手动唤起外部播放器的链接（纯函数，不执行任何自动跳转）。
 */
export function buildExternalPlayerLinks(absoluteStreamUrl: string): ExternalPlayerLink[] {
  const streamUrl = absoluteStreamUrl.trim();
  if (!streamUrl) return [];

  const encoded = encodeURIComponent(streamUrl);
  return [
    {
      id: "infuse",
      label: "Infuse",
      href: `infuse://x-callback-url/play?url=${encoded}`,
    },
    {
      id: "vidhub",
      label: "VidHub",
      href: `open-vidhub://x-callback-url/open?url=${encoded}`,
    },
    {
      id: "senplayer",
      label: "SenPlayer",
      href: `senplayer://x-callback-url/play?url=${encoded}`,
    },
    {
      id: "vlc",
      label: "VLC",
      href: `vlc-x-callback://x-callback-url/stream?url=${encoded}`,
    },
  ];
}

/**
 * 根据文件名、UA 与错误码诊断播放失败原因，辅助用户选择外部播放器。
 */
export function diagnosePlaybackFailure(input: {
  fileName?: string;
  userAgent?: string;
  errorCode?: number | null;
}): { title: string; detail: string; isContainerOrCodecIssue: boolean } {
  const fileName = input.fileName?.trim() ?? "";
  const isIos = IOS_USER_AGENT_RE.test(input.userAgent ?? "");
  const isMkv = MKV_EXTENSION_RE.test(fileName);
  const isHevc = HEVC_CODEC_RE.test(fileName);

  if (isIos && isMkv) {
    return {
      title: "iOS 浏览器不支持 MKV 容器",
      detail: `当前视频为 MKV 容器，iOS 浏览器无法直接播放。${externalPlayerHint()}`,
      isContainerOrCodecIssue: true,
    };
  }

  if (isIos && isHevc) {
    return {
      title: "iOS 浏览器不支持该 HEVC 编码封装",
      detail: `当前视频为 HEVC/H.265 编码，iOS 浏览器不支持该 HEVC 编码封装。${externalPlayerHint()}`,
      isContainerOrCodecIssue: true,
    };
  }

  if (isMkv) {
    return {
      title: "当前浏览器可能不支持 MKV 容器",
      detail: `当前视频为 MKV 容器，部分浏览器无法直接播放。${externalPlayerHint()}`,
      isContainerOrCodecIssue: true,
    };
  }

  if (isHevc) {
    return {
      title: "当前浏览器可能不支持 HEVC/H.265 编码",
      detail: `当前视频为 HEVC/H.265 编码，部分浏览器无法直接解码。${externalPlayerHint()}`,
      isContainerOrCodecIssue: true,
    };
  }

  const errorCodeSuffix =
    typeof input.errorCode === "number" && Number.isFinite(input.errorCode)
      ? `（错误码：${input.errorCode}）`
      : "";
  return {
    title: "播放失败",
    detail: `视频播放失败${errorCodeSuffix}，请检查网络或稍后重试；${externalPlayerHint()}`,
    isContainerOrCodecIssue: false,
  };
}
