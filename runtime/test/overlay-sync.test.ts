import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { NativeOverlaySyncer, surfaceSnapshotFromNative, toNativePaintOp } from '../src/overlay-sync.js';
import type { NativePaintOp } from '../src/native-ipc.js';
import type { PaintOp, PaperAdaptiveHint, WindowAnchor } from '../src/index.js';
import type { SurfaceSnapshot } from '../src/surface.js';

type Upsert = Extract<PaintOp, { op: 'upsert' }>;

const host = { hwnd: 700, zOrder: 1, visible: true, minimized: false, clientRect: { x: 100, y: 50, width: 800, height: 600 } };
const other = { hwnd: 900, zOrder: 0, visible: true, minimized: false, clientRect: { x: 1000, y: 600, width: 300, height: 200 } };
const snapshot = (over: Partial<SurfaceSnapshot> = {}): SurfaceSnapshot => ({
  foregroundHwnd: host.hwnd,
  windows: [other, host],
  ...over,
});

const anchor: WindowAnchor = { hwnd: host.hwnd, space: 'client_px', rect: { x: 120, y: 80, width: 260, height: 90 } };
const style: PaperAdaptiveHint = {
  adaptive: true,
  background: [250, 246, 238],
  margins: { left: 180, right: 40, top: 80, bottom: 60 },
};

const note: Upsert = {
  op: 'upsert',
  id: 'note',
  rect: { x: 0, y: 0, width: 260, height: 90 },
  kind: 'callout',
  content: '这里没看懂',
  anchor,
  style,
};
const plain: Upsert = {
  op: 'upsert',
  id: 'status',
  rect: { x: 10, y: 10, width: 120, height: 28 },
  kind: 'text',
  content: 'ready',
};

const opKey = (op: NativePaintOp): string => {
  if (op.op === 'upsert') return op.id;
  if (op.op === 'remove') return `remove:${op.id}`;
  return 'clear_all';
};

class FakeOverlayClient {
  readonly batches: (readonly NativePaintOp[])[] = [];
  async applyOverlay(ops: readonly NativePaintOp[]) {
    this.batches.push(ops);
    return { applied: ops.length, activeCount: ops.length };
  }
}

describe('P3 overlay sync — runtime ops to daemon with anchor clipping and paper style', () => {
  it('adapts the daemon anchor/snapshot wire shape into a SurfaceSnapshot', () => {
    const adapted = surfaceSnapshotFromNative({
      foregroundHwnd: 700,
      windowCount: 2,
      windows: [
        { hwnd: 700, zOrder: 0, visible: true, minimized: false, clientRect: { x: 100, y: 50, width: 800, height: 600 } },
        { hwnd: 900, zOrder: 1, visible: true, minimized: false, clientRect: { x: 1000, y: 600, width: 300, height: 200 } },
      ],
      target: { hwnd: 700, foreground: true, minimized: false, anchoredVisible: true, visibleRects: [] },
      policy: 'follow_surface',
    });
    assert.deepEqual(adapted, {
      foregroundHwnd: 700,
      windows: [
        { hwnd: 700, zOrder: 0, visible: true, minimized: false, clientRect: { x: 100, y: 50, width: 800, height: 600 } },
        { hwnd: 900, zOrder: 1, visible: true, minimized: false, clientRect: { x: 1000, y: 600, width: 300, height: 200 } },
      ],
      policy: 'follow_surface',
    });
    assert.equal(surfaceSnapshotFromNative({ ...adapted, windows: adapted.windows, target: { hwnd: 700, foreground: true, minimized: false, anchoredVisible: true, visibleRects: [] }, policy: 'on_foreground', windowCount: 2 }, 'follow_surface').policy, 'follow_surface');
  });

  it('converts runtime upserts to daemon ops preserving style and dropping anchor', () => {
    const native = toNativePaintOp(note);
    assert.deepEqual(native, {
      op: 'upsert',
      id: 'note',
      rect: note.rect,
      kind: 'callout',
      content: '这里没看懂',
      style,
    });
    assert.deepEqual(toNativePaintOp({ op: 'remove', id: 'x' }), { op: 'remove', id: 'x' });
    const legacy = toNativePaintOp({ ...plain, style: { ...style, adaptive: true } });
    assert.equal('anchor' in (legacy as object), false);
  });

  it('hides anchored ops on Alt+Tab within one sync batch and restores the same rect on return', async () => {
    const fake = new FakeOverlayClient();
    const syncer = new NativeOverlaySyncer(fake);

    const first = await syncer.sync([note, plain], snapshot());
    assert.equal(first.hiddenIds.length, 0);
    // Target client (100,50) + anchor (120,80) = screen rect (220,130,260x90).
    assert.deepEqual(first.visible.find((o) => o.id === 'note')!.rect, { x: 220, y: 130, width: 260, height: 90 });
    assert.deepEqual(fake.batches[0]!.map(opKey).sort(), ['note', 'status']);

    // Alt+Tab to the browser: the next single sync removes the anchored op.
    const switched = await syncer.sync([note, plain], snapshot({ foregroundHwnd: other.hwnd }));
    assert.deepEqual(switched.hiddenIds, ['note']);
    assert.deepEqual(fake.batches[1], [{ op: 'remove', id: 'note' }]);
    assert.deepEqual(syncer.activeIds(), ['status']);

    // Switching back restores the annotation at the exact original surface rect.
    const back = await syncer.sync([note, plain], snapshot());
    assert.deepEqual(back.visible.find((o) => o.id === 'note')!.rect, { x: 220, y: 130, width: 260, height: 90 });
    const restored = fake.batches[2]![0] as Extract<NativePaintOp, { op: 'upsert' }>;
    assert.equal(restored.id, 'note');
    assert.deepEqual(restored.style, style);
    assert.deepEqual([...syncer.activeIds()].sort(), ['note', 'status']);
  });

  it('clips under a partial occluder and clears stale piece ids when uncovered', async () => {
    const fake = new FakeOverlayClient();
    const syncer = new NativeOverlaySyncer(fake);
    // Occluder above the host covering the middle 60 px of the callout at screen (220,130).
    const occluder = { hwnd: 901, zOrder: 0, visible: true, minimized: false, clientRect: { x: 300, y: 100, width: 60, height: 300 } };
    const covered = await syncer.sync([note], snapshot({ windows: [occluder, { ...host, zOrder: 1 }, other] }));
    assert.deepEqual(covered.visible.map((o) => o.id), ['note#0', 'note#1']);
    assert.equal(covered.visible.reduce((s, o) => s + o.rect.width * o.rect.height, 0), (260 - 60) * 90);
    assert.deepEqual(covered.visible.map((o) => [o.rect.x, o.rect.width]), [[220, 80], [360, 120]]);
    assert.deepEqual(fake.batches[0]!.map(opKey), ['note#0', 'note#1']);

    // Occluder moves away: the two pieces must be removed in the same batch that restores `note`.
    const open = await syncer.sync([note], snapshot());
    const ids = open.batch.map(opKey);
    assert.deepEqual(ids.sort(), ['note', 'remove:note#0', 'remove:note#1']);
    assert.deepEqual(syncer.activeIds(), ['note']);
  });

  it('follows window drag and skips no-op batches', async () => {
    const fake = new FakeOverlayClient();
    const syncer = new NativeOverlaySyncer(fake);
    await syncer.sync([note], snapshot());
    const noChange = await syncer.sync([note], snapshot());
    assert.deepEqual(noChange.batch, []);

    const moved = await syncer.sync([note], snapshot({ windows: [other, { ...host, clientRect: { ...host.clientRect, x: 180, y: 100 } }] }));
    assert.deepEqual(moved.visible[0]!.rect, { x: 300, y: 180, width: 260, height: 90 });
    assert.equal(fake.batches.length, 2, 'one initial batch + one follow batch');
    const followOp = fake.batches[1]![0] as Extract<NativePaintOp, { op: 'upsert' }>;
    assert.equal(followOp.id, 'note');
    assert.deepEqual(followOp.rect, { x: 300, y: 180, width: 260, height: 90 });

    await syncer.clear();
    assert.deepEqual(fake.batches[2], [{ op: 'clear_all' }]);
    assert.deepEqual(syncer.activeIds(), []);
  });
});
