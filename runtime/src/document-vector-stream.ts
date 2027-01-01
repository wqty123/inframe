/**
 * Generic document vector-stream contract for substrate adapters (Refs #374).
 *
 * A `DocumentVectorPageStream` is a deterministic, source-neutral description of
 * one rendered page in top-left page-normalized coordinates.  Page rotation and
 * CropBox are already folded into that coordinate space, so consumers never need
 * to reason about PDF's bottom-left user space.  This contract is deliberately
 * separate from `LivingNode.normRect`: the former is page-local, while the latter
 * is Client Area normalized and is produced only after applying a viewport affine.
 */
import { createHash } from 'node:crypto';

export const DOCUMENT_VECTOR_STREAM_VERSION = 1 as const;
export const DOCUMENT_VECTOR_COORDINATE_SPACE = 'documentNormalizedTopLeft' as const;
export type DocumentVectorCoordinateSpace = typeof DOCUMENT_VECTOR_COORDINATE_SPACE;

export const DOCUMENT_VECTOR_ROTATIONS = [0, 90, 180, 270] as const;
export type DocumentVectorRotation = (typeof DOCUMENT_VECTOR_ROTATIONS)[number];

export const DOCUMENT_VECTOR_SOURCE_KINDS = ['pdf', 'svg', 'generic'] as const;
export type DocumentVectorSourceKind = (typeof DOCUMENT_VECTOR_SOURCE_KINDS)[number];

/** Normalized page coordinate: top-left origin, x right, y down. */
export interface DocumentVectorPoint {
  readonly x: number;
  readonly y: number;
}

/** Page-normalized rectangle (x/y top-left, w/h sizes), normally clipped to [0,1]. */
export interface DocumentVectorRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** Column-major 2D affine matrix `[a, b, c, d, e, f]`: x' = a*x + c*y + e; y' = b*x + d*y + f. */
export type DocumentVectorAffineMatrix = readonly [number, number, number, number, number, number];

export interface DocumentVectorColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  /** Optional alpha in [0,1]; absent means fully opaque. */
  readonly alpha?: number;
}

export type DocumentVectorFillRule = 'nonzero' | 'evenodd';

export interface DocumentVectorFillStyle {
  readonly color: DocumentVectorColor;
  readonly rule: DocumentVectorFillRule;
}

export interface DocumentVectorStrokeStyle {
  readonly color: DocumentVectorColor;
  /** Width in source page units (PDF: points); consumers scale with the viewport. */
  readonly width: number;
}

export interface DocumentVectorStyle {
  readonly fill?: DocumentVectorFillStyle;
  readonly stroke?: DocumentVectorStrokeStyle;
}

export type DocumentVectorPathSegment =
  | { readonly type: 'move'; readonly x: number; readonly y: number }
  | { readonly type: 'line'; readonly x: number; readonly y: number }
  | {
      readonly type: 'cubic';
      readonly x1: number;
      readonly y1: number;
      readonly x2: number;
      readonly y2: number;
      readonly x: number;
      readonly y: number;
    }
  | { readonly type: 'close' };

export interface DocumentVectorPathCommand {
  readonly kind: 'path';
  /** Stable zero-based object index from the page-object enumerator. */
  readonly objectIndex: number;
  /** Visible-page bounding box, clipped to [0,1] while source geometry stays exact. */
  readonly bounds: DocumentVectorRect;
  /** Page-normalized paths in source paint order. Points may exceed [0,1]; clip at page edge. */
  readonly segments: readonly DocumentVectorPathSegment[];
  readonly style?: DocumentVectorStyle;
}

export interface DocumentVectorTextCommand {
  readonly kind: 'text';
  readonly objectIndex: number;
  readonly bounds: DocumentVectorRect;
  readonly text: string;
  readonly style?: DocumentVectorStyle;
}

export type DocumentVectorCommand = DocumentVectorPathCommand | DocumentVectorTextCommand;

export type DocumentVectorUnresolvedKind = 'image' | 'unsupported';

/** Objects that cannot be reproduced from vector geometry and need a raster/OCR fallback. */
export interface DocumentVectorUnresolvedObject {
  readonly objectIndex: number;
  readonly kind: DocumentVectorUnresolvedKind;
  /** Original backend kind (for example `image`, `shading`, `xobject-form`). */
  readonly sourceKind?: string;
  readonly reason: string;
  /** Visible-page bounds when the backend supplied them, clipped to [0,1]. */
  readonly bounds?: DocumentVectorRect;
}

export type DocumentVectorCompleteness = 'complete' | 'partial' | 'unsupported';

export interface DocumentVectorPageStream {
  readonly version: typeof DOCUMENT_VECTOR_STREAM_VERSION;
  readonly sourceKind: DocumentVectorSourceKind;
  readonly documentHash: string;
  readonly pageIndex: number;
  readonly pageCount: number;
  readonly rotation: DocumentVectorRotation;
  /** Visible (CropBox-intersected, post-rotation) page width in PDF points. */
  readonly pageWidthPt: number;
  /** Visible (CropBox-intersected, post-rotation) page height in PDF points. */
  readonly pageHeightPt: number;
  readonly coordinateSpace: DocumentVectorCoordinateSpace;
  readonly commands: readonly DocumentVectorCommand[];
  readonly unresolved: readonly DocumentVectorUnresolvedObject[];
  readonly completeness: DocumentVectorCompleteness;
  /** SHA-256 over this page's normalized geometry, style, and identity. */
  readonly contentHash: string;
}

export type DocumentVectorPageStreamBody = Omit<DocumentVectorPageStream, 'contentHash'>;

export type MaybePromise<T> = T | Promise<T>;

export interface DocumentVectorExtractionOptions {
  readonly signal?: AbortSignal;
  /** Adapter-enforced page budgets; fail closed before large allocations. */
  readonly maxObjects?: number;
  readonly maxSegments?: number;
  readonly maxTextChars?: number;
}

/**
 * Source-neutral extraction interface.  A PDF/pdfium adapter, an SVG adapter
 * and future document adapters return the same normalized page stream.
 */
export interface DocumentVectorStreamExtractor<TSource> {
  readonly adapterId: string;
  readonly sourceKind: DocumentVectorSourceKind;
  extractPage(source: TSource, options?: DocumentVectorExtractionOptions): MaybePromise<DocumentVectorPageStream>;
}

/** Extract pages in caller-supplied order while honoring an optional AbortSignal. */
export async function extractDocumentVectorPages<TSource>(
  extractor: DocumentVectorStreamExtractor<TSource>,
  sources: readonly TSource[],
  options?: DocumentVectorExtractionOptions,
): Promise<DocumentVectorPageStream[]> {
  const pages: DocumentVectorPageStream[] = [];
  for (const source of sources) {
    options?.signal?.throwIfAborted();
    pages.push(await extractor.extractPage(source, options));
  }
  return pages;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`${label} must be a finite number, got ${String(value)}`);
  }
  return value === 0 ? 0 : value;
}

/** Canonicalize tiny FP noise from PDF affine arithmetic (12 decimals ≈ 4e-10 pt). */
const DOCUMENT_VECTOR_COORDINATE_QUANTUM = 1e12;
function canonicalCoordinate(value: number): number {
  const scaled = value * DOCUMENT_VECTOR_COORDINATE_QUANTUM;
  if (!Number.isFinite(scaled)) return value === 0 ? 0 : value;
  const rounded = Math.round(scaled) / DOCUMENT_VECTOR_COORDINATE_QUANTUM;
  return rounded === 0 ? 0 : rounded;
}

export function validateDocumentVectorPoint(value: unknown, label = 'point'): DocumentVectorPoint {
  if (!isPlainRecord(value)) throw new TypeError(`${label} must be an object`);
  return {
    x: finiteNumber(value.x, `${label}.x`),
    y: finiteNumber(value.y, `${label}.y`),
  };
}

export function validateDocumentVectorRect(value: unknown, label = 'rect'): DocumentVectorRect {
  if (!isPlainRecord(value)) throw new TypeError(`${label} must be an object`);
  const x = finiteNumber(value.x, `${label}.x`);
  const y = finiteNumber(value.y, `${label}.y`);
  const w = finiteNumber(value.w, `${label}.w`);
  const h = finiteNumber(value.h, `${label}.h`);
  if (w < 0 || h < 0) throw new RangeError(`${label}.w and ${label}.h must be non-negative`);
  if (!Number.isFinite(x + w) || !Number.isFinite(y + h)) {
    throw new RangeError(`${label} edges overflow the finite number range`);
  }
  return { x, y, w, h };
}

export function validateDocumentVectorAffine(value: unknown, label = 'matrix'): DocumentVectorAffineMatrix {
  if (!Array.isArray(value) || value.length !== 6) {
    throw new TypeError(`${label} must be a six-number affine matrix [a,b,c,d,e,f]`);
  }
  return value.map((entry, index) => finiteNumber(entry, `${label}[${index}]`)) as unknown as DocumentVectorAffineMatrix;
}

export function validateDocumentVectorColor(value: unknown, label = 'color'): DocumentVectorColor {
  if (!isPlainRecord(value)) throw new TypeError(`${label} must be an object`);
  const r = finiteNumber(value.r, `${label}.r`);
  const g = finiteNumber(value.g, `${label}.g`);
  const b = finiteNumber(value.b, `${label}.b`);
  for (const [channel, amount] of [['r', r], ['g', g], ['b', b]] as const) {
    if (amount < 0 || amount > 1) throw new RangeError(`${label}.${channel} must be within [0,1], got ${amount}`);
  }
  const out: { r: number; g: number; b: number; alpha?: number } = { r, g, b };
  if (value.alpha !== undefined) {
    const alpha = finiteNumber(value.alpha, `${label}.alpha`);
    if (alpha < 0 || alpha > 1) throw new RangeError(`${label}.alpha must be within [0,1], got ${alpha}`);
    out.alpha = alpha;
  }
  return out;
}

/** Apply a column-major affine matrix to a point. */
export function applyDocumentVectorAffine(
  matrix: DocumentVectorAffineMatrix,
  point: DocumentVectorPoint,
): DocumentVectorPoint {
  const [a, b, c, d, e, f] = validateDocumentVectorAffine(matrix);
  const p = validateDocumentVectorPoint(point);
  return {
    x: canonicalCoordinate(finiteNumber(a * p.x + c * p.y + e, 'affine.x')),
    y: canonicalCoordinate(finiteNumber(b * p.x + d * p.y + f, 'affine.y')),
  };
}

/** Transform all four rectangle corners and return their axis-aligned bounds. */
export function transformDocumentVectorRect(
  matrix: DocumentVectorAffineMatrix,
  rect: DocumentVectorRect,
): DocumentVectorRect {
  const r = validateDocumentVectorRect(rect);
  const corners = [
    applyDocumentVectorAffine(matrix, { x: r.x, y: r.y }),
    applyDocumentVectorAffine(matrix, { x: r.x + r.w, y: r.y }),
    applyDocumentVectorAffine(matrix, { x: r.x, y: r.y + r.h }),
    applyDocumentVectorAffine(matrix, { x: r.x + r.w, y: r.y + r.h }),
  ];
  const xs = corners.map((point) => point.x);
  const ys = corners.map((point) => point.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  return validateDocumentVectorRect({
    x: canonicalCoordinate(minX),
    y: canonicalCoordinate(minY),
    w: canonicalCoordinate(maxX - minX),
    h: canonicalCoordinate(maxY - minY),
  });
}

/** Clip a page-normalized rectangle to the visible unit page; null if no area is visible. */
export function clipDocumentVectorRectToUnit(rect: DocumentVectorRect): DocumentVectorRect | null {
  const r = validateDocumentVectorRect(rect);
  const left = canonicalCoordinate(Math.max(0, r.x));
  const top = canonicalCoordinate(Math.max(0, r.y));
  const right = canonicalCoordinate(Math.min(1, r.x + r.w));
  const bottom = canonicalCoordinate(Math.min(1, r.y + r.h));
  const visibleWidth = canonicalCoordinate(right - left);
  const visibleHeight = canonicalCoordinate(bottom - top);

  // A positive-area source rect touching the page boundary has no visible
  // overlap and must be dropped; otherwise it would become a phantom zero-width
  // node at x=0/x=1.  A source zero-thickness horizontal/vertical stroke fully
  // inside the page is real geometry and stays (positive length on its other axis).
  if (r.w > 0 && visibleWidth <= 0) return null;
  if (r.h > 0 && visibleHeight <= 0) return null;
  if (r.w === 0 && (r.x < 0 || r.x > 1)) return null;
  if (r.h === 0 && (r.y < 0 || r.y > 1)) return null;
  if (r.w === 0 && r.h === 0) return null;
  if (right < left || bottom < top) return null;
  return { x: left, y: top, w: visibleWidth, h: visibleHeight };
}

function stableStringify(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
  }
  throw new TypeError(`cannot hash value of type ${typeof value}`);
}

/** Stable SHA-256 over all page-stream fields except `contentHash` itself. */
export function documentVectorPageContentHash(body: DocumentVectorPageStreamBody): string {
  const digest = createHash('sha256').update(stableStringify(body), 'utf8').digest('hex');
  return `sha256:${digest}`;
}
