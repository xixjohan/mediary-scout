#!/usr/bin/env node
// @ts-check
/**
 * 巡影 (Mediary Scout) 逻辑 / 性能 / 可靠性自动化体检脚本
 *
 * 定位：补齐现有 tools/gates/（偏重历史 bug 单点回归与样式/结构规范）的盲区，
 * 系统扫描全仓库的「静默吞错、超时失控、串行 I/O、无界缓存、脆弱并发、
 * React 竞态、预取风暴、失效门禁路径、热点大文件」以及可选的线上只读探测。
 *
 * 用法：
 *   node scripts/audit-logic-perf.mjs
 *   node scripts/audit-logic-perf.mjs --limit 15
 *   node scripts/audit-logic-perf.mjs --json
 *   node scripts/audit-logic-perf.mjs --live
 *   node scripts/audit-logic-perf.mjs --live --base-url http://10.126.1.70:3000
 *   node scripts/audit-logic-perf.mjs --strict   # high 问题 > 0 时返回退出码 1
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const ROOT = process.cwd();
const SCAN_ROOTS = [
  "apps/web",
  "apps/host-worker/src",
  "packages/workflow/src",
  "packages/shared/src",
  "packages/contracts/src",
];

const IGNORE_RE =
  /[\\/](node_modules|\.next|dist|coverage|\.git|\.commandcode|\.playwright-mcp)[\\/]|\.test\.tsx?$|\.spec\.tsx?$|\.d\.ts$/;

const EXTERNAL_IO_CALL_RE =
  /\b(fetch|listTree|listChildDirectories|listFiles|renameFile|moveFiles|deleteFile|getMovieDetails|getTvDetails|getDoubanRating|getDoubanRatings|searchMedia|downloadFile|resolvePlayUrl|getShareInfo|discoverMovies|discoverTv|probeFile|statEntry|createDirectory|ensureDirectory)\s*\(/;

const FALLIBLE_PROMISE_RE =
  /\b(fetch|discover\w*|search\w*|getDouban\w*|listTree|listChildDirectories|getMovieDetails|getTvDetails|resolvePlayUrl|getShareInfo|probe\w*)\s*\(/;

const HEAVY_ROUTE_RE =
  /href\s*=\s*(?:\{`[^`]*`|\{["'](?:\/storage|\/library|\/settings|\/activity|\/title|\/watch)|["'](?:\/storage|\/library|\/settings|\/activity|\/title|\/watch))/;

const SEVERITY_ORDER = { high: 0, medium: 1, low: 2, info: 3 };

function parseArgs(argv) {
  const args = {
    json: false,
    live: false,
    strict: false,
    limit: 10,
    baseUrl: process.env.AUDIT_BASE_URL || "http://10.126.1.70:3000",
    envFile: "env/.envprod",
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--json") args.json = true;
    else if (token === "--live") args.live = true;
    else if (token === "--strict") args.strict = true;
    else if (token === "--limit" && argv[i + 1]) {
      args.limit = Math.max(1, Number.parseInt(argv[++i], 10) || 10);
    } else if (token === "--base-url" && argv[i + 1]) {
      args.baseUrl = argv[++i].replace(/\/+$/, "");
    } else if (token === "--env-file" && argv[i + 1]) {
      args.envFile = argv[++i];
    }
  }
  return args;
}

function collectFiles(relDir, exts = [".ts", ".tsx"], out = []) {
  const absDir = path.join(ROOT, relDir);
  if (!fs.existsSync(absDir)) return out;
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    const full = path.join(absDir, entry.name);
    if (IGNORE_RE.test(full)) continue;
    if (entry.isDirectory()) {
      collectFiles(path.relative(ROOT, full), exts, out);
    } else if (entry.isFile() && exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

function toRel(absPath) {
  return path.relative(ROOT, absPath).replace(/\\/g, "/");
}

function findMatchingBrace(text, openBraceIndex) {
  let depth = 0;
  let inStr = null;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = openBraceIndex; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inStr) {
      if (ch === "\\") {
        i++;
      } else if (ch === inStr) {
        inStr = null;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inStr = ch;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findMatchingParen(text, openParenIndex) {
  let depth = 0;
  let inStr = null;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = openParenIndex; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inStr) {
      if (ch === "\\") i++;
      else if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inStr = ch;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function snippetAt(lines, lineNo) {
  return (lines[lineNo - 1] || "").trim().slice(0, 120);
}

function isCommentLine(line) {
  const t = line.trim();
  return t.startsWith("//") || t.startsWith("/*") || t.startsWith("*");
}

function isInsideComment(src, index) {
  let inStr = null;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < index && i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inStr) {
      if (ch === "\\") i++;
      else if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inStr = ch;
    }
  }
  return inLineComment || inBlockComment;
}

function isUseClientFile(src) {
  return /^\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*["']use client["']/.test(src);
}

function pushFinding(findings, rule, severity, file, line, message, snippet = "") {
  findings.push({ rule, severity, file, line, message, snippet });
}

// ---------------------------------------------------------------------------
// 1. 失效门禁路径（tools/gates/*.mjs 静默空跑）
// ---------------------------------------------------------------------------
function checkGateStalePaths(findings) {
  const gatesDir = path.join(ROOT, "tools/gates");
  if (!fs.existsSync(gatesDir)) return;
  for (const name of fs.readdirSync(gatesDir)) {
    if (!name.endsWith(".mjs") || name.endsWith(".test.mjs")) continue;
    const abs = path.join(gatesDir, name);
    const rel = toRel(abs);
    const src = fs.readFileSync(abs, "utf8");
    const lines = src.split(/\r?\n/);

    // Check join(root, "apps", "web", "components") + includes("qr") style dead checks
    const dirPattern = /join\(\s*root\s*,\s*([^)]+)\)/g;
    let m;
    while ((m = dirPattern.exec(src)) !== null) {
      const parts = [...m[1].matchAll(/["']([^"']+)["']/g)].map((p) => p[1]);
      if (parts.length === 0) continue;
      if (parts.some((p) => p.includes("*") || p.includes("$"))) continue;
      const target = path.join(ROOT, ...parts);
      const lineNo = lineNumberAt(src, m.index);
      if (!fs.existsSync(target)) {
        pushFinding(
          findings,
          "gate-stale-paths",
          "high",
          rel,
          lineNo,
          `门禁引用了不存在的路径: ${parts.join("/")}`,
          snippetAt(lines, lineNo),
        );
        continue;
      }
      if (parts.join("/") === "apps/web/components" && name === "check-http-timeout.mjs") {
        if (src.includes('"features", "storage-drives", "components"')) continue;
        const entries = fs.readdirSync(target);
        const qrMatches = entries.filter((e) => e.includes("qr") && e.endsWith(".tsx"));
        if (qrMatches.length === 0) {
          pushFinding(
            findings,
            "gate-stale-paths",
            "high",
            rel,
            lineNo,
            "apps/web/components 下匹配 *qr*.tsx 为 0 个文件（QR 组件已迁至 apps/web/features/storage-drives/components/），门禁静默空跑",
            snippetAt(lines, lineNo),
          );
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 2. optionalDependencies 运行期引用审计
// ---------------------------------------------------------------------------
function checkOptionalDeps(findings, files) {
  const pkgPaths = [
    "package.json",
    "apps/web/package.json",
    "apps/host-worker/package.json",
    "packages/workflow/package.json",
    "packages/shared/package.json",
    "packages/contracts/package.json",
  ];
  const optionalPkgs = new Map();
  for (const pkgRel of pkgPaths) {
    const abs = path.join(ROOT, pkgRel);
    if (!fs.existsSync(abs)) continue;
    const pkg = JSON.parse(fs.readFileSync(abs, "utf8"));
    for (const dep of Object.keys(pkg.optionalDependencies || {})) {
      optionalPkgs.set(dep, pkgRel);
    }
  }
  if (optionalPkgs.size === 0) return;

  for (const abs of files) {
    const rel = toRel(abs);
    const src = fs.readFileSync(abs, "utf8");
    const lines = src.split(/\r?\n/);
    for (const [dep, pkgRel] of optionalPkgs) {
      const escaped = dep.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const staticImportRe = new RegExp(`^[ \\t]*import[ \\t]+(?!type\\b)[^\\n;]*\\bfrom[ \\t]+['"]${escaped}['"]|^[ \\t]*import[ \\t]+['"]${escaped}['"]`, "gm");
      let m;
      while ((m = staticImportRe.exec(src)) !== null) {
        const lineNo = lineNumberAt(src, m.index);
        pushFinding(
          findings,
          "optional-dep-static-import",
          "high",
          rel,
          lineNo,
          `静态 import 了 optionalDependencies 依赖 "${dep}"（声明于 ${pkgRel}），安装失败时将直接崩溃`,
          snippetAt(lines, lineNo),
        );
      }
    }
  }
  // 额外提示：核心数据库驱动放在 optionalDependencies 会导致 npm ci 静默跳过
  for (const [dep, pkgRel] of optionalPkgs) {
    if (dep === "better-sqlite3") {
      pushFinding(
        findings,
        "optional-dep-static-import",
        "high",
        pkgRel,
        1,
        `核心运行时依赖 "better-sqlite3" 位于 optionalDependencies，Docker/CI 镜像构建时若预编译包下载失败会被 npm ci 静默跳过`,
        `"optionalDependencies": { "${dep}": ... }`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// 3. 静默吞错 (catch {} / catch { return []; })
// ---------------------------------------------------------------------------
function checkSilentCatches(findings, rel, src, lines) {
  const isCriticalArea =
    rel.startsWith("packages/workflow/src/") ||
    rel.startsWith("apps/web/features/") ||
    rel.startsWith("apps/web/app/api/") ||
    rel.startsWith("apps/web/app/actions/") ||
    rel.startsWith("apps/web/lib/");
  if (!isCriticalArea) return;

  const catchRe = /\bcatch\s*(?:\([^)]*\))?\s*\{/g;
  let m;
  while ((m = catchRe.exec(src)) !== null) {
    if (isInsideComment(src, m.index)) continue;
    const openIdx = src.indexOf("{", m.index);
    const closeIdx = findMatchingBrace(src, openIdx);
    if (closeIdx === -1) continue;
    const body = src.slice(openIdx + 1, closeIdx);
    const trimmed = body.trim();
    const lineNo = lineNumberAt(src, m.index);

    if (trimmed === "") {
      pushFinding(
        findings,
        "silent-catch-swallow",
        "medium",
        rel,
        lineNo,
        "空 catch {} 块（无日志、无注释说明忽略原因）",
        snippetAt(lines, lineNo),
      );
      continue;
    }

    const strippedComments = body
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/[^\n]*/g, "")
      .trim();
    const isSilentFallbackReturn =
      /^return\s+(?:\[\s*\]|\{\s*\}|null|undefined|false|0|""|'')\s*;?$/.test(strippedComments);
    const hasReasonComment = /\/\/|\/\*/.test(body);
    if (isSilentFallbackReturn && !hasReasonComment) {
      const severity =
        rel.includes("provider") ||
        rel.includes("service") ||
        rel.includes("executor") ||
        rel.includes("worker") ||
        rel.includes("api/") ||
        rel.includes("actions/")
          ? "high"
          : "medium";
      pushFinding(
        findings,
        "silent-catch-swallow",
        severity,
        rel,
        lineNo,
        `静默吞错并返回默认值 (${strippedComments.replace(/\s+/g, " ")})，上层无法区分「空结果」与「异常失败」`,
        snippetAt(lines, lineNo),
      );
    }
  }
}

// ---------------------------------------------------------------------------
// 4. 外部 fetch 缺少超时信号（覆盖 check-http-timeout.mjs 未扫描的 apps/web）
// ---------------------------------------------------------------------------
function checkFetchTimeouts(findings, rel, src, lines) {
  const isWorkflow = rel.startsWith("packages/workflow/src/");
  const isUiClientComponent = rel.startsWith("apps/web/") && isUseClientFile(src);

  const fetchRe = /\bfetch\s*\(/g;
  let m;
  while ((m = fetchRe.exec(src)) !== null) {
    if (isInsideComment(src, m.index)) continue;
    const lineNo = lineNumberAt(src, m.index);
    const rawLine = lines[lineNo - 1] || "";
    if (isCommentLine(rawLine)) continue;
    if (
      /\btypeof\s+fetch\b|function\s+fetch\b|const\s+fetch\s*=|:\s*typeof\s+fetch|createErrorEnvelopeNormalizingFetch/.test(
        rawLine,
      )
    ) {
      continue;
    }
    // Skip wrapper functions that explicitly accept signal/timeout or wrap globalThis.fetch
    if (/baseFetch|options\.fetch/.test(rawLine)) continue;
    // Skip relative same-origin browser calls unless it's QR confirm or poll
    const openParen = src.indexOf("(", m.index);
    const closeParen = findMatchingParen(src, openParen);
    const callText = closeParen > openParen ? src.slice(m.index, Math.min(closeParen + 1, m.index + 600)) : rawLine;
    const nearContext = lines.slice(Math.max(0, lineNo - 16), Math.min(lines.length, lineNo + 8)).join("\n");

    const hasSignalInCall = /\bsignal\b|\bAbortSignal\b|\bfetchWithTimeout\b/.test(callText);
    const hasSignalNearby = /\bsignal\b|\bAbortSignal\b|\bAbortController\b|\btimeoutMs\b|\bfetchWithTimeout\b/.test(
      nearContext,
    );

    if (hasSignalInCall) continue;

    // For apps/web server routes/services/actions & workflow/shared/host-worker: strict
    if (isWorkflow || !isUiClientComponent) {
      if (!hasSignalNearby) {
        pushFinding(
          findings,
          "fetch-no-timeout",
          "high",
          rel,
          lineNo,
          "服务端/核心 fetch() 调用缺少 AbortSignal 超时控制，上游卡顿会永久挂起请求或 Worker",
          snippetAt(lines, lineNo),
        );
      }
    } else if (rel.includes("qr-connect") || rel.includes("confirm")) {
      if (!hasSignalNearby) {
        pushFinding(
          findings,
          "fetch-no-timeout",
          "high",
          rel,
          lineNo,
          "扫码/确认组件内 fetch() 缺少 AbortController/signal 超时保护，可能永久卡在等待中",
          snippetAt(lines, lineNo),
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 5. 循环内串行 await 外部 I/O
// ---------------------------------------------------------------------------
function checkSerialAwaitIo(findings, rel, src, lines) {
  const loopRe = /\b(?:for\s*\([^)]*\)|while\s*\([^)]*\))\s*\{/g;
  let m;
  while ((m = loopRe.exec(src)) !== null) {
    const openIdx = src.indexOf("{", m.index);
    const closeIdx = findMatchingBrace(src, openIdx);
    if (closeIdx === -1) continue;
    const body = src.slice(openIdx + 1, closeIdx);
    if (!/\bawait\b/.test(body)) continue;
    const ioMatch = body.match(new RegExp(`\\bawait\\s+[^;\\n]{0,80}?(${EXTERNAL_IO_CALL_RE.source})`));
    if (!ioMatch) continue;
    // Skip if loop explicitly uses batch/concurrency chunking
    if (/Promise\.all|Promise\.allSettled|mapWithConcurrency/.test(src.slice(m.index, closeIdx))) {
      // Only skip if the matched await line itself is a Promise.all
      if (/await\s+Promise\.(?:all|allSettled)/.test(ioMatch[0])) continue;
    }
    const lineNo = lineNumberAt(src, openIdx + 1 + (ioMatch.index || 0));
    // Skip explicit worker-pool loops (e.g. Array.from({ length: N }, async () => { while (...) await ... }))
    const surrounding = src.slice(Math.max(0, m.index - 180), m.index);
    if (/Array\.from\(\s*\{\s*length:/.test(surrounding) && /nextIndex\+\+/.test(body)) continue;
    const isHotPath =
      rel.includes("maintenance") ||
      rel.includes("executor") ||
      rel.includes("organizer") ||
      rel.includes("worker") ||
      rel.includes("service") ||
      rel.includes("provider") ||
      rel.includes("scanner");
    pushFinding(
      findings,
      "serial-await-io",
      isHotPath ? "high" : "medium",
      rel,
      lineNo,
      `循环内串行 await 外部 I/O (${ioMatch[1].trim()})，条目数增长时耗时线性放大`,
      snippetAt(lines, lineNo),
    );
  }
}

// ---------------------------------------------------------------------------
// 6. 模块级无界 Map/Set 缓存
// ---------------------------------------------------------------------------
function checkUnboundedCaches(findings, rel, src, lines) {
  if (!rel.startsWith("apps/web/") && !rel.startsWith("packages/workflow/src/")) return;
  const declRe = /^(?:export\s+)?const\s+(\w+)\s*(?::[^=]+)?=\s*new\s+(Map|Set)\s*(?:<[^>]*>)?\s*\(\s*\)/gm;
  let m;
  while ((m = declRe.exec(src)) !== null) {
    const varName = m[1];
    const kind = m[2];
    // Only flag empty module-level caches/stores (ignore static allowlists with literals)
    if (!/(cache|memo|inflight|pending|limiter|throttle|session|state|history|map|store|tracker|backoff|cooldown|failures?|rating|result)/i.test(varName)) {
      continue;
    }
    const lineNo = lineNumberAt(src, m.index);
    const context = lines.slice(Math.max(0, lineNo - 5), Math.min(lines.length, lineNo + 3)).join("\n");
    if (/BoundedTtlMap|maxSize|MAX_|prune|evict/i.test(context)) continue;
    pushFinding(
      findings,
      "unbounded-cache-map",
      "medium",
      rel,
      lineNo,
      `模块级无界 new ${kind}() (${varName})，长驻进程持续运行存在内存增长风险（可复用 BoundedTtlMap）`,
      snippetAt(lines, lineNo),
    );
  }
}

// ---------------------------------------------------------------------------
// 7. Promise.all 包裹多路外部 I/O（单点失败全灭）
// ---------------------------------------------------------------------------
function checkPromiseAllFallibleIo(findings, rel, src, lines) {
  if (!rel.startsWith("apps/web/") && !rel.startsWith("packages/workflow/src/")) return;
  const re = /\bPromise\.all\s*\(/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    if (isInsideComment(src, m.index)) continue;
    const openIdx = src.indexOf("(", m.index);
    const closeIdx = findMatchingParen(src, openIdx);
    if (closeIdx === -1) continue;
    const body = src.slice(openIdx + 1, closeIdx);
    if (!FALLIBLE_PROMISE_RE.test(body)) continue;
    if (/\.catch\s*\(/.test(body) || /\btry\s*\{[\s\S]*?\bcatch\b/.test(body)) continue;
    const lineNo = lineNumberAt(src, m.index);
    // Filter out simple local DB/read calls if not remote
    const hit = body.match(FALLIBLE_PROMISE_RE)?.[1] || "IO";
    pushFinding(
      findings,
      "promise-all-fallible-io",
      "medium",
      rel,
      lineNo,
      `Promise.all() 内包含易失败外部调用 (${hit}) 且未见局部 .catch()，任一失败会导致整批丢弃（评估改用 Promise.allSettled）`,
      snippetAt(lines, lineNo),
    );
  }
}

// ---------------------------------------------------------------------------
// 8. React useEffect 内 fetch 缺少 AbortController / cleanup
// ---------------------------------------------------------------------------
function checkUseEffectFetch(findings, rel, src, lines) {
  if (!rel.startsWith("apps/web/")) return;
  const re = /\buseEffect\s*\(/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    if (isInsideComment(src, m.index)) continue;
    const openIdx = src.indexOf("(", m.index);
    const closeIdx = findMatchingParen(src, openIdx);
    if (closeIdx === -1) continue;
    const body = src.slice(openIdx + 1, closeIdx);
    if (!/\bfetch\s*\(/.test(body)) continue;
    const hasAbort = /\bAbortController\b|\bsignal\b|\bcancelled\b|\bcanceled\b|\bactive\b|\bignore\b|\bdisposed\b|\bmounted\b/.test(body);
    if (!hasAbort) {
      const lineNo = lineNumberAt(src, m.index);
      pushFinding(
        findings,
        "use-effect-fetch-no-abort",
        "medium",
        rel,
        lineNo,
        "useEffect 内调用 fetch() 缺少 AbortController 或 cancelled 清理标志，组件切换/快速筛选时存在旧响应覆盖新状态竞态",
        snippetAt(lines, lineNo),
      );
    }
  }
}

// ---------------------------------------------------------------------------
// 9. Next.js <Link> 重路由缺失 prefetch={false}
// ---------------------------------------------------------------------------
function checkLinkPrefetch(findings, rel, src, lines) {
  if (!rel.startsWith("apps/web/") || !rel.endsWith(".tsx")) return;
  const re = /<Link\b/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const gt = src.indexOf(">", m.index);
    if (gt === -1 || gt - m.index > 500) continue;
    const tag = src.slice(m.index, gt + 1);
    if (/prefetch\s*=\s*\{?\s*false/.test(tag)) continue;
    if (!HEAVY_ROUTE_RE.test(tag)) continue;
    const lineNo = lineNumberAt(src, m.index);
    pushFinding(
      findings,
      "link-missing-prefetch-false",
      "low",
      rel,
      lineNo,
      "指向重型/动态路由的 <Link> 未显式设置 prefetch={false}，视口内可能触发批量 _rsc 预取风暴",
      snippetAt(lines, lineNo),
    );
  }
}

// ---------------------------------------------------------------------------
// 10. 超时倒挂风险 (*_TIMEOUT_MS < 4500ms)
// ---------------------------------------------------------------------------
function checkTimeoutInversion(findings, rel, src, lines) {
  const re = /\b([A-Z0-9_]*TIMEOUT[A-Z0-9_]*MS)\s*=\s*([0-9_]+)/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const name = m[1];
    const value = Number.parseInt(m[2].replace(/_/g, ""), 10);
    if (!Number.isFinite(value) || value <= 0) continue;
    const isExternalContext = /tmdb|proxy|discover|trending|search|catalog|provider|pansou/i.test(
      rel + " " + name,
    ) && !/douban/i.test(rel + " " + name);
    if (isExternalContext && value < 4500 && !/POLL|INTERVAL|IDLE|DEBOUNCE/i.test(name)) {
      const lineNo = lineNumberAt(src, m.index);
      pushFinding(
        findings,
        "timeout-inversion-risk",
        "medium",
        rel,
        lineNo,
        `${name} = ${value}ms 低于 TMDB 直连超时基准 (4500ms)，外层可能抢先超时打断底层请求`,
        snippetAt(lines, lineNo),
      );
    }
  }
}

// ---------------------------------------------------------------------------
// 11. 裸 permissions.has("...") 漏判通配符 "*" / isOwner
// ---------------------------------------------------------------------------
function checkRawPermissionHas(findings, rel, src, lines) {
  if (!rel.startsWith("apps/web/") && !rel.startsWith("packages/workflow/src/")) return;
  const re = /\.permissions\.has\(\s*["'](?!\*["'])[^"']+["']\s*\)/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    if (isInsideComment(src, m.index)) continue;
    const lineNo = lineNumberAt(src, m.index);
    const context = lines.slice(Math.max(0, lineNo - 6), Math.min(lines.length, lineNo + 3)).join("\n");
    if (/\.has\(\s*["']\*["']\s*\)|\bisOwner\b|\bisMaster\b|\bhasPermission\b/.test(context)) continue;
    pushFinding(
      findings,
      "raw-permission-check",
      "high",
      rel,
      lineNo,
      "直接调用 permissions.has(...) 未兼容通配符 '*' / isOwner，站长/管理员可能被误拒（应复用 hasPermission）",
      snippetAt(lines, lineNo),
    );
  }
}

// ---------------------------------------------------------------------------
// 12. 热点大文件与类型/抑制逃生舱统计
// ---------------------------------------------------------------------------
function computeHotspots(files) {
  const largeFiles = [];
  let eslintDisableCount = 0;
  let tsIgnoreCount = 0;
  let anyCount = 0;
  let over600Count = 0;

  for (const abs of files) {
    const rel = toRel(abs);
    const src = fs.readFileSync(abs, "utf8");
    const nonBlank = src.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
    if (nonBlank > 600) over600Count++;
    largeFiles.push({ file: rel, nonBlankLines: nonBlank, sizeKb: Math.round((fs.statSync(abs).size / 1024) * 10) / 10 });
    eslintDisableCount += (src.match(/eslint-disable/g) || []).length;
    tsIgnoreCount += (src.match(/@ts-(?:ignore|expect-error|nocheck)\b/g) || []).length;
    anyCount += (src.match(/\bas\s+any\b|:\s*any\b/g) || []).length;
  }

  largeFiles.sort((a, b) => b.nonBlankLines - a.nonBlankLines);
  return {
    totalFiles: files.length,
    over600Count,
    eslintDisableCount,
    tsIgnoreCount,
    anyCount,
    topFiles: largeFiles.slice(0, 10),
  };
}

// ---------------------------------------------------------------------------
// 12. 可选：线上只读实机探测 (--live)
// ---------------------------------------------------------------------------
function loadEnvFileSilent(relPath) {
  const abs = path.join(ROOT, relPath);
  const out = {};
  if (!fs.existsSync(abs)) return out;
  for (const raw of fs.readFileSync(abs, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

async function fetchTimed(url, init = {}, timeoutMs = 15000) {
  const start = performance.now();
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  const elapsedMs = Math.round(performance.now() - start);
  return { res, text, elapsedMs };
}

async function runLiveProbe(baseUrl, envFile, findings) {
  const results = [];
  try {
    const health = await fetchTimed(`${baseUrl}/api/health`, {}, 8000);
    results.push({ route: "/api/health", status: health.res.status, ms: health.elapsedMs, bytes: health.text.length });
    if (health.res.status !== 200) {
      pushFinding(findings, "live-health", "high", baseUrl, 0, `/api/health 返回非 200 状态码: ${health.res.status}`);
    }
  } catch (err) {
    results.push({ route: "/api/health", status: "ERR", ms: -1, error: err instanceof Error ? err.message : String(err) });
    pushFinding(findings, "live-health", "high", baseUrl, 0, `无法连通线上 /api/health: ${err instanceof Error ? err.message : String(err)}`);
    return { reachable: false, authenticated: false, routes: results };
  }

  const env = loadEnvFileSilent(envFile);
  const username = process.env.WEB_ADMIN_USER || env.WEB_ADMIN_USER || "";
  const password = process.env.WEB_ADMIN_PASSWORD || env.WEB_ADMIN_PASSWORD || "";

  let cookieHeader = "";
  let authenticated = false;
  if (username && password) {
    try {
      const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password }),
        signal: AbortSignal.timeout(8000),
      });
      if (loginRes.ok) {
        const setCookies = typeof loginRes.headers.getSetCookie === "function"
          ? loginRes.headers.getSetCookie()
          : [loginRes.headers.get("set-cookie")].filter(Boolean);
        cookieHeader = setCookies.map((c) => c.split(";")[0]).join("; ");
        authenticated = Boolean(cookieHeader);
      }
    } catch {
      // degrade gracefully without exposing creds
    }
  }

  const routes = authenticated
    ? ["/", "/?country=jp&sort=rating", "/?country=cn", "/library", "/storage", "/storage/strm", "/activity", "/settings"]
    : ["/login"];

  const markers = [
    { re: /__next_error__|NEXT_HTTP_ERROR_FALLBACK/, label: "Next.js 错误边界" },
    { re: /暂时无法获取 TMDB 发现列表/, label: "TMDB 发现降级提示" },
    { re: /Hydration failed/, label: "SSR Hydration 错误" },
  ];

  for (const route of routes) {
    try {
      const { res, text, elapsedMs } = await fetchTimed(
        `${baseUrl}${route}`,
        { headers: cookieHeader ? { cookie: cookieHeader } : {}, redirect: "manual" },
        15000,
      );
      const hitMarkers = markers.filter((mk) => mk.re.test(text)).map((mk) => mk.label);
      results.push({ route, status: res.status, ms: elapsedMs, bytes: text.length, markers: hitMarkers });
      if (res.status >= 500) {
        pushFinding(findings, "live-route-error", "high", `${baseUrl}${route}`, 0, `路由返回 HTTP ${res.status}`);
      }
      if (elapsedMs > 5000) {
        pushFinding(findings, "live-slow-route", "high", `${baseUrl}${route}`, 0, `路由响应过慢: ${elapsedMs}ms (> 5000ms)`);
      } else if (elapsedMs > 2000) {
        pushFinding(findings, "live-slow-route", "medium", `${baseUrl}${route}`, 0, `路由响应偏慢: ${elapsedMs}ms (> 2000ms)`);
      }
      for (const mk of hitMarkers) {
        pushFinding(findings, "live-page-marker", "high", `${baseUrl}${route}`, 0, `页面包含异常标记: ${mk}`);
      }
    } catch (err) {
      results.push({ route, status: "TIMEOUT/ERR", ms: -1, error: err instanceof Error ? err.message : String(err) });
      pushFinding(findings, "live-route-error", "high", `${baseUrl}${route}`, 0, `路由探测失败/超时: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { reachable: true, authenticated, routes: results };
}

// ---------------------------------------------------------------------------
// 主流程与报告输出
// ---------------------------------------------------------------------------
async function main() {
  const args = parseArgs(process.argv.slice(2));
  const files = SCAN_ROOTS.flatMap((dir) => collectFiles(dir));
  const findings = [];

  checkGateStalePaths(findings);
  checkOptionalDeps(findings, files);

  for (const abs of files) {
    const rel = toRel(abs);
    const src = fs.readFileSync(abs, "utf8");
    const lines = src.split(/\r?\n/);

    checkSilentCatches(findings, rel, src, lines);
    checkFetchTimeouts(findings, rel, src, lines);
    checkSerialAwaitIo(findings, rel, src, lines);
    checkUnboundedCaches(findings, rel, src, lines);
    checkPromiseAllFallibleIo(findings, rel, src, lines);
    checkUseEffectFetch(findings, rel, src, lines);
    checkLinkPrefetch(findings, rel, src, lines);
    checkTimeoutInversion(findings, rel, src, lines);
    checkRawPermissionHas(findings, rel, src, lines);
  }

  const hotspots = computeHotspots(files);
  const live = args.live ? await runLiveProbe(args.baseUrl, args.envFile, findings) : null;

  findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.rule.localeCompare(b.rule) || a.file.localeCompare(b.file));

  const summary = {
    bySeverity: { high: 0, medium: 0, low: 0, info: 0 },
    byRule: {},
  };
  for (const f of findings) {
    summary.bySeverity[f.severity]++;
    summary.byRule[f.rule] = (summary.byRule[f.rule] || 0) + 1;
  }

  if (args.json) {
    console.log(JSON.stringify({ summary, hotspots, live, findings }, null, 2));
  } else {
    printReport(summary, hotspots, live, findings, args.limit);
  }

  if (args.strict && summary.bySeverity.high > 0) {
    process.exit(1);
  }
}

function printReport(summary, hotspots, live, findings, limit) {
  console.log("=== 巡影 (Mediary Scout) 逻辑 / 性能 / 可靠性自动化体检 ===\n");
  console.log(`扫描文件数: ${hotspots.totalFiles}（>600 非空行大文件: ${hotspots.over600Count}）`);
  console.log(
    `发现总数: ${findings.length}（HIGH: ${summary.bySeverity.high} | MEDIUM: ${summary.bySeverity.medium} | LOW: ${summary.bySeverity.low}）`,
  );
  console.log(
    `代码逃生舱: eslint-disable=${hotspots.eslintDisableCount} | @ts-ignore/expect-error=${hotspots.tsIgnoreCount} | any=${hotspots.anyCount}\n`,
  );

  console.log("【规则命中汇总】");
  for (const [rule, count] of Object.entries(summary.byRule).sort((a, b) => b[1] - a[1])) {
    console.log(`  - ${rule}: ${count}`);
  }

  const grouped = new Map();
  for (const f of findings) {
    if (!grouped.has(f.rule)) grouped.set(f.rule, []);
    grouped.get(f.rule).push(f);
  }

  for (const [rule, list] of grouped.entries()) {
    console.log(`\n[${list[0].severity.toUpperCase()}] ${rule}（共 ${list.length} 处，展示前 ${Math.min(limit, list.length)} 处）`);
    for (const item of list.slice(0, limit)) {
      const loc = item.line > 0 ? `${item.file}:${item.line}` : item.file;
      console.log(`  - ${loc} — ${item.message}`);
      if (item.snippet) console.log(`      ${item.snippet}`);
    }
  }

  console.log("\n【Top 10 最大非测试源文件（维护复杂度热点）】");
  for (const f of hotspots.topFiles) {
    console.log(`  - ${f.nonBlankLines.toString().padStart(4)} 行 / ${f.sizeKb.toFixed(1).padStart(5)} KB  ${f.file}`);
  }

  if (live) {
    console.log(`\n【线上只读实机探测】(reachable=${live.reachable}, authenticated=${live.authenticated})`);
    for (const r of live.routes) {
      const extra = r.markers?.length ? `  [${r.markers.join(", ")}]` : r.error ? `  (${r.error})` : "";
      console.log(`  - ${String(r.status).padEnd(4)} ${String(r.ms).padStart(5)}ms  ${r.route}${extra}`);
    }
  }
  console.log("");
}

main().catch((err) => {
  console.error("[audit-logic-perf] 异常:", err instanceof Error ? err.message : err);
  process.exit(1);
});
