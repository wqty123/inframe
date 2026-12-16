# inframe

Open-source, agent-agnostic **Layer 1 Screen Companion & Universal Agent Bridge** plugin.

`inframe` sits transparently above any app or desktop surface: it treats continuous **user attention** (hover dwell, scroll regression, webcam/Tobii gaze + ~200ms Eye-Voice Span deictic binding) as a first-class input, renders zero-reflow overlays and safe in-place text replacements, provides Skydive-grade live voice+video copilot actuation with physical human-priority override, and acts as a bidirectional universal bridge (outbound multi-agent router + inbound MCP Tool Server) for any AI agent (DSH, Claude Code, Codex, Gemini CLI, OpenCode, ACP, or local models).

## Repository Map

### TypeScript Monorepo (`packages/*` — 14 Packages)
| Package | Responsibility |
|---|---|
| `@inframe/core-types` | Zero-dependency domain contracts in 15 modules (primitives, errors, attention, anchor, trigger, surface, scene-transaction, multimodal, policy, hook, plugin, agent, bridge, lease, ipc), each importable as a granular subpath (`@inframe/core-types/primitives`, …/attention, …/multimodal, …/scene-transaction, …/bridge) |
| `@inframe/attention-bus` | Continuous attention signals, Horvitz NEVA utility gate, 1€ Filter, I-DT fixation detector, Fovea deictic timeline; Tier A webcam gaze pipeline (`gaze-calibration.ts`: FaceMesh feature extraction, head-pose compensation, 5/9-point kernel-ridge calibration with per-device/DPI persistence, `WebcamGazePipeline` orchestrating 1€ → I-DT → `DeicticTimeline` → `MultimodalDeicticResolver`), and Tier B `TobiiHardwareAdapter` (120–250 Hz `TobiiStreamsBridgePort` stream → validity/confidence gating, dwell tracking, measured-Hz, disconnect handling) |
| `@inframe/trigger-router` | Declarative trigger predicates (`and(gazeDwell(R), key(Space))`) and reserved hotkey arbitration |
| `@inframe/anchor-tracker` | 60fps scroll/zoom anchor tracking and fallback hierarchy |
| `@inframe/surface-renderer` | Zero-reflow transparent overlay placement, background/contrast matching, and L1–L4 depth rendering |
| `@inframe/policy-router` | Persistent cross-app policies, default safety `exclude` set, `fallbackChain`, and `DefaultSafetyInspector` |
| `@inframe/agent-bridge` | T3-style `UniversalProviderRouter` with mid-Frame session handoff, ACP v1 stdio client (`AcpStdioClient`: spawn agent → `initialize` → `session/new` MCP injection → streaming `session/prompt` → `session/request_permission` routed to a fail-closed handler), and `OpenAICompatibleAdapter` |
| `@inframe/mcp-server` | Inbound MCP Tool Server: JSON-RPC 2.0 protocol server (`initialize` / `ping` / `tools/list` / `tools/call`), stdio **and** loopback Streamable HTTP transports, `inframe-mcp` CLI, 6 core tool specs gated by host-enforced `PermissionMode` |
| `@inframe/live-copilot` | Skydive-grade live co-pilot controller: plan/step state machine, speculative `prepare()` pre-staging, irreversible-step confirmation with timeout, physical pointer/keyboard preemption with LIFO rollback, double-Esc panic stop, speed-scaled injected cursor, coaching overlay, event + Ledger hooks |
| `@inframe/ledger-store` | Append-only spatial+temporal Recall Ledger (`InMemoryLedgerStore` + durable `SqliteLedgerStore` on `node:sqlite` with WAL, FTS5 search), `DataDirLeaseManager` with in-process + cross-process `.inframe-lease.json` lock file (atomic create, live-PID conflict, dead-PID/corrupt stale reclaim), and `TransactionCoordinator` |
| `@inframe/local-fast-path` | Content-addressed SHA-256 LRU cache and viewport batch coalescing for zero-API-cost local translation; pluggable `LocalTranslationEngine` adapters (`ProcessWorkerTranslationEngine` newline-JSON stdio worker, loopback-only `HttpTranslationEngine`), `ja/en -> zh-CN` pair gate, and `runLocalTranslationBenchmark` (< 40ms/batch budget) |
| `@inframe/host-browser-adapter` | Browser/Electron L3 DOM text replacement (`BrowserDomTextSurface`) with instant rollback and Shadow DOM overlay; incremental `DomSnapshotDelta` application (`DomSnapshotState`), `BrowserDomSceneProvider` (`ISceneGraphProvider`, `dom_a11y`), and generation-guarded `createDomTextReplaceAction` (`IReversibleAction`) for `TransactionCoordinator` |
| `@inframe/host-desktop-adapter` | Windows desktop L3 host adapter: `WinUiaSceneProvider` (UIA tree → `ISceneGraphProvider`, `win_uia` source, runtimeId native refs, focus prior), `PixelSegmentationProvider` (segmentation backend → NMS-suppressed `ISceneGraphProvider`, deterministic open-vocabulary label → `VisualEntityKind` rules), `createDesktopWallpaperReplaceAction` (reversible `wallpaper_replace` action with previous-wallpaper restore), `LocalMediaStreamBridge` (pluggable video/audio `MediaEncoderPort`, drop-oldest bounded queue, monotonic timestamps) and `CopilotMediaSession` (transcript → `LiveCopilotController` plan/act loop) |
| `@inframe/plugin-entry` | BYOK lifecycle orchestrator: manifest validation + `CapabilityLease` issuance (fail-closed on missing required capabilities or non-private manifest), `STOPPED → STARTING → ACTIVE ⇄ PAUSED → STOPPED` with complete teardown (frames closed, attention reset, reversible actions rolled back LIFO, closable Ledger closed, lease released), lease-expiry fail-safe, `executeReversible` via `TransactionCoordinator` |

### Native Windows Scaffolds (`native/*` — 2 Crates)
| Crate | Stack | Responsibility |
|---|---|---|
| `native/win-layer1` | Rust + HLSL | DirectComposition overlay (`WDA_EXCLUDEFROMCAPTURE` Build 19041+ guarded), WGC capture, 16×16 GPU NCC compute shader, Raw Input override |
| `native/win-hook-driver` | C++20 / CMake | Optional whitelisted L4 `DirectWrite` shadow-cache & `DXGI Present` hooks behind fail-closed `SafetyInspector` |

### Architecture & Design Docs (`docs/*`)
- `docs/design/inframe-design-v0.2.md` — Product vision, scenarios A–F, and Attention System (§7.5)
- `docs/architecture/plugin-detailed-design.md` — End-to-end plugin specification
- `docs/architecture/architecture-contract.md` — Module boundaries, IPC v1 schema (`native/protocol/ipc-v1.schema.json`), and invariants
- `docs/architecture/universal-bridge-design.md` — Bidirectional T3/ACP/MCP bridge architecture
- `docs/architecture/live-copilot-design.md` — Real-time copilot actuation & safety guardrails
- `docs/architecture/deep-dive-systems-engineering.md` — DirectComposition, WGC, DirectWrite immutability, Horvitz NEVA, SQLite WAL
- `docs/architecture/eye-tracking-and-deictic-fusion.md` — Webcam MediaPipe + Tobii SDK, 1€ Filter, I-DT, and Fovea Eye-Voice Span fusion
- `docs/roadmap/implementation-backlog.md` — M1–M4 parallel execution board

## Quick Start

```bash
npm install
npm test
```

> **Requirements**: Node.js ≥ 22.5 (`node:sqlite` powers the durable local Ledger; it emits a one-time `ExperimentalWarning` on stderr).

### MCP over stdio

`@inframe/mcp-server` ships a runnable stdio MCP server (`inframe-mcp` bin, protocol revisions `2024-11-05` … `2025-11-25`). `stdout` carries JSON-RPC frames only; every diagnostic goes to `stderr`. The permission mode defaults to `read_only` (write tools are rejected with an `isError` result, code `INFRAME_PERMISSION_DENIED`); raise it explicitly with `--permission-mode confirm_writes|full_access` or `INFRAME_MCP_PERMISSION_MODE`.

```bash
# after `npm run build`
node packages/mcp-server/dist/src/bin.js --permission-mode read_only
# e.g. register with an MCP client
#   claude mcp add inframe -- node <repo>/packages/mcp-server/dist/src/bin.js --permission-mode read_only
```

The six `CORE_MCP_TOOL_SPECS` are listed as placeholders and answer `HOST_BRIDGE_NOT_ATTACHED` until the in-host runtime replaces their handlers via `server.registerTool(registration, { replace: true })`.

#### Streamable HTTP transport

```bash
node packages/mcp-server/dist/src/bin.js --transport http --host 127.0.0.1 --port 8765 --permission-mode read_only
# -> [inframe-mcp] serving MCP over Streamable HTTP at http://127.0.0.1:8765/mcp
```

- One endpoint (`POST/GET/DELETE /mcp`), JSON response mode (`application/json`, no SSE stream → `GET` returns 405).
- `POST` accepts one JSON-RPC message; `initialize` answers with an `Mcp-Session-Id` response header that every later request and notification must echo (`400` missing, `404` unknown/expired; sessions expire after 30 min idle). `DELETE` with the header terminates the session.
- `Origin` is checked against loopback origins (`localhost` / `127.0.0.1` / `::1`) so browser pages cannot drive the bridge; non-loopback `--host` values are refused at startup.
- `MCP-Protocol-Version` is validated when sent; bodies over 1 MiB are rejected with 413.
- Programmatic use: `createMcpHttpServer(server, { host, port, path, allowedOrigins, maxBodyBytes, sessionTtlMs })` returns `{ url, port, activeSessionCount(), close() }`.

> **GitHub Actions CI**: `.github/workflows/ci.yml` runs on every push to `main` and every PR — Node 22 `npm ci` → `npm run build` → `npm test`, plus `cargo check` on `native/win-layer1` and a CMake configure of `native/win-hook-driver` on `windows-latest`.
