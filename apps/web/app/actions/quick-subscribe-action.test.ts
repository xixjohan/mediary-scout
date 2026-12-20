import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockResolvePageAccess,
  mockAcquireLlmNotConfigured,
  mockRequestTrackingAction,
  mockRequestSelectedSeasonsAction,
} = vi.hoisted(() => ({
  mockResolvePageAccess: vi.fn(),
  mockAcquireLlmNotConfigured: vi.fn(),
  mockRequestTrackingAction: vi.fn(),
  mockRequestSelectedSeasonsAction: vi.fn(),
}));

vi.mock("../../lib/page-permission-guard", async () => {
  const actual = await vi.importActual<typeof import("../../platform/next-context/page-permission-guard")>(
    "../../platform/next-context/page-permission-guard",
  );
  return {
    ...actual,
    resolvePageAccess: mockResolvePageAccess,
  };
});

vi.mock("../../features/settings-system/core/demo-mode", () => ({
  assertNotDemo: vi.fn(),
}));

vi.mock("./acquisition-actions", () => ({
  acquireLlmNotConfigured: mockAcquireLlmNotConfigured,
  requestTrackingAction: mockRequestTrackingAction,
  requestSelectedSeasonsAction: mockRequestSelectedSeasonsAction,
}));

vi.mock("../../lib/workflow-runtime", () => ({
  getCurrentAccountId: vi.fn(async () => "acct_default"),
  getAccountScopedSettings: vi.fn(() => ({})),
  getTmdbAccesses: vi.fn(async () => []),
  getWorkflowRepository: vi.fn(() => ({
    getSubscriptionPolicy: vi.fn(async () => ({})),
  })),
}));

import { quickSubscribeAction } from "./quick-subscribe-action";

describe("quickSubscribeAction permission guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAcquireLlmNotConfigured.mockResolvedValue(null);
    mockRequestTrackingAction.mockResolvedValue({ status: "requested", message: "已加入队列" });
    mockRequestSelectedSeasonsAction.mockResolvedValue({ status: "requested", message: "已加入队列" });
  });

  it("allows owner holding wildcard '*' permission", async () => {
    mockResolvePageAccess.mockResolvedValue({
      authenticated: true,
      isOwner: true,
      permissions: new Set(["*"]),
    });

    const result = await quickSubscribeAction({ tmdbId: 155, mediaType: "movie" });
    expect(result.status).toBe("requested");
    expect(mockRequestTrackingAction).toHaveBeenCalledTimes(1);
  });

  it("allows non-owner role holding wildcard '*' permission", async () => {
    mockResolvePageAccess.mockResolvedValue({
      authenticated: true,
      isOwner: false,
      permissions: new Set(["*"]),
    });

    const result = await quickSubscribeAction({ tmdbId: 155, mediaType: "movie" });
    expect(result.status).toBe("requested");
  });

  it("allows member with explicit media:subscribe permission", async () => {
    mockResolvePageAccess.mockResolvedValue({
      authenticated: true,
      isOwner: false,
      permissions: new Set(["media:subscribe"]),
    });

    const result = await quickSubscribeAction({ tmdbId: 155, mediaType: "movie" });
    expect(result.status).toBe("requested");
  });

  it("denies member lacking media:subscribe permission", async () => {
    mockResolvePageAccess.mockResolvedValue({
      authenticated: true,
      isOwner: false,
      permissions: new Set(["media:detail"]),
    });

    const result = await quickSubscribeAction({ tmdbId: 155, mediaType: "movie" });
    expect(result.status).toBe("unsupported");
    expect(result.message).toBe("当前账号无订阅权限。");
    expect(mockRequestTrackingAction).not.toHaveBeenCalled();
  });

  it("denies unauthenticated caller with login prompt", async () => {
    mockResolvePageAccess.mockResolvedValue({
      authenticated: false,
      isOwner: false,
      permissions: new Set(),
    });

    const result = await quickSubscribeAction({ tmdbId: 155, mediaType: "movie" });
    expect(result.status).toBe("unsupported");
    expect(result.message).toBe("请先登录后再订阅。");
    expect(mockRequestTrackingAction).not.toHaveBeenCalled();
  });
});
