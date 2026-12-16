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

## P4 — Fast Local Interaction, Zero-Copy Transport & Spatial LayerFS
- [x] **P4-1 (Speculative local context)**: Gaze dwell over 150ms triggers local-only 512×512 ROI warming (bounded UIA depth, native OCR, and visual sampling) with compact text/metadata cached in `runtime/`; browsing itself performs no cloud/API token consumption.
- [x] **P4-2 (ROI short-circuit + L0 reflex)**: Deictic segmentation uses the `t_word - 200ms` target-centered 512×512 ROI before encoder inference. Voice/deictic triggers and cognitive-blockage hints paint cheap Rust `glint` overlays immediately, while L1 refinement remains incremental overlay updates.
- [x] **P4-3 (Control/data plane separation)**: `layer1.capture.roi` and `layer1.ai.segmentShared` publish BGRA/mask bytes through Windows `CreateFileMapping` shared memory; NDJSON carries only compact descriptors, bounds, dimensions, and offsets rather than large Base64 payloads.
- [x] **P4-4 (Spatial LayerFS)**: `runtime/src/spatial-layerfs.ts` implements immutable host keys, ephemeral `.lww` overlay workspaces, content-addressed commits, branch heads, single-step rewind, and a durable single-file SQLite store wired into the Layer1 MCP entrypoint.
- [x] **P4-5 (Next-generation spatial interactions)**: Spatial MCP actions provide deterministic local portal/live-surface creation, hide/close, move, undo, commit, branch, mount, and rewind micro-ops; the attention engine exposes regression-saccade cognitive blockage state and a `$1/$2/$3` gaze pronoun stack over the recent 5s gaze trail.
- [ ] **P4-6 (Physical acceptance)**: Measure end-to-end VAD→model-request overhead, L0 first-frame latency, shared-memory open latency, PDF branch remount time, and cognitive-hint gaze expansion on a physical Windows desktop.
## P5 — Streaming Paint, Physical Preemption & Latency Attribution
- [x] **P5-1 (Incremental paint state machine)**: `inframe.paint` accepts `begin` / `delta` / `ready` / `cancelled`; every acknowledged delta materializes immediately in the runtime overlay model and Rust click-through layer, while durable Spatial LayerFS history records only the final ready snapshot.
- [x] **P5-2 (`input.nack` preemption)**: `win-layer1` installs physical-input low-level mouse/keyboard hooks, ignores injected synthetic input, synchronously clears ephemeral overlay ink before the next runtime poll, exposes drained `inputNacks` through observe, cancels open paint streams in runtime, and refuses a prepared action commit with `input.nack` when physical input arrives after preparation.
- [x] **P5-3 (QPC + five-phase traces)**: capture frame sequence and `capture_qpc_ms` flow into `runtime/src/trace.ts`; traces carry `t_capture`, `t_prefill`, `t_decode`, `t_dispatch`, `t_app`, plus fresh/cached prefill token splits, and are exported through observe for Amdahl-based analysis.
- [x] **P5-4 (Optimistic state + on-demand history)**: Spatial LayerFS adds optimistic-versioned host state and content-deduplicated `history_blobs` with offset pagination; `inframe.recall` exposes `spatial_history` / `spatial_history_blob` so models pull artifacts on demand instead of receiving quadratic full-history context.
- [ ] **P5-5 (Physical acceptance)**: Measure first-delta frame latency, physical mouse/Esc preemption latency, and export complete real interaction traces on the physical Windows desktop.

