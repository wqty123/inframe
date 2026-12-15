# inframe 实时协同操控与屏幕标注子系统（Live Co-Pilot，吸收 Skydive 能力）

参考 OpenAI Skydive（2026-12 发布）的实时桌面协同体验，`inframe` 将其核心交互能力完整纳入 `@inframe/live-copilot` 子系统，同时保留 `inframe` 的核心护城河：**Windows 优先、开源 BYOK 任意 Agent 驱动、无每周时长配额锁死、注意力第一等输入、持久跨应用 Policy 与 L3/L4 文本替换**。

## 1. 吸收的四大核心能力

1. **实时视频 + 语音/文字无缝切换与投机执行（Speculative Execution）**
   - 摒弃传统“截一张图 → 等 5 秒 → 点一下”的翻页式 Computer Use 循环，改由 `native/win-layer1` 的 WGC 显存视频流与实时音频流并发喂给多模态 Provider。
   - 支持**边说边动手（Speculative Action）**：用户还在描述完整需求时，Agent 即可对高置信度的前置步骤开始准备或执行；用户随时插话、改口或切回键盘打字，无需结束当前会话。
2. **高速桌面执行 + 人类绝对优先接管（Human-Priority Override）**
   - `ActuationPort` 封装跨应用鼠标移动、点击、拖拽、滚轮与键入，支持自定义光标速度档位（`watchable` 慢速可追踪 / `normal` / `fastest` 极速执行）。
   - **零延迟物理接管**：通过 `RawInput` 监听用户实体鼠标位移或键盘输入，只要用户一动鼠标，立即中断 Agent 执行并切入 `human_override`，把控制权瞬间还给人类。
   - **双击 Esc 急停（Panic Stop）**：500ms 内连按两次 `Escape`（或点击屏幕极小停止微标）立即终止全部执行、清空临时标注并退出协同会话。
3. **不可逆高危动作前强制暂停复核（Pre-Action Safety Gate）**
   - 所有动作按风险分为 `routine` / `reversible` / `irreversible`。
   - 命中 `irreversible`（发送消息/邮件、永久删除文件、支付/下单、对外分享、修改系统关键配置）时，系统自动进入 `paused_for_review`，在锚点旁给出极简复核微卡片，必须由用户显式确认才放行。
4. **屏幕实时图形标注与教学引导（Visual Coaching Overlay）**
   - 复用到 `SurfaceRenderer` 的透明穿透层，支持 Agent 在屏幕任意应用之上绘制**圆圈（`circle`）、箭头（`arrow`）、高亮框（`highlight_box`）与自定义配色文字说明（`caption`）**。
   - 支持“代操作”与“教操作”双模式：既可以直接替你点，也可以像软件教练一样圈出按钮位置教你一步步操作（例如指导使用图片编辑器的图层蒙版）。

## 2. 隐私与零留存约束

- 实时协同会话中的桌面视频流与语音流遵循**零持久化（Ephemeral-Only）**原则：原始音视频帧仅用于实时推理，会话结束立即丢弃，不写入本地磁盘，Ledger 中仅记录结构化动作摘要与可回滚 diff。
