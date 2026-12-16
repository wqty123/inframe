import type { PaintOp, PaintUpsertOp, TimestampMs } from './types.js';

type UpsertPaintOp = PaintUpsertOp;

type StreamStatus = 'open' | 'ready';

/**
 * Tracks all active patches on the full-desktop click-through transparent overlay.
 * Streaming operations materialize as ordinary upsert layers on every begin/delta,
 * so the first model token can be rendered without waiting for a complete JSON payload.
 */
export class OverlaySurfaceManager {
  private readonly layers = new Map<string, UpsertPaintOp>();
  private readonly streams = new Map<string, StreamStatus>();

  apply(op: PaintOp, nowTs: TimestampMs = Date.now()): readonly UpsertPaintOp[] {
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
        const replacement = op.content ?? existing.content;
        const content = `${replacement}${op.contentDelta ?? ''}`;
        const next: UpsertPaintOp = {
          ...existing,
          content,
          ...(op.rect !== undefined ? { rect: op.rect } : {}),
          ...(op.kind !== undefined ? { kind: op.kind } : {}),
          ...(op.zIndex !== undefined ? { zIndex: op.zIndex } : {}),
          ...(op.anchor !== undefined ? { anchor: op.anchor } : {}),
          ...(op.style !== undefined ? { style: op.style } : {}),
          ...(op.semantics !== undefined ? { semantics: op.semantics } : {}),
        };
        if (op.op === 'ready') {
          this.streams.set(op.streamId, 'ready');
          const finalized: UpsertPaintOp = {
            ...next,
            ...(op.ttlMs !== undefined ? { ttlMs: op.ttlMs } : {}),
            createdAt: op.ttlMs !== undefined ? nowTs : (next.createdAt ?? nowTs),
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
    return this.listActive(nowTs);
  }

  get(id: string): UpsertPaintOp | undefined {
    return this.layers.get(id);
  }

  activeStreams(): readonly string[] {
    return [...this.streams.entries()]
      .filter(([, status]) => status === 'open')
      .map(([streamId]) => streamId);
  }

  listActive(nowTs: TimestampMs = Date.now()): readonly UpsertPaintOp[] {
    for (const [id, item] of this.layers.entries()) {
      if (item.ttlMs !== undefined && item.createdAt !== undefined && nowTs - item.createdAt >= item.ttlMs) {
        this.layers.delete(id);
      }
    }
    return [...this.layers.values()].sort((a, b) => (a.zIndex ?? 0) - (b.zIndex ?? 0));
  }

  clear(): void {
    this.layers.clear();
    this.streams.clear();
  }
}
