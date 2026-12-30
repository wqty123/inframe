import assert from 'node:assert/strict';
import test from 'node:test';
import { InframeRuntime } from '../src/bridge.js';
import type { PaintUpsertOp, SceneCandidate } from '../src/types.js';

/** Deterministic per-hwnd scene: one root container + two children. */
function windowCandidates(hwnd: number, offset: number): SceneCandidate[] {
  const prefix = 'w' + hwnd + ':';
  return [
    { id: prefix + 'root', kind: 'uia.Window', label: 'Window ' + hwnd, box: { x: offset, y: offset, width: 800, height: 600 } },
    { id: prefix + 'button', kind: 'uia.Button', label: 'Button ' + hwnd, box: { x: offset + 40, y: offset + 40, width: 120, height: 32 } },
    { id: prefix + 'label', kind: 'uia.Text', label: 'Label ' + hwnd, text: 'Label ' + hwnd, box: { x: offset + 200, y: offset + 40, width: 240, height: 32 } },
  ];
}

/** An overlay anchored to one row of one window (generic, no app-specific logic). */
function anchoredCard(id: string, hwnd: number, hostKey?: string): PaintUpsertOp {
  return {
    op: 'upsert',
    id,
    rect: { x: 20, y: 20, width: 200, height: 60 },
    kind: 'callout',
    content: id,
    anchor: {
      hwnd,
      rect: { x: 10, y: 10, width: 200, height: 60 },
      coordinateSpace: 'clientPixels',
      ...(hostKey !== undefined ? { hostKey } : {}),
    },
  };
}

interface GraphInternals {
  readonly hwndBuckets: Map<number, { readonly ids: Set<string>; ordered: unknown[]; tree: unknown }>;
  readonly dirtyHwnds: Set<number>;
  readonly lastRelationPairChecks: number;
}

interface RuntimeInternals {
  readonly spatialHwndByHostKey: Map<string, number>;
  readonly spatialHostByPaintId: Map<string, { hostKey: string; hwnd?: number }>;
  readonly activeSpatialBranches: Map<string, string>;
  readonly spatialSnapshotValue: unknown | null;
}

function graphInternals(rt: InframeRuntime): GraphInternals {
  return rt.spatialObjects as unknown as GraphInternals;
}

function runtimeInternals(rt: InframeRuntime): RuntimeInternals {
  return rt as unknown as RuntimeInternals;
}

function statsTuple(rt: InframeRuntime): Array<[number, number, boolean]> {
  return rt.spatialObjects.hwndIndexStats().map((stat) => [stat.hwnd, stat.objects, stat.indexed]);
}

test('window_closed evicts only the closed hwnd rbush bucket and keeps the live hwnd by reference', async () => {
  const rt = new InframeRuntime();
  await rt.start();
  try {
    rt.ingestSceneCandidates(windowCandidates(101, 0), 101);
    rt.ingestSceneCandidates(windowCandidates(202, 20), 202);
    const now = Date.now();
    rt.paint(anchoredCard('a-card', 101, 'doc:a'), now);
    rt.paint(anchoredCard('b-card', 202, 'doc:b'), now);

    // Both windows coexist as independent buckets (candidates + anchored overlay).
    assert.deepEqual(statsTuple(rt), [[101, 4, true], [202, 4, true]]);
    const before = rt.spatialObjects.listActive(now);
    const bBefore = new Map(before.filter((object) => object.hwnd === 202).map((object) => [object.objectId, object]));
    const graph = graphInternals(rt);
    const bTree = graph.hwndBuckets.get(202)!.tree;
    const bOrdered = graph.hwndBuckets.get(202)!.ordered;
    const bIds = graph.hwndBuckets.get(202)!.ids;
    const checksBefore = graph.lastRelationPairChecks;
    assert.equal(graph.dirtyHwnds.size, 0);

    // Only reason === 'window_closed' is a teardown signal.
    rt.ingestExternalWindowActivity([{ hwnd: 101, reason: 'pointer_entered', tsMs: now }]);
    assert.deepEqual(statsTuple(rt), [[101, 4, true], [202, 4, true]]);
    assert.ok(rt.overlay.get('a-card'));

    rt.ingestExternalWindowActivity([{ hwnd: 101, reason: 'window_closed', tsMs: now }]);

    // A's bucket is immediately gone; B's bucket is byte-identical and its
    // cached R-tree / relation objects were not rebuilt (reference identity).
    assert.deepEqual(statsTuple(rt), [[202, 4, true]]);
    assert.equal(graph.hwndBuckets.has(101), false);
    assert.equal(graph.hwndBuckets.get(202)!.tree, bTree);
    assert.equal(graph.hwndBuckets.get(202)!.ordered, bOrdered);
    assert.equal(graph.hwndBuckets.get(202)!.ids, bIds);
    assert.equal(graph.dirtyHwnds.size, 0);
    assert.equal(graph.lastRelationPairChecks, checksBefore);
    const after = rt.spatialObjects.listActive(now);
    assert.equal(after.length, 4);
    assert.equal(after.some((object) => object.hwnd === 101), false);
    for (const object of after) {
      assert.equal(object.hwnd, 202);
      assert.equal(object.relations, bBefore.get(object.objectId)!.relations, 'live-hwnd relations rebuilt: ' + object.objectId);
    }
    assert.equal(rt.spatialObjects.hitTest({ x: 50, y: 50 }, 101, now).length, 0);
    assert.ok(rt.spatialObjects.hitTest({ x: 50, y: 50 }, 202, now).length > 0);

    // Only the closed hwnd's overlay and host bookkeeping were dropped.
    assert.equal(rt.overlay.get('a-card'), undefined);
    assert.ok(rt.overlay.get('b-card'));
    assert.equal(rt.spatialLayerFS.status('doc:a', 'main')?.entries.some((entry) => entry.entryId === 'a-card'), false);
    assert.equal(rt.spatialLayerFS.status('doc:b', 'main')?.entries.some((entry) => entry.entryId === 'b-card'), true);
    const internals = runtimeInternals(rt);
    assert.equal(internals.spatialHwndByHostKey.has('doc:a'), false);
    assert.equal(internals.spatialHwndByHostKey.get('doc:b'), 202);
    assert.equal(internals.spatialHostByPaintId.has('a-card'), false);
    assert.equal(internals.spatialHostByPaintId.get('b-card')?.hwnd, 202);

    // Duplicate closes and invalid hwnds are idempotent no-ops.
    rt.ingestExternalWindowActivity([{ hwnd: 101, reason: 'window_closed', tsMs: now }]);
    rt.ingestExternalWindowActivity([{ hwnd: 0, reason: 'window_closed', tsMs: now }]);
    assert.deepEqual(statsTuple(rt), [[202, 4, true]]);

    // Reopening the same hwnd re-registers a fresh bucket, overlay and host mapping.
    rt.ingestSceneCandidates([{
      id: 'w101:reborn', kind: 'uia.Button', label: 'Reborn',
      box: { x: 40, y: 40, width: 80, height: 30 },
    }], 101);
    assert.deepEqual(statsTuple(rt), [[202, 4, true], [101, 1, true]]);
    rt.paint(anchoredCard('a-reborn', 101, 'doc:a'), now + 1);
    assert.deepEqual(statsTuple(rt), [[202, 4, true], [101, 2, true]]);
    assert.ok(rt.overlay.get('a-reborn'));
    assert.equal(internals.spatialHwndByHostKey.get('doc:a'), 101);
    assert.equal(internals.spatialHostByPaintId.get('a-reborn')?.hwnd, 101);
    assert.equal(rt.spatialLayerFS.status('doc:a', 'main')?.entries.some((entry) => entry.entryId === 'a-reborn'), true);
    // Reopening A must still not rebuild the live hwnd B.
    assert.equal(graph.hwndBuckets.get(202)!.tree, bTree);
    assert.equal(graph.hwndBuckets.get(202)!.ordered, bOrdered);
  } finally {
    await rt.stop();
  }
});

test('window_closed cleans closed-hwnd overlay state, hwnd host mapping, branch cache and snapshot', async () => {
  const rt = new InframeRuntime();
  await rt.start();
  try {
    rt.ingestSceneCandidates(windowCandidates(11, 0), 11);
    rt.ingestSceneCandidates(windowCandidates(22, 30), 22);
    const now = Date.now();
    // Synthetic hwnd:<n> host identity + alternate branch are hwnd-scoped state.
    rt.mountSpatialWorkspace({ hostKey: 'hwnd:11', hwnd: 11 }, 'alt', now);
    rt.paint(anchoredCard('card11', 11), now);
    rt.paint(anchoredCard('card22', 22), now);
    assert.equal(rt.activeSpatialBranch('hwnd:11'), 'alt');
    assert.equal(rt.activeSpatialBranch('hwnd:22'), 'main');
    assert.deepEqual(rt.spatialSnapshots.objects.map((object) => object.elementId).sort(), ['card11', 'card22']);
    assert.equal(runtimeInternals(rt).spatialSnapshotValue !== null, true);

    rt.ingestExternalWindowActivity([{ hwnd: 11, reason: 'window_closed', tsMs: now }]);

    assert.equal(rt.overlay.get('card11'), undefined);
    assert.ok(rt.overlay.get('card22'));
    assert.equal(rt.spatialLayerFS.status('hwnd:11', 'alt')?.entries.length, 0);
    assert.equal(rt.spatialLayerFS.status('hwnd:22', 'main')?.entries.some((entry) => entry.entryId === 'card22'), true);
    // The hwnd-scoped branch cache is dropped; the other live hwnd is untouched.
    assert.equal(rt.activeSpatialBranch('hwnd:11'), 'main');
    assert.equal(rt.activeSpatialBranch('hwnd:22'), 'main');
    // The live CoW snapshot store follows the overlay cleanup for the closed hwnd only.
    assert.deepEqual(rt.spatialSnapshots.objects.map((object) => object.elementId), ['card22']);
    assert.equal(runtimeInternals(rt).spatialHwndByHostKey.has('hwnd:11'), false);
    assert.equal(runtimeInternals(rt).spatialHostByPaintId.has('card11'), false);
    assert.deepEqual(statsTuple(rt), [[22, 4, true]]);
  } finally {
    await rt.stop();
  }
});

test('window_closed reminder stays one-shot and the following idle observe stays minimal without backgroundJobs', async () => {
  const rt = new InframeRuntime();
  await rt.start();
  try {
    rt.ingestSceneCandidates(windowCandidates(101, 0), 101);
    rt.ingestSceneCandidates(windowCandidates(202, 20), 202);
    const first = rt.observe({}, 5_000);
    assert.equal('backgroundJobs' in first, false);
    assert.equal(first.externalWindowActivity, undefined);

    rt.ingestExternalWindowActivity([{ hwnd: 101, reason: 'window_closed', tsMs: 5_001 }]);
    assert.deepEqual(statsTuple(rt), [[202, 3, true]]);
    const closed = rt.observe({ sinceRev: first.rev }, 5_003);
    assert.deepEqual(closed.externalWindowActivity, [{ hwnd: 101, reason: 'window_closed', tsMs: 5_001 }]);
    assert.equal('backgroundJobs' in closed, false);
    if (closed.spatialObjects) {
      assert.equal(closed.spatialObjects.some((object) => (object as { hwnd?: number }).hwnd === 101), false);
    }
    // The reminder is consumed: the next delta only carries the cleared field.
    const cleared = rt.observe({ sinceRev: closed.rev }, 5_004);
    assert.equal('backgroundJobs' in cleared, false);
    assert.deepEqual(cleared.externalWindowActivity, []);
    const quiet = rt.observe({ sinceRev: cleared.rev }, 5_005);
    assert.deepEqual(Object.keys(quiet).sort(), ['rev', 'ts', 'viewMode']);
    assert.equal(JSON.stringify(quiet).includes('backgroundJobs'), false);
  } finally {
    await rt.stop();
  }
});
