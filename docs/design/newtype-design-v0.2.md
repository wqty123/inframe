# newtype 设计书

> **ARCHIVED — 历史 v0.2 设计书（Archived banner，不再维护）**
> 本文为 v0.2 工程深化版历史设计资料，仅作追溯保留，**原文不删、不再更新**；其中的阶段计划与旧命名不代表当前实现或验收。
> 当前基线 `origin/main @ cc1874d67c635b7ed65251ac053da45ea2b0a90d`（PR `#389`–`#400` 已合入）；当前结构与状态请以 [`docs/architecture.md`](../architecture.md) 与 [`README.md`](../../README.md) 为准。

**版本** v0.2（工程深化版） · **状态** 核心场景与关键架构收敛，准备切入 P1 原型

**一句话**：agent 一启动，屏幕之上就多一层——指向哪就对哪说话，用什么 agent 都行，结果就地长出来，屏幕永远只有实时画面。

## 1. 背景与定位

### 1.1 三个问题与三个判断

1. **交互形态固化**：从对话框到侧栏，聊天记录始终被推到前台占屏，“和 AI 说话”仍是离开当前工作流去访问另一个窗口的行为。

2. **非文本信号被丢弃**：指针停留、视线注视、滚动停顿、回视等“使用者当下关注哪里”的高密度信号从未进入输入管线。

3. **能力按应用切碎**：同一套能力（翻译、解释、改写）被迫按 N 个应用 × M 个插件重复实现。

由此确立 **newtype** 的定位：**OS 屏幕层（Layer 0）之上的 agent 运行时伴生层（Layer 1）**。用户只需带四样东西——**一个 agent、一个 key、装上插件、启动**；agent 启动时 Layer 1 就位，agent 停止时层、Policy 与所有进程挂钩干净卸载。

| 不是 | 是 | 
| ----- | ----- | 
| 一个新的 agent | **agent 无关的交互总线**：Codex、DSH、本地模型装上适配器即共享同一套屏幕交互 | 
| 聊天框或浮窗问答 | **无固定输入框的就地层**：没有常驻侧栏输入框，没有居中模态弹窗 | 
| 单一翻译器 | 翻译只是第一个高频验证的 Policy 变换，本质是通用屏幕读写与渲染层 | 
| 窗口管理器或新 OS | 不替换任何系统 shell 组件，不重排下层布局，只叠加在屏幕之上 | 

### 1.2 六条核心设计原则（v0.2 修订）

1. **指向即上下文（Deictic Reference）**：指针与注意力落点即默认指代对象。

2. **就地（In-Place）**：就地触发、就地流式渲染、不切窗口、不重排原内容。

3. **状态全隐、画面常新**：历史与操作轨迹全部沉入后台 Ledger；屏幕只呈现实时画面，**可召回但不可见**。

4. **世界状态可见，agent 状态可隐**：用户需承担后果的操作与权限状态必须显式可见。

5. **能力显式、策略显式、拒绝静默降级**：底层 `TextSurface` 逐项声明读写深度并严格报错；降级行为只能由上层 `Policy` 或用户通过 `fallbackChain` 显式授权，并在 UI 标明当前深度。

6. **本地优先、开源；注意力本地计算、明示可见、可关闭——它是信号，不是命令**：高频视觉管线与注意力计算全部在本地闭环，不上传原始注意力轨迹，支持一键关闭与常驻指示；注意力潜移默化调制上下文、时机与输出形态。

## 2. 层次模型与核心对象

```mermaid
flowchart TB
  U["用户（仅见实时画面）"]
  subgraph L1["newtype 层（Layer 1 · 随 Agent 生命周期存在）"]
    direction TB
    TR["Trigger Router（无冲突保留键 + 谓词）"]
    AT["AnchorTracker（DOM/UIA · 输入预判 · GPU 光流）"]
    PR["PolicyRouter（脏矩形 · 本地缓存 · 快慢双通道）"]
    SR["Surface Renderer（透明浮层 / SwapChain 同帧渲染）"]
    AB_BUS["Attention Bus（第一等连续输入）"]
    S1["System One（注意力决策 · 意图路由 · 效用函数）"]
    AB["Agent Bridge（BYOK 适配器）"]
    LG["Ledger（隐藏 Append-Only 台账）"]
  end
  subgraph L0["OS 屏幕层（Layer 0 · 原样不动或白名单级 L3/L4 驱动）"]
    CAP["只读捕获：WGC 显存帧 / UIA / DOM"]
    HOOK["白名单进程驱动：DXGI Present / DirectWrite / 引擎 Hook"]
  end
  U <--> SR
  U --> TR
  U --> AB_BUS
  AB_BUS --> S1
  TR --> S1
  S1 --> AB
  S1 --> PR
  AT <--> SR
  PR --> SR
  AB --> SR
  PR --> LG
  AB --> LG
  CAP --> AT
  CAP --> PR
  SR --> HOOK
```

| 对象 | 定义 | 生命周期 | 
| ----- | ----- | ----- | 
| **Agent** | 用户自带的模型或运行时（DSH / Codex / 本地模型），BYOK 接入 | 用户启停 | 
| **Layer** | 屏幕之上的伴生交互层 | 严格等于 Agent 生命周期 | 
| **Trigger** | 事件流上的布尔谓词（无冲突保留键 + 指针/注意力条件） | 常驻监听 | 
| **AttentionState** | 连续更新的用户关注点、停留热力图与指代置信度 | 随 Layer 本地实时计算 | 
| **AnchorHandle** | 三级混合锚定句柄（`dom-node` / `a11y-element` / `visual-patch`） | 随 Frame 或 Policy 区块存在 | 
| **Frame** | 锚定在对象上的一次性就地交互与渲染面 | 打开 → 流式 → 收起/归档 | 
| **Policy** | 由自然语言编译的持久规则，带 `scope`、`exclude` 与 `fallbackChain` | 创建 → 生效 → 撤销/随 Agent 停止 | 
| **TextSurface** | 屏幕可读写的文字面（DOM / UIA / OCR / 进程文本栈 / 引擎） | 由对应驱动提供 | 
| **PolicyRouter** | 负责脏矩形差值、本地缓存与快慢双通道调度的执行引擎 | 随 Layer 常驻 | 
| **System One** | 基于注意力与上下文的低延迟类型化概率判定层 | 随 Layer 常驻 | 
| **Ledger** | 本地 append-only 事件日志（注意力、意图、缓存、diff、历史会话） | 持久化存储，后台隐藏 | 

## 3. 六大必达场景的端到端实现方案

以下六个目标场景均为硬性交付目标，设计上已打通各自的捕获、跟随、成本与渲染闭环。

### 场景 A：读 PDF 论文（空白处透明图示 + 60fps 跟随）

1. **触发与指代**：用户将视线或指针停在论文某段落或公式上，触发注意力谓词 `and(gazeDwell(R, 2000), key('Alt+Space'))`（无眼动设备时退化为 `and(hoverDwell(R, 300), key('Alt+Space'))`；只看不按不动，一按就错由注意力定住“这个”）。

2. **上下文装配**：`ContextBuilder` 结合 `AttentionState` 中的 `contextWeight`（停留更久、回视次数更多的公式权重更高），优先通过 PDF/DOM 树提取该块文本与邻近公式；若 PDF 为纯画布或扫描件，直接从 WGC 显存纹理裁切锚点周围局部区域送入本地 OCR/公式提取或视觉模型。

3. **空白区避让与风格继承**：`Surface Renderer` 扫描锚点四周的像素方差，自动定位低方差空白区（页边距或段间留白），采样周边底色、亮度和主字体颜色，生成透明底、高对比度且融入版面的 HTML/SVG 图示，**下层页面零重排**。

4. **持续调制与稳定跟随**：创建 `AnchorHandle`（网页 PDF 优先绑定节点，桌面 PDF 阅读器启用 **RawInput 滚轮预判 + GPU 64×64 patch 归一化互相关对齐**），60fps 紧咬原公式；当注意力在图示的某个节点停留加深时自动展开下一层细节，注意力移开或目标滚出视口时平滑淡出并写入 Ledger。

### 场景 B：日文游戏（原地替换为中文，无需汉化补丁）

1. **分级接入策略**：用户指向游戏对话区按保留键说“这里都换成中文”。系统先查进程白名单与安全状态：

   * **非反作弊单机游戏（优先 L3/L4）**：通过白名单 `ProcessHookDriver` 挂载引擎文本钩子（Unity `TMP_Text` / Unreal `FText` / 常见 Galgame 引擎特征码）或系统文本栈（`DirectWrite` / `GDI`），直接拿到干净原文并原地替换渲染，配合 DXGI `Present` Hook 实现独占全屏同帧无闪烁渲染。

   * **未适配引擎或受限进程（L2 重绘）**：不注入进程，走 WGC 显存捕获 + 脏矩形检测 + 本地 WinRT/PaddleOCR 提取文本框 + 背景色采样擦除原文 + 同字号中文重绘覆盖。

2. **零额外 API 费用**：对话文本实时翻译默认走本地快通道（本地量化 NMT / 1.5B–4B 小模型 + SQLite 内容寻址缓存），延迟压在 100ms 内，读档重复对话 0ms 命中缓存。

### 场景 C：全局语言 Policy（“接下来我屏幕上只能有中文”）

1. **自然语言编译与安全排除**：按保留键说出规则，编译器生成结构化 Policy，**默认注入 `exclude` 保护集**，避免误伤代码与输入：

```json
{
  "id": "pol_zh_only",
  "scope": "all_text_surfaces",
  "transform": "translate->zh",
  "exclude": ["code_block", "ide_editor", "terminal", "editable_input", "password_field", "math_formula"],
  "fallbackChain": ["L3", "L2", "L1"],
  "executionTier": "local_fast_path",
  "since": "now",
  "until": "revoked"
}
```

2. **跨应用生效与显式深度提示**：网页走 DOM（L3），普通桌面软件走白名单 Hook（L3/L4）或重绘（L2），受保护进程显式标明受限或按 `fallbackChain` 走 L1 覆盖，角落以极小状态点标示当前生效深度。

3. **撤销**：说“恢复原语言”或停掉 Agent，Policy 立即失效，L3 改写按 Ledger diff 回滚，L1/L2 浮层清除。

### 场景 D：桌面空白处开口（对操作系统说话）

1. 在桌面空白处或任意窗口按下保留键，指针处就地浮出一行透明输入框（无弹窗边框）。

2. 上下文自动装配为当前桌面状态、前台窗口信息与剪贴板摘要。

3. 输入系统指令（如整理文件、调整设置、打开应用组合），BYOK Agent 经权限校验后执行，执行结果就地流式反馈，涉及文件或系统变更的操作写入 Ledger 并支持一键撤销。

### 场景 E：连续性与跨页面 + 隐形历史召回

1. **跨页与切窗**：Policy 跨标签页与跨应用持续生效；Frame 锚定对象因滚动或切窗消失时自动收起，不占屏。

2. **双入口召回**：

   * **空间召回**：当用户再次将指针停在曾交互过的段落/对象上时，锚点旁浮现极小微光圆点，按保留键直接续上该对象的历史上下文。

   * **时间召回**：按保留键直接说“把刚才那个公式图示调出来”，或按快捷键呼出松手即隐的临时时间轴。

### 场景 F：BYOK 启动与干净卸载

1. 用户在已有 Agent（如 DSH / Codex）中安装 newtype 插件并配置 key。

2. 启动 Agent 时自动拉起 Layer 1 与本地快通道服务；停止 Agent 时自动卸载所有浮层、终止 Policy、安全脱钩已挂载的进程 Hook 并刷盘 Ledger。

## 4. 关键工程攻关方案

### 4.1 稳定跟随：三级混合锚定管线（AnchorTracker）

解决脱离浏览器后（PDF 画布、游戏、自绘 UI）浮层飘移与掉锚的核心架构：

```ts
type AnchorHandle =
  | { kind: 'dom-node'; surfaceId: string; selector: string; generation: number }
  | { kind: 'a11y-element'; hwnd: number; runtimeId: number[] }
  | { kind: 'visual-patch'; hwnd: number; lastRect: Rect; patchGpuHandle: number; confidence: number }
```

| 层级 | 适用对象 | 机制 | 延迟与精度 | 
| ----- | ----- | ----- | ----- | 
| **Tier 1 结构直连** | 浏览器 / Electron / 标准 Win32 & WPF | DOM `ResizeObserver` + `scroll` / Win32 `EVENT_OBJECT_LOCATIONCHANGE` | 0 帧延迟，亚像素级 | 
| **Tier 2 输入预判** | PDF 画布 / 自绘控件 / Canvas | 监听 `RawInput` 滚轮增量 $\Delta y$ 与窗口位移，当前帧即刻做 Dead Reckoning 预位移 | 消除视觉拖影 | 
| **Tier 3 GPU 视觉对齐** | 游戏 / 扫描 PDF / 无 UIA 应用 | WGC 获取显存 `ID3D11Texture2D`（零拷贝），Compute Shader 在目标 ±120px 内做 64×64 patch 归一化互相关（NCC）对齐 | 单帧 < 1ms，60fps 稳态跟踪 | 

当匹配置信度低于阈值（目标滚出视口、被遮挡或切场），`AnchorTracker` 发射 `anchor_lost` 事件，Renderer 平滑淡出 Frame，保留对象指纹等待空间召回。

### 4.2 零额外消耗：四层削峰与快慢双通道（PolicyRouter）

防止持续翻译或高频悬停导致 Token 爆炸与画面滞后的四层管线：

1. **L0 显存脏矩形分块哈希（Dirty-Rect Diff）**：WGC 帧在 GPU 按固定网格（如 64×64 tile）计算哈希；未变化区域直接跳过，0 OCR、0 推理；滚屏仅增量提取新露出的窄条带。

2. **L1 内容寻址本地缓存**：SQLite 按 `(normalized_text_hash, target_lang, policy_id)` 建索引，重复出现的网页段落、游戏菜单与读档台词 0ms 本地命中，API 消耗为 0。

3. **L2 快慢双模型路由**：

   * **本地快通道（0 API 费用）**：实时翻译、术语替换、意图预分类、上下文裁剪走本地管线（WinRT OCR / PaddleOCR + 本地量化 NMT 或 1.5B–4B 小模型），延迟控制在 50–150ms。

   * **BYOK 慢通道（按需调用）**：复杂解释、SVG/HTML 图示生成、多步 OS 动作路由至用户自带的云端 Agent，且只发送锚点块与最小邻域上下文。

4. **L3 滚动去抖与视口批处理**：滚动中挂起推理，停稳 150ms 后将视口内所有未命中缓存的文本块打包为单次 JSON Batch 请求，削减约 90% 的重复提示词开销。

### 4.3 进程级渲染介入与安全围栏（TextSurface L1–L4）

```ts
type WriteDepth = 1 | 2 | 3 | 4

type TextSurface = {
  id: string
  kind: 'dom' | 'a11y' | 'ocr' | 'dwrite_hook' | 'engine_hook' | 'pdf'
  maxDepth: WriteDepth
  capabilities: CapabilitySet
  locate(ref: string): Geom
  read(ref: string): { text: string; lang?: string; font?: FontSpec; bgColor?: RGBA }
  write(ref: string, text: string, opts: { depth: WriteDepth; fitBox: boolean }): WriteResult
}
```

| 深度 | 实现路线 | 视觉效果与能力 | 适用范围 | 
| ----- | ----- | ----- | ----- | 
| **L1 覆盖** | 外部透明置顶窗体（`WS_EX_LAYERED \| WS_EX_TRANSPARENT`） | 盖在原字上方，点击穿透 | 所有普通窗口兜底 | 
| **L2 重绘** | WGC 捕获 + 本地 OCR + 背景采样擦除 + 匹配字号重绘 | 视觉上融入原画面 | 扫描 PDF、图片、受限非 Hook 游戏 | 
| **L3 改文本对象** | 网页 DOM/CDP、Unity (`TMP_Text`)、Unreal (`FText`)、Galgame 引擎文本钩子 | 真文本替换，可选可复制 | 浏览器、Electron、白名单单机游戏 | 
| **L4 文本栈与图形管线 Hook** | Hook `DirectWrite` (`CreateTextLayout`/`DrawGlyphRun`) / `GDI` (`ExtTextOutW`) + DXGI `Present` / Vulkan Implicit Layer | 程序自己用原字体抗锯齿画出来；独占全屏同帧零撕裂 | 白名单桌面软件与单机游戏 | 

**进程级 Hook 的两项硬工程约束**：

* **排版防溢出联动**：Hook `ExtTextOutW` / `DrawGlyphRun` 替换文本时，必须同步拦截测量函数（如 `GetTextExtentPoint32`）或在原 `bounding box` 内启用 `fitBox` 自动微缩字号，防止中文译文撑破按钮或被截断。

* **反作弊与保护进程强隔离（安全红线）**：进程驱动层内置内核反作弊与保护进程探测器（识别 EAC、BattlEye、Vanguard、ACE 及 Windows PPL 进程）。命中清单时**硬锁死进程注入与 Hook**，防止触发联机游戏封号或系统拒绝崩溃，显式上报 `PROCESS_HOOK_BLOCKED_SAFETY` 并由 Policy 决定切换只读 WGC 或暂停。

### 4.4 无冲突保留键与触发谓词（Trigger Router）

放弃拦截单个可打印字符（裸 `Space` 在编辑器、终端与游戏中必然造成大面积断输入）。保留键采用**无文本冲突输入原语**：

* **默认绑定**：`Alt+Space`、长按 `CapsLock`（短按保留大小写切换或可配置）、鼠标侧键，以及上下文合并右键菜单。

* **应用黑名单与静音**：支持一键暂停及按进程名自动静默（如全屏竞技游戏、远程桌面）。

* **谓词组合**：支持 `and / or / not` 组合键与注意力条件（如 `and(key('Alt+Space'), hoverDwell(300))`、`and(gazeDwell(region, 2000), key('Alt+Space'))`）。

### 4.5 渲染层（Surface Renderer）与安全防伪

* **空白区避让**：以锚点矩形为中心按优先级（右 → 下 → 左 → 上）搜索最小像素熵区域，确保不遮挡用户正在阅读的主体文字。

* **样式继承**：自动提取锚点邻域背景色、对比度与字号，自动切换浅色/深色透明毛玻璃或纯透明融合风格。

* **来源防伪与常驻指示**：屏幕边角提供极小可辨识的“观测/记录中”状态微标（防隐私信任崩塌）；所有 Frame 带不可伪造的宿主边框微特征，防止网页恶意仿冒系统浮层。

## 5. 注意力系统（Attention System）— 第一等输入

### 5.1 为什么注意力是输入，不是“辅助功能”

用户的一切显式输入（文字、语音、点击）都是**离散的、要主动构造的**。而注意力是**连续的、天然发生的、零成本的**，它表示的是：**使用者在关注哪里**。这恰好是文字最难表达、也最常缺失的那一半信息——注意力不替代文字，它补上文字缺的那一半：

| 维度 | 文字 | 注意力 | 
| ----- | ----- | ----- | 
| 谁产生 | 用户主动构造 | 自然发生 | 
| 形态 | 离散符号 | 连续信号 | 
| 粒度 | 一次一整句 | 毫秒级、位置级 | 
| 能表达 | 意图（“做什么”） | **关注（“看哪儿”）** | 
| 成本 | 高（要打字/说话） | 零 | 
| 用途 | 命令 | **指代 / 加权 / 时机 / 调制** | 

### 5.2 信号来源（一手清单）

| 信号 | 来源 | 粒度 | 成本 | 
| ----- | ----- | ----- | ----- | 
| **hover dwell** | 指针在某个 DOM / 元素上的停留时长 | 元素级，毫秒 | 零（本来就有事件） | 
| **指针轨迹 / 速度** | 指针移动 | 位置级 | 零 | 
| **点击 / 滚动停顿 / 回扫** | 滚动事件 + 时间 | 区块级 | 零 | 
| **焦点变化** | 窗口 / 元素焦点 | 窗口级 | 零 | 
| **gaze dwell** | 眼睛注视区域（摄像头 / 眼动仪） | 区域级，1–3° 精度 | 需权限 + 校准 | 
| **回视（regression）** | 视线在一段文字上来回扫 | 段级 | 中 | 
| **选区 / 光标** | 文本选区、输入光标 | 文本级 | 零 | 

> **关键**：`hover dwell` 是零成本的主力信号；`gaze` 是精度更高但更贵的一路。两者可以**求交**——`hover ∩ gaze` = 高置信度的“关注”。

### 5.3 注意力的数据结构

```ts
type AttentionEvent =
  | { t: 'pointer';  x: number; y: number; ts: number }
  | { t: 'hover';    target: Ref; enterTs: number; leaveTs: number; dwellMs: number }
  | { t: 'gaze';     x: number; y: number; dwellMs: number; conf: number; ts: number }
  | { t: 'scroll';   target: Ref; delta: number; ts: number }
  | { t: 'regress';  target: Ref; count: number; ts: number }
  | { t: 'focus';    windowId: string; elementRef: Ref; ts: number }

type AttentionState = {
  now: Region                  // 此刻在看哪儿
  dwell: Map<Ref, number>      // 每个对象的累计停留
  gaze: Map<Region, number>    // 每个区域的注视时长
  heat: Heatmap                // 注意力热力（带时间衰减）
  history: AttentionEvent[]    // 滑动窗口
  confidence: number           // 当前指代的置信度
}
```

### 5.4 注意力的四种用法

1. **指代（Deictic）**——「你看着的那块」=「这个」。与保留键组合：`and(gazeDwell(R, 2000), key('Alt+Space'))` → 打开 Frame，锚在 R。只看不按不动作；一按就错由注意力把“这个”定住。

2. **上下文加权（Context Weighting）**——注意力的**强度**进入上下文。“这段停了 4 秒、来回扫了三遍” → 这段在 `ContextBundle` 里权重更高：更详细、优先解释、优先翻译。

3. **时机与主动（Timing & Proactivity）**——**该不该开口**。System One 用注意力分布 + 效用函数决定当前打断是否合适（Horvitz attention-sensitive alerting）。这是“潜移默化”的第一层：不是被叫才动，而是看你在哪、停多久，决定要不要自己冒出来。

4. **持续调制（Continuous Modulation）**——**潜移默化影响输出**。输出不是一锤定音：注意力漂移 → 输出的焦点、详略、放置位置跟着变。例如盯着图示里的某个节点看久了，该节点自动展开更细的一层；注意力移开，浮层平滑淡出。

> 一句话：**注意力不是命令，是“用在哪儿 + 什么时候 + 给多少”。**

### 5.5 把注意力变成决策（System One）

```ts
type AttentionDecision = {
  target?: { ref: Ref; prob: number }               // 指代谁
  intent?: { kind: 'ask' | 'explain' | 'rewrite' | 'act' | 'ignore'; prob: number }
  timing?: { interrupt: boolean; prob: number }     // 要不要主动开口
  contextWeight?: Map<Ref, number>                  // 给哪些块加权
}
```

* 输出**类型化 + 带概率**（Jev 类 System One 模型），不直接生成长文本。

* 低置信度 → 不动，或轻问一句；绝不瞎猜。

* 概率经过校准后进入效用函数：**仅在 `期望收益 > 打断成本 × 中断概率` 时才主动触发**（在 P1–P3 先以触发加权与消歧为主，积累 Ledger 数据后在 P4 开放主动打断）。

### 5.6 注意力在三个层次上的落点

| 落点 | 注意力做什么 | 
| ----- | ----- | 
| **Frame** | 决定指代对象、锚点与放置的空白区 | 
| **Policy** | 决定作用域（如“只翻译我一直在看的那部分”）与触发时机 | 
| **输出形态** | 决定详略、展开层数与是否自动跟随/淡出 | 

### 5.7 误差、工程现实与已有工作定位

* **工程现实**：`hover dwell` 成本为零但可能只是路过，需时间阈值并与其他信号求交；摄像头 `gaze` 存在 1–3° 视角误差、抖动且需校准，Tobii 级硬件才稳定；坐标需实时归因到 DOM/UIA/OCR 框，对象重排时重算；所有轨迹仅在本地滑动窗口衰减计算，绝不上传。

* **已有工作与差异**：GazeSummary、IFLLM、From Gaze to Guidance、Gaze-to-Context、GazeReader 与 MindEye-OmniAssist 验证了“注意力可作输入”；Horvitz《Attention-Sensitive Alerting》与 Ju & Leifer 隐式交互提供了混合主动与打断效用原语。但**尚未有系统把注意力做成 OS 层的一等输入，并让它持续调制屏幕之上的输出**——这是 newtype 的核心差异点。

## 6. 平台选型与复用基础

### 6.1 第一平台：Windows

选定 **Windows** 作为首个 OS 级落地平台（兼顾核心开发环境、单机/日文游戏生态以及完整的底层能力栈）：

| 能力维度 | Windows 实现方案 | 
| ----- | ----- | 
| 零拷贝画面捕获 | `Windows.Graphics.Capture`（WGC）直出 `ID3D11Texture2D` | 
| 文本语义树 | `UI Automation`（UIA）+ 浏览器 CDP/插件直连 | 
| 外部浮层 | DirectComposition / 分层透明置顶窗体（`WS_EX_LAYERED \| WS_EX_TRANSPARENT`） | 
| 独占全屏同帧渲染 | 白名单进程 DXGI `Present` / Vulkan Implicit Layer | 
| 系统文本栈 Hook | `DirectWrite` / `GDI` Hook（配 Detours / MinHook） | 
| 全局无冲突输入 | `RegisterHotKey` + `RawInput` + 轻量 `WH_KEYBOARD_LL` | 

### 6.2 已有验证资产（来自 `dsh-browser`）

以下机制已在 `dsh-browser` 中验证跑通，P1 阶段可直接复用与泛化：

* 宿主 slot 管控几何、裁剪与生命周期，插件只输出内容（`browser.nativeViews` 模型直接泛化为 `anchor(handle) → Surface`）。

* 页面内 `reference overlay` 注入、原生右键菜单合并与意图回传。

* 声明式能力清单 + 显式失败码（杜绝静默降级）+ 句柄与凭证分离的宿主校验机制。

## 7. 研发路线与 MVP 指标

| 阶段 | 核心交付 | 必达场景覆盖 | 
| ----- | ----- | ----- | 
| **P0（已通）** | DSH 内：`selection → reference capsule` | 基础验证 | 
| **P1（MVP）** | DSH 内：块级上下文 + `hover dwell` 加权 + 空白区避让 + 样式继承 + 就地流式 HTML/SVG 浮层 + 空间圆点召回 | 场景 A（网页/PDF）、场景 E（浏览器内）、场景 F | 
| **P2（出壳）** | Windows Layer 1 浮层 + 三级 `AnchorTracker`（含 WGC GPU NCC 跟随）+ 桌面开口 | 场景 A（桌面 PDF）、场景 D | 
| **P3（Policy 与快通道）** | `PolicyRouter`（脏矩形 + SQLite 缓存 + 本地 OCR/NMT）+ `exclude` 保护集 + 白名单 L3/L4 Hook 驱动 | 场景 B（日文游戏）、场景 C（全局中文） | 
| **P4（注意力与主动）** | Attention Bus 眼动/回视全量接入 + 持续调制输出 + 基于 Ledger 效用校准的 System One 主动触发 | 全场景增强 | 
| **P5（生态扩展）** | 多 Agent 适配器生态（DSH / Codex / 本地模型）+ macOS / Linux 适配 | 跨平台生态 | 

**P1 核心验证指标**：从“看到想问的内容”到“首字/首图就地呈现”的操作步数（目标 $\le 2$ 步）、避让不遮挡率、误触发率、就地回答接受率、TTFT 与单次交互平均 Token 消耗。

## 8. v0.2 已收敛决策与待定项

| 议题 | v0.2 决策状态 | 结论 | 
| ----- | ----- | ----- | 
| 第一平台 | **已定** | Windows | 
| 保留键方案 | **已定** | 无文本冲突组合键/空闲键（默认 `Alt+Space` / 长按 `CapsLock` / 侧键），弃用裸空格 | 
| 注意力定位 | **已定** | OS 层一等连续输入，本地计算、明示可关，驱动指代、加权、时机与持续调制 | 
| Policy 自然语言边界 | **已定** | 内置 `exclude` 默认排除代码、终端、输入框与公式 | 
| 深度不足策略 | **已定** | 底层严格报错，上层由 `Policy.fallbackChain` 或用户显式授权降级并标示深度 | 
| 本地与云端路由 | **已定** | 高频视觉变换走本地快通道（0 API 费），深度生成与动作走 BYOK 云端 | 
| 隐形历史召回 | **已定** | 空间圆点续聊 + 时间自然语言/临时时间条双入口 | 
| 项目命名 | **已定** | **Newtype** / `newtype`（#126 代码与配置层改名；GitHub 仓库 slug 的远端改名待用户确认） |

## 9. 术语表

* **newtype**：OS 屏幕层（Layer 0）之上的 agent 伴生交互层（Layer 1）。

* **AttentionEvent / AttentionState**：描述指针悬停、眼动注视、回视等连续注意力信号及滑动热力状态的数据结构。

* **AttentionDecision**：System One 输出的带校准概率的类型化判定（指代对象、意图、打断时机与上下文权重）。

* **关注点权重（Context Weighting）**：依据停留时长与回视强度赋予 `ContextBundle` 各内容块的优先级权重。

* **AnchorHandle**：跨 DOM、UIA 与 GPU 视觉特征的三级稳定锚定句柄。

* **Frame**：锚定在屏幕对象上的一次性就地交互与透明渲染面。

* **Policy / PolicyRouter**：自然语言编译的持久规则及其脏矩形/缓存/双通道调度引擎。

* **TextSurface**：声明读写深度（L1–L4）的文字抽象面，含白名单进程 Hook 驱动。

* **System One / System Two**：低延迟类型化路由判定层 / BYOK 深度生成执行层。

* **Ledger**：隐藏的本地 append-only 事件台账，负责历史召回、撤销与缓存。

* **BYOK**：Bring Your Own Key，用户自带任意 Agent 与密钥。
