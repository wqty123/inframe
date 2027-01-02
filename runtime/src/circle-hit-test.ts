/**
 * #374: pure-TS local circle-to-object hit-testing for observe's structured boxes.
 *
 * A freehand circle/stroke is a polyline point set. Semi-closed strokes get an
 * implicit closing edge; closed strokes and duplicate trailing points are
 * normalized to an open ring. Every structured candidate is scored from the
 * exact polygon/bounding-box overlap area plus the center distance between the
 * stroke centroid and the object center. No LLM, network, DOM or host call is
 * involved: this is a deterministic local calculation over observe-shaped data.
 *
 * When no structured box matches (for example the user circled empty pixels or a
 * picture without UIA boxes), the result carries a bounded pixel-region fallback
 * (the stroke's clipped bounding box) so callers can crop/OCR/ask about that
 * region instead of inventing an object reference.
 */

import type { Point, Rect } from './types.js';

export const CIRCLE_HIT_TEST_PROTOCOL = 'newtype.circle-hit.v1' as const;
export const CIRCLE_HIT_DEFAULT_MAX_HITS = 8;
export const CIRCLE_HIT_DEFAULT_MAX_CONTEXT_CHARS = 280;
export const CIRCLE_HIT_DEFAULT_OVERLAP_WEIGHT = 0.7;
export const CIRCLE_HIT_DEFAULT_CENTER_WEIGHT = 0.3;
export const CIRCLE_HIT_DEFAULT_MAX_POINTS = 2048;
export const CIRCLE_HIT_DEFAULT_MIN_OVERLAP_AREA = 1e-6;
const CIRCLE_HIT_MAX_LABEL_CHARS = 120;
const CIRCLE_HIT_GEOMETRY_EPSILON = 1e-9;

/** Normalized closed polygon derived from a freehand stroke. */
export interface NormalizedCircleStroke {
  /** Open ring vertices; the closing edge is implicit from the last point to the first. */
  readonly points: readonly Point[];
  /** True when the caller supplied closed=true or the last point coincided with the first. */
  readonly closed: boolean;
  /** True when hit-testing supplied the implicit closing edge (a semi-closed stroke). */
  readonly autoClosed: boolean;
  readonly bounds: Rect;
  /** Absolute polygon area in square pixels. */
  readonly area: number;
  /** Area-weighted polygon centroid in screen pixels. */
  readonly centroid: Point;
}

export interface CircleStrokeNormalizeOptions {
  /** Reject strokes longer than this bound (default 2048 vertices). */
  readonly maxPoints?: number;
}

/** A normalized structured candidate extracted from observe or supplied by a caller. */
export interface CircleHitCandidate {
  readonly id: string;
  readonly source: string;
  readonly kind: string;
  readonly label: string;
  readonly text?: string;
  readonly box: Rect;
  readonly hwnd?: number;
  readonly untrusted?: true;
}

/** Stable structured reference returned with every hit. */
export interface CircleHitObjectRef {
  readonly id: string;
  readonly source: string;
  readonly kind: string;
  readonly label: string;
  readonly hwnd?: number;
  readonly untrusted?: true;
}

/** Bounded context slice for a hit; safe to put directly into an LLM prompt. */
export interface CircleHitContextSlice {
  readonly id: string;
  readonly source: string;
  readonly kind: string;
  readonly label: string;
  readonly box: Rect;
  readonly text?: string;
  readonly textLength?: number;
  readonly textTruncated?: boolean;
  readonly untrusted?: true;
}

export interface CircleHit {
  readonly reference: CircleHitObjectRef;
  readonly contextSlice: CircleHitContextSlice;
  /** Weighted overlap + center-distance score in [0, 1]. */
  readonly score: number;
  /** Exact polygon/box intersection area in square pixels. */
  readonly overlapArea: number;
  /** overlapArea / object box area (clamped to [0, 1]). */
  readonly overlapRatio: number;
  /** overlapArea / stroke polygon area (clamped to [0, 1]). */
  readonly strokeOverlapRatio: number;
  /** Euclidean distance between the stroke centroid and the object center, in pixels. */
  readonly centerDistance: number;
  /** Scale-normalized center score: 1 / (1 + centerDistance / strokeRadius). */
  readonly centerDistanceScore: number;
  /** True when the object center lies inside the stroke polygon. */
  readonly containsCenter: boolean;
}

export interface CircleHitTestOptions {
  /** Default 8; bounded to 1..64. */
  readonly maxHits?: number;
  /** Default 280; bounded to 1..4096. */
  readonly maxContextChars?: number;
  /** Default 0.7. */
  readonly overlapWeight?: number;
  /** Default 0.3. */
  readonly centerWeight?: number;
  /** Default 0 (keep every positive-overlap candidate). */
  readonly minScore?: number;
  /** Default 1e-6 square pixels. */
  readonly minOverlapArea?: number;
  /** Optional screen/viewport rect used to clip the pixel fallback. */
  readonly viewport?: Rect;
  /** Default 2048 vertices. */
  readonly maxStrokePoints?: number;
}

export interface CirclePixelRegion {
  readonly kind: 'pixel_region';
  readonly source: 'stroke_bounds';
  readonly reason: 'no_structured_candidates' | 'no_structured_hit';
  readonly box: Rect;
  /** Original stroke bounding box before viewport clipping. */
  readonly strokeBounds: Rect;
  readonly clipped: boolean;
  readonly area: number;
}

export interface CircleHitTestResult {
  readonly protocol: typeof CIRCLE_HIT_TEST_PROTOCOL;
  /** Null for invalid/degenerate input (fail closed, never a guessed hit). */
  readonly stroke: NormalizedCircleStroke | null;
  /** Hits sorted from best to worst. */
  readonly hits: readonly CircleHit[];
  /** Convenience alias for hits[0], or null. */
  readonly selected: CircleHit | null;
  /** Pixel-region fallback when no structured hit was produced. */
  readonly fallback: CirclePixelRegion | null;
  /** Valid candidate boxes scored. */
  readonly evaluated: number;
  /** Candidate entries skipped for missing id/box or malformed geometry. */
  readonly ignored: number;
  /** Positive-overlap candidates after minScore, before maxHits truncation. */
  readonly matched: number;
  readonly truncated: boolean;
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

function normalizeRect(value: unknown): Rect | null {
  const record = asRecord(value);
  if (!record) return null;
  const x = finiteNumber(record.x);
  const y = finiteNumber(record.y);
  const width = finiteNumber(record.width) ?? finiteNumber(record.w);
  const height = finiteNumber(record.height) ?? finiteNumber(record.h);
  if (x === undefined || y === undefined || width === undefined || height === undefined) return null;
  if (width <= 0 || height <= 0) return null;
  if (!Number.isFinite(x + width) || !Number.isFinite(y + height)) return null;
  return { x, y, width, height };
}

function parsePoint(value: unknown): Point | null {
  if (Array.isArray(value)) {
    if (value.length !== 2) return null;
    const x = value[0];
    const y = value[1];
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return null;
    return { x, y };
  }
  const record = asRecord(value);
  if (!record) return null;
  const x = finiteNumber(record.x);
  const y = finiteNumber(record.y);
  if (x === undefined || y === undefined) return null;
  return { x, y };
}

interface ParsedStroke {
  readonly points: readonly Point[];
  readonly closed?: boolean;
}

function parseStrokeSource(source: unknown, depth: number): ParsedStroke | null {
  if (depth > 4) return null;
  if (Array.isArray(source)) {
    if (source.length === 0) return { points: [] };
    if (source.every((item) => typeof item === 'number')) {
      if (source.length % 2 !== 0) return null;
      const points: Point[] = [];
      for (let i = 0; i < source.length; i += 2) {
        const x = source[i];
        const y = source[i + 1];
        if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return null;
        points.push({ x, y });
      }
      return { points };
    }
    const points: Point[] = [];
    for (const item of source) {
      const point = parsePoint(item);
      if (!point) return null;
      points.push(point);
    }
    return { points };
  }
  const record = asRecord(source);
  if (!record) return null;
  const child = record.points ?? record.stroke ?? record.polyline ?? record.vertices;
  if (child === undefined) return null;
  const parsed = parseStrokeSource(child, depth + 1);
  if (!parsed) return null;
  if (typeof record.closed === 'boolean') return { points: parsed.points, closed: record.closed };
  return parsed;
}

function boundingRect(points: readonly Point[]): Rect {
  let minX = points[0]!.x;
  let minY = points[0]!.y;
  let maxX = minX;
  let maxY = minY;
  for (let i = 1; i < points.length; i += 1) {
    const point = points[i]!;
    if (point.x < minX) minX = point.x;
    if (point.y < minY) minY = point.y;
    if (point.x > maxX) maxX = point.x;
    if (point.y > maxY) maxY = point.y;
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

function signedPolygonArea(points: readonly Point[]): number {
  let sum = 0;
  for (let i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
    const a = points[j]!;
    const b = points[i]!;
    sum += a.x * b.y - b.x * a.y;
  }
  return sum / 2;
}

function polygonCentroid(points: readonly Point[]): Point {
  const signed = signedPolygonArea(points);
  if (!Number.isFinite(signed) || Math.abs(signed) < CIRCLE_HIT_GEOMETRY_EPSILON) {
    let x = 0;
    let y = 0;
    for (const point of points) { x += point.x; y += point.y; }
    const n = Math.max(1, points.length);
    return { x: x / n, y: y / n };
  }
  let cx = 0;
  let cy = 0;
  for (let i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
    const a = points[j]!;
    const b = points[i]!;
    const cross = a.x * b.y - b.x * a.y;
    cx += (a.x + b.x) * cross;
    cy += (a.y + b.y) * cross;
  }
  const factor = 1 / (6 * signed);
  const center = { x: cx * factor, y: cy * factor };
  if (!Number.isFinite(center.x) || !Number.isFinite(center.y)) {
    let x = 0;
    let y = 0;
    for (const point of points) { x += point.x; y += point.y; }
    const n = Math.max(1, points.length);
    return { x: x / n, y: y / n };
  }
  return center;
}

/** Normalize a freehand closed or semi-closed stroke into a polygon. */
export function normalizeCircleStroke(
  input: unknown,
  options: CircleStrokeNormalizeOptions = {},
): NormalizedCircleStroke | null {
  const parsed = parseStrokeSource(input, 0);
  if (!parsed) return null;
  const rawMax = finiteNumber(options.maxPoints);
  const maxPoints = rawMax !== undefined && rawMax >= 3 ? Math.floor(rawMax) : CIRCLE_HIT_DEFAULT_MAX_POINTS;
  if (parsed.points.length > maxPoints) return null;
  const points: Point[] = [];
  for (const point of parsed.points) {
    const previous = points[points.length - 1];
    if (previous && previous.x === point.x && previous.y === point.y) continue;
    points.push({ x: point.x, y: point.y });
  }
  if (points.length < 3) return null;
  let closed = parsed.closed === true;
  const first = points[0]!;
  const last = points[points.length - 1]!;
  if (last.x === first.x && last.y === first.y) {
    points.pop();
    closed = true;
  }
  if (points.length < 3) return null;
  const area = Math.abs(signedPolygonArea(points));
  if (!Number.isFinite(area) || area <= CIRCLE_HIT_GEOMETRY_EPSILON) return null;
  return {
    points,
    closed,
    autoClosed: !closed,
    bounds: boundingRect(points),
    area,
    centroid: polygonCentroid(points),
  };
}

function pointOnSegment(a: Point, b: Point, p: Point): boolean {
  const cross = (p.x - a.x) * (b.y - a.y) - (p.y - a.y) * (b.x - a.x);
  if (Math.abs(cross) > 1e-9 * Math.max(1, Math.hypot(b.x - a.x, b.y - a.y))) return false;
  return p.x >= Math.min(a.x, b.x) - 1e-9 && p.x <= Math.max(a.x, b.x) + 1e-9
    && p.y >= Math.min(a.y, b.y) - 1e-9 && p.y <= Math.max(a.y, b.y) + 1e-9;
}

/** Boundary-inclusive even-odd point-in-polygon test. */
export function pointInPolygon(points: readonly Point[], point: Point): boolean {
  if (points.length < 3) return false;
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
    const a = points[j]!;
    const b = points[i]!;
    if (pointOnSegment(a, b, point)) return true;
    if ((a.y > point.y) !== (b.y > point.y)) {
      const crossingX = a.x + ((point.y - a.y) * (b.x - a.x)) / (b.y - a.y);
      if (point.x < crossingX) inside = !inside;
    }
  }
  return inside;
}

type ClipInside = (point: Point) => boolean;
type ClipIntersect = (a: Point, b: Point) => Point;

function clipPolygonAgainst(points: readonly Point[], inside: ClipInside, intersect: ClipIntersect): Point[] {
  if (points.length === 0) return [];
  const output: Point[] = [];
  let previous = points[points.length - 1]!;
  let previousInside = inside(previous);
  for (const current of points) {
    const currentInside = inside(current);
    if (currentInside) {
      if (!previousInside) output.push(intersect(previous, current));
      output.push(current);
    } else if (previousInside) {
      output.push(intersect(previous, current));
    }
    previous = current;
    previousInside = currentInside;
  }
  return output;
}

/** Exact area of polygon/axis-aligned-rectangle intersection (Sutherland-Hodgman). */
export function polygonRectIntersectionArea(points: readonly Point[], rect: Rect): number {
  const box = normalizeRect(rect);
  if (!box || points.length < 3) return 0;
  const left = box.x;
  const right = box.x + box.width;
  const top = box.y;
  const bottom = box.y + box.height;
  let clipped: readonly Point[] = points;
  clipped = clipPolygonAgainst(clipped, (p) => p.x >= left, (a, b) => ({
    x: left,
    y: a.y + (b.y - a.y) * ((left - a.x) / (b.x - a.x)),
  }));
  clipped = clipPolygonAgainst(clipped, (p) => p.x <= right, (a, b) => ({
    x: right,
    y: a.y + (b.y - a.y) * ((right - a.x) / (b.x - a.x)),
  }));
  clipped = clipPolygonAgainst(clipped, (p) => p.y >= top, (a, b) => ({
    y: top,
    x: a.x + (b.x - a.x) * ((top - a.y) / (b.y - a.y)),
  }));
  clipped = clipPolygonAgainst(clipped, (p) => p.y <= bottom, (a, b) => ({
    y: bottom,
    x: a.x + (b.x - a.x) * ((bottom - a.y) / (b.y - a.y)),
  }));
  if (clipped.length < 3) return 0;
  return Math.abs(signedPolygonArea(clipped));
}

function intersectRects(a: Rect, b: Rect): Rect | null {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (!(right > left) || !(bottom > top)) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function clipLabel(value: string): string {
  return value.length <= CIRCLE_HIT_MAX_LABEL_CHARS ? value : value.slice(0, CIRCLE_HIT_MAX_LABEL_CHARS - 1) + '…';
}

/** Normalize one observe-shaped candidate (or caller-supplied candidate) without guessing missing geometry. */
export function normalizeCircleHitCandidate(value: unknown): CircleHitCandidate | null {
  const record = asRecord(value);
  if (!record) return null;
  const id = nonEmptyString(record.id) ?? nonEmptyString(record.objectId) ?? nonEmptyString(record.candidateId) ?? nonEmptyString(record.streamId);
  if (!id) return null;
  const box = normalizeRect(record.box ?? record.rect);
  if (!box) return null;
  const text = nonEmptyString(record.text) ?? nonEmptyString(record.content) ?? nonEmptyString(record.title);
  const kind = nonEmptyString(record.kind) ?? nonEmptyString(record.role) ?? nonEmptyString(record.type) ?? 'object';
  const rawLabel = nonEmptyString(record.label) ?? nonEmptyString(record.name) ?? nonEmptyString(record.title);
  const label = clipLabel(rawLabel ?? text ?? kind);
  const source = nonEmptyString(record.source) ?? 'custom';
  const rawHwnd = finiteNumber(record.hwnd);
  const hwnd = rawHwnd !== undefined && Number.isSafeInteger(rawHwnd) && rawHwnd > 0 ? rawHwnd : undefined;
  return {
    id,
    source,
    kind,
    label,
    ...(text !== undefined ? { text } : {}),
    box,
    ...(hwnd !== undefined ? { hwnd } : {}),
    ...(record.untrusted === true ? { untrusted: true as const } : {}),
  };
}

function observeRecord(value: unknown, key: string): Record<string, unknown> | null {
  const record = asRecord(value);
  return record ? asRecord(record[key]) : null;
}

function observeArray(value: unknown, key: string): readonly unknown[] {
  const record = asRecord(value);
  if (!record) return [];
  const array = record[key];
  return Array.isArray(array) ? array : [];
}

/** Extract structured object boxes from an observe result: spatial objects, overlays, focus and spotlight. */
export function collectCircleHitCandidates(observe: unknown): readonly CircleHitCandidate[] {
  const root = asRecord(observe);
  if (!root) return [];
  const candidates: CircleHitCandidate[] = [];
  const seen = new Set<string>();
  const add = (raw: unknown): void => {
    const candidate = normalizeCircleHitCandidate(raw);
    if (!candidate) return;
    const box = candidate.box;
    const key = [candidate.id, box.x, box.y, box.width, box.height].join('\u0000');
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(candidate);
  };
  const focus = observeRecord(root, 'focus');
  if (focus) {
    const resolved = asRecord(focus.resolvedCandidate);
    if (resolved) add({ ...resolved, source: 'scene_candidate' });
  }
  for (const raw of observeArray(root, 'spatialObjects')) {
    const object = asRecord(raw);
    if (!object) continue;
    const originalSource = nonEmptyString(object.source);
    add({ ...object, source: originalSource ?? 'spatial_object' });
  }
  const spotlight = observeRecord(root, 'spotlight');
  if (spotlight) {
    const fovea = observeRecord(spotlight, 'fovea');
    if (fovea) {
      for (const raw of observeArray(fovea, 'texts')) {
        const text = asRecord(raw);
        if (!text) continue;
        add({ ...text, source: 'spotlight_text', kind: 'text', label: text.text, untrusted: true });
      }
      for (const raw of observeArray(fovea, 'controls')) {
        const control = asRecord(raw);
        if (!control) continue;
        add({ ...control, source: 'spotlight_control', kind: control.role, label: control.name, untrusted: true });
      }
    }
    const parafovea = observeRecord(spotlight, 'parafovea');
    if (parafovea) {
      for (const raw of observeArray(parafovea, 'landmarks')) {
        const landmark = asRecord(raw);
        if (!landmark) continue;
        add({ ...landmark, source: 'spotlight_landmark', kind: landmark.role, label: landmark.label });
      }
      const window = asRecord(parafovea.window);
      if (window) {
        const hwnd = finiteNumber(window.hwnd);
        add({
          ...window,
          id: 'window:' + (hwnd !== undefined ? Math.trunc(hwnd) : 'focused'),
          source: 'window',
          kind: 'window',
          label: window.title ?? window.app ?? 'window',
        });
      }
    }
  }
  for (const raw of observeArray(root, 'activeOverlays')) {
    const overlay = asRecord(raw);
    if (!overlay) continue;
    const op = overlay.op;
    if (typeof op === 'string' && op !== 'upsert' && op !== 'begin') continue;
    const anchor = asRecord(overlay.anchor);
    add({
      ...overlay,
      source: 'overlay',
      ...(anchor && finiteNumber(anchor.hwnd) !== undefined ? { hwnd: finiteNumber(anchor.hwnd) } : {}),
    });
  }
  return candidates;
}

function buildContextSlice(candidate: CircleHitCandidate, maxChars: number): CircleHitContextSlice {
  let text: string | undefined;
  let textLength: number | undefined;
  let textTruncated: boolean | undefined;
  if (candidate.text !== undefined) {
    const normalized = candidate.text.trim();
    if (normalized.length > 0) {
      textLength = normalized.length;
      textTruncated = normalized.length > maxChars;
      text = textTruncated ? normalized.slice(0, maxChars) : normalized;
    }
  }
  return {
    id: candidate.id,
    source: candidate.source,
    kind: candidate.kind,
    label: candidate.label,
    box: { ...candidate.box },
    ...(text !== undefined ? { text } : {}),
    ...(textLength !== undefined ? { textLength } : {}),
    ...(textTruncated !== undefined ? { textTruncated } : {}),
    ...(candidate.untrusted === true ? { untrusted: true as const } : {}),
  };
}

function toBoundedInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function finiteNonNegative(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function buildPixelFallback(
  stroke: NormalizedCircleStroke,
  reason: CirclePixelRegion['reason'],
  viewport: Rect | null,
): CirclePixelRegion | null {
  let box = stroke.bounds;
  let clipped = false;
  if (viewport) {
    const intersection = intersectRects(stroke.bounds, viewport);
    if (!intersection) return null;
    box = intersection;
    clipped = intersection.x !== stroke.bounds.x || intersection.y !== stroke.bounds.y
      || intersection.width !== stroke.bounds.width || intersection.height !== stroke.bounds.height;
  }
  return {
    kind: 'pixel_region',
    source: 'stroke_bounds',
    reason,
    box,
    strokeBounds: { ...stroke.bounds },
    clipped,
    area: Math.max(0, box.width) * Math.max(0, box.height),
  };
}

function compareHits(a: CircleHit, b: CircleHit): number {
  if (b.score !== a.score) return b.score - a.score;
  if (b.overlapArea !== a.overlapArea) return b.overlapArea - a.overlapArea;
  if (a.centerDistance !== b.centerDistance) return a.centerDistance - b.centerDistance;
  if (a.reference.id !== b.reference.id) return a.reference.id < b.reference.id ? -1 : 1;
  if (a.reference.source !== b.reference.source) return a.reference.source < b.reference.source ? -1 : 1;
  return 0;
}

/**
 * Score structured candidates against a circle stroke and return the best first.
 *
 * score = normalized(overlapWeight * overlapScore + centerWeight * centerScore)
 *   overlapScore = overlapArea / min(objectArea, strokeArea)  (clamped to 1)
 *   centerScore  = 1 / (1 + centerDistance / strokeRadius)
 *
 * A candidate is only a hit when its box intersects the stroke polygon. An invalid
 * stroke or candidate fails closed. If no structured hit exists, `fallback` is the
 * stroke bounding box (optionally clipped to `viewport`).
 */
export function hitTestCircle(
  strokeInput: unknown,
  candidates: readonly unknown[] = [],
  options: CircleHitTestOptions = {},
): CircleHitTestResult {
  const stroke = normalizeCircleStroke(strokeInput, { maxPoints: options.maxStrokePoints });
  if (!stroke) {
    return {
      protocol: CIRCLE_HIT_TEST_PROTOCOL,
      stroke: null,
      hits: [],
      selected: null,
      fallback: null,
      evaluated: 0,
      ignored: Array.isArray(candidates) ? candidates.length : 0,
      matched: 0,
      truncated: false,
    };
  }
  const maxHits = toBoundedInt(options.maxHits, CIRCLE_HIT_DEFAULT_MAX_HITS, 1, 64);
  const maxContextChars = toBoundedInt(options.maxContextChars, CIRCLE_HIT_DEFAULT_MAX_CONTEXT_CHARS, 1, 4096);
  const overlapWeight = finiteNonNegative(options.overlapWeight, CIRCLE_HIT_DEFAULT_OVERLAP_WEIGHT);
  const centerWeight = finiteNonNegative(options.centerWeight, CIRCLE_HIT_DEFAULT_CENTER_WEIGHT);
  const weightSum = overlapWeight + centerWeight;
  const wOverlap = weightSum > 0 ? overlapWeight / weightSum : CIRCLE_HIT_DEFAULT_OVERLAP_WEIGHT;
  const wCenter = weightSum > 0 ? centerWeight / weightSum : CIRCLE_HIT_DEFAULT_CENTER_WEIGHT;
  const minScore = finiteNonNegative(options.minScore, 0);
  const minOverlapArea = finiteNonNegative(options.minOverlapArea, CIRCLE_HIT_DEFAULT_MIN_OVERLAP_AREA);
  const viewport = options.viewport === undefined ? null : normalizeRect(options.viewport);
  const strokeRadius = Math.max(1, Math.hypot(stroke.bounds.width, stroke.bounds.height) / 2);
  const hits: CircleHit[] = [];
  let evaluated = 0;
  let ignored = 0;
  for (const raw of candidates) {
    const candidate = normalizeCircleHitCandidate(raw);
    if (!candidate) { ignored += 1; continue; }
    evaluated += 1;
    const box = candidate.box;
    const objectArea = box.width * box.height;
    if (!(objectArea > 0)) { ignored += 1; evaluated -= 1; continue; }
    const rawOverlapArea = polygonRectIntersectionArea(stroke.points, box);
    if (!(rawOverlapArea > minOverlapArea)) continue;
    let overlapArea = Math.min(objectArea, stroke.area, rawOverlapArea);
    // Clipping accumulates tiny floating-point drift; near-exact containment
    // snaps to the exact object/stroke area so a full hit scores 1.
    if (Math.abs(overlapArea - objectArea) <= 1e-9 * Math.max(1, objectArea)) {
      overlapArea = objectArea;
    } else if (Math.abs(overlapArea - stroke.area) <= 1e-9 * Math.max(1, stroke.area)) {
      overlapArea = stroke.area;
    }
    const objectCenter = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const rawCenterDistance = Math.hypot(objectCenter.x - stroke.centroid.x, objectCenter.y - stroke.centroid.y);
    const centerDistance = rawCenterDistance <= CIRCLE_HIT_GEOMETRY_EPSILON ? 0 : rawCenterDistance;
    const centerDistanceScore = 1 / (1 + centerDistance / strokeRadius);
    const overlapScore = Math.min(1, overlapArea / Math.min(objectArea, stroke.area));
    const score = wOverlap * overlapScore + wCenter * centerDistanceScore;
    if (score < minScore) continue;
    const reference: CircleHitObjectRef = {
      id: candidate.id,
      source: candidate.source,
      kind: candidate.kind,
      label: candidate.label,
      ...(candidate.hwnd !== undefined ? { hwnd: candidate.hwnd } : {}),
      ...(candidate.untrusted === true ? { untrusted: true as const } : {}),
    };
    hits.push({
      reference,
      contextSlice: buildContextSlice(candidate, maxContextChars),
      score,
      overlapArea,
      overlapRatio: Math.min(1, overlapArea / objectArea),
      strokeOverlapRatio: Math.min(1, overlapArea / stroke.area),
      centerDistance,
      centerDistanceScore,
      containsCenter: pointInPolygon(stroke.points, objectCenter),
    });
  }
  hits.sort(compareHits);
  const matched = hits.length;
  const limited = hits.slice(0, maxHits);
  const fallback = limited.length === 0
    ? buildPixelFallback(stroke, evaluated > 0 ? 'no_structured_hit' : 'no_structured_candidates', viewport)
    : null;
  return {
    protocol: CIRCLE_HIT_TEST_PROTOCOL,
    stroke,
    hits: limited,
    selected: limited[0] ?? null,
    fallback,
    evaluated,
    ignored,
    matched,
    truncated: matched > limited.length,
  };
}

/** Convenience: collect observe's structured boxes then run the local hit-test. */
export function hitTestCircleFromObserve(
  strokeInput: unknown,
  observe: unknown,
  options: CircleHitTestOptions = {},
): CircleHitTestResult {
  return hitTestCircle(strokeInput, collectCircleHitCandidates(observe), options);
}

/** Recognize the natural long-form name while keeping `hitTestCircle` canonical. */
export const circleToObjectHitTest = hitTestCircle;
