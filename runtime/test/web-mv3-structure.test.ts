import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildWebDocumentTextIndex,
  buildWebPinnedSpan,
  buildWebPinnedSpans,
  clipWebRectToViewport,
  normalizeWebText,
  webBlockKind,
  webBlockNodeId,
  webBlockSceneBox,
  webBlockSurfaceKind,
  webBlockTier,
  webBlockToNormRect,
  webBlockToSceneCandidate,
  webBlockWritable,
  webSnapshotToLivingNodeWires,
  webSnapshotToSceneCandidates,
  type WebBlock,
  type WebPageSnapshot,
} from '../src/web-mv3/index.js';
import { validateLivingNodeWire, validatePinnedSpan } from '../src/index.js';
import { reanchorPinnedSpans } from '../src/file-anchor-store.js';
import { TEST_LAYOUT, TEST_LAYOUT_OFFSET, TEST_VIEWPORT, makeBlock, makeSnapshot } from './web-mv3-fixture.js';

test('web-mv3 structure: normalize text, nodeId, kind, surface and writable classification', () => {
  assert.equal(normalizeWebText('  a\n\t b\u00a0c\u200b '), 'a b c');
  assert.equal(normalizeWebText('x'.repeat(20), 5), 'xxxxx');
  assert.equal(normalizeWebText(''), '');
  assert.equal(webBlockNodeId('web:7:doc-1', 'w1'), 'dom:web:7:doc-1:w1');
  assert.equal(webBlockKind(makeBlock({ heading: 2 })), 'dom.heading');
  assert.equal(webBlockKind(makeBlock({ editable: true, tagName: 'textarea' })), 'dom.editable');
  assert.equal(webBlockKind(makeBlock({ code: true })), 'dom.code');
  assert.equal(webBlockKind(makeBlock({ href: 'https://example.test' })), 'dom.link');
  assert.equal(webBlockKind(makeBlock({ role: 'button' })), 'dom.button');
  assert.equal(webBlockKind(makeBlock({ tagName: 'svg' })), 'dom.media');
  assert.equal(webBlockKind(makeBlock()), 'dom.text_block');
  assert.equal(webBlockWritable({ password: true, editable: true }), 'readonly');
  assert.equal(webBlockWritable({ editable: true }), 'native');
  assert.equal(webBlockWritable({}), 'overlay');
  assert.equal(webBlockSurfaceKind({ password: true }), 'password_field');
  assert.equal(webBlockSurfaceKind({ code: true }), 'code_block');
  assert.equal(webBlockSurfaceKind({ editable: true }), 'editable_input');
  assert.equal(webBlockSurfaceKind({}), 'text');
  assert.equal(webBlockTier(makeBlock({ ref: 'w1', visible: true }), 'w1'), 0);
  assert.equal(webBlockTier(makeBlock({ ref: 'w2', visible: true }), 'w1'), 1);
  assert.equal(webBlockTier(makeBlock({ ref: 'w2', visible: false }), 'w1'), 2);
});

test('web-mv3 structure: viewport clipping and Client-Area normalized projection with chrome offsets', () => {
  const snapshot = makeSnapshot({ viewport: TEST_VIEWPORT });
  const block = makeBlock({ rect: { x: 200, y: 100, width: 200, height: 50 }, baseline: 12, fontPx: 14 });
  const norm = webBlockToNormRect(block, snapshot, TEST_LAYOUT_OFFSET);
  assert.ok(norm);
  assert.equal(norm.x, 0.25); // (100 + 200) / 1200
  assert.equal(norm.y, 0.25); // (50 + 100) / 600
  assert.ok(Math.abs(norm.w - 200 / 1200) < 1e-12);
  assert.ok(Math.abs(norm.h - 50 / 600) < 1e-12);
  assert.ok(Math.abs((norm.baseline ?? 0) - (50 + 100 + 12) / 600) < 1e-12);
  assert.equal(norm.fontPx, 14);

  // Partially outside the viewport: clipped before projection.
  const clipped = webBlockToNormRect(makeBlock({ rect: { x: -50, y: -20, width: 100, height: 70 } }), snapshot, TEST_LAYOUT);
  assert.ok(clipped);
  assert.equal(clipped.x, 0);
  assert.equal(clipped.y, 0);
  assert.ok(Math.abs(clipped.w - 50 / 1200) < 1e-12);
  assert.ok(Math.abs(clipped.h - 50 / 600) < 1e-12);

  // Fully outside / invisible -> null.
  assert.equal(webBlockToNormRect(makeBlock({ rect: { x: 2000, y: 0, width: 10, height: 10 } }), snapshot, TEST_LAYOUT), null);
  assert.equal(webBlockToNormRect(makeBlock({ visible: false }), snapshot, TEST_LAYOUT), null);
  assert.equal(clipWebRectToViewport({ x: 2000, y: 0, width: 10, height: 10 }, TEST_VIEWPORT), null);

  // Clip to the Client Area when the viewport extends past it.
  const edge = webBlockToNormRect(makeBlock({ rect: { x: 900, y: 450, width: 200, height: 100 } }), snapshot, TEST_LAYOUT_OFFSET);
  assert.ok(edge);
  assert.ok(edge.x + edge.w <= 1 + 1e-9);
  assert.ok(edge.y + edge.h <= 1 + 1e-9);
});

test('web-mv3 structure: LivingNodeWire projection uses all 7 fields and validates through existing contract', () => {
  const editable = makeBlock({ ref: 'w2', selector: '#field', text: 'Hello', editable: true, tagName: 'input' });
  const password = makeBlock({ ref: 'w3', selector: '#pw', text: '', password: true, editable: true, tagName: 'input' });
  const hidden = makeBlock({ ref: 'w4', text: 'Hidden', visible: false });
  const snapshot = makeSnapshot({
    epoch: 9,
    focusedRef: 'w2',
    blocks: [makeBlock({ ref: 'w1', text: 'Intro text' }), editable, password, hidden],
  });
  const wires = webSnapshotToLivingNodeWires(snapshot, TEST_LAYOUT_OFFSET);
  assert.equal(wires.length, 3); // hidden omitted, password html block kept
  for (const wire of wires) {
    assert.doesNotThrow(() => validateLivingNodeWire(wire));
    assert.equal(wire.substrate, 'dom');
    assert.equal(wire.epoch, 9);
    assert.equal(wire.anchor.hwnd, 4242);
    assert.equal(wire.anchor.documentKey, snapshot.documentKey);
    assert.equal(wire.anchor.coordinateSpace, 'clientPixels');
    assert.equal(wire.anchor.rect.width, snapshot.viewport.width);
  }
  const textNode = wires.find((w) => w.nodeId.endsWith(':w1'));
  assert.ok(textNode);
  assert.equal(textNode.writable, 'overlay');
  assert.equal(textNode.tier, 1);
  assert.ok(textNode.pinnedSpans && textNode.pinnedSpans.length === 1);
  assert.equal(textNode.pinnedSpans![0]!.quoteExact, 'Intro text');
  assert.doesNotThrow(() => validatePinnedSpan(textNode.pinnedSpans![0]!));
  assert.equal(textNode.pinnedSpans![0]!.normFallback?.x, undefined); // fallback omitted from projection by default

  const editableNode = wires.find((w) => w.nodeId.endsWith(':w2'));
  assert.ok(editableNode);
  assert.equal(editableNode.writable, 'native');
  assert.equal(editableNode.tier, 0);
  const passwordNode = wires.find((w) => w.nodeId.endsWith(':w3'));
  assert.ok(passwordNode);
  assert.equal(passwordNode.writable, 'readonly');
  assert.equal(passwordNode.pinnedSpans, undefined);
  assert.ok(Math.abs(passwordNode.normRect.w - 400 / 1200) < 1e-12);
});

test('web-mv3 structure: pinned spans use document text offsets and reanchor with existing helper', () => {
  const blocks: WebBlock[] = [
    makeBlock({ ref: 'a', text: 'alpha' }),
    makeBlock({ ref: 'b', selector: '#b', text: 'beta target' }),
    makeBlock({ ref: 'c', selector: '#c', text: 'gamma' }),
  ];
  const index = buildWebDocumentTextIndex(blocks);
  assert.equal(index.text, 'alpha\nbeta target\ngamma');
  assert.deepEqual(index.spans.get('b'), { start: 6, end: 17 });
  const span = buildWebPinnedSpan(index, blocks[1]!, { x: 0.1, y: 0.2, w: 0.3, h: 0.1 });
  assert.ok(span);
  assert.equal(span.quoteExact, 'beta target');
  assert.equal(span.prefix, 'alpha\n');
  assert.equal(span.suffix, '\ngamma');
  assert.equal(span.startOffset, 6);
  assert.equal(span.endOffset, 17);
  assert.equal(span.normFallback?.x, 0.1);
  const exact = reanchorPinnedSpans([span], index.text);
  assert.equal(exact[0]!.reanchorStatus, 'exact');
  assert.equal(exact[0]!.startOffset, 6);

  // Duplicate text disambiguated by prefix/suffix context.
  const dupBlocks = [makeBlock({ ref: 'd1', text: 'same' }), makeBlock({ ref: 'd2', text: 'same' })];
  const dupIndex = buildWebDocumentTextIndex(dupBlocks);
  const dupSpan = buildWebPinnedSpan(dupIndex, dupBlocks[1]!);
  assert.ok(dupSpan);
  assert.equal(dupSpan.prefix, 'same\n');
  assert.equal(dupSpan.startOffset, 5);
  const afterEdit = 'prefix same\nsame again';
  const re = reanchorPinnedSpans([dupSpan], afterEdit);
  assert.equal(re[0]!.reanchorStatus, 'exact');
  assert.equal(re[0]!.startOffset, 12);

  // Long blocks are capped so observe payload stays bounded.
  const longBlock = makeBlock({ ref: 'l', text: 'q'.repeat(2048) });
  const longIndex = buildWebDocumentTextIndex([longBlock]);
  const capped = buildWebPinnedSpan(longIndex, longBlock, undefined, { maxQuoteChars: 100 });
  assert.equal(capped?.quoteExact.length, 100);
  assert.equal(capped?.endOffset, 100);
  const all = buildWebPinnedSpans(makeSnapshot({ blocks }), { maxQuoteChars: 100 });
  assert.equal(all.size, 3);
});

test('web-mv3 structure: SceneCandidates share LivingNode ids, clip boxes and carry surfaceKind', () => {
  const snapshot = makeSnapshot({
    blocks: [
      makeBlock({ ref: 'w1', text: 'Hello world' }),
      makeBlock({ ref: 'w2', selector: '#code', text: 'const x = 1', code: true, rect: { x: 800, y: 400, width: 400, height: 200 } }),
      makeBlock({ ref: 'pw', selector: '#pw', text: '', password: true, editable: true }),
      makeBlock({ ref: 'hidden', text: 'nope', visible: false }),
    ],
  });
  const candidates = webSnapshotToSceneCandidates(snapshot, { maxLabelChars: 8 });
  assert.equal(candidates.length, 3);
  const first = candidates.find((c) => c.id.endsWith(':w1'));
  assert.ok(first);
  assert.equal(first.id, 'dom:web:7:doc-1:w1');
  assert.equal(first.kind, 'dom.text_block');
  assert.equal(first.surfaceKind, 'text');
  assert.equal(first.label, 'Hello w\u2026');
  assert.deepEqual(first.box, { x: 100, y: 50, width: 400, height: 40 });
  const code = candidates.find((c) => c.id.endsWith(':w2'));
  assert.ok(code);
  assert.equal(code.kind, 'dom.code');
  assert.equal(code.surfaceKind, 'code_block');
  assert.deepEqual(code.box, { x: 800, y: 400, width: 200, height: 100 });
  const pw = candidates.find((c) => c.id.endsWith(':pw'));
  assert.ok(pw);
  assert.equal(pw.surfaceKind, 'password_field');
  assert.equal(pw.text, undefined);
  assert.equal(webBlockToSceneCandidate(snapshot, snapshot.blocks[3]!), null);
  assert.equal(webBlockSceneBox(makeBlock({ rect: { x: -20, y: -20, width: 10, height: 10 } }), snapshot), null);
});
