# d0f6668 Web MV3 continuity soak — real Edge 159 cross-page E2E

- **Baseline:** `origin/main @ d0f66684e132d3135071ab966c7ceff901d04143`
- **Branch:** `test/374-web-mv3-continuity-soak-e2e`
- **New E2E:** `runtime/scripts/web-mv3-continuity-soak-e2e.mjs` (default 10 cycles / 50 transitions; optional `--cycles`, `--timeout-ms`, `--browser`, `--extension`, `--keep-temp`)
- **Result:** **exit 0** on real headless Edge 159 (`Edg/159.0.4402.78`) with the built unpacked MV3 extension
- **Scope:** real `createWebMv3LoopbackBridge` listener from #441 + two real HTTP fixture pages (Page A / Page B) + a real MV3 service worker. This is bounded web-mv3 continuity evidence only; it is **not** a claim that all of Scenario E (invisible history recall included) is live-accepted.

## What the soak does

Page A and Page B have distinct fixture content (different heading, unique paragraph, different textarea, different input, page-specific tail, and a shared-selector paragraph whose text differs). They are served from two real loopback HTTP URLs.

The soak runs 10 cycles of five transitions (50 total):

1. `Page.navigate` A → B
2. `Page.navigate` B → A
3. `history.back()` A → B
4. `history.forward()` B → A
5. `Page.reload()` Page A

At every transition the script asserts:

- the snapshot URL/title belong to the expected current page and its current-page blocks are present;
- no previous-page block/text is in the current snapshot;
- the `documentKey` changes from the previous snapshot, carries the real tab id (`web:<tabId>:<uuid>`), and documentKeys for Page A and Page B are disjoint;
- all observed in-document epochs for the same `documentKey` strictly increase (a new document may reset epoch to 1);
- the bridge revision is strictly monotonic;
- `listening:true`, `lastError:null`, and **`activeConnections === 1` at every transition** (no duplicate/leaked WS connection; `acceptedConnections` remained 1, `helloCount` 1).

## Real bug found and minimal fix

Before the fix, after `Page.navigate` A→B→A, the `history.back()` transition timed out waiting for a snapshot: the bridge stayed on Page A (`documentKey`/epoch unchanged) with no new update. The B page's content-script heap had been restored from Chrome's back/forward cache with its old `lastSnapshot` still pointing at the same URL, so `capture()` saw an empty diff and emitted nothing for the restored document.

Minimal fix in `extensions/web-mv3/content.js`: register a `pageshow` handler that, only for `event.persisted === true` (bfcache restore), clears the stale `lastSnapshot` snapshot baseline and schedules a fresh full snapshot; the handler is removed in `stop()`. No other production source change was needed.

## Full soak evidence (default run)

- `cycles: 10`; `transitions: 50`; per page: A 30 transitions / 21 distinct documentKeys, B 20 transitions / 10 distinct documentKeys; total 31 distinct documentKeys in the update stream.
- Every transition: `activeConnections:1`, `acceptedConnections:1`, `lastError:null`, `blocks:7`.
- `switching.everyTransitionChangedDocumentKey=true`, `everyTransitionActiveConnections1=true`, `everyTransitionLastErrorNull=true`.
- `epoch.monotonicPerDocumentKey=true`; history back/forward returned to the restored document with epoch 1 → 2 while reload produced a new documentKey (epoch 1), which is allowed because epoch is document-scoped.
- Final stats: `snapshotCount:51`, `deltaCount:1`, `revision:52`, `acceptedConnections:1`, `lastError:null`, `bridgeSnapshotEpoch:2`.

### Post-switch applyText and stale target safety

After the final reloaded Page A (new documentKey / epoch 1):

- `handle.webMv3Bridge.applyText` → `result.ok:true`, `kind:applyTextResult`, `protocol:newtype.web-mv3`, `version:1`, request `web-mv3-cmd-1`.
- Real DOM `<input id="continuity-a-note">` changed from `initial value from page A` to `updated continuity value after 10-cycle soak`.
- `commandCount:1`, `commandResultCount:1`, `deltaCount:1`, `pendingCommands:0`, `activeConnections:1`, `lastError:null`; bridge epoch increased 1 → 2.
- Old Page B target with the current epoch → rejected with `WebMv3BridgeError / WEB_MV3_TARGET_NOT_FOUND` (documentKey isolation).
- Old Page B target with its original epoch → rejected with `StaleNodeError / E_STALE_NODE` (expected epoch 1, current 2).
- Current Page A nodeId with a stale epoch → rejected with `StaleNodeError / E_STALE_NODE`.
- No rejected target emitted a command or changed the DOM; `commandCount` remained 1.

## Cleanup

- `browserExited:true`
- `activeConnectionsBeforeStop:1` → after stop `activeConnections:0`
- `listening:false`
- `portReleased:true`
- `pendingCommands:0`
- `profileRemoved:true`
- `tempKept:false`
- `stopError:null`
- `fixtureServerClosed:true`

## Commands run

```text
npm --prefix runtime run build
npm --prefix runtime run web-mv3:build
node runtime/scripts/web-mv3-continuity-soak-e2e.mjs
node --test runtime/dist/test/web-mv3-extension.test.js runtime/dist/test/stale-cleanup.test.js
```

All exit 0. The MV3 extension/content + stale-cleanup unit files report **8 passed / 0 failed**. No Cargo/rustc was run.
