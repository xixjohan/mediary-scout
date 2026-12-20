import { isDemoMode } from "../../../../features/settings-system/core/demo-mode";
import { NextResponse, type NextRequest } from "next/server";
import { buildThrottleKey } from "../../../../features/auth/core/login-throttle";
import {
  SESSION_COOKIE_NAME,
  isCookieSecure,
  loginAccount,
} from "../../../../lib/workflow-runtime";

const SESSION_MAX_AGE = 30 * 24 * 60 * 60; // 30 days, seconds

/** Authenticate username+password → set the signed httpOnly session cookie. */
export async function POST(request: NextRequest) {
  if (isDemoMode()) return Response.json({ error: "演示站只读" }, { status: 403 });

  const body = (await request.json().catch(() => ({}))) as { username?: unknown; password?: unknown };
  const username = typeof body.username === "string" ? body.username : "";
  const password = typeof body.password === "string" ? body.password : "";
  const throttleIdentity = username.trim() || "default";

  const result = await loginAccount(
    username,
    password,
    buildThrottleKey(request.headers, throttleIdentity),
  );
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 401 });
  }
  const response = NextResponse.json({ ok: true });
  response.cookies.set(SESSION_COOKIE_NAME, result.signedCookie, {
    httpOnly: true,
    sameSite: "lax",
    secure: isCookieSecure(request),
    path: "/",
    maxAge: SESSION_MAX_AGE,
  });
  return response;
}
