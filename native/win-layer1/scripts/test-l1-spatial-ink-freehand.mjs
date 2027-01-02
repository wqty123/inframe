import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createFakeDocument } from '../assets/l1-host/components/tests/test-dom.mjs';
import {
  SPATIAL_INK_STROKE_DEFAULTS,
  createSpatialInkStrokeLayer,
  getSpatialInkStrokeOutline,
  getSpatialInkStrokePath,
  normalizeSpatialInkPoints,
  resolveSpatialInkStrokeOptions,
  spatialInkOutlineToSvgPath,
} from '../assets/l1-host/spatial_ink_freehand.mjs';

const hostJs = readFileSync(new URL('../assets/l1-host/host.js', import.meta.url), 'utf8');
const hostCss = readFileSync(new URL('../assets/l1-host/host.css', import.meta.url), 'utf8');
const protocol = readFileSync(new URL('../assets/l1-host/protocol.md', import.meta.url), 'utf8');
const vendorModule = readFileSync(new URL('../assets/l1-host/vendor/perfect-freehand/index.mjs', import.meta.url), 'utf8');
const vendorLicense = readFileSync(new URL('../assets/l1-host/vendor/perfect-freehand/LICENSE', import.meta.url), 'utf8');
const vendorVersions = JSON.parse(readFileSync(new URL('../assets/l1-host/vendor/versions.json', import.meta.url), 'utf8'));
const notices = readFileSync(new URL('../../../THIRD_PARTY_NOTICES.md', import.meta.url), 'utf8');

function verticalExtent(outline) {
  const ys = outline.map((point) => point[1]);
  return Math.max(...ys) - Math.min(...ys);
}

function horizontalLine(pressure, count = 20, spacing = 8) {
  return Array.from({ length: count }, (_, index) => [index * spacing, 0, pressure]);
}

test('perfect-freehand vendor provenance is MIT, pinned 1.2.3 and locally licensed', () => {
  assert.ok(vendorModule.startsWith('/*! perfect-freehand v1.2.3 | MIT | https://github.com/steveruizok/perfect-freehand'));
  assert.ok(vendorModule.includes('getStrokeOutlinePoints'));
  const digest = createHash('sha256').update(vendorModule).digest('hex');
  assert.equal(digest, vendorVersions.perfect_freehand.sha256);
  assert.equal(vendorVersions.perfect_freehand.version, '1.2.3');
  assert.equal(vendorVersions.perfect_freehand.license, 'MIT');
  assert.equal(vendorVersions.perfect_freehand.path, 'vendor/perfect-freehand/index.mjs');
  assert.match(vendorLicense, /MIT License/);
  assert.match(vendorLicense, /Copyright \(c\) 2021 Stephen Ruiz Ltd/);
  assert.ok(notices.includes('| perfect-freehand | 1.2.3 | MIT |'));
  assert.ok(notices.includes('vendor/perfect-freehand/LICENSE'));
  assert.ok(notices.includes('vendor/perfect-freehand/index.mjs'));
});

test('stroke outline generation returns a finite closed polygon and numeric SVG path', () => {
  const points = horizontalLine(0.6);
  const outline = getSpatialInkStrokeOutline(points, {
    size: 20, thinning: 0.8, simulatePressure: false, last: true,
  });
  assert.ok(outline.length >= 8);
  assert.ok(outline.every((point) => Array.isArray(point) && point.length === 2
    && Number.isFinite(point[0]) && Number.isFinite(point[1])));
  const path = spatialInkOutlineToSvgPath(outline);
  assert.ok(path.startsWith('M'));
  assert.ok(path.endsWith('Z'));
  assert.equal(path.includes('NaN') || path.includes('Infinity'), false);
  assert.ok(path.includes('Q'), 'outline path uses smooth quadratic segments');
  assert.equal(/^[MQ0-9eE+., -]+Z$/.test(path), true);
  assert.equal(getSpatialInkStrokePath(points, { size: 20, thinning: 0.8, simulatePressure: false, last: true }), path);
});

test('explicit pressure thins the outline while thinning=0 ignores pressure', () => {
  const light = getSpatialInkStrokeOutline(horizontalLine(0.1), {
    size: 20, thinning: 0.8, simulatePressure: false, last: true,
  });
  const heavy = getSpatialInkStrokeOutline(horizontalLine(0.9), {
    size: 20, thinning: 0.8, simulatePressure: false, last: true,
  });
  assert.ok(verticalExtent(heavy) > verticalExtent(light) * 2, 'high pressure should be substantially thicker');
  const flatA = getSpatialInkStrokeOutline(horizontalLine(0.1), {
    size: 20, thinning: 0, simulatePressure: false, last: true,
  });
  const flatB = getSpatialInkStrokeOutline(horizontalLine(0.9), {
    size: 20, thinning: 0, simulatePressure: false, last: true,
  });
  assert.ok(Math.abs(verticalExtent(flatA) - verticalExtent(flatB)) < 0.01, 'thinning=0 must have steady width');
});

test('simulated pressure thins faster (sparse) sampled strokes versus dense slow strokes', () => {
  const dense = Array.from({ length: 81 }, (_, index) => [index * 2, 0]);
  const sparse = Array.from({ length: 9 }, (_, index) => [index * 20, 0]);
  const denseOutline = getSpatialInkStrokeOutline(dense, {
    size: 20, thinning: 0.8, simulatePressure: true, last: true,
  });
  const sparseOutline = getSpatialInkStrokeOutline(sparse, {
    size: 20, thinning: 0.8, simulatePressure: true, last: true,
  });
  assert.ok(denseOutline.length > 0 && sparseOutline.length > 0);
  assert.ok(verticalExtent(denseOutline) > verticalExtent(sparseOutline) * 2,
    'dense samples (low velocity) should remain substantially thicker');
  assert.equal(SPATIAL_INK_STROKE_DEFAULTS.simulatePressure, true);
  assert.equal(resolveSpatialInkStrokeOptions({ thinning: 99 }).thinning, 1);
  assert.equal(resolveSpatialInkStrokeOptions({ size: -4 }).size, 0);
});

test('empty, malformed, single-point and repeated degenerate inputs are safe', () => {
  for (const input of [undefined, null, 'nope', 42, {}, [], [null, undefined], [[NaN, 2]], [['x', 1]]]) {
    assert.deepEqual(getSpatialInkStrokeOutline(input), []);
    assert.equal(getSpatialInkStrokePath(input), '');
    assert.deepEqual(normalizeSpatialInkPoints(input), []);
  }
  assert.equal(spatialInkOutlineToSvgPath([]), '');
  assert.equal(spatialInkOutlineToSvgPath(null), '');

  assert.deepEqual(normalizeSpatialInkPoints([[5, 6, 2]]), [[5, 6, 1]]);
  assert.deepEqual(normalizeSpatialInkPoints([{ clientX: 3, clientY: 4, pressure: -1 }]), [[3, 4, 0]]);
  assert.deepEqual(normalizeSpatialInkPoints([[0, 0], [0, 0], [0, 0]]), [[0, 0]]);
  assert.deepEqual(normalizeSpatialInkPoints(6), []);

  const single = getSpatialInkStrokeOutline([[0, 0]], { size: 12, last: true });
  assert.ok(single.length > 0, 'one valid point renders a dot cap');
  assert.ok(single.every((point) => Number.isFinite(point[0]) && Number.isFinite(point[1])));
  const repeated = getSpatialInkStrokeOutline([[0, 0], [0, 0], [0, 0]], { size: 12, last: true });
  assert.ok(repeated.length > 0);
  assert.equal(getSpatialInkStrokeOutline(horizontalLine(0.5), { size: 0 }).length, 0);
});

test('host Spatial Ink layer keeps one path node per stroke across incremental appends', () => {
  const doc = createFakeDocument();
  doc.createElementNS = (_namespace, tagName) => doc.createElement(tagName);
  const root = doc.createElement('main');
  const layer = createSpatialInkStrokeLayer({ document: doc, root });

  const id = layer.begin({ size: 18, thinning: 0.7, simulatePressure: true });
  assert.match(id, /^ink-stroke-/);
  assert.equal(root.childNodes.length, 1);
  const svg = root.childNodes[0];
  assert.equal(svg.getAttribute('class'), 'l1-ink-strokes');
  assert.equal(svg.getAttribute('aria-hidden'), 'true');
  assert.equal(svg.getAttribute('pointer-events'), null);
  const pathNode = svg.firstChild;
  assert.equal(pathNode.getAttribute('class'), 'l1-ink-stroke');
  assert.equal(pathNode.getAttribute('data-ink-stroke-id'), id);
  assert.equal(pathNode.getAttribute('d'), null, 'no outline until samples arrive');

  assert.equal(layer.append(id, [[0, 0], [8, 0], [16, 0]]), true);
  const firstPath = pathNode.getAttribute('d');
  assert.ok(firstPath.length > 2);
  assert.equal(svg.firstChild, pathNode, 'incremental append keeps the path node identity');
  assert.equal(layer.append(id, [[24, 0], [32, 0], [40, 0]]), true);
  const secondPath = pathNode.getAttribute('d');
  assert.notEqual(secondPath, firstPath, 'new samples update the existing path d');
  assert.equal(svg.firstChild, pathNode);
  const state = layer.state();
  assert.equal(state.strokes.length, 1);
  assert.equal(state.strokes[0].pointCount, 6);
  assert.equal(state.strokes[0].complete, false);
  assert.ok(state.strokes[0].d.startsWith('M'));

  assert.equal(layer.finish(id), true);
  assert.equal(layer.state().activeId, null);
  assert.equal(layer.state().strokes[0].complete, true);
  assert.equal(svg.firstChild, pathNode);

  const secondId = layer.begin({ size: 8 });
  layer.append(secondId, [[100, 100]]);
  assert.equal(layer.cancel(secondId), true);
  assert.equal(layer.state().strokes.length, 1);
  layer.clear();
  assert.equal(root.childNodes.length, 0);
  assert.deepEqual(layer.state(), { activeId: null, strokes: [] });

  // Caller-supplied ids are supported for message-driven streams; duplicate
  // ids are rejected without adding a ghost path.
  const named = layer.begin({}, 'ink-stroke-external');
  assert.equal(named, 'ink-stroke-external');
  assert.equal(layer.begin({}, 'ink-stroke-external'), '');
  layer.append('ink-stroke-external', [[2, 2], [10, 8]]);
  assert.ok(layer.state().strokes[0].d.startsWith('M'));
  layer.clear();
});

test('host wiring loads the freehand module, exposes the Spatial Ink API and uses the layer renderer', () => {
  for (const token of [
    "import('./spatial_ink_freehand.mjs')",
    'createSpatialInkStrokeLayer',
    'getSpatialInkStrokeOutline',
    'getSpatialInkStrokePath',
    "case 'ink_stroke':",
    "case 'spatial_ink_stroke':",
    'function inkStrokeMessage(',
    'window.__newtypeL1Host = {',
    'spatialInk: {',
    'beginStroke: inkStrokeBegin',
    'appendStroke: inkStrokeAppend',
    'finishStroke: inkStrokeFinish',
    "'spatial_ink_freehand'",
    "if (typeof inkStrokeClear === 'function') inkStrokeClear();",
  ]) assert.ok(hostJs.includes(token), 'missing Spatial Ink freehand host integration token: ' + token);
  for (const token of ['.l1-ink-strokes', '.l1-ink-stroke', 'pointer-events: none', 'CanvasText !important', 'z-index: 2147483550;']) {
    assert.ok(hostCss.includes(token), 'missing freehand stroke CSS token: ' + token);
  }
  assert.ok(protocol.includes('spatial_ink_freehand'));
  assert.ok(protocol.includes('ink_stroke'));
  assert.ok(protocol.includes('thinning'));
  assert.ok(protocol.includes('simulatePressure'));
  assert.doesNotThrow(() => new vm.Script(hostJs, { filename: 'host.js' }));
});
