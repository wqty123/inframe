# newtype 插件详细工程设计（v0.2）

> **ARCHIVED — 历史 DAG / 过渡规划文档（Archived banner，不再维护）**
> 本文为 v0.2 / 早期 DAG 与包级规划期的历史资料，仅作追溯保留，**原文不删、不再更新**；文中的旧 `@inframe/*` / `packages/*` 拓扑、旧 IPC 草案与“规划中 / 待接线”状态**不代表当前实现或验收**。
> 当前基线 `origin/main @ cc1874d67c635b7ed65251ac053da45ea2b0a90d`（PR `#389`–`#400` 已合入）的架构与状态，请以 [`docs/architecture.md`](../architecture.md)、[`README.md`](../../README.md) 与 Issue [#374](https://github.com/wqty123/newtype/issues/374) 为准。

> **v1 / v0.2 主线对齐说明（Alignment Banner）**：当前主线已采用统一的双层布局（`runtime/` + `native/win-layer1/`），并由 `runtime/src/native-layer1.ts` 使用 Named Pipe **`\\.\pipe\newtype-layer1-v2`** 取代本文历史草稿中的 `\\.\pipe\inframe-v1-<pid>`。仓库中 `native/protocol/ipc-v1.schema.json` 仍保留作为历史协议参考。此外，`native/win-hook-driver/` 目前仅为头文件 / CMake 骨架（**`规划中 / 待接线`**），尚未实现真实进程注入或 IPC 接线。

**定位**：以独立、Agent 无关的全新插件形态实现 `newtype`（OS 屏幕层之上的 Layer 1 伴生交互层），支持通过统一适配器接入 DSH、Codex、本地模型等任意 BYOK Agent。

## 1. 仓库与模块拓扑

采用 Monorepo 分层解耦，确保 P1（浏览器内 MVP）与 P2–P4（Windows 原生 Layer 1 + 进程驱动）共享同一套协议与类型契约：

| 路径 | 职责 | 交付阶段 | 
| ----- | ----- | ----- | 
| `plugin.manifest.json` | 插件元数据、能力声明、权限边界、生命周期入口 | P1 | 
| `packages/core-types/` | 零依赖 TypeScript 协议与数据结构契约（唯一真相源） | P1 | 
| `packages/attention-bus/` | 注意力采集、滑动窗口衰减、`hover ∩ gaze` 融合与权重计算 | P1（hover）/ P4（gaze） | 
| `packages/trigger-router/` | 无冲突保留键、谓词求值器、进程黑名单与静音管理 | P1 | 
| `packages/surface-renderer/` | 透明 HTML/SVG 浮层、空白区像素熵避让、样式继承、流式渲染与防伪微标 | P1 | 
| `packages/agent-bridge/` | BYOK 适配器接口（DSH / Codex / OpenAI-Compatible / Local） | P1 | 
| `packages/ledger-store/` | 本地 SQLite Append-Only 台账、内容寻址翻译缓存与空间/时间召回索引 | P1 | 
| `packages/policy-router/` | 自然语言 Policy 编译器、`exclude` 保护集、显式 `fallbackChain` 与快慢双通道调度 | P3 | 
| `native/win-layer1/` | Rust/C++ Windows 原生守护进程：WGC 显存零拷贝、GPU 脏矩形与 NCC 跟随、DirectComposition 透明穿透窗体 | P2 | 
| `native/win-hook-driver/` | 白名单 L3/L4 驱动（**`规划中 / 待接线`**：目前仅为头文件 / CMake 骨架）：DXGI `Present`、DirectWrite/GDI Hook、Unity/Unreal 文本钩子与反作弊/PPL 安全探测器 | P3 | 

## 2. 插件清单与生命周期契约

### 2.1 `plugin.manifest.json` 规范

插件必须静态声明所需能力与安全边界，宿主在加载期完成校验，运行期绝不静默越权：

```json
{
  "id": "newtype.screen-layer",
  "version": "0.2.0-draft",
  "displayName": "newtype",
  "runtime": {
    "lifecycle": "bound_to_agent",
    "entry": "dist/plugin-entry.mjs",
    "nativeDaemon": "native/win-layer1/newtype-daemon.exe"
  },
  "capabilities": {
    "required": [
      "surface.overlay.transparent",
      "input.hotkey.non_conflicting",
      "storage.local.sqlite",
      "agent.bridge.stream"
    ],
    "optional": [
      "capture.wgc.gpu_texture",
      "attention.hover_dwell",
      "attention.gaze_stream",
      "surface.text.dom_write",
      "surface.text.process_hook_whitelist"
    ]
  },
  "privacy": {
    "attentionLocalOnly": true,
    "indicatorAlwaysVisibleWhenActive": true,
    "telemetry": "none"
  }
}
```

### 2.2 生命周期状态机

| 状态转换 | 触发条件 | 必须完成的原子动作 | 
| ----- | ----- | ----- | 
| `STOPPED → STARTING` | 宿主 Agent 启动 | 加载 manifest、校验权限、拉起本地 SQLite Ledger 与快通道服务、挂载无冲突保留键 | 
| `STARTING → ACTIVE` | Layer 1 与宿主握手完成 | 显示极小常驻状态微标、启动 Attention Bus 与 Trigger Router | 
| `ACTIVE → PAUSED` | 用户一键静音或命中全屏竞技游戏黑名单 | 暂停触发器与视觉采集、保持已有状态不销毁 | 
| `ACTIVE / PAUSED → STOPPING` | 宿主 Agent 停止 | 立即终止全部 Policy、按 Ledger diff 回滚 L3 DOM/文本改写、安全脱钩所有白名单进程 Hook、销毁浮层窗体、刷盘 SQLite | 

## 3. 进程间通信（IPC）与协议设计

Layer 1 插件主体（TypeScript/Node）与 Windows 原生守护进程（`newtype-daemon`）之间当前主线使用 **本地 Named Pipe `\\.\pipe\newtype-layer1-v2`**（由 `runtime/src/native-layer1.ts` 连接，取代历史草稿 `\\.\pipe\inframe-v1-<pid>`）+ 长度前缀 JSON-RPC / 二进制帧头通信；`native/protocol/ipc-v1.schema.json` 仍保留作为参考契约。显存纹理只传共享句柄（`HANDLE` / `LUID`），禁止跨进程拷贝原始像素帧。

| 通道方向 | 消息类型 | 频率 | 延迟预算 | 
| ----- | ----- | ----- | ----- | 
| `Daemon → Core` | `attention.event`（指针/滚轮/焦点/眼动） | 30–60Hz（本地聚合后推送） | < 4ms | 
| `Daemon → Core` | `anchor.rect_update` / `anchor.lost` | 60Hz（仅在锚点位移时发送） | < 2ms | 
| `Daemon → Core` | `dirty_tiles.batch`（变更区块文本/OCR 增量） | 事件驱动 + 150ms 去抖 | < 15ms | 
| `Core → Daemon` | `anchor.create` / `anchor.release` | 按 Frame 创建/销毁 | < 5ms | 
| `Core → Daemon` | `surface.render_frame` / `surface.patch_text` | 流式增量 | < 8ms | 
| `Core → Daemon` | `hook.attach` / `hook.detach` | 仅白名单进程显式授权时（`规划中 / 待接线`） | < 20ms | 

## 4. 核心子系统详细设计

### 4.1 Attention Bus 与关注点权重算法

1. **滑动窗口与指数衰减**：每个目标 `Ref` 的有效关注权重由停留时长与回视次数共同决定，按时间半衰期 $\tau = 8\text{s}$ 衰减：

$$
W(r, t) = \alpha \cdot \min\left(\frac{\text{dwellMs}(r)}{3000},\ 1.5\right) + \beta \cdot \text{regressCount}(r) + \gamma \cdot \mathbb{I}(\text{hover} \cap \text{gaze})
$$

2. **噪声过滤**：`hover` 速度高于阈值（扫过而非停驻）直接丢弃；`gaze` 置信度低于 `0.65` 时不参与求交。

3. **持续调制闭环**：当用户已打开一个 Frame（如 PDF 公式图示）且注意力在图示内某子节点停留超过 `1200ms` 时，Attention Bus 发射 `frame.node_focus` 事件，由 Agent Bridge 仅对该子节点增量流式展开下一层；若注意力离开锚点与浮层联合包围盒超过 `4000ms` 且未固定，浮层平滑淡出并保留空间召回圆点。

### 4.2 三级混合锚定（AnchorTracker）与 GPU 对齐

1. **Tier 1（结构直连）**：浏览器内记录 `(url, generation, domSelector, textFingerprint)`；原生 Win32 监听 `EVENT_OBJECT_LOCATIONCHANGE`。

2. **Tier 2（输入预判）**：`RawInput` 捕获 `WM_MOUSEWHEEL` 增量 $\Delta y$，按目标窗口当前 DPI 与滚轮步长系数立即预测新 `rect`，在 16ms 帧周期内零等待更新浮层坐标。

3. **Tier 3（GPU 零拷贝对齐）**：

   * WGC 直接产出 `ID3D11Texture2D`，锚定瞬间在显存中截取锚点边缘高梯度特征区（64×64 灰度 patch）。

   * 每帧由 Direct3D11 Compute Shader 在上次位置上下左右 ±120px 范围内执行归一化互相关（NCC）搜索，输出亚像素偏移 $(\Delta x, \Delta y)$ 与峰值置信度 `conf`。

   * 若 `conf < 0.72` 连续 3 帧，判定目标被遮挡或滚出视口，触发 `anchor.lost`。

### 4.3 四层削峰与 PolicyRouter（零额外 API 消耗）

1. **GPU 脏矩形分块哈希**：Compute Shader 将屏幕划分为 64×64 tile 计算快速哈希，仅把哈希变化的 tile 合并为最小外接脏矩形交给 OCR/提取层。

2. **SQLite 内容寻址缓存**：表 `transform_cache` 以 `(normalized_text_hash, source_lang, target_lang, policy_id)` 为复合主键，命中后 0ms 直接返回并跳过推理。

3. **快慢双通道路由表**：

| 任务类型 | 路由目标 | 触发方式 | 外部 API 消耗 | 
| ----- | ----- | ----- | ----- | 
| 实时翻译 / 术语替换（场景 B/C） | 本地快通道（WinRT OCR / PaddleOCR + 本地 NMT / 1.5B–4B 量化模型） | Policy 驱动 + 150ms 去抖批量 | **0** | 
| 上下文裁剪 / System One 意图分类 | 本地小模型 + 约束 JSON 解码 | 触发器 / 注意力驱动 | **0** | 
| 论文公式图示 / 复杂问答 / OS 动作（场景 A/D） | BYOK 慢通道（DSH / Codex / 用户指定模型） | 显式保留键触发 | 仅锚点块 + 最小邻域 | 

4. **默认 `exclude` 保护集**：Policy 编译器强制注入不可被口语意外覆盖的安全排除项（`password_field`、`editable_input` 默认硬排除；`code_block`、`ide_editor`、`terminal`、`math_formula` 默认排除，仅在用户显式说出“连代码一起翻”时放开）。

### 4.4 进程级 Hook（L3/L4）与反作弊/PPL 安全围栏

> 当前 `native/win-hook-driver/` 为头文件 / CMake 骨架，状态：**`规划中 / 待接线`**。

1. **安全探测器（Hard Safety Gate）**：在尝试任何进程级接入前，`SafetyInspector` 执行三项强制检查：

   * 检测系统已加载驱动列表与目标进程模块列表，命中已知内核反作弊（EAC、BattlEye、Vanguard、ACE、nProtect）时**硬锁死进程注入**。

   * 查询目标进程保护级别（`PROCESS_PROTECTION_LEVEL_INFORMATION`），命中 PPL（Protected Process Light，如 DRM 播放器、安全控件）时**硬锁死进程注入**。

   * 仅当目标命中用户显式允许的白名单（单机游戏、指定桌面软件）且通过安全检查，才允许加载对应驱动；否则显式返回 `PROCESS_HOOK_BLOCKED_SAFETY`，由上层 `Policy.fallbackChain` 决定退回只读 WGC 重绘或暂停。

2. **L4 文本栈防溢出机制**：Hook `DirectWrite`（`IDWriteFactory::CreateTextLayout` / `DrawGlyphRun`）或 GDI（`ExtTextOutW`）替换文本时，联动测量译文宽度与原布局框宽度比 $r = W_{\text{zh}} / W_{\text{orig}}$；若 $r > 1.0$，在 `fitBox: true` 下自动按 $1/r$ 微缩字号（下限不低于原字号 75%）或启用紧凑字距，避免截断或溢出按钮边界。

### 4.5 渲染层（Surface Renderer）空白区避让算法

1. 将当前视口划分为 16×16 粗粒度网格，基于显存帧或 DOM 包围盒计算每个格子的占用率与像素边缘密度（梯度熵）。

2. 从锚点矩形出发，按 **右 → 下 → 左 → 上** 的优先级搜索能容纳目标 Frame 尺寸且平均熵最低的连续空白区域。

3. 采样空白区四周边缘像素的平均亮度 $L$ 与主色，自动设置透明底色与高对比度文字颜色（WCAG 对比度 $\ge 4.5:1$），并叠加极细的宿主防伪标识边线。

### 4.6 Ledger 本地数据库 Schema（SQLite）

所有数据仅存本地 `%LOCALAPPDATA%\newtype\ledger.db`，支持一键清空：

```sql
CREATE TABLE ledger_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  kind TEXT NOT NULL, -- 'attention_snap' | 'frame_open' | 'frame_close' | 'policy_set' | 'policy_revoke' | 'action_exec' | 'surface_diff'
  anchor_fingerprint TEXT,
  payload_json TEXT NOT NULL
);

CREATE TABLE spatial_recall_index (
  anchor_fingerprint TEXT PRIMARY KEY,
  app_name TEXT NOT NULL,
  page_url TEXT,
  last_rect_json TEXT NOT NULL,
  summary TEXT NOT NULL,
  last_event_id INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE transform_cache (
  text_hash TEXT NOT NULL,
  target_lang TEXT NOT NULL,
  policy_id TEXT NOT NULL,
  translated_text TEXT NOT NULL,
  depth_used INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (text_hash, target_lang, policy_id)
);
```

## 5. P1 MVP 实施拆解（2 周验证闭环）

P1 直接以独立插件形态挂载到 DSH / Chromium 宿主（复用 `dsh-browser` 已验证的 slot 与 overlay 模式），打通 **场景 A（网页/PDF）+ 场景 E（空间圆点召回）+ 场景 F（BYOK 启停）**：

1. **Week 1（感知 + 避让渲染闭环）**：完成 `packages/core-types`、`packages/attention-bus`（`hover dwell` + 滚动停顿加权）、`packages/trigger-router`（`Alt+Space` + 右键菜单合并）与 `packages/surface-renderer`（DOM 空白区避让算法 + 背景色采样 + 流式 HTML/SVG 渲染）。

2. **Week 2（BYOK 桥接 + 隐形召回与指标埋点）**：完成 `packages/agent-bridge`（先接 DSH 与通用 OpenAI-Compatible 适配器）、`packages/ledger-store`（SQLite 落盘与空间微光圆点续聊），并接入核心指标统计（操作步数、避让不遮挡率、误触发率、TTFT、单次 Token 消耗）。
