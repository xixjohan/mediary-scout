#!/usr/bin/env node
// @ts-check
/**
 * 巡影 (Mediary Scout) 历史兼容代码与无用代码自动化调研脚本（只读）
 *
 * 扫描维度：
 *   1. 纯透传 re-export 垫片文件（apps/web/lib、packages/src），统计引用方数量
 *   2. 疑似孤立/未引用源文件（排除 Next.js 路由约定与包入口）
 *   3. 历史兼容 / 迁移 / 废弃 / V1-V2 共存代码热点
 *   4. 重复代码块（6 行归一化哈希指纹）
 *   5. 未引用 npm 依赖 & 仓库基线/重复锁文件/冗余工具清点
 *
 * 用法：
 *   node scripts/audit-dead-legacy.mjs
 *   node scripts/audit-dead-legacy.mjs --json
 *   node scripts/audit-dead-legacy.mjs --limit 25
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const ROOT = process.cwd();
const IGNORE_RE =
  /[\\/](node_modules|\.next|dist|coverage|\.git|\.commandcode|\.playwright-mcp|\.workbuddy-ai|\.codex-remote-attachments)[\\/]/;

const CODE_EXTS = [".ts", ".tsx", ".js", ".mjs", ".cjs"];
const SCAN_SOURCE_ROOTS = [
  "apps/web",
  "apps/host-worker/src",
  "apps/desktop/src",
  "apps/updater/src",
  "packages/workflow/src",
  "packages/shared/src",
  "packages/contracts/src",
];

const NEXT_CONVENTION_RE =
  /(?:^|\/)(?:page|layout|loading|error|global-error|not-found|template|default|route|middleware|instrumentation|opengraph-image|icon|sitemap|robots)\.tsx?$/;

const COMPAT_PATTERNS = [
  { id: "sqlite-migration", label: "SQLite 迁移/旧表兼容", re: /\bALTER TABLE\b|\bupgrade\w+Shape\b|migrateLegacy|legacyColumn|oldSchema/i },
  { id: "deprecated-marker", label: "废弃/@deprecated 标记", re: /@deprecated|\bdeprecated\b|已废弃|即将移除|拟移除/i },
  { id: "legacy-compat", label: "历史/向后兼容逻辑", re: /\blegacy\b|\bbackward[- ]?compat|兼容旧|历史兼容|向后兼容|旧版|旧格式|遗留|过渡期|暂留/i },
  { id: "shim-adapter", label: "垫片/别名转发注释", re: /\b(?:shim|re-export|alias)\b|兼容别名|转发垫片|门面转发/i },
  { id: "v1-v2-coexist", label: "V1/V2 并存标识", re: /\b(?:legacyV1|v1Fallback|fallbackToV1|dualTrack|dual-track|oldFormat)\b|双轨/i },
];

function parseArgs(argv) {
  const args = { json: false, limit: 15 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--json") args.json = true;
    else if (argv[i] === "--limit" && argv[i + 1]) {
      args.limit = Math.max(1, Number.parseInt(argv[++i], 10) || 15);
    }
  }
  return args;
}

function toRel(abs) {
  return path.relative(ROOT, abs).replace(/\\/g, "/");
}

function walkFiles(relDir, exts = CODE_EXTS, out = []) {
  const absDir = path.join(ROOT, relDir);
  if (!fs.existsSync(absDir)) return out;
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    const full = path.join(absDir, entry.name);
    if (IGNORE_RE.test(full)) continue;
    if (entry.isDirectory()) {
      walkFiles(path.relative(ROOT, full), exts, out);
    } else if (entry.isFile() && exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

function stripCommentsAndBlanks(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

function resolveImport(fromAbs, spec) {
  if (!spec.startsWith(".")) return null;
  const base = path.resolve(path.dirname(fromAbs), spec);
  const candidates = [base, base.replace(/\.js$/, "")];
  const exts = ["", ".ts", ".tsx", ".js", ".mjs", ".cjs", "/index.ts", "/index.tsx", "/index.js"];
  for (const c of candidates) {
    for (const ext of exts) {
      const p = c + ext;
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return path.normalize(p);
    }
  }
  return null;
}

function extractSpecifiers(src) {
  const specs = [];
  const re = /(?:from\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)|require\(\s*["']([^"']+)["']\s*\)|^\s*import\s+["']([^"']+)["'])/gm;
  let m;
  while ((m = re.exec(src)) !== null) {
    const spec = m[1] || m[2] || m[3] || m[4];
    if (spec) specs.push(spec);
  }
  return specs;
}

function isPureReexportShim(src) {
  const lines = stripCommentsAndBlanks(src);
  if (lines.length === 0 || lines.length > 10) return null;
  const joined = lines.join(" ");
  const allReexport = lines.every((l) =>
    /^export\s+(?:type\s+)?(?:\*|\{[^}]*\})\s+from\s+["'][^"']+["'];?$/.test(l) ||
    /^export\s+(?:type\s+)?\{/.test(l) ||
    /^\}\s+from\s+["'][^"']+["'];?$/.test(l) ||
    /^[A-Za-z0-9_$,\s]+$/.test(l),
  );
  if (!allReexport) return null;
  const m = joined.match(/from\s+["']([^"']+)["']/);
  if (!m) return null;
  return { target: m[1], statementCount: lines.length };
}

function buildImportGraph(allCodeFiles) {
  const importedBy = new Map();
  const bareImports = new Set();
  for (const abs of allCodeFiles) {
    const src = fs.readFileSync(abs, "utf8");
    const specs = extractSpecifiers(src);
    for (const spec of specs) {
      if (spec.startsWith(".")) {
        const target = resolveImport(abs, spec);
        if (target) {
          if (!importedBy.has(target)) importedBy.set(target, new Set());
          importedBy.get(target).add(toRel(abs));
        }
      } else {
        // Normalize package name (handle scoped @scope/pkg)
        const pkg = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
        bareImports.add(pkg);
      }
    }
  }
  return { importedBy, bareImports };
}

function scanShims(sourceFiles, importedBy) {
  const shims = [];
  for (const abs of sourceFiles) {
    const rel = toRel(abs);
    if (/\.test\.|\.spec\.|\.d\.ts$/.test(rel)) continue;
    if (/(?:^|\/)index\.ts$/.test(rel)) continue;
    const src = fs.readFileSync(abs, "utf8");
    const info = isPureReexportShim(src);
    if (!info) continue;
    const importers = importedBy.get(path.normalize(abs));
    const importerList = importers ? [...importers] : [];
    const prodImporters = importerList.filter((f) => !/\.test\.|\.spec\./.test(f));
    shims.push({
      file: rel,
      target: info.target,
      totalImporters: importerList.length,
      prodImporters: prodImporters.length,
      testImporters: importerList.length - prodImporters.length,
    });
  }
  shims.sort((a, b) => a.prodImporters - b.prodImporters || a.file.localeCompare(b.file));
  return shims;
}

function scanOrphans(sourceFiles, importedBy) {
  const orphans = [];
  for (const abs of sourceFiles) {
    const rel = toRel(abs);
    if (/\.test\.|\.spec\.|\.d\.ts$/.test(rel)) continue;
    if (NEXT_CONVENTION_RE.test(rel)) continue;
    if (/(?:^|\/)index\.ts$/.test(rel)) continue;
    // Skip electron/worker/script entrypoints
    if (/apps\/(?:desktop|host-worker|updater)\/src\/(?:main|preload|index|worker|cli)\.ts$/.test(rel)) continue;
    const importers = importedBy.get(path.normalize(abs));
    if (!importers || importers.size === 0) {
      const lines = fs.readFileSync(abs, "utf8").split(/\r?\n/).length;
      orphans.push({ file: rel, lines });
    }
  }
  orphans.sort((a, b) => b.lines - a.lines);
  return orphans;
}

function scanCompatHotspots(sourceFiles) {
  const byCategory = {};
  const byFile = new Map();
  for (const p of COMPAT_PATTERNS) byCategory[p.id] = { label: p.label, count: 0, files: new Set(), samples: [] };

  for (const abs of sourceFiles) {
    const rel = toRel(abs);
    if (/\.test\.|\.spec\.|\.d\.ts$/.test(rel)) continue;
    const lines = fs.readFileSync(abs, "utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const p of COMPAT_PATTERNS) {
        if (!p.re.test(line)) continue;
        const entry = byCategory[p.id];
        entry.count++;
        entry.files.add(rel);
        if (entry.samples.length < 10) {
          entry.samples.push({ file: rel, line: i + 1, text: line.trim().slice(0, 110) });
        }
        byFile.set(rel, (byFile.get(rel) || 0) + 1);
      }
    }
  }

  const categories = Object.entries(byCategory).map(([id, v]) => ({
    id,
    label: v.label,
    count: v.count,
    fileCount: v.files.size,
    samples: v.samples,
  }));
  const topFiles = [...byFile.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([file, hits]) => ({ file, hits }));
  return { categories, topFiles };
}

function scanDuplicateBlocks(sourceFiles) {
  const WINDOW = 8;
  const seen = new Map();
  for (const abs of sourceFiles) {
    const rel = toRel(abs);
    if (/\.test\.|\.spec\.|\.d\.ts$/.test(rel)) continue;
    const normLines = fs
      .readFileSync(abs, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/\s+/g, " "))
      .filter((l) => l.length > 0 && !l.startsWith("//") && !l.startsWith("*") && !l.startsWith("import ") && !l.startsWith("export "));
    for (let i = 0; i <= normLines.length - WINDOW; i++) {
      const chunk = normLines.slice(i, i + WINDOW).join("\n");
      if (chunk.length < 180) continue;
      if (!seen.has(chunk)) seen.set(chunk, new Set());
      seen.get(chunk).add(rel);
    }
  }
  const dupPairs = new Map();
  for (const files of seen.values()) {
    if (files.size < 2 || files.size > 4) continue;
    const sorted = [...files].sort();
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        const key = `${sorted[i]} <-> ${sorted[j]}`;
        dupPairs.set(key, (dupPairs.get(key) || 0) + 1);
      }
    }
  }
  return [...dupPairs.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([pair, sharedWindows]) => ({ pair, sharedWindows }));
}

function scanUnusedRootDeps(bareImports) {
  const pkgPath = path.join(ROOT, "package.json");
  if (!fs.existsSync(pkgPath)) return { deps: [], devDeps: [] };
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const scriptsText = JSON.stringify(pkg.scripts || {});
  const configText = ["eslint.config.mjs", "vitest.config.ts", "apps/web/next.config.ts", "apps/web/next.config.mjs", "tsconfig.json", ".dependency-cruiser.cjs"]
    .map((f) => (fs.existsSync(path.join(ROOT, f)) ? fs.readFileSync(path.join(ROOT, f), "utf8") : ""))
    .join("\n");
  const check = (obj = {}) =>
    Object.keys(obj).filter((name) => {
      if (name.startsWith("@types/")) return false;
      if (bareImports.has(name)) return false;
      if (scriptsText.includes(name) || configText.includes(name)) return false;
      return true;
    });
  return { deps: check(pkg.dependencies), devDeps: check(pkg.devDependencies) };
}

function scanRepoClutter() {
  const items = [];
  const checkFile = (rel, reason) => {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) return;
    const stat = fs.statSync(abs);
    items.push({ path: rel, sizeKb: Math.round((stat.size / 1024) * 10) / 10, reason });
  };
  if (fs.existsSync(path.join(ROOT, "package-lock.json")) && fs.existsSync(path.join(ROOT, "pnpm-lock.yaml"))) {
    checkFile("pnpm-lock.yaml", "与 package-lock.json 双锁文件并存，易致依赖漂移");
  }
  checkFile("eslint-suppressions.json", "ESLint 存量违规豁免基线");
  checkFile(".dependency-cruiser-known-violations.json", "依赖架构已知违规豁免");
  checkFile("tools/code-limits-baseline.json", "23 个超大文件行数棘轮基线");
  checkFile("tools/gates/security-suppressions.json", "安全门禁豁免基线");
  checkFile("dev.bat", "根目录遗留 Windows 批处理");
  checkFile("smoke.bat", "根目录遗留 Windows 批处理");
  checkFile("tools/scratch", "空临时目录");

  // Unreferenced scripts/files
  const allDocsAndConfig = [
    path.join(ROOT, "package.json"),
    path.join(ROOT, "AGENTS.md"),
    path.join(ROOT, "README.md"),
    ...walkFiles(".github", [".yml", ".yaml"]),
    ...walkFiles("tools/gates", [".mjs"]),
  ]
    .filter((p) => fs.existsSync(p))
    .map((p) => fs.readFileSync(p, "utf8"))
    .join("\n");

  const scriptFiles = walkFiles("scripts", [".mjs", ".sh", ".ps1"]);
  const unrefScripts = scriptFiles
    .map(toRel)
    .filter((rel) => !allDocsAndConfig.includes(path.basename(rel)));

  return { items, unrefScripts };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const sourceFiles = SCAN_SOURCE_ROOTS.flatMap((d) => walkFiles(d, [".ts", ".tsx"]));
  const allCodeFiles = [
    ...sourceFiles,
    ...walkFiles("scripts", CODE_EXTS),
    ...walkFiles("tools", CODE_EXTS),
    ...walkFiles("tests", CODE_EXTS),
    ...walkFiles("workers", CODE_EXTS),
  ];
  const uniqueAll = [...new Set(allCodeFiles)];

  const { importedBy, bareImports } = buildImportGraph(uniqueAll);
  const shims = scanShims(sourceFiles, importedBy);
  const orphans = scanOrphans(sourceFiles, importedBy);
  const compat = scanCompatHotspots(sourceFiles);
  const duplicates = scanDuplicateBlocks(sourceFiles);
  const unusedDeps = scanUnusedRootDeps(bareImports);
  const clutter = scanRepoClutter();

  const result = {
    totals: {
      sourceFiles: sourceFiles.filter((f) => !/\.test\.|\.spec\./.test(f)).length,
      shims: shims.length,
      deadShims: shims.filter((s) => s.prodImporters === 0).length,
      orphans: orphans.length,
      orphanLines: orphans.reduce((a, b) => a + b.lines, 0),
      duplicatePairs: duplicates.length,
      unusedDeps: unusedDeps.deps.length + unusedDeps.devDeps.length,
    },
    shims,
    orphans,
    compat,
    duplicates,
    unusedDeps,
    clutter,
  };

  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log("=== 巡影 (Mediary Scout) 历史兼容与无用代码自动化盘点 ===\n");
  console.log(`生产源文件: ${result.totals.sourceFiles}`);
  console.log(`纯透传 re-export 垫片: ${result.totals.shims}（零生产引用可直接删除: ${result.totals.deadShims}）`);
  console.log(`疑似孤立未引用文件: ${result.totals.orphans}（共 ${result.totals.orphanLines} 行）`);
  console.log(`疑似未引用根目录依赖: deps=${unusedDeps.deps.length}, devDeps=${unusedDeps.devDeps.length}`);

  console.log("\n【1. 纯透传垫片 Top（优先展示 0 生产引用）】");
  for (const s of shims.slice(0, args.limit)) {
    console.log(`  - [prod=${s.prodImporters}, test=${s.testImporters}] ${s.file} -> ${s.target}`);
  }

  console.log(`\n【2. 疑似孤立未引用源文件（共 ${orphans.length} 个，按行数降序前 ${args.limit}）】`);
  for (const o of orphans.slice(0, args.limit)) {
    console.log(`  - ${String(o.lines).padStart(4)} 行  ${o.file}`);
  }

  console.log("\n【3. 历史兼容 / 迁移 / 废弃代码分类统计】");
  for (const c of compat.categories) {
    console.log(`  - ${c.label} (${c.id}): ${c.count} 处 / ${c.fileCount} 文件`);
  }
  console.log("  Top 10 兼容代码密集文件:");
  for (const f of compat.topFiles.slice(0, 10)) {
    console.log(`    · ${String(f.hits).padStart(3)} 处  ${f.file}`);
  }

  console.log("\n【4. 疑似重复代码块文件对（8 行归一化窗口）】");
  for (const d of duplicates.slice(0, 10)) {
    console.log(`  - (${d.sharedWindows} 窗口) ${d.pair}`);
  }

  console.log("\n【5. 疑似未引用根目录依赖】");
  console.log(`  - dependencies: ${unusedDeps.deps.join(", ") || "(无)"}`);
  console.log(`  - devDependencies: ${unusedDeps.devDeps.join(", ") || "(无)"}`);

  console.log("\n【6. 仓库冗余 / 豁免基线 / 未引用脚本】");
  for (const item of clutter.items) {
    console.log(`  - ${item.path} (${item.sizeKb} KB) — ${item.reason}`);
  }
  if (clutter.unrefScripts.length > 0) {
    console.log(`  - 未被 package.json/CI/门禁/文档引用的 scripts: ${clutter.unrefScripts.join(", ")}`);
  }
  console.log("");
}

main();
