# Newtype 3-tier dev loop

Status: S2 dev workflow (#323). The goal is to stop waiting for 19-minute Release builds while iterating on Newtype.

| Tier | Scope | Command | Typical time | Rebuilds Rust? |
| --- | --- | --- | --- | --- |
| 1 | WebView2 host assets (native/win-layer1/assets/l1-host/), TS and Python hot loops | node native/win-layer1/scripts/dev_watch.mjs watch | < 1 s host reload | No |
| 2 | Rust dev-profile incremental restart | node native/win-layer1/scripts/dev_watch.mjs dev | incremental Cargo only | Yes, dev profile |
| 3 | Release builds | CI / release pipeline | many minutes | yes, reserved for CI/releases |

## Tier 1 — WebView2 host asset hot reload (<1s)

Run from the repo root on Windows:

~~~powershell
node native/win-layer1/scripts/dev_watch.mjs watch
~~~

The watcher:

1. Watches and debounces (--debounce-ms, default 120 ms) recursive changes in
   native/win-layer1/assets/l1-host/ (host.js, host.css, vendor assets, ...),
   ignoring editor temp files.
2. Mirrors only changed files to <target-dir>\debug\assets\l1-host. The target
   directory is CARGO_TARGET_DIR or --target-dir, defaulting to
   native/win-layer1/target under the repo root. The dev executable reads
   assets beside itself, so copying is required for a reload to see them.
3. Reloads the dev WebView2 page with a cache-busting navigation. The primary
   transport is the private Chrome DevTools Protocol port (--devtools-port,
   default 9333) that dev_watch.mjs dev/restart supplies via
   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9333.
   If CDP is unavailable, it falls back to the debug-only
   layer1.debugHostMessage pipe channel (kind newtype.dev.reload).

Useful one-shot variants:

~~~powershell
node native/win-layer1/scripts/dev_watch.mjs signal   # sync + one reload signal
node native/win-layer1/scripts/dev_watch.mjs status   # read-only safety snapshot
~~~

TS and Python iteration use their natural Node/Python watch or targeted test
loops and never recompile Rust. dev_watch watches the L1 host assets; it does
not run the TypeScript compiler or Python sidecars.

## Tier 2 — Incremental Rust dev-profile build + safe restart

~~~powershell
node native/win-layer1/scripts/dev_watch.mjs dev       # build/restart once, then watch assets
node native/win-layer1/scripts/dev_watch.mjs restart   # one-shot build + restart
node native/win-layer1/scripts/dev_watch.mjs restart --no-build
~~~

The Rust dev loop uses the dev profile, never Release:

- CARGO_TARGET_DIR: defaults to native/win-layer1/target under the repo root;
  override with --target-dir or the CARGO_TARGET_DIR environment variable.
  Custom cache paths are optional, for example:
  $env:CARGO_TARGET_DIR = 'C:\your-cargo-cache'
- CARGO_BUILD_JOBS=1
- CARGO_PROFILE_DEV_DEBUG=0
- CARGO_INCREMENTAL=1
- cargo build --manifest-path native/win-layer1/Cargo.toml --profile dev --bin win-layer1
- mingw64\bin first on PATH; the GNU linker is resolved from the current user
  home via RUSTFLAGS="-C linker=$env:USERPROFILE\.rustup\toolchains\stable-x86_64-pc-windows-gnu\lib\rustlib\x86_64-pc-windows-gnu\bin\self-contained\x86_64-w64-mingw32-gcc.exe"
  (the self-contained directory is never prepended to PATH).

Safety gates before building/restarting:

1. **Single Cargo rule**: cargo.exe / rustc.exe processes are inspected
   first. If any exist, the build is refused (or waits up to
   --wait-cargo-ms N). S1's active target-cache build is therefore respected.
2. **Only the dev debug executable may be stopped**: path must resolve to
   <target-dir>\debug\win-layer1.exe; the release path is never a candidate.
   No PIDs are hardcoded: protect local processes with --protect-pid (repeatable
   or comma-separated) or NEWTYPE_DEV_PROTECT_PIDS. Port protection defaults to
   39272 and is configurable with --protect-port / NEWTYPE_DEV_PROTECT_PORTS.
   Protected PIDs and protected-port owners are rejected. Multiple dev candidates
   are ambiguous and refused.
3. **Hidden children**: PowerShell/taskkill/Cargo/dev spawns use
   windowsHide: true (and PowerShell -WindowStyle Hidden); the restarted dev
   binary is detached with hidden stdio. No console window is shown.
4. **Pipe readiness**: after spawn it waits for
   \\.\pipe\newtype-layer1-v2 to accept connections (default 20 s, configurable
   --ready-timeout-ms) and prints pipeReadyMs, spawnMs and elapsedMs.
   The new dev process also gets the CDP port from --devtools-port for Tier 1.

The dev PID/port/state is recorded in --state-file (default OS temp
newtype-dev-watch-s2.json) so a later restart prefers its verified PID.

## Tier 3 — Releases

Release builds (--release) remain CI/release-only. Do not use dev_watch.mjs to
stop a release/demo instance. Protect local processes with --protect-pid or
NEWTYPE_DEV_PROTECT_PIDS; port protection defaults to 39272 and can be changed
with --protect-port or NEWTYPE_DEV_PROTECT_PORTS.

## Useful options

~~~text
--debounce-ms N        host asset debounce (default 120)
--reload-timeout-ms N  CDP/pipe reload timeout (default 1500)
--ready-timeout-ms N   named-pipe readiness budget (default 20000)
--wait-cargo-ms N      wait for other Cargo to finish; 0 = fail immediately
--transport auto|cdp|pipe
--devtools-port N      dev WebView2 CDP port (default 9333)
--target-dir DIR       default CARGO_TARGET_DIR or native/win-layer1/target
--dev-exe FILE         default <target-dir>\debug\win-layer1.exe
--protect-pid ID[,ID...]  repeatable; env NEWTYPE_DEV_PROTECT_PIDS (default none)
--protect-port PORT[,PORT...] repeatable; env NEWTYPE_DEV_PROTECT_PORTS (default 39272)
--source-dir DIR       default native/win-layer1/assets/l1-host
--target-assets-dir DIR
--pipe NAME            default \\.\pipe\newtype-layer1-v2
--state-file FILE
--no-sync --no-build --help
~~~
