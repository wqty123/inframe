import type { PaintOp, PaintUpsertOp, TimestampMs } from './types.js';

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
