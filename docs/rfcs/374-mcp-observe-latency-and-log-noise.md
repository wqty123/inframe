# #374 MCP observe 延迟瘦身与日志降噪

> **ARCHIVED — 历史测量记录（Archived banner，不再维护）**
> 本文的数值与 `84f6376` 基线是当时快照，仅作追溯保留，**原文不删、不再更新**；不代表当前主线状态或真机验收。
> 当前基线 `origin/main @ cc1874d67c635b7ed65251ac053da45ea2b0a90d`（PR `#389`–`#400` 已合入）；当前结构与状态请以 [`docs/architecture.md`](../architecture.md) 与 [`README.md`](../../README.md) 为准。

日期：2027-01-02（Asia/Shanghai）
基线：`main @ 84f637678334a99ef84f8a7311e9b82b2e44356e`
Refs #374, Refs #323

## 1. 结论

- 用户给出的 84f6376 真机基线：直连 named pipe `layer1.observe` metadata 5.45–6.34 ms；MCP initialize 584.0 ms、tools/list 121.64 ms、newtype.observe 103.77 ms、newtype.recall 36.37 ms。
- 84f6376 同码本地用新 `runtime/scripts/bench-mcp-observe.mjs` 复测：**每个工具的首次调用**为 173.55 / 97.74 / 34.65 / 11.38 ms，第二轮起回落到 3.9–10.1 ms。103.77/584 主要是冷首调（SDK 2025 wire schema 懒构建、zod 首次编译/校验、JIT、首次 bare-observe），不是稳态下存在一个 ~90 ms 的同步阻塞。
- 处理：启动期预热 SDK wire schema、zod→JSON Schema、throwaway runtime.observe/recall/validator；HTTP listener 返回前在 loopback 自预热 initialize/tools/list。稳态路径未新增等待。
- 每次 bare observe 的同步桌面窗口枚举有 250 ms 短 TTL 缓存，避免快速 observe burst 反复阻塞事件循环；TTL 到期/跨会话重置后刷新。
- 日志：`idle-spin-diagnostic.mjs` 捕获 stdout、按 `NEWTYPE_WGC_DIAG` 启用 `win_layer1::sense::platform=info`，并把 `accepted = frames - skipped` 解析进报告（`wgcDiagnostics.idle.acceptedFpsMeanApprox` 等）。`scroll.rs` 把预期“no scrollable element under host”降到 debug，真实错误仍为 warn/error。

## 2. 根因证据

- 稳态 2–3 轮 MCP 为 4–15 ms，与 pipe 直连同量级；首调独有的一次性成本占 90% 以上：8 个 zod→JSON Schema（observe/paint/act/recall × in/out）首次约 66 ms；SDK `preloadSchemas()` 首次 28–50 ms；`createNewtypeMcpServer` 首次 ~13 ms、之后 ~0.2–1.5 ms。
- Round44 的 `memoizeStandardJsonSchema` 已覆盖 4 工具 8 schema；SDK 每次 stateless HTTP 请求新建 `McpServer` 并转换 schema，但命中 memo，稳态不是重复编译。SDK `tools/list` 响应约 53.7 KB，SSE 只 JSON.stringify 一次；没有可删的深拷贝。
- `newtype.observe` 冷路径在 runtime 内首调慢（首次 spotlight/revisions/clamp 约 9/6/12 ms，之后 <1 ms），主因 JIT/lazy；`desktop-window-probe.ts` 默认同步探测每次 ~1.7 ms（不含冷启动），`DwmGetWindowAttribute` 占大头。
- `NEWTYPE_MCP_RESULT_FORMAT` 默认 `dual` 将同一结果同时放 `content[0].text` 与 `structuredContent`；`structured` 已支持并可经 env 选择，本轮不改默认以免破坏旧客户端与 ADR-9 测试。
- 日志：WGC 诊断来自 `tracing::info!`（`sense.rs:757-768`，仅 `NEWTYPE_WGC_DIAG` 存在时启用），tracing-subscriber 默认 writer 是 **stdout**，脚本原来只接 stderr 且强制 `RUST_LOG='warn'`；双重阻断导致 `stderrTail` 为空。scroll 噪音来自 `scroll.rs:960-965` 的 `eprintln!`（绕过 tracing），`ensure_scroll_subscription` 有 30 s/hwnd TTL，所以存活窗口每 30 s 重复一条。

## 3. 本 PR 的改动

- `runtime/src/mcp-transport.ts`：新增 `prewarmNewtypeMcpPaths(runtime, options)` —— `preloadSchemas()`；建临时 `McpServer` 触发 4 工具 input/output JSON-Schema 转换；用 throwaway `NewtypeRuntime` 跑两次 `observe`、一次 `recall`、`jsonToolResult` 与 Standard Schema validate（不触碰调用方 runtime 状态、不写 SLA ring）。`startNewtypeMcpHttpServer` 默认 `prewarm !== false`：在 `listen` 返回前自请求 `initialize`(2025-06-18) 与 `tools/list`；新增 `prewarm?: boolean` 支持关闭（`prewarm:false` 不发 loopback 预热请求）。预热 best-effort，5 s abort，失败不阻塞、不改响应/校验。
- `runtime/src/bridge.ts`：`BARE_OBSERVE_DESKTOP_CACHE_TTL_MS = 250`，`observe` 在无显式 candidates 且 `sceneCandidates` 为空时复用最近一次 `bareObserveDesktopProbe` 结果；TTL 到期或 `resetTransientState()` 后刷新。仅默认 probe 结果被缓存，fail-soft/显式 candidates 权威性保持不变。
- `native/win-layer1/scripts/idle-spin-diagnostic.mjs`：stdout 设为 pipe、捕获 `stdoutTail`；检测 `NEWTYPE_WGC_DIAG`（大小写不敏感、按“是否设置”对齐 Rust `var_os`）；启用时用 `RUST_LOG=warn,win_layer1::sense::platform=info` 与 `NO_COLOR=1`；跨 chunk 按行解析 `wgc idle diagnostics`，输出 `wgcDiagnostics.windows[]` 与 `idle.{windowCount,acceptedFrames,acceptedFpsMeanApprox,acceptedFpsMinApprox,acceptedFpsMaxApprox}`；只有请求 diag 且捕获到 idle 窗口才使 `checks.wgcDiagnosticsCaptured` 为 true。
- `native/win-layer1/src/scroll.rs`：预期的 no-scrollable 结果改 `tracing::debug!`；真实 `Ok(Err(e))` 为 `tracing::warn!`、panic 为 `tracing::error!`；仍受原 30 s/hwnd 去重约束，不改重试行为。
- 新增 `runtime/scripts/bench-mcp-observe.mjs` + package script `bench:mcp-observe`：纯 Node，顺序调 `initialize` → `tools/list` → `newtype.observe({})` → `newtype.recall({})`，记录每轮 HTTP 总耗时/响应字节，第一轮与 steady 分开；`--json` 输出机器可读结果。
- 新增 `runtime/test/mcp-startup-prewarm.test.ts`（prewarm 幂等、独立 runtime 不被改动、HTTP startup 确实自热 initialize/tools-list 且不触发 tools/call/SLA ring、`prewarm:false` 无自热请求）；扩展 `runtime/test/observe-desktop-fallback.test.ts`（TTL 内不重复 probe、到期刷新）。

## 4. 前后对比（本机，同 harness，84f6376）

`bench-mcp-observe.mjs --rounds 3` 的 first 轮（冷首调）；after 取 3 次独立启动中位数；steady（第 2–3 轮）与 before 基本一致（噪声内）。

| method | before first (ms) | after first median (ms) | 降幅 | after range |
|---|---:|---:|---:|---:|
| initialize | 173.55 | 83.43 | 51.9% | 64.46 / 83.43 / 125.70 |
| tools/list | 97.74 | 13.04 | 86.7% | 8.85 / 13.04 / 15.99 |
| newtype.observe | 34.65 | 18.69 | 46.1% | 12.81 / 18.69 / 21.39 |
| newtype.recall | 11.38 | 5.85 | 48.6% | 5.50 / 5.85 / 10.43 |

注：after 的首次调用仍包含新 client 进程的 fetch/undici 冷 JIT 成本；before 的同 harness 首次值也低于用户报告值（同码不同机负载）。用户真机基线（584.0/121.64/103.77/36.37）与 before 173.55/97.74/34.65/11.38 都作为参考，未用不可复现的数字替代实测。

本地 WGC 可见性实测（`NEWTYPE_WGC_DIAG=1`、30 s）：`wgcDiagnostics.windows` 19 个；idle `windowCount=17`、`acceptedFrames=34`、`acceptedFpsMeanApprox=1`、min/max 1/1；`checks.wgcDiagnosticsCaptured=true`，`stderrTail` 长度为 0 但 `stdoutTail` 非空。此轮 CPU 读数为 0.339 CPU-s/s（带 diag；CPU 门禁 false），不带 diag 的一轮为 0.228 且 pass=true；宿主当轮负载高于用户给出的 0.141 基线。

## 5. 未采纳/后续

- 不把 `NEWTYPE_MCP_RESULT_FORMAT` 默认从 `dual` 改成 `structured`（旧客户端依赖 `content[0].text`；现有 env 可 opt-in）。若生产 client 支持 structuredContent，建议开启。
- token 估算/clamp 的重复 `JSON.stringify` 与 deep-copy 属进一步微优化，本轮未冒风险。
- 有状态 MCP session 或 stdio 可进一步消除每请求新建 `McpServer` 的 ~1–2 ms；涉及传输架构，未纳入本轮。
