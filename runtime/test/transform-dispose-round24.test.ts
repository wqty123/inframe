import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TransformInterlayerSession,
  TransformSessionRegistry,
} from '../src/index.js';
import { SpatialSnapshotStore } from '../src/spatial-patch.js';
import type { OverlayObjectSnapshot } from '../src/spatial-patch.js';
import type { Rect } from '../src/types.js';

const BOUNDS: Rect = { x: 10, y: 20, width: 300, height: 120 };
const TARGET = { elementId: 'element:alpha', bounds: BOUNDS, sourceHwnd: 77 } as const;

function original(): OverlayObjectSnapshot {
  return { elementId: 'element:alpha', bounds: BOUNDS, kind: 'text', payload: { rev: 0 } };
}

function hwndTarget(hwnd: number): { elementId: string; bounds: Rect; sourceHwnd: number } {
  return { elementId: 'element:alpha', bounds: BOUNDS, sourceHwnd: hwnd };
}

test('single dispose unpins originalVersion, drops the session branch, and a later commit GC reclaims the old version', () => {
  const store = new SpatialSnapshotStore([original()], { maxSnapshots: 2, checkpointInterval: 100 });
  const session = new TransformInterlayerSession({ target: TARGET, store });
  assert.equal(session.originalVersion, 0);
  assert.equal(store.isPinned(0), true);

  session.enter();
  assert.equal(store.version, 1);
  assert.equal(session.dispose(), true);

  assert.equal(session.isDisposed, true);
  assert.equal(session.disposed, true);
  assert.equal(store.isPinned(session.originalVersion), false);
  assert.deepEqual(store.pinnedVersions, []);
  assert.equal(store.branches.some((branch) => branch.id === session.branchId), false);
  assert.equal(store.currentBranch?.id, 'main');

  for (let i = 0; i < 3; i += 1) store.commit([...store.objects]);
  assert.equal(store.hasVersion(session.originalVersion), false);
  assert.ok(store.retainedVersions.length <= store.maxSnapshots);
});

test('two sessions sharing originalVersion refcount the pin: first dispose keeps it, last dispose unpins once', () => {
  const store = new SpatialSnapshotStore([original()], { maxSnapshots: 2 });
  const first = new TransformInterlayerSession({ target: TARGET, store });
  const second = new TransformInterlayerSession({ target: TARGET, store });
  assert.equal(first.originalVersion, 0);
  assert.equal(second.originalVersion, 0);
  assert.notEqual(first.branchId, second.branchId);
  assert.deepEqual(store.pinnedVersions, [0]);

  let unpinCalls = 0;
  const realUnpin = store.unpin.bind(store);
  store.unpin = (version: number): boolean => {
    unpinCalls += 1;
    return realUnpin(version);
  };

  assert.equal(first.dispose(), true);
  assert.equal(store.isPinned(0), true, 'first dispose must not drop the shared pin');
  assert.equal(unpinCalls, 0);
  assert.equal(first.dispose(), false, 'repeated dispose is idempotent');
  assert.equal(unpinCalls, 0);

  assert.equal(second.dispose(), true);
  assert.equal(store.isPinned(0), false);
  assert.equal(unpinCalls, 1);
  assert.deepEqual(store.pinnedVersions, []);

  for (let i = 0; i < 2; i += 1) store.commit([...store.objects]);
  assert.equal(store.hasVersion(0), false);
  assert.ok(store.retainedVersions.length <= store.maxSnapshots);
});

test('dispose is idempotent and a disposed session rejects lifecycle calls', () => {
  const session = new TransformInterlayerSession({ target: TARGET });
  session.enter();
  assert.equal(session.dispose(), true);
  assert.equal(session.dispose(), false);
  assert.equal(session.dispose(), false);
  assert.equal(session.store.isPinned(session.originalVersion), false);
  assert.throws(() => session.enter(), /disposed/);
  assert.throws(() => session.pushChunk('x'), /disposed/);
  assert.throws(() => session.adjustComplexity(0.5), /disposed/);
  assert.throws(() => session.setComplexity(0.5), /disposed/);
  assert.throws(() => session.setRemapLocale('de-DE'), /disposed/);
  assert.throws(() => session.adjustSemantics({ complexity: 0.5 }), /disposed/);
  assert.throws(() => session.ready(), /disposed/);
  assert.throws(() => session.rollback(), /disposed/);
});

test('TransformSessionRegistry.evictHwnd disposes exactly the sessions bound to that hwnd', () => {
  const registry = new TransformSessionRegistry();
  const store77 = new SpatialSnapshotStore([original()], { maxSnapshots: 2 });
  const store88 = new SpatialSnapshotStore([original()], { maxSnapshots: 2 });
  const a1 = new TransformInterlayerSession({ target: hwndTarget(77), store: store77 });
  const a2 = new TransformInterlayerSession({ target: hwndTarget(77), store: store77 });
  const b1 = new TransformInterlayerSession({ target: hwndTarget(88), store: store88 });
  registry.register(a1);
  registry.register(a2);
  assert.equal(registry.register(b1), b1);
  assert.equal(registry.register(a1), a1, 'registering the same session again is idempotent');
  assert.equal(registry.size, 3);
  assert.deepEqual(registry.hwnds, [77, 88]);
  assert.equal(registry.activeCount(), 3);
  assert.equal(registry.activeCount(77), 2);
  assert.deepEqual(registry.sessionsFor(77), [a1, a2]);
  assert.equal(registry.has(a1), true);

  assert.equal(registry.evictHwnd(77), 2);
  assert.equal(a1.isDisposed, true);
  assert.equal(a2.isDisposed, true);
  assert.equal(b1.isDisposed, false);
  assert.equal(store77.isPinned(0), false, 'the shared pin of hwnd 77 is released by its last session');
  assert.equal(store88.isPinned(0), true, 'the other hwnd pin is untouched');
  assert.equal(registry.activeCount(77), 0);
  assert.equal(registry.activeCount(88), 1);
  assert.deepEqual(registry.hwnds, [88]);
  assert.equal(registry.evictHwnd(77), 0);

  assert.equal(registry.evictHwnd(88), 1);
  assert.equal(b1.isDisposed, true);
  assert.equal(store88.isPinned(0), false);
  assert.equal(registry.size, 0);
  assert.throws(() => registry.evictHwnd(0), RangeError);
});

test('a session disposed directly removes itself from its registry and create() auto-registers', () => {
  const registry = new TransformSessionRegistry();
  const viaOptions = new TransformInterlayerSession({ target: TARGET, registry });
  assert.equal(registry.activeCount(77), 1);
  const viaCreate = registry.create({ target: hwndTarget(88) });
  assert.equal(registry.activeCount(88), 1);
  assert.equal(registry.list().includes(viaCreate), true);

  assert.equal(viaOptions.dispose(), true);
  assert.equal(registry.activeCount(77), 0);
  assert.equal(registry.has(viaOptions), false);
  assert.equal(registry.evictHwnd(77), 0);
  assert.equal(registry.activeCount(88), 1);
  assert.throws(() => registry.register(viaOptions), /disposed/);

  assert.equal(registry.disposeAll(), 1);
  assert.equal(viaCreate.isDisposed, true);
  assert.equal(registry.size, 0);
});

test('dispose does not remove a pin that was held before any transform session', () => {
  const store = new SpatialSnapshotStore([original()]);
  assert.equal(store.pin(0), true);
  const session = new TransformInterlayerSession({ target: TARGET, store });
  assert.equal(session.dispose(), true);
  assert.equal(store.isPinned(0), true);
  assert.equal(store.unpin(0), true);
  assert.deepEqual(store.pinnedVersions, []);
});

test('pin references are scoped to one store and version', () => {
  const store = new SpatialSnapshotStore([original()], { maxSnapshots: 8 });
  const first = new TransformInterlayerSession({ target: TARGET, store });
  store.switchBranch('main');
  store.commit([...store.objects]);
  const second = new TransformInterlayerSession({ target: TARGET, store });
  assert.equal(second.originalVersion, 1);
  assert.deepEqual(store.pinnedVersions, [0, 1]);
  first.dispose();
  assert.equal(store.isPinned(0), false);
  assert.equal(store.isPinned(1), true);
  second.dispose();
  assert.equal(store.isPinned(1), false);
});
