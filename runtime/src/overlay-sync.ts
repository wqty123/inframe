/**
 * P3 runtime → daemon overlay synchronization (issue #35).
 *
 * Projects anchored paint ops through a live surface snapshot (foreground /
 * minimize / Z-order occlusion), converts them to the daemon wire shape
 * (including the paper-adaptive `style`) and sends only the changed ops in
 * one `overlay/apply` batch, so an Alt+Tab or partial occlusion hides/clips
 * bound annotations within a single frame while untouched ops are not redrawn.
 */
import type { NativeAnchorSnapshot, NativeLayer1Client, NativePaintOp } from './native-ipc.js';
import { projectAnchoredPaintOps, type SurfaceSnapshot } from './surface.js';
import type { PaintOp } from './types.js';

type Upsert = Extract<PaintOp, { op: 'upsert' }>;

/**
 * Adapts the daemon `anchor/snapshot` wire response (full live Z-order list,
 * own overlay excluded) into the pure `SurfaceSnapshot` used by projection.
 */
export function surfaceSnapshotFromNative(
  snapshot: NativeAnchorSnapshot,
  policy?: 'on_foreground' | 'follow_surface',
): SurfaceSnapshot {
  return {
    foregroundHwnd: snapshot.foregroundHwnd,
    windows: snapshot.windows.map((w) => ({
      hwnd: w.hwnd,
      zOrder: w.zOrder,
      visible: w.visible,
      minimized: w.minimized,
      clientRect: w.clientRect,
    })),
    policy: policy ?? snapshot.policy,
  };
}

/** Converts a runtime paint op to the daemon wire shape, dropping `anchor` and keeping `style`. */
export function toNativePaintOp(op: PaintOp): NativePaintOp {
  if (op.op !== 'upsert') return op;
  return {
    op: 'upsert',
    id: op.id,
    rect: op.rect,
    kind: op.kind,
    content: op.content,
    ...(op.zIndex !== undefined ? { zIndex: op.zIndex } : {}),
    ...(op.ttlMs !== undefined ? { ttlMs: op.ttlMs } : {}),
    ...(op.createdAt !== undefined ? { createdAt: op.createdAt } : {}),
    ...(op.style ? { style: op.style } : {}),
  };
}

export interface NativeOverlaySyncResult {
  /** Exact ops sent to `overlay/apply` in this sync (diff batch; empty when nothing changed). */
  readonly batch: readonly NativePaintOp[];
  /** Projected visible upserts (clipped pieces carry `id#N`). */
  readonly visible: readonly Upsert[];
  /** Anchored ids hidden this frame because the host lost foreground / minimized / was covered. */
  readonly hiddenIds: readonly string[];
}

/**
 * Stateful diffing syncer: call `sync()` on every surface event (foreground,
 * minimize, move, occlusion change). Hidden ops are removed in the same batch
 * and re-upserted at their original rect when the host surface returns.
 */
export class NativeOverlaySyncer {
  private readonly sent = new Map<string, string>();

  constructor(private readonly client: Pick<NativeLayer1Client, 'applyOverlay'>) {}

  async sync(ops: readonly Upsert[], snapshot: SurfaceSnapshot): Promise<NativeOverlaySyncResult> {
    const projected = projectAnchoredPaintOps(ops, snapshot);
    const next = new Map<string, { op: NativePaintOp; key: string }>();
    for (const visible of projected.visible) {
      const nativeOp = toNativePaintOp(visible);
      next.set(visible.id, { op: nativeOp, key: JSON.stringify(nativeOp) });
    }
    const batch: NativePaintOp[] = [];
    for (const id of this.sent.keys()) {
      if (!next.has(id)) batch.push({ op: 'remove', id });
    }
    for (const [id, { op, key }] of next) {
      if (this.sent.get(id) !== key) batch.push(op);
    }
    if (batch.length > 0) await this.client.applyOverlay(batch);
    this.sent.clear();
    for (const [id, { key }] of next) this.sent.set(id, key);
    return { batch, visible: projected.visible, hiddenIds: projected.hiddenIds };
  }

  /** Removes every synced overlay op from the daemon and forgets local diff state. */
  async clear(): Promise<void> {
    if (this.sent.size > 0) await this.client.applyOverlay([{ op: 'clear_all' }]);
    this.sent.clear();
  }

  /** Ids currently present in the daemon overlay according to the last sync. */
  activeIds(): readonly string[] {
    return [...this.sent.keys()];
  }
}
