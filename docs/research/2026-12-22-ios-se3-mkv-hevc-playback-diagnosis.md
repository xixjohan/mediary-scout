# iPhone SE3 (iOS WebKit) 播放 MKV / HEVC 片源失败根因调研与方案评估

- **日期**：2026-12-22
- **基线**：`mediary` 分支 `967905a7`（含当前未提交的播放器相关改动）
- **范围**：`apps/web/app/api/strm/play/[taskId]/[fileId]/route.ts`、`apps/web/features/player/**`、`Dockerfile`、容器与依赖现状
- **方法**：任务单提供的线上实测现象 + 只读源码审计 + iOS WebKit 媒体能力边界分析 + 业界方案对比；**本次仅写入调研文档，未修改业务代码、Dockerfile、依赖或部署环境，未在真实设备上新增测试**
- **脱敏说明**：本文不包含真实 IP、域名、账号、密码、Cookie、Token 或主机信息；示例地址仅使用 `127.0.0.1` 或占位符

> 证据标记：**【实测】** = 任务单已确认的线上/真机现象（本次未重新抓包或连接真机）；**【源码】** = 当前仓库源码或依赖配置可直接确认；**【推断】** = 基于 WebKit 能力、容器规范或静态推演的判断，需真机/ffprobe 复核。

---

## 0. 结论摘要

| 维度 | 结论 | 证据级别 | 置信度 |
| :--- | :--- | :--- | :--- |
| 《修罗雪姬 (1973).mkv》SE3 失败主因 | iOS WebKit `<video>` 不原生支持 Matroska (`.mkv`) 容器；即使服务端正确返回 `206` 与 `video/x-matroska`，AVFoundation/WebKit 媒体管线也无法解封装，`loadedmetadata` 不触发，最终进入 `error` | **实测 + 规范/源码推断** | 高 |
| 其他 SE3 失败片源 | 《诛仙 S04E20 [HEVC][4K].mp4》等极可能是 **HEVC 编码标识/位深/音轨**（`hev1` 而非 `hvc1`、10-bit/Main10、4K 规格、DTS/FLAC/非 AAC 音轨）与设备/WebKit 能力不匹配；《西游记-01.mp4》需 ffprobe 复核是否为 H.264 High 10、非 AAC 音轨或封装标签问题 | **推断**（未读取媒体元数据） | 中 |
| 服务端 `/api/strm/play` | 响应头、Range、`Content-Disposition: inline`、CORS、302/proxy 双通道均未发现导致“所有 MKV 必挂”的确定性缺陷；`Content-Type` 即便改成 `video/mp4` 也无法让 WebKit 解 MKV | **实测 + 源码** | 高 |
| 前端播放器叠加因素 | 未发现 `crossOrigin` 导致的默认路径失败；Web Audio 增益为惰性挂载，仅 >100% 时启用；ArtPlayer `error` 回调会把任何媒体错误统一映射为“播放失败”，并仅在 `redirect` 且存在 `proxyUrl` 时自动降级一次，因此“正在读取视频元数据… → 播放失败”完全符合格式解码被拒的轨迹 | **源码 + 推断** | 高 |
| 推荐路线 | **P0：外部播放器 URL Scheme 唤起**（复用现有播放直链与移动端菜单）快速解除 SE3 不可播；**P1：服务端 `ffmpeg` 按需 Remux（MKV/HEVC `hev1` → fMP4/HLS，音频转 AAC）+ 兼容性探测与缓存**，按 Jellyfin/Emby/Plex 的“能力协商 + 直连/重封装/转码”分层思路落地 | 评估结论 | 高 |

**一句话判断**：这不是“网盘直链坏了”或“播放器布局 bug”，而是**终端媒体能力与片源封装/编码不匹配**。在不改客户端解码能力的前提下，iOS WebKit 永远无法原生播放 `.mkv`；必须“换能解码的播放器（方案 A）”或“在服务端改变封装/编码（方案 C）”。纯前端方案 B 在 iPhone SE3 的 Safari/WebKit 能力与内存边界下不可行。

---

## 1. 问题根因与证据链

### 1.1 现象与 UI 文案的对应关系

**【实测】** 任务单确认：

- iPhone SE3（iOS 浏览器，强制 WebKit 内核）播放《修罗雪姬 (1973).mkv》时卡在“正在读取视频元数据…”，随后报“播放失败”；
- 《诛仙 S04E20 [HEVC][4K].mp4》《西游记-01.mp4》《Gachiakuta.mkv》《Clevatess.mkv》均在 SE3 播放失败；
- 服务端 `/api/strm/play/[taskId]/[fileId]` 对这些片源均正常返回 `HTTP 206 Partial Content`（`video/x-matroska` / `video/mp4`）；
- 桌面 Chromium 可正常起播《修罗雪姬》(1920×818)；
- 此前 H.264 MP4 片源在 SE3 可正常播放。

**【源码】** 文案由播放生命周期状态机产生（`apps/web/features/player/playback-state-machine.ts:182-199`）：

- `buffering: "正在读取视频元数据…"`；`error: "播放失败"`；
- `mediary-player-core.tsx:440-449` 仅在 `video:loadedmetadata` 时派发 `METADATA`；若容器无法解封装，该事件不会到达，阶段停留在 `buffering`；
- `mediary-player-core.tsx:471-484` 监听 `art.on("error")`，触发 `dispatchPhase("ERROR")`，阶段进入 `error`，界面显示“播放失败”；
- 同一错误回调在 `delivery.mode === "redirect"` 且存在 `fallbackUrl`（即 `proxyUrl`，见 `mediary-player-modal.tsx:146-148`）时会自动 `switchUrl(fallback)` 并显示“直连不可用，已切换代理重试…”，但代理返回的仍是同一份 MKV 字节，格式不支持时二次 `error` 仍会落回“播放失败”。若用户本就在 `proxy` 模式，则没有第二次降级路径。

**结论（【推断】置信度高）**：UI 轨迹与“浏览器拿到字节但媒体管线拒绝解码/解封装”完全一致，而非网络失败（否则通常是 `waiting`/超时/504/403 或停留在“正在连接网盘 CDN…”）。

---

### 1.2 iOS WebKit `<video>` 的原生能力边界

#### 1.2.1 `.mkv` (Matroska)

- **【规范/平台事实】** iOS Safari / WKWebView 的 `<video>` 基于 AVFoundation，原生只支持有限的容器：MP4/M4V/MOV、HLS（`.m3u8`，通常为 TS 或 fMP4/CMAF），以及部分 3GP 等。**AVFoundation 不解析 Matroska (`.mkv`)**，WebKit 也没有内置 JS 解封装回退。
- **【推断】** 服务端返回 `Content-Type: video/x-matroska` 只是如实描述，不会“提示” WebKit 去支持该容器；即使把响应头伪造成 `video/mp4`，文件内部仍是 EBML/Matroska 结构，AVFoundation 解析失败，表现为 `loadedmetadata` 不来、随后 `MEDIA_ERR_SRC_NOT_SUPPORTED`（`video.error.code === 4`）。
- **【实测】** 桌面 Chromium/Chrome 能播放《修罗雪姬》是因为桌面 Chrome 的媒体栈（FFmpeg 解封装 + 系统/软件解码）对 MKV 支持更宽；这不能推导出 iOS WebKit 同样可播，因此“桌面正常 + 服务端 206”不能排除格式问题。
- **【源码】** `route.ts:23-42` 仅按扩展名映射 MIME，未做转封装或兼容性协商；`handleRedirect`（`route.ts:64-75`）与 `handleStreamProxy`（`route.ts:150-218`）只是原样投送/转发上游字节。

#### 1.2.2 HEVC：`hvc1` vs `hev1`

- **【平台事实】** Apple/AVFoundation 对 HEVC 的 MP4 封装标签有强要求：**优先且通常只接受 `hvc1`**（参数集放在 `hvcC` 的样本描述中）；`hev1`（参数集可内联在码流中）在 Apple 平台上经常无法初始化解码器，表现为能拿到 MP4、有 Range 响应，但 `<video>` 直接报不支持或 `loadedmetadata` 失败。
- **【推断】** 《诛仙 S04E20 [HEVC][4K].mp4》若由常见压制工具产出，常见组合是“HEVC 10-bit + `hev1` 标签 + 4K”，命中 iOS WebKit 多重限制；需用 `ffprobe` 确认 `codec_tag_string`、`profile`、`pix_fmt`、音频编码与分辨率后再定论。
- **【平台事实】** iPhone SE3 为 A15，硬件支持 HEVC Main10 解码，但 **WebKit `<video>` 是否可播取决于 iOS 版本、AVFoundation 支持的 profile/level、容器标签、分辨率与解码会话内存**；4K HEVC 10-bit 在移动端还叠加 4GB 级内存与解码器会话上限，不能仅凭“芯片支持 HEVC”断定网页可播。
- **【推断】** 《西游记-01.mp4》同为 MP4 却失败，需排查：H.264 High 10（10-bit H.264 在 Apple 平台支持不完整）、非 AAC 音轨（AC-3/E-AC-3/DTS/FLAC）、异常像素格式或文件损坏/封装标签；在拿到 `ffprobe` 输出前不能归因于网络或代理。

#### 1.2.3 音轨与位深

- **【平台事实】** iOS WebKit `<video>` 对音轨兼容性敏感：
  - **AAC-LC** 最稳；MP3 通常可；
  - **FLAC** 在 Safari/WebKit 的支持依版本与使用场景而变，且嵌入 MKV/MP4 时 AVFoundation 的兼容性远不如独立音频；**DTS、TrueHD、DTS-HD** 基本不被浏览器 `<video>` 支持；AC-3/E-AC-3 仅在部分 Apple 设备/场景可用，不可作为跨版本保证；
  - 10-bit 视频（HEVC Main10 / H.264 High 10）在移动 Safari 的可用性受设备与系统版本约束，H.264 High 10 尤其不可依赖。
- **【推断】** 常见影视 MKV 往往带 FLAC/DTS/多音轨/ASS 字幕，MP4 也可能带非 AAC 音轨；即使视频编码本身可解，不支持的音轨也可能导致初始化失败或无声/失败。服务端目前不探测、不转码音轨（`Dockerfile` 未安装 `ffmpeg`）。

---

### 1.3 现有 `/api/strm/play` 响应头与投送链路审计

| 检查点 | 源码事实 | 影响判断 |
| :--- | :--- | :--- |
| `Content-Type` | `route.ts:23-42`：`.mkv -> video/x-matroska`，`.mp4/.m4v -> video/mp4`；`buildProxyResponseHeaders`（`97-145`）优先按扩展名推断，屏蔽上游 `application/octet-stream` | **【源码】** 语义正确；不是根因。改 MIME 不能改变容器解析结果 |
| `Range` | `buildUpstreamHeaders`（`77-95`）透传客户端 `Range`；代理返回上游状态（通常 206）并转发 `content-range`/`content-length`；`Accept-Ranges: bytes`（`102`） | **【实测+源码】** SE3 已看到 206，说明网络与分片链路通；不是起播失败原因 |
| `Content-Disposition` | `route.ts:126-133` 强制 `inline`，避免触发下载 | **【源码】** 正确，避免“下载而非播放”的次生问题 |
| `302` vs `proxy` | `serveStream`（`250-264`）：`proxy` 走服务端拉流，`redirect` 返回 302 并带 `Access-Control-Allow-Origin: *`（`64-75`）；`resolveConfiguredDelivery`（`421-435`）与 `determineEffectiveDeliveryMode`（`462-468`）决定生效模式；proxy 模式统一用桌面 UA 向上游解析（`312-317`） | **【源码】** 两条路径最终拿到的都是同格式字节；302 模式下还需考虑 iOS Safari UA 与上游直链签名/防盗链、跨域 CORS（仅影响 Web Audio/Canvas，不影响普通 `<video>` 播放）。**没有证据表明这是 MKV 在 SE3 必挂的主因** |
| 自愈 | 缓存命中且上游返回 401/403/410 时失效缓存重解析一次（`367-407`） | **【源码】** 与格式错误无关；`MEDIA_ERR_SRC_NOT_SUPPORTED` 不会触发此路径 |
| 超时 | 上游响应头 15s 超时（`147-196`） | **【源码】** 若超时会返回 504 JSON，而非 206；与实测不符 |

**结论**：服务端投送链路本身没有发现“把所有 MKV/HEVC 变不可播”的叠加根因。需要额外排查的是 302 直连在 iOS Safari UA 下是否被 115 防盗链拒绝（若返回 403，会进入代理自愈或表现为网络错误），但任务单已确认服务端接口本身 206，且桌面可播，**格式不兼容仍是第一性根因**。

---

### 1.4 前端播放器叠加因素审计

1. **`crossOrigin`**：搜索 `apps/web/features/player` 与播放路由未设置 `crossOrigin`；Artplayer 配置仅额外传 `moreVideoAttr: { preload: "auto" }`（`mediary-player-core.tsx:233-234`）。**【源码】** 默认播放不需要 CORS，因此 `crossOrigin` 缺失不是失败原因。
2. **Web Audio 人声增强**：`AudioGainPipeline.attach` 在默认 100% 时惰性不创建 `MediaElementAudioSourceNode`（`audio-gain-pipeline.ts:22-31`），只有增益 >100% 才挂载（`73-78`）；挂载跨域源时若无 CORS 会触发静音/异常，`mediary-player-core.tsx:267-290` 已设计切换代理流兜底。**【源码】** 对默认起播无叠加影响。
3. **错误回调**：`art.on("error")` 不区分错误码（`MEDIA_ERR_ABORTED`/`NETWORK`/`DECODE`/`SRC_NOT_SUPPORTED`），统一映射为 `error` 与“播放失败”，且 `redirect` 模式下会先切代理再失败一次（`mediary-player-core.tsx:471-484`）。**【源码】** 这会放大用户的“先卡元数据、再播放失败”观感，但不改变根因；同时当前缺少面向用户的“格式不兼容”明确提示。
4. **元数据 8s 布局兜底**：`metadataTimeout` 8s 后仅把布局切到 `fallback`，不改变生命周期阶段（`499-503`），因此不会误报“播放失败”。
5. **移动端菜单**：`PlayerMobileMenu` 当前只有投送决策、模式切换、恢复默认、复制链接、关闭（`player-mobile-menu.tsx:193-245`），**没有“用外部播放器打开”入口**，这是方案 A 的直接落点。
6. **MIME 与 URL 构造**：`play-stream-url.ts:23-31` 构造 `/api/strm/play/{storageId}/{fileId}?name=...&pickCode=...` 与追加 `&delivery=proxy` 的代理 URL；外部播放器只需拿到绝对 URL 或签名 URL。

---

## 2. 现有基础设施与第三方库复用性评估 + 业界主流方案对比

### 2.0 现有基础设施盘点

- **已有**：统一的播放代理/302 路由、播放签名令牌校验（`validatePlayToken`，支持 `token/exp` 与 `STRM_AUTH_STRICT`）、链接缓存与过期自愈、Range 透传、CORS 头、移动端播放器 Portal 与底部 Sheet 菜单、投送模式状态机与偏好记忆、`copyText` 绝对链接复制。
- **缺失**：
  - 容器内**没有 `ffmpeg`/`ffprobe`**（`Dockerfile` runner 阶段基于 `node:22-slim`，只拷贝 Node 产物与 `better-sqlite3` 等，`Dockerfile:100-139`；仓库内搜索无 ffmpeg 安装/调用）；
  - 没有客户端能力探测与转封装/转码任务队列；
  - 没有外部播放器唤起入口；
  - 没有媒体流错误码上报（当前只有 `console.warn`）。

---

### 2.1 方案 A：外部播放器 URL Scheme 唤起

**复用成本：低**。无需改动服务端媒体链路，直接复用 `/api/strm/play` 直链；在 `PlayerMobileMenu` 增加“外部播放器打开”区块即可。

| 播放器 | 平台 | Scheme 形态（示例，实际参数名需按各 App 文档复核） | 对 115 直链/认证的处理 |
| :--- | :--- | :--- | :--- |
| **Infuse** | iOS/iPadOS/tvOS/macOS | `infuse://x-callback-url/play?url=<encodedUrl>` | 支持 HTTP 直链、MKV/HEVC/FLAC/DTS 等广泛格式；需能访问到 URL |
| **VidHub** | iOS/iPadOS/tvOS | 使用其 URL Scheme 或分享/播放接口（形如 `vidhub://...`，需核对版本） | 对网盘/Emby/WebDAV 友好，格式支持广 |
| **SenPlayer** | iOS/iPadOS | 自定义 Scheme（需核对当前版本） | 支持直链与多种协议 |
| **VLC** | iOS/Android/桌面 | `vlc-x-callback://x-callback-url/stream?url=<encodedUrl>` | 开源、格式覆盖最广；可播 MKV/HEVC/多音轨 |
| **IINA** | macOS | `iina://weblink?url=<encodedUrl>` | 不适用于 iPhone SE3，仅桌面参考 |
| **PotPlayer** | Windows | 命令行/协议唤起 | 不适用于 iPhone SE3，仅桌面参考 |

**关键设计约束**：

1. **代理 URL 的可达性与鉴权**：外部播放器不携带浏览器登录 Cookie，`proxy` 模式直链可能因登录态/会话失败；推荐对外部播放器提供 **302 直连 URL**（或带 `token/exp` 的签名 URL，服务端 `validatePlayToken` 已支持），并确保上游 115 直链 UA/防盗链匹配。当前 `resolveConfiguredDelivery` 对无会话请求按“不锁”处理（`route.ts:421-435`），需避免普通用户绕过投送策略。
2. **iOS Scheme 调起检测**：`window.location.href = scheme` 无法可靠判断 App 是否安装；需“点击后回到页面/超时”提示，并保留“复制链接”兜底（现有 `copyAbsoluteLink` 可复用）。
3. **URL 安全**：绝对 URL 的 `origin` 为当前站点；外网/局域网地址需用户可访问，HTTPS 下避免混合内容；签名令牌需短 TTL。
4. **体验**：跳出 Web 播放器，失去站内进度记录、字幕偏好、投送统计；但换来确定可播，且零服务端 CPU 成本。
5. **信息架构**：`PlayerMobileMenu` 已是底部 Sheet（`player-mobile-menu.tsx:129-248`），天然适合追加“外部播放器”按钮组；桌面可保留复制链接文案。

**结论**：P0 性价比最高，尤其适合 iOS + MKV/HEVC 硬格式。缺点是用户体验割裂、无法站内统一控制，且需要网络能直达播放 URL。

---

### 2.2 方案 B：纯前端解封装/播放库（hls.js / mpegts.js / ffmpeg.wasm / WebCodecs）

| 方案 | 能力边界 | iOS Safari / iPhone SE3 可行性 | 判断 |
| :--- | :--- | :--- | :--- |
| **hls.js** | 仅解析 HLS（TS/fMP4 分片）并通过 MSE 送入 `<video>`；**不解 MKV**；iOS Safari 原生支持 HLS，通常直接交给原生播放器 | 若服务端已产出 HLS，iOS 可直接原生播放，无需 hls.js；对 MKV 无能为力 | **不可解决 MKV/HEVC 原始文件** |
| **mpegts.js** | 解析 MPEG-TS 流并通过 MSE 播放；要求 H.264/AAC 等浏览器可解编码；不解 MKV，不解 HEVC 10-bit | Safari MSE 对 HEVC/TS 支持有限，SE3 内存与后台限制明显 | 不适用 |
| **ffmpeg.wasm** | 浏览器内 FFmpeg（WASM）：解封装 + 解码/转码。需下载数十 MB wasm，解码 1080p/4K 需大量内存与 CPU；SE3 4GB 内存、Safari WASM 内存上限、无稳定多线程/硬件加速，4K HEVC 实时解码基本不可行 | 冷启动慢、发热耗电、易被 iOS 回收；音画同步与 Seek 体验差 | **不可行**（最多做极小文件/低清应急，工程复杂度高） |
| **WebCodecs** | 提供底层 `VideoDecoder`/`AudioDecoder`，但**不提供容器解封装**；仍需 JS/WASM 解 MKV；Safari 支持版本与 codec 配置受限（HEVC/10-bit/4K 依设备与系统），且没有成熟稳定的 MKV demux 生态 | 需自研/引入 demux + 解码 + 渲染 + 音画同步 + 字幕，SE3 上 4K HEVC 风险高 | **不推荐作为通用方案** |

**结论**：方案 B 无法绕开“WebKit/SE3 不能解 MKV，且 HEVC 10-bit/4K 解码与内存受限”的物理边界；即使在支持 WebCodecs 的新系统上也需要服务端配合产出浏览器可播的流。**不作为主路线**。

---

### 2.3 方案 C：服务端 `ffmpeg` 实时重封装 / 按需转码

#### 2.3.1 技术形态

1. **Remux（优先，低成本）**
   - 输入：115 网盘直链（通过现有代理或服务端内部 fetch 拉取，带 Range）。
   - 视频：`-c:v copy`（H.264/HEVC 直接复用码流）；HEVC 需 `-tag:v hvc1`（把 `hev1` 规范化为 Apple 可识别的 `hvc1`，必要时用 `-bsf:v hevc_mp4toannexb` 反向场景不适用，fMP4 输出用 `hvc1` 标签）。
   - 音频：不兼容音轨（FLAC/DTS/AC-3 等）转 `AAC-LC`（`-c:a aac -b:a 192k -ac 2`），或保留 AAC 时 `-c:a copy`。
   - 输出：**fMP4（CMAF）/ HLS（fMP4 分片）**，Safari/iOS 原生支持 HLS（`<video src="...m3u8">` 或原生 HLS），也可提供 progressive fMP4。
   - 字幕：MKV 内嵌 ASS/PGS 不在浏览器 `<video>` 原生渲染范围，需外挂 WebVTT 或前端字幕层（现有 `subtitle-controller` 可复用外部字幕）。
2. **Transcode（兜底，按需）**
   - 当视频编码本身也不被 iOS 支持（如 4K HEVC 超规格、10-bit H.264、AV1/VP9 等）或带宽/性能需要时，转 H.264 8-bit + AAC，输出 720p/1080p。
   - 需有并发信号量、任务队列、超时与取消；可复用现有 in-process/external worker 思路，但大文件转码不应阻塞 Web 进程。
3. **Seek 与缓存**
   - HLS 分片按需生成并缓存到 `/app/data`（或临时目录），支持 Range/分片请求；fMP4 需 `-movflags +faststart`（progressive）或 HLS `EXT-X-MAP`。
   - 首次起播需等首个分片/头部，存在秒级延迟；可预生成关键帧对齐分片、限制分片时长（如 4~6s）。
   - 115 网盘并发/品牌限速：限制每个上游链接的并发拉取与全局限流；缓存 115 直链（现有 2h TTL）并在 401/403/410 时自愈（现有 `serveCachedWithHealing` 模式可复用）。

#### 2.3.2 成本与风险

| 维度 | 影响 | 评估 |
| :--- | :--- | :--- |
| **Docker 镜像体积** | 当前 `node:22-slim` 无 ffmpeg；`apt-get install ffmpeg` 通常增加约 300~500MB（含依赖）；可多阶段拷贝精简二进制/静态构建（约 80~200MB）或使用带硬件加速的发行版 | 可接受但需显式预算与镜像缓存策略；注意 `Dockerfile` 现有大陆镜像站/`DOCKER_MIRROR` 兼容 |
| **CPU/内存** | Remux（copy + AAC 转码）CPU 较低，单路约 0.2~1 核（视音频重采样）；H.264 软件转码 1080p 单路约 1~3 核、4K 更高；SE3 只要求单路/少路 | 必须限制并发（全局信号量 + 队列），避免拖垮 Web/Worker 与 SQLite |
| **115 网盘并发限速** | 每次转码需回源读取整段/分片，可能触发并发限制、UA 校验、链接过期 | 复用统一 resolver/UA 策略与限流；缓存分片减少回源；失败可回退外部播放器 |
| **Seek 体验** | HLS 分片生成/回源耗时；未缓存分片 seek 需等待转封装 | 提供 4~6s 分片、预取下一片、缓存命中与“转码中”提示；可观测 TTFB/首片时间 |
| **部署复杂度** | 需新增路由/能力探测/任务状态/磁盘清理/监控 | 建议独立模块与队列，不影响现有直连/302 主链路；按客户端能力按需触发 |

#### 2.3.3 业界主流方案对比

| 产品 | 媒体投送策略 | 对 MKV/HEVC/浏览器不兼容的处理 | 可借鉴点 |
| :--- | :--- | :--- | :--- |
| **Jellyfin** | 客户端上报能力 → 服务端决策 `DirectPlay` / `DirectStream`（仅重封装）/ `Transcode` | 默认依赖 `ffmpeg`；MKV 可 remux 为 HLS/fMP4，音频转 AAC；支持硬件加速；Web 客户端使用 HLS + 字幕轨道 | 能力协商 + 分层（直连→重封装→转码）+ HLS 分片缓存；管理端可配置并发与转码路径 |
| **Emby** | 与 Jellyfin 同源思路，服务端转码/重封装，客户端能力探测 | 同样以 ffmpeg 为核心，按客户端 profile 决定 remux/transcode | 能力 profile 与失败降级 |
| **Plex** | Plex Media Server 统一转码/重封装，客户端请求 HLS/DASH | 不支持格式自动转码，移动端限制码率/分辨率；硬件转码 | 清晰的分级策略、转码会话管理、带宽自适应 |
| **Alist / OpenList** | 以网盘挂载/直链代理与 302 跳转为主，播放依赖浏览器或外部播放器；转码并非默认核心能力（部分部署可自行接 ffmpeg/外部服务） | 浏览器遇到 MKV/HEVC 同样受终端限制，常见做法是复制直链给 VLC/Infuse 等外部播放器 | “直链 + 外部播放器”作为低成本兜底；与本案现有 `/api/strm/play` + 302 架构高度相似 |

**对本项目的启示**：现有架构类似“Alist 式直链/代理层”，缺的是 Jellyfin 式的**客户端能力协商与按需重封装**。短期用 Alist 式“外部播放器”兜底，中期引入 Jellyfin 式 remux/HLS，避免一上来做全量实时转码。

---

## 3. 推荐分阶段落地方案与验收标准

> 以下为后续实施建议，**本次任务不修改任何代码/镜像/部署**。

### P0（优先，低成本，立即解除 SE3 不可播）

1. **能力识别与提示**
   - 基于 UA/平台（iOS WebKit）与容器/编码元信息（优先服务端已有/可探测的扩展名与后续 ffprobe 缓存）识别“高风险片源”（`.mkv`、HEVC、10-bit、非 AAC 音轨）。
   - 在播放器错误态明确区分“网络/鉴权失败”与“当前浏览器不支持该封装/编码”，提供“用外部播放器打开”和“复制播放链接”两个出口，避免只显示笼统的“播放失败”。
2. **外部播放器唤起（复用现有基础设施）**
   - 在 `PlayerMobileMenu` 增加“外部播放器”分组：Infuse / VidHub / SenPlayer / VLC（iOS 可用项），桌面保留复制链接。
   - URL 生成复用 `/api/strm/play` 绝对地址；默认给外部播放器提供 302 直连或带签名 `token/exp` 的 URL，避免依赖浏览器登录态；明确 proxy URL 仅站内使用。
   - iOS 无 App 检测时回退到复制链接并提示，不阻塞页面。
3. **链路稳定性加固**
   - 核对 iOS Safari UA 在 `determineEffectiveDeliveryMode` / 302 直连策略下是否被正确代理或签名；验证 115 直链在无 Cookie 外部播放器中的可达性（用占位/脱敏参数在测试环境验证，不在文档记录真实凭据）。
   - 错误回调记录 `video.error.code`、`networkState`、`readyState`、当前 URL 类型（不记录 token）与片源类型，便于灰度观测。

**P0 验收标准（可观测）**

- iPhone SE3 上打开《修罗雪姬 (1973).mkv》等 MKV：页面不再只显示循环“正在读取视频元数据…/播放失败”而无出口；菜单可在 1~2 次点击内唤起已安装外部播放器并成功起播（或明确引导复制链接）。
- 现有 H.264 MP4 在 SE3 站内播放成功率不下降；桌面 Chromium 行为无回归。
- 错误分类准确率：日志可区分 `SRC_NOT_SUPPORTED`（格式）与网络/鉴权状态码；无未捕获 `pageerror`。
- 安全：外部播放器 URL 不泄露长期凭据；签名令牌短 TTL；`STRM_AUTH_STRICT` 行为保持一致。

### P1（中期，服务端按需 Remux / 转码）

1. **媒体探测与能力协商**
   - 引入 `ffprobe` 探测（或按需探测并缓存）：容器、视频 codec/profile/pix_fmt/分辨率、音频 codec/channels、`codec_tag`（`hvc1`/`hev1`）。
   - 建立“客户端能力矩阵”：iOS WebKit 仅允许 MP4/MOV + H.264 8-bit 或 HEVC `hvc1`（受版本/规格限制）+ AAC/MP3；不满足则进入 remux/transcode 分支。
2. **Remux 优先管线**
   - 新增服务端转封装端点/内部管线：MKV → fMP4/HLS；视频 `copy`（HEVC 输出 `-tag:v hvc1`），音频 FLAC/DTS/AC-3 → AAC-LC 立体声；输出分片缓存与清理策略。
   - 复用现有 115 解析/缓存/UA 策略；为回源增加并发信号量与超时；支持 401/403/410 自愈与任务取消。
   - 在 Dockerfile 中按需加入精简 `ffmpeg`（多阶段拷贝或静态构建），并评估镜像体积与大陆镜像源兼容；仅在启用转码能力时安装/暴露。
3. **Transcode 兜底与体验**
   - 对不支持重封装的视频编码/超规格片源提供按需转码（默认 720p/1080p H.264 8-bit + AAC），限制并发与单用户/全局限流。
   - 播放器前端支持 HLS/转封装 URL；显示“正在准备兼容播放流…”进度/取消；失败自动回退 P0 外部播放器。
4. **可观测性与验收指标**
   - 客户端：按片源类型统计起播成功率、`T_first_frame`、卡顿率、`video.error.code` 分布；外部播放器唤起成功率。
   - 服务端：探测命中率、remux/transcode 任务排队时长、首片 TTFB（目标 < 3~5s，视网盘而定）、Seek 响应（命中缓存 < 1s，未命中 < 5s）、CPU/内存峰值、115 上游失败率、缓存命中率与磁盘占用。
   - 回归：SE3 上 MKV→HLS remux 可播放且音画同步/可 Seek；H.264 MP4 仍优先直连/直投，不触发不必要转码；桌面端无回归。

### 路线选择建议

- **短期（本周/紧急）**：P0 外部播放器唤起 + 错误分类提示，零转码成本，直接解决 iPhone SE3 的 MKV/HEVC 不可播问题。
- **中期（能力补齐）**：P1 服务端 `ffmpeg` Remux（先做“视频 copy + 音频 AAC + fMP4/HLS”，覆盖绝大多数 MKV/HEVC），把实时转码作为最后兜底；以“直连 → 重封装 → 转码 → 外部播放器”的降级链对齐 Jellyfin/Emby 主流实践。
- **不建议**：把方案 B（纯前端 ffmpeg.wasm/WebCodecs）作为主路线；在 SE3 上会带来内存、性能和解封装生态的不可控风险，且仍需服务端配合。

---

## 4. 待复核清单（真机/测试环境，非本次范围）

- 对失败片源执行 `ffprobe`（脱敏后记录 codec、profile、pix_fmt、`codec_tag_string`、音频 codec、分辨率、时长），确认“诛仙 S04E20”“西游记-01”的具体不兼容点。
- 在 SE3 上抓取 `video.error.code`（预期 MKV 为 4 / `MEDIA_ERR_SRC_NOT_SUPPORTED`）、`readyState`、`networkState` 与服务端访问日志，验证 `redirect`→`proxy` 自动降级是否发生两次错误。
- 验证 iOS Safari 在 302 直连与 proxy 两种模式下对 115 直链的 Range/UA/Referer 行为。
- 评估外部播放器对当前部署 URL 的可达性（局域网 HTTP/HTTPS、签名 URL TTL、是否需要 302 直连）。
- 评估引入 `ffmpeg` 后的镜像体积增量、启动时间、容器资源占用与现有 `Dockerfile` 镜像源策略兼容性。
