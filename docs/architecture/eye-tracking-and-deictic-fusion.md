# inframe 眼动追踪与多指代时空融合设计（Eye-Tracking & Fovea-Style Deictic Fusion）

> **核心理念**（与 Fovea 共鸣）：**Gaze isn't your cursor. It's your attention. 眼睛从不点击，它只负责定义“这个”指的是什么。**

相比 Fovea（macOS 独占、刘海聊天栏呈现、无持久 Policy 与 L3/L4 改写），`inframe` 吸收其**“连续眼动/圈选 + 边说边指代 + 语音整理”**的自然交互范式，并将其升级为**开源、Windows 优先、本地零留存、就地透明渲染、适配所有 BYOK Agent** 的第一等系统管线。

## 1. 眼动采集架构（复用成熟开源项目，不在 TS 层自研 CV / 校准数学）

`@inframe/attention-bus` **不再实现**任何人脸网格推理、核岭回归校准（`KernelRidgeCalibration`）、头部姿态补偿（`HeadPoseCompensator`）或独立的 `TobiiHardwareAdapter`；这些底层眼动 CV / 校准数学直接复用成熟开源项目，并统一收敛到 `native/win-layer1` 原生底座：

| 维度 | 桌面原生主路径（唯一主路径） | 可选快速验证 |
|---|---|---|
| **推理引擎** | **OpenSeeFace**（BSD-2-Clause）：ONNX 模型后续直接集成进 `native/win-layer1`，由 Rust + **ONNX Runtime DirectML** 进程内推理（低延迟、零视频帧跨进程拷贝） | 短期可搬 **EyeTrax**（MIT）或 **EyeGestures** 跑通 |
| **输入源** | 任意摄像头 / 专用硬件眼动仪（Tobii 等经各自原生桥） | 同左 |
| **统一输出** | 标准化 `ExternalGazeSample { tsMs, xNorm, yNorm, confidence, sigmaPx }` | 同左 |
| **采样率 / 延迟** | 摄像头 15–60Hz；硬件眼动仪 120–250Hz，`< 15ms` | — |
| **隐私边界** | 视频帧仅在内存即时推理后丢弃，绝不落盘、绝不上传 | 同左 |

> 架构决策：不再以浏览器插件为主宿主入口，因此不引入浏览器端 EyeGestures (JS) / WebGazer.js；所有眼动来源统一走原生底座 + `ExternalGazeStreamAdapter`。

### 唯一 TS 接入层：`ExternalGazeStreamAdapter`（`@inframe/attention-bus`）

- **只消费标准化数据流**：`{ tsMs, xNorm, yNorm, confidence, sigmaPx }`（`xNorm/yNorm ∈ [0,1]`，`sigmaPx` 为屏幕像素标准差）。
- **强制要求 `screen: { width, height }` 像素尺寸**（缺省或非法直接抛 `GAZE_ADAPTER_INVALID_SCREEN`），负责归一化坐标 → 屏幕像素换算与 `sigmaPx` 判读。
- **生命周期状态机**：`idle → starting → running → stopping → stopped`，带 epoch 守卫：并发 `start()` 合并到同一在途 Promise（不重复 connect/subscribe）；`starting` 期间调用 `stop()` 会中止在途启动（`GAZE_ADAPTER_START_ABORTED`）且晚到的 connect/subscribe 永远不接入；停止后的旧回调被 epoch 丢弃；`stopping` 期间 `start()` 以 `GAZE_ADAPTER_STOPPING` 拒绝；`reset()` 在过渡期以 `GAZE_ADAPTER_BUSY` 拒绝。
- **Fail-closed 样本门控**：畸形样本（`invalid_sample`）、非单调时间戳（`non_monotonic_timestamp`）、低置信（`low_confidence`）、超大 `sigmaPx`（`high_sigma`）按类型丢弃并计数，绝不进入滤波管线。
- **统一管线**：通过门控的样本按 `OneEuroFilter2D（像素空间）→ IdtFixationDetector（归一化空间）→ DeicticTimeline（≈200ms Eye-Voice Span）` 处理，`bindUtterance()` / `getAttachments()` 直接暴露多指代绑定结果。

## 2. 注视点（Fixation）、扫视与回视（Regression）检测

原始眼动坐标不能直接喂给 Agent，必须先经信号处理提炼出语义事件（已在 `@inframe/attention-bus/src/gaze-pipeline.ts` 实现）：

- **I-DT（Dispersion-Threshold Identification）凝视检测**：当滑动窗口内眼动点的空间离散度 $(x_{\max}-x_{\min}) + (y_{\max}-y_{\min}) \le 0.03$（约 $1\text{–}2^\circ$ 视角）且持续时长 $\ge 100\text{ms}$ 时，合并为一个稳定的 `Fixation` 事件。
- **回视检测（Reading Regression）**：在同一文本块或同一行内，若连续凝视点出现**逆向回跳**（例如反复重看某个复杂公式或生僻段落），发射 `AttentionEvent { t: 'regress' }`，直接拉高该块在 `ContextBundle` 中的关注权重。
- **对象归因（Hit-Testing）**：将 `Fixation` 质心实时映射到 DOM / UIA / OCR 包围盒；若落在多个小元素交界处，与 `hover` 或最近滚动停顿区域求交消歧。

## 3. Fovea 式多指代时空融合（Eye-Voice Span + 语音整理）

解决人类最自然的表达方式——**“为什么这个图表掉了？是因为这个改动吗？”** 或 **“把这个按钮改成和这个规范一样”**：

1. **眼-语时间差补偿（Eye-Voice Span, EVS）**：心理学与人机交互研究表明，人类视线通常比口头说出“这个（this）”**提前约 150–300ms** 落在目标上。因此当语音转写流在时间戳 $t_{\text{word}}$ 命中指代词（`this` / `that` / `here` / `这个` / `那个` / `这里`）时，`DeicticTimeline` 回溯 $[t_{\text{word}} - 350\text{ms},\ t_{\text{word}}]$ 窗口内主凝视点（或同步发生的拖拽圈选区域）。
2. **多指代视觉快照绑定**：每次命中指代，自动截取该时刻的受限屏幕局部快照，并在凝视焦点处叠加**蓝色轮廓环（Gaze Outline Ring）**，附带当时说出的短语作为图注（Caption），打包进有序的 `DeicticAttachment[]`。
3. **口语思考整理（Thought Cleanup）**：允许用户按住保留键自由“边想边说、随时改口、追加指代”，发送前由本地轻量模型清除口癖与自我纠正的废话，将干净的意图 + 按序编号的带标注快照直接送给任意 BYOK Agent（DSH / Codex / Claude Code / Gemini CLI）。
4. **就地呈现（超越刘海聊天框）**：Agent 的回答不局限于顶部刘海聊天框，而是直接经 `SurfaceRenderer` 在目标空白区就地长出透明解释/图示或直接触发 `@inframe/live-copilot` 改写/操作。
