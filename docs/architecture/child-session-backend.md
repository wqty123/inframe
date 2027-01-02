# Windows Child Session execution backend (issue #90)

> **ARCHIVED — 历史 DAG / 过渡规划文档（Archived banner，不再维护）**
> 本文为 v0.2 / 早期 DAG 与包级规划期的历史资料，仅作追溯保留，**原文不删、不再更新**；文中的旧 `@inframe/*` / `packages/*` 拓扑、旧 IPC 草案与“规划中 / 待接线”状态**不代表当前实现或验收**。
> 当前基线 `origin/main @ cc1874d67c635b7ed65251ac053da45ea2b0a90d`（PR `#389`–`#400` 已合入）的架构与状态，请以 [`docs/architecture.md`](../architecture.md)、[`README.md`](../../README.md) 与 Issue [#374](https://github.com/wqty123/newtype/issues/374) 为准。

Status: modular PoC boundary landed. Real loopback RDP logon, DWM composition
verification and in-session capture/input remain hardware-gated acceptance items.
This document and `native/win-layer1/src/child_session_backend.rs` describe the
same boundary; when they disagree, the code wins.

## What exists today

| Module | Responsibility |
|---|---|
| `child_session.rs` | Read-only `WTSIsChildSessionsEnabled` probe, explicit `WTSEnableChildSessions` call, SKU/build/route classification, hidden-desktop FFI helpers |
| `child_session_backend::ChildSessionBackend` | Opt-in-gated launch → attach → keepalive → fallback phase machine |
| `child_session_backend::rdp_client` | Strictly loopback RDP endpoint + localhost TCP reachability probe + headless FreeRDP launch plan + `LoopbackRdpClient` boundary |
| `child_session_backend::dwm_keepalive` | Clock-injected DWM liveness policy for the offscreen child-session host |
| `child_session_backend::routing` | Pure occluded-window lane decision + capture/input boundary traits and event types |

Nothing here creates a child session, starts an RDP logon, creates a visible
window or claims a launched session. In particular:

* `probe_child_sessions()` never flips the machine-wide switch (existing #101/#115 contract).
* `ChildSessionBackend::from_classification()` is pure; it enables and launches nothing.
* `probe_loopback_rdp()` opens and drops one TCP connection and always returns
  `sessionEstablished: false`.
* `LoopbackRdpClientPoC::connect()` returns the structured
  `headless_client_not_configured` error until a real headless client is wired
  and verified on hardware.

## Six hard gates

1. **Universal OS-layer semantic interposition.** Routing is keyed by
   `session_id`, `hwnd`, and capability — never by process name or application.
   No WeChat/Qt/Electron branch exists in the backend.
2. **Zero border/focus/cursor hijacking.** No code path here calls `SendInput`,
   `SetCursorPos`, `SetForegroundWindow`, `SwitchDesktop` or `SetThreadDesktop`.
   The child session owns its own cursor/focus; the main desktop keeps its own.
   The RDP launch plan emits no fullscreen/span/multimon options and never
   launches a visible `mstsc.exe` window.
3. **Zero scenario-specific hacks.** Only generic session/window/capability
   inputs; the same lane rule applies to any application in the child session.
4. **Open-source-first (#63).** The RDP boundary targets FreeRDP 3 (headless via
   `/disable-output`) instead of growing a home-grown RDP stack. No third-party
   kernel driver is loaded; the pre-existing `interception.dll` backend stays an
   explicit opt-in unrelated to this lane.
5. **Clean fallback/error boundaries.** Every backend gate or route refusal is a typed snake_case code;
   the default and terminal fallback is `main_session_uia`, then the optional
   `interception_opt_in` route described by the existing classification.
6. **10s E2E / <50ms local deterministic ops.** Phase transitions, keepalive
   policy and route decisions are pure O(1) operations. The one I/O operation
   (localhost TCP accept probe) is bounded by a 250 ms connect timeout and
   normally returns immediately. No sleeping loop lives in this module; the
   caller supplies `now_ms`.

## Lifecycle and gates

```text
Unsupported / Disabled / Unverified      (no launch is possible without opt-in)
Disabled --(explicit WTS enable + re-probe)--> Ready
Ready --(explicit child_session opt-in + loopback listener reachable)--> Launching
Unverified --(child_session opt-in + accept_unverified_sku + listener reachable)--> Launching
Launching --(SessionAttachEvidence: active + new_since_launch + not own session)--> Active
Launching --(launch failed)--> Fallback
Active --(keepalive miss)--> Degraded --(keepalive recovered)--> Active
Degraded --(reconnect exhausted)--> Fallback
any --(stop)--> Stopped
```

Gates enforced by `ChildSessionBackend::request_launch` (no state changes on denial):

* `UnsupportedHost` — classification says the host/build cannot host child sessions.
* `ChildSessionsDisabled` — supported SKU but the machine-wide switch is off;
  only a separate explicit enable call plus a fresh probe can move this.
* `OptInRequired` — `ChildSessionLaunchOptIn::child_session` is false.
* `UnverifiedSkuOptInRequired` — live WTS probe says enabled but the SKU/build
  heuristic cannot vouch for the host. This is the observed Windows Home
  live-enabled case. Launch then needs the extra
  `accept_unverified_sku` opt-in **and** a reachable loopback listener.
* `TransportUnreachable` — no loopback RDP listener answered; on Windows Home the
  TermService listener is typically absent. Stay on `main_session_uia`.
* `InvalidPhase` / `InvalidSessionId` — attach evidence is only accepted from
  `Launching` and must be a non-zero child session id.
* `InvalidAttachEvidence` — the evidence must report the session `active`,
  `new_since_launch`, and must not be the daemon's own session (`session_id`
  from `ProcessIdToSessionId`). A bare id is not accepted.

The documented minimum Windows build is a hard floor: a build below
`MIN_CHILD_SESSION_BUILD` stays `Unsupported` and `accept_unverified_sku` cannot
bypass it. That extra opt-in applies only when the build is supported but the SKU
heuristic disagrees with a live-enabled probe (the Windows Home case).

`Active` is never derived from a capability probe, a listener probe or a launch
request — only from explicit session-attach evidence. `route_tier()` is
`child_session` only while `Active`; every other phase reports `main_session_uia`.
`record_transport_probe()` is only accepted while `Ready`/`Unverified`; after a
launch starts, phase, route and transport state move together only through
`on_keepalive()` / `on_reconnect_exhausted()` / `on_launch_failed()`.

The serialized `ChildSessionBackendStatus` (`sessionAttached` false until attach,
`sessionId` null before attach, `route`, `launchAttempts`, `reason`) never carries
a raw handle and never overclaims a launched session.

## Loopback / headless RDP client boundary

* `LoopbackRdpEndpoint::new` accepts only `127.0.0.0/8`, `::1`, or `localhost`
  (canonicalised to `127.0.0.1`). Any other host name is refused: the logon can
  never leave this machine. Port 0 and empty hosts are invalid.
* `probe_loopback_rdp` performs `TcpStream::connect_timeout` with a 250 ms cap and
  maps refused/timeout/other to a typed `LoopbackProbeOutcome`. It always reports
  `session_established: false`: a TCP accept is not an RDP handshake.
* `headless_freerdp_launch_plan` is the pure open-source contract: `/v:` loopback
  authority, `/u:`, `/from-stdin:force` (password never on argv), `/cert:ignore`
  (loopback-only self-signed certificate), `/sec:nla`, `/bpp:32`,
  `/dynamic-resolution`, `/disable-output`. No fullscreen/span/multimon flag is
  emitted. The caller supplies an installed FreeRDP binary separately and writes
  credentials to its stdin.
* `LoopbackRdpClient` is the injectable boundary a future in-process FreeRDP host
  (or another open-source headless client) implements. The shipped
  `LoopbackRdpClientPoC` implements the probe and returns a structured error for
  `connect`; it never falls back to a visible client and never reports connected.

Hardware-gated remainder: the actual RDP logon, observing the new active WTS
session (attach evidence), the in-session agent that performs WGC/DXGI capture and
UIA reads, and the RDP input-channel transmit path.

## Offscreen DWM keepalive

The loopback RDP connection is what keeps the child session's DWM compositor
active. If it drops, DWM may stop composing and in-session capture can stall or
turn black. The keepalive is the RDP session itself — no window is created and no
desktop is switched.

`DwmKeepAlive` is a pure, `now_ms`-injected policy with defaults
`interval_ms = 2000`, `max_missed = 3`, `reconnect_backoff_ms = 500`:

* `activate(now)` → `Healthy`, first check after one interval; `due(now)` tells the
  caller when to probe.
* `observe(now, true)` → `Healthy`, misses reset, next check after the interval.
* `observe(now, false)` → first miss `Degraded` + `Reconnect`; further misses
  `Reconnecting` + `Reconnect` with backoff; at `max_missed` → `Lost` +
  `FallbackToMainSession`.
* A recovery observation before the limit returns to `Healthy`.
* `deactivate()` returns to `Inactive`; an observation never revives `Lost` — it
  stays `Lost` until `deactivate()` or a fresh keepalive chain is created.

The caller combines this with `ChildSessionBackend::on_keepalive(false|true)` and
`on_reconnect_exhausted()`. The backend marks `Degraded` as soon as trust is lost
and reports `main_session_uia` until recovery.

## Occluded-window capture and input routing

Same session: `window_capture::latest_window_frame` already uses WGC
`CreateForWindow(hwnd)`, so a fully covered window still yields frames while it is
not minimized. UIA semantic patterns (`InvokePattern` / `ValuePattern` /
`SelectionItemPattern`) act without focus or cursor theft. `route_occluded_window`
therefore returns `capture = main_session_window_capture`, `input =
main_session_uia` for a target in the daemon's own session.

Cross session: window handles are scoped to a session's window station, so the
main-session WGC/UIA code cannot address a HWND inside the child session. The
same pure function returns the child-session lane only when the backend is
`Active` **and attached to exactly the target's session**:

| Lane | Capture | Input |
|---|---|---|
| main-session target | `MainSessionWindowCapture` | `MainSessionUia` |
| child-session target (Active, matching session) | `ChildSessionInSessionCapture` | `ChildSessionRdpInputChannel` |
| anything else | typed `NoActiveChildSession` denial → `main_session_uia` |

`ChildSessionCaptureSource` and `ChildSessionInputSink` are the boundary traits. A
frame is metadata only (`hwnd`, size, `sequence`, `frameRef`) — no raw pixels cross
this boundary. `ChildSessionInputEvent` covers pointer move/button/wheel, key and
UTF-16 text for the RDP unicode input path (which does not carry
`LLMHF_INJECTED`). The routing layer never calls main-session `SendInput` for a
child-session target. `current_session_id()` uses `ProcessIdToSessionId` on Windows.

## Proposal 54 FFI safety in `hidden_desktop`

* `enum_desktop_window_proc` returns `FALSE` immediately for `lparam.0 == 0`
  instead of dereferencing null.
* Its push body runs inside `std::panic::catch_unwind(AssertUnwindSafe(..))`; a
  panic is recorded on the enumeration state and the callback returns `FALSE`, so
  it never unwinds across the `extern "system"` boundary. The caller turns the
  recorded panic into `EnumerationFailed` instead of using a partial list.
* `count_platform_desktop` counts with a stack `usize` sink via
  `count_desktop_window_proc` (same null guard + catch boundary) — zero per-window
  allocation. `HiddenDesktop::window_count()` and `status()` use it.
* `read_windows_identity()` is behind a process-lifetime `OnceLock`: the registry
  edition/build identity is loaded once and shared by every probe.

Unit tests cover null-LPARAM guards, panic containment, callback counting, count
== enumeration, cache single-load/sharing, and all backend/keepalive/routing
transitions.

## Hardware acceptance still required

* Windows Pro / Enterprise / Workstation (education only if verified) with
  child sessions enabled and TermService listening on loopback.
* Explicit opt-in enable → re-probe → listener reachable → headless FreeRDP
  connect → a new active WTS session observed → attach.
* A test window in the child session is fully covered on the main desktop;
  in-session capture keeps producing frames with the child session unfocused.
* RDP-channel mouse move/click/wheel and Chinese text input reach the child session;
  main-session `GetCursorPos` and `GetForegroundWindow` stay unchanged.
* DWM stays composed for a sustained run; a dropped connection is detected and
  degrades/falls back via the keepalive policy.
* Windows Home: live WTS may report enabled, but the SKU gate + listener gate keep
  launch behind explicit `accept_unverified_sku`; the default stays
  `main_session_uia`.
