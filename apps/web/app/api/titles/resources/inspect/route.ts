import { connection, NextResponse, type NextRequest } from "next/server";
import { defaultShareInspectorRegistry, type ResourceInspectionResult } from "@media-track/workflow";
import { requirePermission } from "../../../../../lib/auth-chain";
import {
  parseSnapshotCandidateBody,
  resolveResourceCandidateForAccount,
  RESOURCES_NO_STORE,
} from "../resolve-candidate";

export const parseInspectRequestBody = parseSnapshotCandidateBody;

export async function POST(request: NextRequest) {
  await connection();
  const gate = await requirePermission(request, "media:search");
  if (gate instanceof Response) return gate;

  const resolved = await resolveResourceCandidateForAccount(request, gate.accountId);
  if (!resolved.ok) return resolved.response;

  const inspection: ResourceInspectionResult = await defaultShareInspectorRegistry.inspect(resolved.candidate);
  return NextResponse.json(inspection, { headers: RESOURCES_NO_STORE });
}
