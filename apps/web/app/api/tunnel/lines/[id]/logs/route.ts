import { NextResponse, type NextRequest } from "next/server";
import { isDemoMode } from "../../../../../../features/settings-system/core/demo-mode";
import { resolveCurrentIsOwner } from "../../../../../../lib/settings-attention-server";
import { requirePermission } from "../../../../../../lib/auth-chain";
import { getFrpTunnelManager } from "../../../../../../composition/runtime-container";

interface RouteParams {
  params: Promise<{ id: string }>;
}

export async function GET(request: NextRequest, context: RouteParams) {
  const gate = await requirePermission(request, "system:settings");
  if (gate instanceof Response) return gate;
  if (isDemoMode()) return NextResponse.json({ error: "演示站只读" }, { status: 403 });
  if (!(await resolveCurrentIsOwner())) return new Response(null, { status: 404 });

  const { id } = await context.params;
  const manager = getFrpTunnelManager();
  const logs = manager.getLogs(id);
  return NextResponse.json({ id, logs });
}
