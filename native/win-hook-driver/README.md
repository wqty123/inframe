# newtype win-hook-driver — universal OS-layer hook boundary

This directory is the native L3/L4 hook boundary for the newtype universal OS
layer. It captures text **before rasterization** through public OS interfaces
(DirectWrite) and samples the **DXGI Present** frame boundary. The same contract
applies to every app or surface on Windows: there are no per-title profiles,
game-specific offsets, code signatures, window fingerprints, or executable-name
branches in the hook logic. An explicit target whitelist is data supplied by the
host safety gate, not compiled-in game knowledge.

The primitive is deliberately header-only and dependency-free where possible:
a host injects a detour backend and implements sink/worker boundaries locally.
Nothing here installs a hook by itself, and the default build neither downloads
nor vendors/links MinHook/Detours. An opt-in `m417z/minhook-detours` adapter is
available for the host (see [MinHook-Detours backend](docs/minhook-detours-backend.md)).

## Universal capture contract

### 1. Pre-rasterization text (DirectWrite)

- Hooks: DirectWrite CreateTextLayout / DrawTextLayout targets are registered
  on DWriteHook through the pluggable IDetourBackend.
- Contract: src/os_layer_capture.hpp defines PreRasterTextBoundary,
  PreRasterTextObservation, and IPreRasterTextSink.
- An observation carries frame_index, capture_sequence, boundary, layout_handle,
  the source UTF-16 text, an optional BCP-47 locale, and the shadow flag. The
  host-owned replacement layout is marked shadow so its DrawTextLayout output is
  never re-captured.
- src/dwrite_hook.hpp owns the original -> shadow layout map and rolls it back
  instantly to the original rendering path.

### 2. Frame clock (DXGI Present)

- Hook: the DXGI swap-chain Present target (D3D11 or D3D12) is registered on
  DxgiPresentHook through the same IDetourBackend.
- Contract: FrameClock accepts monotonic QPC ticks from the Present boundary and
  returns FrameClockSample {frame_index, qpc_ticks, qpc_frequency, delta_ms}.
  IFrameClockSink receives each sample. The clock is pure C++ and testable without
  Win32; no game-specific timer or wall-clock heuristic is involved.
- The host pairs pre-raster text observations with the latest frame index for
  same-frame translation and overlay ordering.

### 3. Safety gate and watchdog

- src/safety_inspector.hpp is mandatory before attaching any hook: it inspects
  the explicit target, fails closed on inspection failure, and denies
  Protected/ProtectedLight processes, anti-cheat modules, and system-critical
  processes. PS_PROTECTION is decoded and normalized from Win32 query results.
- src/hook_watchdog.hpp implements the 1-second host heartbeat watchdog:
  RollbackAll() then DetachCleanly() exactly once per registered subsystem on
  host loss/disconnect.
- src/detour.hpp is the backend boundary: IDetourBackend / DetourTarget.
  src/minhook_detours_backend.hpp is the opt-in adapter over
  m417z/minhook-detours (pinned v1.0.7, MIT): it maps MH_Initialize,
  MH_CreateHook, MH_EnableHook, MH_DisableHook, MH_RemoveHook and
  MH_Uninitialize onto IDetourBackend and IHookSubsystem. It is not built or
  fetched unless NEWTYPE_WIN_HOOK_DRIVER_ENABLE_MINHOOK_DETOURS=ON (default OFF).

### 4. Local quantized NMT boundary

- src/local_nmt_interface.hpp defines ILocalQuantizedNmtBackend and the pure
  batch request/response types for a local worker adapter.
- Supported backend kinds at the boundary include CTranslate2 and OPUS-MT;
  descriptors carry model_id and a quantization label (for example int8/int4/q4).
  Implementations are host-supplied and local-only: there is no cloud/remote
  fallback, no fake identity echo, and a missing model/worker must be reported as
  a structured error.
- The Rust-side Scenario B adapter and NDJSON worker protocol remain in
  native/win-layer1/src/scenario_b.rs; legacy host integration details are in
  [docs/scenario-b-host-integration.md](docs/scenario-b-host-integration.md).

### 5. Selective DirectWrite pre-raster adapter (macro adapter 3 subset)

- `src/dwrite_selective_adapter.hpp` composes `DWriteHook` with the existing
  `SafetyInspector` gate and `IHookSubsystem` lifecycle. The host still supplies
  resolved DirectWrite targets/detours and measurements; this is not an injector
  or a global interceptor. See
  [docs/dwrite-selective-adapter.md](docs/dwrite-selective-adapter.md).
- Safe by default: `enabled == false` performs zero installs; `Authorize(ctx)`
  must return `AllowWhitelisted` (an unevaluated/denied gate never installs),
  and `Attach` rejects null sinks or missing targets. Win32 hosts should use
  `AuthorizeCurrentProcess`/`AttachCurrentProcess` for the real
  `InspectProcess(GetCurrentProcessId(), ...)` path. Only the two supported
  DirectWrite boundaries can be registered, and only before attach.
- A successful CreateTextLayout `OnLayoutCreated(record)` enters a bounded
  text/locale/metrics registry. `OnDrawTextLayout(event)` emits the existing
  `PreRasterTextObservation` plus optional `PreRasterTextGeometry` to the
  supplied `IPreRasterTextSink`; `OriginalFor(boundary)` exposes the trampoline.
- Geometry is Client-Area normalized `[0,1]`. Partial visibility is clipped and
  marked; bad/missing measurements fall back to text-only with no geometry (never
  a fabricated rect). Shadow layouts are skipped, record/pointer reuse and sink
  exceptions are contained, and watchdog teardown uses RollbackAll then
  DetachCleanly. A failed Remove stays `CleanupPending` for retry; callbacks are
  `noexcept` with same-instance reentry suppression. Live Windows attach,
  detour wiring and runtime producer/IPC remain host work.

## Files

- src/os_layer_capture.hpp — pre-raster text sink, FrameClock, frame sink.
- src/local_nmt_interface.hpp — CTranslate2/OPUS-MT local NMT boundary.
- src/safety_inspector.hpp — fail-closed policy and Win32 inspection.
- src/detour.hpp — pluggable IDetourBackend.
- src/minhook_detours_backend.hpp — opt-in MinHook-Detours IDetourBackend +
  IHookSubsystem adapter (Windows x64/ARM64; requires the CMake option).
- src/dwrite_hook.hpp — DirectWrite shadow-layout hook subsystem.
- src/dwrite_selective_adapter.hpp — host-gated selective DirectWrite pre-raster text/geometry adapter (macro adapter 3).
- src/dxgi_present_hook.hpp — DXGI Present hook subsystem.
- src/hook_watchdog.hpp — heartbeat-driven rollback/detach coordinator.
- shaders/dirty_tile_ncc.hlsl — salvaged GPU dirty-tile/NCC compute helper.
- tests/ — header-only unit tests (safety, watchdog, DirectWrite/DXGI,
  selective DirectWrite adapter, frame-clock/capture/NMT interfaces).
- CMakeLists.txt — C++20 interface library, optional pinned MinHook-Detours backend target, test executable and CTest.
- docs/minhook-detours-backend.md — x64/ARM64 build, pinned FetchContent/external source, lifecycle and ordering notes.
- docs/dwrite-selective-adapter.md — selective DirectWrite pre-raster adapter contract, safe degradation and validation boundaries.

## Salvage provenance (issue 130)

The requested files were located on branch salvage/review-rework-20261224 at
commit 419968da7503f78bd915d351fdd2717edbeb7545: dirty_tile_ncc.hlsl,
safety_inspector.hpp, detour.hpp, hook_watchdog.hpp, and the associated tests
and CMake skeleton. No requested file was missing. Main already carried newer
revisions of the safety/decoder/DirectWrite/DXGI work, so this port keeps those
fixes, normalizes the namespace and CMake names, adds the universal capture/NMT
interface boundary, and places the salvaged shader beside the driver (the
canonical shader under native/win-layer1 is left untouched).

## Build and static checks (no Cargo)

~~~powershell
cmake -S native/win-hook-driver -B build/hook-driver -DBUILD_TESTING=ON
cmake --build build/hook-driver --config Debug
ctest --test-dir build/hook-driver --output-on-failure
~~~

The default commands above are offline and header-only. To enable the optional
MinHook-Detours backend (FetchContent pinned at v1.0.7 / commit
`e7d5427ede9e658f1810e742822fab2936e058da`), add
`-DNEWTYPE_WIN_HOOK_DRIVER_ENABLE_MINHOOK_DETOURS=ON`. For an offline build,
point `NEWTYPE_MINHOOK_DETOURS_SOURCE_DIR` at an existing compatible checkout.
See [docs/minhook-detours-backend.md](docs/minhook-detours-backend.md) for the
x64 and ARM64 commands, architecture matching, host ordering and the
`HookWatchdogCoordinator` lifecycle.

The C++ tests are gated by BUILD_TESTING and run without the Rust toolchain.
For the salvaged shader, compile with a Windows SDK shader compiler
(dxc/fxc: cs_5_0, entry point CSMain). CMake tracks it as a source-only custom
target because this interface library does not require an HLSL compiler.
