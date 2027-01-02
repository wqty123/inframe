# Newtype

Newtype 是构建在 Personal Agent 之上的通用操作系统级语义中间层与环境式多模态交互底座，旨在终结「截图、切窗口、贴聊天框」的割裂 AI 交互。它不针对任何单一软件做特化补丁，而是以四项底层原语（像素拍平前的统一捕获流、视口优先的流式变换中间层、零边框零抢焦点的原地合成与回写、锚定到文件而非聊天会话的通用状态分支）重构整块屏幕：对外仅向模型暴露 observe、paint、act、recall 四个最小原语，对内承接凝视、语音、点击、键盘与空间意图等双流信号。在任意现有应用乃至尚未想象的未来场景中，死板的像素都能原地化作可理解、可操作、可持久化且不打断心流的活体界面。

**面向 PA（Personal Agent）的通用 OS 层语义介入基底（universal OS-level semantic interposition substrate）与全桌面环境式多模态接口（ambient multimodal interface）。**

Newtype 位于操作系统与任意 Agent 之间：在 OS 层把跨应用的屏幕/文档上下文、指针与眼动、语音、输入法/随手落字与空间墨迹等环境式（ambient）多模态信号，统一成可观察、可介入、可回滚的语义状态。它不是命令框、固定快捷键，也不是为某个 App 写插件的外挂；对 Agent 只暴露一组稳定、极简的通用 MCP 原语，因此同一套能力可以作用于任意应用、任意窗口与任意输入模态。

文档阅读、图解、表格、测验、原地翻译、游戏辅助等场景只作为验证通用原语的 **testbeds**，不是产品边界；不同场景必须从同一组原语自然涌现，不新增场景特化 hack。

当前品牌标识、npm 包名与运行标识已迁移为 **Newtype** / `newtype`（改名追踪见 [#126](https://github.com/wqty123/newtype/issues/126)；GitHub 仓库地址为 `wqty123/newtype`）。旧名兼容与迁移步骤见 [`docs/MIGRATION-126.md`](docs/MIGRATION-126.md)。

---

## 四个通用 MCP 原语

| MCP 原语 | 职责 |
|---|---|
| `newtype.observe` | 返回统一注意力快照：指针/眼动焦点、ROI 截屏、UIA/OCR/文档文本、语音/打字/空间墨迹事件、EVS 指代、局部预热上下文与 `sinceRev` 增量摘要 |
| `newtype.paint` | 在屏幕坐标或锚定宿主窗口 `hwnd` 上渲染、流式更新（`begin/delta/ready/cancelled`）或清除无焦点覆盖层；随前台、遮挡、移动、最小化自动裁剪 |
| `newtype.act` | 执行通用可逆 OS 原语（指针/键盘、UI/文件、系统 API、受控 Child Session 分支），受宿主侧权限策略、物理输入抢占（`input.nack`）与 LIFO 回滚约束 |
| `newtype.recall` | 查询本地 SQLite 时空记忆（WAL + FTS5 + `EXCLUSIVE` 锁）、Spatial LayerFS 分支/提交/历史 blob 与紧凑预热上下文 |

### 六条工程硬门禁

1. **原生融合、零抢占**：严禁劫持物理鼠标或偷取窗口焦点；覆盖层保持 `WS_EX_NOACTIVATE`，UIA 模式优先，物理输入发生时优先让位。
2. **Model-Bound Only 零额外延迟**：确定性本地操作不等待云端大模型；非必要序列化、拷贝与锁竞争持续压缩。
3. **无边框视觉融合、单条细横线与自由拖拽**：通过 DirectComposition/Direct2D 与 WebView2 透明合成层融入宿主桌面。**硬 UX 门禁**：零系统边框（caption/thick frame/client edge 等均不允许），输入 / Spatial Ink 态只允许一条细水平下划线，不得出现第二条线。
4. **全栈开源优先（[#63](https://github.com/wqty123/newtype/issues/63)）**：复用成熟开源底座与 OS 原生 API，完整第三方清单见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。
5. **零场景特化 Hack**：不为单个演示或单个应用增加专用工具；四个通用原语是唯一出口，场景只作为 testbed 验证。
6. **10s E2E 交互延迟 SLA**：交互命令目标 `<10s` E2E，本地确定性/空间操作目标 `<50ms`，首帧反馈目标 `<300ms`；超预算任务可见降级或转后台。

---

## 实现状态盘点（当前基线：`origin/main @ 8805e60`）

> **基线对齐（2027-01-03）**：`origin/main @ 8805e60dcbed8063962a5d9e4558cf6d80752b4a`，已含 PR `#406`–`#465`。前段 `#430`–`#462` 见下方；最新：`#463`（`e93366d`，DWrite host mount 显式 `--mode live|dry-run`：VS2022 `--mode live` 实跑 `pass=true`、15/15 harness checks、14 unittest PASS、zero-border violations=0；原样 `--mode live` 曾 exit2，修复后复验 PASS）、`#464`（`d7b4d64`，cross-PR Edge gate 21→**27 checks**，加入 `#459` host border/background sampler 与 `#462` connector primitive 的 export contract 及 real Edge 159 E2E evidence）、`#465`（`8805e60`，docs 基线同步）。`#456` 仍为默认开启的 TSF EDIT focus-proxy（显式 persisted `false` 为 opt-out；`#452` persisted-only 权威保留）。**零系统边框与 DWrite host mount 阻塞均已解除；没有任何 Scenario A–G 整场景端到端真机闭环**。仍待 EyeTrax/ASR/LaMa 权重、DComp awakening wave 肉眼验收。

> **#405 实测补充**：cc1874d idle WS 156–168 MB，20 s 仅 +0.3 MB；`EmptyWorkingSet` 160.07→29.32 MB 而 PrivateBytes 144.96→145.02 MB 不变；top 模块 `igc64.dll` 86.7 MB 等共享 image pages 占主要 resident。Idle CPU 0.095–0.247 CPU-s/s 会随桌面状态波动，WGC handler 仅约 5.8%（`WGC_DIAG` 开关在噪声内），top 未符号化线程需 WPR 栈进一步归属。

> **状态标签必须分开读**：**「契约已通」**＝类型、协议、单测或离线契约已落地，但**不等于真机可用**；**「真机可用」**＝在物理 Windows 桌面、真实宿主或真实设备上完成验收（有可复现的 smoke / 实测记录）。没有真机证据的条目不标「真机可用」。

### 分介质适配器与外部条件（Issue #374）

Issue `#374` 的共享 7 字段契约（`nodeId` / `epoch` / `substrate` / `normRect` / `anchor` / `writable` / `pinnedSpans`）由**分介质适配器（substrate adapters）**接入，不新增 MCP 原语。下表的「契约已通」与「真机可用」互不替代。

| 能力 / 适配器 | 契约已通（离线可验证） | 真机可用（物理验收） | 外部 DLL / ONNX 权重 / 宿主条件 |
|---|---|---|---|
| `web-mv3` | ✅ `#389` 骨架 + `#404` unpacked E2E + `#409` circle-hit → localDo + `#413` perfect-freehand + `#414` circle-to-ask / observe / adaptive localDo / gap audit + `#415` live typesetting / OKLCH + `#417` 单底线零边框 UX + `#419` 四原语/MV3 契约门禁 + `#421`/`#425` local-first 延迟基准/60Hz 16.7ms gate + `#422` zero-occlusion + `#424` stale cleanup + `#427` cross-PR integration smoke gate + `#429` dynamic zero-occlusion reflow + `#430` circle-to-ask overlay lifecycle + `#431` dynamic-reflow gate + `#433` strict loopback WS listener + `#437` cross-PR gate 17/17 + `#438` /settings opt-in persistence + `#441` real Edge loopback WS live E2E + `#443` dense reflow optimization + `#445` live bridge URL/stats + `#447` gate 21 checks + `#455` continuity soak E2E + `#449` settings-live E2E + `#450` settings-ui E2E | ✅ **Win11 本机 headless Edge 159**：`web-mv3:circle-e2e` exit 0（observe focus resolution、adaptive localDo、Idiomorph in-place、perfect-freehand path、#422 zero-occlusion 0 overlap、#424 scroll 0.30ms / popstate 0.10ms、final residual 0）；#425 local-first benchmark gate PASS；#427 14/14 checks PASS；#429/#431 动态重排与 gate；#437 cross-PR Edge 159 gate 17/17 checks PASS；#441 真实 Edge MV3 ↔ loopback WS live E2E PASS；#443 密集重排 p50 3.488ms / p95 5.949ms / max 7.571ms；#445 热生效 + 运行态 stats；#447 cross-PR gate 21 checks PASS；#449/#450 真实 Edge settings live/UI E2E PASS | 无 DLL / ONNX；需 Edge 159 或 Chrome for Testing 加载 `runtime/dist/web-mv3-extension`；由宿主写 `newtypeWebMv3BridgeUrl` 指向 loopback WebSocket；runtime 侧生产监听 `runtime/src/web-mv3/loopback-ws-bridge.ts` 已由 web-mv3 index 导出（严格 loopback / Host / Origin 校验，`ws` 8.23.4，hello → snapshot/delta ingest → applyText/commandResult 往返）；`#459` host border/style sampler、`#461` settings re-enable E2E 与 `#462` connector primitive；`#464` cross-PR gate **27 checks**（含两者真实 Edge 159 E2E） |
| `dwrite_selective_adapter` | ✅ PR `#390` offline contract + PR `#416` standalone validator / C++20 harness / zero-border audit + `#458` VS2022 DWrite host mount：CMake/MinHook 构建与 `ppOriginal` 生命周期修复、boolalpha 与大小写不敏感 locale；13 unittest PASS（#463 增至 14 unittest PASS） | ✅ **真实 C++/Win32 DirectWrite host mount PASS**（`#458` → `#463` `--mode live`）：`pass=true`、`durationMs=10095`、15/15 harness checks 全 true；真实 observation `boundary=DrawTextLayout text_ok=true locale="en-us" geometry=true`；零边框 `checked=1 violations=0`、关闭后 0 残留 | 需 x64 VS 2022 Build Tools + CMake + pinned MinHook-Detours v1.0.7（本轮已满足）；无 ONNX 权重；`#458` 在 d0f6668/a206582 上实跑，保留两次复跑结果 |
| Spatial Ink IME — EDIT focus-proxy（**#456 默认开启；显式 false opt-out**）`#428`/`#434`/`#435`/`#446`/`#456` | ✅ 透明零边框 Win32 EDIT focus-proxy（`NEWTYPE_TSF_FOCUS_PROXY` 等 launcher env 由 persisted `spatialInkEditFocusProxy` 决定；#452 后祖先 env 不能绕过 false）；`foregroundContractOk` 合同、`foregroundUnchanged=false`、`ImmGetCandidateListW=0/0` 口径保留；`#434` 多 session/TTL/销毁回退加固；`#456` 默认 `DEFAULT_NEWTYPE_SETTINGS.spatialInkEditFocusProxy=true` | ✅ **默认开启真机 PASS**：60s 微软拼音、3 轮 commit/Esc/commit、严格零边框 checked=7/13 violations=0、TTL、原前窗销毁回退、opt-out 回退均 PASS；保留首次前台切换 warm-up caveated 输出，稳定后 60s validator PASS | 显式 persisted `false` 为 opt-out（`micro_input_bar` fail-open）；不再有默认 TSF 阻塞或零系统边框阻塞 |
| `documentVectors` | ✅ PR `#392` 纯 TS `PdfVectorStreamAdapter`；PR `#395` 原生 `layer1.documentVectors`；PR `#399` TS RPC 客户端桥接；PR `#402` live closure harness + pinned fixture；PR `#407` 重建 release exe 后 **79/79 checks passed, 0 failed** | ✅ **已真机闭环（PDFium live closure 79/79）**：pinned PDFium 162.0.8244.0，page0 9 objects（4 text / 3 path / 1 unsupported / 1 image），page1 4 objects（2 text / 2 path）；MediaBox/CropBox/rotation、fill/stroke、negative `-32602`/`-32050`、clean shutdown / no residual 全通过 | **`pdfium.dll`**（默认 `pdfium` feature；`NEWTYPE_PDFIUM_LIBRARY` 指定；pinned DLL 仅在外部 cache `D:\newtype-cache\pdfium`、不入库）缺失时结构化 `-32050`，不回退伪造几何；图片/unsupported/shading 留在 `unresolved[]`，需 raster/OCR 兜底 |
| Scenario B / `win-hook-driver` | ✅ 契约：SafetyInspector、detour/watchdog、DirectWrite/DXGI 边界、选择性预栅格适配器 | ❌ 未完成真实 MinHook/Detours attach、目标日文游戏/Galgame 实机验收 | 需宿主注入/attach 与 MinHook-Detours（默认 OFF）；本地量化 NMT 需 Python + CTranslate2 + 本地 NMT 模型权重（`workers/nmt/`，权重未随仓库分发）；不得绕过反作弊/PPL 门禁 |
| Scenario G / 壁纸局部重绘 | ✅ 契约：`wallpaper-inpaint-worker.ts`、掩码/备份/原子替换/恢复 | ❌ 未完成真实 `IDesktopWallpaper` 宿主、分割与重绘后端端到端验收 | 需宿主 `IDesktopWallpaper` 适配与真实 mask/分割/重绘 backend；MobileSAM / `inpainting_lama`(LaMa) ONNX 权重未随库分发（仅 manifest 契约 + 宿主 SHA-256 pin）；`FastSAM-s` 仅 `eval/seg-bench`、默认关闭且无权重；MI-GAN 未引入 |
| DComp 唤醒波纹 `layer1.overlay.awakening` | ✅ PR `#398`：4–6 环、单张 512×512 共享纹理（1,048,576 B ≤ 4 MiB 预算）、1-frame `input.nack` 溶散 | ✅ **PR `#400` 真机通过**：Win11 Release `smoke_awakening_wave.py` exit 0 / `SMOKE OK`；5 rings、dissolve `active=false`、无焦点抢占；6cde259 nack `active=false at t=0.019s` | Win11 + 系统 DirectComposition / D3D11，无额外 DLL / 权重；**4–6 环主观视觉签收仍未完成**，不能由 smoke 推出 |
| 本地圈选 `circle-hit-test` + `paint localDo` | ✅ PR `#403` 纯 TS 圈选命中（polygon/rect overlap + centre distance、像素兜底）、`newtype.local-do.v1` 五类 step、strict 校验、replace/append 确定性重放；PR `#409` 真实 DOM 接线；PR `#413` closed path contour | ✅ **Win11 本机 headless Edge 159 E2E（#409/#413/#415）**：真实 pointer stroke → zero-LLM hit（score 0.9908，~4.1 ms）→ validated localDo → Idiomorph in-place；focus `e2e-focus` / selection 2–5 保持；6cde259 Interception Freehand 32-pt PASS（max err 0.66px，score 0.9998969） | 无 DLL / ONNX；消费 `observe` candidates，经 `newtype.paint` 的可选 `localDo` 字段（不新增 MCP 原语）；`npm run web-mv3:circle-e2e` |

> 逐场景的今晚 v1 验收清单（一键命令 / 预期指标 / 三类状态）见 [docs/v1-acceptance-tonight.md](docs/v1-acceptance-tonight.md)。

> 上表「真机可用」是限定子链的真实浏览器/真实 DLL/smoke 证据；**截至 `8805e60` 没有任何 Scenario A–G 整场景已真机闭环**。逐场景状态与子链证据见上述清单。

#### 模型 / 输入依赖（仓库均不内置；缺失必须显式降级或报错）

- **EyeTrax（眼动）**：需要摄像头 + 一个能 `import eyetrax` 的 Python 解释器，并先运行 `native/win-layer1/scripts/eyetrax_calibrate.py` 校准（vendored `third_party/eyetracklib` 只提供算法代码）；无 EyeTrax 时 `gaze-sidecar` 自动禁用，不伪造 gaze。
- **ASR（语音）**：`sherpa-onnx` 流式 ASR + Silero VAD，需要麦克风与独立下发的 ONNX 模型 / DLL 文件（未随仓库分发）；仅热键 push-to-talk 时启动，不常驻 VAD。
- **MobileSAM / `inpainting_lama`（LaMa）**：`os-perception-model-manifest.ts` 只定义 ONNX / DirectML 契约与宿主 SHA-256 pin，权重需宿主提供。v1 洁净底板明确不上 CPU LaMa，仅纯色/渐变拟合 + 周期纹理；失败显式走 ghost / 毛玻璃 fallback，不伪造像素。
- **FastSAM-s**：仅 `eval/seg-bench` 默认关闭的基准；需自备 ONNX / 权重、本机实测通过且可用内存 >1.2 GB 才解锁，尚未接入生产路径。
- **MI-GAN**：仓库未引入任何 MI-GAN 权重、后端或代码路径，不能宣称已可用。
- **本地量化 NMT**：`workers/nmt` 需 Python + CTranslate2（v4.9.4）与模型权重；缺失时仅返回带标签的 deterministic mock fallback，不伪装真实翻译。

### A. 既有契约清单（主线代码 / 离线测试已落地；非真机验收）

> 以下为旧基线延续的详细模块清单，只作为「契约已通」证据；未列入上表的条目默认仍属「契约已通 / 真机待验收」。真机可用的新增证据见上表（PR `#400` / `#404`）。

#### A.1 既有模块与测试明细（历史延续）

#### 1. 通用 MCP 桥接与传输层
- **4 个通用原语 + `stdio` / Streamable HTTP 双传输**：`runtime/src/layer1-mcp-main.ts`、`runtime/src/layer1-mcp.ts`、`runtime/src/mcp-transport.ts`。
  - 默认 HTTP 地址：`http://127.0.0.1:39271/mcp`（可通过 `--port` / `NEWTYPE_MCP_PORT` 修改），`--stdio` 启用 stdio 模式（stdin 断开自动回收，避免僵尸进程）。
  - 权限模式：`read_only`、`confirm_writes`（默认）、`full_access`（`--permission-mode` / `NEWTYPE_PERMISSION_MODE`）。
  - 支持 `NEWTYPE_MCP_RESULT_FORMAT=structured` 切换结构化输出（默认 `dual` 兼容模式），`observe` schema 缓存与 `localSlaObservations` 有界诊断环（容量 32）。
- **ACP 托管与子进程生命周期**：`runtime/src/acp.ts` 接入 `win-layer1` Job Object，监听与会话清理已收敛（测试：`runtime/test/acp.test.ts`、`runtime/test/round43-acp-hygiene.test.ts`）。

#### 2. 多模态输入底座（随手打字、眼动、鼠标点击、语音、墨迹、上下文）
- **注意力融合与三圈层预算**：`runtime/src/attention.ts` 实现多模态注意力总线、200ms EVS 时间线、注视停留预热、`focus`/`parafovea`/`periphery` 增量 token 权重预算（PR `#207`/`#213`）、UIA diff（PR `#190`）与滚动犹豫信号（测试：`attention-aci.test.ts`、`attention-scroll-aci-fusion-132.test.ts`、`round60-observe-spotlight-fastpath.test.ts`、`round64-spotlight-incremental-tokens.test.ts`）。
- **眼动 Sidecar**：`runtime/src/gaze-sidecar.ts` + `native/win-layer1/scripts/eyetrax_sidecar.py`、`eyetrax_calibrate.py`（基于 MIT 开源 `eyetrax` 与 vendored `third_party/eyetracklib`，无眼动环境自动降级；测试：`gaze-sidecar.test.ts`、`gaze-sidecar-round30.test.ts`）。
- **流式语音与视觉推理**：`native/win-layer1/src/ai/mod.rs`、`onnx.rs`、`asr.rs`、`vision.rs`、`native/win-layer1/src/ai_service.rs` 集成 `ort`（`load-dynamic` + DirectML）、`cpal` + `ringbuf`、`sherpa-onnx`/VAD 与分割/检测服务。
- **空间墨迹、环境随手打字、IME 候选与 TSF 宿主边界**：`native/win-layer1/src/spatial_ink.rs`、`ambient_typing.rs`、`ime_candidate.rs`、`tsf_host.rs` 实现空间落字键盘接管（带空闲 TTL 熔断）、`INK_DESYNC` 故障开放与 ADR-2a TSF 线程管理器边界（PR `#195`/`#196`/`#198`/`#201`；测试：`runtime/test/round52-tsf-observe-schema.test.ts` 及对应 Rust 单元测试）。
- **统一输入认领与物理抢占**：`native/win-layer1/src/claims.rs` 使用 `arc-swap` 无锁 RCU 快照与原子拖拽心跳（`renew_drag` 零分配），统一管理 hit region、配对 swallow/UP、拖拽与 ink 租约 TTL；`native/win-layer1/src/input_preemption.rs` 与 `input_backends.rs` 实现低级键鼠钩子物理输入检测与 `input.nack` 抢占。
- **窗口、托盘与采集基础设施**：`native/win-layer1/src/window_monitor.rs`（PR `#212` 过滤 `EVENT_OBJECT_DESTROY` 为顶层 `OBJID_WINDOW`/`CHILDID_SELF`）、`window_capture.rs`（PR `#201` 脏矩形保留上一帧像素）、`bg_sampler.rs`（宿主背景与对比度采样）、`tray.rs`（系统托盘控制与状态反馈）、`capture_stream.rs`、`bitblt_capture.rs`、`scroll.rs`、`selection.rs`、`monitors.rs`、`sense.rs`、`shared_memory.rs`（`CreateFileMapping` 零拷贝传输）。

#### 3. 合成覆盖层、文档解析与执行/记忆闭环
- **Win32 覆盖层与合成管线**：`native/win-layer1/src/overlay.rs`、`overlay_d2d.rs`、`overlay_dcomp.rs`、`text_format_cache.rs`、`webview2_layer.rs`、`native/win-layer1/assets/l1-host/`（vendored DOMPurify 3.2.4 / KaTeX 0.16.47 / mermaid 11.17.2），包含预分类 outbox 与关键消息 Treiber 无锁回退栈（PR `#191`）、DComp VirtualSurface Shadow 观察（PR `#193`/`#199`）及显式 opt-in 的 VirtualTile Active fail-open 接缝（PR `#202`）。
- **PDF 文本提取**：`native/win-layer1/src/document.rs`、`document_text.rs` 默认启用 `pdfium` feature（运行时动态加载 `pdfium.dll` / `NEWTYPE_PDFIUM_LIBRARY`），缺失或打开失败时自动回退至纯 Rust `lopdf`，可通过 `NEWTYPE_PDF_ENGINE=lopdf` 显式切换（PR `#194`）。
- **流式绘制与状态去重**：`runtime/src/bridge.ts`、`overlay.ts`、`trace.ts`、`sla-budget.ts` 实现 `observe` 流式规范化摘要（PR `#185`）、字段变更预过滤与 profile（PR `#201`/`#206`）、overlay 哈希去重与惰性句柄构建（PR `#214`）及可复现基准脚本 `runtime/scripts/bench-observe-tail.mjs`（PR `#204`）。
- **生产接线模块（PR `#311`–`#314`）**：`runtime/src/semantic-pipe.ts`（Round73 正式接线）、`runtime/src/transform-interlayer.ts`、`runtime/src/consistency-lens.ts` 与 `runtime/src/language-policy.ts` 均已在 `runtime/src/index.ts` 与主运行时完成生产接线（不再标记为 `@experimental`）。顶层 MCP 仍仅暴露 4 个通用原语。
- **可执行回滚与时空记忆**：`runtime/src/executor.ts`（`confirm_writes` + `input.nack` 拒提 + 车道空闲回收）、`ledger.ts`（SQLite WAL + FTS5 + `EXCLUSIVE` 锁）、`spatial.ts`、`spatial-layerfs.ts`（内容寻址分支/历史 blob）、`spatial-patch.ts`、`live-surface-state.ts`、`sqlite-startup.ts`。
- **Child Session 最小运行时接线（`#90`）**：`native/win-layer1/src/child_session.rs`、`child_session_backend.rs`、`child_session_runtime.rs` 及 `runtime/src/native-layer1.ts`/`layer1-mcp.ts` 已落地显式 opt-in 门控、WTS 监督与 `childSession.launch/stop` Act 分支（PR `#186`/`#203`/`#208`；测试：`runtime/test/round61-child-session-runtime.test.ts`）。**注：真实 Windows Pro/Enterprise 回环 RDP 仍待真机验证。**
- **近期主线修复（PR `#316`–`#318`）**：PR `#316`–`#318` 已合入 `main`（含 WebView2 进程树 Windows Job Object 收敛与覆盖层 `IDC_WAIT` 光标清理等），**当前待物理 Windows 桌面真机复验**。
- **Scenario B 原生边界与本地量化 NMT（PR `#324`）**：`native/win-hook-driver/` 已落地 SafetyInspector（PPL/Protected 与 Toolhelp32 反作弊门禁）、`detour.hpp`、1 秒 hook watchdog、DirectWrite/DXGI 子系统与 C++ 测试；`native/win-layer1/src/scenario_b.rs` 接好 L3/L4 preflight、`layer1.scenarioB.*` IPC 与本地量化 NMT worker adapter，缺失配置显式报错。**真实 MinHook/Detours attach 与日文游戏/Galgame 实机验收仍未完成。**
- **Scenario G 非破坏性壁纸局部重绘 worker（PR `#325`）**：`runtime/src/wallpaper-inpaint-worker.ts` + `runtime/scripts/desktop-wallpaper.ps1` 实现原图快照/备份、mask 校验、可配置后端调用、staged PNG 校验与原子替换/恢复。**真实宿主壁纸适配、分割/重绘后端与物理桌面端到端验收仍未完成。**
- **近期主线增量（PR `#326`–`#335`）**：table_edit 生产者与流式 KaTeX 对齐（`#326`）、验收 harness 契约测试（`#327`）、Release idle-spin 基准与 `newtype.act` 零焦点/零鼠标漂移门禁（`#328`）、arXiv PDF benchmark harness（`#329`）、EN/JA overlay translation cache 与 EyeTrax healthcheck（`#330`）、Windows 一键安装/启动器（`#331`）、Rust CI cache/prebuilt deny 与 ONNX/`~/.newtype` 默认对齐（`#332`）、live capture visibility/math routing/auto-placement（`#333`）、scroll descendant fallback 与 bare observe desktop context（`#334`）、Mermaid SVG style 与 marker id 清洗（`#335`）。**这些是代码/离线门禁落地，不替代下表真机验收。**

#### 4. CI 与验证门禁
- `.github/workflows/ci.yml`（PR `#332` 后的当前结构）：
  - `changes` job 用 `dorny/paths-filter@v3` 检测变更范围；docs-only PR 仍保留原有 runtime/native 检查名并通过（重步骤按 job 级条件跳过），`push` 的 docs-only 提交由 `paths-ignore` 跳过；`workflow_dispatch` 全量运行。
  - Ubuntu Node 22：`npm ci` + `npm test`（`tsc` 构建 + `node --test dist/test/*.test.js`）。
  - Windows：`Swatinem/rust-cache@v2`（`native/win-layer1 -> target`）复用 Cargo 缓存，运行 `cargo test --lib --locked` 与 `py -3 native/win-layer1/scripts/validate-l1-host.py`；已移除重复的 `cargo check`。
  - 独立 Ubuntu `cargo-deny` job 使用预构建 `EmbarkStudios/cargo-deny-action@v2` 执行 `check licenses bans`（`--config native/win-layer1/deny.toml`），不再每轮从源码安装 cargo-deny。
- 另有 `native/win-layer1/scripts/` 下的离线契约与真机验收脚本（如 `run-acceptance.py`、`validate-*.py`），以及 `idle-spin-diagnostic.mjs`（Release 空闲 CPU/QPC/管道基准）与 `validate-act-zero-steal.py`（`newtype.act` 零焦点/零鼠标漂移门禁）。

---

### 前段主线增量（PR `#389`–`#405`，历史基线 `c8d79f5`；后继增量见下方 `#406`–`#429`）

- **`#389` — `web-mv3` 分介质适配器骨架**：`extensions/web-mv3/`（manifest、content script、service worker）与 `runtime/src/web-mv3/`（protocol / structure extraction / LivingNode 与 SceneCandidate 桥接 / host ingest / manifest validator）；契约已通。
- **`#390` — `dwrite_selective_adapter`**：`native/win-hook-driver/src/dwrite_selective_adapter.hpp`，host-gated opt-in 的选择性 DirectWrite pre-raster 文本/几何适配器；契约已通。
- **`#391` — idle WGC 租约收紧 + seg-bench 加固**：停止空闲时 WGC lease pinning；分割基准 fail-closed。
- **`#392` — PDF source vector stream 适配器**：纯 TS `document-vector-stream.ts` / `pdf-vector-adapter.ts`，新增 CropBox + 旋转归一化、LivingNode 投影、预算与 unresolved fallback。
- **`#393` — DComp ring surfaces、`node.peel` 洁净底板与 P-5 门控**：绑定 `IDCompositionSurface`、真实 `node.peel` → `layer1.backdrop.synthesize` RPC；ghost fallback 不伪造像素。
- **`#394` — `node.peel` 的 `textureTile` 自动推导**：显式 payload 覆盖 > T0 `TileField` 区域分类统计 > 安全 `false` 回退。
- **`#395` — 原生 `layer1.documentVectors` PDF 矢量源生产者**：pdfium 对象枚举、预算、结构化 `-32602` / `-32050`；需要 live `pdfium.dll`。
- **`#396` — 原生 `tsfHost` 零焦点诊断**：`multimodal-gates` 路线判定（TSF host / 微输入条），不调用 Win32 焦点 API。
- **`#397` — observe 冷路径优化**：冷 observe 预热、bare probe 缓存、滚动日志降噪。
- **`#398` — DComp awakening wave RPC 与共享纹理瘦身**：4–6 环、单张 512×512 共享纹理（约 1 MiB，预算 4 MiB）、1-frame `input.nack` 溶散。
- **`#399` — `documentVectors` TS RPC 客户端桥接**：请求校验、预算双端透传、`-32602` / `-32050` 结构化错误透传、`PdfVectorStreamAdapter` 输入。
- **`#400` — Win11 `IDCompositionDevice2` `E_NOINTERFACE` 修复**：`DCompositionCreateDevice3` 请求文档允许的 `IDCompositionDevice` IID，再 QI 到 Device2/Device3；真机 `smoke_awakening_wave.py` 通过（exit 0 / `SMOKE OK`；5 rings、dissolve `active=false`、无焦点抢占）。
- **`#401` — 文档基线对齐 `cc1874d`**：README / `docs/architecture.md` 的两类标签与外部条件表、分介质适配器措辞、14 份旧文档 ARCHIVED 横幅（纯文档）。
- **`#402` — PDFium live closure harness**：新增 pinned PDFium + 两页 fixture 的 no-Cargo live validator。旧 release exe 72 pass / 7 fail（空 clip-handle 误判）；源码修正后 **#407 重建 release exe 并 79/79 通过**。
- **`#403` — `circle-hit-test` + `localDo`**：本地圈选命中与 `newtype.local-do.v1` 结构化 paint 步骤已落盘（14 新单测 + 45 回归）；**#409 已接入真实 DOM 并通过 Win11 headless Edge 159 E2E**。
- **`#404` — `web-mv3` unpacked 包 + Edge 159 E2E**：`npm run web-mv3:build` / `web-mv3:e2e`；Win11 本机 headless Edge 159 exit 0，9 DOM blocks → applyText → delta → DOM value。**已真机闭环**（branded Chrome 159 同 CLI 未暴露 service worker target，需 Edge 或 Chrome for Testing）。
- **`#405` — Round 2 idle CPU / WS 剖析**：WS 167 MB 是未 trim working set（`EmptyWorkingSet` 160→29 MB，PrivateBytes 不变），不是泄漏；idle CPU 随桌面状态波动 0.095–0.247 CPU-s/s；仅记录，无生产代码改动。

### 前段主线增量（PR `#406`–`#456`，基线 `a206582`）

- **`#406` — background worker thread 命名**：为剩余匿名后台 worker 线程命名，便于诊断归属。
- **`#407` — PDFium live closure 绿色报告**：重建后的 release `win-layer1.exe` 对 pinned PDFium 162.0.8244.0 两页 fixture 报告 **79/79 checks passed, 0 failed**；page0 9 objects（4 text / 3 path / 1 unsupported / 1 image）、page1 4 objects（2 text / 2 path）；clean shutdown、无残留进程。旧 72 pass / 7 fail 记录保留为修复前历史。
- **`#408` — v1 验收文档同步**：补充 `c8d79f5` 验收事实与 v1 checklist（历史文档同步提交）。
- **`#409` — web-mv3 circle hit → localDo real DOM**：`web-mv3-circle-localdo-e2e.mjs` 用真实 CDP 指针圆选 → `WebPageSnapshot` → zero-LLM `hitTestCircle` → `newtype.local-do.v1` → Idiomorph 原地 overlay；Win11 本机 headless Edge 159 exit 0，focus/selection 保持、clear 归零。
- **`#410` — adaptive typesetting + OKLab/OKLCH solver**：`adaptive-typesetting.ts`（二分字号 / line-height 微调 / 硬下限 / protected anchors）与 `perceptual-contrast.ts`（OKLab/OKLCH ΔE/ΔL 与 plate 求解器）。
- **`#412` — TSF fail-open fix**：移除非法 `ITfKeystrokeMgr::AdviseKeyEventSink` 应用 client_id 调用；只有 `TestKeyDown/Up` 返回 eaten 或 composition 证据才确认 `keyConsumed`，否则保留 `micro_input_bar` fallback。在 `#428` opt-in EDIT focus-proxy 之前，微软拼音 IME 仍 **FAIL / KNOWN BLOCKER**（无 candidate window / composition）；`#428` 的 opt-in 路径已真机 60s PASS，当时默认 TSF 路径未切换（#456 已晋升默认开启）。
- **`#413` — perfect-freehand 1.2.3（MIT）空间墨迹**：runtime npm pin + `spatial-ink-contour.ts`；localDo curve 输出 closed/filled quadratic `<path>`（无 `<polyline>`），l1-host outline path 同样平滑化；真实 Edge E2E 验证 path contour / focus / clear。
- **`#415` — live adaptive typesetting / OKLCH**：`live-overlay-typeset.ts` + `inline-mask-text-typeset.ts` 将 adaptive typesetting 与 OKLab/OKLCH contrast 接入 web-mv3 `localDo` 与 l1-host `inline_mask_text`（light/dark 两套 346×70 实测无溢出、对比度达标；focus 保持）。
- **`#416` — DWrite host mount harness + zero-border audit**：新增 `scripts/dwrite_select_host_mount_validation.py`、C++20 `dwrite_selective_host_harness.cpp` 与可复用 `scripts/hwnd_zero_system_border_audit.py`；11 个 unittest 通过，dry-run PASS，语法检查 exit 0。**真实 C++ host mount live run 尚未执行**（CMake 不在 PATH），仍是 blocker。（该状态为 #416/#418 当时记录；#458 已在 68d9dcc 上完成 VS2022 live mount，见最新增量。）
- **`#414` — circle-to-ask 与 observe / adaptive localDo / gap audit 统一**：`runWebMv3CircleToAsk` 串起真实 DOM snapshot → circle hit → selection cue → `runtime.observe`（intent / focus resolution）→ localDo question；`adaptive-local-do.ts` 复用自适应排版与 OKLab/OKLCH 对 replacement 求解（18→15.5625px、lineHeight 1.45、plate alpha 0.252）；Edge 159 E2E 验证 focus/选区/同 text node 原地更新，并归档 Scenario A–G 差距审计。
- **`#417` — 单底线零系统边框 Spatial Ink UX**：以 canvas 上一条 1px bottom hairline 取代闪烁光标；active ink block 无 box fill / border box / shadow / radius / outline，pending block 隐藏 underline，feedback input 同用 border-bottom hairline。Edge 159 E2E 校验 zero-chrome 与 typing/composition 期间 zero focus hijack。
- **`#418` — TSF focus-proxy 负结果 / DWrite 宿主挂载阻塞归档**：Control A 与可运行的 Treatment B3/B5/B6/B7 都 `eaten=false`、无 candidate/commit（B7 仍 focus_doc != own_doc；B1 panic、B2 fake commit、B4 compile fail 亦已归档）；DWrite 记录显示 `ef69297` preflight 缺 VS 2022 Build Tools / MSVC / CMake（GCC16+shim 也未能构建），live mount 未完成。（该状态为 #416/#418 当时记录；#458 已在 68d9dcc 上完成 VS2022 live mount，见最新增量。）
- **`#419` — 4 个顶层 MCP 原语与 MV3 构建契约门禁**：`readme-p1-mcp-contract.test.ts` 守住 MCP server 恰为四原语、typeset/OKLCH 不变量、已构建 MV3 manifest/引用文件完整、zero-border HWND audit 可导入。
- **`#421` — local-first 反馈延迟基准与门禁**：real Edge 159 headless 的 `web-mv3-local-first-feedback-benchmark.mjs` + `local-first-feedback-gate.ts`（p50/p95/max、每 action ≥8 样本、默认 30 samples/3 warmup），覆盖 strokeStart、circleHitHighlight、idiomorphInPlace、scrollClear；初版 gate PASS。
- **`#422` — zero-occlusion 智能避让**：`occlusion-placement.ts` planner（anchor edge 偏好、viewport clamp、fallback、ZERO_OCCLUSION_CHROME）与 Edge 159 E2E：260×30 commentary 在 5 个 obstacle 下 overlapArea 0、仅 1px bottom underline、无系统边框。
- **`#423` — l1-host 零窗口边框残留封口**：关闭 typing/composing 的 persistent transient chrome；table contenteditable / search / style inputs 改为单一 bottom hairline（无 box-shadow / focus outline）；zero-chrome underline test 与 validate-l1-host 同步扩展。
- **`#424` — 滚动 / 失焦瞬时清除陈旧 overlay**：`stale-cleanup.ts` 同步处理 capture scroll / blur / visibilitychange / resize / popstate/hashchange/pagehide/navigation 与 URL context switch；Edge 159 E2E scroll 0.30ms、popstate 0.10ms、residual nodes 0。
- **`#425` — 60Hz 单帧预算门禁对齐**：`LOCAL_FIRST_FEEDBACK_ONE_FRAME_BUDGET_MS = 16.7`（不是圆整的 16.0）；strokeStart/idiomorphInPlace p95 ≤16.7ms，circleHitHighlight/scrollClear p95 ≤50ms，max 50ms；本地 first 基准实测 gate PASS，并修正 JSON 报告 measured base/head provenance。
- **`#427` — 跨 PR Web MV3 集成/性能冒烟门禁**（`6b3a8da`）：新增独立 `web-mv3-cross-pr-integration-gate.mjs`，验证 circle-to-ask、zero-occlusion、stale-cleanup、60Hz 16.7ms frame budget 与四原语 MCP registry；Edge 159 14/14 checks PASS。
- **`#428` — opt-in 零边框透明 Win32 EDIT focus-proxy**（`2ba3705`）：`NEWTYPE_TSF_FOCUS_PROXY=1` + `NEWTYPE_TSF_FOCUS_PROXY_BARE=1` 的 opt-in 路径在真机 60s 微软拼音验收 PASS：`candidateSeen=true`、`commitSeen=true`（提交 `你好`）、`foregroundContractOk=true`（恢复原前台）、`escNoResidual/ttlNoResidual=true`、单 1px bottom hairline。诚实口径：`foregroundUnchanged=false` 是临时借用后的预期输出、`ImmGetCandidateListW=0/0`（候选 UI 为 system-owned；以非空 GCS_COMPSTR 作 candidate 证据）；当时默认 TSF 路径未切换；#456 已晋升默认开启，显式 false 可 opt-out。
- **`#429` — resize / MutationObserver 动态零遮挡重排**（`b95ccf8`）：`dynamic-reflow.ts` 把 resize 与 mutation 合并到一个 microtask 后重算零遮挡 placement；Edge 159 E2E resize 1.1ms / mutation 10.8ms，零重叠、焦点保持。
- **`#430` — circle-to-ask overlay lifecycle**（`4d496b1`）：`circle-to-ask-overlay.ts` 复用 zero-occlusion placement，为悬浮注释建立可清理 lifecycle（stale marker、blur/visibility/resize/popstate clear、scroll cleanup）；Edge E2E 校验 lifecycle visible/clearCount 与同帧清空。
- **`#431` — cross-PR gate 接入 dynamic reflow**（`9948044`）：`web-mv3-cross-pr-integration-gate.mjs` 纳入 resize/MutationObserver 重排证据（`dynamic-reflow-resize-mutation` 与 focus/selection），Edge 159 全链通过。
- **`#433` — 严格 loopback WebSocket 生产监听**（`1d1afaa`）：`runtime/src/web-mv3/loopback-ws-bridge.ts` 导出，OSS `ws` 8.23.4（MIT）；严格 127.0.0.0/8·localhost·::1 bind、Host/Origin/peer 校验，`hello → snapshot/delta ingest → applyText/commandResult` 往返。
- **`#434` — EDIT focus-proxy 多会话/销毁加固**（`5d35284`）：每轮 session 重新激活（清 `completed` guard），commit/Esc 后显式 `tsf_focus_lost()`；`previous HWND` 用 `IsWindow` 检查，已销毁后不做 stale `SetForegroundWindow`，直接关闭代理并降级 `routingActive=false`。
- **`#435` — ce1250f 真机验收归档**（`7ee7379`）：opt-in 4 轮 session/TTL/原前台销毁回退 PASS；60s 微软拼音 pass=true（候选/commit 通过）；**严格 `--scope newtype` border audit FAIL，唯一违规为既有隐藏 `global_hotkey_app`**（非代理窗口；已由 #446 清零），可见窗口 / proxy 自身 0 violation。当时未切默认 TSF（#456 后已晋升默认）。
- **`#436` — 非 Cargo 发布前体检**（`bd8c6f2`）：`docs/acceptance/323-ce1250f-release-preflight.md`；补 `THIRD_PARTY_NOTICES.md` 的 `interception.dll`（动态加载、LGPL/商业双许可、非 vendored、opt-in）；docs-notices 断言加固。
- **`#437` — cross-PR Edge 门禁 17/17**（`8bc0ae6`）：对齐 #430 lifecycle/mounted 证据、beforeCount=4、四 lifecycle event；新增 light/dark + inline_mask_text 的 multi-block-overlay-contrast；Edge 159 17/17 PASS。
- **`#438` — /settings 持久化**（`789ef1a`）：`/settings` 保存 `webMv3BridgeUrl`（严格 loopback ws:// 校验，非法 400 fail-closed）与 `spatialInkEditFocusProxy` opt-in 状态（当时仅显式开启；#456 后默认 true，显式 false 仍为 opt-out）。
- **`#441` — 真实 Edge MV3 ↔ loopback WS live E2E**（`3537105`）：`runtime/scripts/web-mv3-loopback-ws-e2e.mjs` 用真实 Edge 159 unpacked MV3 service worker 连生产 `createWebMv3LoopbackBridge`，验证 `hello → snapshot → applyText → DOM → commandResult → delta → 端口释放` 全链，替代并关闭 `#439`。
- **`#443` — 59–60 密集障碍物动态重排基准/优化**（`8100d1a`）：复用 clipped intersections、edge-first exact score early-return、candidate-sized obstacle bucket；candidates 15,606→498，planner p50 189.180→3.488ms、p95 217.226→5.949ms、max 270.270→7.571ms；两次 20-event 突发各只 merge 为 1 次 microtask reflow，零 overlap、withinFrame=true。
- **`#444` — settings 透传到 native-layer1 启动 env**（`c48a5d2`）：`native-layer1-launch-env.ts` 读取 `spatialInkEditFocusProxy`；`start-newtype.ps1` 在 daemon `Start-Process` 环境临时设置并在之后恢复父 env：false 清掉两个继承变量，true 注入 `NEWTYPE_TSF_FOCUS_PROXY=1` 与 `NEWTYPE_TSF_FOCUS_PROXY_BARE=1`。
- **`#445` — webMv3BridgeUrl 热生效与 stats**（`8004e9c`）：`setWebMv3BridgeUrl` 可热启停/重启 loopback listener；`/api/settings`、`/api/status`、`/settings` 展示 listening/url/activeConnections/snapshotCount/deltaCount/lastError 运行态统计；替代并关闭 `#442`。
- **`#446` — hidden global_hotkey_app 零边框修复**（`7262cdb`）：`strip_global_hotkey_helper_chrome()` 清 `WS_BORDER|WS_DLGFRAME|WS_CAPTION` 与 `WS_EX_WINDOWEDGE`，再 `SetWindowPos(...SWP_FRAMECHANGED)`；含 hidden 严格 `--scope newtype` audit PASS（启动 checked=7 / focus-proxy active checked=13，均 violations=0）；`Ctrl+Alt+Space`、60s 微软拼音、3 轮连续会话与 TTL 全 PASS；当时默认 TSF 路径未切；#456 后已晋升默认。
- **`#447` — cross-PR Edge gate 至 21 checks**（`80c4a3e`）：新增 loopback bridge export contract、non-loopback rejection、dense reflow stress process/evidence；含 #443 密集重排与 #441 bridge 导出/安全断言；实测 **21 checks / 0 failures**。
- **`#449` — `web-mv3:settings-live-e2e` 真实 Edge 159 全链路**（`fbe02be`）：`startLayer1McpRuntime` + `/api/settings` 启用/清空 → 真实 MV3 扩展连接 → 运行态统计 → `applyText` DOM 更新 + `delta` → 端口释放。
- **`#450` — `web-mv3:settings-ui-e2e` 真实 Edge 159 设置 UI**（`460ef29`）：非法 URL 内联报错/回退/fail-closed；合法 loopback URL 热生效 + MV3 实时 `activeConnections=1/snapshotCount=1`；checkbox 切换持久化并在 reload 回显；零 dialog/iframe。
- **`#452` — launcher focus-proxy fail-closed 契约加固**（`d0f6668`）：`readSpatialInkEditFocusProxySetting()` 改为只读 `snapshot.persisted.spatialInkEditFocusProxy === true`（祖先 env 不能绕过缺省/false）；抽取 `Set/Restore-NewtypeLayer1FocusProxyLaunchEnv`；新增真实 hidden fixture CLI 退出码测试（12/12 OK）。
- **`#454` — 并发测试 flake 修复**（`7373417`）：`audit147-ledger.test.ts` 用 finally 关闭 SQLite、Windows EBUSY retry/backoff，`threadCpuUsage` 0.05ms 中位阈值；`uia-diff-context.test.ts` `threadCpuUsage` 5ms 中位阈值；连续两次 `npm --prefix runtime test` **1257 pass / 0 fail**。
- **`#455` — MV3 cross-page continuity soak**（`3a64d46`）：修 `extensions/web-mv3/content.js` 的 bfcache `pageshow`（`event.persisted===true`）漏发全量快照 bug；新增 `runtime/scripts/web-mv3-continuity-soak-e2e.mjs`：Edge 159 真实 10 轮 / 50 次跨页/后退/前进/重载 soak + `applyText` + stale target 拒绝全 PASS。
- **`#456` — 默认 TSF EDIT focus-proxy 晋升**（`a206582`）：`DEFAULT_NEWTYPE_SETTINGS.spatialInkEditFocusProxy = true`，显式 `false` 为 opt-out，保留 #452 persisted-only 权威；默认栈 60s 微软拼音、3 轮 commit/Esc/commit、严格零边框 checked=7/13 violations=0、TTL、原前窗销毁回退与 opt-out 回退 PASS；保留首次前台切换 warm-up caveated 输出与 `foregroundUnchanged=false` / `ImmGetCandidateListW=0/0` 口径。

### 68d9dcc 增量（PR `#458`–`#462`）

- **`#458` — VS2022 DWrite host mount 构建与生命周期修复**（`91cea95`，[验收记录](docs/acceptance/374-d0f6668-dwrite-vs2022-host-mount.md)）：真实 C++/Win32 DirectWrite host mount 在 VS2022 Build Tools + CMake 3.31 下 PASS（`pass=true`、`durationMs=10095`、15/15 checks、零边框 violations=0、关闭后 0 残留）。修 `minhook.as_posix()`、MSVC C 源 `/std:clatest`、MinHook `ppOriginal` 稳定 `HookRecord` 生命周期、C++ `boolalpha` 与 locale 大小写不敏感；13 unittest PASS，复跑 pass。
- **`#459` — host border / background style sampler**（`1521b7e`，[验收记录](docs/acceptance/374-a206582-host-border-style-sampler.md)）：新增 `runtime/src/host-border-style-sampler.ts` 与 `runtime/scripts/host-border-style-sampler-e2e.mjs`；采样 border 几何/圆角/可见色、有效不透明背景和 anchor；覆盖 alpha 合成、transparent/gradient fallback、文本 baseline/fallback。7 单测 + Edge 159 E2E PASS（input/button/card/text/alpha/gradient 等）。
- **`#460` — Scenario A–G 诚实缺口审计更新到 `8d50843`**（`b6c7f0a`）：仅更新 [gap audit](docs/acceptance/374-ca3de3e7-readme-paragraph1-scenario-gap-audit.md) 的当前状态段（取代 `ca3de3e7` 快照；记录 `#443`/`#446`/`#449`/`#450`/`#451`/`#452`/`#454`/`#455`/`#456` 里程碑及零边框/默认 TSF/persisted-only/real-probe/settings/continuity/flake 修复），仍保持没有任何 Scenario A–G 整场景真机闭环的诚实口径。
- **`#461` — 默认开启/关闭/重开 E2E 回归**（`f1c480e`，[验收记录](docs/acceptance/374-8d50843-real-e2e-regression.md)）：真实 Edge 159 `/settings` UI 覆盖缺省（default true）→ 显式关闭 persisted false → 写盘 → reload 仍 false；fresh `native-layer1-launch-env.mjs` 在继承 `NEWTYPE_TSF_FOCUS_PROXY=1` 下 probe=`0`（persisted-only 权威）；再通过 UI 重新开启 persisted true/reload true（env=0→probe `1`）。另复跑 continuity soak 10 轮/50 transitions、settings-live E2E 两次；Scenario F BYOK clean-stop/restart 组合重试 25/25 pass、focused 1/1。
- **`#462` — 声明式连接线标注原语**（`68d9dcc`，[验收记录](docs/acceptance/374-a206582-connector-primitive.md)）：新增 `runtime/src/web-mv3/connector-primitive.ts`（web-mv3/runtime export）；独立 `anchor/target/path/stroke/marker/content` 维度，`straight/elbow/bezier`、endpoint markers、零 chrome content、OKLab/OKLCH 自适应色与 perfect-freehand 复用；不新增 MCP 原语。11 单测、相关批 31/31、`npm --prefix runtime run test:only` 1268 pass；Edge 159 五 case E2E PASS（focus/selection 保留、offenders=0、dialog=0）。

### 8805e60 最新增量（PR `#463`–`#464`）

- **`#463` — DWrite validation 显式 `--mode live` 复验**（`e93366d`，[验收记录](docs/acceptance/374-68d9dcc-dwrite-live.md)）：CLI 新增 `--mode live|dry-run` 并保留 `--dry-run` 兼容，补 1 条单测；VS2022 `--mode live` 实跑 `pass=true`、15/15 harness checks、zero-border violations=0、cleanup 0 残留、**14 unittest PASS**。原样传 `--mode live` 曾因无该参数 exit2，修复后复验 PASS；`#458` 的 CMake/MinHook/lifetime/locale 修复保留。
- **`#464` — cross-PR Edge gate 21→27 checks**（`d7b4d64`）：新增 `#459` host border/background sampler 与 `#462` connector primitive 的 export contract（2）、real Edge 159 E2E process（2）与 E2E evidence（2）共 6 checks；27-check gate 覆盖 sampler 的 border/alpha/gradient 与 connector 的 straight/elbow/bezier、markers、focus/selection、zero-chrome 断言。




---

### B. 需显式开启（opt-in）的能力

> #237/#156 生产接线：`ambient-desktop-launcher.ts`（`ambientTyping` 设置按需构造/热切换；启动和热生效经 `ambient-typing-wire.ts` 的校验控制面 RPC 同步原生 gate）、`file-anchor-store.ts`（`startLayer1McpRuntime` 默认在 settings 同目录创建 `file-anchors.json`；`newtype.act` 本地 `fileAnchor.*` 操作与 `observe.fileAnchor` 查询）、`developer-annotation-bundle.ts`（`NewtypeRuntime.developerAnnotationBuilder` + `newtype.act` 本地 `developerAnnotation.*` 操作；`commit`/`commitOnEnter` 校验后进入现有 uiEvents/ledger）。不新增 MCP 原语。


> `runtime/src/semantic-pipe.ts` / `transform-interlayer.ts` / `consistency-lens.ts` / `language-policy.ts` 均已在 PR `#311`–`#314` 与其后的主线中完成生产接线，源码不再标记为 `@experimental Standalone module export`。EN/JA overlay 翻译缓存与 provider 接线见 `transform-cache.ts` / `transform-translation.ts`（PR `#330`）：无 provider 且缓存 miss 时显式失败，不伪造翻译。

#### 需显式开启（opt-in）的能力
- `VirtualTile` Active 合成路由（默认 Off，Shadow 为观察模式，PR `#202`）。
- `ChildSessionBackend`（WTS 需显式 opt-in；Windows Home 需额外 `accept_unverified_sku`，且尚未完成真实 RDP 验收）。
- `NEWTYPE_ACP_AGENT_COMMAND` 驱动的 ACP Agent 托管。
- `NEWTYPE_OBSERVE_PROFILE=1` 分阶段延迟画像。

---

### C. 真机可用缺口（未完成 / 待真机验收）

> 以下为尚未完成的硬件/真实桌面门禁。尤其注意：EyeTrax 摄像头硬件校准与连续追踪、微软拼音 TSF IME 实机组合/候选框行为、Windows Pro/Enterprise Child Session Pro（WTS 子会话/回环 RDP）均尚未完成真机验收，不得把现有代码或离线测试当作已验收结论。

- **Spatial Ink IME / EDIT focus-proxy — #456 默认开启**：默认 `spatialInkEditFocusProxy=true`（显式 `false` 为 opt-out），遵守 #452 persisted-only 权威；`#428`/`#434`/`#435` 4 轮连续微软拼音、TTL 与前窗销毁回退 PASS，#446 清零 hidden 边框并 PASS 严格审计。诚实口径：`foregroundUnchanged=false`、`ImmGetCandidateListW=0/0` 仍保留；首次前台切换 warm-up 的失败输出留档（UIA focus watcher 未刷新），稳定后默认栈 60s validator PASS。旧 `#412` 与 `#418` 负结果仅作历史；`micro_input_bar` 仍是 opt-out 安全 fallback。
- **零系统边框阻塞已清零（#446）**：`strip_global_hotkey_helper_chrome()` 清除 hidden `global_hotkey_app` 的 `WS_BORDER`/`WS_DLGFRAME`/`WS_CAPTION`/`WS_EX_WINDOWEDGE` 并 `SetWindowPos(...SWP_FRAMECHANGED...)`；含 hidden 严格 `--scope newtype` audit **PASS**：启动 checked=7 / active checked=13，violations=0。`#456` 晋升默认后该口径保持，显式 false opt-out 不影响零边框。
- **C++ DWrite host mount live run — 已由 `#458` 解除（`91cea95`）**：VS2022 Build Tools/CMake 3.31 下真实构建和挂载 PASS：`pass=true`、`durationMs=10095`、15/15 harness checks、零边框 `checked=1 violations=0`、close 后无同类 HWND 残留；同时修 CMake 反斜杠路径、MSVC C23 方言、MinHook `ppOriginal` 生命周期与 boolalpha/locale 契约；13 unittest PASS。详见 [验收记录](docs/acceptance/374-d0f6668-dwrite-vs2022-host-mount.md)。
- **EyeTrax / ASR / LaMa 权重**：EyeTrax（摄像头 + `eyetrax` + 校准）、ASR（`sherpa-onnx` + Silero VAD 模型/DLL + 麦克风）、MobileSAM / `inpainting_lama`（LaMa）ONNX 权重未随仓库分发；缺权重必须显式降级/报错，不伪造 gaze、ASR 或补绘画素。
- **DComp awakening wave visual sign-off**：`smoke_awakening_wave.py` 的 5 rings / 1,048,576 B texture / dissolve active=false 已真机 PASS，但 4–6 环的**肉眼验收**（主观视觉观感）仍未完成人工签收。
- **Scenario B — `native/win-hook-driver/` 白名单 L3/L4 游戏 Hook（边界已实现，真机待验收）**：`#324` 已落地 SafetyInspector（PPL/Protected + Toolhelp32 门禁）、detour 抽象、1 秒 hook watchdog、DirectWrite/DXGI 子系统、Rust preflight/IPC 与本地量化 NMT adapter；真实 MinHook/Detours attach、目标游戏 attach、本地模型/运行时配置与日文游戏本轮真机测试仍待完成。
- **Scenario G — 壁纸局部重绘（worker 已实现，真机待验收）**：`#325` 已落地 `wallpaper-inpaint-worker.ts`（快照/备份、mask、可配置 backend、staged PNG 原子替换、恢复）与 Windows 桌面壁纸 helper；真实宿主 `IDesktopWallpaper` 适配链、分割/局部重绘 runtime 后端与端到端真机验收仍需宿主配置与实测。
- **PR `#316`–`#318` 物理 Windows 桌面复验**：主线已合入，待在真实 Windows 桌面验证 WebView2 进程树回收、`0x800700AA` 目录锁预防与覆盖层等待光标清理效果。
- **`#90` Windows Pro/Enterprise 物理机回环 RDP 验收（Child Session Pro）**：尚未在真实 Windows Pro/Enterprise 宿主完成 WTS 子会话登录、attach、DWM 保活与会内键鼠通道实测。
- **输入法与空间交互真机验收（`#96` / `#99` / `#132` / `#73`，含 TSF / 微软拼音 IME 真机）**：微软拼音 IME 真实组合态、`SpaceOnNonEditable`、无框墨迹自由拖拽、融墨视觉融合仍缺物理桌面回归证据。
- **多显示器 4K / 高刷 / HDR / Occlusion 验收（`#129`）**：Alt+Tab 隐藏/恢复、部分遮挡裁剪、文档滚动补偿、多 DPI 缩放与 VirtualTile Active 真机表现待测。
- **真实端到端 10s SLA 与 EyeTrax 眼动硬件校准/连续追踪**：需要物理机跑通 `native/win-layer1/scripts/run-acceptance.py` 与眼动校准，记录真实 VAD→首帧→模型回包链路耗时（非 microbench）。
- **`HwndLifecycleBus` 统一（Proposal 68B）**：尚未将各子系统的 HWND 销毁与清理监听统一收敛到单一生命周期总线。
- **剩余 P2 与审计池（`#89` / `#127` / `#129` / `#130`）**：包括性能/渲染后续项及历史分支高价值修复盘点。
- **发布打包对齐**：一键安装/启动器已由 `#331` 落地；仍需与主线匹配的签名 `win-layer1.exe` 发布产物（安装器不会替你 `cargo build`）。

---

## 仓库目录速览

```text
.
├── .github/workflows/ci.yml      # 实际生效的 CI（Node 22 + Windows Rust rust-cache + cargo-deny + l1-host；PR #332 后）
├── plugin.manifest.json          # 插件元数据与入口声明
├── THIRD_PARTY_NOTICES.md        # 第三方 vendored 与动态加载依赖清单（#63）
├── LICENSE                       # MIT License (Copyright (c) 2026 wqty123)
├── runtime/                      # @newtype/runtime (TypeScript, Node >= 22.5)
│   ├── src/
│   │   ├── layer1-mcp-main.ts    # CLI 入口（--stdio / HTTP 39271 / 权限模式）
│   │   ├── layer1-mcp.ts         # 连接 daemon、眼动 sidecar 与 MCP server
│   │   ├── mcp-transport.ts      # 4 个通用 MCP 原语与 HTTP/stdio 传输
│   │   ├── bridge.ts             # NewtypeRuntime 核心编排与摘要/去重
│   │   ├── attention.ts          # 多模态注意力融合、EVS 与三圈层聚光灯
│   │   ├── overlay.ts            # 覆盖层表面状态机
│   │   ├── executor.ts           # 可逆动作执行器与物理抢占
│   │   ├── ledger.ts             # SQLite Recall 账本（WAL + FTS5）
│   │   ├── spatial*.ts           # 空间对象、Spatial LayerFS 与批注补丁
│   │   ├── gaze-sidecar.ts       # EyeTrax 眼动 sidecar 进程封装
│   │   ├── acp.ts                # ACP 客户端与 Job Object 托管
│   │   ├── semantic-pipe.ts      # 语义管道缓冲（Round73 生产接线）
│   │   ├── transform-interlayer.ts # 流式变换中间层（生产接线，PR #311–#314）
│   │   ├── consistency-lens.ts   # 一致性透镜（生产接线，PR #311–#314）
│   │   └── language-policy.ts    # 语言策略与翻译路由（生产接线，PR #311–#314）
│   ├── scripts/bench-observe-tail.mjs # observe 尾延迟离线基准
│   └── test/                     # node:test 单元测试套件
├── native/win-layer1/            # Windows Layer 1 守护进程 (Rust)
│   ├── src/
│   │   ├── overlay*.rs           # Win32 / Direct2D / DirectComposition 合成层
│   │   ├── webview2_layer.rs     # WebView2 无焦点透明宿主与预分类 outbox
│   │   ├── claims.rs             # 无锁 RCU 输入认领快照与原子心跳
│   │   ├── input_preemption.rs   # 低级键鼠钩子与物理输入抢占
│   │   ├── spatial_ink.rs        # 空间落墨键盘接管与 fail-open 保护
│   │   ├── ambient_typing.rs     # 环境式随手打字状态与路由
│   │   ├── ime_candidate.rs      # IME 候选窗口追踪
│   │   ├── tsf_host.rs           # TSF 线程管理器边界（Windows）
│   │   ├── bg_sampler.rs         # 宿主背景与对比度采样
│   │   ├── tray.rs               # 系统托盘图标与交互控制
│   │   ├── sense.rs / capture_stream.rs / window_capture.rs / bitblt_capture.rs
│   │   ├── document.rs / document_text.rs # PDFium (默认动态加载) / lopdf 回退
│   │   ├── ai/ (mod.rs, onnx.rs, asr.rs, vision.rs) & ai_service.rs
│   │   ├── child_session*.rs     # WTS Child Session 后端与监督
│   │   ├── act.rs / ipc.rs / protocol.rs / shared_memory.rs / window_monitor.rs
│   ├── assets/l1-host/           # WebView2 宿主页面与 vendored DOMPurify/KaTeX/mermaid
│   └── scripts/                  # 眼动 sidecar、离线校验与真机验收脚本
├── native/win-hook-driver/       # Scenario B L3/L4 hook 边界：safety inspector / DirectWrite / DXGI / watchdog / C++ tests（真实 attach 待机器验收）
├── third_party/                  # 上游开源隔离目录（eyetracklib, floating-ui 等）
└── docs/                         # 架构规范、设计稿、路线图
```

---

## 快速开始

### 环境要求
- Node.js `>= 22.5.0`（使用了内置 `node:sqlite`）
- Windows 10/11 + Rust stable toolchain（构建与运行 `native/win-layer1`）
- 可选：`python` + `eyetrax`（启用摄像头眼动 sidecar）、`pdfium.dll`（PDF 文本路径缺失时自动回退至 `lopdf`；**`documentVectors` 矢量路径必须 `pdfium.dll`，不回退到 lopdf**；可用 `NEWTYPE_PDFIUM_LIBRARY` 指定路径）

### 一键安装与启动（Windows）

Windows 10/11 + PowerShell 5.1 用户可以从仓库根目录直接使用：

```powershell
.\scripts\install-newtype.cmd                 # 预检；缺失 runtime/dist 时自动 npm ci + npm run build
.\scripts\install-newtype.cmd --desktop-shortcut  # 额外创建桌面快捷方式；默认创建开始菜单快捷方式
.\scripts\start-newtype.cmd                  # 后台无窗口拉起 win-layer1 + runtime，并做健康自检
.\scripts\start-newtype.cmd --status         # 输出 JSON 状态；健康时退出码 0
.\scripts\start-newtype.cmd --open-settings  # 打开 loopback http://127.0.0.1:39271/settings
.\scripts\start-newtype.cmd --stop           # 优雅停止：layer1.shutdown RPC + runtime shutdown 文件，确认无残留
.\scripts\install-newtype.cmd --dry-run       # 预演，不写快捷方式、不构建、不启动
.\scripts\install-newtype.cmd --uninstall [--purge-data]
```

安装器会检查 Node 22+、`runtime/dist`、`win-layer1.exe`、`assets/l1-host/index.html`、`WebView2Loader.dll` 与系统 WebView2 Runtime；缺失时给出中英文指向性错误（缺 Node runtime 会自动构建，缺 native 二进制不会偷偷替你 cargo build）。启动器使用 `-WindowStyle Hidden` 拉起 daemon 与 Node runtime，不留下常驻控制台黑窗，不抢焦点/鼠标，也不新增 MCP 原语；运行日志与 PID 在 `%LOCALAPPDATA%\Newtype\run\`。也可直接调用 `scripts/start-newtype.ps1 -Action status`（或 `-DryRun` / `-WhatIf`）。

### 1. 构建并测试 TypeScript Runtime

```bash
npm install
npm test
```

仅运行 `observe` 尾延迟离线基准（无需桌面环境）：

```bash
npm --workspace @newtype/runtime run bench:observe-tail
```

### 2. 构建 Native Windows Layer 1 守护进程

```bash
cd native/win-layer1
cargo check --locked
cargo test --lib --locked
cargo build --release --locked
```

> 若需要仅使用纯 Rust PDF 解析，可在运行时设置 `NEWTYPE_PDF_ENGINE=lopdf`。

### 3. 挂载 MCP 服务

先启动 `win-layer1.exe` 守护进程，再启动 `@newtype/runtime`：

- **Streamable HTTP（默认）**：监听 `http://127.0.0.1:39271/mcp`

  ```bash
  node runtime/dist/src/layer1-mcp-main.js --permission-mode confirm_writes
  ```

- **stdio**：供 MCP 客户端直接拉起（宿主退出时自动回收）

  ```bash
  node runtime/dist/src/layer1-mcp-main.js --stdio --permission-mode confirm_writes
  ```

常用环境变量：
- `NEWTYPE_PERMISSION_MODE`：`read_only` | `confirm_writes`（默认）| `full_access`
- `NEWTYPE_MCP_PORT`：HTTP 监听端口（默认 `39271`）
- `NEWTYPE_DATA_DIR`：SQLite 数据目录（默认 `~/.newtype`）
- `NEWTYPE_GAZE=0` / `NEWTYPE_GAZE_SIDECAR=0`：禁用眼动 sidecar
- `NEWTYPE_REFLEX_INK=0`：禁用自动 L0 glint / 认知提示
- `NEWTYPE_MCP_RESULT_FORMAT=structured`：关闭兼容性的 `text` 副本，仅返回 `structuredContent`
- `NEWTYPE_PDF_ENGINE=lopdf`：显式跳过 PDFium 动态加载
- `NEWTYPE_OBSERVE_PROFILE=1`：开启 `observe` 分阶段耗时画像

---

## 文档索引与许可证

- [架构总览 (`docs/architecture.md`)](docs/architecture.md) — 当前架构基线
- [v1 验收今晚清单 (`docs/v1-acceptance-tonight.md`)](docs/v1-acceptance-tonight.md) — 场景/命令/指标/状态
- [DComp 唤醒波纹 (`docs/awakening-wave.md`)](docs/awakening-wave.md)
- [PDF 源矢量流适配器 (`docs/architecture/pdf-vector-stream-adapter.md`)](docs/architecture/pdf-vector-stream-adapter.md)
- [PDFium live closure 说明 (`native/win-layer1/scripts/PDFIUM_LIVE_CLOSURE.md`)](native/win-layer1/scripts/PDFIUM_LIVE_CLOSURE.md)
- [Web MV3 扩展说明 (`extensions/web-mv3/README.md`)](extensions/web-mv3/README.md)
- [Round 2 idle CPU / WS 实测 (`docs/acceptance/374-round2-idle-cpu-ws-profile.md`)](docs/acceptance/374-round2-idle-cpu-ws-profile.md)
- [第三方依赖与来源 (`THIRD_PARTY_NOTICES.md`)](THIRD_PARTY_NOTICES.md)
- **许可证**：[MIT License](LICENSE) — `Copyright (c) 2026 wqty123`

### 历史归档（ARCHIVED；原文保留，不再维护）

以下为早期 DAG / v0.2 规划与过渡文档；顶部均已加 **ARCHIVED** 横幅。它们仅作历史追溯，不再代表当前实现、基线或验收状态：**契约已通 / 真机可用** 请以本 README 上方表格与 [`docs/architecture.md`](docs/architecture.md) 为准。

- [架构契约 v1（历史 DAG）](docs/architecture/architecture-contract.md)
- [插件详细设计 v0.2](docs/architecture/plugin-detailed-design.md)
- [深度系统工程规范](docs/architecture/deep-dive-systems-engineering.md)
- [眼动追踪与多指代时空融合设计](docs/architecture/eye-tracking-and-deictic-fusion.md)
- [多模态正交融合](docs/architecture/multimodal-orthogonal-fusion.md)
- [Child Session 后端设计](docs/architecture/child-session-backend.md)
- [Spatial Ink IME 规划](docs/architecture/spatial-ink-ime.md)
- [newtype 设计书 v0.2](docs/design/newtype-design-v0.2.md)
- [路线图 / 审计快照 (`docs/roadmap.md`)](docs/roadmap.md)
- [Implementation Backlog（历史 DAG 规划）](docs/roadmap/implementation-backlog.md)
- [RFC：原生数学 / Mermaid 评估](docs/rfcs/native-math-mermaid-evaluation.md)
- [RFC #374 低延迟收口（历史测量）](docs/rfcs/374-low-latency-idle-and-reuse.md)
- [RFC #374 MCP observe 延迟（历史测量）](docs/rfcs/374-mcp-observe-latency-and-log-noise.md)
- [验收记录 #323 live readiness（历史凭证）](docs/acceptance/323-live-readiness-idle-spin.md)
