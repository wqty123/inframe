# inframe 通用双向桥梁架构设计（T3-Grade Universal Agent Bridge）

借鉴 `t3code` 作为跨 Agent 统一控制面（Control Plane）与桥梁的核心思想，`inframe` 不只是一套“屏幕浮层插件”，而是面向所有 Agent 的**双向屏幕桥梁**：既能像 `t3code` 一样统一驱动用户本机已登录的任意 Agent，也能作为标准 **MCP Tool Server** 被任意外部 Agent 当作“屏幕之眼 + 注意力感知 + 就地渲染工具”调用。

## 1. 双向桥梁拓扑

```text
                       ┌──────────────────────────────────────────────────┐
                       │  外部任意 Agent（DSH / Codex / Claude Code /     │
                       │  Gemini CLI / OpenCode / ACP / 本地模型）         │
                       └───────────┬──────────────────────────▲───────────┘
                                   │                          │
            方向 A：Inbound（作为工具被调用）        方向 B：Outbound（主动驱动任意 Agent）
         @inframe/mcp-server (stdio / 127.0.0.1)     @inframe/agent-bridge (ACP / CLI / HTTP)
         - inframe_get_attention_context             - 统一 ProviderAdapter（免重售 token）
         - inframe_render_frame                      - 同一 Frame 内热切换 Provider / 任务交接
         - inframe_apply_policy / revoke             - 订阅/本地登录态直接复用
                                   │                          │
                       ┌───────────▼──────────────────────────┴───────────┐
                       │      inframe Control Plane（Event-Sourced）       │
                       │  Command → Decider → LedgerEvent → Projector     │
                       │  · 单一所有者租约（DaemonOwnerLease，防 DB 损坏）   │
                       │  · 宿主强控权限模式（Observe / Ask / Routine）     │
                       └───────────────────────────┬──────────────────────┘
                                                   │ Named Pipe + 显存共享句柄
                       ┌───────────────────────────▼──────────────────────┐
                       │   Layer 1 感知与渲染层（Attention · Anchor · L1–L4）│
                       └──────────────────────────────────────────────────┘
```

## 2. 四项核心工程优化

1. **双向适配，零生态锁定**：
   - **作为工具存在（`@inframe/mcp-server`）**：任何支持 MCP 的 Agent（含 `t3code`、Claude Code、Codex、DSH、Cursor、Gemini CLI）只需挂载 `inframe` MCP Server，就能立刻获得“读取用户此刻视线/指针关注块”、“在空白处渲染透明 SVG/HTML”、“下发全局中文 Policy”与“空间召回历史”等标准工具。
   - **作为桥梁驱动（`@inframe/agent-bridge`）**：优先对接 **ACP（Agent Client Protocol）** 与本机 CLI/HTTP 适配器，直接驱动用户已经登录的订阅或本地模型，不碰用户凭证，且支持在同一个 Frame 对话中途无缝切换 Provider（例如先用本地小模型快速拆解，再一键交给 Codex/Claude 深度推导）。
2. **宿主侧强制权限围栏（防 Agent 越权自批）**：
   - 借鉴安全桥梁设计，权限模式（`observe_only` / `ask_before_acting` / `allow_routine_actions`）由 `inframe` 宿主独立持有。
   - 外部 Agent 经 MCP 调用写屏、下发 Policy 或执行 OS 动作时，**严禁通过 MCP 修改权限模式或批准自己的待审请求**；未获批准时显式返回 `APPROVAL_REQUIRED`，由屏幕就地微卡片交由用户一键放行。
3. **事件溯源控制面（Event-Sourced Control Plane）**：
   - 所有来自快捷键、注意力调制、MCP 工具调用与 Provider 流式输出的变更都先转为 `BridgeCommand`，经纯函数 `Decider` 校验后追加为不可变 `LedgerEvent`，再由 `Projector` 投影到 `SurfaceRenderer` 与 `PolicyRouter`。
   - 任何时刻可确定性回放、一键撤销 L3 改写、并在崩溃重启后安全恢复。
4. **单所有者数据目录租约与仅回环监听**：
   - 本地 SQLite Ledger 与原生守护进程强制绑定单实例 `DaemonOwnerLease`（Fail-Fast 锁），避免多 Agent 同时拉起 `inframe` 导致数据库损坏。
   - 本地桥接 RPC 严格仅绑定 `127.0.0.1` + 私有配对令牌，拒绝跨源请求与公网暴露。
