# #374 连接线动态零遮挡重排 — real Edge 159 E2E（rebase 到 2304e25）

- **Baseline:** `origin/main @ 2304e25e70418afdf05c1bd3853b53bb14df3e03`（PR #475 分支已 rebase；含 #473/#476/#477/#478/#479）
- **Branch:** `feat/374-connector-dynamic-reflow`
- **Result:** post-rebase TS build exit 0；connector/reflow/host unit **33/33 pass**；real headless Edge 159 connector reflow E2E **exit 0 两次（6.4s、25.5s）**；#477 pixel/zero-plate E2E **exit 0，71.2s**；zero Cargo。
- **Scope:** 只涉及 dynamic reflow、connector dynamic reflow、export、unit/E2E 与本报告；未改 S1/S2/S3/S4 文件，未改 docs gap audit。

## 实现（rebase 后）

- `runtime/src/web-mv3/connector-dynamic-reflow.ts` 不再依赖已由 #473 删除的 fusion 文件；默认建造器直接调用 `sampleHostBorderStyle` → `deriveWebMv3HostAnnotationStyle`（#477 strict zero-plate：fill 始终 transparent，禁止 plate）→ `planConnector`。host anchor/path 由实时 sample 计算，释放现有通用 path/stroke/marker/content 选项（无单一样式硬编码）；调用 `connectorSvgMarkup` 继承 #476 的属性转义。placement `ok!==true` 时 fail-closed 不挂载。
- `dynamic-reflow.ts` 保留 #478 atomic apply：`options.apply(draft)` 抛错时返回 null，`revision/updateCount/lastReason/lastUpdate/lastPlacement/lastSignature` 全部不变；成功后才提交。并保留本 PR 的 `scheduleKind:'raf'`、passive capture scroll listener、`layoutReadCount`（仅成功提交的 layout read 计数）/`unavailableCount`、unavailable 时 cleanup callback 与 signature 重置。
- Connector DOM wrapper (`data-newtype-connector-dynamic-reflow="1"`) + content slot (`data-newtype-connector-dynamic-content="1"`)；rAF 同帧 read→plan→write，零边框/圆角/阴影/背景/outline，pointer-events none。自身 mutation 被 ignore；off-screen / 零 rect / removed 时两个节点立即 remove 且 plan 清空；恢复可见时挂载 fresh nodes。

## Real Edge 159 headless E2E（Edg/159.0.4402.78，post-rebase）

命令：`node runtime/scripts/connector-dynamic-reflow-edge-e2e.mjs` → **exit 0 两次（6.4s、25.5s）**；`ok=true`，cleanup `browserExited=true, profileRemoved=true, serverClosed=true`。

### Scroll（4 种连接原语形态，真实 scrollY 0 → 120）

| variant | path kind | updateCount Δ | layoutReadCount Δ | rafRequests | eventToReflowMs / reflowMs | withinFrame | anchor point Δy | chrome offenders |
|---|---|---|---:|---:|---:|---:|---:|---:|
| host-edge-extension | straight | +1 | +1 | 1 | 2.8 / 2.6 | true | −120 | 0 |
| dashed-bezier | bezier | +1 | +1 | 1 | 2.5 / 2.3 | true | −120 | 0 |
| rounded-elbow | elbow | +1 | +1 | 1 | 2.0 / 1.9 | true | −120 | 0 |
| bracket-elbow | elbow | +1 | +1 | 1 | 2.3 / 2.2 | true | −120 | 0 |

全部：placement `ok=true`、`overlapArea=0`、`moved=true`，target landing rect 与最新 update rect 一致；path `d` 相对 initial 重新计算；2 个 marker 可见；wrapper+content 正好 2 节点；`chromeOffenders=0`；focus `focus-probe` 与 selection 2..5 保持。每个 scroll 事件只有一个 rAF request（`rafRequests=1`），整个 burst 只有一个 committed layout read 与一个 update。

### Resize（真实 `Emulation.setDeviceMetricsOverride` 1000×700 → 820×320）

- initial placement `{x:150,y:292,width:260,height:56}` edge bottom → after `{x:150,y:156,width:260,height:56}` edge top；`moved=true`、`ok=true`、`overlapArea=0`、`fitsViewport=true`，无主机内容遮挡。
- updateCount 1→2，`eventToReflowMs=2.0`、`reflowMs=1.9`、`withinFrame=true`；connector path/geometry 同步更新，zero-chrome offenders=0。

### DOM mutation / layout shift

在上一 placement rect 处追加真实 `data-reflow-obstacle` 元素，MutationObserver 触发后：updateCount 2→3、`eventToReflowMs=14.4`、`reflowMs=6.2`、`withinFrame=true`；placement 从 `{150,156}` 改为 `{x:8,y:96}` edge left（moved=true、ok=true、overlapArea=0）。path 重算，DOM connector 与 placement 一致。

### Off-screen / zero-rect / removed + restore

- **offscreen scroll**：window.scrollTo(0,1000) 后 `mounted=false`、`unavailableCount=1`、`unmountCount=1`、connectorCount=0、svgCount=0、old wrapper `isConnected=false`；scroll 回 0 后恢复 mounted、2 节点。
- **zero rect**：anchor `display:none`（rect 零尺寸）后 mounted=false、connectorCount=0、svgCount=0；恢复 display 后 mounted、connectorCount=2、chrome offenders=0。
- **removed DOM**：host anchor `remove()` 后 mounted=false、connectorCount=0、svgCount=0；重新 append 后 mounted、connectorCount=2。
- 每次隐藏都是 rAF 中的 read→unavailable cleanup；`stop()` 后 `nodes=0, svgs=0`，focus 仍 `focus-probe`、selection 2..5。

### #477 strict zero-plate pixel / style-change E2E

命令：`npm --prefix runtime run web-mv3:build` exit 0；`node runtime/scripts/web-mv3-circle-host-connector-e2e.mjs` → **exit 0，71.2s**。真实截图 light/dark/mid-tone 三个主题：interiorBgRatio `0.8266226`、topRowBgRatio `1`、rightInnerBgRatio `1`、bottomOutsideNonBg `0`、rightOutsideNonBg `0`；hairMatches `252/252`，hairHigh `252`，hairContrastMin `9.26` (light) / `12.86` (dark) / `4.89` (mid-tone)；cleanup 全 true。证实 zero background plate / single hairline 在样式变化下保持。

## 验证命令（post-rebase）

- `npm --prefix runtime run build` → exit 0
- `node --test runtime/dist/test/connector-dynamic-reflow.test.js runtime/dist/test/web-mv3-dynamic-reflow.test.js runtime/dist/test/web-mv3-dynamic-reflow-stress.test.js runtime/dist/test/connector-primitive.test.js runtime/dist/test/web-mv3-host-connector.test.js runtime/dist/test/host-border-style-sampler.test.js` → **33/33 pass**（含 #476 escape/fail-closed、#477 zero-plate、#478 atomic-apply 回归）
- `node runtime/scripts/connector-dynamic-reflow-edge-e2e.mjs` → exit 0 两次（6.4s、25.5s；Edg/159.0.4402.78）
- `node runtime/scripts/web-mv3-circle-host-connector-e2e.mjs` → exit 0，71.2s（real PNG pixels）

## Limits

本报告只声明 connector/annotation 子链在 headless Edge 159 的真实 scroll/resize/mutation 与 cleanup/restore 证据；不宣称 Scenario A–G 整场景或真实桌面 IME 全链路。No Cargo/rustc was run.
