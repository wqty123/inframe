import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as vm from 'node:vm';

const HOST_DIR = new URL('../../../native/win-layer1/assets/l1-host/', import.meta.url);
const hostJs = readFileSync(new URL('host.js', HOST_DIR), 'utf8');
const hostCss = readFileSync(new URL('host.css', HOST_DIR), 'utf8');

function functionSource(name: string): string {
  const marker = '  function ' + name + '(';
  const start = hostJs.indexOf(marker);
  assert.ok(start >= 0, 'missing host function: ' + name);
  const end = hostJs.indexOf('\n  }', start);
  assert.ok(end > start, 'unterminated host function: ' + name);
  return hostJs.slice(start, end + 4);
}

function captureOf(options: any): boolean {
  return typeof options === 'boolean' ? options : Boolean(options && options.capture);
}

interface ListenerRecord {
  type: string;
  listener: (event?: any) => void;
  capture: boolean;
}

class FakeWindow {
  innerWidth = 1024;
  innerHeight = 768;
  devicePixelRatio = 1;
  listeners: ListenerRecord[] = [];

  addEventListener(type: string, listener: (event?: any) => void, options?: any): void {
    this.listeners.push({ type, listener, capture: captureOf(options) });
  }

  removeEventListener(type: string, listener: (event?: any) => void, options?: any): void {
    const capture = captureOf(options);
    const index = this.listeners.findIndex((entry) =>
      entry.type === type && entry.listener === listener && entry.capture === capture);
    if (index >= 0) this.listeners.splice(index, 1);
  }

  emit(type: string, event: any = {}): void {
    for (const entry of [...this.listeners]) {
      if (entry.type === type) entry.listener.call(this, event);
    }
  }

  count(type?: string): number {
    return this.listeners.filter((entry) => type === undefined || entry.type === type).length;
  }
}

class FakeElement {
  [key: string]: any;
  tagName: string;
  className = '';
  textContent = '';
  innerHTML: string | undefined;
  dataset: Record<string, any> = {};
  attributes: Record<string, string> = {};
  style: Record<string, any> = {};
  childNodes: FakeElement[] = [];
  parent: FakeElement | null = null;
  listeners: ListenerRecord[] = [];
  capturedPointers = new Set<number>();
  componentNode: FakeElement | null = null;
  bounds = { left: 100, top: 100, width: 200, height: 100 };
  value = '';
  min = '';
  max = '';
  step = '';
  title = '';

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
      if (next) this.classList.add(token);
      else this.classList.remove(token);
      return next;
    },
  };

  constructor(tagName: string) {
    this.tagName = tagName;
  }

  appendChild(child: FakeElement): FakeElement {
    this.childNodes.push(child);
    child.parent = this;
    return child;
  }

  remove(): void {
    const parent = this.parent;
    if (!parent) return;
    const index = parent.childNodes.indexOf(this);
    if (index >= 0) parent.childNodes.splice(index, 1);
    this.parent = null;
  }

  setAttribute(name: string, value: unknown): void {
    this.attributes[name] = String(value);
    if (name === 'class') this.className = String(value);
  }

  addEventListener(type: string, listener: (event?: any) => void, options?: any): void {
    this.listeners.push({ type, listener, capture: captureOf(options) });
  }

  removeEventListener(type: string, listener: (event?: any) => void, options?: any): void {
    const capture = captureOf(options);
    const index = this.listeners.findIndex((entry) =>
      entry.type === type && entry.listener === listener && entry.capture === capture);
    if (index >= 0) this.listeners.splice(index, 1);
  }

  emit(type: string, event: any = {}): void {
    for (const entry of [...this.listeners]) {
      if (entry.type === type) entry.listener.call(this, event);
    }
  }

  countListeners(type?: string): number {
    return this.listeners.filter((entry) => type === undefined || entry.type === type).length;
  }

  closest(selector: string): FakeElement | null {
    if (selector === '.l1-component') return this.componentNode;
    return null;
  }

  getBoundingClientRect(): Record<string, number> {
    return {
      x: this.bounds.left,
      y: this.bounds.top,
      left: this.bounds.left,
      top: this.bounds.top,
      width: this.bounds.width,
      height: this.bounds.height,
      right: this.bounds.left + this.bounds.width,
      bottom: this.bounds.top + this.bounds.height,
    };
  }

  setPointerCapture(pointerId: number): void {
    this.capturedPointers.add(pointerId);
  }

  releasePointerCapture(pointerId: number): void {
    this.capturedPointers.delete(pointerId);
  }

  hasPointerCapture(pointerId: number): boolean {
    return this.capturedPointers.has(pointerId);
  }

  querySelector(selector: string): FakeElement | null {
    const match = /^\[data-component-id="(.+)"\]$/.exec(selector);
    if (!match) return null;
    const id = match[1];
    const visit = (node: FakeElement): FakeElement | null => {
      if (node.dataset.componentId === id) return node;
      for (const child of node.childNodes) {
        const found = visit(child);
        if (found) return found;
      }
      return null;
    };
    for (const child of this.childNodes) {
      const found = visit(child);
      if (found) return found;
    }
    return null;
  }
}

function hasClass(node: FakeElement, token: string): boolean {
  return node.className.split(/\s+/).includes(token);
}

function findAll(root: FakeElement, token: string): FakeElement[] {
  const found: FakeElement[] = [];
  const visit = (node: FakeElement): void => {
    if (hasClass(node, token)) found.push(node);
    for (const child of node.childNodes) visit(child);
  };
  visit(root);
  return found;
}

function findByTag(root: FakeElement, tagName: string): FakeElement[] {
  const found: FakeElement[] = [];
  const visit = (node: FakeElement): void => {
    if (node.tagName === tagName) found.push(node);
    for (const child of node.childNodes) visit(child);
  };
  visit(root);
  return found;
}

// ---------------------------------------------------------------------------
// Component free drag: per-gesture window listeners + full abort cleanup
// ---------------------------------------------------------------------------

interface ComponentDragHarness {
  window: FakeWindow;
  root: FakeElement;
  node: FakeElement;
  context: any;
  state: { components: Map<string, any>; quiz: Map<string, any>; table: Map<string, any>; chart: Map<string, any> };
  events: any[];
  pendingFrames: Map<number, (...args: any[]) => void>;
  startDrag(pointerId?: number): Record<string, any>;
  isDragging(): boolean;
}

function createComponentDragHarness(): ComponentDragHarness {
  const windowStub = new FakeWindow();
  const root = new FakeElement('div');
  const node = new FakeElement('section');
  node.className = 'l1-component l1-type-text';
  node.dataset.componentId = 'c1';
  const component: Record<string, any> = {
    id: 'c1',
    type: 'text',
    content: 'text',
    rect: { x: 100, y: 100, width: 200, height: 100 },
  };
  const state = {
    components: new Map<string, any>([['c1', component]]),
    quiz: new Map<string, any>(),
    table: new Map<string, any>(),
    chart: new Map<string, any>(),
  };
  root.appendChild(node);
  const events: any[] = [];
  const pendingFrames = new Map<number, (...args: any[]) => void>();
  let frameSeq = 0;
  const spatial = { selected: new Set<string>() };

  const context = vm.createContext({
    window: windowStub,
    root,
    state,
    spatial,
    Element: FakeElement,
    CSS: { escape: (value: string): string => String(value) },
    document: { documentElement: { clientWidth: 1024, clientHeight: 768 } },
    requestAnimationFrame: (callback: (...args: any[]) => void): number => {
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
  const dragConstEnd = hostJs.indexOf('\n', dragConstLine);
  const dragConstants = hostJs.slice(dragConstStart, dragConstEnd);

  const code = [
    'let componentDrag = null;',
    dragConstants,
    'finiteNumber',
    'isPlainObject',
    'rectFor',
    'layoutScale',
    'clampDragToViewport',
    'dragViewportBounds',
    'applyComponentTransform',
    'componentPhysicalRect',
    'commitDraggedGeometry',
    'clearPendingDrop',
    'armPendingDrop',
    'finishComponentDrag',
    'cancelComponentDrag',
    'beginComponentDrag',
    'onComponentDragPointerMove',
    'onComponentDragPointerUp',
    'onComponentDragPointerCancel',
    'onComponentDragKeyDown',
    'onComponentDragWindowBlur',
    'onComponentDragLostPointerCapture',
    'attachComponentDragWindowListeners',
    'detachComponentDragWindowListeners',
    'installComponentDragHandlers',
    'removeComponent',
  ].map((entry) => (entry.startsWith('  ') || entry.startsWith('let ') ? entry : functionSource(entry))).join('\n');
  vm.runInContext(code, context);
  vm.runInContext('installComponentDragHandlers()', context);

  const startDrag = (pointerId = 1): Record<string, any> => {
    const target = new FakeElement('span');
    target.componentNode = node;
    const event: Record<string, any> = {
      button: 0,
      defaultPrevented: false,
      target,
      pointerId,
      clientX: 250,
      clientY: 150,
      preventDefault(): void { this.defaultPrevented = true; },
      stopPropagation(): void {},
    };
    root.emit('pointerdown', event);
    return event;
  };

  return {
    window: windowStub,
    root,
    node,
    context,
    state,
    events,
    pendingFrames,
    startDrag,
    isDragging: (): boolean => vm.runInContext('componentDrag !== null', context),
  };
}

function assertComponentDragCleaned(h: ComponentDragHarness, pointerId = 1): void {
  assert.equal(h.isDragging(), false);
  assert.equal(h.window.count(), 0, 'every window listener must be detached');
  assert.equal(h.node.hasPointerCapture(pointerId), false, 'pointer capture must be released');
  assert.equal(h.node.classList.contains('l1-dragging'), false);
  assert.equal(h.node.countListeners('lostpointercapture'), 0);
  assert.equal(h.node.__l1DragDx, 0);
  assert.equal(h.node.__l1DragDy, 0);
  assert.equal(h.pendingFrames.size, 0, 'any pending drag rAF must be cancelled');
}

test('component drag installs window listeners only for the gesture and no idle listeners exist', () => {
  const h = createComponentDragHarness();
  assert.equal(h.window.count(), 0, 'installComponentDragHandlers must not attach idle window listeners');
  assert.ok(h.root.countListeners('pointerdown') >= 1);
  const event = h.startDrag();
  assert.equal(event.defaultPrevented, true, 'drag still suppresses focus/default selection');
  assert.equal(h.isDragging(), true);
  assert.equal(h.node.hasPointerCapture(1), true);
  assert.equal(h.node.classList.contains('l1-dragging'), true);
  assert.equal(h.window.count(), 5, 'move/up/cancel/keydown/blur exist only during the gesture');
  assert.equal(h.window.count('pointermove'), 1);
  assert.equal(h.window.count('pointerup'), 1);
  assert.equal(h.window.count('pointercancel'), 1);
  assert.equal(h.window.count('keydown'), 1);
  assert.equal(h.window.count('blur'), 1);
  assert.equal(h.node.countListeners('lostpointercapture'), 1);

  // A success pointerup without movement also cleans everything.
  h.window.emit('pointerup', { pointerId: 1, clientX: 250, clientY: 150 });
  assertComponentDragCleaned(h);
});

test('component drag pointercancel and lostpointercapture abort cleanly, including pending rAF', () => {
  const h = createComponentDragHarness();
  h.startDrag();
  const move = {
    pointerId: 1,
    clientX: 280,
    clientY: 150,
    cancelable: true,
    prevented: false,
    preventDefault(): void { this.prevented = true; },
  };
  h.window.emit('pointermove', move);
  assert.equal(h.node.__l1DragDx, 30);
  assert.equal(h.pendingFrames.size, 1, 'drag move schedules at most one rAF');
  h.window.emit('pointercancel', { pointerId: 1 });
  assertComponentDragCleaned(h);

  const lost = createComponentDragHarness();
  lost.startDrag(2);
  lost.node.emit('lostpointercapture', { pointerId: 2 });
  assertComponentDragCleaned(lost, 2);
  assert.equal(lost.state.components.has('c1'), true, 'capture loss cancels without removing the component');
});

test('component drag cleans up on window blur, Escape and component unmount', () => {
  const blurred = createComponentDragHarness();
  blurred.startDrag();
  blurred.window.emit('blur', {});
  assertComponentDragCleaned(blurred);

  const escaped = createComponentDragHarness();
  const startEvent = escaped.startDrag();
  const keyEvent = {
    key: 'Escape',
    cancelable: true,
    prevented: false,
    stopPropagation(): void {},
    preventDefault(): void { this.prevented = true; },
  };
  escaped.window.emit('keydown', keyEvent);
  assert.equal(keyEvent.prevented, true);
  assertComponentDragCleaned(escaped);
  assert.equal(startEvent.defaultPrevented, true);

  const unmounted = createComponentDragHarness();
  unmounted.startDrag();
  vm.runInContext("removeComponent('c1')", unmounted.context);
  assertComponentDragCleaned(unmounted);
  assert.equal(unmounted.state.components.has('c1'), false);
  assert.equal(unmounted.node.parent, null);
  assert.equal(unmounted.root.childNodes.length, 0);
});

test('component drag ignores other pointer ids and keeps ownership until its own pointer ends', () => {
  const h = createComponentDragHarness();
  h.startDrag(5);
  h.window.emit('pointercancel', { pointerId: 99 });
  assert.equal(h.isDragging(), true, 'another pointer must not cancel this drag');
  assert.equal(h.window.count(), 5);
  h.window.emit('pointerup', { pointerId: 99 });
  assert.equal(h.isDragging(), true);
  h.window.emit('pointerup', { pointerId: 5 });
  assertComponentDragCleaned(h, 5);
});

// ---------------------------------------------------------------------------
// Live Surface node drag: same per-gesture listener discipline
// ---------------------------------------------------------------------------

interface LiveDragHarness {
  window: FakeWindow;
  canvas: FakeElement;
  nodes: Array<Record<string, any>>;
  drawCalls: { value: number };
  reports: { value: number };
  dispose(): void;
  startDrag(pointerId?: number, clientX?: number, clientY?: number): Record<string, any>;
}

function createLiveDragHarness(): LiveDragHarness {
  const windowStub = new FakeWindow();
  const canvas = new FakeElement('canvas');
  canvas.bounds = { left: 0, top: 0, width: 400, height: 200 };
  const nodes: Array<Record<string, any>> = [
    { id: 'n1', x: 0.25, y: 0.5 },
    { id: 'n2', x: 0.75, y: 0.5 },
  ];
  const drawCalls = { value: 0 };
  const reports = { value: 0 };
  const context = vm.createContext({
    window: windowStub,
    clamp: (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value)),
  });
  vm.runInContext(functionSource('installLiveSurfaceNodeDrag'), context);
  const install = vm.runInContext('installLiveSurfaceNodeDrag', context) as (
    canvas: FakeElement, nodes: Array<Record<string, any>>, draw: () => void, reportFinal: () => void,
  ) => () => void;
  const dispose = install(canvas, nodes, () => { drawCalls.value += 1; }, () => { reports.value += 1; });

  const startDrag = (pointerId = 7, clientX = 100, clientY = 100): Record<string, any> => {
    const event: Record<string, any> = {
      button: 0,
      pointerId,
      clientX,
      clientY,
      prevented: false,
      stopped: false,
      preventDefault(): void { this.prevented = true; },
      stopPropagation(): void { this.stopped = true; },
    };
    canvas.emit('pointerdown', event);
    return event;
  };

  return { window: windowStub, canvas, nodes, drawCalls, reports, dispose, startDrag };
}

function assertLiveDragCleaned(h: LiveDragHarness, pointerId = 7): void {
  assert.equal(h.window.count(), 0, 'every temporary window listener must be detached');
  assert.equal(h.canvas.countListeners('lostpointercapture'), 0);
  assert.equal(h.canvas.hasPointerCapture(pointerId), false, 'pointer capture must be released');
  assert.equal(h.canvas.countListeners('pointermove'), 0, 'no permanent canvas move listener');
  assert.equal(h.canvas.countListeners('pointerup'), 0);
  assert.equal(h.canvas.countListeners('pointercancel'), 0);
}

test('live surface node drag uses temporary window listeners and updates the node only while dragging', () => {
  const h = createLiveDragHarness();
  assert.equal(h.window.count(), 0);
  assert.equal(h.canvas.countListeners('pointerdown'), 1);
  assert.equal(h.canvas.countListeners('pointermove'), 0);
  assert.equal(h.canvas.countListeners('pointerup'), 0);
  assert.equal(h.canvas.countListeners('pointercancel'), 0);
  assert.equal(h.canvas.countListeners('lostpointercapture'), 0);

  const event = h.startDrag();
  assert.equal(event.prevented, true);
  assert.equal(event.stopped, true, 'node drag must not start the whole-component drag');
  assert.equal(h.canvas.hasPointerCapture(7), true);
  assert.equal(h.window.count(), 5);
  assert.equal(h.canvas.countListeners('lostpointercapture'), 1);
  assert.equal(h.canvas.countListeners('pointermove'), 0, 'move/up are temporary window listeners, not idle canvas listeners');

  h.window.emit('pointermove', { pointerId: 7, clientX: 300, clientY: 100 });
  assert.equal(h.nodes[0]!.x, 0.75);
  assert.equal(h.nodes[0]!.y, 0.5);
  assert.equal(h.drawCalls.value, 1);

  h.window.emit('pointerup', { pointerId: 7 });
  assert.equal(h.reports.value, 1, 'pointerup still reports liveSurface.state');
  assertLiveDragCleaned(h);
  assert.equal(h.canvas.countListeners('pointerdown'), 1, 'the per-node pointerdown remains for the next gesture');

  // No listener remains: late moves cannot mutate the node.
  h.window.emit('pointermove', { pointerId: 7, clientX: 0, clientY: 0 });
  assert.equal(h.nodes[0]!.x, 0.75);
});

test('live surface node drag aborts on pointercancel, lostpointercapture, blur and Escape without leaks', () => {
  const cancelled = createLiveDragHarness();
  cancelled.startDrag();
  cancelled.window.emit('pointercancel', { pointerId: 7 });
  assertLiveDragCleaned(cancelled);
  assert.equal(cancelled.reports.value, 1, 'pointercancel keeps the prior final-state report');

  const lost = createLiveDragHarness();
  lost.startDrag();
  lost.canvas.emit('lostpointercapture', { pointerId: 7 });
  assertLiveDragCleaned(lost);

  const blurred = createLiveDragHarness();
  blurred.startDrag();
  blurred.window.emit('blur', {});
  assertLiveDragCleaned(blurred);

  const escaped = createLiveDragHarness();
  escaped.startDrag();
  const keyEvent = {
    key: 'Escape',
    cancelable: true,
    prevented: false,
    stopped: false,
    preventDefault(): void { this.prevented = true; },
    stopPropagation(): void { this.stopped = true; },
  };
  escaped.window.emit('keydown', keyEvent);
  assert.equal(keyEvent.prevented, true);
  assert.equal(keyEvent.stopped, true);
  assertLiveDragCleaned(escaped);

  // Wrong pointer ids never end the active drag.
  const wrong = createLiveDragHarness();
  wrong.startDrag(11);
  wrong.window.emit('pointercancel', { pointerId: 99 });
  assert.equal(wrong.window.count(), 5);
  assert.equal(wrong.canvas.hasPointerCapture(11), true);
  wrong.window.emit('pointerup', { pointerId: 11 });
  assertLiveDragCleaned(wrong, 11);
});

test('live surface node drag unmount/dispose detaches window listeners and the pointerdown listener', () => {
  const h = createLiveDragHarness();
  h.startDrag();
  h.dispose();
  assertLiveDragCleaned(h);
  assert.equal(h.canvas.countListeners('pointerdown'), 0, 'unmount removes the per-node pointerdown too');
  assert.equal(h.canvas.countListeners(), 0);
  h.window.emit('pointermove', { pointerId: 7, clientX: 0, clientY: 0 });
  assert.equal(h.nodes[0]!.x, 0.25, 'a disposed drag can never mutate a node');

  // After disposal a new pointerdown must be inert.
  h.startDrag();
  assert.equal(h.window.count(), 0);
  assert.equal(h.canvas.hasPointerCapture(7), false);

  const renderSource = functionSource('renderLiveSurface');
  assert.ok(renderSource.includes('installLiveSurfaceNodeDrag(canvas, nodes, draw, reportFinal)'));
  assert.ok(renderSource.includes('disposeLiveNodeDragAndObserver'));
  assert.ok(renderSource.includes('wrap.__l1Dispose = disposeLiveNodeDragAndObserver'));
  assert.ok(!renderSource.includes("canvas.addEventListener('pointermove'"));
  assert.ok(!renderSource.includes("canvas.addEventListener('pointerup'"));
  assert.ok(!renderSource.includes("canvas.addEventListener('pointercancel'"));
});

test('drag wiring keeps zero idle window listeners and adds no focus calls or capture residue on cleanup', () => {
  const installSource = functionSource('installComponentDragHandlers');
  assert.ok(!installSource.includes('window.addEventListener('), 'install must not add persistent drag window listeners');
  assert.ok(installSource.includes("root.addEventListener('pointerdown'"));
  assert.ok(functionSource('finishComponentDrag').includes('detachComponentDragWindowListeners(drag)'));
  assert.ok(functionSource('cancelComponentDrag').includes('detachComponentDragWindowListeners(drag)'));
  for (const name of ['onComponentDragKeyDown', 'onComponentDragWindowBlur', 'onComponentDragLostPointerCapture']) {
    assert.ok(functionSource(name).includes('cancelComponentDrag()'), name + ' must cancel through the shared cleanup');
  }
  for (const name of ['installComponentDragHandlers', 'beginComponentDrag', 'installLiveSurfaceNodeDrag']) {
    const src = functionSource(name);
    assert.doesNotMatch(src, /\.focus\s*\(/, name + ' must never move focus');
    assert.doesNotMatch(src, /window\.open|showModal|alert\s*\(/, name + ' must never open chrome');
  }
  assert.doesNotThrow(() => new vm.Script(hostJs, { filename: 'host.js' }));
});


// ---------------------------------------------------------------------------
// KaTeX boundary guards: oversized/malformed/unsafe TeX -> bounded plain text
// ---------------------------------------------------------------------------

const katexPureStart = hostJs.indexOf('// <l1-katex-pure>');
const katexPureEnd = hostJs.indexOf('// </l1-katex-pure>', katexPureStart);
assert.ok(katexPureStart >= 0 && katexPureEnd > katexPureStart, 'host.js must expose the l1-katex-pure block');
const katexPure = hostJs.slice(katexPureStart, katexPureEnd);

interface MathHarness {
  renderMath(component: Record<string, any>): FakeElement;
  appendRichText(target: FakeElement, text: string): void;
  renderKatexSanitized(tex: unknown, displayMode: boolean): { ok: boolean; reason?: string; html?: string };
  katexFallbackText(value: unknown): string;
  katexCalls: Array<{ source: string; displayMode: boolean }>;
}

function createMathHarness(): MathHarness {
  const katexCalls: Array<{ source: string; displayMode: boolean }> = [];
  const windowStub = {
    katex: {
      renderToString(source: string, options: Record<string, any>): string {
        katexCalls.push({ source, displayMode: Boolean(options && options.displayMode) });
        if (source.includes('\\frac{1}{')) throw new Error('KaTeX parse error: Unexpected end of input');
        if (source.includes('<script')) throw new Error('KaTeX parse error: invalid markup');
        return '<span class="katex">safe-rendered</span>';
      },
    },
  };
  const documentStub = {
    createElement: (tag: string): FakeElement => new FakeElement(tag),
    createTextNode: (text: string): FakeElement => {
      const node = new FakeElement('#text');
      node.textContent = text;
      return node;
    },
  };
  const context = vm.createContext({
    window: windowStub,
    document: documentStub,
    queueHitReport: (): void => {},
    ensureKatex: (): Promise<boolean> => Promise.resolve(true),
    sanitizeKatexHtml: (html: string): string => String(html),
  });
  vm.runInContext([
    katexPure,
    functionSource('isPlainObject'),
    functionSource('el'),
    functionSource('renderKatexSanitized'),
    functionSource('renderMathInto'),
    functionSource('renderMath'),
    functionSource('appendRichText'),
  ].join('\n'), context);
  return {
    renderMath: vm.runInContext('renderMath', context) as (component: Record<string, any>) => FakeElement,
    appendRichText: vm.runInContext('appendRichText', context) as (target: FakeElement, text: string) => void,
    renderKatexSanitized: vm.runInContext('renderKatexSanitized', context) as MathHarness['renderKatexSanitized'],
    katexFallbackText: vm.runInContext('katexFallbackText', context) as (value: unknown) => string,
    katexCalls,
  };
}

test('katexFallbackText bounds long/control TeX to plain text and never emits lone surrogates', () => {
  const h = createMathHarness();
  const long = 'x'.repeat(10000);
  const fallback = h.katexFallbackText(long);
  assert.equal(fallback.length, 513, '512 code units plus one truncation ellipsis');
  assert.ok(fallback.startsWith('x'.repeat(512)));
  assert.ok(fallback.endsWith('…'));
  assert.equal(h.katexFallbackText('x^2').includes('x^2'), true);
  const control = h.katexFallbackText('a\u0000b\u202Ec');
  assert.ok(!control.includes('\u0000'));
  assert.ok(!control.includes('\u202E'));
  assert.ok(control.includes('\uFFFD'));
  const split = h.katexFallbackText('a'.repeat(511) + '😀' + 'b');
  assert.doesNotMatch(split, /[\uD800-\uDFFF]/);
  assert.ok(split.length <= 513);
});

test('renderMath fails closed for oversized, malformed, unsafe and control TeX with bounded textContent', () => {
  const h = createMathHarness();
  const huge = h.renderMath({ math: 'x'.repeat(10000) });
  assert.equal(huge.dataset.mathStatus, 'oversized');
  const hugeCode = huge.childNodes[0]!;
  assert.equal(hugeCode.tagName, 'code');
  assert.ok(hugeCode.className.includes('l1-math-fallback'));
  assert.ok(hugeCode.className.includes('l1-math-block'));
  assert.equal(hugeCode.dataset.mathStatus, 'oversized');
  assert.equal(hugeCode.childNodes.length, 0, 'fallback is text only, no parsed HTML');
  assert.ok(hugeCode.textContent.length <= 513);
  assert.ok(hugeCode.textContent.endsWith('…'));
  assert.equal(huge.innerHTML, undefined, 'the oversized formula never reaches innerHTML');
  assert.equal(h.katexCalls.length, 0, 'oversized TeX is rejected before KaTeX');

  const malformed = h.renderMath({ math: '\\frac{1}{<script>alert(1)</script>' });
  assert.equal(malformed.dataset.mathStatus, 'malformed');
  const malformedCode = malformed.childNodes[0]!;
  assert.equal(malformedCode.dataset.mathStatus, 'malformed');
  assert.equal(malformedCode.childNodes.length, 0);
  assert.ok(malformedCode.textContent.includes('<script>'), 'the literal payload stays plain text');
  assert.equal(findByTag(malformed, 'script').length, 0, 'a rejected formula never creates a script element');
  assert.equal(malformed.innerHTML, undefined, 'malformed fallback never uses innerHTML');
  assert.equal(h.katexCalls.length, 1, 'malformed TeX reaches KaTeX once, then falls back');

  const unsafe = h.renderMath({ math: '\\href{javascript:alert(1)}{x}' });
  assert.equal(unsafe.dataset.mathStatus, 'unsafe');
  assert.equal(unsafe.childNodes[0]!.dataset.mathStatus, 'unsafe');
  assert.ok(unsafe.childNodes[0]!.textContent.includes('\\href'));
  assert.equal(unsafe.innerHTML, undefined);
  assert.equal(h.katexCalls.length, 1, 'unsafe commands are pre-blocked before KaTeX');

  const control = h.renderMath({ math: 'x^2\u0000evil' });
  assert.equal(control.dataset.mathStatus, 'control');
  assert.equal(control.childNodes[0]!.dataset.mathStatus, 'control');
  assert.ok(!control.childNodes[0]!.textContent.includes('\u0000'));

  const empty = h.renderMath({ math: '   ' });
  assert.equal(empty.dataset.mathStatus, 'empty');
  assert.equal(empty.childNodes[0]!.dataset.mathStatus, 'empty');

  const valid = h.renderMath({ math: 'x^2' });
  assert.equal(valid.dataset.mathStatus, 'rendered');
  assert.ok((valid.innerHTML ?? '').includes('katex'));
  assert.equal(findByTag(valid, 'code').length, 0);
  assert.equal(h.renderKatexSanitized('x'.repeat(4097), false).reason, 'oversized');
  assert.equal(h.renderKatexSanitized('\\href{javascript:alert(1)}{x}', false).reason, 'unsafe');
});

test('inline math fallback also uses bounded plain text and carries the math status', () => {
  const h = createMathHarness();
  const target = new FakeElement('div');
  h.appendRichText(target, 'before $' + 'x'.repeat(5000) + '$ after');
  const spans = target.childNodes.filter((node) => node.tagName === 'span');
  assert.equal(spans.length, 1);
  const span = spans[0]!;
  assert.ok(span.className.includes('l1-math-fallback'));
  assert.equal(span.dataset.mathStatus, 'oversized');
  assert.equal(span.childNodes.length, 0);
  assert.ok(span.textContent.length <= 513);
  assert.ok(span.textContent.endsWith('…'));

  const hostileTarget = new FakeElement('div');
  h.appendRichText(hostileTarget, 'value $\\frac{1}{<script>alert(1)</script>$ end');
  const fallbackSpan = hostileTarget.childNodes.find((node) => node.tagName === 'span')!;
  assert.ok(fallbackSpan);
  assert.equal(fallbackSpan.dataset.mathStatus, 'malformed');
  assert.ok(fallbackSpan.textContent.includes('<script>'));
  assert.equal(findByTag(hostileTarget, 'script').length, 0);
  assert.equal(hostileTarget.innerHTML, undefined);
  assert.ok(functionSource('appendRichText').includes('span.textContent = katexFallbackText(segment.raw)'));
});

// ---------------------------------------------------------------------------
// Live Surface descriptor validation + fail-closed plain-text fallback
// ---------------------------------------------------------------------------

const livePureStart = hostJs.indexOf('// <l1-live-surface-guard-pure>');
const livePureEnd = hostJs.indexOf('// </l1-live-surface-guard-pure>', livePureStart);
assert.ok(livePureStart >= 0 && livePureEnd > livePureStart, 'host.js must expose the l1-live-surface-guard-pure block');
const livePure = hostJs.slice(livePureStart, livePureEnd);
const liveApi = vm.runInContext(
  livePure + '\n;({ normalizeLiveSurfaceSpec, liveSurfaceFallbackText })',
  vm.createContext({}),
) as {
  normalizeLiveSurfaceSpec(raw: unknown): { ok: boolean; reason: string; spec: any };
  liveSurfaceFallbackText(raw: unknown, reason: unknown): string;
};

function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

test('normalizeLiveSurfaceSpec accepts a valid bounded descriptor and rejects malformed/oversized ones', () => {
  const valid = liveApi.normalizeLiveSurfaceSpec({
    expression: 'sin(x) * p.a',
    xRange: [-2, 2],
    sliders: [{ id: 'a', label: 'Amplitude', min: 0, max: 2, step: 0.1, value: 3 }],
    nodes: [
      { id: 'n1', x: 0.2, y: 0.8, label: 'Point' },
      { id: 'n2', x: 2, y: -1 },
    ],
    dissolved: false,
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.reason, '');
  assert.deepEqual(plain(valid.spec), {
    expression: 'sin(x) * p.a',
    xRange: [-2, 2],
    sliders: [{ id: 'a', label: 'Amplitude', min: 0, max: 2, step: 0.1, value: 2 }],
    nodes: [
      { id: 'n1', x: 0.2, y: 0.8, label: 'Point' },
      { id: 'n2', x: 1, y: 0, label: '' },
    ],
    dissolved: false,
  });
  const fnAlias = liveApi.normalizeLiveSurfaceSpec({ fn: 'x^2' });
  assert.equal(fnAlias.ok, true);
  assert.equal(fnAlias.spec.expression, 'x^2');
  assert.deepEqual(plain(fnAlias.spec.xRange), [0, 10]);
  assert.equal(fnAlias.spec.nodes, null);
  assert.deepEqual(plain(liveApi.normalizeLiveSurfaceSpec({}).spec.sliders), []);

  const tooManySliders = Array.from({ length: 25 }, (_, i) => ({ id: 's' + i, min: 0, max: 1 }));
  const tooManyNodes = Array.from({ length: 129 }, (_, i) => ({ id: 'n' + i, x: 0.5, y: 0.5 }));
  const badCases: Array<[unknown, string]> = [
    [undefined, 'descriptor'],
    [null, 'descriptor'],
    [[], 'descriptor'],
    ['live surface', 'descriptor'],
    [{ expression: 42 }, 'expression'],
    [{ expression: 'x'.repeat(401) }, 'expression'],
    [{ dissolved: 'yes' }, 'dissolved'],
    [{ xRange: 'bad' }, 'xRange'],
    [{ xRange: [0] }, 'xRange'],
    [{ xRange: [0, Number.NaN] }, 'xRange'],
    [{ xRange: [1, 1] }, 'xRange'],
    [{ sliders: 'bad' }, 'sliders'],
    [{ sliders: tooManySliders }, 'sliders'],
    [{ sliders: [null] }, 'slider'],
    [{ sliders: [{}] }, 'slider-id'],
    [{ sliders: [{ id: 'a' }, { id: 'a' }] }, 'slider-id'],
    [{ sliders: [{ id: 'a', min: Number.NaN }] }, 'slider-range'],
    [{ sliders: [{ id: 'a', min: 2, max: 1 }] }, 'slider-range'],
    [{ nodes: 'bad' }, 'nodes'],
    [{ nodes: tooManyNodes }, 'nodes'],
    [{ nodes: [null] }, 'node'],
    [{ nodes: [{ id: 'n', x: 1, y: 1 }, { id: 'n', x: 0, y: 0 }] }, 'node-id'],
    [{ nodes: [{ id: 'n', x: Number.NaN, y: 1 }] }, 'node-coordinate'],
    [{ nodes: [{ id: 'n', x: 0, y: 0, label: 42 }] }, 'label'],
    [{ nodes: [{ id: 'n', x: 0, y: 0, label: 'x'.repeat(161) }] }, 'label'],
  ];
  for (const [raw, reason] of badCases) {
    const normalized = liveApi.normalizeLiveSurfaceSpec(raw);
    assert.equal(normalized.ok, false, 'expected rejection for ' + JSON.stringify(raw)?.slice(0, 120));
    assert.equal(normalized.reason, reason);
    assert.equal(normalized.spec, null);
  }
});

test('liveSurfaceFallbackText is bounded, neutralizes controls and keeps hostile markup literal', () => {
  const huge = liveApi.liveSurfaceFallbackText({ expression: 'x'.repeat(5000) }, 'expression');
  assert.ok(huge.length < 500, 'fallback excerpt is bounded');
  assert.ok(huge.startsWith('Live Surface unavailable (expression): '));
  assert.ok(huge.endsWith('x'.repeat(400)));
  const hostile = liveApi.liveSurfaceFallbackText({ expression: '<script>alert(1)</script>' }, 'expression');
  assert.ok(hostile.includes('<script>alert(1)</script>'), 'script markup is returned as plain text for textContent');
  assert.ok(!hostile.includes('\n'));
  const control = liveApi.liveSurfaceFallbackText('a\u0000b\u202Ec', 'descriptor');
  assert.ok(!control.includes('\u0000'));
  assert.ok(!control.includes('\u202E'));
  assert.ok(control.includes('\uFFFD'));
  assert.ok(liveApi.liveSurfaceFallbackText(null, 'weird reason!').includes('(invalid)'));
});

function createLiveFallbackRenderHarness(): (component: Record<string, any>) => FakeElement {
  const context = vm.createContext({
    isPlainObject: (value: unknown): boolean => value !== null && typeof value === 'object' && !Array.isArray(value),
    document: { createElement: (tag: string): FakeElement => new FakeElement(tag) },
  });
  vm.runInContext([
    livePure,
    functionSource('el'),
    functionSource('compileExpression'),
    functionSource('renderLiveSurfaceFallback'),
    functionSource('renderLiveSurface'),
  ].join('\n'), context);
  return vm.runInContext('renderLiveSurface', context) as (component: Record<string, any>) => FakeElement;
}

test('renderLiveSurface fails closed to frameless plain text for invalid descriptors and invalid expressions', () => {
  const renderLiveSurface = createLiveFallbackRenderHarness();
  const invalidNodes = renderLiveSurface({
    id: 'live-bad-1',
    liveSurface: { nodes: 'not-an-array', expression: '<script>alert(1)</script>' },
  });
  assert.equal(invalidNodes.className, 'l1-live-surface l1-live-fallback l1-surface');
  assert.equal(invalidNodes.dataset.liveSurfaceStatus, 'nodes');
  const note = invalidNodes.childNodes[0]!;
  assert.equal(note.tagName, 'code');
  assert.ok(note.className.includes('l1-live-fallback-text'));
  assert.equal(note.childNodes.length, 0, 'the fallback note is plain text, never parsed HTML');
  assert.ok(note.textContent.includes('<script>alert(1)</script>'));
  assert.ok(note.textContent.includes('Live Surface unavailable (nodes)'));
  assert.equal(findByTag(invalidNodes, 'canvas').length, 0, 'invalid descriptors never create a canvas');
  assert.equal(findByTag(invalidNodes, 'script').length, 0);
  assert.equal(invalidNodes.innerHTML, undefined);

  const stringDescriptor = renderLiveSurface({ id: 'live-bad-2', liveSurface: '<img src=x onerror=alert(1)>' });
  assert.equal(stringDescriptor.dataset.liveSurfaceStatus, 'descriptor');
  const stringNote = stringDescriptor.childNodes[0]!;
  assert.ok(stringNote.textContent.includes('<img src=x onerror=alert(1)>'));
  assert.equal(findByTag(stringDescriptor, 'img').length, 0, 'hostile descriptor text never becomes an element');
  assert.equal(findByTag(stringDescriptor, 'canvas').length, 0);

  const invalidExpression = renderLiveSurface({ id: 'live-bad-3', liveSurface: { expression: 'alert(1)' } });
  assert.equal(invalidExpression.dataset.liveSurfaceStatus, 'expression');
  assert.ok(invalidExpression.childNodes[0]!.textContent.includes('alert(1)'));
  assert.equal(findByTag(invalidExpression, 'canvas').length, 0);

  const hugeExpression = renderLiveSurface({ id: 'live-bad-4', liveSurface: { expression: 'x'.repeat(401) } });
  assert.equal(hugeExpression.dataset.liveSurfaceStatus, 'expression');
  assert.ok(hugeExpression.childNodes[0]!.textContent.length < 500);

  for (const name of ['renderLiveSurfaceFallback', 'liveSurfaceFallbackText']) {
    const source = name === 'liveSurfaceFallbackText' ? livePure : functionSource(name);
    assert.ok(!source.includes('.innerHTML'), name + ' must not write HTML');
  }
  assert.ok(functionSource('renderLiveSurfaceFallback').includes('text.textContent = liveSurfaceFallbackText(rawSpec, reason)'));
  assert.ok(functionSource('renderLiveSurface').includes('if (!normalized.ok) return renderLiveSurfaceFallback(component, rawSpec, normalized.reason)'));
});

// ---------------------------------------------------------------------------
// CSS gates: frameless fallbacks + reduced-motion / forced-colors compatibility
// ---------------------------------------------------------------------------

function cssBlock(selector: string): string {
  const start = hostCss.indexOf(selector + ' {');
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

function atRuleBlocks(header: string): string[] {
  const blocks: string[] = [];
  let from = 0;
  while (from < hostCss.length) {
    const start = hostCss.indexOf(header, from);
    if (start < 0) break;
    const open = hostCss.indexOf('{', start);
    let depth = 0;
    for (let index = open; index < hostCss.length; index += 1) {
      if (hostCss[index] === '{') depth += 1;
      else if (hostCss[index] === '}') {
        depth -= 1;
        if (depth === 0) { blocks.push(hostCss.slice(open + 1, index)); break; }
      }
    }
    from = start + header.length;
  }
  return blocks;
}

test('Live Surface fallback and math fallback CSS stay frameless and compatible with both accessibility modes', () => {
  const liveNote = cssBlock('.l1-live-fallback-text');
  for (const token of [
    'display: block;', 'background: transparent;', 'border: 0;', 'border-radius: 0;',
    'box-shadow: none;', 'backdrop-filter: none;', 'white-space: pre-wrap;',
    'overflow-wrap: anywhere;', 'color: rgba(var(--l1-apca-ink-rgb, var(--l1-ink-rgb)), .88);',
    'user-select: text;',
  ]) {
    assert.ok(liveNote.includes(token), 'missing frameless Live fallback CSS: ' + token);
  }
  assert.doesNotMatch(liveNote, /animation\s*:|transition\s*:/, 'fallback text is static');
  assert.ok(hostCss.includes('.l1-live-fallback {'));
  const liveFallbackWrap = cssBlock('.l1-live-fallback');
  assert.ok(liveFallbackWrap.includes('justify-content: center'));
  assert.equal(liveFallbackWrap.includes('border'), false);
  assert.equal(liveFallbackWrap.includes('background'), false);

  const mathFallback = cssBlock('.l1-math-fallback');
  assert.ok(mathFallback.includes('font-family: ui-monospace'));
  assert.ok(mathFallback.includes('background: transparent'));
  for (const status of ['malformed', 'unsafe', 'oversized', 'control', 'unavailable']) {
    assert.ok(hostCss.includes('.l1-math-fallback[data-math-status="' + status + '"]'));
  }
  assert.ok(hostCss.includes('.l1-live-fallback-text'));
  const mathRenderSource = functionSource('renderMathInto');
  assert.ok(mathRenderSource.includes('fallback.textContent = katexFallbackText(tex)'));
  assert.ok(mathRenderSource.includes('fallback.dataset.mathStatus = rendered.reason'));
  assert.ok(mathRenderSource.includes('wrap.dataset.mathStatus = rendered.reason'));

  const reducedBlocks = atRuleBlocks('@media (prefers-reduced-motion: reduce)');
  assert.ok(reducedBlocks.some((body) => body.includes('.l1-live-surface')), 'existing reduced-motion Live Surface gate must remain');
  assert.ok(reducedBlocks.some((body) => body.includes('.l1-stream-skeleton-line')), 'reduced-motion skeleton gate must remain');
  const forcedBlocks = atRuleBlocks('@media (forced-colors: active)');
  const forcedWithFallback = forcedBlocks.find((body) => body.includes('.l1-live-fallback-text'));
  assert.ok(forcedWithFallback, 'fallback text must have an explicit forced-colors rule');
  assert.ok(forcedWithFallback!.includes('color: CanvasText !important;'));
  assert.ok(forcedWithFallback!.includes('text-shadow: none !important;'));
  assert.ok(forcedWithFallback!.includes('.l1-math-fallback'));
  assert.ok(hostCss.includes('@media (forced-colors: active) {'));
  assert.doesNotThrow(() => new vm.Script(hostJs, { filename: 'host.js' }));
  assert.doesNotMatch(hostJs, /\.focus\s*\(/);
});


test('valid Live Surface still renders through its normalized spec and disposes node drag wiring on unmount', () => {
  const windowStub = new FakeWindow();
  const canvasContext = {
    setTransform(): void {}, clearRect(): void {}, beginPath(): void {},
    moveTo(): void {}, lineTo(): void {}, stroke(): void {}, arc(): void {}, fill(): void {},
  };
  const context = vm.createContext({
    window: windowStub,
    isPlainObject: (value: unknown): boolean => value !== null && typeof value === 'object' && !Array.isArray(value),
    document: {
      createElement: (tag: string): FakeElement => {
        const node = new FakeElement(tag);
        if (tag === 'canvas') node.getContext = () => canvasContext;
        return node;
      },
    },
    rectFor: () => ({ x: 0, y: 0, width: 360, height: 200 }),
    cssRect: () => ({ x: 0, y: 0, width: 360, height: 200 }),
    layoutScale: () => 1,
    componentAccentRgb: () => [255, 0, 0],
    rgbTupleCss: (rgb: number[]) => 'rgb(' + rgb.join(', ') + ')',
    clamp: (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value)),
    sendUiEvent: (): void => {},
    queueHitReport: (): void => {},
  });
  vm.runInContext([
    livePure,
    functionSource('isPlainObject'),
    functionSource('el'),
    functionSource('compileExpression'),
    functionSource('installLiveSurfaceNodeDrag'),
    functionSource('renderLiveSurfaceFallback'),
    functionSource('renderLiveSurface'),
  ].join('\n'), context);
  const renderLiveSurface = vm.runInContext('renderLiveSurface', context) as (component: Record<string, any>) => FakeElement;
  const valid = renderLiveSurface({
    id: 'live-good',
    liveSurface: { expression: 'x^2', nodes: [{ id: 'n1', x: 0.2, y: 0.3 }] },
  });
  assert.equal(valid.className, 'l1-live-surface l1-interactive l1-surface');
  assert.equal(valid.dataset.liveSurfaceStatus, undefined);
  const canvases = findByTag(valid, 'canvas');
  assert.equal(canvases.length, 1);
  assert.equal(findByTag(valid, 'code').length, 0);
  const canvas = canvases[0]!;
  assert.equal(canvas.countListeners('pointerdown'), 1);
  assert.equal(windowStub.count(), 0);
  assert.equal(typeof valid.__l1Dispose, 'function');
  valid.__l1Dispose();
  assert.equal(canvas.countListeners('pointerdown'), 0, 'unmount disposal removes the node drag listener');
  assert.equal(windowStub.count(), 0);
  assert.equal(valid.__l1Dispose, null);
});
