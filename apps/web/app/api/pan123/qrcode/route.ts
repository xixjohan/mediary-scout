import { isDemoMode } from "../../../../features/settings-system/core/demo-mode";
import { NextResponse, type NextRequest } from "next/server";
import { Pan123QrLoginClient } from "@media-track/workflow";
import { requirePermission } from "../../../../lib/auth-chain";

// 123网盘 QR generate. Unlike 天翼 there is NO stateful cookie jar to round-trip:
// the session is just { uniID, qrcodeContent } — /status only needs the uniID
// and /confirm only needs the token the poll returns.
export async function POST(request: NextRequest): Promise<NextResponse> {
  const gate = await requirePermission(request, "system:settings");
  if (gate instanceof Response) return gate;
  if (isDemoMode()) return NextResponse.json({ ok: false, error: "演示站只读" }, { status: 403 });
  try {
    const session = await new Pan123QrLoginClient().getQrSession();
    return NextResponse.json({ ok: true, session });
  } catch (error) {
    return NextResponse.json({ ok: false, error: String(error) }, { status: 502 });
  }
}
