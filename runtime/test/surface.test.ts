import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  contrastRatio,
  derivePaperTheme,
  estimateMargins,
  intersectRect,
  isSurfaceVisible,
  projectAnchoredPaintOps,
  resolveAnchoredRect,
  samplePaperBackground,
  subtractRect,
  visibleRects,
  type SurfaceSnapshot,
  type WindowSurface,
} from '../src/surface.js';
import type { PaintOp } from '../src/index.js';

type Upsert = Extract<PaintOp, { op: 'upsert' }>;

const op = (id: string, anchor?: Upsert['anchor']): Upsert => ({
  op: 'upsert',
  id,
  rect: { x: 100, y: 100, width: 200, height: 80 },
  kind: 'callout',
  content: '这里没看懂',
  ...(anchor ? { anchor } : {}),
});

const win = (hwnd: number, zOrder: number, x: number, width = 200): WindowSurface => ({
  hwnd,
  zOrder,
  visible: true,
  minimized: false,
  clientRect: { x, y: 0, width, height: 600 },
});

describe('P3 surface anchoring — Z-order clipping and foreground gating', () => {
  it('subtracts occluder rectangles into disjoint visible pieces', () => {
    const target = { x: 0, y: 0, width: 100, height: 100 };
    assert.deepEqual(intersectRect(target, { x: 200, y: 0, width: 10, height: 10 }), null);
    const pieces = subtractRect(target, { x: 40, y: 0, width: 40, height: 100 });
    assert.deepEqual(pieces, [
      { x: 0, y: 0, width: 40, height: 100 },
      { x: 80, y: 0, width: 20, height: 100 },
    ]);
    assert.deepEqual(visibleRects(target, [target]), []);
    assert.deepEqual(visibleRects(target, [{ x: 25, y: 25, width: 50, height: 50 }]).length, 4);
  });

  it('resolves client_px / client_norm anchors with a scroll offset', () => {
    const client = { x: 10, y: 20, width: 800, height: 600 };
    assert.deepEqual(
      resolveAnchoredRect({ hwnd: 1, space: 'client_px', rect: { x: 5, y: 10, width: 90, height: 30 } }, client),
      { x: 15, y: 30, width: 90, height: 30 },
    );
    assert.deepEqual(
      resolveAnchoredRect({
        hwnd: 1,
        space: 'client_norm',
        rect: { x: 0.1, y: 0.2, width: 0.2, height: 0.05 },
        scroll: { uiaScrollPercent: 0.25 },
      }, client),
      { x: 90, y: -10, width: 160, height: 30 },
    );
  });

  it('hides anchored ops when the target loses foreground and clips under Z-order occluders', () => {
    const snapshot: SurfaceSnapshot = {
      foregroundHwnd: 1,
      windows: [win(2, 0, 150), win(1, 1, 100)],
    };
    assert.equal(isSurfaceVisible(1, snapshot), true);
    assert.equal(isSurfaceVisible(2, snapshot), false);
    const anchored = op('note', { hwnd: 1, space: 'client_px', rect: { x: 0, y: 100, width: 200, height: 80 } });
    const projected = projectAnchoredPaintOps([anchored, op('plain')], snapshot);
    assert.equal(projected.hiddenIds.length, 0);
    assert.equal(projected.visible.length, 2);
    assert.equal(projected.visible[0]!.id, 'note');
    assert.deepEqual(projected.visible[0]!.rect, { x: 100, y: 100, width: 50, height: 80 });
    assert.deepEqual(projected.visible[1]!.rect, { x: 100, y: 100, width: 200, height: 80 });

    const switched = projectAnchoredPaintOps([anchored], { ...snapshot, foregroundHwnd: 2 });
    assert.deepEqual(switched.visible, []);
    assert.deepEqual(switched.hiddenIds, ['note']);
    const minimized = projectAnchoredPaintOps([anchored], {
      ...snapshot,
      windows: snapshot.windows.map((w) => w.hwnd === 1 ? { ...w, minimized: true } : w),
    });
    assert.deepEqual(minimized.hiddenIds, ['note']);
    const follow = projectAnchoredPaintOps([anchored], { ...snapshot, foregroundHwnd: 2, policy: 'follow_surface' });
    assert.equal(follow.visible.length, 1, 'follow_surface keeps visible area even when not foreground');
  });
});

describe('P3 paper-adaptive rendering', () => {
  it('keeps WCAG AA contrast and matches page margins', () => {
    const light = derivePaperTheme(
      { background: [245, 242, 235], margins: { left: 180, right: 40, top: 80, bottom: 60 } },
      { width: 160, height: 70 },
    );
    assert.ok(contrastRatio([245, 242, 235], [17, 24, 39]) >= 4.5);
    assert.equal(light.placement, 'left_margin');
    assert.ok(light.background.startsWith('rgb('));
    assert.ok(light.leader.startsWith('rgba('));

    const dark = derivePaperTheme(
      { background: [20, 24, 30], margins: { left: 10, right: 220, top: 10, bottom: 10 } },
      { width: 100, height: 50 },
    );
    assert.equal(dark.placement, 'right_margin');
    assert.ok(dark.contrastRatio >= 4.5);

    // Local recolor: an explicit fill overrides the plate and re-checks AA contrast.
    const recolored = derivePaperTheme(
      { background: [245, 242, 235], margins: { left: 180, right: 40, top: 80, bottom: 60 }, fill: [255, 255, 255] },
      { width: 160, height: 70 },
    );
    assert.equal(recolored.background, 'rgb(255, 255, 255)');
    assert.ok(recolored.contrastRatio >= 4.5);
    const darkFill = derivePaperTheme(
      { background: [255, 255, 255], margins: { left: 180, right: 40, top: 80, bottom: 60 }, fill: [20, 24, 30] },
      { width: 160, height: 70 },
    );
    assert.equal(darkFill.background, 'rgb(20, 24, 30)');
    assert.ok(darkFill.contrastRatio >= 4.5);
  });

  it('samples a background ring and estimates whitespace from a host frame', () => {
    const width = 200;
    const height = 100;
    const rgb = new Uint8Array(width * height * 3);
    for (let i = 0; i < width * height; i++) {
      rgb[i * 3] = 250; rgb[i * 3 + 1] = 249; rgb[i * 3 + 2] = 244;
    }
    const rect = { x: 90, y: 40, width: 40, height: 20 };
    assert.deepEqual(samplePaperBackground(rgb, width, height, rect), [250, 249, 244]);
    const margins = estimateMargins(rgb, width, height, rect, [250, 249, 244]);
    assert.equal(margins.left, 90);
    assert.equal(margins.right, 70);
  });
});
