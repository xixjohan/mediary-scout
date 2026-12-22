# iPhone SE3 (375×667) 移动端播放器布局与交互诊断调研

- **日期**：2026-12-22
- **基线**：`mediary` 分支 `967905a7`
- **范围**：`apps/web/features/player/**`、`apps/web/app/globals.css`、设计系统样式与弹窗/门户基础设施
- **方法**：任务提供的 iPhone SE3 竖屏截图现象 + 只读源码审计 + `artplayer@5.4.0` 运行时/类型定义核对 + 布局算术推演；**本次仅写调研文档，未修改业务代码、样式、依赖或部署环境，未连接真实设备**
- **脱敏说明**：本文不包含真实部署地址、账号、密码、Cookie、Token 或主机信息；示例地址仅使用 `127.0.0.1` 或占位符

> 证据标记：**【实测】** = 任务单描述的真实截图现象（本次未复现截图）；**【源码】** = 当前仓库源码/依赖源码可直接确认；**【推断】** = 基于 CSS/布局计算或浏览器行为的静态推演，需真机或 Playwright 复核。

---

## 0. 结论摘要

| 现象 | 结论 | 根因层级 | 优先级 | 置信度 |
| :--- | :--- | :--- | :--- | :--- |
| 顶部按钮重叠、右侧裁切、关闭按钮不可见 | **P0 阻断**：顶部栏是为宽屏设计的单行 `flex` 布局，无换行/折叠/移动端断点；右侧操作组 `flexShrink: 0` 且总宽远超 375px，被内层 `overflow: hidden` 直接裁切；左侧模式徽标同样 `whiteSpace: nowrap + flexShrink: 0`，会溢出左容器与右侧按钮视觉压盖 | 布局/响应式缺失 | **P0** | 源码已证 + 截图一致；具体像素重叠量为推断 |
| iOS 移动端无法看到关闭按钮且无 Esc | **P0**：关闭按钮位于最右且被裁切；唯一替代是点击背景，但背景仅剩约 `2vw × 4vh` 边缘；顶部栏还依赖 `onMouseMove` 唤醒，触屏没有可靠的鼠标移动事件 | 可达性/交互 | **P0** | 源码已证；触屏事件路径需真机复核 |
| 诊断卡片常驻遮挡竖屏画面 | 投送决策卡固定 `top: 82px`、始终渲染且 `pointerEvents: none`，不随控制层渐隐，也不可收起 | 信息架构 | **P1** | 源码已证 |
| 底部提示胶囊在移动端显示桌面快捷键且文字折成 3 行 | 胶囊常驻渲染（默认 `auto` 随控制层出现），文案来自桌面键盘注册表；容器 `inline-flex` 无 `flexWrap`/`maxWidth`，窄屏下内部文本被压缩换行 | 交互/响应式 | **P1** | 源码已证 |
| Artplayer 控制条在 375px 下控件过密 | 桌面能力全部开启（`pip`/`setting`/`airplay`/`fullscreenWeb`/`fullscreen`/自定义字幕按钮等），Artplayer 默认图标控件 36px、控制条高度 46px，加上时间/进度在内 9 个左右控件在 360px 内必然拥挤；Artplayer 对移动端仅自动跳过截图/右键菜单/tooltip，不会自动精简控制条 | 控件配置/信息架构 | **P1** | 源码与依赖源码已证；具体控件数为推断 |

**一句话判断**：这不是单个按钮样式问题，而是播放器弹窗**完全没有移动端布局分支**：顶部固定单行工具栏、底部桌面快捷键胶囊、常驻诊断卡、Artplayer 全量桌面控件四层叠加，在 375×667 竖屏上系统性超宽。**无需引入新的播放器或 UI 框架**，复用现有 Artplayer + React Portal + 内联样式/设计令牌即可完成 P0/P1 改造。

---

## 1. 问题清单与源码证据

### 1.1 顶部工具栏重叠、右侧裁切、关闭按钮不可达（P0）

**【实测】** 任务描述：375×667 竖屏截图中：

- 「自动渐隐」与背后「服务器…」按钮文字互相压盖；
- 「切为302直连」压住右侧边缘；
- 「复制链接」被裁切为「复制链」；
- 最右侧关闭（×）按钮不可见。

**【源码】布局链**：

1. **整个播放器是 Portal 全屏固定层**：`apps/web/features/player/components/mediary-player-modal.tsx:167-181` 使用 `createPortal(..., document.body)`，外层 `position: fixed; inset: 0; padding: 0.5rem`，点击背景关闭（`onClick={onClose}`）。
2. **内层影院视口固定尺寸且裁剪溢出**：`mediary-player-modal.tsx:183-197`：
   - `width: 96vw`、`height: 92vh`、`borderRadius: 14px`、`overflow: hidden`。
   - 在 375px 宽视口下：内层宽度约 `375 × 0.96 = 360px`；外层还有 `padding: 0.5rem`（8px×2），内容区仅约 359px，内层 360px 已有约 1px 溢出风险。
3. **顶部栏单行 flex、无换行/无响应式断点**：`mediary-player-modal.tsx:199-215`：
   - `position: absolute; top: 0; left: 0; right: 0; height: 76px`；
   - `display: flex; align-items: flex-start; justify-content: space-between`；
   - `padding: 1rem 1.4rem` → 375px 下内容可用宽度约 `360 - 2×22.4 ≈ 315px`；
   - `zIndex: 9999`；`opacity/pointerEvents` 随 `controlsVisible` 切换，没有 `flex-wrap`。
4. **左侧标题/徽标组**：`mediary-player-modal.tsx:218-225`：
   - `display: flex; minWidth: 0; maxWidth: 65%`（375px 下约 205px）；
   - 图标 32px（`227-240`）；标题有 `overflow: hidden; textOverflow: ellipsis; whiteSpace: nowrap`（`242-255`）；
   - **模式徽标** `257-292`：`whiteSpace: nowrap; flexShrink: 0; display: inline-flex`，内部还拼接 `deliverySource`（`284-291`），且没有 `maxWidth` / `overflow: hidden` / `text-overflow`。左容器本身也没有 `overflow: hidden`。
5. **右侧操作组**：`mediary-player-modal.tsx:296-303`：
   - `display: flex; alignItems: center; gap: 0.6rem; flexShrink: 0`；
   - 依次渲染：提示条切换（`305-326`，文案「自动渐隐/隐藏/常显」）、投送模式切换（`328-350`，「切为302直连/代理模式」）、可选「恢复默认」（`352-371`）、复制链接（`373-408`，「复制链接/已复制/请手动复制」）、关闭按钮（`410-432`）。
6. **关闭按钮**：`mediary-player-modal.tsx:410-432`：
   - `width: 32px; height: 32px; borderRadius: 50%`，`aria-label="关闭播放器 (Esc)"`、`title="关闭 (Esc)"`；
   - 位于右侧组末尾，先被右侧组整体超出容器，再被内层 `overflow: hidden` 裁切。
7. **右侧组总宽计算（【推断】）**：
   - 按钮高度受 `.btn-sm` 影响（`apps/web/design-system/foundations/controls.css:68-74`，`height: 28px`），但内联 `padding: 0.35rem 0.6/0.75rem` 与图标/文字宽度叠加；
   - 五个按钮（提示条、切换、恢复默认、复制、关闭）+ 4 个 `0.6rem` 间距的固有宽度大致在 400~470px 量级，显著超过约 315px 可用宽度；
   - 右侧组 `flexShrink: 0` 不收缩 → 向右溢出并被 `overflow: hidden` 裁掉。左侧容器 `maxWidth: 65%` 且 `minWidth: 0`，但内部徽标 `flexShrink: 0` 且容器不裁剪 → 徽标溢出左侧容器，与后续绘制的右侧按钮在视觉上叠压。该推演与截图中「自动渐隐」压住「服务器…」、右侧按钮/关闭按钮消失的现象一致。
8. **触屏唤醒问题（【源码】+【推断】）**：
   - `mediary-player-modal.tsx:196` 只绑定 `onMouseMove={resetHideTimer}`；
   - `resetHideTimer` 在 `73-81` 定义，3.5 秒后把 `controlsVisible` 置为 `false`；
   - 组件内没有 `onTouchStart` / `onPointerDown` / `onPointerMove` 监听；触屏设备上控制层渐隐后缺少稳定唤醒入口（部分浏览器 tap 会合成鼠标事件，但行为不可依赖）；
   - 当 `controlsVisible === false` 时顶部栏 `pointerEvents: none`（`212-213`），关闭按钮也不可点击。
9. **背景关闭的物理可达性（【推断】）**：
   - 外层背景只在内层视口四周露出：左右约 `2vw ≈ 7.5px`，上下约 `4vh ≈ 26.7px`；
   - 内层 `onClick` 阻止冒泡（`195`），画面内点击不会关闭；iOS 无 Esc 键（快捷键说明仍提示 Esc，见 `player-shortcuts.ts:153-158` 与 `mediary-player-modal.tsx:555-558`）。因此关闭 X 被裁切后，用户极易被困在播放器内。

**额外关联风险（【源码】）**：`apps/web/features/player/components/show-play-target-trigger.tsx:216-278` 的 `VersionBar` 使用 `position: fixed; bottom: 1.25rem; zIndex: 10002`，高于播放器弹窗 `zIndex: 9999`；多版本场景下会覆盖 Artplayer 底部控制条，移动端还需叠加安全区处理。`NoticeOverlay`（`286+`）固定 `top: 1.25rem; zIndex: 10002`，也可能压在顶部栏之上。

### 1.2 投送决策诊断卡片常驻占屏（P1）

**【实测】** 截图显示「投送决策：已记忆的投送偏好：服务器分片代理（刷新后保持）」常驻在视频上方，占据竖屏大量空间。

**【源码】** `mediary-player-modal.tsx:436-459`：

- 注释明确「P2-C：投送决策原因常驻展示（不随顶部控制层渐隐，避免只能 hover 才看到）」；
- `position: absolute; top: 82px; left: 1.4rem; zIndex: 9998`；
- `maxWidth: min(62%, 720px)`（375px 内层下约 223px），`padding: 0.3rem 0.7rem`，`fontSize: 0.74rem`，`lineHeight: 1.45`；
- `pointerEvents: none`，不可点击展开/收起；
- 渲染条件为无条件渲染（仅受组件挂载影响），没有移动端隐藏或折叠逻辑；
- 文案来自 `decisionText`（`163`）与 `deliveryControlText`，在窄屏会换行成多行卡片。竖屏 375×667 下弹窗高度约 613px，该卡片常驻覆盖视频画面上部。

### 1.3 底部快捷键胶囊在移动端冗余、挤压折行（P1）

**【实测】** 截图显示底部胶囊包含键盘图标与桌面快捷键提示：「空格播放/暂停 · 左右快进退 · F 全屏 · M 静音 · V 字幕 · [ ] 倍速 · ? 查看全部」，左侧「Web Audio 人声增强」被挤压折成 3 行。

**【源码】**：

1. `mediary-player-modal.tsx:461-505`：
   - 条件 `hintVisibility !== "hidden"`；默认值 `auto`（`68`）；
   - `position: absolute; bottom: 64px; left: 1.4rem; zIndex: 9999`；
   - `display: inline-flex; alignItems: center; gap: 0.65rem`，**没有 `flexWrap`、`maxWidth`、`whiteSpace: nowrap` 或移动端隐藏**；
   - 显示逻辑 `opacity: hintVisibility === "always" || controlsVisible ? 1 : 0`（`479`），即默认 `auto` 时控制层可见它就出现；
   - 左侧「Web Audio 人声增强」为 inline-flex span（`484-486`），窄容器中 flex item 被压缩，中文文本逐字换行，形成截图中 3 行；
   - 文案直接渲染 `SHORTCUT_HINT`（`488`）；
   - 键盘图标按钮打开快捷键帮助面板（`495-503`）。
2. `apps/web/features/player/player-shortcuts.ts:173-175`：
   - `SHORTCUT_HINT = "空格播放/暂停 · 左右快进退 · F 全屏 · M 静音 · V 字幕 · [ ] 倍速 · ? 查看全部"`，硬编码桌面键盘提示，没有根据 `pointer: coarse` / 触屏设备切换。
3. `mediary-player-modal.tsx:508-560`：帮助面板同样是键盘快捷键列表（`SHORTCUT_SUMMARY` + Esc 行），移动端打开后信息价值低，关闭按钮也仅 16px 图标（`537-544`），触控目标过小。
4. `apps/web/features/player/player-preferences.ts:14-28`：提示条偏好保存在 `localStorage` 的 `mediary.player.hintVisibility`，跨设备/跨输入方式共用，没有移动端单独策略。
5. 与其他浮层冲突（【推断】）：胶囊 `bottom: 64px`，Artplayer 默认底部控制区高度变量 `--art-bottom-height: 100px`（见 1.4），`VersionBar` 固定在 `bottom: 1.25rem`（约 20px）且 `zIndex: 10002`，在多版本场景下会与 Artplayer 控制条/提示胶囊争夺底部空间。

### 1.4 Artplayer 控制条在 375px 下控件过密（P1）

**【实测】** 截图显示底部控制条同时出现播放、音量、时间、设置、画中画、投屏、网页全屏、全屏等 7+ 控件，间距过紧。

**【源码】项目初始化配置**：`apps/web/features/player/components/mediary-player-core.tsx:196-372`：

- `pip: true`（`204`）
- `screenshot: true`（`210`）
- `setting: true`（`211`）
- `flip: true`（`212`）
- `playbackRate: true`（`213`）
- `fullscreen: true`（`218`）
- `fullscreenWeb: true`（`219`）
- `miniProgressBar: true`（`220`）
- `playsInline: true`（`223`）
- `airplay: true`（`225`）
- `hotkey: false`（`230`，快捷键统一由自研注册表处理）
- `settings` 自定义菜单：音量增益、画面适配、播放统计、字幕、字幕编码（`250-371`）
- 订阅轨存在时额外通过 `art.controls.add` 在右侧追加字幕按钮（`380-391`）；
- **没有**传入 `controls` 精简列表，也**没有**根据屏幕宽度/触屏能力做分支。

**【源码】Artplayer 5.4.0 行为**（`node_modules/artplayer/dist/artplayer.mjs` 与 `types/option.d.ts`）：

- 默认控件注册顺序（`artplayer.mjs:1510-1615` 附近）：
  - 左侧：播放、音量、`time`（`!isLive` 时）；
  - 右侧：`screenshot`（条件 `option.screenshot && !isMobile`，`1556`，移动端会自动跳过）、`setting`（`1569`）、`pip`（`1574`）、`airplay`（`1583`，仅当 `window.WebKitPlaybackTargetAvailabilityEvent` 存在，iOS Safari 通常存在）、`fullscreenWeb`（`1590`）、`fullscreen`（`1599`）；
  - 最后追加 `option.controls`（`1610`）→ 项目的自定义字幕按钮。
- 因此 iOS 移动端实际可能出现：播放、音量、时间（左）+ 设置、画中画、AirPlay 投屏、网页全屏、全屏、字幕（右），合计约 9 个控件（截图描述 7+ 与此吻合，具体数量取决于浏览器能力检测【推断】）。
- 移动端检测是 Artplayer 内部 UA 判断 `isMobile`（`artplayer.mjs:246`），**不是可配置项**；其内部对移动端只做少量自动处理：tooltip 跳过（`296`）、contextmenu 不初始化（`978`）、screenshot 跳过（`1556`）。**不会自动精简 `setting`/`pip`/`airplay`/双全屏按钮**。
- 控件尺寸来自 Artplayer 注入样式变量（`artplayer.mjs:4475` 的 `style` 常量）：
  - `--art-control-height: 46px`
  - `--art-control-icon-size: 36px`
  - `--art-bottom-height: 100px`
  - `--art-padding: 10px`
- 9 个左右控件按 36px 图标宽度 + 时间控件额外文字宽度 + `--art-padding`，总宽已接近或超过 360px 内层宽度；即使未溢出，间距也极紧【推断】。同时 36px 控件小于 44px 触控推荐值（见 P2）。
- Artplayer 支持通过 `option.controls` / `art.controls.add/remove` 与 `option.settings` 定制控件和设置项（`types/option.d.ts:240-255`、`types/component.d.ts` 的 `Component.add/remove`），无需替换播放器内核。

### 1.5 其他相关现状（非截图主诉，但与移动端验收相关）

- **弹窗尺寸使用 `vh` 而非动态视口**：`mediary-player-modal.tsx:183-194` 的 `height: 92vh`。iOS Safari 地址栏/工具栏变化时 `vh` 与可视视口存在偏差【推断】，竖屏下底部可能被浏览器 UI 遮挡或留白；建议使用 `100dvh` + `env(safe-area-inset-*)`。
- **未设置 `viewport-fit=cover`**：`apps/web/app/layout.tsx` 当前只有 `metadata`，未导出 `viewport`；全仓检索未见 `viewport-fit` 声明（仅若干 feature CSS 使用了 `env(safe-area-inset-*)`，如 `acquiring-modal.css:599-629`、`assistant-chat.css:1195`）。在 iOS 上若未声明 `viewport-fit=cover`，`env(safe-area-inset-*)` 多数场景返回 0【推断】；后续补安全区适配时需一并评估根布局 `viewport` 配置对其它页面的影响。
- **缺少滚动锁定**：播放器弹窗未在挂载时锁定 `body` 滚动；移动端可能背景页面跟随手势滚动【推断】。
- **状态提示条位置**：`mediary-player-core.tsx:539-577` 的播放阶段提示 `position: absolute; bottom: 96px; left: 50%`，在移动端可能与提示胶囊/控制条重叠。
- **遥测 HUD**：默认 `telemetryLevel = "off"`（`mediary-player-core.tsx:67`），用户手动开启后 `player-telemetry-hud.tsx:22-38` 固定 `top: 52px; right: 12px; maxWidth: min(360px, calc(100% - 24px))`，在 375px 下会与顶部栏/投送决策卡重叠【推断】。当前截图未开启，不影响主诉，但改造时应一起收纳。

---

## 2. 是否需要优化与优先级分级

**结论：需要优化，且顶部关闭/裁切属于阻断级缺陷。** 建议按以下优先级拆分：

### P0 — 阻断级（必须优先修复）

1. **顶部栏移动端重构，保证关闭按钮 100% 可达**
   - 375px 宽度下关闭按钮必须固定可见，不能被右侧操作组挤出或被 `overflow: hidden` 裁切；
   - 关闭按钮触控目标 ≥ 44×44px（视觉可保持 32px 圆形，用透明 padding 扩大命中区）；
   - 移动端将非首屏操作（提示条切换、投送模式切换、恢复默认、复制链接）折叠进「更多」菜单/Popover，或放到第二行横向滚动；
   - 标题/模式徽标设置 `minWidth: 0`、`overflow: hidden`、`textOverflow: ellipsis`；徽标在窄屏可只保留状态点 + 短文案或藏入菜单；确保任何元素 `rect.right <= viewportWidth` 且互不重叠。
2. **修复触屏控制层唤醒与关闭路径**
   - 在弹窗/播放器区域同时监听 `onPointerDown` / `onTouchStart`（以及 Artplayer 的 tap 事件或 `document` 级 pointer 监听）重置 3.5s 隐藏计时；
   - `controlsVisible === false` 时保留一个可点击的唤醒区域，或点击视频区域先显示控制层而非无响应；
   - 保留背景点击关闭的同时，确保关闭按钮始终可用；可考虑在 `showHelp` 等二级层提供独立关闭；
   - 移动端弹窗使用 `width: 100vw; height: 100dvh; maxWidth/height` 铺满安全区，避免仅剩 7.5px 的背景点击区。

### P1 — 体验级（紧随 P0）

3. **移动端隐藏桌面快捷键胶囊与快捷键帮助入口**
   - 通过 `(hover: none) and (pointer: coarse)` 媒体查询或 `matchMedia` 判定移动/触屏设备：隐藏 `SHORTCUT_HINT` 胶囊与键盘图标，避免占用底部空间；
   - 若需要提示，可替换为触屏手势提示（单击显示/隐藏控制、左右滑动快进等，按实际实现能力给出）；
   - 快捷键帮助面板保留给键鼠设备；移动端不展示键盘键位表。
4. **投送决策/诊断信息折叠进「更多/信息」抽屉或 Popover**
   - 顶部「更多」菜单或信息图标承载：投送模式、决策原因、投送来源、可选的播放统计入口；
   - 默认收起，点击展开，可点击遮罩/关闭按钮收起；不再常驻覆盖视频；
   - 遥测 HUD 开启时同样放入可收起面板或在移动端缩减为一行摘要。
5. **Artplayer 移动端控制条精简与 iOS 安全区适配**
   - 移动端仅保留核心控件：播放/暂停、时间/进度、字幕（存在时）、设置/更多；将画中画、AirPlay、网页全屏、原生全屏按能力合并为「更多」或在设置面板中选择；
   - 音量在 iOS 上由硬件按键控制，可隐藏或收纳；避免同时展示两个全屏按钮；
   - 使用 Artplayer 支持的 `option.controls` / `art.controls.remove` / 条件配置（根据 `matchMedia` 与 `WebKitPlaybackTargetAvailabilityEvent`）或移动端 CSS 变量覆写：
     - 调整 `--art-control-icon-size` / `--art-control-height` 使可点击区域 ≥ 44px；
     - 控制条底部留出 `env(safe-area-inset-bottom)`，顶部/左右同样处理；
     - 避免 `VersionBar` 与 Artplayer 控制条重叠（移动端调整 `bottom` 或层级/位置）；
   - 如使用 `env(safe-area-inset-*)`，同步评估 `layout.tsx` 的 `viewport` 导出（`viewportFit: "cover"`），并加 `fallback 0px`。

### P2 — 增强级

6. **全局触控目标 ≥ 44×44px**：顶部所有按钮、关闭按钮、菜单项、快捷键帮助关闭按钮、版本切换按钮均满足最小触控尺寸。
7. **横竖屏与动态视口适配**：`100dvh`、`visualViewport` / orientation change 处理；横屏时保证控制条与安全区；竖屏时视频适配逻辑（现有 `player-viewport.ts`）与新布局协同，避免决策卡/Popover 遮挡。
8. **移动端性能与降级**：减少大范围 `backdropFilter: blur` 在低端设备上的合成开销；Artplayer 控制条自动隐藏与自研顶部栏状态统一；滚动锁定与焦点管理。

---

## 3. 现有基础设施与第三方库复用性评估 + 业界主流方案对比

### 3.1 项目现有基础设施盘点

| 基础设施 | 现状 | 复用性评估 |
| :--- | :--- | :--- |
| React 19 + `createPortal` | 播放器已用 `createPortal(..., document.body)`（`mediary-player-modal.tsx:167-181`）；项目内大量弹窗均用 Portal（如 `library-item-modal.tsx`、`video-preview-modal.tsx`、设置类弹窗） | **直接复用**。已有弹窗门禁要求全屏 fixed 浮层使用 Portal 且 `z-index ≥ 9000`（`tools/gates/check-modals-and-dialogs.mjs`），新 Popover/Sheet 可继续沿用 Portal + 内联/CSS 类，不需要引入 Dialog 库 |
| 样式体系 | **无 Tailwind**（根 `package.json` 与 `apps/web/package.json` 未声明 Tailwind/PostCSS 配置）；以 CSS 变量令牌 + 全局/feature CSS + 内联 `style` 为主 | **直接复用**。设计令牌在 `apps/web/design-system/tokens/primitive.css`、`semantic.css`，按钮在 `foundations/controls.css`。注意 `globals.css` 目前只有全屏铺满修补（`135-143`），没有播放器移动端规则；可新增 `features/player/styles/*.css` 并在 `globals.css` `@import`，或先以组件内响应式逻辑 + 局部 CSS 类实现 |
| 现有移动端弹窗范式 | `apps/web/features/acquisition/styles/acquiring-modal.css:587-641` 已有完整移动端方案：`@media (max-width: 720px)` 下全屏化、`height: 100dvh`、`env(safe-area-inset-top/bottom)`、`min-height: 44px` 触控目标 | **可直接借鉴**。说明项目已接受「移动端全屏弹窗 + 安全区 + 44px 触控」规范，播放器只需补齐同类断点 |
| 响应式检测手段 | 已有 `window.matchMedia("(max-width: 860px)")` 用法（`settings-attention-badge.tsx`）；CSS `@media` 断点已有 720/420/376/360px | **直接复用**。可增加 `useMediaQuery`/`matchMedia` 轻量 hook 或纯 CSS 断点；避免引入重型响应式库 |
| 共用 UI 组件 | `apps/web/components/ui` 仅有 `app-confirm-dialog.tsx`、`pagination-bar.tsx`、`markdown-content.tsx`；**没有 Popover / Sheet / Drawer 组件** | 需**新建轻量 Popover/Sheet**（Portal + 点击外部关闭 + 焦点/滚动锁定），或评估引入无样式 primitives |
| 第三方依赖 | 根依赖仅有 `artplayer@^5.4.0`、`lucide-react`、`next`、`react` 等；lockfile 中无 `vidstack`、`plyr`、`media-chrome`、`@radix-ui/*` | 引入新播放器/UI 库意味着新增依赖与迁移成本，当前不建议 |
| 质量门禁 | 已有 `gate:modals`、`gate:layout`、`gate:fullscreen`、`gate:style`、`gate:security`、Playwright 响应式测试（`tests/e2e/*-responsive.spec.ts` 已覆盖 375px 页面） | **复用门禁与 Playwright 体系**补充播放器移动端用例；注意 `gate:fullscreen` 依赖当前 `globals.css` / `mediary-player-core.tsx` 契约，改动不要破坏 `html.mediary-fullscreen` |

### 3.2 Artplayer 内置能力复用性

- **`isMobile` 不是 Artplayer 配置项**：`types/option.d.ts` 中没有 `isMobile` 选项；`artplayer.mjs:246` 仅做内部 UA 识别，并通过 `types/utils.d.ts` 暴露 `isMobile` 工具属性。因此不能通过 `new Artplayer({ isMobile: true })` 控制；需由项目侧自行检测并传入不同配置/CSS。
- **移动端相关内置选项**：`types/option.d.ts:193-225` 提供 `playsInline`、`lock`、`gesture`、`fastForward`、`autoOrientation`、`airplay` 等；当前项目只开启了 `playsInline: true` 与 `airplay: true`，未显式配置手势/锁屏/自动横屏。可按产品决策补充。
- **控件精简能力**：Artplayer 支持 `option.controls` 自定义控件列表（`types/option.d.ts:250`）、`option.settings` 自定义设置菜单（`255`）、`art.controls.add/remove/update`（`types/component.d.ts`）。当前项目已经通过 `art.controls.add` 添加字幕按钮（`mediary-player-core.tsx:380-391`），说明该 API 与现有封装兼容。
  - 限制：默认控件由 `pip/setting/fullscreenWeb/fullscreen/airplay` 等布尔开关决定，不存在单独的「移动端控件数组」；可在初始化前按 `matchMedia` 生成不同 options，或初始化后 `art.controls.remove("pip")` 等，或通过 CSS 隐藏并重排。需注意 `setting` 面板是项目多个核心设置（人声增强、画面适配、播放统计、字幕编码）的唯一入口，移动端不能简单禁用 `setting` 而应把必要项收纳进「更多」或保留精简设置面板。
- **样式可控性**：Artplayer CSS 变量可直接在 `.art-video-player` 作用域覆写，控制条高度/图标尺寸/底部高度均暴露变量（`artplayer.mjs:4475`）；当前项目未做任何移动端变量覆写。
- **结论**：Artplayer 已足够支撑 P0/P1 改造，**无需替换播放器内核**。其主要缺口是响应式布局与信息架构，这本来就在业务弹窗外壳层，而不是 Artplayer 内部。

### 3.3 业界主流移动端 Web 播放器方案对比（定性）

> 以下基于公开产品常见交互形态与通用移动端播放器实践做定性对比；本次未对各产品最新版本做源码级实测，具体细节以各自实际版本为准【推断/通用实践】。

| 方案 | 顶部/关闭 | 底部控制条 | 诊断/提示信息 | 移动端适配特征 | 对本项目的启示 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Jellyfin Web** | 播放页/浮层提供明确返回/关闭，移动端控件围绕触屏设计 | 精简播放/进度/音量/字幕/设置等，更多能力放入菜单；支持手势与自动隐藏 | 播放信息/诊断不常驻主画面 | 响应式 CSS + 触屏事件驱动 OSD；支持横屏/安全区 | 顶部关闭必须固定可达；次要操作收纳；OBS 支持触屏唤醒 |
| **Plex Web** | 移动 Web 端播放器以返回/关闭为显性操作，顶部信息精简 | 基础控制 + 更多设置，避免桌面全量按钮并排 | 技术信息放设置/信息面板 | 移动端断点 + 弹层菜单；考虑 iPhone 安全区 | 与建议的「更多菜单 + 精简控制条」一致 |
| **Bilibili H5** | 顶部返回/标题单行，右侧仅保留必要操作，溢出进菜单 | 播放、进度、清晰度、字幕、全屏等核心项；竖屏/横屏布局切换；手势（亮度/音量/进度） | 提示/引导可关闭、非常驻遮挡 | 强移动端优先：触控热区大、竖屏信息密度低、自动隐藏/点击唤出 | 竖屏优先布局、触控热区、隐藏桌面快捷键文案；诊断信息不应常驻 |
| **YouTube Mobile Web** | 顶部简洁，关闭/返回明确；全屏与旋转体验成熟 | 核心播放/进度/字幕/设置，次要能力入设置；自动隐藏后点击画面唤出 | 统计信息默认隐藏（stats for nerds 手动开启） | `dvh`/安全区/横屏适配完善；触屏手势与点击唤醒 | 默认隐藏诊断与快捷键；点击画面必须能重新唤出控制层；控制条精简 |

**共性结论**：

1. 移动端播放器普遍采用**少而大的主控件 + 「更多/设置」收纳**，而不是桌面控件平铺；
2. **关闭/返回**必须是第一优先级可达操作，不受自动隐藏或横向溢出影响；
3. 桌面键盘快捷键提示不会出现在移动端主画面；
4. 诊断/统计信息默认隐藏，由用户显式开启并放进面板；
5. 触屏设备必须由 `pointerdown`/`touchstart`/点击画面唤醒控制层，而不是依赖 `mousemove`；
6. 安全区与动态视口（`dvh`、`env(safe-area-inset-*)`）是移动 Web 播放器基础能力。

### 3.4 第三方库引入评估：复用优先 vs 新依赖

| 选项 | 能力/成本 | 与本项目契合度 | 建议 |
| :--- | :--- | :--- | :--- |
| **复用 Artplayer + 自建移动端外壳（推荐）** | 已有 Artplayer 5.4.0、字幕控制器、音效管线、遥测、投送状态机、Portal 弹窗；只需增加移动端布局/断点/菜单/控件配置 | 最高；零新依赖；不破坏现有播放链路与门禁 | **首选**。P0/P1 全部可在现有栈内完成 |
| **Vidstack** | 现代 Web Components/React 播放器，控件与布局能力强，但需要替换 Artplayer 封装，重接字幕、音效、投送、遥测、快捷键与全屏修补 | 低~中；迁移面大，现有测试/门禁需重写 | 暂不引入；除非未来需要复杂播放器能力且愿意承担迁移 |
| **Plyr** | 轻量、无障碍好、响应式默认样式；但自定义设置面板/字幕/音效管线集成仍需自行实现，且替换 Artplayer 成本高 | 低~中；能力并不比现有 Artplayer 明显更适合本项目 | 暂不引入 |
| **Media Chrome** | 提供可组合的媒体控件 Web Components，适合完全自建控制栏；但不提供现成业务设置面板，需要自行搭建 UI 与状态桥接 | 中；若未来 UI 复杂度大增可考虑，但当前过度设计 | 暂不引入 |
| **Radix UI Popover / Dialog（或同级别无样式 primitives）** | 提供无障碍弹出层、焦点管理、点击外部关闭；需新增依赖并适配项目样式体系（项目当前无 Radix） | 中；对「更多」菜单很有用，但需求简单时自建 Portal 菜单即可 | **P1 可先自建轻量 Popover/Sheet**；若后续多个移动端菜单需要统一无障碍与焦点陷阱，再评估仅引入 `@radix-ui/react-popover` / `react-dialog`（不要整包引入） |

**依赖建议**：**不引入新播放器依赖、不引入 Tailwind、不整包引入 UI 框架**。优先复用 Artplayer + 现有 React Portal/设计令牌/CSS 断点；仅在移动端菜单数量增长、可访问性要求提升时，按需引入单一无样式 Popover/Dialog primitive。

---

## 4. 推荐改造方案与 SE3 真机 / Playwright 验收矩阵

### 4.1 推荐改造方案（分阶段，先不动播放内核）

#### 阶段 A（P0）：弹窗外壳移动端重构

1. **响应式弹窗容器**
   - 增加移动端断点（如 `@media (max-width: 480px)` 或 `matchMedia("(max-width: 480px)")`）；
   - 移动端：`width: 100vw; height: 100dvh; borderRadius: 0; padding: 0`，或保留小圆角但确保内容不溢出；
   - 外层背景点击关闭保持，内层 `stopPropagation` 保持；
   - 顶部/底部 padding 使用 `env(safe-area-inset-top/bottom/left/right, 0px)`；评估 `layout.tsx` 增加 `viewport` 导出 `viewportFit: "cover"`；
   - 弹窗挂载时锁定 body 滚动，卸载时恢复。
2. **移动端顶部栏**
   - 结构：左侧 `[关闭/返回]` 或右侧固定 `[关闭]` 至少一侧恒定可见；标题单行省略；模式徽标仅保留短状态点/短文案，超出收纳进菜单；
   - 操作分组：移动端仅显示「更多」按钮（`…` / `MoreVertical`）与关闭按钮；点击「更多」弹出 Popover/底部 Sheet，包含：
     - 提示条显示方式（自动渐隐/隐藏/常显，移动端可改为「显示手势提示/隐藏」或直接移除该入口）；
     - 投送模式切换与恢复默认；
     - 复制链接；
     - 投送决策/诊断信息（见阶段 B）。
   - 桌面端保持现有完整按钮（可同时加 `flex-wrap` 与 `min-width: 0` 防御）。
   - 关闭按钮触控区 ≥ 44×44px，`aria-label` 兼容移动端（如「关闭播放器」而非只写 Esc）。
3. **触屏控制层唤醒**
   - 弹窗根节点/播放器区域增加 `onPointerDown`、`onTouchStart` 重置隐藏计时；
   - Artplayer 的 `art.on("video:click")` / 容器点击也可触发显示；
   - 保证控制层隐藏后点击画面能重新显示；关闭/返回按钮不因控制层隐藏而彻底失联（或至少点击画面立刻恢复）。

#### 阶段 B（P1）：信息收纳与控制条精简

1. **隐藏移动端桌面快捷键胶囊**
   - 在移动端（`pointer: coarse` 或视口断点）不渲染 `hintVisibility` 胶囊与键盘图标；
   - 若希望保留提示，改为触屏手势提示且默认可关闭；
   - 键盘帮助面板仅桌面端显示（或移动端改为「操作说明」不展示键位）。
2. **投送决策卡收纳**
   - 从常驻 `absolute top: 82px` 改为仅在「更多/信息」面板内展示；
   - 面板内展示：投送模式、决策原因、投送来源；支持滚动与关闭；桌面端如需常驻可保留 hover/窄卡片，但移动端默认收起。
3. **Artplayer 移动端配置**
   - 初始化时根据移动端断点/触屏能力生成精简配置：
     - 保留：播放/暂停、进度/时间、字幕按钮（有字幕时）、设置（保留画质/人声增强/字幕编码/画面适配等核心项，或把设置入口并入「更多」）；
     - 按需收纳：画中画、AirPlay、网页全屏、原生全屏；避免同屏出现两个全屏按钮；
     - 音量：iOS 可隐藏，Android 视需要保留；
     - 通过 `art.controls.remove` 或初始化 options 条件字段实现；注意保留 `settings` 内的既有业务能力，不要直接 `setting: false` 导致功能丢失。
   - CSS 覆写移动端变量：
     - `--art-control-icon-size` 与 `--art-control-height` 调整到触控目标 ≥44px 的尺寸；
     - 底部控制区叠加 `env(safe-area-inset-bottom)`；
     - 与 `VersionBar`（`bottom: 1.25rem; zIndex: 10002`）协调，移动端为版本条预留底部空间或合并到顶部菜单。

#### 阶段 C（P2）：一致性与长期维护

- 抽取轻量 `useMediaQuery` / `useCoarsePointer` 与 `MobilePlayerSheet` 组件，统一触控目标、安全区、弹窗滚动锁定；
- 把移动端断点与安全区规则沉淀为 player feature CSS，避免继续堆叠内联样式；
- 评估后续是否需要 Radix 等无头 Popover/Dialog 以统一焦点管理；
- 保持 `gate:modals`（Portal + zIndex）、`gate:fullscreen`（`html.mediary-fullscreen`）、`gate:style`、`gate:layout` 通过。

### 4.2 SE3 真机 / Playwright 验收矩阵

**视口与设备配置**：

- 目标视口：`375×667`（iPhone SE3 竖屏），辅助视口：`667×375`（横屏）、`320×568`（最小宽度回归）；
- Playwright：`isMobile: true`、`hasTouch: true`、`deviceScaleFactor: 2`（或 3），优先使用 WebKit/Chromium 移动端模拟；截图留档；
- 进入方式：从详情页/影视库/存储预览打开 `MediaryPlayerModal`（使用本地/测试环境，不连接真实生产凭据）。

| 编号 | 验收项 | 可观测指标 / 操作 | 通过标准 | 对应优先级 |
| :--- | :--- | :--- | :--- | :--- |
| A1 | 无横向溢出 | `document.documentElement.scrollWidth <= window.innerWidth`；弹窗容器 `getBoundingClientRect()` 左右边界在 `0..375` 内 | 无横向滚动，弹窗不超出视口 | P0 |
| A2 | 关闭按钮可见且可点 | 定位关闭按钮（`aria-label` 含「关闭」），检查 bounding box；点击后弹窗关闭 | `width >= 44 && height >= 44`；`left >= 0 && right <= 375 && top >= 0 && bottom <= 667`；点击后 modal 从 DOM 消失 | P0 |
| A3 | 顶部操作不重叠、不裁切 | 遍历顶部可见按钮与标题/徽标的 bounding box；两两相交检测；检查每个按钮 `rect.right <= 容器.right` | 任意两元素无可见重叠；无按钮被裁切（允许文字省略号）；「更多」菜单打开后所有操作可达 | P0 |
| A4 | 标题/徽标不压盖按钮 | 375px 下长标题 + 长投送来源；截图/DOM 检查 | 标题省略不换行；徽标不溢出容器或已收纳进菜单；按钮文字完整可读 | P0 |
| A5 | 触屏唤醒控制层 | 等待 >3.5s 让控制层自动隐藏；点击视频画面/容器；再检查顶部栏与 Artplayer 控制条 | 点击后控制层重新可见且可交互；不依赖 `mousemove` | P0 |
| A6 | 背景边距与 safe-area | 375×667 下检查弹窗铺满或安全区；模拟 `env` 回退值 `0px` 不报错 | 无内容贴边被裁；关闭区域不被系统手势条遮挡（真机检查底部 Home Indicator） | P0/P1 |
| B1 | 移动端隐藏桌面快捷键胶囊 | 查找提示胶囊与键盘按钮（文本「空格播放/暂停」「Web Audio 人声增强」等） | 移动端视口下不可见（或替换为触屏提示且可关闭）；桌面端 1280×800 仍可见/可切换 | P1 |
| B2 | 投送决策卡默认收起 | 查找 `player-delivery-reason`；点击「更多/信息」菜单 | 初始不遮挡视频；菜单打开后可见完整决策文案并可关闭/收起 | P1 |
| B3 | Artplayer 控件精简 | 统计 `.art-controls` 内可见控件数量与每个 bounding box；检查触控尺寸 | 移动端仅保留核心控件（建议 ≤5 个主控件或其余在菜单中）；每个可交互控件 `>= 44×44`；无控件被裁切/重叠；双全屏按钮不同时出现 | P1 |
| B4 | 字幕/设置能力未丢失 | 打开设置/更多菜单，检查字幕选择、字幕编码、画面适配、人声增强入口 | 既有核心功能在移动端仍可访问（不需回到桌面） | P1 |
| B5 | 诊断不常驻 + 播放统计按需开启 | 默认检查 HUD 不存在；从菜单开启后检查面板可关闭/不遮挡关闭按钮 | 默认无诊断浮层；开启后可在 375px 内完整显示并可关闭 | P1 |
| C1 | 触控目标统一 ≥44px | 遍历顶部按钮、菜单项、帮助面板关闭、版本条按钮 | 所有可点击元素 bounding box ≥44×44 或具备等效扩展命中区 | P2 |
| C2 | 横竖屏切换 | 在 375×667 与 667×375 间切换（含真机旋转） | 无横向溢出；关闭按钮始终可达；控制条不越界；视频适配正常；播放不中断 | P2 |
| C3 | 版本切换条不遮挡控制条 | 多版本场景打开 `VersionBar`，检查与 Artplayer 控制条/关闭按钮的 bounding box | 无重叠；若重叠则已为移动端调整位置/收纳 | P1/P2 |
| C4 | 控制台与播放链路回归 | 监听 `pageerror`、`console.error`、hydration 错误；自动播放/暂停/全屏切换/复制链接 | 无未捕获错误和水合错误；核心播放链路与桌面端一致 | 全优先级 |
| C5 | 真机 iOS Safari 回归 | iPhone SE3 竖屏 + 横屏打开真实播放器，检查刘海/Home Indicator、地址栏收缩、点击唤醒、全屏/画中画/AirPlay | 关闭可达；无内容被系统 UI 遮挡；点击画面可唤出控制；播放不中断 | P0/P1 |

---

## 5. 风险、边界与后续待确认项

1. **Artplayer 内部 DOM/CSS 依赖**：精简控件优先使用公开 API（`option.controls` / `art.controls.remove` / CSS 变量）；避免直接操作私有 DOM 选择器，以防 Artplayer 升级回归。
2. **iOS 全屏能力差异**：iPhone Safari 对元素级 Fullscreen API 与桌面浏览器不同，`fullscreen` 与 `fullscreenWeb` 同时存在既有 UX 冗余也有能力兼容意义；改造前建议真机确认各按钮实际行为后再决定保留哪一个【推断/待真机确认】。
3. **`viewport-fit=cover` 的全局影响**：补安全区变量涉及根布局 `viewport` 导出，可能影响其它页面的已存在 `env(safe-area-inset-*)` 布局；需在独立变更中做全站回归。
4. **本次未验证项**：真实 iPhone SE3 截图复现、WebKit 下 `env(safe-area-inset-*)` 实际值、AirPlay/PiP/全屏按钮在 iOS 的实际可用性、触屏 tap 是否触发合成 `mousemove`、以及多版本 `VersionBar` 在真机的遮挡情况；均需在后续实施阶段按第 4.2 节验收矩阵补测。

---

## 6. 参考源码索引

- `apps/web/features/player/components/mediary-player-modal.tsx`
  - 弹窗 Portal/尺寸：`167-197`
  - 顶部栏：`199-434`
  - 投送决策卡：`436-459`
  - 快捷键提示胶囊：`461-505`
  - 帮助面板：`508-560`
  - 复制兜底/播放器核心挂载：`563-589`
- `apps/web/features/player/components/mediary-player-core.tsx`
  - Artplayer 初始化与选项：`196-372`
  - 自定义字幕按钮：`380-391`
  - 满屏类名与事件：`397-409`
  - 阶段提示：`536-577`
- `apps/web/features/player/components/player-telemetry-hud.tsx:22-38`
- `apps/web/features/player/player-shortcuts.ts:145-175, 195-199`
- `apps/web/features/player/player-preferences.ts:14-28`
- `apps/web/features/player/components/show-play-target-trigger.tsx:216-320`
- `apps/web/app/globals.css:135-143`
- `apps/web/app/layout.tsx`
- `apps/web/design-system/foundations/reset.css:1-20`
- `apps/web/design-system/foundations/controls.css:1-74`
- `apps/web/features/acquisition/styles/acquiring-modal.css:587-641`（现有移动端安全区/全屏范式参考）
- `node_modules/artplayer/types/option.d.ts:180-255`
- `node_modules/artplayer/types/component.d.ts`
- `node_modules/artplayer/dist/artplayer.mjs:246, 296, 978, 1510-1615, 4475`
- 门禁：`tools/gates/check-modals-and-dialogs.mjs`、`tools/gates/check-fullscreen-viewport.mjs`
