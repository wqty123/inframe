# d453a05 cross-PR gate extension — dense reflow + loopback export

- **Baseline:** `origin/main @ d453a055dbd863205865440eede490604b615781`
- **Branch:** `test/374-cross-pr-gate-dense-reflow`
- **Changed:** `runtime/scripts/web-mv3-cross-pr-integration-gate.mjs` + this record only
- **Result:** **PASS** — the full real-Edge gate exits 0 with **21 checks / 0 failures**, and the standalone dense stress benchmark exits 0.
- **Scope:** no Cargo/rustc; no production source change; no `native/win-layer1`, README, architecture, v1-acceptance or `runtime/package.json` changes.

## Added gate checks (17 -> 21)

1. `loopback-bridge-export-contract` — checks the compiled public runtime index and web-mv3 index expose the full loopback bridge surface (`createWebMv3LoopbackBridge`, its error class, validators, protocol/default constants and alias). Also starts an ephemeral `127.0.0.1:0` bridge, records its port/URL, and verifies `stop()` leaves `listening=false` and `activeConnections=0`.
2. `loopback-bridge-non-loopback-reject` — `host:'0.0.0.0'` throws `WebMv3LoopbackBridgeError` / `WEB_MV3_LOOPBACK_INVALID_HOST`; validates IPv4/IPv6 loopback acceptance, non-loopback/spoof rejection, Host-header and browser Origin gates.
3. `dense-reflow-stress-process` — runs `bench-web-mv3-dynamic-reflow-stress.mjs --samples 30` (uses compiled `planZeroOcclusionPlacement` + `createDynamicReflowController`, no reimplementation).
4. `dense-reflow-stress-evidence` — asserts 59 initial obstacles (60 after mutation), planner candidatesEvaluated <= 498, p50/p95/max <= 16.7ms, two 20-event bursts each coalesce to 1 reflow, `withinFrame=true`, `overlaps=0`, and `zeroOverlap=true` / `viewportOverflow=false`; controller initial/rect evidence is retained in gate JSON.

## Full gate evidence (d453a05, defaults: 30 samples)

- `node runtime/scripts/web-mv3-cross-pr-integration-gate.mjs --json-out ...` → exit 0; `pass=true`, 21 checks, failures `[]`.
- Dense planner: n=30, **p50 4.303ms**, **p95 6.066ms**, **max 6.151ms** (budget 16.7ms), **candidatesEvaluated=498**, zeroOverlap true, viewportOverflow false.
- Initial controller reflow: 6.000ms, candidatesEvaluated 498, ok true, overlaps 0.
- Burst A (resize): 20 events -> **1 reflow**, reflow 5.215ms, eventToReflow 6.199ms, withinFrame true, overlaps 0, applied 2.
- Burst B (mutation): 20 events -> **1 reflow**, reflow 5.462ms, eventToReflow 5.528ms, withinFrame true, overlaps 0, applied 3.
- Loopback gate: 10 required exports present on both compiled entrypoints (missing `[]`); ephemeral lifecycle port 58800, listeningAtStart true, listeningAfterStop false, activeConnectionsAfterStop 0; invalid bind code `WEB_MV3_LOOPBACK_INVALID_HOST`.
- Existing gate journeys still pass: local-first benchmark, full Edge 159 circle-to-ask E2E, d453a05 provenance.

## Standalone stress benchmark re-run (after gate patch)

- `node runtime/scripts/bench-web-mv3-dynamic-reflow-stress.mjs` → exit 0
- Planner: p50 **4.138ms**, p95 **5.103ms**, max **5.322ms**, candidatesEvaluated 498.
- Burst A: 20 events -> 1 reflow, reflow 4.994ms, eventToReflow 5.666ms, withinFrame true.
- Burst B: 20 events -> 1 reflow, reflow 3.913ms, eventToReflow 3.978ms, withinFrame true.
