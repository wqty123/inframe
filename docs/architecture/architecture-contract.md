# newtype 总体架构契约与接口规范（Architecture Contract v1）

> **ARCHIVED — 历史 DAG / 过渡规划文档（Archived banner，不再维护）**
> 本文为 v0.2 / 早期 DAG 与包级规划期的历史资料，仅作追溯保留，**原文不删、不再更新**；文中的旧 `@inframe/*` / `packages/*` 拓扑、旧 IPC 草案与“规划中 / 待接线”状态**不代表当前实现或验收**。
> 当前基线 `origin/main @ cc1874d67c635b7ed65251ac053da45ea2b0a90d`（PR `#389`–`#400` 已合入）的架构与状态，请以 [`docs/architecture.md`](../architecture.md)、[`README.md`](../../README.md) 与 Issue [#374](https://github.com/wqty123/newtype/issues/374) 为准。

> **v1 / v0.2 主线对齐说明（Alignment Banner）**：当前主线已采用统一的双层布局（`runtime/` + `native/win-layer1/`），并由 `runtime/src/native-layer1.ts` 使用 Named Pipe **`\\.\pipe\newtype-layer1-v2`** 取代本文历史草稿中的 `\\.\pipe\inframe-v1-<pid>`。仓库中 `native/protocol/ipc-v1.schema.json` 仍保留作为历史协议参考。此外，`native/win-hook-driver/` 目前仅为头文件 / CMake 骨架（**`规划中 / 待接线`**），尚未实现真实进程注入或 IPC 接线。

本规范冻结 `newtype` 的全局分层边界、依赖方向（DAG）、错误码体系、能力协商与跨进程 IPC 契约。后续 P1–P5 所有 TypeScript 包与 Rust/C++ 原生驱动必须严格遵守本契约，**不允许跨层反向依赖或绕过接口的静默降级**。

## 1. 六边形分层与依赖 DAG

```text
Layer A: @newtype/core-types   （零依赖契约层：所有 Port、DTO、ErrorCode、IPC 信封）
           │
Layer B: Domain Engines        （纯逻辑与状态机，仅依赖 core-types，不碰任何 OS/DOM API）
         ├── @newtype/attention-bus
         ├── @newtype/trigger-router
         ├── @newtype/anchor-tracker
         ├── @newtype/surface-renderer
         ├── @newtype/policy-router
         ├── @newtype/agent-bridge
         └── @newtype/ledger-store
           │
Layer C: Orchestration         （@newtype/plugin-entry：生命周期状态机与依赖注入装配）
           │
Layer D: Host & Native Drivers （可替换适配器，实现 core-types 定义的 Port）
         ├── DSH / Chromium Host Adapter（P1）
         ├── native/win-layer1（WGC · GPU 脏矩形/NCC · DirectComposition，P2）
         └── native/win-hook-driver（规划中 / 待接线：头文件与 CMake 骨架，P3）
```

**三条硬规则**：
1. **依赖单向性**：Layer B 彼此之间默认零耦合，只通过 `@newtype/core-types` 通信，由 `@newtype/plugin-entry` 统一编排。
2. **端口与适配器分离**：任何涉及 DOM、SQLite、WGC、Win32、DXGI 或云端 HTTP 的实现都必须藏在 Port 接口背后，确保全链路可在无 UI / 无 GPU 环境下做确定性单测。
3. **显式失败（Result 契约）**：跨边界调用统一返回 `Result<T, NewtypeError>`，禁止吞掉异常或私自退回低深度渲染。

## 2. 统一错误码体系（`NewtypeErrorCode`）

| 域 | 错误码 | 含义与上层处理策略 |
|---|---|---|
| **Surface** | `TEXT_SURFACE_UNSUPPORTED` | 当前窗口/区域未实现可读写的 `TextSurface` |
| **Surface** | `DEPTH_UNSUPPORTED` | 请求的写入深度（L1–L4）超出该 Surface 的 `maxDepth`，交由 `Policy.fallbackChain` 显式决策 |
| **Hook / Safety** | `PROCESS_HOOK_BLOCKED_SAFETY` | 命中内核反作弊（EAC/BattlEye/Vanguard/ACE）或 Windows PPL 保护进程，**硬锁死进程注入** |
| **Hook / Safety** | `PROCESS_NOT_WHITELISTED` | 目标进程未在用户显式允许的 Hook 白名单内 |
| **Anchor** | `ANCHOR_LOST` | 锚点滚出视口、被遮挡或 GPU NCC 置信度连续跌破阈值，触发浮层淡出 |
| **Policy** | `POLICY_CONFLICT` | 多条持久 Policy 在同一作用域产生冲突，需按优先级裁决并可解释 |
| **Policy** | `POLICY_EXCLUDE_PROTECTED` | 目标命中硬排除保护集（如 `password_field` / `editable_input`），强制跳过 |
| **Agent** | `AGENT_ADAPTER_NOT_FOUND` / `AGENT_UPSTREAM_ERROR` | BYOK 适配器缺失或上游模型调用失败 |
| **IPC** | `IPC_DISCONNECTED` / `IPC_TIMEOUT` | 与 `newtype-daemon` 命名管道断开或超时 |

## 3. 能力声明与权限租约（Lease）

- 插件在 `plugin.manifest.json` 静态声明 `required` 与 `optional` 能力。
- 宿主在 `STARTING` 阶段颁发带 `sessionId`、`expiresAt` 与 `hostToken` 的能力租约（`CapabilityLease`）；句柄仅作对象标识，不充当凭证。
- 任何写操作（L3/L4 文本改写、OS 动作）必须附带当前有效租约，并在 `Ledger` 写入可回滚 diff。

## 4. TypeScript Core ↔ Native Daemon IPC 规范

- **传输层**：当前主线 `runtime/src/native-layer1.ts` 使用 Windows Named Pipe **`\\.\pipe\newtype-layer1-v2`**（取代历史草稿 `\\.\pipe\inframe-v1-<pid>`），每帧采用 4 字节大端长度前缀 + UTF-8 JSON-RPC 2.0 载荷。
- **显存零拷贝**：WGC 画面帧严禁跨进程传像素字节，仅通过 `GpuTextureRef` 传递共享句柄与 `LUID`。
- **Schema 文件**：`native/protocol/ipc-v1.schema.json` 仍保留在仓库中作为历史/参考契约。
