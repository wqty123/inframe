import type { PaintOp, PaintUpsertOp, Rect, SceneCandidate, TimestampMs } from './types.js';

export interface SpatialObjectRelations {
  readonly insideOf?: string;
  readonly nearest?: string;
  readonly leftOf?: string;
  readonly rightOf?: string;
  readonly above?: string;
  readonly below?: string;
}

export type SpatialRelationKind = keyof SpatialObjectRelations;

/**
 * Explicit cross-window relation edge returned by queryCrossWindowRelations().
 * The default per-object relations never leave their own hwnd bucket.
 */
export interface CrossWindowSpatialRelation {
  readonly objectId: string;
  readonly hwnd?: number;
  readonly otherObjectId: string;
  readonly otherHwnd?: number;
  readonly relation: SpatialRelationKind;
  /** Centre distance in pixels; omitted for insideOf. */
  readonly distance?: number;
}

export interface SpatialObject {
  readonly objectId: string;
  readonly source: 'uia' | 'ocr' | 'overlay' | 'detected_element';
  readonly kind: string;
  readonly label: string;
  readonly box: Rect;
  readonly text?: string;
  readonly hwnd?: number;
  readonly firstSeenTs: TimestampMs;
  readonly lastSeenTs: TimestampMs;
  readonly relations: SpatialObjectRelations;
}

interface MutableSpatialObject extends Omit<SpatialObject, 'relations'> {
  relations: SpatialObjectRelations;
}

interface Center {
  x: number;
  y: number;
}

function center(rect: Rect): Center {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

function containsRect(outer: Rect, inner: Rect): boolean {
  return inner.x >= outer.x && inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height;
}

function area(rect: Rect): number {
  return Math.max(0, rect.width) * Math.max(0, rect.height);
}

/** Objects without an owning window share this bucket (HWND 0 is not a real window). */
const UNSCOPED_HWND = 0;

function bucketKey(hwnd: number | undefined): number {
  return hwnd ?? UNSCOPED_HWND;
}

/** Nodes per hwnd above which the grid index replaces the O(N^2) pair scan. */
const DENSE_BUCKET_THRESHOLD = 100;

/** Bound on grid cells one rectangle may occupy before it joins the always-checked overflow list. */
const MAX_CELLS_PER_OBJECT = 64;

const NEED_NEAREST = 1;
const NEED_LEFT = 2;
const NEED_RIGHT = 4;
const NEED_ABOVE = 8;
const NEED_BELOW = 16;

interface CandidateBest {
  insideOf: number;
  insideArea: number;
  nearest: number;
  nearestDist: number;
  leftOf: number;
  leftDist: number;
  rightOf: number;
  rightDist: number;
  above: number;
  aboveDist: number;
  below: number;
  belowDist: number;
}

function emptyBest(): CandidateBest {
  return {
    insideOf: -1,
    insideArea: Infinity,
    nearest: -1,
    nearestDist: Infinity,
    leftOf: -1,
    leftDist: Infinity,
    rightOf: -1,
    rightDist: Infinity,
    above: -1,
    aboveDist: Infinity,
    below: -1,
    belowDist: Infinity,
  };
}

/**
 * Fold one candidate into the best-relation state. Ties resolve to the lower
 * insertion index, which reproduces the original "first one wins" scan order
 * no matter which order the spatial index yields candidates in.
 */
function considerCandidate(
  qBox: Rect,
  qCenter: Center,
  qArea: number,
  qIndex: number,
  best: CandidateBest,
  otherBox: Rect,
  otherCenter: Center,
  otherArea: number,
  otherIndex: number,
): void {
  if (otherArea > qArea && containsRect(otherBox, qBox) &&
    (otherArea < best.insideArea ||
      (otherArea === best.insideArea && (best.insideOf < 0 || otherIndex < best.insideOf)))) {
    best.insideOf = otherIndex;
    best.insideArea = otherArea;
  }
  const dx = otherCenter.x - qCenter.x;
  const dy = otherCenter.y - qCenter.y;
  const dist = Math.hypot(dx, dy);
  if (!(dist > 0)) return;
  if (dist < best.nearestDist || (dist === best.nearestDist && otherIndex < best.nearest)) {
    best.nearest = otherIndex;
    best.nearestDist = dist;
  }
  if (Math.abs(dx) >= Math.abs(dy)) {
    if (dx < 0 && (dist < best.leftDist || (dist === best.leftDist && otherIndex < best.leftOf))) {
      best.leftOf = otherIndex;
      best.leftDist = dist;
    } else if (dx > 0 && (dist < best.rightDist || (dist === best.rightDist && otherIndex < best.rightOf))) {
      best.rightOf = otherIndex;
      best.rightDist = dist;
    }
  } else if (dy < 0 && (dist < best.aboveDist || (dist === best.aboveDist && otherIndex < best.above))) {
    best.above = otherIndex;
    best.aboveDist = dist;
  } else if (dy > 0 && (dist < best.belowDist || (dist === best.belowDist && otherIndex < best.below))) {
    best.below = otherIndex;
    best.belowDist = dist;
  }
}

function applyBest(object: MutableSpatialObject, best: CandidateBest, objects: readonly MutableSpatialObject[]): void {
  object.relations = {
    ...(best.insideOf >= 0 ? { insideOf: objects[best.insideOf]!.objectId } : {}),
    ...(best.nearest >= 0 ? { nearest: objects[best.nearest]!.objectId } : {}),
    ...(best.leftOf >= 0 ? { leftOf: objects[best.leftOf]!.objectId } : {}),
    ...(best.rightOf >= 0 ? { rightOf: objects[best.rightOf]!.objectId } : {}),
    ...(best.above >= 0 ? { above: objects[best.above]!.objectId } : {}),
    ...(best.below >= 0 ? { below: objects[best.below]!.objectId } : {}),
  };
}

function computeBucketRelationsBrute(objects: readonly MutableSpatialObject[]): number {
  const n = objects.length;
  const centers = new Array<Center>(n);
  const areas = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const object = objects[i]!;
    centers[i] = center(object.box);
    areas[i] = area(object.box);
  }
  let checks = 0;
  for (let i = 0; i < n; i++) {
    const q = objects[i]!;
    const best = emptyBest();
    for (let j = 0; j < n; j++) {
      if (j === i) continue;
      checks++;
      considerCandidate(q.box, centers[i]!, areas[i]!, i, best, objects[j]!.box, centers[j]!, areas[j]!, j);
    }
    applyBest(q, best, objects);
  }
  return checks;
}

interface GridIndex {
  readonly originX: number;
  readonly originY: number;
  readonly cellSize: number;
  readonly cols: number;
  readonly rows: number;
  /** cy * cols + cx -> bucket-local object indices. */
  readonly cells: Map<number, number[]>;
  /** Rectangles too large to stamp into cells (always checked explicitly). */
  readonly oversized: number[];
}

function buildGrid(objects: readonly MutableSpatialObject[], centers: readonly Center[]): GridIndex {
  const n = objects.length;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const point of centers) {
    if (point.x < minX) minX = point.x;
    if (point.x > maxX) maxX = point.x;
    if (point.y < minY) minY = point.y;
    if (point.y > maxY) maxY = point.y;
  }
  const side = Math.max(1, Math.ceil(Math.sqrt(n)));
  const cellSize = Math.max(1, Math.max(maxX - minX, maxY - minY) / side);
  const cols = Math.floor((maxX - minX) / cellSize) + 1;
  const rows = Math.floor((maxY - minY) / cellSize) + 1;
  const cellX = (x: number): number => Math.min(cols - 1, Math.max(0, Math.floor((x - minX) / cellSize)));
  const cellY = (y: number): number => Math.min(rows - 1, Math.max(0, Math.floor((y - minY) / cellSize)));
  const cells = new Map<number, number[]>();
  const oversized: number[] = [];
  for (let i = 0; i < n; i++) {
    const box = objects[i]!.box;
    let c0x = cellX(box.x);
    let c1x = cellX(box.x + box.width);
    let c0y = cellY(box.y);
    let c1y = cellY(box.y + box.height);
    if (c0x > c1x) { const swap = c0x; c0x = c1x; c1x = swap; }
    if (c0y > c1y) { const swap = c0y; c0y = c1y; c1y = swap; }
    const span = (c1x - c0x + 1) * (c1y - c0y + 1);
    if (!Number.isFinite(span) || span > MAX_CELLS_PER_OBJECT) {
      oversized.push(i);
      continue;
    }
    for (let cy = c0y; cy <= c1y; cy++) {
      for (let cx = c0x; cx <= c1x; cx++) {
        const key = cy * cols + cx;
        let cell = cells.get(key);
        if (!cell) {
          cell = [];
          cells.set(key, cell);
        }
        cell.push(i);
      }
    }
  }
  return { originX: minX, originY: minY, cellSize, cols, rows, cells, oversized };
}

/**
 * Cheap O(N log N) precheck: which directional cones can possibly contain a
 * candidate for each node? Without it, a node on the edge of a window would
 * scan the whole grid just to conclude that, say, no node is left of it.
 * Uses the rotated coordinates U = x + y, V = x - y in which the four cones
 * become quadrants. Comparisons are epsilon-conservative: a true mask may
 * cost extra scanning, a false mask never hides a candidate.
 */
function computeNeedMask(centers: readonly Center[]): Uint8Array {
  const n = centers.length;
  const need = new Uint8Array(n);
  if (n <= 1) return need;
  need.fill(NEED_NEAREST);
  const u = new Float64Array(n);
  const v = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const point = centers[i]!;
    u[i] = point.x + point.y;
    v[i] = point.x - point.y;
  }
  const epsAt = (i: number): number => 1e-9 * Math.max(1, Math.abs(u[i]!), Math.abs(v[i]!));
  const asc = Array.from({ length: n }, (_, i) => i).sort((a, b) => (u[a]! - u[b]!) || (a - b));
  const desc = asc.slice().reverse();

  // left: U_j <= U_i and V_j <= V_i (closed quadrant).
  {
    let cursor = 0;
    let min1 = Infinity;
    let min1Idx = -1;
    let min2 = Infinity;
    for (let k = 0; k < n; k++) {
      const i = asc[k]!;
      const limit = u[i]! + epsAt(i);
      while (cursor < n && u[asc[cursor]!]! <= limit) {
        const j = asc[cursor]!;
        const val = v[j]!;
        if (val < min1) {
          min2 = min1;
          min1 = val;
          min1Idx = j;
        } else if (j !== min1Idx && val < min2) {
          min2 = val;
        }
        cursor++;
      }
      const candidateV = min1Idx === i ? min2 : min1;
      if (candidateV <= v[i]! + epsAt(i)) need[i]! |= NEED_LEFT;
    }
  }

  // right: U_j >= U_i and V_j >= V_i (closed quadrant).
  {
    let cursor = 0;
    let max1 = -Infinity;
    let max1Idx = -1;
    let max2 = -Infinity;
    for (let k = 0; k < n; k++) {
      const i = desc[k]!;
      const limit = u[i]! - epsAt(i);
      while (cursor < n && u[desc[cursor]!]! >= limit) {
        const j = desc[cursor]!;
        const val = v[j]!;
        if (val > max1) {
          max2 = max1;
          max1 = val;
          max1Idx = j;
        } else if (j !== max1Idx && val > max2) {
          max2 = val;
        }
        cursor++;
      }
      const candidateV = max1Idx === i ? max2 : max1;
      if (candidateV >= v[i]! - epsAt(i)) need[i]! |= NEED_RIGHT;
    }
  }

  // above: U_j < U_i and V_j > V_i (strict cone, 45 degree boundary belongs to left/right).
  {
    let cursor = 0;
    let max1 = -Infinity;
    let max1Idx = -1;
    let max2 = -Infinity;
    for (let k = 0; k < n; k++) {
      const i = asc[k]!;
      const limit = u[i]! + epsAt(i);
      while (cursor < n && u[asc[cursor]!]! < limit) {
        const j = asc[cursor]!;
        const val = v[j]!;
        if (val > max1) {
          max2 = max1;
          max1 = val;
          max1Idx = j;
        } else if (j !== max1Idx && val > max2) {
          max2 = val;
        }
        cursor++;
      }
      const candidateV = max1Idx === i ? max2 : max1;
      if (candidateV > v[i]! - epsAt(i)) need[i]! |= NEED_ABOVE;
    }
  }

  // below: U_j > U_i and V_j < V_i (strict cone).
  {
    let cursor = 0;
    let min1 = Infinity;
    let min1Idx = -1;
    let min2 = Infinity;
    for (let k = 0; k < n; k++) {
      const i = desc[k]!;
      const limit = u[i]! - epsAt(i);
      while (cursor < n && u[desc[cursor]!]! > limit) {
        const j = desc[cursor]!;
        const val = v[j]!;
        if (val < min1) {
          min2 = min1;
          min1 = val;
          min1Idx = j;
        } else if (j !== min1Idx && val < min2) {
          min2 = val;
        }
        cursor++;
      }
      const candidateV = min1Idx === i ? min2 : min1;
      if (candidateV < v[i]! + epsAt(i)) need[i]! |= NEED_BELOW;
    }
  }

  return need;
}

function computeBucketRelationsGrid(objects: readonly MutableSpatialObject[]): number {
  const n = objects.length;
  const centers = new Array<Center>(n);
  const areas = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const object = objects[i]!;
    centers[i] = center(object.box);
    areas[i] = area(object.box);
  }
  const grid = buildGrid(objects, centers);
  const need = computeNeedMask(centers);
  const seen = new Int32Array(n);
  let stamp = 0;
  let checks = 0;

  for (let i = 0; i < n; i++) {
    const q = objects[i]!;
    const qCenter = centers[i]!;
    const qArea = areas[i]!;
    const best = emptyBest();
    stamp++;

    // Oversized rectangles are not stamped into cells; they are always candidates.
    for (const j of grid.oversized) {
      if (j === i || seen[j] === stamp) continue;
      seen[j] = stamp;
      checks++;
      considerCandidate(q.box, qCenter, qArea, i, best, objects[j]!.box, centers[j]!, areas[j]!, j);
    }

    const qcx = Math.min(grid.cols - 1, Math.max(0, Math.floor((qCenter.x - grid.originX) / grid.cellSize)));
    const qcy = Math.min(grid.rows - 1, Math.max(0, Math.floor((qCenter.y - grid.originY) / grid.cellSize)));
    const mask = need[i]!;
    const maxRing = Math.max(qcx, grid.cols - 1 - qcx, qcy, grid.rows - 1 - qcy);

    const visit = (cx: number, cy: number): void => {
      const cell = grid.cells.get(cy * grid.cols + cx);
      if (!cell) return;
      for (const j of cell) {
        if (j === i || seen[j] === stamp) continue;
        seen[j] = stamp;
        checks++;
        considerCandidate(q.box, qCenter, qArea, i, best, objects[j]!.box, centers[j]!, areas[j]!, j);
      }
    };

    for (let r = 0; r <= maxRing; r++) {
      const cx0 = Math.max(0, qcx - r);
      const cx1 = Math.min(grid.cols - 1, qcx + r);
      const cy0 = Math.max(0, qcy - r);
      const cy1 = Math.min(grid.rows - 1, qcy + r);
      if (r === 0) {
        visit(qcx, qcy);
      } else {
        for (let cx = cx0; cx <= cx1; cx++) {
          visit(cx, cy0);
          if (cy1 !== cy0) visit(cx, cy1);
        }
        for (let cy = cy0 + 1; cy < cy1; cy++) {
          visit(cx0, cy);
          if (cx1 !== cx0) visit(cx1, cy);
        }
      }
      if (r === maxRing) break;

      // Minimum possible centre distance to any cell outside the searched square.
      const leftEdge = grid.originX + cx0 * grid.cellSize;
      const rightEdge = grid.originX + (cx1 + 1) * grid.cellSize;
      const topEdge = grid.originY + cy0 * grid.cellSize;
      const bottomEdge = grid.originY + (cy1 + 1) * grid.cellSize;
      const gridRight = grid.originX + grid.cols * grid.cellSize;
      const gridBottom = grid.originY + grid.rows * grid.cellSize;
      let bound = Infinity;
      if (leftEdge > grid.originX) bound = Math.min(bound, qCenter.x - leftEdge);
      if (rightEdge < gridRight) bound = Math.min(bound, rightEdge - qCenter.x);
      if (topEdge > grid.originY) bound = Math.min(bound, qCenter.y - topEdge);
      if (bottomEdge < gridBottom) bound = Math.min(bound, bottomEdge - qCenter.y);
      if (bound === Infinity) break;
      const pending =
        ((mask & NEED_NEAREST) !== 0 && !(best.nearestDist < bound)) ||
        ((mask & NEED_LEFT) !== 0 && !(best.leftDist < bound)) ||
        ((mask & NEED_RIGHT) !== 0 && !(best.rightDist < bound)) ||
        ((mask & NEED_ABOVE) !== 0 && !(best.aboveDist < bound)) ||
        ((mask & NEED_BELOW) !== 0 && !(best.belowDist < bound));
      if (!pending) break;
    }

    // Containers of q must overlap q's rectangle; look them up from the cells
    // q spans instead of scanning the whole bucket.
    stamp++;
    let c0x = Math.min(grid.cols - 1, Math.max(0, Math.floor((q.box.x - grid.originX) / grid.cellSize)));
    let c1x = Math.min(grid.cols - 1, Math.max(0, Math.floor((q.box.x + q.box.width - grid.originX) / grid.cellSize)));
    let c0y = Math.min(grid.rows - 1, Math.max(0, Math.floor((q.box.y - grid.originY) / grid.cellSize)));
    let c1y = Math.min(grid.rows - 1, Math.max(0, Math.floor((q.box.y + q.box.height - grid.originY) / grid.cellSize)));
    if (c0x > c1x) { const swap = c0x; c0x = c1x; c1x = swap; }
    if (c0y > c1y) { const swap = c0y; c0y = c1y; c1y = swap; }
    for (let cy = c0y; cy <= c1y; cy++) {
      for (let cx = c0x; cx <= c1x; cx++) {
        const cell = grid.cells.get(cy * grid.cols + cx);
        if (!cell) continue;
        for (const j of cell) {
          if (j === i || seen[j] === stamp) continue;
          seen[j] = stamp;
          checks++;
          considerCandidate(q.box, qCenter, qArea, i, best, objects[j]!.box, centers[j]!, areas[j]!, j);
        }
      }
    }

    applyBest(q, best, objects);
  }
  return checks;
}

/** Stateful spatial object graph for multi-turn object references and local edits. */
export class SpatialObjectGraph {
  private readonly objects = new Map<string, MutableSpatialObject>();
  /**
   * Window handles whose relation cache is stale (0 is the bucket for objects
   * without an hwnd). A single-window update only adds its own handle, so
   * reading afterwards recomputes just that window's relations.
   */
  readonly dirtyHwnds = new Set<number>();
  /** Pair checks performed by the most recent lazy relation recompute (perf diagnostic for #147). */
  lastRelationPairChecks = 0;
  /** Highest scheduling timestamp seen by the graph; used when `get()` prunes expired
   * nodes without an explicit clock argument (avoids mixing synthetic/test clocks with Date.now). */
  private lastObservedNowTs = 0;

  constructor(private readonly staleAfterMs = 10_000) {}

  private observeClock(nowTs: number): void {
    if (Number.isFinite(nowTs) && nowTs > this.lastObservedNowTs) this.lastObservedNowTs = nowTs;
  }

  updateFromCandidates(candidates: readonly SceneCandidate[], nowTs = Date.now(), hwnd?: number): void {
    this.observeClock(nowTs);
    // Ghost-node isolation by hwnd (issue #103/#116): when a fresh scene snapshot is
    // attributed to a window, nodes previously seen for that same window but absent
    // from the snapshot are evicted immediately, without touching other windows.
    if (hwnd !== undefined) {
      const incoming = new Set(candidates.map((candidate) => candidate.id));
      for (const [id, object] of this.objects) {
        if (object.source !== 'overlay' && object.hwnd === hwnd && !incoming.has(id)) {
          this.objects.delete(id);
          this.dirtyHwnds.add(hwnd);
        }
      }
    }
    for (const candidate of candidates) {
      const source = candidate.kind.startsWith('uia.') ? 'uia' : candidate.kind.startsWith('ocr.') ? 'ocr' : 'detected_element';
      this.upsert({
        objectId: candidate.id,
        source,
        kind: candidate.kind,
        label: candidate.label,
        box: candidate.box,
        ...(candidate.text !== undefined ? { text: candidate.text } : {}),
        ...(hwnd !== undefined ? { hwnd } : {}),
        firstSeenTs: nowTs,
        lastSeenTs: nowTs,
        relations: {},
      }, nowTs);
    }
  }

  updateFromPaint(op: PaintOp, nowTs = Date.now(), materialized?: PaintUpsertOp): void {
    this.observeClock(nowTs);
    if (op.op === 'clear_all') {
      const removed: string[] = [];
      for (const [id, object] of this.objects) {
        if (object.source === 'overlay') removed.push(id);
      }
      for (const id of removed) {
        const object = this.objects.get(id);
        if (object) this.dirtyHwnds.add(bucketKey(object.hwnd));
        this.objects.delete(id);
      }
      return;
    }
    if (op.op === 'remove') {
      this.removeObject('overlay:' + op.id);
      return;
    }
    if (op.op === 'cancelled') {
      this.removeObject('overlay:' + op.streamId);
      return;
    }
    const layer = op.op === 'upsert' ? op : materialized;
    if (!layer) return;
    this.upsert({
      objectId: 'overlay:' + layer.id,
      source: 'overlay',
      kind: 'overlay.' + layer.kind,
      label: layer.content,
      box: layer.rect,
      text: layer.content,
      ...(layer.anchor ? { hwnd: layer.anchor.hwnd } : {}),
      firstSeenTs: nowTs,
      lastSeenTs: nowTs,
      relations: {},
    }, nowTs);
  }

  private removeObject(objectId: string): boolean {
    const object = this.objects.get(objectId);
    if (!object) return false;
    this.objects.delete(objectId);
    this.dirtyHwnds.add(bucketKey(object.hwnd));
    return true;
  }

  /** Drop a spatial object by overlay surface id — invoked when the overlay
   * manager evicts a TTL-expired card so ghost nodes stop polluting relations
   * and inflating the relation matrix (issue #85). */
  evictOverlaySurface(surfaceId: string): void {
    this.removeObject('overlay:' + surfaceId);
  }

  /** Evict every node belonging to a closed window handle (ghost-node isolation). */
  evictHwnd(hwnd: number): void {
    let removed = false;
    for (const [id, object] of this.objects) {
      if (object.hwnd === hwnd) {
        this.objects.delete(id);
        removed = true;
      }
    }
    if (removed) this.dirtyHwnds.add(hwnd);
  }

  private pruneExpired(nowTs: TimestampMs): boolean {
    let pruned = false;
    for (const [id, object] of this.objects) {
      if (object.source !== 'overlay' && nowTs - object.lastSeenTs > this.staleAfterMs) {
        this.dirtyHwnds.add(bucketKey(object.hwnd));
        this.objects.delete(id);
        pruned = true;
      }
    }
    return pruned;
  }

  private recomputeIfDirty(): void {
    if (this.dirtyHwnds.size === 0) return;
    const dirty = new Set(this.dirtyHwnds);
    this.dirtyHwnds.clear();
    const buckets = new Map<number, MutableSpatialObject[]>();
    for (const object of this.objects.values()) {
      const hwnd = bucketKey(object.hwnd);
      if (!dirty.has(hwnd)) continue;
      let bucket = buckets.get(hwnd);
      if (!bucket) {
        bucket = [];
        buckets.set(hwnd, bucket);
      }
      bucket.push(object);
    }
    let checks = 0;
    for (const bucket of buckets.values()) {
      checks += bucket.length > DENSE_BUCKET_THRESHOLD
        ? computeBucketRelationsGrid(bucket)
        : computeBucketRelationsBrute(bucket);
    }
    this.lastRelationPairChecks = checks;
  }

  listActive(nowTs = Date.now()): readonly SpatialObject[] {
    this.observeClock(nowTs);
    this.pruneExpired(nowTs);
    this.recomputeIfDirty();
    return [...this.objects.values()].map((object) => ({ ...object }));
  }

  get(objectId: string, nowTs?: number): SpatialObject | undefined {
    const effectiveNow = nowTs ?? (this.lastObservedNowTs > 0 ? this.lastObservedNowTs : Date.now());
    this.observeClock(effectiveNow);
    // `get()` now honors TTL expiry too (issue #103/#116): a stale object used to
    // remain retrievable forever if nothing called listActive().
    this.pruneExpired(effectiveNow);
    this.recomputeIfDirty();
    const object = this.objects.get(objectId);
    return object ? { ...object } : undefined;
  }

  /**
   * Explicit opt-in cross-window query (#147 proposal 24). Default relations
   * never cross an hwnd boundary; this recomputes the same relation kinds for
   * each object against objects in *other* window buckets only (when no other
   * bucket exists it returns an empty list). The cached per-window relations
   * are not modified.
   */
  queryCrossWindowRelations(nowTs?: number): readonly CrossWindowSpatialRelation[] {
    const effectiveNow = nowTs ?? (this.lastObservedNowTs > 0 ? this.lastObservedNowTs : Date.now());
    this.observeClock(effectiveNow);
    this.pruneExpired(effectiveNow);
    this.recomputeIfDirty();
    const objects = [...this.objects.values()];
    const n = objects.length;
    const centers = new Array<Center>(n);
    const areas = new Array<number>(n);
    const buckets = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      const object = objects[i]!;
      centers[i] = center(object.box);
      areas[i] = area(object.box);
      buckets[i] = bucketKey(object.hwnd);
    }
    const out: CrossWindowSpatialRelation[] = [];
    for (let i = 0; i < n; i++) {
      const q = objects[i]!;
      const best = emptyBest();
      let hasOtherWindow = false;
      for (let j = 0; j < n; j++) {
        if (buckets[j] === buckets[i]) continue;
        hasOtherWindow = true;
        const other = objects[j]!;
        considerCandidate(q.box, centers[i]!, areas[i]!, i, best, other.box, centers[j]!, areas[j]!, j);
      }
      if (!hasOtherWindow) continue;
      const entries: Array<[SpatialRelationKind, number, number]> = [
        ['insideOf', best.insideOf, NaN],
        ['nearest', best.nearest, best.nearestDist],
        ['leftOf', best.leftOf, best.leftDist],
        ['rightOf', best.rightOf, best.rightDist],
        ['above', best.above, best.aboveDist],
        ['below', best.below, best.belowDist],
      ];
      for (const [relation, index, distance] of entries) {
        if (index < 0) continue;
        const other = objects[index]!;
        out.push({
          objectId: q.objectId,
          hwnd: q.hwnd,
          otherObjectId: other.objectId,
          otherHwnd: other.hwnd,
          relation,
          ...(relation !== 'insideOf' ? { distance } : {}),
        });
      }
    }
    return out;
  }

  clear(): void {
    this.objects.clear();
    this.dirtyHwnds.clear();
    this.lastRelationPairChecks = 0;
  }

  private upsert(next: MutableSpatialObject, nowTs: TimestampMs): void {
    const existing = this.objects.get(next.objectId);
    const hwnd = next.hwnd !== undefined ? next.hwnd : existing?.hwnd;
    this.objects.set(next.objectId, {
      ...next,
      ...(hwnd !== undefined ? { hwnd } : {}),
      firstSeenTs: existing?.firstSeenTs ?? nowTs,
      lastSeenTs: nowTs,
    });
    if (existing) this.dirtyHwnds.add(bucketKey(existing.hwnd));
    this.dirtyHwnds.add(bucketKey(hwnd));
  }
}
