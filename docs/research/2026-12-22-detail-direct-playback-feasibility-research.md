# 电影 / 剧集 / 动漫详情页“已获取条目直达播放”可行性调研报告

- **日期**：2026-12-22
- **范围**：`/show/[tmdbId]` 详情页（movie / tv / anime）对“已获取 / 已下载”条目的点击直达播放能力
- **方法**：仓库源码只读审计 + 既有调研/架构文档交叉核对；本报告仅做调研与可行性分析，不修改业务代码
- **基线**：当前 `mediary` 分支 HEAD（`e9bb2277`）
- **凭据规范**：本文所有地址、Token、Cookie 均为 RFC 5737 / 本地占位示例（`127.0.0.1`、`example.com`），不含任何真实凭据

---

## 0. 结论速览（TL;DR）

| 维度 | 结论 |
| :--- | :--- |
| **总体可行性** | **可行，且核心播放链路可高度复用**。项目已具备完整的流媒体解析、302/代理双模投送、ArtPlayer 内置播放器、字幕、投送责任链与鉴权脚手架；详情页只需新增“条目 → 可播放文件”的解析层与来源绑定，**MVP 无需引入任何第三方播放器库** |
| **最大缺口** | 详情页的“已获取”来自 **工作流追踪状态表**（`episode_states` / `EpisodeState.obtained`），不是影视库表（`library_episodes`）；且 `EpisodeStatusCell` 只暴露 `verifiedFileCount`，**丢失了 `verifiedFileIds` 与文件名 / `pickCode`**，因此当前“已获取”状态**无法直接、无歧义地反查播放地址**，需要扩展契约与解析接口 |
| **主要数据缺口** | ① TV 集数格只有布尔值和计数，无文件标识；② 电影 `MovieHubView` 只有 `obtained: boolean`，无文件列表/版本信息；③ 未追踪但已入影视库的作品在详情页显示 `untracked`，不会显示“已获取”；④ 动漫绝对集数 / 多季编号与影视库扫描解析可能错位；⑤ 多版本文件需要默认版本策略；⑥ “即时获取中的 replace” 场景旧文件仍在库中，需要明确行为 |
| **交互风险** | 低。缺集格 `MissingEpisodeCell` 已经独占点击并绑定 `EpisodeTargetContext`；已获取格当前是**纯展示 `<div>`**（`season-row.tsx:143-146`），改造为播放按钮不会侵占缺集/待换格的既有交互 |
| **SSR / 门禁风险** | 低，前提是**按需在点击后请求解析接口**，不把文件详情塞进详情页 SSR。当前页面根导出已是同步函数 + 单 `<Suspense>` 流式边界，符合 `check-blocking-routes`、`check-suspense-fallbacks`、`check-hydration-safety` 约束 |
| **安全 / 权限** | 必须新增或复用受 `media:play` 保护的解析端点，并登记 `route-permission-table`；播放方式切换继续受 `storage:browse_any` / `playback-mode-policy` 的成员锁定约束；文档与测试必须守 `gate:security` 脱敏红线 |
| **浏览器解码限制** | 本系统定位是**零转码直链播放**（`docs/research/2026-11-13-library-scan-and-player-ux-performance-research.md:311`）。浏览器原生 `<video>` 对 MKV / HEVC / 10bit / AC3 / DTS / PGS / 内嵌 ASS 支持不完整，**复杂片源即使直链成功也可能无法在 Web 内播放**，必须保留“复制直链 / 外部播放器”降级路径 |
| **推荐方案** | **MVP：详情页“已获取”格/电影已入库状态 → 点击调用按需解析接口 → 复用 `MediaryPlayerModal` + `buildPlayStreamUrls` + `resolveDeliveryMode` + `/api/strm/play`**；二期补充版本选择、未追踪但已入库、动漫编号映射、整理中/失效自愈与外部播放器直达 |
| **阻断性约束** | 无绝对阻断；**前置改造项为**：① 扩展已获取状态到可播放文件引用的解析能力（服务端）；② 新增受 `media:play` 保护的端点并登记路由鉴权清单；③ 明确多版本与动漫编号的选片规则。若不先做①②，只能退化为“跳转到影视库弹窗播放”，无法满足详情页直达 |

---

## 1. 现有播放器与流媒体基础设施盘点（优先复用）

### 1.1 播放器前端能力边界

| 文件 / 符号 | 现有能力 | 输入契约 | 备注 |
| :--- | :--- | :--- | :--- |
| `apps/web/features/player/components/mediary-player-modal.tsx:31-46` `MediaryPlayerModalProps` | 沉浸式全屏弹窗、Portal 挂载、投送模式切换与偏好记忆、复制链接、快捷键、字幕提示、手动复制兜底 | `title`、`streamUrl`、`proxyUrl?`、`subtitles?`、`poster?`、`deliveryMode?`（`redirect` / `proxy`）、`deliverySource?`、`deliveryReason?`、`modeLocked?`、`onClose` | 内部通过 `createPortal(..., document.body)`（`mediary-player-modal.tsx:167,592`）且 `zIndex: 9999`，满足 `gate:modals`；`mounted` 后才渲染（`:60,165`），天然规避 SSR 水合不一致 |
| `apps/web/features/player/components/mediary-player-core.tsx:26-41` `MediaryPlayerCoreProps` | ArtPlayer 5.4.0 封装：自动播放、字幕轨道/编码切换、音量增益（Web Audio）、画面适配、播放统计 HUD、播放状态机、错误自动降级代理、全屏修正 | `url`、`fallbackUrl?`、`title`、`subtitles?`、`poster?`、`autoPlay?`、`deliveryMode?`、`deliverySource?`、`onEnded?`、`onPlayerChange?`、`onPhaseChange?` | 错误时若存在 `fallbackUrl` 自动 `switchUrl(fallback)` 降级（`:468-482`）；`artplayer` 动态 `import`（`:183-184`） |
| `apps/web/features/player/play-stream-url.ts:10-32` `buildPlayStreamUrls` | 纯函数构造播放地址，统一注入 `pickCode`（115 最优路径） | `{ storageId, fileId, fileName, pickCode? }` | 输出 `streamUrl` 与 `proxyUrl`（追加 `&delivery=proxy`）；已有单测 `play-stream-url.test.ts` |
| `apps/web/features/player/core/delivery-control-fsm.ts` | 投送模式显式状态机（policy/user 态、锁定、恢复默认） | `DeliveryControlState` + 事件 | 见 `mediary-player-modal.tsx:66,103-105,143-160` |
| `apps/web/features/player/subtitle-tracks.ts`、`subtitle-controller.ts`、`audio-gain-pipeline.ts`、`player-shortcuts.ts`、`player-api.ts`、`playback-state-machine.ts`、`player-viewport.ts`、`player-telemetry.ts` 等 | 字幕选轨/编码、人声增强、快捷键命令注册表（WeakMap）、播放生命周期状态机、视口适配、遥测 | 见各模块类型 | 均为纯客户端/无外部服务依赖，可原样复用 |

**播放模式支持**：当前播放器本身不区分网盘，统一消费 `/api/strm/play/...` 返回的 302 直链或代理 URL；`redirect` / `proxy` 由上层根据 `resolveDeliveryMode` 与用户切换结果选择（`mediary-player-modal.tsx:124-126`）。

### 1.2 流媒体播放路由能力

| 路由 / 文件 | 能力与契约 | 鉴权 / 安全 | 关键点 |
| :--- | :--- | :--- | :--- |
| `apps/web/app/api/strm/play/[taskId]/[fileId]/route.ts` | 通用流媒体出口：支持 302 直链（`handleRedirect`，`:64-75`）与服务端代理（`handleStreamProxy`，`:150-218`），透传 `Range`/HTTP 206、修正 MIME 与 `inline`、CORS | 若带 `token`/`exp` 调用 `verifyStrmPlayToken`（`:220-248`）；`STRM_AUTH_STRICT=true` 强制签名；`taskId` 可为 `storageId` 或任务 ID（`strm-task-config-registry.ts:86-101`） | 缓存键含 UA 维度（`buildStrmLinkCacheKey`，`:471-476`）；缓存 401/403/410 自愈重解析一次（`serveCachedWithHealing`，`:367-407`）；115/夸克直链 TTL 与防盗链策略由 `determineEffectiveDeliveryMode` / `resolveDeliveryMode` 决定；首字节超时 15s（`:148,168-171`） |
| `apps/web/app/api/library/play/[episodeId]/route.ts` | 按 `library_episodes` 单集 ID 解析播放信息：返回 `episode`、`mediaItem`、`deliveryMode`、`deliverySource`、`deliveryReason`、`streamUrl`、`proxyUrl`、`subtitles` | `requirePermission(request, "media:play")`（`:20`） | 通过 `episode.seasonId` 反查 `mediaItem` / `library` / `binding`，走统一责任链 `resolveDeliveryMode({ sessionOverride, bindingMode, libraryMode, provider, userAgent })`（`:33-66`）；字幕同样走 `/api/strm/play` 代理（`:81-89`）；`pickCode` 来自扫描阶段落库（`:68-77`） |
| `apps/web/app/api/library/items/[itemId]/route.ts` | 查询影视库条目详情及全部季/集 | `GET` 需 `media:detail`（`:12`）；`PUT`/`DELETE` 需 `library:manage`（`:38,89`） | 不提供按 TMDB ID 跨库查询能力；`MediaItem` 带 `tmdbId`（契约见 `packages/contracts/src/media-library.ts:43-65`） |
| `apps/web/app/actions/player-delivery-actions.ts` | 账号级投送偏好读写（Server Action） | `read` 失败静默降级；`save` 校验 `shouldHonorDeliveryPreference`（`:50-56`） | 不是新播放端点；没有新增 REST 契约 |

### 1.3 现有播放器调用方

1. **影视库条目弹窗** `apps/web/features/library/components/library-item-modal.tsx:116-137,565-575`
   - 点击单集 → `GET /api/library/play/${episode.id}` → 打开 `MediaryPlayerModal`。
   - 已有“详情页预热”：对当前季首集 / 电影默认版本发 `HEAD` 请求预热直链缓存（`:46-61,103-114`）。
   - 电影版本选择、字幕、`modeLocked={!can("storage:browse_any")}` 均已具备。
2. **影视库文件夹浏览器** `apps/web/features/library/components/library-folder-explorer.tsx:296-330,382-392`
   - 直接使用 `buildPlayStreamUrls` + `resolveDeliveryMode`（与 `/api/library/play` 同一条责任链），本地拼接播放地址后打开播放器。
3. **网盘存储浏览器预览** `apps/web/features/storage-drives/components/storage/video-preview-modal.tsx:13-32`
   - 使用 `buildPlayStreamUrls` + `MediaryPlayerModal`，`modeLocked={!can("storage:browse_any")}`。
4. **详情页当前没有任何播放入口**：`apps/web/app/show/[tmdbId]/page.tsx` 未引入任何 player 组件；`season-row.tsx` / `title-hub.ts` 也无播放引用。

### 1.4 已踩过的坑与架构约束（来自既有文档与代码）

| 主题 | 约束 / 教训 | 出处 |
| :--- | :--- | :--- |
| 115 直链 UA 签名 | 直链签名与请求 UA 绑定；缓存键必须按 UA 隔离，否则 Chrome 生成的直链给 PotPlayer 用会 403 `invalid signature` | `docs/strm-plex-302-potplayer-playback-analysis.md`；`route.ts:470-476` 已按 UA 生成缓存键 |
| 302 下一跳不可控 Header | 302 无法强制外部播放器带指定 UA；对 PotPlayer/VLC/Infuse 等场景需要自动切代理或提供代理地址 | 同上；`route.ts:462-468`；`mediary-player-modal.tsx:377-380` 复制链接提示 |
| 上游直链 TTL / 自愈 | 115 缓存 TTL 2h、夸克 1h；长片中途 seek 可能命中过期缓存；现有实现已具备 401/403/410 失效重解析一次 | `docs/research/2026-11-13-strm-ttl-organize-and-multiversion-research.md`；`route.ts:367-407` |
| 夸克防盗链 / 404 | 夸克下载接口有 UA 风控（code 23018），且 CDN 需 Cookie/`__puus` 与代理；`resolveDeliveryMode` 对驱动约束一票否决 | `docs/research/2026-11-08-storage-preview-and-quark-streaming-404-investigation.md`；`playback-mode-policy` / `delivery-mode-resolver.ts` |
| 投送模式权限锁定 | 普通成员只能使用影视库设置的投送方式，不能 `?delivery=` 覆盖或写账号偏好；判据为 `storage:browse_any` | `docs/research/2026-11-15-member-self-service-password-and-playback-mode-lockdown-research.md`；`apps/web/lib/playback-mode-policy.ts:7,24,28`；`route.ts:421-435` |
| 115 OAuth 旋转冲突 | refresh_token 为旋转型一次性凭据；多实例（dev/prod 共享账号）各自刷新会互废；应保持单刷新写者，避免播放侧引入高频重试/刷新 | `docs/research/2026-11-13-pan115-oauth-rotation-conflict-research.md` |
| 播放器水合 / 布局 | `autoSize: false`、确定性 `contain`、`mounted` 后 Portal、无渲染期 `window/document` 访问 | `docs/research/2026-11-13-player-viewport-fit-and-delivery-mode-resolution-research.md`；`mediary-player-core.tsx:204-233`；`mediary-player-modal.tsx:60,165` |
| 字幕 | 无 ffmpeg / 无内嵌轨 demux；外挂字幕按同目录匹配并通过代理路由加载；SRT 需正确声明类型 | `docs/research/2026-11-13-subtitle-matching-and-remaining-optimizations-research.md`；`library-scanner.ts:212-227,280-298`；`library/play/[episodeId]/route.ts:80-89` |
| 代理 / NO_PROXY | 网盘直链流量不得走 HTTP 代理；`NO_PROXY` 需覆盖网盘域名（部署约束见 AGENTS.md §6.3） | `AGENTS.md` §6；实际配置在 `env/.envdev`（不在仓内） |

**复用结论**：播放器 UI、投送决策、直链构造、流媒体路由、字幕链路均已成熟，**不需要重写播放器**；新工作集中于“详情页状态 → 可播放文件”的绑定与接口。

---

## 2. 详情页数据流与 UI 交互现状（movie / tv / anime）

### 2.1 页面数据流

```
/show/[tmdbId]/page.tsx (ShowPage, 同步 default export, Suspense 内 ShowContent)
  → getDetailView(tmdbId, connectedStorageId, typeHint)         apps/web/lib/title-hub.ts:272
      ├─ tracked movie? → MovieHubView                         title-hub.ts:282-294, 326-346
      ├─ getTitleHubView(...) → TitleHubView (tv/anime)        title-hub.ts:167-263
      │    → listTrackedSeasonStates(scope)                    按 (account, drive) 过滤
      │    → getTrackedSeasonStatusView({ repository, trackedSeasonId, scope })  queries.ts:36
      │        → getTrackedSeasonState(...) → EpisodeState[]
      │        → toEpisodeStatusCell(e)                         queries.ts:88-97
      └─ 未追踪 movie → movieTargetFromTmdbId
  → MovieHub / TvHub                                             page.tsx:137-161
      → SeasonRowsWithSwap → SeasonRow → SeasonEpisodeGrid        season-row.tsx:124-151
          ├─ swap 命中 → SwapEpisodeCell
          ├─ displayState === "missing_aired" → MissingEpisodeCell
          └─ 其他（含 obtained / unaired / provider_ahead / unknown）→ 纯展示 div
```

- `TitleHubSeason` 定义见 `apps/web/lib/title-hub.ts:44-57`，其中 `episodes: EpisodeStatusCell[]`。
- `buildTitleHubTrackedSeason`（`title-hub.ts:137-165`）会通过 `healEpisodeCells` 补齐缺失的集数格（`:106-135`），并统计 `obtainedCount` / `missingAiredCount`。
- 页面鉴权：详情页需要 `media:detail`（`apps/web/app/show/[tmdbId]/page.tsx:101`）。
- 页面为动态流式：`ShowContent` 在 `<Suspense>` 内 `await connection()`（`page.tsx:56-68,87`）；根 `ShowPage` 为同步组件（`:656-665`）。

### 2.2 “已获取 / 已下载”状态的真实来源

**来源不是影视库表，而是工作流追踪表。**

| 数据源 | 关键结构 / 字段 | 作用 |
| :--- | :--- | :--- |
| 工作流 `tracked_seasons` / `episode_states`（SQLite payload，按 `tracked_season_id + connected_storage_id` 存储） | `EpisodeState { trackedSeasonId, episodeCode, airStatus, obtained, metadataStatus, verifiedFileIds: string[] }`（`packages/workflow/src/domain/domain.ts:154-166`） | 详情页“已获取”的唯一直接事实源；`obtained === true` 即 `displayState === "obtained"`（`queries.ts:99-113`） |
| `getTrackedSeasonStatusView` / `EpisodeStatusCell`（`packages/workflow/src/execution/queries.ts:12-19,36-97`） | 对外只暴露 `episodeCode`、`airStatus`、`obtained`、`metadataStatus`、`verifiedFileCount`、`displayState` | **主动裁剪了 `verifiedFileIds`**，只保留数量 |
| 影视库 `library_media_items` / `library_seasons` / `library_episodes`（`packages/contracts/src/media-library.ts:43-112`；扫描写入 `packages/workflow/src/library/library-scanner.ts:475-519`） | `LibraryEpisode { id, seasonId, bindingId, episodeNumber, storageId, fileId, fileName, versionTag, isDefaultVersion, pickCode, sizeBytes, videoCodec, resolution, subtitles, relativePath, status, ... }`；`LibraryMediaItem` 带 `tmdbId`、`mediaType`、`hasMultiVersion`、`versionCount` | 真正能直接构造播放地址的数据源（`storageId` + `fileId` + `fileName` + `pickCode` + `subtitles`） |

`EpisodeState.verifiedFileIds` 的语义：来自 `reconcileVerifiedFiles`（`domain.ts:546+`），写入的是 `file.id`；而 `VerifiedFile` 的 `id` 与 `providerFileId` 在采集/整理链路中即网盘 provider 文件 ID（`domain.ts:385-399`；`adopt-existing-media.ts:124-132` 将 `ep.fileId` 赋给 `id` 与 `providerFileId`）。因此 `verifiedFileIds` 理论上就是网盘 `fileId`，但 **`EpisodeState` 没有保存对应的 `fileName`、`pickCode`、`storageId`**；`TrackedSeason.storageDirectoryId` 是**目录 ID**，不是 `storageId`（连接存储 ID 在 `WorkflowScope.connectedStorageId`，见 `packages/workflow/src/domain/workflow-scope.ts:9-13`）。

**结论**：当前 `EpisodeStatusCell.obtained` **不能单独无歧义反查播放地址**，缺：
1. 暴露 `verifiedFileIds`（或映射后的 `LibraryEpisode.id` / `{ storageId, fileId, fileName, pickCode }`）；
2. 或由服务端通过 `(connectedStorageId, verifiedFileId)` 查询 `library_episodes`（已有 `findEpisodeByStorageFile(storageId, fileId)`，`sqlite-media-library.ts:731`）；
3. 若影视库尚未扫描入库，则还需现场解析文件元数据（名称/pickCode）或提示“尚未入库扫描”。

### 2.3 三类作品映射能力逐项核查

| 场景 | 能否精确映射 | 证据 / 缺口 |
| :--- | :--- | :--- |
| **电影（已追踪且已获取）** | **部分可行，需扩展** | `MovieHubView` 只有 `state` / `obtained: boolean`（`title-hub.ts:82-99,282-294,326-346`），没有任何文件引用。`movieState.episodes.some(ep => ep.obtained)` 只算布尔；`verifiedFileIds` 可取多个版本。需从追踪状态暴露文件 ID 列表，再查影视库 `findEpisodeByStorageFile`（或做实时解析）。 |
| **电视剧（已追踪、已获取单集）** | **基本可行，需扩展接口** | 页面已按 `trackedSeasonId + episodeCode` 精确取到每集状态（`title-hub.ts:205-225`），且扫描入库时 `library_episodes` 按 `episodeNumber` 存储；但 `EpisodeStatusCell` 未携带 `verifiedFileIds`，且扫描入库与追踪状态是两套独立数据，需要服务端桥接。 |
| **动漫（已追踪、已获取）** | **存在编号映射风险** | 详情页与 TV 共用 `TitleHubView`，`mediaType` 来自 `dbTitle.type`（`title-hub.ts:254`），页面侧无差异；但影视库扫描对动漫/国漫使用 `episodeCodeFromFileName(file.name, seasonNum)` 启发式解析（`library-scanner.ts:479-487`），绝对集数、多季/跨季编号、合集包可能落到非预期季/集，导致按 `episodeCode` 对不上。需要以 `verifiedFileId` 为主键，而非仅靠季集号匹配。 |
| **多版本 / 多画质** | **需定义选片策略** | `EpisodeState.verifiedFileIds` 是数组（多文件）；`LibraryEpisode` 有 `versionTag`、`isDefaultVersion`、`resolution`、`videoCodec`，但扫描器创建时 `isDefaultVersion: false`（`library-scanner.ts:512`），且 `MediaItem.hasMultiVersion` 仅是字段。MVP 取第一条或影视库默认版本，二期提供版本选择。 |
| **未追踪但已入库（详情页显示未追踪）** | **不能直接映射，需新增查询** | `getTitleHubView` 只合并 `trackedStates` 与 TMDB target；未追踪季 `episodes: []`（`title-hub.ts:226-238`）。`MovieHubView` 未追踪时 `obtained: false`（`title-hub.ts:300-307`）。影视库侧虽然有 `tmdbId`，但现有存储只有 `findMediaItemByTmdb(libraryId, tmdbId)`（需先知道 libraryId，`sqlite-media-library.ts:547`），没有跨库按 TMDB ID 查询接口；需新增查询方法或聚合接口。 |
| **已追踪但缺集 / 未播** | **不应播放** | `displayState` 为 `missing_aired` / `unaired` / `unknown`，`obtained: false`。保持现有缺集检索交互不变即可。 |
| **刚下载尚未扫描入库** | **可降级现场解析，但信息不足** | 追踪状态可能已 `obtained: true`（`verifiedFileIds` 有 ID），但 `library_episodes` 尚无记录；可尝试用 `storageId + fileId` 向 `StorageStreamResolver` 解析，但需要 `fileName`（用于响应头/MIME/115 pickCode 换取），`EpisodeState` 未保存。建议先返回“尚未完成入库扫描，无法直达播放”或触发/引导扫描，而非盲猜。 |
| **放弃/整理中（organize）或文件已删/移动** | **有脏数据风险** | 整理会重命名/移动文件（`media-organizer.ts` 等），`verifiedFileIds` / `library_episodes.file_id` 可能立即失效；孤儿清理与 404 现象已有调研（`docs/research/2026-11-20-media-library-orphan-cleanup-and-reconciliation-architecture.md:47,142`）。点击时需容错返回明确错误，并触发缓存失效/重解析或引导重新扫描。 |

---

## 3. 交叉影响与并发 / 冲突分析

### a) 与 `missing-episode-cell` / `episode-target-context` 点击交互的冲突

**无直接冲突，但需严格作用域控制。**

- `MissingEpisodeCell` 仅在 `displayState === "missing_aired"` 时渲染，点击调用 `targetAndScroll`（`missing-episode-cell.tsx:25-32`）。
- 已获取格当前渲染为 `<div className="episode-cell obtained">`（`season-row.tsx:142-147`），**没有点击处理器**。
- `SwapEpisodeCell` 优先于缺集判断（`season-row.tsx:132-141`），待换集保持原有交互。
- 建议：
  - 只对 `displayState === "obtained"` 的格升级为 `<button>` 并绑定播放；
  - 不改 `MissingEpisodeCell`、`SwapEpisodeCell`、`EpisodeTargetContext`；
  - 避免使用 `<details>` 内的嵌套交互元素导致 `summary` 误触发（`SeasonDetails` 使用 `<details open onToggle>`，`season-details.tsx:12-18`），按钮需 `type="button"` 并阻止默认行为；
  - 播放按钮与“缺集格”保持可访问名称区分（例如 `title` / `aria-label` 标明“播放/定向检索”）。

### b) SSR / Streaming / 门禁 / Hydration

- **当前形态**：`ShowPage` 同步导出 + `ShowPageInner` 内 `<Suspense fallback={...}>`（`page.tsx:46-68,656-665`），`ShowContent` 内 `await connection()`（`:87`），满足 `tools/gates/check-blocking-routes.mjs`（禁止 async default、要求动态读取在 Suspense 内）。
- **若把解析逻辑加入 `getDetailView` / `getTitleHubView`**：
  - 会为每个标题/每集增加查询；若顺序查询多集或跨库扫描，会拖慢已流式输出的详情页数据（尽管外壳不阻塞，内容 TTFB 变慢），且可能触发 `check-client-filtering-and-entity-parity` 关注的串行循环调用问题（见 `tools/gates/check-client-filtering-and-entity-parity.mjs` 对 `title-hub.ts` 循环 `await` 的约束）。
  - 推荐 **不在 SSR 聚合播放文件**，保持 `TitleHubSeason` 只是展示状态；点击时由客户端请求按需解析接口。若需要显示“可播放”提示，可仅基于 `obtained`（已有）渲染按钮。
- **Hydration**：新增客户端按钮/弹窗必须遵守 `tools/gates/check-hydration-safety.mjs`：渲染期不得同步访问 `window/document/localStorage`；`MediaryPlayerModal` 已使用 `useEffect` + `mounted` + `createPortal`，复用即可。不要在 SSR 输出随机/时间戳差异内容。
- **Suspense fallback**：`HubSkeleton` 必须保持纯静态，不得挂载异步 Loader（`tools/gates/check-suspense-fallbacks.mjs`）。新增播放组件不要进入 fallback 树。

### c) 115 OAuth / Quark / STRM TTL / 代理规则

- **115 OAuth 旋转**：播放请求会间接触发直链解析与 token 使用；不要在详情页自动批量预热所有已获取集（尤其移动端打开详情页时），否则可能放大 115 解析/限速与跨实例刷新冲突风险（`docs/research/2026-11-13-pan115-oauth-rotation-conflict-research.md`）。只对用户点击的单条解析；如复用 `library-item-modal` 的预热思路，需限制为“单次点击/单集”，并尊重单飞与缓存。
- **115 直链与 UA**：`/api/strm/play` 已按 UA 隔离缓存（`route.ts:470-476`），详情页内置播放器走浏览器请求，UA 一致；外部播放器复制链接时必须保证对应 UA 或走代理。
- **Quark 防盗链 / 404**：继续走 `resolveDeliveryMode` 责任链（`apps/web/lib/playback-mode-policy.ts`、`packages/workflow/src/strm/delivery-mode-resolver.ts:73`），夸克强制代理策略不可绕过；缓存自愈已存在（`route.ts:367-407`），但详情页端点不要另起一套绕过责任链的逻辑。
- **STRM TTL / 302**：`/api/strm/play` 内置 `strm_link_cache` 失效与一次重解析；播放器错误自动降级 `proxyUrl`（`mediary-player-core.tsx:468-482`）。详情页只需正确传入 `streamUrl` / `proxyUrl` / `deliveryMode` / `deliverySource` / `deliveryReason`。
- **代理 / NO_PROXY**：直链解析与播放必须保证网盘域名直连（`AGENTS.md` §6.3 `NO_PROXY` 包含 `115.com` / `.115.com` / `quark.cn` 等）；新接口不要新增会经过 HTTP_PROXY 的外部请求。
- **成员模式锁定**：`modeLocked={!can("storage:browse_any")}`（`library-item-modal.tsx:570`、`video-preview-modal.tsx:30`），且服务端 `resolveConfiguredDelivery` 对无权限账号忽略 `?delivery=`（`route.ts:421-435`）；新接口复用同一规则，避免权限绕过。

### d) 权限 / 鉴权 / 安全 / 门禁耦合

| 约束 | 现状 | 对新增能力的要求 |
| :--- | :--- | :--- |
| 页面权限 | `/show/[tmdbId]` 需 `media:detail`（`page.tsx:101`） | 播放按钮仅对可见页面渲染；服务端播放接口仍需独立校验 `media:play` |
| 播放接口权限 | `/api/library/play/[episodeId]` 使用 `requirePermission(request, "media:play")`（`:20`） | 新端点必须使用 `requirePermission(..., "media:play")`，并在 `apps/web/platform/next-context/route-permission-table.ts` / `route-auth-inventory.test.ts` 登记（白名单外全部需鉴权） |
| 路由自守 | `/api/strm/play/` 在 `SELF_GUARDED_API_PREFIXES` 自守（`self-guarded-routes.ts`） | 若新端点放在 `/api/library/...` 等其他路径，需浏览器 session 或 Bearer，不可误入自守清单；若复用 `/api/library/play/[episodeId]` 则天然受保护 |
| 目录/切换能力 | `storage:browse_any` 决定投送模式覆盖与偏好 | 新端点复用 `shouldHonorDeliveryPreference` / `shouldHonorDeliveryQuery`，成员锁定模式 |
| 凭据脱敏 | `gate:security` 拦截真实 Key/私钥/私网地址，文档必须用占位符（AGENTS.md §7） | 新文档/测试/示例 URL 使用 `127.0.0.1`、`example.com`、`<ADMIN_PASSWORD>`；测试内动态密码需日志脱敏 |
| 模态框门禁 | `gate:modals`：全屏浮层必须 Portal 且 `zIndex >= 9000` | 直接复用 `MediaryPlayerModal`（已 Portal、`zIndex: 9999`），不要自建无 Portal 弹窗 |
| HTTP 超时门禁 | `gate:http-timeout`：`packages/workflow/src` 外部 `fetch` 必须有 signal/timeout | 若在 workflow 层新增网盘探测 fetch，必须带超时；建议复用现有解析器 |
| 依赖门禁 | `gate:deps`（dependency-cruiser） | 详情页引入 `features/player` 时保持既有层级方向，避免跨 feature 循环依赖；可复用 `library` 现有模式或提取共享 play-target 模块 |
| 其他门禁 | `gate:blocking-routes`、`gate:hydration`、`gate:suspense`、`gate:contracts`、`gate:server-actions` 等 | 不新增 async default；客户端组件不渲染期访问浏览器 API；不在 Suspense fallback 放异步组件；类型/契约从共享包导出 |

### e) 竞态与脏数据场景

| 场景 | 现象 | 处理建议 |
| :--- | :--- | :--- |
| 多版本文件 | 同一集有多个 `verifiedFileIds` / `library_episodes` | 服务端返回版本列表（基于 `library_episodes` 的 `versionTag` / `resolution` / `videoCodec` / `isDefaultVersion`），MVP 选默认/首个并允许切换；不要假设 “一集一文件” |
| 正在整理（organize） | 文件被重命名/移动，旧 `fileId` 失效或找不到 | 点击解析失败时返回可读错误（404/解析失败），并提示“正在整理/请稍后重试”；可按 `findEpisodeByStorageFile` 重新匹配或触发局部扫描；避免客户端缓存 URL 长期复用 |
| 刚下载、尚未扫描入库 | 追踪状态 `obtained: true` 但 `library_episodes` 无记录 | 返回明确状态 `not_indexed`（而非直接 404）；可选：从 `verifiedFileIds` + 存储驱动 `getFileInfo` 现场补全文件名/pickCode（受限于现有驱动能力），或引导用户扫描；不要盲猜文件名 |
| 文件已被删除/移动 | `library_episodes.status` 可能非 `active` 或游标失效，解析返回 404/上游错误 | 点击时实时校验/解析，透传错误；复用 `/api/strm/play` 的缓存自愈；可标记失效并提示重新扫描 |
| 整理/替换进行中（`acquiring` / `swap`） | 旧文件仍在，但页面可能显示获取中/待换；旧文件仍可播放 | 对 `displayState === "obtained"` 的格仍可播放（旧文件真实存在）；`SwapEpisodeCell` 保持“待换”交互；是否在获取中禁用播放在 MVP 可不做限制（旧文件可播），但需在文档/验收明确 |
| 追踪状态与影视库不一致 | 影视库扫描失败/延迟，或同一作品在多个盘有不同追踪状态 | 播放解析必须带 `scope`（`connectedStorageId`），与详情页同源；`findEpisodeByStorageFile(storageId, fileId)` 保持盘隔离；跨盘不兜底，避免播到别的盘/别的版本 |

### f) 外部播放器与内置 Web 播放器的关系

- `MediaryPlayerModal` 已提供“复制链接”按钮（`mediary-player-modal.tsx:373-408`）和投送模式切换；提示文案明确：代理模式需本系统登录态，外部播放器应先切 302 直连（`:377-381`）。302 复制链接可直接给 PotPlayer / VLC / IINA 尝试，但需注意 115 UA 签名与缓存键（详见 §1.4）。
- 推荐详情页沿用同一弹窗：默认 Web 播放；若片段格式浏览器不支持（见 §4.2）或用户希望外播，提供“复制直链 / 外部播放器”入口；不要新建第二套播放器 UI。
- 内部播放器无法绕过浏览器解码限制；若未来需要外部播放器协议（`potplayer://`、`vlc://`、`iina://` 或 `.m3u`/`.strm` 下载），属于增强项，需评估跨平台与安全风险（不自动拉起未知协议，复制/下载更稳妥）。

---

## 4. 第三方库复用与业界主流方案对比

### 4.1 仓库现有依赖核查

- 根 `package.json`：已包含 `artplayer ^5.4.0`（播放器核心）、`react ^19.2.7`、`next ^16.2.9`、`lucide-react` 等。
- `apps/web/package.json`：仅 `@media-track/workflow`、`@vercel/analytics`、`undici`。
- **仓库未引入**：`hls.js`、`mpegts.js`、`flv.js`、`vidstack`、`plyr`、`dplayer`、`xgplayer` 等。
- 结论：**不要为“直链文件播放”重复引入播放器库**；ArtPlayer 已集成且带项目定制（状态机、字幕、投送、快捷键、视口、语音增强）。只有当未来需要播放 HLS / fMP4 分片等流媒体协议时才评估 `hls.js`（且其不解决 MKV/HEVC 解码问题）。

### 4.2 业界主流方案对比（详情页直达播放范式）

| 方案 / 产品 | 详情页播放交互 | 浏览器解码与降级策略 | 对本项目可借鉴点 |
| :--- | :--- | :--- | :--- |
| **Jellyfin** | 详情页显示播放按钮、季集列表每集可点播；多版本下拉选择；支持外部播放器/投屏 | 服务端转码/直连结合；Web 端依赖浏览器解码，必要时转码或外播 | 季集格可点击、多版本选择、外播入口；本项目**无转码**，只能保留外播降级 |
| **Emby** | 类似 Jellyfin，剧集详情有播放/续播与版本选择 | 服务端转码/客户端解码；外播器支持 | “直接点集播放 + 版本选择”范式；可借鉴 `isDefaultVersion` |
| **Plex** | 详情页“播放/继续观看”，剧集分集卡片可点；多版本合并后可选版本 | 依赖客户端能力，Plex 服务端可转码 | 分集卡片可点击、播放进度；本项目可先做无转码直达 |
| **Overseerr + Jellyfin/Emby** | 请求页显示“可用”后提供“在 Jellyfin 中观看”跳转或直链 | 实际播放交给媒体服务器 | 状态与播放分离、可用状态与播放器入口解耦 |
| **Alist / OpenList** | 列表/详情文件项点击播放；支持 302 直链与代理；复杂格式需外播 | 浏览器原生播放；对 MKV/HEVC 等支持有限，提供复制链接/外播 | 多存储 302/代理与 UA 处理（项目已实现）；文件条目直达播放 |
| **Vidstack** | 现代 Web Components 播放器，主题与状态扩展强 | 仍依赖浏览器解码；HLS/DASH 需 provider | UI 可替代 ArtPlayer，但迁移成本高、无解码增益，不推荐 |
| **ArtPlayer（本项目已用）** | 支持 `<video>` 能播的容器/编码；插件生态可扩展 | 浏览器原生解码；项目已加错误降级代理、字幕、快捷键 | **直接复用**；不解决 HEVC/AC3/ASS 内嵌 |
| **Plyr** | 轻量 UI 封装，依赖原生 video | 无转码/解码增强 | 无必要替换 ArtPlayer |
| **hls.js** | 播放 HLS（`.m3u8`）分片 | 仅 HLS，不解 MKV/HEVC 直链 | 当前网盘文件播放非 HLS，暂不需要 |
| **mpegts.js / flv.js** | 浏览器 MSE 播放 MPEG-TS / FLV | 仅 TS/FLV，不解 MKV/HEVC/AC3 | 与当前网盘视频文件场景不匹配，不引入 |

### 4.3 浏览器端解码限制与建议

- 项目明确“零转码直链播放”，容器内无 `ffmpeg`（`docs/research/2026-11-13-library-scan-and-player-ux-performance-research.md:311`；`docs/research/2026-11-13-subtitle-matching-and-remaining-optimizations-research.md:118`）。
- 浏览器对 MKV 容器、HEVC/10bit、AC3/DTS 音轨、PGS 位图字幕、内嵌 ASS 支持差异大；即使流可访问也可能出现有声音无画面、无字幕或直接报错。**详情页直达播放必须把“格式不支持 → 复制直链/外部播放器”作为一等降级路径**，而不是假装 Web 播放总能成功。
- 现有外挂字幕仅支持扫描时同目录匹配（`library-scanner.ts:212-227,280-298`），无内嵌轨 demux；详情页播放沿用同一字幕数据即可，不新增转码/解封装依赖。

---

## 5. 分阶段落地方案、改动范围与风险矩阵

### 5.1 推荐方案（MVP + 二期）

#### MVP（目标：已获取/已入库条目点击即可用现有播放器播放）

1. **服务端按需解析能力（核心前置改造）**
   - 新增一个受 `media:play` 保护的播放目标解析接口（推荐 REST，复用现有 `/api/library/play/[episodeId]` 的模式，避免新增 Server Action 与复杂契约），例如：
     - `GET /api/show/play-target?tmdbId=<id>&mediaType=<movie|tv|anime>&season=<n>&episode=<code>&w=<storageId>&t=<type>`；
     - 或扩展现有 `/api/library/play/[episodeId]` 前置一个“追踪集 → `library_episode`”解析函数，并新增 lookup 端点。
   - 解析顺序建议：
     1. 以 `getActiveWorkspaceScope(storageId)` 获取 `accountId` + `connectedStorageId`；
     2. 读取 `getTrackedSeasonState` / `EpisodeState.verifiedFileIds`（需要新增仓库/查询方法暴露 IDs，注意保持 scope 与盘隔离）；
     3. 对每个 `verifiedFileId` 用 `mediaLibraryStore.findEpisodeByStorageFile(storageId, fileId)` 找到 `LibraryEpisode`（含 `fileName`、`pickCode`、`subtitles`、版本信息）；
     4. 如影视库未命中：返回 `not_indexed` / 可选现场补全（需 `fileName`）；不要用空文件名猜测；
     5. 复用 `resolveDeliveryMode`（`packages/workflow/src/strm/delivery-mode-resolver.ts:73`）与 `buildPlayStreamUrls` 生成 `streamUrl` / `proxyUrl`，字幕走 `/api/strm/play/...&delivery=proxy`；
     6. 返回 `deliveryMode` / `deliverySource` / `deliveryReason` / `modeLocked` 依据（是否具备 `storage:browse_any`）。
   - 该接口需登记 `apps/web/platform/next-context/route-permission-table.ts`，并通过 `route-auth-inventory.test.ts`；对 `media:play` 做权限校验。
   - 对未追踪但已入库：如需 MVP 支持，新增影视库按 `tmdbId + mediaType` 的查询（跨库或按当前库），命中 `LibraryMediaItem` 后取对应季/集；可放到二期以减少首版范围。

2. **详情页 UI（仅小改）**
   - `apps/web/features/acquisition/components/season-row.tsx:124-151` `SeasonEpisodeGrid`：
     - 对 `displayState === "obtained"`（且不在 `swap` 集合中）渲染 `<button type="button" className="episode-cell obtained episode-cell-play">`，点击后：
       - 调用解析接口（显示 loading / “解析中”）；
       - 成功后打开 `<MediaryPlayerModal>`，传入解析结果与 `modeLocked`；
       - 失败时内联提示（含“尚未入库扫描 / 整理中 / 文件不存在 / 解析失败”等可读原因），可提供“重试”。
     - `missing_aired` 继续走 `MissingEpisodeCell`；`swap` 继续走 `SwapEpisodeCell`；`unaired` / `provider_ahead` / `unknown` 保持展示。
   - `apps/web/app/show/[tmdbId]/page.tsx` `MovieHub`（`:338-480`）：
     - 当 `view.state === "acquired"` 或 `view.obtained` 时，在 `hub-actions` 或状态徽章旁增加“播放”按钮；点击走同一解析组件。
     - 多版本返回列表时提供默认版本/下拉选择（MVP 可先默认首条，若有多版本返回 `versions` 数组供二期展开）。
   - 创建/复用一个客户端小组件（例如 `apps/web/features/player/components/play-target-button.tsx` 或放在 `features/acquisition/components/` 下）管理解析状态与弹窗，避免在 `SeasonRow` 内复制多份逻辑。
   - 播放器直接复用 `MediaryPlayerModal`（Portal、zIndex 9999、模式锁定、复制链接、错误降级均已具备）。

3. **数据/类型草案**

```ts
// 建议放在 packages/contracts 或 apps/web/features/player 下（按现有契约边界）
export interface PlaybackVersion {
  episodeId?: string;        // library_episodes.id（若已入库）
  storageId: string;
  fileId: string;
  fileName: string;
  pickCode?: string | null;
  versionTag?: string | null;
  resolution?: string | null;
  videoCodec?: string | null;
  isDefault?: boolean;
  subtitles: SubtitleTrackInfo[];
}

export interface PlaybackTargetResponse {
  status: "ok" | "not_indexed" | "missing_file" | "organizing";
  title: string;
  episodeLabel?: string;
  versions: PlaybackVersion[];
  selected?: {
    streamUrl: string;
    proxyUrl: string;
    deliveryMode: "redirect" | "proxy";
    deliverySource?: string;
    deliveryReason?: string;
    subtitles: SubtitleTrackInfo[];
    modeLocked: boolean;
  };
  message?: string;
}
```

> 若希望最小改动，也可在 `getTrackedSeasonStatusView` / `EpisodeStatusCell` 增加可选 `verifiedFileIds?: string[]`，但**不建议**把 `fileName` / `pickCode` / 播放 URL 塞进 SSR 列表数据（性能与安全面都更差）。优先使用“点击后服务端解析”。

#### 二期增强
- **未追踪但已入库**：按 `tmdbId + mediaType` 查询当前账号下影视库条目并映射到季集；详情页未追踪状态也显示可播放入口。
- **多版本选择**：基于 `versionTag` / `resolution` / `videoCodec` 展示版本下拉；支持账号级默认偏好。
- **动漫编号映射**：以 `verifiedFileId` 为主键做桥接；对绝对集数、跨季合集提供 `episodeCode` 归一化/别名映射；必要时在扫描层补充 `absoluteEpisodeNumber` 或映射表。
- **失效/整理自愈**：点击时检测 `library_episodes.status`、上游 404/403；整理完成后使旧缓存失效；复用 `/api/strm/play` 自愈链路；提供“重新扫描”。
- **预取策略（可选）**：仅在用户 hover/聚焦单个已获取格或打开影视库条目弹窗时、对单条目标做 `HEAD` 预热，严格受限于单飞/限速，不做整季批量预热（保护 115 OAuth / 限流）。
- **外部播放器体验**：在播放器弹窗内提供复制 302 直链/下载 `.strm` 或外部协议跳转；明确提示 115 UA 与代理限制。

### 5.2 备选方案对比

| 方案 | 做法 | 优点 | 缺点 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **A. 按需解析接口 + 详情页直达（推荐）** | 点击后服务端解析追踪状态→影视库文件→播放 | 体验目标达成；不改 SSR；复用既有播放器/路由；职责清晰 | 需要新增解析接口与映射逻辑；需处理未入库/动漫/多版本 | **推荐** |
| **B. 详情页已获取格跳转影视库条目弹窗** | 点击后导航到 `/?tab=library` 并定位条目 | 改动最小，完全复用 `LibraryItemModal` 播放 | 不是“直达播放”；未追踪/追踪但未入库场景仍无解；用户多一步 | 仅作降级/兜底，不作为主方案 |
| **C. 直接在详情页内嵌播放器预解析** | 详情页 SSR 预先查全部已获取集并渲染播放按钮链 | 点击零等待 | 查询放大、SSR/流式变慢、数据暴露面变大、115 限流风险；违反按需原则 | 不推荐 |

### 5.3 涉及文件清单（预计改动范围）

> 以下为可行性评估；本轮调研未修改这些文件。

**必须改动 / 新增**
- `apps/web/features/acquisition/components/season-row.tsx`（已获取格 → 播放按钮/状态）
- `apps/web/features/acquisition/components/movie` 相关（实际位于 `apps/web/app/show/[tmdbId]/page.tsx` 内 `MovieHub`）：电影已入库播放按钮
- 新增播放目标解析组件（建议 `apps/web/features/player/components/` 下）
- 新增/扩展播放解析 API：如 `apps/web/app/api/show/play-target/route.ts`，或扩展 `apps/web/app/api/library/play/[episodeId]/route.ts` + 新 lookup 路由
- `apps/web/platform/next-context/route-permission-table.ts`（登记新路由与权限）
- `packages/workflow/src/execution/queries.ts`（若需要暴露 `verifiedFileIds` 或新增解析查询）
- `packages/workflow/src/persistence/...`（按需新增按 `tmdbId` / `verifiedFileIds` 查询影视库的方法）
- `packages/contracts/src/...`（PlaybackTarget / PlaybackVersion 契约，按现有约定）

**复用、一般不修改**
- `apps/web/features/player/components/mediary-player-modal.tsx`
- `apps/web/features/player/components/mediary-player-core.tsx`
- `apps/web/features/player/play-stream-url.ts`
- `apps/web/app/api/strm/play/[taskId]/[fileId]/route.ts`
- `apps/web/app/api/library/play/[episodeId]/route.ts`（模式参考/可复用 `resolveDeliveryMode`）
- `apps/web/features/acquisition/components/missing-episode-cell.tsx`、`episode-target-context.tsx`、`series` 等缺集逻辑（不侵入）
- `apps/web/proxy.ts`（无需改；注意新路由不在自守清单时依赖 session）

**需同步检查的门禁 / 测试**
- `tools/gates/check-blocking-routes.mjs`、`check-suspense-fallbacks.mjs`、`check-hydration-safety.mjs`
- `tools/gates/check-modals-and-dialogs.mjs`、`check-http-timeout.mjs`、`check-security-credentials.mjs`、`check-api-contracts.mjs`
- `apps/web/app/api/route-auth-inventory.test.ts`、`apps/web/features/player/play-stream-url.test.ts`、`apps/web/features/acquisition/contracts/missing-episodes-model.test.ts`
- 新增：解析映射单测、UI 交互单测、E2E/Playwright 验收

### 5.4 验收标准与测试用例建议

**功能验收（Playwright / 实机）**
1. **TV 已获取集**：进入 `/show/<tmdbId>`，展开有“已获取”集的季 → 点击 E01 → 出现解析 loading → 打开 `MediaryPlayerModal`，标题/集号正确，流可起播（至少 `HEAD`/首段 Range 成功，或代理成功返回 200/206）；E21（未播）无播放按钮；缺集格仍点击滚动到“资源检索”并命中该集。
2. **电影已入库**：`state === "acquired"` 显示播放按钮；点击播放成功；`missing`/`untracked` 不显示可播放按钮（二期支持未追踪入库后再补）。
3. **动漫**：已获取集点击可播放；绝对集数/多季场景不误播到其它集（二期重点验收）。
4. **多版本**：同集多文件时默认版本可播；播放器/选择器能切换（二期）。
5. **未入库/失效**：追踪 `obtained` 但影视库无记录时给出可读提示；文件被删/整理时报错可恢复，不出现未捕获异常。
6. **权限与锁定**：无 `media:play` 的用户无法调用解析接口（403）；成员账号播放器不显示投送切换且服务端忽略 `?delivery=`；`storage:browse_any` 用户可切换。
7. **控制台红线**：无 `pageerror` / 未捕获 Promise rejection；无 Hydration mismatch；请求不长时间挂起（超时保护）。

**自动化单测建议**
- 映射纯函数测试：`(trackedSeason, episodeCode, verifiedFileIds, libraryEpisodes)` → selected `LibraryEpisode` / `not_indexed` / `multiple versions`；多盘隔离（不同 `connectedStorageId` 不串）。
- 电影映射：`movieState.episodes[0].verifiedFileIds`（多版本）→ 默认版本选择。
- 动漫编号：绝对集数/多季文件名解析与 `episodeCode` 对齐（可复用 `episode-code.ts` / `library-scanner.ts` 用例）。
- API 权限/契约测试：未登录 401、无权限 403、`media:play` 放行、返回字段包含 `deliveryMode`/`streamUrl`/`proxyUrl`。
- UI 组件测试：已获取格渲染按钮、缺集格仍调用 `targetAndScroll`、`SwapEpisodeCell` 优先、按钮不触发 `<details>` 意外折叠。
- 门禁回归：`npm run gate:blocking-routes`、`gate:suspense`、`gate:hydration`、`gate:modals`、`gate:security`、`gate:http-timeout`。

### 5.5 风险矩阵

| 风险 | 概率 | 影响 | 缓解 |
| :--- | :---: | :---: | :--- |
| 影视库未扫描 / 刚下载未入库导致 `not_indexed` | 高 | 中 | 明确提示 + 可选引导扫描/现场补全；二期补自动触发扫描或复用 post-ingest 同步 |
| 动画/绝对集数映射错集 | 中高 | 中高 | 以 `verifiedFileId` 为主键；补编号归一化与测试；MVP 若无法确认则降级提示而非猜播 |
| 多版本选错文件 | 中 | 中 | 返回版本列表 + `versionTag`/分辨率；提供选择；默认策略可配置 |
| 整理/移动导致旧 `fileId` 失效 | 中 | 中 | 点击实时解析、错误可读；整理后失效缓存/重扫；复用 `/api/strm/play` 自愈 |
| 浏览器不支持 MKV/HEVC/AC3/ASS | 高 | 中 | 保留复制直链/外部播放器；UI 明示不支持原因；不引入转码（保持项目定位） |
| 115 OAuth 旋转 / 限流被放大 | 中 | 高 | 不做批量预热；单次点击单飞解析；遵守缓存与限速；不重试旋转型 refresh |
| 115 直链 UA / 302 外播 403 | 中 | 中 | 复用 UA 隔离缓存、代理回退；外部播放器提示切 302 或使用代理地址；复制链接明确说明 |
| 权限/路由门禁回归 | 中 | 高 | 新路由登记 auth inventory；使用 `requirePermission("media:play")`；补充权限单测 |
| SSR 性能/流式退化 | 低 | 中 | 按需解析，不扩展 SSR 列表；避免循环串行查询；若新增查询用并行与索引 |
| 模块依赖违反 `gate:deps` | 低 | 中 | 复用现有 `features/player` 结构，不反向依赖 `acquisition` → `library` 或制造循环 |

### 5.6 阻断性约束与前置改造项

- **无技术性绝对阻断**：现有播放器、流媒体路由、投屏模式、鉴权与字幕链路可直接复用。
- **前置改造项（不做则无法达到“详情页直达”）**：
  1. **暴露/解析文件引用**：`EpisodeStatusCell` 当前不含 `verifiedFileIds`，电影 `MovieHubView` 不含文件信息；需要服务端查询方法把 `verifiedFileIds` 映射到 `library_episodes`（或新增现场解析）。
  2. **新增/扩展播放解析接口并接入权限**：必须走 `media:play`、登记路由鉴权清单，并复用 `resolveDeliveryMode` / `buildPlayStreamUrls`。
  3. **定义结果状态与降级**：`ok` / `not_indexed` / `missing_file` / `organizing`，避免把未入库或失效文件误报为可播放；浏览器不支持格式时提供外播降级。
- **范围外（建议后续单独立项）**：服务端转码、内嵌字幕提取、动漫绝对集数全量匹配、自动拉起本机外部播放器协议。

---

## 6. 关键代码索引

| 主题 | 文件 / 符号 |
| :--- | :--- |
| 详情页入口与流式边界 | `apps/web/app/show/[tmdbId]/page.tsx:46-68,80-165,656-665` |
| 详情页数据聚合 | `apps/web/lib/title-hub.ts:44-57,82-99,106-165,167-263,272-346` |
| 已获取状态契约 | `packages/workflow/src/execution/queries.ts:12-19,36-97` |
| 追踪集/文件引用模型 | `packages/workflow/src/domain/domain.ts:154-166,385-399,546+` |
| 影视库契约与扫描 | `packages/contracts/src/media-library.ts:43-112`；`packages/workflow/src/library/library-scanner.ts:212-227,280-298,475-519` |
| 影视库按文件查单集 | `packages/workflow/src/persistence/sqlite/sqlite-media-library.ts:731` |
| 影视库播放接口 | `apps/web/app/api/library/play/[episodeId]/route.ts:20,33-100` |
| 详情/影视库条目接口 | `apps/web/app/api/library/items/[itemId]/route.ts:12,38,89` |
| 流媒体出口 | `apps/web/app/api/strm/play/[taskId]/[fileId]/route.ts:148,220-248,289-358,367-435,437-525` |
| 播放器核心/弹窗 | `apps/web/features/player/components/mediary-player-modal.tsx:31-46,124-126,167-197,565-592`；`mediary-player-core.tsx:26-41,468-482` |
| 播放 URL 构造 | `apps/web/features/player/play-stream-url.ts:10-32` |
| 详情页季集格 | `apps/web/features/acquisition/components/season-row.tsx:124-151`；`missing-episode-cell.tsx:13-44`；`episode-target-context.tsx:33-84` |
| 鉴权/代理 | `apps/web/proxy.ts:24-29,58-113`；`apps/web/platform/next-context/self-guarded-routes.ts`；`apps/web/lib/playback-mode-policy.ts:7,24,28` |
| 既有调研/排障 | `docs/strm-plex-302-potplayer-playback-analysis.md`；`docs/research/2026-11-08-storage-preview-and-quark-streaming-404-investigation.md`；`docs/research/2026-11-13-*.md`（OAuth 旋转、STRM TTL、投送模式、播放器性能/字幕）；`docs/research/2026-11-15-member-self-service-password-and-playback-mode-lockdown-research.md`；`docs/research/2026-11-20-media-library-orphan-cleanup-and-reconciliation-architecture.md` |
