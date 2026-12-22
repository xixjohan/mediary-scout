import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { TitleHubSeason } from "../../../lib/title-hub";

vi.mock("../../player/components/show-play-target-trigger", async () => {
  const { createElement: h } = await import("react");
  return {
    ShowPlayTargetTrigger: (props: {
      episode?: string;
      season?: number;
      ariaLabel: string;
      title?: string;
      children?: unknown;
    }) =>
      h(
        "button",
        {
          "data-play-episode": props.episode,
          "data-play-season": props.season,
          "aria-label": props.ariaLabel,
          title: props.title,
        },
        props.children as never,
      ),
  };
});

vi.mock("../../catalog/components/title-action-buttons", async () => {
  const { createElement: h } = await import("react");
  return {
    RequestSeasonButton: () => h("button", { "data-request-season": true }, "获取"),
    ManualSubscriptionSearchButton: () => null,
  };
});

vi.mock("./untrack-button", () => ({ UntrackButton: () => null }));
vi.mock("./swap-keep", () => ({ SwapEpisodeCell: () => null }));
vi.mock("./missing-episode-cell", () => ({ MissingEpisodeCell: () => null }));

import { SeasonRow } from "./season-row";

const untrackedSeason = (playableEpisodes?: string[]): TitleHubSeason => ({
  seasonNumber: 1,
  totalEpisodes: 22,
  latestAiredEpisode: 22,
  tracked: false,
  status: null,
  obtainedCount: 0,
  missingAiredCount: 0,
  trackedSeasonId: null,
  acquiring: false,
  ...(playableEpisodes ? { playableEpisodes } : {}),
  episodes: [],
});

describe("SeasonRow untracked playback entry", () => {
  it("renders an expandable play button per indexed episode", () => {
    const html = renderToStaticMarkup(
      createElement(SeasonRow, {
        season: untrackedSeason(["S01E01", "S01E22"]),
        tmdbId: 13923,
        storageId: "cs_playback",
        mediaType: "tv",
        basePath: "/",
        acquiring: false,
        swap: new Set<string>(),
      }),
    );

    expect(html).toContain("<details");
    expect(html).toContain("data-play-episode=\"S01E01\"");
    expect(html).toContain("data-play-episode=\"S01E22\"");
    expect(html).toContain("播放第 1 季第 E01 集");
    expect(html).toContain("data-request-season");
  });

  it("keeps the plain untracked row when no episode is indexed", () => {
    const html = renderToStaticMarkup(
      createElement(SeasonRow, {
        season: untrackedSeason([]),
        tmdbId: 13923,
        storageId: "cs_playback",
        mediaType: "tv",
        basePath: "/",
        acquiring: false,
        swap: new Set<string>(),
      }),
    );

    expect(html).not.toContain("<details");
    expect(html).not.toContain("data-play-episode");
    expect(html).toContain("data-request-season");
  });
});
