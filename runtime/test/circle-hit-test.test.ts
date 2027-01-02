import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CIRCLE_HIT_TEST_PROTOCOL,
  circleToObjectHitTest,
  collectCircleHitCandidates,
  hitTestCircle,
  hitTestCircleFromObserve,
  normalizeCircleStroke,
  pointInPolygon,
  polygonRectIntersectionArea,
} from '../src/index.js';

type Pt = { x: number; y: number };
type Box = { x: number; y: number; width: number; height: number };

const box = (x: number, y: number, width: number, height: number): Box => ({ x, y, width, height });
const pts = (...pairs: Array<[number, number]>): Pt[] => pairs.map(([x, y]) => ({ x, y }));
const square = (x: number, y: number, width: number, height = width): Pt[] => pts(
  [x, y], [x + width, y], [x + width, y + height], [x, y + height],
);

function circlePolygon(cx: number, cy: number, radius: number, steps = 64): Pt[] {
  return Array.from({ length: steps }, (_, i) => {
    const angle = (i / steps) * Math.PI * 2;
    return { x: cx + Math.cos(angle) * radius, y: cy + Math.sin(angle) * radius };
  });
}

test('circle hit-test: free closed and semi-closed strokes normalize deterministically', () => {
  const semi = normalizeCircleStroke(square(0, 0, 100));
  assert.ok(semi);
  assert.equal(semi.closed, false);
  assert.equal(semi.autoClosed, true);
  assert.equal(semi.points.length, 4);
  assert.deepEqual(semi.bounds, box(0, 0, 100, 100));
  assert.equal(semi.area, 10000);
  assert.deepEqual(semi.centroid, { x: 50, y: 50 });

  const closed = normalizeCircleStroke({ points: [...square(0, 0, 100), { x: 0, y: 0 }], closed: false });
  assert.ok(closed);
  assert.equal(closed.closed, true, 'coincident endpoints are already closed');
  assert.equal(closed.autoClosed, false);
  assert.equal(closed.points.length, 4, 'the repeated closing vertex is removed');

  const flat = normalizeCircleStroke([0, 0, 100, 0, 100, 100, 0, 100]);
  assert.ok(flat);
  assert.deepEqual(flat.points, semi.points, 'flat [x0,y0,x1,y1,...] polylines match point objects');

  const wrapped = normalizeCircleStroke({ stroke: square(0, 0, 100), closed: true });
  assert.ok(wrapped);
  assert.equal(wrapped.closed, true);
  assert.equal(wrapped.autoClosed, false);
  assert.equal(wrapped.area, 10000);

  assert.equal(normalizeCircleStroke(pts([0, 0], [1, 1], [2, 2])), null, 'zero-area collinear strokes fail closed');
  assert.equal(normalizeCircleStroke(pts([0, 0], [1, 1])), null);
  assert.equal(normalizeCircleStroke([0, 0, 1, 0, 1, 1, 0]), null, 'odd flat lists are rejected');
  assert.equal(normalizeCircleStroke([0, 0, 1, 0, 1, 1, 0, Number.NaN]), null);
  assert.equal(normalizeCircleStroke(pts([0, 0], [10, 0], [20, 0])), null);
  assert.equal(normalizeCircleStroke('not-a-stroke'), null);
});

test('circle hit-test: polygon rectangle overlap and point-in-polygon are exact on simple shapes', () => {
  const squarePts = square(0, 0, 100);
  assert.equal(polygonRectIntersectionArea(squarePts, box(50, 50, 100, 100)), 2500);
  assert.equal(polygonRectIntersectionArea(squarePts, box(25, 25, 50, 50)), 2500);
  assert.equal(polygonRectIntersectionArea(squarePts, box(500, 500, 10, 10)), 0);
  const triangle = pts([0, 0], [100, 0], [0, 100]);
  assert.equal(polygonRectIntersectionArea(triangle, box(50, 0, 100, 100)), 1250);
  assert.equal(polygonRectIntersectionArea(squarePts, box(0, 0, 0, 10)), 0, 'invalid rect is zero area');

  assert.equal(pointInPolygon(squarePts, { x: 50, y: 50 }), true);
  assert.equal(pointInPolygon(squarePts, { x: 50, y: 0 }), true, 'boundary counts as inside');
  assert.equal(pointInPolygon(squarePts, { x: 150, y: 50 }), false);
  assert.equal(pointInPolygon(pts([0, 0], [1, 1]), { x: 0, y: 0 }), false, 'fewer than 3 vertices is not a polygon');
});

test('circle hit-test: scores by overlap area and center distance, then sorts best first', () => {
  const stroke = circlePolygon(100, 100, 70);
  const candidates = [
    { id: 'target', source: 'uia', kind: 'button', label: 'Target', text: 'Target label', box: box(78, 80, 44, 40) },
    { id: 'edge', source: 'uia', kind: 'button', label: 'Edge', box: box(158, 90, 20, 20) },
    { id: 'outside', source: 'uia', kind: 'button', label: 'Outside', box: box(300, 300, 20, 20) },
    { box: box(100, 100, 10, 10) },
    { id: 'bad-box', box: box(100, 100, 0, 10) },
  ];
  const result = hitTestCircle(stroke, candidates, { maxHits: 1, maxContextChars: 6 });
  assert.equal(result.protocol, CIRCLE_HIT_TEST_PROTOCOL);
  assert.ok(result.stroke);
  assert.equal(result.evaluated, 3);
  assert.equal(result.ignored, 2);
  assert.equal(result.matched, 2);
  assert.equal(result.truncated, true);
  assert.equal(result.hits.length, 1);
  assert.equal(result.selected, result.hits[0]);
  assert.equal(result.fallback, null);

  const hit = result.selected!;
  assert.equal(hit.reference.id, 'target');
  assert.equal(hit.reference.source, 'uia');
  assert.equal(hit.reference.kind, 'button');
  assert.equal(hit.reference.label, 'Target');
  assert.equal(hit.containsCenter, true);
  assert.ok(hit.overlapArea > 0);
  assert.equal(hit.overlapRatio, 1);
  assert.equal(hit.score, 1);
  assert.equal(hit.contextSlice.textTruncated, true);
  assert.equal(hit.contextSlice.text, 'Target');
  assert.equal(hit.contextSlice.textLength, 12);

  const all = hitTestCircle(stroke, candidates);
  assert.deepEqual(all.hits.map((entry) => entry.reference.id), ['target', 'edge']);
  assert.ok(all.hits[0]!.score > all.hits[1]!.score);
  assert.ok(all.hits[0]!.overlapArea > all.hits[1]!.overlapArea);
  assert.equal(circleToObjectHitTest, hitTestCircle);
});

test('circle hit-test: equal overlap uses center distance, then stable id tie-breaks', () => {
  const result = hitTestCircle(square(0, 0, 300), [
    { id: 'b', label: 'b', box: box(200, 100, 100, 100) },
    { id: 'a', label: 'a', box: box(100, 100, 100, 100) },
    { id: 'far', label: 'far', box: box(900, 100, 100, 100) },
  ]);
  assert.deepEqual(result.hits.map((entry) => entry.reference.id), ['a', 'b']);
  assert.equal(result.hits[0]!.overlapArea, result.hits[1]!.overlapArea);
  assert.ok(result.hits[0]!.centerDistance < result.hits[1]!.centerDistance);
  assert.ok(result.hits[0]!.score > result.hits[1]!.score);

  const tied = hitTestCircle(square(0, 0, 100), [
    { id: 'b', box: box(10, 10, 20, 20) },
    { id: 'a', box: box(10, 10, 20, 20) },
  ]);
  assert.deepEqual(tied.hits.map((entry) => entry.reference.id), ['a', 'b']);
  assert.equal(tied.hits[0]!.score, tied.hits[1]!.score);
  assert.equal(tied.hits[0]!.centerDistance, tied.hits[1]!.centerDistance);
});

test('circle hit-test: context slices are bounded and keep untrusted provenance', () => {
  const longText = 'x'.repeat(300);
  const result = hitTestCircle(square(0, 0, 100), [{
    id: 'text-1', source: 'ocr', kind: 'text', label: 'Note', text: '  ' + longText + '  ',
    box: box(25, 25, 50, 50), hwnd: 77, untrusted: true,
  }], { maxContextChars: 16 });
  assert.equal(result.hits.length, 1);
  const hit = result.hits[0]!;
  assert.equal(hit.contextSlice.id, 'text-1');
  assert.equal(hit.contextSlice.text, 'x'.repeat(16));
  assert.equal(hit.contextSlice.textLength, 300);
  assert.equal(hit.contextSlice.textTruncated, true);
  assert.equal(hit.contextSlice.untrusted, true);
  assert.equal(hit.reference.untrusted, true);
  assert.equal(hit.reference.hwnd, 77);
  assert.equal(hit.reference.label, 'Note');
  assert.deepEqual(hit.contextSlice.box, box(25, 25, 50, 50));
});

test('circle hit-test: pixel-region fallback is the clipped stroke bounding box', () => {
  const stroke = square(0, 0, 100);
  const empty = hitTestCircle(stroke, []);
  assert.equal(empty.hits.length, 0);
  assert.equal(empty.selected, null);
  assert.equal(empty.fallback?.kind, 'pixel_region');
  assert.equal(empty.fallback?.source, 'stroke_bounds');
  assert.equal(empty.fallback?.reason, 'no_structured_candidates');
  assert.deepEqual(empty.fallback?.box, box(0, 0, 100, 100));
  assert.deepEqual(empty.fallback?.strokeBounds, box(0, 0, 100, 100));
  assert.equal(empty.fallback?.clipped, false);
  assert.equal(empty.fallback?.area, 10000);

  const missed = hitTestCircle(stroke, [{ id: 'far', box: box(500, 500, 10, 10) }]);
  assert.equal(missed.matched, 0);
  assert.equal(missed.evaluated, 1);
  assert.equal(missed.fallback?.reason, 'no_structured_hit');

  const clipped = hitTestCircle(stroke, [], { viewport: box(25, 25, 50, 50) });
  assert.deepEqual(clipped.fallback?.box, box(25, 25, 50, 50));
  assert.equal(clipped.fallback?.clipped, true);
  assert.equal(clipped.fallback?.area, 2500);
  assert.deepEqual(clipped.fallback?.strokeBounds, box(0, 0, 100, 100));

  const outsideViewport = hitTestCircle(stroke, [], { viewport: box(500, 500, 10, 10) });
  assert.equal(outsideViewport.fallback, null, 'no pixel fallback when the stroke is outside the viewport');

  const invalidOnly = hitTestCircle(stroke, [{ id: 'no-box' }, null]);
  assert.equal(invalidOnly.ignored, 2);
  assert.equal(invalidOnly.evaluated, 0);
  assert.equal(invalidOnly.fallback?.reason, 'no_structured_candidates');

  const invalidStroke = hitTestCircle(pts([0, 0], [1, 1], [2, 2]), [{ id: 'x', box: box(0, 0, 10, 10) }]);
  assert.equal(invalidStroke.stroke, null);
  assert.equal(invalidStroke.hits.length, 0);
  assert.equal(invalidStroke.fallback, null);
  assert.equal(invalidStroke.ignored, 1);
  assert.equal(invalidStroke.truncated, false);
});

test('circle hit-test: observe boxes from spatial, focus, spotlight and overlays are collected and hit', () => {
  const observe = {
    focus: { resolvedCandidate: { id: 'scene-1', kind: 'button', label: 'Send', box: box(10, 10, 40, 20), text: 'send text' } },
    spatialObjects: [
      { objectId: 'sp-1', source: 'uia', kind: 'button', label: 'Submit', box: box(100, 10, 50, 30), text: 'Submit form', hwnd: 42 },
    ],
    spotlight: {
      fovea: {
        texts: [{ id: 'txt-1', text: 'hello world', box: box(200, 10, 80, 20), untrusted: true }],
        controls: [{ id: 'ctl-1', role: 'button', name: 'Open', supportedPatterns: [], box: box(10, 100, 60, 30), untrusted: true }],
      },
      parafovea: {
        landmarks: [{ id: 'lm-1', role: 'checkbox', label: 'Remember me', box: box(100, 100, 80, 20) }],
        window: { hwnd: 100, title: 'My Window', app: 'App', box: box(300, 300, 200, 100) },
      },
    },
    activeOverlays: [
      { id: 'ov-1', op: 'upsert', kind: 'text', rect: box(20, 20, 30, 10), content: 'Overlay text', anchor: { hwnd: 123, rect: box(0, 0, 500, 500) } },
      { id: 'handle-1', kind: 'text', rect: box(500, 10, 20, 20) },
    ],
  };
  const candidates = collectCircleHitCandidates(observe);
  assert.equal(candidates.length, 8);
  const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  assert.equal(byId.get('sp-1')?.source, 'uia');
  assert.equal(byId.get('sp-1')?.text, 'Submit form');
  assert.equal(byId.get('sp-1')?.hwnd, 42);
  assert.equal(byId.get('txt-1')?.untrusted, true);
  assert.equal(byId.get('ctl-1')?.kind, 'button');
  assert.equal(byId.get('ctl-1')?.untrusted, true);
  assert.equal(byId.get('lm-1')?.kind, 'checkbox');
  assert.equal(byId.get('window:100')?.source, 'window');
  assert.equal(byId.get('window:100')?.label, 'My Window');
  assert.equal(byId.get('ov-1')?.source, 'overlay');
  assert.equal(byId.get('ov-1')?.text, 'Overlay text');
  assert.equal(byId.get('ov-1')?.hwnd, 123);
  assert.equal(byId.get('handle-1')?.kind, 'text');

  const selected = hitTestCircleFromObserve(square(95, 5, 60), observe);
  assert.equal(selected.selected?.reference.id, 'sp-1');
  assert.equal(selected.selected?.contextSlice.text, 'Submit form');
  assert.equal(selected.hits.length, 1, 'only the spatially intersecting box is a hit');

  const textHit = hitTestCircleFromObserve(square(195, 5, 90, 30), observe);
  assert.equal(textHit.selected?.reference.id, 'txt-1');
  assert.equal(textHit.selected?.contextSlice.untrusted, true);
  assert.equal(textHit.selected?.reference.source, 'spotlight_text');
});

test('circle hit-test: duplicate observe boxes are deduplicated by id+geometry', () => {
  const observe = {
    spatialObjects: [{ objectId: 'same', source: 'uia', kind: 'button', label: 'Same', box: box(10, 10, 20, 20) }],
    spotlight: { fovea: { controls: [{ id: 'same', role: 'button', name: 'Same', box: box(10, 10, 20, 20) }] } },
  };
  const candidates = collectCircleHitCandidates(observe);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0]!.source, 'uia', 'first collected source wins for an identical id+box');
});
