import { connection, NextResponse, type NextRequest } from "next/server";
import type { ResourceCandidate } from "@media-track/workflow";
import type { ResourceLinkResponse } from "../../../../../features/acquisition/contracts/acquisition-types";
import { requirePermission } from "../../../../../lib/auth-chain";
import {
  parseSnapshotCandidateBody,
  resolveResourceCandidateForAccount,
  RESOURCES_NO_STORE,
} from "../resolve-candidate";

export type { ResourceLinkResponse };

export const parseLinkRequestBody = parseSnapshotCandidateBody;

export function extractCandidateLinkInfo(candidate: ResourceCandidate): ResourceLinkResponse {
  const payload = candidate.providerPayload ?? {};
  const rawUrl = typeof payload["url"] === "string" ? payload["url"].trim() : "";
  const rawPassword =
    typeof payload["password"] === "string"
      ? payload["password"].trim()
      : typeof payload["passcode"] === "string"
      ? payload["passcode"].trim()
      : "";

  const isMagnet = rawUrl.startsWith("magnet:");
  const isHttp = rawUrl.startsWith("http://") || rawUrl.startsWith("https://");

  let formatted = rawUrl;
  if (rawPassword) {
    formatted = `${rawUrl} 提取码: ${rawPassword}`;
  } else if (!rawUrl) {
    formatted = "暂无直接可访问链接";
  }

  return {
    ok: true,
    candidateId: candidate.id,
    type: candidate.type,
    source: candidate.source,
    url: rawUrl,
    password: rawPassword || null,
    formatted,
    isMagnet,
    isHttp,
  };
}

export async function POST(request: NextRequest) {
  await connection();
  const gate = await requirePermission(request, "media:search");
  if (gate instanceof Response) return gate;

  const resolved = await resolveResourceCandidateForAccount(request, gate.accountId);
  if (!resolved.ok) return resolved.response;

  return NextResponse.json(extractCandidateLinkInfo(resolved.candidate), { headers: RESOURCES_NO_STORE });
}
