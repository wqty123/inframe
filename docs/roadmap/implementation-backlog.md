# newtype Implementation Backlog (M1–M4)

> **ARCHIVED — 历史 DAG 规划 / 过渡 backlog（Archived banner，不再维护）**
> 本文为早期包级 DAG（`@inframe/*` 多包）规划期的过渡 backlog，仅作追溯保留，**原文不删、不再更新**；“规划中 / 待接线”不代表当前实现或验收。
> 当前基线 `origin/main @ cc1874d67c635b7ed65251ac053da45ea2b0a90d`（PR `#389`–`#400` 已合入）；当前结构与状态请以 [`docs/architecture.md`](../architecture.md) 与 [`README.md`](../../README.md) 为准。

> **主线对齐说明（Mainline Alignment Banner）**：当前主线已收敛为统一的 `runtime/`（`@inframe/runtime`）+ `native/win-layer1/` 双层架构；下文中早期规划的 `@inframe/*` 多包路径仅作历史追踪参考，不再作为拆分目标。以下未实现项保持为 **`规划中 / 待接线`**（设计保留，尚未接通生产链路）：
> - 本地 NMT 快通道 worker（M1-3，`规划中 / 待接线`）
> - GPU 脏矩形 compute shader `dirty_tile_ncc.hlsl`（M2-2，`规划中 / 待接线`）
> - MediaPipe FaceMesh / Tobii 硬件眼动 Tier B（M3-1 / M3-2，`规划中 / 待接线`；主线默认走 `gaze-sidecar.ts` + EyeTrax）
> - Scenario G 壁纸局部重绘 inpainting worker（M3-3，`规划中 / 待接线`）
> - Scenario B `native/win-hook-driver/` 白名单 L4 Hook 头文件 / CMake 骨架（M4-1 / M4-2，`规划中 / 待接线`）

Ready-to-dispatch parallel workstreams for contributors and coding agents (`devin`, Codex, Claude Code).

## M1 — Layer 1 Browser & Local MVP (Scenario A, C, D, E, F)
- [ ] **M1-1 (`@newtype/host-browser-adapter`)**: Wire `BrowserDomTextSurface` into a Chromium/Electron preload script + `dsh-builtin-browser` plugin host; implement `ISceneGraphProvider` (`dom_a11y`), verify `MutationObserver` + `IntersectionObserver` incremental re-application, and wrap writes in `IReversibleAction` for `TransactionCoordinator`.
- [ ] **M1-2 (`@newtype/ledger-store`)**: Implement `SqliteLedgerStore` backed by `better-sqlite3` or `node:sqlite` using `DataDirLeaseManager` + WAL pragmas (`ledger.ts` + `lease.ts`), adding FTS5 temporal search and spatial anchor micro-dot recall.
- [ ] **M1-3 (`@newtype/local-fast-path`, `规划中 / 待接线`)**: Plug in an actual local NMT / ONNX / llama.cpp worker (`LocalTranslationEngine`) for `ja -> zh-CN` and `en -> zh-CN` with benchmark tests (< 40ms/batch).
- [ ] **M1-4 (`@newtype/mcp-server` + `@newtype/agent-bridge`)**: Add stdio & Streamable HTTP transport wrappers so Claude Code, Codex, Gemini CLI, and ACP agents can connect to `@newtype/mcp-server` out of the box.
- [ ] **M1-5 (`@newtype/core-types` Subpath Exports)**: Split `package.json` `exports` into granular subpaths (`/primitives`, `/attention`, `/multimodal`, `/scene-transaction`, `/bridge`) to eliminate full-monorepo rebuild cascades.

## M2 — Windows Native Layer 1 Daemon (`native/win-layer1`)
- [ ] **M2-1 (`overlay_dcomp.rs`)**: Implement real Win32 `CreateWindowExW` (`WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE`) + `IDCompositionDevice` + `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)` with Build 19041+ runtime check.
- [ ] **M2-2 (`capture_wgc.rs` + `dirty_tile_ncc.hlsl`, `规划中 / 待接线`)**: Bind `Windows.Graphics.Capture` frame pool to D3D11 compute dispatch of `dirty_tile_ncc.hlsl` and emit dirty bounding boxes over IPC v1.
- [ ] **M2-3 (`input_raw.rs`)**: Register `WM_INPUT` + low-level hook (`WH_MOUSE_LL` / `WH_KEYBOARD_LL`) feeding `PhysicalOverrideDetector` so physical mouse takeover and double-Esc panic stop preempt `LiveCopilotController` in < 10ms.
- [ ] **M2-4 (Watchdog & Monotonic Clock Domain)**: Bind `win-layer1` lifecycle to a Win32 Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`), unify IPC v1 timestamps via startup `QPC <-> performance.now()` handshake, and route high-frequency pointer/gaze streams through a bounded drop-oldest RingBuffer.

## M3 — Eye Tracking, Deictic Fusion & Live Copilot (Fovea + Skydive + Scenario G)
- [ ] **M3-1 (`@newtype/attention-bus`, `规划中 / 待接线`)**: Add MediaPipe FaceMesh (468+10 iris) + 5/9-point kernel ridge regression calibration worker feeding `OneEuroFilter2D` -> `IdtFixationDetector` -> `DeicticTimeline` (~200ms Eye-Voice Span compensation) -> `MultimodalDeicticResolver`.
- [ ] **M3-2 (Tobii Hardware Adapter, `规划中 / 待接线`)**: Optional native bridge for Tobii Streams SDK (`120Hz–250Hz`) exposing calibrated gaze points into `AttentionBus`.
- [ ] **M3-3 (`@newtype/live-copilot` + Scenario G, `规划中 / 待接线`)**: Connect WebRTC / local audio-video stream encoder to `LiveCopilotController`, wire `WinUiaSceneProvider` + `PixelSegmentationProvider` (`ISceneGraphProvider`) and `IDesktopWallpaper` `IReversibleAction` into `TransactionCoordinator`.

## M4 — Whitelisted L4 Game Rendering Hooks (`native/win-hook-driver`, `规划中 / 待接线`)
- [ ] **M4-1 (`safety_inspector.hpp`, `规划中 / 待接线`)**: Add Win32 process protection query (`GetProcessInformation` / `ProcessProtectionLevelInfo`) + module enumeration tests ensuring anti-cheat and PPL processes fail closed.
- [ ] **M4-2 (`dwrite_hook.hpp` + `dxgi_present_hook.hpp`, `规划中 / 待接线`)**: Implement MinHook/Detours bindings for whitelisted non-anti-cheat Japanese visual novels / RPGs (Scenario B) with a 1s host heartbeat watchdog that auto-runs `RollbackAll() + DetachCleanly()` on disconnect.
