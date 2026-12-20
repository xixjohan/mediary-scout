import { NextResponse, type NextRequest } from "next/server";
import { resourceSearchRunId, type ResourceCandidate, type ResourceSnapshot } from "@media-track/workflow";
import { getWorkflowRepository } from "../../../../lib/workflow-runtime";

export const RESOURCES_NO_STORE = { "Cache-Control": "no-store" } as const;

export function parseSnapshotCandidateBody(
  value: unknown,
): { ok: true; tmdbId: number; snapshotId: string; candidateId: string } | { ok: false; error: string } {
  if (typeof value !== "object" || value === null) return { ok: false, error: "invalid body" };
  const body = value as { tmdbId?: unknown; snapshotId?: unknown; candidateId?: unknown };
  const tmdbId = typeof body.tmdbId === "number" ? body.tmdbId : Number.NaN;
  const snapshotId = typeof body.snapshotId === "string" ? body.snapshotId.trim() : "";
  const candidateId = typeof body.candidateId === "string" ? body.candidateId.trim() : "";
  if (!Number.isInteger(tmdbId) || tmdbId <= 0) {
    return { ok: false, error: "tmdbId must be a positive integer" };
  }
  if (!snapshotId || !candidateId) {
    return { ok: false, error: "snapshotId and candidateId are required" };
  }
  return { ok: true, tmdbId, snapshotId, candidateId };
}

export async function resolveResourceCandidateForAccount(
  request: NextRequest,
  accountId: string,
): Promise<{ ok: true; candidate: ResourceCandidate } | { ok: false; response: NextResponse }> {
  let parsed: ReturnType<typeof parseSnapshotCandidateBody>;
  try {
    parsed = parseSnapshotCandidateBody(await request.json());
  } catch {
    return { ok: false, response: NextResponse.json({ error: "invalid body" }, { status: 400, headers: RESOURCES_NO_STORE }) };
  }
  if (!parsed.ok) {
    return { ok: false, response: NextResponse.json({ error: parsed.error }, { status: 400, headers: RESOURCES_NO_STORE }) };
  }

  const record = await getWorkflowRepository().getWorkflowRunSnapshot(
    resourceSearchRunId(parsed.snapshotId),
    accountId,
  );
  const snapshot: ResourceSnapshot | undefined = record?.resourceSnapshots.find((e) => e.id === parsed.snapshotId);
  if (!record || !snapshot) {
    return { ok: false, response: NextResponse.json({ error: "snapshot not found" }, { status: 404, headers: RESOURCES_NO_STORE }) };
  }
  if (record.title.tmdbId !== parsed.tmdbId) {
    return {
      ok: false,
      response: NextResponse.json({ error: "snapshot does not belong to this title" }, { status: 400, headers: RESOURCES_NO_STORE }),
    };
  }
  const candidate = snapshot.candidates.find((c) => c.id === parsed.candidateId);
  if (!candidate) {
    return {
      ok: false,
      response: NextResponse.json({ error: "candidate not found in snapshot" }, { status: 404, headers: RESOURCES_NO_STORE }),
    };
  }
  return { ok: true, candidate };
}
