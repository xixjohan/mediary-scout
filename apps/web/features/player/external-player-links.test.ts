import { describe, expect, it } from "vitest";
import {
  buildExternalPlayerLinks,
  diagnosePlaybackFailure,
} from "./external-player-links";

const IOS_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

describe("buildExternalPlayerLinks", () => {
  it("builds encoded links for all supported external players", () => {
    const streamUrl = "https://cdn.example.com/video/ep 01.mkv?token=a&sig=b/c";
    const encoded =
      "https%3A%2F%2Fcdn.example.com%2Fvideo%2Fep%2001.mkv%3Ftoken%3Da%26sig%3Db%2Fc";

    expect(buildExternalPlayerLinks(streamUrl)).toEqual([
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
    ]);
  });

  it("returns an empty list for empty or whitespace-only URLs", () => {
    expect(buildExternalPlayerLinks("")).toEqual([]);
    expect(buildExternalPlayerLinks("   ")).toEqual([]);
  });
});

describe("diagnosePlaybackFailure", () => {
  it("diagnoses iOS MKV container failures", () => {
    const result = diagnosePlaybackFailure({
      fileName: "Movie.2026.MKV",
      userAgent: IOS_UA,
    });

    expect(result.title).toBe("iOS 浏览器不支持 MKV 容器");
    expect(result.detail).toContain("外部播放器");
    expect(result.detail).toContain("复制播放链接");
    expect(result.isContainerOrCodecIssue).toBe(true);
  });

  it("diagnoses iOS HEVC codec failures", () => {
    const result = diagnosePlaybackFailure({
      fileName: "Movie.2026.H.265.mp4",
      userAgent: IOS_UA,
    });

    expect(result.title).toBe("iOS 浏览器不支持该 HEVC 编码封装");
    expect(result.detail).toContain("外部播放器");
    expect(result.detail).toContain("复制播放链接");
    expect(result.isContainerOrCodecIssue).toBe(true);
  });

  it("falls back to a generic playback failure diagnosis", () => {
    const result = diagnosePlaybackFailure({
      fileName: "Movie.2026.mp4",
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36",
      errorCode: 4,
    });

    expect(result.title).toBe("播放失败");
    expect(result.detail).toContain("错误码：4");
    expect(result.isContainerOrCodecIssue).toBe(false);
  });
});
