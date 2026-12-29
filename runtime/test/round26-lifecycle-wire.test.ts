import assert from 'node:assert/strict';
import test from 'node:test';
import { InframeRuntime } from '../src/bridge.js';
import type { InframeRuntimeOptions } from '../src/bridge.js';
import { ConsistencyLens } from '../src/consistency-lens.js';
import type { ClaimRecord } from '../src/consistency-lens.js';
import { SemanticPipeBuffer } from '../src/semantic-pipe.js';
import { SpatialSnapshotStore } from '../src/spatial-patch.js';
import type { OverlayObjectSnapshot } from '../src/spatial-patch.js';
import { TransformSessionRegistry } from '../src/transform-interlayer.js';
import type { Rect } from '../src/types.js';

const A_HWND = 101;
const B_HWND = 202;
const BOUNDS: Rect = { x: 10, y: 20, width: 240, height: 48 };

function snapshot(elementId: string): OverlayObjectSnapshot {
  return { elementId, bounds: BOUNDS, kind: 'text', payload: { rev: 0 } };
}

function target(elementId: string, hwnd: number): { elementId: string; bounds: Rect; sourceHwnd: number } {
  return { elementId, bounds: BOUNDS, sourceHwnd: hwnd };
}

function claim(claimId: string, hwnd: number, subjectKey: string, numericValue: number): ClaimRecord {
  return {
    claimId,
    hwnd,
    bounds: BOUNDS,
    subjectKey,
    numericValue,
    unit: 'USD',
    normalizedText: String(numericValue),
    sourceRef: 'panel:' + claimId,
    qpcTick: numericValue,
  };
}

function closeWindow(rt: InframeRuntime, hwnd: number, tsMs = 1): void {
  rt.ingestExternalWindowActivity([{ hwnd, reason: 'window_closed', tsMs }]);
}

function hasLifecycleOwner(rt: InframeRuntime): boolean {
  return Object.values(rt).some((value) => value instanceof TransformSessionRegistry
    || value instanceof ConsistencyLens);
}

test('round34 options stay scoped and round73 semanticPipe is production-wired', async () => {
  // Compile-time: re-adding a removed option would turn its @ts-expect-error
  // into an unused directive and fail the build.
  // @ts-expect-error transformSessions DI stays removed from InframeRuntimeOptions
  const rejectedTransformSessions: InframeRuntimeOptions = { transformSessions: new TransformSessionRegistry() };
  // #237: consistencyLens is an opt-in policy option, not a lens-instance DI.
  const optedInConsistencyLens: InframeRuntimeOptions = { consistencyLens: true };
  // @ts-expect-error semanticPipe DI was removed from InframeRuntimeOptions
  const rejectedSemanticPipe: InframeRuntimeOptions = { semanticPipe: new SemanticPipeBuffer() };
  void rejectedTransformSessions;
  void optedInConsistencyLens;
  void rejectedSemanticPipe;

  const bare = new InframeRuntime();
  const bareKeys = Object.keys(bare).sort();
  // #237: the transform registry is production-wired on every runtime; the
  // consistency lens is an opt-in member (null on the default runtime).
  assert.equal(bare.transformSessions instanceof TransformSessionRegistry, true);
  assert.equal('consistencyLens' in bare, true);
  assert.equal(bare.consistencyLens, null);
  // Round73: the semantic pipe is now owned by the production runtime.
  assert.equal(bare.semanticPipe instanceof SemanticPipeBuffer, true);
  assert.equal(hasLifecycleOwner(bare), true);

  // Closing a window, starting and stopping keeps the owned buffer stable.
  closeWindow(bare, A_HWND);
  await bare.start();
  await bare.stop();
  await bare.stop();
  assert.deepEqual(Object.keys(bare).sort(), bareKeys);
  assert.equal(hasLifecycleOwner(bare), true);
  assert.equal(bare.semanticPipe instanceof SemanticPipeBuffer, true);
});

test('round26 transform registry evictHwnd disposes only A transform sessions and unpins A; B stays reference-identical', () => {
  const registry = new TransformSessionRegistry();
  const storeA = new SpatialSnapshotStore([snapshot('a-card')], { maxSnapshots: 4 });
  const storeB = new SpatialSnapshotStore([snapshot('b-card')], { maxSnapshots: 4 });
  const a1 = registry.create({ target: target('a-card', A_HWND), store: storeA });
  const a2 = registry.create({ target: target('a-card', A_HWND), store: storeA });
  const b1 = registry.create({ target: target('b-card', B_HWND), store: storeB });

  assert.deepEqual(registry.hwnds, [A_HWND, B_HWND]);
  assert.equal(registry.size, 3);
  assert.equal(storeA.isPinned(a1.originalVersion), true);
  assert.equal(storeA.isPinned(a2.originalVersion), true);
  assert.equal(storeB.isPinned(b1.originalVersion), true);
  const aOriginal = a1.originalVersion;
  const bOriginal = b1.originalVersion;
  const bSessionBefore = registry.sessionsFor(B_HWND);
  assert.deepEqual(bSessionBefore, [b1]);
  assert.equal(bSessionBefore[0], b1);

  // Evicting another live hwnd is not a teardown signal for A.
  assert.equal(registry.evictHwnd(999), 0);
  assert.equal(a1.isDisposed, false);
  assert.equal(a2.isDisposed, false);
  assert.equal(registry.size, 3);
  assert.equal(storeA.isPinned(aOriginal), true);

  assert.equal(registry.evictHwnd(A_HWND), 2);

  assert.equal(a1.isDisposed, true);
  assert.equal(a2.isDisposed, true);
  assert.equal(registry.has(a1), false);
  assert.equal(registry.has(a2), false);
  assert.equal(registry.activeCount(A_HWND), 0);
  assert.equal(registry.activeCount(B_HWND), 1);
  assert.equal(registry.size, 1);
  assert.deepEqual(registry.hwnds, [B_HWND]);
  assert.equal(storeA.isPinned(aOriginal), false, 'the last A dispose releases the original-version pin');
  assert.deepEqual(storeA.pinnedVersions, []);

  assert.equal(b1.isDisposed, false);
  assert.equal(registry.has(b1), true);
  const bSessionAfter = registry.sessionsFor(B_HWND);
  assert.equal(bSessionAfter.length, 1);
  assert.equal(bSessionAfter[0], bSessionBefore[0], 'B session keeps its reference identity');
  assert.equal(b1.store, storeB);
  assert.equal(b1.originalVersion, bOriginal);
  assert.equal(storeB.isPinned(bOriginal), true, 'B original-version pin is untouched');
  assert.equal(storeB.branches.some((branch) => branch.id === b1.branchId), true);

  // Repeated eviction is idempotent and still leaves B intact.
  assert.equal(registry.evictHwnd(A_HWND), 0);
  assert.equal(registry.size, 1);
  assert.equal(registry.sessionsFor(B_HWND)[0], b1);
  assert.equal(storeB.isPinned(bOriginal), true);
});

test('round26 transform registry evictHwnd decrements a shared pin for A and unpins only when B also closes', () => {
  const registry = new TransformSessionRegistry();
  const shared = new SpatialSnapshotStore([snapshot('shared-card')], { maxSnapshots: 4 });
  const a = registry.create({ target: target('shared-card', A_HWND), store: shared });
  const b = registry.create({ target: target('shared-card', B_HWND), store: shared });
  assert.equal(a.originalVersion, b.originalVersion);
  assert.equal(shared.isPinned(a.originalVersion), true);

  assert.equal(registry.evictHwnd(A_HWND), 1);
  assert.equal(a.isDisposed, true);
  assert.equal(b.isDisposed, false);
  assert.equal(shared.isPinned(b.originalVersion), true, 'B still holds its share of the shared pin');
  assert.equal(registry.sessionsFor(B_HWND)[0], b);
  assert.deepEqual(registry.hwnds, [B_HWND]);

  assert.equal(registry.evictHwnd(B_HWND), 1);
  assert.equal(b.isDisposed, true);
  assert.equal(shared.isPinned(a.originalVersion), false, 'the last sharing session releases the pin');
  assert.equal(registry.size, 0);
  assert.deepEqual(registry.hwnds, []);
});

test('round26 consistency lens evictHwnd evicts only A claims; B claims keep identity and shared-subject scans stay valid', () => {
  const lens = new ConsistencyLens({
    claims: [
      claim('a-total', A_HWND, 'invoice.total', 100),
      claim('a-only', A_HWND, 'a.only', 7),
      claim('b-total', B_HWND, 'invoice.total', 120),
      claim('b-only', B_HWND, 'b.only', 42),
    ],
  });
  assert.equal(lens.size, 4);
  assert.deepEqual(lens.hwnds(), [A_HWND, B_HWND]);
  assert.deepEqual(lens.subjectKeys(), ['a.only', 'b.only', 'invoice.total']);
  assert.equal(lens.validate().length, 1, 'the A/B numeric mismatch exists before eviction');

  const bClaimsBefore = lens.listClaims(B_HWND);
  assert.equal(bClaimsBefore.length, 2);
  const bTotalBefore = bClaimsBefore[0] as ClaimRecord;
  const bOnlyBefore = bClaimsBefore[1] as ClaimRecord;
  assert.equal(bTotalBefore.claimId, 'b-total');
  assert.equal(bOnlyBefore.claimId, 'b-only');

  assert.equal(lens.evictHwnd(999), 0);
  assert.equal(lens.size, 4);

  assert.equal(lens.evictHwnd(A_HWND), 2);

  assert.equal(lens.hasClaim('a-total'), false);
  assert.equal(lens.hasClaim('a-only'), false);
  assert.deepEqual(lens.listClaims(A_HWND), []);
  assert.deepEqual(lens.hwnds(), [B_HWND]);
  assert.deepEqual(lens.subjectKeys(), ['b.only', 'invoice.total']);
  assert.equal(lens.size, 2);
  const bClaimsAfter = lens.listClaims(B_HWND);
  assert.equal(bClaimsAfter.length, 2);
  assert.equal(bClaimsAfter[0], bTotalBefore, 'B claim reference identity is preserved');
  assert.equal(bClaimsAfter[1], bOnlyBefore, 'B claim reference identity is preserved');
  assert.equal(lens.getClaim('b-total'), bTotalBefore);
  assert.equal(lens.getClaim('b-only'), bOnlyBefore);
  assert.equal(lens.claimsForSubject('invoice.total').length, 1);
  assert.equal(lens.claimsForSubject('invoice.total')[0], bTotalBefore);
  assert.equal(lens.claimsForSubject('a.only').length, 0);
  assert.equal(lens.validate().length, 0, 'the A/B discrepancy is gone once the closed A claim is evicted');

  // Idempotent repeat eviction and an unknown hwnd leave B's claims intact.
  assert.equal(lens.evictHwnd(A_HWND), 0);
  assert.equal(lens.evictHwnd(999), 0);
  assert.equal(lens.size, 2);
  assert.equal(lens.listClaims(B_HWND)[0], bTotalBefore);
  assert.equal(lens.listClaims(B_HWND)[1], bOnlyBefore);
});

test('round26 window_closed no longer owns the transform registry or consistency lens; direct module eviction stays explicit', () => {
  const registry = new TransformSessionRegistry();
  const lens = new ConsistencyLens({
    claims: [claim('a-total', A_HWND, 'shared.subject', 1), claim('b-total', B_HWND, 'shared.subject', 2)],
  });
  const rt = new InframeRuntime();
  const a = registry.create({ target: target('a-card', A_HWND) });
  const b = registry.create({ target: target('b-card', B_HWND) });
  assert.equal(a.store.isPinned(a.originalVersion), true);
  assert.equal(b.store.isPinned(b.originalVersion), true);

  closeWindow(rt, A_HWND);
  assert.equal(a.isDisposed, false, 'the runtime no longer reaches an externally owned registry');
  assert.equal(lens.hasClaim('a-total'), true, 'the runtime no longer reaches an externally owned lens');

  assert.equal(registry.evictHwnd(A_HWND), 1);
  assert.equal(lens.evictHwnd(A_HWND), 1);
  assert.equal(a.isDisposed, true);
  assert.equal(a.store.isPinned(a.originalVersion), false);
  assert.equal(lens.hasClaim('a-total'), false);
  assert.equal(b.isDisposed, false);
  assert.equal(b.store.isPinned(b.originalVersion), true);
  assert.equal(lens.hasClaim('b-total'), true);
  assert.equal(registry.sessionsFor(B_HWND)[0], b);
});
