# 详情页播放与分集索引治理经验书

> 适用场景：详情页“已入库却无播放入口”、未追踪作品跨电影/电视剧入口割裂、扫描器集号解析后索引整季折叠到 E01、多版本混播，以及相关历史数据修复与部署验收。
>
> 本文只沉淀 **可复用的流程、技巧、模板与共性根因**，不复述单次排障流水账。
> 所有命令模板均为脱敏占位符（`<PROD_HOST>`、`127.0.0.1`、`<MEDIARY_DB>` 等），严禁写入真实密钥、密码、Cookie、Token、内网地址或凭据。

---

## 一、分析与处理流程

按固定顺序推进，每一步都有明确的输入与退出条件，未完成取证前禁止动代码或写库。

### 1. 只读取证（只读优先，先证后改）

1. **分层取证**：把现象拆成“UI 入口 / 接口返回 / 索引数据 / 解析器”四层，分别用只读手段留证据：
   - UI 层：浏览器实际页面（是否渲染按钮、是否折叠季行）；
   - 接口层：`/api/show/play-target` 的 `status`、`versions.length`、首条文件名；
   - 数据层：只读 SQL 查 `library_media_items / library_seasons / library_episodes / media_titles / tracked_seasons`；
   - 解析层：对具体文件名调用单源解析函数，确认 `status / episodeNumber / confidence`。
2. **同一现象至少两条独立证据**：例如“接口可播但按钮不显示”需要同时证明“接口返回 ok”与“页面渲染条件只认追踪状态”，避免把入口问题误判为播放/直链故障。
3. **区分数据路径**：先确认作品属于“已追踪（依赖 `verifiedFileIds` 反查 fileId）”还是“未追踪回退（依赖 `library_episodes.episode_number`）”。两条路径的故障面完全不同，混在一起排查会得出错误结论。
4. **只读连接**：SQLite 统一 `sqlite3 -readonly` + `PRAGMA query_only = ON;`；输出到文档/工单前裁剪字段（`substr(file_name,1,80)`），不复制路径、账号、Cookie 等敏感内容。

### 2. 根因归类（按共性根因，不按剧名/文件名）

把证据映射到下列共性根因之一，再决定修复点：

| 根因类别 | 典型证据 | 修复落点 |
| :--- | :--- | :--- |
| 数据源割裂（入口与解析不同源） | 接口 `ok` 但 UI 无按钮；未追踪季 `episodes: []` | 详情页数据装配 + 季行组件接线 `libraryPlayable / playableEpisodes` |
| 静默默认集号污染 | 解析失败文件被写成 `episode_number = 1`，整季挤在 E01、E02 为空 | 扫描器禁止 `?? 1`，失败写 `0` 待复核 + 置信度阈值 |
| 解析多源漂移 | 扫描器、播放解析、修复脚本各有一套集号规则 | 抽出 `episode-file-identity` 单源模块，全部引用同一符号 |
| 多版本防混播缺失 | 同集返回大量不同集号文件、有追踪 fileId 却回退播放库内其它文件 | 播放解析按可靠集号过滤、同集去重、稳定排序、拒绝污染返回 `not_indexed` |
| 权限/范围越界 | 接口绕过 `media:play` 或忽略 `scope.storageId` | 路由保留权限校验，`scope` 全程传入解析器 |

### 3. 最小安全修复（能复用不新造）

1. **复用现有链路**：继续使用 `ShowPlayTargetTrigger` + `/api/show/play-target` + `MediaryPlayerModal` + `buildPlayStreamUrls`，不新建播放器接口、不在 SSR 阶段下发全量 pickCode/直链。
2. **不伪造成业务状态**：“可播放”是独立视图字段（`libraryPlayable` / `playableEpisodes`），与“是否追踪/是否已获取”分离；未追踪不得改成已追踪。
3. **失败保守化**：解析失败写 `0` 待复核，低置信度/歧义/季号冲突一律不猜；查询侧对不可靠行返回 `not_indexed` 而非首条静默播放。
4. **模块拆分**：单文件接近行数/体积阈值时，把纯函数与类型下沉到领域模块（如 `episode-file-identity.ts`、`playback-versions.ts`），并只做单向依赖，避免循环依赖。
5. **门禁先写**：把共性根因写成静态门禁（`tools/gates/check-playback-and-episode-index.mjs`）及夹具单测，再修业务代码，保证回归不再依赖人眼。

### 4. 历史数据预览 / 备份 / 事务修复 / 回滚

存量错误索引无法靠“重扫一次”自愈（增量扫描按 `storage_id + file_id` 直接跳过，全量扫描也会按 fileId 判断孤儿而保留旧行），必须走独立修复 CLI：

1. **构建依赖**：先 `npm run build:workflow`，确保修复脚本动态加载的 dist 与源码同源。
2. **只读预览**：默认模式只读打开数据库，输出“待修复行数 / 每条旧→新集号 / 跳过行及原因”，确认清单后再继续。
3. **应用前备份**：`--apply` 有变更时先做一致性备份并校验；生产另可先 `scripts/sqlite-backup.sh` 留整库副本。
4. **单事务 + 审计表**：同批次 `UPDATE` 与审计写入同一事务，失败整体回滚；旧值入 `library_episodes_repair_backup`。
5. **幂等复跑**：修复后预览应为待修复 0；0 项变更的 `--apply` 不备份、不写库。
6. **定向回滚**：按批次号回滚，只恢复“仍保持上次修复结果”的行；已被后续修改/删除/换季的行跳过，重复回滚幂等。

### 5. 门禁校验

按从窄到宽的次序跑，全部通过才进入部署：

1. 本次相关静态门禁：`npm run gate:playback-index` 与其夹具单测；
2. 安全红线：`npm run gate:security`（0 凭据违规）；
3. 架构约束：`npm run gate:limits`（行数/体积棘轮）、`npm run gate:deps`（循环依赖/分层边界）；
4. 聚合闸门：`npm run gate`（已串入 `gate:playback-index`，紧跟在 `gate:episodes` 之后）。

### 6. 生产部署与浏览器真机验收

1. **部署**：使用 `scripts/deploy-local-official.sh`（本地构建生产多阶段镜像并平滑更新 `mediary` 容器，自动探测真实 `/app/data` 挂载、部署前热备、健康失败自动回滚旧镜像）。
2. **接口冒烟**：在宿主机用 `curl` 调 `/api/show/play-target` 验证未追踪电影、未追踪 TV 多集、已追踪作品三条路径。
3. **真机浏览器验收**：用 Playwright 打开详情页，等待 Suspense 就绪、展开折叠季行、点击播放入口并断言弹窗/播放地址出现；收集 `pageerror` 与控制台错误，要求为零。
4. **收尾**：保存部署产物与验收日志中的脱敏摘要；如有异常优先定向回滚索引批次或镜像（`--rollback`），索引修复不触碰网盘/本地视频文件。

---

## 二、经验技巧

### 1. 详情页 URL 的媒体类型参数 `?t=movie`

- 详情页路由 `/show/[tmdbId]` 的电影/电视剧类型由查询参数 `t` 传入（如 `/show/2487?t=movie`、`/show/13923?t=tv`）。
- 自动化与人工验收都必须带上 `?t=...`，否则同一 TMDB ID 可能按默认类型渲染，出现“明明有文件却看不到播放按钮”的假阴性。
- 对应接口 `/api/show/play-target` 支持 `mediaType` 或 `t`，与页面参数保持一致；调用时同时带 `w=<STORAGE_ID>` 指定工作区存储范围。

### 2. 容器内运行 ESM 脚本的 `node_modules` 软链

- 修复 CLI 使用 ESM (`import Database from "better-sqlite3"`)，**Node ESM 不读取 `NODE_PATH`**；脚本会从自身所在目录向上逐级查找 `node_modules`。
- 在临时目录或容器内某处执行脚本时，如果依赖装在别处，可在脚本同级或上级放一个指向运行环境 `node_modules` 的软链：
  ```bash
  ln -s /app/node_modules <DIR>/node_modules
  ```
- 或者始终在仓库根（含 `node_modules`）执行 `node scripts/...`。避免把 Windows 构建的 `better-sqlite3.node` 混入 Linux 容器，依赖应在 Linux 环境重新安装。
- 修复脚本加载 `packages/workflow/dist/...`，容器内执行前先在容器里完成 `npm run build:workflow`，或用已同步好的源码/制品。

### 3. Playwright 等待 Suspense 与折叠季行

- Next.js App Router 的详情页多为 Streaming/Suspense 分段渲染，`domcontentloaded` 时按钮、集数网格可能尚未出现。不要依赖固定 `waitForTimeout(2000)`，改用语义等待：
  - 等待播放按钮/季行容器 `locator.waitFor({ state: "visible", timeout })`；
  - 等待网络空闲或特定 `/api/show/play-target` 响应后再断言。
- 未追踪季可能以折叠/摘要行呈现（无集数网格），验收脚本要先点击展开或定位季摘要上的播放入口，再点集数格或播放按钮。
- 监听 `pageerror` 与 `console` error 并断言为空，过滤 `favicon.ico` 噪声；截图保存在临时目录便于复盘。

### 4. 模块拆分防循环依赖与行数超限

- 项目棘轮门禁：单文件超 600 行或 60KB 会被阻断（`gate:limits`），既有超标文件只降不升；static import 环路由 `gate:deps`（dependency-cruiser）阻断。
- 播放/索引治理相关纯函数按职责拆分，保持单向依赖：
  - 领域解析：`packages/workflow/src/domain/episode-file-identity.ts`（只依赖 `episode-code`）；
  - 播放版本排序/去重：`packages/workflow/src/execution/playback-versions.ts`（只依赖领域与契约类型）；
  - 执行入口：`play-target.ts`、`library-scanner.ts` 仅消费上述模块。
- 拆分原则：新模块不得反向 import 调用方；共享常量放最底层；跨层类型从 `@media-track/contracts` 取，避免“为了复用函数”把整块文件互相引用形成环。
- 前端同理：`apps/web/features/player/play-target-query.ts` 只放查询解析与类型，页面/组件只消费，不把服务端逻辑塞回客户端组件。

---

## 三、通用脚本与命令模板

> 以下均为脱敏模板；实际执行时从 `env/.envdev` 或环境变量读取连接信息，不要把真实值写入命令行历史、文档或工单。

### 1. 只读 SQL 核查

```bash
# 只读打开（<MEDIARY_DB> 如 /app/data/mediary.db）
sqlite3 -readonly "<MEDIARY_DB>"
```

```sql
PRAGMA query_only = ON;

-- ① 确认作品归属与类型（不输出敏感字段）
SELECT m.id AS media_item_id, m.library_id, m.media_type, m.tmdb_id, m.title
FROM library_media_items m
WHERE m.tmdb_id = <TMDB_ID>;

-- ② 每季/每集版本行数分布（发现整季折叠到 E01 的关键查询）
SELECT s.season_number, e.episode_number,
       COUNT(*) AS version_rows, COUNT(DISTINCT e.file_id) AS distinct_files
FROM library_media_items m
JOIN library_seasons s ON s.media_item_id = m.id
JOIN library_episodes e ON e.season_id = s.id
WHERE m.tmdb_id = <TMDB_ID>
GROUP BY s.season_number, e.episode_number
ORDER BY s.season_number, e.episode_number;

-- ③ 查 E01 全部候选的文件名摘要与排序字段
SELECT e.id, e.episode_number, e.status,
       substr(e.file_name, 1, 100) AS file_name_sample,
       e.resolution, e.size_bytes, e.version_tag, e.is_default_version
FROM library_media_items m
JOIN library_seasons s ON s.media_item_id = m.id
JOIN library_episodes e ON e.season_id = s.id
WHERE m.tmdb_id = <TMDB_ID> AND s.season_number = <SEASON> AND e.episode_number = <EPISODE>
ORDER BY e.is_default_version DESC, COALESCE(e.size_bytes, 0) DESC, e.file_name ASC
LIMIT 40;

-- ④ 检查同一 (storage_id, file_id) 重复 active 行
SELECT storage_id, file_id, COUNT(*) AS c
FROM library_episodes
WHERE status = 'active'
GROUP BY storage_id, file_id
HAVING c > 1;
```

### 2. 历史索引修复：预览 / 应用 / 回滚

```bash
# 0) 构建修复脚本依赖的 dist（与扫描器/播放解析同源）
npm run build:workflow

# 1) 只读预览（默认危险操作关闭）
node scripts/repair-episode-index.mjs \
  --db "<MEDIARY_DB>" \
  --library <LIBRARY_ID> \
  --tmdb <TMDB_ID> \
  --season <SEASON> \
  --json

# 2) 应用修复（在线备份 → 单事务更新 + 审计表 → 变更清单）
node scripts/repair-episode-index.mjs \
  --db "<MEDIARY_DB>" \
  --library <LIBRARY_ID> \
  --tmdb <TMDB_ID> \
  --season <SEASON> \
  --apply

# 3) 定向回滚指定批次（保存 --apply 输出的 BATCH_ID）
node scripts/repair-episode-index.mjs \
  --db "<MEDIARY_DB>" \
  --rollback <BATCH_ID> \
  --json
```

补充：
- 可选 `--backup-dir <DIR>`、`--manifest <FILE>`；默认产物在数据库同级 `repair-artifacts/`。
- 同一作品不同季需分别指定 `--season` 执行；`--library` 建议传唯一 ID。
- 应用后复查：再跑一次预览应为待修复 0；用只读 SQL 复核每集分布与重复 fileId。

### 3. `deploy-local-official.sh` 本地正式部署与回滚

```bash
# 默认 Auto 同步策略并执行备份/构建/切换/健康探测
bash scripts/deploy-local-official.sh

# 仅预演（只探测与打印计划，不写远端）
bash scripts/deploy-local-official.sh --dry-run

# 强制直推当前工作区（未提交改动也生效）或强制打包 Git HEAD 归档
bash scripts/deploy-local-official.sh --sync direct
bash scripts/deploy-local-official.sh --sync archive

# 秒级回滚到 mediary:prod-prev
bash scripts/deploy-local-official.sh --rollback
```

```bash
# 部署后健康与接口冒烟（在宿主机执行，测试账号与会话从 env/.envdev 或环境变量取得）
curl -sS "http://127.0.0.1:3000/api/health"

curl -sS -b "<SESSION_COOKIE>" \
  "http://127.0.0.1:3000/api/show/play-target?tmdbId=<TMDB_ID>&mediaType=movie&w=<STORAGE_ID>"
```

> 说明：脚本会自动读取 `env/.envdev`（被 `.gitignore` 忽略），探索真实 `/app/data` 挂载、热备 SQLite、保留旧镜像 `mediary:prod-prev`；健康探测若报告超时，先 `curl /api/health` 与容器状态复核，不要盲目重复部署。模板中的主机统一用 `127.0.0.1` / `<PROD_HOST>`，不要写真实内网 IP。

### 4. Playwright 真机播放验收脚本模板

```js
// 运行环境：仓库根（已安装 playwright）；凭据从环境变量注入，不硬编码
// BASE_URL 示例：http://127.0.0.1:3000
import { chromium } from "playwright";

const BASE_URL = process.env.ACCEPT_BASE_URL || "http://127.0.0.1:3000";
const SESSION_COOKIE = process.env.ACCEPT_SESSION_COOKIE || "";
const STORAGE_ID = process.env.ACCEPT_STORAGE_ID || "";

async function accept() {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: "zh-CN",
    extraHTTPHeaders: SESSION_COOKIE ? { cookie: SESSION_COOKIE } : {},
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error" && !m.text().includes("favicon.ico")) {
      errors.push(`console: ${m.text()}`);
    }
  });

  // 电影：必须带 ?t=movie，否则类型可能回落
  await page.goto(`${BASE_URL}/show/<MOVIE_TMDB_ID>?t=movie`, { waitUntil: "domcontentloaded" });
  const playButton = page.getByRole("button", { name: /播放/ }).first();
  await playButton.waitFor({ state: "visible", timeout: 20000 });

  // 监听播放接口响应，确认不是空版本
  const responsePromise = page.waitForResponse(
    (r) => r.url().includes("/api/show/play-target") && r.request().method() === "GET",
    { timeout: 20000 },
  );
  await playButton.click();
  const resp = await responsePromise;
  const body = await resp.json();
  if (body?.status !== "ok" || !(body.versions?.length > 0)) {
    throw new Error(`play-target 未返回可播版本: ${JSON.stringify(body?.status)}`);
  }

  // 电视剧：等待 Suspense 渲染完成；未追踪季行可能折叠，先展开再选集
  await page.goto(`${BASE_URL}/show/<TV_TMDB_ID>?t=tv`, { waitUntil: "domcontentloaded" });
  const seasonRow = page.getByTestId("season-row").first();
  await seasonRow.waitFor({ state: "visible", timeout: 20000 });
  // 若季行处于折叠/摘要态，点击展开或定位其播放入口
  if (await seasonRow.getAttribute("data-collapsed") === "true") {
    await seasonRow.getByRole("button").first().click();
  }
  await page.getByText(/E01|第\s*1\s*集/).first().waitFor({ state: "visible", timeout: 20000 });
  await page.screenshot({ path: `artifacts/accept-tv-${STORAGE_ID || "default"}.png` });

  if (errors.length > 0) throw new Error(errors.join("\n"));
  await browser.close();
}

accept().catch((err) => {
  console.error(err);
  process.exit(1);
});
```

> 说明：`data-testid`/按钮文案以实际页面为准，模板重点在“语义等待而非固定 sleep、展开折叠季行、抓取接口响应断言版本数、收集页面错误”。会话 Cookie 只在进程环境变量中传递，日志不得打印。

---

## 四、典型问题与解法（按共性根因合并）

### 1. 静默默认集号污染与解析多源漂移

**表现**：某季 S01E01 返回二十多个“版本”，首条可能还是 E22 的文件；S01E02 为空；类似问题会在多部剧/动漫重复出现。

**根因**：
- 扫描器在剧集分支使用 `episodeNumber ?? 1`，把无法解析的文件名一律写成第 1 集；
- 解析函数对“年份开头 + 紧凑中文横线集号”等写法返回 `null`，且解析规则分散在扫描/播放/修复脚本多处，口径漂移；
- 未追踪播放回退只按 `episode_number` 过滤，于是全部折叠到 E01。

**解法**：
1. 抽出单源模块 `episode-file-identity.ts`：统一输出 `status(exact/candidate/ambiguous/unmatched)`、`episodeCode`、`confidence`、`explicitSeason`，并导出统一置信度阈值；扫描器、播放解析、修复 CLI 全部引用同一实现。
2. 扫描器剧集分支禁止 `?? 1`：解析失败写 `episode_number = 0` 待复核，低置信度不入正常可播集合；只有 `exact/candidate` 且置信度达标才写确定集号。
3. 查询侧加护栏：多版本按文件名可靠集号过滤旧索引行、同集去重、稳定排序；有追踪 `fileId` 但库内未索引时直接 `not_indexed`，绝不回退到其他文件；拒绝污染行时同样返回 `not_indexed`。
4. 历史数据用 `repair-episode-index.mjs` 预览→备份→事务修复→回滚（见第三章），不依赖重扫。
5. 用静态门禁 `gate:playback-index` 固化以上不变量，夹具单测覆盖扫描器/播放解析/修复脚本/页面接线。

### 2. 未追踪已入库作品入口割裂与权限越界

**表现**：电影接口 `play-target` 返回 `ok` 且 Range 206，但详情页只有“获取”按钮；未追踪电视剧季行没有集数网格/播放入口。

**根因**：
- 详情页“能否播放”只看工作流追踪状态（未追踪固定 `untracked/obtained=false`），与播放接口“回退影视库索引”的数据源不一致；
- `SeasonRow` 未追踪分支直接返回摘要 + 获取按钮，不渲染集数网格。

**解法**：
1. 在 `title-hub.ts` 装配独立的可播放视图字段（`libraryPlayable` / `playableEpisodes`），批量/聚合查询避免 N+1；保持追踪状态语义不变，不把未追踪伪造成已追踪。
2. `show/[tmdbId]/page.tsx` 与 `season-row.tsx` 按该字段渲染播放入口（电影可显示播放按钮、未追踪季行可展开集数并播放），入口仍复用 `ShowPlayTargetTrigger` 按需请求 `/api/show/play-target`。
3. 权限与范围不放松：`/api/show/play-target` 保留 `requirePermission(request, "media:play")`，工作区 `storageId` 作用域与 `scope` 完整传入 `resolvePlayTarget`，禁止跨盘/跨库返回文件；投送模式策略不变。
4. 门禁检查上述接线与权限关键词，避免后续重构回退。

### 3. 模块拆分引入循环依赖 / 体积超限

**表现**：为修复播放/索引问题抽模块后，`gate:limits` 报文件超 600 行/60KB 或棘轮回退，`gate:deps` 报循环依赖/分层越界；或拆出的模块反向依赖调用方。

**根因**：
- 把多个职责塞进同一大文件（页面/季行组件/播放解析），触发棘轮基线；
- 拆分时共享常量或类型放在上层模块，底层又 import 上层，形成环；
- 测试文件/夹具直接 import 业务入口导致依赖图膨胀。

**解法**：
1. 按“领域纯函数 ← 执行/服务 ← 页面/组件”单向分层；共享类型放 `contracts`，共享常量放最底层领域模块。
2. 只移除/下沉无副作用的纯逻辑，入口文件只保留编排；拆分后立即跑 `npm run gate:limits` 与 `npm run gate:deps`。
3. 新增文件命名职责单一（如 `-identity`、`-versions`、`-query`），配套夹具单测放在对应目录，避免测试反向成为运行时依赖。
4. 循环依赖修复优先“提取公共底层”，而不是用 re-export 掩盖环路。

---

## 附：现有基础设施复用与业界主流方案对比

### A. 静态门禁：`tools/gates/*.mjs` + `dependency-cruiser` + ESLint vs `ts-morph` / Semgrep

| 维度 | 现有栈（自研 gate 脚本 + dependency-cruiser + ESLint） | ts-morph | Semgrep |
| :--- | :--- | :--- | :--- |
| 覆盖能力 | 行数/体积棘轮、循环依赖/分层、项目特定语义不变量（如禁止 `?? 1`、权限关键字、接线符号）、凭据扫描 | TypeScript AST 级结构分析，适合类型感知重构与复杂语义检查 | 多语言模式匹配，规则生态成熟，适合跨仓库安全/规范扫描 |
| 集成成本 | 已接入 `npm run gate` 聚合链，零新增依赖，规则与业务贴合 | 需引入编译级 TS 工程配置，脚本启动成本较高 | 需安装 CLI/规则引擎，规则语法需单独维护 |
| 误报控制 | 规则可精确到文件/片段并配夹具单测，误报可控 | 类型信息全，但需自己写分析器 | 模式规则易写，但复杂上下文（调用链、作用域）需高级规则 |
| 适用结论 | **主力**：细粒度项目不变量 + 架构红线继续用现有栈；本门禁复用 `gate:deps` 与 `gate:limits`，不重复造轮子 | 仅在需要大规模类型感知重构检查时作为补充 | 适合作为 CI 额外安全扫描或跨仓库通用规则，不作为本项目门禁前置依赖 |

实践建议：把“播放/分集索引治理”这类项目特有语义写在 `tools/gates/check-playback-and-episode-index.mjs`（纯文本/正则断言 + `MEDIARY_GATE_ROOT` 夹具测试），把“通用架构/安全”交给 dependency-cruiser、ESLint 与凭据门禁，职责不重叠。

### B. 文件名单源解析：自研保守解析 vs Jellyfin / Plex / Anitomy / GuessIt

| 方案 | 核心做法 | 与本项目适配 |
| :--- | :--- | :--- |
| Jellyfin / Plex 规范 | 强调规范命名（`SxxExx`/`s01e01`、多集区间），无法可靠识别时留在未匹配/待识别，不猜测绑定 | 借鉴其“显式 token 优先、不确定不映射”的原则，不引入其运行时 |
| Anitomy（C++） | 动漫发布组/集号/版本/季集经验规则丰富 | 适合离线批量审计/修复基准；运行时接入需 native 绑定与跨平台构建，成本高 |
| GuessIt（Python） | 规则成熟，覆盖剧集/电影/版本等多语种 | 需 Python 子进程/服务化，镜像与调用链变重；适合离线校验，不放进请求期播放解析链路 |
| 本项目自研保守解析（`episode-file-identity`） | 现有标准规则 + 窄而可审计的紧凑中文候选规则；输出状态与置信度；失败写 0 待复核 | **首选**：零新增依赖、与扫描器/播放/修复脚本同源、易写单测与门禁；仅在批量导入命名复杂度显著上升或需离线审计时，用 Anitomy/GuessIt 做离线对照 |

统一原则：显式季集优先；候选规则必须窄且有排除项（年份/分辨率/日期/多候选）；歧义或低置信度绝不写入确定集号；修复与运行时解析使用同一单源实现，避免再次漂移。

### 参考来源

- 项目内诊断与操作说明：`docs/research/2026-12-22-detail-playback-index-diagnosis.md`、`docs/repair-episode-index.md`
- Jellyfin 剧集命名：https://jellyfin.org/docs/general/server/media/shows/
- Plex TV 命名：https://support.plex.tv/articles/naming-and-organizing-your-tv-show-files/
- Anitomy：https://github.com/erengy/anitomy
- GuessIt：https://github.com/guessit-io/guessit
