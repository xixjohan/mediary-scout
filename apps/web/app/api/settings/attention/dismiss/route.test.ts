import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return { ...actual, connection: vi.fn().mockResolvedValue(undefined) };
});

vi.mock("../../../../../features/settings-system/core/demo-mode", () => ({ isDemoMode: vi.fn(() => false) }));
vi.mock("../../../../../lib/settings-attention-server", () => ({
  dismissSettingsAttentionItem: vi.fn(async () => {}),
}));
// S5.4：dismiss 改走 lib/auth-chain 登录链，mock 需补上链路所需导出。
// 默认单用户 + 局域网 → 默认账号（既有 LAN 开放语义）；401 用例把
// multiUser 拨真即可让无凭据请求 fail-closed。
const authState = { multiUser: false };
vi.mock("../../../../../lib/workflow-runtime", () => ({  // S5.7：auth-chain 通道 3 现在 import hasLoginPassword（设了密码后
  // 局域网也要登录），漏了它会在 LAN 无凭据用例上炸。
  hasLoginPassword: vi.fn(async () => false),

  SESSION_COOKIE_NAME: "mt_session",
  DEFAULT_ACCOUNT_ID: "acct_default",
  isMultiUserEnabled: () => authState.multiUser,
  isRemoteRequest: () => false,
  resolveSessionAccountId: async () => null,
  getJwtSecret: async () => "dismiss-test-secret",
    resolveBearerAccountId: async (headers?: Headers) => {
      const header = headers?.get("authorization");
      // 与真实实现**同一份代码**（lib/bearer-scheme.ts）：此前这里是手抄的正则
      // 复刻版，真实实现退化（如去掉 trim）时这些用例全绿——第四轮复核的 medium。
      const token = parseBearerToken(header);
      if (!token) return null;
      try {
        const claims = await verifyToken(token, "dismiss-test-secret");
        return claims.sub;
      } catch {
        return null;
      }
    },
}));

import { isDemoMode } from "../../../../../features/settings-system/core/demo-mode";
import { dismissSettingsAttentionItem } from "../../../../../lib/settings-attention-server";
import { POST } from "./route";
import { verifyToken } from "@media-track/shared";
import { parseBearerToken } from "../../../../../features/auth/core/bearer-scheme";

function post(body: unknown) {
  return POST(
    new NextRequest("http://localhost/api/settings/attention/dismiss", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

describe("POST /api/settings/attention/dismiss", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authState.multiUser = false;
    (isDemoMode as ReturnType<typeof vi.fn>).mockReturnValue(false);
  });

  it("records a valid dismissal for the authenticated account", async () => {
    const res = await post({ id: "frozen:cs1" });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true });
    expect(dismissSettingsAttentionItem).toHaveBeenCalledWith("acct_default", "frozen:cs1");
  });

  it("rejects unknown/garbage ids with 400 (bounded write surface)", async () => {
    for (const id of ["", "update_available", "../x", "frozen:", 42, undefined]) {
      const res = await post({ id });
      expect(res.status).toBe(400);
    }
    expect(dismissSettingsAttentionItem).not.toHaveBeenCalled();
  });

  it("401 when unauthenticated (multi-user instance, no credentials)", async () => {
    authState.multiUser = true;
    const res = await post({ id: "missing_llm" });
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({ error: "未登录，请先登录后再操作。" });
    expect(dismissSettingsAttentionItem).not.toHaveBeenCalled();
  });

  it("403 in demo mode (read-only)", async () => {
    (isDemoMode as ReturnType<typeof vi.fn>).mockReturnValue(true);
    const res = await post({ id: "missing_llm" });
    expect(res.status).toBe(403);
    expect(dismissSettingsAttentionItem).not.toHaveBeenCalled();
  });
});
