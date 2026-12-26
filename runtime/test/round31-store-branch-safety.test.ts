import assert from 'node:assert/strict';
import test from 'node:test';
import { InframeRuntime } from '../src/bridge.js';
import { SpatialSnapshotStore, compileSpatialPatch } from '../src/spatial-patch.js';
import { TransformInterlayerSession } from '../src/transform-interlayer.js';
import type { SpatialSnapshot } from '../src/spatial-patch.js';
import type { Rect } from '../src/types.js';

function rect(x: number, y: number, width: number, height: number): Rect {
  return { x, y, width, height };
}

const TITLE = rect(10, 20, 100, 40);
const CHART = rect(200, 100, 120, 80);

async function makeRuntime(): Promise<InframeRuntime> {
  const runtime = new InframeRuntime();
  await runtime.start();
  runtime.paint({ op: 'upsert', id: 'title', rect: TITLE, kind: 'text', content: 'Title' });
  runtime.paint({ op: 'upsert', id: 'chart', rect: CHART, kind: 'diagram', content: '<svg/>' });
  return runtime;
}

function branchSnapshot(store: SpatialSnapshotStore, branchId: string): SpatialSnapshot {
  const snapshot = store.snapshotAtBranch(branchId);
  assert.ok(snapshot, 'branch snapshot exists: ' + branchId);
  return snapshot;
}

function branchHead(store: SpatialSnapshotStore, branchId: string): number {
  const branch = store.branches.find((candidate) => candidate.id === branchId);
  assert.ok(branch, 'branch exists: ' + branchId);
  return branch.headVersion;
}

test('shared store: mainline sync does not cross-write an active transform branch and survives releaseBranch', async () => {
  const runtime = await makeRuntime();
  const store = runtime.spatialSnapshots;
  // A host-owned opaque payload already exists on the mainline object.
  const hostPayload = { owner: 'host', token: 'keep-me' };
  store.commit(store.objects.map((object) => object.elementId === 'title' ? { ...object, payload: hostPayload } : object));
  const title = store.getObject('title');
  assert.ok(title);

  const session = new TransformInterlayerSession({
    target: { elementId: 'title', sourceHwnd: 77, bounds: title.bounds },
    store,
  });
  assert.equal(store.currentBranch?.id, session.branchId, 'creating a session activates its branch');
  session.enter();
  const transformHead = store.version;
  assert.equal(session.snapshotPayload?.phase, 'skeleton');
  assert.notEqual(store.getObject('title')?.payload, hostPayload);
  const mainBefore = branchSnapshot(store, 'main');
  assert.deepEqual(mainBefore.objects.find((object) => object.elementId === 'title')?.payload, hostPayload);

  // Mainline host event: sync + patch must land on main, not on transform:*.
  const chartTarget = rect(260, 140, 240, 160);
  runtime.ingestUiEvents([{
    cardId: 'chart',
    action: 'spatial_patch',
    data: compileSpatialPatch({ elementId: 'chart', originalBounds: CHART, targetBounds: chartTarget }),
    tsMs: Date.now(),
  }]);
  const mainAfterSync = branchSnapshot(store, 'main');
  assert.ok(mainAfterSync.version > mainBefore.version, 'mainline advanced');
  assert.deepEqual(mainAfterSync.objects.find((object) => object.elementId === 'chart')?.bounds, chartTarget);
  assert.deepEqual(mainAfterSync.objects.find((object) => object.elementId === 'title')?.payload, hostPayload);
  assert.equal(store.currentBranch?.id, session.branchId, 'active transform branch preserved');
  assert.equal(store.version, transformHead, 'active checkout preserved');
  assert.equal(branchHead(store, session.branchId), transformHead, 'transform branch head untouched');
  assert.equal(session.snapshotPayload?.phase, 'skeleton', 'transform payload intact');
  assert.deepEqual(store.getObject('chart')?.bounds, CHART, 'transform branch did not receive the mainline patch');

  // A later ordinary host event rebuilds the changed title geometry: the
  // previous opaque payload must survive the overlayObjectSnapshot rebuild.
  const titleTarget = rect(15, 25, 110, 45);
  runtime.paint({ op: 'upsert', id: 'title', rect: titleTarget, kind: 'text', content: 'Title' });
  const chartNext = rect(270, 150, 240, 160);
  runtime.ingestUiEvents([{
    cardId: 'chart',
    action: 'spatial_patch',
    data: compileSpatialPatch({ elementId: 'chart', originalBounds: chartTarget, targetBounds: chartNext }),
    tsMs: Date.now(),
  }]);
  const mainAfterRebuild = branchSnapshot(store, 'main');
  const rebuiltTitle = mainAfterRebuild.objects.find((object) => object.elementId === 'title');
  assert.deepEqual(rebuiltTitle?.bounds, titleTarget);
  assert.deepEqual(rebuiltTitle?.payload, hostPayload, 'mainline payload preserved across geometry rebuild');
  assert.deepEqual(mainAfterRebuild.objects.find((object) => object.elementId === 'chart')?.bounds, chartNext);
  assert.equal(store.currentBranch?.id, session.branchId);
  assert.equal(store.version, transformHead);
  assert.equal(session.snapshotPayload?.phase, 'skeleton');

  // Releasing the transform branch falls back to main with its commits intact.
  assert.equal(session.dispose(), true);
  assert.equal(store.currentBranch?.id, 'main');
  const mainFinal = branchSnapshot(store, 'main');
  assert.equal(store.version, mainFinal.version);
  assert.deepEqual(store.getObject('chart')?.bounds, chartNext);
  assert.deepEqual(store.getObject('title')?.bounds, titleTarget);
  assert.deepEqual(store.getObject('title')?.payload, hostPayload, 'mainline payload survives releaseBranch');
  assert.equal(store.branches.some((branch) => branch.id === session.branchId), false);
});

test('transform commitState reads and commits its own branch while the shared checkout is main', () => {
  const store = new SpatialSnapshotStore([
    { elementId: 'title', kind: 'text', bounds: TITLE },
    { elementId: 'chart', kind: 'diagram', bounds: CHART },
  ]);
  const session = new TransformInterlayerSession({
    target: { elementId: 'title', sourceHwnd: 9, bounds: TITLE },
    store,
  });
  session.enter();
  session.pushChunk('hello');
  const transformHeadBefore = branchHead(store, session.branchId);
  assert.equal(store.switchBranch('main'), true);
  const mainSnapshotBefore = store.snapshot;

  session.adjustComplexity(0.5);

  assert.equal(store.currentBranch?.id, 'main', 'checkout stays on main');
  assert.equal(store.version, mainSnapshotBefore.version, 'main checkout pointer untouched');
  assert.equal(store.snapshot, mainSnapshotBefore, 'mainline snapshot untouched');
  assert.equal(branchHead(store, session.branchId) > transformHeadBefore, true, 'transform branch advanced');
  const transformTitle = branchSnapshot(store, session.branchId).objects.find((object) => object.elementId === 'title');
  const payload = transformTitle?.payload as { content?: string; complexity?: number } | undefined;
  assert.equal(payload?.content, 'hello');
  assert.equal(payload?.complexity, 0.5);
  const mainTitle = store.snapshot.objects.find((object) => object.elementId === 'title');
  assert.equal(mainTitle?.payload, undefined, 'mainline object has no transform payload');

  assert.equal(store.switchBranch(session.branchId), true);
  assert.equal(session.snapshotPayload?.complexity, 0.5);
  session.dispose();
});

test('ordinary host event sync preserves a previous payload when it rebuilds object geometry', async () => {
  const runtime = await makeRuntime();
  const store = runtime.spatialSnapshots;
  const payload = { kind: 'custom-payload', marker: 31 };
  store.commit(store.objects.map((object) => object.elementId === 'title' ? { ...object, payload } : object));
  const moved = rect(25, 35, 110, 45);
  // Geometry-only overlay change (no payload override), then an ordinary spatial event.
  runtime.paint({ op: 'upsert', id: 'title', rect: moved, kind: 'text', content: 'Title' });
  const chartTarget = rect(220, 120, 120, 80);
  runtime.ingestUiEvents([{
    cardId: 'chart',
    action: 'spatial_transform',
    data: {
      elementIds: ['chart'],
      items: [{ elementId: 'chart', originalBounds: CHART, targetBounds: chartTarget }],
      handle: 'se',
      bounds: chartTarget,
    },
    tsMs: Date.now(),
  }]);
  const title = store.getObject('title');
  assert.deepEqual(title?.bounds, moved);
  assert.deepEqual(title?.payload, payload, 'payload survives a geometry rebuild during sync');
  assert.deepEqual(store.getObject('chart')?.bounds, chartTarget);
});
