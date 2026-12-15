# Universal Agent Bridge — Outbound Router + Inbound MCP Server

`inframe` is agent-agnostic: it never hard-codes one model vendor. The bridge has two directions that meet in the middle, and they share one contract layer (`@inframe/core-types`: `bridge.ts`, `agent.ts`, `plugin.ts`).

```text
                       ┌──────────────────────────── inframe host ────────────────────────────┐
   ContextBundle ──▶   │  UniversalProviderRouter (outbound)        InframeMcpServer (inbound)  │   ◀── external agent
   + intent            │   ├─ AgentProviderAdapter per provider      ├─ stdio transport (bin)   │       calls screen tools
                       │   │   dsh / claude_code / codex /           ├─ Streamable HTTP (/mcp)  │
                       │   │   gemini_cli / opencode / acp / local   └─ PermissionMode gate     │
                       │   └─ session handoff (ProviderHandoffPacket)                           │
                       │  AcpStdioClient (ACP v1) ── session/new.mcpServers ──▶ agent process  │
                       └────────────────────────────────────────────────────────────────────────┘
```

## 1. Outbound: T3-style `UniversalProviderRouter`

Source: `packages/agent-bridge/src/index.ts`, contracts in `packages/core-types/src/bridge.ts`.

| Piece | Meaning |
|---|---|
| `ProviderKind` | `dsh`, `claude_code`, `codex`, `gemini_cli`, `opencode`, `acp`, `local` |
| `AgentProviderAdapter` | One provider implementation: `startSession(anchorFingerprint)`, `sendTurn(session, ctx, intent, onEvent, handoff?)`, `cancelTurn`, `disposeSession`, plus `ProviderCapabilities` (`text/vision/act/stream/resumableSession`) |
| `AgentSessionRef` | Opaque provider session handle bound to the screen anchor fingerprint it was opened on |
| `ProviderHandoffPacket` | Self-contained migration payload: `from/to provider`, `anchorFingerprint`, `reason`, optional `summary`, `transcript`, `pendingIntent`, `metadata` |
| `UniversalProviderRouter` | Registry of adapters + live sessions; `startSession`, `handoffSession` (opens a session on the target and returns the packet), `sendTurn` (routes to the session's provider, optionally with a handoff packet) |

Failure behaviour is explicit: unknown provider/session ids throw `AGENT_ADAPTER_NOT_FOUND: …` / `SESSION_NOT_FOUND: …`; nothing silently falls back to another provider.

`AgentBridge` + `MockAgentAdapter` + `OpenAICompatibleAdapter` remain as the P1 thin path (`invoke(ctx, intent, onEvent)`); `OpenAICompatibleAdapter` posts a non-streaming `/chat/completions` request and reports upstream failures as `BYOK_UPSTREAM_ERROR: <status>`.

## 2. ACP v1 over stdio: `AcpStdioClient`

Source: `packages/agent-bridge/src/acp-stdio.ts`, framing helpers in `src/acp.ts`.

Transport rules (ACP v1, same as MCP stdio): one UTF-8 JSON-RPC 2.0 message per `\n`, no embedded newlines; `stdout` carries protocol frames only, child `stderr` goes to `onDiagnostic`.

Lifecycle (`AcpStdioClient.spawn(options)`):

1. **spawn** — child process with `stdio: ['pipe','pipe','pipe']`; missing executable rejects with `ACP_SPAWN_FAILED`.
2. **`initialize()`** — sends `{ protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo }`. `fs`/`terminal` are declared `false`: inframe does not let the agent read or write host files, and answers any such agent→client request with JSON-RPC `-32601`.
3. **`newSession({ cwd, mcpServers })`** — converts registrations to the ACP wire shape (`env` as an ordered `{ name, value }[]`) and passes inframe's own MCP server first. The agent connects back to `@inframe/mcp-server` by itself; that is the one-handshake bidirectional bridge.
4. **`prompt(sessionId, text, { onText })`** — sends `session/prompt`; `session/update` notifications are collected (`agent_message_chunk` text is concatenated, `plan`/`tool_call*` updates kept in `updates`), resolves with `{ stopReason, text, updates }`.
5. **`cancel(sessionId)`** — sends the `session/cancel` notification; the agent is expected to stop and answer the in-flight `session/prompt` with `stopReason: "cancelled"`.
6. **`close(graceMs = 2000)`** — ends stdin, waits for exit, kills the child after the grace period, rejects pending requests with `ACP_CONNECTION_CLOSED`; idempotent.

Agent → client requests:

| Method | Handling |
|---|---|
| `session/request_permission` | Routed to `permissionHandler(request)` which returns an `optionId` from the offered options. No handler → **fail closed** (cancelled). Unknown `optionId`, `null`, or a throwing handler → `{ outcome: { outcome: 'cancelled' } }`. Never auto-approves. |
| anything else | JSON-RPC error `-32601 Method not found` |

Failure modes are typed and observable: `AcpRpcError` (code/message/data), `ACP_REQUEST_TIMEOUT` (per-request timer, default 60 s), `ACP_PROCESS_EXITED` (child died; all pending requests and later calls reject), `ACP_CONNECTION_CLOSED`, `ACP_INVALID_RESPONSE` (missing `protocolVersion` / `sessionId`), `ACP_ALREADY_INITIALIZED`.

`buildInframeMcpRegistration(mcpBinPath, { permissionMode })` produces the `mcpServers[0]` entry pointing at `inframe-mcp` with a fail-safe mode (`read_only` by default).

## 3. Inbound: `@inframe/mcp-server`

Source: `packages/mcp-server/src/`. Transport-agnostic `InframeMcpServer` handles `initialize` (protocol `2024-11-05` … `2025-11-25`), `ping`, `tools/list`, `tools/call`.

- **stdio** (`stdio.ts` + `bin.ts`): newline-delimited frames; stdout protocol-only; malformed lines answer `-32700` without breaking the loop; waits for in-flight handlers before resolving on EOF.
- **Streamable HTTP** (`http.ts` + `bin.ts --transport http`): loopback-only endpoint `POST/GET/DELETE /mcp`; JSON responses (no SSE; `GET` → 405); `initialize` issues `Mcp-Session-Id`, later requests/notifications must present it (missing → 400, unknown/expired → 404, idle TTL 30 min), `DELETE` terminates; `Origin` loopback allowlist (403), `MCP-Protocol-Version` validation (400), body cap 1 MiB (413).
- **Permission gate** (`tools.ts`): `read_only` (default) blocks non-read-only tools with `isError` + `INFRAME_PERMISSION_DENIED` **without executing the handler**; `confirm_writes` / `full_access` allow them.
- **Placeholder core tools**: the six `CORE_MCP_TOOL_SPECS` are listed but answer `HOST_BRIDGE_NOT_ATTACHED` until the in-host runtime replaces them with `registerTool(spec, { replace: true })`.

## 4. End-to-end sequence (ACP agent + inframe tools)

```text
host                     AcpStdioClient                 ACP agent                inframe-mcp (stdio/http)
 │  spawn agent ─────────▶│                               │                               │
 │                        │── initialize ────────────────▶│                               │
 │                        │◀─ agentCapabilities ──────────│                               │
 │                        │── session/new { mcpServers:[inframe] } ──▶                      │
 │                        │◀─ sessionId ──────────────────│                               │
 │                        │── session/prompt ────────────▶│── tools/list ────────────────▶│
 │                        │◀─ session/update chunks ──────│◀─ tools/call inframe_* ───────│
 │                        │◀─ session/request_permission ─│   (bytes gated by mode)       │
 │                        │── outcome(selected/cancelled)▶│                               │
 │                        │◀─ stopReason ─────────────────│                               │
```

## 5. What is deliberately not here

- No cloud relay, no credential storage: BYOK keys stay in the host process (`OpenAICompatibleAdapter` options) and never reach the Ledger or logs.
- Native ACP agents that do not speak the v1 stdio transport are reached through `ProviderKind: 'acp'` adapters, not through `AcpStdioClient`.
- `confirm_writes` is not an interactive prompt yet; it behaves like `full_access` and defers elicitation to the host runtime.
