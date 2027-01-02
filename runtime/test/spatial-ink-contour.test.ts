import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SPATIAL_INK_CONTOUR_DEFAULTS,
  circleStrokeToLocalDoCurveStep,
  getSpatialInkContour,
  getSpatialInkContourPath,
  localDoOverlayHtml,
  normalizeSpatialInkPoints,
  normalizeCircleStroke,
  resolveSpatialInkContourOptions,
  spatialInkContourToSvgPath,
  validateLocalDoProtocol,
  webMv3CircleLocalDoProtocol,
} from '../src/index.js';

function horizontalLine(pressure: number | undefined, count = 20, spacing = 8) {
  return Array.from({ length: count }, (_, index) => pressure === undefined
    ? [index * spacing, 0] as [number, number]
    : [index * spacing, 0, pressure] as [number, number, number]);
}

function ellipseStroke(cx: number, cy: number, rx: number, ry: number, count = 24) {
  const points = [];
  for (let i = 0; i < count; i += 1) {
    const angle = -Math.PI / 2 + (i * 2 * Math.PI) / count;
    const wobble = 1 + 0.035 * Math.sin(i * 2.7);
    points.push({ x: cx + Math.cos(angle) * rx * wobble, y: cy + Math.sin(angle) * ry * wobble });
  }
  points.push({ ...points[0]! });
  return points;
}

function verticalExtent(outline: readonly (readonly number[])[]): number {
  const ys = outline.map((point) => point[1]!);
  return Math.max(...ys) - Math.min(...ys);
}

test('spatial ink normalization accepts tuple/point/pointer shapes and clamps pressure', () => {
  const normalized = normalizeSpatialInkPoints([
    { x: 1, y: 2, pressure: 2 },
    [3, 4, 0.5],
    { clientX: 5, clientY: 6 },
    [5, 6],
    null,
    { x: Number.NaN, y: 0 },
    { x: 9 },
    [7, 8, -1],
  ]);
  assert.deepEqual(normalized, [[1, 2, 1], [3, 4, 0.5], [5, 6], [7, 8, 0]]);
  assert.deepEqual(normalizeSpatialInkPoints([1, 2]), [[1, 2]], 'a bare tuple is a single point');
  assert.deepEqual(normalizeSpatialInkPoints([1, 2, 0.25]), [[1, 2, 0.25]]);
  assert.deepEqual(normalizeSpatialInkPoints('not points'), []);
  const many = Array.from({ length: 5000 }, (_, i) => ({ x: i, y: i }));
  assert.equal(normalizeSpatialInkPoints(many).length, 4096, 'point count is bounded');
  const resolved = resolveSpatialInkContourOptions({
    size: 999, thinning: 5, smoothing: -2, streamline: 3, simulatePressure: false, last: false, closed: true,
  });
  assert.equal(resolved.size, 64);
  assert.equal(resolved.thinning, 1);
  assert.equal(resolved.smoothing, 0);
  assert.equal(resolved.streamline, 1);
  assert.equal(resolved.simulatePressure, false);
  assert.equal(resolved.last, false);
  assert.equal(resolved.closed, true);
  assert.equal(SPATIAL_INK_CONTOUR_DEFAULTS.size, 10);
});

test('perfect-freehand contours respond to explicit pressure and simulated velocity pressure', () => {
  const light = getSpatialInkContour(horizontalLine(0.1), { size: 20, thinning: 0.8, simulatePressure: false, last: true });
  const heavy = getSpatialInkContour(horizontalLine(0.9), { size: 20, thinning: 0.8, simulatePressure: false, last: true });
  assert.ok(light.length >= 8 && heavy.length >= 8);
  assert.ok(verticalExtent(heavy) > verticalExtent(light) * 2, 'high pressure produces a substantially thicker contour');
  const flatLight = getSpatialInkContour(horizontalLine(0.1), { size: 20, thinning: 0, simulatePressure: false, last: true });
  const flatHeavy = getSpatialInkContour(horizontalLine(0.9), { size: 20, thinning: 0, simulatePressure: false, last: true });
  assert.ok(Math.abs(verticalExtent(flatLight) - verticalExtent(flatHeavy)) < 1e-6, 'thinning=0 ignores pressure');
  const fastSparse = getSpatialInkContour(horizontalLine(undefined, 6, 40), { size: 20, thinning: 0.8, simulatePressure: true, last: true });
  const slowDense = getSpatialInkContour(horizontalLine(undefined, 40, 5), { size: 20, thinning: 0.8, simulatePressure: true, last: true });
  assert.ok(verticalExtent(fastSparse) < verticalExtent(slowDense), 'simulated velocity pressure thins fast sparse samples');
});

test('contours serialize to closed filled smooth SVG path data, never polyline markup', () => {
  const circle = ellipseStroke(300, 200, 110, 70);
  const outline = getSpatialInkContour(circle, { closed: true });
  assert.ok(outline.length >= 16);
  assert.ok(outline.every((point) => Number.isFinite(point[0]) && Number.isFinite(point[1])));
  const path = spatialInkContourToSvgPath(outline);
  assert.ok(path.startsWith('M'));
  assert.ok(path.endsWith('Z'));
  assert.ok(path.includes(' Q '), 'smooth path uses quadratic segments');
  assert.equal(path.includes('L'), false);
  assert.equal(path.includes('NaN') || path.includes('Infinity'), false);
  assert.match(path, /^[MQ0-9eE+., -]+Z$/);
  assert.equal(getSpatialInkContourPath(circle, { closed: true }), path);
  const linear = spatialInkContourToSvgPath(outline, { smooth: false });
  assert.ok(linear.endsWith('Z') && linear.includes(' L'));
  assert.equal(linear.includes('Q'), false);
  assert.match(linear, /^[ML0-9eE+., -]+Z$/);
  assert.deepEqual(getSpatialInkContour([]), []);
  assert.deepEqual(getSpatialInkContour([{ x: Number.NaN, y: 4 }]), []);
  assert.equal(spatialInkContourToSvgPath([]), '');
  assert.equal(getSpatialInkContourPath(null), '');
});

test('localDo curve markup renders a closed filled perfect-freehand path instead of a polyline', () => {
  const points = ellipseStroke(160, 120, 80, 50);
  const curve = {
    stepId: 'ink-curve-1', type: 'curve' as const, points: points.map((p) => ({ x: p.x, y: p.y })),
    closed: true, zIndex: 20, style: { strokeColor: '#2563eb', strokeWidth: 3 },
  };
  const html = localDoOverlayHtml([curve]);
  assert.ok(html.includes('<svg class="newtype-local-do-curve"'));
  assert.ok(html.includes('<path class="newtype-local-do-ink"'));
  assert.equal(html.includes('<polyline'), false);
  assert.equal(html.includes('points="'), false);
  assert.ok(html.includes('data-ink-renderer="perfect-freehand"'));
  assert.ok(html.includes('fill="#2563eb"'));
  assert.ok(html.includes('fill-rule="nonzero"'));
  assert.ok(html.includes('stroke="none"'));
  const dMatch = / d="([^"]+)"/.exec(html);
  assert.ok(dMatch);
  const d = dMatch[1]!;
  assert.ok(d.startsWith('M') && d.endsWith('Z'));
  assert.ok(d.includes(' Q '));
  assert.equal(d.includes('L'), false);
  assert.ok(html.includes('aria-hidden="true"'));
  assert.ok(html.includes('pointer-events:none'));
  const linear = localDoOverlayHtml([{ ...curve, smooth: false }]);
  assert.ok(linear.includes('<path'));
  assert.ok(linear.includes(' L'));
  assert.equal(linear.includes(' Q '), false);
  assert.equal(linear.includes('<polyline'), false);
});

test('captured freehand circle becomes a validated localDo curve carrying the hit reference', () => {
  const stroke = ellipseStroke(310, 224, 190, 60);
  const normalized = normalizeCircleStroke(stroke);
  assert.ok(normalized);
  const step = circleStrokeToLocalDoCurveStep(stroke, {
    stepId: 'circle-ink-1', targetObjectId: 'dom:doc-circle:w2',
  });
  assert.equal(step.type, 'curve');
  assert.equal(step.stepId, 'circle-ink-1');
  assert.equal(step.targetObjectId, 'dom:doc-circle:w2');
  assert.equal(step.closed, true);
  assert.equal(step.points.length, normalized.points.length);
  assert.deepEqual(step.style, { strokeColor: '#2563eb' });
  const protocol = validateLocalDoProtocol(webMv3CircleLocalDoProtocol(step));
  assert.equal(protocol.ok, true, JSON.stringify(protocol));
  const html = localDoOverlayHtml([step]);
  assert.ok(html.includes('<path class="newtype-local-do-ink"'));
  assert.equal(html.includes('<polyline'), false);
  assert.ok(html.includes('data-local-do-target-object-id="dom:doc-circle:w2"'));
  const autoId = circleStrokeToLocalDoCurveStep(stroke);
  assert.equal(autoId.stepId, circleStrokeToLocalDoCurveStep(stroke).stepId);
  assert.ok(autoId.stepId.startsWith('web-circle-ink-'));
  assert.equal(circleStrokeToLocalDoCurveStep(stroke, { smooth: false }).smooth, false);
  assert.throws(() => circleStrokeToLocalDoCurveStep([{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 2 }]));
  assert.throws(() => circleStrokeToLocalDoCurveStep(stroke, { stepId: '   ' }));
});
