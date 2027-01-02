import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DYNAMIC_REFLOW_FRAME_BUDGET_MS,
  DYNAMIC_REFLOW_PROTOCOL,
  createDynamicReflowController,
  occlusionOverlapArea,
  type DynamicReflowLayout,
  type DynamicReflowMutationObserverFactory,
  type DynamicReflowUpdate,
} from '../src/web-mv3/index.js';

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
  listenerCount(type: string): number { return this.listeners.get(type)?.size ?? 0; }
  dispatch(type: string): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener();
  }
}

let lastObserver: FakeMutationObserver | null = null;
class FakeMutationObserver {
  observedTarget: unknown = null;
  observedOptions: unknown = null;
  disconnected = false;
  private readonly callback: (records?: readonly unknown[]) => void;
  constructor(callback: (records?: readonly unknown[]) => void) { this.callback = callback; lastObserver = this; }
  observe(target: unknown, options: unknown): void { this.observedTarget = target; this.observedOptions = options; }
  disconnect(): void { this.disconnected = true; }
  fire(records: readonly unknown[] = []): void { this.callback(records); }
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

test('dynamic reflow: start, resize and MutationObserver replan to zero overlap with measured latency', async () => {
  let layout: DynamicReflowLayout = {
    viewport: { width: 1000, height: 600 },
    anchor: { x: 300, y: 200, width: 200, height: 100 },
    obstacles: [],
  };
  const win = new FakeWindow();
  const documentElement = { tagName: 'HTML' };
  let clock = 0;
  let applied = 0;
  const controller = createDynamicReflowController({
    window: win,
    document: { documentElement },
    mutationRoot: { id: 'reflow-scene' },
    mutationObserver: FakeMutationObserver as unknown as DynamicReflowMutationObserverFactory,
    config: { size: { width: 160, height: 64 }, preferredEdges: ['right', 'left', 'bottom', 'top'], gap: 8 },
    readLayout: () => layout,
    apply: () => { applied += 1; },
    now: () => { clock += 1; return clock; },
  });
  try {
    const initial = controller.start();
    assert.ok(initial);
    assert.equal(initial.protocol, DYNAMIC_REFLOW_PROTOCOL);
    assert.equal(initial.reason, 'initial');
    assert.equal(initial.eventToReflowMs, null);
    assert.equal(initial.placement.ok, true);
    assert.deepEqual(initial.rect, { x: 508, y: 218, width: 160, height: 64 });
    assert.equal(applied, 1);
    assert.ok(lastObserver);
    assert.deepEqual(lastObserver?.observedTarget, { id: 'reflow-scene' });
    assert.equal(win.listenerCount('resize'), 1);
    assert.equal(controller.stats().updateCount, 1);

    const duplicate = controller.flush('manual');
    assert.equal(duplicate, null, 'identical layout must be skipped');
    assert.equal(applied, 1);
    assert.equal(controller.stats().skippedCount, 1);

    layout = {
      viewport: { width: 760, height: 520 },
      anchor: { x: 160, y: 140, width: 200, height: 100 },
      obstacles: [{ id: 'right-block', rect: { x: 368, y: 150, width: 100, height: 80 } }],
    };
    clock = 1000;
    win.dispatch('resize');
    await settle();
    let stats = controller.stats();
    assert.equal(stats.updateCount, 2);
    assert.equal(stats.lastReason, 'resize');
    const afterResize = stats.lastUpdate!;
    assert.equal(afterResize.eventToReflowMs, 3);
    assert.equal(afterResize.withinFrame, true);
    assert.ok(afterResize.reflowMs <= DYNAMIC_REFLOW_FRAME_BUDGET_MS);
    assert.equal(afterResize.moved, true);
    assert.deepEqual(afterResize.rect, { x: 180, y: 248, width: 160, height: 64 });
    assert.equal(afterResize.placement.edge, 'bottom');
    assert.equal(afterResize.placement.overlapArea, 0);
    assert.equal(occlusionOverlapArea(afterResize.rect, layout.anchor), 0);
    for (const obstacle of layout.obstacles) assert.equal(occlusionOverlapArea(afterResize.rect, obstacle.rect), 0);
    assert.deepEqual(afterResize.previousRect, initial.rect);
    assert.equal(applied, 2);

    layout = {
      ...layout,
      obstacles: [...layout.obstacles, { id: 'loaded-content', rect: { x: 180, y: 242, width: 300, height: 60 } }],
    };
    clock = 2000;
    lastObserver?.fire([{ type: 'childList' }]);
    await settle();
    stats = controller.stats();
    assert.equal(stats.updateCount, 3);
    assert.equal(stats.lastReason, 'mutation');
    const afterMutation = stats.lastUpdate!;
    assert.equal(afterMutation.eventToReflowMs, 3);
    assert.equal(afterMutation.withinFrame, true);
    assert.equal(afterMutation.moved, true);
    assert.deepEqual(afterMutation.rect, { x: 180, y: 68, width: 160, height: 64 });
    assert.equal(afterMutation.placement.edge, 'top');
    assert.equal(afterMutation.placement.overlapArea, 0);
    assert.equal(occlusionOverlapArea(afterMutation.rect, layout.anchor), 0);
    for (const obstacle of layout.obstacles) assert.equal(occlusionOverlapArea(afterMutation.rect, obstacle.rect), 0);
    assert.equal(applied, 3);
  } finally {
    controller.stop();
  }
});

test('dynamic reflow: resizes and mutations coalesce to one microtask and stop detaches listeners', async () => {
  let layout: DynamicReflowLayout = {
    viewport: { width: 1000, height: 600 },
    anchor: { x: 300, y: 200, width: 200, height: 100 },
    obstacles: [],
  };
  const win = new FakeWindow();
  let clock = 0;
  let applied = 0;
  const controller = createDynamicReflowController({
    window: win,
    document: { documentElement: {} },
    mutationObserver: FakeMutationObserver as unknown as DynamicReflowMutationObserverFactory,
    config: { size: { width: 160, height: 64 }, preferredEdges: ['right'] },
    readLayout: () => layout,
    apply: () => { applied += 1; },
    now: () => { clock += 1; return clock; },
  });
  try {
    const initial = controller.start();
    assert.ok(initial);
    assert.equal(win.listenerCount('resize'), 1);
    assert.ok(lastObserver);
    const observer = lastObserver;
    assert.equal(controller.stats().eventCount, 0);

    layout = {
      viewport: { width: 760, height: 520 },
      anchor: { x: 200, y: 100, width: 200, height: 100 },
      obstacles: [],
    };
    clock = 3000;
    win.dispatch('resize');
    observer.fire([]);
    await settle();
    const stats = controller.stats();
    assert.equal(stats.eventCount, 2, 'both events are counted');
    assert.equal(stats.updateCount, 2, 'same-turn events share one reflow');
    assert.equal(stats.lastReason, 'resize');
    assert.equal(applied, 2);
    assert.equal(stats.lastUpdate?.eventToReflowMs, 4);
    assert.equal(stats.lastUpdate?.withinFrame, true);
    assert.equal(stats.lastUpdate?.placement.ok, true);
    assert.deepEqual(stats.lastUpdate?.rect, { x: 408, y: 118, width: 160, height: 64 });

    const beforeSkip = controller.stats().updateCount;
    controller.request('manual');
    await settle();
    assert.equal(controller.stats().updateCount, beforeSkip);
    assert.equal(controller.stats().skippedCount, 1);

    controller.stop();
    assert.equal(win.listenerCount('resize'), 0);
    assert.equal(observer.disconnected, true);
    layout = { ...layout, viewport: { width: 500, height: 400 } };
    win.dispatch('resize');
    observer.fire([]);
    await settle();
    assert.equal(controller.stats().updateCount, beforeSkip);
    assert.equal(applied, 2);
  } finally {
    controller.stop();
  }
});

test('dynamic reflow: invalid layout callback result stays null and stop is idempotent', () => {
  const win = new FakeWindow();
  const controller = createDynamicReflowController({
    window: win,
    document: { documentElement: {} },
    config: { size: { width: 100, height: 30 } },
    readLayout: () => null,
  });
  assert.equal(controller.start(), null);
  assert.equal(controller.flush('manual'), null);
  assert.equal(controller.stats().updateCount, 0);
  controller.stop(); controller.stop();
  assert.equal(win.listenerCount('resize'), 0);
});


test('dynamic reflow: throwing apply leaves state/counters unchanged and next valid reflow commits the consecutive revision', () => {
  let layout: DynamicReflowLayout = {
    viewport: { width: 1000, height: 600 },
    anchor: { x: 300, y: 200, width: 200, height: 100 },
    obstacles: [],
  };
  const win = new FakeWindow();
  let clock = 0;
  let attempts = 0;
  let throwOnApply = false;
  const controller = createDynamicReflowController({
    window: win,
    document: { documentElement: {} },
    config: { size: { width: 160, height: 64 }, preferredEdges: ['right', 'left', 'bottom', 'top'], gap: 8 },
    readLayout: () => layout,
    apply: () => { attempts += 1; if (throwOnApply) throw new Error('host apply rejected'); },
    now: () => { clock += 1; return clock; },
  });
  try {
    const initial = controller.start();
    assert.ok(initial);
    assert.equal(initial.revision, 1);
    const before = controller.stats();
    assert.equal(before.revision, 1);
    assert.equal(before.updateCount, 1);
    assert.equal(before.eventCount, 0);
    assert.equal(attempts, 1);

    layout = { ...layout, anchor: { ...layout.anchor, y: 260 } };
    throwOnApply = true;
    const rejected = controller.flush('manual');
    assert.equal(rejected, null, 'throwing apply returns no accepted update');
    assert.equal(attempts, 2, 'apply was attempted once for the rejected frame');
    const afterThrow = controller.stats();
    assert.deepEqual(afterThrow, before, 'throwing apply must not update any state or counter');
    assert.strictEqual(afterThrow.lastUpdate, before.lastUpdate);
    assert.strictEqual(afterThrow.lastPlacement, before.lastPlacement);
    assert.equal(afterThrow.lastReason, 'initial');

    // The failed placement was not committed as the dedupe signature: the same
    // still-changed layout retries cleanly with exactly the next revision/count.
    throwOnApply = false;
    const recovered = controller.flush('manual');
    assert.ok(recovered, 'next valid reflow must apply after a rejected apply');
    assert.equal(attempts, 3);
    assert.equal(recovered.revision, before.revision + 1);
    const afterRecover = controller.stats();
    assert.equal(afterRecover.revision, before.revision + 1);
    assert.equal(afterRecover.updateCount, before.updateCount + 1);
    assert.equal(afterRecover.lastReason, 'manual');
    assert.strictEqual(afterRecover.lastUpdate, recovered);
    assert.equal(afterRecover.lastUpdate.reason, 'manual');
    assert.equal(afterRecover.skippedCount, before.skippedCount);
    assert.equal(afterRecover.eventCount, before.eventCount);

    // Successful apply did establish the new signature: an immediate repeat is skipped.
    assert.equal(controller.flush('manual'), null);
    assert.equal(controller.stats().skippedCount, before.skippedCount + 1);
    assert.equal(controller.stats().updateCount, before.updateCount + 1);
    assert.equal(controller.stats().revision, before.revision + 1);
  } finally {
    controller.stop();
  }
});
