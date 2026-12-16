# Inframe v2 Architecture

## 1. Core Design Philosophy

Inframe is **not** a browser extension and **not** a collection of scenario-specific modules. It is a **single, general-purpose OS-level Spatial Companion** that launches alongside the user's Agent and operates invisibly across the entire desktop:

1. **Zero interference by default**: The native overlay window is `WS_EX_TOPMOST | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE`—mouse clicks and keystrokes pass straight through to Windows, and it never steals focus or appears in Alt-Tab.
2. **Zero scenario hardcoding**: Translation, wallpaper editing, icon manipulation, code explanation, and live co-pilot guidance all flow through the same 4 universal primitives (`observe`, `paint`, `act`, `recall`).
3. **Reuse mature open-source foundations**: Rather than hand-rolling CV calibration, MCP wire parsers, or custom file locks, Inframe builds on proven open-source runtimes.

## 2. Two-Layer Structure

### Layer A — `runtime/` (`@inframe/runtime`, TypeScript)
Single cohesive Node 22+ package containing:
- `types.ts`: Minimal orthogonal domain contracts.
- `attention.ts`: O(1) bounded `RingBuffer` for 120–250Hz gaze/pointer streams, `OneEuroFilter2D`, `IdtFixationDetector`, `DeicticTimeline` (~200ms Eye-Voice Span), `ExternalGazeStreamAdapter`, and `MultimodalFocusResolver`.
- `overlay.ts`: Transparent click-through surface scheduler (`OverlaySurfaceManager`) supporting create/update/clear patches with TTL and z-order.
- `executor.ts`: `ReversibleExecutor` owning the full `prepare → preview → confirm_writes → commit → rollback` lifecycle, hard-protected target blocking (`password_field`, `secure_input`), and instant physical-input preemption with LIFO rollback.
- `ledger.ts`: Local temporal & spatial recall store (`SqliteRecallLedger` using `node:sqlite` WAL + FTS5 + OS-enforced `PRAGMA locking_mode = EXCLUSIVE`, plus `InMemoryRecallLedger` for tests).
- `bridge.ts`: `InframeRuntime` lifecycle (`STOPPED → STARTING → ACTIVE ⇄ PAUSED → STOPPING → STOPPED`) and the 4 universal primitives (`observe`, `paint`, `act`, `recall`).
- `mcp.ts`: Mounts the 4 primitives onto the official `@modelcontextprotocol/server` + `@modelcontextprotocol/node` SDK — in-process `McpServer` factory, `serveStdio` stdio entry (`inframe-mcp` CLI), and strict IPv4 loopback Streamable HTTP (`127.0.0.0/8` bind only, Host/Origin guard → HTTP 403, `toNodeHandler` + `node:http`). Tool errors use the `{ ok: false, error: { code, message } }` envelope; `inframe.act` resolves `ActionOp` descriptors through the host's `actionResolver` and keeps `confirm_writes` fail-closed.
- `acp.ts`: ACP v1 client handoff — newline-delimited JSON-RPC over agent stdio (`initialize` → `session/new` with Inframe's MCP server injected into `mcpServers` → `session/prompt` / `session/update` / `session/cancel`), agent→client FS/permission requests with fail-closed default deny.

### Layer B — `native/win-layer1/` (Rust)
Single lightweight Windows daemon spawned and managed by the Agent plugin:
- **Overlay (`overlay.rs`)**: Full-desktop click-through transparent composition surface.
- **Sensing (`sense.rs`)**: `windows-capture` (WGC 60fps capture), `uiautomation` (Windows UIA tree), `global-hotkey` (reserved trigger keys), `Windows.Media.Ocr` (zero-dep OS OCR).
- **Local AI (`ai.rs`)**: Unified ONNX Runtime DirectML host running open-source models in-process with zero video-frame copies:
  - Gaze: **OpenSeeFace** (BSD-2-Clause ONNX) or external **EyeTrax** / **EyeGestures** stream.
  - Voice + word-level timestamps: **sherpa-onnx** (streaming ASR + Silero VAD).
  - Visual segmentation: **MobileSAM / SAM 2** (ONNX) + **OmniParser v2** for point-prompt masks and UI icon detection.
- **Actions (`act.rs`)**: `enigo` (pointer/keyboard injection) + Win32 Shell / `IDesktopWallpaper` reversible primitives.
- **Game Overlay (`hook.rs`, optional P3)**: `hudhook` (DX9/DX11/DX12/OpenGL3 Dear ImGui overlay).

## 3. Security & Safety Invariants

- **Strict Loopback Validation**: Local HTTP bridges accept only verified IPv4 `127.0.0.0/8` (4 valid octets), `localhost`, or `::1`/`[::1]`—never prefix-matching `127.*`.
- **Fail-Closed `confirm_writes`**: Any `inframe.act` call under `confirm_writes` mode requires an explicit host confirmation callback returning `true`; missing or rejected callbacks fail closed.
- **Hard-Protected Targets**: `password_field` and `secure_input` targets are unconditionally blocked from automated writes with no bypass flag.
- **Physical Preemption**: Any physical pointer movement or Escape press immediately aborts active automation and rolls back uncommitted/previewed state in LIFO order.
