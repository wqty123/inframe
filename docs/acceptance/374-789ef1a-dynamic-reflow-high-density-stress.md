# 789ef1a high-density dynamic-reflow stress: before/after

- **Baseline**: `origin/main @ 789ef1a94f2218849d78429eb700093c88a05227`
- **Branch**: `test/374-web-mv3-dynamic-reflow-stress`
- **Scope**: pure Node benchmark / unit stress; no Cargo/rustc.
- **Result**: **PASS** — 59 mixed obstacles, two 20-event resize/MutationObserver bursts coalesce to one microtask reflow each, zero overlap, no viewport spill, and event-to-reflow ≤ 16.7ms after the optimization.

## Stress scene

59 mixed obstacles (paragraph / image / sidebar / float) fill an 8x8 1280x900 editorial layout; the anchor cell is empty and only bottom-right 2x2 whitespace is free. All 12 anchor-edge candidates are blocked. After a viewport change to 1260x880, a 20-event alternating resize/MutationObserver burst is fired; then a real DOM mutation adds a 60th float obstacle at the old placement and a second 20-event burst starts with a mutation. `web-mv3-dynamic-reflow-stress.test.ts` asserts the coalescing counts and zero-overlap/containment invariants.

## Root cause found (before)

- A dense search evaluated **15,606** boundary-grid candidates. Every candidate scanned all 59 obstacles twice (overlap list + union recompute), and the old loop kept scanning all candidates after finding a zero.
- Warmed identical probe before: planner 30-run p50 `189.180ms`, p95 `217.226ms`, max `270.270ms`. Initial controller reflow `211.759ms`; burst A reflow `197.643ms` / eventToReflow `198.035ms`; burst B `202.838ms` / `202.916ms`. Both bursts had `withinFrame=false` despite 20 events correctly coalescing to one reflow.

## Minimal generic optimization

1. `overlapReport` now reuses each obstacle's already-clipped intersection pieces for the union instead of intersecting every obstacle again.
2. Phase-2 grid search now ranks candidates by their already-defined `scoreWhitespace` (edge touch, edge distance, anchor distance) and returns the first zero. Edge candidates (score without the 1,000,000 interior penalty) are built/tested first, so the huge interior cross-product is not materialised when an edge zero exists; the chosen rect/score is the same bestWhitespace the old loop selected. Candidate count before first zero fell 15,606 → 498.
3. For scenes with ≥16 obstacles, a candidate-sized spatial bucket index narrows each candidate overlap check to nearby obstacles only (exact: `overlapReport` still computes the real union/list). Small scenes keep the direct scan.

## Same-probe before/after (30 samples, warm-up 8)

| Metric | Before | After |
| --- | ---: | ---: |
| planner p50 | 189.180 ms | 3.488 ms |
| planner p95 | 217.226 ms | 5.949 ms |
| planner max | 270.270 ms | 7.571 ms |
| candidates evaluated (first zero) | 15,606 | 498 |
| initial reflow | 211.759 ms | 3.838 ms |
| resize burst reflow / eventToReflow | 197.643 / 198.035 ms | 3.406 / 4.140 ms |
| mutation burst reflow / eventToReflow | 202.838 / 202.916 ms | 3.282 / 3.343 ms |
| burst withinFrame | false / false | true / true |

The committed `bench-web-mv3-dynamic-reflow-stress.mjs` run (warm-up 16) confirms: planner p50 `4.670ms`, p95 `6.826ms`, max `7.430ms`, 498 candidates; initial `5.410ms`; resize burst `4.925ms` reflow / `5.588ms` eventToReflow; mutation burst `5.096ms` / `5.169ms`; both `withinFrame=true`.

## Validation

- `npm --prefix runtime run build`: exit 0.
- `node runtime/scripts/bench-web-mv3-dynamic-reflow-stress.mjs --json-out ...`: exit 0, pass true.
- `node --test runtime/dist/test/web-mv3-dynamic-reflow-stress.test.js`: 1/1 pass.
- All `web-mv3-*.test.js` tests after optimization: 46/46 pass (includes existing occlusion placement + dynamic reflow + new stress correctness).
- Zero-overlap for every obstacle/anchor and viewport containment are recomputed with `occlusionOverlapArea` in the stress test/benchmark; no mocks are used for the planner/controller hot path.
