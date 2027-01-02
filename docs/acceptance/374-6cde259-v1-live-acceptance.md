# #374 / #323 v1 6cde259 真机验收报告

日期：2027-01-02（Asia/Shanghai）

基线：`origin/main @ 6cde259f44aa17dbe5e3ff5f0971da4525585e80`

范围：v1 acceptance hardening 的真机验收记录（不是 IME 修复通过声明）。
Refs #374, Refs #323

> 本报告是 6cde259 的验收快照：zero-app-presence、30s idle、Interception Freehand 与 Awakening nack 通过；Spatial Ink IME 的 60s 验收入口仍为 **FAIL / KNOWN BLOCKER**。本 PR 唯一的生产改动是移除非法的应用层 TSF key-sink Advice，并让 runtime 在没有 TIP 消费证据前继续把输入交给 `micro_input_bar`。

## 结果总览

| 验收 | 结果 |
|---|---|
| `validate-zero-app-presence.py` | **PASS 16/16**（`violations=0`、`newShellWindows=0`） |
| 30s `idle-spin-diagnostic.mjs` | **PASS 7/7**（`0.091 CPU-s/s`；WS `117.26 → 116.97 MB`；pipe p95 `0.373ms`） |
| Interception Freehand circle-to-ask | **PASS**（32-pt，max err `0.66px`，`score=0.9998969`） |
| Interception Awakening wave ±2px nack | **PASS**（`1,048,576 B`，`active=false` at `t=0.019s`） |
| Interception Spatial Ink IME（`--ime 微软拼音`） | **FAIL / KNOWN BLOCKER**（无候选；`micro_input_bar` 仍是 fallback） |

## 1. Zero-app-presence — PASS 16/16

`validate-zero-app-presence.py` exit 0：16 个 `checks` 全为 `true`，`violations=[]`、`newShellWindows=[]`。overlay 与 WebView2 composition proxy 的窗口样式、无 shell chrome / 无 appwindow、无新 shell window 与 zero-focus 条件均通过。`foreground.before/duringPaint/afterExpiry` 为同一 fixture HWND。

## 2. 30s idle-spin — PASS 7/7

`node native/win-layer1/scripts/idle-spin-diagnostic.mjs --duration-seconds 30 --max-cpu-rate 0.30` exit 0：7/7 `checks=true`。30.865 s measured wall；CPU delta 2.813 s → **0.091 CPU-s/s**（阈值 0.30）；working set **117.26 → 116.97 MB**（max 117.26）；post-idle `layer1.ai.status` pipe p95 **0.373ms**；clean shutdown / zero lingering 通过。

## 3. Interception Freehand circle-to-ask — PASS

32 点闭合圆（中心 760,420，半径 140）：最大半径误差 **0.66px**，`pointCount=32`、`complete=true`；`hitTestCircleFromObserve` 得到 1 个候选，selected `desktop-window:48372090`（`Newtype acceptance fixture`），**score 0.9998969**。验证后 `clearStrokes()` 清空，无残留。

## 4. Interception Awakening wave ±2px nack — PASS

trigger exit 0：generation=1、ringCount=5、texture **1,048,576 B**（预算 4,194,304 B）；随后 Interception 注入 `±2px` nack，`t=0.019s` 的 status 为 **active=false**、generation=1、available=true。

## 5. Interception Spatial Ink IME — FAIL / KNOWN BLOCKER

`validate-spatial-ink-ime.py --duration 60 --ime 微软拼音`：**exit 1 / pass=false**；`candidateSeen=false`、`commitSeen=false`、`promptTextSeen=false`、`candidateVisibleAtEnd=false`；零焦点/残留门保持 `foregroundUnchanged=true`、`cursorUnchanged=true`、`escNoResidual=true`、`ttlNoResidual=true`。

### 根因归档（不是通过）

- 6cde259 的 `tsf_host.rs` 用 `ITfThreadMgr::Activate()` 返回的应用 `client_id` 调 `ITfKeystrokeMgr::AdviseKeyEventSink`，得到 `E_INVALIDARG (0x80070057)`。该 API 的 TfClientId 必须是已注册 TIP（CTip）的 tid；应用 client_id 不合法。**本 PR 移除该 Advice 调用**，不吞错、不改 `fForeground`、不伪造候选。
- 清除该误用后的后续真机排查仍得到：`OPENCLOSE=1`、`INPUTMODE_CONVERSION=0x401`，raw `TestKeyDown` 为 **`S_OK` / `eaten=false`**，无 candidate window，无 composition。即 TIP 确实被调用为 foreground 但仍不消费此 context，**不是** `S_FALSE`/无 key sink、也不是英文模式。
- 因此 IME 仍为 FAIL / KNOWN BLOCKER；`micro_input_bar` 保持 fail-open。本 PR 在 TSF 没有 `keyConsumed`（TestKeyDown/Up eaten=true）或 composition 证据前，不让 `tsf_host` 禁用 micro-input fallback。

## 证据索引（本地 S3 归档，未入库）

`D:\newtype-sessions\s3\acceptance-6cde259\`：`acceptance-zero-app-presence.json`、`acceptance-idle-report.raw.txt`、`acceptance-freehand-result.json`、`acceptance-nack.json`、`acceptance-ime-result.json`、`acceptance-ime-debug.json`；根因日志在 `tsf-root-cause\`，完整叙述在 `..\acceptance-6cde259-tsf-rootcause.md`。
