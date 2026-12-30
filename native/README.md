# Native Windows Layer 1 & Hook Drivers (`native/`)

本目录承载 P2–P3 阶段的 Windows 原生组件，统一通过 `native/protocol/ipc-v1.schema.json` 与 TypeScript Core 经 Named Pipe（`\\.\pipe\newtype-v1-<pid>`）通信：

- **`native/win-layer1/`**（P2）：
  - `Windows.Graphics.Capture`（WGC）显存零拷贝捕获（`ID3D11Texture2D`）
  - Compute Shader 64×64 脏矩形哈希与局部 NCC 60fps 锚定对齐
  - DirectComposition / 分层透明置顶窗体（`WS_EX_LAYERED | WS_EX_TRANSPARENT`）
  - `RawInput` 滚轮预判与无冲突全局快捷键
- **`native/win-hook-driver/`**（P3）：
  - `SafetyInspector` 硬安全围栏（内核反作弊与 Windows PPL 进程强隔离）
  - 白名单 DXGI `Present` / Vulkan Implicit Layer 独占全屏同帧渲染
  - 白名单 `DirectWrite` / `GDI` 文本栈（含 `fitBox` 防溢出联动）与 Unity/Unreal 引擎文本钩子
