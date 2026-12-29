import assert from 'node:assert/strict';
import test from 'node:test';
import { InframeRuntime } from '../src/bridge.js';
import type { InframeRuntimeOptions } from '../src/bridge.js';
import { ConsistencyLens } from '../src/consistency-lens.js';
import type { ClaimRecord } from '../src/consistency-lens.js';
import { SemanticPipeBuffer } from '../src/semantic-pipe.js';
import type { SemanticPipePayload } from '../src/semantic-pipe.js';
import type { SlaClock } from '../src/sla-budget.js';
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

function payload(pipeId: string, sourceHwnd: number): SemanticPipePayload {
  return {
    pipeId,
    sourceHwnd,
    sourceBounds: BOUNDS,
    schemaKind: 'text',
    data: pipeId,
    provenance: { observer: 'test', confidence: 1 },
    qpcTick: sourceHwnd,
  };
}

function closeWindow(rt: InframeRuntime, hwnd: number, tsMs = 1): void {
  rt.ingestExternalWindowActivity([{ hwnd, reason: 'window_closed', tsMs }]);
}

/** Deterministic clock seam: stop() must clear these background-job timers. */
class ManualClock implements SlaClock {
  time = 0;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();
  now(): number {
    return this.time;
  }
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.set(id, { at: this.time + Math.max(0, ms), fn });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.timers.delete(Number(handle));
  }
  get pendingTimers(): number {
    return this.timers.size;
  }
}

test('round73 semanticPipe is production-owned, cleared on stop, and remains non-DI', async () => {
  const bare = new InframeRuntime();
  assert.equal(Object.hasOwn(bare, 'semanticPipe'), true);
  // #237: promoted production wiring — the transform registry is owned; the
  // consistency lens is an owned member but null unless explicitly opted in.
  assert.equal(Object.hasOwn(bare, 'transformSessions'), true);
  assert.equal(Object.hasOwn(bare, 'consistencyLens'), true);
  assert.equal(bare.consistencyLens, null);
  const bareKeys = Object.keys(bare).sort();
  const hasPipeOwner = (rt: InframeRuntime): boolean => Object.values(rt).some((value) => value instanceof SemanticPipeBuffer);
  assert.equal(hasPipeOwner(bare), true);
  const owned = bare.semanticPipe;
  owned.write(payload('owned-pipe', B_HWND));
  assert.equal(owned.size, 1);

  // semanticPipe remains non-DI: direct importers cannot override the owned buffer.
  // @ts-expect-error semanticPipe DI was removed from InframeRuntimeOptions
  const rejectedSemanticPipe: InframeRuntimeOptions = { semanticPipe: new SemanticPipeBuffer({ capacity: 4, ttlMs: 60_000, now: () => 0 }) };
  void rejectedSemanticPipe;

  // stop() clears the runtime-owned per-session payloads while keeping the owner stable.
  closeWindow(bare, A_HWND);
  await bare.start();
  await bare.stop();
  await bare.stop();
  assert.equal(owned.size, 0);
  assert.equal(Object.hasOwn(bare, 'semanticPipe'), true);
  assert.equal(Object.hasOwn(bare, 'transformSessions'), true);
  assert.equal(Object.hasOwn(bare, 'consistencyLens'), true);
  assert.equal(bare.consistencyLens, null);
  assert.equal(bare.semanticPipe, owned);
  assert.deepEqual(Object.keys(bare).sort(), bareKeys);
});

test('round27 semanticPipe evictHwnd only evicts the closed hwnd, preserving other payload and binding identity', () => {
  const pipe = new SemanticPipeBuffer({ capacity: 8, ttlMs: 60_000, now: () => 0 });
  const rt = new InframeRuntime();
  pipe.write(payload('a-pipe', A_HWND));
  const bStored = pipe.write(payload('b-pipe', B_HWND));
  const cStored = pipe.write(payload('c-pipe', B_HWND));
  pipe.bindDropTarget('b-pipe', B_HWND);
  pipe.bindDropTarget('c-pipe', A_HWND);
  assert.equal(pipe.size, 3);
  assert.equal(pipe.snapshot().dropBindings.length, 2);
  const before = pipe.snapshot();

  // An independently owned pipe is not touched by runtime window activity;
  // the runtime only evicts its own production semanticPipe.
  rt.ingestExternalWindowActivity([{ hwnd: A_HWND, reason: 'pointer_entered', tsMs: 1 }]);
  assert.equal(pipe.size, 3);
  assert.equal(pipe.snapshot(), before);
  closeWindow(rt, A_HWND, 2);
  assert.equal(pipe.size, 3, 'window_closed leaves an independently owned pipe intact');
  assert.equal(pipe.snapshot(), before);

  // Module-level evictHwnd is the explicit per-window cleanup.
  assert.equal(pipe.evictHwnd(A_HWND), 1);
  assert.equal(pipe.read('a-pipe'), undefined);
  assert.equal(pipe.size, 2);
  assert.equal(pipe.read('b-pipe'), bStored);
  assert.equal(pipe.read('c-pipe'), cStored);
  const after = pipe.snapshot();
  assert.notEqual(after, before);
  assert.equal(after.entries.length, 2);
  assert.equal(after.entries[0], bStored, 'B payload reference identity is preserved');
  assert.equal(after.entries[1], cStored, 'B payload reference identity is preserved');
  assert.deepEqual(after.dropBindings.map((binding) => [binding.pipeId, binding.targetHwnd]), [['b-pipe', B_HWND]]);
  assert.equal(pipe.readDropTarget(B_HWND)?.payload, bStored, 'B drop binding survives a closed A');
  assert.equal(pipe.readDropTarget(A_HWND), undefined, 'A-targeted drop binding is evicted');

  // Repeated eviction is idempotent and still leaves the other hwnd intact.
  assert.equal(pipe.evictHwnd(A_HWND), 0);
  assert.equal(pipe.size, 2);
  assert.equal(pipe.read('b-pipe'), bStored);
  assert.equal(pipe.read('c-pipe'), cStored);
  assert.equal(pipe.snapshot().dropBindings.length, 1);

  assert.equal(pipe.evictHwnd(B_HWND), 2);
  assert.equal(pipe.size, 0);
  assert.equal(pipe.snapshot().entries.length, 0);
  assert.equal(pipe.snapshot().dropBindings.length, 0);
});

test('round27 stop() cancels active background jobs; module-level disposeAll/clear stay with their direct owners', async () => {
  const clock = new ManualClock();
  const registry = new TransformSessionRegistry();
  const lens = new ConsistencyLens({
    claims: [
      claim('a-total', A_HWND, 'invoice.total', 100),
      claim('b-total', B_HWND, 'invoice.total', 120),
    ],
  });
  const pipe = new SemanticPipeBuffer({ capacity: 8, ttlMs: 60_000, now: () => 0 });
  const rt = new InframeRuntime({ slaBudget: { clock } });
  await rt.start();

  const shared = new SpatialSnapshotStore([snapshot('shared-card')], { maxSnapshots: 4 });
  const a = registry.create({ target: target('shared-card', A_HWND), store: shared });
  const b = registry.create({ target: target('shared-card', B_HWND), store: shared });
  const originalVersion = a.originalVersion;
  assert.equal(b.originalVersion, originalVersion);
  assert.equal(shared.isPinned(originalVersion), true);
  assert.equal(shared.branches.some((branch) => branch.id === a.branchId), true);
  assert.equal(shared.branches.some((branch) => branch.id === b.branchId), true);

  pipe.write(payload('a-pipe', A_HWND));
  pipe.write(payload('b-pipe', B_HWND));
  pipe.bindDropTarget('b-pipe', B_HWND);
  assert.equal(pipe.size, 2);
  assert.equal(lens.size, 2);

  let cancelled = 0;
  let signal: AbortSignal | undefined;
  const jobId = rt.backgroundJobs.adoptWithSignal((jobSignal) => {
    signal = jobSignal;
    return new Promise<void>(() => undefined);
  }, { startedAt: 0, onCancel: () => { cancelled += 1; } });
  assert.equal(rt.backgroundJobs.get(jobId)?.status, 'running');
  assert.equal(clock.pendingTimers, 1);

  await rt.stop();

  assert.equal(rt.getState(), 'STOPPED');
  assert.equal(rt.getSessionToken(), null);
  assert.equal(rt.backgroundJobs.size, 0);
  assert.equal(rt.backgroundJobs.hasOutstanding(), false);
  assert.equal(rt.backgroundJobs.get(jobId), undefined);
  assert.equal(cancelled, 1);
  assert.equal(signal?.aborted, true);
  assert.equal(clock.pendingTimers, 0, 'the hard-SLA background-job timer is cleared');

  // stop() is runtime-only: independently owned module state is not touched.
  assert.equal(registry.size, 2);
  assert.equal(lens.size, 2);
  assert.equal(pipe.size, 2);

  // Direct owners release themselves through their own module API.
  assert.equal(registry.disposeAll(), 2);
  assert.equal(registry.size, 0);
  assert.deepEqual(registry.hwnds, []);
  assert.equal(registry.activeCount(A_HWND), 0);
  assert.equal(registry.activeCount(B_HWND), 0);
  assert.equal(a.isDisposed, true);
  assert.equal(b.isDisposed, true);
  assert.equal(a.dispose(), false, 'dispose is idempotent after disposeAll teardown');
  assert.equal(shared.isPinned(originalVersion), false, 'the last disposed session releases the original-version pin');
  assert.deepEqual(shared.pinnedVersions, []);
  assert.equal(shared.branches.some((branch) => branch.id === a.branchId || branch.id === b.branchId), false, 'disposed sessions release their CoW branches');

  assert.equal(lens.clear(), 2);
  assert.equal(lens.size, 0);
  assert.deepEqual(lens.hwnds(), []);
  assert.deepEqual(lens.subjectKeys(), []);
  assert.equal(lens.validate().length, 0);

  assert.equal(pipe.clear(), 2);
  assert.equal(pipe.size, 0);
  assert.equal(pipe.snapshot().entries.length, 0);
  assert.equal(pipe.snapshot().dropBindings.length, 0);
  assert.equal(pipe.read('a-pipe'), undefined);
  assert.equal(pipe.read('b-pipe'), undefined);

  // A repeated stop() is safe and does not invoke the cancelled job again.
  await rt.stop();
  assert.equal(rt.getState(), 'STOPPED');
  assert.equal(cancelled, 1);
  assert.equal(registry.size, 0);
  assert.equal(lens.size, 0);
  assert.equal(pipe.size, 0);
  assert.equal(rt.backgroundJobs.size, 0);
});

test('round27 repeated start/stop cycles do not leak runtime background-job state and a stop() while STOPPED clears residual jobs', async () => {
  const registry = new TransformSessionRegistry();
  const lens = new ConsistencyLens();
  const pipe = new SemanticPipeBuffer({ capacity: 4, ttlMs: 60_000, now: () => 0 });
  const rt = new InframeRuntime();

  const seed = (suffix: string): void => {
    const store = new SpatialSnapshotStore([snapshot('card-' + suffix)], { maxSnapshots: 4 });
    registry.create({ target: target('card-' + suffix, A_HWND), store });
    registry.create({ target: target('card-' + suffix, B_HWND), store });
    lens.addClaim(claim('a-' + suffix, A_HWND, 'subject.' + suffix, 1));
    lens.addClaim(claim('b-' + suffix, B_HWND, 'subject.' + suffix, 2));
    pipe.write(payload('a-' + suffix, A_HWND));
    pipe.write(payload('b-' + suffix, B_HWND));
    rt.backgroundJobs.adopt(new Promise(() => undefined), { startedAt: 0, timeoutMs: null });
  };
  const clearDirectOwners = (): void => {
    registry.disposeAll();
    lens.clear();
    pipe.clear();
  };

  for (const suffix of ['one', 'two']) {
    await rt.start();
    seed(suffix);
    assert.ok(registry.size > 0);
    assert.ok(lens.size > 0);
    assert.ok(pipe.size > 0);
    assert.ok(rt.backgroundJobs.size > 0);

    await rt.stop();
    assert.equal(rt.getState(), 'STOPPED');
    assert.equal(rt.backgroundJobs.size, 0);
    // Runtime stop leaves independently owned module state alone.
    assert.ok(registry.size > 0);
    assert.ok(lens.size > 0);
    assert.ok(pipe.size > 0);

    // Repeated stop() is idempotent.
    await rt.stop();
    assert.equal(rt.getState(), 'STOPPED');
    assert.equal(rt.backgroundJobs.size, 0);

    // Direct module owners clear their own state (and clear is idempotent).
    clearDirectOwners();
    assert.equal(registry.size, 0);
    assert.equal(lens.size, 0);
    assert.equal(lens.subjectCount, 0);
    assert.equal(pipe.size, 0);
    assert.equal(registry.disposeAll(), 0);
    assert.equal(lens.clear(), 0);
    assert.equal(pipe.clear(), 0);
  }

  // State left in the runtime's background tracker after stop is still released by another stop().
  seed('after-stop');
  assert.ok(registry.size > 0);
  assert.ok(lens.size > 0);
  assert.ok(pipe.size > 0);
  assert.ok(rt.backgroundJobs.size > 0);
  await rt.stop();
  assert.equal(rt.getState(), 'STOPPED');
  assert.equal(rt.backgroundJobs.size, 0);
  assert.ok(registry.size > 0);
  assert.ok(lens.size > 0);
  assert.ok(pipe.size > 0);
  clearDirectOwners();
  assert.equal(registry.size, 0);
  assert.equal(lens.size, 0);
  assert.equal(pipe.size, 0);
});
