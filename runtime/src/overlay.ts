import type { PaintAnchor, PaintOp, PaintUpsertOp, Rect, TimestampMs } from './types.js';

type UpsertPaintOp = PaintUpsertOp;

type StreamStatus = 'open' | 'ready';

/** Rich streaming fields shared by `delta`/`ready` (issues #93/#102/#105/#115/#116). */
type StreamExtras = {
  readonly quizDeck?: UpsertPaintOp['quizDeck'];
  readonly chart?: UpsertPaintOp['chart'];
  readonly table?: UpsertPaintOp['table'];
  readonly figure?: UpsertPaintOp['figure'];
  readonly liveSurface?: UpsertPaintOp['liveSurface'];
  readonly surfaceMode?: UpsertPaintOp['surfaceMode'];
  readonly opacity?: UpsertPaintOp['opacity'];
  readonly ttlMs?: number;
};

/** Bound the TTL-eviction backlog so a long-running layout cannot grow it without limit. */
const MAX_EVICTED_IDS = 1024;

/** Normalized `component_moved` geometry (issue #99): the native overlay applies the
 * physical drag delta to its patch first, then echoes the resolved screen `rect` plus
 * the shifted `anchor` (or null when the patch is unanchored). */
export interface ComponentMovedGeometry {
  readonly id?: string;
  readonly dx: number;
  readonly dy: number;
  readonly rect?: Rect;
  readonly anchor?: PaintAnchor;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asRect(value: unknown): Rect | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const x = finiteNumber(record.x);
  const y = finiteNumber(record.y);
  const width = finiteNumber(record.width);
  const height = finiteNumber(record.height);
  if (x === undefined || y === undefined || width === undefined || height === undefined) return undefined;
  return { x, y, width, height };
}

function asAnchor(value: unknown): PaintAnchor | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const hwnd = finiteNumber(record.hwnd);
  const rect = asRect(record.rect);
  if (hwnd === undefined || hwnd <= 0 || !rect) return undefined;
  const coordinateSpace = record.coordinateSpace;
  if (coordinateSpace !== undefined && coordinateSpace !== 'clientPixels' && coordinateSpace !== 'clientNormalized') {
    return undefined;
  }
  const scrollXRatio = finiteNumber(record.scrollXRatio);
  const scrollYRatio = finiteNumber(record.scrollYRatio);
  const hostKey = typeof record.hostKey === 'string' && record.hostKey.length > 0 ? record.hostKey : undefined;
  const documentHash = typeof record.documentHash === 'string' && record.documentHash.length > 0 ? record.documentHash : undefined;
  return {
    hwnd,
    rect,
    ...(coordinateSpace !== undefined ? { coordinateSpace } : {}),
    ...(scrollXRatio !== undefined ? { scrollXRatio } : {}),
    ...(scrollYRatio !== undefined ? { scrollYRatio } : {}),
    ...(hostKey !== undefined ? { hostKey } : {}),
    ...(documentHash !== undefined ? { documentHash } : {}),
  };
}

/** Parse and validate the `UiEvent.data` payload of a `component_moved` event.
 * Returns undefined for malformed/empty payloads so a bad wire message cannot
 * corrupt live overlay geometry. `anchor` may be absent/null for unanchored patches. */
export function parseComponentMovedData(data: unknown): ComponentMovedGeometry | undefined {
  let value = data;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return undefined;
    }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const dx = finiteNumber(record.dx) ?? 0;
  const dy = finiteNumber(record.dy) ?? 0;
  const rect = asRect(record.rect);
  const anchor = asAnchor(record.anchor);
  if (!rect && !anchor && dx === 0 && dy === 0) return undefined;
  const id = typeof record.id === 'string' && record.id.length > 0 ? record.id : undefined;
  return {
    ...(id !== undefined ? { id } : {}),
    dx,
    dy,
    ...(rect !== undefined ? { rect } : {}),
    ...(anchor !== undefined ? { anchor } : {}),
  };
}

/** Fallback shift when the daemon did not echo an anchor: shift anchor.rect in its
 * own coordinate space. Normalized anchors derive the host scale from the current
 * patch/anchor size ratio (issue #80) instead of adding pixels to a 0..1 fraction. */
function shiftAnchorByDelta(anchor: PaintAnchor, dx: number, dy: number, previousRect: Rect): PaintAnchor {
  const coordinateSpace = anchor.coordinateSpace ?? 'clientPixels';
  let x = anchor.rect.x;
  let y = anchor.rect.y;
  if (coordinateSpace === 'clientNormalized') {
    const hostWidth = anchor.rect.width > 0 ? previousRect.width / anchor.rect.width : 0;
    const hostHeight = anchor.rect.height > 0 ? previousRect.height / anchor.rect.height : 0;
    if (hostWidth > 0) x += dx / hostWidth;
    if (hostHeight > 0) y += dy / hostHeight;
  } else {
    x += dx;
    y += dy;
  }
  return { ...anchor, coordinateSpace, rect: { ...anchor.rect, x, y } };
}

/**
 * Tracks all active patches on the full-desktop click-through transparent overlay.
 * Streaming operations materialize as ordinary upsert layers on every begin/delta,
 * so the first model token can be rendered without waiting for a complete JSON payload.
 */
export class OverlaySurfaceManager {
  private readonly layers = new Map<string, UpsertPaintOp>();
  private readonly streams = new Map<string, StreamStatus>();
  /** TTL-expired surface ids since the last drain — consumers (spatial object
   * graph) sync deletions so ghost cards stop inflating the relation matrix. */
  private readonly evictedIds: string[] = [];
  private evictionListener: ((surfaceId: string) => void) | null = null;

  /** Immediate eviction notification — keeps the spatial object graph in sync
   * even when nothing drains the queue promptly. */
  onEvict(listener: (surfaceId: string) => void): void {
    this.evictionListener = listener;
  }

  apply(op: PaintOp, nowTs: TimestampMs = Date.now()): readonly UpsertPaintOp[] {
    this.applyFast(op, nowTs);
    return [...this.layers.values()].sort((a, b) => (a.zIndex ?? 0) - (b.zIndex ?? 0));
  }

  /**
   * Apply and expire without materializing/sorting the full layer list. The paint
   * hot path only needs side effects plus a single `get(targetId)` (issue #93/#105):
   * returning every active overlay on every token doubled the JSON payload.
   */
  applyFast(op: PaintOp, nowTs: TimestampMs = Date.now()): void {
    switch (op.op) {
      case 'clear_all':
        this.layers.clear();
        this.streams.clear();
        break;
      case 'remove':
        this.layers.delete(op.id);
        this.streams.delete(op.id);
        break;
      case 'upsert':
        this.layers.set(op.id, {
          ...op,
          createdAt: op.createdAt ?? nowTs,
        });
        break;
      case 'begin': {
        const { streamId, op: _op, ...fields } = op;
        this.streams.set(streamId, 'open');
        this.layers.set(streamId, {
          op: 'upsert',
          id: streamId,
          ...fields,
          createdAt: nowTs,
        });
        break;
      }
      case 'delta':
      case 'ready': {
        if (this.streams.get(op.streamId) === 'ready') break;
        const existing = this.layers.get(op.streamId);
        if (!existing) break;
        const extras = op as unknown as StreamExtras;
        const replacement = op.content ?? existing.content;
        const content = `${replacement}${op.contentDelta ?? ''}`;
        // Streaming rich payloads (issue #74): quiz/image/leaderTo ride along with
        // delta/ready, and diagram deltas accumulate exactly like the Rust compositor —
        // otherwise spatial commits and workspace remounts restore empty shells.
        const mergedDiagram = (() => {
          if (op.diagram === undefined) return existing.diagram;
          const base = existing.diagram ?? { format: op.diagram.format };
          let mergedContent = base.content;
          if (op.diagram.content !== undefined) {
            mergedContent = op.diagram.content;
          }
          if (op.diagram.contentDelta !== undefined) {
            mergedContent = `${mergedContent ?? ''}${op.diagram.contentDelta}`;
          }
          return {
            ...base,
            format: op.diagram.format ?? base.format,
            ...(mergedContent !== undefined ? { content: mergedContent } : {}),
          } as NonNullable<UpsertPaintOp['diagram']>;
        })();
        const next: UpsertPaintOp = {
          ...existing,
          content,
          ...(op.rect !== undefined ? { rect: op.rect } : {}),
          ...(op.kind !== undefined ? { kind: op.kind } : {}),
          ...(op.zIndex !== undefined ? { zIndex: op.zIndex } : {}),
          ...(op.anchor !== undefined ? { anchor: op.anchor } : {}),
          ...(op.style !== undefined ? { style: op.style } : {}),
          ...(op.semantics !== undefined ? { semantics: op.semantics } : {}),
          ...(op.image !== undefined ? { image: op.image } : {}),
          ...(op.leaderTo !== undefined ? { leaderTo: op.leaderTo } : {}),
          ...(op.quiz !== undefined ? { quiz: op.quiz } : {}),
          ...(mergedDiagram !== undefined ? { diagram: mergedDiagram } : {}),
          ...(extras.quizDeck !== undefined ? { quizDeck: extras.quizDeck } : {}),
          ...(extras.chart !== undefined ? { chart: extras.chart } : {}),
          ...(extras.table !== undefined ? { table: extras.table } : {}),
          ...(extras.figure !== undefined ? { figure: extras.figure } : {}),
          ...(extras.liveSurface !== undefined ? { liveSurface: extras.liveSurface } : {}),
          ...(extras.surfaceMode !== undefined ? { surfaceMode: extras.surfaceMode } : {}),
          ...(extras.opacity !== undefined ? { opacity: extras.opacity } : {}),
          ...(extras.ttlMs !== undefined ? { ttlMs: extras.ttlMs } : {}),
        };
        if (op.op === 'ready') {
          this.streams.set(op.streamId, 'ready');
          const finalized: UpsertPaintOp = {
            ...next,
            ...(extras.ttlMs !== undefined ? { ttlMs: extras.ttlMs } : {}),
            createdAt: extras.ttlMs !== undefined ? nowTs : (next.createdAt ?? nowTs),
          };
          this.layers.set(op.streamId, finalized);
        } else {
          this.layers.set(op.streamId, next);
        }
        break;
      }
      case 'cancelled':
        this.layers.delete(op.streamId);
        this.streams.delete(op.streamId);
        break;
    }
    this.evictExpired(nowTs);
  }

  get(id: string): UpsertPaintOp | undefined {
    return this.layers.get(id);
  }

  /**
   * Apply a user drag/drop to an existing patch (issue #99). `dx`/`dy` are physical
   * screen-pixel deltas; when the daemon echoes the resolved screen `rect` and the
   * shifted `anchor` they win over the delta fallback. Preferring the echoed anchor
   * preserves its scroll ratios and lets later scroll/window-move projections resolve
   * from the new position instead of snapping back. Runtime-only anchor identity
   * fields (`hostKey`/`documentHash`) survive the native anchor echo.
   */
  moveComponent(
    id: string,
    dx: number,
    dy: number,
    rect?: Rect,
    anchor?: PaintAnchor | null,
  ): UpsertPaintOp | undefined {
    const current = this.layers.get(id);
    if (!current) return undefined;
    const safeDx = Number.isFinite(dx) ? dx : 0;
    const safeDy = Number.isFinite(dy) ? dy : 0;
    const nextRect: Rect = rect
      ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
      : { x: current.rect.x + safeDx, y: current.rect.y + safeDy, width: current.rect.width, height: current.rect.height };
    let nextAnchor = current.anchor;
    if (anchor) {
      const coordinateSpace = anchor.coordinateSpace ?? current.anchor?.coordinateSpace ?? 'clientPixels';
      const scrollXRatio = anchor.scrollXRatio ?? current.anchor?.scrollXRatio;
      const scrollYRatio = anchor.scrollYRatio ?? current.anchor?.scrollYRatio;
      const hostKey = anchor.hostKey ?? current.anchor?.hostKey;
      const documentHash = anchor.documentHash ?? current.anchor?.documentHash;
      const mergedAnchor: PaintAnchor = {
        hwnd: anchor.hwnd,
        rect: anchor.rect,
        coordinateSpace,
        ...(scrollXRatio !== undefined ? { scrollXRatio } : {}),
        ...(scrollYRatio !== undefined ? { scrollYRatio } : {}),
        ...(hostKey !== undefined ? { hostKey } : {}),
        ...(documentHash !== undefined ? { documentHash } : {}),
      };
      // A native echo that did not actually shift the anchor (e.g. a clientNormalized
      // anchor when the host client size was momentarily unavailable) must not freeze
      // the old position: fall back to the delta shift in that case.
      const echoShifted = current.anchor === undefined
        || Math.abs(anchor.rect.x - current.anchor.rect.x) > 1e-6
        || Math.abs(anchor.rect.y - current.anchor.rect.y) > 1e-6;
      nextAnchor = !echoShifted && (safeDx !== 0 || safeDy !== 0)
        ? shiftAnchorByDelta(mergedAnchor, safeDx, safeDy, current.rect)
        : mergedAnchor;
    } else if (current.anchor) {
      nextAnchor = shiftAnchorByDelta(current.anchor, safeDx, safeDy, current.rect);
    }
    const next: UpsertPaintOp = {
      ...current,
      rect: nextRect,
      ...(nextAnchor !== undefined ? { anchor: nextAnchor } : {}),
    };
    this.layers.set(id, next);
    return next;
  }

  activeStreams(): readonly string[] {
    return [...this.streams.entries()]
      .filter(([, status]) => status === 'open')
      .map(([streamId]) => streamId);
  }

  /** Surface ids evicted since the previous drain (TTL expiry). */
  drainEvictions(): readonly string[] {
    return this.evictedIds.splice(0, this.evictedIds.length);
  }

  listActive(nowTs: TimestampMs = Date.now()): readonly UpsertPaintOp[] {
    this.evictExpired(nowTs);
    return [...this.layers.values()].sort((a, b) => (a.zIndex ?? 0) - (b.zIndex ?? 0));
  }

  private evictExpired(nowTs: TimestampMs): void {
    for (const [id, item] of this.layers.entries()) {
      if (item.ttlMs !== undefined && item.createdAt !== undefined && nowTs - item.createdAt >= item.ttlMs) {
        this.layers.delete(id);
        // Recycle stream bookkeeping alongside the layer (issue #105): TTL-expired
        // completed/abandoned streams otherwise leaked in `streams` forever.
        this.streams.delete(id);
        this.evictedIds.push(id);
        if (this.evictedIds.length > MAX_EVICTED_IDS) {
          this.evictedIds.splice(0, this.evictedIds.length - MAX_EVICTED_IDS);
        }
        this.evictionListener?.(id);
      }
    }
    // Drop any stream status whose layer vanished through another path.
    for (const streamId of this.streams.keys()) {
      if (!this.layers.has(streamId)) this.streams.delete(streamId);
    }
  }

  clear(): void {
    this.layers.clear();
    this.streams.clear();
  }
}
