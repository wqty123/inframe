# Native Windows Layer 1 & Hook Drivers (`native/`)

本目录承载 P2–P3 阶段的 Windows 原生组件，统一通过 `native/protocol/ipc-v1.schema.json` 与 TypeScript Core 经 Named Pipe（`\\.\pipe\inframe-v1-<pid>`）通信：

- **`native/win-layer1/`**（P2）：
  - `Windows.Graphics.Capture`（WGC）显存零拷贝捕获（`ID3D11Texture2D`）
  - Compute Shader 64×64 脏矩形哈希与局部 NCC 60fps 锚定对齐
  - DirectComposition / 分层透明置顶窗体（`WS_EX_LAYERED | WS_EX_TRANSPARENT`）
  - `RawInput` 滚轮预判与无冲突全局快捷键
- **`native/game-overlay/`**（P3-2）：
  - `hudhook` 0.9.3 cdylib，单 DLL 同时挂 DirectX 11 / DirectX 12 / OpenGL 3 渲染循环
  - 读取 `Local\InframeOverlayState` 共享内存（文本 + 高亮框）用 dear imgui 绘制 HUD
  - `Local\InframeOverlayStop` 事件触发 `hudhook::eject()` 卸载
  - 仅由 `win-layer1` 的 `hook/attach` 注入白名单进程（`INFRAME_GAME_OVERLAY_WHITELIST`，默认空=全部拒绝；`INFRAME_GAME_OVERLAY_DLL` 指向本 crate 的 DLL）
- **`native/win-hook-driver/`**（P3）：
  - `SafetyInspector` 硬安全围栏（内核反作弊与 Windows PPL 进程强隔离）
  - 白名单 DXGI `Present` / Vulkan Implicit Layer 独占全屏同帧渲染
  - 白名单 `DirectWrite` / `GDI` 文本栈（含 `fitBox` 防溢出联动）与 Unity/Unreal 引擎文本钩子
