# MinHook-Detours backend adapter (x64 / ARM64)

This document describes the optional Scenario B detour backend adapter for
[`m417z/minhook-detours`](https://github.com/m417z/minhook-detours). It is
intentionally **opt-in**: the default `native/win-hook-driver` build remains
header-only and offline. No network access or hook library link is required
unless `NEWTYPE_WIN_HOOK_DRIVER_ENABLE_MINHOOK_DETOURS=ON` is configured.

Upstream pin: **v1.0.7**, commit
`e7d5427ede9e658f1810e742822fab2936e058da`. Upstream is MIT licensed; its
bundled SlimDetours and phnt components are also MIT licensed (their LICENSE
files are part of the fetched checkout).

## Why this adapter

`src/detour.hpp` exposes `IDetourBackend` to `DWriteHook` and `DxgiPresentHook`;
`src/hook_watchdog.hpp` coordinates rollback + detach after a missed heartbeat.
`src/minhook_detours_backend.hpp` is the concrete bridge:

| Boundary | MinHook-Detours call |
|---|---|
| `IHookSubsystem::Attach` | `MH_Initialize` |
| `IDetourBackend::Install` | `MH_CreateHook` then `MH_EnableHook`; returns the updated trampoline |
| `IDetourBackend::Remove` | `MH_DisableHook` (when enabled) then `MH_RemoveHook` |
| `IDetourBackend::IsInstalled` | backend-owned target record |
| `IHookSubsystem::RollbackAll` | `MH_DisableHook` for **only** this backend’s targets |
| `IHookSubsystem::DetachCleanly` | reverse order disable/remove; `MH_Uninitialize` after the last owned hook |

The adapter never passes `MH_ALL_HOOKS` and never disables another module’s hooks.
It records only targets installed through its own `Install()`.

## CMake options

| Option / variable | Default | Meaning |
|---|---|---|
| `NEWTYPE_WIN_HOOK_DRIVER_ENABLE_MINHOOK_DETOURS` | `OFF` | Build the adapter + upstream library; enables the CMake block that may use FetchContent. |
| `NEWTYPE_MINHOOK_DETOURS_SOURCE_DIR` | empty | Existing upstream v1.0.7 checkout; bypasses FetchContent/network. |
| `NEWTYPE_MINHOOK_DETOURS_COMMIT` | `e7d5427ede9e658f1810e742822fab2936e058da` | Pinned upstream commit passed to FetchContent `GIT_TAG`. |

When the option is `OFF`, CMake never includes FetchContent and never compiles
`MinHook.c` / SlimDetours. Static/offline CI behavior is unchanged. Enabling it
on non-Windows is a configuration error.

When enabled without `NEWTYPE_MINHOOK_DETOURS_SOURCE_DIR`, CMake FetchContent
fetches `https://github.com/m417z/minhook-detours.git` at the pinned commit.
Upstream ships only an MSBuild solution, so the CMake block builds the same
eight C translation units listed by `src/minhook-detours.vcxproj` and links
`ntdll`; it does not import the upstream `.sln` or `.vcxproj`.

## x64 build (MSVC 2022)

Run from a Visual Studio 2022 Developer Prompt with the MSVC `x64` toolchain and
Windows 10/11 SDK installed:

```powershell
cmake -S native/win-hook-driver -B build/win-hook-driver-x64 `
  -G "Visual Studio 17 2022" -A x64 -DBUILD_TESTING=ON `
  -DNEWTYPE_WIN_HOOK_DRIVER_ENABLE_MINHOOK_DETOURS=ON
cmake --build build/win-hook-driver-x64 --config Release `
  --target newtype_win_hook_minhook_detours newtype_hook_tests
ctest --test-dir build/win-hook-driver-x64 -C Release --output-on-failure
```

Offline variant (use a checkout or release archive of v1.0.7):

```powershell
git clone --branch v1.0.7 https://github.com/m417z/minhook-detours.git D:/deps/minhook-detours
cmake -S native/win-hook-driver -B build/win-hook-driver-x64 `
  -G "Visual Studio 17 2022" -A x64 -DBUILD_TESTING=ON `
  -DNEWTYPE_WIN_HOOK_DRIVER_ENABLE_MINHOOK_DETOURS=ON `
  -DNEWTYPE_MINHOOK_DETOURS_SOURCE_DIR=D:/deps/minhook-detours
```

Link any host DLL that includes `minhook_detours_backend.hpp` with the interface
target `newtype_win_hook_minhook_detours` (it brings `src/`, MinHook.h, the
eight C sources, `ntdll`, and `NEWTYPE_WIN_HOOK_DRIVER_HAVE_MINHOOK_DETOURS=1`).
The driver DLL must match the **target process** architecture and bitness.

## ARM64 build

Install the Visual Studio 2022 ARM64 build tools component
(`MSVC v143 - VS 2022 C++ ARM64/ARM64EC build tools`) and Windows SDK, then use
the same source tree with the ARM64 platform:

```powershell
cmake -S native/win-hook-driver -B build/win-hook-driver-arm64 `
  -G "Visual Studio 17 2022" -A ARM64 -DBUILD_TESTING=ON `
  -DNEWTYPE_WIN_HOOK_DRIVER_ENABLE_MINHOOK_DETOURS=ON
cmake --build build/win-hook-driver-arm64 --config Release `
  --target newtype_win_hook_minhook_detours newtype_hook_tests
```

Run ARM64 hook tests or load the ARM64 driver on an ARM64 Windows system (or
ARM64 test VM). Do not load an x64 driver into an ARM64 target process, or the
reverse. Upstream routes `_M_ARM64` / `_M_ARM64EC` code paths to the ARM64
instruction/trampoline implementation; x64 builds must not define them.
The upstream library also supports x86, but this adapter’s documented
host targets are x64 and ARM64.

## Host wiring order

```cpp
#include "minhook_detours_backend.hpp"

newtype::hook::MinHookDetoursBackend backend;
newtype::hook::DWriteHook dwrite(&backend);
newtype::hook::DxgiPresentHook dxgi(&backend, present_target, present_detour);
newtype::hook::HookWatchdogCoordinator watchdog;

std::string error;
// Install fills in the trampoline; Attach is idempotent.
if (!dwrite.Attach(&error)) { /* fail closed */ }
if (!dxgi.AttachWithApi(newtype::hook::SwapChainApi::D3D11, &error)) { /* fail closed */ }
watchdog.Register(&dwrite);
watchdog.Register(&dxgi);
watchdog.Register(&backend); // last: DetachCleanly ends with MH_Uninitialize
watchdog.Arm(now_ms);
```

`Install()` lazily calls `MH_Initialize` if the host has not called
`backend.Attach(&error)` first. Register the backend **after** the actual hook
subsystems: `HookWatchdogCoordinator::Tick/Teardown()` calls every `RollbackAll`
first, then every `DetachCleanly` in registration order, so subsystem cleanup can
still call `backend.Remove()` before the backend removes any leftovers and calls
`MH_Uninitialize`. `RollbackAll()` is the watchdog rollback phase and leaves the
created hook records for the following `DetachCleanly()`; it is not a re-enable
API. Before a real attach, run `SafetyInspector` and the explicit target whitelist
as required by `docs/scenario-b-host-integration.md`.

Workflow: attach subsystems, arm `HookWatchdogCoordinator`, send heartbeats from
the host at well under 1000 ms, then call `watchdog.Teardown()` on a clean stop
or let a missed heartbeat run rollback + detach. `MinHookDetoursBackend`’s
destructor makes a best-effort `DetachCleanly()` if explicit teardown was missed.

## Scope and safety

- No game-specific offsets, signatures, executable names or profiles are present;
  this is only an architecture-neutral `IDetourBackend` adapter.
- The default offline build has no hook library dependency. With the option on,
  the dependency is pinned and opt-in, not silently downloaded by default.
- Hook installation remains behind the existing `SafetyInspector`, explicit host
  whitelist, `HookWatchdogCoordinator`, and subsystem lifecycle boundaries.
- `MH_Initialize` / `MH_Uninitialize` are process-global. Use one live backend
  instance per initialization epoch; a second owner receives the upstream
  `MH_ERROR_ALREADY_INITIALIZED` error instead of sharing uninitialize ownership.
- Lifecycle methods are not a thread-synchronization API; coordinate attach /
  rollback / detach on one host thread.
