# 详情页未追踪已入库无播放入口与电视剧错播索引诊断报告

- **日期**：2026-12-22
- **基线**：`mediary` 分支 `6f740723`
- **范围**：`/show/[tmdbId]` 详情页、`/api/show/play-target`、影视库扫描/解析/持久化与索引修复
- **方法**：源码只读审计 + 生产实测现象（由任务单提供）+ 保守静态推演；**本次未连接生产、未读取数据库、未修改代码/依赖/凭据/远端主机**
- **脱敏说明**：本文不包含真实部署地址、账号、Cookie、Token、密钥或主机信息；SQL/curl 一律使用占位符，且 SQL 使用只读连接

---

## 0. 结论摘要

| 问题 | 直接结论 | 置信度 |
| :--- | :--- | :--- |
| 未追踪电影《修罗雪姬》(TMDB 2487) 详情只有“获取”，但 `play-target` 返回 `ok` 1 个版本且 Range 206 | **不是播放链路坏了，而是详情页数据源与播放解析数据源不一致**：详情页只看工作流追踪状态，未追踪电影固定返回 `state="untracked", obtained=false`，于是不渲染播放按钮；`resolvePlayTarget` 则会回退查询影视库，因此接口能找到已入库文件 | 代码已证 + 生产实测一致 |
| 未追踪电视剧《西游记》1986 (TMDB 13923) 详情无播放；S01E01 返回 25 个版本、首条 `1986.西游记-22四探无底洞.mp4`、含 `-15斗法降三怪`，E02 为空 | **两层问题叠加**：① 未追踪季在详情页 `episodes: []` 且 `SeasonRow` 的未追踪分支没有集数网格，因此根本没有播放入口；② 扫描器无法解析 `1986.西游记-22四探无底洞.mp4` 的紧凑中文集号，`episodeNumber ?? 1` 把无法解析的剧集文件全部落成第 1 集，导致未追踪回退查询 E01 时把 25 个文件全部当作 E01；E02 自然为空 | 代码路径可证；具体库内行仍需只读 SQL 复核 |
| 已追踪《凡人修仙传》S01E16 能播 | **已追踪路径优先使用 `verifiedFileIds`，再按 `storageId + fileId` 反查，不依赖 `library_episodes.episode_number` 的季集号正确性**，所以即使影视库索引存在集号污染，追踪作品仍可能正常播放 | 代码已证 + 生产实测一致 |

**一句话根因**：详情页把“能否播放”绑定在“是否追踪/追踪已获取”上，而播放接口对未追踪条目回退到“影视库季集号索引”；同时扫描器对无法解析的剧集文件名默认写入第 1 集，导致“UI 无入口”和“索引把整季折叠到 E01”两类问题同时出现。

---

## 1. 现象与代码证据链

### 1.1 电影：接口能播，但详情页不显示播放

**生产实测（任务单提供，本次未连生产复核）**：未追踪电影《修罗雪姬》TMDB 2487，详情只有“获取”；`/api/show/play-target` 返回 `ok`，1 个版本，Range 请求返回 206。

**代码证据**：

1. `getDetailView` 对电影只查工作流追踪状态：
   - `apps/web/lib/title-hub.ts:282-285` 从 `listTrackedSeasonStates(scope)` 找该 TMDB ID 的追踪状态。
   - `apps/web/lib/title-hub.ts:286-294` 仅当 `movieState` 存在（已追踪）时计算 `obtained` 和 `state`。
   - `apps/web/lib/title-hub.ts:300-307` 未追踪电影走 `untrackedMovie()`，**固定返回 `state="untracked", obtaining=false, obtained=false`**。
   - `apps/web/lib/title-hub.ts:326-345` `MovieHubView` 本身只有 `state/obtained` 布尔值，没有影视库索引信息。
2. 详情页播放按钮的渲染条件只认追踪状态：
   - `apps/web/app/show/[tmdbId]/page.tsx:406`：`{view.state === "acquired" || view.obtained ? <ShowPlayTargetTrigger ...> : null}`。
   - 对未追踪电影，`state === "untracked"` 且 `obtained === false`，条件恒为假；因此只渲染 `RequestTrackButton`（“获取”），见 `apps/web/app/show/[tmdbId]/page.tsx:428-435`。
3. 播放解析接口并不要求“已追踪”：
   - `packages/workflow/src/execution/play-target.ts:312-314` 先取追踪状态与 `verifiedFileIds`。
   - `packages/workflow/src/execution/play-target.ts:335-345`：当追踪路径没有解析到可播放版本时，调用 `findIndexedLibraryEpisodes`，按 `accountId + scopeStorageId + tmdbId/mediaType` 回退查询影视库。
   - `packages/workflow/src/execution/play-target.ts:177-208`：电影查询会把 `item` 下所有季/集作为候选，不按集号过滤；因此只要 `library_media_items.tmdb_id = 2487` 且存在 active 文件，接口即可返回 `ok`。
   - `apps/web/features/player/components/show-play-target-trigger.tsx` 点击后才请求 `/api/show/play-target`，播放链路复用现有 `MediaryPlayerModal` / `buildPlayStreamUrls` / 投送模式决策。

**结论（已证）**：
- 这是**入口可见性/数据源耦合缺陷**，不是文件索引缺失，也不是 Range/直链链路故障。
- `play-target` 的 `ok + 1 版 + Range 206` 说明该文件已入库且可读取；详情页只因为“未追踪”而隐藏按钮。
- 不能简单把未追踪电影在页面上改成“已入库”：否则会混淆业务状态；应让“播放入口”由播放解析能力决定，或增加独立的“可播放性”查询。

---

### 1.2 电视剧：未追踪无入口 + 索引把 25 集折叠到 E01

#### 1.2.1 为什么未追踪电视剧详情“无播放”

1. `getTitleHubView` 的季/集数据结构来自追踪状态与 TMDB 目标季：
   - `apps/web/lib/title-hub.ts:167-175` 只取本账号/工作区范围内的追踪状态。
   - `apps/web/lib/title-hub.ts:197-202` 季号集合 = TMDB 目标季 ∪ 追踪季。
   - `apps/web/lib/title-hub.ts:205-239`：有追踪状态时用 `getTrackedSeasonStatusView` 生成集数格；**没有追踪状态时只生成 `tracked:false, obtainedCount:0, episodes:[]`**。
2. `SeasonRow` 对未追踪季只渲染摘要和“获取”按钮：
   - `apps/web/features/acquisition/components/season-row.tsx:283-295`：`if (!season.tracked)` 直接返回 `SeasonRowSummary + RequestSeasonButton`，**不会渲染 `SeasonEpisodeGrid`**。
   - `apps/web/features/acquisition/components/season-row.tsx:175-194`：只有 `episode.displayState === "obtained"` 的单元才渲染 `ShowPlayTargetTrigger`。
   - `apps/web/features/acquisition/components/season-row.tsx:334-341`：`SeasonEpisodeGrid` 只在已追踪分支内出现。
3. 结果：未追踪电视剧即使影视库中已有索引文件，详情页也没有任何可点击的集数格；TV 页头也没有全局“播放”按钮（仅电影有 `MovieHub` 的播放按钮）。

**结论（已证）**：未追踪电视剧无播放入口是当前 UI 结构的必然结果，不是《西游记》独有特例。

#### 1.2.2 为什么 S01E01 返回 25 个版本而 E02 为空

**生产实测（任务单提供）**：未追踪《西游记》1986 TMDB 13923，S01E01 返回 25 个版本，首条 `1986.西游记-22四探无底洞.mp4`，包含 `1986.西游记-15斗法降三怪.mp4` 等；E02 为空。

**关键代码路径**：

1. 扫描器先识别单集号：
   - `packages/workflow/src/library/library-scanner.ts:369-375` 调用 `identifyMediaFile({ fileName: file.name, libraryType })`。
   - `packages/workflow/src/domain/media-identification-engine.ts:69-78` 调用 `episodeCodeFromFileName(fileName, seasonNumber)`；只有解析出 `SxxExx` 才给 `episodeNumber` 赋值，否则保持 `null`。
2. `episodeCodeFromFileName` 的解析顺序与边界：
   - `packages/workflow/src/domain/episode-code.ts:140-155`：依次尝试标准 `SxxExx`、中文“第N季+集号”、中文“第N集”、Anime 短横线、方括号数字、EP 标记、行首裸数字。
   - 对 `1986.西游记-22四探无底洞.mp4`：
     - 无 `SxxExx`；
     - 无“第N季/第N集”；
     - **Anime 短横线正则要求横线两侧有空白**：`packages/workflow/src/domain/episode-code.ts:98-107` 使用 `/(?:^|\s+)-\s+(\d{1,4}).../`，而文件名是紧凑的 `-22四`，不匹配；
     - 无方括号数字、无 `EP`；
     - 行首裸数字模式 `packages/workflow/src/domain/episode-code.ts:83-91` 不匹配（`1986` 后不是画质/容器/空白+横线），且 `isValidEpisodeNumber` 会把 1900–2099 的年份排掉（同文件 `10-20` 行附近）。
   - 因此该文件名返回 `null`。该判断可由 `packages/workflow/tests/domain/episode-code.test.ts` 现有正反例交叉印证：测试覆盖 ` - 02 `、`[05]`、`EP04`、`第1050集`，但没有覆盖“年份开头 + 紧凑 `剧名-集号+中文标题`”。
3. **最危险的一步：无法解析时默认第 1 集**：
   - `packages/workflow/src/library/library-scanner.ts:475-477`：`let epNum = identified.episodeNumber ?? 1;`
   - `packages/workflow/src/library/library-scanner.ts:480-487`：仅当 `parsedEpCode` 非空时才覆盖 `seasonNum/epNum`；解析为 `null` 时保留默认 `epNum = 1`。
   - `packages/workflow/src/library/library-scanner.ts:500-506`：生成 `episodeId = ep_${season.id}_e${epNum}_${fileIdHash}` 并写入 `library_episodes.episode_number`。
   - 所以只要《西游记》这组文件都落入相同的第 1 季且解析失败，**25 个不同文件都会成为 `episode_number = 1` 的 25 行**，而不是 E01–E25。
4. 未追踪播放回退只按季/集号过滤：
   - `packages/workflow/src/execution/play-target.ts:183-200`：先按 `season_number` 选季，再按 `episode.episodeNumber === parsed.episodeNumber` 过滤集。
   - `packages/workflow/src/execution/play-target.ts:201-207`：只排除 `missing` / `tombstoned`，其余全部进入 active。
   - 因此查询 S01E01 会收集该季 `episode_number = 1` 的全部 25 行；查询 S01E02 找不到 `episode_number = 2`，返回空/不可播。
5. 首个版本为什么是 `-22四探无底洞`：
   - `packages/workflow/src/execution/play-target.ts:100-112` 的排序规则是：`isDefault` 优先 → 分辨率降序 → 体积降序 → `versionTag` → 文件名 → `fileId`。
   - 若 25 个文件均未显式标记默认版本、分辨率相同或为空，则体积最大的文件排第一。`-22` 排在第一**并不意味着解析成了第 22 集**，只是排序结果；需要 SQL 查 `size_bytes/resolution/is_default_version` 才能确认具体排序字段（待查）。
6. 与已追踪作品的分叉：
   - `packages/workflow/src/execution/play-target.ts:312-333`：已追踪路径按 `episodeCode` 找到 `verifiedFileIds`，再用 `findEpisodeByStorageFile(storageId, fileId)` 反查 `library_episodes`；**这条路径不校验 `episode_number`**。
   - 因此《凡人修仙传》S01E16 只要追踪状态有已验证的 fileId 且影视库有对应 fileId 行，就能播；即使扫描器曾把该文件索引成 E01，也不会影响已追踪路径。这与“已追踪能播、未追踪错播/无入口”的实测完全一致。

**结论（代码可证 + 生产现象高度一致）**：
- 《西游记》E01 的 25 个版本不是“25 个合法版本”，而是**解析失败后默认集号造成的索引折叠**。
- E02 为空是同一根因的直接副作用。
- 精确到库内每一行的 `episode_number`、`season_number`、文件数量，仍需通过下面的只读 SQL 复核；本文不把生产库未查询结果冒充已查事实。

---

## 2. 已证事实、生产实测与待查项

| 类别 | 内容 | 状态 |
| :--- | :--- | :--- |
| 代码已证 | 未追踪电影在 `MovieHubView` 固定 `untracked/obtained=false`，播放按钮条件为假 | 已证 |
| 代码已证 | 未追踪电视剧季 `episodes: []`，`SeasonRow` 未追踪分支不渲染集数网格/播放按钮 | 已证 |
| 代码已证 | `play-target` 在追踪路径无结果时会回退查 `library_media_items`，电影不按集号过滤，TV 按 `episode_number` 过滤 | 已证 |
| 代码已证 | `episodeCodeFromFileName` 不识别 `1986.西游记-22四探无底洞.mp4`（紧凑短横线不匹配；年份开头被过滤） | 已证 |
| 代码已证 | 扫描器 `episodeNumber ?? 1`，解析失败时 TV 文件默认写为第 1 集 | 已证 |
| 代码已证 | 已追踪路径按 `fileId` 反查，不依赖 `episode_number`；未追踪回退依赖 `episode_number` | 已证 |
| 代码已证 | 增量扫描对已有 `storageId+fileId` 直接跳过（`library-scanner.ts:339-357`）；孤儿清理只按 `file_id` 集合比对（`sqlite-media-library-reconcile.ts:165-181`） | 已证 |
| 代码已证（潜在风险） | 追踪状态存在 `verifiedFileIds` 但尚无索引行时，`activeEpisodes` 为空会继续走未追踪回退；若库中另有同集索引，可能绕过 `not_indexed` 播到别的文件 | 已证逻辑，是否线上发生待查 |
| 生产实测 | 2487 详情只有“获取”，`play-target` `ok` 1 版，Range 206 | 任务单提供，本次未复测 |
| 生产实测 | 13923 详情无播放；S01E01 25 版，首条 `-22`，含 `-15`；E02 空 | 任务单提供，本次未复测 |
| 生产实测 | 已追踪《凡人修仙传》S01E16 可播放 | 任务单提供，本次未复测 |
| 待查 | 2487 在哪些 `library_media_items`/`library_episodes` 行、状态是否 active、是否多库重复 | 用只读 SQL 复核 |
| 待查 | 13923 的 25 行是否全部 `season_number=1, episode_number=1`，是否存在重复 fileId、不同集号混合、大小排序字段 | 用只读 SQL 复核 |
| 待查 | 13923 是否所有文件名都解析失败；是否有部分文件被识别为其它集号 | 用只读 SQL + 解析器 dry-run 复核 |
| 待查 | 生产实际请求是否携带 `t=tv/movie` 与正确 `w` 工作区范围；是否存在跨盘同名 TMDB 条目 | 用页面 URL/日志脱敏核对 |
| 待查 | 13923 条目是由 TMDB 刮削还是手动绑定，`review_status` 是否 `needs_review` | 用只读 SQL 复核 |

---

## 3. 脱敏只读 SQL 与复现步骤

> **安全约束**：以下命令仅为复现方法，**不要**把真实数据库路径、账号、Cookie、主机地址写入文档或工单；只在本机终端执行，输出如需附件请先脱敏。所有 SQL 都使用 `-readonly` / `PRAGMA query_only=ON`，不写库。

### 3.1 只读 SQL（SQLite）

先在只读 shell 中打开：

```bash
sqlite3 -readonly "<MEDIARY_DB>"
```

会话内再设只读保护：

```sql
PRAGMA query_only = ON;
```

#### A. 电影 TMDB 2487：确认“索引存在但 UI 未显示”

```sql
-- 1) 找媒体项与库归属（不输出路径、账号等敏感字段）
SELECT m.id AS media_item_id, m.library_id, m.media_type, m.tmdb_id,
       m.title, m.release_year, m.review_status
FROM library_media_items m
WHERE m.tmdb_id = 2487;

-- 2) 确认季/集与 active 文件数量
SELECT m.tmdb_id, m.title, s.season_number,
       COUNT(e.id) AS episode_rows,
       SUM(CASE WHEN e.status = 'active' THEN 1 ELSE 0 END) AS active_rows
FROM library_media_items m
JOIN library_seasons s ON s.media_item_id = m.id
LEFT JOIN library_episodes e ON e.season_id = s.id
WHERE m.tmdb_id = 2487
GROUP BY m.id, m.tmdb_id, m.title, s.season_number;

-- 3) 只输出文件名摘要与状态，不输出 storage/file 全量标识
SELECT s.season_number, e.episode_number, e.status,
       substr(e.file_name, 1, 80) AS file_name_sample,
       e.size_bytes, e.resolution, e.is_default_version
FROM library_media_items m
JOIN library_seasons s ON s.media_item_id = m.id
JOIN library_episodes e ON e.season_id = s.id
WHERE m.tmdb_id = 2487
ORDER BY s.season_number, e.episode_number;
```

#### B. 电视剧 TMDB 13923：确认 E01 折叠与 E02 为空

```sql
-- 1) 每季/每集的版本行数分布（关键：应看到 E01=25 或接近 25）
SELECT s.season_number, e.episode_number,
       COUNT(*) AS version_rows,
       COUNT(DISTINCT e.file_id) AS distinct_files,
       MIN(e.status) AS min_status, MAX(e.status) AS max_status
FROM library_media_items m
JOIN library_seasons s ON s.media_item_id = m.id
JOIN library_episodes e ON e.season_id = s.id
WHERE m.tmdb_id = 13923
GROUP BY s.season_number, e.episode_number
ORDER BY s.season_number, e.episode_number;

-- 2) 列出 E01 的全部文件名摘要与排序相关字段
SELECT e.id, e.episode_number, e.status,
       substr(e.file_name, 1, 100) AS file_name_sample,
       e.resolution, e.size_bytes, e.version_tag, e.is_default_version
FROM library_media_items m
JOIN library_seasons s ON s.media_item_id = m.id
JOIN library_episodes e ON e.season_id = s.id
WHERE m.tmdb_id = 13923
  AND s.season_number = 1
  AND e.episode_number = 1
ORDER BY e.is_default_version DESC,
         COALESCE(e.size_bytes, 0) DESC,
         e.file_name ASC
LIMIT 40;

-- 3) 检查同一 binding 下是否已有重复 file_id / 重复行
SELECT e.binding_id, e.file_id, COUNT(*) AS rows_per_file
FROM library_media_items m
JOIN library_seasons s ON s.media_item_id = m.id
JOIN library_episodes e ON e.season_id = s.id
WHERE m.tmdb_id = 13923
GROUP BY e.binding_id, e.file_id
HAVING COUNT(*) > 1;
```

#### C. 对比已追踪路径（凡人修仙传 / 西游记）

```sql
-- 查看某 TMDB 作品对应的追踪季与分集状态 payload（仅用于确认是否 tracked；
-- 不要把 payload 中的任何路径/凭据信息复制到外部文档）
SELECT mt.id AS media_title_id, ts.id AS tracked_season_id,
       ts.connected_storage_id, json_extract(mt.payload, '$.tmdbId') AS tmdb_id,
       json_extract(mt.payload, '$.type') AS media_type,
       json_extract(ts.payload, '$.season.seasonNumber') AS season_number
FROM media_titles mt
JOIN tracked_seasons ts ON ts.media_title_id = mt.id
WHERE json_extract(mt.payload, '$.tmdbId') IN (13923, 2487);
```

> 若数据库版本中 `media_titles.payload` 的字段名不同，以实际 schema/代码为准；该查询只读且不输出任何敏感字段。生产执行前建议先用 `SELECT payload` 在**本机终端**确认结构，不要将原始 payload 贴入文档。

### 3.2 复现步骤（本地/测试环境）

1. **电影入口 vs 接口**：
   - 用具备 `media:detail` 与 `media:play` 的测试账号打开 `<APP_BASE_URL>/show/2487?t=movie`。
   - 观察：详情页只有“获取/追踪”，没有播放按钮。
   - 在同一会话调用：
     ```bash
     curl -sS -b '<SESSION_COOKIE>' \
       '<APP_BASE_URL>/api/show/play-target?tmdbId=2487&mediaType=movie&w=<STORAGE_ID>'
     ```
   - 预期：接口返回 `status: "ok"`、`versions.length = 1`（或索引中的版本数）；这证明可播放性与 UI 条件不一致。
2. **电视剧错误索引**：
   - 打开 `<APP_BASE_URL>/show/13923?t=tv`，观察未追踪、无集数网格/无播放按钮。
   - 调用：
     ```bash
     curl -sS -b '<SESSION_COOKIE>' \
       '<APP_BASE_URL>/api/show/play-target?tmdbId=13923&mediaType=tv&season=1&episode=1&w=<STORAGE_ID>'
     curl -sS -b '<SESSION_COOKIE>' \
       '<APP_BASE_URL>/api/show/play-target?tmdbId=13923&mediaType=tv&season=1&episode=2&w=<STORAGE_ID>'
     ```
   - 预期：E01 返回 25 个版本（首条由排序规则决定，可能为 `-22`），E02 返回 `not_indexed`/空版本；结合只读 SQL 可确认 25 行都在 `episode_number=1`。
3. **解析器最小复现（不连接生产）**：
   - 在本地单元测试或 Node REPL 中调用 `episodeCodeFromFileName("1986.西游记-22四探无底洞.mp4", 1)`，当前应返回 `null`。
   - 调用 `identifyMediaFile({ fileName: "1986.西游记-22四探无底洞.mp4", libraryType: "tv" })`，当前 `episodeNumber` 为 `null`，扫描层随后将其落成 `1`。
4. **已追踪正常路径**：
   - 追踪状态存在 `S01E16` 且 `verifiedFileIds` 非空时，`resolvePlayTarget` 走 `findEpisodeByStorageFile`；只要该 fileId 有 active 索引行即可播放，用于对照“追踪路径不依赖集号”。

---

## 4. 优先复用与保守防错播方案

### 4.1 优先复用（不新造播放器/解析器）

1. **播放链路全部复用现有设施**：
   - 详情页已使用 `ShowPlayTargetTrigger`（`apps/web/features/player/components/show-play-target-trigger.tsx`），点击后按需请求 `/api/show/play-target`，再复用 `MediaryPlayerModal`、`buildPlayStreamUrls`、`resolveDeliveryMode`、`/api/strm/play`。
   - **不建议**在详情页 SSR 阶段把每个文件/pickCode 全量下发，也不建议新建独立播放器接口；继续复用 `/api/show/play-target` 可保留字幕、直链/代理、投送模式锁定与 Range 支持。
2. **统一“可播放性”判定入口**：
   - 电影：详情页的“播放”按钮不再只看 `state === "acquired" || obtained`，而应能识别“存在已入库可播放索引”。可通过服务端轻量查询（按 `scope + tmdbId + mediaType` 查 library item/active episode）或页面上的按需按钮触发 `play-target` 决定；未追踪状态本身不应阻止播放。
   - 电视剧：对未追踪季，至少要能在季/集层面获得“已入库可播”信息，或在“获取/未追踪”之外提供“播放已入库文件”入口；**入口展示仍应以后端解析结果为准**，不要仅靠文件名猜测前端渲染。
3. **保持追踪路径优先**：
   - `verifiedFileIds` 是已追踪作品最强关联；继续优先按 `(storageId, fileId)` 反查，不能因为新增未追踪入口而破坏《凡人修仙传》这类已追踪播放路径。
   - 追踪路径和未追踪回退应在返回结果中可区分（例如内部 reason/source），便于排查“播的是追踪文件还是库索引文件”。

### 4.2 保守防错播（必须先修索引，再放开入口）

1. **禁止把“解析失败”默认当作第 1 集**：
   - `library-scanner.ts:477` 的 `episodeNumber ?? 1` 对电影可以接受（电影查询不按集号），对 TV/anime 是错误的默认值。
   - 建议扫描时区分：
     - `exact`：标准 `SxxExx`、明确 `第N集`、可靠裸集号等；
     - `candidate`：新增保守规则解析出的候选；
     - `ambiguous`：多个候选或语境不足；
     - `unmatched`：无法可靠确定。
   - 未解析的 TV/anime 文件不要写入 `episode_number=1` 参与可播查询；可写入 `episode_number=0` 并使用 `parse_status='unmatched'`（或新增 nullable/状态列），在影视库标为待复核，**绝不参与 `play-target` 的未追踪回退**。
2. **新增解析规则必须窄而可审计**：
   - 仅针对能明确证明集号语义的紧凑形式，例如 `剧名-22四探无底洞` 中横线后数字位于标题/扩展名前，并做多重排除：年份（1900–2099）、分辨率（480/576/720/1080/2160/4320）、多候选数字、季节/日期/版本号。
   - 解析规则应只作为“候选/精确”判定的一层，不应把任意“名字里出现的数字”当集号；对“年份开头 + 紧凑中文文件名”应单独加测试，确保不会把 `1986` 当集号。
   - 可选增强：结合 TMDB 季集标题/集数范围做二次校验（例如文件名中“四探无底洞/斗法降三怪”与 TMDB 集标题比对），但**校验失败应降级为待确认，不能猜**。
3. **查询侧加最后一道护栏**：
   - 未追踪回退查询 `episodesFromLibraryItem` 除 `episodeNumber` 外，应只接受 `parse_status=exact/candidate` 且置信度达标的行；对 `ambiguous/unmatched` 直接返回 `not_indexed` 或“需修复索引”。
   - 增加“单集异常多版本”检测/日志：同一 `(media_item, season, episode)` 出现大量版本且文件名含不同集号候选时，不应静默作为 25 个正常版本返回；至少标记索引异常，前端提示重扫/修复，而不是自动播放首条。
   - **修复一个潜在错播路径**：当追踪状态有 `verifiedFileIds` 但 `activeEpisodes` 为空（尚未索引）时，当前代码仍会进入未追踪回退（`play-target.ts:321-345`）。建议只有 `tracked.fileIds.length === 0` 时才允许回退；有追踪文件但未索引时直接返回 `not_indexed`，避免用库中的其他同集文件替代追踪到的文件。
   - 动漫与绝对集数：当前 `play-target.ts:390-393` 对 anime 仅在“找不到”时换提示语，仍会按集号命中候选；在无季/绝对集数映射时不能把同号文件当精确集，应维持保守 `not_indexed`，除非有明确映射证据。

---

## 5. 索引修复、验证与回滚

### 5.1 为什么不能只“重新扫描一次”

当前扫描/清理有两个特性会使旧错误行残留：

1. **增量快速路径**：`packages/workflow/src/library/library-scanner.ts:339-357`，只要 `storageId + fileId` 已存在且文件名/路径未变，就直接 `continue`，不会重新解析 `episode_number`。
2. **全量扫描也不会清掉旧行**：`forceFullScan` 重新解析后，新行若使用修正后的 `episodeId = ep_<season>_e<new>_<hash>`，会成为新主键行；而 `reconcileBindingEpisodes` 只按 `file_id` 是否在本次发现集合中清理（`sqlite-media-library-reconcile.ts:165-181`），同一个 fileId 仍“存在”，旧 `episode_number=1` 行不会被视为孤儿，反而可能与新行并存。
3. **重复 fileId 的次生风险**：`findEpisodeByStorageFile`（`sqlite-media-library.ts:733-737`）按 `storage_id + file_id` 查询，未排序也无唯一约束保护；重复行可能让已追踪路径拿到任意一行，造成版本列表重复或状态不一致。

### 5.2 建议修复流程（保守、可回滚）

1. **只读盘点**：执行 3.1 的 SQL，导出受影响行（尤其是 `id, binding_id, season_id, episode_number, file_id, file_name, status`）到临时审计表/本地脱敏清单；确认影响范围（例如 13923 的 25 行，2487 的 1 行/多版本）。
2. **在线备份**：使用 SQLite 备份机制（如 `sqlite3 "<MEDIARY_DB>" ".backup '<BACKUP_PATH>'"` 或 `better-sqlite3` 的 backup API）生成一致性备份，并记录备份校验信息；同时在库内创建 `library_episodes_repair_backup` 审计表，保存待修改行的旧值和修复批次号。
3. **迁移字段**：为 `library_episodes` 增加解析可信度字段（例如 `parse_status TEXT NOT NULL DEFAULT 'legacy'`、`parse_confidence INTEGER`、可选 `parse_reason`）。通过现有 `sqlite-migrations.ts` 的 `ensureColumns`/版本化迁移方式落地；旧数据默认 `legacy`，在修复前**不给未追踪回退使用**。
4. **事务化修复**：
   - 解析器升级后，优先用确定性函数逐条重算受影响的 TV/anime 行；
   - 只对 `exact/candidate` 且通过集数范围/标题校验的行更新 `season_id/episode_number/id`（或采用“停用旧行 + 插入唯一新行”的映射，但必须保证同一 `(storage_id,file_id)` 只有一个 active 行；更推荐原地修正，避免重复 fileId）；
   - `ambiguous/unmatched` 行改为待复核/不可播，不猜集号；
   - 每个 binding/批次使用事务，失败整体回滚。
5. **修复后验证**：
   - 13923：每季/每集分布应为 E01–E25 各 1 行（或该集合法多版本），无 `episode_number=1` 的 25 行异常；`COUNT(*)` 与 `COUNT(DISTINCT file_id)` 一致；`play-target S01E01/S01E02` 各只返回对应集文件，E02 不为空。
   - 2487：播放按钮出现，`play-target` 仍返回 1 个版本且文件可 Range 访问。
   - 凡人修仙传 S01E16：已追踪路径不受影响，仍可播且版本不重复。
   - 检查其它未追踪剧集/动漫索引分布，确认没有新的“全季折叠到 E01”；对 `legacy/unmatched` 统计并给出重扫提示。
6. **回滚方案**：
   - 首选：停止服务后从步骤 2 的 CPU 一致性备份恢复整个 SQLite 文件（需先确认 WAL/备份一致性）；
   - 次选：事务失败时自动回滚；已提交但需回退时，用 `library_episodes_repair_backup` 中的旧值按主键恢复，并删除本次新增的修正行（需在维护窗口/停写状态下执行）；
   - **不要删除网盘原文件**，索引修复只改数据库；回滚不涉及远端文件系统。

### 5.3 修复优先级

1. **P0 防错播**：新增 `parse_status`/置信度并把未解析的 TV/anime 排除出未追踪回退；修复“追踪有 fileId 但未索引仍回退”的路径。
2. **P0 索引修复**：先修复 13923（25 行折叠）及同类受污染条目；不能只靠普通重扫。
3. **P1 入口修复**：电影/未追踪 TV 的播放入口改为“解析能力驱动”；入口展示与 `/api/show/play-target` 同源，避免 UI 与接口再次分叉。
4. **P2 解析增强**：保守加入紧凑中文集号规则并补测试；再评估是否需要第三方解析器。

---

## 6. 权限、范围与交叉影响

| 维度 | 现状 | 修复时要求 |
| :--- | :--- | :--- |
| 页面权限 | `/show/[tmdbId]` 需 `media:detail`（`page-permission-table.ts:38`） | 新增入口仍只在详情页权限内展示；不应让无 `media:detail` 用户直接访问详情 |
| 播放接口权限 | `/api/show/play-target` 使用 `requirePermission(request, "media:play")`（`route.ts:39`），并登记于 `route-permission-table.ts:76` | 继续复用该接口；前端隐藏按钮不能替代服务端 `media:play` 校验；无权限用户调用应返回 401/403 |
| 投送模式 | `isPlaybackModeLocked` / `shouldHonorDeliveryPreference` 依据 `storage:browse_any` 等锁定标准成员的会话覆盖（`playback-mode-policy.ts`）；路由计算 `resolveDeliveryMode` | 不改写权限策略；普通成员不能通过新增入口绕过投送锁定 |
| 工作区/网盘范围 | `resolvePlayTarget` 使用 `scope.connectedStorageId`，`findIndexedLibraryEpisodes` 跳过不匹配 binding 的库（`play-target.ts:210-240`） | 新查询必须沿用同一 `scope`；注意无 binding 的库在代码中可能不受 storage 过滤，应验证跨盘不串库 |
| 追踪 vs 未追踪 | 追踪状态、影视库索引是两套数据；已追踪播放依赖 `verifiedFileIds`，未追踪依赖季集号 | 不要把未追踪内容自动变成追踪状态；播放来源应可区分，避免“播放成功”与“已入库/已追踪”语义混淆 |
| 动漫/绝对集数 | 动漫与 TV 共用 `mediaType`，库表 `media_type` 仅 `movie/tv`；解析失败同样默认第 1 集 | 动漫应更严格：无明确季/集映射时返回 `not_indexed`；后续绝对集数映射应走 TMDB 集组/显式映射，不能靠数字猜 |
| 多版本 | 同一集可有多个版本（`isDefaultVersion`/resolution/size 排序） | 保留合法多版本；但“25 个不同集号文件全挤在 E01”应视为异常，不能与合法多版本混为一谈 |
| 扫描与 SSR 性能 | 详情页已有 streaming/Suspense；大量季/集逐个查库会增加加载成本 | 若为详情页补可播性，优先做批量/聚合查询或点击时解析，避免 N+1 串行查询；继续复用客户端 `ShowPlayTargetTrigger` 按需请求 |
| 存量数据/兼容 | `library_episodes.episode_number` NOT NULL；旧行 `legacy` | 迁移需幂等、可回滚；修复不改变文件状态与网盘内容；旧客户端/旧字段保持兼容 |

---

## 7. 回归矩阵

| # | 场景 | 预期行为 | 验证点 |
| :--- | :--- | :--- | :--- |
| 1 | 未追踪电影，影视库有 1 个 active 文件（2487） | 详情页出现播放入口；点击 `/api/show/play-target` 返回 `ok` 1 版；Range/直链可用 | UI 不再依赖 `state==="acquired"`；接口仍走 `media:play` |
| 2 | 未追踪电影，影视库无文件 | 不出现播放入口，只保留“获取/追踪”；直接调接口返回 `not_indexed` | 不把“未追踪”误判为“可播放” |
| 3 | 已追踪已获取电影 / 追踪中替换旧文件 | 已获取正常播放；获取中仍显示获取中，旧文件可按既有策略返回/提示 | 不破坏追踪状态与替换语义 |
| 4 | 已追踪未索引文件（有 `verifiedFileIds`，库无行） | 返回 `not_indexed`，**不**回退到别的同集索引文件 | 修复当前回退绕过风险；版本列表不混入未验证文件 |
| 5 | 已追踪《凡人修仙传》S01E16 | 仍能正常播放，且版本不重复 | 追踪 fileId 优先路径回归 |
| 6 | 未追踪 TV 索引正确（E01/E02 各一文件） | 详情/季行可进入对应集播放；E01 只含 E01，E02 只含 E02 | 修复后 `episode_number` 精确匹配 |
| 7 | 未追踪 TV 索引污染（西游记 25 文件均 E01） | 修复前不静默返回 25 个 E01 版本/不播错；修复后 E01=对应文件、E02 不为空 | `parse_status` 排除 unmatched/ambiguous；索引修复后分布正确 |
| 8 | 紧凑中文集号文件名 `1986.西游记-22四探无底洞.mp4` | 正确解析为 S01E22（若采用保守规则）；若不确定则标待复核而非 E01 | 新增解析正例；同时验证 `1986` 不会误当集号 |
| 9 | 年份/分辨率/多数字干扰文件名 | 不允许被误判为集号（如 `Show-2024`、`Movie-1080p`、`Show-01-02`） | 解析器负例/歧义用例 |
| 10 | 合法多版本（同集 1080p/4K 等） | 保留全部版本并沿用默认排序；默认版/分辨率/体积规则不回归 | `sortPlaybackVersions` 单测 |
| 11 | 权限：无 `media:detail` / 无 `media:play` | 页面不可见/接口 401/403；有 `media:detail` 无 `media:play` 时不能通过接口播放 | 路由鉴权清单与权限测试 |
| 12 | 工作区隔离：另一 `w` 网盘 | 不返回当前盘外的索引文件；无匹配返回 `not_indexed` | `scopeStorageId` 过滤回归 |
| 13 | 投送模式：普通成员 vs 可浏览全部盘账号 | 普通成员仍被 `playback-mode-policy` 锁定；不因新增入口改变 | 现有 policy 单测 |
| 14 | 增量扫描 / 全量扫描 / 修复迁移 | 增量扫描不跳过需重解析的异常行；全量扫描不产生重复 fileId；修复事务可回滚 | 扫描测试 + SQL 重复检查 |
| 15 | 文件缺失/墓碑/整理中 | 返回 `missing_file` 或 `organizing`，不误播旧缓存 | 既有 play-target 状态测试 |

---

## 8. Jellyfin / Plex 与第三方解析库对比及成本适配

### 8.1 官方媒体服务器做法（规范层面）

- **Jellyfin**：官方剧集文档要求按剧集/季目录组织，并对单集使用明确的季集标记；多集文件支持 `S01E01-E02` 一类区间写法（任务单已查官方文档）：
  - https://jellyfin.org/docs/general/server/media/shows/
  - 其媒体库/元数据文档：https://jellyfin.org/docs/general/server/metadata/
- **Plex**：官方 TV 命名文档强调目录与文件名中的明确季集标识（`SxxExx` / `s01e01`，多集使用 `s01e01-e02` 等），并说明命名不规范会导致匹配失败或错误匹配：
  - https://support.plex.tv/articles/naming-and-organizing-your-tv-show-files/

**可借鉴的工程原则**（不把外部实现细节当成本项目事实）：
1. **显式季集优先**：优先从文件名/目录读取明确的季集 token；不要把“解析失败”补成第 1 集。
2. **不确定就不映射**：媒体服务器遇到无法可靠识别的文件通常会留在未匹配/待识别状态，而不是猜测后绑定到某个剧集；这与本项目“保守防错播”的方向一致。
3. **多集区间是一等语法**：`S01E01-E02` 应与单集区分，不能把区间或紧凑写法拆错。
4. **目录上下文与文件名互为补充**：季目录可提供季号，但本项目扫描已将 `seriesDirName`/`parentDirName` 纳入识别，仍需防止文件名中的年份/集号被误读。

### 8.2 第三方文件名解析库

| 方案 | 能力 | 适配成本 | 风险/建议 |
| :--- | :--- | :--- | :--- |
| 现有项目 `episodeCodeFromFileName`（自研） | 已支持 `SxxExx`、中文 `第N季/第N集`、Anime ` - 02 `、`[05]`、`EP04`、裸集号等；零新增依赖 | **最低**；只需补保守规则与单测 | 需增加 `parse_status/confidence` 和失败不默认第 1 集；推荐作为主方案 |
| [Anitomy](https://github.com/erengy/anitomy)（C++ 动漫文件名解析器，mpv 等生态使用） | 对动漫发布组、集号、版本、季/集 token 经验丰富；适合作为离线解析基准/校验器 | 高：需引入 native/绑定或移植，跨平台/容器构建成本高，且项目当前无此依赖 | 不建议为本次单点缺陷直接引入运行时依赖；可离线批量比对修复规则，评估维护状态与许可证 |
| [GuessIt](https://github.com/guessit-io/guessit)（Python） | 规则丰富，支持剧集/电影/版本等；社区成熟 | 中高：需 Python 运行时/子进程或服务化，部署镜像与调用链复杂度上升 | 适合离线审计/修复脚本或未来批量导入管线；不建议放进请求期播放解析链路 |
| 其他 JS/TS 解析库 | 轻量集成可能较易 | 中：需核验维护状态、许可证、误判率和包体 | 若采用必须固定版本、离线测试集回归；当前问题用本地小规则即可覆盖，优先不新增依赖 |

### 8.3 成本适配结论

- **最小改动、最低风险**：先修本项目解析器的“失败默认第 1 集”和“未解析参与回退”，再补一条针对紧凑中文集号的保守规则，配套单测与只读 SQL 修复脚本；无需引入 Jellyfin/Plex 或第三方解析库。
- **何时考虑第三方库**：当需要批量导入大量动漫/多语言命名、现有规则维护成本显著上升，或需要对存量库做离线审计时，可把 Anitomy/Guessit 作为**离线修复/校验工具**，而不是运行时强依赖；接入前需确认许可证、镜像体积、跨平台构建与误判回归。
- **架构对齐**：外部媒体服务器的核心经验不是“更激进的猜测”，而是“显式命名优先 + 无法匹配则不绑定”；本项目的播放入口与索引修复应采用同一原则。

---

## 9. 建议的下一步（仅供后续任务排期，不在本次修改）

1. 先执行 3.1 只读 SQL，确认 2487/13923 的库内真实行分布与重复情况（特别是 13923 是否 25 行全部 E01）。
2. 在独立变更中实现 `parse_status`/置信度字段与扫描器“未解析 TV/anime 不默认 E01”的护栏；同时阻止“追踪有 fileId 但未索引时回退到任意库文件”。
3. 做一次性、事务化、带备份与审计表的索引修复；修复后逐项跑 7 回归矩阵。
4. 再修改详情页：电影与未追踪 TV 的播放入口以 `/api/show/play-target` 的可播放性为准，复用现有 `ShowPlayTargetTrigger`，不新增播放器/不改变追踪状态。
5. 最后补紧凑中文集号解析正反例测试，并保留“歧义/年份/分辨率不猜”的负例门禁。

---

### 参考来源

- 项目源码：`apps/web/lib/title-hub.ts`、`apps/web/app/show/[tmdbId]/page.tsx`、`apps/web/features/acquisition/components/season-row.tsx`、`packages/workflow/src/execution/play-target.ts`、`packages/workflow/src/library/library-scanner.ts`、`packages/workflow/src/domain/episode-code.ts`、`packages/workflow/src/domain/media-identification-engine.ts`、`packages/workflow/src/persistence/sqlite/sqlite-media-library-reconcile.ts`
- Jellyfin 官方剧集命名文档：https://jellyfin.org/docs/general/server/media/shows/
- Jellyfin 官方元数据文档：https://jellyfin.org/docs/general/server/metadata/
- Plex 官方 TV 文件命名文档：https://support.plex.tv/articles/naming-and-organizing-your-tv-show-files/
- Anitomy：https://github.com/erengy/anitomy
- GuessIt：https://github.com/guessit-io/guessit
- 项目内相关历史调研：`docs/research/2026-12-22-detail-direct-playback-feasibility-research.md`（注：其基线较早，当前 `6f740723` 已新增 `ShowPlayTargetTrigger`，但“详情页数据源与影视库索引未打通”的核心缺口仍与本次结论相互印证）
