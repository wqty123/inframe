import assert from 'node:assert/strict';
import test from 'node:test';
import { SpatialObjectGraph } from '../src/spatial.js';
import type { CrossWindowSpatialRelation, SpatialObjectRelations } from '../src/spatial.js';
import type { Rect, SceneCandidate } from '../src/types.js';

const RELATION_KEYS = ['insideOf', 'nearest', 'leftOf', 'rightOf', 'above', 'below'] as const;

interface RefItem {
  readonly id: string;
  readonly hwnd: number;
  readonly box: Rect;
}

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

/**
 * Independent copy of the pre-#147 brute-force semantics, applied per hwnd
 * bucket in insertion order. This is the oracle the grid path must match.
 */
function bruteWindowRelations(items: readonly RefItem[]): Map<string, SpatialObjectRelations> {
  const out = new Map<string, SpatialObjectRelations>();
  for (const q of items) {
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
    for (const other of items) {
      if (other.hwnd !== q.hwnd || other.id === q.id) continue;
      const oc = rectCenter(other.box);
      const oa = rectArea(other.box);
      if (contains(other.box, q.box) && oa > qa && oa < insideArea) {
        insideArea = oa;
        insideOf = other.id;
      }
      const dx = oc.x - qc.x;
      const dy = oc.y - qc.y;
      const dist = Math.hypot(dx, dy);
      if (dist > 0 && dist < nearestDist) { nearestDist = dist; nearest = other.id; }
      if (Math.abs(dx) >= Math.abs(dy) && dist > 0) {
        if (dx < 0 && dist < leftDist) { leftDist = dist; leftOf = other.id; }
        if (dx > 0 && dist < rightDist) { rightDist = dist; rightOf = other.id; }
      } else if (dist > 0) {
        if (dy < 0 && dist < aboveDist) { aboveDist = dist; above = other.id; }
        if (dy > 0 && dist < belowDist) { belowDist = dist; below = other.id; }
      }
    }
    out.set(q.id, {
      ...(insideOf ? { insideOf } : {}),
      ...(nearest ? { nearest } : {}),
      ...(leftOf ? { leftOf } : {}),
      ...(rightOf ? { rightOf } : {}),
      ...(above ? { above } : {}),
      ...(below ? { below } : {}),
    });
  }
  return out;
}

/** 200 objects per window: one root container + 199 leaf boxes, deliberately shifted just a few px per hwnd. */
function denseWindowCandidates(hwnd: number, offset: number): SceneCandidate[] {
  const prefix = 'w' + hwnd + ':';
  const candidates: SceneCandidate[] = [{
    id: prefix + 'root',
    kind: 'uia.Window',
    label: 'Window ' + hwnd,
    box: { x: offset, y: offset, width: 2200, height: 1400 },
  }];
  for (let i = 0; i < 199; i++) {
    const col = i % 20;
    const row = Math.floor(i / 20);
    candidates.push({
      id: prefix + 'n' + i,
      kind: 'uia.Button',
      label: 'node ' + i,
      box: { x: offset + 40 + col * 90, y: offset + 40 + row * 90, width: 50, height: 30 },
    });
  }
  return candidates;
}

test('dense hwnd partition: 2 x 200 boxes never emit cross-window default relations', () => {
  const graph = new SpatialObjectGraph(60_000);
  const a = denseWindowCandidates(101, 0);
  const b = denseWindowCandidates(202, 6);
  graph.updateFromCandidates(a, 1_000, 101);
  graph.updateFromCandidates(b, 1_000, 202);
  const active = graph.listActive(1_000);
  assert.equal(active.length, 400);

  const byId = new Map(active.map((object) => [object.objectId, object]));
  for (const object of active) {
    for (const kind of RELATION_KEYS) {
      const targetId = object.relations[kind];
      if (!targetId) continue;
      const target = byId.get(targetId);
      assert.ok(target, 'relation target must exist: ' + targetId);
      assert.equal(target.hwnd, object.hwnd,
        'cross-window ghost ' + kind + ' ' + object.objectId + ' -> ' + targetId);
    }
  }
  // The shifted twin window overlaps identically-sized roots: brute force used to
  // let window A's root win insideOf for window B leaves. Each leaf must pick its own root.
  for (let i = 0; i < 199; i++) {
    assert.equal(byId.get('w202:n' + i)!.relations.insideOf, 'w202:root');
    assert.equal(byId.get('w101:n' + i)!.relations.insideOf, 'w101:root');
  }

  // Exact match with the independent per-hwnd brute-force oracle (ties included).
  const oracle = bruteWindowRelations([
    ...a.map((candidate) => ({ id: candidate.id, hwnd: 101, box: candidate.box })),
    ...b.map((candidate) => ({ id: candidate.id, hwnd: 202, box: candidate.box })),
  ]);
  for (const object of active) {
    assert.deepEqual(object.relations, oracle.get(object.objectId), object.objectId);
  }

  // 400 nodes x 200 nodes per window brute force would be ~79,600 pair checks.
  assert.ok(graph.lastRelationPairChecks < 20_000,
    'grid index should avoid the quadratic scan, checks=' + graph.lastRelationPairChecks);
});

test('single-window update recomputes only its dirty hwnd; other window relation objects stay untouched', () => {
  const graph = new SpatialObjectGraph(60_000);
  const a = denseWindowCandidates(101, 0);
  const b = denseWindowCandidates(202, 6);
  graph.updateFromCandidates(a, 1_000, 101);
  graph.updateFromCandidates(b, 1_000, 202);
  graph.listActive(1_000);
  assert.equal(graph.dirtyHwnds.size, 0);

  const before = graph.listActive(1_000);
  const beforeById = new Map(before.map((object) => [object.objectId, object]));
  const bBefore = before.filter((object) => object.hwnd === 202);

  const nextA = denseWindowCandidates(101, 0)
    .filter((candidate) => candidate.id !== 'w101:n198')
    .map((candidate) => candidate.id === 'w101:n0'
      ? { ...candidate, box: { ...candidate.box, x: candidate.box.x + 400 } }
      : candidate);
  nextA.push({
    id: 'w101:new', kind: 'uia.Button', label: 'new',
    box: { x: 1500, y: 1100, width: 40, height: 40 },
  });

  graph.updateFromCandidates(nextA, 2_000, 101);
  assert.deepEqual([...graph.dirtyHwnds], [101]);
  assert.equal(graph.dirtyHwnds.has(202), false);

  const after = graph.listActive(2_000);
  const afterById = new Map(after.map((object) => [object.objectId, object]));
  assert.equal(after.length, 400);
  assert.equal(afterById.has('w101:n198'), false);
  assert.ok(afterById.has('w101:new'));

  // Window B was not dirty: the recompute must not rebuild its relation objects.
  for (const oldB of bBefore) {
    const freshB = afterById.get(oldB.objectId);
    assert.ok(freshB);
    assert.equal(freshB.relations, oldB.relations,
      'window B relation object was rebuilt: ' + oldB.objectId);
    assert.deepEqual(freshB.box, oldB.box);
  }
  // Window A was dirty: every surviving node got a fresh relation object.
  for (const oldA of before) {
    if (oldA.hwnd !== 101) continue;
    const freshA = afterById.get(oldA.objectId);
    if (!freshA) continue;
    assert.notEqual(freshA.relations, oldA.relations, 'window A relation object was not rebuilt: ' + oldA.objectId);
  }
  assert.equal(graph.dirtyHwnds.size, 0);

  const oracleA = bruteWindowRelations(nextA.map((candidate) => ({ id: candidate.id, hwnd: 101, box: candidate.box })));
  for (const [id, relations] of oracleA) {
    assert.deepEqual(afterById.get(id)!.relations, relations, id);
  }
  const oracleB = bruteWindowRelations(b.map((candidate) => ({ id: candidate.id, hwnd: 202, box: candidate.box })));
  for (const [id, relations] of oracleB) {
    assert.deepEqual(afterById.get(id)!.relations, relations, id);
  }
});

test('queryCrossWindowRelations exposes explicit cross-window edges without mutating default relations', () => {
  const graph = new SpatialObjectGraph(60_000);
  graph.updateFromCandidates([
    { id: 'a:box', kind: 'uia.Button', label: 'A box', box: { x: 20, y: 20, width: 30, height: 30 } },
    { id: 'a:far', kind: 'uia.Button', label: 'A far', box: { x: 120, y: 20, width: 30, height: 30 } },
  ], 1_000, 1);
  graph.updateFromCandidates([
    // b:panel encloses the A boxes; b:button sits to their left.
    { id: 'b:panel', kind: 'uia.Window', label: 'B panel', box: { x: 0, y: 0, width: 500, height: 200 } },
    { id: 'b:button', kind: 'uia.Button', label: 'B button', box: { x: -80, y: 20, width: 30, height: 30 } },
  ], 1_000, 2);

  const before = graph.listActive(1_000);
  const byId = new Map(before.map((object) => [object.objectId, object]));
  assert.equal(byId.get('a:box')!.relations.nearest, 'a:far');
  assert.equal(byId.get('a:box')!.relations.insideOf, undefined);
  for (const object of before) {
    for (const kind of RELATION_KEYS) {
      const targetId = object.relations[kind];
      if (!targetId) continue;
      assert.equal(byId.get(targetId)!.hwnd, object.hwnd);
    }
  }

  const cross: readonly CrossWindowSpatialRelation[] = graph.queryCrossWindowRelations(1_000);
  const hasEdge = (objectId: string, relation: string, otherObjectId: string): boolean =>
    cross.some((edge) => edge.objectId === objectId && edge.relation === relation && edge.otherObjectId === otherObjectId);
  assert.ok(hasEdge('a:box', 'insideOf', 'b:panel'));
  assert.ok(hasEdge('a:box', 'nearest', 'b:button'));
  assert.ok(hasEdge('a:box', 'leftOf', 'b:button'));
  assert.ok(hasEdge('b:button', 'rightOf', 'a:box'));
  assert.ok(hasEdge('b:panel', 'leftOf', 'a:far'));
  assert.ok(hasEdge('a:far', 'insideOf', 'b:panel'));
  for (const edge of cross) {
    assert.notEqual(edge.hwnd, edge.otherHwnd);
    assert.ok(byId.has(edge.objectId) && byId.has(edge.otherObjectId));
  }
  // Explicit query does not leak same-window pairs either.
  assert.equal(cross.some((edge) => edge.objectId === 'a:box' && edge.otherObjectId === 'a:far'), false);
  const nearestEdge = cross.find((edge) => edge.objectId === 'a:box' && edge.relation === 'nearest');
  assert.equal(nearestEdge?.otherObjectId, 'b:button');
  assert.equal(Math.round(nearestEdge!.distance ?? -1), 100);
  assert.equal(new Set(cross.map((edge) => edge.objectId + '|' + edge.relation)).size, cross.length);

  // The explicit cross-window query is read-only: cached per-window relations are unchanged.
  const after = graph.listActive(1_000);
  for (const old of before) {
    assert.equal(after.find((object) => object.objectId === old.objectId)!.relations, old.relations);
  }
});

function mixedDenseCandidates(): SceneCandidate[] {
  const out: SceneCandidate[] = [
    { id: 'm:root', kind: 'uia.Window', label: 'root', box: { x: 0, y: 0, width: 2000, height: 1400 } },
  ];
  let seed = 20261225;
  const next = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  // Fractional jittered boxes: 14 columns x 10 rows.
  for (let i = 0; i < 140; i++) {
    const col = i % 14;
    const row = Math.floor(i / 14);
    out.push({
      id: 'm:g' + i,
      kind: 'ocr.word',
      label: 'g' + i,
      box: {
        x: 40 + col * 110 + Math.round(next() * 25) / 10,
        y: 40 + row * 80 + Math.round(next() * 25) / 10,
        width: 30 + Math.round(next() * 40) / 10,
        height: 20 + Math.round(next() * 20) / 10,
      },
    });
  }
  // Two equal-area containers containing the same leaves: insideOf tie -> earlier insertion wins.
  out.push({ id: 'm:tie-a', kind: 'uia.Pane', label: 'tieA', box: { x: 1500, y: 200, width: 400, height: 200 } });
  out.push({ id: 'm:tie-b', kind: 'uia.Pane', label: 'tieB', box: { x: 1500, y: 200, width: 400, height: 200 } });
  out.push({ id: 'm:tie-leaf', kind: 'uia.Button', label: 'tie leaf', box: { x: 1600, y: 250, width: 50, height: 30 } });
  out.push({ id: 'm:tie-leaf-2', kind: 'uia.Button', label: 'tie leaf 2', box: { x: 1700, y: 300, width: 20, height: 20 } });
  // Identical centres: centre distance 0 must never become a relation candidate.
  out.push({ id: 'm:dup-a', kind: 'uia.Button', label: 'dupA', box: { x: 1800, y: 1100, width: 20, height: 20 } });
  out.push({ id: 'm:dup-b', kind: 'uia.Button', label: 'dupB', box: { x: 1800, y: 1100, width: 20, height: 20 } });
  // Four cardinal neighbours at equal distance from one centre.
  out.push({ id: 'm:tie-center', kind: 'uia.Button', label: 'centre', box: { x: 990, y: 990, width: 20, height: 20 } });
  out.push({ id: 'm:tie-left', kind: 'uia.Button', label: 'left', box: { x: 900, y: 990, width: 20, height: 20 } });
  out.push({ id: 'm:tie-right', kind: 'uia.Button', label: 'right', box: { x: 1080, y: 990, width: 20, height: 20 } });
  out.push({ id: 'm:tie-above', kind: 'uia.Button', label: 'above', box: { x: 990, y: 900, width: 20, height: 20 } });
  out.push({ id: 'm:tie-below', kind: 'uia.Button', label: 'below', box: { x: 990, y: 1080, width: 20, height: 20 } });
  return out;
}

test('dense grid index matches brute-force relation semantics for ties, duplicate centres and containment', () => {
  const candidates = mixedDenseCandidates();
  assert.ok(candidates.length > 100, 'must exercise the dense-window path');
  const graph = new SpatialObjectGraph(60_000);
  graph.updateFromCandidates(candidates, 1_000, 77);
  const active = graph.listActive(1_000);
  assert.equal(active.length, candidates.length);

  const oracle = bruteWindowRelations(candidates.map((candidate) => ({ id: candidate.id, hwnd: 77, box: candidate.box })));
  const byId = new Map(active.map((object) => [object.objectId, object]));
  for (const object of active) {
    assert.deepEqual(object.relations, oracle.get(object.objectId), object.objectId);
  }

  const centre = byId.get('m:tie-center')!;
  assert.equal(centre.relations.nearest, 'm:tie-left');
  assert.equal(centre.relations.leftOf, 'm:tie-left');
  assert.equal(centre.relations.rightOf, 'm:tie-right');
  assert.equal(centre.relations.above, 'm:tie-above');
  assert.equal(centre.relations.below, 'm:tie-below');

  // Equal-area containers tie on area: the first-inserted one must win for both leaves.
  assert.equal(byId.get('m:tie-leaf')!.relations.insideOf, 'm:tie-a');
  assert.equal(byId.get('m:tie-leaf-2')!.relations.insideOf, 'm:tie-a');
  assert.equal(byId.get('m:tie-a')!.relations.insideOf, 'm:root');
  assert.equal(byId.get('m:tie-b')!.relations.insideOf, 'm:root');
  // Duplicate centres cannot relate to each other (distance 0 is excluded).
  assert.notEqual(byId.get('m:dup-a')!.relations.nearest, 'm:dup-b');
  assert.notEqual(byId.get('m:dup-b')!.relations.nearest, 'm:dup-a');

  assert.ok(graph.lastRelationPairChecks < (candidates.length * (candidates.length - 1)) / 2,
    'dense recompute should not be quadratic, checks=' + graph.lastRelationPairChecks);
});

test('dense column layout skips impossible left/right cones instead of scanning quadratically', () => {
  const candidates: SceneCandidate[] = [];
  for (let i = 0; i < 150; i++) {
    candidates.push({
      id: 'col:' + i, kind: 'uia.ListItem', label: 'row ' + i,
      box: { x: 50, y: 50 + i * 48, width: 200, height: 28 },
    });
  }
  const graph = new SpatialObjectGraph(60_000);
  graph.updateFromCandidates(candidates, 1_000, 9);
  const active = graph.listActive(1_000);
  const oracle = bruteWindowRelations(candidates.map((candidate) => ({ id: candidate.id, hwnd: 9, box: candidate.box })));
  for (const object of active) {
    assert.deepEqual(object.relations, oracle.get(object.objectId), object.objectId);
    assert.equal(object.relations.leftOf, undefined);
    assert.equal(object.relations.rightOf, undefined);
  }
  // All 150 centres share one x, so no leftOf/rightOf candidate exists anywhere.
  // The cone precheck must skip those two searches rather than scan all 150 nodes per row.
  assert.ok(graph.lastRelationPairChecks < 5_000,
    'column layout should stay sub-quadratic, checks=' + graph.lastRelationPairChecks);
});
