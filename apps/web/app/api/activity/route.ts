import { connection, NextResponse, type NextRequest } from "next/server";
import { getActivityView } from "../../../features/activity/core/activity-view";
import {
  ensureDemoSeeded,
  getWorkflowRepository,
  isMultiUserEnabled,
  resolveGlobalWorkspace,
} from "../../../lib/workflow-runtime";
import { requirePermission } from "../../../lib/auth-chain";

/**
 * Live activity feed for the /activity page: the queue+running set + recent
 * completed runs, scoped to the active drive via `?w`. The client session-scopes
 * 已完成 by matching against the runIds it observed active.
 *
 * Multi-user isolation: in multi-user mode (`isMultiUserEnabled()`), strictly
 * scope the feed to the authenticated caller (`gate.accountId`) so non-owner
 * members never see `acct_default` owner runs or traces.
 */
export async function GET(request: NextRequest) {
  const gate = await requirePermission(request, "workflow:status");
  if (gate instanceof Response) return gate;
  // Request-time only: keep this out of build-time prerender (it reads the DB).
  await connection();
  const repository = getWorkflowRepository();
  await ensureDemoSeeded(repository);
  const workspace = await resolveGlobalWorkspace(
    request.nextUrl.searchParams.get("w") ?? undefined,
  );
  const multiUser = isMultiUserEnabled();
  const accountId = multiUser ? gate.accountId : workspace.accountId;
  const connectedStorageId =
    multiUser && workspace.accountId !== gate.accountId
      ? null
      : workspace.connectedStorageId;
  const view = await getActivityView({ repository, accountId, connectedStorageId });
  return NextResponse.json(view);
}
