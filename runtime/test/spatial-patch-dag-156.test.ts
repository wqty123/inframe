import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SpatialSnapshotStore,
  compileSpatialPatch,
  deriveHostRectAffine,
  mapPointThroughHostRect,
  rebaseAnnotationsToBounds,
  rebaseHostWindowAnnotations,
} from '../src/spatial-patch.js';
import type { OverlayObjectSnapshot, SpatialAnnotation } from '../src/spatial-patch.js';
import type { Rect } from '../src/types.js';

function rect(x: number, y: number, width: number, height: number): Rect {
  return { x, y, width, height };
}

function makeObjects(): OverlayObjectSnapshot[] {
  return [
    { elementId: 'title', kind: 'text', bounds: rect(10, 20, 100, 40) },
    { elementId: 'chart', kind: 'diagram', bounds: rect(200, 100, 120, 80) },
    { elementId: 'card', kind: 'card', bounds: rect(400, 300, 60, 60) },
  ];
}

function movePatch(store: SpatialSnapshotStore, elementId: string, target: Rect) {
  const object = store.getObject(elementId);
  assert.ok(object);
  return compileSpatialPatch({ elementId, originalBounds: object.bounds, targetBounds: target });
}

test('SpatialSnapshotStore preserves parallel branches forked from the same version', () => {
  const store = new SpatialSnapshotStore(makeObjects());
  const v1 = store.applyPatch(movePatch(store, 'title', rect(30, 20, 100, 40)));
  assert.equal(v1.version, 1);

  const branchA = store.createBranch('branchA');
  assert.equal(branchA.headVersion, 1);
  assert.equal(store.currentBranch?.name, 'branchA');
  const a2 = store.applyPatch(movePatch(store, 'chart', rect(210, 110, 120, 80)));
  assert.equal(a2.version, 2);
  assert.equal(store.currentBranch?.headVersion, 2);

  assert.equal(store.switchBranch('main'), true);
  assert.equal(store.version, 1);
  assert.deepEqual(store.getObject('chart')?.bounds, rect(200, 100, 120, 80));

  const branchB = store.createBranch('branchB');
  assert.equal(branchB.baseVersion, 1);
  const b2 = store.applyPatch(movePatch(store, 'card', rect(420, 320, 60, 60)));
  assert.equal(b2.version, 3);
  assert.equal(store.currentBranch?.name, 'branchB');

  // Both branches fork from v1 and stay independently reachable.
  assert.equal(store.switchBranch('branchA'), true);
  assert.equal(store.version, 2);
  assert.deepEqual(store.getObject('chart')?.bounds, rect(210, 110, 120, 80));
  assert.deepEqual(store.getObject('card')?.bounds, rect(400, 300, 60, 60));
  assert.equal(store.switchBranch('branchB'), true);
  assert.equal(store.version, 3);
  assert.deepEqual(store.getObject('chart')?.bounds, rect(200, 100, 120, 80));
  assert.deepEqual(store.getObject('card')?.bounds, rect(420, 320, 60, 60));
  assert.equal(store.snapshotAt(1), v1);
  assert.equal(store.switchBranch('nope'), false);
  assert.equal(store.switchBranch(99), false);
  assert.equal(store.switchBranch('main'), true);
  assert.equal(store.version, 1);

  // diffBranches matches object ids and reports only diverged objects.
  const diff = store.diffBranches('branchA', 'branchB');
  assert.equal(diff.fromVersion, 2);
  assert.equal(diff.toVersion, 3);
  assert.deepEqual(diff.added, []);
  assert.deepEqual(diff.removed, []);
  assert.deepEqual(diff.changed.map((entry) => entry.elementId).sort(), ['card', 'chart']);
  assert.deepEqual(diff.changed.find((entry) => entry.elementId === 'chart')?.fields, ['bounds']);
  assert.equal(diff.identical, false);
  assert.equal(store.diffBranches('branchA', 'branchA').identical, true);
  assert.deepEqual(store.diffBranches('branchA', 1).changed.map((entry) => entry.elementId), ['chart']);
  assert.throws(() => store.diffBranches('missing', 'main'), /unknown spatial branch/);
});

test('rollbackTo then commit auto-branches the abandoned head without losing it', () => {
  const store = new SpatialSnapshotStore(makeObjects(), 8);
  const v1 = store.applyPatch(movePatch(store, 'title', rect(30, 20, 100, 40)));
  const v2 = store.applyPatch(movePatch(store, 'chart', rect(210, 110, 120, 80)));
  assert.deepEqual(store.historyVersions, [0, 1, 2]);

  assert.equal(store.rollbackTo(1), true);
  const fork = store.applyPatch(movePatch(store, 'card', rect(420, 320, 60, 60)));
  assert.equal(fork.parentVersion, 1);
  assert.equal(fork.version, 3);
  assert.equal(store.canRedo, false);
  assert.deepEqual(store.historyVersions, [0, 1, 2, 3]);
  assert.equal(store.snapshotAt(1), v1);
  assert.equal(store.snapshotAt(2), v2);

  const auto = store.branches.find((branch) => branch.auto);
  assert.ok(auto);
  assert.equal(auto.headVersion, 2);
  assert.equal(auto.baseVersion, 1);
  assert.equal(store.switchBranch(auto.id), true);
  assert.equal(store.version, 2);
  assert.deepEqual(store.getObject('chart')?.bounds, rect(210, 110, 120, 80));
  assert.deepEqual(store.getObject('card')?.bounds, rect(400, 300, 60, 60));
  assert.equal(store.switchBranch('main'), true);
  assert.equal(store.version, 3);
  assert.deepEqual(store.getObject('chart')?.bounds, rect(200, 100, 120, 80));
  assert.deepEqual(store.getObject('card')?.bounds, rect(420, 320, 60, 60));
});

test('bounded GC keeps the mainline window plus active branch windows and roots', () => {
  const store = new SpatialSnapshotStore(
    [{ elementId: 'a', kind: 'text', bounds: rect(0, 0, 10, 10) }],
    { maxSnapshots: 3, checkpointInterval: 2 },
  );
  store.applyPatch(movePatch(store, 'a', rect(1, 0, 10, 10)));
  store.applyPatch(movePatch(store, 'a', rect(2, 0, 10, 10)));
  assert.deepEqual(store.historyVersions, [0, 1, 2]);
  assert.equal(store.rollbackTo(0), true);
  const fork = store.applyPatch(movePatch(store, 'a', rect(3, 0, 10, 10)));
  assert.equal(fork.version, 3);

  const auto = store.branches.find((branch) => branch.auto);
  assert.ok(auto);
  assert.equal(auto.headVersion, 2);
  assert.deepEqual(store.historyVersions, [0, 1, 2, 3]);
  // The active branch keeps its nodes even though maxSnapshots is 3.
  assert.ok(store.historyVersions.length > store.maxSnapshots);

  store.applyPatch(movePatch(store, 'a', rect(4, 0, 10, 10)));
  store.applyPatch(movePatch(store, 'a', rect(5, 0, 10, 10)));
  const v6 = store.applyPatch(movePatch(store, 'a', rect(6, 0, 10, 10)));
  assert.equal(v6.version, 6);
  // Mainline window keeps [6,5,4]; the branch window keeps [2,1,0]; v3 is evicted.
  assert.deepEqual(store.historyVersions, [0, 1, 2, 4, 5, 6]);
  assert.equal(store.snapshotAt(3), undefined);
  assert.equal(store.hasVersion(3), false);

  // v4's delta parent (v3) was collected: it was promoted, data intact.
  assert.deepEqual(store.snapshotAt(4)?.objects[0]?.bounds, rect(4, 0, 10, 10));
  assert.equal(store.snapshotAt(4)?.parentVersion, 3);
  assert.equal(store.undo()?.version, 5);
  assert.equal(store.undo()?.version, 4);
  assert.equal(store.canUndo, false);
  assert.equal(store.undo(), undefined);

  // The auto branch is still switchable with its full retained window.
  assert.equal(store.switchBranch(auto.id), true);
  assert.equal(store.version, 2);
  assert.deepEqual(store.getObject('a')?.bounds, rect(2, 0, 10, 10));
  assert.equal(store.undo()?.version, 1);
  assert.equal(store.undo()?.version, 0);
  assert.equal(store.canUndo, false);
  assert.ok(store.historyVersions.length <= store.maxSnapshots * 2);

  assert.equal(store.gc(), 0);
  assert.deepEqual(store.historyVersions, [0, 1, 2, 4, 5, 6]);
});

test('delta/checkpoint compression materializes every snapshot losslessly', () => {
  const store = new SpatialSnapshotStore(makeObjects(), { maxSnapshots: 64, checkpointInterval: 4 });
  const expected: Array<{ version: number; objects: unknown }> = [
    { version: store.version, objects: structuredClone(store.objects) },
  ];
  for (let index = 1; index <= 20; index += 1) {
    const elementId = ['title', 'chart', 'card'][index % 3]!;
    const object = store.getObject(elementId);
    assert.ok(object);
    const snapshot = store.applyPatch(movePatch(store, elementId, rect(object.bounds.x + 1, object.bounds.y, object.bounds.width, object.bounds.height)));
    expected.push({ version: snapshot.version, objects: structuredClone(snapshot.objects) });
  }
  const stats = store.compressionStats;
  assert.equal(stats.nodes, 21);
  assert.equal(stats.checkpoints, 6);
  assert.equal(stats.deltas, 15);
  assert.equal(stats.checkpoints + stats.deltas, stats.nodes);
  for (const entry of expected) {
    assert.deepEqual(store.snapshotAt(entry.version)?.objects, entry.objects);
  }
  // Materialization is cached, and delta replay preserves untouched refs.
  assert.equal(store.objects, store.snapshot.objects);
  assert.equal(store.snapshotAt(1)?.objects[0], store.snapshotAt(2)?.objects[0]);
  assert.throws(() => new SpatialSnapshotStore([], { checkpointInterval: 0 }), /checkpointInterval/);
  assert.throws(() => new SpatialSnapshotStore([], { checkpointInterval: 1.5 }), /checkpointInterval/);
});

function annotatedObjects(): OverlayObjectSnapshot[] {
  const store = new SpatialSnapshotStore(makeObjects());
  const chart = store.getObject('chart');
  const title = store.getObject('title');
  assert.ok(chart && title);
  store.applyPatch(compileSpatialPatch({
    elementId: 'chart',
    originalBounds: chart.bounds,
    targetBounds: chart.bounds,
    annotations: [
      { nx: 0.25, ny: 0.5, label: 'left' },
      { nx: 0.75, ny: 0.25, label: 'right' },
    ],
  }));
  store.applyPatch(compileSpatialPatch({
    elementId: 'title',
    originalBounds: title.bounds,
    targetBounds: title.bounds,
    annotations: [{ nx: 0.5, ny: 0.5 }],
  }));
  return [...store.objects];
}

test('host-window move/resize rebases annotations via normalized anchors with affine precision', () => {
  const objects = annotatedObjects();
  const titleBefore = objects[0]!;
  const chartBefore = objects[1]!;
  const from = rect(100, 50, 800, 600);
  const to = rect(250, 125, 1200, 900); // scale 1.5 with offset (+100, +50)
  const affine = deriveHostRectAffine(from, to);
  assert.equal(affine.scaleX, 1.5);
  assert.equal(affine.scaleY, 1.5);
  assert.equal(affine.offsetX, 100);
  assert.equal(affine.offsetY, 50);
  assert.deepEqual(mapPointThroughHostRect({ x: 300, y: 200 }, from, to), { x: 550, y: 350 });

  const rebased = rebaseHostWindowAnnotations(objects, { from, to, elementIds: ['chart'] });
  assert.equal(rebased[0], objects[0]); // title is not hosted -> exact identity kept
  assert.equal(rebased[2], objects[2]); // no annotations -> exact identity kept
  const chartAfter = rebased[1]!;
  assert.deepEqual(chartAfter.bounds, rect(400, 200, 180, 120));
  assert.equal(chartAfter.annotations?.length, 2);
  for (let index = 0; index < 2; index += 1) {
    const before: SpatialAnnotation = chartBefore.annotations![index]!;
    const after: SpatialAnnotation = chartAfter.annotations![index]!;
    assert.equal(after.id, before.id);
    assert.equal(after.label, before.label);
    assert.equal(after.nx, before.nx);
    assert.equal(after.ny, before.ny);
    assert.equal(after.x, before.nx * 180);
    assert.equal(after.y, before.ny * 120);
    assert.equal(after.px, 400 + after.x);
    assert.equal(after.py, 200 + after.y);
    const mapped = mapPointThroughHostRect({ x: before.px, y: before.py }, from, to);
    assert.ok(Math.abs(after.px - mapped.x) < 1e-9);
    assert.ok(Math.abs(after.py - mapped.y) < 1e-9);
  }

  // Round-trip: normalized anchors keep repeated move/resize drift-free.
  const back = rebaseHostWindowAnnotations(rebased, { from: to, to: from, elementIds: ['chart'] });
  for (let index = 0; index < 2; index += 1) {
    const before: SpatialAnnotation = chartBefore.annotations![index]!;
    const after: SpatialAnnotation = back[1]!.annotations![index]!;
    assert.ok(Math.abs(after.x - before.x) < 1e-9);
    assert.ok(Math.abs(after.y - before.y) < 1e-9);
    assert.ok(Math.abs(after.px - before.px) < 1e-9);
    assert.ok(Math.abs(after.py - before.py) < 1e-9);
  }
  assert.ok(Math.abs(back[1]!.bounds.x - chartBefore.bounds.x) < 1e-9);
  assert.ok(Math.abs(back[1]!.bounds.width - chartBefore.bounds.width) < 1e-9);

  // Without an element id filter every annotated object is rebased.
  const all = rebaseHostWindowAnnotations(objects, { from, to });
  assert.notEqual(all[0], objects[0]);
  assert.equal(all[2], objects[2]);
  const mappedTitle = mapPointThroughHostRect(
    { x: titleBefore.annotations![0]!.px, y: titleBefore.annotations![0]!.py },
    from,
    to,
  );
  assert.ok(Math.abs(all[0]!.annotations![0]!.px - mappedTitle.x) < 1e-9);
  assert.ok(Math.abs(all[0]!.annotations![0]!.py - mappedTitle.y) < 1e-9);
  assert.equal(rebaseHostWindowAnnotations(objects, { from, to, elementIds: [] })[0], objects[0]);

  // Explicit bounds rebase uses the same normalized anchor rule.
  const manual = rebaseAnnotationsToBounds(chartBefore, rect(410, 210, 180, 120));
  assert.equal(manual.annotations![0]!.nx, chartBefore.annotations![0]!.nx);
  assert.equal(manual.annotations![0]!.px, 410 + 0.25 * 180);
  assert.equal(manual.annotations![0]!.py, 210 + 0.5 * 120);
});
