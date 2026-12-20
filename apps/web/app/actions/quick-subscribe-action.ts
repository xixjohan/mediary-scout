"use server";

import {
  buildMovieCandidateId,
  buildTitleId,
  createTmdbMetadataProvider,
  type MediaKind,
} from "@media-track/workflow";
import { assertNotDemo } from "../../features/settings-system/core/demo-mode";
import {
  acquireLlmNotConfigured,
  requestSelectedSeasonsAction,
  requestTrackingAction,
  type RequestTrackingActionResult,
} from "./acquisition-actions";
import { PRESETS, createBlankDraft, draftToPolicy } from "../../features/acquisition/core/policy-draft";

export interface QuickSubscribeResult extends RequestTrackingActionResult {
  tmdbId: number;
  mediaType: "movie" | "tv" | "anime";
  seasonNumbers: number[];
}

function pickLatestSeasonNumber(
  seasons: ReadonlyArray<{ season_number?: number; episode_count?: number }> | undefined,
): number {
  if (!seasons || seasons.length === 0) return 1;
  const regular = seasons
    .filter((s): s is { season_number: number; episode_count?: number } =>
      typeof s.season_number === "number" && Number.isInteger(s.season_number) && s.season_number > 0,
    )
    .sort((a, b) => a.season_number - b.season_number);
  if (regular.length === 0) return 1;
  const withEpisodes = regular.filter((s) => (s.episode_count ?? 1) > 0);
  const target = withEpisodes.length > 0 ? withEpisodes : regular;
  return target[target.length - 1]!.season_number;
}

async function ensureDefaultQuickPolicy(input: {
  accountId: string;
  tmdbId: number;
  mediaType: "movie" | "tv" | "anime";
}): Promise<void> {
  const { getWorkflowRepository } = await import("../../lib/workflow-runtime");
  const repository = getWorkflowRepository();
  const kind: MediaKind = input.mediaType === "movie" ? "movie" : "tv";
  const titleKey = buildTitleId({ source: "tmdb", mediaKind: kind, id: input.tmdbId });

  try {
    const existing = await repository.getSubscriptionPolicy({
      accountId: input.accountId,
      titleKey,
    });
    if (existing) return;

    const settingKey = `quick_subscribe_template:${input.mediaType}`;
    const preferredTemplateId = await repository.getAccountSetting(input.accountId, settingKey);
    let policyToSave = draftToPolicy(
      (input.mediaType === "anime" ? PRESETS.anime : PRESETS["1080p"]).build(createBlankDraft()),
    );

    if (preferredTemplateId) {
      const templates = await repository.listSubscriptionPolicyTemplates(input.accountId);
      const hit = templates.find((t) => t.id === preferredTemplateId);
      if (hit) policyToSave = hit.policy;
    }

    await repository.upsertSubscriptionPolicy({
      accountId: input.accountId,
      titleKey,
      policy: policyToSave,
      now: new Date().toISOString(),
    });
  } catch {
    // Default policy seeding is best-effort; never block quick subscription enqueue.
  }
}

export async function quickSubscribeAction(input: {
  tmdbId: number;
  mediaType: "movie" | "tv" | "anime";
  storageId?: string | undefined;
}): Promise<QuickSubscribeResult> {
  assertNotDemo();
  const base = {
    tmdbId: input.tmdbId,
    mediaType: input.mediaType,
    seasonNumbers: [] as number[],
  };

  if (!Number.isInteger(input.tmdbId) || input.tmdbId <= 0) {
    return { ...base, status: "unsupported", message: "无效的作品 ID。" };
  }

  const { hasPermission, resolvePageAccess } = await import("../../lib/page-permission-guard");
  const access = await resolvePageAccess();
  if (!access.authenticated) {
    return { ...base, status: "unsupported", message: "请先登录后再订阅。" };
  }
  if (!hasPermission(access, "media:subscribe")) {
    return { ...base, status: "unsupported", message: "当前账号无订阅权限。" };
  }

  const preflight = await acquireLlmNotConfigured();
  if (preflight) {
    return { ...base, ...preflight };
  }

  const { getAccountScopedSettings, getCurrentAccountId, getTmdbAccesses } = await import(
    "../../lib/workflow-runtime"
  );
  const accountId = await getCurrentAccountId();

  await ensureDefaultQuickPolicy({
    accountId,
    tmdbId: input.tmdbId,
    mediaType: input.mediaType,
  });

  if (input.mediaType === "movie") {
    const res = await requestTrackingAction({
      candidateId: buildMovieCandidateId({ source: "tmdb", id: input.tmdbId }),
      currentState: "can_request",
      storageId: input.storageId,
    });
    return { ...base, ...res };
  }

  let latestSeason = 1;
  try {
    const accesses = await getTmdbAccesses(getAccountScopedSettings(accountId));
    const provider = createTmdbMetadataProvider(accesses);
    const details = await provider.getTvDetails(input.tmdbId);
    latestSeason = pickLatestSeasonNumber(details.seasons);
  } catch {
    // Best-effort metadata lookup; fall back to Season 1 so quick-add still responds.
  }

  const res = await requestSelectedSeasonsAction({
    tmdbId: input.tmdbId,
    seasonNumbers: [latestSeason],
    storageId: input.storageId,
  });
  return { ...base, seasonNumbers: [latestSeason], ...res };
}
