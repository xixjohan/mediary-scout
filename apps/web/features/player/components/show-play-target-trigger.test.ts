import { describe, expect, it } from "vitest";
import type { PlaybackVersion, SubtitleTrackInfo } from "@media-track/contracts";
import {
  buildPlayTargetRequestUrl,
  buildVersionPlaybackUrls,
  resolvePlayTargetErrorMessage,
} from "./show-play-target-trigger";

const subtitles: SubtitleTrackInfo[] = [
  {
    id: "sub_zh",
    language: "zh",
    title: "中文字幕",
    format: "srt",
    type: "external",
    url: "/api/strm/play/cs_1/sub_1?name=%E4%B8%AD%E6%96%87%E5%AD%97%E5%B9%95&delivery=proxy",
    fileId: "sub_1",
  },
];

interface VersionOverrides {
  episodeId?: string;
  storageId?: string;
  fileId?: string;
  fileName?: string;
  pickCode?: string | null;
  versionTag?: string | null;
  resolution?: string | null;
  videoCodec?: string | null;
  sizeBytes?: number;
  isDefault?: boolean;
  subtitles?: SubtitleTrackInfo[];
}

function makeVersion(overrides: VersionOverrides = {}): PlaybackVersion {
  return {
    episodeId: overrides.episodeId ?? "ep_1",
    storageId: overrides.storageId ?? "cs_1",
    fileId: overrides.fileId ?? "file_1",
    fileName: overrides.fileName ?? "Show.S01E01.1080p.mp4",
    pickCode: overrides.pickCode === undefined ? "pc_1" : overrides.pickCode,
    versionTag: overrides.versionTag === undefined ? "v1" : overrides.versionTag,
    resolution: overrides.resolution === undefined ? "1080p" : overrides.resolution,
    videoCodec: overrides.videoCodec === undefined ? "h264" : overrides.videoCodec,
    sizeBytes: overrides.sizeBytes ?? 1024,
    isDefault: overrides.isDefault ?? true,
    subtitles: overrides.subtitles ?? subtitles,
  };
}

describe("buildPlayTargetRequestUrl", () => {
  it("电影仅携带必填参数", () => {
    expect(buildPlayTargetRequestUrl({ tmdbId: 123, mediaType: "movie" })).toBe(
      "/api/show/play-target?tmdbId=123&mediaType=movie",
    );
  });

  it("剧集携带季、集与存储标识，并保持固定参数顺序", () => {
    expect(
      buildPlayTargetRequestUrl({
        tmdbId: 456,
        mediaType: "tv",
        season: 2,
        episode: "S02E03",
        storageId: "cs_1",
      }),
    ).toBe("/api/show/play-target?tmdbId=456&mediaType=tv&season=2&episode=S02E03&w=cs_1");
  });

  it("支持第 0 季并裁剪空白可选参数", () => {
    expect(
      buildPlayTargetRequestUrl({
        tmdbId: 7,
        mediaType: "anime",
        season: 0,
        episode: " 3 ",
        storageId: "  cs anime/1  ",
      }),
    ).toBe("/api/show/play-target?tmdbId=7&mediaType=anime&season=0&episode=3&w=cs%20anime%2F1");
  });

  it("省略空字符串的可选参数并对特殊字符编码", () => {
    expect(
      buildPlayTargetRequestUrl({
        tmdbId: 9,
        mediaType: "tv",
        season: 1,
        episode: "   ",
        storageId: "",
      }),
    ).toBe("/api/show/play-target?tmdbId=9&mediaType=tv&season=1");

    expect(
      buildPlayTargetRequestUrl({
        tmdbId: 9,
        mediaType: "tv",
        season: 1,
        episode: "S01E02 & 特别版",
        storageId: "cs/1?x=1",
      }),
    ).toBe(
      "/api/show/play-target?tmdbId=9&mediaType=tv&season=1&episode=S01E02%20%26%20%E7%89%B9%E5%88%AB%E7%89%88&w=cs%2F1%3Fx%3D1",
    );
  });
});

describe("resolvePlayTargetErrorMessage", () => {
  it("优先原样透传服务端 message", () => {
    expect(
      resolvePlayTargetErrorMessage(
        { status: "not_indexed", message: "  已追踪到已获取文件，但尚未入库  " },
        "missing_file",
      ),
    ).toBe("已追踪到已获取文件，但尚未入库");
  });

  it("无 message 时回退读取 error 字段（用于 HTTP 500 等错误响应）", () => {
    expect(resolvePlayTargetErrorMessage({ error: " 解析播放目标失败，请稍后重试 " })).toBe(
      "解析播放目标失败，请稍后重试",
    );
  });

  it.each([
    ["not_indexed", "入库"],
    ["missing_file", "缺失"],
    ["organizing", "整理"],
  ] as const)("按服务端状态 %s 生成可读兜底文案", (status, keyword) => {
    const message = resolvePlayTargetErrorMessage({ status });
    expect(message).toContain(keyword);
  });

  it("data 缺少状态时使用 fallbackStatus，全部缺失时返回通用文案", () => {
    expect(resolvePlayTargetErrorMessage({}, "organizing")).toContain("整理");
    expect(resolvePlayTargetErrorMessage(null, "missing_file")).toContain("缺失");
    expect(resolvePlayTargetErrorMessage(undefined)).toContain("稍后重试");
  });

  it("data 的非 ok 状态优先于 fallbackStatus", () => {
    expect(resolvePlayTargetErrorMessage({ status: "not_indexed" }, "organizing")).toContain(
      "入库",
    );
  });
});

describe("buildVersionPlaybackUrls", () => {
  it("复用 buildPlayStreamUrls 生成直链与代理地址，并携带版本字幕", () => {
    const result = buildVersionPlaybackUrls(makeVersion());
    expect(result.streamUrl).toBe(
      "/api/strm/play/cs_1/file_1?name=Show.S01E01.1080p.mp4&pickCode=pc_1",
    );
    expect(result.proxyUrl).toBe(
      "/api/strm/play/cs_1/file_1?name=Show.S01E01.1080p.mp4&pickCode=pc_1&delivery=proxy",
    );
    expect(result.subtitles).toEqual(subtitles);
  });

  it("无 pickCode 时不产生空参数，且文件名会被 URL 编码", () => {
    const withoutPickCode = makeVersion({
      storageId: "cs_2",
      fileId: "file_9",
      fileName: "新汉普夏饭店 (1984) & 特别版.mp4",
      subtitles: [],
    });
    delete withoutPickCode.pickCode;
    const versions = [
      withoutPickCode,
      ...([null, "", "   "] as const).map((pickCode) =>
        makeVersion({
          storageId: "cs_2",
          fileId: "file_9",
          fileName: "新汉普夏饭店 (1984) & 特别版.mp4",
          pickCode,
          subtitles: [],
        }),
      ),
    ];
    for (const version of versions) {
      const result = buildVersionPlaybackUrls(version);
      expect(result.streamUrl).toBe(
        "/api/strm/play/cs_2/file_9?name=%E6%96%B0%E6%B1%89%E6%99%AE%E5%A4%8F%E9%A5%AD%E5%BA%97%20(1984)%20%26%20%E7%89%B9%E5%88%AB%E7%89%88.mp4",
      );
      expect(result.proxyUrl).toBe(`${result.streamUrl}&delivery=proxy`);
      expect(result.subtitles).toEqual([]);
    }
  });

  it("不同版本生成互不混淆的地址", () => {
    const v1 = buildVersionPlaybackUrls(makeVersion({ fileId: "file_1", pickCode: "pc_1" }));
    const v2 = buildVersionPlaybackUrls(
      makeVersion({ fileId: "file_2", pickCode: "pc_2", fileName: "Show.S01E01.2160p.mkv" }),
    );
    expect(v1.streamUrl).not.toBe(v2.streamUrl);
    expect(v2.proxyUrl).toContain("file_2");
    expect(v2.proxyUrl).toContain("pickCode=pc_2");
    expect(v2.proxyUrl).toContain("delivery=proxy");
  });
});
