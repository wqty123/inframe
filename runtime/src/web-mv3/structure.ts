/**
 * DOM structure extraction helpers for the Web MV3 adapter (Refs #374).
 *
 * Pure and DOM-free: every function consumes the serialized WebBlock /
 * WebPageSnapshot wire objects from protocol.ts so the exact same code can be
 * unit tested in Node and used by the extension bridge. The content script
 * (extensions/web-mv3/content.js) performs the actual DOM walk and emits
 * these normalized blocks.
 *
 * The main output is a deterministic DOM node identity (nodeId) plus a
 * W3C-style TextQuote/TextPosition PinnedSpan so recall can re-anchor a
 * remembered web block after a page rewrite.
 */
import { validateNormRect, type NormRect, type PinnedSpan } from '../living-node.js';
import type { SceneCandidate } from '../types.js';
import type { WebBlock, WebPageSnapshot, WebRect, WebViewport } from './protocol.js';

/** Max chars of a block kept in one quoteExact; longer blocks truncate the quote. */
export const WEB_PINNED_SPAN_MAX_QUOTE_CHARS = 512;
/** Context chars kept before/after quoteExact for TextQuoteSelector disambiguation. */
export const WEB_PINNED_SPAN_CONTEXT_CHARS = 32;
/** Default label cap for SceneCandidate.label (whitespace-collapsed). */
export const WEB_SCENE_LABEL_MAX_CHARS = 120;

/**
 * Client-area projection layout supplied by the runtime side of the bridge.
 * All lengths MUST be CSS pixels in the same coordinate space as DOMRect
 * (for a browser that is the page viewport); normRect is a ratio, so the
 * projection is DPR-independent. The host converts normRect to physical
 * pixels with the existing normRectToPhysicalRect() round-at-edges rule.
 */
export interface WebNodeProjectionLayout {
  /** Win32 HWND of the browser window hosting the page. */
  readonly hwnd: number;
  /** Client Area width in CSS pixels. */
  readonly clientWidth: number;
  /** Client Area height in CSS pixels. */
  readonly clientHeight: number;
  /** Offset of the page viewport inside the client area (browser chrome). Default 0. */
  readonly viewportOffsetX?: number;
  /** Offset of the page viewport inside the client area (browser chrome). Default 0. */
  readonly viewportOffsetY?: number;
}

/**
 * Collapse whitespace, strip zero-width controls, trim and cap untrusted DOM
 * text. Deterministic across engines (no locale-sensitive casing).
 */
export function normalizeWebText(text: string, maxChars = 32_768): string {
  if (typeof text !== 'string') return '';
  const collapsed = text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/[\u00A0\u1680\u2000-\u200D\u2028\u2029\u202F\u205F\u3000\uFEFF]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (maxChars > 0 && collapsed.length > maxChars) return collapsed.slice(0, maxChars).trimEnd();
  return collapsed;
}

/** Deterministic document-scoped LivingNode / SceneCandidate id. */
export function webBlockNodeId(documentKey: string, ref: string): string {
  return 'dom:' + documentKey + ':' + ref;
}

/** Coarse SceneCandidate.kind: always prefixed 'dom.' so source mapping is stable. */
export function webBlockKind(block: Pick<WebBlock, 'tagName' | 'role' | 'heading' | 'href' | 'editable' | 'code'>): string {
  if (block.heading !== undefined) return 'dom.heading';
  if (block.editable === true) return 'dom.editable';
  if (block.code === true) return 'dom.code';
  if (block.href !== undefined) return 'dom.link';
  const role = (block.role ?? '').trim().toLowerCase();
  if (role.length > 0) return 'dom.' + role.replace(/[^a-z0-9_]+/g, '_').slice(0, 40);
  const tag = block.tagName.trim().toLowerCase();
  if (tag === 'img' || tag === 'svg' || tag === 'canvas' || tag === 'video' || tag === 'picture') {
    return 'dom.media';
  }
  return 'dom.text_block';
}

/** Surface classification consumed by the existing language policy gates. */
export function webBlockSurfaceKind(block: Pick<WebBlock, 'password' | 'code' | 'editable' | 'role'>): string {
  if (block.password === true) return 'password_field';
  if (block.code === true) return 'code_block';
  if (block.editable === true) return 'editable_input';
  const role = (block.role ?? '').trim().toLowerCase();
  if (role === 'math' || role === 'math_formula') return 'math_formula';
  return 'text';
}

/** Read/write capability of a web block under the LivingNode writable contract. */
export function webBlockWritable(
  block: Pick<WebBlock, 'password' | 'editable'>,
): 'native' | 'overlay' | 'readonly' {
  if (block.password === true) return 'readonly';
  if (block.editable === true) return 'native';
  return 'overlay';
}

/** Three-ring tier: focused = 0, visible = 1, retained off-screen = 2. */
export function webBlockTier(
  block: Pick<WebBlock, 'ref' | 'visible'>,
  focusedRef: string | undefined,
): 0 | 1 | 2 {
  if (focusedRef !== undefined && focusedRef === block.ref) return 0;
  return block.visible ? 1 : 2;
}

/** Intersect a viewport-relative rect with the viewport; null when fully outside. */
export function clipWebRectToViewport(rect: WebRect, viewport: WebViewport): WebRect | null {
  const left = Math.max(0, rect.x);
  const top = Math.max(0, rect.y);
  const right = Math.min(viewport.width, rect.x + rect.width);
  const bottom = Math.min(viewport.height, rect.y + rect.height);
  if (!(right > left) || !(bottom > top)) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/**
 * Project a block's viewport CSS rect into the LivingNode normRect Client
 * Area [0,1] contract. Partially visible blocks are clipped; fully off-screen
 * blocks return null. Optional baseline (CSS px from block top) is normalized
 * against the client height; fontPx stays in CSS px.
 */
export function webBlockToNormRect(
  block: Pick<WebBlock, 'rect' | 'baseline' | 'fontPx' | 'visible'>,
  snapshot: Pick<WebPageSnapshot, 'viewport'>,
  layout: WebNodeProjectionLayout,
): NormRect | null {
  if (!block.visible) return null;
  if (!(layout.clientWidth > 0) || !(layout.clientHeight > 0)) return null;
  const clipped = clipWebRectToViewport(block.rect, snapshot.viewport);
  if (clipped === null) return null;
  const offsetX = layout.viewportOffsetX ?? 0;
  const offsetY = layout.viewportOffsetY ?? 0;
  const clientWidth = layout.clientWidth;
  const clientHeight = layout.clientHeight;

  const x = clamp01((offsetX + clipped.x) / clientWidth);
  const y = clamp01((offsetY + clipped.y) / clientHeight);
  const right = clamp01((offsetX + clipped.x + clipped.width) / clientWidth);
  const bottom = clamp01((offsetY + clipped.y + clipped.height) / clientHeight);
  // A block can partly sit outside the client area (browser chrome overlap):
  // clip it to [0,1] and omit empty projections.
  if (!(right > x) || !(bottom > y)) return null;

  const out: { x: number; y: number; w: number; h: number; baseline?: number; fontPx?: number } = {
    x,
    y,
    w: right - x,
    h: bottom - y,
  };
  if (block.baseline !== undefined) {
    // Baseline stays anchored to the block's real top even when the top edge is clipped.
    const baseline = (offsetY + block.rect.y + block.baseline) / clientHeight;
    out.baseline = clamp01(Number.isFinite(baseline) ? baseline : 0);
  }
  if (block.fontPx !== undefined && block.fontPx > 0) out.fontPx = block.fontPx;
  return validateNormRect(out);
}

/** Build a SceneCandidate viewport-relative box (clipped to the viewport). */
export function webBlockSceneBox(
  block: Pick<WebBlock, 'rect'>,
  snapshot: Pick<WebPageSnapshot, 'viewport'>,
): WebRect | null {
  return clipWebRectToViewport(block.rect, snapshot.viewport);
}

/** Convert one visible block into a SceneCandidate (same id as the LivingNode). */
export function webBlockToSceneCandidate(
  snapshot: Pick<WebPageSnapshot, 'documentKey' | 'viewport' | 'epoch' | 'focusedRef'>,
  block: WebBlock,
  options: { maxLabelChars?: number } = {},
): SceneCandidate | null {
  if (!block.visible) return null;
  const box = webBlockSceneBox(block, snapshot);
  if (box === null) return null;
  const maxLabelChars = options.maxLabelChars ?? WEB_SCENE_LABEL_MAX_CHARS;
  const flat = block.text.replace(/\s+/g, ' ').trim();
  const label = flat.length > maxLabelChars
    ? flat.slice(0, Math.max(0, maxLabelChars - 1)) + '\u2026'
    : flat;
  return {
    id: webBlockNodeId(snapshot.documentKey, block.ref),
    kind: webBlockKind(block),
    label,
    box,
    ...(block.text.length > 0 ? { text: block.text } : {}),
    surfaceKind: webBlockSurfaceKind(block),
    prior: webBlockTier(block, snapshot.focusedRef) === 0 ? 1 : 0.8,
  };
}

/** All visible/intersecting blocks as SceneCandidates (stable DOM order). */
export function webSnapshotToSceneCandidates(
  snapshot: WebPageSnapshot,
  options: { maxLabelChars?: number } = {},
): SceneCandidate[] {
  const out: SceneCandidate[] = [];
  for (const block of snapshot.blocks) {
    const candidate = webBlockToSceneCandidate(snapshot, block, options);
    if (candidate !== null) out.push(candidate);
  }
  return out;
}

export interface WebDocumentTextIndex {
  /** Flat text stream: block texts joined by a single newline in block order. */
  readonly text: string;
  /** [start, end) char offsets for each block ref inside text. */
  readonly spans: ReadonlyMap<string, { readonly start: number; readonly end: number }>;
}

/**
 * Build the flat document text stream used by W3C TextPositionSelector.
 * Block order is the snapshot's extracted DOM order; empty blocks get no span.
 */
export function buildWebDocumentTextIndex(blocks: readonly WebBlock[]): WebDocumentTextIndex {
  const parts: string[] = [];
  const spans = new Map<string, { start: number; end: number }>();
  let cursor = 0;
  for (const block of blocks) {
    if (block.text.length === 0) continue;
    if (parts.length > 0) {
      parts.push('\n');
      cursor += 1;
    }
    const start = cursor;
    const end = start + block.text.length;
    parts.push(block.text);
    spans.set(block.ref, { start, end });
    cursor = end;
  }
  return { text: parts.join(''), spans };
}

function clipContext(text: string, from: number, to: number): string | undefined {
  const slice = text.slice(Math.max(0, from), Math.max(0, to));
  return slice.length > 0 ? slice : undefined;
}

/**
 * Build a TextQuote + TextPosition PinnedSpan for one block.
 * quoteExact is capped (default 512 chars) to keep observe payloads bounded; the
 * prefix/suffix context is taken from the flat document text stream so
 * reanchorPinnedSpans() in file-anchor-store.ts can disambiguate duplicates.
 */
export function buildWebPinnedSpan(
  index: WebDocumentTextIndex,
  block: Pick<WebBlock, 'ref' | 'text'>,
  normFallback?: NormRect,
  options: { maxQuoteChars?: number; contextChars?: number } = {},
): PinnedSpan | undefined {
  const span = index.spans.get(block.ref);
  if (span === undefined || block.text.length === 0) return undefined;
  const maxQuoteChars = Math.max(1, options.maxQuoteChars ?? WEB_PINNED_SPAN_MAX_QUOTE_CHARS);
  const contextChars = Math.max(0, options.contextChars ?? WEB_PINNED_SPAN_CONTEXT_CHARS);
  const quoteExact = block.text.slice(0, maxQuoteChars);
  const startOffset = span.start;
  const endOffset = startOffset + quoteExact.length;
  const prefix = clipContext(index.text, startOffset - contextChars, startOffset);
  const suffix = clipContext(index.text, endOffset, endOffset + contextChars);
  return {
    quoteExact,
    ...(prefix !== undefined ? { prefix } : {}),
    ...(suffix !== undefined ? { suffix } : {}),
    startOffset,
    endOffset,
    ...(normFallback !== undefined ? { normFallback } : {}),
  };
}

/** Build PinnedSpans for every non-empty block (keyed by ref). */
export function buildWebPinnedSpans(
  snapshot: WebPageSnapshot,
  options: { maxQuoteChars?: number; contextChars?: number; normFallbackByRef?: ReadonlyMap<string, NormRect> } = {},
): Map<string, PinnedSpan> {
  const index = buildWebDocumentTextIndex(snapshot.blocks);
  const out = new Map<string, PinnedSpan>();
  for (const block of snapshot.blocks) {
    const span = buildWebPinnedSpan(index, block, options.normFallbackByRef?.get(block.ref), options);
    if (span !== undefined) out.set(block.ref, span);
  }
  return out;
}
