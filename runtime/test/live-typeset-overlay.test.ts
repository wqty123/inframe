import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyWebSnapshotDelta,
  localDoOverlayHtml,
  planLiveOverlayTypeset,
  planWebMv3LiveTextReplacement,
  validateLocalDoProtocol,
  validateWebBlock,
  validateWebSnapshotDelta,
  webBlockNodeId,
} from '../src/index.js';
import { makeBlock, makeSnapshot } from './web-mv3-fixture.js';

const LIGHT_BG: readonly [number, number, number] = [238, 242, 255];
const DARK_BG: readonly [number, number, number] = [15, 23, 42];
const LIGHT_TEXT = 'Adaptive live replacement for the light paper tile: complete bounds, complete story, zero clipped glyphs.';
const DARK_TEXT = 'Dark canvas, OKLab contrast ink; the entire replacement stays inside this card without overflow or clipping.';

function liveSnapshot() {
  return makeSnapshot({
    documentKey: 'web:7:live-typeset',
    blocks: [
      makeBlock({ ref: 'w1', selector: '#nt-typeset-light', text: 'Original light text', rect: { x: 160, y: 480, width: 346, height: 70 }, fontPx: 18, backgroundRgb: LIGHT_BG }),
      makeBlock({ ref: 'w2', selector: '#nt-typeset-dark', text: 'Original dark text', rect: { x: 540, y: 480, width: 346, height: 70 }, fontPx: 18, backgroundRgb: DARK_BG }),
    ],
  });
}

test('web-mv3 live replacement: light and dark blocks both fit bounded boxes with OKLab/OKLCH ink', () => {
  const snapshot = liveSnapshot();
  for (const [ref, text, expectedInk] of [
    ['w1', LIGHT_TEXT, 'rgb(20, 20, 20)'],
    ['w2', DARK_TEXT, 'rgb(245, 245, 245)'],
  ] as const) {
    const target = webBlockNodeId(snapshot.documentKey, ref);
    const plan = planWebMv3LiveTextReplacement(snapshot, target, text, { stepId: 'live-' + ref });
    assert.ok(plan, ref + ' must produce a plan');
    assert.equal(plan.ok, true, ref + ' obstacles: ' + JSON.stringify(plan && plan.typeset.strategy));
    assert.equal(plan.fits, true);
    assert.equal(plan.typeset.ok, true);
    assert.equal(plan.typeset.overflowX, false);
    assert.equal(plan.typeset.overflowY, false);
    assert.equal(plan.typeset.truncated, false);
    assert.equal(plan.typeset.droppedAnchors, 0);
    assert.ok(plan.typeset.fontSize >= 10, 'hard min font size');
    assert.ok(plan.typeset.contentWidthPx <= plan.typeset.availableWidthPx + 1e-6);
    assert.ok(plan.typeset.contentHeightPx <= plan.typeset.availableHeightPx + 1e-6);
    assert.equal(plan.contrast.ok, true);
    assert.equal(plan.contrast.strategy, 'foreground_only');
    assert.ok(plan.contrast.minDeltaE >= 0.5 - 1e-9);
    assert.ok(plan.contrast.minDeltaL >= 0.25 - 1e-9);
    assert.equal(plan.step.targetObjectId, target);
    assert.equal(plan.step.type, 'annotation');
    assert.equal(plan.step.text, text);
    assert.deepEqual(plan.step.rect, snapshot.blocks.find((b) => b.ref === ref)!.rect);
    assert.equal(plan.step.style?.textColor, expectedInk);
    assert.equal(plan.step.style?.fillColor, 'transparent');
    assert.equal(plan.step.style?.fontSize, plan.typeset.fontSize);
    assert.equal(plan.step.style?.lineHeight, plan.typeset.lineHeight);
    assert.equal(plan.step.style?.boxFit, true);
    assert.equal(validateLocalDoProtocol({ protocol: 'newtype.local-do.v1', steps: [plan.step] }).ok, true);

    const html = localDoOverlayHtml([plan.step]);
    assert.ok(html.includes('height:70px'), 'boxFit uses exact rect height');
    assert.ok(html.includes('overflow:hidden'));
    assert.ok(html.includes('color:' + expectedInk));
    assert.ok(html.includes('line-height:' + (Math.round(plan.typeset.lineHeight * 100) / 100)));
    assert.ok(html.includes('font-size:' + (Math.round(plan.typeset.fontSize * 100) / 100) + 'px'));
    assert.ok(!html.includes('min-height:70px'));
  }
});

test('live typeset planner fails closed for unreadable background and impossible boxes (never ant-size)', () => {
  assert.equal(planLiveOverlayTypeset({
    text: 'x', width: 100, height: 100, background: [300, 0, 0],
  }), null, 'invalid sRGB background is rejected');
  const tiny = planLiveOverlayTypeset({
    text: 'A deliberately very very very very very very very very long replacement sentence that cannot fit.',
    width: 24, height: 16, padding: 0, borderPx: 0, fontSize: 18, minFontSize: 10,
    lineHeight: 1.45, minLineHeight: 1.15, overflowStrategy: 'ellipsis', background: [255, 255, 255],
  });
  assert.ok(tiny);
  assert.equal(tiny.ok, false);
  assert.equal(tiny.fits, false);
  assert.ok(tiny.typeset.fontSize >= 10, 'hard 10px floor, no ant text');
  assert.ok(tiny.typeset.truncated || tiny.typeset.overflowX || tiny.typeset.overflowY);
});

test('web-mv3 protocol carries sampled backgroundRgb in snapshots and delta patches', () => {
  const withBackground = makeBlock({ backgroundRgb: [12, 34, 56] });
  assert.deepEqual(validateWebBlock(withBackground).backgroundRgb, [12, 34, 56]);
  assert.throws(() => validateWebBlock(makeBlock({ backgroundRgb: [256, 0, 0] as unknown as readonly [number, number, number] })), /backgroundRgb/);
  const delta = validateWebSnapshotDelta({
    kind: 'delta', protocol: 'newtype.web-mv3', version: 1, tabId: 7,
    documentKey: 'web:7:doc-1', epoch: 2,
    updated: [{ ref: 'w1', patch: { backgroundRgb: [1, 2, 3] } }],
  });
  const applied = applyWebSnapshotDelta(makeSnapshot(), delta);
  assert.deepEqual(applied.blocks[0]!.backgroundRgb, [1, 2, 3]);
});
