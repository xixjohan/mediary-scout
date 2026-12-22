#!/usr/bin/env node
/**
 * 巡影 · Mediary Scout 详情页播放与分集索引治理质量门禁
 * (Playback & Episode Index Governance Gate)
 *
 * 本门禁按【共性根因】而不是单一文件名/单一剧名设防：
 *  根因 A：静默默认集号污染与解析多源漂移
 *    1. library-scanner.ts 的剧集（TV/anime）解析分支禁止把未识别集号静默回退为 1，
 *       解析失败必须写 0 待复核，且必须使用 episode-file-identity 单源解析与置信度阈值。
 *    2. play-target.ts 与 scripts/repair-episode-index.mjs 必须共用同一单源解析符号，
 *       禁止各自维护一套漂移的集号规则。
 *    3. play-target.ts 必须具备多版本防混播护栏：按文件名可靠集号过滤旧索引行、
 *       同集多版本去重、稳定排序、追踪有 fileId 但未索引时不得回退到库内其它文件、
 *       拒绝污染行时返回 not_indexed 而非静默播放。
 *  根因 B：未追踪已入库作品入口割裂与权限越界
 *    4. title-hub.ts、show/[tmdbId]/page.tsx、season-row.tsx 必须完整接线
 *       libraryPlayable / playableEpisodes，且不得把未追踪状态伪造成已追踪。
 *    5. /api/show/play-target 必须保留 media:play 权限校验、工作区 storageId 作用域，
 *       并把 scope 传入 resolvePlayTarget，禁止绕过存储范围。
 *
 * 明确复用既有基础设施：
 *  - 循环依赖与分层边界由既有 `gate:deps`（dependency-cruiser）把关；
 *  - 单文件行数与体积由既有 `gate:limits`（棘轮基线）把关；
 *  - 本门禁只负责播放/分集索引治理语义，不重复实现上述能力。
 *
 * 测试隔离：可通过环境变量 MEDIARY_GATE_ROOT 指向临时夹具目录，
 * 默认以仓库根目录为扫描根。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = process.env.MEDIARY_GATE_ROOT
  ? path.resolve(process.env.MEDIARY_GATE_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const c = {
  reset: "\x1b[0m",
  green: "\x1b[32m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  bold: "\x1b[1m",
};

let violations = 0;

const FILES = {
  scanner: "packages/workflow/src/library/library-scanner.ts",
  playTarget: "packages/workflow/src/execution/play-target.ts",
  repairScript: "scripts/repair-episode-index.mjs",
  titleHub: "apps/web/lib/title-hub.ts",
  showPage: "apps/web/app/show/[tmdbId]/page.tsx",
  seasonRow: "apps/web/features/acquisition/components/season-row.tsx",
  playTargetRoute: "apps/web/app/api/show/play-target/route.ts",
};

function reportViolation(file, line, message) {
  console.error(`${c.red}✖ [Playback & Episode Index Gate Violation]${c.reset} ${path.relative(repoRoot, file)}:${line}`);
  console.error(`  ${c.yellow}原因:${c.reset} ${message}`);
  violations++;
}

function readRepoFile(relPath) {
  const fullPath = path.join(repoRoot, relPath);
  if (!fs.existsSync(fullPath)) {
    reportViolation(fullPath, 1, `必要文件缺失：${relPath}`);
    return null;
  }
  return fs.readFileSync(fullPath, "utf8");
}

function lineOf(content, needle) {
  const index = content.indexOf(needle);
  if (index < 0) return 1;
  return content.slice(0, index).split(/\r?\n/).length;
}

function lineOfRegex(content, regex) {
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (regex.test(lines[i])) return i + 1;
  }
  return 1;
}

function requireIncludes(file, fullPath, content, needle, message) {
  if (!content.includes(needle)) {
    reportViolation(fullPath, 1, message);
    return false;
  }
  return true;
}

function requireRegex(file, fullPath, content, regex, message) {
  if (!regex.test(content)) {
    reportViolation(fullPath, 1, message);
    return false;
  }
  return true;
}

/** 提取扫描器剧集解析分支：从 if (isSeriesFile) 到季度落库之前的片段。 */
function extractSeriesBranch(content) {
  const start = content.indexOf("if (isSeriesFile)");
  if (start < 0) return null;
  const endMarker = "// 查找或创建季度";
  const end = content.indexOf(endMarker, start);
  return content.slice(start, end > start ? end : Math.min(content.length, start + 4000));
}

// ---------------------------------------------------------------------------
// 根因 A：静默默认集号污染与解析多源漂移
// ---------------------------------------------------------------------------
function checkCanonicalEpisodeParserSource() {
  const scannerPath = path.join(repoRoot, FILES.scanner);
  const scanner = readRepoFile(FILES.scanner);
  if (scanner) {
    requireRegex(
      FILES.scanner,
      scannerPath,
      scanner,
      /from\s+["'][^"']*episode-file-identity(?:\.js)?["']/,
      "library-scanner.ts 未从 episode-file-identity 单源模块导入集号解析，存在解析规则漂移风险！",
    );
    requireIncludes(
      FILES.scanner,
      scannerPath,
      scanner,
      "parseEpisodeFileIdentity",
      "library-scanner.ts 未使用单源 parseEpisodeFileIdentity，存在扫描器与播放链路口径漂移风险！",
    );
    requireIncludes(
      FILES.scanner,
      scannerPath,
      scanner,
      "EPISODE_PARSE_CONFIDENCE_THRESHOLD",
      "library-scanner.ts 未使用 EPISODE_PARSE_CONFIDENCE_THRESHOLD 置信度阈值，低置信文件名可能被写入索引！",
    );

    const seriesBranch = extractSeriesBranch(scanner);
    if (!seriesBranch) {
      reportViolation(scannerPath, 1, "library-scanner.ts 未找到 if (isSeriesFile) 剧集解析分支，无法确认解析失败兜底策略！");
    } else {
      requireIncludes(
        FILES.scanner,
        scannerPath,
        seriesBranch,
        "parseEpisodeFileIdentity(",
        "剧集解析分支未调用单源 parseEpisodeFileIdentity，可能退回旧解析逻辑！",
      );
      requireIncludes(
        FILES.scanner,
        scannerPath,
        seriesBranch,
        "EPISODE_PARSE_CONFIDENCE_THRESHOLD",
        "剧集解析分支未校验 EPISODE_PARSE_CONFIDENCE_THRESHOLD，低置信度文件名可能被误收！",
      );
      if (/episodeNumber\s*\?\?\s*1\b/.test(seriesBranch) || /\?\?\s*1\b/.test(seriesBranch)) {
        reportViolation(
          scannerPath,
          lineOfRegex(seriesBranch, /\?\?\s*1\b/),
          "剧集解析分支禁止对未识别集号静默回退 `?? 1`：无法可靠确认集号时必须写 0 待复核，绝不能折叠成第 1 集！",
        );
      }
      if (!/\bepNum\s*=\s*0\b/.test(seriesBranch)) {
        reportViolation(
          scannerPath,
          lineOf(seriesBranch, "isSeriesFile") || 1,
          "剧集解析分支缺少解析失败时显式 `epNum = 0` 的待复核兜底，未识别文件可能被写成确定集号！",
        );
      }
    }
  }

  const playTargetPath = path.join(repoRoot, FILES.playTarget);
  const playTarget = readRepoFile(FILES.playTarget);
  if (playTarget) {
    requireRegex(
      FILES.playTarget,
      playTargetPath,
      playTarget,
      /from\s+["'][^"']*episode-file-identity(?:\.js)?["']/,
      "play-target.ts 未从 episode-file-identity 单源读取集号解析，播放回退规则可能与扫描器分叉！",
    );
    requireIncludes(
      FILES.playTarget,
      playTargetPath,
      playTarget,
      "resolveLibraryEpisodeFileMatch",
      "play-target.ts 未使用 resolveLibraryEpisodeFileMatch 读取侧护栏，旧索引污染可能被直接播放！",
    );
    requireIncludes(
      FILES.playTarget,
      playTargetPath,
      playTarget,
      "parseEpisodeFileIdentity",
      "play-target.ts 未复用/导出 parseEpisodeFileIdentity 单源解析符号！",
    );
    requireIncludes(
      FILES.playTarget,
      playTargetPath,
      playTarget,
      "EPISODE_PARSE_CONFIDENCE_THRESHOLD",
      "play-target.ts 未复用/导出 EPISODE_PARSE_CONFIDENCE_THRESHOLD 单源阈值！",
    );
  }

  const repairPath = path.join(repoRoot, FILES.repairScript);
  const repair = readRepoFile(FILES.repairScript);
  if (repair) {
    requireIncludes(
      FILES.repairScript,
      repairPath,
      repair,
      "parseEpisodeFileIdentity",
      "repair-episode-index.mjs 未使用单源 parseEpisodeFileIdentity，历史修复可能与扫描器/播放链路口径不一致！",
    );
    requireIncludes(
      FILES.repairScript,
      repairPath,
      repair,
      "EPISODE_PARSE_CONFIDENCE_THRESHOLD",
      "repair-episode-index.mjs 未使用 EPISODE_PARSE_CONFIDENCE_THRESHOLD，可能修复低置信度或歧义行！",
    );
    requireIncludes(
      FILES.repairScript,
      repairPath,
      repair,
      "play-target.js",
      "repair-episode-index.mjs 未从已构建的 play-target 模块加载单源解析器！",
    );
  }
}

function checkPlayTargetAntiMixedPlayGuard() {
  const filePath = path.join(repoRoot, FILES.playTarget);
  const content = readRepoFile(FILES.playTarget);
  if (!content) return;

  const checks = [
    {
      regex: /resolveLibraryEpisodeFileMatch\s*\(/,
      message: "play-target.ts 未在读取侧调用 resolveLibraryEpisodeFileMatch 校验集号，无法拦截历史索引污染！",
    },
    {
      regex: /match\.episodeNumber\s*!==\s*parsed\.episodeNumber/,
      message: "play-target.ts 缺少“文件名可靠集号 vs 请求集号”比对护栏，旧索引行可能混入当前集播放列表导致错播！",
    },
    {
      regex: /dedupeEpisodes\s*\(/,
      message: "play-target.ts 未对候选版本去重，多库/重复行可能产生重复版本或混播！",
    },
    {
      regex: /sortPlaybackVersions\s*\(/,
      message: "play-target.ts 未使用稳定版本排序 sortPlaybackVersions，多版本默认选择不可预测！",
    },
    {
      regex: /activeEpisodes\.length\s*===\s*0\s*&&\s*!input\.hasTrackedFiles/,
      message: "play-target.ts 回退条件未限制“无已验证追踪文件”，追踪有 fileId 但尚未索引时可能回退播到库内其它文件！",
    },
    {
      regex: /rejectedIndexRows\s*>\s*0/,
      message: "play-target.ts 未在拒绝污染索引行后返回明确不可播提示（rejectedIndexRows），可能静默播放或误导！",
    },
    {
      regex: /query\.mediaType\s*===\s*"anime"\s*\?\s*"anime"\s*:\s*"tv"/,
      message: "play-target.ts 未将 anime 与 tv 区分传给 resolveLibraryEpisodeFileMatch，动漫绝对集数可能被误当精确集！",
    },
  ];

  for (const item of checks) {
    if (!item.regex.test(content)) {
      reportViolation(filePath, 1, item.message);
    }
  }

  const matcherCalls = (content.match(/resolveLibraryEpisodeFileMatch\s*\(/g) ?? []).length;
  if (matcherCalls < 2) {
    reportViolation(
      filePath,
      1,
      "play-target.ts 需在“未追踪可播入口汇总”与“播放目标回退查询”两处都使用 resolveLibraryEpisodeFileMatch，防止入口与播放判定分叉！",
    );
  }
}

// ---------------------------------------------------------------------------
// 根因 B：未追踪已入库作品入口割裂与权限越界
// ---------------------------------------------------------------------------
function checkDetailPlaybackWiring() {
  const titleHubPath = path.join(repoRoot, FILES.titleHub);
  const titleHub = readRepoFile(FILES.titleHub);
  if (titleHub) {
    requireIncludes(
      FILES.titleHub,
      titleHubPath,
      titleHub,
      "findIndexedLibraryPlayback",
      "title-hub.ts 未接入 findIndexedLibraryPlayback，未追踪已入库作品没有播放可播性数据源！",
    );
    requireRegex(
      FILES.titleHub,
      titleHubPath,
      titleHub,
      /const\s+libraryPlayable\s*=\s*findIndexedLibraryPlayback\s*\(/,
      "title-hub.ts 未为未追踪电影独立计算 libraryPlayable，播放入口仍会被追踪状态绑死！",
    );
    requireRegex(
      FILES.titleHub,
      titleHubPath,
      titleHub,
      /movieHubViewFromTitle\(\s*movieTarget\.title\s*,\s*"untracked"\s*,\s*false\s*,\s*false\s*,\s*libraryPlayable\s*\)/,
      "title-hub.ts 必须保持未追踪电影 state=\"untracked\"/obtained=false，仅通过独立 libraryPlayable 暴露播放能力，禁止伪造追踪状态！",
    );
    requireRegex(
      FILES.titleHub,
      titleHubPath,
      titleHub,
      /playableEpisodes:\s*playableBySeason\.get\(seasonNumber\)\s*\?\?\s*\[\]/,
      "title-hub.ts 未为未追踪季下发 playableEpisodes，电视剧已入库条目入口仍然割裂！",
    );
    requireRegex(
      FILES.titleHub,
      titleHubPath,
      titleHub,
      /tracked:\s*false/,
      "title-hub.ts 未追踪季必须保持 tracked: false，不能为了显示播放入口伪造追踪状态！",
    );
  }

  const pagePath = path.join(repoRoot, FILES.showPage);
  const page = readRepoFile(FILES.showPage);
  if (page) {
    requireIncludes(
      FILES.showPage,
      pagePath,
      page,
      "ShowPlayTargetTrigger",
      "show/[tmdbId]/page.tsx 未使用 ShowPlayTargetTrigger 按需播放组件！",
    );
    requireRegex(
      FILES.showPage,
      pagePath,
      page,
      /view\.state\s*===\s*"acquired"\s*\|\|\s*view\.obtained\s*\|\|\s*view\.libraryPlayable/,
      "show/[tmdbId]/page.tsx 电影播放入口条件未纳入 view.libraryPlayable，未追踪已入库电影仍无播放入口！",
    );
    requireIncludes(
      FILES.showPage,
      pagePath,
      page,
      "<SeasonRow",
      "show/[tmdbId]/page.tsx 未渲染 SeasonRow，未追踪电视剧无法承接季集播放数据！",
    );
    requireIncludes(
      FILES.showPage,
      pagePath,
      page,
      "season={season}",
      "show/[tmdbId]/page.tsx 渲染 SeasonRow 时未透传 season（含 playableEpisodes）！",
    );
  }

  const seasonRowPath = path.join(repoRoot, FILES.seasonRow);
  const seasonRow = readRepoFile(FILES.seasonRow);
  if (seasonRow) {
    requireIncludes(
      FILES.seasonRow,
      seasonRowPath,
      seasonRow,
      "if (!season.tracked)",
      "season-row.tsx 未保留未追踪季分支，无法渲染未追踪已入库播放入口！",
    );
    requireRegex(
      FILES.seasonRow,
      seasonRowPath,
      seasonRow,
      /const\s+playableEpisodes\s*=\s*season\.playableEpisodes\s*\?\?\s*\[\]/,
      "season-row.tsx 未读取 season.playableEpisodes，未追踪季的已入库集数不会展示！",
    );
    requireIncludes(
      FILES.seasonRow,
      seasonRowPath,
      seasonRow,
      "<ShowPlayTargetTrigger",
      "season-row.tsx 未渲染 ShowPlayTargetTrigger，未追踪季缺少可点击播放按钮！",
    );
    requireIncludes(
      FILES.seasonRow,
      seasonRowPath,
      seasonRow,
      "episode={episodeCode}",
      "season-row.tsx 未把可靠 episodeCode 作为 episode 传给播放触发器，可能播放错误集！",
    );
    requireIncludes(
      FILES.seasonRow,
      seasonRowPath,
      seasonRow,
      "season={season.seasonNumber}",
      "season-row.tsx 未把当前季号传给播放触发器，多季作品可能跨季错播！",
    );
  }
}

function checkPlayTargetRouteScopeGuard() {
  const routePath = path.join(repoRoot, FILES.playTargetRoute);
  const route = readRepoFile(FILES.playTargetRoute);
  if (!route) return;

  requireRegex(
    FILES.playTargetRoute,
    routePath,
    route,
    /requirePermission\(\s*request\s*,\s*"media:play"\s*\)/,
    "/api/show/play-target 缺少 requirePermission(request, \"media:play\")，无播放权限用户可能越权播放！",
  );
  requireRegex(
    FILES.playTargetRoute,
    routePath,
    route,
    /getActiveWorkspaceScope\(\s*query\.storageId\s*\)/,
    "/api/show/play-target 未按 query.storageId 解析工作区作用域，可能返回当前网盘范围外的索引文件！",
  );
  requireRegex(
    FILES.playTargetRoute,
    routePath,
    route,
    /resolvePlayTarget\(\{[\s\S]{0,240}?\bscope\s*,/,
    "/api/show/play-target 调用 resolvePlayTarget 时未传入工作区 scope，存储范围校验失效！",
  );
}

// ---------------------------------------------------------------------------
// 既有门禁复用声明（不重复实现依赖环与行数体积检查）
// ---------------------------------------------------------------------------
function checkExistingGateDelegation() {
  const pkgPath = path.join(repoRoot, "package.json");
  if (!fs.existsSync(pkgPath)) {
    reportViolation(pkgPath, 1, "package.json 缺失，无法确认既有 gate:deps / gate:limits 复用与门禁接线！");
    return;
  }
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  } catch (error) {
    reportViolation(pkgPath, 1, `package.json 解析失败：${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  const scripts = pkg.scripts ?? {};
  if (!scripts["gate:deps"]) {
    reportViolation(pkgPath, 1, "package.json 缺少既有 gate:deps，循环依赖/分层门禁无法复用！");
  }
  if (!scripts["gate:limits"]) {
    reportViolation(pkgPath, 1, "package.json 缺少既有 gate:limits，行数/体积棘轮门禁无法复用！");
  }
  if (!scripts["gate:playback-index"]) {
    reportViolation(pkgPath, 1, "package.json 缺少 gate:playback-index，本门禁尚未纳入标准质量命令！");
  }
  if (!String(scripts.gate ?? "").includes("gate:playback-index")) {
    reportViolation(pkgPath, 1, "package.json 的 gate 聚合命令未串入 gate:playback-index！");
  }
}

console.log(`${c.cyan}正在执行【详情页播放与分集索引治理质量门禁】(check-playback-and-episode-index)...${c.reset}`);

checkCanonicalEpisodeParserSource();
checkPlayTargetAntiMixedPlayGuard();
checkDetailPlaybackWiring();
checkPlayTargetRouteScopeGuard();
checkExistingGateDelegation();

if (violations > 0) {
  console.error(`\n${c.red}${c.bold}✖ [Playback & Episode Index Gate] 质检失败：发现 ${violations} 处播放/索引治理回归风险，必须立刻修复！${c.reset}\n`);
  process.exit(1);
} else {
  console.log(
    `${c.green}✔ [Playback & Episode Index Gate] 门禁质检通过（单源解析/防混播护栏/未追踪播放入口/权限与存储范围接线完整；循环依赖与行数体积复用既有 gate:deps / gate:limits）${c.reset}`,
  );
}
