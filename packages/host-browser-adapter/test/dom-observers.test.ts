import test from 'node:test';
import assert from 'node:assert/strict';
import type { Ref } from '@inframe/core-types';
import {
  BrowserDomObserverAdapter,
  DEFAULT_OBSERVED_ATTRIBUTES,
  DomObserverDriver,
  DomObserverError,
  type BrowserIntersectionObserverCtor,
  type BrowserMutationObserverCtor,
  type BrowserObserverGlobals,
  type BrowserRawIntersectionEntry,
  type BrowserRawMutationRecord,
  type DomBlockNode,
  type DomIntersectionEntry,
  type DomMutationRecord,
  type DomObserverErrorCode,
  type DomObserverIntersectionOptions,
  type DomSnapshot,
  type DomSnapshotDelta,
  type IntersectionObserverHandle,
  type IntersectionObserverOptions,
  type MutationObserverInitLike,
  type ObserverDomPort,
  type ObserverHandle,
  type ObserverScheduleHandle,
  type ObserverScheduler,
} from '../src/index.js';

// ------------------------------------------------------------------ helpers

function block(ref: Ref, overrides: Partial<DomBlockNode> = {}): DomBlockNode {
  return {
    ref,
    selector: `#${ref}`,
    tagName: 'p',
    text: `text ${ref}`,
    rect: { x: 10, y: 20, width: 200, height: 40 },
    ...overrides,
  };
}

function cloneBlock(blockNode: DomBlockNode): DomBlockNode {
  return { ...blockNode, rect: { ...blockNode.rect } };
}

function refs(snapshot: DomSnapshot | null): string[] {
  return snapshot ? snapshot.blocks.map((b) => b.ref) : [];
}

class ManualScheduler implements ObserverScheduler {
  private tasks: { task: () => void; delayMs: number; cancelled: boolean }[] = [];
  scheduleCount = 0;

  schedule(task: () => void, delayMs: number): ObserverScheduleHandle {
    this.scheduleCount += 1;
    const entry = { task, delayMs, cancelled: false };
    this.tasks.push(entry);
    return {
      cancel: () => {
        entry.cancelled = true;
      },
    };
  }

  get pendingCount(): number {
    return this.tasks.filter((t) => !t.cancelled).length;
  }

  get delays(): number[] {
    return this.tasks.filter((t) => !t.cancelled).map((t) => t.delayMs);
  }

  runNext(): boolean {
    const entry = this.tasks.find((t) => !t.cancelled);
    if (!entry) return false;
    entry.cancelled = true;
    this.tasks = this.tasks.filter((t) => t !== entry);
    entry.task();
    return true;
  }
}

class FakePort implements ObserverDomPort {
  readonly root = { kind: 'root' };
  location = { url: 'https://example.com/page', title: 'Page', viewport: { width: 1280, height: 800 } };
  blocks = new Map<Ref, DomBlockNode>();
  mutationCallbacks: ((records: readonly DomMutationRecord[]) => void)[] = [];
  intersectionCallbacks: ((entries: readonly DomIntersectionEntry[]) => void)[] = [];
  mutationInits: MutationObserverInitLike[] = [];
  mutationTargets: unknown[] = [];
  intersectionOptions: IntersectionObserverOptions[] = [];
  observedRefs: Ref[][] = [];
  unobservedRefs: Ref[][] = [];
  mutationDisconnects = 0;
  intersectionDisconnects = 0;
  readFullCalls = 0;
  readBlocksCalls: Ref[][] = [];
  readFullError: Error | null = null;
  readBlocksError: Error | null = null;
  readLocationError: Error | null = null;
  onReadLocation: (() => void) | null = null;

  constructor(initial: DomBlockNode[]) {
    for (const b of initial) this.blocks.set(b.ref, cloneBlock(b));
  }

  readFullSnapshot(generation: number): DomSnapshot {
    this.readFullCalls += 1;
    if (this.readFullError) {
      const err = this.readFullError;
      this.readFullError = null;
      throw err;
    }
    return {
      surfaceId: 'tab_1',
      url: this.location.url,
      title: this.location.title,
      generation,
      viewport: { ...this.location.viewport },
      blocks: [...this.blocks.values()].map(cloneBlock),
    };
  }

  readBlocks(refsToRead: readonly Ref[]): readonly DomBlockNode[] {
    this.readBlocksCalls.push([...refsToRead]);
    if (this.readBlocksError) throw this.readBlocksError;
    const out: DomBlockNode[] = [];
    for (const ref of refsToRead) {
      const found = this.blocks.get(ref);
      if (found) out.push(cloneBlock(found));
    }
    return out;
  }

  readLocation(): { url: string; title: string; viewport: { width: number; height: number } } {
    if (this.onReadLocation) {
      const hook = this.onReadLocation;
      this.onReadLocation = null;
      hook();
    }
    if (this.readLocationError) throw this.readLocationError;
    return { url: this.location.url, title: this.location.title, viewport: { ...this.location.viewport } };
  }

  createMutationObserver(callback: (records: readonly DomMutationRecord[]) => void): ObserverHandle {
    this.mutationCallbacks.push(callback);
    return {
      observe: (target, options) => {
        this.mutationTargets.push(target);
        this.mutationInits.push(options);
      },
      disconnect: () => {
        this.mutationDisconnects += 1;
      },
    };
  }

  createIntersectionObserver(
    callback: (entries: readonly DomIntersectionEntry[]) => void,
    options: IntersectionObserverOptions,
  ): IntersectionObserverHandle {
    this.intersectionCallbacks.push(callback);
    this.intersectionOptions.push(options);
    return {
      observe: (refsToObserve) => {
        this.observedRefs.push([...refsToObserve]);
      },
      unobserve: (refsToUnobserve) => {
        this.unobservedRefs.push([...refsToUnobserve]);
      },
      disconnect: () => {
        this.intersectionDisconnects += 1;
      },
    };
  }

  latestMutation(): (records: readonly DomMutationRecord[]) => void {
    const callback = this.mutationCallbacks[this.mutationCallbacks.length - 1];
    if (!callback) throw new Error('no MutationObserver was created');
    return callback;
  }

  latestIntersection(): (entries: readonly DomIntersectionEntry[]) => void {
    const callback = this.intersectionCallbacks[this.intersectionCallbacks.length - 1];
    if (!callback) throw new Error('no IntersectionObserver was created');
    return callback;
  }

  emitMutations(records: readonly DomMutationRecord[]): void {
    this.latestMutation()(records);
  }

  emitIntersections(entries: readonly DomIntersectionEntry[]): void {
    this.latestIntersection()(entries);
  }
}

type Harness = {
  port: FakePort;
  scheduler: ManualScheduler;
  deltas: { delta: DomSnapshotDelta; snapshot: DomSnapshot }[];
  updates: { refs: string[]; hidden: string[]; generation: number }[];
  errors: { code: DomObserverErrorCode; message: string }[];
  rawErrors: unknown[];
  driver: DomObserverDriver;
};

function createHarness(
  initialBlocks: DomBlockNode[],
  options: {
    attributeFilter?: readonly string[];
    debounceMs?: number;
    intersection?: DomObserverIntersectionOptions | false;
    withScheduler?: boolean;
  } = {},
): Harness {
  const port = new FakePort(initialBlocks);
  const scheduler = new ManualScheduler();
  const harness: Harness = { port, scheduler, deltas: [], updates: [], errors: [], rawErrors: [], driver: null as unknown as DomObserverDriver };
  const driver = new DomObserverDriver({
    port,
    ...(options.attributeFilter === undefined ? {} : { attributeFilter: options.attributeFilter }),
    ...(options.debounceMs === undefined ? {} : { debounceMs: options.debounceMs }),
    ...(options.intersection === undefined ? {} : { intersection: options.intersection }),
    ...(options.withScheduler === false ? {} : { scheduler }),
    onDelta: (delta, snapshot) => {
      harness.deltas.push({ delta, snapshot });
    },
    onIntersections: (update) => {
      harness.updates.push({
        refs: update.entries.map((e) => e.ref),
        hidden: [...update.hiddenRefs].sort(),
        generation: update.generation,
      });
    },
    onError: (error) => {
      harness.rawErrors.push(error);
      harness.errors.push({ code: error.code, message: error.message });
    },
  });
  harness.driver = driver;
  return harness;
}

// ------------------------------------------------------------------ driver tests

test('DomObserverDriver snapshots the document on start and configures both observers', () => {
  const harness = createHarness([block('b1'), block('b2', { tagName: 'button' })]);
  const { port, driver } = harness;

  const initial = driver.start();
  assert.equal(driver.status, 'running');
  assert.equal(initial.generation, 1);
  assert.deepEqual(refs(initial), ['b1', 'b2']);
  assert.equal(port.readFullCalls, 1);

  assert.equal(port.mutationTargets.length, 1);
  assert.equal(port.mutationTargets[0], port.root);
  const init = port.mutationInits[0];
  assert.equal(init.subtree, true);
  assert.equal(init.childList, true);
  assert.equal(init.characterData, true);
  assert.equal(init.attributes, true);
  assert.deepEqual(init.attributeFilter, [...DEFAULT_OBSERVED_ATTRIBUTES]);

  assert.deepEqual(port.intersectionOptions, [{}]);
  assert.deepEqual(port.observedRefs, [['b1', 'b2']]);

  // defensive copies: mutating the returned snapshot does not corrupt driver state
  initial.blocks[0].text = 'mutated';
  assert.equal(driver.snapshot?.blocks[0].text, 'text b1');

  assert.throws(
    () => driver.start(),
    (err: unknown) => err instanceof DomObserverError && err.code === 'DOM_OBSERVER_ALREADY_STARTED',
  );
});

test('DomObserverDriver applies add/update/remove mutations incrementally and re-reads only affected refs', () => {
  const harness = createHarness([block('b1'), block('b2'), block('b3')]);
  const { port, driver } = harness;
  driver.start();

  // b2 vanishes, b1 changes text + rect, b4 is new; b3 stays untouched
  port.blocks.delete('b2');
  port.blocks.set('b1', block('b1', { text: 'updated b1', rect: { x: 15, y: 25, width: 220, height: 44 } }));
  port.blocks.set('b4', block('b4', { tagName: 'h2', text: 'brand new' }));

  port.emitMutations([
    { type: 'childList', addedRefs: ['b4'] },
    { type: 'characterData', targetRef: 'b1' },
    { type: 'childList', removedRefs: ['b2'] },
  ]);
  assert.equal(driver.snapshot?.generation, 1, 'nothing is applied before a flush');
  assert.equal(harness.deltas.length, 0);
  assert.equal(harness.scheduler.pendingCount, 1, 'burst scheduled a single coalesced flush');

  assert.equal(driver.flush(), true);
  assert.equal(harness.scheduler.pendingCount, 0, 'manual flush cancels the scheduled task');
  assert.equal(harness.deltas.length, 1);
  const { delta, snapshot } = harness.deltas[0];
  assert.equal(delta.generation, 2);
  assert.equal(delta.replaceAll, undefined);
  assert.equal(delta.url, undefined);
  assert.deepEqual(delta.added, [block('b4', { tagName: 'h2', text: 'brand new' })]);
  assert.deepEqual(delta.updated, [{ ref: 'b1', patch: { text: 'updated b1', rect: { x: 15, y: 25, width: 220, height: 44 } } }]);
  assert.deepEqual(delta.removed, ['b2']);

  // only the added + dirty refs were re-read; untouched b3 never touched the port
  assert.deepEqual(port.readBlocksCalls, [['b4', 'b1']]);
  assert.equal(snapshot.generation, 2);
  assert.deepEqual(refs(snapshot), ['b1', 'b3', 'b4']);
  assert.equal(snapshot.blocks.find((b) => b.ref === 'b1')?.text, 'updated b1');
  assert.deepEqual(snapshot.blocks.find((b) => b.ref === 'b3'), block('b3'));
  assert.equal(harness.driver.snapshot, snapshot);

  // Intersection observer is told to stop watching the removed ref and watch the new one
  assert.deepEqual(port.unobservedRefs, [['b2']]);
  assert.deepEqual(port.observedRefs, [['b1', 'b2', 'b3'], ['b4']]);
});

test('DomObserverDriver treats an element that vanished before re-read as removed and an unchanged re-read as a no-op', () => {
  const harness = createHarness([block('b1'), block('b2')]);
  const { port, driver } = harness;
  driver.start();

  // b1 mutated twice in the burst but ends up identical to the snapshot -> no delta for it
  port.emitMutations([
    { type: 'attributes', attributeName: 'style', targetRef: 'b1' },
    { type: 'attributes', attributeName: 'class', targetRef: 'b1' },
  ]);
  assert.equal(driver.flush(), false, 'unchanged re-read produces no delta and no callback');
  assert.equal(harness.deltas.length, 0);
  assert.deepEqual(port.readBlocksCalls, [['b1']]);

  // b2 disappeared between the mutation and the re-read
  port.blocks.delete('b2');
  port.emitMutations([{ type: 'characterData', targetRef: 'b2' }]);
  assert.equal(driver.flush(), true);
  assert.deepEqual(harness.deltas[0].delta.removed, ['b2']);
  assert.equal(harness.deltas[0].delta.generation, 2);
});

test('DomObserverDriver coalesces mutation bursts into a single scheduled flush', () => {
  const harness = createHarness([block('b1'), block('b5')], { debounceMs: 25 });
  const { port, scheduler, driver } = harness;
  driver.start();

  port.blocks.set('b4', block('b4', { text: 'v1' }));
  port.emitMutations([{ type: 'childList', addedRefs: ['b4'] }]);
  port.blocks.set('b4', block('b4', { text: 'v2' }));
  port.emitMutations([{ type: 'characterData', targetRef: 'b4' }]);
  port.blocks.delete('b5');
  port.emitMutations([{ type: 'childList', removedRefs: ['b5'] }]);
  // b9 is added and removed again inside the same burst -> net effect is nothing to add
  port.emitMutations([{ type: 'childList', addedRefs: ['b9'] }, { type: 'childList', removedRefs: ['b9'] }]);

  assert.equal(scheduler.pendingCount, 1, 'one coalesced task for the whole burst');
  assert.deepEqual(scheduler.delays, [25]);
  assert.equal(harness.deltas.length, 0, 'debounced: nothing applied synchronously');

  assert.equal(scheduler.runNext(), true);
  assert.equal(harness.deltas.length, 1, 'burst produced exactly one delta');
  const { delta } = harness.deltas[0];
  assert.equal(delta.generation, 2);
  assert.deepEqual(delta.added, [block('b4', { text: 'v2' })]);
  assert.deepEqual(delta.updated, undefined, 'coalesced added + dirty is read once as an add');
  assert.deepEqual(delta.removed, ['b5'], 'b9 was added and removed again inside the burst, so it nets out');
  assert.deepEqual(port.readBlocksCalls, [['b4']], 'b4 is read exactly once with its final content');
  assert.deepEqual(refs(driver.snapshot), ['b1', 'b4']);

  // a later burst schedules a new task, and an immediate flush cancels it
  port.blocks.set('b4', block('b4', { text: 'v3' }));
  port.emitMutations([{ type: 'characterData', targetRef: 'b4' }]);
  assert.equal(scheduler.pendingCount, 1);
  port.blocks.set('b1', block('b1', { text: 'quick' }));
  port.emitMutations([{ type: 'characterData', targetRef: 'b1' }]);
  assert.equal(scheduler.pendingCount, 1);
  assert.equal(driver.flush(), true);
  assert.equal(scheduler.pendingCount, 0);
  assert.equal(harness.deltas.length, 2);
  assert.equal(harness.deltas[1].delta.generation, 3);
  assert.deepEqual(harness.deltas[1].delta.updated, [
    { ref: 'b4', patch: { text: 'v3' } },
    { ref: 'b1', patch: { text: 'quick' } },
  ]);
});

test('DomObserverDriver uses the default scheduler (microtask) when none is injected', async () => {
  const harness = createHarness([block('b1')], { withScheduler: false });
  const { port, driver } = harness;
  driver.start();

  port.blocks.set('b1', block('b1', { text: 'microtask update' }));
  port.emitMutations([{ type: 'characterData', targetRef: 'b1' }]);
  assert.equal(harness.deltas.length, 0, 'default scheduler never flushes synchronously');
  await Promise.resolve();
  assert.equal(harness.deltas.length, 1);
  assert.equal(driver.snapshot?.generation, 2);
  assert.equal(driver.snapshot?.blocks[0].text, 'microtask update');
});

test('DomObserverDriver respects the attribute filter and ignores filtered or unfiltered attributes', () => {
  const harness = createHarness([block('b1')], { attributeFilter: ['style', 'hidden'] });
  const { port, driver } = harness;
  driver.start();
  assert.deepEqual(port.mutationInits[0].attributeFilter, ['style', 'hidden']);

  // 'title' is not in the filter: dropped before scheduling any work
  port.blocks.set('b1', block('b1', { text: 'title changed' }));
  port.emitMutations([{ type: 'attributes', attributeName: 'title', targetRef: 'b1' }]);
  assert.equal(harness.scheduler.pendingCount, 0);
  assert.equal(driver.flush(), false);
  assert.equal(harness.deltas.length, 0);
  assert.equal(port.readBlocksCalls.length, 0);
  assert.equal(harness.errors.length, 0, 'filtered attributes are not errors');

  // 'style' is in the filter and the element geometry changed
  port.blocks.set('b1', block('b1', { rect: { x: 40, y: 50, width: 210, height: 60 } }));
  port.emitMutations([{ type: 'attributes', attributeName: 'style', targetRef: 'b1' }]);
  assert.equal(harness.scheduler.pendingCount, 1);
  assert.equal(driver.flush(), true);
  assert.deepEqual(harness.deltas[0].delta.updated, [
    { ref: 'b1', patch: { rect: { x: 40, y: 50, width: 210, height: 60 } } },
  ]);

  // an attributes record without an attribute name is malformed
  port.emitMutations([{ type: 'attributes', targetRef: 'b1' }]);
  assert.equal(harness.scheduler.pendingCount, 0);
  assert.deepEqual(harness.errors.map((e) => e.code), ['DOM_OBSERVER_INVALID_RECORD']);
});

test('DomObserverDriver keeps generations monotonic and ignores a batch that went stale mid-flush', () => {
  const harness = createHarness([block('b1'), block('b2')]);
  const { port, driver } = harness;
  driver.start();

  // plain consecutive flushes advance the generation by exactly one
  port.blocks.set('b1', block('b1', { text: 'one' }));
  port.emitMutations([{ type: 'characterData', targetRef: 'b1' }]);
  assert.equal(driver.flush(), true);
  assert.equal(harness.deltas[0].delta.generation, 2);
  port.blocks.set('b2', block('b2', { text: 'two' }));
  port.emitMutations([{ type: 'characterData', targetRef: 'b2' }]);
  assert.equal(driver.flush(), true);
  assert.equal(harness.deltas[1].delta.generation, 3);

  // A second batch arrives and is applied while the first flush is still reading the location;
  // the first flush then holds a delta for an already superseded generation and must be dropped.
  port.blocks.set('b1', block('b1', { text: 'outer batch' }));
  port.blocks.set('b2', block('b2', { text: 'outer batch b2' }));
  port.emitMutations([
    { type: 'characterData', targetRef: 'b1' },
    { type: 'characterData', targetRef: 'b2' },
  ]);
  let nestedResult: boolean | null = null;
  port.onReadLocation = () => {
    port.blocks.set('b2', block('b2', { text: 'inner batch' }));
    port.emitMutations([{ type: 'characterData', targetRef: 'b2' }]);
    nestedResult = driver.flush();
  };
  assert.equal(driver.flush(), false, 'outer batch is stale after the nested flush applied generation 4');
  assert.equal(nestedResult, true);
  assert.equal(harness.deltas.length, 3, 'only the nested delta was emitted');
  assert.equal(harness.deltas[2].delta.generation, 4);
  assert.deepEqual(harness.deltas[2].delta.updated, [{ ref: 'b2', patch: { text: 'inner batch' } }]);
  assert.equal(driver.snapshot?.generation, 4);
  assert.equal(driver.snapshot?.blocks.find((b) => b.ref === 'b2')?.text, 'inner batch');
  assert.equal(driver.snapshot?.blocks.find((b) => b.ref === 'b1')?.text, 'one', 'stale outer update was not applied');
  assert.equal(harness.errors.length, 0, 'a stale generation is ignored silently, not an error');

  // the next mutation is applied on top of the nested generation
  port.blocks.set('b1', block('b1', { text: 'after stale' }));
  port.emitMutations([{ type: 'characterData', targetRef: 'b1' }]);
  assert.equal(driver.flush(), true);
  assert.equal(harness.deltas[3].delta.generation, 5);
  assert.equal(driver.snapshot?.blocks.find((b) => b.ref === 'b1')?.text, 'after stale');
});

test('DomObserverDriver rebuilds the snapshot with a replaceAll delta when the URL changes', () => {
  const harness = createHarness([block('b1'), block('b2')]);
  const { port, driver } = harness;
  driver.start();
  port.emitIntersections([{ ref: 'b1', isIntersecting: true }]);

  port.location = { url: 'https://example.com/next', title: 'Next', viewport: { width: 1024, height: 640 } };
  port.blocks.clear();
  port.blocks.set('n1', block('n1', { tagName: 'h1', text: 'Next page', selector: 'h1' }));
  port.blocks.set('n2', block('n2', { text: 'second', selector: 'h1' }));
  port.emitMutations([{ type: 'characterData', targetRef: 'b1' }]);

  assert.equal(driver.flush(), true);
  const { delta, snapshot } = harness.deltas[0];
  assert.equal(delta.generation, 2);
  assert.equal(delta.replaceAll, true);
  assert.equal(delta.url, 'https://example.com/next');
  assert.equal(delta.title, 'Next');
  assert.deepEqual(delta.viewport, { width: 1024, height: 640 });
  assert.deepEqual(refs({ ...snapshot, blocks: [...(delta.added ?? [])] }), ['n1', 'n2']);
  assert.equal(delta.updated, undefined, 'mutation bookkeeping from the old URL is discarded');
  assert.deepEqual(refs(snapshot), ['n1', 'n2']);
  assert.equal(snapshot.url, 'https://example.com/next');
  assert.equal(snapshot.generation, 2);
  assert.deepEqual(port.unobservedRefs, [['b1', 'b2']]);
  assert.deepEqual(port.observedRefs, [['b1', 'b2'], ['n1', 'n2']]);
  assert.equal(driver.getVisibility('b1'), null, 'visibility of the old document is dropped');

  // title / viewport changes alone also produce a generation bump without replaceAll
  port.location.title = 'Next (edited)';
  port.location.viewport = { width: 1000, height: 600 };
  assert.equal(driver.flush(), true);
  const second = harness.deltas[1].delta;
  assert.equal(second.generation, 3);
  assert.equal(second.replaceAll, undefined);
  assert.equal(second.title, 'Next (edited)');
  assert.deepEqual(second.viewport, { width: 1000, height: 600 });
  assert.equal(second.added, undefined);
  assert.equal(second.updated, undefined);
  assert.equal(second.removed, undefined);
  assert.deepEqual(refs(driver.snapshot), ['n1', 'n2']);

  // nothing changed -> nothing to flush
  assert.equal(driver.flush(), false);
  assert.equal(harness.deltas.length, 2);
});

test('DomObserverDriver marks non-intersecting elements hidden and emits intersection updates', () => {
  const harness = createHarness([block('b1'), block('b2'), block('b3')]);
  const { port, driver } = harness;
  driver.start();

  port.emitIntersections([
    { ref: 'b1', isIntersecting: true },
    { ref: 'b2', isIntersecting: false },
    { ref: 'b3', isIntersecting: true, intersectionRatio: 0 },
    { ref: 'unknown', isIntersecting: false },
  ]);
  assert.equal(harness.updates.length, 1);
  assert.deepEqual(harness.updates[0], { refs: ['b1', 'b2', 'b3'], hidden: ['b2', 'b3'], generation: 1 });
  assert.deepEqual(driver.getVisibility('b1'), {
    ref: 'b1',
    isIntersecting: true,
    intersectionRatio: 1,
    hidden: false,
    generation: 1,
  });
  assert.deepEqual(driver.getVisibility('b2'), {
    ref: 'b2',
    isIntersecting: false,
    intersectionRatio: 0,
    hidden: true,
    generation: 1,
  });
  assert.equal(driver.isHidden('b1'), false);
  assert.equal(driver.isHidden('b2'), true);
  assert.equal(driver.isHidden('b3'), true);
  assert.deepEqual([...driver.hiddenRefs].sort(), ['b2', 'b3']);
  assert.deepEqual(driver.visibleBlocks().map((b) => b.ref), ['b1']);

  // identical entries produce no callback
  port.emitIntersections([
    { ref: 'b1', isIntersecting: true, intersectionRatio: 1 },
    { ref: 'b2', isIntersecting: false },
  ]);
  assert.equal(harness.updates.length, 1);

  // b2 scrolls back into view; b3 only changes ratio
  port.emitIntersections([
    { ref: 'b2', isIntersecting: true, intersectionRatio: 0.6 },
    { ref: 'b3', isIntersecting: true, intersectionRatio: 0.25 },
  ]);
  assert.equal(harness.updates.length, 2);
  assert.deepEqual(harness.updates[1], { refs: ['b2', 'b3'], hidden: [], generation: 1 });
  assert.deepEqual(driver.visibleBlocks().map((b) => b.ref), ['b1', 'b2', 'b3']);
  assert.equal(driver.getVisibility('b2')?.intersectionRatio, 0.6);

  // clamps out-of-range ratios; elements without a visibility report stay visible
  port.blocks.set('b4', block('b4'));
  port.emitMutations([{ type: 'childList', addedRefs: ['b4'] }]);
  assert.equal(driver.flush(), true);
  assert.equal(driver.isHidden('b4'), false);
  assert.equal(harness.updates.length, 2, 'a new unknown element is not reported hidden');
  port.emitIntersections([{ ref: 'b4', isIntersecting: true, intersectionRatio: 5 }]);
  assert.equal(driver.getVisibility('b4')?.intersectionRatio, 1);

  // a hidden element that disappears takes its visibility record with it
  port.emitIntersections([{ ref: 'b1', isIntersecting: false }]);
  assert.deepEqual([...driver.hiddenRefs].sort(), ['b1']);
  port.blocks.delete('b1');
  port.emitMutations([{ type: 'childList', removedRefs: ['b1'] }]);
  assert.equal(driver.flush(), true);
  assert.equal(driver.getVisibility('b1'), null);
  assert.deepEqual([...driver.hiddenRefs], []);
  assert.deepEqual(port.unobservedRefs, [['b1']]);
});

test('DomObserverDriver can disable intersection observation', () => {
  const harness = createHarness([block('b1')], { intersection: false });
  const { port, driver } = harness;
  driver.start();
  assert.equal(port.intersectionCallbacks.length, 0);
  assert.deepEqual(port.observedRefs, []);
  port.emitMutations([{ type: 'characterData', targetRef: 'b1' }]);
  assert.equal(driver.flush(), false);
  assert.equal(port.intersectionDisconnects, 0);
  driver.stop();
});

test('DomObserverDriver pause disconnects observers, drops pending work and ignores stale callbacks; resume re-syncs', () => {
  const harness = createHarness([block('b1'), block('b2')]);
  const { port, driver } = harness;
  driver.start();
  const firstMutationCallback = port.mutationCallbacks[0];
  const firstIntersectionCallback = port.intersectionCallbacks[0];

  port.blocks.set('b1', block('b1', { text: 'pending before pause' }));
  port.emitMutations([{ type: 'characterData', targetRef: 'b1' }]);
  assert.equal(harness.scheduler.pendingCount, 1);

  driver.pause();
  assert.equal(driver.status, 'paused');
  assert.equal(port.mutationDisconnects, 1);
  assert.equal(port.intersectionDisconnects, 1);
  assert.equal(harness.scheduler.pendingCount, 0, 'scheduled flush was cancelled');
  assert.equal(driver.flush(), false, 'flush is a no-op while paused');
  assert.equal(harness.deltas.length, 0, 'pending batch was dropped, not flushed');

  // late callbacks from the disconnected observers are ignored
  firstMutationCallback([{ type: 'childList', addedRefs: ['b2'] }]);
  firstIntersectionCallback([{ ref: 'b1', isIntersecting: false }]);
  assert.equal(harness.deltas.length, 0);
  assert.equal(harness.updates.length, 0);
  assert.equal(harness.scheduler.pendingCount, 0);

  // the document keeps changing while paused
  port.blocks.delete('b2');
  port.blocks.set('b1', block('b1', { text: 'changed while paused' }));
  port.blocks.set('b9', block('b9', { text: 'added while paused' }));
  port.location.title = 'Paused title';

  assert.equal(driver.resume(), true);
  assert.equal(driver.status, 'running');
  assert.equal(harness.deltas.length, 1);
  const catchUp = harness.deltas[0].delta;
  assert.equal(catchUp.replaceAll, true);
  assert.equal(catchUp.generation, 2);
  assert.equal(catchUp.title, 'Paused title');
  assert.deepEqual(catchUp.added?.map((b) => b.ref), ['b1', 'b9']);
  assert.deepEqual(refs(driver.snapshot), ['b1', 'b9']);
  assert.equal(driver.snapshot?.blocks.find((b) => b.ref === 'b1')?.text, 'changed while paused');
  assert.equal(port.mutationCallbacks.length, 2, 'resume created a fresh MutationObserver');
  assert.equal(port.intersectionCallbacks.length, 2, 'resume created a fresh IntersectionObserver');
  assert.deepEqual(port.unobservedRefs, [], 'the paused observer was disconnected, not unobserved one by one');
  assert.deepEqual(port.observedRefs[port.observedRefs.length - 1], ['b1', 'b9'], 'the fresh IntersectionObserver observes every current ref');

  // the fresh observers drive incremental updates again
  port.blocks.set('b9', block('b9', { text: 'resumed update' }));
  port.emitMutations([{ type: 'characterData', targetRef: 'b9' }]);
  assert.equal(harness.scheduler.pendingCount, 1);
  assert.equal(harness.deltas.length, 1, 'not flushed yet');
  assert.equal(harness.scheduler.runNext(), true);
  assert.equal(harness.deltas.length, 2);
  assert.equal(harness.deltas[1].delta.generation, 3);
  assert.deepEqual(harness.deltas[1].delta.updated, [{ ref: 'b9', patch: { text: 'resumed update' } }]);

  // the old callbacks are still inert after resume
  firstMutationCallback([{ type: 'characterData', targetRef: 'b1' }]);
  firstIntersectionCallback([{ ref: 'b1', isIntersecting: false }]);
  assert.equal(harness.scheduler.pendingCount, 0);
  assert.equal(harness.updates.length, 0);
});

test('DomObserverDriver resume emits nothing when the document did not change and stays paused on failure', () => {
  const harness = createHarness([block('b1')]);
  const { port, driver } = harness;
  driver.start();

  driver.pause();
  assert.equal(driver.resume(), true);
  assert.equal(harness.deltas.length, 0, 'no catch-up delta when nothing changed');
  assert.equal(driver.status, 'running');
  assert.equal(driver.resume(), true, 'resume while running is a harmless no-op');

  driver.pause();
  port.readFullError = new Error('document unavailable');
  assert.equal(driver.resume(), false);
  assert.equal(driver.status, 'paused', 'a failed resume leaves the driver paused');
  assert.deepEqual(harness.errors.map((e) => e.code), ['DOM_OBSERVER_PORT_ERROR']);
  assert.equal(port.mutationCallbacks.length, 2, 'no new observer was attached on the failed attempt');

  assert.equal(driver.resume(), true, 'retry succeeds');
  assert.equal(driver.status, 'running');
  port.emitMutations([{ type: 'characterData', targetRef: 'b1' }]);
  assert.equal(driver.flush(), false, 'nothing pending yet');
  port.blocks.set('b1', block('b1', { text: 'after retry' }));
  port.emitMutations([{ type: 'characterData', targetRef: 'b1' }]);
  assert.equal(driver.flush(), true);
  assert.equal(driver.snapshot?.blocks[0].text, 'after retry');
});

test('DomObserverDriver stop disconnects both observers, ignores late callbacks and allows a clean restart', () => {
  const harness = createHarness([block('b1')]);
  const { port, driver } = harness;
  driver.start();
  const staleMutation = port.mutationCallbacks[0];
  const staleIntersection = port.intersectionCallbacks[0];

  port.blocks.set('b1', block('b1', { text: 'pending at stop' }));
  port.emitMutations([{ type: 'characterData', targetRef: 'b1' }]);
  assert.equal(harness.scheduler.pendingCount, 1);

  driver.stop();
  assert.equal(driver.status, 'stopped');
  assert.equal(port.mutationDisconnects, 1);
  assert.equal(port.intersectionDisconnects, 1);
  assert.equal(harness.scheduler.pendingCount, 0);
  assert.equal(driver.flush(), false);
  assert.equal(driver.snapshot?.generation, 1, 'the last snapshot stays readable after stop');

  staleMutation([{ type: 'childList', addedRefs: ['b2'] }]);
  staleIntersection([{ ref: 'b1', isIntersecting: false }]);
  assert.equal(harness.deltas.length, 0);
  assert.equal(harness.updates.length, 0);
  assert.equal(harness.scheduler.pendingCount, 0);

  driver.stop();
  driver.pause();
  assert.equal(driver.status, 'stopped');
  assert.equal(port.mutationDisconnects, 1, 'repeated stop does not disconnect twice');

  // restart: fresh session + snapshot from the current document
  port.blocks.set('b1', block('b1', { text: 'restarted' }));
  port.blocks.set('b2', block('b2'));
  const restarted = driver.start();
  assert.equal(driver.status, 'running');
  assert.equal(restarted.generation, 1);
  assert.deepEqual(refs(restarted), ['b1', 'b2']);
  assert.equal(harness.deltas.length, 0, 'restart does not emit a delta for the initial snapshot');

  // callbacks from the previous run stay inert, even while the driver is running again
  staleMutation([{ type: 'characterData', targetRef: 'b2' }]);
  staleIntersection([{ ref: 'b2', isIntersecting: false }]);
  assert.equal(harness.scheduler.pendingCount, 0);
  assert.equal(harness.updates.length, 0);

  // new callbacks work
  port.blocks.set('b2', block('b2', { text: 'fresh session' }));
  port.emitMutations([{ type: 'characterData', targetRef: 'b2' }]);
  assert.equal(driver.flush(), true);
  assert.equal(harness.deltas.length, 1);
  assert.equal(driver.snapshot?.blocks[1].text, 'fresh session');
});

test('DomObserverDriver ignores and reports malformed mutation and intersection batches without throwing', () => {
  const harness = createHarness([block('b1')]);
  const { port, driver } = harness;
  driver.start();

  const junkRecords: unknown[] = [
    null,
    42,
    'childList',
    {},
    { type: 'bogus' },
    { type: 'attributes' },
    { type: 'attributes', attributeName: '' },
    { type: 'childList', addedRefs: 'b3' },
    { type: 'childList', removedRefs: { length: 1 } },
    { type: 'childList', targetRef: 7 },
  ];
  assert.doesNotThrow(() => {
    port.latestMutation()(junkRecords as unknown as readonly DomMutationRecord[]);
  });
  assert.equal(harness.errors.length, junkRecords.length);
  assert.ok(harness.errors.every((e) => e.code === 'DOM_OBSERVER_INVALID_RECORD'));
  assert.equal(harness.scheduler.pendingCount, 0, 'malformed records schedule nothing');
  assert.equal(driver.flush(), false);

  // non-array batch from a broken adapter
  assert.doesNotThrow(() => port.latestMutation()(null as unknown as readonly DomMutationRecord[]));
  assert.doesNotThrow(() => port.latestIntersection()('nope' as unknown as readonly DomIntersectionEntry[]));
  assert.equal(harness.errors[harness.errors.length - 2].code, 'DOM_OBSERVER_INVALID_RECORD');
  assert.equal(harness.errors[harness.errors.length - 1].code, 'DOM_OBSERVER_INVALID_RECORD');

  // invalid entries inside an otherwise valid ref list are skipped, the rest of the batch still applies
  port.blocks.set('b3', block('b3'));
  assert.doesNotThrow(() => {
    port.latestMutation()(
      [{ type: 'childList', addedRefs: [null, 5, '', 'b3'] }, { type: 'characterData', dirtyRefs: 'oops' }] as unknown as readonly DomMutationRecord[],
    );
  });
  assert.equal(driver.flush(), true);
  assert.deepEqual(refs(driver.snapshot), ['b1', 'b3']);

  // intersection junk is ignored per entry
  assert.doesNotThrow(() => {
    port.latestIntersection()(
      [null, {}, { ref: '' }, { ref: 'ghost', isIntersecting: false }, { ref: 'b1', isIntersecting: 'yes' }] as unknown as readonly DomIntersectionEntry[],
    );
  });
  assert.equal(driver.isHidden('b1'), true, 'non-boolean isIntersecting fails closed to hidden');
  assert.equal(driver.getVisibility('ghost'), null);
  assert.equal(harness.updates.length, 1);
});

test('DomObserverDriver surfaces callback, scheduler and port failures through onError instead of throwing', () => {
  const port = new FakePort([block('b1')]);
  const scheduler = new ManualScheduler();
  const errors: DomObserverError[] = [];
  let deltaCalls = 0;
  let intersectionCalls = 0;
  let throwFromErrorSink = true;
  const driver = new DomObserverDriver({
    port,
    scheduler,
    onDelta: () => {
      deltaCalls += 1;
      throw new Error('delta consumer exploded');
    },
    onIntersections: () => {
      intersectionCalls += 1;
      throw new Error('intersection consumer exploded');
    },
    onError: (error) => {
      errors.push(error);
      if (throwFromErrorSink) throw new Error('sink exploded');
    },
  });
  driver.start();

  // onDelta throws -> reported, flush still reports applied, onError throwing does not escape
  port.blocks.set('b1', block('b1', { text: 'next' }));
  port.emitMutations([{ type: 'characterData', targetRef: 'b1' }]);
  assert.doesNotThrow(() => {
    assert.equal(driver.flush(), true);
  });
  assert.equal(deltaCalls, 1);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'DOM_OBSERVER_CALLBACK_ERROR');
  assert.match(errors[0].message, /delta consumer exploded/);
  assert.equal(driver.snapshot?.generation, 2, 'snapshot was still updated');

  // onIntersections throws -> reported
  assert.doesNotThrow(() => {
    port.emitIntersections([{ ref: 'b1', isIntersecting: false }]);
  });
  assert.equal(intersectionCalls, 1);
  assert.equal(errors.length, 2);
  assert.equal(errors[1].code, 'DOM_OBSERVER_CALLBACK_ERROR');
  assert.match(errors[1].message, /intersection consumer exploded/);

  // readBlocks failure -> flush reports and returns false without crashing
  port.blocks.set('b1', block('b1', { text: 'unlucky' }));
  port.emitMutations([{ type: 'characterData', targetRef: 'b1' }]);
  port.readBlocksError = new Error('readBlocks exploded');
  assert.doesNotThrow(() => {
    assert.equal(driver.flush(), false);
  });
  assert.equal(errors[errors.length - 1].code, 'DOM_OBSERVER_PORT_ERROR');
  assert.match(errors[errors.length - 1].message, /readBlocks exploded/);
  port.readBlocksError = null;
  assert.equal(driver.snapshot?.generation, 2, 'failed flush did not bump the generation');

  // readLocation failure -> reported, pending mutation batch is still applied without location info
  port.emitMutations([{ type: 'characterData', targetRef: 'b1' }]);
  port.readLocationError = new Error('location exploded');
  const errorsBefore = errors.length;
  assert.equal(driver.flush(), true);
  assert.equal(errors[errorsBefore].code, 'DOM_OBSERVER_PORT_ERROR');
  assert.equal(driver.snapshot?.generation, 3);
  assert.equal(driver.snapshot?.blocks[0].text, 'unlucky');
  port.readLocationError = null;

  // scheduler.schedule failure -> reported, nothing throws out of the observer callback, manual flush still works
  const originalSchedule = scheduler.schedule.bind(scheduler);
  scheduler.schedule = () => {
    throw new Error('scheduler exploded');
  };
  port.blocks.set('b1', block('b1', { text: 'scheduled failure' }));
  assert.doesNotThrow(() => {
    port.emitMutations([{ type: 'characterData', targetRef: 'b1' }]);
  });
  assert.equal(errors[errors.length - 1].code, 'DOM_OBSERVER_PORT_ERROR');
  assert.match(errors[errors.length - 1].message, /scheduler exploded/);
  assert.equal(driver.flush(), true, 'pending batch survived the scheduler failure');
  assert.equal(driver.snapshot?.blocks[0].text, 'scheduled failure');

  // scheduler returning an invalid handle -> reported, pending batch still flushable
  scheduler.schedule = () => ({}) as unknown as ObserverScheduleHandle;
  port.blocks.set('b1', block('b1', { text: 'bad handle' }));
  assert.doesNotThrow(() => {
    port.emitMutations([{ type: 'characterData', targetRef: 'b1' }]);
  });
  assert.equal(errors[errors.length - 1].code, 'DOM_OBSERVER_PORT_ERROR');
  assert.match(errors[errors.length - 1].message, /invalid handle/);
  scheduler.schedule = originalSchedule;
  assert.equal(driver.flush(), true);
  assert.equal(driver.snapshot?.blocks[0].text, 'bad handle');

  // disconnect failure during stop -> reported, not thrown, both observers still attempted
  const throwingPort: ObserverDomPort = {
    root: null,
    readFullSnapshot: (generation) => ({ surfaceId: 'tab_1', url: 'u', title: 't', generation, viewport: { width: 10, height: 10 }, blocks: [block('b1')] }),
    readBlocks: () => [],
    readLocation: () => ({ url: 'u', title: 't', viewport: { width: 10, height: 10 } }),
    createMutationObserver: () => ({
      observe: () => {},
      disconnect: () => {
        throw new Error('mutation disconnect failed');
      },
    }),
    createIntersectionObserver: () => ({
      observe: () => {},
      unobserve: () => {},
      disconnect: () => {
        throw new Error('intersection disconnect failed');
      },
    }),
  };
  const stopErrors: DomObserverError[] = [];
  const stopDriver = new DomObserverDriver({ port: throwingPort, scheduler: new ManualScheduler(), onError: (e) => stopErrors.push(e) });
  stopDriver.start();
  assert.doesNotThrow(() => stopDriver.stop());
  assert.equal(stopDriver.status, 'stopped');
  assert.deepEqual(stopErrors.map((e) => e.code), ['DOM_OBSERVER_PORT_ERROR', 'DOM_OBSERVER_PORT_ERROR']);
  assert.match(stopErrors[0].message, /mutation disconnect failed/);
  assert.match(stopErrors[1].message, /intersection disconnect failed/);
});

test('DomObserverDriver validates options and wraps start-up port failures in typed errors', () => {
  const port = new FakePort([block('b1')]);
  const invalidOptions: unknown[] = [
    null,
    {},
    { port: { createMutationObserver: () => null } },
    { port, attributeFilter: 'style' },
    { port, attributeFilter: [''] },
    { port, debounceMs: -1 },
    { port, debounceMs: Number.NaN },
    { port, scheduler: {} },
    { port, intersection: true },
    { port, intersection: { threshold: 2 } },
    { port, intersection: { threshold: [] } },
    { port, onDelta: 'nope' },
  ];
  for (const options of invalidOptions) {
    assert.throws(
      () => new DomObserverDriver(options as never),
      (err: unknown) => err instanceof DomObserverError && err.code === 'DOM_OBSERVER_INVALID_OPTIONS',
    );
  }

  // start failure: readFullSnapshot throws -> PORT_ERROR, driver remains idle and can be started again
  const driver = new DomObserverDriver({ port, scheduler: new ManualScheduler() });
  port.readFullError = new Error('no document');
  assert.throws(
    () => driver.start(),
    (err: unknown) => err instanceof DomObserverError && err.code === 'DOM_OBSERVER_PORT_ERROR' && /no document/.test(err.message),
  );
  assert.equal(driver.status, 'idle');
  assert.equal(driver.snapshot, null);
  assert.equal(port.mutationCallbacks.length, 0, 'no observer was attached on the failed start');
  assert.equal(driver.start().generation, 1);
  assert.equal(driver.status, 'running');
  driver.stop();

  // port returning a malformed snapshot
  const badPort: ObserverDomPort = {
    root: null,
    readFullSnapshot: () => ({ surfaceId: '', url: '', title: '', generation: 1, viewport: { width: 0, height: 0 }, blocks: [] }),
    readBlocks: () => [],
    readLocation: () => ({ url: '', title: '', viewport: { width: 0, height: 0 } }),
    createMutationObserver: () => ({ observe: () => {}, disconnect: () => {} }),
    createIntersectionObserver: () => ({ observe: () => {}, unobserve: () => {}, disconnect: () => {} }),
  };
  const strictDriver = new DomObserverDriver({ port: badPort, scheduler: new ManualScheduler() });
  assert.throws(
    () => strictDriver.start(),
    (err: unknown) => err instanceof DomObserverError && err.code === 'DOM_OBSERVER_PORT_ERROR' && /malformed snapshot/.test(err.message),
  );

  // custom root override is handed to the observer; custom debounce + intersection options are forwarded
  const customPort = new FakePort([block('b1')]);
  const customScheduler = new ManualScheduler();
  const customDriver = new DomObserverDriver({
    port: customPort,
    scheduler: customScheduler,
    debounceMs: 40,
    attributeFilter: ['class'],
    intersection: { rootMargin: '10px', threshold: [0, 0.5] },
  });
  const customRoot = { custom: true };
  customDriver.start(customRoot);
  assert.equal(customPort.mutationTargets[0], customRoot);
  assert.deepEqual(customPort.mutationInits[0].attributeFilter, ['class']);
  assert.deepEqual(customPort.intersectionOptions[0], { rootMargin: '10px', threshold: [0, 0.5] });
  customPort.blocks.set('b1', block('b1', { text: 'later' }));
  customPort.emitMutations([{ type: 'attributes', attributeName: 'class', targetRef: 'b1' }]);
  assert.deepEqual(customScheduler.delays, [40]);
  customScheduler.runNext();
  assert.equal(customDriver.snapshot?.blocks[0].text, 'later');
});

test('DomObserverDriver succeeds when IntersectionObserver setup fails and reports the failure via onError', () => {
  const port = new FakePort([block('b1')]);
  const failures: DomObserverError[] = [];
  const intersectionPort: ObserverDomPort = {
    root: port.root,
    createMutationObserver: (callback) => port.createMutationObserver(callback),
    readFullSnapshot: (generation) => port.readFullSnapshot(generation),
    readBlocks: (refsToRead) => port.readBlocks(refsToRead),
    readLocation: () => port.readLocation(),
    createIntersectionObserver: () => {
      throw new DomObserverError('DOM_OBSERVER_BACKEND_MISSING', 'IntersectionObserver is not available');
    },
  };
  const driver = new DomObserverDriver({ port: intersectionPort, scheduler: new ManualScheduler(), onError: (e) => failures.push(e) });
  const snapshot = driver.start();
  assert.equal(snapshot.generation, 1);
  assert.equal(driver.status, 'running');
  assert.equal(failures.length, 1);
  assert.equal(failures[0].code, 'DOM_OBSERVER_BACKEND_MISSING');
  assert.equal(port.intersectionCallbacks.length, 0);

  // mutations still work without intersection metadata
  port.blocks.set('b1', block('b1', { text: 'mutated' }));
  port.emitMutations([{ type: 'characterData', targetRef: 'b1' }]);
  assert.equal(driver.flush(), true);
  assert.equal(driver.snapshot?.blocks[0].text, 'mutated');
  assert.deepEqual([...driver.hiddenRefs], []);
  driver.stop();
});

test('DomObserverDriver catches a MutationObserver whose observe() throws and disconnects it', () => {
  const port = new FakePort([block('b1')]);
  let disconnectCalls = 0;
  const brokenPort: ObserverDomPort = {
    root: port.root,
    readFullSnapshot: (generation) => port.readFullSnapshot(generation),
    readBlocks: (refsToRead) => port.readBlocks(refsToRead),
    readLocation: () => port.readLocation(),
    createIntersectionObserver: (callback, options) => port.createIntersectionObserver(callback, options),
    createMutationObserver: () => ({
      observe: () => {
        throw new Error('observe refused');
      },
      disconnect: () => {
        disconnectCalls += 1;
      },
    }),
  };
  const errors: DomObserverError[] = [];
  const driver = new DomObserverDriver({ port: brokenPort, scheduler: new ManualScheduler(), onError: (e) => errors.push(e) });
  assert.throws(
    () => driver.start(),
    (err: unknown) => err instanceof DomObserverError && err.code === 'DOM_OBSERVER_PORT_ERROR' && /observe refused/.test(err.message),
  );
  assert.equal(disconnectCalls, 1);
  assert.equal(driver.status, 'idle');
  assert.equal(port.intersectionCallbacks.length, 0, 'intersection observer was not attached');
  assert.equal(errors.length, 0);
});

// ------------------------------------------------------------------ browser adapter tests

class FakeDomNode {
  tagName: string;
  id = '';
  textContent: string;
  isConnected = true;
  parentElement: FakeDomNode | null = null;
  attributes = new Map<string, string>();
  rect: { x: number; y: number; width: number; height: number };
  children: FakeDomNode[] = [];
  isBlockCandidate = true;

  constructor(tagName: string, id: string, text: string, rect: { x: number; y: number; width: number; height: number }) {
    this.tagName = tagName;
    this.id = id;
    this.textContent = text;
    this.rect = rect;
  }

  getAttribute(name: string): string | null {
    if (name === 'id' && this.id.length > 0) return this.id;
    return this.attributes.get(name) ?? null;
  }

  matches(selector: string): boolean {
    const attributeOnly = /^\[([A-Za-z0-9_-]+)\]$/.exec(selector);
    if (attributeOnly) return this.attributes.has(attributeOnly[1]);
    return this.isBlockCandidate;
  }

  closest(selector: string): FakeDomNode | null {
    let current: FakeDomNode | null = this;
    while (current) {
      if (current.matches(selector)) return current;
      current = current.parentElement;
    }
    return null;
  }

  getBoundingClientRect() {
    return { ...this.rect };
  }

  querySelectorAll(selector: string): FakeDomNode[] {
    const out: FakeDomNode[] = [];
    const visit = (node: FakeDomNode): void => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child);
        visit(child);
      }
    };
    visit(this);
    return out;
  }

  append(child: FakeDomNode): void {
    child.parentElement = this;
    child.isConnected = true;
    this.children.push(child);
  }

  detach(child: FakeDomNode): void {
    this.children = this.children.filter((c) => c !== child);
    child.parentElement = null;
    child.isConnected = false;
  }
}

type FakeObserverEnv = {
  docElement: FakeDomNode;
  body: FakeDomNode;
  document: BrowserObserverGlobals['document'] & { title: string; location: { href: string } };
  globals: BrowserObserverGlobals;
  mutationInstances: FakeMutationObserver[];
  intersectionInstances: FakeIntersectionObserver[];
};

class FakeMutationObserver {
  readonly observed: { target: unknown; options?: unknown }[] = [];
  disconnectCount = 0;

  constructor(readonly callback: (records: readonly BrowserRawMutationRecord[], observer: unknown) => void) {}

  observe(target: unknown, options?: unknown): void {
    this.observed.push({ target, options });
  }

  disconnect(): void {
    this.disconnectCount += 1;
  }

  emit(records: readonly BrowserRawMutationRecord[]): void {
    this.callback(records, this);
  }
}

class FakeIntersectionObserver {
  readonly observed: unknown[] = [];
  readonly unobserved: unknown[] = [];
  disconnectCount = 0;

  constructor(
    readonly callback: (entries: readonly BrowserRawIntersectionEntry[], observer: unknown) => void,
    readonly options?: unknown,
  ) {}

  observe(target: unknown): void {
    this.observed.push(target);
  }

  unobserve(target: unknown): void {
    this.unobserved.push(target);
  }

  disconnect(): void {
    this.disconnectCount += 1;
  }

  emit(entries: readonly BrowserRawIntersectionEntry[]): void {
    this.callback(entries, this);
  }
}

function createFakeObserverEnv(nodes: FakeDomNode[], options: { withIntersection?: boolean; withMutation?: boolean } = {}): FakeObserverEnv {
  const docElement = new FakeDomNode('HTML', '', '', { x: 0, y: 0, width: 1280, height: 800 });
  const body = new FakeDomNode('BODY', '', '', { x: 0, y: 0, width: 1280, height: 800 });
  body.isBlockCandidate = false;
  docElement.append(body);
  for (const node of nodes) body.append(node);

  const mutationInstances: FakeMutationObserver[] = [];
  const intersectionInstances: FakeIntersectionObserver[] = [];

  const document = {
    title: 'Fake Page',
    location: { href: 'https://example.com/fake' },
    documentElement: docElement,
    body,
    querySelectorAll: (selector: string): FakeDomNode[] => {
      const out: FakeDomNode[] = [];
      const visit = (node: FakeDomNode): void => {
        for (const child of node.children) {
          if (child.matches(selector)) out.push(child);
          visit(child);
        }
      };
      visit(docElement);
      return out;
    },
  };

  const globals: BrowserObserverGlobals = {
    document: document as unknown as BrowserObserverGlobals['document'],
    innerWidth: 1280,
    innerHeight: 800,
    ...(options.withMutation === false
      ? {}
      : {
          MutationObserver: class extends FakeMutationObserver {
            constructor(callback: (records: readonly BrowserRawMutationRecord[], observer: unknown) => void) {
              super(callback);
              mutationInstances.push(this);
            }
          } as unknown as BrowserMutationObserverCtor,
        }),
    ...(options.withIntersection === false
      ? {}
      : {
          IntersectionObserver: class extends FakeIntersectionObserver {
            constructor(callback: (entries: readonly BrowserRawIntersectionEntry[], observer: unknown) => void, init?: unknown) {
              super(callback, init);
              intersectionInstances.push(this);
            }
          } as unknown as BrowserIntersectionObserverCtor,
        }),
  };

  return { docElement, body, document, globals, mutationInstances, intersectionInstances };
}

function makeFakePage(): { nodes: FakeDomNode[]; p1: FakeDomNode; button: FakeDomNode; secret: FakeDomNode; editor: FakeDomNode } {
  const p1 = new FakeDomNode('P', 'p1', '  Hello   world  ', { x: 40, y: 80, width: 500, height: 60 });
  const button = new FakeDomNode('BUTTON', 'go', 'Go', { x: 600, y: 80, width: 90, height: 32 });
  const secret = new FakeDomNode('INPUT', 'pw', '', { x: 40, y: 200, width: 240, height: 28 });
  secret.attributes.set('type', 'password');
  const editor = new FakeDomNode('TEXTAREA', 'note', 'draft', { x: 40, y: 260, width: 300, height: 80 });
  return { nodes: [p1, button, secret, editor], p1, button, secret, editor };
}

test('BrowserDomObserverAdapter maps real-browser globals into the incremental pipeline', () => {
  const page = makeFakePage();
  const env = createFakeObserverEnv(page.nodes);
  const scheduler = new ManualScheduler();
  const deltas: DomSnapshotDelta[] = [];
  const updates: { refs: string[]; hidden: string[] }[] = [];
  const errors: DomObserverError[] = [];

  const adapter = new BrowserDomObserverAdapter(env.globals, { surfaceId: 'tab_7' });
  const driver = new DomObserverDriver({
    port: adapter,
    scheduler,
    debounceMs: 5,
    onDelta: (delta) => deltas.push(delta),
    onIntersections: (update) => updates.push({ refs: update.entries.map((e) => e.ref), hidden: [...update.hiddenRefs].sort() }),
    onError: (error) => errors.push(error),
  });

  const initial = driver.start();
  assert.equal(initial.surfaceId, 'tab_7');
  assert.equal(initial.url, 'https://example.com/fake');
  assert.equal(initial.title, 'Fake Page');
  assert.deepEqual(initial.viewport, { width: 1280, height: 800 });
  assert.equal(initial.generation, 1);
  assert.deepEqual(initial.blocks.map((b) => b.ref), ['p1', 'go', 'pw', 'note']);

  const [p1Block, buttonBlock, secretBlock, editorBlock] = initial.blocks;
  assert.deepEqual(p1Block, {
    ref: 'p1',
    selector: '#p1',
    tagName: 'p',
    text: 'Hello world',
    rect: { x: 40, y: 80, width: 500, height: 60 },
  });
  assert.equal(buttonBlock.selector, '#go');
  assert.equal(buttonBlock.isEditable, undefined);
  assert.equal(secretBlock.isPassword, true);
  assert.equal(editorBlock.isEditable, true);

  // the real MutationObserver was configured on documentElement with the driver's init
  assert.equal(env.mutationInstances.length, 1);
  const nativeMutation = env.mutationInstances[0];
  assert.equal(nativeMutation.observed.length, 1);
  assert.equal(nativeMutation.observed[0].target, env.docElement);
  const init = nativeMutation.observed[0].options as MutationObserverInitLike;
  assert.equal(init.subtree, true);
  assert.equal(init.childList, true);
  assert.equal(init.characterData, true);
  assert.equal(init.attributes, true);
  assert.deepEqual(init.attributeFilter, [...DEFAULT_OBSERVED_ATTRIBUTES]);

  // the real IntersectionObserver observes the tracked elements
  assert.equal(env.intersectionInstances.length, 1);
  const nativeIntersection = env.intersectionInstances[0];
  assert.deepEqual(nativeIntersection.options, { rootMargin: '0px', threshold: 0 });
  assert.deepEqual(nativeIntersection.observed, [page.p1, page.button, page.secret, page.editor]);

  // --- add: a new block (plus an overlay node that must be ignored) appears under body
  const added = new FakeDomNode('H2', 'heading', 'Fresh heading', { x: 40, y: 360, width: 400, height: 40 });
  env.body.append(added);
  const overlayHost = new FakeDomNode('DIV', '', '', { x: 0, y: 0, width: 0, height: 0 });
  overlayHost.attributes.set('data-inframe-overlay', 'root');
  env.body.append(overlayHost);
  const overlayLabel = new FakeDomNode('SPAN', '', 'translated overlay text', { x: 1, y: 1, width: 10, height: 10 });
  overlayHost.append(overlayLabel);

  nativeMutation.emit([{ type: 'childList', target: env.body, addedNodes: [added, overlayHost] }]);
  assert.equal(scheduler.pendingCount, 1);
  assert.deepEqual(scheduler.delays, [5]);
  assert.equal(driver.flush(), true);
  assert.equal(deltas.length, 1);
  assert.equal(deltas[0].generation, 2);
  assert.deepEqual(deltas[0].added?.map((b) => b.ref), ['heading']);
  assert.deepEqual(updates, [], 'unobserved new block is not marked hidden');
  assert.deepEqual(nativeIntersection.observed[4], added, 'IntersectionObserver starts observing the new element');

  // --- update: character data inside p1 and a style attribute change on the button
  page.p1.textContent = 'Updated paragraph';
  page.p1.rect = { x: 44, y: 84, width: 520, height: 64 };
  page.button.rect = { x: 640, y: 84, width: 100, height: 36 };
  nativeMutation.emit([
    { type: 'characterData', target: { parentElement: page.p1 } },
    { type: 'attributes', target: page.button, attributeName: 'style' },
  ]);
  // an attribute outside the filter is dropped without scheduling/erroring
  nativeMutation.emit([{ type: 'attributes', target: page.p1, attributeName: 'data-analytics-id' }]);
  assert.equal(driver.flush(), true);
  assert.equal(deltas.length, 2);
  assert.deepEqual(deltas[1].updated, [
    { ref: 'p1', patch: { text: 'Updated paragraph', rect: { x: 44, y: 84, width: 520, height: 64 } } },
    { ref: 'go', patch: { rect: { x: 640, y: 84, width: 100, height: 36 } } },
  ]);
  assert.equal(deltas[1].added, undefined);
  assert.equal(errors.length, 0);

  // --- remove: heading is detached while an unrelated attribute record rides along
  env.body.detach(added);
  nativeMutation.emit([{ type: 'childList', target: env.body, removedNodes: [added] }]);
  assert.equal(driver.flush(), true);
  assert.equal(deltas.length, 3);
  assert.deepEqual(deltas[2].removed, ['heading']);
  // the detached element was already unregistered, so the native unobserve is a safe no-op
  assert.deepEqual(nativeIntersection.unobserved, []);

  // --- intersection: raw entries are mapped to refs; unknown targets are ignored
  nativeIntersection.emit([
    { target: page.p1, isIntersecting: false, intersectionRatio: 0 },
    { target: page.button, isIntersecting: true, intersectionRatio: 1 },
    { target: overlayLabel, isIntersecting: false, intersectionRatio: 0 },
    { target: null, isIntersecting: true },
  ]);
  assert.deepEqual(updates, [{ refs: ['p1', 'go'], hidden: ['p1'] }]);
  assert.deepEqual(driver.visibleBlocks().map((b) => b.ref), ['go', 'pw', 'note']);

  // --- navigation: new URL + new document contents produce a replaceAll delta
  env.document.location.href = 'https://example.com/next';
  env.document.title = 'Next Page';
  const nextHeading = new FakeDomNode('H1', 'title', 'Next page title', { x: 20, y: 20, width: 600, height: 48 });
  env.body.children = [];
  env.body.append(nextHeading);
  nativeMutation.emit([{ type: 'attributes', target: page.p1, attributeName: 'id' }]);
  assert.equal(driver.flush(), true);
  assert.equal(deltas.length, 4);
  assert.equal(deltas[3].replaceAll, true);
  assert.equal(deltas[3].url, 'https://example.com/next');
  assert.equal(deltas[3].title, 'Next Page');
  assert.deepEqual(deltas[3].added?.map((b) => b.ref), ['title']);
  assert.deepEqual(driver.snapshot?.blocks.map((b) => b.ref), ['title']);
  assert.equal(driver.snapshot?.url, 'https://example.com/next');
  assert.equal(nativeIntersection.observed[nativeIntersection.observed.length - 1], nextHeading);

  // stop disconnects the underlying browser observers
  driver.stop();
  assert.equal(nativeMutation.disconnectCount, 1);
  assert.equal(nativeIntersection.disconnectCount, 1);

  // late raw callbacks after stop are ignored by the driver
  addNewBlockForLateCallback(env, nativeMutation);
  assert.equal(scheduler.pendingCount, 0);
  assert.equal(deltas.length, 4);
});

function addNewBlockForLateCallback(env: FakeObserverEnv, observer: FakeMutationObserver): void {
  const late = new FakeDomNode('P', 'late', 'late block', { x: 0, y: 0, width: 100, height: 20 });
  env.body.append(late);
  observer.emit([{ type: 'childList', target: env.body, addedNodes: [late] }]);
}

test('BrowserDomObserverAdapter prefers data-inframe-ref, generates refs for anonymous elements and handles malformed raw records', () => {
  const anonymous = new FakeDomNode('P', '', 'anonymous text', { x: 1, y: 2, width: 30, height: 40 });
  const tagged = new FakeDomNode('SPAN', 'span-id', 'tagged', { x: 5, y: 6, width: 20, height: 10 });
  tagged.attributes.set('data-inframe-ref', 'custom-ref');
  const broken = new FakeDomNode('P', 'broken', 'no rect', { x: Number.NaN, y: 0, width: 10, height: 10 });
  const hidden = new FakeDomNode('DIV', 'overlay-root-by-id', 'should be skipped', { x: 0, y: 0, width: 10, height: 10 });
  hidden.attributes.set('data-inframe-overlay', 'root');
  const env = createFakeObserverEnv([anonymous, tagged, broken, hidden]);

  const adapter = new BrowserDomObserverAdapter(env.globals);
  const snapshot = adapter.readFullSnapshot(4);
  assert.equal(snapshot.surfaceId, 'browser-dom');
  assert.equal(snapshot.generation, 4);
  assert.deepEqual(snapshot.blocks.map((b) => b.ref), ['dom-1', 'custom-ref']);
  assert.equal(snapshot.blocks[0].selector, 'p');
  assert.equal(snapshot.blocks[1].selector, '[data-inframe-ref="custom-ref"]');
  assert.equal(snapshot.blocks[1].tagName, 'span');

  // element registry is cleared on a full snapshot, so the anonymous element gets a fresh generated ref
  const again = adapter.readFullSnapshot(5);
  assert.deepEqual(again.blocks.map((b) => b.ref), ['dom-2', 'custom-ref']);

  // malformed raw records never throw and never reach the driver
  const driver = new DomObserverDriver({ port: adapter, scheduler: new ManualScheduler() });
  driver.start();
  const instance = env.mutationInstances[0];
  assert.doesNotThrow(() => {
    instance.emit([null, 5, 'x', {}, { type: 'bogus' }, { type: 'attributes' }, { type: 'childList' }] as unknown as readonly BrowserRawMutationRecord[]);
  });
  assert.doesNotThrow(() => {
    instance.callback('not-an-array' as unknown as readonly BrowserRawMutationRecord[], instance);
  });
});

test('BrowserDomObserverAdapter fails closed with typed errors when observer backends are missing', () => {
  const page = makeFakePage();

  const noIntersection = createFakeObserverEnv(page.nodes, { withIntersection: false });
  const errors: DomObserverError[] = [];
  const adapter = new BrowserDomObserverAdapter(noIntersection.globals);
  assert.throws(
    () => adapter.createIntersectionObserver(() => {}, {}),
    (err: unknown) => err instanceof DomObserverError && err.code === 'DOM_OBSERVER_BACKEND_MISSING',
  );
  const driver = new DomObserverDriver({ port: adapter, scheduler: new ManualScheduler(), onError: (e) => errors.push(e) });
  assert.equal(driver.start().generation, 1);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'DOM_OBSERVER_BACKEND_MISSING');
  assert.equal(driver.status, 'running');
  driver.stop();

  const noMutation = createFakeObserverEnv(page.nodes, { withMutation: false });
  const mutationless = new BrowserDomObserverAdapter(noMutation.globals);
  assert.throws(
    () => mutationless.createMutationObserver(() => {}),
    (err: unknown) => err instanceof DomObserverError && err.code === 'DOM_OBSERVER_BACKEND_MISSING',
  );
  const failingDriver = new DomObserverDriver({ port: mutationless, scheduler: new ManualScheduler() });
  assert.throws(
    () => failingDriver.start(),
    (err: unknown) => err instanceof DomObserverError && err.code === 'DOM_OBSERVER_BACKEND_MISSING',
  );
  assert.equal(failingDriver.status, 'idle');

  // invalid globals / options are rejected with typed errors
  assert.throws(
    () => new BrowserDomObserverAdapter({} as unknown as BrowserObserverGlobals),
    (err: unknown) => err instanceof DomObserverError && err.code === 'DOM_OBSERVER_INVALID_OPTIONS',
  );
  assert.throws(
    () => new BrowserDomObserverAdapter(noIntersection.globals, { blockSelector: '' }),
    (err: unknown) => err instanceof DomObserverError && err.code === 'DOM_OBSERVER_INVALID_OPTIONS',
  );
});

test('BrowserDomObserverAdapter maps eligible input types and detects removable elements on readBlocks', () => {
  const email = new FakeDomNode('INPUT', 'email', '', { x: 0, y: 0, width: 200, height: 28 });
  email.attributes.set('type', 'email');
  const checkbox = new FakeDomNode('INPUT', 'check', '', { x: 0, y: 30, width: 20, height: 20 });
  checkbox.attributes.set('type', 'checkbox');
  const defaultInput = new FakeDomNode('INPUT', 'plain', '', { x: 0, y: 60, width: 200, height: 28 });
  const code = new FakeDomNode('PRE', 'snippet', 'const x = 1;', { x: 0, y: 100, width: 300, height: 60 });
  const editable = new FakeDomNode('DIV', 'rich', 'editable text', { x: 0, y: 180, width: 300, height: 60 });
  editable.attributes.set('contenteditable', 'true');
  const env = createFakeObserverEnv([email, checkbox, defaultInput, code, editable]);

  const adapter = new BrowserDomObserverAdapter(env.globals);
  const snapshot = adapter.readFullSnapshot(1);
  const byRef = new Map(snapshot.blocks.map((b) => [b.ref, b]));
  assert.equal(byRef.get('email')?.isEditable, true);
  assert.equal(byRef.get('check')?.isEditable, undefined);
  assert.equal(byRef.get('plain')?.isEditable, true, 'input without type is treated as text entry');
  assert.equal(byRef.get('snippet')?.isCode, true);
  assert.equal(byRef.get('rich')?.isEditable, true);

  // connected elements are re-read; disconnected ones are dropped from the result
  env.body.detach(email);
  email.textContent = 'changed after detach';
  code.textContent = 'const x = 2;';
  const reread = adapter.readBlocks(['email', 'snippet', 'missing']);
  assert.deepEqual(reread, [{ ref: 'snippet', selector: '#snippet', tagName: 'pre', text: 'const x = 2;', rect: { x: 0, y: 100, width: 300, height: 60 }, isCode: true }]);

  // intersection handles observe/unobserve the underlying elements by ref and pass entries back
  const batch = createFakeObserverEnv([code]);
  const batchAdapter = new BrowserDomObserverAdapter(batch.globals);
  batchAdapter.readFullSnapshot(1);
  const seen: { ref: string; isIntersecting: boolean; intersectionRatio?: number }[] = [];
  const handle = batchAdapter.createIntersectionObserver((entries) => {
    for (const entry of entries) seen.push(entry);
  }, { rootMargin: '5px', threshold: [0, 1] });
  handle.observe(['snippet', 'unknown-ref']);
  handle.unobserve(['snippet']);
  assert.deepEqual(batch.intersectionInstances[0].observed, [code]);
  assert.deepEqual(batch.intersectionInstances[0].unobserved, [code]);
  assert.deepEqual(batch.intersectionInstances[0].options, { rootMargin: '5px', threshold: [0, 1] });
  batch.intersectionInstances[0].emit([{ target: code, isIntersecting: true, intersectionRatio: 0.5 }, { target: 'stranger', isIntersecting: true }]);
  assert.deepEqual(seen, [{ ref: 'snippet', isIntersecting: true, intersectionRatio: 0.5 }]);
  handle.disconnect();
  assert.equal(batch.intersectionInstances[0].disconnectCount, 1);
});
