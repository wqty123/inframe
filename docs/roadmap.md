# Inframe v2 Roadmap

## P1 — Full-Desktop Universal Loop (Zero-Interference MVP)
- [x] **P1-1 (`runtime/`)**: Unified single-package TypeScript core with `RingBuffer` attention bus, `ExternalGazeStreamAdapter`, `OverlaySurfaceManager`, `ReversibleExecutor` (fail-closed `confirm_writes`, preview-safe rollback, hard-protected target guard), `SqliteRecallLedger` (`EXCLUSIVE` lock + WAL + FTS5), and 4 universal MCP tools (`observe`, `paint`, `act`, `recall`).
- [x] **P1-2 (`runtime/bridge.ts`)**: Mount `InframeRuntime`'s 4 universal tools onto the official `@modelcontextprotocol/server` + `@modelcontextprotocol/node` SDK (stdio + strict dotted-quad IPv4 loopback Streamable HTTP), preserving fail-closed `confirm_writes` semantics.
- [x] **P1-3 (`native/win-layer1`)**: Implement real Windows click-through transparent overlay (`overlay.rs`), WGC capture + UIA tree + `global-hotkey` + `Windows.Media.Ocr` (`sense.rs`), and `enigo` + Win32 `IDesktopWallpaper`/Shell reversible primitives (`act.rs`) connected to `runtime/` over local IPC.

## P2 — Multimodal Gaze + Voice Fusion (Fovea & Skydive)
- [x] **P2-1 (`native/win-layer1/src/ai.rs`)**: Embed **OpenSeeFace** ONNX (DirectML) inference producing calibrated normalized gaze samples for `ExternalGazeStreamAdapter`; webcam capture/zero-copy D3D tensor wiring remains native integration work.
- [x] **P2-2 (`native/win-layer1/src/ai.rs`)**: Embed **sherpa-onnx** streaming ASR + Silero VAD with word-level timestamps feeding `DeicticTimeline` (~200ms Eye-Voice Span).
- [x] **P2-3 (`native/win-layer1/src/ai.rs`)**: Add **MobileSAM / OmniParser v2** ONNX for point-prompt segmentation masks (enabling arbitrary wallpaper/screen-object selection without app-specific hooks).

## P3 — Spatial Surface Anchoring & Immersive Fusion
- [x] **P3-1 (`inframe.paint` surface anchors)**: Overlay patches can bind to a host `hwnd` using client-pixel or client-normalized coordinates, with optional scroll ratios reserved for document-level anchoring.
- [x] **P3-2 (WinEvent + Z-order visible clipping)**: `native/win-layer1` listens to foreground/location/minimize WinEvents, recomputes the host window's visible region by subtracting higher top-level windows, and applies a real `SetWindowRgn` clip so annotations disappear or clip instead of floating over other apps.
- [x] **P3-3 (Paper-adaptive rendering)**: `observe` can sample background color, contrast, and surrounding whitespace; the runtime adapts overlay text/background/accent colors to the host surface before calling `paint`.
- [x] **P3-4 (Stateful spatial objects + deictic fusion)**: UIA/OCR/overlay/segmentation observations maintain stable `object_id`s and spatial relations in `runtime/src/spatial.ts`; deictic ASR timing (`t_word - 200ms`) + gaze can trigger point-prompt segmentation and become recallable spatial objects.
- [ ] **P3-5 (Acceptance hardening)**: Finish physical-desktop validation for Alt+Tab hide/restore, partial-occlusion clipping, smooth move/resize following, document scroll compensation, and repeated object-directed edit rounds.
