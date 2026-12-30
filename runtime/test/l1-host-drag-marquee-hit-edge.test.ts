import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as vm from 'node:vm';

const HOST_DIR = new URL('../../../native/win-layer1/assets/l1-host/', import.meta.url);
const hostJs = readFileSync(new URL('host.js', HOST_DIR), 'utf8');
const hostCss = readFileSync(new URL('host.css', HOST_DIR), 'utf8');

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

class FakeNode {
  [key: string]: any;
  nodeType = 1;
  tagName: string;
  className = '';
  private _textContent = '';
  dataset: Record<string, string | undefined> = {};
  attributes: Record<string, string> = {};
  childNodes: FakeNode[] = [];
  parent: FakeNode | null = null;
  listeners = new Map<string, Set<(...args: any[]) => void>>();
  style: Record<string, any> = {};
  capturedPointers = new Set<number>();
  width = 1024;
  height = 768;
  clientWidth = 1024;
  clientHeight = 768;
  isDocumentRoot = false;
  bounds = { left: 100, top: 100, width: 200, height: 100 };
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
    toggle: (token: string, force?: boolean): boolean => {
      const has = this.classList.contains(token);
      const next = force === undefined ? !has : force;
      if (next) this.classList.add(token); else this.classList.remove(token);
      return next;
    },
  };

  constructor(tagName: string) { this.tagName = tagName; }

  get textContent(): string { return this._textContent; }
  set textContent(value: string) {
    this._textContent = String(value);
    for (const child of this.childNodes) child.parent = null;
    this.childNodes.length = 0;
  }

  get isConnected(): boolean {
    let node: FakeNode = this;
    while (node.parent) node = node.parent;
    return node.isDocumentRoot === true;
  }

  appendChild(child: FakeNode): FakeNode {
    child.parent = this;
    this.childNodes.push(child);
    return child;
  }

  append(...children: FakeNode[]): void { for (const child of children) this.appendChild(child); }

  remove(): void {
    const parent = this.parent;
    if (!parent) return;
    const index = parent.childNodes.indexOf(this);
    if (index >= 0) parent.childNodes.splice(index, 1);
    this.parent = null;
  }

  contains(target: FakeNode | null): boolean {
    if (!target) return false;
    let node: FakeNode | null = target;
    while (node) {
      if (node === this) return true;
      node = node.parent;
    }
    return false;
  }

  setAttribute(name: string, value: unknown): void {
    this.attributes[name] = String(value);
    if (name === 'class') this.className = String(value);
  }
  removeAttribute(name: string): void { delete this.attributes[name]; }

  addEventListener(type: string, listener: (...args: any[]) => void, _options?: unknown): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: (...args: any[]) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  dispatch(type: string, event: any = {}): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
  emit(type: string, event: any = {}): void { this.dispatch(type, event); }
  listenerCount(type?: string): number {
    if (type !== undefined) return (this.listeners.get(type) ?? new Set()).size;
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }

  getBoundingClientRect(): Record<string, number> {
    return {
      x: this.bounds.left, y: this.bounds.top, left: this.bounds.left, top: this.bounds.top,
      width: this.bounds.width, height: this.bounds.height,
      right: this.bounds.left + this.bounds.width, bottom: this.bounds.top + this.bounds.height,
    };
  }

  setPointerCapture(pointerId: number): void { this.capturedPointers.add(pointerId); }
  releasePointerCapture(pointerId: number): void { this.capturedPointers.delete(pointerId); }
  hasPointerCapture(pointerId: number): boolean { return this.capturedPointers.has(pointerId); }

  querySelector(selector: string): FakeNode | null {
    const attr = /^\[data-component-id="(.*)"\]$/.exec(selector);
    const cls = selector.startsWith('.') && !selector.includes('[') ? selector.slice(1) : null;
    const visit = (node: FakeNode): FakeNode | null => {
      for (const child of node.childNodes) {
        if (attr && child.dataset.componentId === attr[1]) return child;
        if (cls && child.classList.contains(cls)) return child;
        const found = visit(child);
        if (found) return found;
      }
      return null;
    };
    return visit(this);
  }

  closest(selector: string): FakeNode | null {
    if (selector !== '.l1-component') return null;
    let node: FakeNode | null = this;
    while (node) {
      if (node.classList.contains('l1-component')) return node;
      node = node.parent;
    }
    return null;
  }
}

class EventBus {
  listeners = new Map<string, Set<(...args: any[]) => void>>();
  addEventListener(type: string, listener: (...args: any[]) => void, _options?: unknown): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: (...args: any[]) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  dispatch(type: string, event: any = {}): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
  count(type?: string): number {
    let total = 0;
    for (const [name, set] of this.listeners) if (type === undefined || type === name) total += set.size;
    return total;
  }
}

class FakeWindow extends EventBus {
  innerWidth = 1024;
  innerHeight = 768;
  devicePixelRatio = 1;
}

class FakeDocument extends EventBus {
  documentElement: FakeNode;
  hidden = false;
  visibilityState: 'visible' | 'hidden' = 'visible';
  constructor() {
    super();
    this.documentElement = new FakeNode('html');
    this.documentElement.isDocumentRoot = true;
  }
}

// ---------------------------------------------------------------------------
// hitReportGate: one rAF per frame, final empty report survives clear/unmount.
// ---------------------------------------------------------------------------

const hitGateStart = hostJs.indexOf('// <l1-hit-gate-pure>');
const hitGateEnd = hostJs.indexOf('// </l1-hit-gate-pure>', hitGateStart);
assert.ok(hitGateStart >= 0 && hitGateEnd > hitGateStart, 'missing l1-hit-gate-pure block');
const hitGateApi = vm.runInContext(
  hostJs.slice(hitGateStart, hitGateEnd) + '\n;({ createHitReportGate })',
  vm.createContext({}),
) as { createHitReportGate(schedule: (cb: () => void) => number, send: () => void): any };

test('hitReportGate coalesces dirty marks, skips stale queued frames and keeps sendNow/dirty state honest', () => {
  const frames: Array<() => void> = [];
  const sent: string[][] = [];
  let snapshot = ['component'];
  const gate = hitGateApi.createHitReportGate(
    (callback: () => void): number => { frames.push(callback); return frames.length; },
    (): void => { sent.push(snapshot.slice()); },
  );
  assert.equal(gate.isDirty(), true, 'initial gate starts dirty for the first report');
  gate.markDirty();
  gate.markDirty();
  gate.markDirty();
  assert.equal(frames.length, 1, 'several mutations collapse into one scheduled frame');
  assert.equal(sent.length, 0);
  frames.shift()!();
  assert.deepEqual(plain(sent), [['component']]);
  assert.equal(gate.isDirty(), false);

  gate.markDirty();
  assert.equal(frames.length, 1);
  gate.sendNow();
  assert.equal(sent.length, 2, 'explicit flush sends immediately');
  assert.equal(gate.isDirty(), false);
  frames.shift()!();
  assert.equal(sent.length, 2, 'the already queued frame skips a redundant duplicate');

  gate.markDirty();
  assert.equal(frames.length, 1, 'a later dirty mark schedules again after the queue drained');
  frames.shift()!();
  assert.equal(sent.length, 3);
});

test('hitReportGate keeps the final empty refresh after sendNow + clear_all/unmount', () => {
  const frames: Array<() => void> = [];
  const sent: string[][] = [];
  let snapshot = ['component', 'spatial_chrome'];
  const gate = hitGateApi.createHitReportGate(
    (callback: () => void): number => { frames.push(callback); return frames.length; },
    (): void => { sent.push(snapshot.slice()); },
  );
  gate.markDirty();
  assert.equal(frames.length, 1);
  gate.sendNow();
  assert.deepEqual(plain(sent), [['component', 'spatial_chrome']]);

  // clear_all/unmount mutates the model while the earlier frame is still queued.
  snapshot = [];
  gate.markDirty();
  gate.markDirty();
  assert.equal(frames.length, 1, 'the queued rAF is reused, no duplicate frame is created');
  frames.shift()!();
  assert.deepEqual(plain(sent), [['component', 'spatial_chrome'], []], 'the final empty region snapshot is delivered');

  // A second teardown (unmount) is not swallowed even when dirty was already reset.
  gate.markDirty();
  snapshot = [];
  assert.equal(frames.length, 1);
  frames.shift()!();
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[2], []);
});

test('sendHitRegions posts an explicit empty hit_regions report without NaN after teardown', () => {
  const posted: any[] = [];
  const context = vm.createContext({
    root: { querySelectorAll: (): any[] => [], querySelector: (): null => null },
    state: { components: new Map() },
    spatial: { active: false },
    window: { devicePixelRatio: 2, innerWidth: 1024, innerHeight: 768 },
    tsMs: (): number => 98765,
    post: (message: any): void => { posted.push(message); },
  });
  vm.runInContext([
    functionSource('sendHitRegions'),
    functionSource('collectHitRegions'),
  ].join('\n'), context);
  vm.runInContext('sendHitRegions()', context);
  assert.equal(posted.length, 1);
  assert.deepEqual(plain(posted[0]), {
    kind: 'hit_regions', coordinateSpace: 'viewportCssPixels', devicePixelRatio: 2,
    tsMs: 98765, regions: [], rects: [],
  });
  assert.equal(JSON.stringify(posted[0]).includes('NaN'), false);
});

// ---------------------------------------------------------------------------
// Component free drag: visibilitychange, secondary pointer and resize abort.
// ---------------------------------------------------------------------------

interface DragHarness {
  window: FakeWindow;
  document: FakeDocument;
  root: FakeNode;
  node: FakeNode;
  context: any;
  events: any[];
  pendingFrames: Map<number, () => void>;
  startDrag(pointerId?: number): any;
  isDragging(): boolean;
}

function createDragHarness(): DragHarness {
  const window = new FakeWindow();
  const document = new FakeDocument();
  const root = new FakeNode('div');
  root.isDocumentRoot = true;
  const node = new FakeNode('section');
  node.className = 'l1-component l1-type-text';
  node.dataset.componentId = 'c1';
  const component: Record<string, any> = {
    id: 'c1', type: 'text', content: 'text', rect: { x: 100, y: 100, width: 200, height: 100 },
  };
  const state = {
    components: new Map<string, any>([['c1', component]]),
    quiz: new Map<string, any>(), table: new Map<string, any>(), chart: new Map<string, any>(),
  };
  root.appendChild(node);
  const events: any[] = [];
  const pendingFrames = new Map<number, () => void>();
  let frameSeq = 0;
  const spatial = {
    selected: new Set<string>(), baseline: new Map<string, any>(), pins: [], annotating: false,
    pinTargetId: null, marquee: null, resize: null, adjust: null, feedback: null,
  };
  const context = vm.createContext({
    window, document, root, state, spatial, Element: FakeNode,
    CSS: { escape: (value: unknown): string => String(value) },
    documentElement: document.documentElement,
    requestAnimationFrame: (callback: () => void): number => {
      frameSeq += 1;
      pendingFrames.set(frameSeq, callback);
      return frameSeq;
    },
    cancelAnimationFrame: (id: number): void => { pendingFrames.delete(id); },
    tsMs: (): number => 1234,
    sendUiEvent: (...args: any[]): void => { events.push(args); },
    queueHitReport: (): void => {},
    refreshSpatialFrameGeometry: (): void => {},
    disposeComponentObservers: (): number => 0,
    spatialSelectionChanged: (): void => {},
  });
  const dragConstStart = hostJs.indexOf('  const DRAG_EXCLUDE_SELECTOR =');
  const dragConstLine = hostJs.indexOf('  const COMPONENT_DRAG_SLOP =', dragConstStart);
  assert.ok(dragConstStart >= 0 && dragConstLine > dragConstStart, 'missing component drag constants');
  const dragConstants = hostJs.slice(dragConstStart, hostJs.indexOf('\n', dragConstLine));
  const code = [
    'let componentDrag = null;',
    dragConstants,
    'finiteNumber', 'isPlainObject', 'rectFor', 'layoutScale', 'clampDragToViewport', 'dragViewportBounds',
    'applyComponentTransform', 'componentPhysicalRect', 'commitDraggedGeometry', 'clearPendingDrop', 'armPendingDrop',
    'finishComponentDrag', 'cancelComponentDrag', 'beginComponentDrag', 'onComponentDragPointerMove',
    'onComponentDragPointerUp', 'onComponentDragPointerCancel', 'onComponentDragKeyDown',
    'onComponentDragWindowBlur', 'onComponentDragLostPointerCapture', 'onComponentDragVisibilityChange',
    'attachComponentDragWindowListeners', 'detachComponentDragWindowListeners', 'installComponentDragHandlers',
    'removeComponent', 'abortSpatialGestures', 'abortActiveHostGestures', 'onSpatialWindowResize',
  ].map((entry) => (entry.startsWith('  ') || entry.startsWith('let ') ? entry : functionSource(entry))).join('\n');
  vm.runInContext(code, context);
  vm.runInContext('installComponentDragHandlers()', context);

  const startDrag = (pointerId = 1): any => {
    const target = new FakeNode('span');
    target.parent = node;
    const event: Record<string, any> = {
      button: 0, defaultPrevented: false, target, pointerId, clientX: 250, clientY: 150,
      preventDefault(): void { this.defaultPrevented = true; },
      stopPropagation(): void {},
    };
    root.emit('pointerdown', event);
    return event;
  };
  return {
    window, document, root, node, context, events, pendingFrames, startDrag,
    isDragging: (): boolean => vm.runInContext('componentDrag !== null', context),
  };
}

function assertDragCleaned(h: DragHarness, pointerId: number): void {
  assert.equal(h.isDragging(), false, 'drag state is cleared');
  assert.equal(h.window.count(), 0, 'all per-gesture window listeners are detached');
  assert.equal(h.document.count('visibilitychange'), 0, 'the per-gesture visibility listener is disposed');
  assert.equal(h.node.hasPointerCapture(pointerId), false, 'pointer capture is released');
  assert.equal(h.node.classList.contains('l1-dragging'), false);
  assert.equal(h.node.listenerCount('lostpointercapture'), 0);
  assert.equal(h.pendingFrames.size, 0, 'pending drag rAF is canceled');
  assert.equal(h.node.__l1DragDx, 0);
  assert.equal(h.node.__l1DragDy, 0);
}

test('component drag visibilitychange hidden aborts and disposes the per-gesture document listener', () => {
  const h = createDragHarness();
  h.startDrag(1);
  assert.equal(h.isDragging(), true);
  assert.equal(h.window.count(), 5, 'five temporary window listeners remain while dragging');
  assert.equal(h.document.count('visibilitychange'), 1, 'visibilitychange listener exists only for the gesture');
  assert.equal(h.node.hasPointerCapture(1), true);

  // A visible-only visibilitychange must not abort an active drag.
  h.document.dispatch('visibilitychange', {});
  assert.equal(h.isDragging(), true);
  assert.equal(h.document.count('visibilitychange'), 1);

  h.document.hidden = true;
  h.document.visibilityState = 'hidden';
  h.document.dispatch('visibilitychange', {});
  assertDragCleaned(h, 1);
});

test('component drag ignores secondary pointers for pointerdown/up/move and keeps its owning pointer', () => {
  const h = createDragHarness();
  h.startDrag(1);
  const beforeX = h.node.__l1DragDx;

  // Secondary pointerdown must not replace the active drag.
  const secondary = new FakeNode('span');
  secondary.parent = h.node;
  h.root.emit('pointerdown', {
    button: 0, defaultPrevented: false, target: secondary, pointerId: 2, clientX: 300, clientY: 150,
    preventDefault(): void { this.defaultPrevented = true; }, stopPropagation(): void {},
  });
  assert.equal(h.isDragging(), true);
  assert.equal(h.window.count(), 5);
  assert.equal(h.node.hasPointerCapture(1), true);
  assert.equal(h.node.hasPointerCapture(2), false);

  h.window.dispatch('pointermove', { pointerId: 2, clientX: 400, clientY: 150, cancelable: true, preventDefault(): void {} });
  h.window.dispatch('pointerup', { pointerId: 2 });
  assert.equal(h.isDragging(), true, 'secondary move/up never owns the drag');
  assert.equal(h.node.__l1DragDx, beforeX);

  h.window.dispatch('pointerup', { pointerId: 1 });
  assertDragCleaned(h, 1);
  assert.equal(h.window.count(), 0);
});

test('onSpatialWindowResize aborts an active component drag and cleans all gesture state', () => {
  const h = createDragHarness();
  h.startDrag(3);
  const resizeBefore = h.window.count('resize');
  assert.equal(resizeBefore, 0, 'no per-gesture resize listener is attached');
  vm.runInContext('onSpatialWindowResize()', h.context);
  assertDragCleaned(h, 3);
  h.startDrag(4);
  h.document.hidden = true;
  h.document.visibilityState = 'hidden';
  h.document.dispatch('visibilitychange', {});
  assertDragCleaned(h, 4);
});

// ---------------------------------------------------------------------------
// Marquee selection: pointerId-filtered cancel, blur / hidden / resize / teardown.
// ---------------------------------------------------------------------------

interface MarqueeHarness {
  window: FakeWindow;
  document: FakeDocument;
  root: FakeNode;
  spatial: any;
  api: any;
  gate: { dirty: boolean; sends: number; isDirty(): boolean; sendNow(): void };
  queueCalls: { value: number };
}

function createMarqueeHarness(): MarqueeHarness {
  const window = new FakeWindow();
  const document = new FakeDocument();
  const root = new FakeNode('div');
  root.isDocumentRoot = true;
  const spatial: any = {
    active: true, selected: new Set(['c1']), baseline: new Map([['c1', { x: 100, y: 100, width: 200, height: 100 }]]),
    pins: [], annotating: false, pinTargetId: null, marquee: null, resize: null, adjust: null, feedback: null, seq: 0,
  };
  const state = {
    components: new Map<string, any>([['c1', { id: 'c1', type: 'text', rect: { x: 100, y: 100, width: 200, height: 100 } }]]),
    quiz: new Map<string, any>(), table: new Map<string, any>(), chart: new Map<string, any>(),
  };
  const gate = {
    dirty: false, sends: 0,
    isDirty(): boolean { return this.dirty; },
    sendNow(): void { this.sends += 1; this.dirty = false; },
  };
  const queueCalls = { value: 0 };
  const context = vm.createContext({
    window, document, root, state, spatial, Element: FakeNode,
    spatialLayerNode: null,
    el: (tag: string, className = '', text?: string): FakeNode => {
      const node = new FakeNode(tag);
      node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    },
    CSS: { escape: (value: unknown): string => String(value) },
    documentElement: document.documentElement,
    hitReportGate: gate,
    componentDrag: null,
    cancelComponentDrag: (): void => {},
    inkState: { blocks: [] },
    inkDeactivate: (): void => {},
    spatialCloseFeedback: (): void => {},
    spatialSelectionChanged: (): void => {},
    spatialSetSelection: (): void => {},
    spatialAddPin: (): void => {},
    spatialComponentNode: (): null => null,
    beginSpatialHandleGesture: (): void => {},
    disposeComponentObservers: (): number => 0,
    queueHitReport: (): void => { queueCalls.value += 1; },
    refreshSpatialFrameGeometry: (): void => {},
    syncSpatialChrome: (): void => {},
    onSpatialWindowKeyDown: (): void => {},
  });
  const code = [
    functionSource('flushHitReportIfHidden'),
    functionSource('spatialRectFromPoints'),
    functionSource('spatialLayer'),
    functionSource('spatialBeginMarquee'),
    functionSource('finishSpatialMarquee'),
    functionSource('onSpatialPointerMove'),
    functionSource('onSpatialPointerUp'),
    functionSource('onSpatialPointerCancel'),
    functionSource('abortSpatialGestures'),
    functionSource('abortActiveHostGestures'),
    functionSource('onSpatialWindowBlur'),
    functionSource('onSpatialVisibilityChange'),
    functionSource('onSpatialWindowResize'),
    functionSource('installSpatialHandlers'),
    functionSource('clearComponents'),
    functionSource('removeComponent'),
  ].join('\n');
  vm.runInContext(code, context);
  vm.runInContext('installSpatialHandlers()', context);
  const api = vm.runInContext(
    '({ spatialBeginMarquee, finishSpatialMarquee, onSpatialPointerCancel, installSpatialHandlers, clearComponents, removeComponent })',
    context,
  ) as any;
  return { window, document, root, spatial, api, gate, queueCalls };
}

function marqueeStartEvent(pointerId: number, clientX = 50, clientY = 60): Record<string, any> {
  return {
    button: 0, pointerId, clientX, clientY, shiftKey: false, cancelable: true, target: null,
    prevented: false, stopped: false,
    preventDefault(): void { this.prevented = true; },
    stopPropagation(): void { this.stopped = true; },
  };
}

function assertMarqueeCleaned(h: MarqueeHarness, pointerId: number): void {
  assert.equal(h.spatial.marquee, null, 'marquee state is cleared');
  assert.equal(h.document.documentElement.hasPointerCapture(pointerId), false, 'marquee capture is released');
  assert.equal(h.root.querySelector('.l1-spatial-marquee'), null, 'no ghost marquee node remains');
}

test('marquee pointercancel filters by pointerId; secondary pointerdown cannot overwrite an active marquee', () => {
  const h = createMarqueeHarness();
  h.api.spatialBeginMarquee(marqueeStartEvent(7, 20, 30));
  const active = h.spatial.marquee;
  assert.ok(active);
  assert.equal(h.document.documentElement.hasPointerCapture(7), true);
  assert.equal(h.root.querySelector('.l1-spatial-marquee'), active.node);

  // A second pointer (pointerdown) is ignored while the first pointer owns the marquee.
  h.window.dispatch('pointerdown', marqueeStartEvent(8, 60, 70));
  assert.equal(h.spatial.marquee, active, 'marquee owner is unchanged');
  assert.equal(h.spatial.marquee.pointerId, 7);

  // Pointercancel from another pointer must not cancel the owner's marquee.
  h.window.dispatch('pointercancel', marqueeStartEvent(99));
  assert.equal(h.spatial.marquee, active);
  assert.equal(h.window.count('pointercancel'), 1);

  h.window.dispatch('pointercancel', marqueeStartEvent(7));
  assertMarqueeCleaned(h, 7);
});

test('marquee aborts cleanly on window blur, visibility hidden, and resize; visible change keeps it alive', () => {
  const h = createMarqueeHarness();
  assert.equal(h.window.count('blur'), 1, 'global blur listener is installed');
  assert.equal(h.window.count('resize'), 1, 'global resize listener is installed');
  assert.equal(h.document.count('visibilitychange'), 1, 'document visibility listener is installed');

  h.api.spatialBeginMarquee(marqueeStartEvent(10));
  h.window.dispatch('blur', {});
  assertMarqueeCleaned(h, 10);
  assert.equal(h.window.count('blur'), 1, 'global blur listener remains permanent with no duplicate');
  assert.equal(h.window.count('resize'), 1);

  h.api.spatialBeginMarquee(marqueeStartEvent(11));
  h.document.hidden = true;
  h.document.visibilityState = 'hidden';
  h.gate.dirty = true;
  h.gate.sends = 0;
  h.document.dispatch('visibilitychange', {});
  assertMarqueeCleaned(h, 11);
  assert.equal(h.gate.sends, 1, 'hidden visibility flushes the dirty final hit report synchronously');

  h.document.hidden = false;
  h.document.visibilityState = 'visible';
  h.api.spatialBeginMarquee(marqueeStartEvent(12));
  h.document.dispatch('visibilitychange', {});
  assert.ok(h.spatial.marquee, 'a visible-only visibilitychange must not cancel the marquee');

  const beforeResize = h.queueCalls.value;
  h.window.dispatch('resize', {});
  assertMarqueeCleaned(h, 12);
  assert.ok(h.queueCalls.value > beforeResize, 'resize requests a hit-region refresh');
});

test('clear_all and removeComponent abort active marquee, release capture and remove transient DOM', () => {
  const h = createMarqueeHarness();
  h.api.spatialBeginMarquee(marqueeStartEvent(20));
  const hadActive = h.spatial.marquee;
  assert.ok(hadActive);
  const ghost = hadActive.node;
  h.api.clearComponents();
  assert.equal(h.spatial.marquee, null);
  assert.equal(h.document.documentElement.hasPointerCapture(20), false);
  assert.equal(ghost.parent, null);
  assert.equal(h.root.querySelector('.l1-spatial-layer'), null);

  const h2 = createMarqueeHarness();
  h2.api.spatialBeginMarquee(marqueeStartEvent(21));
  const ghost2 = h2.spatial.marquee.node;
  h2.api.removeComponent('c1');
  assert.equal(h2.spatial.marquee, null);
  assert.equal(h2.document.documentElement.hasPointerCapture(21), false);
  assert.equal(ghost2.parent, null);
});

test('marquee/pointercancel/blur/resize wiring stays frameless and focus-free without extra resets', () => {
  const install = functionSource('installSpatialHandlers');
  assert.ok(install.includes("window.addEventListener('blur', onSpatialWindowBlur)"));
  assert.ok(install.includes("window.addEventListener('resize', onSpatialWindowResize)"));
  assert.ok(install.includes("document.addEventListener('visibilitychange', onSpatialVisibilityChange)"));
  const cancelHandler = functionSource('onSpatialPointerCancel');
  assert.ok(cancelHandler.includes('pointerId'));
  assert.ok(functionSource('onSpatialVisibilityChange').includes('abortActiveHostGestures()'));
  assert.ok(functionSource('onSpatialVisibilityChange').includes('flushHitReportIfHidden()'));
  assert.ok(functionSource('abortActiveHostGestures').includes('cancelComponentDrag()'));
  assert.ok(functionSource('abortSpatialGestures').includes('finishSpatialMarquee(false)'));
  assert.ok(functionSource('onComponentDragVisibilityChange').includes('cancelComponentDrag()'));
  assert.ok(functionSource('attachComponentDragWindowListeners').includes("document.addEventListener('visibilitychange', onComponentDragVisibilityChange)"));
  assert.ok(functionSource('detachComponentDragWindowListeners').includes("document.removeEventListener('visibilitychange', onComponentDragVisibilityChange)"));
  assert.ok(functionSource('clearComponents').includes('abortSpatialGestures()'));
  assert.ok(functionSource('renderAll').includes('abortSpatialGestures()'));
  assert.ok(functionSource('removeComponent').includes('abortSpatialGestures()'));
  assert.ok(functionSource('mountComponent').includes('abortSpatialGestures()'));
  assert.doesNotMatch(hostJs, /\.focus\s*\(/);
  // The shared frameless component rule is untouched; cleanup helpers add no chrome.
  for (const token of ['background: transparent;', 'border: 0;', 'border-radius: 0;', 'box-shadow: none;', 'backdrop-filter: none;']) {
    assert.ok(hostCss.slice(hostCss.indexOf('.l1-frameless {')).includes(token), 'frameless component CSS gate changed: ' + token);
  }
  for (const name of ['onSpatialWindowBlur', 'onSpatialVisibilityChange', 'onSpatialWindowResize', 'abortSpatialGestures', 'abortActiveHostGestures', 'onComponentDragVisibilityChange', 'finishSpatialMarquee']) {
    assert.doesNotMatch(functionSource(name), /background|border|box-shadow|zIndex|window\.open/, name + ' must not add chrome');
  }
  assert.doesNotThrow(() => new vm.Script(hostJs, { filename: 'host.js' }));
});
