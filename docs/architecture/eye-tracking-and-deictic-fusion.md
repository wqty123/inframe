# inframe 眼动追踪与多指代时空融合设计（Eye-Tracking & Fovea-Style Deictic Fusion）

> **核心理念**（与 Fovea 共鸣）：**Gaze isn't your cursor. It's your attention. 眼睛从不点击，它只负责定义“这个”指的是什么。**

相比 Fovea（macOS 独占、刘海聊天栏呈现、无持久 Policy 与 L3/L4 改写），`inframe` 吸收其**“连续眼动/圈选 + 边说边指代 + 语音整理”**的自然交互范式，并将其升级为**开源、Windows 优先、本地零留存、就地透明渲染、适配所有 BYOK Agent** 的第一等系统管线。

## 1. 双轨眼动采集架构（Webcam 本地零硬件 + 硬件眼动仪）

`native/win-layer1` 对外统一输出标准化 `AttentionEvent { t: 'gaze' }`，底层支持两级采集源无缝切换：

| 维度 | Tier A：普通摄像头本地管线（默认零成本） | Tier B：专用硬件眼动仪（Tobii Streams SDK） |
|---|---|---|
| **硬件要求** | 任意笔记本/外接摄像头 | Tobii Eye Tracker 5 / 5L / Pro 系列 |
| **本地推理栈** | MediaPipe FaceLandmarker（468 面部点 + 10 虹膜点，ONNX/DirectML 本地运行） | Tobii Streams SDK（C/C++ 直连） |
| **采样率 / 延迟** | 15–30Hz，~30–60ms | 120–250Hz，`< 15ms` |
| **空间精度** | 1.5°–3°（块级/段落级足够，配合 `hover ∩ gaze` 求交提精度） | `< 1°`（词级/按钮级） |
| **隐私边界** | 视频帧仅在内存即时推理后丢弃，绝不落盘、绝不上传 | 原始坐标仅本地滑动窗口消费 |

### 摄像头眼动五步工程管线（Tier A）

1. **面部与虹膜定位**：提取双眼内外眼角、上下眼睑（用于眨眼检测与丢帧过滤）及左右虹膜中心。
2. **头部姿态补偿（Head-Pose Compensation）**：校准阶段记录基准头姿（yaw/pitch）；运行期若头姿偏离超过 $2^\circ$，先计算头部指向位移并更新基准特征，避免用户自然歪头/换坐姿导致漂移。
3. **尺度不变特征提取**：计算虹膜中心相对眼角的偏移向量，除以双瞳间距（Inter-Ocular Distance）实现距离无关归一化。
4. **快速校准（5 点 / 9 点 + 可选平滑追踪）**：采集 5–9 个屏幕靶点特征，用核岭回归（Kernel Ridge Regression）或轻量 MLP 在本地拟合“眼部特征 → 归一化屏幕坐标 $(x, y)$”，按显示器 DPI 与设备 ID 持久化本地校准参数。
5. **1€ Filter（One-Euro Filter）自适应滤波**：在凝视（低速）时强平滑消除摄像头微抖动，在扫视（高速）时自动放宽截止频率实现零滞后跟随。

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

## 4. 实现映射（`@inframe/attention-bus`）

| 管线步骤 | 代码位置 |
|---|---|
| 1. 面部与虹膜定位（478 点输入） | `gaze-calibration.ts`: `FACE_MESH_INDICES`, `extractGazeFeatures`（虹膜中心相对眼角中点偏移 ÷ 双瞳间距） |
| 2. 头部姿态补偿（>2° 重定基准） | `estimateHeadPose`（yaw/pitch/roll）、`HeadPoseCompensator`（将姿态跳变折入有界特征偏置，保持同一注视点的预测不跳变） |
| 3. 眨眼/丢帧置信度 | `estimateEyeOpenness`（眼睑开合比 → 0..1 置信度，低于阈值整帧丢弃） |
| 4. 5/9 点核岭回归校准 + 本地持久化 | `createCalibrationTargets(5|9)`, `KernelRidgeCalibration`（RBF 核 + 自动 gamma 均值启发式 + 高斯消元），`GazeCalibrationRepository` / `FileCalibrationStorage`（按 `deviceId` + `dpiScale` 落盘） |
| 5. 1€ 滤波 → I-DT → DeicticTimeline → Resolver | `WebcamGazePipeline.processFrame()`；`flush()` 收尾；`bindUtterance()` 做 ~200ms Eye-Voice Span 绑定；`resolveTarget()` 融合指针/空间语言；`ingestIntoBus()` 写入 `AttentionBus` |

MediaPipe FaceLandmarker 的 ONNX/DirectML 推理由本地 worker 负责并输出 478 个 landmark；本包只消费 landmark 做确定性纯计算，因此全链路可在无摄像头环境下单测。

Tier B（Tobii 硬件眼动仪）：`tobii-adapter.ts` 的 `TobiiStreamsBridgePort` 封装 Tobii Streams SDK 原生桥，`TobiiHardwareAdapter` 校验 120–250Hz 采样率（越界拒绝）、把 validity 映射为置信度（valid=1、low_confidence=0.5、其余丢弃并计数）、维护注视驻留时间与 1s 滑动测量帧率、断连时自动摘除订阅并可重启；输出与 Webcam 管线同形的 `GazeAttentionEvidence`（默认 `sigmaPx=20`）与 `AttentionEvent { t: 'gaze' }`。

