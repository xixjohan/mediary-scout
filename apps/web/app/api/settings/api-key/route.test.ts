import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { issueToken, verifyToken } from "@media-track/shared";

/**
 * S5.5 TDD：/api/settings/api-key 路由层。
 *
 *   GET    → 三态 { origin, masked, configured }
 *   POST   → 轮换，返回**一次性完整值** { apiKey, masked, origin }
 *   DELETE → 清 DB；env 态 409 且不清库
 * 全部先过 S5.4 登录链：无凭据（多用户）401、session/JWT 放行。
 */

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return { ...actual, connection: vi.fn().mockResolvedValue(undefined) };
});

const JWT_SECRET = "api-key-route-test-secret-32-bytes-xx";

const state = {
  multiUser: true,
  sessionAccount: null as string | null,
  demo: false,
  owner: true,
  store: { value: null as string | null, calls: [] as string[], failNextSet: false },
};

vi.mock("../../../../features/settings-system/core/demo-mode", () => ({ isDemoMode: () => state.demo }));

// 设置域路由现在按权限点（system:settings）开门（此前只有登录链）。
// 测试账号是站长语义，权限判定放行，其余断言与既有行为一致。
vi.mock("../../../../lib/auth-chain", () => ({
  // 权限收敛后设置域按 system:settings 开门。这里必须**先复现"未登录 → 401"**
  // （多用户 + 无凭据），否则"未登录判定必须在前"这条用例会因 mock 恒放行而失真。
  requirePermission: async (request: { headers: Headers; cookies: { get(n: string): { value: string } | undefined } }) => {
    const hasCookie = Boolean(request.cookies.get("mt_session")?.value);
    const hasBearer = request.headers.get("authorization")?.startsWith("Bearer ");
    if (state.multiUser && !hasCookie && !hasBearer) {
      const { NextResponse } = await import("next/server");
      return NextResponse.json({ error: "未登录，请先登录后再操作。" }, { status: 401 });
    }
    return {
      accountId: "acct_default",
      isMaster: true,
      roleId: "role_owner",
      permissions: new Set(["*"]),
    };
  },
  requireApiAccount: async () => "acct_default",
}));

vi.mock("../../../../lib/settings-attention-server", () => ({
  resolveCurrentIsOwner: async () => state.owner,
}));

vi.mock("../../../../lib/workflow-runtime", () => ({  // S5.7：auth-chain 通道 3 现在 import hasLoginPassword（设了密码后
  // 局域网也要登录），漏了它会在 LAN 无凭据用例上炸。
  hasLoginPassword: vi.fn(async () => false),

  SESSION_COOKIE_NAME: "mt_session",
  DEFAULT_ACCOUNT_ID: "acct_default",
  isMultiUserEnabled: () => state.multiUser,
  isRemoteRequest: (headers: Headers) => Boolean(headers.get("cf-ray")),
  resolveSessionAccountId: async () => state.sessionAccount,
  getJwtSecret: async () => JWT_SECRET,
    resolveBearerAccountId: async (headers?: Headers) => {
      const header = headers?.get("authorization");
      // 与真实实现**同一份代码**（lib/bearer-scheme.ts）：此前这里是手抄的正则
      // 复刻版，真实实现退化（如去掉 trim）时这些用例全绿——第四轮复核的 medium。
      const token = parseBearerToken(header);
      if (!token) return null;
      try {
        const claims = await verifyToken(token, JWT_SECRET);
        return claims.sub;
      } catch {
        return null;
      }
    },
  getJwtTtlSeconds: async () => 600,
  // 端口适配：SQLite app_settings（SECRET_SETTING_KEYS 透明加密）——测试里是内存。
  getWorkflowRepository: () => ({
    getSetting: async () => state.store.value,
    setSetting: async (_key: string, value: string) => {
      if (state.store.failNextSet) {
        state.store.failNextSet = false;
        throw new Error("SqliteError: database is locked (code=5, sqlite=SQLITE_BUSY) key=api_key");
      }
      state.store.calls.push(`set:${value}`);
      state.store.value = value;
    },
  }),
}));

import { GET, POST, DELETE } from "./route";
import { parseBearerToken } from "../../../../features/auth/core/bearer-scheme";

function req(method: string, headers?: Record<string, string>, body?: unknown): NextRequest {
  return new NextRequest("http://localhost/api/settings/api-key", {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...(headers ?? {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function sessionHeaders(): Record<string, string> {
  state.sessionAccount = "acct_cookie";
  return { cookie: "mt_session=sess.hmac" };
}

async function jwtHeaders(): Promise<Record<string, string>> {
  state.sessionAccount = null;
  return { authorization: `Bearer ${await issueToken({ sub: "acct_jwt" }, JWT_SECRET, 600)}` };
}

describe("/api/settings/api-key", () => {
  beforeEach(() => {
    state.multiUser = true;
    state.sessionAccount = null;
    state.demo = false;
    state.owner = true;
    state.store = { value: null, calls: [], failNextSet: false };
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("登录链（S5.4 门禁）", () => {
    it("无凭据（多用户模式）→ 401", async () => {
      for (const method of ["GET", "POST", "DELETE"]) {
        const res = await (
          method === "GET" ? GET : method === "POST" ? POST : DELETE
        )(req(method));
        expect(res.status, method).toBe(401);
        await expect(res.json()).resolves.toEqual({ error: "未登录，请先登录后再操作。" });
      }
    });

    it("有效 session cookie → 放行", async () => {
      const res = await GET(req("GET", sessionHeaders()));
      expect(res.status).toBe(200);
    });

    it("有效 Bearer JWT → 放行", async () => {
      const res = await GET(req("GET", await jwtHeaders()));
      expect(res.status).toBe(200);
    });
  });

  // L6：401（未登录）必须先于 404（非 owner）判定。顺序若反了，未登录的匿名
  // 探子也能从 404 推出「这个端点存在」——那正是 404 想藏住的信息。
  it("无凭据 + 非 owner → 401（不是 404：未登录判定必须在前）", async () => {
    state.owner = false;
    for (const method of ["GET", "POST", "DELETE"] as const) {
      const res = await (method === "GET" ? GET : method === "POST" ? POST : DELETE)(req(method));
      expect(res.status, method).toBe(401);
    }
    expect(state.store.calls).toEqual([]);
  });

  describe("POST 显式值的错误契约（H2：短 key 不得 500）", () => {
    it("过短显式值 → 400 带原因，且不写库", async () => {
      const res = await POST(req("POST", sessionHeaders(), { apiKey: "abc" }));
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toMatch(/太短/);
      expect(state.store.calls).toEqual([]);
    });

    it("非字符串 apiKey → 400（形状错误），而不是静默改发一枚随机 key", async () => {
      const res = await POST(req("POST", sessionHeaders(), { apiKey: 123 }));
      expect(res.status).toBe(400);
      expect(state.store.calls).toEqual([]);
    });

    it("空串 / 纯空白 apiKey → 400（不静默改发随机 key）", async () => {
      for (const apiKey of ["", "   ", "\t\n"]) {
        const res = await POST(req("POST", sessionHeaders(), { apiKey }));
        expect(res.status, JSON.stringify(apiKey)).toBe(400);
      }
      expect(state.store.calls).toEqual([]);
    });

    it("DB 故障不被翻成 400，也不回显 sqlite 细节（客户端错误 vs 服务端故障分开）", async () => {
      state.store.failNextSet = true;
      // 500 由 Next 的 error boundary 产出；路由层的契约是「让异常穿透」而不是
      // catch-all 成 400 + 原样回显 error.message（第四轮复核实测过后者会泄露
      // "database is locked (code=5)"）。
      await expect(POST(req("POST", sessionHeaders(), { apiKey: "0123456789abcdef" }))).rejects.toThrow(
        /database is locked/,
      );
      // 异常里带着的是原始 DB 错误，而**响应体**不会带上它——这条由上面的
      // rejects 证明「没被吞成 200/400」。
      expect(state.store.calls).toEqual([]);
    });

    it("合法显式值（≥16）→ 200", async () => {
      const res = await POST(req("POST", sessionHeaders(), { apiKey: "0123456789abcdef" }));
      expect(res.status).toBe(200);
      expect(((await res.json()) as { apiKey: string }).apiKey).toBe("0123456789abcdef");
    });
  });

  describe("owner 门禁（多用户越权写，M1 自审修复）", () => {
    it("已登录但非 owner → 三个方法全部 404（与 /api/update/status 同款，不泄露存在性）", async () => {
      state.owner = false;
      const get = await GET(req("GET", sessionHeaders()));
      const post = await POST(req("POST", sessionHeaders()));
      const del = await DELETE(req("DELETE", sessionHeaders()));
      for (const res of [get, post, del]) {
        expect(res.status).toBe(404);
      }
      // 非 owner 不得写库
      expect(state.store.calls).toEqual([]);
    });

    it("owner → 放行（不被门禁误伤）", async () => {
      state.owner = true;
      const res = await GET(req("GET", sessionHeaders()));
      expect(res.status).toBe(200);
    });
  });

  describe("GET 三态", () => {
    it("DB 有值 → db + 掩码", async () => {
      state.store.value = "sk-db-1234";
      const res = await GET(req("GET", sessionHeaders()));
      await expect(res.json()).resolves.toEqual({ origin: "db", masked: "••••1234", configured: true });
    });

    it("只有 env（DB 空）→ env + 掩码（UI 据此禁清除）", async () => {
      process.env.MEDIA_TRACK_API_KEY = "sk-env-secret-value-0001";
      const res = await GET(req("GET", sessionHeaders()));
      await expect(res.json()).resolves.toEqual({ origin: "env", masked: "••••0001", configured: true });
      delete process.env.MEDIA_TRACK_API_KEY;
    });

    it("DB 空 + env 也没有 → none", async () => {
      const res = await GET(req("GET", sessionHeaders()));
      await expect(res.json()).resolves.toEqual({ origin: "none", masked: null, configured: false });
    });

    it("演示站 → 403", async () => {
      state.demo = true;
      const res = await GET(req("GET", sessionHeaders()));
      expect(res.status).toBe(403);
    });
  });

  describe("POST 轮换", () => {
    it("生成新 key：返回一次性完整值 + 写入 DB", async () => {
      const res = await POST(req("POST", sessionHeaders()));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { apiKey: string; masked: string; origin: string };
      expect(body.apiKey).toMatch(/^[0-9a-f]{64}$/);
      expect(body.masked).toBe(`••••${body.apiKey.slice(-4)}`);
      expect(body.origin).toBe("db");
      expect(state.store.calls).toEqual([`set:${body.apiKey}`]);
    });

    it("接受显式值（粘贴自己的 key）", async () => {
      const res = await POST(req("POST", sessionHeaders(), { apiKey: "sk-my-own-key-7777" }));
      const body = (await res.json()) as { apiKey: string; masked: string };
      expect(body.apiKey).toBe("sk-my-own-key-7777");
      expect(body.masked).toBe("••••7777");
      expect(state.store.calls).toEqual(["set:sk-my-own-key-7777"]);
    });

    it("演示站 → 403 且不写库", async () => {
      state.demo = true;
      const res = await POST(req("POST", sessionHeaders()));
      expect(res.status).toBe(403);
      expect(state.store.calls).toEqual([]);
    });
  });

  describe("DELETE 清除", () => {
    it("DB 态 → 200 清库", async () => {
      state.store.value = "sk-db-1234";
      const res = await DELETE(req("DELETE", sessionHeaders()));
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({ ok: true, origin: "none", masked: null });
      expect(state.store.calls).toEqual(["set:"]);
    });

    it("未配置 → 幂等 200", async () => {
      const res = await DELETE(req("DELETE", sessionHeaders()));
      expect(res.status).toBe(200);
    });

    it("env 态 → 409 且不清库（页面改不了部署期注入的值）", async () => {
      process.env.MEDIA_TRACK_API_KEY = "sk-env-secret-value-0001";
      const res = await DELETE(req("DELETE", sessionHeaders()));
      expect(res.status).toBe(409);
      await expect(res.json()).resolves.toEqual({
        error: "当前生效的 key 来自环境变量（MEDIA_TRACK_API_KEY），页面无法撤销；请改部署配置。",
      });
      expect(state.store.calls).toEqual([]);
      delete process.env.MEDIA_TRACK_API_KEY;
    });

    it("演示站 → 403 且不清库", async () => {
      state.demo = true;
      state.store.value = "sk-db-1234";
      const res = await DELETE(req("DELETE", sessionHeaders()));
      expect(res.status).toBe(403);
      expect(state.store.value).toBe("sk-db-1234");
    });
  });
});
