import assert from 'node:assert/strict';
import test from 'node:test';
import { SpatialObjectGraph } from '../src/spatial.js';
import { deriveHostRectAffine, mapPointThroughHostRect, rebaseAnnotationsToBounds } from '../src/spatial-patch.js';
import type { Rect } from '../src/index.js';

const box = (x: number, y: number, width: number, height: number): Rect => ({ x, y, width, height });
const candidate = (id: string, rect: Rect) => ({ id, kind: 'uia.button', label: id, box: rect });
const paint = (id: string, rect: Rect) => ({ op: 'upsert' as const, id, rect, kind: 'text' as const, content: id });

test('non-finite, negative, zero-area and overflowing candidate boxes are dropped fail-closed', () => {
  const graph = new SpatialObjectGraph();
  const badBoxes: unknown[] = [
    box(Number.NaN, 0, 10, 10), box(0, Number.POSITIVE_INFINITY, 10, 10),
    box(0, 0, Number.NaN, 10), box(0, 0, 10, Number.NEGATIVE_INFINITY),
    box(0, 0, -10, 10), box(0, 0, 10, -10), box(0, 0, 0, 10), box(0, 0, 10, 0),
    box(1e308, 0, 1e308, 10), box(0, 1e308, 10, 1e308),
    box(0, 0, 1e200, 1e200), null, undefined, [],
  ];
  graph.updateFromCandidates(badBoxes.map((rect, index) => ({ id: 'bad-' + index, kind: 'uia.text', label: 'bad', box: rect })) as never[], 1_000, 1);
  assert.equal(graph.listActive(1_000).length, 0);
  assert.equal(graph.hitTest({ x: 0, y: 0 }, 1, 1_000).length, 0);
  assert.equal(graph.queryRegion(box(0, 0, 10, 10), 1, 1_000).length, 0);

  // Explicit zero coordinates are valid; only non-positive dimensions are rejected.
  graph.updateFromCandidates([candidate('zero-origin', box(0, 0, 10, 10))], 1_000, 1);
  assert.equal(graph.get('zero-origin')?.box.x, 0);
  assert.equal(graph.get('zero-origin')?.box.y, 0);

  const g2 = new SpatialObjectGraph();
  for (let i = 0; i < badBoxes.length; i += 1) {
    g2.updateFromPaint(paint('bad-paint-' + i, badBoxes[i] as Rect), 1_000);
  }
  assert.equal(g2.listActive(1_000).length, 0, 'invalid overlay rects are ignored');
  g2.updateFromPaint(paint('good-paint', box(5, 5, 20, 20)), 1_000);
  assert.equal(g2.get('overlay:good-paint')?.box.width, 20);
});

test('an invalid snapshot candidate evicts the stale same-hwnd object rather than leaving a ghost', () => {
  const graph = new SpatialObjectGraph();
  graph.updateFromCandidates([candidate('same', box(0, 0, 50, 50))], 1_000, 7);
  assert.ok(graph.get('same', 1_000));
  graph.updateFromCandidates([candidate('same', box(0, 0, Number.NaN, 50))], 1_001, 7);
  assert.equal(graph.get('same', 1_001), undefined, 'invalid replacement is absent, not a ghost');
  graph.updateFromCandidates([candidate('fresh', box(1, 2, 3, 4))], 1_002, 7);
  assert.equal(graph.get('fresh', 1_002)?.box.width, 3);
});

test('queryRegion and hitTest reject non-finite/negative/zero-area/overflowing regions and points without mutating state', () => {
  const graph = new SpatialObjectGraph();
  graph.updateFromCandidates([candidate('a', box(0, 0, 100, 100))], 1_000, 11);
  const before = graph.listActive(1_000);
  const badRegions: unknown[] = [
    box(Number.NaN, 0, 10, 10), box(0, Number.POSITIVE_INFINITY, 10, 10),
    box(0, 0, Number.NaN, 10), box(0, 0, 10, Number.NEGATIVE_INFINITY),
    box(0, 0, -10, 10), box(0, 0, 10, -10), box(0, 0, 0, 10), box(0, 0, 10, 0),
    box(1e308, 0, 1e308, 10), box(0, 1e308, 10, 1e308), null, undefined, [],
  ];
  for (const region of badRegions) {
    assert.deepEqual(graph.queryRegion(region as Rect, 11, 1_000), [], 'invalid region ' + String(region));
  }
  for (const point of [{ x: Number.NaN, y: 0 }, { x: 0, y: Number.POSITIVE_INFINITY }, { x: Number.NEGATIVE_INFINITY, y: 0 }, null, undefined, []]) {
    assert.deepEqual(graph.hitTest(point as never, 11, 1_000), [], 'invalid point ' + String(point));
  }
  assert.deepEqual(graph.listActive(1_000), before, 'invalid queries do not mutate the graph');
  assert.equal(graph.queryRegion(box(0, 0, 10, 10), 11, 1_000).length, 1);
  assert.equal(graph.hitTest({ x: 50, y: 50 }, 11, 1_000).length, 1);
  assert.equal(graph.queryRegion(box(0, 0, 10, 10), 11, Number.NaN).length, 1, 'bad nowTs falls back to the last observed clock');
});

test('non-finite timestamps never poison object state; invalid staleAfterMs falls back safely', () => {
  const graph = new SpatialObjectGraph(Number.NaN);
  graph.updateFromCandidates([candidate('t', box(0, 0, 10, 10))], Number.NaN, 3);
  const object = graph.get('t', Number.POSITIVE_INFINITY);
  assert.ok(object);
  assert.equal(Number.isFinite(object?.firstSeenTs), true);
  assert.equal(Number.isFinite(object?.lastSeenTs), true);
  graph.updateFromPaint(paint('p', box(0, 0, 10, 10)), Number.NEGATIVE_INFINITY);
  assert.equal(Number.isFinite(graph.get('overlay:p')?.lastSeenTs), true);
  assert.equal(graph.listActive(Number.NaN).length, 2);
});

test('spatial-patch host-rect scale and point mapping fail closed on zero/non-finite/overflowing transforms', () => {
  const unit = box(0, 0, 1, 1);
  assert.throws(() => deriveHostRectAffine(box(0, 0, 0, 1), unit), /positive-area/i);
  assert.throws(() => deriveHostRectAffine(unit, box(0, 0, 0, 1)), /positive-area/i);
  assert.throws(() => deriveHostRectAffine(box(0, 0, Number.NaN, 1), unit), /finite/i);
  assert.throws(() => deriveHostRectAffine(box(0, 0, 1e-300, 1), box(0, 0, 1e300, 1)), /finite and positive/i);
  assert.throws(() => mapPointThroughHostRect({ x: 2, y: 0 }, unit, box(0, 0, 1e308, 1)), /mapped point must be finite/i);
  assert.throws(() => mapPointThroughHostRect({ x: Number.NaN, y: 0 }, unit, unit), /finite/i);
  assert.throws(() => rebaseAnnotationsToBounds({ annotations: [] } as never, box(0, 0, 0, 10)), /positive area/i);
  const mapped = mapPointThroughHostRect({ x: 0.5, y: 0.5 }, unit, box(10, 20, 2, 4));
  assert.deepEqual(mapped, { x: 11, y: 22 });
});
