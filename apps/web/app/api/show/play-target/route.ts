import { NextResponse, type NextRequest } from "next/server";
import { requirePermission } from "../../../../lib/auth-chain";
import { getActiveWorkspaceScope, getWorkflowRepository } from "../../../../lib/workflow-runtime";
import {
  PLAYER_DELIVERY_MODE_SETTING_KEY,
  findLibraryContextBySeasonId,
  parsePlayerDeliveryPreference,
  resolveDeliveryMode,
  resolvePlayTarget,
  toSessionOverride,
} from "@media-track/workflow";
import type {
  PlaybackTargetResponse,
  SubtitleTrackInfo,
} from "@media-track/contracts";
import { buildPlayStreamUrls } from "../../../../features/player/play-stream-url";
import { parsePlayTargetSearchParams } from "../../../../features/player/play-target-query";
import {
  isPlaybackModeLocked,
  shouldHonorDeliveryPreference,
} from "../../../../lib/playback-mode-policy";

function withSubtitleUrls(
  subtitles: SubtitleTrackInfo[],
  storageId: string,
): SubtitleTrackInfo[] {
  return subtitles.map((sub) => {
    if (sub.fileId) {
      return {
        ...sub,
        url: `/api/strm/play/${storageId}/${sub.fileId}?name=${encodeURIComponent(sub.title)}&delivery=proxy`,
      };
    }
    return sub;
  });
}

export async function GET(request: NextRequest) {
  const gate = await requirePermission(request, "media:play");
  if (gate instanceof Response) return gate;

  const parsed = parsePlayTargetSearchParams(request.nextUrl.searchParams);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }

  try {
    const scope = await getActiveWorkspaceScope(parsed.query.storageId);
    const repo = getWorkflowRepository();
    const resolution = await resolvePlayTarget({
      repository: repo,
      query: {
        tmdbId: parsed.query.tmdbId,
        mediaType: parsed.query.mediaType,
        ...(parsed.query.season !== undefined ? { season: parsed.query.season } : {}),
        ...(parsed.query.episode !== undefined ? { episode: parsed.query.episode } : {}),
      },
      scope,
    });

    if (resolution.status !== "ok" || !resolution.primaryEpisode || resolution.versions.length === 0) {
      const body: PlaybackTargetResponse = {
        status: resolution.status,
        title: resolution.title,
        ...(resolution.episodeLabel ? { episodeLabel: resolution.episodeLabel } : {}),
        versions: resolution.versions,
        ...(resolution.message ? { message: resolution.message } : {}),
      };
      return NextResponse.json(body);
    }

    const episode = resolution.primaryEpisode;
    const context = findLibraryContextBySeasonId(
      repo.mediaLibraryStore,
      episode.seasonId,
    );
    const library = context
      ? repo.mediaLibraryStore.getLibrary(context.libraryId)
      : null;
    const binding = episode.bindingId
      ? repo.mediaLibraryStore.getPathBinding(episode.bindingId)
      : null;
    const storage = await repo.getConnectedStorageById(episode.storageId);

    const modeLocked = isPlaybackModeLocked(gate);
    const honorPreference = shouldHonorDeliveryPreference(gate);
    const storedPreference = honorPreference
      ? await repo
          .getAccountSetting(gate.accountId, PLAYER_DELIVERY_MODE_SETTING_KEY)
          .catch(() => null)
      : null;
    const sessionOverride = honorPreference
      ? toSessionOverride(parsePlayerDeliveryPreference(storedPreference))
      : null;

    const decision = resolveDeliveryMode({
      sessionOverride,
      bindingMode: binding?.deliveryMode ?? null,
      libraryMode: library?.defaultDeliveryMode ?? null,
      provider: storage?.provider ?? null,
      userAgent: request.headers.get("user-agent"),
    });

    const versions = resolution.versions.map((version) => ({
      ...version,
      subtitles: withSubtitleUrls(version.subtitles, version.storageId),
    }));
    const primaryVersion = versions[0]!;
    const { streamUrl: baseStreamUrl, proxyUrl } = buildPlayStreamUrls({
      storageId: primaryVersion.storageId,
      fileId: primaryVersion.fileId,
      fileName: primaryVersion.fileName,
      pickCode: primaryVersion.pickCode,
    });
    const streamUrl = decision.mode === "proxy" ? proxyUrl : baseStreamUrl;

    const body: PlaybackTargetResponse = {
      status: "ok",
      title: resolution.title,
      ...(resolution.episodeLabel ? { episodeLabel: resolution.episodeLabel } : {}),
      versions,
      selected: {
        streamUrl,
        proxyUrl,
        deliveryMode: decision.mode,
        deliverySource: decision.source,
        deliveryReason: decision.reason,
        subtitles: primaryVersion.subtitles,
        modeLocked,
      },
    };
    return NextResponse.json(body);
  } catch (error) {
    console.error("[api/show/play-target] resolve failed", error);
    return NextResponse.json({ error: "解析播放目标失败，请稍后重试" }, { status: 500 });
  }
}
