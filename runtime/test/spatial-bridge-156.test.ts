import assert from 'node:assert/strict';
import test from 'node:test';
import { InframeRuntime, isSpatialHostEventAction, spatialEditControlMessage } from '../src/bridge.js';
import {
  DEFAULT_MAX_SNAPSHOTS,
  SpatialSnapshotStore,
  compileSpatialPatch,
  compileTransformPatch,
} from '../src/spatial-patch.js';
import type { Rect } from '../src/types.js';

function rect(x: number, y: number, width: number, height: number): Rect {
  return { x, y, width, height };
}

async function makeRuntime(maxSpatialSnapshots?: number): Promise<InframeRuntime> {
  const runtime = new InframeRuntime(maxSpatialSnapshots === undefined ? {} : { maxSpatialSnapshots });
  await runtime.start();
  runtime.paint({ op: 'upsert', id: 'title', rect: rect(10, 20, 100, 40), kind: 'text', content: 'Title' });
  runtime.paint({ op: 'upsert', id: 'chart', rect: rect(200, 100, 120, 80), kind: 'diagram', content: '<svg/>' });
  return runtime;
}

test('SpatialSnapshotStore maxSnapshots trims the oldest snapshots at the boundary', () => {
  const store = new SpatialSnapshotStore([
    { elementId: 'a', kind: 'text', bounds: rect(0, 0, 10, 10) },
  ], { maxSnapshots: 3 });
  assert.equal(store.maxSnapshots, 3);
  assert.deepEqual(store.historyVersions, [0]);
  // Exactly at capacity: no eviction yet, earliest rollback still works.
  store.applyPatch(compileSpatialPatch({ elementId: 'a', originalBounds: rect(0, 0, 10, 10), targetBounds: rect(1, 0, 10, 10) }));
  store.applyPatch(compileSpatialPatch({ elementId: 'a', originalBounds: rect(1, 0, 10, 10), targetBounds: rect(2, 0, 10, 10) }));
  assert.deepEqual(store.historyVersions, [0, 1, 2]);
  assert.equal(store.rollbackTo(0), true);
  assert.equal(store.version, 0);
  assert.equal(store.redo(), store.snapshotAt(1));
  assert.equal(store.redo(), store.snapshotAt(2));
  // One more snapshot overflows: the oldest (v0) snapshot is evicted safely.
  const beforeOverflow = store.snapshot;
  store.applyPatch(compileSpatialPatch({ elementId: 'a', originalBounds: rect(2, 0, 10, 10), targetBounds: rect(3, 0, 10, 10) }));
  assert.deepEqual(store.historyVersions, [1, 2, 3]);
  assert.equal(store.version, 3);
  assert.equal(store.snapshot.parentVersion, 2);
  assert.equal(store.snapshotAt(0), undefined);
  assert.equal(store.rollbackTo(0), false);
  // Undo/redo works inside the retained window, and stops at the evicted edge.
  assert.equal(store.undo(), store.snapshotAt(2));
  assert.equal(store.undo(), store.snapshotAt(1));
  assert.equal(store.canUndo, false);
  assert.equal(store.undo(), undefined);
  assert.equal(store.redo(), beforeOverflow);
  assert.equal(store.redo()?.version, 3);
  assert.equal(store.redo(), undefined);
  // Evicted snapshots are released, not retained as hidden history.
  assert.equal(store.historyVersions.length, 3);
  assert.equal(store.hasVersion(0), false);
  assert.equal(store.hasVersion(1), true);
  // The retained window still supports rollback after the overflow.
  assert.equal(store.rollbackTo(2), true);
  assert.equal(store.version, 2);
  assert.throws(() => new SpatialSnapshotStore([], { maxSnapshots: 0 }), /positive integer/);
  assert.throws(() => new SpatialSnapshotStore([], { maxSnapshots: -1 }), /positive integer/);
  assert.throws(() => new SpatialSnapshotStore([], { maxSnapshots: 1.5 }), /positive integer/);
  assert.throws(() => new SpatialSnapshotStore([], { maxSnapshots: Number.NaN }), /positive integer/);
  assert.equal(new SpatialSnapshotStore([], 2).maxSnapshots, 2);
});

test('SpatialSnapshotStore defaults to a bounded 128-snapshot history', () => {
  const store = new SpatialSnapshotStore([]);
  assert.equal(DEFAULT_MAX_SNAPSHOTS, 128);
  assert.equal(store.maxSnapshots, 128);
  for (let index = 0; index < 130; index += 1) store.commit([]);
  assert.equal(store.historyVersions.length, 128);
  assert.equal(store.historyVersions[0], 3);
  assert.equal(store.historyVersions.at(-1), 130);
  assert.equal(store.snapshotAt(0), undefined);
  assert.equal(store.rollbackTo(2), false);
  assert.equal(store.rollbackTo(3), true);
  assert.equal(store.version, 3);
  assert.equal(store.canUndo, false);
  assert.equal(store.redo()?.version, 4);
  assert.equal(store.redo()?.version, 5);
});

test('L1 spatial_transform writes one CoW snapshot, mirrors geometry and keeps the uiEvent', async () => {
  const runtime = await makeRuntime();
  const store = runtime.spatialSnapshots;
  const baseline = store.snapshot;
  assert.deepEqual(store.objects.map((object) => object.elementId).sort(), ['chart', 'title']);
  const titleObject = store.getObject('title');
  const original = store.getObject('chart')?.bounds;
  assert.ok(original);
  const target = rect(260, 140, 240, 160);
  const patch = compileTransformPatch([
    { elementId: 'chart', originalBounds: original, targetBounds: target },
  ], 'se', target);
  runtime.ingestUiEvents([{ cardId: 'chart', action: 'spatial_transform', data: patch, tsMs: Date.now() }]);

  assert.equal(store.version, baseline.version + 1);
  assert.equal(store.snapshot.parentVersion, baseline.version);
  assert.deepEqual(store.getObject('chart')?.bounds, target);
  assert.equal(store.getObject('title'), titleObject);
  assert.deepEqual(runtime.overlay.get('chart')?.rect, target);
  assert.deepEqual(runtime.overlay.get('title')?.rect, rect(10, 20, 100, 40));

  assert.equal(store.rollbackTo(baseline.version), true);
  assert.deepEqual(store.getObject('chart')?.bounds, original);
  assert.equal(store.redo()?.version, baseline.version + 1);

  const observed = runtime.observe({ viewMode: 'full' });
  const seen = observed.uiEvents?.find((event) => event.action === 'spatial_transform');
  assert.ok(seen);
  assert.deepEqual(seen.data, patch);
  assert.deepEqual(seen.selectedIds, undefined);
});

test('spatial_patch, spatial_adjust and targeted_regenerate flow into snapshots and observe.uiEvents', async () => {
  const runtime = await makeRuntime();
  const store = runtime.spatialSnapshots;
  const before = store.getObject('chart')?.bounds;
  assert.ok(before);
  const target = rect(210, 110, 150, 90);
  const patch = compileSpatialPatch({
    elementId: 'chart',
    originalBounds: before,
    targetBounds: target,
    annotations: [{ nx: 0.5, ny: 0.5, label: 'peak' }, { id: 'pin-2', nx: 0.25, ny: 0.75 }],
  });
  runtime.ingestUiEvents([{ cardId: 'chart', action: 'spatial_patch', data: patch, tsMs: Date.now() }]);
  const patched = store.getObject('chart');
  assert.deepEqual(patched?.bounds, target);
  assert.equal(patched?.annotations?.length, 2);
  assert.equal(patched?.annotations?.[0]?.id, 'pin-1');
  assert.equal(patched?.annotations?.[0]?.px, 285);
  assert.equal(patched?.annotations?.[1]?.px, 247.5);
  assert.deepEqual(runtime.overlay.get('chart')?.rect, target);

  const adjusted = rect(230, 120, 150, 90);
  runtime.ingestUiEvents([{
    cardId: 'chart',
    action: 'spatial_adjust',
    data: {
      elementId: 'chart',
      handle: 'curve',
      phase: 'commit',
      dx: 20,
      dy: 10,
      bounds: adjusted,
      originalBounds: before,
      targetBounds: target,
    },
    tsMs: Date.now(),
  }]);
  assert.deepEqual(store.getObject('chart')?.bounds, adjusted);
  assert.equal(store.getObject('chart')?.annotations?.length, 2);
  assert.deepEqual(runtime.overlay.get('chart')?.rect, adjusted);

  // A continuation adjust event (phase:move) still applies even with the old baseline.
  const moved = rect(240, 125, 150, 90);
  runtime.ingestUiEvents([{
    cardId: 'chart',
    action: 'spatial_adjust',
    data: {
      elementId: 'chart', handle: 'curve', phase: 'move', dx: 10, dy: 5,
      bounds: moved, originalBounds: before, targetBounds: target,
    },
    tsMs: Date.now(),
  }]);
  assert.deepEqual(store.getObject('chart')?.bounds, moved);

  const versionBeforeRegenerate = store.version;
  const feedback = { elementId: 'chart', bounds: moved, feedback: 'make this clearer' };
  runtime.ingestUiEvents([{ cardId: 'chart', action: 'targeted_regenerate', data: feedback, tsMs: Date.now() }]);
  assert.equal(store.version, versionBeforeRegenerate);
  assert.deepEqual(store.getObject('chart')?.bounds, moved);

  const observed = runtime.observe({ viewMode: 'full' });
  assert.ok(observed.uiEvents?.some((event) => event.action === 'spatial_patch'));
  assert.ok(observed.uiEvents?.some((event) => event.action === 'spatial_adjust'));
  const regenerate = observed.uiEvents?.find((event) => event.action === 'targeted_regenerate');
  assert.deepEqual(regenerate?.data, feedback);
  assert.deepEqual(Object.keys(feedback).sort(), ['bounds', 'elementId', 'feedback']);
});

test('spatial_delete removes the overlay layer and writes a CoW snapshot that rolls back', async () => {
  const runtime = await makeRuntime();
  const store = runtime.spatialSnapshots;
  const before = store.snapshot;
  const titleBefore = store.getObject('title');
  const chartBefore = store.getObject('chart');
  assert.ok(titleBefore && chartBefore);
  const payload = {
    elementIds: ['title'],
    items: [{ elementId: 'title', bounds: titleBefore.bounds, kind: 'text' }],
    feedback: '',
  };
  runtime.ingestUiEvents([{ cardId: 'title', action: 'spatial_delete', data: payload, tsMs: Date.now() }]);

  assert.equal(runtime.overlay.get('title'), undefined);
  assert.equal(store.getObject('title'), undefined);
  assert.equal(store.getObject('chart'), chartBefore);
  assert.equal(store.version, before.version + 1);
  assert.equal(store.snapshot.parentVersion, before.version);
  assert.deepEqual(runtime.overlay.get('chart')?.rect, chartBefore.bounds);
  const observed = runtime.observe({ viewMode: 'full' });
  assert.ok(observed.uiEvents?.some((event) => event.action === 'spatial_delete'));
  assert.equal(runtime.overlay.listActive().some((overlay) => overlay.id === 'title'), false);
  assert.equal(
    (observed.spatialObjects as ReadonlyArray<{ objectId?: string }> | undefined)
      ?.some((object) => object.objectId === 'overlay:title'),
    false,
  );

  assert.equal(store.rollbackTo(before.version), true);
  assert.deepEqual(store.getObject('title'), titleBefore);
  assert.equal(store.getObject('chart'), chartBefore);
});

test('spatial_edit toggle forwards the generic host control message through the bridge sink', async () => {
  const sent: Array<Readonly<Record<string, unknown>>> = [];
  const runtime = new InframeRuntime();
  await runtime.start();
  assert.equal(await runtime.setSpatialEdit(true), false);
  assert.equal(runtime.spatialEditActive, true);
  runtime.setHostMessageSender((message) => {
    sent.push(message);
  });
  assert.equal(await runtime.setSpatialEdit(true), true);
  assert.equal(await runtime.setSpatialEdit(false), true);
  assert.deepEqual(sent, [
    { kind: 'spatial_edit', active: true },
    { kind: 'spatial_edit', active: false },
  ]);
  assert.deepEqual(spatialEditControlMessage(true), { kind: 'spatial_edit', active: true });
  assert.equal(runtime.spatialEditActive, false);
  assert.equal(await runtime.forwardHostMessage({ kind: 'spatial_select', elementIds: ['a'], mode: 'replace' }), true);
  assert.deepEqual(sent[2], { kind: 'spatial_select', elementIds: ['a'], mode: 'replace' });
  runtime.setHostMessageSender(null);
  assert.equal(await runtime.setSpatialEdit(true), false);
  assert.equal(runtime.spatialEditActive, true);
});

test('hostMessageSender option, async senders and maxSpatialSnapshots option are wired', async () => {
  const sent: Array<Readonly<Record<string, unknown>>> = [];
  const runtime = new InframeRuntime({
    maxSpatialSnapshots: 4,
    hostMessageSender: async (message) => {
      await Promise.resolve();
      sent.push(message);
    },
  });
  await runtime.start();
  assert.equal(runtime.spatialSnapshots.maxSnapshots, 4);
  assert.equal(await runtime.setSpatialEdit(true), true);
  assert.deepEqual(sent, [{ kind: 'spatial_edit', active: true }]);
  assert.equal(isSpatialHostEventAction('spatial_delete'), true);
  assert.equal(isSpatialHostEventAction('component_moved'), false);
});

test('multi-element spatial_transform is one atomic CoW snapshot and updates every overlay rect', async () => {
  const runtime = await makeRuntime();
  const store = runtime.spatialSnapshots;
  const before = store.snapshot;
  const historyBefore = store.historyVersions.length;
  const titleBefore = store.getObject('title')?.bounds;
  const chartBefore = store.getObject('chart')?.bounds;
  assert.ok(titleBefore && chartBefore);
  const titleTarget = rect(20, 30, 120, 50);
  const chartTarget = rect(220, 120, 140, 90);
  const patch = compileTransformPatch([
    { elementId: 'title', originalBounds: titleBefore, targetBounds: titleTarget },
    { elementId: 'chart', originalBounds: chartBefore, targetBounds: chartTarget },
  ], 'se', rect(20, 30, 340, 180));
  runtime.ingestUiEvents([{ cardId: 'title', action: 'spatial_transform', data: patch, tsMs: Date.now() }]);
  assert.equal(store.version, before.version + 1);
  assert.equal(store.historyVersions.length, historyBefore + 1);
  assert.deepEqual(store.getObject('title')?.bounds, titleTarget);
  assert.deepEqual(store.getObject('chart')?.bounds, chartTarget);
  assert.deepEqual(runtime.overlay.get('title')?.rect, titleTarget);
  assert.deepEqual(runtime.overlay.get('chart')?.rect, chartTarget);
  // A later stale item rejects the whole transform without partial geometry writes.
  const rejected = compileTransformPatch([
    { elementId: 'title', originalBounds: titleTarget, targetBounds: rect(30, 40, 120, 50) },
    { elementId: 'chart', originalBounds: chartBefore, targetBounds: rect(1, 1, 1, 1) },
  ], 'se', rect(1, 1, 1, 1));
  const versionBeforeReject = store.version;
  runtime.ingestUiEvents([{ cardId: 'title', action: 'spatial_transform', data: rejected, tsMs: Date.now() }]);
  assert.equal(store.version, versionBeforeReject);
  assert.deepEqual(store.getObject('title')?.bounds, titleTarget);
  assert.deepEqual(runtime.overlay.get('title')?.rect, titleTarget);
});

test('spatialSnapshots seeds its baseline from the pre-event overlay when first read', async () => {
  const runtime = new InframeRuntime();
  await runtime.start();
  runtime.paint({ op: 'upsert', id: 'chart', rect: rect(200, 100, 120, 80), kind: 'diagram', content: '<svg/>' });
  const target = rect(210, 110, 200, 120);
  const patch = compileTransformPatch([
    { elementId: 'chart', originalBounds: rect(200, 100, 120, 80), targetBounds: target },
  ], 'se', target);
  runtime.ingestUiEvents([{ cardId: 'chart', action: 'spatial_transform', data: patch, tsMs: Date.now() }]);
  const store = runtime.spatialSnapshots;
  assert.equal(store.version, 1);
  assert.deepEqual(store.historyVersions, [0, 1]);
  assert.deepEqual(store.snapshotAt(0)?.objects[0]?.bounds, rect(200, 100, 120, 80));
  assert.deepEqual(store.getObject('chart')?.bounds, target);
});

test('malformed and stale spatial host events do not throw or corrupt the baseline', async () => {
  const runtime = await makeRuntime();
  const store = runtime.spatialSnapshots;
  const baselineVersion = store.version;
  const runtimeBefore = runtime.observe({ viewMode: 'full' });
  assert.doesNotThrow(() => runtime.ingestUiEvents([
    { cardId: 'chart', action: 'spatial_patch', data: { elementId: 'ghost', originalBounds: rect(0, 0, 1, 1) }, tsMs: Date.now() },
    { cardId: 'chart', action: 'spatial_delete', data: { elementIds: ['not-there'] }, tsMs: Date.now() },
    { cardId: 'chart', action: 'spatial_transform', data: { items: [{ elementId: 'chart', originalBounds: rect(0, 0, 1, 1), targetBounds: rect(0, 0, 2, 2) }] }, tsMs: Date.now() },
  ]));
  assert.equal(store.version, baselineVersion);
  const chartBefore = (runtimeBefore.activeOverlays as ReadonlyArray<{ id?: string; rect?: Rect }> | undefined)
    ?.find((overlay) => overlay.id === 'chart')?.rect;
  assert.deepEqual(runtime.overlay.get('chart')?.rect, chartBefore);
  assert.ok(runtime.observe({ viewMode: 'full' }).uiEvents?.some((event) => event.action === 'spatial_transform'));
});
