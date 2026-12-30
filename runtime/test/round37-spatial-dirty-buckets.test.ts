import assert from 'node:assert/strict';
import test from 'node:test';
import { SpatialObjectGraph } from '../src/spatial.js';
import type { SpatialObjectRelations } from '../src/spatial.js';
import type { Rect, SceneCandidate } from '../src/types.js';

const RELATION_KEYS = ['insideOf', 'nearest', 'leftOf', 'rightOf', 'above', 'below'] as const;

interface BucketView {
  readonly ids: Set<string>;
  ordered: Array<{ readonly objectId: string }>;
  tree: unknown;
}

interface GraphView {
  readonly objects: Map<string, unknown>;
  readonly hwndBuckets: Map<number, BucketView>;
  readonly dirtyHwnds: Set<number>;
  readonly insertionOrdinals: Map<string, number>;
}

function view(graph: SpatialObjectGraph): GraphView {
  return graph as unknown as GraphView;
}

interface RefItem {
  readonly id: string;
  readonly hwnd: number;
  readonly box: Rect;
}

function centre(rect: Rect): { x: number; y: number } {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

function rectangleArea(rect: Rect): number {
  return Math.max(0, rect.width) * Math.max(0, rect.height);
}

function contains(outer: Rect, inner: Rect): boolean {
  return inner.x >= outer.x && inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height;
}

/**
 * Independent brute-force oracle: scans `items` in the supplied global
 * insertion order and keeps the first candidate on every tie (strict `<`).
 * `items` is the full global order, filtering to the query's hwnd just like
 * the old all-objects gather did when it filled one bucket.
 */
function bruteRelations(items: readonly RefItem[], id: string): SpatialObjectRelations {
  const q = items.find((item) => item.id === id)!;
  const qc = centre(q.box);
  const qa = rectangleArea(q.box);
  let insideOf: string | undefined;
  let insideArea = Infinity;
  let nearest: string | undefined;
  let nearestDist = Infinity;
  let leftOf: string | undefined;
  let leftDist = Infinity;
  let rightOf: string | undefined;
  let rightDist = Infinity;
  let above: string | undefined;
  let aboveDist = Infinity;
  let below: string | undefined;
  let belowDist = Infinity;
  for (const other of items) {
    if (other.id === id || other.hwnd !== q.hwnd) continue;
    const oc = centre(other.box);
    const oa = rectangleArea(other.box);
    if (oa > qa && contains(other.box, q.box) && oa < insideArea) {
      insideArea = oa;
      insideOf = other.id;
    }
    const dx = oc.x - qc.x;
    const dy = oc.y - qc.y;
    const dist = Math.hypot(dx, dy);
    if (!(dist > 0)) continue;
    if (dist < nearestDist) { nearestDist = dist; nearest = other.id; }
    if (Math.abs(dx) >= Math.abs(dy)) {
      if (dx < 0 && dist < leftDist) { leftDist = dist; leftOf = other.id; }
      if (dx > 0 && dist < rightDist) { rightDist = dist; rightOf = other.id; }
    } else if (dy < 0 && dist < aboveDist) {
      aboveDist = dist; above = other.id;
    } else if (dy > 0 && dist < belowDist) {
      belowDist = dist; below = other.id;
    }
  }
  return {
    ...(insideOf ? { insideOf } : {}),
    ...(nearest ? { nearest } : {}),
    ...(leftOf ? { leftOf } : {}),
    ...(rightOf ? { rightOf } : {}),
    ...(above ? { above } : {}),
    ...(below ? { below } : {}),
  };
}

function simpleWindow(hwnd: number, offset: number): SceneCandidate[] {
  const prefix = 'w' + hwnd + ':';
  return [
    { id: prefix + 'root', kind: 'uia.Window', label: 'root ' + hwnd, box: { x: offset, y: offset, width: 400, height: 300 } },
    { id: prefix + 'a', kind: 'uia.Button', label: 'a', box: { x: offset + 20, y: offset + 20, width: 80, height: 30 } },
    { id: prefix + 'b', kind: 'uia.Button', label: 'b', box: { x: offset + 200, y: offset + 20, width: 80, height: 30 } },
    { id: prefix + 'c', kind: 'uia.Text', label: 'c', box: { x: offset + 40, y: offset + 120, width: 120, height: 24 } },
  ];
}

/**
 * Recompute via the public diagnostics and prove that the membership set,
 * ordered bucket index, R-tree and global ordinal map describe exactly the
 * same live objects — no orphan id, ordinal or empty bucket entry.
 */
function assertNoOrphans(graph: SpatialObjectGraph, nowTs: number) {
  const g = view(graph);
  // listActive() runs pruneExpired + recomputeIfDirty, so read stats after it:
  // an expiry-pruned bucket gone from the map must not remain in a stale stats list.
  const active = graph.listActive(nowTs);
  const stats = graph.hwndIndexStats();
  assert.equal(graph.dirtyHwnds.size, 0, 'dirty hwnds should be cleared after recompute');
  const byId = new Map(active.map((object) => [object.objectId, object]));
  assert.equal(g.insertionOrdinals.size, byId.size, 'ordinal map must cover exactly the live objects');
  let total = 0;
  for (const [hwnd, bucket] of g.hwndBuckets) {
    total += bucket.ids.size;
    assert.equal(bucket.ordered.length, bucket.ids.size, 'ordered index must mirror ids for hwnd ' + hwnd);
    assert.ok(bucket.tree !== null, 'non-empty bucket must have an R-tree for hwnd ' + hwnd);
    for (const id of bucket.ids) {
      const object = byId.get(id);
      assert.ok(object, 'orphan bucket id ' + id);
      assert.equal(object.hwnd ?? 0, hwnd, 'bucket membership hwnd mismatch for ' + id);
      assert.ok(g.insertionOrdinals.has(id), 'bucket id without ordinal ' + id);
    }
    for (const object of bucket.ordered) {
      assert.ok(bucket.ids.has(object.objectId), 'ordered object without membership ' + object.objectId);
    }
  }
  assert.equal(total, byId.size, 'bucket membership total must equal live object count');
  let indexedObjects = 0;
  for (const stat of stats) {
    assert.equal(stat.indexed, true);
    assert.equal(stat.objects, g.hwndBuckets.get(stat.hwnd)!.ids.size);
    indexedObjects += stat.objects;
  }
  assert.equal(indexedObjects, byId.size);
  for (const id of g.insertionOrdinals.keys()) {
    assert.ok(byId.has(id), 'orphan ordinal ' + id);
  }
  return active;
}

test('dirty hwnd recompute gathers bucket membership only and keeps global tie-break across an hwnd move', () => {
  const graph = new SpatialObjectGraph(60_000);
  const moved: SceneCandidate = {
    id: 'moved', kind: 'uia.Button', label: 'moved', box: { x: 900, y: 500, width: 20, height: 20 },
  };
  const q: SceneCandidate = {
    id: 'q', kind: 'uia.Button', label: 'q', box: { x: 1000, y: 500, width: 20, height: 20 },
  };
  const other: SceneCandidate = {
    id: 'other', kind: 'uia.Button', label: 'other', box: { ...moved.box },
  };

  // `moved` is the oldest global insertion, then q, then other.
  graph.updateFromCandidates([moved], 1_000, 202);
  graph.updateFromCandidates([q, other], 1_000, 101);
  graph.listActive(1_000);

  // A fresh snapshot for hwnd 101 migrates `moved` from 202 into the 101 bucket.
  graph.updateFromCandidates([q, other, moved], 2_000, 101);
  const after = graph.listActive(2_000);
  assert.deepEqual(after.map((object) => object.objectId), ['moved', 'q', 'other']);
  const byId = new Map(after.map((object) => [object.objectId, object]));

  // moved and other are both exactly 100px left of q. The old all-objects
  // gather saw global Map order [moved, q, other] and picked moved; a naive
  // gather from the 101 Set (appended on migration: [q, other, moved]) would
  // wrongly pick other. The insertion ordinal must win.
  assert.equal(byId.get('q')!.relations.nearest, 'moved');
  assert.equal(byId.get('q')!.relations.leftOf, 'moved');

  const globalOrder: RefItem[] = [
    { id: 'moved', hwnd: 101, box: moved.box },
    { id: 'q', hwnd: 101, box: q.box },
    { id: 'other', hwnd: 101, box: other.box },
  ];
  for (const object of after) {
    assert.deepEqual(object.relations, bruteRelations(globalOrder, object.objectId), object.objectId);
  }

  // The bucket's local insertion index must be the restored global order too.
  const g = view(graph);
  assert.deepEqual(g.hwndBuckets.get(101)!.ordered.map((object) => object.objectId), ['moved', 'q', 'other']);
  assert.deepEqual(graph.hitTest({ x: 910, y: 510 }, 101, 2_000).map((object) => object.objectId),
    ['moved', 'other']);
  assert.deepEqual(graph.queryRegion({ x: 0, y: 0, width: 2000, height: 1000 }, 101, 2_000)
    .map((object) => object.objectId), ['moved', 'q', 'other']);

  // hwnd 202 had only the migrated object, so its emptied bucket is dropped.
  assert.deepEqual(graph.hwndIndexStats().map((stat) => [stat.hwnd, stat.objects, stat.indexed]),
    [[101, 3, true]]);
  assert.equal(g.hwndBuckets.has(202), false);
  assert.equal(g.insertionOrdinals.get('moved'), 0);
  assertNoOrphans(graph, 2_000);
});

test('dirty hwnd recompute never enumerates the global objects map', () => {
  const graph = new SpatialObjectGraph(60_000);
  graph.updateFromCandidates(simpleWindow(101, 0), 1_000, 101);
  graph.updateFromCandidates(simpleWindow(202, 20), 1_000, 202);
  graph.listActive(1_000);

  // Trap only Map.values(): the old recompute called it to scan every object;
  // listActive()/queryCrossWindowRelations() are the only remaining legitimate
  // callers, so a dirty-window query must never touch it.
  const objects = view(graph).objects;
  const originalValues = objects.values;
  let globalValueScans = 0;
  objects.values = () => {
    globalValueScans++;
    throw new Error('dirty recompute enumerated the global objects map');
  };
  try {
    const moved = simpleWindow(101, 0).map((candidate) => candidate.id === 'w101:a'
      ? { ...candidate, box: { ...candidate.box, x: candidate.box.x + 5 } }
      : candidate);
    graph.updateFromCandidates(moved, 2_000, 101);
    assert.ok(graph.queryRegion({ x: 0, y: 0, width: 500, height: 400 }, 101, 2_000).length > 0);
    assert.ok(graph.get('w101:b', 2_000));
    assert.equal(graph.dirtyHwnds.size, 0);
  } finally {
    objects.values = originalValues;
  }
  assert.equal(globalValueScans, 0);
  // The clean 202 bucket was not rebuilt even though the trap was installed.
  assert.equal(graph.hitTest({ x: 50, y: 50 }, 202, 2_000).length > 0, true);
});

test('recomputing one dirty hwnd leaves the other bucket, R-tree and relation objects untouched', () => {
  const graph = new SpatialObjectGraph(60_000);
  graph.updateFromCandidates(simpleWindow(101, 0), 1_000, 101);
  graph.updateFromCandidates(simpleWindow(202, 20), 1_000, 202);
  const before = graph.listActive(1_000);
  assert.equal(graph.dirtyHwnds.size, 0);
  assert.equal(before.length, 8);

  const g = view(graph);
  const bBucket = g.hwndBuckets.get(202)!;
  const bIds = bBucket.ids;
  const bOrdered = bBucket.ordered;
  const bTree = bBucket.tree;
  assert.ok(bIds.size === 4 && bTree !== null);
  const bBefore = before.filter((object) => object.hwnd === 202);

  // Mutate hwnd 101 only: move one node, drop one, add one.
  const next = simpleWindow(101, 0)
    .filter((candidate) => candidate.id !== 'w101:c')
    .map((candidate) => candidate.id === 'w101:a'
      ? { ...candidate, box: { ...candidate.box, x: candidate.box.x + 150 } }
      : candidate);
  next.push({ id: 'w101:new', kind: 'uia.Button', label: 'new', box: { x: 10, y: 200, width: 40, height: 20 } });
  graph.updateFromCandidates(next, 2_000, 101);
  assert.deepEqual([...graph.dirtyHwnds], [101]);
  assert.equal(graph.dirtyHwnds.has(202), false);

  const after = graph.listActive(2_000);
  const byId = new Map(after.map((object) => [object.objectId, object]));
  assert.equal(after.length, 8);
  for (const oldB of bBefore) {
    const freshB = byId.get(oldB.objectId);
    assert.ok(freshB);
    assert.equal(freshB.relations, oldB.relations,
      'non-dirty hwnd relation object rebuilt: ' + oldB.objectId);
    assert.deepEqual(freshB.box, oldB.box);
  }

  // The non-dirty bucket keeps the very same membership set, ordered array,
  // R-tree and bucket object references during and after the other recompute.
  assert.equal(g.hwndBuckets.get(202), bBucket);
  assert.equal(g.hwndBuckets.get(202)!.ids, bIds);
  assert.equal(g.hwndBuckets.get(202)!.ordered, bOrdered);
  assert.equal(g.hwndBuckets.get(202)!.tree, bTree);
  assert.deepEqual(graph.hwndIndexStats().map((stat) => [stat.hwnd, stat.objects, stat.indexed]),
    [[101, 4, true], [202, 4, true]]);
  assert.equal(graph.dirtyHwnds.size, 0);
  assertNoOrphans(graph, 2_000);
});

test('hwnd migration, evictHwnd and clear leave no orphan ids, ordinals or bucket entries', () => {
  const graph = new SpatialObjectGraph(60_000);
  const box = (x: number, width: number, height: number): Rect => ({ x, y: 0, width, height });
  const candidate = (id: string, x: number, width = 20, height = 20): SceneCandidate => ({
    id, kind: 'uia.Button', label: id, box: box(x, width, height),
  });
  const a1 = candidate('a1', 0, 100, 100);
  const a2 = candidate('a2', 200, 50, 50);
  const b1 = candidate('b1', 150, 20, 20);
  const b2 = candidate('b2', 400, 20, 20);
  graph.updateFromCandidates([a1, a2], 1_000, 101);
  graph.updateFromCandidates([b1, b2], 1_000, 202);
  graph.listActive(1_000);

  // Cross-hwnd update: b1 migrates from 202 into 101 while b2 stays put.
  graph.updateFromCandidates([a1, a2, b1], 2_000, 101);
  let active = assertNoOrphans(graph, 2_000);
  assert.deepEqual(active.map((object) => object.objectId).sort(), ['a1', 'a2', 'b1', 'b2']);
  assert.deepEqual(graph.hwndIndexStats().map((stat) => [stat.hwnd, stat.objects, stat.indexed]),
    [[101, 3, true], [202, 1, true]]);
  const g = view(graph);
  assert.equal(g.hwndBuckets.get(101)!.ids.has('b1'), true);
  assert.equal(g.hwndBuckets.get(202)!.ids.has('b1'), false);
  assert.equal(g.hwndBuckets.get(202)!.ids.has('b2'), true);
  assert.equal(g.insertionOrdinals.get('b1'), 2, 'migration must keep the original insertion ordinal');
  assert.deepEqual(graph.hitTest({ x: 155, y: 5 }, 101, 2_000).map((object) => object.objectId), ['b1']);
  assert.deepEqual(graph.hitTest({ x: 155, y: 5 }, 202, 2_000), []);
  assert.equal(graph.queryRegion({ x: 140, y: 0, width: 40, height: 20 }, 202, 2_000).length, 0);
  assert.deepEqual(graph.queryRegion({ x: 140, y: 0, width: 40, height: 20 }, 101, 2_000)
    .map((object) => object.objectId), ['b1']);

  // Evict hwnd 101: 101's bucket is dropped outright, 202 still has b2 only.
  graph.evictHwnd(101);
  active = assertNoOrphans(graph, 2_000);
  assert.deepEqual(active.map((object) => object.objectId), ['b2']);
  assert.deepEqual(graph.hwndIndexStats().map((stat) => [stat.hwnd, stat.objects, stat.indexed]),
    [[202, 1, true]]);
  assert.equal(g.hwndBuckets.has(101), false);
  assert.equal(g.insertionOrdinals.size, 1);
  assert.equal(g.insertionOrdinals.has('b2'), true);
  assert.equal(graph.hitTest({ x: 155, y: 5 }, 101, 2_000).length, 0);
  assert.deepEqual(graph.hitTest({ x: 405, y: 5 }, 202, 2_000).map((object) => object.objectId), ['b2']);

  // Clear wipes every bucket, ordinal and dirty mark; the graph is reusable.
  graph.clear();
  active = assertNoOrphans(graph, 2_000);
  assert.equal(active.length, 0);
  assert.equal(g.hwndBuckets.size, 0);
  assert.equal(g.insertionOrdinals.size, 0);
  assert.equal(graph.dirtyHwnds.size, 0);
  assert.deepEqual(graph.hwndIndexStats(), []);
  graph.updateFromCandidates([candidate('fresh', 0)], 3_000, 303);
  active = assertNoOrphans(graph, 3_000);
  assert.deepEqual(active.map((object) => object.objectId), ['fresh']);
  assert.deepEqual(graph.hwndIndexStats().map((stat) => [stat.hwnd, stat.objects, stat.indexed]),
    [[303, 1, true]]);
  assert.equal(g.insertionOrdinals.size, 1);
});

test('candidate deletion, pruneExpired and updateFromPaint clear_all also drop ordinals with membership', () => {
  const graph = new SpatialObjectGraph(60_000);
  const candidate = (id: string, x: number, y: number): SceneCandidate => ({
    id, kind: 'uia.Button', label: id, box: { x, y, width: 20, height: 20 },
  });
  graph.updateFromCandidates([candidate('k1', 0, 0), candidate('k2', 200, 0)], 1_000, 101);
  graph.updateFromCandidates([candidate('m1', 0, 0), candidate('m2', 200, 0)], 1_000, 202);
  graph.listActive(1_000);
  assert.equal(view(graph).insertionOrdinals.size, 4);

  // A fresh 101 snapshot that omits k2 deletes it from objects + bucket + ordinals.
  graph.updateFromCandidates([candidate('k1', 0, 0)], 2_000, 101);
  assert.equal(view(graph).insertionOrdinals.has('k2'), false);
  assert.equal(view(graph).hwndBuckets.get(101)!.ids.has('k2'), false);
  let active = assertNoOrphans(graph, 2_000);
  assert.deepEqual(active.map((object) => object.objectId).sort(), ['k1', 'm1', 'm2']);

  // Past staleAfterMs the non-overlay hwnd 202 objects are pruned too.
  graph.updateFromCandidates([candidate('k1', 0, 0)], 70_000, 101);
  active = assertNoOrphans(graph, 70_000);
  assert.deepEqual(active.map((object) => object.objectId), ['k1']);
  assert.equal(view(graph).insertionOrdinals.size, 1);
  assert.deepEqual(graph.hwndIndexStats().map((stat) => [stat.hwnd, stat.objects, stat.indexed]),
    [[101, 1, true]]);

  // An anchored overlay lives in the same hwnd bucket; clear_all removes it
  // from membership and from the ordinal map without touching k1.
  graph.updateFromPaint({
    op: 'upsert', id: 'card', rect: { x: 10, y: 10, width: 50, height: 20 },
    kind: 'callout', content: 'card',
    anchor: { hwnd: 101, rect: { x: 10, y: 10, width: 50, height: 20 } },
  }, 70_000);
  assert.equal(view(graph).insertionOrdinals.has('overlay:card'), true);
  assert.equal(view(graph).hwndBuckets.get(101)!.ids.has('overlay:card'), true);
  graph.updateFromPaint({ op: 'clear_all' }, 70_001);
  assert.equal(view(graph).insertionOrdinals.has('overlay:card'), false);
  assert.equal(view(graph).hwndBuckets.get(101)!.ids.has('overlay:card'), false);
  active = assertNoOrphans(graph, 70_001);
  assert.deepEqual(active.map((object) => object.objectId), ['k1']);
  assert.deepEqual(graph.hwndIndexStats().map((stat) => [stat.hwnd, stat.objects, stat.indexed]),
    [[101, 1, true]]);
  for (const key of RELATION_KEYS) {
    assert.equal(active[0]!.relations[key], undefined);
  }
});
