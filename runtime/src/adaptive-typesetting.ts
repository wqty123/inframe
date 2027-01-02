/**
 * #374: generic cross-language adaptive typesetting solver.
 *
 * Given a bounded box and inline content with optional protected inline anchors
 * (formula / sup / sub / icon), the solver:
 *   1. binary-searches the largest font size in [minFontSize, fontSize] that fits;
 *   2. if only a smaller line-height can keep the font at or above the hard floor,
 *      evaluates up to eight line-height steps down to minLineHeight;
 *   3. never emits a font below the explicit hard floor (anti-'ant text');
 *   4. falls back to an honest ellipsis or overflow result rather than clipping
 *      glyphs or silently dropping a protected anchor.
 *
 * Protected anchors are atomic inline spans. They are never split across lines,
 * dropped, reordered, or re-scaled when the surrounding text shrinks: their
 * intrinsic width/height, baseline shift and original logical offset stay fixed.
 * They remain glued to the preceding grapheme by default so a superscript or
 * formula cannot be orphaned by a line break.
 *
 * The module is pure TS: text measurement is injected (production can use
 * Canvas/DirectWrite metrics); the deterministic estimator below is only a
 * fallback for headless callers and tests.
 */

export const ADAPTIVE_TYPESET_HARD_MIN_FONT_SIZE = 10;
export const ADAPTIVE_TYPESET_DEFAULT_FONT_SIZE = 18;
export const ADAPTIVE_TYPESET_DEFAULT_MIN_FONT_SIZE = 12;
export const ADAPTIVE_TYPESET_DEFAULT_LINE_HEIGHT = 1.45;
export const ADAPTIVE_TYPESET_DEFAULT_MIN_LINE_HEIGHT = 1.15;
export const ADAPTIVE_TYPESET_DEFAULT_MAX_LINE_HEIGHT_STEPS = 8;
export const ADAPTIVE_TYPESET_FONT_SIZE_PRECISION = 0.1;
export const ADAPTIVE_TYPESET_ELLIPSIS = '…';
const ADAPTIVE_TYPESET_EPSILON = 1e-6;

export const PROTECTED_INLINE_ANCHOR_KINDS = ['formula', 'sup', 'sub', 'icon', 'anchor'] as const;
export type ProtectedInlineAnchorKind = (typeof PROTECTED_INLINE_ANCHOR_KINDS)[number];

export interface TypesetTextSpan {
  readonly type?: 'text';
  readonly text: string;
}

/** A protected inline anchor: formula, superscript, subscript, icon or generic anchor. */
export interface ProtectedInlineAnchorSpan {
  readonly type: 'protected';
  readonly anchorId: string;
  readonly anchorKind: ProtectedInlineAnchorKind;
  readonly text: string;
  /** Intrinsic width; if omitted it is measured once at the original fontSize. */
  readonly widthPx?: number;
  /** Intrinsic height; if omitted it uses the original fontSize. */
  readonly heightPx?: number;
  /** Baseline shift in em at the original fontSize (positive raises superscripts). */
  readonly baselineShiftEm?: number;
  /** Default true: keep the anchor on the same line as its preceding grapheme. */
  readonly stickToPrevious?: boolean;
}

export type TypesetInlineSpan = TypesetTextSpan | ProtectedInlineAnchorSpan;
export type TypesetContent = string | readonly (string | TypesetInlineSpan)[];

export interface TypesetMeasureContext {
  readonly fontSize: number;
  readonly fontWeight?: number;
  readonly fontFamily?: string;
}

export type TypesetMeasureText = (text: string, context: TypesetMeasureContext) => number;

export type TypesetPadding = number | {
  readonly top?: number;
  readonly right?: number;
  readonly bottom?: number;
  readonly left?: number;
};

export interface AdaptiveTypesetOptions {
  /** Container width in physical pixels. */
  readonly width: number;
  /** Container height in physical pixels. */
  readonly height: number;
  readonly padding?: TypesetPadding;
  /** Preferred / starting font size. Omitted defaults to 18px. */
  readonly fontSize?: number;
  /** Explicit floor; values below the 10px hard floor are raised to it. */
  readonly minFontSize?: number;
  /** Preferred line-height multiplier (>= 1). Omitted defaults to 1.45. */
  readonly lineHeight?: number;
  /** Lowest line-height multiplier considered by the micro-adjust pass. */
  readonly minLineHeight?: number;
  /** Optional maximum line count; exceeding it triggers the overflow fallback. */
  readonly maxLines?: number;
  readonly overflowStrategy?: 'ellipsis' | 'overflow';
  readonly measureText?: TypesetMeasureText;
  readonly fontWeight?: number;
  readonly fontFamily?: string;
}

export interface TypesetLine {
  readonly index: number;
  readonly text: string;
  readonly widthPx: number;
  readonly heightPx: number;
  /** Top edge relative to the content box after padding. */
  readonly topPx: number;
  readonly anchorIds: readonly string[];
}

export interface TypesetAnchorPlacement {
  readonly anchorId: string;
  readonly anchorKind: ProtectedInlineAnchorKind;
  readonly text: string;
  /** Stable source order; never depends on the chosen font size. */
  readonly originalOrder: number;
  /** Stable logical offset in the flattened source text; never changes on shrink. */
  readonly logicalOffset: number;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly referenceFontSizePx: number;
  readonly baselineShiftEm: number;
  readonly baselineShiftPx: number;
  readonly lineIndex: number;
  /** Left edge relative to the content box after padding. */
  readonly x: number;
  readonly y: number;
}

export type AdaptiveTypesetStrategy =
  | 'preferred'
  | 'font_shrink'
  | 'line_height_adjust'
  | 'ellipsis_fallback'
  | 'overflow_fallback';

export interface AdaptiveTypesetResult {
  /** True when every glyph fits without fallback. */
  readonly ok: boolean;
  readonly strategy: AdaptiveTypesetStrategy;
  readonly fontSize: number;
  readonly minFontSize: number;
  readonly lineHeight: number;
  readonly minLineHeight: number;
  readonly lines: readonly TypesetLine[];
  readonly anchors: readonly TypesetAnchorPlacement[];
  readonly contentWidthPx: number;
  readonly contentHeightPx: number;
  readonly availableWidthPx: number;
  readonly availableHeightPx: number;
  readonly overflowX: boolean;
  readonly overflowY: boolean;
  readonly truncated: boolean;
  /** Protected anchors are never dropped; retained for auditability. */
  readonly droppedAnchors: number;
  /** Number of layout evaluations performed by the font/line-height search. */
  readonly searchProbes: number;
}

interface NormalizedOptions {
  readonly width: number;
  readonly height: number;
  readonly padding: { readonly top: number; readonly right: number; readonly bottom: number; readonly left: number };
  readonly availableWidth: number;
  readonly availableHeight: number;
  readonly fontSize: number;
  readonly minFontSize: number;
  readonly lineHeight: number;
  readonly minLineHeight: number;
  readonly maxLines: number | null;
  readonly overflowStrategy: 'ellipsis' | 'overflow';
  readonly measureText: TypesetMeasureText;
  readonly fontWeight?: number;
  readonly fontFamily?: string;
}

interface NormalizedAnchor {
  readonly anchorId: string;
  readonly anchorKind: ProtectedInlineAnchorKind;
  readonly text: string;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly baselineShiftEm: number;
  readonly baselineShiftPx: number;
  readonly stickToPrevious: boolean;
  readonly logicalOffset: number;
  readonly originalOrder: number;
  readonly referenceFontSizePx: number;
}

interface TextSeed {
  readonly kind: 'text';
  readonly text: string;
  readonly breakBefore: boolean;
}

interface AnchorSeed {
  readonly kind: 'anchor';
  readonly text: string;
  readonly breakBefore: boolean;
  readonly anchor: NormalizedAnchor;
}

interface NewlineSeed {
  readonly kind: 'newline';
  readonly text: '\n';
  readonly breakBefore: true;
}

type FlowSeed = TextSeed | AnchorSeed | NewlineSeed;

interface MeasuredUnit {
  readonly kind: 'text' | 'anchor' | 'newline';
  readonly text: string;
  readonly width: number;
  readonly breakBefore: boolean;
  readonly anchor?: NormalizedAnchor;
}

interface EvaluatedLine {
  readonly units: readonly MeasuredUnit[];
  readonly text: string;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly anchorIds: readonly string[];
}

interface LayoutEvaluation {
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly lines: readonly EvaluatedLine[];
  readonly contentWidthPx: number;
  readonly contentHeightPx: number;
  readonly overflowX: boolean;
  readonly overflowY: boolean;
  readonly fits: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.trim().length > 0 ? value : undefined;
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

type SegmenterLike = { segment(input: string): Iterable<{ readonly segment: string }> };

const GRAPHEME_SEGMENTER: SegmenterLike | null = (() => {
  try {
    const ctor = (Intl as unknown as {
      Segmenter?: new (locales?: string | string[], options?: { granularity: 'grapheme' }) => SegmenterLike;
    }).Segmenter;
    return ctor ? new ctor(undefined, { granularity: 'grapheme' }) : null;
  } catch {
    return null;
  }
})();

function splitGraphemes(text: string): readonly string[] {
  if (text.length === 0) return [];
  if (GRAPHEME_SEGMENTER) {
    const out: string[] = [];
    for (const part of GRAPHEME_SEGMENTER.segment(text)) out.push(part.segment);
    return out;
  }
  return Array.from(text);
}

const WIDE_OR_EMOJI_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\p{Extended_Pictographic}]/u;
const CLOSING_PUNCTUATION = new Set(Array.from('，。、；：？！）》」』】〕〉】…,.!?;:%)]}»’”'));
const OPENING_PUNCTUATION = new Set(Array.from('（《「『【〔〈([{«‘“'));

function firstCodePoint(text: string): string {
  const cps = Array.from(text);
  return cps[0] ?? '';
}

function lastCodePoint(text: string): string {
  const cps = Array.from(text);
  return cps[cps.length - 1] ?? '';
}

function isWhitespaceGlyph(glyph: string): boolean {
  return /^\s+$/u.test(glyph);
}

function isHardLineBreak(glyph: string): boolean {
  return /[\r\n\u2028\u2029]/u.test(glyph);
}

/** Deterministic sRGB text width estimator (em classes for CJK, Latin, emoji, spaces). */
export function estimateTypesetTextWidth(text: string, context: TypesetMeasureContext): number {
  if (typeof text !== 'string' || text.length === 0) return 0;
  const fontSize = finiteNumber(context.fontSize);
  if (fontSize === undefined || fontSize <= 0) return 0;
  let totalEm = 0;
  for (const glyph of splitGraphemes(text)) {
    if (isHardLineBreak(glyph)) continue;
    if (isWhitespaceGlyph(glyph)) {
      totalEm += 0.28;
      continue;
    }
    if (WIDE_OR_EMOJI_RE.test(glyph)) {
      totalEm += 1;
      continue;
    }
    const cp = firstCodePoint(glyph).codePointAt(0) ?? 0;
    if (cp >= 0x41 && cp <= 0x5a) totalEm += 0.64;
    else if (cp >= 0x61 && cp <= 0x7a) totalEm += 0.52;
    else if (cp >= 0x30 && cp <= 0x39) totalEm += 0.56;
    else totalEm += 0.5;
  }
  const weightFactor = (context.fontWeight ?? 400) >= 700 ? 1.04 : 1;
  return totalEm * fontSize * weightFactor;
}

function readPadding(value: unknown): NormalizedOptions['padding'] | null {
  if (value === undefined || value === null) return { top: 0, right: 0, bottom: 0, left: 0 };
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null;
    return { top: value, right: value, bottom: value, left: value };
  }
  const record = asRecord(value);
  if (!record) return null;
  const take = (key: 'top' | 'right' | 'bottom' | 'left'): number | null => {
    if (record[key] === undefined) return 0;
    const number = finiteNumber(record[key]);
    return number !== undefined && number >= 0 ? number : null;
  };
  const top = take('top'); const right = take('right'); const bottom = take('bottom'); const left = take('left');
  if (top === null || right === null || bottom === null || left === null) return null;
  return { top, right, bottom, left };
}

function normalizeOptions(options: unknown): NormalizedOptions | null {
  const record = asRecord(options);
  if (!record) return null;
  const width = finiteNumber(record.width);
  const height = finiteNumber(record.height);
  if (width === undefined || height === undefined || width <= 0 || height <= 0) return null;
  const padding = readPadding(record.padding);
  if (!padding) return null;
  const availableWidth = width - padding.left - padding.right;
  const availableHeight = height - padding.top - padding.bottom;
  if (!(availableWidth > 0) || !(availableHeight > 0)) return null;
  const rawFontSize = finiteNumber(record.fontSize);
  if (record.fontSize !== undefined && rawFontSize === undefined) return null;
  const fontSize = rawFontSize === undefined ? ADAPTIVE_TYPESET_DEFAULT_FONT_SIZE : rawFontSize;
  if (fontSize < ADAPTIVE_TYPESET_HARD_MIN_FONT_SIZE || fontSize <= 0) return null;
  const rawMinFontSize = finiteNumber(record.minFontSize);
  if (record.minFontSize !== undefined && rawMinFontSize === undefined) return null;
  const requestedMinFontSize = rawMinFontSize === undefined ? ADAPTIVE_TYPESET_DEFAULT_MIN_FONT_SIZE : rawMinFontSize;
  const minFontSize = Math.max(ADAPTIVE_TYPESET_HARD_MIN_FONT_SIZE, requestedMinFontSize);
  if (!Number.isFinite(minFontSize) || minFontSize > fontSize) return null;
  const rawLineHeight = finiteNumber(record.lineHeight);
  if (record.lineHeight !== undefined && rawLineHeight === undefined) return null;
  const lineHeight = rawLineHeight === undefined ? ADAPTIVE_TYPESET_DEFAULT_LINE_HEIGHT : rawLineHeight;
  if (lineHeight < 1) return null;
  const rawMinLineHeight = finiteNumber(record.minLineHeight);
  if (record.minLineHeight !== undefined && rawMinLineHeight === undefined) return null;
  const minLineHeight = rawMinLineHeight === undefined ? Math.min(ADAPTIVE_TYPESET_DEFAULT_MIN_LINE_HEIGHT, lineHeight) : rawMinLineHeight;
  if (minLineHeight < 1 || minLineHeight > lineHeight) return null;
  const rawMaxLines = record.maxLines;
  let maxLines: number | null = null;
  if (rawMaxLines !== undefined) {
    if (typeof rawMaxLines !== 'number' || !Number.isSafeInteger(rawMaxLines) || rawMaxLines <= 0) return null;
    maxLines = rawMaxLines;
  }
  const overflowStrategy = record.overflowStrategy === undefined ? 'ellipsis' : record.overflowStrategy;
  if (overflowStrategy !== 'ellipsis' && overflowStrategy !== 'overflow') return null;
  const measureText = record.measureText === undefined ? estimateTypesetTextWidth : record.measureText;
  if (typeof measureText !== 'function') return null;
  const fontWeight = record.fontWeight === undefined ? undefined : finiteNumber(record.fontWeight);
  if (record.fontWeight !== undefined && fontWeight === undefined) return null;
  const fontFamily = record.fontFamily === undefined ? undefined : nonEmptyString(record.fontFamily);
  if (record.fontFamily !== undefined && fontFamily === undefined) return null;
  return {
    width, height, padding, availableWidth, availableHeight, fontSize, minFontSize, lineHeight, minLineHeight,
    maxLines, overflowStrategy, measureText: measureText as TypesetMeasureText,
    ...(fontWeight !== undefined ? { fontWeight } : {}),
    ...(fontFamily !== undefined ? { fontFamily } : {}),
  };
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function breakAllowedBetween(previous: string, current: string): boolean {
  if (isWhitespaceGlyph(previous)) return true;
  if (CLOSING_PUNCTUATION.has(firstCodePoint(current))) return false;
  if (OPENING_PUNCTUATION.has(lastCodePoint(previous))) return false;
  if (WIDE_OR_EMOJI_RE.test(previous) || WIDE_OR_EMOJI_RE.test(current)) return true;
  if (previous === '-' || previous === '/' || previous === '\u2013' || previous === '\u2014') return true;
  return false;
}

interface PreparedContent {
  readonly seeds: readonly FlowSeed[];
  readonly anchors: readonly NormalizedAnchor[];
}

function prepareContent(content: unknown, options: NormalizedOptions, measureWidth: (text: string, fontSize: number) => number): PreparedContent | null {
  let spans: readonly unknown[];
  if (typeof content === 'string') spans = [content];
  else if (Array.isArray(content)) spans = content;
  else return null;
  const seeds: FlowSeed[] = [];
  const anchors: NormalizedAnchor[] = [];
  const anchorIds = new Set<string>();
  let offsetCursor = 0;
  let previousTextGlyph: string | null = null;
  for (const raw of spans) {
    if (typeof raw === 'string') {
      for (const glyph of splitGraphemes(raw)) {
        if (isHardLineBreak(glyph)) {
          seeds.push({ kind: 'newline', text: '\n', breakBefore: true });
          previousTextGlyph = null;
          continue;
        }
        const last = seeds[seeds.length - 1];
        let breakBefore: boolean;
        if (seeds.length === 0) breakBefore = true;
        else if (last && last.kind === 'newline') breakBefore = true;
        else if (isWhitespaceGlyph(glyph)) breakBefore = false;
        else if (previousTextGlyph === null) breakBefore = true;
        else breakBefore = breakAllowedBetween(previousTextGlyph, glyph);
        seeds.push({ kind: 'text', text: glyph, breakBefore });
        previousTextGlyph = glyph;
      }
      offsetCursor += raw.length;
      continue;
    }
    const record = asRecord(raw);
    if (!record) return null;
    if (record.type === 'protected') {
      const anchorId = nonEmptyString(record.anchorId);
      const anchorKind = record.anchorKind;
      if (!anchorId || anchorIds.has(anchorId)) return null;
      if (typeof anchorKind !== 'string' || !(PROTECTED_INLINE_ANCHOR_KINDS as readonly string[]).includes(anchorKind)) return null;
      if (typeof record.text !== 'string') return null;
      const text = record.text;
      let widthPx: number;
      if (record.widthPx === undefined) {
        widthPx = measureWidth(text, options.fontSize);
      } else {
        const width = finiteNumber(record.widthPx);
        if (width === undefined) return null;
        widthPx = width;
      }
      if (!(widthPx > 0)) return null;
      let heightPx: number;
      if (record.heightPx === undefined) heightPx = options.fontSize;
      else {
        const height = finiteNumber(record.heightPx);
        if (height === undefined) return null;
        heightPx = height;
      }
      if (!(heightPx > 0)) return null;
      const shiftValue = record.baselineShiftEm === undefined ? undefined : finiteNumber(record.baselineShiftEm);
      if (record.baselineShiftEm !== undefined && shiftValue === undefined) return null;
      const defaultShift = anchorKind === 'sup' ? 0.3 : anchorKind === 'sub' ? -0.2 : 0;
      const baselineShiftEm = shiftValue === undefined ? defaultShift : shiftValue;
      if (record.stickToPrevious !== undefined && typeof record.stickToPrevious !== 'boolean') return null;
      const stickToPrevious = record.stickToPrevious !== false;
      const last = seeds[seeds.length - 1];
      const breakBefore = seeds.length === 0 || (last !== undefined && last.kind === 'newline') || !stickToPrevious;
      const anchor: NormalizedAnchor = {
        anchorId, anchorKind: anchorKind as ProtectedInlineAnchorKind, text, widthPx, heightPx,
        baselineShiftEm, baselineShiftPx: baselineShiftEm * options.fontSize,
        stickToPrevious, logicalOffset: offsetCursor, originalOrder: anchors.length,
        referenceFontSizePx: options.fontSize,
      };
      anchors.push(anchor);
      anchorIds.add(anchorId);
      seeds.push({ kind: 'anchor', text, breakBefore, anchor });
      offsetCursor += text.length;
      continue;
    }
    if (record.type !== undefined && record.type !== 'text') return null;
    if (typeof record.text !== 'string') return null;
    for (const glyph of splitGraphemes(record.text)) {
      if (isHardLineBreak(glyph)) {
        seeds.push({ kind: 'newline', text: '\n', breakBefore: true });
        previousTextGlyph = null;
        continue;
      }
      const last = seeds[seeds.length - 1];
      let breakBefore: boolean;
      if (seeds.length === 0) breakBefore = true;
      else if (last && last.kind === 'newline') breakBefore = true;
      else if (isWhitespaceGlyph(glyph)) breakBefore = false;
      else if (previousTextGlyph === null) breakBefore = true;
      else breakBefore = breakAllowedBetween(previousTextGlyph, glyph);
      seeds.push({ kind: 'text', text: glyph, breakBefore });
      previousTextGlyph = glyph;
    }
    offsetCursor += record.text.length;
  }
  return { seeds, anchors };
}

function measureWidthSafely(measure: TypesetMeasureText, text: string, fontSize: number, options: NormalizedOptions): number {
  const width = measure(text, {
    fontSize,
    ...(options.fontWeight !== undefined ? { fontWeight: options.fontWeight } : {}),
    ...(options.fontFamily !== undefined ? { fontFamily: options.fontFamily } : {}),
  });
  if (typeof width !== 'number' || !Number.isFinite(width) || width < 0) {
    throw new Error('adaptive-typesetting: measureText returned a non-finite or negative width');
  }
  return width;
}

function wrapUnits(units: readonly MeasuredUnit[], maxWidth: number): { readonly lines: readonly MeasuredUnit[][]; readonly overflowX: boolean } {
  const lines: MeasuredUnit[][] = [];
  let current: MeasuredUnit[] = [];
  let currentWidth = 0;
  let overflowX = false;
  const trimLine = (line: readonly MeasuredUnit[]): MeasuredUnit[] => {
    let start = 0;
    let end = line.length;
    while (start < end && line[start]!.kind === 'text' && isWhitespaceGlyph(line[start]!.text)) start += 1;
    while (end > start && line[end - 1]!.kind === 'text' && isWhitespaceGlyph(line[end - 1]!.text)) end -= 1;
    return line.slice(start, end);
  };
  const widthOf = (line: readonly MeasuredUnit[]): number => {
    let total = 0;
    for (const unit of line) total += unit.width;
    return total;
  };
  let i = 0;
  while (i < units.length) {
    const unit = units[i]!;
    if (unit.kind === 'newline') {
      lines.push(trimLine(current));
      current = [];
      currentWidth = 0;
      i += 1;
      continue;
    }
    if (current.length === 0 && unit.kind === 'text' && isWhitespaceGlyph(unit.text)) {
      i += 1;
      continue;
    }
    if (currentWidth + unit.width <= maxWidth + ADAPTIVE_TYPESET_EPSILON) {
      current.push(unit);
      currentWidth += unit.width;
      i += 1;
      continue;
    }
    if (current.length === 0) {
      // A single grapheme/anchor wider than the whole line: never split it; report overflow.
      lines.push([unit]);
      overflowX = true;
      current = [];
      currentWidth = 0;
      i += 1;
      continue;
    }
    let breakIndex = -1;
    for (let j = current.length - 1; j >= 1; j -= 1) {
      if (current[j]!.breakBefore) { breakIndex = j; break; }
    }
    if (breakIndex > 0) {
      const carry = current.slice(breakIndex);
      const head = current.slice(0, breakIndex);
      lines.push(trimLine(head));
      current = [...carry];
      currentWidth = widthOf(current);
      continue;
    }
    if (unit.breakBefore) {
      lines.push(trimLine(current));
      current = [];
      currentWidth = 0;
      continue;
    }
    if (unit.kind === 'anchor') {
      // Sticky anchor wider than the remaining space: keep it attached to its anchor
      // grapheme on the same line and report horizontal overflow instead of splitting.
      current.push(unit);
      currentWidth += unit.width;
      overflowX = true;
      lines.push(trimLine(current));
      current = [];
      currentWidth = 0;
      i += 1;
      continue;
    }
    // Emergency break inside an overlong unbroken word (still at grapheme boundaries).
    lines.push(trimLine(current));
    current = [];
    currentWidth = 0;
  }
  if (current.length > 0) lines.push(trimLine(current));
  for (const line of lines) if (widthOf(line) > maxWidth + ADAPTIVE_TYPESET_EPSILON) overflowX = true;
  return { lines, overflowX };
}

function buildLine(units: readonly MeasuredUnit[], fontSize: number, lineHeight: number): EvaluatedLine {
  let width = 0;
  let height = fontSize * lineHeight;
  const anchorIds: string[] = [];
  let text = '';
  for (const unit of units) {
    width += unit.width;
    text += unit.text;
    if (unit.kind === 'anchor' && unit.anchor) {
      anchorIds.push(unit.anchor.anchorId);
      const needed = unit.anchor.heightPx + 2 * Math.abs(unit.anchor.baselineShiftPx);
      if (needed > height) height = needed;
    }
  }
  return { units, text, widthPx: width, heightPx: height, anchorIds };
}

function solveImpl(content: unknown, rawOptions: unknown): AdaptiveTypesetResult | null {
  const options = normalizeOptions(rawOptions);
  if (!options) return null;
  const widthCache = new Map<number, Map<string, number>>();
  const measureWidth = (text: string, fontSize: number): number => {
    let row = widthCache.get(fontSize);
    if (!row) { row = new Map<string, number>(); widthCache.set(fontSize, row); }
    const cached = row.get(text);
    if (cached !== undefined) return cached;
    const width = measureWidthSafely(options.measureText, text, fontSize, options);
    row.set(text, width);
    return width;
  };
  const prepared = prepareContent(content, options, measureWidth);
  if (!prepared) return null;
  const unitsByFontSize = new Map<number, readonly MeasuredUnit[]>();
  const measuredUnitsAt = (fontSize: number): readonly MeasuredUnit[] => {
    const cached = unitsByFontSize.get(fontSize);
    if (cached) return cached;
    const measured = prepared.seeds.map((seed): MeasuredUnit => {
      if (seed.kind === 'anchor') {
        return { kind: 'anchor', text: seed.text, width: seed.anchor.widthPx, breakBefore: seed.breakBefore, anchor: seed.anchor };
      }
      if (seed.kind === 'newline') {
        return { kind: 'newline', text: seed.text, width: 0, breakBefore: true };
      }
      return { kind: 'text', text: seed.text, width: measureWidth(seed.text, fontSize), breakBefore: seed.breakBefore };
    });
    unitsByFontSize.set(fontSize, measured);
    return measured;
  };
  const evaluateLayout = (fontSize: number, lineHeight: number): LayoutEvaluation => {
    const units = measuredUnitsAt(fontSize);
    const wrapped = wrapUnits(units, options.availableWidth);
    const lines = wrapped.lines.map((line) => buildLine(line, fontSize, lineHeight));
    let contentHeight = 0;
    let contentWidth = 0;
    for (const line of lines) { contentHeight += line.heightPx; if (line.widthPx > contentWidth) contentWidth = line.widthPx; }
    const overflowY = contentHeight > options.availableHeight + ADAPTIVE_TYPESET_EPSILON;
    const overflowX = wrapped.overflowX || contentWidth > options.availableWidth + ADAPTIVE_TYPESET_EPSILON;
    const fits = !overflowX && !overflowY && (options.maxLines === null || lines.length <= options.maxLines);
    return { fontSize, lineHeight, lines, contentWidthPx: contentWidth, contentHeightPx: contentHeight, overflowX, overflowY, fits };
  };
  let searchProbes = 0;
  const probe = (fontSize: number, lineHeight: number): LayoutEvaluation => { searchProbes += 1; return evaluateLayout(fontSize, lineHeight); };

  const lineHeights: number[] = [options.lineHeight];
  if (options.minLineHeight < options.lineHeight - ADAPTIVE_TYPESET_EPSILON) {
    const steps = ADAPTIVE_TYPESET_DEFAULT_MAX_LINE_HEIGHT_STEPS;
    for (let i = 1; i < steps; i += 1) {
      lineHeights.push(roundTo(options.lineHeight + (options.minLineHeight - options.lineHeight) * (i / steps), 4));
    }
    lineHeights.push(options.minLineHeight);
  }

  let best: LayoutEvaluation | null = null;
  for (const lh of lineHeights) {
    const atPreferred = probe(options.fontSize, lh);
    if (atPreferred.fits) {
      best = atPreferred;
      break;
    }
    const atMin = probe(options.minFontSize, lh);
    if (!atMin.fits) continue;
    let low = options.minFontSize;
    let high = options.fontSize;
    while (high - low > ADAPTIVE_TYPESET_FONT_SIZE_PRECISION) {
      const middle = (low + high) / 2;
      const evaluated = probe(middle, lh);
      if (evaluated.fits) low = middle;
      else high = middle;
    }
    const candidate = probe(low, lh);
    if (!candidate.fits) continue;
    if (best === null || candidate.fontSize > best.fontSize + 1e-9
      || (Math.abs(candidate.fontSize - best.fontSize) <= 1e-9 && candidate.lineHeight > best.lineHeight + 1e-9)) {
      best = candidate;
    }
  }

  if (best !== null) {
    const strategy: AdaptiveTypesetStrategy = best.lineHeight < options.lineHeight - ADAPTIVE_TYPESET_EPSILON
      ? 'line_height_adjust'
      : best.fontSize < options.fontSize - ADAPTIVE_TYPESET_EPSILON ? 'font_shrink' : 'preferred';
    return materialize(best, strategy, true, false, options, prepared.anchors, searchProbes);
  }

  const floorLayout = probe(options.minFontSize, options.minLineHeight);
  if (options.overflowStrategy === 'overflow') {
    return materialize(floorLayout, 'overflow_fallback', false, false, options, prepared.anchors, searchProbes);
  }
  const ellipsis = buildEllipsisFallback(floorLayout, options, measureWidth);
  if (ellipsis !== null) {
    const result = materialize(ellipsis.layout, 'ellipsis_fallback', false, true, options, prepared.anchors, searchProbes);
    return result;
  }
  return materialize(floorLayout, 'overflow_fallback', false, false, options, prepared.anchors, searchProbes);
}

function materialize(
  layout: LayoutEvaluation,
  strategy: AdaptiveTypesetStrategy,
  ok: boolean,
  truncated: boolean,
  options: NormalizedOptions,
  sourceAnchors: readonly NormalizedAnchor[],
  searchProbes: number,
): AdaptiveTypesetResult {
  let top = 0;
  const lines: TypesetLine[] = [];
  const placements: TypesetAnchorPlacement[] = [];
  let seenAnchors = 0;
  for (let lineIndex = 0; lineIndex < layout.lines.length; lineIndex += 1) {
    const line = layout.lines[lineIndex]!;
    let x = 0;
    for (const unit of line.units) {
      if (unit.kind === 'anchor' && unit.anchor) {
        const anchor = unit.anchor;
        placements.push({
          anchorId: anchor.anchorId, anchorKind: anchor.anchorKind, text: anchor.text,
          originalOrder: anchor.originalOrder, logicalOffset: anchor.logicalOffset,
          widthPx: anchor.widthPx, heightPx: anchor.heightPx, referenceFontSizePx: anchor.referenceFontSizePx,
          baselineShiftEm: anchor.baselineShiftEm, baselineShiftPx: anchor.baselineShiftPx,
          lineIndex, x, y: top + (line.heightPx - anchor.heightPx) / 2 - anchor.baselineShiftPx,
        });
        seenAnchors += 1;
      }
      x += unit.width;
    }
    lines.push({ index: lineIndex, text: line.text, widthPx: line.widthPx, heightPx: line.heightPx, topPx: top, anchorIds: line.anchorIds });
    top += line.heightPx;
  }
  const contentWidthPx = lines.reduce((max, line) => Math.max(max, line.widthPx), 0);
  const contentHeightPx = top;
  const overflowY = contentHeightPx > options.availableHeight + ADAPTIVE_TYPESET_EPSILON;
  const overflowX = contentWidthPx > options.availableWidth + ADAPTIVE_TYPESET_EPSILON;
  return {
    ok, strategy, fontSize: layout.fontSize, minFontSize: options.minFontSize, lineHeight: layout.lineHeight, minLineHeight: options.minLineHeight,
    lines, anchors: placements, contentWidthPx, contentHeightPx,
    availableWidthPx: options.availableWidth, availableHeightPx: options.availableHeight,
    overflowX, overflowY, truncated, droppedAnchors: Math.max(0, sourceAnchors.length - seenAnchors), searchProbes,
  };
}

interface EllipsisFallback {
  readonly layout: LayoutEvaluation;
}

function buildEllipsisFallback(
  floorLayout: LayoutEvaluation,
  options: NormalizedOptions,
  measureWidth: (text: string, fontSize: number) => number,
): EllipsisFallback | null {
  let usedHeight = 0;
  let keepCount = 0;
  for (const line of floorLayout.lines) {
    if (options.maxLines !== null && keepCount >= options.maxLines) break;
    if (usedHeight + line.heightPx > options.availableHeight + ADAPTIVE_TYPESET_EPSILON) break;
    usedHeight += line.heightPx;
    keepCount += 1;
  }
  if (keepCount === 0) return null;
  const kept = floorLayout.lines.slice(0, keepCount);
  const dropped = floorLayout.lines.slice(keepCount);
  for (const line of dropped) if (line.anchorIds.length > 0) return null;
  const lastIndex = kept.length - 1;
  const lastLine = kept[lastIndex]!;
  const ellipsisWidth = measureWidth(ADAPTIVE_TYPESET_ELLIPSIS, options.minFontSize);
  if (!(ellipsisWidth >= 0) || ellipsisWidth > options.availableWidth + ADAPTIVE_TYPESET_EPSILON) return null;
  let lastUnits = [...lastLine.units];
  let lastWidth = lastLine.widthPx;
  const needsTruncation = kept.length < floorLayout.lines.length || lastLine.widthPx > options.availableWidth + ADAPTIVE_TYPESET_EPSILON;
  if (needsTruncation) {
    if (lastUnits.length === 0) return null;
    while (lastUnits.length > 0 && lastWidth + ellipsisWidth > options.availableWidth + ADAPTIVE_TYPESET_EPSILON) {
      const last = lastUnits[lastUnits.length - 1]!;
      if (last.kind === 'anchor') return null;
      lastUnits.pop();
      lastWidth -= last.width;
    }
    if (lastWidth + ellipsisWidth > options.availableWidth + ADAPTIVE_TYPESET_EPSILON) return null;
    lastUnits.push({ kind: 'text', text: ADAPTIVE_TYPESET_ELLIPSIS, width: ellipsisWidth, breakBefore: false });
    lastWidth += ellipsisWidth;
  }
  const rebuiltLast = buildLine(lastUnits, floorLayout.fontSize, floorLayout.lineHeight);
  const lines = [...kept.slice(0, lastIndex), rebuiltLast];
  let contentHeight = 0; let contentWidth = 0;
  for (const line of lines) { contentHeight += line.heightPx; if (line.widthPx > contentWidth) contentWidth = line.widthPx; }
  const layout: LayoutEvaluation = {
    fontSize: floorLayout.fontSize, lineHeight: floorLayout.lineHeight, lines,
    contentWidthPx: contentWidth, contentHeightPx: contentHeight,
    overflowX: contentWidth > options.availableWidth + ADAPTIVE_TYPESET_EPSILON,
    overflowY: contentHeight > options.availableHeight + ADAPTIVE_TYPESET_EPSILON,
    fits: false,
  };
  if (layout.overflowX) return null;
  return { layout };
}

/**
 * Solve one bounded text block. Returns null for invalid options/content or an invalid
 * measurement callback; otherwise always returns an honest result with a strategy.
 */
export function solveAdaptiveTypesetting(content: TypesetContent, options: AdaptiveTypesetOptions): AdaptiveTypesetResult | null {
  try {
    return solveImpl(content, options);
  } catch {
    return null;
  }
}
