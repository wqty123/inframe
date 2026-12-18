# Inframe v2

**Universal OS-Level Spatial Companion & Agent Bridge (Sky Paradigm).**

Boot your PC, launch any Agent with the Inframe plugin loaded (Claude Code, Codex, Gemini CLI, DSH, or any MCP/ACP agent), and gain universal full-desktop multimodal perception, click-through in-place rendering, and reversible OS actions—without interfering with normal computer use.

## Architecture (2 Layers, 4 Universal Primitives)

Inframe v2 replaces scenario-specific plugins with **one general-purpose Sense → Focus → Agent → Paint/Act loop**:

```text
User's Agent (MCP / ACP)
        │
        ├── runtime/ (@inframe/runtime)
        │     Unified TypeScript core: multimodal attention & 200ms EVS timeline,
        │     screen context packer, overlay scheduler, reversible executor with
        │     confirm_writes + physical preemption, SQLite recall ledger, Spatial LayerFS,
        │     zero-token speculative ROI warming, gaze pronouns, MCP bridge
        │
        └── native/win-layer1/ (Rust)
              Always-on Windows OS Layer 1 daemon:
              - Click-through transparent overlay (WS_EX_LAYERED | TRANSPARENT | NOACTIVATE)
              - Unified sensing (windows-capture, uiautomation, global-hotkey, Windows.Media.Ocr)
              - Shared ONNX Runtime DirectML (OpenSeeFace gaze, sherpa-onnx voice/VAD, MobileSAM)
              - ROI-first local inference plus CreateFileMapping zero-copy image/mask transport
              - General OS actions (enigo, Win32 APIs, optional hudhook for games)
```

### 4 Universal MCP Primitives

| Tool | Responsibility |
|---|---|
| `inframe.observe` | Returns the unified attention snapshot: pointer/gaze focus, cropped screen capture, OS accessibility tree / OCR text, and spoken/typed intent with 200ms Eye-Voice Span (EVS) deictic references |
| `inframe.paint` | Renders, updates, or clears non-focus-stealing content at screen coordinates or anchored to a host window/client surface; clipping follows foreground, occlusion, movement, and minimize events |
| `inframe.act` | Executes general reversible OS primitives (pointer/keyboard, UI/file actions, system APIs like wallpaper updates) behind host-enforced `confirm_writes` gating, instant physical-input preemption, and LIFO rollback |
| `inframe.recall` | Queries local SQLite temporal/spatial memory (`node:sqlite` WAL + FTS5 + `EXCLUSIVE` locking), spatial commits, branches, workspaces, objects, and compact warmed local context |

Every scenario—wallpaper in-place editing, hovering an icon + Space to move/delete, gaze + voice questions, in-place translation/explanation across any app or game, and live co-pilot guidance—emerges from the same 4 primitives with zero hardcoded scenario modules.

### Fast spatial memory and interaction loop

- Gaze dwell over 150ms warms a local 512×512 UIA/OCR/background context with zero cloud token use; voice/deictic triggers dispatch an immediate Rust `glint` before heavier segmentation or model work.
- Images and masks use Windows shared-memory descriptors rather than large Base64 JSON payloads; control messages stay compact NDJSON.
- `inframe.paint` supports streaming `begin/delta/ready/cancelled` updates; physical mouse/Esc preemption returns `input.nack`, and interaction traces expose capture QPC plus five latency phases.
- Spatial LayerFS keeps overlay edits ephemeral and rewindable until committed into durable content-addressed SQLite branches keyed by document/page/host fingerprints; optimistic state versions and paged history blobs avoid quadratic context replay.
- Semantic portals, live surfaces, local hide/move/undo micro-ops, cognitive-blockage glints, and `$1/$2/$3` gaze pronouns are built from the same four primitives rather than scenario-specific modules.

## Quick Start

```bash
npm install
npm test
```

## Documentation

- [Architecture (`docs/architecture.md`)](docs/architecture.md)
- [Roadmap (`docs/roadmap.md`)](docs/roadmap.md)
