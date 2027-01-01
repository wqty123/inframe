/**
 * PDF source vector-stream adapter for the #374 universal substrate contract.
 *
 * This module never parses raw PDF content streams.  A pdfium-backed producer
 * supplies `PdfVectorPageSource` from `PdfPage`/`PdfPageObject` objects (path
 * segments and backend object bounds); this adapter fails closed on malformed
 * coordinates, normalizes CropBox + rotation into top-left page coordinates,
 * preserves paint order/styles, exposes unsupported objects explicitly for a
 * raster/OCR fallback, and optionally projects vector objects into LivingNodes.
 *
 * Unlike `LivingNode.normRect`, values in `DocumentVectorPageStream` are
 * page-local.  A `PdfVectorViewport.pageToClient` affine maps them into the
 * client-normalized `normRect` required by `LivingNode`.
 */
import { createHash } from 'node:crypto';
import {
  DOCUMENT_VECTOR_COORDINATE_SPACE,
  DOCUMENT_VECTOR_STREAM_VERSION,
  applyDocumentVectorAffine,
  clipDocumentVectorRectToUnit,
  documentVectorPageContentHash,
  transformDocumentVectorRect,
  validateDocumentVectorAffine,
  validateDocumentVectorColor,
  type DocumentVectorAffineMatrix,
  type DocumentVectorColor,
  type DocumentVectorCommand,
  type DocumentVectorCompleteness,
  type DocumentVectorExtractionOptions,
  type DocumentVectorFillRule,
  type DocumentVectorPageStream,
  type DocumentVectorPageStreamBody,
  type DocumentVectorPathSegment,
  type DocumentVectorRect,
  type DocumentVectorRotation,
  type DocumentVectorStreamExtractor,
  type DocumentVectorStyle,
  type DocumentVectorUnresolvedObject,
} from './document-vector-stream.js';
import {
  assertValidLivingNodeEpoch,
  createLivingNode,
  isLivingNodeTier,
  isWritability,
  normRectToPhysicalRect,
  validateNormRect,
  type LivingNode,
  type LivingNodeTier,
  type LivingNodeWire,
  type NormRect,
  type Writability,
} from './living-node.js';
import type { SpatialObject } from './spatial.js';

export const PDF_VECTOR_STREAM_ADAPTER_ID = 'pdf-vector-source-v1' as const;

/** Generous fail-closed defaults for untrusted pdfium object enumerations. */
export const PDF_VECTOR_DEFAULT_EXTRACTION_LIMITS = Object.freeze({
  maxObjects: 16_384,
  maxSegments: 262_144,
  maxTextChars: 1_048_576,
});

export interface PdfVectorExtractionLimits {
  readonly maxObjects: number;
  readonly maxSegments: number;
  readonly maxTextChars: number;
}

/** PDF rectangle in source user space (points, bottom-left origin). */
export interface PdfRect {
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
  readonly top: number;
}

/** One pdfium-style path segment in PDF user space. */
export type PdfPathSegment =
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

export interface PdfVectorPathObject {
  readonly kind: 'path';
  readonly objectIndex: number;
  readonly bounds: PdfRect;
  readonly segments: readonly PdfPathSegment[];
  readonly fillColor?: DocumentVectorColor;
  readonly strokeColor?: DocumentVectorColor;
  readonly strokeWidthPt?: number;
  readonly fillRule?: DocumentVectorFillRule;
}

export interface PdfVectorTextObject {
  readonly kind: 'text';
  readonly objectIndex: number;
  readonly bounds: PdfRect;
  readonly text: string;
  readonly fillColor?: DocumentVectorColor;
}

export interface PdfVectorImageObject {
  readonly kind: 'image';
  readonly objectIndex: number;
  readonly bounds: PdfRect;
}

export interface PdfVectorUnsupportedObject {
  readonly kind: 'unsupported';
  readonly objectIndex: number;
  readonly bounds?: PdfRect;
  readonly sourceKind?: string;
  readonly reason?: string;
}

export type PdfVectorObjectSource =
  | PdfVectorPathObject
  | PdfVectorTextObject
  | PdfVectorImageObject
  | PdfVectorUnsupportedObject;

export interface PdfVectorPageSource {
  readonly documentHash: string;
  readonly pageIndex: number;
  readonly pageCount: number;
  readonly mediaBox: PdfRect;
  readonly cropBox?: PdfRect;
  readonly rotation?: DocumentVectorRotation;
  readonly objects: readonly PdfVectorObjectSource[];
}

export interface PdfVectorViewport {
  /** Physical client-area width/height; `normRect` is normalized against these. */
  readonly clientPhysicalWidthPx: number;
  readonly clientPhysicalHeightPx: number;
  /** Device pixel ratio metadata for raster cache identity/scaling; physical dims already include it. */
  readonly dpr: number;
  /** Page-normalized top-left coordinate -> Client Area normalized [0,1] coordinate. */
  readonly pageToClient: DocumentVectorAffineMatrix;
}

export interface PdfVectorRenderPlan {
  readonly version: typeof DOCUMENT_VECTOR_STREAM_VERSION;
  readonly documentHash: string;
  readonly pageIndex: number;
  readonly contentHash: string;
  readonly targetWidthPx: number;
  readonly targetHeightPx: number;
  readonly dpr: number;
  readonly pageToClient: DocumentVectorAffineMatrix;
  /** The unit page clip in page-normalized coordinates. */
  readonly clip: DocumentVectorRect;
  readonly commands: readonly DocumentVectorCommand[];
  readonly unresolved: readonly DocumentVectorUnresolvedObject[];
  readonly completeness: DocumentVectorCompleteness;
  readonly cacheKey: string;
}

export interface PdfVectorLivingNodeContext {
  readonly viewport: PdfVectorViewport;
  readonly epoch: number;
  readonly hwnd: number;
  /** Same timestamp is used for firstSeenTs/lastSeenTs; absent defaults to 0. */
  readonly observedAtMs?: number;
  /** Source PDF content is read-only by default; use 'overlay' for an injected view. */
  readonly writable?: Writability;
  readonly tier?: LivingNodeTier;
  readonly documentKey?: string;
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

function nonNegativeFinite(value: unknown, label: string): number {
  const n = finiteNumber(value, label);
  if (n < 0) throw new RangeError(`${label} must be non-negative, got ${n}`);
  return n;
}

function positiveFinite(value: unknown, label: string): number {
  const n = finiteNumber(value, label);
  if (n <= 0) throw new RangeError(`${label} must be positive, got ${n}`);
  return n;
}

function nonNegativeSafeInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer, got ${String(value)}`);
  }
  return value;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function readDocumentHash(value: unknown, label: string): string {
  const hash = requiredString(value, label);
  if (hash.startsWith('pdf:') || hash.startsWith('hash:')) {
    throw new TypeError(`${label} must be a content hash, not a host-key prefixed value`);
  }
  return hash;
}

function readExtractionLimit(value: unknown, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  return nonNegativeSafeInteger(value, label);
}

function readPdfExtractionLimits(options?: DocumentVectorExtractionOptions): PdfVectorExtractionLimits {
  return {
    maxObjects: readExtractionLimit(options?.maxObjects, PDF_VECTOR_DEFAULT_EXTRACTION_LIMITS.maxObjects, 'options.maxObjects'),
    maxSegments: readExtractionLimit(options?.maxSegments, PDF_VECTOR_DEFAULT_EXTRACTION_LIMITS.maxSegments, 'options.maxSegments'),
    maxTextChars: readExtractionLimit(options?.maxTextChars, PDF_VECTOR_DEFAULT_EXTRACTION_LIMITS.maxTextChars, 'options.maxTextChars'),
  };
}

function readPdfRect(value: unknown, label: string): PdfRect {
  if (!isPlainRecord(value)) throw new TypeError(`${label} must be an object`);
  const left = finiteNumber(value.left, `${label}.left`);
  const bottom = finiteNumber(value.bottom, `${label}.bottom`);
  const right = finiteNumber(value.right, `${label}.right`);
  const top = finiteNumber(value.top, `${label}.top`);
  if (right < left || top < bottom) {
    throw new RangeError(`${label} must satisfy left<=right and bottom<=top`);
  }
  if (!Number.isFinite(right - left) || !Number.isFinite(top - bottom)) {
    throw new RangeError(`${label} spans overflow the finite number range`);
  }
  return { left, bottom, right, top };
}

function readPositivePdfRect(value: unknown, label: string): PdfRect {
  const rect = readPdfRect(value, label);
  if (rect.right <= rect.left || rect.top <= rect.bottom) {
    throw new RangeError(`${label} must have positive width and height`);
  }
  return rect;
}

function intersectPdfRects(a: PdfRect, b: PdfRect): PdfRect | null {
  const left = Math.max(a.left, b.left);
  const bottom = Math.max(a.bottom, b.bottom);
  const right = Math.min(a.right, b.right);
  const top = Math.min(a.top, b.top);
  if (right <= left || top <= bottom) return null;
  return { left, bottom, right, top };
}

function readRotation(value: unknown, label: string): DocumentVectorRotation {
  if (value === undefined) return 0;
  if (value === 0 || value === 90 || value === 180 || value === 270) return value;
  throw new RangeError(`${label} must be one of 0, 90, 180, or 270, got ${String(value)}`);
}

interface PdfPageGeometry {
  readonly visibleBox: PdfRect;
  readonly rotation: DocumentVectorRotation;
  readonly pageWidthPt: number;
  readonly pageHeightPt: number;
  readonly toNormalized: DocumentVectorAffineMatrix;
}

function normalizeMatrixForCrop(box: PdfRect, rotation: DocumentVectorRotation): DocumentVectorAffineMatrix {
  const { left, bottom, right, top } = box;
  const w = right - left;
  const h = top - bottom;
  switch (rotation) {
    case 0:
      return [1 / w, 0, 0, -1 / h, -left / w, top / h];
    case 90:
      return [0, 1 / w, 1 / h, 0, -bottom / h, -left / w];
    case 180:
      return [-1 / w, 0, 0, 1 / h, right / w, -bottom / h];
    case 270:
      return [0, -1 / w, -1 / h, 0, top / h, right / w];
  }
}

function readPageGeometry(page: unknown, label = 'page'): PdfPageGeometry {
  if (!isPlainRecord(page)) throw new TypeError(`${label} must be an object`);
  const mediaBox = readPositivePdfRect(page.mediaBox, `${label}.mediaBox`);
  const cropBox = page.cropBox === undefined ? mediaBox : readPositivePdfRect(page.cropBox, `${label}.cropBox`);
  const visibleBox = intersectPdfRects(mediaBox, cropBox);
  if (visibleBox === null) throw new RangeError(`${label}.cropBox does not intersect mediaBox`);
  const rotation = readRotation(page.rotation, `${label}.rotation`);
  const swapped = rotation === 90 || rotation === 270;
  const pageWidthPt = swapped ? visibleBox.top - visibleBox.bottom : visibleBox.right - visibleBox.left;
  const pageHeightPt = swapped ? visibleBox.right - visibleBox.left : visibleBox.top - visibleBox.bottom;
  return { visibleBox, rotation, pageWidthPt, pageHeightPt, toNormalized: normalizeMatrixForCrop(visibleBox, rotation) };
}

/** PDF points -> page-normalized top-left affine, already including CropBox and rotation. */
export function pdfPageToNormalizedMatrix(page: PdfVectorPageSource): DocumentVectorAffineMatrix {
  return readPageGeometry(page).toNormalized;
}

function readFillRule(value: unknown, label: string): DocumentVectorFillRule {
  if (value === undefined) return 'nonzero';
  if (value === 'nonzero' || value === 'evenodd') return value;
  throw new TypeError(`${label} must be 'nonzero' or 'evenodd', got ${String(value)}`);
}

function readStyle(object: Record<string, unknown>, label: string): DocumentVectorStyle | undefined {
  const out: { fill?: { color: DocumentVectorColor; rule: DocumentVectorFillRule }; stroke?: { color: DocumentVectorColor; width: number } } = {};
  if (object.fillColor !== undefined) {
    out.fill = {
      color: validateDocumentVectorColor(object.fillColor, `${label}.fillColor`),
      rule: readFillRule(object.fillRule, `${label}.fillRule`),
    };
  } else if (object.fillRule !== undefined) {
    readFillRule(object.fillRule, `${label}.fillRule`);
  }
  if (object.strokeColor !== undefined) {
    let width = 1;
    if (object.strokeWidthPt !== undefined) width = nonNegativeFinite(object.strokeWidthPt, `${label}.strokeWidthPt`);
    out.stroke = { color: validateDocumentVectorColor(object.strokeColor, `${label}.strokeColor`), width };
  } else if (object.strokeWidthPt !== undefined) {
    nonNegativeFinite(object.strokeWidthPt, `${label}.strokeWidthPt`);
  }
  return out.fill === undefined && out.stroke === undefined ? undefined : out;
}

function readPathSegment(value: unknown, label: string): DocumentVectorPathSegment {
  if (!isPlainRecord(value)) throw new TypeError(`${label} must be an object`);
  if (value.type === 'close') return { type: 'close' };
  if (value.type === 'move' || value.type === 'line') {
    return { type: value.type, x: finiteNumber(value.x, `${label}.x`), y: finiteNumber(value.y, `${label}.y`) };
  }
  if (value.type === 'cubic') {
    return {
      type: 'cubic',
      x1: finiteNumber(value.x1, `${label}.x1`),
      y1: finiteNumber(value.y1, `${label}.y1`),
      x2: finiteNumber(value.x2, `${label}.x2`),
      y2: finiteNumber(value.y2, `${label}.y2`),
      x: finiteNumber(value.x, `${label}.x`),
      y: finiteNumber(value.y, `${label}.y`),
    };
  }
  throw new TypeError(`${label}.type is unsupported: ${String(value.type)}`);
}

function normalizePathSegment(segment: DocumentVectorPathSegment, matrix: DocumentVectorAffineMatrix): DocumentVectorPathSegment {
  switch (segment.type) {
    case 'close':
      return segment;
    case 'move':
    case 'line':
      return { type: segment.type, ...applyDocumentVectorAffine(matrix, { x: segment.x, y: segment.y }) };
    case 'cubic': {
      const p1 = applyDocumentVectorAffine(matrix, { x: segment.x1, y: segment.y1 });
      const p2 = applyDocumentVectorAffine(matrix, { x: segment.x2, y: segment.y2 });
      const p = applyDocumentVectorAffine(matrix, { x: segment.x, y: segment.y });
      return { type: 'cubic', x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y, x: p.x, y: p.y };
    }
  }
}

function visibleNormalizedBounds(
  bounds: PdfRect,
  matrix: DocumentVectorAffineMatrix,
): DocumentVectorRect | null {
  return clipDocumentVectorRectToUnit(transformDocumentVectorRect(matrix, {
    x: bounds.left,
    y: bounds.bottom,
    w: bounds.right - bounds.left,
    h: bounds.top - bounds.bottom,
  }));
}

function normalizePdfVectorObject(
  value: unknown,
  index: number,
  matrix: DocumentVectorAffineMatrix,
  pageLabel: string,
  limits: PdfVectorExtractionLimits,
  signal?: AbortSignal,
): { command?: DocumentVectorCommand; unresolved?: DocumentVectorUnresolvedObject } {
  if (!isPlainRecord(value)) throw new TypeError(`${pageLabel}.objects[${index}] must be an object`);
  const objectIndex = nonNegativeSafeInteger(value.objectIndex, `${pageLabel}.objects[${index}].objectIndex`);
  const label = `${pageLabel}.objects[${index}]`;
  if (value.kind === 'path') {
    const bounds = readPdfRect(value.bounds, `${label}.bounds`);
    if (!Array.isArray(value.segments) || value.segments.length === 0) {
      throw new TypeError(`${label}.segments must be a non-empty array`);
    }
    const segments = value.segments.map((segment, segIndex) => {
      signal?.throwIfAborted();
      return readPathSegment(segment, `${label}.segments[${segIndex}]`);
    });
    if (segments[0]?.type !== 'move') {
      throw new RangeError(`${label}.segments must begin with a move segment`);
    }
    const style = readStyle(value, label);
    // Visibility is decided on the un-clamped page rect.  Clamping first would
    // collapse completely off-page objects into phantom x=0/x=1 zero-width nodes.
    const visibleBounds = visibleNormalizedBounds(bounds, matrix);
    if (visibleBounds === null) return {};
    const normalizedSegments = segments.map((segment, segIndex) => {
      if ((segIndex & 0x3ff) === 0) signal?.throwIfAborted();
      return normalizePathSegment(segment, matrix);
    });
    const command: DocumentVectorCommand = {
      kind: 'path',
      objectIndex,
      bounds: visibleBounds,
      segments: normalizedSegments,
      ...(style !== undefined ? { style } : {}),
    };
    return { command };
  }
  if (value.kind === 'text') {
    if (typeof value.text !== 'string') throw new TypeError(`${label}.text must be a string`);
    if (value.text.length > limits.maxTextChars) {
      throw new RangeError(`${label}.text exceeds maxTextChars (${limits.maxTextChars})`);
    }
    const style = readStyle(value, label);
    const visibleBounds = visibleNormalizedBounds(readPdfRect(value.bounds, `${label}.bounds`), matrix);
    if (visibleBounds === null) return {};
    const command: DocumentVectorCommand = {
      kind: 'text',
      objectIndex,
      bounds: visibleBounds,
      text: value.text,
      ...(style !== undefined ? { style } : {}),
    };
    return { command };
  }
  if (value.kind === 'image') {
    const visibleBounds = visibleNormalizedBounds(readPdfRect(value.bounds, `${label}.bounds`), matrix);
    if (visibleBounds === null) return {};
    return {
      unresolved: {
        objectIndex,
        kind: 'image',
        sourceKind: 'image',
        reason: 'image object is not source-vector geometry; use a raster/OCR fallback',
        bounds: visibleBounds,
      },
    };
  }
  if (value.kind === 'unsupported') {
    let bounds: DocumentVectorRect | undefined;
    if (value.bounds !== undefined) {
      const visibleBounds = visibleNormalizedBounds(readPdfRect(value.bounds, `${label}.bounds`), matrix);
      if (visibleBounds === null) return {};
      bounds = visibleBounds;
    }
    const sourceKind = value.sourceKind === undefined ? 'unsupported' : requiredString(value.sourceKind, `${label}.sourceKind`);
    const reason = value.reason === undefined ? 'unsupported PDF page object; use a raster/OCR fallback' : requiredString(value.reason, `${label}.reason`);
    if (sourceKind.length > limits.maxTextChars) throw new RangeError(`${label}.sourceKind exceeds maxTextChars (${limits.maxTextChars})`);
    if (reason.length > limits.maxTextChars) throw new RangeError(`${label}.reason exceeds maxTextChars (${limits.maxTextChars})`);
    return {
      unresolved: {
        objectIndex,
        kind: 'unsupported',
        sourceKind,
        reason,
        ...(bounds !== undefined ? { bounds } : {}),
      },
    };
  }
  throw new TypeError(`${label}.kind is unsupported: ${String(value.kind)}`);
}

/** Normalize one pdfium-backed page source into the generic vector-stream contract. */
export function normalizePdfVectorPage(
  source: PdfVectorPageSource,
  options?: DocumentVectorExtractionOptions,
): DocumentVectorPageStream {
  if (!isPlainRecord(source)) throw new TypeError('PDF vector page source must be an object');
  options?.signal?.throwIfAborted();
  const limits = readPdfExtractionLimits(options);
  const documentHash = readDocumentHash(source.documentHash, 'page.documentHash');
  const pageCount = nonNegativeSafeInteger(source.pageCount, 'page.pageCount');
  if (pageCount === 0) throw new RangeError('page.pageCount must be positive');
  const pageIndex = nonNegativeSafeInteger(source.pageIndex, 'page.pageIndex');
  if (pageIndex >= pageCount) throw new RangeError(`page.pageIndex must be less than pageCount (${pageCount})`);
  const geometry = readPageGeometry(source);
  if (!Array.isArray(source.objects)) throw new TypeError('page.objects must be an array');
  if (source.objects.length > limits.maxObjects) {
    throw new RangeError(`page.objects exceeds maxObjects (${limits.maxObjects}), got ${source.objects.length}`);
  }
  const seen = new Set<number>();
  const commands: DocumentVectorCommand[] = [];
  const unresolved: DocumentVectorUnresolvedObject[] = [];
  let totalSegments = 0;
  let totalTextChars = 0;
  for (const [index, raw] of source.objects.entries()) {
    options?.signal?.throwIfAborted();
    if (isPlainRecord(raw)) {
      const objectIndex = nonNegativeSafeInteger(raw.objectIndex, `page.objects[${index}].objectIndex`);
      if (seen.has(objectIndex)) throw new RangeError(`page.objects has duplicate objectIndex ${objectIndex}`);
      seen.add(objectIndex);
      if (raw.kind === 'path' && Array.isArray(raw.segments)) {
        totalSegments += raw.segments.length;
        if (totalSegments > limits.maxSegments) {
          throw new RangeError(`page path segments exceed maxSegments (${limits.maxSegments})`);
        }
      }
    }
    const normalized = normalizePdfVectorObject(
      raw, index, geometry.toNormalized, 'page', limits, options?.signal,
    );
    if (normalized.command !== undefined) commands.push(normalized.command);
    if (normalized.unresolved !== undefined) unresolved.push(normalized.unresolved);
    if (normalized.command?.kind === 'text') totalTextChars += normalized.command.text.length;
    if (normalized.unresolved !== undefined) {
      totalTextChars += normalized.unresolved.reason.length;
      totalTextChars += normalized.unresolved.sourceKind?.length ?? 0;
    }
    if (totalTextChars > limits.maxTextChars) {
      throw new RangeError(`page text and unresolved-reason characters exceed maxTextChars (${limits.maxTextChars})`);
    }
  }
  const completeness: DocumentVectorCompleteness =
    unresolved.length === 0 ? 'complete' : commands.length === 0 ? 'unsupported' : 'partial';
  const body: DocumentVectorPageStreamBody = {
    version: DOCUMENT_VECTOR_STREAM_VERSION,
    sourceKind: 'pdf',
    documentHash,
    pageIndex,
    pageCount,
    rotation: geometry.rotation,
    pageWidthPt: geometry.pageWidthPt,
    pageHeightPt: geometry.pageHeightPt,
    coordinateSpace: DOCUMENT_VECTOR_COORDINATE_SPACE,
    commands,
    unresolved,
    completeness,
  };
  const result = deepFreezeValue({ ...body, contentHash: documentVectorPageContentHash(body) });
  VERIFIED_PDF_STREAMS.add(result);
  return result;
}

export class PdfVectorStreamAdapter implements DocumentVectorStreamExtractor<PdfVectorPageSource> {
  readonly adapterId = PDF_VECTOR_STREAM_ADAPTER_ID;
  readonly sourceKind = 'pdf' as const;

  extractPage(source: PdfVectorPageSource, options?: DocumentVectorExtractionOptions): DocumentVectorPageStream {
    return normalizePdfVectorPage(source, options);
  }
}

export const pdfVectorStreamAdapter = new PdfVectorStreamAdapter();

export function validatePdfVectorViewport(value: unknown): PdfVectorViewport {
  if (!isPlainRecord(value)) throw new TypeError('viewport must be an object');
  return {
    clientPhysicalWidthPx: positiveFinite(value.clientPhysicalWidthPx, 'viewport.clientPhysicalWidthPx'),
    clientPhysicalHeightPx: positiveFinite(value.clientPhysicalHeightPx, 'viewport.clientPhysicalHeightPx'),
    dpr: positiveFinite(value.dpr, 'viewport.dpr'),
    pageToClient: validateDocumentVectorAffine(value.pageToClient, 'viewport.pageToClient'),
  };
}

const VERIFIED_PDF_STREAMS = new WeakSet<object>();

function deepFreezeValue<T>(value: T, seen: WeakSet<object> = new WeakSet()): T {
  if (value === null || typeof value !== 'object') return value;
  const objectValue = value as unknown as object;
  if (seen.has(objectValue)) return value;
  seen.add(objectValue);
  for (const key of Reflect.ownKeys(objectValue)) {
    const child = (objectValue as Record<PropertyKey, unknown>)[key];
    if (child !== null && typeof child === 'object') deepFreezeValue(child, seen);
  }
  Object.freeze(objectValue);
  return value;
}

function assertPdfStream(stream: DocumentVectorPageStream): void {
  if (!isPlainRecord(stream)) throw new TypeError('stream must be a DocumentVectorPageStream');
  if (stream.sourceKind !== 'pdf' || stream.version !== DOCUMENT_VECTOR_STREAM_VERSION) {
    throw new TypeError('stream must be a current-version PDF DocumentVectorPageStream');
  }
  if (stream.coordinateSpace !== DOCUMENT_VECTOR_COORDINATE_SPACE) {
    throw new TypeError('stream.coordinateSpace must be documentNormalizedTopLeft');
  }
  // A verified stream is immutable (deep-frozen), so cache keys/plans reuse it
  // without paying another O(page) SHA-256 on every render-plan lookup.
  if (VERIFIED_PDF_STREAMS.has(stream)) return;
  const { contentHash, ...body } = stream;
  if (typeof contentHash !== 'string' || documentVectorPageContentHash(body) !== contentHash) {
    throw new Error('PDF vector stream contentHash does not match its normalized body');
  }
  // Freezing also protects render-plan/source arrays from mutation after verification.
  deepFreezeValue(stream);
  VERIFIED_PDF_STREAMS.add(stream);
}

/** Content hash + normalized geometry + physical target + DPR are all cache inputs. */
export function pdfVectorRenderCacheKey(stream: DocumentVectorPageStream, viewport: PdfVectorViewport): string {
  assertPdfStream(stream);
  const v = validatePdfVectorViewport(viewport);
  const payload = [
    'pdf-vector-render-v1',
    stream.documentHash,
    stream.pageIndex,
    stream.contentHash,
    stream.pageWidthPt,
    stream.pageHeightPt,
    stream.rotation,
    v.clientPhysicalWidthPx,
    v.clientPhysicalHeightPx,
    v.dpr,
    ...v.pageToClient,
  ];
  const digest = createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
  return `pdf-vector-render:sha256:${digest}`;
}

/** Hand a cached normalized page plus its viewport transform to a renderer (no rasterizing here). */
export function buildPdfVectorRenderPlan(
  stream: DocumentVectorPageStream,
  viewport: PdfVectorViewport,
): PdfVectorRenderPlan {
  assertPdfStream(stream);
  const v = validatePdfVectorViewport(viewport);
  return {
    version: stream.version,
    documentHash: stream.documentHash,
    pageIndex: stream.pageIndex,
    contentHash: stream.contentHash,
    targetWidthPx: v.clientPhysicalWidthPx,
    targetHeightPx: v.clientPhysicalHeightPx,
    dpr: v.dpr,
    pageToClient: v.pageToClient,
    clip: { x: 0, y: 0, w: 1, h: 1 },
    commands: stream.commands,
    unresolved: stream.unresolved,
    completeness: stream.completeness,
    cacheKey: pdfVectorRenderCacheKey(stream, v),
  };
}

/** Host identity matching bridge.ts's `hash:<documentHash>` precedence when documentHash is present. */
export function pdfVectorHostKey(documentHash: string): string {
  return `hash:${readDocumentHash(documentHash, 'documentHash')}`;
}

/** Stable node id: `pdf:<documentHash>:p<pageIndex>:o<objectIndex>`. */
export function pdfVectorNodeId(documentHash: string, pageIndex: number, objectIndex: number): string {
  nonNegativeSafeInteger(pageIndex, 'pageIndex');
  nonNegativeSafeInteger(objectIndex, 'objectIndex');
  return `pdf:${readDocumentHash(documentHash, 'documentHash')}:p${pageIndex}:o${objectIndex}`;
}

/**
 * Existing SpatialObjectGraph accepts only positive-area pixel boxes.  A genuine
 * zero-thickness or sub-pixel stroked line stays in the page stream, but its
 * LivingNode hit box is widened to at least one rounded physical pixel on an
 * axis whose physical box would otherwise collapse to zero.
 */
function ensurePositiveAreaHitRect(normRect: NormRect, widthPx: number, heightPx: number): NormRect {
  const validated = validateNormRect(normRect);
  const physical = normRectToPhysicalRect(validated, widthPx, heightPx);
  let { x, y, w, h } = validated;
  if (physical.width === 0) {
    const span = Math.min(1, 1 / widthPx);
    x = Math.min(1 - span, Math.max(0, x - span / 2));
    w = span;
  }
  if (physical.height === 0) {
    const span = Math.min(1, 1 / heightPx);
    y = Math.min(1 - span, Math.max(0, y - span / 2));
    h = span;
  }
  return validateNormRect({ x, y, w, h });
}

function nodeLabel(command: DocumentVectorCommand): string {
  if (command.kind === 'text') {
    const collapsed = command.text.replace(/\s+/g, ' ').trim();
    if (collapsed.length > 0) return collapsed.length > 80 ? `${collapsed.slice(0, 79)}…` : collapsed;
    return `PDF vector text #${command.objectIndex}`;
  }
  return `PDF vector path #${command.objectIndex}`;
}

/**
 * Project visible vector commands to LivingNodes.  The client-normalized
 * `normRect` is the page-normalized bounds passed through `viewport.pageToClient`
 * and clipped to the Client Area.  Unresolved image/shading objects produce no
 * vector node (callers should use their raster/OCR fallback).
 */
export function buildPdfVectorLivingNodes(
  stream: DocumentVectorPageStream,
  context: PdfVectorLivingNodeContext,
): LivingNode[] {
  assertPdfStream(stream);
  if (!isPlainRecord(context)) throw new TypeError('context must be an object');
  const viewport = validatePdfVectorViewport(context.viewport);
  const epoch = assertValidLivingNodeEpoch(context.epoch, 'context.epoch');
  const hwnd = nonNegativeSafeInteger(context.hwnd, 'context.hwnd');
  const observedAtMs = context.observedAtMs === undefined ? 0 : nonNegativeFinite(context.observedAtMs, 'context.observedAtMs');
  const writable = context.writable === undefined ? 'readonly' : context.writable;
  if (!isWritability(writable)) throw new TypeError(`context.writable is invalid: ${String(writable)}`);
  const tier = context.tier === undefined ? 1 : context.tier;
  if (!isLivingNodeTier(tier)) throw new RangeError(`context.tier must be 0, 1, or 2, got ${String(tier)}`);
  if (context.documentKey !== undefined && typeof context.documentKey !== 'string') {
    throw new TypeError('context.documentKey must be a string');
  }
  const hostKey = pdfVectorHostKey(stream.documentHash);
  const documentKey = context.documentKey !== undefined && context.documentKey.length > 0
    ? context.documentKey
    : hostKey;
  const nodes: LivingNode[] = [];
  for (const command of stream.commands) {
    const transformed = transformDocumentVectorRect(viewport.pageToClient, command.bounds);
    const clipped = clipDocumentVectorRectToUnit(transformed);
    if (clipped === null) continue;
    const normRect = ensurePositiveAreaHitRect(
      validateNormRect(clipped),
      viewport.clientPhysicalWidthPx,
      viewport.clientPhysicalHeightPx,
    );
    const box = normRectToPhysicalRect(normRect, viewport.clientPhysicalWidthPx, viewport.clientPhysicalHeightPx);
    const nodeId = pdfVectorNodeId(stream.documentHash, stream.pageIndex, command.objectIndex);
    const spatial: SpatialObject = {
      objectId: nodeId,
      source: 'detected_element',
      kind: command.kind === 'path' ? 'pdf.vector.path' : 'pdf.vector.text',
      label: nodeLabel(command),
      box,
      ...(command.kind === 'text' ? { text: command.text } : {}),
      hwnd,
      firstSeenTs: observedAtMs,
      lastSeenTs: observedAtMs,
      relations: {},
    };
    const wire: LivingNodeWire = {
      nodeId,
      epoch,
      substrate: 'pdf',
      normRect,
      anchor: {
        hwnd,
        rect: { x: normRect.x, y: normRect.y, width: normRect.w, height: normRect.h },
        coordinateSpace: 'clientNormalized',
        documentKey,
        hostKey,
        documentHash: stream.documentHash,
      },
      writable,
      ...(command.kind === 'text' && command.text.length > 0
        ? { pinnedSpans: [{ quoteExact: command.text, pageIndex: stream.pageIndex, normFallback: normRect }] }
        : {}),
      tier,
    };
    const node = createLivingNode(spatial, wire);
    // validateLivingNodeWire intentionally mirrors the native wire anchor (which omits
    // runtime-only hostKey/documentHash), so re-enrich the runtime LivingNode anchor.
    nodes.push({
      ...node,
      anchor: { ...node.anchor, hostKey, documentHash: stream.documentHash },
    });
  }
  return nodes;
}
