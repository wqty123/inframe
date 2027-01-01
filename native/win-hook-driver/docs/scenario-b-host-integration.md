# Scenario B native hook driver + local NMT boundary (issue #323)

This directory is the native L3/L4 hook-driver boundary for **Scenario B** (Japanese game / Galgame in-place translation). It is deliberately separate from Scenario G (`IDesktopWallpaper` / inpainting): nothing here touches wallpaper or image generation.

## Layout

- `src/safety_inspector.hpp` — portable `HookDecision` policy plus Win32 process inspection: PS protection level decoding (PPL and Protected), Toolhelp32 loaded-module enumeration, anti-cheat/system-critical checks. Any inspection failure returns `DenyInspectionFailed` (fail-closed).
- `src/detour.hpp` — `IDetourBackend` injected by the host. `src/minhook_detours_backend.hpp` is the opt-in adapter over m417z/minhook-detours (pinned v1.0.7; CMake option default OFF, not vendored).
- `src/dwrite_hook.hpp` — L4 DirectWrite text boundary: `CreateTextLayout` / `DrawTextLayout` shadow-layout mapping, `DWriteHook` subsystem and `IHookSubsystem` implementation.
- `src/dwrite_selective_adapter.hpp` — macro adapter 3: host-gated selective DirectWrite pre-raster text/geometry extraction with bounded layout records, text-only degradation and explicit integration boundaries (see [dwrite-selective-adapter.md](dwrite-selective-adapter.md)).
- `src/dxgi_present_hook.hpp` — L4 DXGI `Present` boundary for same-frame overlay drawing and clean detach.
- `src/hook_watchdog.hpp` — 1-second host-heartbeat watchdog: on stale heartbeat it runs `RollbackAll()` for every registered subsystem and then `DetachCleanly()` exactly once (idempotent).
- `tests/` — header-only C++ tests for safety policy, watchdog, DirectWrite and DXGI hook lifecycles.
- `CMakeLists.txt` — C++20 interface library plus CTest executable (requires CMake and a Windows C++20 toolchain on the host).

## L3 / L4 boundary contract

The Rust host/API side lives in `native/win-layer1/src/scenario_b.rs`; the IPC methods are registered in `protocol.rs`, `ipc.rs` and `native/protocol/ipc-v1.schema.json`.

- **L3 engine text** (`engine_text_l3`): reseller-free, non-anti-cheat game-engine text boundary (Unity/Unreal text path). It is still subject to the same SafetyInspector and explicit whitelist gates.
- **L4 DirectWrite text** (`direct_write_text_l4`): shadow-layout boundary described by `dwrite_hook.hpp`.
- **L4 DXGI Present** (`dxgi_present_l4`): same-frame overlay boundary described by `dxgi_present_hook.hpp`.

Neither the engine hook nor MinHook/Detours linkage is silently emulated here. An opt-in MinHook-Detours `IDetourBackend` adapter is available when `NEWTYPE_WIN_HOOK_DRIVER_ENABLE_MINHOOK_DETOURS=ON`; the default build does not fetch/link it. `scenarioB.hookDriver.preflight` reports only config preflight, with `attached: false`; a driver/SDK is required to attach for real. No hook is reported attached from configuration alone.

### IPC methods

All are normal `layer1.*` JSON-RPC methods on the existing named pipe:

- `layer1.scenarioB.status` — returns `{scenario:"B", hookDriver:{preflightReady,attached,errors,...}, localNmt:{available,errors,...}}`. `attached` is always `false` in this contract; status never lies about hook attachment.
- `layer1.scenarioB.hookDriver.preflight` — validates driver DLL, explicit target PID/image, and L3/L4 boundary. Returns `{preflightReady:true, attached:false, ...}` on success; otherwise JSON-RPC error `-32082` with structured `error.data = {code,message}`.
- `layer1.scenarioB.translate` — params `{items:[{id,text,sourceLang,targetLang,domainHint?}]}`. It requires the configured local quantized NMT worker and returns `{translations:[{id,text}]}`; a missing runtime/model/quantization is a structured `-32082` error, never source-text echo.

### Hook driver environment

| Variable | Meaning |
|---|---|
| `INFRAME_HOOK_DRIVER_DLL` | Path to the built native win-hook-driver DLL (must exist; no fallback driver) |
| `INFRAME_HOOK_TARGET_PID` | Positive explicit target PID |
| `INFRAME_HOOK_TARGET_EXE` | Explicit whitelisted target image basename (e.g. `game.exe`) |
| `INFRAME_HOOK_BOUNDARY` | `engine_text_l3`, `direct_write_text_l4`, or `dxgi_present_l4` |

Before a real attach the driver must run `SafetyInspector::InspectProcess(pid, explicitly_whitelisted)` and `Evaluate()` AND `SafetyInspector::EvaluatePid` must not return a deny. It must also register with `HookWatchdogCoordinator`, send a heartbeat every <1000 ms, and run rollback+detach on timeout.

## Local quantized NMT fast path

The adapter is `native/win-layer1/src/scenario_b.rs::LocalNmtFastPath`. It checks files and configuration before any spawn; no model means no translation:

| Variable | Meaning |
|---|---|
| `INFRAME_LOCAL_NMT_RUNTIME` | Path to the native NMT-worker executable (headless, no console window) |
| `INFRAME_LOCAL_NMT_MODEL` | Installed quantized model file or CTranslate2/ONNX model directory |
| `INFRAME_LOCAL_NMT_MODEL_ID` | Stable model/quantization cache identity |
| `INFRAME_LOCAL_NMT_QUANTIZATION` | Required quantized descriptor (`q4…`, `q5…`, `q6…`, `q8…`, `int4…`, `int8…`) |

The runtime is invoked with `--model <path> --model-id <id> --quantization <value>`. One NDJSON request is written to stdin:

```json
{"id":"scenario-b-1","type":"translate_batch","modelId":"...","items":[{"id":"line-1","text":"おはよう","sourceLang":"ja","targetLang":"zh-CN","domainHint":"game_dialogue"}]}
```

It must write one stdout JSON frame with the same `id`: `{"id":"scenario-b-1","type":"result","translations":{"line-1":"早上好"}}` or `{"id":"scenario-b-1","type":"error","code":"...","message":"..."}`. Diagnostics go to stderr only. Every requested id must be present and non-empty; a missing translation is `NmtWorkerProtocolError`, never an identity fallback. Only pairs `ja->zh-CN` and `en->zh-CN` are accepted.

## Host requirements for live Japanese game / Galgame testing

- Windows 10/11 x64 or ARM64 (matching the target game architecture).
- A legally supplied, explicitly whitelisted non-anti-cheat Japanese game/Galgame executable and test window; its PID and image basename set as `INFRAME_HOOK_TARGET_PID` / `INFRAME_HOOK_TARGET_EXE`.
- A real built `inframe-hook-driver.dll` from this directory with a MinHook/Detours `IDetourBackend` and the target-specific L3/L4 detours supplied; `INFRAME_HOOK_DRIVER_DLL` points to it. This repository port supplies the safety/detour/watchdog/DirectWrite header contracts and the opt-in MinHook-Detours adapter (`docs/minhook-detours-backend.md`), not a prebuilt DLL.
- A working Windows C++20 toolchain (MSVC or Clang) and CMake to compile the C++ tests; `dxc`/`fxc` for HLSL validation.
- For live translation: a local quantized NMT worker executable and an installed quantized model/runtime (e.g. CTranslate2 int8, ONNX quantized model, or a llama.cpp NMT GGUF) with the four `INFRAME_LOCAL_NMT_*` variables; a GPU/CPU runtime compatible with that worker is a host prerequisite. The adapter intentionally has no cloud/remote fallback and no fake echo.
- For the full hook evidence: MSVC build with `NEWTYPE_WIN_HOOK_DRIVER_ENABLE_MINHOOK_DETOURS=ON` (x64 or ARM64 matching the target), active SafetyInspector gate on the selected PID, real DirectWrite Layout/Draw observations, 1s watchdog rollback/detach, and a Japanese locale/font if the game requires it.
