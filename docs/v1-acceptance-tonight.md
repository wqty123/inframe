# Newtype v1 今晚验收清单（18:00 CST）

基线：`origin/main @ 8805e60dcbed8063962a5d9e4558cf6d80752b4a`（2027-01-03；PR `#406`–`#465` 已合入）
范围：按 v0.2 原始 A–F 六个必达场景 + 后来纳入的 Scenario G（壁纸局部重绘）逐项列出。**本文件是验收索引，不是新测报告；本轮文档同步没有运行 Cargo/rustc，也没有声称重跑下列命令。**

> 6cde259 真机验收快照：见 [`docs/acceptance/374-6cde259-v1-live-acceptance.md`](acceptance/374-6cde259-v1-live-acceptance.md)。zero-app-presence 16/16、30s idle 7/7、Freehand 与 Awakening nack 通过；当时 Spatial Ink IME 是 **FAIL / KNOWN BLOCKER**。`#412` 移除非法 TSF key-sink Advice；`#418` 归档 focus-proxy 负结果；`#428` 的 opt-in EDIT focus-proxy 60s 微软拼音 PASS；`#434/#435` 归档 4 轮 session/TTL/原前台销毁回退 PASS（[ce1250f 实测](acceptance/374-ce1250f-edit-focus-proxy-live.md)）——保留 `foregroundUnchanged=false`、`ImmGetCandidateListW=0/0` 口径。`#446` 已剥离 hidden `global_hotkey_app` 系统边框，含 hidden 严格 `--scope newtype` audit PASS（启动态 checked=7、active 态 checked=13，violations=0）；此前唯一零系统边框阻塞清零。`#452` 把 launcher 判定改为只读持久化 `spatialInkEditFocusProxy`，祖先 env 不能绕过缺省/false。`#456` 已将该默认值晋升为 true（显式 `false` 为 opt-out，保留 #452 persisted-only 权威）；首次前台切换 warm-up 的 caveated 失败输出与 `foregroundUnchanged=false` / `ImmGetCandidateListW=0/0` 口径保留。

## 状态词表（全文只用这三个）

- **已真机闭环**：已在物理 Windows 主机 / 真实浏览器或真实设备上跑过闭环，且有可复现命令与实测输出。
- **代码就绪待 S3 复测**：代码、单测 / 契约 / fixture 已落盘；真机或 live 证据还缺，需 S3 拿到 Cargo 槽位后按命令复测并归档报告。
- **受限于硬件或权重**：主要缺口是目标硬件、外部 DLL、ONNX 权重或宿主接线（不是纯 TS 可补齐的）。

> 截至 `8805e60` 的已真机闭环仅是限定子链：**web-mv3 / circle-to-ask / observe / adaptive localDo / perfect-freehand / adaptive typesetting + OKLCH / cross-PR gate 27 checks / dynamic reflow / circle-ask lifecycle / real Edge loopback WS live E2E / settings-live 与 settings-ui E2E / MV3 continuity soak**（Win11 本机 headless Edge 159；`#404`/`#409`/`#413`/`#414`/`#415`/`#427`/`#429`/`#430`/`#431`/`#437`/`#441`/`#447`/`#464`/`#449`/`#450`/`#455`）、**EDIT focus-proxy（#456 默认开启；显式 false opt-out）4 轮/TTL/原前台销毁回退 + hidden 零边框审计 PASS**（`#428`/`#434`/`#435`/`#446`/`#456`）、**单底线零系统边框 l1-host**（`#417`/`#423`）、**zero-occlusion placement / instant stale cleanup**（`#422`/`#424`）、**local-first 60Hz benchmark gate**（`#421`/`#425`）、**PDFium live closure 79/79**（`#407`）与 **DComp 唤醒波纹 smoke**（`#398`/`#400`；肉眼验收仍待）。**没有任何 Scenario A–G 整场景已真机闭环**；零系统边框阻塞已清零，DWrite host mount live run 已由 `#458` PASS，并已由 `#463` 用显式 `--mode live` 复验（VS2022 Build Tools/CMake；15/15 checks；violations=0；14 unittests PASS）；`#459` host border/style sampler 与 `#462` connector primitive 的 Edge 159 E2E 通过；`#464` 将 cross-PR gate 扩至 **27 checks**（新增 `#459` sampler 与 `#462` connector primitive 的 export contract + real Edge 159 E2E）；`#461` 补齐默认开启→`/settings` 关闭→reload→重开 E2E。剩余阻塞：EyeTrax/ASR/LaMa 权重、DComp awakening wave 肉眼验收。`#454` 两次全量并发测试 1257 pass / 0 fail。

## 总览

> **口径（8805e60）**：在 `8805e60` 上没有任何 Scenario A–G 整场景已真机闭环；下表场景状态以整场景为准，子链/门禁实测另列。详见 [gap audit](acceptance/374-ca3de3e7-readme-paragraph1-scenario-gap-audit.md)。

| 场景 | 今晚状态 |
|---|---|
| A 读 PDF 论文（空白处透明图示 + 跟随） | **代码就绪待 S3 复测** |
| B 日文游戏（对白原地替换为中文） | **受限于硬件或权重** |
| C 全局语言 Policy | **代码就绪待 S3 复测** |
| D 桌面空白处开口（对操作系统说话） | **代码就绪待 S3 复测**（`#456` 默认 TSF focus-proxy 已开启，显式 false opt-out；60s 微软拼音、3 轮、TTL、销毁回退、严格零边框检查 PASS；语音/眼动受限） |
| E 连续性与跨页面 + 隐形历史召回 | **代码就绪待 S3 复测** |
| F BYOK 启动与干净卸载 | **代码就绪待 S3 复测** |
| G 壁纸局部重绘 | **受限于硬件或权重** |
| 本地圈选 `circle-hit-test` + `paint localDo`（PR #403 / #409；#413/#415 扩展） | **已真机闭环**（Win11 headless Edge 159 E2E） |
| `web-mv3` / circle localDo / perfect-freehand / live typesetting（PR #404/#409/#413/#415） | **已真机闭环**（Win11 headless Edge 159 E2E） |
| DComp 唤醒波纹 `layer1.overlay.awakening`（PR #398/#400） | **已真机闭环**（smoke；4–6 环主观视觉签收仍待） |
| PDFium live closure（PR #402 / #407） | **已真机闭环**（79/79，0 failed） |
| perfect-freehand 空间墨迹轮廓（PR #413） | **已真机闭环**（Edge 159 circle E2E） |
| adaptive typesetting + OKLCH live overlay（PR #410/#415） | **已真机闭环**（Edge 159 light/dark E2E） |
| DWrite host mount harness + zero-border audit（PR #416 → #458 → #463） | **已真机闭环**（VS2022 Build Tools/CMake 3.31；`#463` 显式 `--mode live`：pass=true、durationMs=39216、15/15 harness checks、zero-border violations=0、14 unittest PASS；`#458` 修 CMake/MSVC/MinHook lifetime/boolalpha-locale） |
| Spatial Ink IME / TSF（PR #412 → #428 → **#456 默认开启**） | **已真机闭环**（默认开启 60s 微软拼音 PASS；`foregroundContractOk=true`；hidden 零边框 checked=7/13 violations=0 PASS；显式 false opt-out；saved material 保留） |
| circle-to-ask + observe / adaptive localDo（PR #414） | **已真机闭环**（Win11 headless Edge 159 子链 E2E） |
| 单底线零窗口边框 UX（PR #417 / #423） | **已真机闭环**（l1-host Edge 159 zero-chrome E2E） |
| zero-occlusion placement / instant stale cleanup（PR #422 / #424） | **已真机闭环**（Edge 159 E2E：overlap 0 / scroll 0.30ms） |
| local-first feedback 60Hz gate（PR #421 / #425） | **已真机闭环**（Edge 159 benchmark gate PASS，p95 ≤16.7ms） |
| cross-PR Web MV3 integration gate（PR #427/#431/#437/#447 → #464） | **已真机闭环**（Edge 159 **27 checks**；新增 #459 host border/background sampler 与 #462 connector primitive 的 export contract + real Edge 159 E2E；此前 21 checks） |
| circle-to-ask overlay lifecycle（PR #430） | **已真机闭环**（Edge 159：zero-occlusion + same-turn stale cleanup） |
| strict loopback WebSocket production listener（PR #433/#441） | **已真机闭环**（`#441` 真实 Edge 159 unpacked MV3 ↔ 生产 bridge `hello → snapshot → applyText → DOM → commandResult → delta → 端口释放` PASS） |
| EDIT focus-proxy hardening / ce1250f live acceptance（PR #434/#435/#446/#456） | **已真机闭环（#456 默认开启）**（4 轮/TTL/销毁回退 PASS；hidden 零边框清零；显式 false 回退 PASS） |
| non-Cargo release preflight + interception.dll notice（PR #436） | **代码就绪待 S3 复测**（非 Cargo 体检/声明已落地） |
| /settings 持久化 bridgeUrl + focus-proxy 默认值（PR #438/#456） | **已真机闭环**（settings 契约/校验测试；`DEFAULT_NEWTYPE_SETTINGS.spatialInkEditFocusProxy=true`；显式 false opt-out） |
| `spatialInkEditFocusProxy` → `start-newtype.ps1` 启动 env（PR #444/#452） | **代码就绪待 S3 复测**（#452 修 fail-closed：只认 persisted true，祖先 env 不能绕过；false 清理 / true 注入两个 =1；launcher 单测通过） |
| `webMv3BridgeUrl` 热生效 + loopback stats（PR #445/#449/#450） | **已真机闭环**（#449 settings-live 全链路 PASS；#450 真实 Edge `/settings` UI 控件 E2E PASS：非法 URL fail-closed、实时 stats、checkbox reload 回显） |
| 59–60 密集障碍物动态重排（PR #443/#447） | **已真机闭环**（#447 将其纳入 cross-PR Edge gate：21 checks PASS；candidates 498、p50 3.488ms / p95 5.949ms / max 7.571ms） |
| hidden `global_hotkey_app` 零边框修复（PR #446） | **已真机闭环**（含 hidden `--scope newtype` 启动 checked=7 / active checked=13，violations=0；热键/IME/3轮/TTL PASS） |
| `web-mv3:settings-live-e2e` 全链路（PR #449） | **已真机闭环**（真实 Edge 159 + startLayer1McpRuntime + /api/settings + MV3 连接 + applyText/delta + 端口释放 PASS） |
| `/settings` UI 控件 E2E（PR #450） | **已真机闭环**（真实 Edge 159：非法 URL 内联报错/fail-closed、热生效、activeConnections=1/snapshotCount=1、checkbox reload 回显、零 dialog/iframe） |
| launcher focus-proxy fail-closed 加固（PR #452） | **代码就绪待 S3 复测**（persisted-only 权威；Set/Restore env helper；Python hidden-fixture CLI 退出码 12/12 OK） |
| 全量并发测试 flake 稳定（PR #454） | **代码就绪待 S3 复测**（SQLite finally + EBUSY retry/backoff + threadCpuUsage 阈值；两次全量 `1257 pass / 0 fail`） |
| MV3 cross-page continuity soak（PR #455） | **已真机闭环**（修复 bfcache `pageshow` 漏发全量快照；Edge 159 10 轮 / 50 transitions + applyText + stale target 拒绝 PASS） |
| 默认 TSF EDIT focus-proxy 晋升（PR #456） | **已真机闭环**（默认 true，显式 false opt-out；60s 微软拼音/3 轮/零边框/TTL/前窗销毁回退/默认栈 validator PASS；含 warm-up caveat） |
| DWrite VS2022 host mount 构建/生命周期修复（PR #458 → #463） | **已真机闭环**（真实 C++/Win32 DirectWrite host mount PASS；15/15 checks、zero-border violations=0、13→14 unittest；#463 --mode live 复验 PASS；CMake path/MSVC C23/MinHook ppOriginal/boolalpha-locale 修复） |
| host border / background style sampler（PR #459） | **已真机闭环**（Edge 159 E2E：border geometry/radii/colors、alpha/gradient fallback、text baseline；7 unit tests） |
| settings opt-out → reload → re-enable E2E（PR #461） | **已真机闭环**（Edge 159 /settings UI：default true→false persisted→reload false→env1 probe0→UI true reload；另复跑 continuity/settings live 与 Scenario F 25/25） |
| 声明式连接线标注原语（PR #462） | **已真机闭环**（Edge 159 五 case：straight/elbow/bezier、markers、zero-chrome；11 unit、相关 31/31、test:only 1268；focus/selection 保持） |
| Scenario A–G 诚实缺口审计更新（PR #460） | **代码就绪待 S3 复测**（仅 gap-audit 文档更新到 8d50843；仍无整场景闭环声明） |
| dynamic zero-occlusion reflow（PR #429；#431/#447 gate） | **已真机闭环**（Edge 159 resize 1.1ms / mutation 10.8ms，零重叠；21-check gate 覆盖） |
| 四原语 / MV3 build contract gate（PR #419） | **代码就绪待 S3 复测**（Node contract gate，非真机） |

---

## 0. 今晚的统一入口（按顺序，S3 持 Cargo 槽位；S1 不执行）

纯 Node / TS 门禁（不占 Cargo）：

```powershell
npm run build
npm run test:only                 # Node 22: tsc 构建 + node --test
npm run web-mv3:build
npm run web-mv3:e2e               # Win11 本机 headless Edge 159
npm run web-mv3:circle-e2e        # Edge 159 real circle → localDo / perfect-freehand / adaptive typeset E2E
node native/win-layer1/scripts/test-l1-host-zero-chrome-underline.mjs   # #417/#423 Edge 159 zero-chrome underline E2E
node runtime/scripts/web-mv3-local-first-feedback-benchmark.mjs  # #421/#425 Edge 159 local-first latency gate
node runtime/scripts/web-mv3-cross-pr-integration-gate.mjs  # #427/#431/#437 cross-PR Web MV3 smoke gate (17/17)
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

C++ DWrite host mount 不在 Cargo 槽内，但需要 Windows x64 + CMake / VS 2022 Developer Prompt + pinned MinHook-Detours（#458 已在 VS2022 Build Tools/CMake 3.31 下执行 PASS）：

```powershell
py -3 scripts/dwrite_select_host_mount_validation.py
```

该 live sequence 已由 `#458` 执行并 **PASS**：`pass=true`、`durationMs=10095`、15/15 harness checks、zero-border `checked=1 violations=0`、关闭后 `remainingSameClass=0`；13 unittest PASS。此前 `#416` 的 dry-run/11 unittest/语法检查是历史阶段记录。 `#463` 显式 `--mode live` 复验 PASS：15/15、14 unittest。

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

**状态：代码就绪待 S3 复测**（`#456` 已将 TSF EDIT focus-proxy 默认设为 true；显式 `false` opt-out；60s 微软拼音、3 轮 commit/Esc/commit、TTL、原前窗销毁回退、严格零边框 checked=7/13 violations=0 全 PASS；语音 / 眼动分支受权重或硬件限制）

- 一键验收：
  ```powershell
  py -3 native/win-layer1/scripts/validate-spatial-ink-ime.py --self-test
  py -3 native/win-layer1/scripts/validate-spatial-ink-ime.py --duration 60 --ime 微软拼音
  ```
  第二条是人工 60 秒：在不可编辑前台窗口用微软拼音组合并提交；需要真实交互桌面。
- 预期指标：`--self-test` pass；60 秒实机出现微软拼音候选 / Commit 路径且无姿态错误；`run-acceptance.py` 的 zero-app-presence / adaptive paint pass。
- 缺口 / 外部条件：`#428` 的 opt-in `NEWTYPE_TSF_FOCUS_PROXY=1` + `NEWTYPE_TSF_FOCUS_PROXY_BARE=1` EDIT focus-proxy 已在真机 60s 微软拼音验收 PASS（`candidateSeen=true`、`commitSeen=true` 提交 `你好`、`foregroundContractOk=true` 恢复原前台、单 1px bottom hairline）。诚实口径：`foregroundUnchanged=false`（临时借用后恢复）、`ImmGetCandidateListW=0/0`（候选 UI system-owned，以非空 GCS_COMPSTR 作候选证据）。当时默认 TSF 路径未切换；`#434`/`#435` 已通过 4 轮连续微软拼音、TTL 与前窗销毁回退，`#446` 已剥离 hidden `global_hotkey_app` 系统边框，含 hidden 的严格 `--scope newtype` 审计 PASS（启动 checked=7 / active checked=13，均 violations=0）。`#456` 已将默认晋升为 true（显式 false opt-out，保留 #452 persisted-only 权威）；首次前台切换 warm-up 的 caveated 失败输出留档，稳定后默认栈 60s validator PASS。旧 `#412` fail-open 与 `#418` focus-proxy 负结果只作历史背景，`micro_input_bar` 仍是 fallback。真实语音需 ASR 模型/DLL 与麦克风，EyeTrax 需摄像头/`eyetrax`/校准，受限硬件/权重。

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

### DWrite host mount harness + zero-border HWND audit（PR #416 → #458）— **已真机闭环（VS2022 host mount PASS）**

```powershell
# x64 VS 2022 Developer Prompt；CMake + minhook-detours v1.0.7 在外部目录；不调用 Cargo
py -3 scripts/dwrite_select_host_mount_validation.py
```

已落地并由 `#458` 验证：`dwrite_select_host_mount_validation.py`、C++20 `dwrite_select_host/dwrite_selective_host_harness.cpp`、`hwnd_zero_system_border_audit.py`。VS2022 Build Tools + CMake 3.31 真实 host mount **PASS**：`pass=true`、`durationMs=10095`、15/15 checks、zero-border `checked=1 violations=0`、close 后无同类 HWND 残留；同时修复 CMake 反斜杠路径、MSVC C23 `/std:clatest`、MinHook `ppOriginal` stable `HookRecord` 生命周期、`boolalpha`/大小写不敏感 locale 契约；13 unittest PASS。 `#463` 已新增 `--mode live|dry-run` 并显式 `--mode live` 复验 PASS（15/15、14 unittest）。

### Spatial Ink IME / TSF（#412/#418 → #428/#434/#435/#446 → #456）— **默认开启；4 轮/TTL/销毁回退与 hidden 零边框审计 PASS；显式 false opt-out**

`#412` 移除非法 `ITfKeystrokeMgr::AdviseKeyEventSink` 应用 client_id 调用，并只在 `TestKeyDown/TestKeyUp` 返回 eaten 或 composition 证据时确认 `keyConsumed`；`micro_input_bar` 保持 fail-open。`#418` 归档早前 Control A 与可运行 Treatment B3/B5/B6/B7 的负结果（`eaten=false`、无 candidate/commit）。**`#428` 加入 opt-in 零边框透明 Win32 EDIT focus-proxy 路径并真机 60s 微软拼音 PASS**：`NEWTYPE_TSF_FOCUS_PROXY=1` + `NEWTYPE_TSF_FOCUS_PROXY_BARE=1`；`candidateSeen=true`、`commitSeen=true` 提交 `你好`、`foregroundContractOk=true` 恢复原前台、`cursorUnchanged=true`、`escNoResidual/ttlNoResidual=true`、单 1px bottom hairline。诚实口径：`foregroundUnchanged=false`（临时借用后恢复）、`ImmGetCandidateListW=0/0`（候选 UI system-owned；以非空 GCS_COMPSTR composition 为 candidate 证据）。当时默认未切换。`#434`/`#435` 已通过 4 轮连续微软拼音、TTL 与前窗销毁回退；随后 `#446` 清零 hidden `global_hotkey_app` 边框并让严格审计 PASS，`#456` 将默认值晋升为 true（显式 false opt-out）。

### 最新增量子链与门禁（959393e：PR #414 / #417–#425）

- **`#414` circle-to-ask + observe / adaptive localDo + gap audit**：`runWebMv3CircleToAsk` 串真实 DOM snapshot → circle hit → selection cue → `runtime.observe` intent/focus → localDo question；`adaptive-local-do.ts` 对 replacement 做自适应排版 + OKLab/OKLCH（18→15.5625px、lineHeight 1.45、plate alpha 0.252）；Edge 159 E2E 证明 focus/focusResolved、in-place replace、same text node/selection 保持。Scenario A–G 差距审计见 [gap audit](acceptance/374-ca3de3e7-readme-paragraph1-scenario-gap-audit.md)。
- **`#417` — 单底线零系统边框 Spatial Ink UX**：`test-l1-host-zero-chrome-underline.mjs` 用 Edge 159 跑真实 `host.js/host.css`：top/right/left border 0、仅 1px bottom hairline solid、无 box-shadow/背景/radius/outline/caret；pending block 隐藏 underline；feedback input 也只有底部 hairline；typing/composition 期间 focused page input 的 focus + selection 保持。
- **`#418` — TSF focus-proxy 负结果 / DWrite 宿主挂载阻塞归档**：[TSF control experiment](acceptance/374-tsf-focus-proxy-control-experiment.md) 的 Control A 与可运行 Treatment B3/B5/B6/B7 都 `eaten=false`、无 candidate/commit（B7 `focus_doc != own_doc`；B1 panic、B2 fake commit、B4 compile fail 亦已归档）；[DWrite host mount record](acceptance/374-dwrite-host-mount-ef69297.md) 显示缺 VS 2022 Build Tools/MSVC、CMake，GCC16 兼容 shim 也未能构建，live mount 未 PASS。
- **`#419` — 四原语 + MV3 build 契约门禁**：`readme-p1-mcp-contract.test.ts` 断言 MCP 仅 `observe/paint/act/recall` 四个原语、typeset/OKLCH 不变量、已构建 MV3 manifest 与所有引用文件存在、zero-system-border Python audit 可导入。
- **`#421` — local-first feedback 基准/门禁**：real Edge 159 event→next-animation-frame 基准覆盖 `strokeStart`、`circleHitHighlight`、`idiomorphInPlace`、`scrollClear`；p50/p95/max 与 ≥8 samples/action、默认 30 samples + 3 warmup；满预算时初版 gate PASS。
- **`#422` — zero-occlusion 智能避让**：`occlusion-placement.ts` 按 preferred edge 顺序、viewport clamp 与 fallback 选出零覆盖 rect；`ZERO_OCCLUSION_CHROME` 要求零 border、透明背景、无 shadow/radius、仅 1px underline。Edge 159 E2E：260×30 commentary 对 5 个 visible obstacle 的 overlapArea 0，computed chrome 通过。
- **`#423` — l1-host 零窗口边框残留封口**：typing/composing 时抑制 persistent transient chrome；table contenteditable/search/style inputs 改为单一 bottom hairline（无 box-shadow/focus outline）；zero-chrome E2E 与 `validate-l1-host.py` 同步扩展。
- **`#424` — 瞬时 stale-overlay cleanup**：`stale-cleanup.ts` 对 capture scroll、blur、visibilitychange、resize、popstate/hashchange/pagehide/navigation、URL context switch 同步清掉标记 overlay；Edge 159 E2E：scroll 0.30ms、popstate 0.10ms、blur 0.20ms、visibility 0.10ms、resize 0.30ms，final residual nodes 0。
- **`#425` — 60Hz 单帧预算门禁对齐**：`LOCAL_FIRST_FEEDBACK_ONE_FRAME_BUDGET_MS = 16.7`（非 16.0）；`strokeStart`/`idiomorphInPlace` p95 ≤16.7ms，`circleHitHighlight`/`scrollClear` p95 ≤50ms，max 50ms。最终 Edge 159 实测 p95：`strokeStart` 15.455 / `circleHitHighlight` 16.465 / `idiomorphInPlace` 15.810 / `scrollClear` 1.000ms，overall gate PASS；JSON provenance 改为实际 measured base/head。

### b95ccf8 最新增量（PR #428 `2ba3705` / #427 `6b3a8da` / #429 `b95ccf8`）

- **`#428` — opt-in 零边框透明 Win32 EDIT focus-proxy**：`NEWTYPE_TSF_FOCUS_PROXY=1` + `NEWTYPE_TSF_FOCUS_PROXY_BARE=1` 的 opt-in 路径在真机 60s 微软拼音验收 PASS（61.37s；[实测报告](acceptance/374-edit-focus-proxy-9a28bfe.md)）：`candidateSeen=true`、`commitSeen=true`（提交 `你好`）、`foregroundContractOk=true`（恢复原前台）、`foregroundRestored=true`、`cursorUnchanged=true`、`escNoResidual=true`、`ttlNoResidual=true`、单 1px bottom hairline。诚实口径：`foregroundUnchanged=false` 是临时借用后恢复的预期输出（合同改用 `foregroundContractOk`），`ImmGetCandidateListW=0/0` 是因为微软拼音候选 UI 为 system-owned，candidateSeen 以非空 `GCS_COMPSTR` composition（2→12 bytes）为证据。当时默认 TSF 路径未切换；`#456` 已晋升默认开启（显式 false opt-out）。
- **`#427` — 跨 PR Web MV3 集成与性能冒烟门禁**：独立 `runtime/scripts/web-mv3-cross-pr-integration-gate.mjs` 在 Edge 159 验证 circle-to-ask、zero-occlusion、stale-cleanup、60Hz 16.7ms frame budget 与四原语 MCP registry；**14/14 checks PASS**。
- **`#429` — resize / MutationObserver 动态零遮挡重排**：`runtime/src/web-mv3/dynamic-reflow.ts` 把 resize 与 MutationObserver 事件合并到一个 microtask 重排零遮挡 placement；Edge 159 E2E：resize **1.1ms**、mutation **10.8ms**、零 overlap、焦点/选区保持。

### 789ef1a 最新增量（PR `#430`–`#438`）

- **`#430` — circle-to-ask overlay lifecycle**（`4d496b1`）：`circle-to-ask-overlay.ts` 接 zero-occlusion placement 与 stale marker；scroll/blur/visibilitychange/resize/popstate 后同帧 cleanup；Edge E2E 验证 lifecycle visible/clearCount、scroll 后 exists=false、`overlapArea=0` 与 3→0 / 4→0 的 stale 数。
- **`#431` — cross-PR gate 纳入 dynamic reflow**（`9948044`）：`web-mv3-cross-pr-integration-gate.mjs` 新增 resize + MutationObserver 动态重排与 `rf-focus` selection 2–5 断言；与 #437 的 17/17 门禁合并。
- **`#433` — 严格 loopback WebSocket 生产监听**（`1d1afaa`）：`runtime/src/web-mv3/loopback-ws-bridge.ts` 由 web-mv3 index 导出；OSS `ws` 8.23.4（MIT）、严格 `127.0.0.0/8` / `localhost` / `::1` bind、peer/Host/Origin 校验、hello → snapshot/delta ingest → applyText/commandResult 往返。
- **`#434` — EDIT focus-proxy 多轮会话/原前台销毁加固**（`5d35284`）：`note_ink_session_start()` 清旧 `completed` guard；commit/Esc 后显式 `tsf_focus_lost()`；`IsWindow` 检查 previous HWND，销毁时不再 stale `SetForegroundWindow`，直接关闭代理并 `routingActive=false`。
- **`#435` — ce1250f 真机验收归档**（`7ee7379`，[实测报告](acceptance/374-ce1250f-edit-focus-proxy-live.md)）：opt-in 60s 微软拼音 PASS；4 轮（commit→cancel via Esc→TTL→commit）落位，`TTL_EXPIRED=True`、proxy 销毁并恢复原前台、原前台窗口销毁回退 PASS。诚实口径：**严格 `py -3 scripts/hwnd_zero_system_border_audit.py --scope newtype` FAIL（checked=13, violations=1）**，唯一违规是既有隐藏 `global_hotkey_app`（visible=false，WS_BORDER/DLGFRAME/CAPTION/WINDOWEDGE）；proxy Static window 与其他可见窗口 0 violation；`--no-include-hidden` PASS（checked=3）。**此阻塞已由 #446 清零**：含 hidden 的严格 `--scope newtype` audit checked=13 violations=0 PASS。当时默认 TSF 路径未切换；`#456` 后已晋升默认。
- **`#436` — 非 Cargo 发布前体检/声明审计**（`bd8c6f2`）：[preflight](acceptance/323-ce1250f-release-preflight.md) 记录 build、validate-l1-host、IME self-test、docs/README 6/6、DWrite 11 unittest 等非 Cargo 检查 PASS；并在 `THIRD_PARTY_NOTICES` 补 `interception.dll`（LGPL/商业双许可、非 vendored、显式 opt-in 动态加载）行及 docs-notices 断言。
- **`#437` — cross-PR Edge 159 门禁 17/17**（`8bc0ae6`，[实测报告](acceptance/374-ce1250f-visual-fusion-e2e.md)）：对齐 #430 lifecycle 字段（mounted/marker/step/target/placementOk/afterScroll）、`beforeCount=4` 与四个 lifecycle event；新增 multi-block-overlay-contrast（light/dark localDo + l1-host inline_mask_text，ΔE≥0.5、ΔL≥0.25、WCAG≥4.5、无 overflow/textInside）；17/17 PASS，0.4ms scroll clear，1.1ms resize / 12.8ms mutation reflow。
- **`#438` — /settings 持久化**（`789ef1a`）：`/settings` 持久化 `webMv3BridgeUrl`（严格 loopback `ws://` 校验，非法 400 fail-closed）与 `spatialInkEditFocusProxy` opt-in 状态；当时默认未切；`#456` 后默认改为 true，显式 false 为 opt-out。

### d453a05 最新增量（PR `#441`–`#446`）

- **`#441` — 真实 Edge 159 loopback WS live E2E**（`3537105`）：`runtime/scripts/web-mv3-loopback-ws-e2e.mjs` 用真实 unpacked MV3 service worker 连生产 `createWebMv3LoopbackBridge`，`hello → snapshot → applyText → DOM → commandResult → delta → 端口释放` 全 PASS；新增 `web-mv3:loopback-ws-e2e`。已替代并关闭 `#439`。
- **`#443` — 59–60 密集障碍物动态重排基准/优化**（`8100d1a`）：候选数 `15,606 → 498`；planner p50 `189.180 → 3.488ms`、p95 `217.226 → 5.949ms`、max `270.270 → 7.571ms`；两次 20-event 突发各合并为 1 次重排且 `withinFrame=true`；零 overlap、无 viewport overflow。
- **`#444` — `spatialInkEditFocusProxy` 接入启动 env**（`c48a5d2`）：`start-newtype.ps1` 在 daemon `Start-Process` 周围临时设置并恢复：false 清理两个继承旧 env（fail-closed），true 注入 `NEWTYPE_TSF_FOCUS_PROXY=1` 与 `NEWTYPE_TSF_FOCUS_PROXY_BARE=1`。`#452` 后续收紧为只读 `snapshot.persisted.spatialInkEditFocusProxy === true`：祖先 env 不能绕过缺省/false。
- **`#445` — `webMv3BridgeUrl` 热生效 + loopback 运行态统计**（`8004e9c`）：`setWebMv3BridgeUrl` 热启停/重启；空停止、非法拒绝、占用端口给出 lastError 并诚实保留 restartRequired；`/api/settings`、`/api/status`、`/settings` 显示 listening/url/activeConnections/snapshotCount/deltaCount/lastError。已替代并关闭 `#442`。
- **`#446` — hidden `global_hotkey_app` 零边框修复**（`7262cdb`，[实测报告](acceptance/374-789ef1a-hotkey-zero-border.md)）：清 `WS_BORDER|WS_DLGFRAME|WS_CAPTION` 与 `WS_EX_WINDOWEDGE` + `SetWindowPos(SWP_FRAMECHANGED)`；含 hidden 的 `hwnd_zero_system_border_audit.py --scope newtype` **启动态 checked=7 violations=0、focus-proxy active 态 checked=13 violations=0，PASS**。`Ctrl+Alt+Space` 热键、60s 微软拼音 IME、3 轮连续会话与 TTL 全 PASS。**此前唯一零系统边框阻塞已清零；当时默认 TSF 未切换（#456 后晋升默认）。**

### d0f6668 最新增量（PR `#447`/`#449`/`#450`/`#452`）

- **`#447` — cross-PR Edge gate 21 checks**（`80c4a3e`，[验收记录](acceptance/374-d453a05-cross-pr-gate.md)）：新增 loopback-bridge-export-contract、loopback-bridge-non-loopback-reject、dense-reflow-stress-process、dense-reflow-stress-evidence；纳入 #443 的 59→60 密集障碍物 planner p50/p95/max ≤16.7ms、candidates≤498、两轮 20-event 各合并 1 次 reflow 且 withinFrame/zero overlap；全门禁 **21 checks / 0 failures**。
- **`#449` — `web-mv3:settings-live-e2e` 真实 Edge 159 全链路**（`fbe02be`）：`startLayer1McpRuntime` + 临时 settings；`/api/settings` 启用/清空 → 真实 unpacked MV3 扩展 `hello`/snapshot → 运行态统计校验 → `applyText` DOM 更新与 `delta` → 端口/浏览器/temp 清理。
- **`#450` — `web-mv3:settings-ui-e2e` 真实 Edge 159 `/settings` UI**（`460ef29`，[验收记录](acceptance/342-settings-ui-controls-e2e.md)）：非法 `ws://0.0.0.0:9999` 内联报错并回退/fail-closed；合法 loopback URL 热生效后 MV3 实时 `activeConnections=1` / `snapshotCount=1`；`spatialInkEditFocusProxy` checkbox false→true 持久化且 reload 回显；零 dialog/iframe。
- **`#452` — launcher focus-proxy fail-closed 加固**（`d0f6668`，[验收记录](acceptance/323-fbe02be-launcher-preflight.md)）：`readSpatialInkEditFocusProxySetting()` 只读 `snapshot.persisted.spatialInkEditFocusProxy === true`，祖先 `NEWTYPE_TSF_FOCUS_PROXY*` 不能绕过缺省/false；抽取 `Set/Restore-NewtypeLayer1FocusProxyLaunchEnv`；真实 hidden-fixture CLI 退出码测试使 Python 审计 **12/12 OK**。

### a206582 最新增量（PR `#454`/`#455`/`#456`）

- **`#454` — 两处全量并发测试 flake 修复**（`7373417`）：`audit147-ledger.test.ts` 用 finally 关闭 SQLite + Windows EBUSY retry/backoff，median 阈值使用 `threadCpuUsage` 0.05ms；`uia-diff-context.test.ts` `threadCpuUsage` 5ms 中位阈值；连续两次 `npm --prefix runtime test` **1257 pass / 0 fail**。
- **`#455` — MV3 cross-page continuity soak**（`3a64d46`，[验收记录](acceptance/374-d0f6668-web-mv3-continuity-soak.md)）：修复 `extensions/web-mv3/content.js` bfcache `pageshow`（`event.persisted===true`）时未发全量快照的真实 bug；新增 `runtime/scripts/web-mv3-continuity-soak-e2e.mjs`：Edge 159 真实 10 轮 / 50 次跨页/后退/前进/重载 soak、`applyText` DOM 更新与 stale target 拒绝全 PASS。
- **`#456` — 默认 TSF EDIT focus-proxy 晋升为默认开启**（`a206582`，[验收记录](acceptance/374-d0f6668-tsf-default-promotion.md)）：`DEFAULT_NEWTYPE_SETTINGS.spatialInkEditFocusProxy = true`，显式 persisted `false` 为 opt-out，保留 #452 persisted-only 权威；默认栈 60s 微软拼音、3 轮 commit/Esc/commit、hidden 零边框 checked=7/13 violations=0、TTL、原前窗销毁回退、opt-out 回退 PASS。诚实口径：首次前台切换 warm-up 失败输出留档；`foregroundUnchanged=false` 与 `ImmGetCandidateListW=0/0` 保留。

### 68d9dcc 增量（PR `#458`–`#462`）

- **`#458` — VS2022 DWrite host mount 构建/生命周期修复**（`91cea95`，[验收记录](acceptance/374-d0f6668-dwrite-vs2022-host-mount.md)）：CMake 3.31 用 `minhook.as_posix()`、MSVC C 源 `/std:clatest`、MinHook `ppOriginal` 放入稳定 `HookRecord`、输出 `boolalpha` 与 locale 大小写不敏感；真实 C++/Win32 DirectWrite host mount `pass=true`、`durationMs=10095`、15/15 checks、零边框 violations=0、13 unittest PASS。
- **`#459` — host border / background style sampler**（`1521b7e`，[验收记录](acceptance/374-a206582-host-border-style-sampler.md)）：`runtime/src/host-border-style-sampler.ts` + `runtime/scripts/host-border-style-sampler-e2e.mjs`；采样 border geometry/radii/visible color、effective opaque background、anchor；alpha/gradient/transparent fallback；7 单测 + Edge 159 E2E PASS。
- **`#460` — Scenario A–G 诚实缺口审计更新到 `8d50843`**（`b6c7f0a`）：更新 [gap audit](acceptance/374-ca3de3e7-readme-paragraph1-scenario-gap-audit.md) 当前状态段并取代 `ca3de3e7` 快照；仍不宣称任何整场景闭环。
- **`#461` — 默认开启/关闭/重开 E2E**（`f1c480e`，[验收记录](acceptance/374-8d50843-real-e2e-regression.md)）：真实 Edge 159 `/settings` UI：缺省 default true→显式 false persisted→reload false→继承 env=1 probe `0`→UI 重开 persisted true/reload true（env=0 probe `1`）；continuity soak 10 轮/50 transitions、settings-live 与 settings-ui 复跑 PASS；Scenario F BYOK clean-stop/restart 重试 25/25 pass。
- **`#462` — 声明式连接线标注原语**（`68d9dcc`，[验收记录](acceptance/374-a206582-connector-primitive.md)）：`runtime/src/web-mv3/connector-primitive.ts` 独立 anchor/target/path/stroke/marker/content 维度，straight/elbow/bezier、markers、零 chrome content、OKLab/OKLCH 与 perfect-freehand 复用；11 单测、相关 31/31、test:only 1268 pass；Edge 159 五 case E2E PASS（focus/selection 保留、offenders=0、dialog=0）。

### 8805e60 最新增量（PR `#463`–`#464`）

- **`#463` — DWrite 显式 `--mode live` 复验**（`e93366d`，[验收记录](acceptance/374-68d9dcc-dwrite-live.md)）：CLI 增加 `--mode live|dry-run`（保留 `--dry-run`）并补单测；VS2022 `--mode live` 实跑 `pass=true`、`durationMs=39216`、15/15 checks、zero-border violations=0、cleanup 0 残留、**14 unittest PASS**。原样 `--mode live` 曾 exit2（当时无该参数），修复后复验 PASS。
- **`#464` — cross-PR Edge gate 21→27 checks**（`d7b4d64`）：为 `#459` host border/background sampler 与 `#462` connector primitive 新增 export contract（2）、real Edge 159 E2E process（2）与 E2E evidence（2）共 6 checks；覆盖 border/alpha/gradient 与 straight/elbow/bezier、markers、focus/selection、zero-chrome 断言。



### 空闲 CPU / WS（PR #405）— 已真机实测的剖析结论（不是新闭环）

```powershell
node native/win-layer1/scripts/idle-spin-diagnostic.mjs --duration-seconds 45 --max-cpu-rate 0.30
```

默认门禁：`CPU-s/s <= 0.30`、pipe p95 <=50 ms、observe first <=300 ms。cc1874d 本机 idle CPU 0.095–0.247 CPU-s/s（随桌面状态波动），WS 156–168 MB；**167 MB 是未 trim 的 working set，不是泄漏**：20 s 仅 +0.3 MB，`EmptyWorkingSet` 160.07→29.32 MB 而 PrivateBytes 144.96→145.02 MB 不变。WGC handler 约 5.8%；top 未符号化线程仍需 WPR/WPA。该 PR 只提交 `docs/acceptance/374-round2-idle-cpu-ws-profile.md`，无生产代码改动；不得把 WS 数字写成内存泄漏或已优化。

---

## 3. 今晚结论口径

- **可宣称已真机闭环（仅限定子链）**：Win11 headless Edge 159 的 web-mv3 / circle-to-ask-observe / localDo / perfect-freehand / adaptive typesetting + OKLCH（`#404`/`#409`/`#413`/`#414`/`#415`）、circle-ask lifecycle + stale cleanup（`#430`）、cross-PR gate **27 checks**（`#427`/`#431`/`#437`/`#447`/`#464`）、dynamic reflow（`#429`；`#443` 密集重排 Node benchmark）、**真实 Edge 159 loopback WS live E2E**（`#441`）、**settings-live E2E**（`#449`）、**`/settings` UI E2E**（`#450`）、**MV3 continuity soak**（`#455`）、**DWrite VS2022 host mount**（`#458`/`#463` 显式 `--mode live`；15/15、14 unittest）、**host border/style sampler**（`#459`）、**settings opt-out/re-enable E2E**（`#461`）、**connector primitive**（`#462`）、单底线零边框 l1-host（`#417`/`#423`）、zero-occlusion（`#422`/`#424`）、local-first 60Hz gate（`#421`/`#425`）、PDFium live closure **79/79**（`#407`）、DComp awakening wave smoke（`#400`）、**EDIT focus-proxy（#456 默认开启；显式 false opt-out）60s 微软拼音 + 3 轮/TTL/销毁回退 PASS + hidden 零边框审计 checked=7/13 violations=0 PASS**（`#428`/`#434`/`#435`/`#446`/`#456`），以及 6cde259 已归档的 zero-app-presence 16/16、30s idle 7/7、Interception Freehand 与 Awakening nack 报告。**它们都不是整场景 A–G 闭环。**
- **不得宣称整场景已闭环**：截至 `8805e60`，**没有任何 Scenario A–G 整场景已真机闭环**；`#428`/`#434`/`#435`/`#446`/`#456` 只证明 EDIT focus-proxy 相关子链，默认值已在 #456 晋升但仍有首次暖机 caveat 保留。A / C / D / E / F 的剩余真机验收（含 run-acceptance / 交互桌面）仍待 S3，B / G 受硬件或权重限制。
- **仍未解除的真机阻塞**：EyeTrax 摄像头校准；ASR 模型/DLL 与麦克风；MobileSAM/LaMa ONNX 权重；DComp awakening wave 4–6 环肉眼验收。零系统边框阻塞已由 `#446` 清零；DWrite host mount 阻塞已由 `#458` 解除；默认 TSF 切换不再阻塞（#456 已晋升默认开启，显式 false 可 opt-out）。
- **硬 UX 门禁**：零系统边框，输入 / Spatial Ink 态只允许一条细水平下划线（不得出现第二条线或 system chrome）。
- 四原语不变：`newtype.observe` / `newtype.paint` / `newtype.act` / `newtype.recall`；本清单不引入新 MCP 原语。
