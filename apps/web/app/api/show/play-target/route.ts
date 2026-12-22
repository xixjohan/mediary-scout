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
  PlaybackVersion,
  SubtitleTrackInfo,
} from "@media-track/contracts";
import { buildPlayStreamUrls } from "../../../../features/player/play-stream-url";
import {
  parsePlayTargetSearchParams,
  type ParsedPlayTargetQuery,
} from "../../../../features/player/play-target-query";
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

type ResolvedPlayTarget = Awaited<ReturnType<typeof resolvePlayTarget>>;
type PlayableResolution = ResolvedPlayTarget & {
  primaryEpisode: NonNullable<ResolvedPlayTarget["primaryEpisode"]>;
};
type PlaybackEpisode = NonNullable<ResolvedPlayTarget["primaryEpisode"]>;
type PlayTargetGate = Exclude<Awaited<ReturnType<typeof requirePermission>>, Response>;
type WorkflowRepository = ReturnType<typeof getWorkflowRepository>;

interface DeliveryContext {
  modeLocked: boolean;
  decision: ReturnType<typeof resolveDeliveryMode>;
}

function toResolveQuery(query: ParsedPlayTargetQuery) {
  return {
    tmdbId: query.tmdbId,
    mediaType: query.mediaType,
    ...(query.season !== undefined ? { season: query.season } : {}),
    ...(query.episode !== undefined ? { episode: query.episode } : {}),
  };
}

function isPlayableResolution(resolution: ResolvedPlayTarget): resolution is PlayableResolution {
  return resolution.status === "ok" && Boolean(resolution.primaryEpisode) && resolution.versions.length > 0;
}

function buildUnavailableBody(resolution: ResolvedPlayTarget): PlaybackTargetResponse {
  return {
    status: resolution.status,
    title: resolution.title,
    ...(resolution.episodeLabel ? { episodeLabel: resolution.episodeLabel } : {}),
    versions: resolution.versions,
    ...(resolution.message ? { message: resolution.message } : {}),
  };
}

async function resolveDeliveryContext(
  request: NextRequest,
  gate: PlayTargetGate,
  repo: WorkflowRepository,
  episode: PlaybackEpisode,
): Promise<DeliveryContext> {
  const context = findLibraryContextBySeasonId(repo.mediaLibraryStore, episode.seasonId);
  const library = context ? repo.mediaLibraryStore.getLibrary(context.libraryId) : null;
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
  return { modeLocked, decision };
}

function buildSuccessBody(
  resolution: PlayableResolution,
  versions: PlaybackVersion[],
  primaryVersion: PlaybackVersion,
  delivery: DeliveryContext,
): PlaybackTargetResponse {
  const { streamUrl: baseStreamUrl, proxyUrl } = buildPlayStreamUrls({
    storageId: primaryVersion.storageId,
    fileId: primaryVersion.fileId,
    fileName: primaryVersion.fileName,
    pickCode: primaryVersion.pickCode,
  });
  const streamUrl = delivery.decision.mode === "proxy" ? proxyUrl : baseStreamUrl;

  return {
    status: "ok",
    title: resolution.title,
    ...(resolution.episodeLabel ? { episodeLabel: resolution.episodeLabel } : {}),
    versions,
    selected: {
      streamUrl,
      proxyUrl,
      deliveryMode: delivery.decision.mode,
      deliverySource: delivery.decision.source,
      deliveryReason: delivery.decision.reason,
      subtitles: primaryVersion.subtitles,
      modeLocked: delivery.modeLocked,
    },
  };
}

async function handlePlayTargetRequest(
  request: NextRequest,
  gate: PlayTargetGate,
  query: ParsedPlayTargetQuery,
) {
  const scope = await getActiveWorkspaceScope(query.storageId);
  const repo = getWorkflowRepository();
  const resolution = await resolvePlayTarget({
    repository: repo,
    query: toResolveQuery(query),
    scope,
  });

  if (!isPlayableResolution(resolution)) {
    return NextResponse.json(buildUnavailableBody(resolution));
  }

  const delivery = await resolveDeliveryContext(request, gate, repo, resolution.primaryEpisode);
  const versions = resolution.versions.map((version) => ({
    ...version,
    subtitles: withSubtitleUrls(version.subtitles, version.storageId),
  }));
  const primaryVersion = versions[0]!;
  return NextResponse.json(buildSuccessBody(resolution, versions, primaryVersion, delivery));
}

export async function GET(request: NextRequest) {
  const gate = await requirePermission(request, "media:play");
  if (gate instanceof Response) return gate;

  const parsed = parsePlayTargetSearchParams(request.nextUrl.searchParams);
  if (!parsed.ok) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }

  try {
    return await handlePlayTargetRequest(request, gate, parsed.query);
  } catch (error) {
    console.error("[api/show/play-target] resolve failed", error);
    return NextResponse.json({ error: "解析播放目标失败，请稍后重试" }, { status: 500 });
  }
}
