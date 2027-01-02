# README Paragraph-1 与 Scenario A–G 差距审计（ca3de3e7 → 8d50843 现状更新）

- 审计日期：初稿 2027-01-02；8d50843 增量更新 2027-01-03（Asia/Shanghai）
- 审计基线（第 1–7 节原稿）：`origin/main @ ca3de3e7b3a61bb02f77fdf73a994c0a8cc25853`
- **增量更新基线：`origin/main @ 8d508433ae321a8b1751d8f154c51da00ec89391`**（现行状态/阻塞/下一步见 §8）
- 审计对象：[README.md](../../README.md) 第 1 段（L3–L9）、四原语表（L15–L22）、六条工程硬门禁（L24–L31）、实现状态盘点（L35–L56）、Scenario A–G 与新增证据（`docs/v1-acceptance-tonight.md`）
> **Rebase 后记（origin/main @ ef69297）**：本审计原稿生成于 `ca3de3e7`；之后 #413（perfect-freehand `<path>`）与 #415（live-overlay-typeset / boxFit / lineHeight 1..4 / inline_mask_text）并入 main，本分支已 rebase 到 `ef69297`。智能 fixture 的 circle snapshot 从 3 blocks 扩为 5 blocks（原 3 个 + light/dark 2 个 live typeset 目标）；本审计的总体证据分级与 Scenario A–G 结论不变，新增的只是 #415 typeset/contrast 的 live-overlay 子链验证。

> **8d50843 现状提示（优先于旧稿）**：第 0–7 节是 `ca3de3e7` 时点的原稿；其中“当前 main / README 仍写… / TSF IME FAIL / 零边框阻塞”等均为当时陈述，不代表 `8d50843` 现状。`8d50843` 的当前状态、自 ca3de3e7 以来的关键里程碑与下一步清单，见 §8。

- 约束：本审计未运行 `cargo` / `rustc`；未修改 `native/win-layer1/`、`docs/architecture.md` 或 `README.md`。所有结论只以本仓库可查的文件、测试与入档报告为依据。

## 0. 先给结论

1. **README 第 1 段是产品愿景，不是验收报告。** 「通用 OS 层语义中间层」「任意现有应用」「死板像素化作活体界面」这几句目前没有任何可复算的覆盖率、真机数据或 SLA 证据；不得把它们翻译成「已实现」「已验收」「任意应用可用」。
2. **在 `ca3de3e7` 上，Scenario A–G 没有一个是整场景 LIVE 的。** A 有 PDFium 子契约真机通过，但整场景仍缺一次 `run-acceptance.py` 报告；C/E/F 只有模块/契约证据；B/G 受目标游戏、hook 注入与本地权重阻塞；D 的 TSF IME 60s 验收在 `6cde259` 快照里是 FAIL / KNOWN BLOCKER，且 ASR/眼动仍有硬件与权重阻塞。
3. **可以称为实机证据的只有被明确限定的子链**：web-mv3 的 headless Edge 159 fixture E2E（#404，本分支扩为 circle-to-ask → observe → adaptive localDo）、Win11 的 DComp awakening wave smoke（#398/#400）、PDFium `layer1.documentVectors` 79/79（#407），以及 `6cde259` 快照自行记录的 zero-app-presence、30s idle、Interception Freehand、Awakening nack。它们都不是「整场景 A–G 已通过」。
4. **README 的实现状态盘点已落后于当前 main。** README L35 仍写基线 `c8d79f5`；它仍把 PDFium live closure 写成「代码就绪待 S3 复测」，把 `circle-hit-test`/`localDo` 写成「本轮没有实机 E2E 记录／待 S3 复测」，而 `ca3de3e7` 已包含 #406–#412：PDFium 报告已是 `pass: true` / `checks.passed=79, failed=0`（#407），circle hit/localDo 已有 #409 的 headless Edge E2E。README L126/L127/L55 的这两条状态已过期，不能再引用。
5. **本轮新增的 circle-to-ask 闭环也只在一个合成 fixture 上 LIVE。** 它验证了真实 Edge 159 的扩展 DOM snapshot、自由圈命中、真实 `runtime.observe` intent/focus、localDo 与 adaptive replace + Idiomorph 原地更新；不等于任意网站、物理桌面 L1 宿主或真实 LLM 回包链路已经验收。

## 1. README 第 1 段（L3–L9）逐句审计

| README 位置 | 原文主张（压缩） | 现有证据 | 审计结论 |
|---|---|---|---|
| L3 | Newtype 是「通用操作系统级语义中间层与环境式多模态交互底座」，要终结截图/切窗口/贴聊天框 | 只有分散的 TS 模块、Rust host 与少量 fixture/smoke；没有跨应用的可用性、覆盖率或端到端 SLA 实验 | **CLAIM**（愿景，不是 acceptance） |
| L3 | 「不针对任何单一软件做特化补丁」，以四项底层原语重构整块屏幕 | 顶层 MCP 名称确实是 observe/paint/act/recall（现有 `paint-local-do` 测试列出 tools 恰为 4 个）；但仓库实际包含 `scenario_b.rs`、`wallpaper-inpaint-worker.ts`、`win-hook-driver` 等场景专用接线/验收代码，且没有自动化测试证明「无场景特化」 | **CLAIM / 需限定**：四原语对外契约可证；「零场景特化」未证 |
| L3 | 「对外仅向模型暴露 observe/paint/act/recall 四个最小原语」 | 现有 MCP 测试断言 tools/list 为这四个名字；本分支新增的 circle-to-ask 只导出 TS glue，不新增 primitive | **LIVE-CONTRACT**（离线测试）；不是「已有模型通过 MCP 端到端验收」 |
| L3 | 「对内承接凝视、语音、点击、键盘与空间意图等双流信号」 | 本分支 E2E 只用 `AttentionEngine.ingestSelection` 式的 selection cue（`runtime.ingestAttentionSignal`）触发 observe focus；眼动/语音需要摄像头、麦克风、EyeTrax/ASR 权重，当前未测；TSF IME 在 6cde259 快照为 FAIL | **PARTIAL**：selection/click 这一小 slice 有线；凝视/语音/IME 属 **BLOCKED** 或未验证 |
| L5/L7 | 「位于 OS 与任意 Agent 之间」「同一套能力作用于任意应用、任意窗口与任意输入模态」 | 无跨应用、跨窗口、跨模态覆盖率测试；只在 Edge fixture、少量 native smoke 与设备相关模块上见过数据 | **CLAIM**（不得写成已实现） |
| L9 | 文档/图解/表格/测验/翻译/游戏等只是 testbeds，不是产品边界 | 是设计/政策声明；仓库同时存在 scenario-specific modules，且 Scenario B/G 受权重/宿主阻塞 | **CLAIM / 未验证**；不得用它宣称「任意应用均已覆盖」 |

**一句话的粗暴版：** 第 1 段描述的是团队要去的方向，不是 `ca3de3e7` 这一天可供用户验收的能力清单。

## 2. 四原语与六条工程硬门禁（README L15–L31）

### 2.1 四原语

| 原语（README L19–L22） | 代码/测试证据 | 现状 |
|---|---|---|
| `newtype.observe`：统一注意力快照、指针/眼动、ROI、UIA/OCR、语音/打字/墨迹、EVS、增量 `sinceRev` | 本分支真实 E2E 调用了 `NewtypeRuntime.observe`：`viewMode=full` + `intent` + 3 个真实 web-mv3 candidates；返回 `focus.resolvedCandidate=w2`、`spatialObjects=3`、`intent` 为真 → 说明 selection→focus 与显式 candidates 的 observe glue 能跑 | **PARTIAL LIVE**：该子链在 headless Edge fixture 实测；眼动/语音/OCR/ROI 等完整字段没有在同一条 live 证据里 |
| `newtype.paint`：流式 begin/delta/ready、无焦点覆盖层、裁剪 | PaintOp/localDo/OverlaySurfaceManager 已有单测；本分支在真实页面用 `localDo` + Idiomorph 实测覆盖层原地更新；DComp awakening 有物理 smoke | **PARTIAL LIVE**：DOM 覆盖层与 awakening 子链有 live；原生 L1 的完整 paint 裁剪/WebView2 宿主未在本轮复验 |
| `newtype.act`：可逆 OS 动作、权限、input.nack、回滚 | executor/claims/input_preemption 等有契约测试；本轮没有新真机 zero-steal 报告 | **MODULE ONLY**（另：`6cde259` 的 zero-app-presence 16/16 只覆盖窗口/foreground 门，不等于 act 全链） |
| `newtype.recall`：SQLite WAL/FTS5、Spatial LayerFS、prefetch | 模块与单测；README 的 compact recall/FTS5 是历史契约；本轮未跑新的 live 记录 | **MODULE ONLY** |

### 2.2 六条工程硬门禁

| README L26–L31 主张 | 审计 |
|---|---|
| 1. 「原生融合、零抢占…不偷焦点，物理输入发生时优先让位」 | **PARTIAL LIVE**：`6cde259` 快照的 `validate-zero-app-presence.py` 16/16、`foreground.before=after` 通过（但未在 `ca3de3e7` 上重跑）。本分支 headless E2E 的「焦点保持」只是页面 input 的 `activeElement` 与 selection 2..5，不是 OS foreground 门。 |
| 2. 「Model-Bound Only 零额外延迟…非必要序列化…压缩」 | **PARTIAL**：本分支实测 `hitTestMs=4.363ms`、`observeMs=13.403ms`、`glueTotalMs=19.465ms`（fixture，非 microbench）；真实模型回包与 10s E2E 未测。 |
| 3. 「无边框视觉融合…DComp/D2D/WebView2 透明合成」 | **PARTIAL LIVE**：DComp awakening wave `smoke_awakening_wave.py` 有 `SMOKE OK`（5 rings/dissolve/no focus steal），4–6 环主观观感未人工确认；没有整屏 WebView2 合成的全场景验收。 |
| 4. 「全栈开源优先（#63）…完整第三方清单」 | **DOC/CONTRACT**：`THIRD_PARTY_NOTICES.md` 含 idiomorph 0.9.0/perfect-freehand/KaTeX 等条目；这不是 functional acceptance。 |
| 5. 「零场景特化 Hack；四原语是唯一出口」 | **CLAIM / 未证明**：实际存在 scenario-specific 模块与场景包围代码；可以讨论是 testbed 还是 hook，但没有可执行门禁能证明「零」。 |
| 6. 「10s E2E 延迟 SLA …本地确定性 <50ms，首帧 <300ms」 | **NOT VERIFIED for end-to-end**：本分支只测了本地 circle hit/observe 的毫秒级数字；没有真实 LLM/语音→首帧→回包的 SLA 报告。 |


## 3. README 实现状态盘点表（L35–L56）逐行审计

整张表的基线标成 `c8d79f5`，但审计基线是 `ca3de3e7`；表中 `#402`/`#403` 两行已过期（见第 5 节）。

| README 行 | 能力/适配器 | 审计结论 | 依据 / 缺口 |
|---|---|---|---|
| L49 | `web-mv3` | **LIVE（限定范围）** | #404 的 headless Edge 159 E2E：真实扩展 service worker、DOM snapshot、`WebMv3Bridge.ingest`、`applyText`→delta→DOM value；本分支扩展为 3-block circle-to-ask → observe → localDo → adaptive replace，`E2E_EXIT=0`。限制：合成 fixture、临时 profile，不是任意网站/原生 L1 宿主。 |
| L50 | `dwrite_selective_adapter` | **MODULE ONLY** | HPP 离线契约存在；真实 DirectWrite vtable resolver / injector attach / runtime producer / IPC 未接。 |
| L51 | `documentVectors` | **LIVE（substrate 子链）** | #407 `PDFIUM_LIVE_CLOSURE.md` + report：`pass:true`, `checks.passed=79`, `failed=0`, `elapsedMs=3151.9`，pinned PDFium 162.0.8244.0 + rebuilt release exe。不是 Scenario A 的整场景；README 仍写「待 S3 复测」已过期。 |
| L52 | Scenario B / `win-hook-driver` | **BLOCKED**（硬件/权重/宿主） | 需目标日文游戏 + 白名单 Injection + MinHook/Detours（默认 OFF）+ CTranslate2 本地 NMT 权重（`workers/nmt`）；真实 attach 与日文游戏端到端尚无结果，≤100ms 未测。 |
| L53 | Scenario G / 壁纸局部重绘 | **BLOCKED**（权重/宿主） | Worker/mask/原子替换契约有测试；缺真实 `IDesktopWallpaper` 适配、真实 segmentation/inpainting backend 与 MobileSAM/LaMa 权重；FastSAM-s 仅 benchmark、MI-GAN 未引入。 |
| L54 | DComp awakening wave | **LIVE（smoke）** | #400 Win11 Release `smoke_awakening_wave.py` exit 0/SMOKE OK：5 rings、1,048,576B ≤ 4,194,304B、dissolve inactive、无 foreground 变化；主观视觉观感未验收。 |
| L55 | 本地圈选 `circle-hit-test` + `paint localDo` | **LIVE（限定：headless Edge + fixture）；README 状态过期** | #403 纯 TS 命中/localDo 有单测；#409 + 本分支 E2E：真实 DOM snapshot → DOM box 本地命中（score 0.9908）→ `localDo` question step → observe → adaptive replace → Idiomorph 原地更新。原生物理桌面「窗口圈选→localDo」链路不能用本 fixture 冒充。 |
| L61 | EyeTrax 眼动 | **BLOCKED** | 需摄像头 + `import eyetrax` 的 Python 解释器 + `eyetrax_calibrate.py`；无硬件/权重的自动禁用不是 live。 |
| L62 | ASR（sherpa-onnx + Silero VAD） | **BLOCKED** | 需麦克风 + 独立 ONNX/DLL 模型（未随仓库分发）；本轮没有实测。 |
| L63 | MobileSAM / LaMa 权重 | **BLOCKED** | 仅 manifest/SHA-256 pin；权重和 DirectML/ORT 需宿主提供，失败时 ghost fallback。 |
| L64 | FastSAM-s | **NOT WIRED** | 仅 `eval/seg-bench` 默认关闭的基准，需 1.2GB 内存与自备权重，未接生产。 |
| L65 | MI-GAN | **ABSENT** | 仓库未引入代码/权重/后端，不得声称可用。 |
| L66 | 本地量化 NMT | **BLOCKED** | `workers/nmt` 需 Python + CTranslate2 v4.9.4 + 权重；缺失时只有 deterministic mock fallback，不能当真实翻译。 |

### 3.1 README 的历史模块清单（A.1，约 L68–L108）

这些条目（MCP 桥接、attention、gaze sidecar、流式语音/视觉、Input claims、overlay/PDF 文本、流式绘制、生产接线模块、ledger、Child Session、Scenario B/G、#316–#335 修复等）**全部按最低档 MODULE/契约**处理。它们是「代码存在/离线测试」清单；README 自己也说「未列入上表的条目默认仍属契约已通/真机待验收」。本审计没有重新逐条跑它们的测试；除本审计显式 Cites 的 live 项外，任何条目都不得升级为「真机可用」。

### 3.2 opt-in 与缺口（README B/C 段，L133–L161）

- `VirtualTile` Active（默认 off）、`ChildSessionBackend`（WTS 需要 Pro/Enterprise 且未完成 RDP 验收）、ACP Agent 托管、`NEWTYPE_OBSERVE_PROFILE`：**MODULE/OPT-IN，未真机验收**。
- `C` 段列出的 Scenario B/G、#316–#318、WTS/Child Session Pro、TSF/微软拼音、多显示器 4K/HDR/Occlusion、10s SLA、EyeTrax、`HwndLifecycleBus`、发布打包对齐等：**缺口的原始列表仍然有效**。其中 TSF IME 在 `6cde259` 报告里是 **FAIL / KNOWN BLOCKER**（no candidate, no commit）；#412 只是移除非法 key-sink Advice 并保持 `micro_input_bar` fail-open，不把它变成通过。
- README L103/L104 的 CI 描述（docs-only 保留检查名但重步骤可跳过）会影响对「CI 绿」的解读：docs-only 绿不能证明 runtime 真跑。因此本审计引用实际 runtime tests/报告，不引用 CI 颜色。

## 4. Scenario A–G：状态与缺口（全场景无 LIVE CLOSED）

| 场景 | 允许的今晚状态标签 | 真的做过/能引用什么 | 缺什么 | 不得宣称 |
|---|---|---|---|---|
| A 读 PDF 论文（空白处透明图示 + 跟随） | **MODULE ONLY（子链 LIVE）** | PDFium 79/79 live 报告（#407）；documentVectors TS 客户端、CropBox/旋转、text/path/image/unresolved 契约；离线/单测 | 缺一次当前基线 `run-acceptance.py` 的整场景报告（anchor region 7–8px、foreground switch、adaptive paint、semantic portal、scroll follow）；未做真实论文阅读+图示+跟随验收 | 「Scenario A 已闭环」；最多说「PDFium live closure 79/79 通过」 |
| B 日文游戏（对白原地替换为中文） | **BLOCKED（硬件/权重/宿主）** | `win-hook-driver` C++ 契约、SafetyInspector、detour/watchdog、DWrite/DXGI 边界、`scenario_b.rs` preflight、本地 NMT worker 单测 | 目标日文游戏 + 白名单允准 + MinHook/Detours 真实 attach + CTranslate2/OPUS 权重；没有真实 attach、没有 ≤100ms 实测 | 「日文游戏场景可用」 |
| C 全局语言 Policy | **MODULE ONLY** | `language-policy` / `transform-translation` / `transform-cache` 等生产接线与边界单测；默认排除 code/IDE/terminal/editable/password/math；无 provider 时显式失败 | 缺真实跨应用开关/撤销报告；实际翻译需 BYOK provider 或本地 NMT 权重；无 live 测量 | 「跨应用 Policy 已生效」 |
| D 桌面空白处开口（操作系统说话） | **BLOCKED（OS + 硬件/权重）** | 微输入条/TSF 控制面 ADR/单测；`6cde259` 有 zero-app-presence 等旁证；#412 保持 `micro_input_bar` fail-open | TSF IME 60s 验收 FAIL（`candidateSeen=false`、`commitSeen=false`）；ASR 需麦克风+sherpa ONNX；EyeTrax 需摄像头+Python `eyetrax`+校准 | 「桌面空白处可稳定用拼音/语音」；TSF 已通过 |
| E 连续性与跨页面 + 隐形历史召回 | **MODULE ONLY** | `pinned-span-reanchor`、`file-anchor-store`、runtime wiring 单测；Spatial LayerFS 的 branch/commit/history blob 契约 | 无 `ca3de3e7` 的新 `run-acceptance.py` 报告；`restore_under_100ms` 未实机测量；无跨页/真实重开命中率 | 「连续性与隐形召回已真机通过」 |
| F BYOK 启动与干净卸载 | **MODULE ONLY** | launcher/`install-newtype.cmd --dry-run` 等契约单测（历史）；安装/启动/停止代码 | 本轮没有启动/停止/health 真机实测；BYOK provider / ACP 链路取决于宿主配置；无干净卸载后的 listener/pipe 清空证据 | 「一键安装启动卸载已验收」 |
| G 壁纸局部重绘 | **BLOCKED（硬件/权重/OS 宿主）** | `wallpaper-inpaint-worker.ts` 快照/备份/mask/原子替换/恢复单测与 `os-perception-model-loader` 契约；Windows helper | 真实 `IDesktopWallpaper` 适配、真实 mask/分割/inpainting backend、MobileSAM/LaMa 权重、DirectML/ORT；FastSAM-s 默认 off、MI-GAN 无、CPU LaMa 不上 | 「壁纸重绘可用」；「权重不在仓库只是待办」也不行 |

**一轮话总结：** A 有「PDF 管道 live」但无整场景验收；B/G 不是纯 TS 可补齐；C/E/F 是契约；D 被 TSF/硬件卡住。没有任何 Scenario 能叫「整场景已真机闭环」。


## 5. README 与当前 main 的冲突/过期项

1. **基线错位**：README L35 / L37 仍写 `c8d79f5`（并称已含 #389–#405）；当前审计基线 `ca3de3e7` 之后已有 #406–#412。
2. **PDFium 状态过期**：README L37/L51/L126 把 #402/PDFium 写成「代码就绪待 S3 复测」`docs/v1-acceptance-tonight.md` L175 也还说 committed report 是旧 72 pass / 7 fail。实际 #407 已入档 rebuilt release exe 的 `pass:true`、`checks.passed=79, failed=0`，fixture 与 DLL pin 已在 `native/win-layer1/scripts/PDFIUM_LIVE_CLOSURE.md` 与 `fixtures/pdfium-live-closure-report.json`；应以 79/79 为准，仍然不能把「Scenario A 整场景通过」加回来。
3. **circle-hit/localDo 状态过期**：README L55 写「本轮没有实机 E2E 记录 / 待 S3 复测」，README L127 仍标「代码就绪待 S3 复测」；`docs/v1-acceptance-tonight.md` L190 也仍把 circle-hit/localDo 算「仅单测」。#409 已有 headless Edge 159 真机 DOM→hit→localDo→Idiomorph E2E；本分支又把它扩到强制的 `runtime.observe` intent/focus 与 adaptive replacement。
4. **`6cde259` 报告的状态快照**：它记录 zero-app-presence 16/16、30s idle 7/7、Interception Freehand PASS、Awakening nack PASS、Spatial Ink IME FAIL。这些是 `6cde259` 的 dated snapshot，不应写成在 `ca3de3e7` 上重新实跑过；#412 后又改了 TSF Advice，IME 仍未知/FAIL 待新测。README 的 `「全部已通过」` 不存在。
5. **`docs/v1-acceptance-tonight.md` 的「当前已真机闭环只有 web-mv3 与 awakening」已被 6cde259/PDFium 补充：** 但补充的是带限定的子链证据，不是 Scenario 整场景。
6. **文档清单与验收证据混写**：`A.1` 的「已有模块+测试」并不等于运行过；`#389–#405` 增量条目也不是当天的 live 报告。把「合入/有单测/CI 绿」翻译成「真机通过」是 README 最需要防的语义滑梯。
7. **CI 颜色陷阱**：`.github/workflows/ci.yml` 对 docs-only PR 会跳过 runtime 重步骤但 job 仍绿；文档改动的 CI 绿不能证明 runtime 跑了。2027-01-02 基线期间的 `docs-notices-audit` 还曾因 pin 住移动的 main 文档哈希而失败（#409 的分支测试已把它改为可变基线断言）。

## 6. 本分支新增的限定 live 证据（非 README 原有 claim 的升级）

命令：`npm run build && npm run web-mv3:build && npm run web-mv3:circle-to-ask-e2e`（等价 `npm run web-mv3:circle-e2e`）。headless Edge 159 + fresh temp `--user-data-dir` + loopback HTTP/WS + 只有 3 个可见 block 的 fixture；不是物理桌面、不是任意站点、不是真实 LLM 回答。

- **自由圈选**：真实 CDP `Input.dispatchMouseEvent` 生成 trusted pointer 事件；`points=29`、`pointerEventCount=30`、`isTrusted=true`。
- **零 LLM 命中**：真实 DOM snapshot 3 blocks / 3 candidates；结果 `selectedId=dom:web:763145215:c33a64c8-9730-4f94-855f-a79721261916:w2`，`label=Circle target DOM text block for hit testing.`，`score=0.9908`，`overlapRatio=0.9869`，`hitTestMs=4.363`（`pointerUpToAskMs=30` 含 CDP 读 stroke 与整条 glue）。
- **observe 接线**：`runWebMv3CircleToAsk` 先 `ingestSceneCandidates`，用 circle 结果触发 selection attention cue，然后真实调 `NewtypeRuntime.observe({viewMode:'full', intent: question, candidates: 3})`；返回 `focus.resolvedCandidate.id=w2`、`focusResolved=true`、`intent=What is this circled DOM text block?`、`spatialObjects=3`。`observeMs=13.403`、`glueTotalMs=19.465`。
- **localDo + adaptive replace**：question step（`stepId=circle-answer-1`，`targetObjectId=w2`）→ `adaptLocalDoAnnotationStep` 调用 PR #410 的 `solveAdaptiveTypesetting` + `solvePerceptualContrast`：`strategy=font_shrink`、18→`15.5625px`、`lineHeight=1.45`、2 行、`ok=true`；灰色真实背景 `[122,122,122]` 得 `strategy=plate`、`foreground=[20,20,20]`、白 plate `alpha=0.2522`、`minWcagContrast=6.67`。结果是同 stepId `mode=append`，由 `applyLocalDoProtocol` 原地替换。
- **Idiomorph 原地更新**：`morph1Stats={added:1,removed:0}`；adaptive 后 `morph2Stats={added:0,removed:0,morphed:4,attributeUpdates:1}`。真实 DOM：`sameRoot=true`、`sameStep=true`、`sameTextNode=true`，无 removedNodes；MutationObserver 只有 `attributes(style)` + `characterData`。`e2e-focus` 的 `activeElement` 与 selection 2..5 前后相同，stepRect `346x70` 未跳，computed `font-size 18px→15.56px`、`color rgb(20,20,20)`、`backgroundColor rgba(255,255,255,0.25)`（Chrome 规范化）。
- **清理**：`browserExited=true`、`profileRemoved=true`、`bridgeSockets=0`、`runtimeStopped=true`；随后外部查无 `msedge` E2E 进程与 `newtype-web-mv3-circle-e2e-*` 临时目录。全流程无 Cargo/rustc，无新增顶层 MCP primitive 或 `native/win-layer1` 改动。

**限定**：真实 LLM 的 answer 文本在本 E2E 里是确定性 fixture，不代表模型耗时/质量；adaptive solver 用其默认估算 measureText（本 fixture 的 CSS 字重设为 400 以匹配默认估计）；真实 L1 宿主/WebView2 的 paint 接线与物理窗口内 overlay 仍待 S1/S3 的独立验收。我们只消费 #410 的导出，不碰 S1 的 `l1-host`/contrast wiring。

## 7. 禁止对外使用的结论（直到有新证据）

- 「README Paragraph 1 的任意应用 / 任意模态愿景已实现」。
- 「Scenario A / B / C / D / E / F / G 任一整场景已真机闭环」；尤其不能说「日文游戏」「壁纸重绘」「桌面空白处语音/拼音」已可用。
- 「10s E2E SLA 已达标」「首帧 <300ms 已实测」。
- 「TSF IME 已通过」/「Spatial Ink IME 已修复」：#412 后仍只可说 fail-open until TIP consumes。
- 「PDFium 仍 72/79 待复测」：#407 已是 79/79；反过来用旧报告当 green closure 也不行。
- 「circle-to-ask 已覆盖任意网站/物理桌面」：本轮只是 headless Edge 159 的 3-block 合成 fixture。
- 「CI 绿=真机通过」：docs-only CI 会跳过 runtime 重步骤；必须引用实际 runtime 测试/报告。


---

## 8. `8d50843` 现状更新（自 `ca3de3e7` 以来）

**更新基线：`origin/main @ 8d508433ae321a8b1751d8f154c51da00ec89391`。** 第 1–7 节保留为 `ca3de3e7` 历史审计原稿；其中的“README 仍写旧基线 / TSF IME FAIL / 零边框阻塞”等不是当前状态。当前以本节的已合入证据、诚实阻塞与下一步为准。

**当前结论：仍没有任何 Scenario A–G 整场景端到端真机闭环。** 零系统边框阻塞已清零；TSF EDIT focus-proxy 已由 `#456` 默认开启（显式 persisted `false` 是 opt-out）。限定子链真机通过不等于 Scenario 整场景通过。

### 8.1 自 `ca3de3e7` 以来已合入的关键里程碑

- **`#443`（`8100d1a`）— dense reflow 约 54x 提速**：59→60 密集障碍物场景中，候选 `15,606→498`；planner p50 `189.180→3.488ms`（约 54x）、p95 `217.226→5.949ms`、max `270.270→7.571ms`；两次 20-event 突发都合并为 1 次重排、withinFrame=true、零 overlap。[高密度压力报告](./374-789ef1a-dynamic-reflow-high-density-stress.md)
- **`#446`（`7262cdb`）— 零系统边框/单细横线严格验收 PASS**：清除 hidden `global_hotkey_app` 的 `WS_BORDER|WS_DLGFRAME|WS_CAPTION` 与 `WS_EX_WINDOWEDGE` 后 `SetWindowPos(...SWP_FRAMECHANGED...)`；含 hidden 的 `hwnd_zero_system_border_audit.py --scope newtype` 为 **启动态 checked=7 / focus-proxy active 态 checked=13，均 violations=0 PASS**。Ctrl+Alt+Space、60s 微软拼音、3 轮连续与 TTL 均 PASS；**此前唯一零边框阻塞清零**。[验收记录](./374-789ef1a-hotkey-zero-border.md)
- **`#456`（`a206582`）— 默认 TSF EDIT focus-proxy 晋升**：`DEFAULT_NEWTYPE_SETTINGS.spatialInkEditFocusProxy = true`；显式 persisted `false` 为 opt-out（#452 persisted-only 权威保留，祖先 env 不能绕过 false）。默认开启下 60s 微软拼音、3 轮 commit/Esc/commit、严格零边框、TTL、原前窗销毁回退、opt-out 回退与晋升后默认栈 60s validator 均 PASS。**诚实口径**：首次前台切换 warm-up 的 caveated 失败输出留档（UIA focus watcher 尚未刷新）；`foregroundUnchanged=false` 与 `ImmGetCandidateListW=0/0` 保留。[晋升验收记录](./374-d0f6668-tsf-default-promotion.md)
- **`#452`（`d0f6668`）+ `#451`（`8d50843`）— launcher persisted-only 权威与真实 probe dry-run 矩阵**：`readSpatialInkEditFocusProxySetting()` 只读 `snapshot.persisted.spatialInkEditFocusProxy === true`；`#452` 抽出 `Set/Restore-NewtypeLayer1FocusProxyLaunchEnv`，真实 hidden fixture CLI 退出码测试使 Python 审计 **12/12 OK**。`#451` 用真实 probe + `start-newtype.ps1 -Action start -DryRun` 覆盖缺省/false/true/继承 env/损坏 JSON 等 7 组矩阵，临时根与 settings 路径含**中文与空格**，结果为 **40 ok / 0 not ok**；缺失或损坏 settings.json 走 `#456` 默认启用（probe `1`），persisted `false` 即使继承 env=1 仍为 `disabled`。[启动器契约](./323-fbe02be-launcher-preflight.md) / [dry-run 矩阵](./323-d453a05-release-preflight.md)
- **`#449`（`fbe02be`）— `web-mv3:settings-live-e2e` 真实 Edge 159 全链路**：`startLayer1McpRuntime` + `/api/settings` 启用/清空 → 真实 MV3 扩展连接 → 运行态统计 → `applyText` DOM 更新与 `delta` → 端口释放 PASS。
- **`#450`（`460ef29`）— `web-mv3:settings-ui-e2e` 真实 Edge 159 `/settings` UI**：非法 URL 内联报错/回退/fail-closed；合法 loopback URL 热生效与 MV3 实时 `activeConnections=1/snapshotCount=1`；`spatialInkEditFocusProxy` checkbox 切换持久化并在 reload 回显；零 dialog/iframe。[验收记录](./342-settings-ui-controls-e2e.md)
- **`#455`（`3a64d46`）— MV3 跨页连续性 soak E2E**：修复 `extensions/web-mv3/content.js` 的 bfcache `pageshow`（`event.persisted===true`）漏发全量快照 bug；Edge 159 真实 10 轮 / 50 次跨页/后退/前进/重载 soak + `applyText` + stale target 拒绝全 PASS。[验收记录](./374-d0f6668-web-mv3-continuity-soak.md)
- **`#454`（`7373417`）— 全量 runtime 并发稳定性修复**：`audit147-ledger.test.ts` finally 关闭 SQLite、Windows EBUSY retry/backoff、`threadCpuUsage` 0.05ms 中位阈值；`uia-diff-context.test.ts` `threadCpuUsage` 5ms 中位阈值；连续两次 `npm --prefix runtime test` 均为 **1257 pass / 0 fail**。
- **辅助 gate 进展**：`#447`（`80c4a3e`）把 cross-PR Edge gate 扩到 **21 checks / 0 failures**，纳入 #443 dense reflow 性能门禁与 #441 loopback bridge 导出/安全断言；`#441`（`3537105`）的 unpacked MV3 ↔ 生产 bridge live E2E 与 `#449/#450` 一道构成当前 settings/bridge 子链证据。[gate 记录](./374-d453a05-cross-pr-gate.md)

### 8.2 仍未闭环的诚实阻塞

- **Scenario A–G 整场景**：截至 `8d50843` **没有任何 Scenario 是整场景端到端真机闭环**。A 的 PDFium live closure 79/79 仍是子链（缺当前基线整场景 `run-acceptance.py` 报告）；C/E/F 仍为模块/契约/子链证据；B/G 受目标游戏、hook 与本地权重阻塞；D 的默认 TSF、IME、零边框子链已通过，但 ASR/EyeTrax 与完整整场景仍缺；E 的 `#455` 只覆盖 web-mv3 跨页 soak，不是含隐形历史召回的 Scenario E 整场景。
- **C++ DWrite host mount live run**：仍缺 VS 2022 Build Tools/MSVC 与 CMake；`dwrite_select_host_mount_validation.py` / C++ harness 仍只有 dry-run/单测，真实 attach/producer/IPC 未验收。
- **EyeTrax / ASR / LaMa 权重**：EyeTrax 摄像头 + Python `eyetrax` 校准、ASR 模型/DLL + 麦克风、MobileSAM/LaMa ONNX 权重未随仓库分发，均不能声称已可用。
- **DComp awakening wave 人工视觉签收**：仅有 smoke；4–6 环的主观视觉观感仍需人工验收。
- **已解除的旧阻塞**：零系统边框（#446 起 violations=0；#456 默认开启后仍 PASS）与默认 TSF 路径未切换（#456 已晋升默认开启，显式 false opt-out）不再列入当前剩余阻塞；不得把已解除项继续写成 blocker。

### 8.3 下一步可执行清单（按优先级；本轮文档同步不执行）

1. **P0 · Scenario D 默认栈终验**：以全新 `NEWTYPE_DATA_DIR`（无 settings 文件，走 #456 默认 true）和显式 persisted `false` 两种设置，先让前台 UIA focus 状态稳定，再跑 `validate-spatial-ink-ime.py --duration 60 --ime 微软拼音`、3 轮 commit/Esc/commit、TTL、原前窗销毁回退和 `hwnd_zero_system_border_audit.py --scope newtype`（期望 checked=7/13 violations=0）；把首次暖机失败单独留档。完成判据：默认与 opt-out 两条路都可复算，且不再依赖未刷新 warm-up。
2. **P0 · Scenario A 整场景报告**：在当前基线用 pinned PDFium 运行 `py -3 native/win-layer1/scripts/run-acceptance.py --report <report>`，把 anchor/adaptive paint/semantic portal/scroll follow 等整场景链一次跑完并存档。完成判据：不再只有 PDFium 79/79 子链报告。
3. **P1 · Scenario C/E/F 复测**：拿到 Cargo 槽位后对当前基线重跑 `run-acceptance.py`、`validate-auto-reopen-restore-mcp.py`、`validate-spatial-restore-mcp.py` 与交互桌面回归，并记录新 report。完成判据：C/E/F 各自有当前基线的完整验收结果。
4. **P1 · DWrite host mount live**：在 x64 VS 2022 Developer Prompt 环境补齐 Build Tools/MSVC 与 CMake，运行 `py -3 scripts/dwrite_select_host_mount_validation.py` 和 C++ host harness，验证真实 DirectWrite attach、producer/IPC 与 teardown。完成判据：出现 live mount 通过报告，不再只有 dry-run/11 unittest。
5. **P1 · DComp awakening wave 肉眼验收**：对当前基线逐轮评审 4–6 环视觉效果并记录人工签收。完成判据：design owner 明确 sign-off，而不是只引用 smoke。
6. **P2 · 权重与硬件阻塞**：准备 EyeTrax 摄像头 + `eyetrax` 环境、sherpa-onnx/Silero VAD 模型 + 麦克风、MobileSAM/LaMa ONNX 权重，再分别跑 D 的 gaze/ASR 分支与 B/G。完成判据：缺件显式报错消失，并有对应真实设备报告。

### 8.4 当前仍禁止的宣称

- 仍禁止：任何 Scenario A–G 整场景“已真机闭环”；10s E2E SLA / 首帧<300ms 已达标；任意应用/任意模态已覆盖。
- 仍禁止把 `#449/#450/#455` 的限定子链说成 Scenario E 整场景，把 `#446/#456` 的 TSF 子链说成 Scenario D 整场景；仍不得把 dry-run（#451）写成真实 daemon/IME 启动验收。
- `#456` 后的 TSF 表述必须保留：默认 true、显式 false opt-out、首次暖机 caveat、`foregroundUnchanged=false`、`ImmGetCandidateListW=0/0`；不得删除这些限制或改写为“任意前台无异常”。
- 零边框与默认 TSF 的旧 FAIL / blocker 仅属于 `ca3de3e7` 历史稿，不再引用为当前状态。

**8d50843 证据入口**：[#456 默认晋升记录](./374-d0f6668-tsf-default-promotion.md)、[#455 continuity soak](./374-d0f6668-web-mv3-continuity-soak.md)、[#451 dry-run 矩阵](./323-d453a05-release-preflight.md)、[#452 launcher 契约](./323-fbe02be-launcher-preflight.md)、[#450 settings UI](./342-settings-ui-controls-e2e.md)、[#447 21-check gate](./374-d453a05-cross-pr-gate.md)、[#446 零边框记录](./374-789ef1a-hotkey-zero-border.md)、[#443 dense reflow](./374-789ef1a-dynamic-reflow-high-density-stress.md)。

---

**审计证据入口**：[README.md](../../README.md)、[docs/v1-acceptance-tonight.md](../v1-acceptance-tonight.md)、[docs/acceptance/374-6cde259-v1-live-acceptance.md](./374-6cde259-v1-live-acceptance.md)、[docs/acceptance/374-round2-idle-cpu-ws-profile.md](./374-round2-idle-cpu-ws-profile.md)、[native/win-layer1/scripts/PDFIUM_LIVE_CLOSURE.md](../../native/win-layer1/scripts/PDFIUM_LIVE_CLOSURE.md)、[native/win-layer1/scripts/fixtures/pdfium-live-closure-report.json](../../native/win-layer1/scripts/fixtures/pdfium-live-closure-report.json)、[runtime/scripts/web-mv3-circle-localdo-e2e.mjs](../../runtime/scripts/web-mv3-circle-localdo-e2e.mjs)、[runtime/src/web-mv3/circle-to-ask.ts](../../runtime/src/web-mv3/circle-to-ask.ts)。

Refs #374, Refs #323
