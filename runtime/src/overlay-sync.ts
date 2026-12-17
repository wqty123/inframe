/**
 * P3 runtime → daemon overlay synchronization (issue #35).
 */
import type { NativeAnchorSnapshot, NativeLayer1Client, NativePaintOp } from './native-ipc.js';
import { projectAnchoredPaintOps, type SurfaceSnapshot } from './surface.js';
import type { PaintOp } from './types.js';

type Upsert = Extract<PaintOp, { op: 'upsert' }>;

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
  readonly batch: readonly NativePaintOp[];
  readonly visible: readonly Upsert[];
  readonly hiddenIds: readonly string[];
}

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

  async clear(): Promise<void> {
    if (this.sent.size > 0) await this.client.applyOverlay([{ op: 'clear_all' }]);
    this.sent.clear();
  }

  activeIds(): readonly string[] {
    return [...this.sent.keys()];
  }
}
