import assert from 'node:assert/strict';
import test from 'node:test';
import { performance } from 'node:perf_hooks';
import { SpatialObjectGraph } from '../src/spatial.js';
import type { SpatialObjectRelations } from '../src/spatial.js';
import type { Rect, SceneCandidate } from '../src/types.js';

const RELATION_KEYS = ['insideOf', 'nearest', 'leftOf', 'rightOf', 'above', 'below'] as const;

function rectCenter(rect: Rect): { x: number; y: number } {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

function contains(outer: Rect, inner: Rect): boolean {
  return inner.x >= outer.x && inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height;
}

function rectArea(rect: Rect): number {
  return Math.max(0, rect.width) * Math.max(0, rect.height);
}

/** Independent insertion-order brute-force oracle for one window bucket. */
function bruteRelations(candidates: readonly SceneCandidate[], id: string): SpatialObjectRelations {
  const q = candidates.find((candidate) => candidate.id === id)!;
  const qc = rectCenter(q.box);
  const qa = rectArea(q.box);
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
  for (const other of candidates) {
    if (other.id === id) continue;
    const oc = rectCenter(other.box);
    const oa = rectArea(other.box);
    if (oa > qa && contains(other.box, q.box) && oa < insideArea) { insideArea = oa; insideOf = other.id; }
    const dx = oc.x - qc.x;
    const dy = oc.y - qc.y;
    const dist = Math.hypot(dx, dy);
    if (!(dist > 0)) continue;
    if (dist < nearestDist) { nearestDist = dist; nearest = other.id; }
    if (Math.abs(dx) >= Math.abs(dy)) {
      if (dx < 0 && dist < leftDist) { leftDist = dist; leftOf = other.id; }
      if (dx > 0 && dist < rightDist) { rightDist = dist; rightOf = other.id; }
    } else if (dy < 0 && dist < aboveDist) { aboveDist = dist; above = other.id; }
    else if (dy > 0 && dist < belowDist) { belowDist = dist; below = other.id; }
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

/** Expected region hits in the graph's documented order: area asc, then insertion index. */
function expectedRegion(candidates: readonly SceneCandidate[], region: Rect): string[] {
  return candidates
    .map((candidate, index) => ({ candidate, index }))
    .filter(({ candidate }) => candidate.box.x <= region.x + region.width &&
      candidate.box.x + candidate.box.width >= region.x &&
      candidate.box.y <= region.y + region.height &&
      candidate.box.y + candidate.box.height >= region.y)
    .sort((a, b) => (rectArea(a.candidate.box) - rectArea(b.candidate.box)) || (a.index - b.index))
    .map(({ candidate }) => candidate.id);
}

/** A dense window: one root container plus `count` boxes in a regular grid. */
function denseWindow(hwnd: number, count: number, offset: number): SceneCandidate[] {
  const columns = 15;
  const prefix = 'w' + hwnd + ':';
  const candidates: SceneCandidate[] = [{
    id: prefix + 'root', kind: 'uia.Window', label: 'Window ' + hwnd,
    box: { x: offset, y: offset, width: 1000, height: 700 },
  }];
  for (let i = 0; i < count; i++) {
    const col = i % columns;
    const row = Math.floor(i / columns);
    candidates.push({
      id: prefix + 'n' + i, kind: 'uia.Button', label: 'node ' + i,
      box: { x: offset + 20 + col * 60, y: offset + 20 + row * 45, width: 40, height: 24 },
    });
  }
  return candidates;
}

function uniformGrid(): SceneCandidate[] {
  const candidates: SceneCandidate[] = [{
    id: 'root', kind: 'uia.Window', label: 'root',
    box: { x: 0, y: 0, width: 2600, height: 1300 },
  }];
  for (let i = 0; i < 2000; i++) {
    const col = i % 50;
    const row = Math.floor(i / 50);
    candidates.push({
      id: 'n' + i, kind: 'uia.Button', label: 'node ' + i,
      box: { x: 20 + col * 50, y: 20 + row * 30, width: 40, height: 24 },
    });
  }
  return candidates;
}

test('round19 rbush: region query and point hit are isolated per hwnd and deterministic', () => {
  const graph = new SpatialObjectGraph(60_000);
  const a: SceneCandidate[] = [
    { id: '101:panel', kind: 'uia.Window', label: 'A panel', box: { x: 0, y: 0, width: 400, height: 300 } },
    { id: '101:button', kind: 'uia.Button', label: 'A button', box: { x: 160, y: 120, width: 80, height: 40 } },
  ];
  const b: SceneCandidate[] = [
    { id: '202:panel', kind: 'uia.Window', label: 'B panel', box: { x: 0, y: 0, width: 400, height: 300 } },
    { id: '202:button', kind: 'uia.Button', label: 'B button', box: { x: 160, y: 120, width: 80, height: 40 } },
  ];
  graph.updateFromCandidates(a, 1_000, 101);
  graph.updateFromCandidates(b, 1_000, 202);
  const region: Rect = { x: 150, y: 110, width: 120, height: 80 };

  assert.deepEqual(graph.queryRegion(region, 101, 1_000).map((object) => object.objectId),
    ['101:button', '101:panel']);
  assert.deepEqual(graph.queryRegion(region, 202, 1_000).map((object) => object.objectId),
    ['202:button', '202:panel']);
  // Window-isolated point hits never leak the identically-placed twin window.
  assert.deepEqual(graph.hitTest({ x: 200, y: 140 }, 101, 1_000).map((object) => object.objectId),
    ['101:button', '101:panel']);
  assert.deepEqual(graph.hitTest({ x: 200, y: 140 }, 202, 1_000).map((object) => object.objectId),
    ['202:button', '202:panel']);
  // Omitting hwnd searches every bucket: smallest area first, ties deterministic.
  assert.deepEqual(graph.hitTest({ x: 200, y: 140 }, undefined, 1_000).map((object) => object.objectId),
    ['101:button', '202:button', '101:panel', '202:panel']);
  assert.equal(graph.queryRegion(region, undefined, 1_000).length, 4);
  assert.equal(graph.queryRegion({ x: 1000, y: 1000, width: 10, height: 10 }, undefined, 1_000).length, 0);
  assert.equal(graph.queryRegion({ x: 1000, y: 1000, width: 10, height: 10 }, 101, 1_000).length, 0);
  // Edges are inclusive for point hit tests (both top-left and bottom-right).
  assert.ok(graph.hitTest({ x: 160, y: 120 }, 101, 1_000).some((object) => object.objectId === '101:button'));
  assert.ok(graph.hitTest({ x: 240, y: 160 }, 101, 1_000).some((object) => object.objectId === '101:button'));
  assert.equal(graph.hitTest({ x: 159, y: 120 }, 101, 1_000).some((object) => object.objectId === '101:button'), false);

  // A snapshot for 101 evicts its stale button only; window 202's twin survives untouched.
  graph.updateFromCandidates([a[0]!], 2_000, 101);
  assert.deepEqual(graph.hitTest({ x: 200, y: 140 }, 101, 2_000).map((object) => object.objectId), ['101:panel']);
  assert.deepEqual(graph.hitTest({ x: 200, y: 140 }, 202, 2_000).map((object) => object.objectId),
    ['202:button', '202:panel']);
  assert.equal(graph.listActive(2_000).length, 3);
  assert.deepEqual(graph.hwndIndexStats().map((stat) => [stat.hwnd, stat.objects, stat.indexed]),
    [[101, 1, true], [202, 2, true]]);
});

test('round19 rbush: close cleanup drops only the closed hwnd bucket and its index', () => {
  const graph = new SpatialObjectGraph(60_000);
  const a = denseWindow(101, 150, 0);
  const b = denseWindow(202, 150, 5);
  graph.updateFromCandidates(a, 1_000, 101);
  graph.updateFromCandidates(b, 1_000, 202);
  const before = graph.listActive(1_000);
  assert.equal(before.length, 302);
  const checksAfterBuild = graph.lastRelationPairChecks;
  assert.ok(checksAfterBuild > 0 && checksAfterBuild < 302 * 301);
  assert.deepEqual(graph.hwndIndexStats().map((stat) => [stat.hwnd, stat.objects, stat.indexed]),
    [[101, 151, true], [202, 151, true]]);
  const bBefore = new Map(before.filter((object) => object.hwnd === 202).map((object) => [object.objectId, object]));

  graph.evictHwnd(101);
  // Closing 101 drops its membership set and R-tree without dirtying/recomputing 202.
  assert.equal(graph.dirtyHwnds.size, 0);
  assert.deepEqual(graph.hwndIndexStats().map((stat) => [stat.hwnd, stat.objects, stat.indexed]),
    [[202, 151, true]]);
  const after = graph.listActive(1_000);
  assert.equal(after.length, 151);
  for (const object of after) {
    assert.equal(object.hwnd, 202);
    assert.equal(object.relations, bBefore.get(object.objectId)!.relations,
      'closing 101 must not rebuild 202 relations: ' + object.objectId);
  }
  assert.equal(graph.lastRelationPairChecks, checksAfterBuild, 'eviction must not trigger a relation recompute');
  assert.equal(graph.queryRegion({ x: 0, y: 0, width: 10_000, height: 10_000 }, 101, 1_000).length, 0);
  assert.equal(graph.hitTest({ x: 50, y: 50 }, 101, 1_000).length, 0);
  assert.ok(graph.queryRegion({ x: 0, y: 0, width: 10_000, height: 10_000 }, 202, 1_000).length > 0);
  // A closed hwnd can be reopened: a fresh bucket/index is created on the next snapshot.
  graph.updateFromCandidates([{
    id: '101:reborn', kind: 'uia.Button', label: 'reborn',
    box: { x: 40, y: 40, width: 40, height: 24 },
  }], 2_000, 101);
  assert.deepEqual(graph.hwndIndexStats().map((stat) => [stat.hwnd, stat.objects, stat.indexed]),
    [[202, 151, true], [101, 1, true]]);
  assert.deepEqual(graph.hitTest({ x: 50, y: 50 }, 101, 2_000).map((object) => object.objectId), ['101:reborn']);
});

test('round19 rbush: 2,001-node window builds exact relations and local queries stay under 50ms', () => {
  const candidates = uniformGrid();
  // Warm the shared JIT paths before timing the per-hwnd R-tree relation build.
  const warm = new SpatialObjectGraph(60_000);
  warm.updateFromCandidates(candidates, 1_000, 7);
  warm.listActive(1_000);

  const timings: number[] = [];
  let graph = new SpatialObjectGraph(60_000);
  for (let run = 0; run < 3; run++) {
    graph = new SpatialObjectGraph(60_000);
    graph.updateFromCandidates(candidates, 1_000, 7);
    const started = performance.now();
    graph.listActive(1_000);
    timings.push(performance.now() - started);
  }
  const buildMs = Math.min(...timings);
  // The relation build is not the user-facing gate; keep a generous sanity bound for CI load.
  assert.ok(buildMs < 500, '2,001-node dense rbush recompute took ' + buildMs.toFixed(1) + 'ms');

  const active = graph.listActive(1_000);
  assert.equal(active.length, 2001);
  const byId = new Map(active.map((object) => [object.objectId, object]));
  for (const id of ['root', 'n0', 'n25', 'n1010', 'n1011', 'n1499', 'n1977', 'n1999']) {
    assert.deepEqual(byId.get(id)!.relations, bruteRelations(candidates, id), id);
  }
  for (const object of active) {
    for (const kind of RELATION_KEYS) {
      const targetId = object.relations[kind];
      if (!targetId) continue;
      assert.ok(byId.has(targetId), 'relation target must exist: ' + targetId);
      assert.equal(byId.get(targetId)!.hwnd, object.hwnd, 'relation must stay in the same hwnd bucket');
    }
  }
  assert.ok(graph.lastRelationPairChecks < 100_000,
    'rbush candidate checks should be far below the quadratic pair count, got ' + graph.lastRelationPairChecks);
  assert.ok(graph.lastRelationPairChecks < (candidates.length * (candidates.length - 1)) / 2);

  const region: Rect = { x: 120, y: 70, width: 170, height: 110 };
  const expected = expectedRegion(candidates, region);
  // Local query latency is the hard <50ms gate. Take the best of repeated runs so
  // unrelated CI/agent CPU contention cannot make the assertion flaky.
  const regionTimes: number[] = [];
  const hitTimes: number[] = [];
  let hits: readonly { objectId: string }[] = [];
  let pointHits: readonly { objectId: string }[] = [];
  for (let run = 0; run < 20; run++) {
    let started = performance.now();
    hits = graph.queryRegion(region, 7, 1_000);
    regionTimes.push(performance.now() - started);
    started = performance.now();
    pointHits = graph.hitTest({ x: 190, y: 122 }, 7, 1_000);
    hitTimes.push(performance.now() - started);
  }
  const queryMs = Math.min(...regionTimes);
  const hitMs = Math.min(...hitTimes);
  assert.deepEqual(hits.map((object) => object.objectId), expected);
  assert.deepEqual(pointHits.map((object) => object.objectId), ['n153', 'root']);
  assert.ok(queryMs < 50, 'local region query should be <50ms, got ' + queryMs.toFixed(2) + 'ms');
  assert.ok(hitMs < 50, 'local point hit test should be <50ms, got ' + hitMs.toFixed(2) + 'ms');
  assert.deepEqual(graph.queryRegion(region, 7, 1_000).map((object) => object.objectId), expected);
  assert.deepEqual(graph.hitTest({ x: 190, y: 122 }, 7, 1_000).map((object) => object.objectId), ['n153', 'root']);

  // Another window at the same point must not leak into hwnd 7's indexed queries.
  graph.updateFromCandidates([{
    id: 'other', kind: 'uia.Button', label: 'other',
    box: { x: 170, y: 110, width: 40, height: 24 },
  }], 1_000, 8);
  assert.equal(graph.hitTest({ x: 190, y: 122 }, 7, 1_000).some((object) => object.objectId === 'other'), false);
  assert.equal(graph.hitTest({ x: 190, y: 122 }, 8, 1_000)[0]!.objectId, 'other');
});
