# #374 ce1250f 视觉融合 / 零系统边框 E2E 联动报告

日期：2027-01-02（Asia/Shanghai）
基线：`origin/main @ ce1250ff4d589a5f090d57fae6bcb546be516afe`
分支：`test/374-visual-fusion-ce1250f-e2e`
Refs #374, Refs #323

本报告是纯非 Cargo 的真实 Edge 159 headless 验证记录：运行两个现有 E2E 门禁，并修复 cross-PR gate 对 #430 新证据形状的过期断言；未修改 `README.md`、`docs/architecture.md`、`runtime/src/settings*.ts`、`runtime/src/web-mv3/loopback-ws-bridge.ts` 或 `native/`。前置 `npm run build` 与 `npm run web-mv3:build` 均 exit 0。

## 结果

- `node native/win-layer1/scripts/test-l1-host-zero-chrome-underline.mjs` → **exit 0**（browser `Edg/159.0.4402.78`）。
- `node runtime/scripts/web-mv3-cross-pr-integration-gate.mjs --json-out ...` → 首轮 exit 1（2 项 gate 断言已过期）；最小修复后 → **exit 0，17/17 checks PASS**。
- 实测中未发现新的产品 UI 回归、焦点抢占或溢出；发现的是 #430 之后 gate 的最少量度适配问题与缺失的多块叠加对比度断言。

## 1. l1-host 单底线零边框 E2E

脚本：`native/win-layer1/scripts/test-l1-host-zero-chrome-underline.mjs`（loopback 提供真实 `host.js` / `host.css`，仅 stub `chrome.webview` 传输，真实 Edge 159 headless）。

- `firstUnderline` / `composingUnderline`：`borderTop/Right/LeftWidth=0px`、仅有 `borderBottomWidth=1px` `solid rgba(242,247,255,0.78)`、`boxShadow=none`、`backgroundColor=rgba(0,0,0,0)`、`backgroundImage=none`、`borderRadius=0px`、`outlineStyle=none`、`outlineWidth=0px`、`childElementCount=0`。
- 两块叠加场景：pending block 隐藏 underline（`borderBottomAlpha=0`），active block 只有一个可见 underline；两块均无 box-shadow / 背景 / outline。
- 输入与 composition 过程中 focused page input 仍为 `activeElementId=focus-probe`，selection `2..5` 保持；feedback input 同样仅有 1px bottom hairline。
- cleanup：`browserExited=true`、`profileRemoved=true`、`tempKept=false`。

## 2. Cross-PR Web MV3 gate（#429/#430/#431）

首轮在 `ce1250f` 上实际结果：exit 1、14/16 pass，仅 `zero-occlusion-placement` 与 `stale-cleanup-zero-residual` 为 false；子进程与原始实测证据显示实际 overlapArea=0、targetOverlapArea=0、residualNodes=0、scroll afterCount=0（并不是 UI 回归）。

原因（#430 已改变 E2E 证据形状）：

1. zero-occlusion 的 rendered 证据从旧 `found`/`hasBox` 改为 `mounted` + `lifecycleVisible` + marker/step/target/lifecycle 字段；gate 仍在检查旧字段。
2. #430 把挂载的 circle-to-ask overlay 标记为 stale；滚动前 `beforeCount` 从原 3 个 synthetic overlay 变成 `3 + 1 = 4`，gate 仍写死 `beforeCount === 3`。

最小修复（仅 `runtime/scripts/web-mv3-cross-pr-integration-gate.mjs`）：

- zero-occlusion 改查 #430 的 `rendered.mounted === true`、`zeroOcclusion === '1'`、lifecycle protocol/placementOk/marker/step/target/rect 以及 scroll 后 `exists=false`、`visible=false`、`clearCount>=1`、`lastClear.reason='scroll'`。
- stale cleanup 改查 `beforeCount === 4`、`lifecycleWired=true`、四个 lifecycle 事件（blur/visibilitychange/resize/popstate）各有 1→0 与预算内耗时；同时保留原 `residualNodes=0`、scroll/blur/visibility/resize/popstate 检查。
- 新增 `multi-block-overlay-contrast`：同时校验 `typeset-light`/`typeset-dark` 两个 localDo block 与两个 l1-host `inline_mask_text` block 的真实 plan/probe（contrast ΔE/ΔL、WCAG、afterMount、overflow/textInside），不是单块推断。

修复后最终 gate：**17/17 checks PASS，exit 0**：

- **zero occlusion**：260×30 overlay 在 `(759.328125, 284)`，`overlapArea=0`、`targetOverlapArea=0`、`overlaps=[]`；top/right/left border 0、bottom 1px solid、无 box-shadow/背景/outline、pointer-events none；`activeId=e2e-focus`、selection 2–5；lifecycleVisible true、clearCount=0；scroll 后 exists=false。
- **stale cleanup**：scroll beforeCount 4 → afterCount 0；四个 lifecycle event before 1 → after 0；scroll latency 本次 0.4ms（首轮 0.3ms），blur 0.1ms、visibility 0.2ms、resize 0.3ms、popstate 0.4ms；`residualNodes=0`, `zeroResidualCount=0`。
- **#429/#431 dynamic reflow**：resize eventToReflow 1.1ms / reflow 1.0ms、mutation 12.8ms（PR #429 原记录为 10.8ms 的一次观察；本次仍 ≤16.7ms），两次重排均 `withinFrame=true`、overlapArea=0；`rf-focus` selection 2–5 保持。
- **multi-block overlay contrast**：light/dark localDo plan 均为 16.21875px / 1.15 / 3 lines，p95/no overflow/textInside pass；min ΔE 0.77086/0.76351、min ΔL 0.77065/0.76247、WCAG 16.48/16.38；l1-host inline_mask_text 两块的 afterMount=18，所有 probe 无 overflow 且文字在界内。
- **local-first 60Hz gate**: 30 samples/action，p95: strokeStart 15.555ms、circleHitHighlight 16.0ms、idiomorphInPlace 15.355ms、scrollClear 1.1ms，全部在 16.7/50ms p95 与 50ms max 预算内。
- **other gate checks**: build artifacts / manifest（含 stale-cleanup.js）、MCP four primitives、60Hz contract、circle-to-ask integration、real Edge159 headless、built-head provenance 全 PASS。
- 子进程：benchmark exit 0（25,939ms），E2E exit 0（8,207ms）；gate exit 0。

## 3. 之后的真机阻塞（本轮未改、未宣称解决）

- EDIT focus-proxy 多轮加固 / 默认 TSF 路径切换待 S3（#428 的 opt-in 60s 微软拼音验收已过；默认路径未切换；`foregroundUnchanged=false` / `ImmGetCandidateListW=0/0` 口径保留）。
- C++ DWrite host mount：缺 VS 2022 Build Tools/MSVC/CMake，live mount 未通过。
- EyeTrax / ASR / LaMa 权重未随库分发。
- DComp awakening wave 的 4–6 环肉眼验收仍待人工。

## 4. 验证范围与约束

- 全程零 Cargo / rustc；未改 `runtime/src` 或 `native/`；仅改 `runtime/scripts/web-mv3-cross-pr-integration-gate.mjs` 并新增本报告。
- 原始结构化报告（本地，未入库）：`D:\newtype-sessions\s4\ce1250f-cross-pr-report-fixed.json`；首轮失败报告：`D:\newtype-sessions\s4\ce1250f-cross-pr-report.json`。
