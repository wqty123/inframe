import type { PaintOp, TimestampMs } from './types.js';

type UpsertPaintOp = Extract<PaintOp, { op: 'upsert' }>;

/**
 * Tracks all active patches on the full-desktop click-through transparent overlay.
 * Never steals focus; supports instant upsert, TTL expiration, removal, and clear_all.
 */
export class OverlaySurfaceManager {
  private readonly layers = new Map<string, UpsertPaintOp>();

  apply(op: PaintOp, nowTs: TimestampMs = Date.now()): readonly UpsertPaintOp[] {
    if (op.op === 'clear_all') {
      this.layers.clear();
    } else if (op.op === 'remove') {
      this.layers.delete(op.id);
    } else {
      this.layers.set(op.id, {
        ...op,
        createdAt: op.createdAt ?? nowTs,
      });
    }
    return this.listActive(nowTs);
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
  }
}
