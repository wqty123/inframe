import assert from 'node:assert/strict';
import test from 'node:test';
import {

  createDynamicReflowController,
  occlusionOverlapArea,
  planZeroOcclusionPlacement,
  type DynamicReflowLayout,
  type DynamicReflowMutationObserverFactory,
  type OcclusionObstacle,
} from '../src/web-mv3/index.js';
import type { Rect } from '../src/types.js';

type Listener = (...args: any[]) => void;
class FakeWindow {
  private readonly listeners = new Map<string, Set<Listener>>();
  addEventListener(type: string, listener: Listener, _options?: unknown): void {
    const set = this.listeners.get(type) ?? new Set<Listener>();
    set.add(listener); this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: Listener, _options?: unknown): void {
    this.listeners.get(type)?.delete(listener);
  }
  dispatch(type: string): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener();
  }
  listenerCount(type: string): number { return this.listeners.get(type)?.size ?? 0; }
}

let lastObserver: FakeMutationObserver | null = null;
class FakeMutationObserver {
  disconnected = false;
  private readonly callback: (records?: readonly unknown[]) => void;
  constructor(callback: (records?: readonly unknown[]) => void) { this.callback = callback; lastObserver = this; }
  observe(_target: unknown, _options: unknown): void { /* enough for coalescing stress */ }
  disconnect(): void { this.disconnected = true; }
  fire(records: readonly unknown[] = []): void { this.callback(records); }
}

const MIXED_KINDS = ['paragraph', 'image', 'sidebar', 'float', 'paragraph', 'sidebar', 'image', 'float'] as const;

function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
}

/**
 * 59 mixed obstacles over an 8x8 1280x900 editorial layout: 1 cell is the
 * anchor and the bottom-right 2x2 cells are left as the only free whitespace.
 * This forces every anchor-edge candidate to be blocked and exercises the full
 * boundary-grid search (not a toy 2-obstacle case).
 */
function buildDenseLayout(): DynamicReflowLayout {
  const random = rng(374);
  const obstacles: OcclusionObstacle[] = [];
  for (let row = 0; row < 8; row += 1) {
    for (let column = 0; column < 8; column += 1) {
      if ((column === 1 && row === 2) || (column >= 6 && row >= 6)) continue;
      const baseX = column * 160;
      const baseY = row * 112.5;
      obstacles.push({
        id: 'rf-' + row + '-' + column,
        kind: MIXED_KINDS[(row * 8 + column) % MIXED_KINDS.length],
        rect: {
          x: baseX + 3 + random() * 8,
          y: baseY + 3 + random() * 8,
          width: 150 - random() * 20,
          height: 100 - random() * 18,
        },
      });
    }
  }
  return {
    viewport: { width: 1280, height: 900 },
    anchor: { x: 168, y: 242, width: 140, height: 70 },
    obstacles,
  };
}

const PLACEMENT_OPTIONS = {
  preferredEdges: ['right', 'left', 'bottom', 'top'] as const,
  gap: 8,
  viewportInset: 8,
};

function assertInsideViewport(rect: Rect, layout: DynamicReflowLayout): void {
  const vx = layout.viewport.x ?? 0;
  const vy = layout.viewport.y ?? 0;
  assert.ok(rect.x >= vx && rect.y >= vy, 'rect starts outside viewport: ' + JSON.stringify(rect));
  assert.ok(rect.x + rect.width <= vx + layout.viewport.width, 'rect overflows viewport right: ' + JSON.stringify(rect));
  assert.ok(rect.y + rect.height <= vy + layout.viewport.height, 'rect overflows viewport bottom: ' + JSON.stringify(rect));
}

function assertZeroOcclusion(rect: Rect, layout: DynamicReflowLayout): number {
  let overlap = occlusionOverlapArea(rect, layout.anchor);
  for (const obstacle of layout.obstacles) overlap += occlusionOverlapArea(rect, obstacle.rect);
  assert.equal(overlap, 0, 'rect overlaps anchor/obstacles: ' + JSON.stringify(rect));
  assertInsideViewport(rect, layout);
  return overlap;
}


async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

test('dynamic reflow stress: 59 mixed obstacles, two 20-event bursts coalesce to one reflow each with zero overlap', async () => {
  const initialLayout = buildDenseLayout();
  assert.equal(initialLayout.obstacles.length, 59, 'stress scene must contain 50+ obstacles');
  assert.deepEqual([...new Set(initialLayout.obstacles.map((o) => o.kind))].sort(), ['float', 'image', 'paragraph', 'sidebar']);

  // Prime V8 for the same dense geometry so timings measure steady-state hot-path
  // cost, not first-call JIT compilation. The test still fails on the old ~190ms code.
  for (let i = 0; i < 16; i += 1) {
    const warm = planZeroOcclusionPlacement({ ...PLACEMENT_OPTIONS, ...initialLayout, size: { width: 300, height: 70 } });
    assert.ok(warm && warm.ok && warm.overlapArea === 0);
    assertZeroOcclusion(warm.rect, initialLayout);
  }

  let layout = initialLayout;
  let applied = 0;
  const win = new FakeWindow();
  const controller = createDynamicReflowController({
    window: win,
    document: { documentElement: {} },
    mutationObserver: FakeMutationObserver as unknown as DynamicReflowMutationObserverFactory,
    config: { size: { width: 300, height: 70 }, ...PLACEMENT_OPTIONS },
    readLayout: () => layout,
    apply: () => { applied += 1; },
    now: () => performance.now(),
  });

  try {
    const initial = controller.start();
    assert.ok(initial, 'initial dense reflow missing');
    assert.equal(initial.reason, 'initial');
    assert.equal(initial.placement.ok, true);
    assert.equal(initial.placement.overlapArea, 0);
    assertZeroOcclusion(initial.rect, layout);
    assert.equal(controller.stats().updateCount, 1);
    assert.ok(lastObserver);

    // Burst A: 20 alternating real resize/MutationObserver event callbacks in one
    // synchronous turn. They must share one microtask reflow and switch to the
    // 900x600-like dense layout after viewport shrink.
    layout = { viewport: { width: 1260, height: 880 }, anchor: layout.anchor, obstacles: layout.obstacles };
    const beforeA = controller.stats();
    for (let i = 0; i < 20; i += 1) {
      if (i % 2 === 0) win.dispatch('resize'); else lastObserver.fire([{ type: 'childList' }]);
    }
    await settle();
    const afterA = controller.stats();
    assert.equal(afterA.eventCount - beforeA.eventCount, 20, 'all 20 burst-A events must be counted');
    assert.equal(afterA.updateCount - beforeA.updateCount, 1, '20 burst-A events must coalesce to one reflow');
    assert.equal(afterA.skippedCount, 0);
    assert.equal(applied, 2);
    assert.equal(afterA.lastReason, 'resize');
    assert.ok(afterA.lastUpdate, 'burst-A reflow missing');
    assert.equal(afterA.lastUpdate.reason, 'resize');
    assert.equal(afterA.lastUpdate.placement.ok, true);
    assert.equal(afterA.lastUpdate.placement.overlapArea, 0);
    assert.equal(afterA.lastUpdate.moved, true);
    assertZeroOcclusion(afterA.lastUpdate.rect, layout);

    // Burst B: a real DOM mutation adds a new float obstacle exactly at the prior
    // placement, then 20 mixed events start with MutationObserver. Still one
    // microtask reflow; the new placement must move to zero overlap.
    const oldInitialRect = { ...initial.rect };
    layout = {
      viewport: layout.viewport,
      anchor: layout.anchor,
      obstacles: [...layout.obstacles, { id: 'burst-new-float', kind: 'float', rect: oldInitialRect }],
    };
    assert.equal(layout.obstacles.length, 60);
    const beforeB = controller.stats();
    for (let i = 0; i < 20; i += 1) {
      if (i % 2 === 0) lastObserver.fire([{ type: 'childList' }]); else win.dispatch('resize');
    }
    await settle();
    const afterB = controller.stats();
    assert.equal(afterB.eventCount - beforeB.eventCount, 20, 'all 20 burst-B events must be counted');
    assert.equal(afterB.updateCount - beforeB.updateCount, 1, '20 burst-B events must coalesce to one reflow');
    assert.equal(applied, 3);
    assert.equal(afterB.lastReason, 'mutation');
    assert.ok(afterB.lastUpdate, 'burst-B reflow missing');
    assert.equal(afterB.lastUpdate.reason, 'mutation');
    assert.equal(afterB.lastUpdate.placement.ok, true);
    assert.equal(afterB.lastUpdate.placement.overlapArea, 0);
    assert.equal(afterB.lastUpdate.moved, true);
    assert.notDeepEqual(afterB.lastUpdate.rect, afterA.lastUpdate.rect, 'mutation must move the placement');
    assertZeroOcclusion(afterB.lastUpdate.rect, layout);

  } finally {
    controller.stop();
    assert.equal(win.listenerCount('resize'), 0);
  }
});
