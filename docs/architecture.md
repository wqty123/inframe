# Newtype v2 Architecture

> **Baseline:** `main @ eb7ea5683be2ff5563263162011c780b0e5f9127` (2026-12-31). This document describes structure, not acceptance: offline-verified statuses and physical-desktop gaps are tracked in [roadmap.md](./roadmap.md). Mainline increments #343–#353 are summarized there.

## 1. Core Design Philosophy

Newtype is **not** a browser extension and **not** a collection of scenario-specific modules. It is a **single, general-purpose OS-level Spatial Companion** that launches alongside the user's Agent and operates invisibly across the entire desktop:

1. **Zero interference by default**: The native overlay window is `WS_EX_TOPMOST | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE`—mouse clicks and keystrokes pass straight through to Windows, and it never steals focus or appears in Alt-Tab.
2. **Zero scenario hardcoding**: Translation, wallpaper editing, icon manipulation, code explanation, and live co-pilot guidance all flow through the same 4 universal primitives (`observe`, `paint`, `act`, `recall`).
3. **Reuse mature open-source foundations**: Rather than hand-rolling CV calibration, MCP wire parsers, or custom file locks, Newtype builds on proven open-source runtimes.

## 2. Two-Layer Structure

### Layer A — `runtime/` (`@newtype/runtime`, TypeScript)
Single cohesive Node 22+ package containing:
- `types.ts`: Minimal orthogonal domain contracts.
- `attention.ts`: O(1) bounded `RingBuffer` for 120–250Hz gaze/pointer streams, `OneEuroFilter2D`, `IdtFixationDetector`, `DeicticTimeline` (~200ms Eye-Voice Span), `ExternalGazeStreamAdapter`, and `MultimodalFocusResolver`.
- `overlay.ts`: Transparent click-through surface scheduler (`OverlaySurfaceManager`) supporting create/update/clear patches with TTL and z-order.
- `executor.ts`: `ReversibleExecutor` owning the full `prepare → preview → confirm_writes → commit → rollback` lifecycle, hard-protected target blocking (`password_field`, `secure_input`), and instant physical-input preemption with LIFO rollback.
- `ledger.ts`: Local temporal & spatial recall store (`SqliteRecallLedger` using `node:sqlite` WAL + FTS5 + OS-enforced `PRAGMA locking_mode = EXCLUSIVE`, plus `InMemoryRecallLedger` for tests).
- `spatial.ts`: Stateful spatial object graph with stable object IDs, bounding boxes, text/style attributes, and topology (`insideOf`, `nearest`, directional relations) for multi-round object-directed edits.
- `spatial-layerfs.ts`: Spatial memory engine following Immutable Base + Ephemeral Workspace + Durable Shared History. Overlay mutations are `.lww` ephemeral entries until explicitly committed; content-addressed Spatial Commits, branches, rewind, and remount are persisted in a single SQLite file keyed by document/page/host fingerprints.
- `bridge.ts`: `NewtypeRuntime` lifecycle (`STOPPED → STARTING → ACTIVE ⇄ PAUSED → STOPPING → STOPPED`), streaming `begin/delta/ready/cancelled` paint state, and the 4 universal MCP tool handlers, designed to mount directly onto the official `@modelcontextprotocol/server` + `@modelcontextprotocol/node` SDK. It also exposes deterministic local spatial micro-ops (`spatial.portal`, `spatial.live_surface`, `spatial.move`, `spatial.hide`, `spatial.commit`, `spatial.branch`, `spatial.rewind`, `spatial.state_update`, `spatial.history_put`) that close over the runtime state graph without an LLM round trip.
- `hwnd-lifecycle-bus.ts`: typed focus/move/tab-switch/close window lifecycle subscriptions with per-HWND filtering, dedupe, close cleanup and leak-free teardown (#352).
- `transform-cache-sqlite.ts`: durable SQLite-backed `transform_cache` and viewport-first `translateTransformViewport` block transform pipeline (#348).
- Fast local attention loop: gaze dwell over 150ms warms a compact 512×512 local context (UIA/OCR/background metadata only) with zero cloud token use; recent 5s gaze trails resolve `$1/$2/$3` pronouns; regression-saccade/dwell blockage produces a sub-second L0 glint that can expand into a paper-adaptive hint only after deliberate gaze dwell.
- `trace.ts` attributes interactions to capture QPC plus `t_capture/t_prefill/t_decode/t_dispatch/t_app`; physical input produces `input.nack`, synchronously clears ephemeral streaming ink in the daemon, cancels open paint streams in runtime, and blocks prepared commits.

### Layer B — `native/win-layer1/` (Rust)
Single lightweight Windows daemon spawned and managed by the Agent plugin:
- **Overlay (`overlay.rs`)**: Full-desktop click-through transparent composition surface with acknowledged streaming incremental repaint, optional host-window anchors, WinEvent-driven tracking, asynchronous scroll-anchor lookup, and Z-order aware visible-region clipping. Document-scoped anchor helpers (`anchor_occlusion.rs`) provide pure `AnchorKey`/`AnchorLifecycle`, `compute_visible_rects`, and `apply_anchor_offset` plus optional `PaintAnchor.documentKey` (#347); they are unit-tested but **not yet called from the live overlay loop**. Glint visuals reattach after hide (#343).
- **WebView2 L1 host (`assets/l1-host/`)**: The visible UI host renders math with vendored KaTeX 0.16.47 (sanitized HTML; `KATEX_MAX_TEX_CHARS = 4096`, 128-entry cache) and diagrams with Mermaid 11.17.2 (`securityLevel: 'strict'`, `maxTextSize 60000`, `maxEdges 500`, 4 s timeout, SVG allow-list), plus DOMPurify 3.2.4; vendors are lazy-loaded (~4.08 MiB total). The universal UI component catalog (`components/catalog.mjs`, `inline_mask_text.mjs`, `widgets.mjs`, `components.css`) is imported before `host_ready`; `ui_catalog` / catalog-type diagram payloads use `patchElement` for same-type updates and forward `newtype:ui-action` through the existing interaction channel (#346/#350).
- **Hook driver (`native/win-hook-driver/`)**: Scenario B header-only salvage and OS-layer contracts: safety inspector, detour/hook-watchdog boundaries, DirectWrite pre-raster text observations, DXGI present frame clock (`os_layer_capture.hpp`), a local quantized NMT interface (`local_nmt_interface.hpp`), `dirty_tile_ncc.hlsl`, CMake skeleton and MinGW-compatible dynamic kernel32 lookups (#349). Offline C++ contract tests only; real game/anti-cheat/hook acceptance is still pending.
- **Read-only diagnostics (`ipc.rs`)**: `layer1.state` and `layer1.hitRegions` expose component bounds/rect/physicalBounds, `l1Owned`, exStyle, capture visibility/affinity, and epoch/hit-region state over the local pipe. They add no runtime MCP primitive (#351).
- **Sensing (`sense.rs`)**: `windows-capture` (WGC 60fps capture), `uiautomation` (Windows UIA tree), `global-hotkey` (reserved trigger keys), `Windows.Media.Ocr` (zero-dep OS OCR).
- **Local AI (`src/ai/` + `ai_service.rs`)**: Split into `src/ai/mod.rs` (module wiring & shared types), `src/ai/onnx.rs` (ONNX Runtime DirectML host & OpenSeeFace gaze inference), `src/ai/asr.rs` (**sherpa-onnx** streaming ASR + Silero VAD with word-level timestamps), `src/ai/vision.rs` (**MobileSAM / SAM 2** + **OmniParser v2** point-prompt masks and UI icon detection), and `ai_service.rs` (daemon service lifecycle, scheduling, and IPC bridge) running open-source models in-process with zero video-frame copies.
- **System Tray (`tray.rs`)**: Lightweight Windows notification-area tray icon providing daemon status visibility, quick pause/resume toggles, and clean exit controls without stealing window focus. Capture-visibility startup reads persisted `settings.json` (explicit `NEWTYPE_OVERLAY_CAPTURE_VISIBLE` still wins; default stays `WDA_EXCLUDEFROMCAPTURE`), and tray command 1007 sets visibility in-process and persists it even without the runtime HTTP server (#351).
- **Background Sampling (`bg_sampler.rs`)**: Samples host window background color, luminance, contrast, and surrounding whitespace so `runtime/` can adapt overlay ink and paper-like light/dark styles before painting.
- **Ambient Typing (`ambient_typing.rs`)**: Coordinates ambient typing capture, idle TTL safety cutoffs, and non-intrusive routing alongside `spatial_ink.rs`, `ime_candidate.rs`, and `tsf_host.rs`.
- **Actions (`act.rs`)**: `enigo` (pointer/keyboard injection) + Win32 Shell / `IDesktopWallpaper` reversible primitives. Low-level physical mouse/keyboard hooks distinguish real input from injected automation and return `input.nack` before conflicting commits. `callout` is L1-owned and routed through the existing host DOM drag path (#351).
- **Surface-aware rendering**: OCR/UIA visual samples (`bg_sampler.rs`) expose host background, contrast, and whitespace so `runtime/` can choose paper-like light or dark overlay styles before painting.
- **ROI-first inference and zero-copy data plane**: local MobileSAM/OmniParser work can crop the `t_word - 200ms` gaze-centered 512×512 ROI before encoder inference. Large BGRA frames and mask bytes are published through named Windows `CreateFileMapping` shared memory (`layer1.capture.roi`, `layer1.ai.segmentShared`); NDJSON remains the control plane and carries only descriptors/bounds.

## 3. Security & Safety Invariants

- **Strict Loopback Validation**: Local HTTP bridges accept only verified IPv4 `127.0.0.0/8` (4 valid octets), `localhost`, or `::1`/`[::1]`—never prefix-matching `127.*`.
- **Fail-Closed `confirm_writes`**: Any `newtype.act` call under `confirm_writes` mode requires an explicit host confirmation callback returning `true`; missing or rejected callbacks fail closed.
- **Hard-Protected Targets**: `password_field` and `secure_input` targets are unconditionally blocked from automated writes with no bypass flag.
- **Physical Preemption**: Any physical pointer movement, keypress, or Escape press increments the native preemption sequence, emits `input.nack`, cancels open streaming paint, blocks conflicting prepared commits, and rolls back uncommitted/previewed state in LIFO order.
- **Renderer parity gate**: The candidate pure-Rust math/Mermaid renderers evaluated in [docs/rfcs/native-math-mermaid-evaluation.md](./rfcs/native-math-mermaid-evaluation.md) are not production dependencies; any adoption must re-run the existing sanitizer/input-limit contract tests, a Windows GNU compile spike, and a parity corpus before replacing the WebView2 KaTeX/Mermaid path.
