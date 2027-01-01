# newtype 深度系统工程规范（Deep-Dive Systems Engineering）

> **ARCHIVED — 历史 DAG / 过渡规划文档（Archived banner，不再维护）**
> 本文为 v0.2 / 早期 DAG 与包级规划期的历史资料，仅作追溯保留，**原文不删、不再更新**；文中的旧 `@inframe/*` / `packages/*` 拓扑、旧 IPC 草案与“规划中 / 待接线”状态**不代表当前实现或验收**。
> 当前基线 `origin/main @ cc1874d67c635b7ed65251ac053da45ea2b0a90d`（PR `#389`–`#400` 已合入）的架构与状态，请以 [`docs/architecture.md`](../architecture.md)、[`README.md`](../../README.md) 与 Issue [#374](https://github.com/wqty123/newtype/issues/374) 为准。

本文档结合 **Agent Client Protocol (ACP) v1**、**Windows DWM / WGC 合成器机制**、**DirectWrite 不可变排版管线** 与 **Horvitz 注意力效用决策理论**，把 `newtype` 最容易在底层踩坑的四个工程关键路径一次写透。

> **主线对齐说明（Alignment Banner）**：主线已收敛为统一的双层布局：`runtime/`（`@inframe/runtime`）+ `native/win-layer1/`。历史文档中的 `@inframe/attention-bus` 已收敛至 `runtime/src/attention.ts` 与 `runtime/src/gaze-sidecar.ts`，`@inframe/live-copilot` 已收敛至 `inframe.paint`（`runtime/src/overlay.ts`）与 `inframe.act`；`native/win-hook-driver/` 当前仅为头文件 / CMake 骨架（**`规划中 / 待接线`**）。

## 1. ACP + MCP 统一双向握手协议

参考 [Agent Client Protocol (ACP) v1](https://agentclientprotocol.com/protocol/v1/transports) 与 [ACP & MCP 关系规范](https://agentclientprotocol.com/get-started/related-protocols)：

- **传输层铁律**：本地子进程 Agent 采用 `stdio` 传输 UTF-8 JSON-RPC 2.0 消息，**严格按单个换行符 `\n` 分隔且消息体内禁止包含未转义换行符**；`stdout` 只允许合法 ACP 帧，日志必须走 `stderr`。远程 Agent 走 Streamable HTTP / WebSocket。
- **一次握手打通双向桥梁**：ACP 规范原生支持 Client 在调用 `session/new` 时把用户配置的 MCP Server 列表传给 Agent。因此 `inframe` 启动任意 ACP Agent（Codex、Claude Code、OpenCode、Gemini CLI、DSH 等）时，直接把自身的 `@newtype/mcp-server` 注入 `session/new.mcpServers`：
  1. `inframe` 通过 ACP 控制面驱动 Agent（发上下文、流式收回复、处理权限请求、热切换 Provider）。
  2. 该 Agent 自动连回 `@newtype/mcp-server`，主动调用 `inframe.observe` / `inframe.paint` / `inframe.act` / `inframe.recall` 通用 MCP 原语（由 `runtime/src/overlay.ts` 与 `runtime/src/executor.ts` 承接）。

## 2. Windows Layer 1 捕获自循环防呆（`WDA_EXCLUDEFROMCAPTURE`）

在 Windows 上同时运行 `Windows.Graphics.Capture`（WGC）与透明置顶浮层时，存在一个致命工程陷阱：**如果不做捕获排除，WGC 会把 `newtype` 自己画的中文译文/图示拍进去，再喂给 OCR、脏矩形哈希和 GPU NCC 对齐，导致画面抖动和无限重译死循环。**

- **标准解法**：对 `newtype` 自己的浮层窗口调用 Win32 API：
  ```cpp
  SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE); // 0x00000011
  ```
  DWM 合成器会在物理显示器上正常绘制浮层给用户看，但在所有走合成器的屏幕捕获（WGC、OBS、会议共享）中**完全剔除该浮层，直接透出下层真实应用像素**。
- **四个必做工程守卫**：
  1. **系统版本硬校验**：`WDA_EXCLUDEFROMCAPTURE` 仅在 **Windows 10 2004（Build 19041）及以上**生效；旧版本上调用可能不报错但静默退化为 `WDA_MONITOR`（捕获画面出现黑块），必须在启动时检测 OS Build 并在不满足时显式报错。
  2. **四项窗口属性正交配置**：捕获排除（`WDA_EXCLUDEFROMCAPTURE`）、点击穿透（`WS_EX_LAYERED | WS_EX_TRANSPARENT`）、置顶（`HWND_TOPMOST`）和隐藏任务栏/Alt+Tab（`WS_EX_TOOLWINDOW`）彼此独立，缺一不可。
  3. **HWND 重建重挂**：窗口句柄重建或 DPI 变更重置表面后必须重新断言 `SetWindowDisplayAffinity` 并检查返回值。
  4. **诚实边界**：该标志仅作用于 DWM 合成器路径，不隐藏进程本身，也无法绕过硬件 HDMI 采集卡。

## 3. L4 DirectWrite 不可变对象替换方案（`规划中 / 待接线`）

根据 Microsoft DirectWrite 设计规范，`IDWriteTextLayout` 一旦创建，**其内部文本内容不可原地修改**（必须销毁重建）。如果在渲染循环里每帧重建 layout，会导致严重 CPU 抖动。

因此 `native/win-hook-driver`（当前为头文件 / CMake 骨架，**`规划中 / 待接线`**）的 L4 DirectWrite 驱动采用**双点协同 + 弱缓存映射**：

1. **创建点拦截（`IDWriteFactory::CreateTextLayout`）**：
   - 在程序首次创建文本布局时拿到干净的 `UTF-16` 原文、`maxWidth`、`maxHeight` 与 `IDWriteTextFormat`。
   - 先查本地 `transform_cache`（0ms 命中则直接用译文构造 layout，并按宽度比 $r = W_{\text{zh}} / W_{\text{orig}}$ 在 `fitBox: true` 下微缩字号防止截断）；未命中则先放行原文，同时异步派发本地快通道翻译。
2. **绘制点映射（`ID2D1RenderTarget::DrawTextLayout`）**：
   - 维护一张进程内缓存表 `HashMap<IDWriteTextLayout*, TranslatedLayoutEntry>`（带 COM 引用计数与 `Release()` 挂钩防悬空指针）。
   - 异步翻译完成后生成对应中文 `IDWriteTextLayout` 写入缓存并触发窗口局部重绘（`InvalidateRect`），下一帧 `DrawTextLayout` 直接替换绘制，**零每帧重建开销、自带原版 ClearType 抗锯齿与阴影**。

## 4. Horvitz 注意力打断效用模型（`NEVA = EVTA - ECA`）

参考 Eric Horvitz《*Attention-Sensitive Alerting*》（UAI 1999），将 System One（P4 主动触发）的决策做成严格可验证的效用计算（主线已收敛至 `runtime/src/attention.ts` 与 `runtime/src/gaze-sidecar.ts`，替代早期规划中的 `@newtype/attention-bus/src/utility.ts`）：

1. **期望打断成本（Expected Cost of Alerting, ECA）**：

$$\text{ECA}(A_i) = \sum_j C_a(A_i, F_j)\, p(F_j \mid E_a)$$

其中 $F_j$ 为用户的注意力状态分布（如 `deep_focus`、`reading_dwell`、`hesitating_regress`、`idle_browsing`），$A_i$ 为呈现方式。
2. **净期望价值（Net Expected Value of Alert, NEVA）**：

$$\text{NEVA} = \text{EVTA} - \text{ECA}(A_i)$$

只有当 $\text{NEVA} > 0$ 时才允许主动呈现。
3. **与 `newtype` 渲染形态的直接联动**：Horvitz 明确指出，**需要用户手动关闭的模态弹窗打断成本 $C_a$ 极高，而在周边空白处轻柔浮起、移开视线即自动淡出的提示 $C_a$ 极低**。因此 `newtype` 的主动建议默认采用 `ambient_blank_space`（空白区透明淡入淡出）而非弹窗，将打断成本压到最低，并由 Ledger 持续记录用户的接受/忽略反馈来在线校准成本权重。
