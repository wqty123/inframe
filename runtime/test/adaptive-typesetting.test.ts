import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ADAPTIVE_TYPESET_HARD_MIN_FONT_SIZE,
  estimateTypesetTextWidth,
  solveAdaptiveTypesetting,
  type AdaptiveTypesetResult,
  type ProtectedInlineAnchorSpan,
  type TypesetContent,
} from '../src/index.js';

function assertWithin(actual: number, expected: number, tolerance: number, message?: string): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, message ?? `${actual} is not within ${tolerance} of ${expected}`);
}

function nonWhitespace(text: string): string {
  return text.replace(/\s+/gu, '');
}

function assertResultFits(result: AdaptiveTypesetResult, width: number, height: number): void {
  assert.equal(result.ok, true);
  assert.ok(result.contentWidthPx <= width + 1e-6, `content width ${result.contentWidthPx} fits ${width}`);
  assert.ok(result.contentHeightPx <= height + 1e-6, `content height ${result.contentHeightPx} fits ${height}`);
  assert.equal(result.overflowX, false);
  assert.equal(result.overflowY, false);
  assert.equal(result.truncated, false);
  assert.ok(result.fontSize >= result.minFontSize, 'never below the solver floor');
  for (const line of result.lines) {
    assert.ok(line.widthPx <= width + 1e-6, `line ${JSON.stringify(line.text)} fits width`);
    assert.ok(line.heightPx > 0);
  }
}

function contentStats(result: AdaptiveTypesetResult) {
  let text = '';
  for (const line of result.lines) text += line.text;
  return { text, lineCount: result.lines.length };
}

const anchorContent: TypesetContent = [
  { type: 'text', text: 'Use ' },
  { type: 'protected', anchorId: 'formula-1', anchorKind: 'formula', text: 'E = mc²', widthPx: 50, heightPx: 16 },
  { type: 'text', text: ' 与 ' },
  { type: 'protected', anchorId: 'sup-1', anchorKind: 'sup', text: '2', widthPx: 7, heightPx: 10 },
  { type: 'text', text: ' then ' },
  { type: 'protected', anchorId: 'sub-1', anchorKind: 'sub', text: 'i', widthPx: 5, heightPx: 10 },
  { type: 'text', text: ' and an ' },
  { type: 'protected', anchorId: 'icon-1', anchorKind: 'icon', text: '[icon]', widthPx: 24, heightPx: 16, stickToPrevious: false },
  { type: 'text', text: ' icon plus long tail words for overflow forcing.' },
];

test('adaptive typesetting keeps the preferred size when the block fits', () => {
  const result = solveAdaptiveTypesetting('Hello world', { width: 200, height: 120, fontSize: 24, minFontSize: 10 });
  assert.ok(result);
  assertResultFits(result, 200, 120);
  assert.equal(result.strategy, 'preferred');
  assert.equal(result.fontSize, 24);
  assert.equal(result.lineHeight, 1.45);
  assert.equal(result.lines.length, 1);
  assert.equal(result.lines[0]!.text, 'Hello world');
  assert.equal(result.anchors.length, 0);
  assert.equal(result.searchProbes, 1);
});

test('adaptive typesetting binary-searches the largest fitting font size, never crossing the floor', () => {
  // One-line budget: width 100 / (10 graphemes * 0.5em) => largest fitting font is 20px.
  const measure = (text: string, context: { readonly fontSize: number }) => text.length * context.fontSize * 0.5;
  const result = solveAdaptiveTypesetting('abcdefghij', {
    width: 100, height: 1000, fontSize: 40, minFontSize: 10, maxLines: 1, measureText: measure,
  });
  assert.ok(result);
  assert.equal(result.ok, true);
  assert.equal(result.strategy, 'font_shrink');
  assert.equal(result.minFontSize, 10);
  assertWithin(result.fontSize, 20, 0.11);
  assert.ok(result.fontSize >= 10 && result.fontSize < 40);
  assert.equal(result.lines.length, 1);
  assert.equal(result.lines[0]!.text, 'abcdefghij');
  assert.ok(result.searchProbes > 2, 'binary search must actually probe multiple fonts');
  assertResultFits(result, 100, 1000);
});

test('adaptive typesetting tightens line height when that preserves a larger font size', () => {
  const result = solveAdaptiveTypesetting('abc', {
    width: 1000, height: 25, fontSize: 20, minFontSize: 10, lineHeight: 2, minLineHeight: 1.2,
  });
  assert.ok(result);
  assertResultFits(result, 1000, 25);
  assert.equal(result.strategy, 'line_height_adjust');
  assert.equal(result.fontSize, 20);
  assert.equal(result.lineHeight, 1.2);
  assert.equal(result.lines[0]!.heightPx, 24);
  assert.equal(result.lines[0]!.text, 'abc');
});

test('adaptive typesetting clamps the floor, falls back to ellipsis, and never emits ant-size text', () => {
  const tiny = solveAdaptiveTypesetting('这是一段很长很长的中文文本 Mixed with English words', {
    width: 20, height: 22, fontSize: 30, minFontSize: 4, overflowStrategy: 'ellipsis',
  });
  assert.ok(tiny);
  assert.equal(tiny.ok, false);
  assert.equal(tiny.fontSize, ADAPTIVE_TYPESET_HARD_MIN_FONT_SIZE);
  assert.equal(tiny.minFontSize, ADAPTIVE_TYPESET_HARD_MIN_FONT_SIZE);
  assert.equal(tiny.lineHeight, tiny.minLineHeight);
  assert.equal(tiny.strategy, 'ellipsis_fallback');
  assert.equal(tiny.truncated, true);
  assert.ok(tiny.lines.length >= 1);
  assert.ok(tiny.lines.at(-1)!.text.endsWith('…'), 'the last retained line marks omitted text');
  assert.equal(tiny.overflowX, false);
  assert.equal(tiny.overflowY, false);
  assert.equal(tiny.droppedAnchors, 0);

  const overflow = solveAdaptiveTypesetting('这是一段很长很长的中文文本 Mixed with English words', {
    width: 20, height: 22, fontSize: 30, minFontSize: 4, overflowStrategy: 'overflow',
  });
  assert.ok(overflow);
  assert.equal(overflow.ok, false);
  assert.equal(overflow.strategy, 'overflow_fallback');
  assert.equal(overflow.fontSize, 10);
  assert.equal(overflow.truncated, false);
  assert.equal(overflow.overflowY, true, 'the overflow strategy is explicit instead of silently clipping');
  assert.equal(overflow.droppedAnchors, 0);
});

test('adaptive typesetting honors maxLines and uses an ellipsis fallback rather than dropping content', () => {
  const result = solveAdaptiveTypesetting('one two three four five six', {
    width: 120, height: 200, fontSize: 20, minFontSize: 10, maxLines: 1,
  });
  assert.ok(result);
  assert.equal(result.ok, false);
  assert.equal(result.strategy, 'ellipsis_fallback');
  assert.equal(result.lines.length, 1);
  assert.equal(result.truncated, true);
  assert.ok(result.lines[0]!.text.endsWith('…'));
  assert.ok(result.lines[0]!.text.startsWith('one two'));
  assert.equal(result.overflowX, false);
  assert.equal(result.overflowY, false);
});

test('adaptive typesetting wraps long mixed CJK/Latin/Arabic/Japanese text without losing graphemes', () => {
  const text = '这是一段超长中文文本，Mixed English words and العربية وال日本語のテキスト continue for several lines. 换行之后仍然保持顺序。';
  const result = solveAdaptiveTypesetting(text, { width: 180, height: 200, fontSize: 22, minFontSize: 10 });
  assert.ok(result);
  assert.equal(result.ok, true);
  assert.equal(result.truncated, false);
  assert.ok(result.fontSize >= 10);
  assert.ok(result.lines.length > 3);
  for (const line of result.lines) assert.ok(line.widthPx <= 180 + 1e-6);
  assert.equal(nonWhitespace(contentStats(result).text), nonWhitespace(text), 'wrapping never drops non-whitespace graphemes');
  assert.ok(result.lines.some((line) => /[\u4e00-\u9fff]/u.test(line.text)), 'CJK text was laid out');
  assert.ok(result.lines.some((line) => /[A-Za-z]/.test(line.text)), 'Latin text was laid out');
  assert.ok(result.lines.some((line) => line.text.includes('العربية')), 'Arabic RTL text was laid out intact');
  assert.ok(result.lines.some((line) => line.text.includes('日本語')), 'Japanese text was laid out intact');
  assert.ok(result.lines.some((line) => line.text.includes('English words')), 'a Latin word is not broken mid-word');
});

test('estimateTypesetTextWidth uses wide CJK/emoji metrics and narrower Latin metrics', () => {
  assert.equal(estimateTypesetTextWidth('', { fontSize: 20 }), 0);
  assertWithin(estimateTypesetTextWidth('你好', { fontSize: 20 }), 40, 1e-9);
  assert.ok(estimateTypesetTextWidth('ab', { fontSize: 20 }) < estimateTypesetTextWidth('你好', { fontSize: 20 }));
  assert.ok(estimateTypesetTextWidth('😀', { fontSize: 20 }) >= 20);
  assert.equal(estimateTypesetTextWidth('a\nb', { fontSize: 20 }), estimateTypesetTextWidth('ab', { fontSize: 20 }), 'hard newlines carry no glyph width');
});

test('protected anchors stay atomic, un-scaled and source-ordered across font shrink', () => {
  const wide = solveAdaptiveTypesetting(anchorContent, { width: 140, height: 220, fontSize: 20, minFontSize: 10 });
  const narrow = solveAdaptiveTypesetting(anchorContent, { width: 100, height: 80, fontSize: 20, minFontSize: 10 });
  assert.ok(wide);
  assert.ok(narrow);
  assert.equal(wide.ok, true);
  assert.equal(narrow.ok, true);
  assert.ok(wide.fontSize > narrow.fontSize, 'the narrow layout really shrinks the text');
  assert.equal(wide.anchors.length, 4);
  assert.equal(narrow.anchors.length, 4);
  const expectedOrder = ['formula-1', 'sup-1', 'sub-1', 'icon-1'];
  assert.deepEqual(wide.anchors.map((anchor) => anchor.anchorId), expectedOrder);
  assert.deepEqual(narrow.anchors.map((anchor) => anchor.anchorId), expectedOrder);
  assert.deepEqual(wide.anchors.map((anchor) => anchor.originalOrder), [0, 1, 2, 3]);
  assert.deepEqual(wide.anchors.map((anchor) => anchor.logicalOffset), [4, 14, 21, 30]);
  assert.deepEqual(narrow.anchors.map((anchor) => anchor.logicalOffset), [4, 14, 21, 30], 'logical offsets never shift on shrink');
  assert.deepEqual(wide.anchors.map((anchor) => anchor.referenceFontSizePx), [20, 20, 20, 20]);
  assert.deepEqual(narrow.anchors.map((anchor) => anchor.referenceFontSizePx), [20, 20, 20, 20]);
  assert.deepEqual(wide.anchors.map((anchor) => [anchor.widthPx, anchor.heightPx]), [[50, 16], [7, 10], [5, 10], [24, 16]]);
  assert.deepEqual(narrow.anchors.map((anchor) => [anchor.widthPx, anchor.heightPx]), [[50, 16], [7, 10], [5, 10], [24, 16]], 'protected anchor geometry is never re-scaled');
  assert.deepEqual(wide.anchors.map((anchor) => anchor.anchorKind), ['formula', 'sup', 'sub', 'icon']);
  assertWithin(wide.anchors[1]!.baselineShiftPx, 6, 1e-9, 'sup default shift is +0.3em at the original size');
  assertWithin(wide.anchors[2]!.baselineShiftPx, -4, 1e-9, 'sub default shift is -0.2em at the original size');
  assert.equal(wide.anchors[0]!.baselineShiftPx, 0);
  assert.equal(wide.droppedAnchors, 0);
  assert.equal(narrow.droppedAnchors, 0);
  for (const result of [wide, narrow]) {
    const seen = new Map<string, number>();
    for (const line of result.lines) {
      for (const id of line.anchorIds) seen.set(id, (seen.get(id) ?? 0) + 1);
    }
    for (const id of expectedOrder) assert.equal(seen.get(id), 1, `${id} appears on exactly one line`);
    for (const anchor of result.anchors) {
      const line = result.lines[anchor.lineIndex]!;
      assert.equal(anchor.lineIndex >= 0, true);
      assert.ok(line.anchorIds.includes(anchor.anchorId));
      assert.ok(line.text.includes(anchor.text), 'the whole anchor text is rendered on one line');
      assert.ok(anchor.x >= 0 && anchor.y >= line.topPx - 1e-6, 'anchor placement stays inside its line box');
      assert.ok(anchor.y + anchor.heightPx <= line.topPx + line.heightPx + 1e-6, 'anchor glyphs are not clipped vertically');
    }
  }
  // Sticky anchors keep at least one preceding grapheme on the same line (no orphaning).
  for (const anchor of wide.anchors.filter((entry) => entry.anchorId !== 'icon-1')) {
    const line = wide.lines[anchor.lineIndex]!;
    assert.ok(line.text.indexOf(anchor.text) > 0, `${anchor.anchorId} stays glued to its preceding text`);
  }
});

test('protected anchors are never dropped by the fallback; overflow is preserved instead', () => {
  const anchored: TypesetContent = [
    { type: 'text', text: '很长很长的文本 ' },
    { type: 'protected', anchorId: 'z', anchorKind: 'icon', text: '[Z]', widthPx: 20, heightPx: 20 },
  ];
  const result = solveAdaptiveTypesetting(anchored, { width: 20, height: 20, fontSize: 20, minFontSize: 10 });
  assert.ok(result);
  assert.equal(result.ok, false);
  assert.equal(result.fontSize, 10);
  assert.equal(result.strategy, 'overflow_fallback', 'an ellipsis that would drop the last-line anchor is refused');
  assert.equal(result.anchors.length, 1);
  assert.equal(result.droppedAnchors, 0);
  assert.equal(result.anchors[0]!.anchorId, 'z');
  assert.ok(result.lines.some((line) => line.text.includes('[Z]')));
  assert.ok(result.overflowX || result.overflowY, 'the unsplittable anchor causes explicit overflow, not silent loss');

  const trimmed = solveAdaptiveTypesetting(anchorContent, { width: 90, height: 70, fontSize: 20, minFontSize: 8 });
  assert.ok(trimmed);
  assert.equal(trimmed.strategy, 'ellipsis_fallback');
  assert.equal(trimmed.truncated, true);
  assert.equal(trimmed.fontSize, 10, 'requested 8px floor is clamped to the 10px hard floor');
  assert.equal(trimmed.anchors.length, 4, 'an ellipsis may trim trailing text but never a protected anchor');
  assert.equal(trimmed.droppedAnchors, 0);
  assert.deepEqual(trimmed.anchors.map((anchor) => anchor.anchorId), ['formula-1', 'sup-1', 'sub-1', 'icon-1']);
  assert.ok(trimmed.lines.at(-1)!.text.endsWith('…'));
});

test('adaptive typesetting fails closed on invalid geometry, content, padding and measure callbacks', () => {
  assert.equal(solveAdaptiveTypesetting('x', { width: 0, height: 100 }), null);
  assert.equal(solveAdaptiveTypesetting('x', { width: 100, height: 100, fontSize: 20, minFontSize: 21 }), null);
  assert.equal(solveAdaptiveTypesetting('x', { width: 10, height: 10, padding: { left: 10 } }), null);
  assert.equal(solveAdaptiveTypesetting('x', { width: 100, height: 100, padding: -1 }), null);
  assert.equal(solveAdaptiveTypesetting('x', { width: 100, height: 100, overflowStrategy: 'clip' as unknown as 'ellipsis' }), null);
  assert.equal(solveAdaptiveTypesetting('x', { width: 100, height: 100, maxLines: 0 }), null);
  assert.equal(solveAdaptiveTypesetting('x', { width: 100, height: 100, fontSize: Number.NaN }), null);
  assert.equal(solveAdaptiveTypesetting('x', { width: 100, height: 100, minFontSize: Number.POSITIVE_INFINITY }), null);
  assert.equal(solveAdaptiveTypesetting('x', { width: 100, height: 100, lineHeight: Number.NaN }), null);
  assert.equal(solveAdaptiveTypesetting('x', { width: 100, height: 100, measureText: () => Number.NaN }), null);
  assert.equal(solveAdaptiveTypesetting('x', { width: 100, height: 100, measureText: () => -1 }), null);
  assert.equal(solveAdaptiveTypesetting(42 as unknown as TypesetContent, { width: 100, height: 100 }), null);
  const duplicate = [
    { type: 'protected', anchorId: 'same', anchorKind: 'formula', text: 'x', widthPx: 10, heightPx: 10 },
    { type: 'protected', anchorId: 'same', anchorKind: 'icon', text: 'y', widthPx: 10, heightPx: 10 },
  ] as readonly ProtectedInlineAnchorSpan[];
  assert.equal(solveAdaptiveTypesetting(duplicate, { width: 100, height: 100 }), null);
  assert.equal(solveAdaptiveTypesetting([{ type: 'protected', anchorId: 'bad', anchorKind: 'video', text: 'x', widthPx: 10 }] as unknown as TypesetContent, { width: 100, height: 100 }), null);
});
