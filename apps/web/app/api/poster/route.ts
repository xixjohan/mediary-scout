import { NextResponse, type NextRequest } from "next/server";
import { fetchWithTimeout } from "@media-track/workflow";
import { requirePermission } from "../../../platform/next-context/auth-chain";

const ALLOWED_POSTER_HOST = /^img\d*\.doubanio\.com$/i;
const UPSTREAM_TIMEOUT_MS = 6000;
const PLACEHOLDER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="360" viewBox="0 0 240 360"><rect width="240" height="360" fill="#1b1f27"/><text x="50%" y="50%" dominant-baseline="middle" text-anchor="middle" fill="#6b7280" font-family="sans-serif" font-size="14">暂无海报</text></svg>`;

function placeholderResponse(): NextResponse {
  return new NextResponse(PLACEHOLDER_SVG, {
    status: 200,
    headers: {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function parseAllowedPosterUrl(raw: string | null): URL | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return null;
    if (!ALLOWED_POSTER_HOST.test(parsed.hostname)) return null;
    return parsed;
  } catch {
    // 非法 URL 直接拒绝，走占位图回退
    return null;
  }
}

/**
 * 豆瓣海报防盗链代理（严格白名单，零 SSRF）：
 * 豆瓣 CDN 对无 Referer 的浏览器直连返回 HTTP 418；服务端补充 Referer 后返回原始图片，
 * 上游不可用时优雅降级为 SVG 占位图，避免页面刷红错。
 */
export async function GET(request: NextRequest) {
  const gate = await requirePermission(request, "media:search");
  if (gate instanceof Response) return gate;

  const target = parseAllowedPosterUrl(request.nextUrl.searchParams.get("url"));
  if (!target) {
    return NextResponse.json({ error: "不支持的海报地址" }, { status: 400 });
  }

  try {
    const res = await fetchWithTimeout(
      target.toString(),
      {
        headers: {
          Referer: "https://movie.douban.com/",
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
          Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        },
        cache: "force-cache",
      },
      UPSTREAM_TIMEOUT_MS,
    );
    const contentType = res.headers.get("content-type") ?? "";
    if (!res.ok || !contentType.toLowerCase().startsWith("image/")) {
      return placeholderResponse();
    }
    const buffer = await res.arrayBuffer();
    if (buffer.byteLength === 0) {
      return placeholderResponse();
    }
    return new NextResponse(buffer, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "public, max-age=604800, immutable",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return placeholderResponse();
  }
}
