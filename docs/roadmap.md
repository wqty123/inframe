# Inframe v2 Roadmap

## P1 — Full-Desktop Universal Loop (Zero-Interference MVP)
- [x] **P1-1 (`runtime/`)**: Unified single-package TypeScript core with `RingBuffer` attention bus, `ExternalGazeStreamAdapter`, `OverlaySurfaceManager`, `ReversibleExecutor` (fail-closed `confirm_writes`, preview-safe rollback, hard-protected target guard), `SqliteRecallLedger` (`EXCLUSIVE` lock + WAL + FTS5), and 4 universal MCP tools (`observe`, `paint`, `act`, `recall`).
- [x] **P1-2 (`runtime/mcp.ts`, `runtime/acp.ts`)**: Mount `InframeRuntime`'s 4 universal tools (`inframe.observe` / `inframe.paint` / `inframe.act` / `inframe.recall`) onto the official `@modelcontextprotocol/server` + `@modelcontextprotocol/node` SDK: in-process `McpServer` factory, `serveStdio` stdio entry (`inframe-mcp` CLI), strict IPv4 loopback Streamable HTTP (`127.0.0.0/8` bind only, spoofed Host / non-loopback Origin → 403), host-configured `actionResolver` for wire `ActionOp` descriptors, and `confirm_writes` fail-closed gate preserved end to end; plus ACP v1 client handoff (`initialize` → `session/new.mcpServers` injection → `session/prompt`/`session/update`/`session/cancel`, fail-closed `session/request_permission` default deny).
- [ ] **P1-3 (`native/win-layer1`)**: Implement real Windows click-through transparent overlay (`overlay.rs`), WGC capture + UIA tree + `global-hotkey` + `Windows.Media.Ocr` (`sense.rs`), and `enigo` + Win32 `IDesktopWallpaper`/Shell reversible primitives (`act.rs`) connected to `runtime/` over local IPC.

## P2 — Multimodal Gaze + Voice Fusion (Fovea & Skydive)
- [ ] **P2-1 (`native/win-layer1/src/ai.rs`)**: Embed **OpenSeeFace** ONNX (DirectML) for zero-copy webcam gaze (or optional **EyeTrax** / **EyeGestures** sidecar) feeding `ExternalGazeStreamAdapter`.
- [ ] **P2-2 (`native/win-layer1/src/ai.rs`)**: Embed **sherpa-onnx** streaming ASR + Silero VAD with word-level timestamps feeding `DeicticTimeline` (~200ms Eye-Voice Span).
- [ ] **P2-3 (`native/win-layer1/src/ai.rs`)**: Add **MobileSAM / OmniParser v2** ONNX for point-prompt segmentation masks (enabling arbitrary wallpaper/screen-object selection without app-specific hooks).

## P3 — Low-Latency Local Acceleration & Game Overlays
- [ ] **P3-1 (Local Fast-Path Cache)**: Optional local NMT (**Bergamot** / `llama.cpp`) acceleration behind `inframe.paint` with SHA-256 content-addressed caching (`< 40ms/batch`).
- [ ] **P3-2 (`native/win-layer1/src/hook.rs`)**: Whitelisted DX11/DX12/OpenGL3 in-game overlay via Rust **`hudhook`**.
