# inframe Implementation Backlog (M1–M4)

Ready-to-dispatch parallel workstreams for contributors and coding agents (`devin`, Codex, Claude Code).

## M1 — Layer 1 Browser & Local MVP (Scenario A, C, D, E, F)
- [ ] **M1-1 (`@inframe/host-browser-adapter`)**: Wire `BrowserDomTextSurface` into a Chromium/Electron preload script + `dsh-builtin-browser` plugin host; verify `MutationObserver` + `IntersectionObserver` incremental re-application and clean `rollbackAll()` on agent stop.
- [ ] **M1-2 (`@inframe/ledger-store`)**: Implement `SqliteLedgerStore` backed by `better-sqlite3` or `node:sqlite` using `DataDirLeaseManager` + WAL pragmas (`ledger.ts` + `lease.ts`), adding FTS5 temporal search and spatial anchor micro-dot recall.
- [ ] **M1-3 (`@inframe/local-fast-path`)**: Plug in an actual local NMT / ONNX / llama.cpp worker (`LocalTranslationEngine`) for `ja -> zh-CN` and `en -> zh-CN` with benchmark tests (< 40ms/batch).
- [ ] **M1-4 (`@inframe/mcp-server` + `@inframe/agent-bridge`)**: Add stdio & Streamable HTTP transport wrappers so Claude Code, Codex, Gemini CLI, and ACP agents can connect to `@inframe/mcp-server` out of the box.

## M2 — Windows Native Layer 1 Daemon (`native/win-layer1`)
- [ ] **M2-1 (`overlay_dcomp.rs`)**: Implement real Win32 `CreateWindowExW` (`WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE`) + `IDCompositionDevice` + `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)` with Build 19041+ runtime check.
- [ ] **M2-2 (`capture_wgc.rs` + `dirty_tile_ncc.hlsl`)**: Bind `Windows.Graphics.Capture` frame pool to D3D11 compute dispatch of `dirty_tile_ncc.hlsl` and emit dirty bounding boxes over IPC v1.
- [ ] **M2-3 (`input_raw.rs`)**: Register `WM_INPUT` + low-level hook (`WH_MOUSE_LL` / `WH_KEYBOARD_LL`) feeding `PhysicalOverrideDetector` so physical mouse takeover and double-Esc panic stop preempt `LiveCopilotController` in < 10ms.

## M3 — Eye Tracking, Deictic Fusion & Live Copilot (Fovea + Skydive)
- [ ] **M3-1 (`@inframe/attention-bus`)**: Add MediaPipe FaceMesh (468+10 iris) + 5/9-point kernel ridge regression calibration worker feeding `OneEuroFilter2D` -> `IdtFixationDetector` -> `DeicticTimeline` (~200ms Eye-Voice Span compensation).
- [ ] **M3-2 (Tobii Hardware Adapter)**: Optional native bridge for Tobii Streams SDK (`120Hz–250Hz`) exposing calibrated gaze points into `AttentionBus`.
- [ ] **M3-3 (`@inframe/live-copilot`)**: Connect WebRTC / local audio-video stream encoder to `LiveCopilotController` with speculative early execution, visual coaching overlays (blue deictic ring / arrows / captions), and irreversible action confirmation pause.

## M4 — Whitelisted L4 Game Rendering Hooks (`native/win-hook-driver`)
- [ ] **M4-1 (`safety_inspector.hpp`)**: Add Win32 process protection query (`GetProcessInformation` / `ProcessProtectionLevelInfo`) + module enumeration tests ensuring anti-cheat and PPL processes fail closed.
- [ ] **M4-2 (`dwrite_hook.hpp` + `dxgi_present_hook.hpp`)**: Implement MinHook/Detours bindings for whitelisted non-anti-cheat Japanese visual novels / RPGs (Scenario B) with verified zero-crash detach on Scenario F agent stop.
