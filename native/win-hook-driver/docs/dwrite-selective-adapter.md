# DirectWrite selective pre-raster adapter (macro adapter 3 subset)

Refs #374.

## Purpose and non-claims

#374 names a Win32/DirectWrite/GDI selective-hook direction as one of three
macro-adapter boundaries. The repository has no separate normative acceptance
list for that adapter beyond the existing hook-driver contracts. This module
is the host-injected, offline-testable adapter skeleton for that boundary:
it turns explicitly registered DirectWrite pre-raster callbacks into the
existing `PreRasterTextObservation` contract plus optional Client Area
geometry.

It is **not** a global interceptor, injector, vtable resolver, production detour
implementation, GDI/DrawGlyphRun extraction path, or proof that every DirectWrite
text path is observable. It does not wire a Rust/TypeScript producer or IPC.
Those remain host integration and real-machine acceptance work.

Safety-gate scope: this adapter keeps the hook-driver's existing mandatory
`SafetyInspector` gate (explicit whitelist, protection/anti-cheat/system-critical
denials). It adds no new anti-cheat detector or exhaustive classification claim;
#374's broader policy discussion does not remove this existing hard gate. The
`is_explicitly_whitelisted` bit is host-supplied data, not a compiled-in list.

## Files

- `src/dwrite_selective_adapter.hpp` — `DWriteSelectiveAdapter`, geometry
  normalization, bounded layout records and the outcome/state/metrics contract.
- `src/os_layer_capture.hpp` — `PreRasterTextObservation.geometry` plus the
  optional `PreRasterTextGeometry` value type (shared Client Area contract).
- `src/dwrite_hook.hpp` — existing lifecycle plus `OriginalForTarget()`, which
  lets a host detour call the backend-provided trampoline after install, and
  checked detach (`DetachCleanlyReported`) that keeps failed removals tracked.
- `tests/dwrite_selective_adapter_tests.cpp` — portable safety, lifecycle,
  geometry, degradation and watchdog tests with fake backend/sink only.

## Host-supplied boundary

The adapter composes `DWriteHook` and `IDetourBackend`; it never looks up a
function and never installs anything by itself. Before calling `AddTarget`, the
host resolves the explicit `CreateTextLayout` and/or `DrawTextLayout` target and
its detour, and supplies the explicit whitelist data needed by the existing
`SafetyInspector::Evaluate(ProcessInspectionContext)`. No executable names,
offsets, signatures or per-title profiles are compiled in.

`AddTarget(boundary, target, detour)` accepts only
`PreRasterTextBoundary::DirectWriteCreateTextLayout` and
`PreRasterTextBoundary::DirectWriteDrawTextLayout`, rejects null pointers,
duplicate boundaries, duplicate target/detour pointers and any call after
attach, and keeps the two DWrite targets separate. `OriginalFor(boundary)`
returns the trampoline produced by `IDetourBackend::Install` so the host detour
can forward to the original function.

Once installed, a target is process-wide; the adapter does not add per-window
selection. Filtering by HWND, if needed, remains host work before observations
are consumed. The adapter provides a same-thread reentry guard for its own
callback, but host detours must still supply correct shadow flags (see below).

## Lifecycle and safety

1. `DWriteSelectiveConfig::enabled` defaults to **false**. `Attach()` in that
   state performs zero `IDetourBackend::Install` calls.
2. `Authorize(context)` (or `AttachForProcess(context, error)`) runs the pure
   `SafetyInspector::Evaluate` over an already-inspected context. It cannot
   prove where that context came from: a production host must use a real
   inspected context, and Win32 hosts should use `AuthorizeCurrentProcess()` /
   `AttachCurrentProcess()`, which call
   `SafetyInspector::InspectProcess(GetCurrentProcessId(), ...)` first. The
   explicit whitelist bit remains host-supplied. `Attach()` refuses an
   unevaluated or denied gate; only `HookDecision::AllowWhitelisted` reaches
   install. A later denial tears an installed adapter down with
   `RollbackAll()` then `DetachCleanly()`.
3. `Attach()` installs the registered targets through `DWriteHook`, which keeps
   reverse-order partial rollback on failure. It then marks observation active.
   Re-attaching an installed adapter is idempotent and only re-arms observation.
4. A denial, null sink or missing target is fail-closed: no observation is
   emitted. State names are `Disabled`, `Ready`, `Denied`, `Unavailable`,
   `Attached`, `RolledBack`, `Detached` and `CleanupPending`.
5. `RollbackAll()` clears captured layout state and observation active state but
   leaves the detours installed. `DetachCleanly()` calls
   `DWriteHook::DetachCleanlyReported`, removes installed targets in reverse
   order and clears authorization so a later attach must pass the gate again.
   If any backend `Remove` fails it stays `CleanupPending` (with the failure in
   `LastError()`), does not claim success, and a retry must finish removal.
   `DetachCleanly` and attach are then retryable; copy/move are disabled and the
   destructor makes a best-effort rollback/detach so missing host teardown does
   not silently leave a callback pointing at a destroyed adapter.
6. Register the adapter with the existing `HookWatchdogCoordinator`: on a stale
   one-second heartbeat it receives `RollbackAll()` before `DetachCleanly()`,
   exactly like `DWriteHook` and `DxgiPresentHook`.

## Two-phase capture flow

The host detours call these methods on the UI/render thread; the adapter is
single-writer and is not thread-safe, matching `DWriteHook`.

1. **CreateTextLayout success** → `OnLayoutCreated(DWriteLayoutRecord)`.
   The record carries the layout handle, copied UTF-16 text, optional BCP-47
   locale, DIP `DWriteTextMetrics`, a `metrics_available` flag and a `shadow`
   flag. The registry is FIFO bounded by `max_layout_records` (default 1024),
   `max_text_utf16_units` (default 32768), `max_total_text_utf16_units`
   (default 524288 summed over records) and `max_locale_bytes` (default 256).
   It replaces a record when a live handle is reused, evicts older records to
   fit a new one, and rejects empty text, invalid handles, shadow records and
   records over its text/locale/total budget. A rejected replacement first
   invalidates the old record for that handle so a stale text can never be
   emitted for the new layout.
2. **DrawTextLayout** → `OnDrawTextLayout(DWriteDrawEvent)`.
   The event carries the layout handle, latest frame index (0 when there is no
   frame), the client-DIP `DWriteClientPlacement` and `geometry_available`.
   The adapter emits one `PreRasterTextObservation` to the supplied
   `IPreRasterTextSink` with boundary `DirectWriteDrawTextLayout`, copied text,
   locale, monotonic `capture_sequence` and optional geometry.

Observations are emitted at the Draw boundary instead of duplicating each text
per Create call: layout geometry depends on the Draw origin. Missing or reused
layout handles are dropped rather than mapped to a different text node. A
shadow record or a draw marked `shadow=true` is skipped so a host-owned
replacement layout is never re-captured; a rejected shadow record also removes
any previous normal record for that handle. The callback entry points are
`noexcept`: sink exceptions become `SinkFailed`, any other callback exception
becomes `CallbackFailed`, and a same-thread reentrant call becomes
`SkippedReentrant` without recursive emission.

The registry has no TTL and cannot observe a layout being released. Pointer
reuse is made safe on the next `OnLayoutCreated` (success or rejection) and on
rollback/detach, but an unobserved destroyed layout can leave its record
addressable until then. A host that needs to cover those layouts must attach
before they are created or supply its own invalidation; this adapter does not
claim to retroactively see already-created layouts.

## Geometry and explicit degradation

`NormalizeDWriteTextGeometry(metrics, placement)` works in the same DIP space:
left/top are added to the Draw origin, right/bottom from width/height, then
intersected with `[0, client_width] × [0, client_height]` and normalized to
`[0,1]`. A partially visible box is marked `PreRasterTextGeometry::clipped`; a
box completely outside the Client Area returns `Unavailable`. All inputs are
finite-checked. No non-finite, zero-size or off-screen result is turned into a
fabricated zero rectangle.

- `x`, `y`, `w`, `h` are always present on a retained geometry.
- `baseline`, when available, is the Client Area absolute normalized y:
  `(origin_y + metrics.top + first-line baseline) / client_height`. It is
  omitted when invalid or outside the client area; it is not rect-relative.
- `font_px`, when available, is `font_size_dip * dpi_scale` in physical pixels;
  it is omitted when either value is invalid. `dpi_scale` defaults to 1.0.
- The caller with a non-identity render-target transform must supply the
  already-transformed client-DIP origin; this layer does not guess Direct2D
  transform/DPI ordering.

| Situation | Outcome | Observation |
|---|---|---|
| metrics present and client area valid | `EmittedWithGeometry` | geometry present (clipped flag if intersected) |
| `geometry_available=false` or `metrics_available=false` | `EmittedTextOnly` | `geometry` absent; text/locale retained |
| invalid/non-finite measurements or off-screen box | `EmittedTextOnly` | `geometry` absent; no guess |
| shadow layout/draw | `SkippedShadow` | no callback |
| no layout record / invalid draw handle | dropped outcome | no callback; no text-node guess |
| sink throws | `SinkFailed` | exception contained; `sink_failures` increments |
| other callback exception | `CallbackFailed` | contained; `callback_exceptions` increments |
| same-instance reentrant call from sink | `SkippedReentrant` | no recursion; `reentrant_skipped` increments |
| failed Remove during detach | `CleanupPending` state | not reported as clean; retry DetachCleanly |

The caller may then use its own explicit fallback chain (for example UIA or
WGC/OCR) when geometry is absent; the adapter never silently substitutes a
different substrate or writes anything. `DWriteSelectiveMetrics` exposes
policy, attach, record, emit, degradation, shadow and sink counters for tests
and host diagnostics.

## Offline validation and remaining integration

The portable tests cover default-off zero installs, unevaluated/denied safety
gates (including revocation after attach), rejected duplicate targets and
post-attach adds, successful attach/trampoline access, partial-attach rollback,
cleanup-pending after failed Remove/rollback and retry, idempotent
rollback/detach, re-authorization after detach, destructor detach,
clipped/off-screen/NaN geometry with absolute baseline, text-only degradation,
stale-handle invalidation on rejected replacement, total text/locale budgets,
bounded capacity, sink exception containment, reentrant-sink suppression and
watchdog rollback-then-detach order. A Windows-only test runs the real
`InspectProcess(GetCurrentProcessId())` gate with false and true whitelist.

Still host work before claiming live acceptance: resolving real DirectWrite
targets/vtable slots, calling the real trampolines, reading `GetMetrics`/
`GetLineMetrics` and locale, emitting a host detour that calls the adapter,
converting HWND Client Area and render-target
transforms to the client-DIP placement, handling pointer reuse/COM lifetime
under concurrency, real attach failure handling, and machine-only display/
Watchdog validation. A future Rust/TypeScript producer could map a retained
observation to the shared LivingNode wire as `substrate: dwrite`,
`writable: readonly`, with `normRect` from `geometry`; that producer and the
real-machine acceptance are deliberately not claimed here.
