/**
 * #374: zero-occlusion smart placement for floating web-mv3 commentary/annotations.
 *
 * A floating annotation must not cover the circled content, active text blocks or
 * game-board rectangles. The planner tries the caller's preferred edges adjacent
 * to the anchor (with three alignments), clamps every candidate into the safe
 * viewport, then falls back to edge/whitespace candidates generated from the
 * actual obstacle boundaries. If no zero-area placement fits, it returns an
 * explicit least-overlap fallback instead of pretending placement succeeded.
 *
 * The result also carries a zero-system-border/single-bottom-hairline chrome
 * policy: callers render text without box borders, radius, shadow or fill. This
 * keeps the same zero-chrome UX used by the Spatial Ink host.
 */
import type { Rect } from '../types.js';
import type { WebPageSnapshot, WebViewport } from './protocol.js';
import { webBlockNodeId, webSnapshotToSceneCandidates } from './structure.js';

export const ZERO_OCCLUSION_PLACEMENT_PROTOCOL = 'newtype.web-mv3.zero-occlusion-placement.v1' as const;
export const ZERO_OCCLUSION_DEFAULT_GAP = 8;
export const ZERO_OCCLUSION_DEFAULT_VIEWPORT_INSET = 8;
export const ZERO_OCCLUSION_DEFAULT_PREFERRED_EDGES = ['right', 'left', 'bottom', 'top'] as const;

export type OcclusionEdge = 'top' | 'right' | 'bottom' | 'left';
export type ZeroOcclusionPlacementStrategy = 'anchor-edge' | 'viewport-edge' | 'whitespace' | 'fallback';
export type ZeroOcclusionFallbackReason = 'no_zero_overlap' | 'annotation_exceeds_viewport';

/** Zero system chrome: no box border/radius/shadow/fill; one bottom hairline only. */
export const ZERO_OCCLUSION_CHROME = Object.freeze({
  border: 0,
  borderRadius: 0,
  boxShadow: 'none',
  background: 'transparent',
  underline: Object.freeze({ edge: 'bottom', widthPx: 1, style: 'solid' }),
});

export interface OcclusionObstacle {
  /** Stable caller id (for example a web Block LivingNode id). */
  readonly id?: string;
  readonly rect: Rect;
  readonly kind?: string;
}

export interface ZeroOcclusionPlacementRequest {
  /** Viewport in the same CSS-pixel coordinate space as anchor/obstacles. */
  readonly viewport: WebViewport & { readonly x?: number; readonly y?: number };
  /** Primary content to stay adjacent to (never covered). */
  readonly anchor: Rect;
  /** Annotation box size. */
  readonly size: { readonly width: number; readonly height: number };
  readonly obstacles?: readonly OcclusionObstacle[];
  /** Edge order. The first edge with a zero-overlap solution wins. */
  readonly preferredEdges?: readonly OcclusionEdge[];
  /** Gap between anchor and an anchor-edge candidate; default 8. */
  readonly gap?: number;
  /** Safe inset from the viewport edge; default 8. */
  readonly viewportInset?: number;
}

export interface ZeroOcclusionOverlap {
  readonly id: string;
  readonly area: number;
  /** Fraction of the annotation's area covered by this obstacle. */
  readonly ratio: number;
}

export interface ZeroOcclusionPlacementResult {
  readonly protocol: typeof ZERO_OCCLUSION_PLACEMENT_PROTOCOL;
  /** True only for a zero-overlap placement fully inside the safe viewport. */
  readonly ok: boolean;
  readonly rect: Rect;
  readonly strategy: ZeroOcclusionPlacementStrategy;
  /** Edge anchor used (or best-effort edge for fallback). Null for free whitespace. */
  readonly edge: OcclusionEdge | null;
  /** True when the winning edge was listed in preferredEdges. */
  readonly preferredEdge: boolean;
  /** True when clamping moved the candidate to fit the safe viewport. */
  readonly clamped: boolean;
  readonly fitsViewport: boolean;
  readonly overlapArea: number;
  readonly overlapRatio: number;
  readonly overlaps: readonly ZeroOcclusionOverlap[];
  readonly candidatesEvaluated: number;
  readonly fallbackReason: ZeroOcclusionFallbackReason | null;
  /** Static renderer contract consuming this placement. */
  readonly chrome: typeof ZERO_OCCLUSION_CHROME;
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function validRect(rect: unknown): rect is Rect {
  if (rect === null || typeof rect !== 'object') return false;
  const r = rect as Partial<Rect>;
  return finite(r.x) && finite(r.y) && finite(r.width) && finite(r.height)
    && r.width > 0 && r.height > 0;
}

function normalizeViewport(viewport: ZeroOcclusionPlacementRequest['viewport']): Rect | null {
  if (viewport === null || typeof viewport !== 'object') return null;
  if (!finite(viewport.width) || !finite(viewport.height) || viewport.width <= 0 || viewport.height <= 0) return null;
  const x = viewport.x ?? 0;
  const y = viewport.y ?? 0;
  if (!finite(x) || !finite(y)) return null;
  return { x, y, width: viewport.width, height: viewport.height };
}

function normalizeEdges(edges: readonly OcclusionEdge[] | undefined): readonly OcclusionEdge[] {
  const all: readonly OcclusionEdge[] = ['right', 'left', 'bottom', 'top'];
  const list: OcclusionEdge[] = [];
  if (Array.isArray(edges)) {
    for (const edge of edges) {
      if ((all as readonly string[]).includes(edge) && !list.includes(edge)) list.push(edge);
    }
  }
  for (const edge of all) if (!list.includes(edge)) list.push(edge);
  return list;
}

/** Exact intersection area of two rectangles (0 for touching edges). */
export function occlusionOverlapArea(a: Rect, b: Rect): number {
  if (!validRect(a) || !validRect(b)) return 0;
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (!(right > left) || !(bottom > top)) return 0;
  return (right - left) * (bottom - top);
}

export function occlusionRectFits(inner: Rect, rect: Rect): boolean {
  return rect.x >= inner.x - 1e-9 && rect.y >= inner.y - 1e-9
    && rect.x + rect.width <= inner.x + inner.width + 1e-9
    && rect.y + rect.height <= inner.y + inner.height + 1e-9;
}

/** Exact union of rect ∩ each obstacle (never double-counts overlapping obstacles). */
export function occlusionUnionOverlapArea(rect: Rect, obstacles: readonly Rect[]): number {
  const pieces: Rect[] = [];
  for (const obstacle of obstacles) {
    const left = Math.max(rect.x, obstacle.x);
    const top = Math.max(rect.y, obstacle.y);
    const right = Math.min(rect.x + rect.width, obstacle.x + obstacle.width);
    const bottom = Math.min(rect.y + rect.height, obstacle.y + obstacle.height);
    if (right > left && bottom > top) pieces.push({ x: left, y: top, width: right - left, height: bottom - top });
  }
  if (pieces.length === 0) return 0;
  const xs = [...new Set(pieces.flatMap((piece) => [piece.x, piece.x + piece.width]))].sort((a, b) => a - b);
  let total = 0;
  for (let i = 0; i + 1 < xs.length; i += 1) {
    const left = xs[i]!;
    const right = xs[i + 1]!;
    if (right <= left) continue;
    const spans = pieces
      .filter((piece) => piece.x < right && piece.x + piece.width > left)
      .map((piece) => [piece.y, piece.y + piece.height] as [number, number])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let covered = 0;
    let start = -1;
    let end = -1;
    for (const [top, bottom] of spans) {
      if (top > end + 1e-9) {
        if (end > start) covered += end - start;
        start = top; end = bottom;
      } else if (bottom > end) end = bottom;
    }
    if (end > start) covered += end - start;
    total += (right - left) * covered;
  }
  return Math.min(total, rect.width * rect.height);
}

interface Candidate {
  readonly rect: Rect;
  strategy: Exclude<ZeroOcclusionPlacementStrategy, 'fallback'>;
  edge: OcclusionEdge | null;
  readonly preferredEdge: boolean;
  readonly clamped: boolean;
  readonly fitsViewport: boolean;
  readonly overlapArea: number;
  readonly overlaps: readonly ZeroOcclusionOverlap[];
  readonly overlapRatio: number;
  score: number;
}

function overlapReport(rect: Rect, obstacles: readonly OcclusionObstacle[], area: number): { total: number; list: ZeroOcclusionOverlap[] } {
  const list: ZeroOcclusionOverlap[] = [];
  const pieces: Rect[] = [];
  for (const obstacle of obstacles) {
    const left = Math.max(rect.x, obstacle.rect.x);
    const top = Math.max(rect.y, obstacle.rect.y);
    const right = Math.min(rect.x + rect.width, obstacle.rect.x + obstacle.rect.width);
    const bottom = Math.min(rect.y + rect.height, obstacle.rect.y + obstacle.rect.height);
    if (!(right > left) || !(bottom > top)) continue;
    const amount = (right - left) * (bottom - top);
    list.push({ id: obstacle.id ?? 'obstacle', area: amount, ratio: area > 0 ? amount / area : 0 });
    pieces.push({ x: left, y: top, width: right - left, height: bottom - top });
  }
  list.sort((a, b) => b.area - a.area || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  // Only the already-clipped intersections can contribute to the union. Passing
  // all obstacles again made dense scenes re-scan every blocker for every grid
  // candidate (and usually the candidate overlaps none or only a few).
  const total = pieces.length === 0 ? 0 : occlusionUnionOverlapArea(rect, pieces);
  return { total, list };
}

function clampRect(rawX: number, rawY: number, width: number, height: number, inner: Rect): { rect: Rect; clamped: boolean; fits: boolean } {
  const fits = width <= inner.width + 1e-9 && height <= inner.height + 1e-9;
  const maxX = Math.max(inner.x, inner.x + inner.width - width);
  const maxY = Math.max(inner.y, inner.y + inner.height - height);
  const x = Math.max(inner.x, Math.min(maxX, rawX));
  const y = Math.max(inner.y, Math.min(maxY, rawY));
  const clamped = Math.abs(x - rawX) > 1e-9 || Math.abs(y - rawY) > 1e-9 || !fits;
  return { rect: { x, y, width, height }, clamped, fits };
}

function buildAnchorCandidates(
  anchor: Rect, width: number, height: number, gap: number, edges: readonly OcclusionEdge[], inner: Rect,
): { rawX: number; rawY: number; edge: OcclusionEdge; preferredEdge: boolean }[] {
  const result: { rawX: number; rawY: number; edge: OcclusionEdge; preferredEdge: boolean }[] = [];
  const midX = anchor.x + (anchor.width - width) / 2;
  const midY = anchor.y + (anchor.height - height) / 2;
  for (const edge of edges) {
    if (edge === 'right') {
      result.push({ rawX: anchor.x + anchor.width + gap, rawY: midY, edge, preferredEdge: true });
      result.push({ rawX: anchor.x + anchor.width + gap, rawY: anchor.y, edge, preferredEdge: true });
      result.push({ rawX: anchor.x + anchor.width + gap, rawY: anchor.y + anchor.height - height, edge, preferredEdge: true });
    } else if (edge === 'left') {
      result.push({ rawX: anchor.x - gap - width, rawY: midY, edge, preferredEdge: true });
      result.push({ rawX: anchor.x - gap - width, rawY: anchor.y, edge, preferredEdge: true });
      result.push({ rawX: anchor.x - gap - width, rawY: anchor.y + anchor.height - height, edge, preferredEdge: true });
    } else if (edge === 'bottom') {
      result.push({ rawX: midX, rawY: anchor.y + anchor.height + gap, edge, preferredEdge: true });
      result.push({ rawX: anchor.x, rawY: anchor.y + anchor.height + gap, edge, preferredEdge: true });
      result.push({ rawX: anchor.x + anchor.width - width, rawY: anchor.y + anchor.height + gap, edge, preferredEdge: true });
    } else {
      result.push({ rawX: midX, rawY: anchor.y - gap - height, edge, preferredEdge: true });
      result.push({ rawX: anchor.x, rawY: anchor.y - gap - height, edge, preferredEdge: true });
      result.push({ rawX: anchor.x + anchor.width - width, rawY: anchor.y - gap - height, edge, preferredEdge: true });
    }
  }
  void inner; // inner is used by the caller's clamp, kept in the signature for symmetry.
  return result;
}

function boundaryEdge(rect: Rect, inner: Rect, edges: readonly OcclusionEdge[]): OcclusionEdge | null {
  const touches: Record<OcclusionEdge, boolean> = {
    top: Math.abs(rect.y - inner.y) <= 1e-9,
    bottom: Math.abs(rect.y + rect.height - (inner.y + inner.height)) <= 1e-9,
    left: Math.abs(rect.x - inner.x) <= 1e-9,
    right: Math.abs(rect.x + rect.width - (inner.x + inner.width)) <= 1e-9,
  };
  for (const edge of edges) if (touches[edge]) return edge;
  return null;
}

function forEachBoundary(values: number[]): number[] {
  const set = new Set<number>();
  for (const value of values) {
    if (finite(value)) set.add(Math.round(value * 1000) / 1000);
  }
  return [...set];
}

function distanceToRect(rect: Rect, x: number, y: number): number {
  const dx = x < rect.x ? rect.x - x : x > rect.x + rect.width ? x - (rect.x + rect.width) : 0;
  const dy = y < rect.y ? rect.y - y : y > rect.y + rect.height ? y - (rect.y + rect.height) : 0;
  return Math.hypot(dx, dy);
}

/**
 * Plan a zero-occlusion floating annotation location. Preferred anchor edges are
 * tried in the caller's exact order; each is clamped into the safe viewport and
 * checked against the anchor and every obstacle. A whitespace/edge grid derived
 * from significant obstacle boundaries is searched only when no anchor edge is
 * free. The least-overlap candidate is returned with ok:false if nothing fits.
 */
export function planZeroOcclusionPlacement(request: ZeroOcclusionPlacementRequest): ZeroOcclusionPlacementResult | null {
  if (request === null || typeof request !== 'object') return null;
  const viewport = normalizeViewport(request.viewport);
  if (!viewport || !validRect(request.anchor) || !finite(request.size.width) || !finite(request.size.height)
    || request.size.width <= 0 || request.size.height <= 0) return null;
  const width = request.size.width;
  const height = request.size.height;
  const gap = finite(request.gap) && request.gap >= 0 ? request.gap : ZERO_OCCLUSION_DEFAULT_GAP;
  const insetRaw = finite(request.viewportInset) && request.viewportInset >= 0 ? request.viewportInset : ZERO_OCCLUSION_DEFAULT_VIEWPORT_INSET;
  const inset = Math.min(insetRaw, viewport.width / 2, viewport.height / 2);
  const inner: Rect = { x: viewport.x + inset, y: viewport.y + inset, width: Math.max(0, viewport.width - inset * 2), height: Math.max(0, viewport.height - inset * 2) };
  const annotationArea = width * height;
  const edges = normalizeEdges(request.preferredEdges);

  const obstacles: OcclusionObstacle[] = [{ id: 'anchor', rect: request.anchor, kind: 'anchor' }];
  const geometryKey = (r: Rect): string => r.x + ',' + r.y + ',' + r.width + ',' + r.height;
  const seenGeometry = new Set<string>([geometryKey(request.anchor)]);
  if (Array.isArray(request.obstacles)) {
    for (let i = 0; i < request.obstacles.length && obstacles.length < 4096; i += 1) {
      const candidate = request.obstacles[i]!;
      if (!candidate || !validRect(candidate.rect)) continue;
      const id = typeof candidate.id === 'string' && candidate.id.length > 0 ? candidate.id : 'obstacle-' + i;
      const key = geometryKey(candidate.rect);
      if (id === 'anchor' || seenGeometry.has(key)) continue;
      seenGeometry.add(key);
      obstacles.push({ ...candidate, id, rect: candidate.rect });
    }
  }

  let evaluated = 0;
  let bestFallback: Candidate | null = null;

  // Dense-scene overlap lookup: bucket obstacles by candidate-sized cells and
  // only test the few buckets a candidate can touch. This is exact (the full
  // overlapReport still computes union/list) and avoids 15k x 59 scans in a
  // 50+ obstacle layout. Paths with very few obstacles keep the direct scan.
  let candidateObstacles: ((rect: Rect) => OcclusionObstacle[]) | null = null;
  if (obstacles.length >= 16) {
    const cellW = Math.max(32, width);
    const cellH = Math.max(32, height);
    const buckets = new Map<string, number[]>();
    for (let i = 0; i < obstacles.length; i += 1) {
      const r = obstacles[i]!.rect;
      const x0 = Math.floor(r.x / cellW); const x1 = Math.floor((r.x + r.width) / cellW);
      const y0 = Math.floor(r.y / cellH); const y1 = Math.floor((r.y + r.height) / cellH);
      for (let cy = y0; cy <= y1; cy += 1) for (let cx = x0; cx <= x1; cx += 1) {
        const key = cx + ':' + cy; const bucket = buckets.get(key);
        if (bucket) bucket.push(i); else buckets.set(key, [i]);
      }
    }
    const visited = new Uint32Array(obstacles.length);
    let stamp = 0;
    candidateObstacles = (rect) => {
      stamp += 1; if (stamp === 0xFFFFFFFF) { visited.fill(0); stamp = 1; }
      const out: OcclusionObstacle[] = [];
      const x0 = Math.floor(rect.x / cellW); const x1 = Math.floor((rect.x + rect.width) / cellW);
      const y0 = Math.floor(rect.y / cellH); const y1 = Math.floor((rect.y + rect.height) / cellH);
      for (let cy = y0; cy <= y1; cy += 1) for (let cx = x0; cx <= x1; cx += 1) {
        const bucket = buckets.get(cx + ':' + cy); if (!bucket) continue;
        for (const index of bucket) {
          if (visited[index] === stamp) continue; visited[index] = stamp;
          out.push(obstacles[index]!);
        }
      }
      return out;
    };
  }

  const evaluate = (rawX: number, rawY: number, strategy: Candidate['strategy'], edge: OcclusionEdge | null, preferredEdge: boolean): Candidate => {
    const clamped = clampRect(rawX, rawY, width, height, inner);
    const nearby = candidateObstacles ? candidateObstacles(clamped.rect) : obstacles;
    const overlap = nearby.length === 0 ? { total: 0, list: [] } : overlapReport(clamped.rect, nearby, annotationArea);
    const candidate: Candidate = {
      rect: clamped.rect,
      strategy,
      edge,
      preferredEdge,
      clamped: clamped.clamped,
      fitsViewport: clamped.fits && occlusionRectFits(inner, clamped.rect),
      overlapArea: overlap.total,
      overlaps: overlap.list,
      overlapRatio: annotationArea > 0 ? overlap.total / annotationArea : 0,
      score: 0,
    };
    evaluated += 1;
    return candidate;
  };
  const zeroOk = (candidate: Candidate): boolean => candidate.overlapArea <= 0 && candidate.fitsViewport;
  const rememberFallback = (candidate: Candidate): void => {
    if (candidate.overlapArea <= 0) return;
    if (bestFallback === null || candidate.overlapArea < bestFallback.overlapArea - 1e-9) bestFallback = candidate;
    else if (Math.abs(candidate.overlapArea - bestFallback.overlapArea) <= 1e-9 && candidate.fitsViewport && !bestFallback.fitsViewport) bestFallback = candidate;
  };

  // Phase 1: prefer edges adjacent to the anchor, in the caller's exact order.
  const anchorCandidates = buildAnchorCandidates(request.anchor, width, height, gap, edges, inner);
  for (const raw of anchorCandidates) {
    const candidate = evaluate(raw.rawX, raw.rawY, 'anchor-edge', raw.edge, raw.preferredEdge);
    if (zeroOk(candidate)) {
      return finalize(candidate, evaluated);
    }
    rememberFallback(candidate);
  }

  // Phase 2: boundary-generated whitespace/edge grid. Use nearby obstacles only
  // for candidate generation; overlap is still checked against all obstacles.
  const anchorCx = request.anchor.x + request.anchor.width / 2;
  const anchorCy = request.anchor.y + request.anchor.height / 2;
  const rankedObstacles = request.obstacles === undefined ? [] : [...request.obstacles]
    .filter((o) => o && validRect(o.rect))
    .sort((a, b) => distanceToRect(a.rect, anchorCx, anchorCy) - distanceToRect(b.rect, anchorCx, anchorCy))
    .slice(0, 24);
  const xValues: number[] = [
    inner.x, inner.x + inner.width - width,
    anchorCx - width / 2, request.anchor.x, request.anchor.x + request.anchor.width - width,
    request.anchor.x - gap - width, request.anchor.x + request.anchor.width + gap,
  ];
  const yValues: number[] = [
    inner.y, inner.y + inner.height - height,
    anchorCy - height / 2, request.anchor.y, request.anchor.y + request.anchor.height - height,
    request.anchor.y - gap - height, request.anchor.y + request.anchor.height + gap,
  ];
  for (const obstacle of rankedObstacles) {
    const r = obstacle.rect;
    xValues.push(r.x, r.x - width, r.x + r.width, r.x + r.width - width, r.x + r.width + gap, r.x - gap - width);
    yValues.push(r.y, r.y - height, r.y + r.height, r.y + r.height - height, r.y + r.height + gap, r.y - gap - height);
  }
  const xs = forEachBoundary(xValues);
  const ys = forEachBoundary(yValues);
  const centerX = request.anchor.x + request.anchor.width / 2;
  const centerY = request.anchor.y + request.anchor.height / 2;
  const scoreWhitespace = (rect: Rect, edge: OcclusionEdge | null): number => {
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    const dist = Math.hypot(cx - centerX, cy - centerY);
    const edgeDist = Math.min(rect.x - inner.x, inner.x + inner.width - (rect.x + rect.width), rect.y - inner.y, inner.y + inner.height - (rect.y + rect.height));
    return (edge !== null ? 0 : 1_000_000) + edgeDist * 0.01 + dist;
  };
  // High-density candidate search: edge-touching candidates always beat any
  // interior whitespace candidate (scoreWhitespace adds a 1_000_000 penalty for
  // edge === null). Build/sort only that tiny edge subset first; the old full
  // x*y grid is only materialised when no edge zero exists. The first zero in
  // this exact score order is the same bestWhitespace the old loop returned.
  const acceptedXs = xs.filter((x) => x >= inner.x - 1e-9);
  const acceptedYs = ys.filter((y) => y >= inner.y - 1e-9);
  type GridGeometry = { x: number; y: number; edge: OcclusionEdge | null; score: number; order: number };
  const xOrder = new Map(acceptedXs.map((value, index) => [value, index]));
  const yOrder = new Map(acceptedYs.map((value, index) => [value, index]));
  const gridOrder = (x: number, y: number): number => (yOrder.get(y) ?? 0) * acceptedXs.length + (xOrder.get(x) ?? 0);
  const geometry = (x: number, y: number): GridGeometry => {
    const clamped = clampRect(x, y, width, height, inner).rect;
    const edge = boundaryEdge(clamped, inner, edges);
    return { x, y, edge, score: scoreWhitespace(clamped, edge), order: gridOrder(x, y) };
  };
  const xBoundary = new Set(acceptedXs.filter((x) => {
    const clamped = clampRect(x, inner.y, width, height, inner).rect;
    return Math.abs(clamped.x - inner.x) <= 1e-9 || Math.abs(clamped.x + width - (inner.x + inner.width)) <= 1e-9;
  }));
  const yBoundary = new Set(acceptedYs.filter((y) => {
    const clamped = clampRect(inner.x, y, width, height, inner).rect;
    return Math.abs(clamped.y - inner.y) <= 1e-9 || Math.abs(clamped.y + height - (inner.y + inner.height)) <= 1e-9;
  }));
  const edgeSeen = new Set<string>();
  const edgeCandidates: GridGeometry[] = [];
  const addEdge = (x: number, y: number): void => {
    const key = x + '|' + y; if (edgeSeen.has(key)) return; edgeSeen.add(key);
    const g = geometry(x, y); if (g.edge !== null) edgeCandidates.push(g);
  };
  for (const y of acceptedYs) if (yBoundary.has(y)) for (const x of acceptedXs) addEdge(x, y);
  for (const x of acceptedXs) if (xBoundary.has(x)) for (const y of acceptedYs) addEdge(x, y);
  edgeCandidates.sort((a, b) => a.score - b.score || a.order - b.order);
  for (const g of edgeCandidates) {
    const candidate = evaluate(g.x, g.y, 'whitespace', null, false);
    if (!zeroOk(candidate)) { rememberFallback(candidate); continue; }
    candidate.edge = g.edge;
    candidate.strategy = g.edge !== null ? 'viewport-edge' : 'whitespace';
    candidate.score = g.score;
    return finalize(candidate, evaluated);
  }

  // No edge slot was free: interior whitespace candidates (always score
  // 1_000_000 + center distance). Materialise and sort only now.
  const interiorCandidates: GridGeometry[] = [];
  for (const y of acceptedYs) for (const x of acceptedXs) {
    if (xBoundary.has(x) || yBoundary.has(y)) continue;
    interiorCandidates.push(geometry(x, y));
  }
  interiorCandidates.sort((a, b) => a.score - b.score || a.order - b.order);
  for (const g of interiorCandidates) {
    const candidate = evaluate(g.x, g.y, 'whitespace', null, false);
    if (!zeroOk(candidate)) { rememberFallback(candidate); continue; }
    candidate.edge = g.edge;
    candidate.strategy = g.edge !== null ? 'viewport-edge' : 'whitespace';
    candidate.score = g.score;
    return finalize(candidate, evaluated);
  }

  // Phase 3: clean, explicit fallback. Never call an overlapping placement ok.
  const chosen = bestFallback ?? (() => {
    const clamped = clampRect(inner.x, inner.y, width, height, inner);
    const overlap = overlapReport(clamped.rect, obstacles, annotationArea);
    evaluated += 1;
    return { rect: clamped.rect, strategy: 'anchor-edge' as const, edge: null, preferredEdge: false, clamped: clamped.clamped, fitsViewport: clamped.fits, overlapArea: overlap.total, overlaps: overlap.list, overlapRatio: annotationArea > 0 ? overlap.total / annotationArea : 0, score: 0 };
  })();
  const reason: ZeroOcclusionFallbackReason = chosen.fitsViewport ? 'no_zero_overlap' : 'annotation_exceeds_viewport';
  return {
    protocol: ZERO_OCCLUSION_PLACEMENT_PROTOCOL,
    ok: false,
    rect: chosen.rect,
    strategy: 'fallback',
    edge: chosen.edge,
    preferredEdge: chosen.preferredEdge,
    clamped: chosen.clamped,
    fitsViewport: chosen.fitsViewport,
    overlapArea: chosen.overlapArea,
    overlapRatio: chosen.overlapRatio,
    overlaps: chosen.overlaps,
    candidatesEvaluated: evaluated,
    fallbackReason: reason,
    chrome: ZERO_OCCLUSION_CHROME,
  };
}

function finalize(candidate: Candidate, evaluated: number): ZeroOcclusionPlacementResult {
  return {
    protocol: ZERO_OCCLUSION_PLACEMENT_PROTOCOL,
    ok: true,
    rect: candidate.rect,
    strategy: candidate.strategy,
    edge: candidate.edge,
    preferredEdge: candidate.preferredEdge,
    clamped: candidate.clamped,
    fitsViewport: candidate.fitsViewport,
    overlapArea: 0,
    overlapRatio: 0,
    overlaps: [],
    candidatesEvaluated: evaluated,
    fallbackReason: null,
    chrome: ZERO_OCCLUSION_CHROME,
  };
}

export interface WebMv3OcclusionPlacementOptions extends Omit<ZeroOcclusionPlacementRequest, 'viewport' | 'anchor' | 'size' | 'obstacles'> {
  readonly extraObstacles?: readonly OcclusionObstacle[];
}

/** Visible clipped web-mv3 blocks as placement obstacles (ids match LivingNodes). */
export function webMv3OcclusionObstacles(snapshot: WebPageSnapshot): OcclusionObstacle[] {
  return webSnapshotToSceneCandidates(snapshot).map((candidate) => ({
    id: candidate.id,
    rect: candidate.box,
    kind: candidate.kind,
  }));
}

function findWebMv3BlockRect(snapshot: WebPageSnapshot, target: string): Rect | null {
  const candidates = webSnapshotToSceneCandidates(snapshot);
  const byId = candidates.find((candidate) => candidate.id === target);
  if (byId) return byId.box;
  const block = snapshot.blocks.find((entry) => entry.ref === target || webBlockNodeId(snapshot.documentKey, entry.ref) === target);
  if (!block || !block.visible) return null;
  return candidates.find((candidate) => candidate.id === webBlockNodeId(snapshot.documentKey, block.ref))?.box ?? null;
}

/**
 * Snapshot wrapper: anchor is a Block ref or dom:<documentKey>:<ref> LivingNode
 * id; all visible blocks become obstacles. The viewport is the snapshot's own
 * CSS viewport at {0,0}.
 */
export function planWebMv3OcclusionPlacement(
  snapshot: WebPageSnapshot,
  anchor: string,
  size: { readonly width: number; readonly height: number },
  options: WebMv3OcclusionPlacementOptions = {},
): ZeroOcclusionPlacementResult | null {
  if (snapshot === null || typeof snapshot !== 'object' || typeof anchor !== 'string' || anchor.length === 0) return null;
  const anchorRect = findWebMv3BlockRect(snapshot, anchor);
  if (!anchorRect) return null;
  const obstacles = [...webMv3OcclusionObstacles(snapshot), ...(options.extraObstacles ?? [])];
  const { extraObstacles: _extra, ...placementOptions } = options;
  return planZeroOcclusionPlacement({
    ...placementOptions,
    viewport: { width: snapshot.viewport.width, height: snapshot.viewport.height },
    anchor: anchorRect,
    size,
    obstacles,
  });
}

/** Recognise the natural long-form alias. */
export const zeroOcclusionPlacement = planZeroOcclusionPlacement;
