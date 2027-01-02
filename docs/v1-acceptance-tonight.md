# Newtype v1 今晚验收清单（18:00 CST）

基线：`origin/main @ ef69297005c47da63cc7c65aeb85105832c034cd`（2027-01-02；PR `#406`–`#416` 已合入）
范围：按 v0.2 原始 A–F 六个必达场景 + 后来纳入的 Scenario G（壁纸局部重绘）逐项列出。**本文件是验收索引，不是新测报告；本轮文档同步没有运行 Cargo/rustc，也没有声称重跑下列命令。**

> 6cde259 真机验收快照：见 [`docs/acceptance/374-6cde259-v1-live-acceptance.md`](acceptance/374-6cde259-v1-live-acceptance.md)。zero-app-presence 16/16、30s idle 7/7、Freehand 与 Awakening nack 通过；Spatial Ink IME **FAIL / KNOWN BLOCKER**（无候选；`micro_input_bar` 保持 fail-open）。`#412` 已移除非法 TSF key-sink Advice，但后续真机排查仍无 candidate window / composition（`candidateSeen=false`、`commitSeen=false`；focus-proxy 试验为负结果），不能标通过。

## 状态词表（全文只用这三个）

- **已真机闭环**：已在物理 Windows 主机 / 真实浏览器或真实设备上跑过闭环，且有可复现命令与实测输出。
- **代码就绪待 S3 复测**：代码、单测 / 契约 / fixture 已落盘；真机或 live 证据还缺，需 S3 拿到 Cargo 槽位后按命令复测并归档报告。
- **受限于硬件或权重**：主要缺口是目标硬件、外部 DLL、ONNX 权重或宿主接线（不是纯 TS 可补齐的）。

> 截至 `ef69297` 已真机闭环的明确项：**web-mv3 / circle-hit localDo / perfect-freehand / adaptive typesetting + OKLCH**（Win11 本机 headless Edge 159 E2E；`#404`/`#409`/`#413`/`#415`）、**PDFium live closure 79/79**（`#407`）与 **DComp 唤醒波纹 smoke**（`#398`/`#400`；主观视觉签收仍待）。Spatial Ink IME 仍为 **FAIL / KNOWN BLOCKER**；DWrite host mount live run 仍未执行。

## 总览

| 场景 | 今晚状态 |
|---|---|
| A 读 PDF 论文（空白处透明图示 + 跟随） | **代码就绪待 S3 复测** |
| B 日文游戏（对白原地替换为中文） | **受限于硬件或权重** |
| C 全局语言 Policy | **代码就绪待 S3 复测** |
| D 桌面空白处开口（对操作系统说话） | **代码就绪待 S3 复测**（Spatial Ink IME 仍 **FAIL / KNOWN BLOCKER**；focus-proxy 负结果；语音 / 眼动分支受权重或硬件限制） |
| E 连续性与跨页面 + 隐形历史召回 | **代码就绪待 S3 复测** |
| F BYOK 启动与干净卸载 | **代码就绪待 S3 复测** |
| G 壁纸局部重绘 | **受限于硬件或权重** |
| 本地圈选 `circle-hit-test` + `paint localDo`（PR #403 / #409；#413/#415 扩展） | **已真机闭环**（Win11 headless Edge 159 E2E） |
| `web-mv3` / circle localDo / perfect-freehand / live typesetting（PR #404/#409/#413/#415） | **已真机闭环**（Win11 headless Edge 159 E2E） |
| DComp 唤醒波纹 `layer1.overlay.awakening`（PR #398/#400） | **已真机闭环**（smoke；4–6 环主观视觉签收仍待） |
| PDFium live closure（PR #402 / #407） | **已真机闭环**（79/79，0 failed） |
| perfect-freehand 空间墨迹轮廓（PR #413） | **已真机闭环**（Edge 159 circle E2E） |
| adaptive typesetting + OKLCH live overlay（PR #410/#415） | **已真机闭环**（Edge 159 light/dark E2E） |
| DWrite host mount harness + zero-border audit（PR #416） | **代码就绪待 S3 复测**（真实 C++ host mount live run 未执行） |
| Spatial Ink IME / TSF（PR #412） | **代码就绪待 S3 复测**（仍 FAIL / KNOWN BLOCKER：无候选窗；focus-proxy 负结果） |

---

## 0. 今晚的统一入口（按顺序，S3 持 Cargo 槽位；S1 不执行）

纯 Node / TS 门禁（不占 Cargo）：

```powershell
npm run build
npm run test:only                 # Node 22: tsc 构建 + node --test
npm run web-mv3:build
npm run web-mv3:e2e               # Win11 本机 headless Edge 159
npm run web-mv3:circle-e2e        # Edge 159 real circle → localDo / perfect-freehand / adaptive typeset E2E
```

PDFium live closure 已于 `#407` 用重建后的 release exe 通过（`79/79`）；其余项在 S3 拿到 Cargo 槽位并重建后（`CARGO_BUILD_JOBS=1`、`CARGO_TARGET_DIR=D:\newtype-cache\cargo-target`；本清单不把 Cargo 当 S1 命令）。`validate-act-zero-steal.py --manage-stack` 与 `idle-spin-diagnostic` 默认读 `native/win-layer1/target/release/win-layer1.exe`，`run-acceptance.py` 重启 `target/debug/win-layer1.exe`，两个可执行文件都要重建：

```powershell
py -3 native/win-layer1/scripts/validate-pdfium-live-closure.py --report native/win-layer1/scripts/fixtures/pdfium-live-closure-report.json
py -3 native/win-layer1/scripts/smoke_awakening_wave.py
py -3 native/win-layer1/scripts/run-acceptance.py --report acceptance-report.json
py -3 native/win-layer1/scripts/validate-act-zero-steal.py --manage-stack
py -3 native/win-layer1/scripts/validate-spatial-ink-ime.py --duration 60 --ime 微软拼音
node native/win-layer1/scripts/idle-spin-diagnostic.mjs --duration-seconds 45 --max-cpu-rate 0.30
```

`run-acceptance.py` 需要用户闲置 5 分钟（否则 exit 3；无人值守才传 `--ignore-user-presence`）；它会重启 daemon/MCP 并要求当前无残留，故先停掉已有 daemon。它不含 PDFium closure、零焦点 `act` 与 `smoke_awakening_wave`，这三项要单独跑。`smoke_awakening_wave.py` 接在已由 `start-newtype.cmd` 启动的 daemon 上；`validate-pdfium-live-closure.py` 与 `validate-act-zero-steal.py --manage-stack` 则要求当前无 daemon/pipe，脚本会起隔离栈并自行关闭。`validate-spatial-ink-ime.py --duration 60` 需要交互桌面与微软拼音。

C++ DWrite host mount 不在 Cargo 槽内，但需要 Windows x64 + CMake / VS 2022 Developer Prompt + pinned MinHook-Detours：

```powershell
py -3 scripts/dwrite_select_host_mount_validation.py
```

该 live sequence **尚未执行**（#416 只做了 dry-run / 11 unittest / 语法检查）；`--dry-run` 通过不代表真实 DirectWrite mount 通过。

---

## 1. 逐场景

### A. 读 PDF 论文（空白处透明图示 + 跟随）

**状态：代码就绪待 S3 复测**（PDFium live closure 79/79 已真机闭环；版面 / 跟随等仍需 S3）

- 一键验收：
  - 已由 `#407` 重建并通过（`79/79`，0 failed）；同一命令可复跑：`py -3 native/win-layer1/scripts/validate-pdfium-live-closure.py --report native/win-layer1/scripts/fixtures/pdfium-live-closure-report.json`（需要 `NEWTYPE_PDFIUM_LIBRARY` 指向 pinned `pdfium.dll`；脚本默认用外部 cache 的 DLL）。
  - 版面 / 跟随侧：`py -3 native/win-layer1/scripts/run-acceptance.py --report acceptance-report.json`（覆盖 anchor region、foreground switch、adaptive paint、visual blending、semantic portal、scroll follow 等）。
- 预期指标：
  - PDF closure 报告 `pass: true`。page 0：9 objects = 4 text / 3 path / 1 unsupported / 1 image；page 1：4 objects = 2 text / 2 path；MediaBox/CropBox 与 rotation 90 匹配；负例 `pageIndex` 缺失 → `-32602`、out-of-range / 超预算 → `-32050`；结束后无残留进程。
  - `run-acceptance.py`：`pass: true`、`failed: []`。相关硬门：`validate-visual-blending.py` 字形对比度 `>= 4.5:1` 且 callout 背景透明；`validate-anchor-region.py` 跟随容差 7–8 px；`validate-semantic-portal-mcp.py` 像素一致。
- 已闭环子项：`#402` 的旧 release exe 是 **72 pass / 7 fail**（空 clip-handle 误判，历史记录）；源码修正后 `#407` 重建 release exe 并 **79/79 checks passed, 0 failed**（PDFium 162.0.8244.0，page0 9 objects / page1 4 objects；clean shutdown、无残留）。仍待：`run-acceptance.py` 的新报告（adaptive paint / anchor / scroll follow / semantic portal 等）。live 依赖 `pdfium.dll`（pinned PDFium 162.0.8244.0，只在 `D:\newtype-cache\pdfium`，不入库）。**60 fps 是设计目标，不是当前测量门禁；不得写成已实测。**

### B. 日文游戏（对白原地替换为中文）

**状态：受限于硬件或权重**

- 可跑的一键离线门禁（不是真机验收）：
  ```powershell
  cmake -S native/win-hook-driver -B build/hook-driver -DBUILD_TESTING=ON
  cmake --build build/hook-driver --config Debug
  ctest --test-dir build/hook-driver --output-on-failure
  ```
  以及 `npm run build` 后 `node --test dist/test/nmt-worker-client.test.js`（本地 NMT worker 契约）。
- 预期指标 / 条件：C++ 契约与 NMT 单测 pass；真实 attach 仍需：目标日文游戏进程 + 白名单 / `SafetyInspector` 允许 + 宿主注入的 MinHook-Detours 后端（默认 OFF，需 CMake 显式开启） + 本地量化 NMT 权重（CTranslate2 / OPUS-MT，`workers/nmt`，权重与运行时未随仓库分发）。缺配置必须显式报错，不能伪造翻译。
- 缺口：真实 attach / 日文游戏端到端尚无结果；v0.2 的“≤100 ms 本地翻译”目标未实测。Target game、DirectWrite target / trampoline 与权重任意一项缺失时，不能宣称该场景闭环。

### C. 全局语言 Policy

**状态：代码就绪待 S3 复测**

- 一键验收（TS 契约）：
  ```powershell
  npm run build
  node --test dist/test/language-policy-edge.test.js dist/test/prod-wiring-language-policy-consistency.test.js dist/test/round85-runtime-locale-paint-wiring.test.js
  ```
  加上 `run-acceptance.py` 的 adaptive paint / semantic portal 回归。
- 预期指标：语言策略 / overlay 接线测试全 pass；默认排除 `code_block` / `ide_editor` / `terminal` / `editable_input` / `password_field` / `math_formula`；无 provider 且 cache miss 必须显式失败，不伪造翻译。
- 缺口：真实跨应用策略生效与撤销无新真机报告；真实翻译还需本地 NMT 权重或 BYOK provider。**无权重不阻止策略契约测试，但不等于跨应用实机闭环。**

### D. 桌面空白处开口（对操作系统说话）

**状态：代码就绪待 S3 复测**（Spatial Ink IME 仍 **FAIL / KNOWN BLOCKER**；语音 / 眼动分支属于硬件或权重限制）

- 一键验收：
  ```powershell
  py -3 native/win-layer1/scripts/validate-spatial-ink-ime.py --self-test
  py -3 native/win-layer1/scripts/validate-spatial-ink-ime.py --duration 60 --ime 微软拼音
  ```
  第二条是人工 60 秒：在不可编辑前台窗口用微软拼音组合并提交；需要真实交互桌面。
- 预期指标：`--self-test` pass；60 秒实机出现微软拼音候选 / Commit 路径且无姿态错误；`run-acceptance.py` 的 zero-app-presence / adaptive paint pass。
- 缺口 / 外部条件：真实语音需 ASR（`sherpa-onnx` + Silero VAD）模型/DLL（未随库分发）与麦克风，并仅 push-to-talk；EyeTrax 需摄像头 + Python `eyetrax` + `eyetrax_calibrate.py`；微输入条 / TSF 仍需交互式实机回归。`#412` 移除非法 TSF key-sink Advice 后，6cde259 后续真机排查仍：`OPENCLOSE=1`、`INPUTMODE_CONVERSION=0x401`、`TestKeyDown = S_OK / eaten=false`、无 candidate window、无 composition；focus-proxy 试验为负结果。因此 `tsf_host` 保持 fail-open 到 `micro_input_bar`，不得标通过。缺失时自动路由到文本输入或禁用，不伪造输入。

### E. 连续性与跨页面 + 隐形历史召回

**状态：代码就绪待 S3 复测**

- 一键验收：`py -3 native/win-layer1/scripts/run-acceptance.py --report acceptance-report.json`（其中含 `validate-auto-reopen-restore-mcp.py` / `validate-spatial-restore-mcp.py`）；另可跑 `node --test dist/test/pinned-span-reanchor.test.js dist/test/file-anchor-store.test.js dist/test/file-anchor-runtime-wiring.test.js`。
- 预期指标：`validate-auto-reopen-restore-mcp.py` 的 `restore_under_100ms` 为 true；`validate-spatial-restore-mcp.py` rewind 中位 <100 ms 且重锚 / 分支回滚校验通过；`PinnedSpan` TextQuote → TextPosition → normFallback 的 reanchor 单测 pass。
- 缺口：本轮没有新的实机 report；文件锚定侧的真实重开时间 / 跨页重锚命中率仍需 S3 复测后以 report 为准。

### F. BYOK 启动与干净卸载

**状态：代码就绪待 S3 复测**

- 一键验收（安装器 / 启动器）：`'.\scripts\install-newtype.cmd' --dry-run` → `'.\scripts\start-newtype.cmd' --status` → `'.\scripts\start-newtype.cmd' --stop`；`node --test dist/test/newtype-launcher-contract.test.js`。
- 预期指标：dry-run exit 0；`status` 报告 healthy 且 exit 0；`--stop` 后 daemon / runtime / 39271 listener / pipes 全部消失、无残留、shutdown 文件清理；启动不出现控制台窗口，不抢焦点，MCP 仍恰为四原语。
- 缺口：本轮没有新的真机启动/卸载报告；BYOK 真实 provider / ACP 链路仍由宿主配置决定，离线契约不能替代端到端验收。

### G. 壁纸局部重绘

**状态：受限于硬件或权重**

- 可跑的一键离线门禁：`node --test dist/test/wallpaper-inpaint-worker.test.js dist/test/scenario-g-wallpaper-worker.test.js dist/test/os-perception-model-loader.test.js`；先 `npm run build`。
- 预期指标 / 外部条件：离线测试 pass（快照、备份、mask、staged PNG、原子替换/恢复、模型 manifest）；真实端到端需要宿主 `IDesktopWallpaper` 适配、真实 mask / 分割与 inpainting 后端，以及本地权重：MobileSAM（segmentation）+ `inpainting_lama`（LaMa）ONNX（未随库分发，需宿主 SHA-256 pin）、`ort` DirectML/CPU。缺权重 → `WALLPAPER_MODEL_MISSING`，缺后端 → `WALLPAPER_INPAINT_BACKEND_UNCONFIGURED`，缺 mask → 显式报错。
- 明确未可用：`FastSAM-s` 仅 `eval/seg-bench`、默认关闭、无权重且需 >1.2 GB 可用内存门禁；MI-GAN 未引入任何代码 / 后端 / 权重；v1 洁净底板不上 CPU LaMa，只用纯色/渐变 + 周期纹理并显式 ghost slot fallback。**不得以权重不在仓库为由宣称 G 已闭环。**

---

## 2. 今晚新增证据与跨场景门禁

### web-mv3 / circle-hit localDo / perfect-freehand / adaptive typesetting — **已真机闭环**

```powershell
npm run build
npm run web-mv3:build       # 生成 runtime/dist/web-mv3-extension；校验 manifest 与引用文件
npm run web-mv3:e2e         # PR #404 smoke: real DOM snapshot -> applyText -> delta
npm run web-mv3:circle-e2e  # PR #409/#413/#415 combined Edge 159 E2E
```

预期 / 实测（Win11 本机 headless Edge 159，browser product `Edg/159.0.4402.78`）：

- **#404 smoke（已真机闭环）**：`E2E_EXIT=0`；9 DOM blocks → `WebMv3Bridge` → `applyText` → delta → 页面 DOM value 实测改变；password 文本为空；`cleanup: {browserExited:true, profileRemoved:true, bridgeSockets:0}`。hello→snapshot 381–2753 ms、applyText round-trip 91–670 ms、bridge ingest 7.36–13.09 ms（不是 microbench）。
- **#409 circle hit → localDo（已真机闭环）**：真实 CDP 自由手 ellipse → 真实 `WebPageSnapshot`（5 blocks）→ zero-LLM `hitTestWebMv3Circle`（score 0.9908，hitTest ~4–5 ms）→ validated `newtype.local-do.v1`；Idiomorph in-place append 保留 same root / step / text node；`activeId=e2e-focus`、selection 2–5 保持；cleanup 归零。
- **#413 perfect-freehand（已真机闭环）**：circle stroke → localDo curve；`pathCount=1`、`polylineCount=0`、`quadraticSegments=100`、`lineSegments=0`、`dEndsZ=true`、`data-ink-renderer=perfect-freehand`；filled / no stroke、pointer-events none；l1-host path 也改为 quadratic segments；clear 后 `childCount=0`。
- **#415 live typesetting + OKLCH（已真机闭环）**：light/dark 346×70 blocks → 16.21875 px / lineHeight 1.15 / 3 lines，`client==scroll` 342×66，零 overflow、所有 glyph rects 在界内；text colors `rgb(20,20,20)` / `rgb(245,245,245)`；min ΔE 0.7709 / 0.7635、min ΔL 0.7707 / 0.7625。l1-host `inline_mask_text`：18 px / 1.25、346×70、`client==scroll`、glyph inside、`afterMount=18`。

以上所有 E2E flow 最后保持 `activeId=e2e-focus` / selection 2–5，`cleanup: {browserExited:true, profileRemoved:true, bridgeSockets:0}`。无 Cargo；branded Chrome 159 同 CLI 未暴露 service worker target，用 Edge 159 或 Chrome for Testing。

### DComp 唤醒波纹（PR #398/#400）— **已真机闭环**

```powershell
py -3 native/win-layer1/scripts/smoke_awakening_wave.py
```

预期：exit 0 / `SMOKE OK`；`trigger generation=1, ringCount=5, texture.bytes=1,048,576 <= budgetBytes=4,194,304`；`dissolve active=false`；`layer1.state.exStyle` 保持 NOACTIVATE + TOOLWINDOW + TRANSPARENT；前后 foreground HWND 相同；无 `E_NOINTERFACE` / `E_INVALIDARG`。4–6 环的主观视觉观感仍需人工签收（visual sign-off blocker），不由 smoke 冒充。

### PDFium live closure（PR #402 / #407）— **已真机闭环**

```powershell
py -3 native/win-layer1/scripts/validate-pdfium-live-closure.py --report native/win-layer1/scripts/fixtures/pdfium-live-closure-report.json
```

实测：`#407` 重建 release exe 后报告 `pass: true`、**79 checks passed, 0 failed**（PDFium 162.0.8244.0；page0 9 objects = 4 text / 3 path / 1 unsupported / 1 image，page1 4 objects = 2 text / 2 path；MediaBox/CropBox/rotation 90、fill/stroke、negative `-32602` / `-32050`、clean shutdown / no residual 全通过；startup-to-pipe 1,469.3 ms，page0 RPC 30.2 ms、page1 5.7 ms）。旧 release exe 的 72 pass / 7 fail 是修复前历史证据，不能当 green closure。仍需 pinned `pdfium.dll`（`D:\newtype-cache\pdfium\pdfium.dll`，SHA-256 `f8cea576…`，不入库）。

### DWrite host mount harness + zero-border HWND audit（PR #416）— **代码就绪待 S3 复测**

```powershell
# x64 VS 2022 Developer Prompt；CMake + minhook-detours v1.0.7 在外部目录；不调用 Cargo
py -3 scripts/dwrite_select_host_mount_validation.py
```

已落地：`dwrite_select_host_mount_validation.py`、C++20 `dwrite_select_host/dwrite_selective_host_harness.cpp`、可复用 `hwnd_zero_system_border_audit.py`；11 个 unittest 通过、`--dry-run` PASS、语法检查 exit 0，zero-border fixture `checked=1 violations=0`。**真实 C++ DWrite host mount live run 尚未执行**（CMake 不在 PATH；未做 VS/CMake 构建、真实 DirectWrite attach、sink/geometry 与 teardown）；blocker 仍在。

### Spatial Ink IME / TSF（PR #412）— **代码就绪待 S3 复测（仍 FAIL / KNOWN BLOCKER）**

`#412` 移除非法 `ITfKeystrokeMgr::AdviseKeyEventSink` 应用 client_id 调用，并只在 `TestKeyDown/TestKeyUp` 返回 eaten 或 composition 证据时确认 `keyConsumed`；否则保留 `micro_input_bar` fail-open。6cde259 真机验收仍是 **FAIL / KNOWN BLOCKER**：`candidateSeen=false`、`commitSeen=false`、无 candidate window、无 composition；`OPENCLOSE=1`、`INPUTMODE_CONVERSION=0x401`、raw `TestKeyDown = S_OK / eaten=false`。focus-proxy 试验为负结果，不是修复。

### 空闲 CPU / WS（PR #405）— 已真机实测的剖析结论（不是新闭环）

```powershell
node native/win-layer1/scripts/idle-spin-diagnostic.mjs --duration-seconds 45 --max-cpu-rate 0.30
```

默认门禁：`CPU-s/s <= 0.30`、pipe p95 <=50 ms、observe first <=300 ms。cc1874d 本机 idle CPU 0.095–0.247 CPU-s/s（随桌面状态波动），WS 156–168 MB；**167 MB 是未 trim 的 working set，不是泄漏**：20 s 仅 +0.3 MB，`EmptyWorkingSet` 160.07→29.32 MB 而 PrivateBytes 144.96→145.02 MB 不变。WGC handler 约 5.8%；top 未符号化线程仍需 WPR/WPA。该 PR 只提交 `docs/acceptance/374-round2-idle-cpu-ws-profile.md`，无生产代码改动；不得把 WS 数字写成内存泄漏或已优化。

---

## 3. 今晚结论口径

- **可宣称已真机闭环**：`web-mv3` / circle-hit localDo / perfect-freehand / adaptive typesetting + OKLCH 的 Win11 headless Edge 159 E2E（`#404`/`#409`/`#413`/`#415`）、PDFium live closure **79/79**（`#407`）、DComp 唤醒波纹 `smoke_awakening_wave.py`（`#400`），以及 6cde259 已归档的 zero-app-presence 16/16、30s idle 7/7、Interception Freehand 与 Awakening nack 报告。
- **不得宣称已闭环**：A / C / D / E / F 的剩余真机验收（含 run-acceptance / 交互桌面）、Spatial Ink IME（`#412` 修复后仍 **FAIL / KNOWN BLOCKER**：无 candidate window / composition；focus-proxy 负结果）、DWrite host mount live run（`#416` 仅 harness / dry-run / unittest）、Scenario B / G（硬件或权重受限）、DComp awakening wave 的 4–6 环主观视觉签收。
- **硬 UX 门禁**：零系统边框，输入 / Spatial Ink 态只允许一条细水平下划线（不得出现第二条线或 system chrome）。
- 四原语不变：`newtype.observe` / `newtype.paint` / `newtype.act` / `newtype.recall`；本清单不引入新 MCP 原语。
