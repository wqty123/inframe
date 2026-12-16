# Native Windows Layer 1 & Hook Drivers (`native/`)

本目录承载 P2–P3 阶段的 Windows 原生组件，统一通过 `native/protocol/ipc-v1.schema.json` 与 TypeScript Core 经 Named Pipe（`\\.\pipe\inframe-v1-<pid>`）通信：

- **`native/frame-node/`**（P4-3）：无第三方依赖的 Node-API addon（`inframe_frame_node.dll`，复制为 `.node` 加载），从宿主 `node.exe` 动态解析 `napi_*` 符号，提供 `mapRead(handle,size)` / `mapWrite(handle,size,offset,value)` / `closeHandle(handle)`，在 Node 进程内通过真实 `MapViewOfFile` 映射由 `frame/duplicate` 复制到 Node 的共享内存帧；`INFRAME_NATIVE_E2E=1` 时 `runtime/test/frame-node-mapper.test.ts` 用真实 daemon + Node 进程验证双向可见字节。
- **`native/win-layer1/`**（P2）：
  - `Windows.Graphics.Capture`（WGC）显存零拷贝捕获（`ID3D11Texture2D`）
  - Compute Shader 64×64 脏矩形哈希与局部 NCC 60fps 锚定对齐
  - DirectComposition / 分层透明置顶窗体（`WS_EX_LAYERED | WS_EX_TRANSPARENT`）；基础样式仅 `WS_POPUP`（无标题栏/边框/菜单），并在创建及每次 recreate 后调用 `DwmSetWindowAttribute` 应用去系统边框策略（`DWMWA_NCRENDERING_POLICY`、`DWMWA_TRANSITIONS_FORCEDISABLED`、`DWMWA_DISALLOW_PEEK`、`DWMWA_EXCLUDED_FROM_PEEK`，Win11 加 `DWMWA_WINDOW_CORNER_PREFERENCE=DWMWCP_DONOTROUND`、`DWMWA_BORDER_COLOR/CAPTION_COLOR/TEXT_COLOR=DWMWA_COLOR_NONE`、`DWMWA_SYSTEMBACKDROP_TYPE=DWMSBT_NONE`，其中 Win11 属性 best-effort），结果经 `OverlayInfo.chrome_free` 暴露
  - 纸面自适应渲染：`PaintOp::Upsert` 可携带 `style`（`PaperAdaptiveStyle`，字段与 runtime `PaperAdaptiveHint` 同形），按 WCAG-AA 推导 `PaperPalette`（底色 6% 混色底板、28% 细线色、≥4.5:1 前景回退），Text/Callout/ImagePatch 无边框融入宿主页面、Outline 用极淡底板 + 2px 细线；ignored live probe `live_overlay_paper_adaptive_chrome_free` 实测无系统边框（DWM 扩展边框 == 窗口矩形 == 目标 bounds）且屏幕像素等于推导底板色；`live_overlay_render_and_screen_capture` / `live_overlay_is_excluded_from_capture` 继续覆盖旧深色样式与 `WDA_EXCLUDEFROMCAPTURE`
  - 窗口锚定实时快照：`anchor/snapshot` 除目标 `target` 可见区域外，还返回完整顶层 Z-序列表 `windows: [{ hwnd, zOrder, visible, minimized, clientRect }]`；快照跳过 `DWMWA_CLOAKED` 窗口（挂起 UWP/输入法等伪全屏遮挡）并由 daemon 过滤自身置顶穿透叠加层窗口，避免把标注层自己当成宿主遮挡物。`inframe-anchor-fixture`（`src/bin/anchor_fixture.rs`，两个真实 DPI-aware 弹窗 + stdin 焦点/移动/置顶/最小化命令）驱动 `INFRAME_NATIVE_E2E=1` 的 `runtime/test/overlay-live-e2e.test.ts`：实测真实 daemon 叠加层的纸面无边框像素、前台切换单批隐藏、真实遮挡裁剪、拖动跟随与最小化隐藏/恢复
  - `RawInput` 滚轮预判与无冲突全局快捷键
- **`native/game-overlay/`**（P3-2）：
  - `hudhook` 0.9.3 cdylib，单 DLL 支持 DirectX 11 / DirectX 12 / OpenGL 3；因 hudhook 0.9.x 的 DX11/DX12 后端共用同一 `IDXGISwapChain::Present` detour 地址，由 `win-layer1` 注入前检查目标进程模块并经 `Local\InframeOverlayConfig` 下发唯一后端（`INFRAME_GAME_OVERLAY_API` 可覆盖），DLL 只安装该后端
  - 读取 `Local\InframeOverlayState` 共享内存（文本 + 高亮框）用 dear imgui 绘制 HUD，并通过 `Local\InframeOverlayHeartbeat` 上报 `render_frames` / `visible_frames` / 最近文本长度
  - `Local\InframeOverlayStop` 事件触发 `hudhook::eject()` 卸载
  - 仅由 `win-layer1` 的 `hook/attach` 注入白名单进程（`INFRAME_GAME_OVERLAY_WHITELIST`，默认空=全部拒绝；`INFRAME_GAME_OVERLAY_DLL` 指向本 crate 的 DLL）
  - `win-layer1` 附带最小 D3D11 swapchain 宿主 `inframe-dx11-fixture`（`src/bin/dx11_fixture.rs`）与 WGL 宿主 `inframe-gl3-fixture`（`src/bin/gl3_fixture.rs`，OpenGL 4.6 + `wglSwapBuffers` 循环），用于 ignored live probe：`cargo build --bin inframe-dx11-fixture --bin inframe-gl3-fixture`、`(cd ../game-overlay && cargo build)` 后运行 `cargo test --lib live_game_overlay_dx11_inject_render_eject -- --ignored --nocapture --test-threads=1` 或 `live_game_overlay_opengl3_inject_render_eject`，实测注入、渲染心跳、可见帧、卸载且宿主继续运行（GL 宿主模块表含 `d3d12.dll`，probe 通过 `INFRAME_GAME_OVERLAY_API=opengl3` 显式选后端）
  - 隐藏/退出帧会提交一个 1x1、alpha=1/255 的占位四边形（`draw_idle_placeholder`），规避 hudhook 0.9.3 OpenGL3 后端在空 draw data 上触发 imgui-rs 空切片断言导致宿主 abort 的问题；`idle_placeholder_yields_non_empty_draw_data` 单测覆盖
- **`native/win-hook-driver/`**（P3）：
  - `SafetyInspector` 硬安全围栏（内核反作弊与 Windows PPL 进程强隔离）
  - 白名单 DXGI `Present` / Vulkan Implicit Layer 独占全屏同帧渲染
  - 白名单 `DirectWrite` / `GDI` 文本栈（含 `fitBox` 防溢出联动）与 Unity/Unreal 引擎文本钩子
