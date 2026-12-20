# 巡影 (Mediary Scout) 搜索、订阅与目录整理「源头根治」可行性调研与架构方案

> **文档状态**：可行性调研与演进设计稿（2026-12-20）
> **前置基线**：已完成应急止血与性能首轮优化（`7a23493d`、`1f8ae6df`、`5cb1003b`、`e048b093`、`3d234418`），本文聚焦**从问题产生源头消除问题**的长期架构根治方案。
> **核心原则**：优先复用项目既有基础设施（`better-sqlite3` + FTS5、`kysely`、`xstate v5`、`opencc-js`、`fastest-levenshtein`、`parse-torrent-title`、`anitomy`、`LeakyBucketPacer`、`mapWithConcurrency`），避免重复造轮子与过度引入重依赖。

---

## 1. 背景与核心判断：为什么之前“一直在修症状”

结合近期多轮真机实测与生产数据（详见本文引用源码与实测指标），巡影在搜索、订阅、目录整理三大主链路上暴露出的问题，表面上看是“慢、脏、漏、错”，根源上是**三个源头设计耦合**：

| 链路 | 表象问题（实测证据） | 问题产生源头（Root Cause Origin） |
| :--- | :--- | :--- |
| **搜索 (Search)** | 冷搜 `5–11s`；`《黑暗骑士》` 预览召回 `81` 条中有 **`76` 条（93.8%）为 `wrong_title`**；重启后缓存归零 | 1. 关键词策略同时送入带标点与去标点变体，占用搜索槽位并放大噪声（[`title-search-keywords.ts`](../../packages/workflow/src/providers/title-search-keywords.ts)）；<br>2. 外部检索（PanSou/TG 频道）无结构化字段，缺乏本地持久化倒排索引；<br>3. `TitleIdentity` 闸门后置到 `matchPolicy` 阶段，脏结果已走完网络、去重与排序；<br>4. 缓存为进程内 `Map`（[`cache.ts`](../../apps/web/app/api/titles/resources/cache.ts)），无跨重启持久化、无负缓存与退避。 |
| **订阅 (Subscription)** | “大量订阅找不到内容”；同一作品偶现 `TV/` 与 `Anime/` 双目录；每日巡检重复打向索引端 | 1. 身份与分类耦合：将可变展示分类 `type`（`tv`/`anime`）混入目录定位与查询路径，而非以 `(storageId, tmdbId, mediaKind)` 作唯一主键；<br>2. 拉模式 N×M 轮询：每条订阅独立发起关键词搜索，无共享候选池；<br>3. 缺少订阅生命周期状态机：未上映、冷门无源、连载中、已齐套混用同一套巡检频率，无退避机制。 |
| **目录整理 (Organize)** | `《新蝙蝠侠》` 出现 **`25` 个残留 `staging-*` 目录**，其中 `staging-1c6f8f03` 甚至混入 `《新世纪福音战士》` 空目录树；`《黑暗骑士》` 带水印文件名直接落盘；预览曾耗时 **`71.1s`**（分离 Open API 限速后降至 `28.9s`） | 1. 临时接收区 `staging-<runId>` 直接创建在用户活跃库 `Show/` 内（[`workflow-v2.ts`](../../packages/workflow/src/acquisition-v2/workflow-v2.ts#L181)），任何中断或误转存直接污染媒体库；<br>2. 转存入口无前置身份校验，导致跨作品错误资源进入目标剧集目录；<br>3. 无统一规范化落盘出口（Ingress），部分路径把原始文件名直接放入活跃库；<br>4. 缺乏本地网盘目录索引（Virtual Cloud Tree），每次预览/整理必须实时遍历 115 云端（且 [`staging-janitor.ts`](../../packages/workflow/src/execution/staging-janitor.ts#L230-L249) 对每个 `staging-*` 执行 `listTree` + `listSubdirectories` 双倍遍历并逐个删目录）。 |

### 可行性结论
**完全可行（Feasibility: 高）**，且**不需要推倒重来，也不需要引入外部数据库/Redis/消息队列**。项目现有的 `better-sqlite3@12.11.1` 已在当前运行环境中实测原生支持 **SQLite FTS5**（`CREATE VIRTUAL TABLE t USING fts5(name)` 验证通过），配合项目既有的 `xstate v5`、解析器三件套与 `Pan115OpenClient` 即可用低复杂度完成三大源头根治。

---

## 2. 业界主流方案对比与经验借鉴

| 维度 | **MoviePilot V2** | **Sonarr / Radarr + Prowlarr** | **OpenList / AList + STRM 工具** | **巡影目标架构（Cloud-First）** |
| :--- | :--- | :--- | :--- | :--- |
| **临时区 vs 活跃库** | 下载目录与整理目录分离，整理后开启“清理空目录” | `/downloads/incomplete → complete` 与 `/media/` 分离，导入成功后才可见 | 只负责挂载与直链/STRM 生成，不管理采集生命周期 | **隔离暂存根 `/Mediary Scout/.staging/<runId>/`**（隐藏于活跃库与 STRM 扫描之外），仅校验通过的文件原子 `move` 入库 |
| **搜索与索引层** | 多站点聚合 + 本地历史缓存 + 过滤规则前置 | **Prowlarr** 集中管理索引器，统一分发并缓存/限流，避免 N×M 重复请求 | 不涉及资源检索 | **SQLite FTS5 (`trigram`) 共享候选池 + Single-flight + 负缓存退避** |
| **身份与分类主键** | TMDB ID 主键；分类目录由二级分类策略（Genre/Language）派生 | TVDB/TMDB ID 为唯一权威主键，Root Folder 只是存储属性 | 仅路径语义 | **`(storageId, tmdbId, mediaKind: "movie" \| "series")` 唯一主键**，`TV/` vs `Anime/` 为派生放置标签 |
| **网盘防风控与目录浏览** | 强控并发 + 缓存目录树 + 优先事件驱动/STRM，避免全盘扫 | 面向本地盘（依赖硬链接/原子移动），挂载 115 时易触发 API 限流 | 目录列表内存 TTL 缓存（通常 5–30min），写入定向失效 | **本地 SQLite 云端目录镜像（Virtual Cloud Tree Index）+ 写入定向失效 + Open API 350ms / Cookie 1200ms 双漏桶** |
| **落盘与多版本治理** | 历史目录保留洗版旧版 | Recycle Bin 保留相对路径 | 无 | **单一落盘出口（Canonical Ingress）**：所有路径必经解析→身份核验→规范命名→冗余移入 `Archive/` |

> **关键认知差异（本地盘 vs 115 云盘）**：
> - Sonarr/Radarr 的核心红利是**同文件系统硬链接（Hardlink）**，在 115 云盘下**不可用**。
> - 115 云盘的核心红利是**同账号零拷贝原子移动（`file_move`）**，而核心约束是**列表 API 频率与风控（Open API 约 2–3 QPS，Cookie Web API 约 0.8 QPS）**。
> - 因此在巡影里，“把文件先放进正确的目录并重命名”几乎零成本，**真正昂贵的是无意义的云端递归遍历与重复搜索**。

---

## 3. 基础设施与第三方库复用评估

遵循“先复用、再轻引、拒重依”原则，对现有依赖与业界候选库逐项评估：

### 3.1 项目既有可复用资产（优先零新增依赖）

| 组件/依赖 | 当前状态 | 根治方案中的新角色 | 评估结论 |
| :--- | :--- | :--- | :--- |
| **`better-sqlite3@12.11.1`** | 已安装，实测原生支持 **FTS5** | 承载三大持久化底座：**检索候选池 (`resource_index_fts`)**、**云端目录镜像 (`drive_tree_nodes`)**、**负缓存与退避状态** | **强烈复用**（零新依赖，进程外持久化，内存占用平稳） |
| **`kysely@0.29.7`** | 已安装 | 与现有 `sqlite-migrations.ts`（`PRAGMA user_version`）无缝协作，管理新表迁移与类型安全查询 | **强烈复用** |
| **`xstate@5.33.3`** | 已安装（仅用于单次获取） | 收口**订阅生命周期状态机**（`awaiting_release` → `actively_hunting` → `backoff` → `satisfied` → `archived`） | **强烈复用** |
| **`parse-torrent-title@3.0.1` + `anitomy@0.0.35`** | 已安装 | 统一落盘出口与搜索召回前**即时解析** | **强烈复用** |
| **`opencc-js@1.4.2` + `fastest-levenshtein@1.0.16`** | 已安装 | 简繁归一化 + 续集/副标题防串片相似度校验 | **强烈复用** |
| **`LeakyBucketPacer` + `mapWithConcurrency`** | 已自研复用（`packages/shared`） | 维持 Open API `350ms` / Cookie `1200ms` 双漏桶与并发预探，无需额外引入 `p-limit` / `p-queue` | **继续复用** |
| **`TitleResourceCache` / `CooldownLimiter` / `DurableJsonCache`** | 已自研复用 | 升级为「L1 内存 Map + L2 SQLite 持久化」两级缓存，保留既有单测契约 | **升级复用** |

### 3.2 外部第三方库调研与取舍

| 候选库 | 解决的问题 | 与既有方案对比 | 决策 |
| :--- | :--- | :--- | :--- |
| **SQLite FTS5 (`trigram` tokenizer)** | 中文/中英混排无分词检索、跨重启持久化 | 无需字典/WASM 分词器；磁盘持久化不占 Node 堆；1–2 字短词回退 `LIKE '%term%'` 即可 | **✅ 采用（内置零依赖）** |
| **`MiniSearch`** | 内存倒排索引 + 模糊打分 | 中文需自定义 `Intl.Segmenter` 分词，索引全量驻留 V8 堆内存，重启需重建 | **⏭️ 暂缓**（规模 <1 万条临时内存排序已够用，持久化选 FTS5） |
| **`Fuse.js`** | 小规模数组模糊匹配 | 无倒排索引，中文大规模扫描 $O(n)$ 性能劣化，项目已有 `fastest-levenshtein` | **❌ 拒绝** |
| **`cockatiel`** | TS 原生可组合策略（Retry / CircuitBreaker / Bulkhead） | 零依赖，比自研重试/熔断更标准；但项目已有 `Pan115ApiGuard`（含预算预留/双漏桶/熔断语义），直接替换需回归大量 115 契约测试 | **⏭️ 按需局部引入**（仅在新接入的多源搜索后端/外部 HTTP 适配器中评估使用，不动既有 `Pan115ApiGuard`） |
| **`p-queue` / `p-limit`** | 并发队列与速率限制 | 与既有 `mapWithConcurrency` + `LeakyBucketPacer` 功能高度重叠 | **❌ 拒绝** |

---

## 4. 三大链路「从产生源头」根治架构

### 4.1 整体数据流（Before → After）

```mermaid
flowchart LR
    subgraph Before["现状：事后打补丁"]
        S1["搜索：多变体词重复打向 PanSou"] --> S2["脏结果进 matchPolicy (93.8% 丢弃)"]
        S2 --> S3["无前置身份校验直接转存"]
        S3 --> S4["建 Show/staging-UUID 污染库目录"]
        S4 --> S5["预览/整理实时递归扫 115"]
    end

    subgraph After["目标：源头防错 + 单一出口 + 本地索引"]
        A1["订阅/检索 → 共享候选池 (SQLite FTS5)"] --> A2["召回即过 Identity Gate (防串片/续集)"]
        A2 --> A3["隔离暂存根 .staging/runId"]
        A3 --> A4["Canonical Ingress: 解析→命名→核验"]
        A4 --> A5["原子 move 入 Movies/TV/Anime (冗余进 Archive/)"]
        A5 --> A6["增量更新 drive_tree_nodes 镜像"]
    end
```

---

### 4.2 支柱一：搜索链路根治（从“低噪声高命中、秒开”出发）

#### 根因拆解
1. [`title-search-keywords.ts`](../../packages/workflow/src/providers/title-search-keywords.ts#L102-L111) 把带标点原标题与去标点标题同时入队（如 `蝙蝠侠：黑暗骑士` + `蝙蝠侠 黑暗骑士`），白白挤占 1 个槽位（默认上限 4）。
2. [`title-identity.ts`](../../packages/workflow/src/execution/title-identity.ts) 仅在 `matchPolicy` 才过滤 `wrong_title`，导致 `76 / 81` 条无关候选仍进入去重、展示与探针逻辑。
3. 进程内 `Map`（`resourceCache`）无持久化、无跨关键词共享、无负缓存。

#### 根治设计
1. **关键词规范化去重与槽位治理（P0，改动极小）**
   - 当 `sanitizeSearchPunctuation(title) !== title` 时，**只保留清洗后的版本**（避免同义重复占槽），释放槽位给 `originalTitle` / 英文别名 / 季号。
   - **区分电影与剧集策略**：
     - 电影优先：`"{cleanTitle} {year}"` + `"{cleanOriginalTitle} {year}"` + `"{cleanTitle}"`（降低续集/同名剧噪声）；
     - 剧集/动漫优先：`"{cleanTitle}"` + `"{cleanOriginalTitle}"` + `"S0x"` 定向词。
2. **召回即过滤：前置 Identity Gate + 续集编号护栏（P0）**
   - 在 `resolveTitleResources` 聚合原始结果后、**去重/排序/链接探针之前**立即执行 `candidateIdentityOf` + `checkIdentity`。
   - **严格续集/编号规则**：将片名尾部阿拉伯/罗马数字（如 `沙丘2` vs `沙丘3`、`蜘蛛侠2` vs `蜘蛛侠1`）以及关键副标题词（如 `黑暗骑士` vs `黑暗骑士崛起`）纳入强校验，杜绝“包含匹配”误吞续集。
3. **两级持久化搜索候选池（SQLite FTS5 `trigram` + 负缓存）（P1）**
   - 新增表（由 `sqlite-migrations.ts` 管理）：
     - `search_query_cache(query_key PK, backend, fetched_at, expires_at, result_count, status)`：记录查询新鲜度与负缓存（`result_count = 0` 时按退避策略短期缓存，避免空转）。
     - `resource_index(candidate_id PK, normalized_name, raw_name, share_url, source_backend, size_bytes, first_seen_at, last_seen_at, tmdb_hint, year_hint)`。
     - `resource_index_fts`（`VIRTUAL TABLE ... USING fts5(normalized_name, tokenize='trigram')`）：中文/中英混排子串检索（1–2 字查询回退 `LIKE`）。
   - **收益**：
     - 任意入口（详情页资源搜、订阅预览、主动入库、后台巡检）共享同一候选池；
     - 前台交互先查 FTS5 快照 **<20ms 秒出历史候选**，再按需增量补搜新源并流式合并（Stale-While-Revalidate）；
     - 重启容器不再冷启动清零。

---

### 4.3 支柱二：订阅链路根治（从“零重复搜索、不漏不错、无双目录”出发）

#### 根因拆解
1. `TV/` 与 `Anime/` 双重目录分叉源自分类语义渗透进查询与身份判断。
2. 每条订阅独立轮询搜索，没有“按作品/共享池聚合并分发”。
3. 缺少订阅级生命周期状态机，未上映/冷门无源与真实异常混为一谈。

#### 根治设计
1. **唯一权威主键收敛（Canonical Key）**
   - 严格确立 **`(storageId, tmdbId, mediaKind: "movie" | "series")`** 为订阅、目录索引与缓存的唯一身份键。
   - `TV` vs `Anime` 降级为纯**派生路由标签**（由 TMDB `genres` 含 `16` + `original_language` 或用户显式覆盖决定），并在数据库与 UI 上提供统一“已关联主目录”提示，新建/迁移时强制查跨分类目录（复用已有 `findMediaLibraryDirectoryAcrossCategories`），彻底杜绝同作品双开目录。
2. **复用 `xstate v5` 建立订阅生命周期状态机（P1）**
   - 状态定义：
     - `awaiting_release`：TMDB `first_air_date` / `release_date` 未到 → **每日低频核查元数据，不发起资源搜索**（直接解决“大量未上映订阅误报找不到内容”）。
     - `actively_hunting`：热播/连载/缺集 → 标准周期巡检（复用共享候选池，同一 `tmdbId` 多用户仅搜 1 次）。
     - `backoff`：连续 `N` 次未命中 → 指数退避（如 `6h → 12h → 24h → 72h → 7d`），一旦用户输入新关键词、更改规则或上游索引新增匹配立即唤醒。
     - `satisfied`：全部期望集数已入库且达到策略期望 → 仅在检测到新集播出/洗版开启时回到 `actively_hunting`。
     - `archived`：用户暂停或完结归档 → 停止巡检。
   - UI 直接展示状态标签与下次巡检时间/未命中原因（例如 `未上映（预计 2027-01）`、`连续 5 次无匹配 · 已退避至明日`），彻底消除“为什么那么多订阅没内容”的困惑。
3. **巡检去重与批量候选分发（P1）**
   - 后台巡检改为“**按 `(tmdbId, mediaKind)` 合并任务 → 拉取一次候选池（写 FTS5）→ 并发对各账号订阅执行纯内存 `matchPolicy` 匹配**”。多账号追同一部热剧时，对 PanSou 的请求从 `N` 次降为 **`1` 次**。

---

### 4.4 支柱三：目录整理与 `staging-*` 根治（从“永远不脏”出发）

#### 根因拆解
1. `staging-<runId>` 建在 `Show/` 下，一旦失败/中断/误转存，直接污染媒体库根目录并触发 STRM/Emby 扫到垃圾目录。
2. 缺乏转存前/移出暂存前的前置身份核验，导致 `staging-1c6f8f03` 混入 `《新世纪福音战士》` 目录树。
3. [`staging-janitor.ts`](../../packages/workflow/src/execution/staging-janitor.ts#L230-L249) 对每个 `staging-*` 调 `listTree` **+** `listSubdirectories` 双倍遍历，且逐个调用 `removeDirectory` 而非复用批量 `removeDirectories`。
4. 预览与整理完全依赖实时遍历 115 云端（即使在 `3d234418` 将 Open API 读限速独立降至 `350ms` 后，30 个含嵌套层的目录仍需 ~28.9s）。

#### 根治设计
1. **隔离暂存根（Quarantined Staging Root）（P0/P1）**
   - 将所有新建临时目录从 `Show/staging-<runId>` 迁至统一隔离根：
     `/Mediary Scout/.staging/<runId>/`（或按存储配置固定 `.staging` CID，默认不纳入 STRM 任务与媒体库视图）。
   - **安全与体验收益**：
     - 即使任务中途崩溃、断电或触发风控，**用户的 `Movies/`、`TV/`、`Anime/` 目录下永远是 0 个 `staging-*` 文件夹**；
     - 清扫器 `staging-janitor` **只需扫描 `.staging` 这 1 个父目录**，彻底终结“全盘遍历所有剧集目录耗尽 300 次调用配额”的历史顽疾！
   - **兼容迁移**：保留对存量 `Show/staging-*` 的只读识别与一次性批量清理工具，清零后不再产生新目录。
2. **单一规范化落盘出口（Canonical Ingress Pipeline）（P1）**
   - 收口分享转存、离线下载、手动入库、反向扫描领养四条路径，统一走同一原子管道：
     1. **转存后即时识别（Identity Check）**：解析视频文件名（复用 `parse-torrent-title` + `anitomy`），验证与目标 `tmdbId/title/year` 一致；**不匹配文件留在 `.staging/` 并记入异常审阅队列，严禁移入目标剧集目录**（从源头杜绝《EVA》混入《新蝙蝠侠》！）。
     2. **落盘即规范重命名**：入库移动前完成标准命名（剥离 `[66影视www.xxx]` 等水印标签、统一 `.zh-CN/.zh-TW` 字幕后缀），确保活跃库**出生即整洁**（消除“先脏落盘、再手动整理”）。
     3. **同目录冗余即时归档**：目标集数/电影已存在时，立即走 `VersionRanker` 对比主副版本，淘汰版本原子 `move` 至 `/Mediary Scout/Archive/`。
     4. **空暂存即刻销毁 + 批处理兜底**：移动完成立即 `removeDirectories`；`staging-janitor.ts` 复用单次 `listTree` 判深（删除冗余的 `listSubdirectories` 调用，**直接砍半 API 请求**）并改为批量删除（50/批）。
3. **本地 SQLite 云端目录镜像（Virtual Cloud Tree Index）（P2，彻底终结 28.9s 等待）**
   - 新增表：`drive_tree_nodes(storage_id, file_id, parent_id, name, is_dir, size_bytes, updated_at, scanned_at)`（主键 `(storage_id, file_id)`，索引 `(storage_id, parent_id)`）。
   - **维护策略**：
     - 写入即增量更新（`createDirectory` / `moveFiles` / `renameFile` / `deleteFiles` / `removeDirectories` 成功后定向维护对应节点，与现有 `memoizeListChildDirectories` 失效语义一致）；
     - 浏览/整理预览优先读镜像（**~10–50ms 瞬开**），并展示“快照时间 + 强制实时刷新”开关；
     - 真正执行整理写操作前，仅对目标待变动节点做轻量二次确认（防止外部手动修改 115 导致误删），兼顾极致速度与数据零误删。

---

## 5. 分阶段实施路线图与验收指标

| 阶段 | 范围与核心交付物 | 预计收益 / 验收指标 | 风险等级 |
| :--- | :--- | :--- | :---: |
| **Phase 1（低风险高收益，1–2 天）** | 1. 关键词去重优化（[`title-search-keywords.ts`](../../packages/workflow/src/providers/title-search-keywords.ts)）+ 续集编号 Identity Gate 收紧（[`title-identity.ts`](../../packages/workflow/src/execution/title-identity.ts)）并前置到聚合层；<br>2. [`staging-janitor.ts`](../../packages/workflow/src/execution/staging-janitor.ts) 移除冗余 `listSubdirectories` 双倍遍历，接入批量 `removeDirectories`。 | `wrong_title` 噪声显著下降（`沙丘2` 零混入 `沙丘3`，`黑暗骑士` 零混入 `黑暗骑士崛起`）；`janitor` API 调用量 **-50%+**；`staging` 批量清理从逐个 `1.2s` 降至 **1 次批量 API** | 低 |
| **Phase 2（源头隔离与规范出口，3–5 天）** | 1. 启用隔离暂存根 `/Mediary Scout/.staging/<runId>/`（新任务不再往 `Show/` 下建 `staging-*`）；<br>2. 统一 Canonical Ingress（转存后身份拦截 + 落盘即剥离水印规范命名 + 冗余进 `Archive/`）；<br>3. `sqlite-migrations.ts` 增加 `search_query_cache` + `resource_index_fts`（FTS5 `trigram`）与负缓存。 | 新任务对 `Movies/TV/Anime/` 的 **`staging-*` 污染率为 0%**；跨作品误混入为 **0%**；二次/热搜首屏 **<50ms**，重启不丢缓存 | 中 |
| **Phase 3（订阅状态机与共享索引，3–5 天）** | 1. 订阅生命周期收敛至 `xstate v5` 状态机（含未上映识别与指数退避）；<br>2. 后台巡检按 `(tmdbId, mediaKind)` 合并去重搜索，分发至各账号订阅；<br>3. UI 展示订阅状态与退避/未命中明确原因。 | 消除“未上映无源”误报；多用户追同剧时 PanSou 搜索请求降至 **1/N**；无效空转搜索减少 **70%+** | 中 |
| **Phase 4（云端目录镜像，3–4 天）** | 1. 引入 `drive_tree_nodes` 本地 SQLite 镜像 + 写入增量更新 + 手动刷新；<br>2. 整理预览默认读镜像，执行前定向核验目标节点；<br>3. 一次性引导清理存量 `Show/staging-*`（如 `《新蝙蝠侠》` 的 25 个历史空目录）。 | `《新蝙蝠侠》` 同等规模整理预览耗时从 **`28.9s` → `<200ms`**；彻底摆脱云盘浏览与预览对 115 实时限速的强依赖 | 中 |

---

## 6. 风险评估与安全红线

1. **误删风险防护（绝不牺牲安全性换速度）**：
   - 任何从镜像（`drive_tree_nodes`）触发的删除/清理计划，在真正执行 `removeDirectories` 前**必须**实时确认目标目录仍满足“空目录或仅安全垃圾文件”（与当前 `media-organizer-maintenance.ts` 深度 6 安全检查一致）。
   - 对非空且身份不匹配的隔离区文件，一律留在 `.staging/` 等待人工审阅，禁止静默删除。
2. **115 风控底线**：
   - Open API 只读维持 `350ms` 独立漏桶（约 2.8 QPS），异常降级 Cookie 后 60s 内回退至 `1,200ms`；
   - `staging-janitor` 迁至 `.staging/` 后单次巡检调用量将从 ~295 次骤降至个位数。
3. **跨平台与凭据规范**：
   - FTS5 为 `better-sqlite3` 原生内置能力，零新增原生编译依赖，兼容 Linux 容器与桌面端打包；
   - 所有诊断与测试样例严格遵守凭据脱敏规范，严禁写入真实 Token / Cookie / 密码。

---

## 7. 待决策项（实施前确认）

1. **隔离暂存根位置**：是否同意将新任务临时目录统一放在 `/Mediary Scout/.staging/<runId>/`（与 STRM 扫描目录 `Movies/TV/Anime/` 完全物理隔离）？
2. **FTS5 与镜像表落地顺序**：是否按 **Phase 1 → Phase 2 → Phase 3 → Phase 4** 渐进上线，并在 Phase 1 后立即对存量 `《新蝙蝠侠》`（25 个空 `staging-*`）与 `《黑暗骑士》`（1 个水印文件）执行一次真实清理验证？
3. **未上映订阅策略**：`awaiting_release` 期间是否默认仅每日刷新 TMDB 状态（完全跳过资源搜索），同时保留用户在详情页手动“立即搜索预览”的能力？
