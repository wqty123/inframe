# #374 EDIT focus-proxy multi-session and destroyed-previous hardening (b95ccf8)

日期：2027-01-02（Asia/Shanghai）
基线：`origin/main @ b95ccf8e51f918764a7cb0f766f939fdbb1426ae`
Refs #374, Refs #323

## 修复

- `tsf_focus_proxy::note_ink_session_start()` is called by `spatial_ink::ink_set_active(true)`: clears the stale `completed` guard / `last_text` when no proxy is alive. A new Space after commit/Esc can freshly activate instead of staying dead on the previous `completed=true`.
- Bare EDIT mode has no TsfHost `OnSetFocus` callback to end the ink lifecycle. After commit and after Esc the proxy now calls `spatial_ink::tsf_focus_lost()` explicitly after restoring foreground. Before this fix the 4-round test failed: round1 committed, but round2 Space was treated as an in-session key and never opened a new TSFPROXY.
- `window_exists()` (`IsWindow`) checks the stored previous HWND. `restore_and_close` skips all `SetForegroundWindow` calls for a destroyed handle and only destroys the proxy; diagnostics now carry `previous_valid` and `destroyed`.
- During composition, `poll_commit` detects `previous` destroyed, sets `ACTIVE=false`/`ESCAPE_PENDING=false`, destroys the proxy, calls `tsf_focus_lost()` and logs `TSFPROXY previous_destroyed … destroyed=true active=false`; no stale foreground restore is attempted.

## 真机多轮 60s PASS

`native/win-layer1/scripts/validate-spatial-ink-ime.py --duration 60 --ime 微软拼音` under `NEWTYPE_TSF_FOCUS_PROXY=1` + `NEWTYPE_TSF_FOCUS_PROXY_BARE=1`: **exit 0 / pass=true** (base counts in this daemon were candidateSeen=2/commitSeen=1 from the preceding diagnostic probe; validator uses base deltas).

`pass=true; candidateSeen=true; commitSeen=true; foregroundContractOk=true; foregroundRestored=true; cursorUnchanged=true; escNoResidual=true; ttlNoResidual=true; foregroundAfter.hwnd=81925914=foregroundBefore.hwnd`.

Sequence and observed monotonic counters (`candidateSeen,commitSeen`):

```text
round1: Space → nihao → 1 commit → settled          (3,2)   [four TSFPROXY active cycles total]
round2: Space → nihao → 1 commit → settled          (4,3)
round3: Space → nihao → Esc cancel → routing false  (5,3)
round4: Space → nihao → 1 commit → settled          (6,4)
```

Each round logged its own `TSFPROXY active hwnd=... prev=0x4E2171A` and `commit text="你好" emitted=true` / Esc path; final `foregroundRestored=true`. This has commit → immediate next invocation after settle, cancel via Esc → fresh invocation, and another commit, with no residual `completed` deadlock.

## 原前台窗口关闭（组合输入期间）

`previous_destroyed_test.py`: Space → nihao composition → close the original baseline window while the child EDIT is composing → the service log and result:

```text
PROXY_HWND 137369836
TSFPROXY previous_destroyed hwnd=0x83018EC destroyed=true active=false now=0x23E0F5A
ISWINDOW_PROXY False FG 37621594
GHOST_STATIC_PROXY_COUNT 0 []
after-degrade tsfHost: routingActive=false, candidateVisible=false
```

`DestroyWindow` succeeded, `IsWindow(proxy)=false`, zero top-level windows with the proxy style fingerprint remained, and routing/ACTIVE returned false. No stale `SetForegroundWindow(previous)` was called (previous_valid true at activation, invalid at detection).

## Cleanup

After both tests: `win-layer1`, Cargo/rustc, 39271/9333 listeners, acceptance fixture = 0; `interception.dll` deleted in both cache and repo target; Microsoft Pinyin disabled (`set_enabled → 0`, `is_enabled → (0, False)`), Sogou default override restored and active; no ghost static proxy window.

Evidence (local S3, not committed): `D:\newtype-sessions\s3\acceptance-editproxy-9a28\multisession-result.json`, `multisession-validator.stdout.txt`, `previous-destroyed-test-result.json`, `hardening-all-layer.err.log`, `multisession-run4.out.txt`.
