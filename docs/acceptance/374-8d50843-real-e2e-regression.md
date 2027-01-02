# 8d50843 real E2E regression — default TSF EDIT focus-proxy + persisted opt-out/re-enable

- **Baseline:** `origin/main @ 8d508433ae321a8b1751d8f154c51da00ec89391` (2027-01-03)
- **Branch:** `test/323-8d50843-real-e2e-regression`
- **Scope:** 零 Cargo real Edge 159 E2E regression on the #456 default-enabled `spatialInkEditFocusProxy` main build, plus Scenario F BYOK clean-stop/restart tests. No Cargo/rustc was run. `LAYERFS_ROOT` was not set or overridden.
- **Result:** pass. No product source defect was found. One **real assertion gap** in the existing settings UI E2E was closed: the old script stopped after checking checkbox=false once after reload; it did not prove a fresh launch probe with inherited `NEWTYPE_TSF_FOCUS_PROXY=1`, nor that the UI opt-out could be re-enabled and persisted. The script now checks both.

## 1. Full real settings chain (real Edge 159, `/settings` UI, default no file)

Command: `npm --prefix runtime run web-mv3:settings-ui-e2e` — **exit 0, 16.3s** after the assertion addition.

| Step | Observed |
|---|---|
| Missing `settings.json` (no env override) | UI checkbox **checked=true**, `/api/settings` true, launch probe **1** (default enabled) |
| Explicitly uncheck through real `/settings` UI | writes `settings.json` `spatialInkEditFocusProxy=false`; API reports false |
| Fresh `native-layer1-launch-env.mjs` process against the same temp `NEWTYPE_DATA_DIR`, with inherited `NEWTYPE_TSF_FOCUS_PROXY=1` + `..._BARE=1` | probe **0** — persisted false is authoritative over inherited env |
| Reload the real settings page | checkbox **false**; on-disk setting still false; no dialog events |
| Re-enable by checking the UI control | API true, on-disk true; probe with inherited env=0/BARE=0 → **1** |
| Reload real settings page again | checkbox **true**; bridge URL still preserved |

Result fields from `WEB_MV3_SETTINGS_UI_E2E_RESULT`: `focusProxy.before=true`, `initialLaunchProbe="1"`, `persisted=false`, `reloadedChecked=false`, `persistedAfterReload=false`, `optOutLaunchProbe="0"`, `reenabledChecked=true`, `reenabledPersisted=true`, `reenableLaunchProbe="1"`. Cleanup: `browserExited=true, portReleased=true, activeConnectionsAfterClose=0, settingsDirRemoved=true, runtimeCloseError=null`.

The UI E2E was also run twice before this addition (both exit 0: 15.6s, 11.9s) and the enhanced run exited 0. `web-mv3-settings-live-e2e` passed twice: **11.5s, 9.7s**, with real MV3 hello, 9-block `/settings` snapshot, DOM `applyText` 207.74ms, then clear and loopback port release; cleanup all true/null.

## 2. MV3 continuity soak E2E (real Edge 159, default-enabled main build)

Command: `node runtime/scripts/web-mv3-continuity-soak-e2e.mjs` — **exit 0 twice (17.6s, 23.7s)**.

- `ok=true`, browser `Edg/159.0.4402.78`, `cycles=10`, `transitions=50` (5 per cycle).
- Page A: 30 transitions / 21 distinct documentKeys; Page B: 20 transitions / 10 distinct documentKeys; total **31** distinct documentKeys, `monotonicPerDocumentKey=true`.
- Every transition: `activeConnections=1`, `everyTransitionChangedDocumentKey=true`, `everyTransitionLastErrorNull=true`.
- Final: `helloCount=1`, `snapshotCount=51`, `deltaCount=1`, `commandCount=1`, `commandResultCount=1`, `pendingCommands=0`, `revision=52`.
- Post-soak `applyText` ok (4.16ms), DOM input changed; cleanup `browserExited=true`, `listening=false`, `activeConnections:0`, `portReleased=true`, `stopError=null`.

## 3. Scenario F BYOK clean-stop/restart coverage on 8d50843

`runtime/package.json` has the settings UI/live npm aliases but no alias for the continuity soak or the Scenario F suite; those were run via their existing script/test paths.

- `node --test --test-name-pattern='Scenario F BYOK teardown' runtime/dist/test/transform-viewport-cache-342.test.js`: **1/1 pass** (2.3s) — `#342 Scenario F BYOK teardown: stop() disposes the provider once and aborts in-flight work`; repeated stop idempotent and fresh start/stop re-arms dispose.
- `node --test runtime/dist/test/transform-viewport-cache-342.test.js runtime/dist/test/transform-cache-sqlite.test.js runtime/dist/test/runtime.test.js runtime/dist/test/web-mv3-bridge-lifecycle.test.js`: final retry **25 tests / 25 pass / 0 fail** (3.36s). This includes runtime clean restart and provider abort.
- Focus-proxy default/authority unit pair `settings-web-mv3-and-focus-proxy.test.js` + `native-layer1-launch-env.test.js`: **11/11 pass** (2.4s).

A first aggregated four-file run under load saw two transient failures, both re-passed: transform-cache cleanup `EBUSY` on its temp SQLite (then 11/11 including it and viewport cache) and viewport first-frame 429.72ms > 300ms (isolated 11/11 and combined retry 25/25). Neither reproduced; no product code defect or clean-stop/restart assertion gap was confirmed beyond the settings re-enable coverage added above.

## 4. Build / changed files

- `npm --prefix runtime run build`: exit 0, 30.2s.
- `npm --prefix runtime run web-mv3:build`: exit 0, 3.8s; manifest sha256 `08fd6dc06fdbd31a680bb595969e0500076d65dfa01f697af21e7088daffc99c`.
- Changed: `runtime/scripts/web-mv3-settings-ui-controls-e2e.mjs` (adds fresh launch probe with env override + UI re-enable/reload assertions) and this report. No production source change required; no `docs/acceptance/374-ca3de3e7-readme-paragraph1-scenario-gap-audit.md` change; no Cargo/rustc.

## 5. Limits

This is headless Edge 159 plus stub client transport for `/settings`, not a claim that Scenario A–G are fully accepted. The launcher probe is a fresh Node process reading the same temp `NEWTYPE_DATA_DIR`; the browser reload is real. No physical desktop IME/hotkey/window-border validation was performed in this task.
