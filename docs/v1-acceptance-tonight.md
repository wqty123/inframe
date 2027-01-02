# Newtype v1 今晚验收清单（18:00 CST）

基线：`origin/main @ c8d79f59a67f9ba08e458e05a7d96b1df1e321b3`（2027-01-02）
范围：按 v0.2 原始 A–F 六个必达场景 + 后来纳入的 Scenario G（壁纸局部重绘）逐项列出。**本文件是验收索引，不是新测报告；S1 本轮只改文档，没有运行 Cargo/rustc，也没有重跑下列命令。**

> 6cde259 真机验收快照：见 [`docs/acceptance/374-6cde259-v1-live-acceptance.md`](acceptance/374-6cde259-v1-live-acceptance.md)。zero-app-presence 16/16、30s idle 7/7、Freehand 与 Awakening nack 通过；Spatial Ink IME **FAIL / KNOWN BLOCKER**（无候选；`micro_input_bar` 保持 fail-open）。

## 状态词表（全文只用这三个）

- **已真机闭环**：已在物理 Windows 主机 / 真实浏览器或真实设备上跑过闭环，且有可复现命令与实测输出。
- **代码就绪待 S3 复测**：代码、单测 / 契约 / fixture 已落盘；真机或 live 证据还缺，需 S3 拿到 Cargo 槽位后按命令复测并归档报告。
- **受限于硬件或权重**：主要缺口是目标硬件、外部 DLL、ONNX 权重或宿主接线（不是纯 TS 可补齐的）。

> 当前已真机闭环的明确新增项只有：**web-mv3（PR #404，Win11 本机 headless Edge 159 E2E）** 与 **DComp 唤醒波纹（PR #398/#400，Win11 真机 smoke）**。其余一律不标「已真机闭环」。

## 总览

| 场景 | 今晚状态 |
|---|---|
| A 读 PDF 论文（空白处透明图示 + 跟随） | **代码就绪待 S3 复测** |
| B 日文游戏（对白原地替换为中文） | **受限于硬件或权重** |
| C 全局语言 Policy | **代码就绪待 S3 复测** |
| D 桌面空白处开口（对操作系统说话） | **代码就绪待 S3 复测**（语音 / 眼动分支受权重或硬件限制） |
| E 连续性与跨页面 + 隐形历史召回 | **代码就绪待 S3 复测** |
| F BYOK 启动与干净卸载 | **代码就绪待 S3 复测** |
| G 壁纸局部重绘 | **受限于硬件或权重** |
| 本地圈选 `circle-hit-test` + `paint localDo`（PR #403） | **代码就绪待 S3 复测** |
| `web-mv3` MV3 扩展开销（PR #404） | **已真机闭环** |
| DComp 唤醒波纹 `layer1.overlay.awakening`（PR #398/#400） | **已真机闭环** |
| PDFium live closure（PR #402） | **代码就绪待 S3 复测** |

---

## 0. 今晚的统一入口（按顺序，S3 持 Cargo 槽位；S1 不执行）

纯 Node / TS 门禁（不占 Cargo）：

```powershell
npm run build
npm run test:only                 # Node 22: tsc 构建 + node --test
npm run web-mv3:build
npm run web-mv3:e2e               # Win11 本机 headless Edge 159
```

S3 拿到 Cargo 槽位并重建后（`CARGO_BUILD_JOBS=1`、`CARGO_TARGET_DIR=D:\newtype-cache\cargo-target`；本清单不把 Cargo 当 S1 命令）。`validate-act-zero-steal.py --manage-stack` 与 `idle-spin-diagnostic` 默认读 `native/win-layer1/target/release/win-layer1.exe`，`run-acceptance.py` 重启 `target/debug/win-layer1.exe`，两个可执行文件都要重建：

```powershell
py -3 native/win-layer1/scripts/validate-pdfium-live-closure.py --report native/win-layer1/scripts/fixtures/pdfium-live-closure-report.json
py -3 native/win-layer1/scripts/smoke_awakening_wave.py
py -3 native/win-layer1/scripts/run-acceptance.py --report acceptance-report.json
py -3 native/win-layer1/scripts/validate-act-zero-steal.py --manage-stack
py -3 native/win-layer1/scripts/validate-spatial-ink-ime.py --duration 60 --ime 微软拼音
node native/win-layer1/scripts/idle-spin-diagnostic.mjs --duration-seconds 45 --max-cpu-rate 0.30
```

`run-acceptance.py` 需要用户闲置 5 分钟（否则 exit 3；无人值守才传 `--ignore-user-presence`）；它会重启 daemon/MCP 并要求当前无残留，故先停掉已有 daemon。它不含 PDFium closure、零焦点 `act` 与 `smoke_awakening_wave`，这三项要单独跑。`smoke_awakening_wave.py` 接在已由 `start-newtype.cmd` 启动的 daemon 上；`validate-pdfium-live-closure.py` 与 `validate-act-zero-steal.py --manage-stack` 则要求当前无 daemon/pipe，脚本会起隔离栈并自行关闭。`validate-spatial-ink-ime.py --duration 60` 需要交互桌面与微软拼音。

---

## 1. 逐场景

### A. 读 PDF 论文（空白处透明图示 + 跟随）

**状态：代码就绪待 S3 复测**

- 一键验收：
  - S3 重建后：`py -3 native/win-layer1/scripts/validate-pdfium-live-closure.py --report native/win-layer1/scripts/fixtures/pdfium-live-closure-report.json`（需要 `NEWTYPE_PDFIUM_LIBRARY` 指向 pinned `pdfium.dll`；脚本默认用外部 cache 的 DLL）。
  - 版面 / 跟随侧：`py -3 native/win-layer1/scripts/run-acceptance.py --report acceptance-report.json`（覆盖 anchor region、foreground switch、adaptive paint、visual blending、semantic portal、scroll follow 等）。
- 预期指标：
  - PDF closure 报告 `pass: true`。page 0：9 objects = 4 text / 3 path / 1 unsupported / 1 image；page 1：4 objects = 2 text / 2 path；MediaBox/CropBox 与 rotation 90 匹配；负例 `pageIndex` 缺失 → `-32602`、out-of-range / 超预算 → `-32050`；结束后无残留进程。
  - `run-acceptance.py`：`pass: true`、`failed: []`。相关硬门：`validate-visual-blending.py` 字形对比度 `>= 4.5:1` 且 callout 背景透明；`validate-anchor-region.py` 跟随容差 7–8 px；`validate-semantic-portal-mcp.py` 像素一致。
- 缺口：PR `#402` 的旧 release exe 为 **72 pass / 7 fail**（`FPDFPageObj_GetClipPath` 在空 clip 时仍返回非空句柄，所有路径被误判；源码修正已提交但未重建）；live 依赖 `pdfium.dll`（pinned PDFium 162.0.8244.0，只在 `D:\newtype-cache\pdfium`，不入库）。**60 fps 是设计目标，不是当前测量门禁；不得写成已实测。**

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

**状态：代码就绪待 S3 复测**（语音 / 眼动分支属于硬件或权重限制）

- 一键验收：
  ```powershell
  py -3 native/win-layer1/scripts/validate-spatial-ink-ime.py --self-test
  py -3 native/win-layer1/scripts/validate-spatial-ink-ime.py --duration 60 --ime 微软拼音
  ```
  第二条是人工 60 秒：在不可编辑前台窗口用微软拼音组合并提交；需要真实交互桌面。
- 预期指标：`--self-test` pass；60 秒实机出现微软拼音候选 / Commit 路径且无姿态错误；`run-acceptance.py` 的 zero-app-presence / adaptive paint pass。
- 缺口 / 外部条件：真实语音需 ASR（`sherpa-onnx` + Silero VAD）模型/DLL（未随库分发）与麦克风，并仅 push-to-talk；EyeTrax 需摄像头 + Python `eyetrax` + `eyetrax_calibrate.py`；微输入条 / TSF 仍需交互式实机回归。缺失时自动路由到文本输入或禁用，不伪造输入。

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

### web-mv3（PR #404）— **已真机闭环**

```powershell
npm run build
npm run web-mv3:build       # 生成 runtime/dist/web-mv3-extension；校验 manifest 与引用文件
npm run web-mv3:e2e         # 本机 headless Edge 159，fresh temp profile，loopback WS bridge
```

预期：`E2E_EXIT=0`；真实 DOM snapshot >=6 blocks（9 blocks in recorded run），heading / paragraph / editable / link / password（text 为空）检查通过；`WebMv3Bridge.ingest` = 9 LivingNodes + 9 SceneCandidates，`substrate: 'dom'`；`applyTextResult.ok=true`，delta epoch=2，页面 DOM value 实测改变；`cleanup: {browserExited:true, profileRemoved:true, bridgeSockets:0}`。记录范围：hello→snapshot 381–2753 ms、applyText round-trip 91–670 ms、bridge ingest 7.36–13.09 ms（不是 microbench）。无 Cargo；branded Chrome 159 同 CLI 未暴露 service worker target，用 Edge 159 或 Chrome for Testing。

### DComp 唤醒波纹（PR #398/#400）— **已真机闭环**

```powershell
py -3 native/win-layer1/scripts/smoke_awakening_wave.py
```

预期：exit 0 / `SMOKE OK`；`trigger generation=1, ringCount=5, texture.bytes=1,048,576 <= budgetBytes=4,194,304`；`dissolve active=false`；`layer1.state.exStyle` 保持 NOACTIVATE + TOOLWINDOW + TRANSPARENT；前后 foreground HWND 相同；无 `E_NOINTERFACE` / `E_INVALIDARG`。4–6 环的主观视觉观感仍需人工确认，不由 smoke 冒充。

### 本地圈选 + localDo（PR #403）— **代码就绪待 S3 复测**

```powershell
npm run build
node --test dist/test/circle-hit-test.test.js dist/test/paint-local-do.test.js
```

预期：14 tests pass（8 circle-hit-test + 6 paint-local-do），既有 paint schema 回归 45 pass；`circle-hit-test` 默认评分 0.7 overlap + 0.3 center-distance，支持像素区域兜底（clip 到 viewport）；`localDo` 协议为 `newtype.local-do.v1`，支持 annotation / formula / curve / callout / label 五类 step、stepId 去重、预算、replace/append 确定性重放，在 upsert / begin / delta / ready 四类 PaintOp 上以可选 `localDo` 向后兼容扩展，既有 paint wire shape 不变。目前没有实机验收脚本，故待 S3 复测。

### PDFium live closure（PR #402）— **代码就绪待 S3 复测**

```powershell
py -3 native/win-layer1/scripts/validate-pdfium-live-closure.py --report native/win-layer1/scripts/fixtures/pdfium-live-closure-report.json
```

预期：新 release exe（不是预修复 SHA-256 `743af359…`）报告 `pass: true`；page0 / page1 object 数分别为 9 / 4，MediaBox/CropBox/rotation 90、text/fillColor、path 几何/样式、image unresolved、负例 `-32602` / `-32050` 全通过；clean shutdown 且无残留。**当前 committed 报告是预修复 72 pass / 7 fail，不能当 green closure。** 需 pinned PDFium DLL（`D:\newtype-cache\pdfium\pdfium.dll`，SHA-256 `f8cea576…`）与 S3 重建后的 exe。

### 空闲 CPU / WS（PR #405）— 已真机实测的剖析结论（不是新闭环）

```powershell
node native/win-layer1/scripts/idle-spin-diagnostic.mjs --duration-seconds 45 --max-cpu-rate 0.30
```

默认门禁：`CPU-s/s <= 0.30`、pipe p95 <=50 ms、observe first <=300 ms。cc1874d 本机 idle CPU 0.095–0.247 CPU-s/s（随桌面状态波动），WS 156–168 MB；**167 MB 是未 trim 的 working set，不是泄漏**：20 s 仅 +0.3 MB，`EmptyWorkingSet` 160.07→29.32 MB 而 PrivateBytes 144.96→145.02 MB 不变。WGC handler 约 5.8%；top 未符号化线程仍需 WPR/WPA。该 PR 只提交 `docs/acceptance/374-round2-idle-cpu-ws-profile.md`，无生产代码改动；不得把 WS 数字写成内存泄漏或已优化。

---

## 3. 今晚结论口径

- **可宣称已真机闭环**：`web-mv3` Edge 159 E2E（PR #404）、DComp 唤醒波纹 `smoke_awakening_wave.py`（PR #400）。
- **不得宣称已闭环**：A / C / D / E / F（都要 S3 复测后看报告）、PDFium live closure（`#402` 修正未重建）、`circle-hit-test` + `localDo`（仅单测）、Scenario B / G（硬件或权重受限）。
- 四原语不变：`newtype.observe` / `newtype.paint` / `newtype.act` / `newtype.recall`；本清单不引入新 MCP 原语。
