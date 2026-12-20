import { describe, expect, it, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("../../../platform/next-context/auth-chain", () => ({
  requirePermission: vi.fn(async () => ({ accountId: "acct_default" })),
}));

import { GET } from "./route";

describe("GET /api/poster", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("rejects non-doubanio hosts and non-https urls (SSRF guard)", async () => {
    for (const bad of [
      "http://127.0.0.1:5280/api/search",
      "http://img3.doubanio.com/a.jpg",
      "https://evil.example.com/a.jpg",
      "https://doubanio.com.evil.com/a.jpg",
      "not-a-url",
    ]) {
      const req = new NextRequest(`http://localhost/api/poster?url=${encodeURIComponent(bad)}`);
      const res = await GET(req);
      expect(res.status).toBe(400);
    }
  });

  it("proxies allowed doubanio poster with Referer header", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { "content-type": "image/webp" },
      }),
    );
    const req = new NextRequest(
      `http://localhost/api/poster?url=${encodeURIComponent("https://img3.doubanio.com/view/subject/s/public/s33529617.webp")}`,
    );
    const res = await GET(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/webp");
    const headers = fetchSpy.mock.calls[0]?.[1]?.headers as Record<string, string> | undefined;
    expect(headers?.Referer).toBe("https://movie.douban.com/");
  });

  it("falls back to SVG placeholder when upstream returns 418", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("blocked", { status: 418 }));
    const req = new NextRequest(
      `http://localhost/api/poster?url=${encodeURIComponent("https://img9.doubanio.com/view/subject/s/public/x.webp")}`,
    );
    const res = await GET(req);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("image/svg+xml");
  });
});
