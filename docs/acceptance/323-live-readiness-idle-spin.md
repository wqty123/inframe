# #323 P1 live readiness: Release idle-spin + inframe.act zero-steal evidence

> **ARCHIVED — 历史验收凭证（Archived banner，不再维护）**
> 本文是旧版本 / 旧基线的验收凭证，仅作追溯保留，**原文不删、不再更新**；不替代当前基线的真机可用性验收。
> 当前基线 `origin/main @ cc1874d67c635b7ed65251ac053da45ea2b0a90d`（PR `#389`–`#400` 已合入）；当前结构与状态请以 [`docs/architecture.md`](../architecture.md) 与 [`README.md`](../../README.md) 为准。

Date: 2026-12-31. Host baseline: Windows 11 Home Chinese, version 10.0.26300, 64-bit. User idle gate passed before the live zero-focus run.

## Fresh Release artifact

- Path: `native/win-layer1/target/release/win-layer1.exe`
- Size: 8,923,136 bytes
- SHA-256: `2C921E07B1947B15F8765CCE95F26A94903FC315C0E5F3031CF9B48BF998B950`
- Build: `CARGO_BUILD_JOBS=1 cargo build --release --locked` exit 0 (5m10s for the final rebuild).
- Deployment: `target/release/assets/l1-host` 32/32 source files, zero missing paths, zero SHA-256 mismatches, `index.html` present; `target/release/WebView2Loader.dll` present.

## Idle-spin diagnostic (60s, no RPC traffic during the window)

Command: `node native/win-layer1/scripts/idle-spin-diagnostic.mjs --duration-seconds 60` (exit 0).

| Metric | Measured | Historical #323 baseline |
|---|---:|---:|
| Measured wall window | 61.437 s | 360 s (6 min) |
| CPU delta | 12.125 CPU-s | +403 CPU-s |
| CPU-s per wall-s | 0.197 | 1.1194 |
| Improvement | 5.67× lower | — |
| Threads (start/end/max) | 62 / 58 / 62 | — |
| Working set MiB (start/end/max observed) | 162.05 / 177.74 / 192.22 | — |
| Named-pipe `layer1.ai.status` round trip p95 (40 samples) | 0.629 ms (p50 0.381, max 0.724) | — |
| `layer1.observe` smoke first / p95 (5 samples) | 0.893 / 0.893 ms | — |
| QPC | freq 10,000,000 Hz; 5 monotonic ticks; `timestampQpcUs=140153185466` | — |
| Clean shutdown | `layer1.shutdown` RPC; exit, no forced kill; 0 lingering win-layer1, 0 owned WebView2 descendants | — |

All checks in the harness passed: deployment verified, no pre-existing daemon, CPU rate ≤ 0.30 CPU-s/s screening cap, pipe p95 ≤ 50 ms, observe first ≤ 300 ms, QPC handshake valid, clean shutdown/zero lingering.

### Root-cause investigation note

Per-thread CPU attribution over a 10s fresh Release window (psutil + GetThreadDescription) found no single unconditional busy-poll loop: the largest residual was the unnamed `windows-capture` crate free-threaded capture worker (~0.12 CPU-s/s), plus tokio runtime workers (~0.08), the three scroll-probe workers (~0.04) and normal background work. Overlay, sense follow/OCR and hotkey threads were named for attribution and measured negligible (≤0.003). Windows overlay diagnostics emitted no repaint/event storm. The residual is recorded above against the historical baseline rather than papered over by a threshold or disabled capture.

## inframe.act zero-focus / zero-mouse-steal live harness

Script: `native/win-layer1/scripts/validate-act-zero-steal.py --manage-stack` (exit 0, default 5-minute user-idle gate).

- Fresh Release daemon + compiled MCP entry on a random loopback port; temporary data dir; isolated, test-only `--permission-mode full_access` for the controlled fixture.
- Fixture: pure Win32 `WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST` popup + standard checkbox/edit controls, message pump on its own thread; never a Tk map, never a real app, no WeChat.
- Fixture creation left foreground HWND unchanged (`328558`) and cursor at `(1356,1399)`.
- `inframe.act` action: `pointer.click` at checkbox center `(860,411)`, payload `targetHwnd` present (derived `hwnd:<target>` rollback lane), UIA-first TogglePattern path.
- Result: action `{ok:true}`, checkbox state 0 → 1, 139 sampler samples, **0 foreground changes, 0 cursor changes, max cursor drift 0 px**; final snapshot equals baseline.
- Cleanup: managed daemon shut down through `layer1.shutdown`, MCP terminated, `cleanup.pass=true`, 0 lingering `win-layer1` processes. Three additional fresh-daemon repeats after the fix also passed (140/136/135 samples, 0 drift each).

### Real defect found and fixed by this harness

On the pre-fix Release build the first `inframe.act` pointer click moved the physical cursor 988 px to the fixture and restored it: the resident UIA worker had (a) no readiness handshake, so `UIAutomation::new` cold-start time was charged to the 50 ms probe timeout, and (b) real first `element_from_point` + pattern probes measured 60–87 ms, still over the 50 ms timeout. `pointer.click` therefore fell back to `physical_click_borrowed` instead of the non-stealing UIA path. Fixes in `act.rs`: bounded 3-second UIA worker ready handshake before any probe is exposed, and a 250 ms bounded probe budget (breaker/cooldown remains). After rebuild the default-gate live run and three repeats pass with 0 px drift / 0 focus steals and the target state actually changes.
