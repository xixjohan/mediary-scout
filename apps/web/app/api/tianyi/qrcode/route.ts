import { isDemoMode } from "../../../../features/settings-system/core/demo-mode";
import { NextResponse, type NextRequest } from "next/server";
import { TianyiQrLoginClient } from "@media-track/workflow";
import { requirePermission } from "../../../../lib/auth-chain";

// The returned session carries the STATEFUL login cookie jar (session.cookies)
// harvested from unifyLoginForPC — the browser must round-trip it through
// /status (which returns an UPDATED jar each poll) and finally /confirm.
export async function POST(request: NextRequest): Promise<NextResponse> {
  const gate = await requirePermission(request, "system:settings");
  if (gate instanceof Response) return gate;
  if (isDemoMode()) return NextResponse.json({ error: "演示站只读" }, { status: 403 });
  try {
    const session = await new TianyiQrLoginClient().getQrSession();
    return NextResponse.json({ ok: true, session });
  } catch (error) {
    return NextResponse.json({ ok: false, error: String(error) }, { status: 502 });
  }
}
