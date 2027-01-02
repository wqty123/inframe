/**
 * #374: generic declarative connector / annotation primitive.
 *
 * A connector is composed from independent parameters: anchor -> target
 * connection point via the existing zero-occlusion placement; path -> straight
 * / elbow / bezier geometry (including caller-supplied orthogonal via points for
 * bracket or edge-extension callouts); stroke -> solid / dashed / dotted, width,
 * explicit colour or OKLab/OKLCH adaptive foreground selection; marker ->
 * optional start/end endpoint markers; content -> a chrome-free text slot at the
 * placement landing rect.
 *
 * This module is pure geometry/data. It does not create dialogs, windows, or
 * DOM chrome. Callers render the returned SVG path/marker data and supplied
 * content CSS.
 */
import type { Rect } from '../types.js';
import {
  getSpatialInkContour,
  spatialInkContourToSvgPath,
  type SpatialInkOutlinePoint,
} from '../spatial-ink-contour.js';
import {
  solvePerceptualContrast,
  type PerceptualBackground,
  type PerceptualContrastOptions,
  type PerceptualContrastResult,
  type PerceptualRgb,
} from '../perceptual-contrast.js';
import {
  ZERO_OCCLUSION_CHROME,
  type ZeroOcclusionPlacementResult,
} from './occlusion-placement.js';

export const CONNECTOR_PRIMITIVE_PROTOCOL = 'newtype.connector-primitive.v1' as const;
export const CONNECTOR_DEFAULT_STROKE_WIDTH = 2;
export const CONNECTOR_DEFAULT_MARKER_SIZE = 8;

export type ConnectorEdge = 'top' | 'right' | 'bottom' | 'left';
export type ConnectorAlign = 'start' | 'center' | 'end';
export type ConnectorPathKind = 'straight' | 'elbow' | 'bezier';
export type ConnectorStrokeStyle = 'solid' | 'dashed' | 'dotted';
export type ConnectorMarkerKind = 'arrow' | 'open-arrow' | 'dot' | 'diamond' | 'bar';
export type ConnectorColor = string | readonly [number, number, number] | 'auto';

export interface ConnectorPoint {
  readonly x: number;
  readonly y: number;
}

export type ConnectorAnchor =
  | {
      readonly kind: 'rect-edge';
      readonly rect: Rect;
      readonly edge: ConnectorEdge;
      readonly align?: ConnectorAlign;
      readonly offset?: number;
    }
  | {
      readonly kind: 'point';
      readonly x: number;
      readonly y: number;
      readonly nx?: number;
      readonly ny?: number;
    }
  | {
      readonly kind: 'text-baseline';
      readonly rect: Rect;
      readonly align?: ConnectorAlign;
      readonly baselineRatio?: number;
      readonly offsetY?: number;
    };

export interface ConnectorAnchorFrame {
  readonly kind: ConnectorAnchor['kind'];
  readonly point: ConnectorPoint;
  readonly edge: ConnectorEdge | null;
  readonly normal: ConnectorPoint | null;
  readonly rect: Rect | null;
  readonly align: ConnectorAlign | null;
  readonly baselineRatio?: number;
}

export interface ConnectorPlacementTarget {
  readonly kind: 'placement';
  readonly placement: ZeroOcclusionPlacementResult;
  readonly edge?: ConnectorEdge | 'nearest';
  readonly align?: ConnectorAlign;
  readonly offset?: number;
}
export interface ConnectorRectTarget {
  readonly kind: 'rect';
  readonly rect: Rect;
  readonly edge?: ConnectorEdge | 'nearest';
  readonly align?: ConnectorAlign;
  readonly offset?: number;
}
export interface ConnectorPointTarget {
  readonly kind: 'point';
  readonly x: number;
  readonly y: number;
}
export interface ConnectorPlacementShorthand {
  readonly placement: ZeroOcclusionPlacementResult;
  readonly edge?: ConnectorEdge | 'nearest';
  readonly align?: ConnectorAlign;
  readonly offset?: number;
}
export type ConnectorTarget =
  | ConnectorPlacementTarget
  | ConnectorRectTarget
  | ConnectorPointTarget
  | ConnectorPlacementShorthand
  | ZeroOcclusionPlacementResult;

export interface ConnectorTargetFrame {
  readonly kind: 'placement' | 'rect' | 'point';
  readonly point: ConnectorPoint;
  readonly edge: ConnectorEdge | null;
  readonly normal: ConnectorPoint | null;
  readonly rect: Rect | null;
  readonly align: ConnectorAlign | null;
  readonly placement: ZeroOcclusionPlacementResult | null;
  readonly placementOk: boolean | null;
}

export type ConnectorWaypoint =
  | ConnectorPoint
  | { readonly from: 'anchor' | 'target'; readonly dx?: number; readonly dy?: number };

export interface ConnectorPathOptions {
  readonly kind: ConnectorPathKind;
  readonly orientation?: 'auto' | 'horizontal-first' | 'vertical-first';
  readonly via?: readonly ConnectorWaypoint[];
  readonly cornerRadius?: number;
  readonly bend?: number;
  readonly curvature?: number;
  readonly controlPoints?: readonly [ConnectorPoint, ConnectorPoint];
}
export type ConnectorPathSpec = ConnectorPathKind | ConnectorPathOptions;

export interface ConnectorPathPlan {
  readonly kind: ConnectorPathKind;
  readonly start: ConnectorPoint;
  readonly end: ConnectorPoint;
  readonly points: readonly ConnectorPoint[];
  readonly d: string;
  readonly samplePoints: readonly ConnectorPoint[];
}

export interface ConnectorBrushOptions {
  readonly thinning?: number;
  readonly smoothing?: number;
  readonly streamline?: number;
  readonly simulatePressure?: boolean;
}

export interface ConnectorStroke {
  readonly style?: ConnectorStrokeStyle;
  readonly width?: number;
  readonly color?: ConnectorColor;
  readonly background?: PerceptualBackground;
  readonly contrast?: PerceptualContrastOptions;
  readonly opacity?: number;
  readonly lineCap?: 'butt' | 'round' | 'square';
  readonly dashPattern?: readonly number[];
  readonly brush?: boolean | ConnectorBrushOptions;
}

export interface ConnectorStrokePlan {
  readonly style: ConnectorStrokeStyle;
  readonly width: number;
  readonly color: string;
  readonly colorSource: 'explicit' | 'oklch-auto' | 'currentColor';
  readonly contrast: PerceptualContrastResult | null;
  readonly opacity: number;
  readonly lineCap: 'butt' | 'round' | 'square';
  readonly dashArray: readonly number[] | null;
  readonly render: 'vector' | 'perfect-freehand';
  readonly paint: 'stroke' | 'fill';
  readonly d: string;
  readonly centerlineD: string;
  readonly outlinePoints?: readonly SpatialInkOutlinePoint[];
}

export interface ConnectorMarkerOptions {
  readonly start?: ConnectorMarkerKind | 'none';
  readonly end?: ConnectorMarkerKind | 'none';
  readonly size?: number;
  readonly color?: string;
}

export interface ConnectorMarkerGeometry {
  readonly role: 'start' | 'end';
  readonly kind: ConnectorMarkerKind;
  readonly d: string;
  readonly fill: string | 'none';
  readonly stroke: string | 'none';
  readonly strokeWidth: number;
  readonly strokeLineCap: 'butt' | 'round' | 'square';
}

export interface ConnectorMarkerPlan {
  readonly size: number;
  readonly color: string;
  readonly items: readonly ConnectorMarkerGeometry[];
}

export interface ConnectorContentOptions {
  readonly text?: string;
  readonly textColor?: string;
}

export interface ConnectorContentSlot {
  readonly text: string;
  readonly rect: Rect | null;
  readonly attributes: Readonly<Record<string, string>>;
  readonly styleText: string;
  readonly style: Readonly<{
    border: 0;
    borderRadius: 0;
    boxShadow: 'none';
    background: 'transparent';
    outline: 'none';
    pointerEvents: 'none';
  }>;
}

export interface ConnectorChrome {
  readonly border: typeof ZERO_OCCLUSION_CHROME.border;
  readonly borderRadius: typeof ZERO_OCCLUSION_CHROME.borderRadius;
  readonly boxShadow: typeof ZERO_OCCLUSION_CHROME.boxShadow;
  readonly background: typeof ZERO_OCCLUSION_CHROME.background;
  readonly outline: 'none';
  readonly pointerEvents: 'none';
}

export const CONNECTOR_CHROME: ConnectorChrome = Object.freeze({
  border: ZERO_OCCLUSION_CHROME.border,
  borderRadius: ZERO_OCCLUSION_CHROME.borderRadius,
  boxShadow: ZERO_OCCLUSION_CHROME.boxShadow,
  background: ZERO_OCCLUSION_CHROME.background,
  outline: 'none',
  pointerEvents: 'none',
});

export interface ConnectorSpec {
  readonly anchor: ConnectorAnchor;
  readonly target: ConnectorTarget;
  readonly path?: ConnectorPathSpec;
  readonly stroke?: ConnectorStroke;
  readonly marker?: ConnectorMarkerOptions;
  readonly content?: string | ConnectorContentOptions;
}

export interface ConnectorPlan {
  readonly protocol: typeof CONNECTOR_PRIMITIVE_PROTOCOL;
  readonly anchor: ConnectorAnchorFrame;
  readonly target: ConnectorTargetFrame;
  readonly path: ConnectorPathPlan;
  readonly stroke: ConnectorStrokePlan;
  readonly marker: ConnectorMarkerPlan;
  readonly content: ConnectorContentSlot;
  readonly chrome: ConnectorChrome;
}

export type ConnectorPrimitiveErrorCode =
  | 'CONNECTOR_INVALID_INPUT' | 'CONNECTOR_INVALID_ANCHOR' | 'CONNECTOR_INVALID_TARGET'
  | 'CONNECTOR_INVALID_PATH' | 'CONNECTOR_INVALID_STROKE' | 'CONNECTOR_CONTRAST_UNMET'
  | 'CONNECTOR_INVALID_MARKER' | 'CONNECTOR_BRUSH_EMPTY';

export class ConnectorPrimitiveError extends Error {
  readonly code: ConnectorPrimitiveErrorCode;
  constructor(code: ConnectorPrimitiveErrorCode, message: string) {
    super(code + ': ' + message);
    this.name = 'ConnectorPrimitiveError';
    this.code = code;
  }
}

function fail(code: ConnectorPrimitiveErrorCode, message: string): never {
  throw new ConnectorPrimitiveError(code, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function readNumber(value: unknown, fallback: number, label: string, code: ConnectorPrimitiveErrorCode): number {
  if (value === undefined) return fallback;
  if (!isFiniteNumber(value)) fail(code, label + ' must be a finite number');
  return value;
}

function readPoint(value: unknown, label: string): ConnectorPoint {
  if (!isRecord(value) || !isFiniteNumber(value.x) || !isFiniteNumber(value.y)) {
    fail('CONNECTOR_INVALID_PATH', label + ' must be a finite point');
  }
  return { x: value.x, y: value.y };
}

function copyRect(value: unknown, label: string, code: ConnectorPrimitiveErrorCode): Rect {
  if (isRecord(value) && isFiniteNumber(value.x) && isFiniteNumber(value.y)
    && isFiniteNumber(value.width) && isFiniteNumber(value.height)
    && value.width > 0 && value.height > 0) {
    return { x: value.x, y: value.y, width: value.width, height: value.height };
  }
  return fail(code, label + ' must be a finite positive rect');
}

function readEdge(value: unknown, code: ConnectorPrimitiveErrorCode): ConnectorEdge {
  if (value === 'top' || value === 'right' || value === 'bottom' || value === 'left') return value;
  return fail(code, 'edge must be top/right/bottom/left');
}

function readAlign(value: unknown): ConnectorAlign {
  if (value === undefined) return 'center';
  if (value === 'start' || value === 'center' || value === 'end') return value;
  return fail('CONNECTOR_INVALID_ANCHOR', 'align must be start/center/end');
}

function edgeNormal(edge: ConnectorEdge): ConnectorPoint {
  if (edge === 'top') return { x: 0, y: -1 };
  if (edge === 'right') return { x: 1, y: 0 };
  if (edge === 'bottom') return { x: 0, y: 1 };
  return { x: -1, y: 0 };
}

function pointOnEdge(rect: Rect, edge: ConnectorEdge, align: ConnectorAlign, offset: number): ConnectorPoint {
  let x = rect.x;
  let y = rect.y;
  if (edge === 'top' || edge === 'bottom') {
    x = align === 'start' ? rect.x : align === 'end' ? rect.x + rect.width : rect.x + rect.width / 2;
    y = edge === 'top' ? rect.y : rect.y + rect.height;
  } else {
    x = edge === 'left' ? rect.x : rect.x + rect.width;
    y = align === 'start' ? rect.y : align === 'end' ? rect.y + rect.height : rect.y + rect.height / 2;
  }
  const n = edgeNormal(edge);
  return { x: x + n.x * offset, y: y + n.y * offset };
}

export function resolveConnectorAnchor(anchor: unknown): ConnectorAnchorFrame {
  if (!isRecord(anchor)) fail('CONNECTOR_INVALID_ANCHOR', 'anchor must be an object');
  if (anchor.kind === 'point') {
    if (!isFiniteNumber(anchor.x) || !isFiniteNumber(anchor.y)) fail('CONNECTOR_INVALID_ANCHOR', 'point anchor needs finite x/y');
    let normal: ConnectorPoint | null = null;
    if (anchor.nx !== undefined || anchor.ny !== undefined) {
      const nx = readNumber(anchor.nx, 0, 'anchor.nx', 'CONNECTOR_INVALID_ANCHOR');
      const ny = readNumber(anchor.ny, 0, 'anchor.ny', 'CONNECTOR_INVALID_ANCHOR');
      const length = Math.hypot(nx, ny);
      if (length > 0) normal = { x: nx / length, y: ny / length };
    }
    return { kind: 'point', point: { x: anchor.x, y: anchor.y }, edge: null, normal, rect: null, align: null };
  }
  if (anchor.kind === 'rect-edge') {
    const rect = copyRect(anchor.rect, 'anchor.rect', 'CONNECTOR_INVALID_ANCHOR');
    const edge = readEdge(anchor.edge, 'CONNECTOR_INVALID_ANCHOR');
    const align = readAlign(anchor.align);
    const offset = readNumber(anchor.offset, 0, 'anchor.offset', 'CONNECTOR_INVALID_ANCHOR');
    const point = pointOnEdge(rect, edge, align, offset);
    return { kind: 'rect-edge', point, edge, normal: edgeNormal(edge), rect, align };
  }
  if (anchor.kind === 'text-baseline') {
    const rect = copyRect(anchor.rect, 'anchor.rect', 'CONNECTOR_INVALID_ANCHOR');
    const align = readAlign(anchor.align);
    const ratio = readNumber(anchor.baselineRatio, 0.8, 'anchor.baselineRatio', 'CONNECTOR_INVALID_ANCHOR');
    if (ratio < 0 || ratio > 1.5) fail('CONNECTOR_INVALID_ANCHOR', 'anchor.baselineRatio must be within 0..1.5');
    const offsetY = readNumber(anchor.offsetY, 0, 'anchor.offsetY', 'CONNECTOR_INVALID_ANCHOR');
    const x = align === 'start' ? rect.x : align === 'end' ? rect.x + rect.width : rect.x + rect.width / 2;
    return {
      kind: 'text-baseline', point: { x, y: rect.y + rect.height * ratio + offsetY },
      edge: null, normal: null, rect, align, baselineRatio: ratio,
    };
  }
  return fail('CONNECTOR_INVALID_ANCHOR', 'unknown anchor kind');
}

function isPlacementResult(value: unknown): value is ZeroOcclusionPlacementResult {
  return isRecord(value) && isRecord(value.rect) && isFiniteNumber(value.rect.x) && isFiniteNumber(value.rect.y)
    && isFiniteNumber(value.rect.width) && isFiniteNumber(value.rect.height)
    && (typeof value.ok === 'boolean' || value.strategy !== undefined);
}

function nearestEdge(anchor: ConnectorPoint, rect: Rect): ConnectorEdge {
  const dx = anchor.x - (rect.x + rect.width / 2);
  const dy = anchor.y - (rect.y + rect.height / 2);
  if (Math.abs(dx) >= Math.abs(dy)) return dx < 0 ? 'left' : 'right';
  return dy < 0 ? 'top' : 'bottom';
}

export function resolveConnectorTarget(target: unknown, anchor?: ConnectorAnchorFrame | ConnectorPoint): ConnectorTargetFrame {
  if (!isRecord(target)) fail('CONNECTOR_INVALID_TARGET', 'target must be an object or ZeroOcclusionPlacementResult');
  let kind: 'placement' | 'rect' | 'point';
  let rect: Rect | null = null;
  let placement: ZeroOcclusionPlacementResult | null = null;
  let edgeOption: ConnectorEdge | 'nearest' | undefined;
  let align: ConnectorAlign | undefined;
  let offset = 0;
  let point: ConnectorPoint | null = null;

  if (target.kind === 'point') {
    if (!isFiniteNumber(target.x) || !isFiniteNumber(target.y)) fail('CONNECTOR_INVALID_TARGET', 'point target needs finite x/y');
    kind = 'point'; point = { x: target.x, y: target.y };
  } else if (target.kind === 'rect') {
    kind = 'rect'; rect = copyRect(target.rect, 'target.rect', 'CONNECTOR_INVALID_TARGET');
    edgeOption = target.edge as ConnectorEdge | 'nearest' | undefined;
    align = target.align as ConnectorAlign | undefined;
    offset = readNumber(target.offset, 0, 'target.offset', 'CONNECTOR_INVALID_TARGET');
  } else {
    let rawPlacement: unknown = null;
    const wrappedPlacement = target.kind === 'placement'
      || (target.kind === undefined && isRecord(target.placement));
    if (wrappedPlacement) {
      rawPlacement = target.placement;
      edgeOption = target.edge as ConnectorEdge | 'nearest' | undefined;
      align = target.align as ConnectorAlign | undefined;
      offset = readNumber(target.offset, 0, 'target.offset', 'CONNECTOR_INVALID_TARGET');
    } else if (isPlacementResult(target)) {
      // A bare placement result's own 'edge' is the placement strategy's origin
      // side, not an attachment side override. Use nearest-edge attachment here;
      // callers wanting a specific side pass { kind: 'placement', placement, edge }.
      rawPlacement = target;
    }
    if (!isPlacementResult(rawPlacement)) fail('CONNECTOR_INVALID_TARGET', 'placement target needs a valid ZeroOcclusionPlacementResult');
    if (rawPlacement.ok === false) fail('CONNECTOR_INVALID_TARGET', 'placement target is not placeable (placement.ok === false)');
    kind = 'placement'; placement = rawPlacement;
    rect = copyRect(rawPlacement.rect, 'target.placement.rect', 'CONNECTOR_INVALID_TARGET');
  }

  let frameEdge: ConnectorEdge | null = null;
  let normal: ConnectorPoint | null = null;
  let resolvedAlign: ConnectorAlign | null = null;
  if (kind !== 'point' && rect !== null) {
    resolvedAlign = align === undefined ? 'center' : readAlign(align);
    if (edgeOption !== undefined && edgeOption !== 'nearest') frameEdge = readEdge(edgeOption, 'CONNECTOR_INVALID_TARGET');
    else if (anchor !== undefined) {
      const reference = 'point' in anchor ? anchor.point : anchor;
      frameEdge = nearestEdge(reference, rect);
    } else frameEdge = 'left';
    point = pointOnEdge(rect, frameEdge, resolvedAlign, offset);
    normal = edgeNormal(frameEdge);
  }
  return {
    kind, point: point as ConnectorPoint, edge: frameEdge, normal, rect,
    align: resolvedAlign, placement, placementOk: placement ? placement.ok === true : null,
  };
}

function fmt(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

function svgPoint(point: ConnectorPoint): string { return fmt(point.x) + ' ' + fmt(point.y); }

function dedupePoints(points: readonly ConnectorPoint[]): ConnectorPoint[] {
  const out: ConnectorPoint[] = [];
  for (const point of points) {
    const last = out[out.length - 1];
    if (last && Math.abs(last.x - point.x) < 1e-9 && Math.abs(last.y - point.y) < 1e-9) continue;
    out.push(point);
  }
  return out;
}

function normalizePathSpec(spec: unknown): ConnectorPathOptions {
  if (spec === undefined) return { kind: 'straight' };
  if (spec === 'straight' || spec === 'elbow' || spec === 'bezier') return { kind: spec };
  if (!isRecord(spec)) fail('CONNECTOR_INVALID_PATH', 'path must be straight/elbow/bezier or an options object');
  const kind = spec.kind;
  if (kind !== 'straight' && kind !== 'elbow' && kind !== 'bezier') fail('CONNECTOR_INVALID_PATH', 'unknown path kind');
  return spec as unknown as ConnectorPathOptions;
}

function resolveWaypoint(value: unknown, anchor: ConnectorPoint, target: ConnectorPoint): ConnectorPoint {
  if (isRecord(value) && (value.from === 'anchor' || value.from === 'target') && value.x === undefined && value.y === undefined) {
    const dx = readNumber(value.dx, 0, 'via.dx', 'CONNECTOR_INVALID_PATH');
    const dy = readNumber(value.dy, 0, 'via.dy', 'CONNECTOR_INVALID_PATH');
    const base = value.from === 'anchor' ? anchor : target;
    return { x: base.x + dx, y: base.y + dy };
  }
  return readPoint(value, 'path.via entry');
}

function roundElbowPath(vertices: readonly ConnectorPoint[], radius: number): string {
  if (vertices.length === 1) return 'M' + svgPoint(vertices[0]!);
  if (radius <= 0 || vertices.length < 3) {
    let d = 'M' + svgPoint(vertices[0]!);
    for (let i = 1; i < vertices.length; i += 1) d += ' L' + svgPoint(vertices[i]!);
    return d;
  }
  let d = 'M' + svgPoint(vertices[0]!);
  for (let i = 1; i < vertices.length - 1; i += 1) {
    const prev = vertices[i - 1]!;
    const current = vertices[i]!;
    const next = vertices[i + 1]!;
    const inLength = Math.hypot(current.x - prev.x, current.y - prev.y);
    const outLength = Math.hypot(next.x - current.x, next.y - current.y);
    const r = Math.min(radius, inLength / 2, outLength / 2);
    if (r <= 1e-9) { d += ' L' + svgPoint(current); continue; }
    const inDir = { x: (current.x - prev.x) / inLength, y: (current.y - prev.y) / inLength };
    const outDir = { x: (next.x - current.x) / outLength, y: (next.y - current.y) / outLength };
    const a = { x: current.x - inDir.x * r, y: current.y - inDir.y * r };
    const b = { x: current.x + outDir.x * r, y: current.y + outDir.y * r };
    d += ' L' + svgPoint(a) + ' Q' + svgPoint(current) + ' ' + svgPoint(b);
  }
  d += ' L' + svgPoint(vertices[vertices.length - 1]!);
  return d;
}

function sampleLine(a: ConnectorPoint, b: ConnectorPoint, maxStep: number): ConnectorPoint[] {
  const length = Math.hypot(b.x - a.x, b.y - a.y);
  const count = Math.max(1, Math.ceil(length / maxStep));
  const points: ConnectorPoint[] = [];
  for (let i = 0; i <= count; i += 1) {
    const t = i / count;
    points.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  }
  return points;
}

function sampleCubic(a: ConnectorPoint, c1: ConnectorPoint, c2: ConnectorPoint, b: ConnectorPoint, maxStep: number): ConnectorPoint[] {
  const chord = Math.hypot(b.x - a.x, b.y - a.y) + Math.hypot(c1.x - a.x, c1.y - a.y)
    + Math.hypot(c2.x - c1.x, c2.y - c1.y) + Math.hypot(b.x - c2.x, b.y - c2.y);
  const count = Math.max(16, Math.min(256, Math.ceil(chord / maxStep)));
  const points: ConnectorPoint[] = [];
  for (let i = 0; i <= count; i += 1) {
    const t = i / count;
    const mt = 1 - t;
    points.push({
      x: mt * mt * mt * a.x + 3 * mt * mt * t * c1.x + 3 * mt * t * t * c2.x + t * t * t * b.x,
      y: mt * mt * mt * a.y + 3 * mt * mt * t * c1.y + 3 * mt * t * t * c2.y + t * t * t * b.y,
    });
  }
  return points;
}

export function buildConnectorPath(
  anchor: ConnectorAnchorFrame, target: ConnectorTargetFrame, spec?: ConnectorPathSpec,
): ConnectorPathPlan {
  const options = normalizePathSpec(spec);
  const start = anchor.point;
  const end = target.point;
  if (options.kind === 'straight') {
    if (options.via !== undefined) fail('CONNECTOR_INVALID_PATH', "path 'straight' does not accept via waypoints");
    if (options.controlPoints !== undefined || options.bend !== undefined || options.curvature !== undefined) {
      fail('CONNECTOR_INVALID_PATH', "path 'straight' accepts no bend/controlPoints");
    }
    const points = [{ ...start }, { ...end }];
    return {
      kind: 'straight', start: points[0]!, end: points[1]!, points,
      d: 'M' + svgPoint(start) + ' L' + svgPoint(end),
      samplePoints: sampleLine(start, end, 8),
    };
  }
  if (options.kind === 'elbow') {
    const orientation = options.orientation ?? 'auto';
    let chosenOrientation: 'horizontal-first' | 'vertical-first' = 'horizontal-first';
    if (orientation === 'vertical-first') chosenOrientation = 'vertical-first';
    else if (orientation === 'horizontal-first') chosenOrientation = 'horizontal-first';
    else if (anchor.normal !== null) {
      chosenOrientation = Math.abs(anchor.normal.x) >= Math.abs(anchor.normal.y) ? 'horizontal-first' : 'vertical-first';
    } else if (Math.abs(end.x - start.x) < Math.abs(end.y - start.y)) chosenOrientation = 'vertical-first';

    let sequence: ConnectorPoint[] = [{ ...start }, { ...end }];
    if (options.via !== undefined) {
      if (!Array.isArray(options.via)) fail('CONNECTOR_INVALID_PATH', 'path.via must be an array');
      sequence = [{ ...start }, ...options.via.map((entry) => resolveWaypoint(entry, start, end)), { ...end }];
    }
    sequence = dedupePoints(sequence);
    const orthogonal: ConnectorPoint[] = [sequence[0]!];
    for (let i = 1; i < sequence.length; i += 1) {
      const prev = orthogonal[orthogonal.length - 1]!;
      const next = sequence[i]!;
      if (Math.abs(prev.x - next.x) > 1e-9 && Math.abs(prev.y - next.y) > 1e-9) {
        orthogonal.push(chosenOrientation === 'vertical-first' ? { x: prev.x, y: next.y } : { x: next.x, y: prev.y });
      }
      orthogonal.push(next);
    }
    const points = dedupePoints(orthogonal);
    const radius = Math.max(0, readNumber(options.cornerRadius, 0, 'path.cornerRadius', 'CONNECTOR_INVALID_PATH'));
    const samples: ConnectorPoint[] = [];
    for (let i = 1; i < points.length; i += 1) {
      const part = sampleLine(points[i - 1]!, points[i]!, 8);
      if (i > 1) part.shift();
      samples.push(...part);
    }
    return {
      kind: 'elbow', start: points[0]!, end: points[points.length - 1]!, points,
      d: roundElbowPath(points, radius), samplePoints: samples,
    };
  }
  if (options.via !== undefined) fail('CONNECTOR_INVALID_PATH', "path 'bezier' does not accept via waypoints");
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const length = Math.hypot(dx, dy);
  let c1: ConnectorPoint;
  let c2: ConnectorPoint;
  if (options.controlPoints !== undefined) {
    if (!Array.isArray(options.controlPoints) || options.controlPoints.length !== 2) fail('CONNECTOR_INVALID_PATH', 'path.controlPoints needs two points');
    c1 = readPoint(options.controlPoints[0], 'controlPoints[0]');
    c2 = readPoint(options.controlPoints[1], 'controlPoints[1]');
  } else {
    if (options.bend !== undefined && options.curvature !== undefined) fail('CONNECTOR_INVALID_PATH', 'use bend or curvature, not both');
    const bend = options.bend !== undefined
      ? readNumber(options.bend, 0, 'path.bend', 'CONNECTOR_INVALID_PATH')
      : readNumber(options.curvature, 0, 'path.curvature', 'CONNECTOR_INVALID_PATH') * length;
    const nx = length > 1e-9 ? -dy / length : 0;
    const ny = length > 1e-9 ? dx / length : 0;
    // Cubic controls place the mid-curve apex exactly at perpendicular offset
    // 'bend' (for a cubic, t=0.5 is 3/4 of the control-point offset).
    c1 = { x: start.x + dx / 3 + nx * bend * 4 / 3, y: start.y + dy / 3 + ny * bend * 4 / 3 };
    c2 = { x: start.x + dx * 2 / 3 + nx * bend * 4 / 3, y: start.y + dy * 2 / 3 + ny * bend * 4 / 3 };
  }
  const points = [{ ...start }, c1, c2, { ...end }];
  const d = 'M' + svgPoint(start) + ' C' + svgPoint(c1) + ' ' + svgPoint(c2) + ' ' + svgPoint(end);
  return { kind: 'bezier', start, end, points, d, samplePoints: sampleCubic(start, c1, c2, end, 8) };
}

function rgbColorString(rgb: PerceptualRgb): string {
  return 'rgb(' + fmt(rgb[0]) + ', ' + fmt(rgb[1]) + ', ' + fmt(rgb[2]) + ')';
}

function readRgb(value: unknown): PerceptualRgb | null {
  if (Array.isArray(value) && value.length >= 3 && value.slice(0, 3).every(isFiniteNumber)) {
    return [value[0] as number, value[1] as number, value[2] as number];
  }
  return null;
}

function resolveStroke(stroke: unknown, path: ConnectorPathPlan): ConnectorStrokePlan {
  if (stroke !== undefined && !isRecord(stroke)) fail('CONNECTOR_INVALID_STROKE', 'stroke must be an object');
  const input = (stroke ?? {}) as Record<string, unknown>;
  const style = input.style === undefined ? 'solid' : input.style;
  if (style !== 'solid' && style !== 'dashed' && style !== 'dotted') fail('CONNECTOR_INVALID_STROKE', 'stroke style must be solid/dashed/dotted');
  const width = readNumber(input.width, CONNECTOR_DEFAULT_STROKE_WIDTH, 'stroke.width', 'CONNECTOR_INVALID_STROKE');
  if (!(width > 0) || width > 64) fail('CONNECTOR_INVALID_STROKE', 'stroke.width must be in (0,64]');
  const opacity = readNumber(input.opacity, 1, 'stroke.opacity', 'CONNECTOR_INVALID_STROKE');
  if (opacity < 0 || opacity > 1) fail('CONNECTOR_INVALID_STROKE', 'stroke.opacity must be in 0..1');
  const lineCap = input.lineCap === undefined ? 'round' : input.lineCap;
  if (lineCap !== 'butt' && lineCap !== 'round' && lineCap !== 'square') fail('CONNECTOR_INVALID_STROKE', 'stroke.lineCap must be butt/round/square');

  const colorInput = input.color;
  const hasBackground = input.background !== undefined;
  const auto = colorInput === 'auto' || (colorInput === undefined && hasBackground);
  let color = 'currentColor';
  let colorSource: ConnectorStrokePlan['colorSource'] = 'currentColor';
  let contrast: PerceptualContrastResult | null = null;
  if (auto) {
    if (colorInput !== undefined && colorInput !== 'auto') fail('CONNECTOR_INVALID_STROKE', 'auto contrast cannot be combined with an explicit colour');
    if (!hasBackground) fail('CONNECTOR_INVALID_STROKE', 'stroke colour auto requires stroke.background');
    const options = (input.contrast === undefined ? {} : input.contrast) as PerceptualContrastOptions;
    const solved = solvePerceptualContrast(input.background as PerceptualBackground, { ...options, allowPlate: false });
    if (!solved || !solved.ok) fail('CONNECTOR_CONTRAST_UNMET', 'OKLab/OKLCH foreground solution did not meet its contrast target');
    color = rgbColorString(solved.foreground); colorSource = 'oklch-auto'; contrast = solved;
  } else if (colorInput !== undefined) {
    const rgb = readRgb(colorInput);
    if (rgb !== null) color = rgbColorString(rgb);
    else if (typeof colorInput === 'string' && colorInput.length > 0) color = colorInput;
    else fail('CONNECTOR_INVALID_STROKE', 'stroke.color must be a CSS string, [r,g,b] or auto');
    colorSource = 'explicit';
  }

  let dashArray: readonly number[] | null = null;
  if (Array.isArray(input.dashPattern)) {
    if (input.dashPattern.length === 0 || !input.dashPattern.every((v) => isFiniteNumber(v) && v >= 0)) {
      fail('CONNECTOR_INVALID_STROKE', 'stroke.dashPattern must be finite non-negative numbers');
    }
    dashArray = input.dashPattern.map((v) => Number(v));
  } else if (style === 'dashed') dashArray = [Math.max(1, width * 3), Math.max(1, width * 2)];
  else if (style === 'dotted') dashArray = [Math.max(0.01, width * 0.1), Math.max(1, width * 2)];

  const brush = input.brush;
  const useBrush = brush === true || (isRecord(brush) && Object.keys(brush).length > 0);
  let render: ConnectorStrokePlan['render'] = 'vector';
  let paint: ConnectorStrokePlan['paint'] = 'stroke';
  let d = path.d;
  let outlinePoints: SpatialInkOutlinePoint[] | undefined;
  if (useBrush) {
    if (style !== 'solid') fail('CONNECTOR_INVALID_STROKE', 'perfect-freehand brush rendering only supports stroke.style solid');
    if (!isRecord(brush) && brush !== true) fail('CONNECTOR_INVALID_STROKE', 'stroke.brush must be boolean or options');
    const bo = isRecord(brush) ? brush : {};
    const thin = readNumber(bo.thinning, 0, 'brush.thinning', 'CONNECTOR_INVALID_STROKE');
    const smoothing = readNumber(bo.smoothing, 0.35, 'brush.smoothing', 'CONNECTOR_INVALID_STROKE');
    const streamline = readNumber(bo.streamline, 0.35, 'brush.streamline', 'CONNECTOR_INVALID_STROKE');
    const outline = getSpatialInkContour(path.samplePoints, {
      size: width, thinning: thin, smoothing, streamline,
      simulatePressure: bo.simulatePressure === true, last: true,
    });
    if (outline.length === 0) fail('CONNECTOR_BRUSH_EMPTY', 'perfect-freehand returned an empty outline');
    outlinePoints = outline;
    d = spatialInkContourToSvgPath(outline, { smooth: true });
    render = 'perfect-freehand'; paint = 'fill';
  }
  return {
    style, width, color, colorSource, contrast, opacity, lineCap,
    dashArray: render === 'vector' ? dashArray : null,
    render, paint, d, centerlineD: path.d,
    ...(outlinePoints ? { outlinePoints } : {}),
  };
}

function markerDirection(points: readonly ConnectorPoint[], role: 'start' | 'end'): ConnectorPoint {
  const from = role === 'start' ? points[1] : points[points.length - 2];
  const to = role === 'start' ? points[0] : points[points.length - 1];
  if (!from || !to) return { x: 0, y: 0 };
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy);
  return len > 1e-9 ? { x: dx / len, y: dy / len } : { x: 0, y: 0 };
}

function markerGeometry(
  role: 'start' | 'end', kind: ConnectorMarkerKind, point: ConnectorPoint,
  direction: ConnectorPoint, size: number, color: string,
): ConnectorMarkerGeometry {
  const perpendicular = { x: -direction.y, y: direction.x };
  const at = (along: number, across: number): ConnectorPoint => ({
    x: point.x + direction.x * along + perpendicular.x * across,
    y: point.y + direction.y * along + perpendicular.y * across,
  });
  if (kind === 'arrow') {
    const left = at(-size, size * 0.45);
    const right = at(-size, -size * 0.45);
    return {
      role, kind, d: 'M' + svgPoint(point) + ' L' + svgPoint(left) + ' L' + svgPoint(right) + ' Z',
      fill: color, stroke: 'none', strokeWidth: 0, strokeLineCap: 'butt',
    };
  }
  if (kind === 'open-arrow') {
    const left = at(-size, size * 0.45);
    const right = at(-size, -size * 0.45);
    return {
      role, kind, d: 'M' + svgPoint(left) + ' L' + svgPoint(point) + ' L' + svgPoint(right),
      fill: 'none', stroke: color, strokeWidth: Math.max(1, size / 4), strokeLineCap: 'round',
    };
  }
  if (kind === 'dot') {
    const r = Math.max(0.5, size * 0.35);
    return {
      role, kind,
      d: 'M' + fmt(point.x - r) + ' ' + fmt(point.y) + ' A' + fmt(r) + ' ' + fmt(r) + ' 0 1 0 '
        + fmt(point.x + r) + ' ' + fmt(point.y) + ' A' + fmt(r) + ' ' + fmt(r) + ' 0 1 0 '
        + fmt(point.x - r) + ' ' + fmt(point.y) + ' Z',
      fill: color, stroke: 'none', strokeWidth: 0, strokeLineCap: 'butt',
    };
  }
  if (kind === 'diamond') {
    const left = at(-size * 0.5, 0);
    const top = at(0, size * 0.35);
    const right = at(size * 0.5, 0);
    const bottom = at(0, -size * 0.35);
    return {
      role, kind,
      d: 'M' + svgPoint(left) + ' L' + svgPoint(top) + ' L' + svgPoint(right) + ' L' + svgPoint(bottom) + ' Z',
      fill: color, stroke: 'none', strokeWidth: 0, strokeLineCap: 'butt',
    };
  }
  const left = at(0, size * 0.5);
  const right = at(0, -size * 0.5);
  return {
    role, kind, d: 'M' + svgPoint(left) + ' L' + svgPoint(right),
    fill: 'none', stroke: color, strokeWidth: Math.max(1, size / 4), strokeLineCap: 'round',
  };
}

function isMarkerKindOrNone(value: unknown): value is ConnectorMarkerKind | 'none' {
  return value === 'none' || value === 'arrow' || value === 'open-arrow' || value === 'dot'
    || value === 'diamond' || value === 'bar';
}

function resolveMarker(marker: unknown, path: ConnectorPathPlan, stroke: ConnectorStrokePlan): ConnectorMarkerPlan {
  if (marker === undefined) return { size: CONNECTOR_DEFAULT_MARKER_SIZE, color: stroke.color, items: [] };
  if (!isRecord(marker)) fail('CONNECTOR_INVALID_MARKER', 'marker must be an object');
  const size = readNumber(marker.size, CONNECTOR_DEFAULT_MARKER_SIZE, 'marker.size', 'CONNECTOR_INVALID_MARKER');
  if (!(size > 0) || size > 128) fail('CONNECTOR_INVALID_MARKER', 'marker.size must be in (0,128]');
  const color = typeof marker.color === 'string' && marker.color.length > 0 ? marker.color : stroke.color;
  const startKind = marker.start === undefined ? 'none' : marker.start;
  const endKind = marker.end === undefined ? 'none' : marker.end;
  if (!isMarkerKindOrNone(startKind) || !isMarkerKindOrNone(endKind)) {
    fail('CONNECTOR_INVALID_MARKER', 'marker kind must be arrow/open-arrow/dot/diamond/bar/none');
  }
  const items: ConnectorMarkerGeometry[] = [];
  if (startKind !== 'none') {
    const dir = markerDirection(path.samplePoints, 'start');
    if (dir.x !== 0 || dir.y !== 0) items.push(markerGeometry('start', startKind, path.start, dir, size, color));
  }
  if (endKind !== 'none') {
    const dir = markerDirection(path.samplePoints, 'end');
    if (dir.x !== 0 || dir.y !== 0) items.push(markerGeometry('end', endKind, path.end, dir, size, color));
  }
  return { size, color, items };
}

function safeCssColor(value: unknown): string {
  if (typeof value === 'string' && value.length > 0 && value.length <= 80
    && /^[#(),.%a-zA-Z0-9 _-]+$/.test(value)) return value;
  return 'currentColor';
}

export function connectorContentSlot(rect: Rect | null, content: unknown): ConnectorContentSlot {
  let text = '';
  let textColor = 'currentColor';
  if (typeof content === 'string') text = content;
  else if (isRecord(content)) {
    if (typeof content.text === 'string') text = content.text;
    textColor = safeCssColor(content.textColor);
  }
  const style = Object.freeze({
    border: 0 as const, borderRadius: 0 as const, boxShadow: 'none' as const,
    background: 'transparent' as const, outline: 'none' as const, pointerEvents: 'none' as const,
  });
  const parts = [
    ...(rect ? [
      'position:fixed', 'left:' + fmt(rect.x) + 'px', 'top:' + fmt(rect.y) + 'px',
      'width:' + fmt(rect.width) + 'px', 'height:' + fmt(rect.height) + 'px',
    ] : []),
    'box-sizing:border-box', 'margin:0', 'padding:0', 'border:0', 'border-radius:0',
    'box-shadow:none', 'background:transparent', 'outline:none', 'outline-width:0',
    'pointer-events:none', 'white-space:pre-wrap', 'overflow-wrap:anywhere', 'overflow:hidden',
    'color:' + textColor,
  ];
  return {
    text, rect: rect ? { ...rect } : null,
    attributes: Object.freeze({ 'data-newtype-connector-content': '1', 'aria-hidden': 'true' }),
    styleText: parts.join(';'), style,
  };
}

export function planConnector(input: ConnectorSpec): ConnectorPlan {
  if (!isRecord(input)) fail('CONNECTOR_INVALID_INPUT', 'connector input must be an object');
  const anchor = resolveConnectorAnchor(input.anchor);
  const target = resolveConnectorTarget(input.target, anchor);
  const path = buildConnectorPath(anchor, target, input.path);
  const stroke = resolveStroke(input.stroke, path);
  const marker = resolveMarker(input.marker, path, stroke);
  const content = connectorContentSlot(target.rect, input.content);
  return {
    protocol: CONNECTOR_PRIMITIVE_PROTOCOL, anchor, target, path, stroke, marker, content,
    chrome: CONNECTOR_CHROME,
  };
}

function escapeMarkup(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function connectorSvgMarkup(plan: ConnectorPlan): string {
  if (!plan || plan.protocol !== CONNECTOR_PRIMITIVE_PROTOCOL) fail('CONNECTOR_INVALID_INPUT', 'invalid connector plan');
  const points = [...plan.path.samplePoints, ...plan.path.points];
  const pad = 16;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const point of points) {
    minX = Math.min(minX, point.x); minY = Math.min(minY, point.y);
    maxX = Math.max(maxX, point.x); maxY = Math.max(maxY, point.y);
  }
  if (!Number.isFinite(minX)) { minX = 0; minY = 0; maxX = 1; maxY = 1; }
  const x = Math.floor(minX - pad);
  const y = Math.floor(minY - pad);
  const w = Math.max(1, Math.ceil(maxX - minX + pad * 2));
  const h = Math.max(1, Math.ceil(maxY - minY + pad * 2));
  const c = escapeMarkup(plan.stroke.color);
  const pathKind = escapeMarkup(plan.path.kind);
  const centerlineD = escapeMarkup(plan.stroke.centerlineD);
  const strokeD = escapeMarkup(plan.stroke.d);
  const opacity = plan.stroke.opacity !== 1 ? ' opacity="' + fmt(plan.stroke.opacity) + '"' : '';
  const dash = plan.stroke.dashArray ? ' stroke-dasharray="' + plan.stroke.dashArray.map(fmt).join(' ') + '"' : '';
  const vectorPath = '<path data-connector-path="' + pathKind + '" d="' + centerlineD
    + '" fill="none" stroke="' + c + '" stroke-width="' + fmt(plan.stroke.width)
    + '" stroke-linecap="' + escapeMarkup(plan.stroke.lineCap) + '"' + dash + opacity + '></path>';
  const outlinePath = plan.stroke.render === 'perfect-freehand'
    ? '<path data-connector-path="' + pathKind + '" data-ink-renderer="perfect-freehand" d="'
      + strokeD + '" fill="' + c + '" stroke="none"' + opacity + '></path>'
    : vectorPath;
  const markers = plan.marker.items.map((m) => '<path data-connector-marker="' + escapeMarkup(m.role + ':' + m.kind)
    + '" d="' + escapeMarkup(m.d) + '" fill="' + escapeMarkup(m.fill) + '" stroke="' + escapeMarkup(m.stroke) + '" stroke-width="' + fmt(m.strokeWidth)
    + '" stroke-linecap="' + escapeMarkup(m.strokeLineCap) + '"></path>').join('');
  return '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h
    + '" viewBox="' + x + ' ' + y + ' ' + w + ' ' + h + '" aria-hidden="true">'
    + outlinePath + markers + '</svg>';
}
