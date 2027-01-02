import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONNECTOR_CHROME,
  CONNECTOR_PRIMITIVE_PROTOCOL,
  ConnectorPrimitiveError,
  connectorSvgMarkup,
  planConnector,
  resolveConnectorAnchor,
} from '../src/web-mv3/index.js';
import { planWebMv3OcclusionPlacement, solvePerceptualContrast } from '../src/index.js';
import { makeBlock, makeSnapshot } from './web-mv3-fixture.js';

const RECT = { x: 100, y: 80, width: 240, height: 80 } as const;

function placementFixture() {
  const block = makeBlock({ ref: 'w2', selector: '#target', text: 'Placement anchor', rect: RECT });
  const snapshot = makeSnapshot({ documentKey: 'web:7:connector-test', blocks: [block] });
  const placement = planWebMv3OcclusionPlacement(snapshot, 'w2', { width: 160, height: 44 }, { preferredEdges: ['right', 'left'] });
  assert.ok(placement);
  assert.equal(placement.ok, true);
  return { placement, block };
}

test('connector anchors: rect-edge / point / text-baseline and edge extensions are independent', () => {
  const right = resolveConnectorAnchor({ kind: 'rect-edge', rect: RECT, edge: 'right', align: 'center', offset: 12 });
  assert.deepEqual(right.point, { x: 352, y: 120 });
  assert.deepEqual(right.normal, { x: 1, y: 0 });

  const topStart = resolveConnectorAnchor({ kind: 'rect-edge', rect: RECT, edge: 'top', align: 'start', offset: 3 });
  assert.deepEqual(topStart.point, { x: 100, y: 77 });
  const bottomEnd = resolveConnectorAnchor({ kind: 'rect-edge', rect: RECT, edge: 'bottom', align: 'end' });
  assert.deepEqual(bottomEnd.point, { x: 340, y: 160 });

  const point = resolveConnectorAnchor({ kind: 'point', x: 42, y: 24, nx: 3, ny: 4 });
  assert.deepEqual(point.point, { x: 42, y: 24 });
  assert.equal(point.edge, null);
  assert.ok(Math.abs(point.normal!.x - 0.6) < 1e-9 && Math.abs(point.normal!.y - 0.8) < 1e-9);

  const baseline = resolveConnectorAnchor({ kind: 'text-baseline', rect: RECT, align: 'start', baselineRatio: 0.75, offsetY: 2 });
  assert.deepEqual(baseline.point, { x: 100, y: 142 });
  assert.equal(baseline.kind, 'text-baseline');
});

test('connector target consumes the zero-occlusion placement landing rect and attaches to its nearest edge', () => {
  const { placement, block } = placementFixture();
  const plan = planConnector({
    anchor: { kind: 'rect-edge', rect: block.rect, edge: 'right', align: 'center' },
    target: placement,
    path: 'straight',
  });
  assert.equal(plan.protocol, CONNECTOR_PRIMITIVE_PROTOCOL);
  assert.equal(plan.target.kind, 'placement');
  assert.equal(plan.target.placement, placement);
  assert.equal(plan.target.placementOk, true);
  assert.equal(plan.target.edge, 'left');
  assert.deepEqual(plan.target.rect, placement.rect);
  assert.equal(plan.path.start.x, block.rect.x + block.rect.width);
  assert.equal(plan.path.end.x, placement.rect.x);
  assert.equal(plan.path.end.y, placement.rect.y + placement.rect.height / 2);

  const viaRect = planConnector({ anchor: { kind: 'rect-edge', rect: RECT, edge: 'right' }, target: { kind: 'rect', rect: placement.rect, edge: 'nearest' } });
  assert.equal(viaRect.target.kind, 'rect');
  assert.equal(viaRect.target.edge, 'left');

  const explicit = planConnector({ anchor: { kind: 'rect-edge', rect: block.rect, edge: 'right' }, target: { kind: 'placement', placement, edge: 'bottom', align: 'start' } });
  assert.equal(explicit.target.kind, 'placement');
  assert.equal(explicit.target.edge, 'bottom');
  assert.equal(explicit.target.point.x, placement.rect.x);
  assert.equal(explicit.target.point.y, placement.rect.y + placement.rect.height);
});

test('connector straight path extends from the original rect edge without a style-specific branch', () => {
  const plan = planConnector({
    anchor: { kind: 'rect-edge', rect: RECT, edge: 'right', align: 'center', offset: 12 },
    target: { kind: 'point', x: 500, y: 240 },
    path: 'straight',
    stroke: { style: 'solid', width: 2.5, color: '#0f766e' },
  });
  assert.equal(plan.path.kind, 'straight');
  assert.deepEqual(plan.path.start, { x: 352, y: 120 });
  assert.deepEqual(plan.path.end, { x: 500, y: 240 });
  assert.equal(plan.path.d, 'M352 120 L500 240');
  assert.ok(plan.path.samplePoints.length >= 2);
  assert.equal(plan.stroke.d, plan.stroke.centerlineD);
  assert.equal(plan.stroke.render, 'vector');
  assert.equal(plan.stroke.paint, 'stroke');
});

test('connector elbow path supports orthogonal waypoints, rounded corners and bracket/parenthesis composition via params', () => {
  const automatic = planConnector({
    anchor: { kind: 'point', x: 10, y: 20 },
    target: { kind: 'point', x: 260, y: 180 },
    path: { kind: 'elbow', orientation: 'horizontal-first', cornerRadius: 8 },
  });
  assert.deepEqual(automatic.path.points.map((p) => [p.x, p.y]), [[10, 20], [260, 20], [260, 180]]);
  assert.ok(automatic.path.d.includes(' Q260 20 '));
  assert.ok(automatic.path.d.startsWith('M10 20'));

  const vertical = planConnector({
    anchor: { kind: 'point', x: 10, y: 20 },
    target: { kind: 'point', x: 260, y: 180 },
    path: { kind: 'elbow', orientation: 'vertical-first' },
  });
  assert.deepEqual(vertical.path.points.map((p) => [p.x, p.y]), [[10, 20], [10, 180], [260, 180]]);

  const bracket = planConnector({
    anchor: { kind: 'rect-edge', rect: RECT, edge: 'right', align: 'center', offset: 12 },
    target: { kind: 'point', x: 500, y: 120 },
    path: {
      kind: 'elbow',
      cornerRadius: 4,
      via: [
        { from: 'anchor', dx: 0, dy: -80 },
        { from: 'anchor', dx: 14, dy: -80 },
        { from: 'anchor', dx: 14, dy: 48 },
        { from: 'anchor', dx: 0, dy: 48 },
      ],
    },
  });
  assert.equal(bracket.path.kind, 'elbow');
  assert.deepEqual(bracket.path.points.map((p) => [p.x, p.y]), [[352, 120], [352, 40], [366, 40], [366, 168], [352, 168], [500, 168], [500, 120]]);
  const guide = bracket.path.points;
  for (let i = 1; i < guide.length; i += 1) {
    assert.ok(guide[i]!.x === guide[i - 1]!.x || guide[i]!.y === guide[i - 1]!.y, 'bracket via vertices stay orthogonal');
  }
  assert.ok(bracket.path.d.includes(' Q'));
});

test('connector bezier supports curvature/control params and produces sampled centreline data', () => {
  const bend = planConnector({
    anchor: { kind: 'point', x: 100, y: 100 },
    target: { kind: 'point', x: 300, y: 100 },
    path: { kind: 'bezier', bend: 30 },
  });
  assert.equal(bend.path.kind, 'bezier');
  assert.equal(bend.path.points.length, 4);
  assert.equal(bend.path.d.slice(0, 2), 'M1');
  assert.ok(bend.path.d.includes(' C'));
  assert.ok(Math.abs(bend.path.points[1]!.y - 140) < 0.01);
  assert.equal(bend.path.samplePoints[0]!.x, 100);
  assert.equal(bend.path.samplePoints[bend.path.samplePoints.length - 1]!.x, 300);
  assert.ok(bend.path.samplePoints.length >= 16);
  assert.ok(Math.abs(bend.path.samplePoints[Math.floor(bend.path.samplePoints.length / 2)]!.y - 130) < 0.05);

  const controls = planConnector({
    anchor: { kind: 'point', x: 0, y: 0 },
    target: { kind: 'point', x: 100, y: 0 },
    path: { kind: 'bezier', controlPoints: [{ x: 30, y: -40 }, { x: 70, y: 40 }] },
  });
  assert.deepEqual(controls.path.points[1], { x: 30, y: -40 });
  assert.deepEqual(controls.path.points[2], { x: 70, y: 40 });
});

test('connector stroke styles, widths, colours and dash shapes are independent dimensions', () => {
  const base = {
    anchor: { kind: 'point' as const, x: 0, y: 0 },
    target: { kind: 'point' as const, x: 100, y: 0 },
    path: 'straight' as const,
  };
  const solid = planConnector({ ...base, stroke: { style: 'solid', width: 3, color: '#111827', opacity: 0.8, lineCap: 'butt' } });
  const dashed = planConnector({ ...base, stroke: { style: 'dashed', width: 3 } });
  const dotted = planConnector({ ...base, stroke: { style: 'dotted', width: 3, dashPattern: [0.3, 6] } });
  assert.equal(solid.stroke.style, 'solid');
  assert.equal(solid.stroke.dashArray, null);
  assert.equal(solid.stroke.width, 3);
  assert.equal(solid.stroke.color, '#111827');
  assert.equal(solid.stroke.colorSource, 'explicit');
  assert.equal(solid.stroke.opacity, 0.8);
  assert.equal(solid.stroke.lineCap, 'butt');
  assert.ok(dashed.stroke.dashArray && dashed.stroke.dashArray.length === 2);
  assert.ok(dashed.stroke.dashArray[0]! > dashed.stroke.dashArray[1]!);
  assert.deepEqual(dotted.stroke.dashArray, [0.3, 6]);
});

test('connector OKLab/OKLCH adaptive contrast reuses solvePerceptualContrast and fails closed', () => {
  const background = [18, 22, 32] as const;
  const expected = solvePerceptualContrast(background, { allowPlate: false });
  assert.ok(expected && expected.ok);
  const plan = planConnector({
    anchor: { kind: 'point', x: 0, y: 0 },
    target: { kind: 'point', x: 100, y: 0 },
    stroke: { style: 'solid', width: 2, background },
  });
  assert.equal(plan.stroke.colorSource, 'oklch-auto');
  assert.deepEqual(plan.stroke.contrast, expected);
  assert.ok(plan.stroke.contrast!.minDeltaE >= plan.stroke.contrast!.targetDeltaE);
  assert.equal(plan.stroke.color, 'rgb(' + expected.foreground.map((v) => Math.round(v * 100) / 100).join(', ') + ')');

  assert.throws(() => planConnector({
    anchor: { kind: 'point', x: 0, y: 0 }, target: { kind: 'point', x: 100, y: 0 },
    stroke: { color: 'auto' },
  }), (error: unknown) => error instanceof ConnectorPrimitiveError && error.code === 'CONNECTOR_INVALID_STROKE');

  assert.throws(() => planConnector({
    anchor: { kind: 'point', x: 0, y: 0 }, target: { kind: 'point', x: 100, y: 0 },
    stroke: { background: [120, 120, 120], contrast: { foregroundCandidates: [[120, 120, 120]] } },
  }), (error: unknown) => error instanceof ConnectorPrimitiveError && error.code === 'CONNECTOR_CONTRAST_UNMET');
});

test('connector markers support optional start/end arrow, open-arrow, dot, diamond and bar shapes', () => {
  const plan = planConnector({
    anchor: { kind: 'point', x: 20, y: 20 },
    target: { kind: 'point', x: 220, y: 20 },
    path: 'straight',
    marker: { start: 'dot', end: 'arrow', size: 10, color: '#dc2626' },
    stroke: { width: 2, color: '#111827' },
  });
  assert.equal(plan.marker.items.length, 2);
  assert.deepEqual(plan.marker.items.map((m) => m.role), ['start', 'end']);
  assert.deepEqual(plan.marker.items.map((m) => m.kind), ['dot', 'arrow']);
  assert.ok(plan.marker.items[0]!.d.includes(' A'));
  assert.ok(plan.marker.items[1]!.d.endsWith(' Z'));
  assert.equal(plan.marker.color, '#dc2626');
  assert.equal(plan.marker.items[1]!.fill, '#dc2626');
  const markerMarkup = connectorSvgMarkup(plan);
  assert.equal((markerMarkup.match(/data-connector-marker=/g) || []).length, 2);
  assert.ok(markerMarkup.includes('></path><path data-connector-marker="start:dot"'));

  const kinds = ['open-arrow', 'diamond', 'bar', 'none'] as const;
  for (const kind of kinds) {
    const m = planConnector({ anchor: { kind: 'point', x: 0, y: 0 }, target: { kind: 'point', x: 100, y: 100 }, marker: { end: kind } });
    assert.equal(m.marker.items.length, kind === 'none' ? 0 : 1);
  }
});

test('connector content slot is borderless, transparent, zero-radius, shadowless and chrome-free', () => {
  const { placement } = placementFixture();
  const plan = planConnector({
    anchor: { kind: 'rect-edge', rect: RECT, edge: 'right' }, target: placement, content: { text: 'Connector annotation', textColor: '#be123c' },
  });
  assert.equal(plan.content.text, 'Connector annotation');
  assert.deepEqual(plan.content.rect, placement.rect);
  assert.equal(plan.content.style.border, 0);
  assert.equal(plan.content.style.borderRadius, 0);
  assert.equal(plan.content.style.boxShadow, 'none');
  assert.equal(plan.content.style.background, 'transparent');
  assert.equal(plan.content.style.outline, 'none');
  assert.equal(plan.content.style.pointerEvents, 'none');
  assert.ok(plan.content.styleText.includes('border:0'));
  assert.ok(plan.content.styleText.includes('box-shadow:none'));
  assert.ok(plan.content.styleText.includes('background:transparent'));
  assert.ok(!plan.content.styleText.includes('border-bottom'));
  assert.equal(plan.content.attributes['data-newtype-connector-content'], '1');
  assert.deepEqual(plan.chrome, CONNECTOR_CHROME);
  assert.equal(CONNECTOR_CHROME.border, 0);
  assert.equal(CONNECTOR_CHROME.background, 'transparent');

  const markup = connectorSvgMarkup(plan);
  assert.ok(markup.startsWith('<svg '));
  assert.ok(markup.includes('data-connector-path="straight"'));
  assert.ok(!markup.includes('<rect'));
  assert.ok(!markup.includes('<filter'));
  assert.ok(!markup.includes('box-shadow'));
});

test('connector perfect-freehand brush option uses the existing spatial ink outline rather than a duplicate contour', () => {
  const plan = planConnector({
    anchor: { kind: 'point', x: 0, y: 0 }, target: { kind: 'point', x: 140, y: 20 },
    path: { kind: 'bezier', bend: 40 }, stroke: { width: 7, style: 'solid', brush: { thinning: 0, smoothing: 0.4, streamline: 0.4 } },
  });
  assert.equal(plan.stroke.render, 'perfect-freehand');
  assert.equal(plan.stroke.paint, 'fill');
  assert.equal(plan.stroke.dashArray, null);
  assert.ok(plan.stroke.outlinePoints && plan.stroke.outlinePoints.length > 10);
  assert.ok(plan.stroke.d.includes('Q'));
  assert.notEqual(plan.stroke.d, plan.stroke.centerlineD);
  assert.throws(() => planConnector({
    anchor: { kind: 'point', x: 0, y: 0 }, target: { kind: 'point', x: 100, y: 0 }, stroke: { style: 'dashed', brush: true },
  }), (error: unknown) => error instanceof ConnectorPrimitiveError && error.code === 'CONNECTOR_INVALID_STROKE');
});

test('connector rejects malformed dimensions and unknown path kinds', () => {
  assert.throws(() => planConnector({ anchor: { kind: 'nope' } as never, target: { kind: 'point', x: 1, y: 1 } }),
    (error: unknown) => error instanceof ConnectorPrimitiveError && error.code === 'CONNECTOR_INVALID_ANCHOR');
  assert.throws(() => planConnector({ anchor: { kind: 'point', x: 0, y: 0 }, target: { kind: 'point', x: 1, y: 1 }, path: 'zigzag' as never }),
    (error: unknown) => error instanceof ConnectorPrimitiveError && error.code === 'CONNECTOR_INVALID_PATH');
  assert.throws(() => planConnector({ anchor: { kind: 'point', x: 0, y: 0 }, target: { kind: 'point', x: 1, y: 1 }, stroke: { width: -2 } }),
    (error: unknown) => error instanceof ConnectorPrimitiveError && error.code === 'CONNECTOR_INVALID_STROKE');
});

test('connector SVG escapes hostile marker colours and dynamic path/marker data attributes', () => {
  const hostileColor = 'red" onmouseover="alert(1)"<script>alert(2)</script>';
  const plan = planConnector({
    anchor: { kind: 'point', x: 0, y: 0 }, target: { kind: 'point', x: 180, y: 40 }, path: 'straight',
    stroke: { width: 2, color: '#111827' }, marker: { end: 'arrow', color: hostileColor },
  });
  assert.equal(plan.marker.color, hostileColor);
  assert.equal(plan.marker.items[0]!.fill, hostileColor);
  const markup = connectorSvgMarkup(plan);
  assert.ok(markup.includes('fill="red&quot; onmouseover=&quot;alert(1)&quot;&lt;script&gt;alert(2)&lt;/script&gt;"'));
  assert.ok(!markup.includes('<script>'), 'raw script tag must never survive escaping');
  assert.ok(!markup.includes(' onmouseover="'), 'raw attribute break-out must never survive escaping');
  assert.equal((markup.match(/<svg\b/g) || []).length, 1);
  assert.equal((markup.match(/<script\b/gi) || []).length, 0);

  const tamperedCenterline = JSON.parse(JSON.stringify(plan));
  tamperedCenterline.stroke.centerlineD = 'M0 0" onload="alert(3)';
  tamperedCenterline.marker.items[0].d = 'M0 0" onmouseover="alert(4)';
  const tamperedMarkup = connectorSvgMarkup(tamperedCenterline);
  assert.ok(tamperedMarkup.includes('d="M0 0&quot; onload=&quot;alert(3)"'));
  assert.ok(tamperedMarkup.includes('d="M0 0&quot; onmouseover=&quot;alert(4)"'));
  assert.ok(!tamperedMarkup.includes(' onload="alert(3)"'));
  assert.ok(!tamperedMarkup.includes(' onmouseover="alert(4)"'));

  const tamperedBrush = JSON.parse(JSON.stringify(plan));
  tamperedBrush.stroke.render = 'perfect-freehand';
  tamperedBrush.stroke.d = 'M0 0" onfocus="alert(5)';
  const brushMarkup = connectorSvgMarkup(tamperedBrush);
  assert.ok(brushMarkup.includes('d="M0 0&quot; onfocus=&quot;alert(5)"'));
  assert.ok(!brushMarkup.includes(' onfocus="alert(5)"'));
});

test('connector target fails closed when placement.ok is false', () => {
  const { placement, block } = placementFixture();
  const refused = { ...placement, ok: false } as typeof placement;
  const anchor = { kind: 'rect-edge' as const, rect: block.rect, edge: 'right' as const, align: 'center' as const };
  assert.throws(() => planConnector({ anchor, target: refused }),
    (error: unknown) => error instanceof ConnectorPrimitiveError && error.code === 'CONNECTOR_INVALID_TARGET' && /placement\.ok/.test(error.message));
  assert.throws(() => planConnector({ anchor, target: { kind: 'placement', placement: refused } }),
    (error: unknown) => error instanceof ConnectorPrimitiveError && error.code === 'CONNECTOR_INVALID_TARGET');
  assert.throws(() => planConnector({ anchor, target: { placement: refused, edge: 'bottom' } }),
    (error: unknown) => error instanceof ConnectorPrimitiveError && error.code === 'CONNECTOR_INVALID_TARGET');
  assert.doesNotThrow(() => planConnector({ anchor, target: placement }));
});
