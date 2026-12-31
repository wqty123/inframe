import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { NewtypeRuntime, OverlaySurfaceManager, parseComponentMovedData } from '../src/index.js';
import type { ComponentMovedData, PaintAnchor, PaintUpsertOp, Rect, UiEvent } from '../src/types.js';

const HWND = 4242;
const HOST_KEY = 'pdf:sha256:doc-99';
// Host client geometry used by the native anchor projection (client origin + size).
const HOST = { x: 100, y: 50, width: 800, height: 600 };

const START_ANCHOR: PaintAnchor = {
  hwnd: HWND,
  rect: { x: 120, y: 240, width: 220, height: 160 },
  coordinateSpace: 'clientPixels',
  scrollXRatio: 0.4,
  scrollYRatio: 0.55,
  hostKey: HOST_KEY,
};
const START_RECT: Rect = { x: 220, y: 290, width: 220, height: 160 };
const MOVED_ANCHOR_RECT = { x: 160, y: 215, width: 220, height: 160 };
const MOVED_RECT: Rect = { x: 260, y: 265, width: 220, height: 160 };

function anchorEcho(rect = MOVED_ANCHOR_RECT): PaintAnchor {
  // This mirrors the native PaintAnchor wire shape: hwnd/rect/coordinateSpace plus
  // optional scroll ratios (no runtime-only hostKey/documentHash fields).
  return { hwnd: HWND, rect: { ...rect }, coordinateSpace: 'clientPixels' };
}

function anchoredQuiz(id = 'quiz-99'): PaintUpsertOp {
  return {
    op: 'upsert',
    id,
    rect: { ...START_RECT },
    kind: 'quiz',
    content: 'Q1: 2+2?',
    zIndex: 7,
    ttlMs: 60_000,
    anchor: { ...START_ANCHOR, rect: { ...START_ANCHOR.rect } },
    style: { textRgb: [255, 255, 255] },
    semantics: { role: 'annotation' },
    quiz: { question: '2+2?', options: [{ id: 'a', label: '4' }, { id: 'b', label: '5' }], correctIds: ['a'] },
  };
}

function movedEvent(data: ComponentMovedData, tsMs = 1100, cardId = 'quiz-99'): UiEvent {
  return { cardId, action: 'component_moved', data, tsMs };
}

/** Mirrors native overlay.rs `resolved_patch_rect` + `scroll_delta_px`. */
function scrollDeltaPx(anchorRatio: number, currentRatio: number, viewPercent: number, viewportPx: number): number {
  if (viewPercent <= 0 || viewPercent >= 100) return 0;
  const contentPx = viewportPx * 100 / viewPercent;
  return (currentRatio - anchorRatio) * Math.max(0, contentPx - viewportPx);
}

function projectPatchRect(
  patch: PaintUpsertOp,
  host: { x: number; y: number; width: number; height: number },
  scroll: { xRatio: number; yRatio: number; xViewPercent: number; yViewPercent: number },
): Rect {
  const anchor = patch.anchor;
  if (!anchor) return patch.rect;
  const normalized = anchor.coordinateSpace === 'clientNormalized';
  const x = normalized ? anchor.rect.x * host.width : anchor.rect.x;
  const y = normalized ? anchor.rect.y * host.height : anchor.rect.y;
  const width = normalized ? anchor.rect.width * host.width : anchor.rect.width;
  const height = normalized ? anchor.rect.height * host.height : anchor.rect.height;
  let px = host.x + x;
  let py = host.y + y;
  if (anchor.scrollXRatio !== undefined) {
    px -= scrollDeltaPx(anchor.scrollXRatio, scroll.xRatio, scroll.xViewPercent, host.width);
  }
  if (anchor.scrollYRatio !== undefined) {
    py -= scrollDeltaPx(anchor.scrollYRatio, scroll.yRatio, scroll.yViewPercent, host.height);
  }
  return { x: Math.round(px), y: Math.round(py), width: Math.round(width), height: Math.round(height) };
}

describe('issue #99 — runtime component_moved geometry', () => {
  it('adopts the daemon-enriched rect + anchor, keeps anchor identity/scroll ratios and all patch fields', async () => {
    const runtime = new NewtypeRuntime();
    await runtime.start();
    try {
      runtime.paint(anchoredQuiz(), 1000);
      const before = runtime.overlay.get('quiz-99');
      assert.ok(before);
      assert.deepEqual(before.rect, START_RECT);
      assert.equal(before.anchor?.hostKey, HOST_KEY);
      assert.equal(runtime.spatialLayerFS.status(HOST_KEY)?.entries.length, 1);

      runtime.ingestUiEvents([movedEvent({
        event: 'component_moved',
        id: 'quiz-99',
        dx: 40,
        dy: -25,
        rect: { ...MOVED_RECT },
        anchor: anchorEcho(),
        devicePixelRatio: 1.5,
      })]);

      const moved = runtime.overlay.get('quiz-99');
      assert.ok(moved);
      assert.deepEqual(moved.rect, MOVED_RECT);
      assert.equal(moved.anchor?.hwnd, HWND);
      assert.deepEqual(moved.anchor?.rect, MOVED_ANCHOR_RECT);
      assert.equal(moved.anchor?.coordinateSpace, 'clientPixels');
      // The native anchor echo omits runtime-only identity fields and (here) scroll
      // ratios: neither may be lost while merging the daemon answer.
      assert.equal(moved.anchor?.hostKey, HOST_KEY);
      assert.equal(moved.anchor?.scrollXRatio, 0.4);
      assert.equal(moved.anchor?.scrollYRatio, 0.55);
      // Everything else on the patch survives the geometry-only update.
      assert.equal(moved.op, 'upsert');
      assert.equal(moved.kind, 'quiz');
      assert.equal(moved.content, before.content);
      assert.equal(moved.zIndex, before.zIndex);
      assert.equal(moved.ttlMs, before.ttlMs);
      assert.equal(moved.createdAt, before.createdAt);
      assert.deepEqual(moved.style, before.style);
      assert.deepEqual(moved.semantics, before.semantics);
      assert.deepEqual(moved.quiz, before.quiz);

      // Later observe sees the moved geometry (not just the event).
      const observed = runtime.observe({ viewMode: 'full' }, 1200);
      const active = observed.activeOverlays?.find((op) => 'op' in op && op.op === 'upsert' && op.id === 'quiz-99');
      assert.ok(active && 'op' in active && active.op === 'upsert');
      assert.deepEqual(active.rect, MOVED_RECT);
      assert.deepEqual(active.anchor?.rect, MOVED_ANCHOR_RECT);
      assert.equal(active.anchor?.hostKey, HOST_KEY);
      assert.equal(observed.uiEvents?.some((event) => event.action === 'component_moved'), true);
      const object = (observed.spatialObjects ?? []).find((entry) =>
        (entry as { objectId?: string }).objectId === 'overlay:quiz-99');
      assert.deepEqual((object as { box?: Rect } | undefined)?.box, MOVED_RECT);

      // Spatial LayerFS carries the same moved geometry for later restore/remount.
      const entry = runtime.spatialLayerFS.status(HOST_KEY, 'main')?.entries.find((e) => e.entryId === 'quiz-99');
      assert.ok(entry && entry.op.op === 'upsert');
      assert.deepEqual(entry.op.rect, MOVED_RECT);
      assert.deepEqual(entry.op.anchor?.rect, MOVED_ANCHOR_RECT);
      assert.equal(entry.op.anchor?.hostKey, HOST_KEY);
      assert.equal(entry.op.anchor?.scrollXRatio, 0.4);
      assert.equal(entry.op.anchor?.scrollYRatio, 0.55);
    } finally {
      await runtime.stop();
    }
  });

  it('a shifted anchor resolves to the new position after scroll and host layout moves (no snapback)', async () => {
    const runtime = new NewtypeRuntime();
    await runtime.start();
    try {
      runtime.paint(anchoredQuiz(), 1000);
      runtime.ingestUiEvents([movedEvent({
        event: 'component_moved', id: 'quiz-99', dx: 40, dy: -25,
        rect: { ...MOVED_RECT }, anchor: anchorEcho(),
      })]);
      const moved = runtime.overlay.get('quiz-99');
      assert.ok(moved && moved.op === 'upsert');
      const scroll = { xRatio: 0.4, yRatio: 0.55, xViewPercent: 50, yViewPercent: 25 };

      // At the scroll baseline the anchor projection equals the dropped screen rect.
      assert.deepEqual(projectPatchRect(moved, HOST, scroll), MOVED_RECT);
      // A later scroll continues from the shifted anchor: a stale pre-drag anchor
      // would land at {140,110} instead of the moved {180,85}.
      const scrolled = projectPatchRect(moved, HOST, { ...scroll, xRatio: 0.5, yRatio: 0.65 });
      assert.deepEqual(scrolled, { x: 180, y: 85, width: 220, height: 160 });
      assert.notDeepEqual(scrolled, { x: 140, y: 110, width: 220, height: 160 });
      // A later host window layout move (same scroll) projects from the shifted anchor too.
      const relaid = projectPatchRect(moved, { ...HOST, x: 320, y: 140 }, scroll);
      assert.deepEqual(relaid, { x: 480, y: 355, width: 220, height: 160 });
      // The stored geometry still matches after those hypothetical scroll/layout passes.
      assert.deepEqual(runtime.overlay.get('quiz-99')?.rect, MOVED_RECT);
    } finally {
      await runtime.stop();
    }
  });

  it('falls back to pixel-delta shifts for anchored and unanchored patches, including normalized anchors', () => {
    const manager = new OverlaySurfaceManager();
    manager.apply({ ...anchoredQuiz('pixel'), id: 'pixel' }, 1000);
    const shifted = manager.moveComponent('pixel', 40, -25);
    assert.ok(shifted);
    assert.deepEqual(shifted.rect, MOVED_RECT);
    assert.deepEqual(shifted.anchor?.rect, MOVED_ANCHOR_RECT);
    assert.equal(shifted.anchor?.hostKey, HOST_KEY);
    assert.equal(shifted.anchor?.scrollXRatio, 0.4);
    assert.equal(shifted.anchor?.scrollYRatio, 0.55);

    // Normalized anchors must not get pixel deltas added to 0..1 fractions (#80):
    // derive the host scale from the patch/anchor size ratio instead.
    manager.apply({
      op: 'upsert', id: 'normalized',
      rect: { x: 100, y: 200, width: 200, height: 100 }, kind: 'callout', content: 'norm',
      anchor: {
        hwnd: 77,
        rect: { x: 0.1, y: 0.2, width: 0.2, height: 0.1 },
        coordinateSpace: 'clientNormalized',
        scrollXRatio: 0.2, scrollYRatio: 0.3, hostKey: 'url:test',
      },
    }, 1000);
    const normalized = manager.moveComponent('normalized', 50, -30);
    assert.ok(normalized?.anchor);
    assert.ok(Math.abs(normalized.anchor.rect.x - 0.15) < 1e-9);
    assert.ok(Math.abs(normalized.anchor.rect.y - 0.17) < 1e-9);
    assert.equal(normalized.anchor.rect.width, 0.2);
    assert.equal(normalized.anchor.rect.height, 0.1);
    assert.deepEqual(normalized.rect, { x: 150, y: 170, width: 200, height: 100 });
    assert.equal(normalized.anchor.hostKey, 'url:test');
    assert.equal(normalized.anchor.scrollXRatio, 0.2);

    // A daemon echo that carries the unchanged anchor (a clientNormalized shift with no
    // live client size) must still apply the physical delta instead of freezing in place.
    const staleEcho = manager.moveComponent('normalized', 5, 5, {
      x: 155, y: 175, width: 200, height: 100,
    }, {
      hwnd: 77,
      rect: { x: 0.15, y: 0.17, width: 0.2, height: 0.1 },
      coordinateSpace: 'clientNormalized',
      scrollXRatio: 0.2, scrollYRatio: 0.3, hostKey: 'url:test',
    });
    assert.ok(staleEcho?.anchor);
    assert.ok(Math.abs(staleEcho.anchor.rect.x - 0.155) < 1e-9);
    assert.ok(Math.abs(staleEcho.anchor.rect.y - 0.175) < 1e-9);
    assert.deepEqual(staleEcho.rect, { x: 155, y: 175, width: 200, height: 100 });

    manager.apply({
      op: 'upsert', id: 'free', rect: { x: 10, y: 20, width: 30, height: 40 },
      kind: 'text', content: 'free',
    }, 1000);
    const free = manager.moveComponent('free', 7, -3);
    assert.deepEqual(free?.rect, { x: 17, y: 17, width: 30, height: 40 });
    assert.equal(free?.anchor, undefined);
    assert.equal(manager.moveComponent('missing-id', 1, 1), undefined);
  });

  it('persists an unanchored move to the screen workspace and ignores malformed move payloads', async () => {
    const runtime = new NewtypeRuntime();
    await runtime.start();
    try {
      runtime.paint({ op: 'upsert', id: 'text-1', rect: { x: 10, y: 20, width: 300, height: 80 }, kind: 'text', content: 'note' }, 1000);
      runtime.ingestUiEvents([movedEvent({
        event: 'component_moved', id: 'text-1', dx: 15, dy: 20,
        rect: { x: 25, y: 40, width: 300, height: 80 }, anchor: null,
      }, 1100, 'text-1')]);
      const moved = runtime.overlay.get('text-1');
      assert.deepEqual(moved?.rect, { x: 25, y: 40, width: 300, height: 80 });
      assert.equal(moved?.anchor, undefined);
      const screen = runtime.spatialLayerFS.status('screen', 'main')?.entries.find((e) => e.entryId === 'text-1');
      assert.ok(screen && screen.op.op === 'upsert');
      assert.deepEqual(screen.op.rect, { x: 25, y: 40, width: 300, height: 80 });

      // Malformed payloads are ignored (and never throw) while staying visible as uiEvents.
      runtime.ingestUiEvents([
        movedEvent({ dx: 'bad', dy: null, rect: { x: 1, y: 2 } } as unknown as ComponentMovedData, 1200, 'text-1'),
        movedEvent({ dx: 999, dy: 999, anchor: { hwnd: -1, rect: MOVED_ANCHOR_RECT } } as unknown as ComponentMovedData, 1200, 'text-1'),
      ]);
      // The invalid anchor degrades to the delta fallback, never to corrupt geometry.
      assert.deepEqual(runtime.overlay.get('text-1')?.rect, { x: 1024, y: 1039, width: 300, height: 80 });
      runtime.ingestUiEvents([movedEvent({ event: 'component_moved', id: 'ghost', dx: 5, dy: 5 }, 1200, 'ghost')]);
      assert.equal(runtime.overlay.get('ghost'), undefined);
      assert.equal(runtime.observe({}, 1300).uiEvents?.length, 4);
    } finally {
      await runtime.stop();
    }
  });

  it('keeps moved geometry when the workspace is committed and remounted (later layout restore)', async () => {
    const runtime = new NewtypeRuntime();
    await runtime.start();
    try {
      runtime.paint(anchoredQuiz(), 1000);
      runtime.ingestUiEvents([movedEvent({
        event: 'component_moved', id: 'quiz-99', dx: 40, dy: -25,
        rect: { ...MOVED_RECT }, anchor: anchorEcho(),
      })]);
      runtime.commitSpatialWorkspace(HOST_KEY, 'main', 'dragged', 1150);
      runtime.overlay.clear();
      assert.equal(runtime.overlay.get('quiz-99'), undefined);
      runtime.mountSpatialWorkspace({ hostKey: HOST_KEY, hwnd: HWND }, 'main', 1200);
      const restored = runtime.overlay.get('quiz-99');
      assert.ok(restored);
      assert.deepEqual(restored.rect, MOVED_RECT);
      assert.deepEqual(restored.anchor?.rect, MOVED_ANCHOR_RECT);
      assert.equal(restored.anchor?.hostKey, HOST_KEY);
      assert.equal(restored.anchor?.scrollXRatio, 0.4);
      assert.equal(restored.anchor?.scrollYRatio, 0.55);
      assert.equal(restored.content, 'Q1: 2+2?');
    } finally {
      await runtime.stop();
    }
  });

  it('still delivers component_moved through the uiEvent channel and wakes waiters', async () => {
    // Runtime has no hit-region registry: the host's `hit_regions` WebMessage is handled
    // directly by native webview2_layer.rs and is not touched here. What runtime owns is
    // the uiEvent channel, so pin that a move is never swallowed and waiters still wake.
    const runtime = new NewtypeRuntime();
    await runtime.start();
    try {
      runtime.paint(anchoredQuiz(), 1000);
      const baseline = runtime.latestUiEventSeq();
      const waiter = runtime.waitForUiEvent(baseline, 1000);
      const event = movedEvent({
        event: 'component_moved', id: 'quiz-99', dx: 40, dy: -25,
        rect: { ...MOVED_RECT }, anchor: anchorEcho(),
      });
      runtime.ingestUiEvents([event]);
      assert.equal(await waiter, true);
      assert.equal(runtime.latestUiEventSeq(), baseline + 1);
      const delivered = runtime.observe({}, 1200).uiEvents?.find((entry) => entry.action === 'component_moved');
      assert.ok(delivered);
      assert.deepEqual(delivered.data, event.data);
      // Unexpectedly shaped moves must not break ingestion for later host interactions.
      runtime.ingestUiEvents([{ cardId: 'quiz-99', action: 'quiz_submit', selectedIds: ['a'], tsMs: 1210 }]);
      const events = runtime.observe({}, 1220).uiEvents ?? [];
      assert.equal(events.at(-1)?.action, 'quiz_submit');
      assert.deepEqual(events.at(-1)?.selectedIds, ['a']);
    } finally {
      await runtime.stop();
    }
  });

  it('validates and normalizes raw component_moved payloads', () => {
    assert.equal(parseComponentMovedData(undefined), undefined);
    assert.equal(parseComponentMovedData(null), undefined);
    assert.equal(parseComponentMovedData({}), undefined);
    assert.equal(parseComponentMovedData({ rect: { x: 1, y: 2 } }), undefined);
    assert.deepEqual(parseComponentMovedData({ dx: 4, dy: -2 }), { dx: 4, dy: -2 });
    assert.deepEqual(parseComponentMovedData(JSON.stringify({ id: 'a', dx: 1, dy: 2 })), { id: 'a', dx: 1, dy: 2 });
    const parsed = parseComponentMovedData({
      event: 'component_moved', id: 'a', dx: 1, dy: 2,
      rect: { x: 5, y: 6, width: 7, height: 8 },
      anchor: { hwnd: 9, rect: { x: 1, y: 2, width: 3, height: 4 }, coordinateSpace: 'clientPixels' },
    });
    assert.deepEqual(parsed, {
      id: 'a', dx: 1, dy: 2,
      rect: { x: 5, y: 6, width: 7, height: 8 },
      anchor: { hwnd: 9, rect: { x: 1, y: 2, width: 3, height: 4 }, coordinateSpace: 'clientPixels' },
    });
    // A malformed anchor is dropped while a usable delta still moves the patch.
    assert.deepEqual(parseComponentMovedData({ dx: 2, dy: 3, anchor: { hwnd: 0, rect: { x: 0, y: 0, width: 1, height: 1 } } }), { dx: 2, dy: 3 });
    assert.equal(parseComponentMovedData({ dx: 0, dy: 0, anchor: { hwnd: 1, rect: { x: 0, y: 0, width: 1, height: 1 }, coordinateSpace: 'bogus' } }), undefined);
  });
});
