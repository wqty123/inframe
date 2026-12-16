# Inframe v2 Roadmap

## P1 — Full-Desktop Universal Loop (Zero-Interference MVP)
- [x] **P1-1 (`runtime/`)**: Unified single-package TypeScript core with `RingBuffer` attention bus, `ExternalGazeStreamAdapter`, `OverlaySurfaceManager`, `ReversibleExecutor` (fail-closed `confirm_writes`, preview-safe rollback, hard-protected target guard), `SqliteRecallLedger` (`EXCLUSIVE` lock + WAL + FTS5), and 4 universal MCP tools (`observe`, `paint`, `act`, `recall`).
- [x] **P1-2 (`runtime/bridge.ts`)**: Mount `InframeRuntime`'s 4 universal tools onto the official `@modelcontextprotocol/server` + `@modelcontextprotocol/node` SDK (stdio + strict dotted-quad IPv4 loopback Streamable HTTP), preserving fail-closed `confirm_writes` semantics.
- [x] **P1-3 (`native/win-layer1`)**: Implement real Windows click-through transparent overlay (`overlay.rs`), WGC capture + UIA tree + `global-hotkey` + `Windows.Media.Ocr` (`sense.rs`), and `enigo` + Win32 `IDesktopWallpaper`/Shell reversible primitives (`act.rs`) connected to `runtime/` over local IPC.

## P2 — Multimodal Gaze + Voice Fusion (Fovea & Skydive)
- [ ] **P2-1 (`native/win-layer1/src/ai.rs`)**: Embed **OpenSeeFace** ONNX (DirectML) for zero-copy webcam gaze (or optional **EyeTrax** / **EyeGestures** sidecar) feeding `ExternalGazeStreamAdapter`.
- [ ] **P2-2 (`native/win-layer1/src/ai.rs`)**: Embed **sherpa-onnx** streaming ASR + Silero VAD with word-level timestamps feeding `DeicticTimeline` (~200ms Eye-Voice Span).
- [ ] **P2-3 (`native/win-layer1/src/ai.rs`)**: Add **MobileSAM / OmniParser v2** ONNX for point-prompt segmentation masks (enabling arbitrary wallpaper/screen-object selection without app-specific hooks).

## P3 — Low-Latency Local Acceleration & Game Overlays
- [ ] **P3-1 (Local Fast-Path Cache)**: Optional local NMT (**Bergamot** / `llama.cpp`) acceleration behind `inframe.paint` with SHA-256 content-addressed caching (`< 40ms/batch`).
- [ ] **P3-2 (`native/win-layer1/src/hook.rs`)**: Whitelisted DX11/DX12/OpenGL3 in-game overlay via Rust **`hudhook`**.
