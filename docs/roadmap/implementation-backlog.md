# inframe Implementation Backlog (M1–M4)

Ready-to-dispatch parallel workstreams for contributors and coding agents (`devin`, Codex, Claude Code).

## M1 — Layer 1 Browser & Local MVP (Scenario A, C, D, E, F)
- [ ] **M1-1 (`@inframe/host-browser-adapter`)**: Wire `BrowserDomTextSurface` into a Chromium/Electron preload script + `dsh-builtin-browser` plugin host; implement `ISceneGraphProvider` (`dom_a11y`), verify `MutationObserver` + `IntersectionObserver` incremental re-application, and wrap writes in `IReversibleAction` for `TransactionCoordinator`.
- [x] **M1-2 (`@inframe/ledger-store`)**: Implement `SqliteLedgerStore` backed by `better-sqlite3` or `node:sqlite` using `DataDirLeaseManager` + WAL pragmas, adding FTS5 temporal search and spatial anchor micro-dot recall. — **Done**: `SqliteLedgerStore` (`sqlite-ledger.ts` + `schema.ts`) on `node:sqlite`: WAL/NORMAL pragmas, `listEvents` time-range/kind/anchor/session filters, `searchEvents` (FTS5 `MATCH` with quoted terms, substring fallback for short CJK), spatial recall + transform cache upserts, lease acquire/release; covered by `test/sqlite-ledger.test.ts`. Remaining: cross-process lease file lock (currently in-process via shared `DataDirLeaseManager`).
- [ ] **M1-3 (`@inframe/local-fast-path`)**: Plug in an actual local NMT / ONNX / llama.cpp worker (`LocalTranslationEngine`) for `ja -> zh-CN` and `en -> zh-CN` with benchmark tests (< 40ms/batch).
- [ ] **M1-4 (`@inframe/mcp-server` + `@inframe/agent-bridge`)**: Add stdio & Streamable HTTP transport wrappers so Claude Code, Codex, Gemini CLI, and ACP agents can connect to `@inframe/mcp-server` out of the box. — **In progress**: stdio transport done (`protocol.ts`, `server.ts`, `stdio.ts`, `bin.ts`, `inframe-mcp` bin; `initialize` / `ping` / `tools/list` / `tools/call`, permission-mode gate, placeholder core tools); **Streamable HTTP transport still open**.
- [x] **M1-5 (`@inframe/core-types` Subpath Exports)**: Split `package.json` `exports` into granular subpaths (`/primitives`, `/attention`, `/multimodal`, `/scene-transaction`, `/bridge`) to eliminate full-monorepo rebuild cascades. — **Done**: all 15 modules under `src/` are exposed as `./<module>` subpaths (`types` + `import`), verified by `test/subpath-exports.test.ts` (export map ↔ `src/` parity, runtime self-reference resolution, barrel/subpath export identity). Consumers may switch imports incrementally; the root barrel stays supported.

## M2 — Windows Native Layer 1 Daemon (`native/win-layer1`)
- [ ] **M2-1 (`overlay_dcomp.rs`)**: Implement real Win32 `CreateWindowExW` (`WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE`) + `IDCompositionDevice` + `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)` with Build 19041+ runtime check.
- [ ] **M2-2 (`capture_wgc.rs` + `dirty_tile_ncc.hlsl`)**: Bind `Windows.Graphics.Capture` frame pool to D3D11 compute dispatch of `dirty_tile_ncc.hlsl` and emit dirty bounding boxes over IPC v1.
- [ ] **M2-3 (`input_raw.rs`)**: Register `WM_INPUT` + low-level hook (`WH_MOUSE_LL` / `WH_KEYBOARD_LL`) feeding `PhysicalOverrideDetector` so physical mouse takeover and double-Esc panic stop preempt `LiveCopilotController` in < 10ms.
- [ ] **M2-4 (Watchdog & Monotonic Clock Domain)**: Bind `win-layer1` lifecycle to a Win32 Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`), unify IPC v1 timestamps via startup `QPC <-> performance.now()` handshake, and route high-frequency pointer/gaze streams through a bounded drop-oldest RingBuffer.

## M3 — Eye Tracking, Deictic Fusion & Live Copilot (Fovea + Skydive + Scenario G)
- [ ] **M3-1 (`@inframe/attention-bus`)**: Add MediaPipe FaceMesh (468+10 iris) + 5/9-point kernel ridge regression calibration worker feeding `OneEuroFilter2D` -> `IdtFixationDetector` -> `DeicticTimeline` (~200ms Eye-Voice Span compensation) -> `MultimodalDeicticResolver`.
- [ ] **M3-2 (Tobii Hardware Adapter)**: Optional native bridge for Tobii Streams SDK (`120Hz–250Hz`) exposing calibrated gaze points into `AttentionBus`.
- [ ] **M3-3 (`@inframe/live-copilot` + Scenario G)**: Connect WebRTC / local audio-video stream encoder to `LiveCopilotController`, wire `WinUiaSceneProvider` + `PixelSegmentationProvider` (`ISceneGraphProvider`) and `IDesktopWallpaper` `IReversibleAction` into `TransactionCoordinator`.

## M4 — Whitelisted L4 Game Rendering Hooks (`native/win-hook-driver`)
- [ ] **M4-1 (`safety_inspector.hpp`)**: Add Win32 process protection query (`GetProcessInformation` / `ProcessProtectionLevelInfo`) + module enumeration tests ensuring anti-cheat and PPL processes fail closed.
- [ ] **M4-2 (`dwrite_hook.hpp` + `dxgi_present_hook.hpp`)**: Implement MinHook/Detours bindings for whitelisted non-anti-cheat Japanese visual novels / RPGs (Scenario B) with a 1s host heartbeat watchdog that auto-runs `RollbackAll() + DetachCleanly()` on disconnect.
