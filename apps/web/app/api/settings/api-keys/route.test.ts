import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET as getCatalog } from "./catalog/route";
import { GET as listKeys, POST as createKey } from "./route";
import { GET as getKey, DELETE as deleteKey, PATCH as updateKey } from "./[id]/route";
import { POST as revokeKey } from "./[id]/revoke/route";
import {
  setApiKeyV2StoreForTest,
  resetRuntimeContainerForTests,
} from "../../../../composition/runtime-container";
import { ApiKeyV2Store } from "@media-track/workflow";

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return { ...actual, connection: vi.fn().mockResolvedValue(undefined) };
});

const state = {
  demo: false,
  owner: true,
  user: "acct_admin",
};

vi.mock("../../../../features/settings-system/core/demo-mode", () => ({
  isDemoMode: () => state.demo,
}));

vi.mock("../../../../lib/settings-attention-server", () => ({
  resolveCurrentIsOwner: async () => state.owner,
}));

vi.mock("../../../../lib/auth-chain", () => ({
  requireApiAccount: async () => state.user,
  // 设置域路由现在按权限点（system:settings）开门；测试里账号是站长语义。
  requirePermission: async (_req: unknown, _perm: string) => ({
    accountId: state.user,
    isMaster: true,
    roleId: "role_owner",
    permissions: new Set(["*"]),
  }),
}));

describe("API Keys V2 Management API Routes", () => {
  let inMemoryStore: Record<string, string>;
  let mockRepo: any;
  let keyStore: ApiKeyV2Store;

  beforeEach(() => {
    resetRuntimeContainerForTests();
    inMemoryStore = {};
    mockRepo = {
      getSetting: async (k: string) => inMemoryStore[k] || null,
      setSetting: async (k: string, v: string) => {
        inMemoryStore[k] = v;
      },
    };
    keyStore = new ApiKeyV2Store(mockRepo);
    setApiKeyV2StoreForTest(keyStore);
    state.demo = false;
    state.owner = true;
    state.user = "acct_admin";
  });

  afterEach(() => {
    resetRuntimeContainerForTests();
  });

  it("fetches permission catalog", async () => {
    const res = await getCatalog(new NextRequest("http://localhost:3000/api/settings/api-keys/catalog"));
    expect(res.status).toBe(200);
    const catalog = await res.json();
    expect(Array.isArray(catalog)).toBe(true);
    expect(catalog.length).toBeGreaterThan(0);
    expect(catalog.find((c: any) => c.id === "media")).toBeDefined();
  });

  it("lists empty keys initially", async () => {
    const res = await listKeys(new NextRequest("http://localhost:3000/api/settings/api-keys"));
    expect(res.status).toBe(200);
    const list = await res.json();
    expect(list).toEqual([]);
  });

  it("validates missing name when creating key", async () => {
    const res = await createKey(
      new NextRequest("http://localhost:3000/api/settings/api-keys", {
        method: "POST",
        body: JSON.stringify({ name: "   " }),
      })
    );
    expect(res.status).toBe(400);
  });

  it("creates, retrieves, revokes and deletes an API key", async () => {
    // 1. Create key
    const createRes = await createKey(
      new NextRequest("http://localhost:3000/api/settings/api-keys", {
        method: "POST",
        body: JSON.stringify({
          name: "HomeAssistant Key",
          permissions: ["media:search", "media:detail"],
        }),
      })
    );
    expect(createRes.status).toBe(201);
    const createData = await createRes.json();
    expect(createData.plainTextKey.startsWith("msk_live_")).toBe(true);
    expect(createData.entity.name).toBe("HomeAssistant Key");
    expect(createData.entity.permissions).toEqual(["media:search", "media:detail"]);
    const keyId = createData.entity.id;

    // 2. GET key
    const getRes = await getKey(
      new NextRequest(`http://localhost:3000/api/settings/api-keys/${keyId}`),
      { params: Promise.resolve({ id: keyId }) }
    );
    expect(getRes.status).toBe(200);
    const retrieved = await getRes.json();
    expect(retrieved.id).toBe(keyId);
    expect(retrieved.keyHash).toBeUndefined(); // Sensitive hash stripped

    // 3. Revoke key
    const revokeRes = await revokeKey(
      new NextRequest(`http://localhost:3000/api/settings/api-keys/${keyId}/revoke`, {
        method: "POST",
      }),
      { params: Promise.resolve({ id: keyId }) }
    );
    expect(revokeRes.status).toBe(200);
    const revokedData = await revokeRes.json();
    expect(revokedData.revoked).toBe(true);

    // 4. Delete key
    const deleteRes = await deleteKey(
      new NextRequest(`http://localhost:3000/api/settings/api-keys/${keyId}`, {
        method: "DELETE",
      }),
      { params: Promise.resolve({ id: keyId }) }
    );
    expect(deleteRes.status).toBe(200);
    expect((await keyStore.listKeys()).length).toBe(0);
  });

  it("rejects non-owner member creating a key with permissions outside their role", async () => {
    state.owner = false;
    state.user = "acct_guest";

    const res = await createKey(
      new NextRequest("http://localhost:3000/api/settings/api-keys", {
        method: "POST",
        body: JSON.stringify({
          name: "Escalated Key",
          permissions: ["media:search", "storage:delete"],
        }),
      })
    );

    expect(res.status).toBe(403);
    const data = await res.json();
    expect(data.error).toContain("权限越界");
  });

  it("validates channel protocol scopes allowApi and allowMcp", async () => {
    // 1. Rejects when both allowApi and allowMcp are false
    const resReject = await createKey(
      new NextRequest("http://localhost:3000/api/settings/api-keys", {
        method: "POST",
        body: JSON.stringify({
          name: "Invalid Key",
          allowApi: false,
          allowMcp: false,
        }),
      })
    );
    expect(resReject.status).toBe(400);
    const err = await resReject.json();
    expect(err.error).toContain("必须至少启用 REST API 或 MCP 中的一个访问通道");

    // 2. Accepts dedicated MCP-only key
    const resMcpOnly = await createKey(
      new NextRequest("http://localhost:3000/api/settings/api-keys", {
        method: "POST",
        body: JSON.stringify({
          name: "Cursor Agent Key",
          allowApi: false,
          allowMcp: true,
        }),
      })
    );
    expect(resMcpOnly.status).toBe(201);
    const mcpData = await resMcpOnly.json();
    expect(mcpData.entity.allowApi).toBe(false);
    expect(mcpData.entity.allowMcp).toBe(true);

    // 3. Accepts dedicated REST API-only key
    const resApiOnly = await createKey(
      new NextRequest("http://localhost:3000/api/settings/api-keys", {
        method: "POST",
        body: JSON.stringify({
          name: "Webhook REST Key",
          allowApi: true,
          allowMcp: false,
        }),
      })
    );
    expect(resApiOnly.status).toBe(201);
    const apiData = await resApiOnly.json();
    expect(apiData.entity.allowApi).toBe(true);
    expect(apiData.entity.allowMcp).toBe(false);
  });

  it("updates existing API key in-place via PATCH", async () => {
    // 1. Create initial key
    const createRes = await createKey(
      new NextRequest("http://localhost:3000/api/settings/api-keys", {
        method: "POST",
        body: JSON.stringify({
          name: "Initial Key",
          permissions: ["media:search"],
        }),
      })
    );
    expect(createRes.status).toBe(201);
    const keyData = await createRes.json();
    const keyId = keyData.entity.id;

    // 2. PATCH key
    const patchRes = await updateKey(
      new NextRequest(`http://localhost:3000/api/settings/api-keys/${keyId}`, {
        method: "PATCH",
        body: JSON.stringify({
          name: "Updated Key",
          permissions: ["media:search", "media:detail", "strm:read"],
          allowMcp: false,
        }),
      }),
      { params: Promise.resolve({ id: keyId }) }
    );
    expect(patchRes.status).toBe(200);
    const patchData = await patchRes.json();
    expect(patchData.ok).toBe(true);
    expect(patchData.entity.name).toBe("Updated Key");
    expect(patchData.entity.permissions).toEqual(["media:search", "media:detail", "strm:read"]);
    expect(patchData.entity.allowMcp).toBe(false);
    expect(patchData.entity.version).toBe(2);
    expect(patchData.entity.keyHash).toBeUndefined(); // no sensitive hash returned
  });

  it("rejects non-owner PATCHing another user's key", async () => {
    // Create key owned by acct_other
    const created = await keyStore.createKey({
      name: "Other User Key",
      permissions: ["media:search"],
      userId: "acct_other",
    });

    state.owner = false;
    state.user = "acct_hacker";

    const patchRes = await updateKey(
      new NextRequest(`http://localhost:3000/api/settings/api-keys/${created.entity.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          name: "Hacked Key",
        }),
      }),
      { params: Promise.resolve({ id: created.entity.id }) }
    );

    expect(patchRes.status).toBe(403);
    const data = await patchRes.json();
    expect(data.error).toContain("无权修改其他用户的 API Key");
  });
});
