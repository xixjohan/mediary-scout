# 历史集号索引修复操作说明（`repair-episode-index.mjs`）

本操作说明对应 `docs/research/2026-12-22-detail-playback-index-diagnosis.md` 第 4–7 节中的 **P1 历史索引修复**：用保守解析器修正影视库 `library_episodes.episode_number` 的历史污染，例如《西游记》1986（TMDB 13923）整季被折叠到 E01、`1986.西游记-22四探无底洞.mp4` / `2000.西游记续集-16观灯金平府.mp4` 被写成 E01 的问题。

> **只改数据库索引，不改网盘/本地视频文件，不改追踪状态，不调用网盘 API。**  
> 默认只读预览；只有显式传 `--apply` 才会写入数据库。

---

## 1. 安全原则与范围限制

- **显式范围限定**：每次只能按 `--library` + `--tmdb` + `--season` 精确操作一个影视库、一个 TMDB 条目、一季；不会跨库、跨作品或跨季修改。
- **解析来源单一**：CLI 动态加载已构建的 `packages/workflow/dist/execution/play-target.js` 中的 `parseEpisodeFileIdentity`（与扫描器/播放护栏同源），并使用 `EPISODE_PARSE_CONFIDENCE_THRESHOLD` 置信度阈值。
- **保守跳过，不猜测**：
  - `ambiguous` / `unmatched` / 低置信度 / 显式季号与所在季不一致的行一律跳过；
  - 动漫库（`library_type = 'anime'`）仅接受文件名显式携带季集映射的 `exact` 行；
  - 目标集号已被另一稳定行占用且无法证明是合法多版本时，跳过并标记 `conflict-target-occupied`；
  - 同一 `(storage_id, file_id)` 重复出现的行整组跳过（`duplicate-file-id`）；
  - 非 `active` 行（缺失/墓碑等）不修改。
- **只修集号**：仅更新 `library_episodes.episode_number` 与 `updated_at`，不改文件名、fileId、binding、状态或文件内容。
- **应用前备份**：`--apply` 有变更时，先用 `better-sqlite3` backup API 生成一致性数据库备份并做 `quick_check` 与 SHA-256 校验。
- **单事务 + 审计表**：同一批次所有 `UPDATE` 和审计插入在单事务内完成，失败整体回滚；旧值写入 `library_episodes_repair_backup`。
- **变更清单**：事务提交后在默认 artifacts 目录写出 JSON 清单（范围、备份信息、变更行、跳过行）。
- **幂等**：重复执行预览/应用时已正确的行计入 `unchanged`；0 项变更的 `--apply` 不备份、不写库、不生成清单。
- **定向回滚**：`--rollback <BATCH_ID>` 只回滚该批次审计行，且只在当前行仍保持当时修复结果时恢复；已被后续修改的行跳过（`changed-since-repair`），重复回滚为 no-op。

---

## 2. 前置检查

### 2.1 构建 CLI 依赖的 dist 模块

CLI 使用 `packages/workflow/dist/execution/play-target.js`。在仓库根目录执行：

```bash
npm run build:workflow
```

若 dist 缺失或与源码不同步，CLI 会直接报错并提示重新构建，不会静默回退到旧逻辑。

### 2.2 备份与维护窗口建议

- 修复前建议在维护窗口/低写入时执行，避免扫描任务同时写入同一季的索引；
- CLI 自带应用前备份，但生产操作仍建议先保留一份独立整库备份（可使用既有 `scripts/sqlite-backup.sh` 或 SQLite `.backup`）；
- 生产容器内执行时，需保证 CLI 能访问数据库文件与 Node/better-sqlite3 运行环境。

### 2.3 确认目标范围（只读）

```sql
-- 查询影视库 id / 名称 / 类型
SELECT id, name, library_type FROM media_libraries ORDER BY id;

-- 确认 TMDB 条目与季
SELECT m.id, m.library_id, m.tmdb_id, m.media_type, m.title, s.id AS season_id, s.season_number
  FROM library_media_items m
  JOIN library_seasons s ON s.media_item_id = m.id
 WHERE m.tmdb_id = 13923
 ORDER BY m.library_id, s.season_number;
```

`--library` 可传影视库 **ID**（推荐，唯一）或名称；名称匹配多个库时 CLI 会报 `AMBIGUOUS_LIBRARY` 并要求改用 ID。

---

## 3. 只读预览（默认行为）

以《西游记》1986 TMDB 13923 第 1 季为例（示例路径/ID 请按实际环境替换）：

```bash
node scripts/repair-episode-index.mjs \
  --db /app/data/mediary.db \
  --library <LIBRARY_ID_OR_NAME> \
  --tmdb 13923 \
  --season 1
```

可选 `--json` 输出结构化结果，便于审计存档：

```bash
node scripts/repair-episode-index.mjs \
  --db /app/data/mediary.db \
  --library <LIBRARY_ID_OR_NAME> \
  --tmdb 13923 \
  --season 1 \
  --json
```

预览会列出：

- 扫描行数、`active` 行数、已正确行数、待修复行数、跳过行数；
- 每条待修复的 `E旧 -> E新`、`fileId`、文件名、解析状态/置信度；
- 每条跳过行及原因（如 `parse-ambiguous`、`parse-unmatched`、`non-active-status`、`conflict-target-occupied`）。

预览只以只读方式打开 SQLite，不会创建备份、审计表或修改任何数据。确认变更集合符合预期后再执行应用。

---

## 4. 应用修复

```bash
node scripts/repair-episode-index.mjs \
  --db /app/data/mediary.db \
  --library <LIBRARY_ID_OR_NAME> \
  --tmdb 13923 \
  --season 1 \
  --apply
```

第 2 季同样需要单独执行（把 `--season` 改为 `2`）：

```bash
node scripts/repair-episode-index.mjs \
  --db /app/data/mediary.db \
  --library <LIBRARY_ID_OR_NAME> \
  --tmdb 13923 \
  --season 2 \
  --apply
```

可选参数：

- `--backup-dir <DIR>`：指定备份与清单目录；默认是数据库同级的 `repair-artifacts/`；
- `--manifest <FILE>`：指定变更清单 JSON 路径（已存在时拒绝覆盖）；
- `--json`：打印结构化结果，包含 `batchId`、备份路径/校验信息、清单路径与变更/跳过明细。

### 4.1 产物示例（默认目录）

- 数据库备份：`<DB_DIR>/repair-artifacts/episode-index-<BATCH_ID>.db`
- 变更清单：`<DB_DIR>/repair-artifacts/episode-index-<BATCH_ID>.json`
- 库内审计表：`library_episodes_repair_backup`（按 `batch_id` 保存旧集号、新集号、旧 `episode_name`、旧/新 `updated_at`、文件信息与回滚标记）

终端会打印本次 `批次号`；请保存该 `BATCH_ID`，回滚时需要。

### 4.2 幂等复跑

修复成功后再次执行同一预览/应用命令，应显示 `待修复=0`；`--apply` 在 0 项变更时不会生成新备份、不会写库或审计表。

---

## 5. 修复后验证（只读）

```sql
-- 查看目标季集号分布：应无整季全部落在 E01 的异常
SELECT s.season_number, e.episode_number, COUNT(*) AS rows, COUNT(DISTINCT e.file_id) AS files
  FROM library_episodes e
  JOIN library_seasons s ON s.id = e.season_id
  JOIN library_media_items m ON m.id = s.media_item_id
 WHERE m.tmdb_id = 13923
   AND e.status = 'active'
 GROUP BY s.season_number, e.episode_number
 ORDER BY s.season_number, e.episode_number;

-- 检查同一 (storage_id, file_id) 是否存在重复 active 行
SELECT storage_id, file_id, COUNT(*) AS c
  FROM library_episodes
 WHERE status = 'active'
 GROUP BY storage_id, file_id
HAVING c > 1;

-- 查看修复批次审计
SELECT batch_id, COUNT(*) AS rows, SUM(CASE WHEN rolled_back_at IS NULL THEN 0 ELSE 1 END) AS rolled_back
  FROM library_episodes_repair_backup
 GROUP BY batch_id
 ORDER BY batch_id DESC;
```

功能回归要点：

- **未追踪电视剧**：`GET /api/show/play-target` 的 S01E01 / S01E02 各返回对应集文件，E02 不再为空；冲突/无法解析行不会静默返回为正常版本；
- **《西游记》1986**：每季/每集分布为 E01–E25（或该集合法的多版本），`1986.西游记-01猴王初问世.mp4` 命中 E01，`1986.西游记-22四探无底洞.mp4` 命中 E22，`2000.西游记续集-16观灯金平府.mp4` 在第 2 季命中 E16；
- **未追踪电影 2487**：不受此 CLI 影响，仍保持既有可播路径；
- **已追踪《凡人修仙传》S01E16**：已追踪 `verifiedFileIds` 路径不受影响、版本不重复；
- 页面/接口权限、工作区/网盘隔离与投送模式策略不被修改。

---

## 6. 安全定向回滚

### 6.1 按批次回滚数据库索引

使用应用时输出的完整 `BATCH_ID`：

```bash
node scripts/repair-episode-index.mjs \
  --db /app/data/mediary.db \
  --rollback <BATCH_ID>
```

可选 `--backup-dir <DIR>` / `--manifest <FILE>` / `--json`。回滚会：

1. 仅读取 `library_episodes_repair_backup` 中该 `batch_id` 的行；
2. 逐行校验当前行仍为 `season_id` 一致、`episode_number = new_episode_number`、`updated_at = new_updated_at`（即修复后未被后续修改）；
3. 通过校验的行在同一事务内恢复旧集号、旧集名、旧 `updated_at`，并在审计表写入 `rolled_back_at` / `rollback_batch_id`；
4. 已回滚的行再次执行会被跳过（`already-rolled-back`），重复回滚是幂等的；
5. 已被后续修改/删除/换季的行会跳过并报告原因（`changed-since-repair` / `missing-episode` / `season-changed`），不会覆盖较新的数据。

成功回滚后会生成 `episode-index-rollback-<ROLLBACK_BATCH_ID>.json` 清单（默认在 `repair-artifacts/`）。

### 6.2 整库恢复（备选）

若需恢复到修复前的全局状态：停止服务后，用第 4.1 节生成的数据库备份文件覆盖/恢复 SQLite（注意同时处理 WAL/SHM 一致性，或在停写状态下操作），再启动服务检查 `/api/health` 与目标详情页。**回滚不涉及、也不删除任何网盘原文件。**

---

## 7. 常见问题

| 现象 | 原因与处理 |
| :--- | :--- |
| `DIST_NOT_FOUND` / `DIST_LOAD_FAILED` | 未构建或构建失败；在仓库根目录执行 `npm run build:workflow` 后重试 |
| `INVALID_ARGUMENT` 缺少 `--library/--tmdb/--season` | 本 CLI 不做全库修复，必须显式限定范围 |
| `LIBRARY_NOT_FOUND` / `AMBIGUOUS_LIBRARY` | 用只读 SQL 查询 `media_libraries.id`，改用唯一 ID |
| `MEDIA_ITEM_NOT_FOUND` / `UNSUPPORTED_MEDIA_TYPE` | 确认影视库/TMDB/媒体类型正确；本工具仅支持 TV/动漫季，不处理电影条目 |
| 大量 `parse-unmatched` / `parse-ambiguous` | 命名不符合可审计规则，工具不会猜测；需人工核对文件名或后续补充保守解析规则并重扫 |
| `conflict-target-occupied` | 目标集号已有无法证明为合法多版本的稳定行；需人工核查该季后再处理 |
| 回滚显示 `changed-since-repair` | 修复后该行又被扫描/人工修改；不要强行覆盖，先核对最新数据 |
