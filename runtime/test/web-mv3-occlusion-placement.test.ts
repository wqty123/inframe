import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ZERO_OCCLUSION_CHROME,
  ZERO_OCCLUSION_PLACEMENT_PROTOCOL,
  occlusionOverlapArea,
  planWebMv3OcclusionPlacement,
  planZeroOcclusionPlacement,
} from '../src/web-mv3/index.js';
import { makeBlock, makeSnapshot } from './web-mv3-fixture.js';

const VIEWPORT = { width: 800, height: 500 } as const;
const ANCHOR = { x: 300, y: 200, width: 200, height: 100 } as const;

test('zero-occlusion placement: blocked preferred edges fall through to the first free anchor edge', () => {
  const result = planZeroOcclusionPlacement({
    viewport: VIEWPORT,
    anchor: ANCHOR,
    size: { width: 160, height: 64 },
    preferredEdges: ['right', 'left', 'top', 'bottom'],
    obstacles: [
      { id: 'right-block', rect: { x: 508, y: 190, width: 80, height: 120 } },
      { id: 'left-block', rect: { x: 130, y: 190, width: 100, height: 120 } },
    ],
  });
  assert.ok(result);
  assert.equal(result.protocol, ZERO_OCCLUSION_PLACEMENT_PROTOCOL);
  assert.equal(result.ok, true);
  assert.equal(result.strategy, 'anchor-edge');
  assert.equal(result.edge, 'top');
  assert.equal(result.preferredEdge, true);
  assert.equal(result.overlapArea, 0);
  assert.deepEqual(result.overlaps, []);
  assert.deepEqual(result.rect, { x: 320, y: 128, width: 160, height: 64 });
  assert.equal(occlusionOverlapArea(result.rect, ANCHOR), 0);
  assert.equal(occlusionOverlapArea(result.rect, { x: 508, y: 190, width: 80, height: 120 }), 0);
  assert.equal(result.chrome, ZERO_OCCLUSION_CHROME);
});

test('zero-occlusion placement: preferred edge order is exact and default order prefers the right whitespace', () => {
  const base = {
    viewport: { width: 1000, height: 600 },
    anchor: { x: 400, y: 250, width: 200, height: 100 },
    size: { width: 120, height: 50 },
  };
  const left = planZeroOcclusionPlacement({ ...base, preferredEdges: ['left', 'right'] });
  const top = planZeroOcclusionPlacement({ ...base, preferredEdges: ['top', 'bottom'] });
  assert.ok(left && top);
  assert.equal(left.ok, true);
  assert.equal(left.edge, 'left');
  assert.equal(left.rect.x, 272);
  assert.equal(top.ok, true);
  assert.equal(top.edge, 'top');
  assert.equal(top.rect.y, 192);
  const byDefault = planZeroOcclusionPlacement(base);
  assert.ok(byDefault);
  assert.equal(byDefault.edge, 'right');
  assert.equal(byDefault.rect.x, 608);
  assert.equal(byDefault.preferredEdge, true);
});

test('zero-occlusion placement: viewport clamping moves a vertical overflow inside the safe viewport', () => {
  const result = planZeroOcclusionPlacement({
    viewport: { width: 300, height: 200 },
    anchor: { x: 10, y: 0, width: 100, height: 10 },
    size: { width: 40, height: 60 },
    preferredEdges: ['right'],
    viewportInset: 8,
    gap: 8,
  });
  assert.ok(result);
  assert.equal(result.ok, true);
  assert.equal(result.edge, 'right');
  assert.equal(result.clamped, true);
  assert.equal(result.rect.y, 8);
  assert.equal(result.rect.x, 118);
  assert.ok(result.rect.y >= 8 && result.rect.y + result.rect.height <= 192);
  assert.ok(result.rect.x + result.rect.width <= 292);
  assert.equal(result.overlapArea, 0);
});

test('zero-occlusion placement: tight viewport returns an honest least-overlap fallback', () => {
  const result = planZeroOcclusionPlacement({
    viewport: { width: 120, height: 80 },
    anchor: { x: 30, y: 20, width: 60, height: 30 },
    size: { width: 100, height: 50 },
    obstacles: [{ id: 'full-board', rect: { x: 0, y: 0, width: 120, height: 80 } }],
  });
  assert.ok(result);
  assert.equal(result.ok, false);
  assert.equal(result.strategy, 'fallback');
  assert.equal(result.fallbackReason, 'no_zero_overlap');
  assert.equal(result.fitsViewport, true);
  assert.ok(result.overlapArea > 0);
  assert.ok(result.overlapArea <= 100 * 50, 'union overlap must not exceed annotation area');
  assert.ok(result.overlapRatio <= 1);
  assert.ok(result.overlaps.length >= 1);
  assert.ok(result.rect.x >= 0 && result.rect.y >= 0);
  assert.ok(result.rect.x + result.rect.width <= 120);
  assert.ok(result.rect.y + result.rect.height <= 80);

  const oversized = planZeroOcclusionPlacement({
    viewport: { width: 100, height: 30 },
    anchor: { x: 10, y: 5, width: 30, height: 20 },
    size: { width: 120, height: 40 },
    viewportInset: 0,
  });
  assert.ok(oversized);
  assert.equal(oversized.ok, false);
  assert.equal(oversized.fitsViewport, false);
  assert.equal(oversized.fallbackReason, 'annotation_exceeds_viewport');
  assert.equal(oversized.strategy, 'fallback');
});

test('zero-occlusion placement: multi-obstacle scene finds the free right side after three blocked edges', () => {
  const result = planZeroOcclusionPlacement({
    viewport: VIEWPORT,
    anchor: { x: 250, y: 180, width: 200, height: 60 },
    size: { width: 160, height: 70 },
    preferredEdges: ['left', 'top', 'right', 'bottom'],
    obstacles: [
      { id: 'left-board', rect: { x: 0, y: 150, width: 240, height: 200 } },
      { id: 'top-board', rect: { x: 150, y: 60, width: 400, height: 90 } },
      { id: 'bottom-board', rect: { x: 200, y: 300, width: 400, height: 100 } },
      { id: 'unrelated-dot', rect: { x: 760, y: 10, width: 8, height: 8 } },
    ],
  });
  assert.ok(result);
  assert.equal(result.ok, true);
  assert.equal(result.strategy, 'anchor-edge');
  assert.equal(result.edge, 'right');
  assert.equal(result.rect.x, 458);
  assert.equal(result.overlapArea, 0);
  for (const obstacle of [
    { x: 250, y: 180, width: 200, height: 60 },
    { x: 0, y: 150, width: 240, height: 200 },
    { x: 150, y: 60, width: 400, height: 90 },
    { x: 200, y: 300, width: 400, height: 100 },
    { x: 760, y: 10, width: 8, height: 8 },
  ]) assert.equal(occlusionOverlapArea(result.rect, obstacle), 0);
  assert.ok(result.candidatesEvaluated >= 1);
});

test('zero-occlusion placement: all four anchor edges blocked -> viewport-edge whitespace candidate', () => {
  const result = planZeroOcclusionPlacement({
    viewport: { width: 600, height: 400 },
    anchor: { x: 200, y: 150, width: 200, height: 100 },
    size: { width: 100, height: 50 },
    preferredEdges: ['left', 'top', 'right', 'bottom'],
    obstacles: [
      { id: 'left', rect: { x: 0, y: 120, width: 192, height: 180 } },
      { id: 'right', rect: { x: 408, y: 120, width: 192, height: 180 } },
      { id: 'top', rect: { x: 100, y: 80, width: 400, height: 69 } },
      { id: 'bottom', rect: { x: 100, y: 251, width: 400, height: 89 } },
    ],
  });
  assert.ok(result);
  assert.equal(result.ok, true);
  assert.notEqual(result.strategy, 'anchor-edge');
  assert.ok(result.strategy === 'viewport-edge' || result.strategy === 'whitespace');
  assert.equal(result.overlapArea, 0);
  assert.deepEqual(result.overlaps, []);
  assert.ok(result.rect.x >= 8 && result.rect.y >= 8);
  assert.ok(result.rect.x + result.rect.width <= 592 && result.rect.y + result.rect.height <= 392);
});

test('zero-occlusion placement: snapshot wrapper maps visible blocks to obstacles and marks zero overlap', () => {
  const snapshot = makeSnapshot({
    documentKey: 'web:9:placement',
    blocks: [
      makeBlock({ ref: 'w1', selector: '#heading', tagName: 'h1', heading: 1, text: 'Heading', rect: { x: 100, y: 20, width: 300, height: 30 } }),
      makeBlock({ ref: 'w2', selector: '#target', text: 'Anchor block', rect: { x: 300, y: 200, width: 200, height: 60 } }),
      makeBlock({ ref: 'w3', selector: '#input', tagName: 'input', text: 'Input', editable: true, rect: { x: 300, y: 360, width: 260, height: 32 } }),
    ],
  });
  const result = planWebMv3OcclusionPlacement(snapshot, 'w2', { width: 140, height: 44 }, { preferredEdges: ['left', 'right'] });
  assert.ok(result);
  assert.equal(result.ok, true);
  assert.equal(result.edge, 'left');
  assert.equal(result.overlapArea, 0);
  for (const block of snapshot.blocks) assert.equal(occlusionOverlapArea(result.rect, block.rect), 0, block.selector);
  assert.ok(result.rect.x >= 0 && result.rect.y >= 0 && result.rect.x + result.rect.width <= snapshot.viewport.width && result.rect.y + result.rect.height <= snapshot.viewport.height);
  assert.equal(planWebMv3OcclusionPlacement(snapshot, 'w-missing', { width: 40, height: 20 }), null);
  assert.equal(planZeroOcclusionPlacement({ viewport: { width: 0, height: 100 }, anchor: ANCHOR, size: { width: 20, height: 20 } }), null);
});

test('zero-occlusion placement: zero-border/single-hairline chrome policy', () => {
  assert.equal(ZERO_OCCLUSION_CHROME.border, 0);
  assert.equal(ZERO_OCCLUSION_CHROME.borderRadius, 0);
  assert.equal(ZERO_OCCLUSION_CHROME.boxShadow, 'none');
  assert.equal(ZERO_OCCLUSION_CHROME.background, 'transparent');
  assert.deepEqual(ZERO_OCCLUSION_CHROME.underline, { edge: 'bottom', widthPx: 1, style: 'solid' });
});
