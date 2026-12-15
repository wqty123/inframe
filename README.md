# inframe

> **Agent 一启动，屏幕之上就多一层——指向哪就对哪说话，用什么 agent 都行，结果就地长出来，屏幕永远只有实时画面。**

**inframe** 是 OS 屏幕层（Layer 0）之上的 Agent 无关伴生交互层（Layer 1），以独立插件形态运行，支持通过统一适配器接入 DSH、Codex、本地模型等任意 BYOK Agent。

## 核心特性

- **注意力作为第一等输入**：连续采集 `hover dwell`、指针轨迹、滚动停顿、回视与可选 `gaze`，驱动指代、上下文加权、打断时机与持续调制输出。
- **就地透明渲染与 60fps 跟随**：空白区避让、周边样式继承、下层零重排；通过 DOM/UIA + RawInput 滚轮预判 + WGC 显存零拷贝 GPU NCC 实现跨应用稳态跟随。
- **零额外 API 消耗的持久 Policy**：GPU 脏矩形分块哈希 + SQLite 内容寻址缓存 + 本地快通道（OCR/NMT），支撑“接下来我屏幕上只能有中文”等全屏持久规则。
- **显式能力与白名单进程级驱动（L1–L4）**：支持从外部透明覆盖（L1）、局部重绘（L2）到引擎/DirectWrite 文本栈与 DXGI 同帧渲染（L3/L4），内置反作弊与 PPL 进程硬隔离围栏。
- **状态全隐、画面常新**：所有历史与 diff 沉入本地 Ledger，支持空间微光圆点续聊与时间轴召回。

## 仓库结构（Draft v0.2）

```text
.
├── README.md
├── plugin.manifest.json
├── docs/
│   ├── design/inframe-design-v0.2.md            # 产品与架构总设计书
│   └── architecture/plugin-detailed-design.md   # 插件级协议、IPC、算法与 Schema 详设
└── packages/
    └── core-types/src/index.ts                  # 零依赖核心 TypeScript 契约
```

## 路线图

- **P0（已验证）**：DSH 内 `selection -> reference capsule`
- **P1（MVP）**：DSH/浏览器内块级上下文 + `hover dwell` 加权 + 空白区避让 + 就地流式 HTML/SVG + 空间圆点召回
- **P2**：Windows Layer 1 透明穿透层 + 三级 `AnchorTracker`（含 GPU NCC 跟随）+ 桌面开口
- **P3**：`PolicyRouter` 本地快通道 + `exclude` 保护集 + 白名单 L3/L4 进程驱动
- **P4**：眼动/回视全量接入 + 持续调制输出 + 效用校准 System One 主动建议
- **P5**：多 Agent 生态与跨平台适配
