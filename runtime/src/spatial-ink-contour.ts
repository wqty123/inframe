/**
 * #374: pressure/velocity-aware Spatial Ink contours for the TS/WebView2 layer.
 *
 * Uses perfect-freehand 1.2.3 (MIT) to turn raw pointer samples into a closed,
 * filled outline. `spatialInkContourToSvgPath` serializes that outline as an
 * SVG <path> using quadratic segments (the recommended smooth form), never a
 * raw <polyline>. The l1-host page has its own vendored copy of the same
 * library; runtime/src keeps this npm-pinned copy for the TypeScript overlay.
 */
import { getStroke, type StrokeOptions } from 'perfect-freehand';

export const SPATIAL_INK_MAX_POINTS = 4096;
export const SPATIAL_INK_CONTOUR_DEFAULTS = Object.freeze({
  size: 10,
  thinning: 0.65,
  smoothing: 0.5,
  streamline: 0.5,
  simulatePressure: true,
  last: true,
});

export type SpatialInkTuple = [number, number] | [number, number, number];
export type SpatialInkOutlinePoint = [number, number];

export interface SpatialInkCapOptions {
  readonly cap?: boolean;
  readonly taper?: number | boolean;
  readonly easing?: (distance: number) => number;
}

export interface SpatialInkContourOptions {
  readonly size?: number;
  readonly thinning?: number;
  readonly smoothing?: number;
  readonly streamline?: number;
  readonly easing?: (pressure: number) => number;
  readonly simulatePressure?: boolean;
  readonly start?: SpatialInkCapOptions;
  readonly end?: SpatialInkCapOptions;
  readonly last?: boolean;
  /** Close the sampled centerline before outlining (used by freehand circles). */
  readonly closed?: boolean;
}

export interface ResolvedSpatialInkContourOptions {
  readonly size: number;
  readonly thinning: number;
  readonly smoothing: number;
  readonly streamline: number;
  readonly easing?: (pressure: number) => number;
  readonly simulatePressure: boolean;
  readonly start?: SpatialInkCapOptions;
  readonly end?: SpatialInkCapOptions;
  readonly last: boolean;
  readonly closed: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function sanitizeCapOption(value: unknown): SpatialInkCapOptions | undefined {
  if (!isRecord(value)) return undefined;
  const cap = typeof value.cap === 'boolean' ? value.cap : undefined;
  const taper = typeof value.taper === 'boolean' || finiteNumber(value.taper) !== undefined
    ? value.taper as number | boolean
    : undefined;
  const easing = typeof value.easing === 'function' ? value.easing as (distance: number) => number : undefined;
  if (cap === undefined && taper === undefined && easing === undefined) return undefined;
  return {
    ...(cap !== undefined ? { cap } : {}),
    ...(taper !== undefined ? { taper } : {}),
    ...(easing !== undefined ? { easing } : {}),
  };
}

/** Sanitize user options so malformed JSON can never poison the outline generator. */
export function resolveSpatialInkContourOptions(options: unknown): ResolvedSpatialInkContourOptions {
  const source = isRecord(options) ? options : {};
  const read = (key: 'size' | 'thinning' | 'smoothing' | 'streamline', min: number, max: number): number => {
    const value = finiteNumber(source[key]);
    return value === undefined ? SPATIAL_INK_CONTOUR_DEFAULTS[key] : clamp(value, min, max);
  };
  const easing = typeof source.easing === 'function' ? source.easing as (pressure: number) => number : undefined;
  const start = sanitizeCapOption(source.start);
  const end = sanitizeCapOption(source.end);
  return {
    size: read('size', 0, 64),
    thinning: read('thinning', -1, 1),
    smoothing: read('smoothing', 0, 1),
    streamline: read('streamline', 0, 1),
    ...(easing !== undefined ? { easing } : {}),
    simulatePressure: typeof source.simulatePressure === 'boolean' ? source.simulatePressure : SPATIAL_INK_CONTOUR_DEFAULTS.simulatePressure,
    ...(start !== undefined ? { start } : {}),
    ...(end !== undefined ? { end } : {}),
    last: typeof source.last === 'boolean' ? source.last : SPATIAL_INK_CONTOUR_DEFAULTS.last,
    closed: source.closed === true,
  };
}

/**
 * Normalize pointer samples to perfect-freehand tuples. Accepts point objects,
 * [x,y] / [x,y,pressure] tuples, pointer-event-shaped objects (clientX/clientY),
 * or one point directly. Invalid/non-finite samples are dropped; pressure is
 * clamped to 0..1 and stays absent when missing so velocity simulation can run.
 */
export function normalizeSpatialInkPoints(points: unknown): SpatialInkTuple[] {
  let input: readonly unknown[];
  if (Array.isArray(points)) {
    input = points.length > 0 && typeof points[0] === 'number' ? [points] : points;
  } else if (isRecord(points)) {
    input = [points];
  } else {
    return [];
  }
  const out: SpatialInkTuple[] = [];
  for (const raw of input) {
    let x: unknown;
    let y: unknown;
    let pressure: unknown;
    if (Array.isArray(raw)) {
      x = raw[0];
      y = raw[1];
      pressure = raw[2];
    } else if (isRecord(raw)) {
      x = raw.x !== undefined ? raw.x : raw.clientX;
      y = raw.y !== undefined ? raw.y : raw.clientY;
      pressure = raw.pressure !== undefined ? raw.pressure : raw.p;
    } else {
      continue;
    }
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) continue;
    const p = finiteNumber(pressure);
    const tuple: SpatialInkTuple = p === undefined ? [x, y] : [x, y, clamp(p, 0, 1)];
    const previous = out[out.length - 1];
    if (previous && previous[0] === x && previous[1] === y) {
      if (tuple.length === 3) out[out.length - 1] = [x, y, tuple[2]!];
      continue;
    }
    out.push(tuple);
    if (out.length >= SPATIAL_INK_MAX_POINTS) break;
  }
  return out;
}

function toPerfectFreehandOptions(resolved: ResolvedSpatialInkContourOptions): StrokeOptions {
  return {
    size: resolved.size,
    thinning: resolved.thinning,
    smoothing: resolved.smoothing,
    streamline: resolved.streamline,
    ...(resolved.easing !== undefined ? { easing: resolved.easing } : {}),
    simulatePressure: resolved.simulatePressure,
    ...(resolved.start !== undefined ? { start: resolved.start } : {}),
    ...(resolved.end !== undefined ? { end: resolved.end } : {}),
    last: resolved.last,
  };
}

/** Generate the closed pressure/velocity-aware outline polygon for raw ink samples. */
export function getSpatialInkContour(points: unknown, options: SpatialInkContourOptions = {}): SpatialInkOutlinePoint[] {
  const normalized = normalizeSpatialInkPoints(points);
  if (normalized.length === 0) return [];
  const resolved = resolveSpatialInkContourOptions(options);
  if (!(resolved.size > 0)) return [];
  let samples: SpatialInkTuple[] = normalized;
  if (resolved.closed && normalized.length > 1) {
    const first = normalized[0]!;
    samples = [...normalized, first.length === 3 ? [first[0], first[1], first[2]!] : [first[0], first[1]]];
  }
  try {
    const raw = getStroke(samples as number[][], toPerfectFreehandOptions(resolved));
    const outline: SpatialInkOutlinePoint[] = [];
    for (const point of raw || []) {
      if (Array.isArray(point) && Number.isFinite(point[0]) && Number.isFinite(point[1])) {
        outline.push([point[0], point[1]]);
      }
    }
    return outline;
  } catch {
    return [];
  }
}

function formatCoordinate(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

export interface SpatialInkPathOptions {
  /** Use quadratic curves between outline midpoints (default true). */
  readonly smooth?: boolean;
}

/** Serialize a closed outline polygon to a numeric SVG path (smooth quadratic or linear). */
export function spatialInkContourToSvgPath(outline: unknown, options: SpatialInkPathOptions = {}): string {
  if (!Array.isArray(outline) || outline.length === 0) return '';
  const points: SpatialInkOutlinePoint[] = [];
  for (const raw of outline) {
    if (Array.isArray(raw) && Number.isFinite(raw[0]) && Number.isFinite(raw[1])) points.push([raw[0], raw[1]]);
  }
  if (points.length === 0) return '';
  if (points.length === 1) return 'M' + formatCoordinate(points[0]![0]) + ' ' + formatCoordinate(points[0]![1]) + 'Z';
  const smooth = options.smooth !== false;
  if (!smooth) {
    let path = 'M' + formatCoordinate(points[0]![0]) + ' ' + formatCoordinate(points[0]![1]);
    for (let i = 1; i < points.length; i += 1) {
      path += ' L' + formatCoordinate(points[i]![0]) + ' ' + formatCoordinate(points[i]![1]);
    }
    return path + 'Z';
  }
  const parts: string[] = ['M' + formatCoordinate(points[0]![0]) + ' ' + formatCoordinate(points[0]![1]), 'Q'];
  for (let i = 0; i < points.length; i += 1) {
    const current = points[i]!;
    const next = points[(i + 1) % points.length]!;
    parts.push(
      formatCoordinate(current[0]) + ' ' + formatCoordinate(current[1]) + ' '
      + formatCoordinate((current[0] + next[0]) / 2) + ' ' + formatCoordinate((current[1] + next[1]) / 2),
    );
    if (i < points.length - 1) parts.push('Q');
  }
  parts.push('Z');
  return parts.join(' ');
}

export function getSpatialInkContourPath(
  points: unknown,
  options: SpatialInkContourOptions & SpatialInkPathOptions = {},
): string {
  const { smooth, ...contourOptions } = options;
  return spatialInkContourToSvgPath(getSpatialInkContour(points, contourOptions), { smooth });
}
