# DWrite selective host mount validation

This directory holds the C++20 real-Win32 mount target used by
`scripts/dwrite_select_host_mount_validation.py` (repo root relative).

## Run

After the shared Cargo slot is released (the script itself never invokes
cargo/rustc), from the repository root in an x64 VS 2022 Developer Prompt:

`powershell
py -3 scripts/dwrite_select_host_mount_validation.py
`

Options:

- `--dry-run`: static preflight and plan only; creates no fixture and installs no hook. A dry-run reports `runtimeReady=false` when CMake/MinGW prerequisites are absent but can still pass static source checks.
- `--harness-exe PATH`: run an already-built harness instead of configuring/building.
- `--build-dir PATH` (default `build/dwrite_select_host_harness`, gitignored)
- `--minhook-source PATH`: pinned `m417z/minhook-detours` v1.0.7 commit `e7d5427e...` (default `D:/newtype-cache/minhook-detours-v1.0.7` or env `NEWTYPE_MINHOOK_DETOURS_SOURCE_DIR`; override `--cmake`/`--generator`/`--architecture`).
- `--timeout-seconds` (mount run) and `--build-timeout-seconds`.
- `--json-out PATH`: write the full structured JSON report (the console always also prints one `JSON_REPORT ...` line).
- `--verbose`: print preflight check details and cleanup status.

## What the live sequence validates

Preflight (Windows x64, adapter/hook-driver source, scripts, CMake, pinned
MinHook-Detours) → hidden/offscreen `WS_POPUP` zero-border fixture HWND audited
via `GetWindowLongPtrW` → C++20 harness builds and runs (real DirectWrite
`IDWriteFactory` + offscreen DIB `ID2D1DCRenderTarget`, no visible window) →
`AddTarget` at vtable slot 18 (`CreateTextLayout`) and 28 (`DrawTextLayout`),
`AuthorizeCurrentProcess(true)`, `Attach`, one real `OnLayoutCreated` and
`OnDrawTextLayout` → sink observation + geometry check → watchdog `Teardown` →
fixture close + same-class HWND leak check.

Both success and every failure path use `finally` cleanup. A missing same-class
HWND leak check fails closed. Any forbidden caption/thick-frame/border bits
(`WS_CAPTION`, `WS_THICKFRAME`, `WS_BORDER`, `WS_DLGFRAME`, `WS_EX_DLGMODALFRAME`,
`WS_EX_WINDOWEDGE`, `WS_EX_CLIENTEDGE`, `WS_EX_STATICEDGE`) fail the audit.

The reusable audit is `scripts/hwnd_zero_system_border_audit.py`; it can be
imported (/`audit_hwnds`, `audit_records`, `assert_zero_system_border`,
`select_records`, `create_headless_fixture`) or run standalone (for example
`python scripts/hwnd_zero_system_border_audit.py --scope fixture --class-prefix Newtype.DwriteSelectHostFixture`).
Empty selections fail closed unless `--allow-empty` is explicit.

Tests: `python -m unittest scripts/test_dwrite_select_host_mount_validation.py`
(or run the file directly). Tests use style-flag mocks, malformed harness output,
dry-run report, and a real hidden fixture lifecycle; they use no Cargo.
