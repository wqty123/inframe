import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SpatialAnnotationQueue,
  SpatialSnapshotStore,
  applyTransformDelta,
  compileDeletePatch,
  compileSpatialPatch,
  compileTargetedRegenerateRequest,
  compileTargetedRegenerateRequests,
  compileTransformPatch,
  deriveTransformDelta,
  identityTransformDelta,
  normalizeRect,
  pointInRect,
  rectContainsRect,
  rectUnion,
  rectsEqual,
  rectsIntersect,
  selectObjectsInBox,
} from '../src/spatial-patch.js';
import type { OverlayObjectSnapshot } from '../src/spatial-patch.js';

function makeObjects(): OverlayObjectSnapshot[] {
  return [
    { elementId: 'title', kind: 'text', bounds: { x: 0, y: 0, width: 100, height: 50 }, payload: { text: 'Quarterly revenue' } },
    { elementId: 'chart', kind: 'chart', bounds: { x: 120, y: 10, width: 100, height: 50 }, payload: { series: [2, 4, 8] } },
    { elementId: 'card', kind: 'card', bounds: { x: 40, y: 70, width: 30, height: 30 }, payload: { title: 'note' } },
    { elementId: 'locked', kind: 'ui', bounds: { x: 60, y: 20, width: 20, height: 20 }, locked: true },
    { elementId: 'far', kind: 'text', bounds: { x: 300, y: 300, width: 10, height: 10 } },
  ];
}

test('spatial geometry normalizes reversed boxes and round-trips transform deltas', () => {
  assert.deepEqual(normalizeRect({ x: 120, y: 90, width: -100, height: -40 }), { x: 20, y: 50, width: 100, height: 40 });
  const a = { x: 0, y: 0, width: 10, height: 10 };
  assert.equal(rectsIntersect(a, { x: 5, y: 5, width: 10, height: 10 }), true);
  assert.equal(rectsIntersect(a, { x: 10, y: 0, width: 10, height: 10 }), false);
  assert.equal(rectContainsRect(a, { x: 1, y: 1, width: 5, height: 5 }), true);
  assert.equal(rectContainsRect(a, { x: 1, y: 1, width: 10, height: 5 }), false);
  assert.deepEqual(rectUnion(a, { x: 5, y: 20, width: 10, height: 5 }), { x: 0, y: 0, width: 15, height: 25 });
  assert.equal(rectsEqual(a, { x: 0, y: 0, width: 10, height: 10 }), true);
  assert.equal(pointInRect({ x: 5, y: 5 }, a), true);
  assert.equal(pointInRect({ x: 15, y: 5 }, a), false);
  assert.throws(() => normalizeRect({ x: Number.NaN, y: 0, width: 1, height: 1 }), /finite/);

  assert.deepEqual(identityTransformDelta(), { dx: 0, dy: 0, dw: 0, dh: 0, scaleX: 1, scaleY: 1 });
  const original = { x: 10, y: 20, width: 100, height: 50 };
  const target = { x: 20, y: 10, width: 200, height: 100 };
  const delta = deriveTransformDelta(original, target);
  assert.deepEqual(delta, { dx: 10, dy: -10, dw: 100, dh: 50, scaleX: 2, scaleY: 2 });
  assert.deepEqual(applyTransformDelta(original, delta), target);

  const transform = compileTransformPatch([
    { elementId: 'title', originalBounds: original, targetBounds: target },
  ], 'se', { x: 0, y: 0, width: 300, height: 200 });
  assert.deepEqual(transform.elementIds, ['title']);
  assert.equal(transform.handle, 'se');
  assert.deepEqual(transform.items[0]?.transformDelta, delta);
  assert.deepEqual(transform.bounds, { x: 0, y: 0, width: 300, height: 200 });
});

test('box select returns every overlay element intersecting the marquee', () => {
  const objects = makeObjects();
  const selected = selectObjectsInBox(objects, { x: 50, y: 20, width: 100, height: 100 });
  assert.deepEqual(selected.map((object) => object.elementId), ['title', 'chart', 'card']);
  assert.equal(selected[0], objects[0]);
  // Dragging from bottom-right to top-left produces the same box.
  const reversed = selectObjectsInBox(objects, { x: 150, y: 120, width: -100, height: -100 });
  assert.deepEqual(reversed.map((object) => object.elementId), ['title', 'chart', 'card']);
  // Contain mode only keeps fully enclosed elements; locked is opt-in.
  const contained = selectObjectsInBox(objects, { x: -10, y: -10, width: 400, height: 200 }, { mode: 'contain' });
  assert.deepEqual(contained.map((object) => object.elementId), ['title', 'chart', 'card']);
  assert.deepEqual(selectObjectsInBox(objects, { x: 60, y: 20, width: 20, height: 20 }, { mode: 'contain' }), []);
  const withLocked = selectObjectsInBox(objects, { x: 60, y: 20, width: 20, height: 20 }, { mode: 'contain', includeLocked: true });
  assert.deepEqual(withLocked.map((object) => object.elementId), ['locked']);
  assert.deepEqual(selectObjectsInBox(objects, { x: 300, y: 300, width: 10, height: 10 }).map((object) => object.elementId), ['far']);
  assert.deepEqual(selectObjectsInBox(objects, { x: 1000, y: 1000, width: 1, height: 1 }), []);
});

test('spatial_delete carries items and only targeted regenerate payloads for its elements', () => {
  const objects = makeObjects();
  const patch = compileDeletePatch(objects, ['chart', 'title', 'chart'], { feedback: 'not satisfied with this part' });
  assert.deepEqual(patch, {
    elementIds: ['chart', 'title'],
    items: [
      { elementId: 'chart', bounds: objects[1]?.bounds, kind: 'chart' },
      { elementId: 'title', bounds: objects[0]?.bounds, kind: 'text' },
    ],
    feedback: 'not satisfied with this part',
  });

  const requests = compileTargetedRegenerateRequests(objects, ['chart', 'title', 'chart'], 'not satisfied with this part');
  assert.deepEqual(requests, [
    { elementId: 'chart', bounds: objects[1]?.bounds, feedback: 'not satisfied with this part' },
    { elementId: 'title', bounds: objects[0]?.bounds, feedback: 'not satisfied with this part' },
  ]);
  // Host contract: targeted_regenerate data is exactly { elementId, bounds, feedback }.
  assert.deepEqual(Object.keys(requests[0] ?? {}).sort(), ['bounds', 'elementId', 'feedback']);
  assert.equal(requests.some((request) => request.elementId === 'far' || request.elementId === 'card'), false);

  const bare = compileDeletePatch(objects, ['card']);
  assert.deepEqual(bare, { elementIds: ['card'], items: [{ elementId: 'card', bounds: objects[2]?.bounds, kind: 'card' }] });
  assert.equal('feedback' in bare, false);
  assert.deepEqual(compileTargetedRegenerateRequests(objects, ['card'], undefined), []);
  assert.deepEqual(compileTargetedRegenerateRequests(objects, ['card'], '   '), []);
  const single = compileTargetedRegenerateRequests(objects, ['title'], 'not satisfied with this part');
  assert.deepEqual(single, [
    { elementId: 'title', bounds: objects[0]?.bounds, feedback: 'not satisfied with this part' },
  ]);
  assert.equal(compileTargetedRegenerateRequest(objects[0]!, '   '), undefined);
  assert.deepEqual(compileTargetedRegenerateRequest(objects[0]!, '  redo this part '), {
    elementId: 'title',
    bounds: objects[0]?.bounds,
    feedback: 'redo this part',
  });
  assert.throws(() => compileDeletePatch(objects, ['missing']), /unknown spatial element/);
  assert.throws(() => compileTargetedRegenerateRequests(objects, ['missing'], 'redo'), /unknown spatial element/);
});

test('multi-point annotation queue compiles all pins into one patch on Enter', () => {
  const original = { x: 10, y: 20, width: 100, height: 50 };
  const queue = new SpatialAnnotationQueue({ elementId: 'chart-1', originalBounds: original });
  queue.setTargetBounds({ x: 20, y: 10, width: 200, height: 100 });
  const first = queue.addPin({ nx: 0.25, ny: 0.5, label: 'tighten the axis' });
  const second = queue.addPin({ nx: 0.8, ny: 0.2, label: 'highlight this peak' });
  const third = queue.addPin({ nx: 1.2, ny: -0.2, label: 'clamped to the bounds' });
  assert.deepEqual(first, { id: 'pin-1', label: 'tighten the axis', nx: 0.25, ny: 0.5 });
  assert.equal(second.id, 'pin-2');
  assert.equal(third.id, 'pin-3');
  assert.equal(queue.size, 3);
  assert.equal(queue.removePin('pin-2'), true);
  assert.equal(queue.removePin('pin-2'), false);
  assert.equal(queue.size, 2);

  const patch = queue.compileOnEnter();
  assert.equal(queue.size, 0);
  assert.equal(patch.elementId, 'chart-1');
  assert.deepEqual(patch.originalBounds, original);
  assert.deepEqual(patch.targetBounds, { x: 20, y: 10, width: 200, height: 100 });
  assert.deepEqual(patch.transformDelta, { dx: 10, dy: -10, dw: 100, dh: 50, scaleX: 2, scaleY: 2 });
  assert.equal(patch.annotations.length, 2);
  assert.deepEqual(patch.annotations[0], {
    id: 'pin-1',
    index: 0,
    label: 'tighten the axis',
    nx: 0.25,
    ny: 0.5,
    x: 50,
    y: 50,
    px: 70,
    py: 60,
  });
  assert.deepEqual(patch.annotations[1], {
    id: 'pin-3',
    index: 1,
    label: 'clamped to the bounds',
    nx: 1,
    ny: 0,
    x: 200,
    y: 0,
    px: 220,
    py: 10,
  });
  assert.equal(queue.compile().annotations.length, 0);

  const again = queue.addPin({ id: 'note', nx: 0.5, ny: 1 });
  assert.deepEqual(again, { id: 'note', nx: 0.5, ny: 1 });
  assert.equal(queue.compile().annotations.length, 1);
  assert.equal(queue.compile().annotations[0]?.label, '');
  assert.throws(() => queue.addPin({ id: 'note', nx: 0, ny: 0 }), /duplicate/);
});

test('compileSpatialPatch compiles the structured Enter patch from bounds or delta', () => {
  const fromDelta = compileSpatialPatch({
    elementId: 'e1',
    originalBounds: { x: 5, y: 5, width: 10, height: 10 },
    transformDelta: { dx: 5, dy: -5, dw: 0, dh: 10, scaleX: 1, scaleY: 2 },
    annotations: [
      { nx: 0.5, ny: 0.5 },
      { id: 'note', nx: 0.8, ny: 0.2, label: 'hi' },
    ],
  });
  assert.deepEqual(fromDelta.originalBounds, { x: 5, y: 5, width: 10, height: 10 });
  assert.deepEqual(fromDelta.targetBounds, { x: 10, y: 0, width: 10, height: 20 });
  assert.deepEqual(fromDelta.transformDelta, { dx: 5, dy: -5, dw: 0, dh: 10, scaleX: 1, scaleY: 2 });
  assert.deepEqual(fromDelta.annotations[0], {
    id: 'pin-1', index: 0, label: '', nx: 0.5, ny: 0.5, x: 5, y: 10, px: 15, py: 10,
  });
  assert.deepEqual(fromDelta.annotations[1], {
    id: 'note', index: 1, label: 'hi', nx: 0.8, ny: 0.2, x: 8, y: 4, px: 18, py: 4,
  });

  // Final geometry wins for translate/scale; the derived delta always matches.
  const targetAuthoritative = compileSpatialPatch({
    elementId: 'e2',
    originalBounds: { x: 0, y: 0, width: 10, height: 10 },
    targetBounds: { x: 30, y: 40, width: 20, height: 20 },
    transformDelta: { dx: 999, dy: 999, dw: 999, dh: 999, scaleX: 9, scaleY: 9 },
  });
  assert.deepEqual(targetAuthoritative.transformDelta, { dx: 30, dy: 40, dw: 10, dh: 10, scaleX: 2, scaleY: 2 });
  assert.deepEqual(targetAuthoritative.annotations, []);

  const identity = compileSpatialPatch({ elementId: 'e3', originalBounds: { x: 1, y: 2, width: 3, height: 4 } });
  assert.deepEqual(identity.transformDelta, { dx: 0, dy: 0, dw: 0, dh: 0, scaleX: 1, scaleY: 1 });
  assert.deepEqual(identity.targetBounds, identity.originalBounds);
  assert.deepEqual(identity.annotations, []);
  assert.throws(() => compileSpatialPatch({ elementId: '', originalBounds: { x: 0, y: 0, width: 1, height: 1 } }), /elementId/);
  assert.throws(() => compileSpatialPatch({
    elementId: 'e4',
    originalBounds: { x: 0, y: 0, width: 1, height: 1 },
    annotations: [{ nx: Number.NaN, ny: 0 }],
  }), /finite/);
  assert.throws(() => compileSpatialPatch({
    elementId: 'e5',
    originalBounds: { x: 0, y: 0, width: 1, height: 1 },
    annotations: [
      { id: 'same', nx: 0, ny: 0 },
      { id: 'same', nx: 1, ny: 1 },
    ],
  }), /duplicate/);
});

test('CoW snapshot store shares untouched objects through apply, undo, redo and rollback', () => {
  const objects = makeObjects();
  const store = new SpatialSnapshotStore(objects);
  const v0 = store.snapshot;
  assert.equal(v0.version, 0);
  assert.deepEqual(store.historyVersions, [0]);
  const chart = store.getObject('chart')!;
  const patch = compileSpatialPatch({
    elementId: 'chart',
    originalBounds: chart.bounds,
    targetBounds: { x: 130, y: 0, width: 200, height: 100 },
    annotations: [
      { nx: 0.5, ny: 0.5, label: 'mount this peak' },
      { nx: 0.2, ny: 0.8, label: 'shorten this label' },
    ],
  });
  const v1 = store.applyPatch(patch);
  assert.equal(v1.version, 1);
  assert.equal(v1.parentVersion, 0);
  assert.equal(store.objects[0], v0.objects[0]);
  assert.equal(store.objects[2], v0.objects[2]);
  assert.equal(store.objects[4], v0.objects[4]);
  assert.notEqual(store.objects[1], v0.objects[1]);
  assert.deepEqual(store.objects[1]?.bounds, patch.targetBounds);
  assert.equal(store.objects[1]?.annotations?.length, 2);
  assert.deepEqual(store.objects[1]?.annotations?.map((annotation) => annotation.id), ['pin-1', 'pin-2']);
  assert.deepEqual(v0.objects[1]?.bounds, chart.bounds);
  assert.equal(v0.objects[1]?.annotations, undefined);
  assert.equal(v0.objects.length, 5);

  const deletePatch = compileDeletePatch(store.objects, ['title', 'chart'], { feedback: 'not satisfied with this part' });
  const v2 = store.apply(deletePatch);
  assert.equal(v2.version, 2);
  assert.deepEqual(store.objects.map((object) => object.elementId), ['card', 'locked', 'far']);
  assert.equal(store.objects[0], v1.objects[2]);
  assert.equal(store.objects[2], v1.objects[4]);
  assert.equal(store.canUndo, true);
  assert.equal(store.canRedo, false);

  assert.equal(store.undo(), v1);
  assert.equal(store.objects[1], v1.objects[1]);
  assert.equal(store.canRedo, true);
  assert.equal(store.undo(), v0);
  assert.equal(store.undo(), undefined);
  assert.equal(store.canUndo, false);
  assert.equal(store.redo(), v1);
  assert.equal(store.redo(), v2);
  assert.equal(store.redo(), undefined);
  assert.equal(store.version, 2);

  assert.equal(store.rollbackTo(1), true);
  assert.equal(store.version, 1);
  assert.equal(store.snapshot, v1);
  assert.equal(store.canRedo, true);
  assert.equal(store.redo(), v2);
  assert.equal(store.rollbackTo(0), true);
  const title = store.getObject('title')!;
  const branchPatch = compileSpatialPatch({
    elementId: 'title',
    originalBounds: title.bounds,
    targetBounds: { x: 2, y: 3, width: 100, height: 50 },
  });
  const v1b = store.applyPatch(branchPatch);
  // Lossless DAG: the fork gets a fresh monotonic version while v1/v2 survive.
  assert.equal(v1b.version, 3);
  assert.equal(v1b.parentVersion, 0);
  assert.equal(store.canRedo, false);
  assert.deepEqual(store.historyVersions, [0, 1, 2, 3]);
  assert.equal(store.snapshotAt(1), v1);
  assert.equal(store.snapshotAt(2), v2);
  assert.equal(store.snapshotAt(3), v1b);
  assert.equal(store.branches.some((branch) => branch.headVersion === 2 && branch.auto), true);
  assert.equal(store.rollbackTo(99), false);
  // The store never mutated its input list or element references.
  assert.equal(objects[1], chart);
  assert.equal(objects.length, 5);
});

test('snapshot store rejects stale/unknown patches and validates committed snapshots', () => {
  const store = new SpatialSnapshotStore(makeObjects());
  const title = store.getObject('title')!;
  const patch = compileSpatialPatch({
    elementId: 'title',
    originalBounds: title.bounds,
    targetBounds: { x: 5, y: 5, width: 50, height: 20 },
  });
  store.applyPatch(patch);
  const stale = compileSpatialPatch({
    elementId: 'title',
    originalBounds: title.bounds,
    targetBounds: { x: 1, y: 1, width: 5, height: 5 },
  });
  assert.throws(() => store.applyPatch(stale), /stale spatial patch/);
  assert.equal(store.version, 1);
  assert.deepEqual(store.historyVersions, [0, 1]);

  const unknown = compileSpatialPatch({
    elementId: 'ghost',
    originalBounds: { x: 0, y: 0, width: 1, height: 1 },
    targetBounds: { x: 0, y: 0, width: 2, height: 2 },
  });
  assert.throws(() => store.applyPatch(unknown), /unknown spatial element/);
  assert.throws(() => new SpatialSnapshotStore([
    { elementId: 'same', kind: 'x', bounds: { x: 0, y: 0, width: 1, height: 1 } },
    { elementId: 'same', kind: 'y', bounds: { x: 0, y: 0, width: 1, height: 1 } },
  ]), /duplicate overlay elementId/);

  const before = store.snapshot;
  const committed = store.commit(before.objects);
  assert.equal(committed.version, 2);
  assert.equal(committed.objects[0], before.objects[0]);
  assert.notEqual(committed.objects, before.objects);
});
