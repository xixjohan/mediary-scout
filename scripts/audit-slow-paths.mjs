#!/usr/bin/env node
/**
 * 巡影 (Mediary Scout) 慢路径与冗余 I/O 自动化审计脚本 (audit-slow-paths.mjs)
 *
 * 专门针对「预览慢」「整理慢」同类根因做全仓静态扫描 + 线上只读路由耗时排行：
 *   1. single-id-batch-in-loop : 循环内以单元素数组调用批量接口 (moveFiles/deleteItems/deleteFiles)
 *   2. paced-drive-io-in-loop  : 循环内串行 await 网盘高延迟 I/O (115 minDelayMs=1.2s/次)
 *   3. forced-sleep-in-loop    : 请求/检索/轮询循环内硬睡 >= 500ms
 *   4. cache-clear-nuke        : 局部写操作后直接 cache.clear() 清空全部缓存
 *   5. unmemoized-multi-scan   : 同文件内多次调用 listTree/listChildDirectories/listTrackedSeasonStates
 *   6. missing-preview-mode    : 交互式 API/Action 使用 getWorkerResourceProvider 但未区分 searchMode
 *   7. interactive-fetch-no-abort : 前端组件内手动触发 fetch 缺少 AbortController / signal
 *   8. unbounded-list-all      : API 路由直接拉全量 listTrackedSeasonStates/listNotifications 无分页
 *
 * 用法：
 *   node scripts/audit-slow-paths.mjs
 *   node scripts/audit-slow-paths.mjs --live --base-url http://127.0.0.1:3000
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const SCAN_DIRS = ["apps/web", "packages/workflow/src"];
const SKIP_DIRS = new Set(["node_modules", ".next", "dist", "coverage", "tests", "__tests__"]);
const EXT_RE = /\.(ts|tsx|mjs)$/;

const args = process.argv.slice(2);
const isLive = args.includes("--live");
const baseUrlIdx = args.indexOf("--base-url");
const baseUrl = (baseUrlIdx >= 0 && args[baseUrlIdx + 1] ? args[baseUrlIdx + 1] : "http://127.0.0.1:3000").replace(/\/+$/, "");
const isJson = args.includes("--json");

function walk(dir, out = []) {
  const full = path.join(ROOT, dir);
  if (!fs.existsSync(full)) return out;
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(rel, out);
    else if (EXT_RE.test(entry.name) && !/\.test\.|\.spec\./.test(entry.name)) out.push(rel);
  }
  return out;
}

function lineAt(src, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (src.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function snippet(lines, lineNo) {
  return (lines[lineNo - 1] ?? "").trim().slice(0, 120);
}

function findMatchingBrace(src, openIdx) {
  let depth = 0;
  let inStr = null;
  for (let i = openIdx; i < src.length; i += 1) {
    const ch = src[i];
    const prev = src[i - 1];
    if (inStr) {
      if (ch === inStr && prev !== "\\") inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      inStr = ch;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const findings = [];
function add(rule, severity, file, line, detail, code) {
  findings.push({ rule, severity, file, line, detail, code });
}

const DRIVE_IO_RE = /await\s+[\w.?!]+\.(listChildDirectories|listTree|listVideoFiles|removeDirectory|deleteFiles|deleteItems|renameFile|moveFiles|createDirectory|listFiles|organizeStagingDirectory)\s*\(/g;
const SINGLE_BATCH_RE = /\.(moveFiles|deleteFiles|deleteItems|removeDirectory)\s*\(\s*\{[^}]*fileIds\s*:\s*\[\s*[^,\]]+\s*\]/g;
const SLEEP_RE = /setTimeout\s*\([^,]+,\s*(\d[\d_]*)\s*\)|await\s+[\w.]*(?:wait|sleep)\s*\(\s*([^)]+)\)/g;
const LOOP_RE = /\b(?:for|while)\s*\([^)]*\)\s*\{/g;

function scanFile(rel) {
  const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
  const lines = src.split(/\r?\n/);

  // 1-3: Scan inside for/while loop blocks
  let lm;
  LOOP_RE.lastIndex = 0;
  while ((lm = LOOP_RE.exec(src)) !== null) {
    const openIdx = src.indexOf("{", lm.index);
    const closeIdx = findMatchingBrace(src, openIdx);
    if (closeIdx === -1) continue;
    const body = src.slice(openIdx, closeIdx + 1);
    const bodyStart = openIdx;

    // 1. single-id-batch-in-loop
    let bm;
    SINGLE_BATCH_RE.lastIndex = 0;
    while ((bm = SINGLE_BATCH_RE.exec(body)) !== null) {
      const ln = lineAt(src, bodyStart + bm.index);
      add("single-id-batch-in-loop", "high", rel, ln, `循环内以单元素数组调用批量接口 ${bm[1]}()`, snippet(lines, ln));
    }

    // 2. paced-drive-io-in-loop
    let dm;
    DRIVE_IO_RE.lastIndex = 0;
    while ((dm = DRIVE_IO_RE.exec(body)) !== null) {
      const ln = lineAt(src, bodyStart + dm.index);
      add("paced-drive-io-in-loop", "high", rel, ln, `循环内串行 await 网盘 I/O ${dm[1]}() (115 限速 1.2s/次)`, snippet(lines, ln));
    }

    // 3. forced-sleep-in-loop
    let sm;
    SLEEP_RE.lastIndex = 0;
    while ((sm = SLEEP_RE.exec(body)) !== null) {
      const rawMs = (sm[1] ?? "").replace(/_/g, "");
      const ms = rawMs ? Number(rawMs) : NaN;
      const expr = sm[2]?.trim() ?? "";
      if (ms >= 500 || /Poll|Delay|Backoff|Interval|wait/i.test(expr)) {
        const ln = lineAt(src, bodyStart + sm.index);
        add("forced-sleep-in-loop", "medium", rel, ln, `循环内存在显式等待 (${rawMs ? `${rawMs}ms` : expr})`, snippet(lines, ln));
      }
    }
  }

  // 4. cache-clear-nuke
  const clearRe = /\b\w*[Cc]ache\w*\.clear\s*\(\s*\)/g;
  let cm;
  while ((cm = clearRe.exec(src)) !== null) {
    const ln = lineAt(src, cm.index);
    add("cache-clear-nuke", "medium", rel, ln, "全量清空缓存（建议改为按 key / parentId 精准失效）", snippet(lines, ln));
  }

  // 5. unmemoized-multi-scan
  const multiChecks = [
    ["listTree", /\.listTree\s*\(/g, 2],
    ["listChildDirectories", /\.listChildDirectories\s*\(/g, 3],
    ["listTrackedSeasonStates", /\.listTrackedSeasonStates\s*\(/g, 2],
  ];
  for (const [fn, re, threshold] of multiChecks) {
    const hits = src.match(re) ?? [];
    if (hits.length >= threshold && !/memoize|cache\.get/.test(src)) {
      const idx = src.search(re);
      const ln = lineAt(src, idx);
      add("unmemoized-multi-scan", "medium", rel, ln, `同文件内 ${hits.length} 处调用 ${fn}() 且未见缓存/代理复用`, snippet(lines, ln));
    }
  }

  // 6. missing-preview-mode in interactive API / actions
  if (/apps\/web\/(app\/api|app\/actions)\//.test(rel) && /getWorkerResourceProvider\s*\(/.test(src)) {
    const idx = src.indexOf("getWorkerResourceProvider(");
    const callSlice = src.slice(idx, idx + 260);
    if (!/searchMode/.test(callSlice) && !/workflows\/run/.test(rel)) {
      const ln = lineAt(src, idx);
      add("missing-preview-mode", "high", rel, ln, "交互接口调用 getWorkerResourceProvider 未显式区分 searchMode（可能触发 4 轮慢轮询）", snippet(lines, ln));
    }
  }

  // 7. unbounded-list-all in API routes
  if (/apps\/web\/app\/api\//.test(rel)) {
    const allRe = /\.(listTrackedSeasonStates|listActiveWorkflowRuns|listWorkflowRuns)\s*\(/g;
    let am;
    while ((am = allRe.exec(src)) !== null) {
      const ln = lineAt(src, am.index);
      add("api-full-state-scan", "low", rel, ln, `API 路由读取全量 ${am[1]}()（数据规模增长时可改为按 tmdbId/id 精确 SQL 查询）`, snippet(lines, ln));
    }
  }

  // 8. interactive-fetch-no-abort in UI components
  if (/apps\/web\/features\/.*\/components\/.*\.tsx$/.test(rel) && /fetch\s*\(\s*["'`]\/api\//.test(src)) {
    if (!/AbortController/.test(src)) {
      const idx = src.search(/fetch\s*\(\s*["'`]\/api\//);
      const ln = lineAt(src, idx);
      add("ui-fetch-no-abort", "low", rel, ln, "组件发起 /api/ 请求未接入 AbortController（快速切换/关弹窗可能浪费后台槽位）", snippet(lines, ln));
    }
  }
}

const files = SCAN_DIRS.flatMap((d) => walk(d));
for (const file of files) scanFile(file);

async function probeLive() {
  const routes = [
    ["GET", "/api/health"],
    ["GET", "/api/activity"],
    ["GET", "/api/notifications/meta"],
    ["GET", "/api/settings/attention"],
    ["GET", "/api/storage/drives"],
    ["GET", "/api/strm/tasks"],
    ["GET", "/api/library"],
    ["GET", "/api/discover"],
  ];
  const envPath = path.join(ROOT, "env/.envprod");
  let cookie = "";
  if (fs.existsSync(envPath)) {
    const env = Object.fromEntries(
      fs.readFileSync(envPath, "utf8").split(/\r?\n/).filter((l) => l && !l.startsWith("#")).map((l) => {
        const i = l.indexOf("=");
        return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, "")];
      }),
    );
    if (env.WEB_ADMIN_USER && env.WEB_ADMIN_PASSWORD) {
      const lres = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: baseUrl },
        body: JSON.stringify({ username: env.WEB_ADMIN_USER, password: env.WEB_ADMIN_PASSWORD }),
        signal: AbortSignal.timeout(8000),
      });
      cookie = (lres.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
    }
  }
  const results = [];
  for (const [method, route] of routes) {
    const t0 = Date.now();
    try {
      const res = await fetch(`${baseUrl}${route}`, {
        method,
        headers: cookie ? { cookie } : {},
        signal: AbortSignal.timeout(10_000),
      });
      await res.arrayBuffer();
      results.push({ route, status: res.status, ms: Date.now() - t0 });
    } catch (e) {
      results.push({ route, status: 0, ms: Date.now() - t0, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return results.sort((a, b) => b.ms - a.ms);
}

const byRule = {};
for (const f of findings) {
  (byRule[f.rule] = byRule[f.rule] ?? []).push(f);
}

const sevOrder = { high: 0, medium: 1, low: 2 };
findings.sort((a, b) => sevOrder[a.severity] - sevOrder[b.severity]);

(async () => {
  const live = isLive ? await probeLive() : null;
  if (isJson) {
    console.log(JSON.stringify({ scannedFiles: files.length, total: findings.length, byRule: Object.fromEntries(Object.entries(byRule).map(([k, v]) => [k, v.length])), findings, live }, null, 2));
    return;
  }
  console.log("=== 巡影 · 慢路径与冗余 I/O 自动化审计 ===");
  console.log(`扫描文件数: ${files.length} | 发现总数: ${findings.length}`);
  console.log("\n【按规则汇总】");
  for (const [rule, list] of Object.entries(byRule).sort((a, b) => b[1].length - a[1].length)) {
    console.log(`  - ${rule}: ${list.length}`);
  }
  for (const [rule, list] of Object.entries(byRule).sort((a, b) => sevOrder[a[1][0].severity] - sevOrder[b[1][0].severity] || b[1].length - a[1].length)) {
    console.log(`\n[${list[0].severity.toUpperCase()}] ${rule} (${list.length})`);
    for (const f of list.slice(0, 12)) {
      console.log(`  - ${f.file}:${f.line} — ${f.detail}`);
    }
    if (list.length > 12) console.log(`  ... 其余 ${list.length - 12} 处略`);
  }
  if (live) {
    console.log(`\n【线上 API 只读耗时排行】(${baseUrl})`);
    for (const r of live) {
      console.log(`  - ${String(r.status).padStart(3)} ${String(r.ms).padStart(5)}ms  ${r.route}${r.error ? ` (${r.error})` : ""}`);
    }
  }
})();
