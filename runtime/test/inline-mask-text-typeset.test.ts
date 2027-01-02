import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NewtypeRuntime,
  Layer1RuntimeConnector,
  adaptInlineMaskTextPaintOp,
  parseInlineMaskTextPadding,
  planInlineMaskTextProps,
  type PaintOp,
} from '../src/index.js';
import type { Layer1Rpc } from '../src/native-layer1.js';

const RECT = { x: 160, y: 480, width: 346, height: 70 };
const LIGHT_BG = [238, 242, 255] as const;
const DARK_BG = [15, 23, 42] as const;
const LIGHT_TEXT = 'Adaptive live replacement for the light paper tile: complete bounds, complete story, zero clipped glyphs.';
const DARK_TEXT = 'Dark canvas, OKLab contrast ink; the entire replacement stays inside this card without overflow or clipping.';

function inlineOp(format: 'ui_catalog' | 'inline_mask_text', props: Record<string, unknown>, bg: readonly [number, number, number]): PaintOp {
  return {
    op: 'upsert', id: 'imt-' + format, rect: RECT, kind: 'diagram', content: '',
    style: { backgroundRgb: bg },
    diagram: format === 'ui_catalog'
      ? { format, content: JSON.stringify({ type: 'inline_mask_text', props, surfaceId: 'doc-surface' }) }
      : { format, content: JSON.stringify(props) },
  } as PaintOp;
}

test('inline_mask_text autoFit props get bounded typesetting + OKLab contrast for light and dark backgrounds', () => {
  for (const [bg, text, expectedInk] of [
    [LIGHT_BG, LIGHT_TEXT, 'rgb(20, 20, 20)'],
    [DARK_BG, DARK_TEXT, 'rgb(245, 245, 245)'],
  ] as const) {
    const props = { text, fontSize: 18, autoFit: true, padding: 0 };
    const op = inlineOp('ui_catalog', props, bg);
    const adapted = adaptInlineMaskTextPaintOp(op, bg);
    assert.notEqual(adapted, op, 'autoFit inline_mask_text must be adapted');
    assert.equal(adapted.op, 'upsert');
    if (adapted.op !== 'upsert' || !adapted.diagram || typeof adapted.diagram.content !== 'string') {
      assert.fail('adapted ui_catalog payload missing');
    }
    const spec = JSON.parse(adapted.diagram.content) as { type: string; props: Record<string, unknown> };
    assert.equal(spec.type, 'inline_mask_text');
    assert.equal(spec.props.text, text);
    assert.equal(spec.props.autoFit, true);
    assert.equal(spec.props.textColor, expectedInk);
    assert.equal(spec.props.backgroundColor, 'transparent');
    assert.ok(typeof spec.props.fontSize === 'number' && spec.props.fontSize >= 10 && spec.props.fontSize <= 18);
    assert.ok(typeof spec.props.lineHeight === 'number' && spec.props.lineHeight >= 1);

    const direct = inlineOp('inline_mask_text', props, bg);
    const adaptedDirect = adaptInlineMaskTextPaintOp(direct, bg);
    assert.notEqual(adaptedDirect, direct);
    if (adaptedDirect.op !== 'upsert' || !adaptedDirect.diagram || typeof adaptedDirect.diagram.content !== 'string') assert.fail('direct payload missing');
    const directProps = JSON.parse(adaptedDirect.diagram.content) as Record<string, unknown>;
    assert.equal(directProps.textColor, expectedInk);
    assert.equal(directProps.backgroundColor, 'transparent');

    const plan = planInlineMaskTextProps(props, RECT.width, RECT.height, bg);
    assert.ok(plan);
    assert.equal(plan.props.fontSize, spec.props.fontSize);
    assert.ok(plan.typeset.fontSize >= 10);
    assert.equal(plan.typeset.ok, true);
    assert.equal(plan.typeset.overflowX, false);
    assert.equal(plan.typeset.overflowY, false);
    assert.ok(plan.contrast.minDeltaE >= 0.5 - 1e-9);
    assert.ok(plan.contrast.minDeltaL >= 0.25 - 1e-9);
  }
});

test('inline_mask_text adaptation is inert when autoFit is off or format is not inline_mask_text', () => {
  const noFit = inlineOp('ui_catalog', { text: 'Keep me fixed', fontSize: 22, autoFit: false }, LIGHT_BG);
  assert.equal(adaptInlineMaskTextPaintOp(noFit, LIGHT_BG), noFit);
  const other = inlineOp('ui_catalog', { metrics: [] }, LIGHT_BG);
  assert.equal(adaptInlineMaskTextPaintOp(other, LIGHT_BG), other);
  const notPaint: PaintOp = { op: 'upsert', id: 'plain', rect: RECT, kind: 'text', content: 'x' };
  assert.equal(adaptInlineMaskTextPaintOp(notPaint, LIGHT_BG), notPaint);
  const invalidBg = inlineOp('ui_catalog', { text: 'x', autoFit: true }, LIGHT_BG);
  assert.equal(adaptInlineMaskTextPaintOp(invalidBg, [300, 0, 0]), invalidBg, 'invalid sampled background stays inert');
  assert.equal(planInlineMaskTextProps({ text: 'This sentence is far too long to fit a 12 by 12 box without ant text.', autoFit: true }, 12, 12, LIGHT_BG), null, 'impossibly small autoFit fails closed');
});

test('inline_mask_text padding parser matches the host 1..4 token CSS shapes', () => {
  assert.equal(parseInlineMaskTextPadding(12, 18), 12);
  assert.deepEqual(parseInlineMaskTextPadding('6px 14px', 18), { top: 6, right: 14, bottom: 6, left: 14 });
  assert.deepEqual(parseInlineMaskTextPadding('1px 2px 3px 4px', 18), { top: 1, right: 2, bottom: 3, left: 4 });
  assert.deepEqual(parseInlineMaskTextPadding('1em 2em', 18), { top: 18, right: 36, bottom: 18, left: 36 });
  assert.equal(parseInlineMaskTextPadding('bad; injection', 18), 0);
});

test('Layer1RuntimeConnector.paint carries adapted inline_mask_text props to the L1 host wire', async () => {
  const painted: PaintOp[] = [];
  const rpc = { paint: async (op: PaintOp) => { painted.push(op); } } as unknown as Layer1Rpc;
  const runtime = new NewtypeRuntime();
  await runtime.start();
  const connector = new Layer1RuntimeConnector(runtime, rpc);
  try {
    await connector.paint(inlineOp('ui_catalog', { text: DARK_TEXT, fontSize: 18, autoFit: true, padding: 0 }, DARK_BG));
    const sent = painted.at(-1) as PaintOp;
    assert.ok(sent && sent.op === 'upsert');
    if (sent.op !== 'upsert' || !sent.diagram || typeof sent.diagram.content !== 'string') assert.fail('sent adapted diagram missing');
    const spec = JSON.parse(sent.diagram.content) as { type: string; props: Record<string, unknown> };
    assert.equal(spec.type, 'inline_mask_text');
    assert.equal(spec.props.textColor, 'rgb(245, 245, 245)');
    assert.equal(spec.props.backgroundColor, 'transparent');
    assert.ok(typeof spec.props.fontSize === 'number' && spec.props.fontSize >= 10);
  } finally {
    await runtime.stop();
  }
});
