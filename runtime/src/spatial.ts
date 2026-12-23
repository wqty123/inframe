import type { PaintOp, PaintUpsertOp, Rect, SceneCandidate, TimestampMs } from './types.js';

export interface SpatialObjectRelations {
  readonly insideOf?: string;
  readonly nearest?: string;
  readonly leftOf?: string;
  readonly rightOf?: string;
  readonly above?: string;
  readonly below?: string;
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

function center(rect: Rect): { x: number; y: number } {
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

/** Stateful spatial object graph for multi-turn object references and local edits. */
export class SpatialObjectGraph {
  private readonly objects = new Map<string, MutableSpatialObject>();
  /** Streaming paint deltas arrive per-token; recomputing the O(N^2) relation
   * matrix on each one stalls the event loop (issue #85). Mutations only mark
   * the graph dirty — the matrix rebuilds lazily once per read. */
  private relationsDirty = false;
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
          this.relationsDirty = true;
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
    this.relationsDirty = true;
  }

  updateFromPaint(op: PaintOp, nowTs = Date.now(), materialized?: PaintUpsertOp): void {
    this.observeClock(nowTs);
    if (op.op === 'clear_all') {
      for (const [id, object] of this.objects) {
        if (object.source === 'overlay') this.objects.delete(id);
      }
      this.relationsDirty = true;
      return;
    }
    if (op.op === 'remove') {
      this.objects.delete(`overlay:${op.id}`);
      this.relationsDirty = true;
      return;
    }
    if (op.op === 'cancelled') {
      this.objects.delete(`overlay:${op.streamId}`);
      this.relationsDirty = true;
      return;
    }
    const layer = op.op === 'upsert' ? op : materialized;
    if (!layer) return;
    this.upsert({
      objectId: `overlay:${layer.id}`,
      source: 'overlay',
      kind: `overlay.${layer.kind}`,
      label: layer.content,
      box: layer.rect,
      text: layer.content,
      ...(layer.anchor ? { hwnd: layer.anchor.hwnd } : {}),
      firstSeenTs: nowTs,
      lastSeenTs: nowTs,
      relations: {},
    }, nowTs);
    this.relationsDirty = true;
  }

  /** Drop a spatial object by overlay surface id — invoked when the overlay
   * manager evicts a TTL-expired card so ghost nodes stop polluting relations
   * and inflating the O(N^2) matrix (issue #85). */
  evictOverlaySurface(surfaceId: string): void {
    if (this.objects.delete(`overlay:${surfaceId}`)) {
      this.relationsDirty = true;
    }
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
    if (removed) this.relationsDirty = true;
  }

  private pruneExpired(nowTs: TimestampMs): boolean {
    let pruned = false;
    for (const [id, object] of this.objects) {
      if (object.source !== 'overlay' && nowTs - object.lastSeenTs > this.staleAfterMs) {
        this.objects.delete(id);
        pruned = true;
      }
    }
    if (pruned) this.relationsDirty = true;
    return pruned;
  }

  private recomputeIfDirty(): void {
    if (!this.relationsDirty) return;
    this.relationsDirty = false;
    this.recomputeRelations();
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

  clear(): void {
    this.objects.clear();
    this.relationsDirty = false;
  }

  private upsert(next: MutableSpatialObject, nowTs: TimestampMs): void {
    const existing = this.objects.get(next.objectId);
    this.objects.set(next.objectId, {
      ...next,
      ...(existing?.hwnd !== undefined && next.hwnd === undefined ? { hwnd: existing.hwnd } : {}),
      firstSeenTs: existing?.firstSeenTs ?? nowTs,
      lastSeenTs: nowTs,
    });
  }

  private recomputeRelations(): void {
    const objects = [...this.objects.values()];
    for (const object of objects) {
      const objectCenter = center(object.box);
      let insideOf: MutableSpatialObject | undefined;
      let nearest: MutableSpatialObject | undefined;
      let nearestDist = Infinity;
      let leftOf: MutableSpatialObject | undefined;
      let rightOf: MutableSpatialObject | undefined;
      let above: MutableSpatialObject | undefined;
      let below: MutableSpatialObject | undefined;
      let leftDist = Infinity;
      let rightDist = Infinity;
      let aboveDist = Infinity;
      let belowDist = Infinity;

      for (const other of objects) {
        if (other.objectId === object.objectId) continue;
        if (containsRect(other.box, object.box) && area(other.box) > area(object.box)) {
          if (!insideOf || area(other.box) < area(insideOf.box)) insideOf = other;
        }
        const otherCenter = center(other.box);
        const dx = otherCenter.x - objectCenter.x;
        const dy = otherCenter.y - objectCenter.y;
        const dist = Math.hypot(dx, dy);
        if (dist > 0 && dist < nearestDist) {
          nearestDist = dist;
          nearest = other;
        }
        if (Math.abs(dx) >= Math.abs(dy) && dist > 0) {
          if (dx < 0 && dist < leftDist) { leftDist = dist; leftOf = other; }
          if (dx > 0 && dist < rightDist) { rightDist = dist; rightOf = other; }
        } else if (dist > 0) {
          if (dy < 0 && dist < aboveDist) { aboveDist = dist; above = other; }
          if (dy > 0 && dist < belowDist) { belowDist = dist; below = other; }
        }
      }
      object.relations = {
        ...(insideOf ? { insideOf: insideOf.objectId } : {}),
        ...(nearest ? { nearest: nearest.objectId } : {}),
        ...(leftOf ? { leftOf: leftOf.objectId } : {}),
        ...(rightOf ? { rightOf: rightOf.objectId } : {}),
        ...(above ? { above: above.objectId } : {}),
        ...(below ? { below: below.objectId } : {}),
      };
    }
  }
}
