import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as vm from 'node:vm';

interface SentEvent {
  id: string;
  action: string;
  payload: Record<string, unknown>;
}

interface CoalescerApi {
  queue(payload: unknown): boolean;
  flush(): boolean;
  dispose(): void;
  getPending(): unknown;
  isScheduled(): boolean;
}

interface ChartScrubApi {
  chartScrubIndexFromRatio(ratio: unknown, count: unknown): number;
  chartScrubRange(startIndex: unknown, endIndex: unknown, count: unknown): { startIndex: number; endIndex: number };
  chartScrubSelection(
    mode: unknown,
    anchorIndex: unknown,
    currentIndex: unknown,
    count: unknown,
  ): { mode: string; rangeStart: number | null; rangeEnd: number | null };
  chartScrubIsEscape(key: unknown): boolean;
  createChartScrubCoalescer(
    send: (payload: unknown) => void,
    scheduleFrame: (callback: () => void) => number,
    cancelFrame: (id: number) => void,
  ): CoalescerApi;
}

interface ChartHarness {
  api: ChartScrubApi;
  window: FakeWindow;
  frames: FrameScheduler;
  sent: SentEvent[];
  clock: { value: number };
  documentState: { created: number };
  renderChart(component: Record<string, unknown>): FakeNode;
  activeCancel(): unknown;
}

const HOST_DIR = new URL('../../../native/win-layer1/assets/l1-host/', import.meta.url);
const hostJs = readFileSync(new URL('host.js', HOST_DIR), 'utf8');
const hostCss = readFileSync(new URL('host.css', HOST_DIR), 'utf8');
const X_AT = [46, 190, 334, 478, 622];

function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function functionSource(name: string): string {
  const marker = '  function ' + name + '(';
  const start = hostJs.indexOf(marker);
  assert.ok(start >= 0, 'missing host function: ' + name);
  const end = hostJs.indexOf('\n  }', start);
  assert.ok(end > start, 'unterminated host function: ' + name);
  return hostJs.slice(start, end + 4);
}

const pureStart = hostJs.indexOf('// <l1-chart-scrub-pure>');
const pureEnd = hostJs.indexOf('// </l1-chart-scrub-pure>', pureStart);
assert.ok(pureStart >= 0 && pureEnd > pureStart, 'host.js must expose the l1-chart-scrub-pure block');
const chartScrubPure = hostJs.slice(pureStart, pureEnd);
const stateStart = hostJs.indexOf('  // Exactly one chart scrub gesture');
const stateEnd = hostJs.indexOf('  function renderChart(', stateStart);
assert.ok(stateStart >= 0 && stateEnd > stateStart, 'host.js must expose the chart scrub cancel state');
const chartScrubState = hostJs.slice(stateStart, stateEnd);

class FakeNode {
  tagName: string;
  className = '';
  textContent = '';
  childNodes: FakeNode[] = [];
  attrs: Record<string, string> = {};
  listeners: Map<string, Array<(event: Record<string, unknown>) => void>> = new Map();
  capturedPointers: number[] = [];
  releasedPointers: number[] = [];
  __l1Dispose: (() => void) | null = null;
  private fixedRect = { left: 0, top: 0, width: 640, height: 320, right: 640, bottom: 320, x: 0, y: 0 };

  classList = {
    add: (...tokens: string[]): void => {
      const current = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const token of tokens) current.add(token);
      this.className = [...current].join(' ');
    },
    remove: (...tokens: string[]): void => {
      const current = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const token of tokens) current.delete(token);
      this.className = [...current].join(' ');
    },
    contains: (token: string): boolean => this.className.split(/\s+/).includes(token),
  };

  constructor(tagName: string) {
    this.tagName = tagName;
  }

  append(...nodes: FakeNode[]): void {
    for (const node of nodes) this.appendChild(node);
  }

  appendChild(child: FakeNode): FakeNode {
    this.childNodes.push(child);
    return child;
  }

  addEventListener(type: string, listener: (event: Record<string, unknown>) => void): void {
    const current = this.listeners.get(type) ?? [];
    current.push(listener);
    this.listeners.set(type, current);
  }

  dispatch(type: string, event: Record<string, unknown>): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  setAttribute(name: string, value: unknown): void {
    const text = String(value);
    this.attrs[name] = text;
    if (name === 'class') this.className = text;
  }

  getBoundingClientRect(): typeof this.fixedRect {
    return { ...this.fixedRect };
  }

  setPointerCapture(pointerId: number): void {
    this.capturedPointers.push(pointerId);
  }

  releasePointerCapture(pointerId: number): void {
    this.releasedPointers.push(pointerId);
  }
}

class FakeWindow {
  private listeners = new Map<string, Set<(...args: any[]) => void>>();

  addEventListener(type: string, listener: (...args: any[]) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (...args: any[]) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, event: Record<string, unknown>): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  count(): number {
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }
}

class FrameScheduler {
  private nextId = 1;
  private callbacks = new Map<number, () => void>();

  request = (callback: () => void): number => {
    const id = this.nextId;
    this.nextId += 1;
    this.callbacks.set(id, callback);
    return id;
  };

  cancel = (id: number): void => {
    this.callbacks.delete(id);
  };

  flush(): void {
    const pending = [...this.callbacks.values()];
    this.callbacks.clear();
    for (const callback of pending) callback();
  }

  count(): number {
    return this.callbacks.size;
  }
}

function createChartHarness(): ChartHarness {
  const documentState = { created: 0 };
  const windowStub = new FakeWindow();
  const frames = new FrameScheduler();
  const sent: SentEvent[] = [];
  const clock = { value: 1000 };
  const context = vm.createContext({
    window: windowStub,
    document: {
      createElement: (tag: string) => { documentState.created += 1; return new FakeNode(tag); },
      createElementNS: (_ns: string, tag: string) => { documentState.created += 1; return new FakeNode(tag); },
    },
    sendUiEvent: (id: string, action: string, details: Record<string, unknown> = {}) => {
      sent.push({ id, action, payload: details });
    },
    tsMs: () => clock.value,
    requestAnimationFrame: frames.request,
    cancelAnimationFrame: frames.cancel,
  });
  vm.runInContext([
    chartScrubPure,
    chartScrubState,
    functionSource('isPlainObject'),
    functionSource('clamp'),
    functionSource('el'),
    functionSource('svgNode'),
    functionSource('normalizeChart'),
    functionSource('formatChartValue'),
    functionSource('renderChart'),
  ].join('\n'), context);
  const api = vm.runInContext(
    '({ chartScrubIndexFromRatio, chartScrubRange, chartScrubSelection, chartScrubIsEscape, createChartScrubCoalescer })',
    context,
  ) as ChartScrubApi;
  const renderChart = vm.runInContext('renderChart', context) as (component: Record<string, unknown>) => FakeNode;
  return {
    api,
    window: windowStub,
    frames,
    sent,
    clock,
    documentState,
    renderChart,
    activeCancel: () => vm.runInContext('activeChartScrubCancel', context),
  };
}

function chartComponent(): Record<string, unknown> {
  return {
    id: 'sales-chart',
    content: '',
    chart: {
      chartType: 'line',
      series: [{ label: 'Active readers', values: [10, 20, 30, 40, 50] }],
      xLabel: 'month',
      yLabel: 'readers',
      xCategories: ['Jan', 'Feb', 'Mar', 'Apr', 'May'],
    },
  };
}

function classNodes(root: FakeNode, token: string): FakeNode[] {
  const found: FakeNode[] = [];
  const visit = (node: FakeNode): void => {
    for (const child of node.childNodes) {
      if (child.className.split(/\s+/).includes(token)) found.push(child);
      visit(child);
    }
  };
  visit(root);
  return found;
}

function oneClass(root: FakeNode, token: string): FakeNode {
  const found = classNodes(root, token);
  assert.equal(found.length, 1, 'expected exactly one ' + token + ', got ' + found.length);
  return found[0]!;
}

function makeEvent(init: Record<string, unknown> = {}): Record<string, any> {
  const event: Record<string, any> = {
    button: 0,
    pointerId: 1,
    clientX: 0,
    clientY: 100,
    shiftKey: false,
    cancelable: true,
    prevented: false,
    stopped: false,
    ...init,
  };
  event.preventDefault = () => { event.prevented = true; };
  event.stopPropagation = () => { event.stopped = true; };
  return event;
}

function scrubEvents(h: ChartHarness): SentEvent[] {
  return h.sent.filter((event) => event.action === 'chart_scrub');
}

test('chart scrub ratio/range math normalizes, clamps and handles reverse ranges', () => {
  const { api } = createChartHarness();
  assert.equal(api.chartScrubIndexFromRatio(-1, 5), 0);
  assert.equal(api.chartScrubIndexFromRatio(0.5, 5), 2);
  assert.equal(api.chartScrubIndexFromRatio(2, 5), 4);
  assert.equal(api.chartScrubIndexFromRatio(Number.NaN, 5), 0);
  assert.equal(api.chartScrubIndexFromRatio(0.5, 1), 0);
  assert.deepEqual(plain(api.chartScrubRange(4, 1, 5)), { startIndex: 1, endIndex: 4 });
  assert.deepEqual(plain(api.chartScrubRange(10, -2, 5)), { startIndex: 0, endIndex: 4 });
  assert.deepEqual(plain(api.chartScrubSelection('scrub', 1, 3, 5)), {
    mode: 'scrub',
    rangeStart: null,
    rangeEnd: null,
  });
  assert.deepEqual(plain(api.chartScrubSelection('range', 3, 1, 5)), {
    mode: 'range',
    rangeStart: 1,
    rangeEnd: 3,
  });
  assert.equal(api.chartScrubIsEscape('Escape'), true);
  assert.equal(api.chartScrubIsEscape('esc'), true);
  assert.equal(api.chartScrubIsEscape('Enter'), false);
});

test('rAF coalescer keeps at most one pending scrub payload per frame and cancels on dispose', () => {
  const { api } = createChartHarness();
  const queued: unknown[] = [];
  const scheduled: Array<{ id: number; callback: () => void }> = [];
  const canceled: number[] = [];
  let nextId = 1;
  const coalescer = api.createChartScrubCoalescer(
    (payload) => queued.push(payload),
    (callback) => {
      const id = nextId;
      nextId += 1;
      scheduled.push({ id, callback });
      return id;
    },
    (id) => canceled.push(id),
  );
  assert.equal(coalescer.queue(1), true);
  assert.equal(coalescer.queue(2), true);
  assert.equal(coalescer.queue(3), true);
  assert.equal(scheduled.length, 1);
  assert.equal(queued.length, 0);
  assert.equal(coalescer.getPending(), 3);
  assert.equal(coalescer.isScheduled(), true);
  scheduled[0]!.callback();
  assert.deepEqual(queued, [3]);
  assert.equal(coalescer.isScheduled(), false);
  assert.equal(coalescer.getPending(), null);

  coalescer.queue(4);
  coalescer.queue(5);
  assert.equal(scheduled.length, 2);
  assert.equal(coalescer.flush(), true);
  assert.deepEqual(queued, [3, 5]);
  assert.deepEqual(canceled, [scheduled[1]!.id]);
  scheduled[1]!.callback();
  assert.deepEqual(queued, [3, 5], 'a canceled frame callback must not re-send');

  coalescer.queue(6);
  const pendingId = scheduled[2]!.id;
  coalescer.dispose();
  assert.deepEqual(canceled, [scheduled[1]!.id, pendingId]);
  assert.equal(coalescer.queue(7), false);
  assert.equal(coalescer.getPending(), null);
  scheduled[2]!.callback();
  assert.deepEqual(queued, [3, 5]);
});

test('chart scrub code has zero DOM/window/rAF overhead until a chart render hook runs', () => {
  const h = createChartHarness();
  assert.equal(h.documentState.created, 0);
  assert.equal(h.window.count(), 0);
  assert.equal(h.frames.count(), 0);
  assert.equal(h.activeCancel(), null);
  assert.deepEqual(h.sent, []);

  const wrap = h.renderChart(chartComponent());
  assert.ok(h.documentState.created > 0);
  assert.equal(h.window.count(), 0);
  assert.equal(h.frames.count(), 0);
  assert.equal(typeof wrap.__l1Dispose, 'function');
  assert.ok(wrap.className.includes('l1-chart l1-surface l1-interactive'));
});

test('hover pointermove coalesces into one chart_scrub per frame and keeps chart_inspect', () => {
  const h = createChartHarness();
  const wrap = h.renderChart(chartComponent());
  const plotHit = oneClass(wrap, 'l1-chart-hit');
  const crosshair = oneClass(wrap, 'l1-chart-crosshair');
  const tooltip = oneClass(wrap, 'l1-chart-tooltip');
  const kpiValue = oneClass(wrap, 'l1-chart-value');
  const kpiLabel = oneClass(wrap, 'l1-chart-label');

  plotHit.dispatch('pointermove', makeEvent({ clientX: X_AT[1] }));
  plotHit.dispatch('pointermove', makeEvent({ clientX: X_AT[3] }));
  plotHit.dispatch('pointermove', makeEvent({ clientX: X_AT[2] }));
  assert.equal(h.frames.count(), 1);
  assert.equal(scrubEvents(h).length, 0);
  assert.equal(h.sent.filter((event) => event.action === 'chart_inspect').length, 1);
  h.frames.flush();

  const scrubs = scrubEvents(h);
  assert.equal(scrubs.length, 1);
  assert.deepEqual(plain(scrubs[0]!.payload), {
    event: 'chart_scrub',
    chartType: 'line',
    mode: 'scrub',
    phase: 'hover',
    pointIndex: 2,
    value: 30,
    label: 'Mar',
    seriesLabel: 'Active readers',
    rangeStart: null,
    rangeEnd: null,
    rangeValues: [],
    rangeLabels: [],
  });
  assert.equal(crosshair.attrs.visibility, 'visible');
  assert.equal(tooltip.textContent, 'Mar: 30');
  assert.equal(kpiValue.textContent, '30');
  assert.equal(kpiLabel.textContent, 'Active readers · Mar');
  assert.equal(h.frames.count(), 0);

  h.clock.value += 500;
  plotHit.dispatch('pointermove', makeEvent({ clientX: X_AT[4] }));
  assert.equal(h.frames.count(), 1);
  h.frames.flush();
  assert.equal(scrubEvents(h).length, 2);
  assert.equal(scrubEvents(h)[1]!.payload.pointIndex, 4);
  assert.equal(h.sent.filter((event) => event.action === 'chart_inspect').length, 2);

  plotHit.dispatch('pointerleave', makeEvent({}));
  assert.equal(crosshair.attrs.visibility, 'hidden');
  assert.equal(tooltip.attrs.visibility, 'hidden');
});

test('drag scrub sends start/move/commit, captures the pointer and cleans window listeners and click', () => {
  const h = createChartHarness();
  const wrap = h.renderChart(chartComponent());
  const plotHit = oneClass(wrap, 'l1-chart-hit');

  const down = makeEvent({ pointerId: 7, clientX: X_AT[1] });
  plotHit.dispatch('pointerdown', down);
  assert.equal(down.prevented, true, 'pointerdown preventDefault preserves host focus');
  assert.equal(h.window.count(), 5);
  assert.equal(h.frames.count(), 1);
  assert.ok(wrap.classList.contains('is-chart-scrubbing'));
  assert.deepEqual(plotHit.capturedPointers, [7]);
  h.frames.flush();
  let scrubs = scrubEvents(h);
  assert.equal(scrubs.length, 1);
  assert.equal(scrubs[0]!.payload.phase, 'start');
  assert.equal(scrubs[0]!.payload.pointIndex, 1);
  assert.equal(scrubs[0]!.payload.value, 20);

  h.sent.length = 0;
  h.window.dispatch('pointermove', makeEvent({ pointerId: 7, clientX: X_AT[3] }));
  h.window.dispatch('pointermove', makeEvent({ pointerId: 7, clientX: X_AT[4] }));
  assert.equal(h.frames.count(), 1, 'two moves share one rAF slot');
  h.frames.flush();
  scrubs = scrubEvents(h);
  assert.equal(scrubs.length, 1);
  assert.equal(scrubs[0]!.payload.phase, 'move');
  assert.equal(scrubs[0]!.payload.pointIndex, 4);
  assert.equal(scrubs[0]!.payload.value, 50);

  h.window.dispatch('pointerup', makeEvent({ pointerId: 7, clientX: X_AT[4] }));
  assert.equal(h.window.count(), 0, 'window listeners must be detached on pointerup');
  assert.equal(h.frames.count(), 0);
  assert.ok(!wrap.classList.contains('is-chart-scrubbing'));
  assert.deepEqual(plotHit.releasedPointers, [7]);
  scrubs = scrubEvents(h);
  assert.equal(scrubs[scrubs.length - 1]!.payload.phase, 'commit');
  assert.equal(scrubs[scrubs.length - 1]!.payload.pointIndex, 4);

  const beforeClick = h.sent.length;
  plotHit.dispatch('click', makeEvent({ clientX: X_AT[4] }));
  assert.equal(h.sent.length, beforeClick, 'drag commit must suppress the synthetic click');
  assert.equal(h.sent.filter((event) => event.action === 'chart_click').length, 0);

  plotHit.dispatch('pointerdown', makeEvent({ pointerId: 8, clientX: X_AT[2] }));
  h.window.dispatch('pointerup', makeEvent({ pointerId: 8, clientX: X_AT[2] }));
  plotHit.dispatch('click', makeEvent({ clientX: X_AT[2] }));
  assert.equal(h.sent.filter((event) => event.action === 'chart_click').length, 1);
  assert.equal(h.window.count(), 0);
  h.frames.flush();
});

test('Shift-drag paints a range cursor and Esc cancels without emitting a commit', () => {
  const h = createChartHarness();
  const wrap = h.renderChart(chartComponent());
  const plotHit = oneClass(wrap, 'l1-chart-hit');
  const rangeBand = oneClass(wrap, 'l1-chart-range-band');
  const rangeEdges = classNodes(wrap, 'l1-chart-range-edge');
  const crosshair = oneClass(wrap, 'l1-chart-crosshair');
  const tooltip = oneClass(wrap, 'l1-chart-tooltip');
  const kpiValue = oneClass(wrap, 'l1-chart-value');
  const kpiLabel = oneClass(wrap, 'l1-chart-label');
  assert.equal(rangeEdges.length, 2);
  assert.equal(rangeBand.attrs.visibility, 'hidden');

  const down = makeEvent({ pointerId: 5, clientX: X_AT[1], shiftKey: true });
  plotHit.dispatch('pointerdown', down);
  assert.equal(down.prevented, true);
  assert.ok(wrap.classList.contains('is-chart-range-scrubbing'));
  assert.equal(rangeBand.attrs.visibility, 'visible');
  assert.equal(rangeBand.attrs.width, '1');
  h.frames.flush();
  let scrubs = scrubEvents(h);
  assert.deepEqual(
    { phase: scrubs[0]!.payload.phase, rangeStart: scrubs[0]!.payload.rangeStart, rangeEnd: scrubs[0]!.payload.rangeEnd },
    { phase: 'start', rangeStart: 1, rangeEnd: 1 },
  );

  h.sent.length = 0;
  h.window.dispatch('pointermove', makeEvent({ pointerId: 5, clientX: X_AT[3] }));
  h.frames.flush();
  scrubs = scrubEvents(h);
  assert.equal(scrubs[0]!.payload.mode, 'range');
  assert.equal(scrubs[0]!.payload.phase, 'move');
  assert.deepEqual([scrubs[0]!.payload.rangeStart, scrubs[0]!.payload.rangeEnd], [1, 3]);
  assert.deepEqual(plain(scrubs[0]!.payload.rangeValues), [20, 30, 40]);
  assert.deepEqual(plain(scrubs[0]!.payload.rangeLabels), ['Feb', 'Mar', 'Apr']);
  assert.equal(rangeBand.attrs.x, '190');
  assert.equal(rangeBand.attrs.width, '288');
  assert.equal(rangeEdges[0]!.attrs.x1, '190');
  assert.equal(rangeEdges[0]!.attrs.x2, '190');
  assert.equal(rangeEdges[1]!.attrs.x1, '478');
  assert.equal(rangeEdges[1]!.attrs.visibility, 'visible');
  assert.equal(tooltip.textContent, 'Feb – Apr · 20 → 40');

  h.sent.length = 0;
  h.window.dispatch('pointermove', makeEvent({ pointerId: 5, clientX: X_AT[0] }));
  h.frames.flush();
  scrubs = scrubEvents(h);
  assert.deepEqual([scrubs[0]!.payload.rangeStart, scrubs[0]!.payload.rangeEnd], [0, 1]);
  assert.equal(rangeBand.attrs.x, '46');
  assert.equal(rangeBand.attrs.width, '144');
  assert.equal(rangeEdges[0]!.attrs.x1, '46');
  assert.equal(rangeEdges[1]!.attrs.x1, '190');

  h.sent.length = 0;
  const escape = makeEvent({ key: 'Escape' });
  h.window.dispatch('keydown', escape);
  assert.equal(escape.prevented, true);
  assert.equal(escape.stopped, true);
  assert.equal(h.window.count(), 0);
  assert.equal(h.frames.count(), 0);
  scrubs = scrubEvents(h);
  assert.equal(scrubs.length, 1);
  assert.equal(scrubs[0]!.payload.phase, 'cancel');
  assert.equal(scrubs[0]!.payload.mode, 'range');
  assert.equal(rangeBand.attrs.visibility, 'hidden');
  assert.equal(rangeEdges[0]!.attrs.visibility, 'hidden');
  assert.equal(crosshair.attrs.visibility, 'hidden');
  assert.equal(tooltip.attrs.visibility, 'hidden');
  assert.ok(!wrap.classList.contains('is-chart-range-scrubbing'));
  assert.equal(kpiValue.textContent, '50', 'Esc restores pre-drag KPI');
  assert.equal(kpiLabel.textContent, 'Active readers · May');
  assert.equal(h.activeCancel(), null);

  const afterCancelSent = h.sent.length;
  h.window.dispatch('pointermove', makeEvent({ pointerId: 5, clientX: X_AT[4] }));
  assert.equal(h.sent.length, afterCancelSent);
  assert.equal(h.frames.count(), 0);
});

test('pointercancel and dispose cancel active scrubs and leave no listeners or pending frame', () => {
  const h = createChartHarness();
  const wrap = h.renderChart(chartComponent());
  const plotHit = oneClass(wrap, 'l1-chart-hit');
  const rangeBand = oneClass(wrap, 'l1-chart-range-band');
  const crosshair = oneClass(wrap, 'l1-chart-crosshair');

  plotHit.dispatch('pointerdown', makeEvent({ pointerId: 9, clientX: X_AT[2] }));
  h.frames.flush();
  h.window.dispatch('pointermove', makeEvent({ pointerId: 9, clientX: X_AT[4] }));
  h.frames.flush();
  h.sent.length = 0;
  h.window.dispatch('pointercancel', makeEvent({ pointerId: 9 }));
  assert.equal(h.window.count(), 0);
  assert.equal(h.frames.count(), 0);
  assert.equal(crosshair.attrs.visibility, 'hidden');
  assert.equal(rangeBand.attrs.visibility, 'hidden');
  const canceled = scrubEvents(h);
  assert.equal(canceled.length, 1);
  assert.equal(canceled[0]!.payload.phase, 'cancel');
  assert.equal(canceled[0]!.payload.pointIndex, 4);
  assert.equal(h.activeCancel(), null);

  h.sent.length = 0;
  plotHit.dispatch('pointerdown', makeEvent({ pointerId: 10, clientX: X_AT[3] }));
  assert.equal(h.window.count(), 5);
  assert.equal(h.frames.count(), 1);
  assert.ok(wrap.classList.contains('is-chart-scrubbing'));
  const dispose = wrap.__l1Dispose;
  if (!dispose) throw new Error('chart wrap must expose __l1Dispose');
  dispose();
  assert.equal(h.window.count(), 0);
  assert.equal(h.frames.count(), 0);
  assert.ok(!wrap.classList.contains('is-chart-scrubbing'));
  assert.equal(h.activeCancel(), null);
  assert.equal(h.sent.length, 0);
  h.frames.flush();
  assert.equal(h.sent.length, 0);
  h.window.dispatch('pointermove', makeEvent({ pointerId: 10, clientX: X_AT[4] }));
  assert.equal(h.sent.length, 0);
});

test('chart scrub wiring keeps range visuals frameless and does not add focus or timer loops', () => {
  const render = functionSource('renderChart');
  for (const token of [
    'chart_scrub',
    'createChartScrubCoalescer',
    'requestAnimationFrame',
    'l1-chart-range-band',
    'l1-chart-range-edge',
    'is-chart-scrubbing',
    'is-chart-range-scrubbing',
    'pointercancel',
    'lostpointercapture',
    'onScrubKeyDown',
    'suppressChartClick',
    'wrap.__l1Dispose = disposeChartScrub',
  ]) {
    assert.ok(render.includes(token), 'missing chart scrub wiring token: ' + token);
  }
  assert.ok(chartScrubPure.includes('chartScrubIndexFromRatio'));
  assert.ok(chartScrubPure.includes('createChartScrubCoalescer'));
  assert.doesNotMatch(chartScrubPure, /window\.addEventListener|setInterval|setTimeout/);
  assert.doesNotMatch(hostJs, /\.focus\s*\(/);
  assert.ok(hostJs.includes('if (activeChartScrubCancel) return;'));

  const band = cssBlock('.l1-chart-range-band');
  assert.ok(band.includes('fill: rgba(var(--l1-accent-rgb), .12)'));
  assert.ok(band.includes('stroke: none'));
  assert.ok(band.includes('pointer-events: none'));
  const edge = cssBlock('.l1-chart-range-edge');
  assert.ok(edge.includes('stroke: rgba(var(--l1-accent-rgb), .82)'));
  assert.ok(edge.includes('pointer-events: none'));
  assert.ok(cssBlock('.l1-chart-hit').includes('touch-action: none'));
  assert.ok(hostCss.includes('.l1-chart.is-chart-scrubbing .l1-chart-hit'));
  assert.ok(hostCss.includes('.l1-chart.is-chart-range-scrubbing .l1-chart-hit'));
  assert.doesNotThrow(() => new vm.Script(hostJs, { filename: 'host.js' }));
});

function cssBlock(selector: string): string {
  const start = hostCss.indexOf('\n' + selector + ' {');
  assert.ok(start >= 0, 'missing CSS block: ' + selector);
  const open = hostCss.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < hostCss.length; index += 1) {
    if (hostCss[index] === '{') depth += 1;
    else if (hostCss[index] === '}') {
      depth -= 1;
      if (depth === 0) return hostCss.slice(open + 1, index);
    }
  }
  throw new Error('unterminated CSS block: ' + selector);
}
