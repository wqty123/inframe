import RBush from 'rbush';
import type { BBox } from 'rbush';
import type { PaintOp, PaintUpsertOp, Point, Rect, SceneCandidate, TimestampMs } from './types.js';
export type {
  LivingNode,
  LivingNodeTier,
  LivingNodeWire,
  NormRect,
  OpacityReason,
  PinnedSpan,
  Substrate,
  Writability,
} from './living-node.js';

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

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Fail-closed rectangle gate: finite coordinates, positive area, and finite edges (no overflow). */
function isBoundedPositiveAreaRect(rect: unknown): rect is Rect {
  if (rect === null || typeof rect !== 'object' || Array.isArray(rect)) return false;
  const box = rect as Partial<Rect>;
  if (!finiteNumber(box.x) || !finiteNumber(box.y) || !finiteNumber(box.width) || !finiteNumber(box.height)) {
    return false;
  }
  if (box.width <= 0 || box.height <= 0) return false;
  if (!Number.isFinite(box.x + box.width) || !Number.isFinite(box.y + box.height)) return false;
  const boxArea = box.width * box.height;
  return Number.isFinite(boxArea) && boxArea > 0;
}

function hasBoundedSceneCandidateBox(candidate: unknown): candidate is SceneCandidate {
  return candidate !== null && typeof candidate === 'object'
    && isBoundedPositiveAreaRect((candidate as { box?: unknown }).box);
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

/** Nodes per hwnd above which the rbush R-tree replaces the O(N^2) pair scan. */
const DENSE_BUCKET_THRESHOLD = 100;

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

/** Item stored in a per-hwnd rbush index; `index` addresses the bucket's insertion-ordered object array. */
interface IndexedSpatialObject {
  readonly index: number;
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

/** Normalize a Rect into rbush's min/max envelope (inclusive, tolerant of negative sizes). */
function rectBBox(rect: Rect): BBox {
  const x2 = rect.x + rect.width;
  const y2 = rect.y + rect.height;
  return {
    minX: Math.min(rect.x, x2),
    minY: Math.min(rect.y, y2),
    maxX: Math.max(rect.x, x2),
    maxY: Math.max(rect.y, y2),
  };
}

function buildIndexedSpatialObjects(objects: readonly MutableSpatialObject[]): IndexedSpatialObject[] {
  const items = new Array<IndexedSpatialObject>(objects.length);
  for (let i = 0; i < objects.length; i++) {
    const box = rectBBox(objects[i]!.box);
    items[i] = { index: i, ...box };
  }
  return items;
}

/** Per-hwnd bucket: object membership plus one rbush R-tree scoped to exactly this window. */
interface HwndBucket {
  /** Object ids in this bucket (kept in sync with materialized bucket membership for O(bucket size) close cleanup). */
  readonly ids: Set<string>;
  /** Objects mirrored by the R-tree indices, in global insertion-ordinal order; re-gathered from `ids` on recompute. */
  ordered: MutableSpatialObject[];
  /** Lazily rebuilt rbush index for this hwnd only; null until the bucket's relations are recomputed. */
  tree: RBush<IndexedSpatialObject> | null;
}

/** Diagnostic snapshot of one per-hwnd spatial bucket (no object payloads). */
export interface SpatialIndexStats {
  readonly hwnd: number;
  readonly objects: number;
  readonly indexed: boolean;
}

/**
 * Cheap O(N log N) precheck: which directional cones can possibly contain a
 * candidate for each node? Without it, a node on the edge of a window would
 * scan the whole bucket just to conclude that, say, no node is left of it.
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

/**
 * Dense-bucket relations backed by the bucket's rbush R-tree.
 *
 * For each object we first search the box-intersection query (all containers
 * and overlapping neighbours), then grow a square search window by doubling
 * its radius until every needed directional best distance is <= the searched
 * radius. Any node left outside that square is strictly farther than the
 * radius (|dx| > r or |dy| > r), so it can neither win nor tie a best
 * candidate. The `computeNeedMask` precheck skips cones that cannot contain
 * a candidate at all (e.g. leftOf/rightOf in a single column). Exact ties are
 * still resolved by `considerCandidate` using the insertion-order index, so
 * the result matches the brute-force oracle exactly.
 */
function computeBucketRelationsRbush(
  objects: readonly MutableSpatialObject[],
  tree: RBush<IndexedSpatialObject>,
  centers: readonly Center[],
  areas: readonly number[],
): number {
  const n = objects.length;
  const need = computeNeedMask(centers);
  const seen = new Int32Array(n);
  let stamp = 0;
  let checks = 0;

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
  const spanArea = Math.max(1, maxX - minX) * Math.max(1, maxY - minY);
  const startRadius = Math.max(1, Math.sqrt(spanArea / n));
  const maxRadius = Math.max(1, Math.max(maxX - minX, maxY - minY));

  for (let i = 0; i < n; i++) {
    const q = objects[i]!;
    const qCenter = centers[i]!;
    const qArea = areas[i]!;
    const best = emptyBest();
    stamp++;

    const consider = (j: number): void => {
      if (j === i || seen[j] === stamp) return;
      seen[j] = stamp;
      checks++;
      considerCandidate(q.box, qCenter, qArea, i, best, objects[j]!.box, centers[j]!, areas[j]!, j);
    };

    // Any container of q must intersect q's box; this also seeds nearby distance candidates.
    for (const hit of tree.search(rectBBox(q.box))) consider(hit.index);

    const mask = need[i]!;
    let radius = startRadius;
    while (true) {
      const resolved =
        best.nearestDist <= radius &&
        ((mask & NEED_LEFT) === 0 || best.leftDist <= radius) &&
        ((mask & NEED_RIGHT) === 0 || best.rightDist <= radius) &&
        ((mask & NEED_ABOVE) === 0 || best.aboveDist <= radius) &&
        ((mask & NEED_BELOW) === 0 || best.belowDist <= radius);
      if (resolved || radius >= maxRadius) break;
      radius = Math.min(maxRadius, radius * 2);
      for (const hit of tree.search({
        minX: qCenter.x - radius,
        minY: qCenter.y - radius,
        maxX: qCenter.x + radius,
        maxY: qCenter.y + radius,
      })) consider(hit.index);
    }

    applyBest(q, best, objects);
  }
  return checks;
}

/** Stateful spatial object graph for multi-turn object references and local edits. */
export class SpatialObjectGraph {
  private readonly objects = new Map<string, MutableSpatialObject>();
  /** Per-hwnd spatial subgraphs: each owns its membership set and rbush R-tree. */
  private readonly hwndBuckets = new Map<number, HwndBucket>();
  /**
   * Global insertion ordinal per live object. It mirrors the insertion order
   * of `objects` (the order the old all-objects tie-break scan observed): an
   * in-place update and an hwnd migration keep the ordinal, while a delete
   * followed by a re-insert gets a fresh one. Ordinals stay out of the object
   * payload so listActive()/get() snapshots keep the public SpatialObject shape.
   */
  private readonly insertionOrdinals = new Map<string, number>();
  private nextInsertionOrdinal = 0;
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

  private readonly staleAfterMs: number;

  constructor(staleAfterMs = 10_000) {
    this.staleAfterMs = finiteNumber(staleAfterMs) && staleAfterMs >= 0 ? staleAfterMs : 10_000;
  }

  /** Finite non-negative call timestamp, falling back to the last observed clock/default now. */
  private safeNowTs(nowTs: number): number {
    if (finiteNumber(nowTs) && nowTs >= 0) return nowTs;
    return this.lastObservedNowTs > 0 ? this.lastObservedNowTs : Date.now();
  }

  private observeClock(nowTs: number): void {
    if (Number.isFinite(nowTs) && nowTs > this.lastObservedNowTs) this.lastObservedNowTs = nowTs;
  }

  updateFromCandidates(candidates: readonly SceneCandidate[], nowTs = Date.now(), hwnd?: number): void {
    const effectiveNow = this.safeNowTs(nowTs);
    this.observeClock(effectiveNow);
    // Ghost-node isolation by hwnd (issue #103/#116): when a fresh scene snapshot is
    // attributed to a window, nodes previously seen for that same window but absent
    // from the snapshot are evicted immediately, without touching other windows.
    if (hwnd !== undefined) {
      const incoming = new Set<string>();
      for (const candidate of candidates) {
        if (hasBoundedSceneCandidateBox(candidate)) incoming.add(candidate.id);
      }
      const bucket = this.hwndBuckets.get(bucketKey(hwnd));
      if (bucket) {
        for (const id of [...bucket.ids]) {
          const object = this.objects.get(id);
          if (object && object.source !== 'overlay' && object.hwnd === hwnd && !incoming.has(id)) {
            this.objects.delete(id);
            bucket.ids.delete(id);
            this.insertionOrdinals.delete(id);
            this.dirtyHwnds.add(hwnd);
          }
        }
      }
    }
    for (const candidate of candidates) {
      if (!hasBoundedSceneCandidateBox(candidate)) continue;
      const source = candidate.kind.startsWith('uia.') ? 'uia' : candidate.kind.startsWith('ocr.') ? 'ocr' : 'detected_element';
      this.upsert({
        objectId: candidate.id,
        source,
        kind: candidate.kind,
        label: candidate.label,
        box: candidate.box,
        ...(candidate.text !== undefined ? { text: candidate.text } : {}),
        ...(hwnd !== undefined ? { hwnd } : {}),
        firstSeenTs: effectiveNow,
        lastSeenTs: effectiveNow,
        relations: {},
      }, effectiveNow);
    }
  }

  updateFromPaint(op: PaintOp, nowTs = Date.now(), materialized?: PaintUpsertOp): void {
    const effectiveNow = this.safeNowTs(nowTs);
    this.observeClock(effectiveNow);
    if (op.op === 'clear_all') {
      const removed: string[] = [];
      for (const [id, object] of this.objects) {
        if (object.source === 'overlay') removed.push(id);
      }
      for (const id of removed) {
        const object = this.objects.get(id);
        if (object) this.detachFromBucket(object);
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
    if (!layer || !isBoundedPositiveAreaRect(layer.rect)) return;
    this.upsert({
      objectId: 'overlay:' + layer.id,
      source: 'overlay',
      kind: 'overlay.' + layer.kind,
      label: layer.content,
      box: layer.rect,
      text: layer.content,
      ...(layer.anchor ? { hwnd: layer.anchor.hwnd } : {}),
      firstSeenTs: effectiveNow,
      lastSeenTs: effectiveNow,
      relations: {},
    }, effectiveNow);
  }

  /** Remove an object from its hwnd bucket membership and mark that bucket stale. */
  private detachFromBucket(object: MutableSpatialObject): void {
    const key = bucketKey(object.hwnd);
    const bucket = this.hwndBuckets.get(key);
    if (bucket) bucket.ids.delete(object.objectId);
    this.insertionOrdinals.delete(object.objectId);
    this.dirtyHwnds.add(key);
  }

  private removeObject(objectId: string): boolean {
    const object = this.objects.get(objectId);
    if (!object) return false;
    this.detachFromBucket(object);
    this.objects.delete(objectId);
    return true;
  }

  /** Drop a spatial object by overlay surface id — invoked when the overlay
   * manager evicts a TTL-expired card so ghost nodes stop polluting relations
   * and inflating the relation matrix (issue #85). */
  evictOverlaySurface(surfaceId: string): void {
    this.removeObject('overlay:' + surfaceId);
  }

  /**
   * Evict every node belonging to a closed window handle (ghost-node isolation).
   * Only the closed window's bucket is touched: its membership set and rbush
   * R-tree are dropped in one step, so cleanup is O(bucket size) rather than
   * scanning (or rebuilding relations for) every other window.
   */
  evictHwnd(hwnd: number): void {
    const key = bucketKey(hwnd);
    const bucket = this.hwndBuckets.get(key);
    if (!bucket) return;
    let removed = false;
    for (const id of [...bucket.ids]) {
      const object = this.objects.get(id);
      if (!object) {
        // Defensive cleanup: never leave an id with no matching live object behind.
        bucket.ids.delete(id);
        removed = true;
        continue;
      }
      if (object.hwnd !== hwnd) continue;
      this.objects.delete(id);
      this.insertionOrdinals.delete(id);
      bucket.ids.delete(id);
      removed = true;
    }
    if (!removed) return;
    if (bucket.ids.size === 0) {
      this.hwndBuckets.delete(key);
      this.dirtyHwnds.delete(key);
    } else {
      this.dirtyHwnds.add(key);
    }
  }

  private pruneExpired(nowTs: TimestampMs): boolean {
    let pruned = false;
    for (const [id, object] of this.objects) {
      if (object.source !== 'overlay' && nowTs - object.lastSeenTs > this.staleAfterMs) {
        this.detachFromBucket(object);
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
    let checks = 0;
    for (const hwnd of dirty) {
      const bucket = this.hwndBuckets.get(hwnd);
      if (!bucket || bucket.ids.size === 0) {
        this.hwndBuckets.delete(hwnd);
        continue;
      }
      // Gather only this dirty window's bucket membership (never all objects),
      // then restore the global insertion order the old full Map scan used for
      // tie-breaking. An hwnd migration keeps the object's ordinal, so its
      // position among the destination bucket's candidates stays unchanged.
      const bucketObjects: MutableSpatialObject[] = [];
      for (const id of [...bucket.ids]) {
        const object = this.objects.get(id);
        if (!object || bucketKey(object.hwnd) !== hwnd || !this.insertionOrdinals.has(id)) {
          bucket.ids.delete(id);
          continue;
        }
        bucketObjects.push(object);
      }
      if (bucketObjects.length === 0) {
        this.hwndBuckets.delete(hwnd);
        continue;
      }
      bucketObjects.sort((a, b) =>
        this.insertionOrdinals.get(a.objectId)! - this.insertionOrdinals.get(b.objectId)!);
      const centers = new Array<Center>(bucketObjects.length);
      const areas = new Array<number>(bucketObjects.length);
      for (let i = 0; i < bucketObjects.length; i++) {
        const object = bucketObjects[i]!;
        centers[i] = center(object.box);
        areas[i] = area(object.box);
      }
      const tree = new RBush<IndexedSpatialObject>();
      tree.load(buildIndexedSpatialObjects(bucketObjects));
      bucket.ordered = bucketObjects;
      bucket.tree = tree;
      checks += bucketObjects.length > DENSE_BUCKET_THRESHOLD
        ? computeBucketRelationsRbush(bucketObjects, tree, centers, areas)
        : computeBucketRelationsBrute(bucketObjects);
    }
    this.lastRelationPairChecks = checks;
  }

  listActive(nowTs = Date.now()): readonly SpatialObject[] {
    const effectiveNow = this.safeNowTs(nowTs);
    this.observeClock(effectiveNow);
    this.pruneExpired(effectiveNow);
    this.recomputeIfDirty();
    return [...this.objects.values()].map((object) => ({ ...object }));
  }

  get(objectId: string, nowTs?: number): SpatialObject | undefined {
    const effectiveNow = this.safeNowTs(nowTs ?? (this.lastObservedNowTs > 0 ? this.lastObservedNowTs : Date.now()));
    this.observeClock(effectiveNow);
    // `get()` now honors TTL expiry too (issue #103/#116): a stale object used to
    // remain retrievable forever if nothing called listActive().
    this.pruneExpired(effectiveNow);
    this.recomputeIfDirty();
    const object = this.objects.get(objectId);
    return object ? { ...object } : undefined;
  }

  /**
   * Region query (#147 proposal 24). Returns active objects whose boxes
   * intersect `region`. When `hwnd` is supplied only that window's isolated
   * bucket and rbush R-tree are searched; omit it to query every window bucket.
   * Results are deterministic: smallest area first (the most specific object),
   * then insertion order, then objectId.
   */
  queryRegion(region: Rect, hwnd?: number, nowTs?: number): readonly SpatialObject[] {
    if (!isBoundedPositiveAreaRect(region)) return [];
    const effectiveNow = this.safeNowTs(nowTs ?? (this.lastObservedNowTs > 0 ? this.lastObservedNowTs : Date.now()));
    this.observeClock(effectiveNow);
    this.pruneExpired(effectiveNow);
    this.recomputeIfDirty();
    return this.queryIndexed(rectBBox(region), hwnd);
  }

  /**
   * Point hit test against the per-hwnd rbush index (edges inclusive). Pass
   * `hwnd` for window-isolated hit testing; omit it to hit-test every bucket.
   */
  hitTest(point: Point, hwnd?: number, nowTs?: number): readonly SpatialObject[] {
    if (point === null || typeof point !== 'object' || !finiteNumber(point.x) || !finiteNumber(point.y)) return [];
    const effectiveNow = this.safeNowTs(nowTs ?? (this.lastObservedNowTs > 0 ? this.lastObservedNowTs : Date.now()));
    this.observeClock(effectiveNow);
    this.pruneExpired(effectiveNow);
    this.recomputeIfDirty();
    return this.queryIndexed({ minX: point.x, minY: point.y, maxX: point.x, maxY: point.y }, hwnd);
  }

  private queryIndexed(bbox: BBox, hwnd: number | undefined): SpatialObject[] {
    const keys = hwnd !== undefined ? [bucketKey(hwnd)] : [...this.hwndBuckets.keys()];
    const hits: Array<{ readonly object: MutableSpatialObject; readonly index: number; readonly area: number }> = [];
    for (const key of keys) {
      const bucket = this.hwndBuckets.get(key);
      if (!bucket || !bucket.tree) continue;
      for (const item of bucket.tree.search(bbox)) {
        const object = bucket.ordered[item.index];
        if (object) hits.push({ object, index: item.index, area: area(object.box) });
      }
    }
    hits.sort((a, b) => (a.area - b.area) ||
      (a.index - b.index) ||
      (a.object.objectId < b.object.objectId ? -1 : a.object.objectId > b.object.objectId ? 1 : 0));
    return hits.map((hit) => ({ ...hit.object }));
  }

  /** Diagnostic snapshot of every per-hwnd bucket and whether its rbush index is built. */
  hwndIndexStats(): readonly SpatialIndexStats[] {
    this.recomputeIfDirty();
    const stats: SpatialIndexStats[] = [];
    for (const [hwnd, bucket] of this.hwndBuckets) {
      stats.push({ hwnd, objects: bucket.ids.size, indexed: bucket.tree !== null });
    }
    return stats;
  }

  /**
   * Explicit opt-in cross-window query (#147 proposal 24). Default relations
   * never cross an hwnd boundary; this recomputes the same relation kinds for
   * each object against objects in *other* window buckets only (when no other
   * bucket exists it returns an empty list). The cached per-window relations
   * are not modified.
   */
  queryCrossWindowRelations(nowTs?: number): readonly CrossWindowSpatialRelation[] {
    const effectiveNow = this.safeNowTs(nowTs ?? (this.lastObservedNowTs > 0 ? this.lastObservedNowTs : Date.now()));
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
    this.hwndBuckets.clear();
    this.dirtyHwnds.clear();
    this.insertionOrdinals.clear();
    this.nextInsertionOrdinal = 0;
    this.lastRelationPairChecks = 0;
  }

  private upsert(next: MutableSpatialObject, nowTs: TimestampMs): void {
    const existing = this.objects.get(next.objectId);
    const hwnd = next.hwnd !== undefined ? next.hwnd : existing?.hwnd;
    const nextKey = bucketKey(hwnd);
    this.objects.set(next.objectId, {
      ...next,
      ...(hwnd !== undefined ? { hwnd } : {}),
      firstSeenTs: existing?.firstSeenTs ?? nowTs,
      lastSeenTs: nowTs,
    });
    if (existing) {
      const oldKey = bucketKey(existing.hwnd);
      this.dirtyHwnds.add(oldKey);
      if (oldKey !== nextKey) this.hwndBuckets.get(oldKey)?.ids.delete(next.objectId);
    } else {
      // A brand-new Map entry is appended to the global insertion order; an
      // existing entry (even one that changed hwnd) keeps its original ordinal.
      this.insertionOrdinals.set(next.objectId, this.nextInsertionOrdinal++);
    }
    let bucket = this.hwndBuckets.get(nextKey);
    if (!bucket) {
      bucket = { ids: new Set<string>(), ordered: [], tree: null };
      this.hwndBuckets.set(nextKey, bucket);
    }
    bucket.ids.add(next.objectId);
    this.dirtyHwnds.add(nextKey);
  }
}
