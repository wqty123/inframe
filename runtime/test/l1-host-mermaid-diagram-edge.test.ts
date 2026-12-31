import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as vm from 'node:vm';

const HOST_DIR = new URL('../../../native/win-layer1/assets/l1-host/', import.meta.url);
const hostJs = readFileSync(new URL('host.js', HOST_DIR), 'utf8');
const hostCss = readFileSync(new URL('host.css', HOST_DIR), 'utf8');
const MERMAID_TIMEOUT_MS = Number(/const MERMAID_RENDER_TIMEOUT_MS = (\d+);/.exec(hostJs)?.[1]);
assert.ok(Number.isFinite(MERMAID_TIMEOUT_MS) && MERMAID_TIMEOUT_MS > 0, 'missing Mermaid render timeout constant');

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
  tagName: string;
  className = '';
  private _textContent = '';
  private _innerHTML = '';
  dataset: Record<string, string | undefined> = {};
  attributes: Record<string, string> = {};
  childNodes: FakeNode[] = [];
  parent: FakeNode | null = null;
  listeners = new Map<string, Set<(...args: any[]) => void>>();
  style: Record<string, any> = {};
  src = '';
  alt = '';
  isConnected = true;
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

  constructor(tagName: string) { this.tagName = tagName; }

  get textContent(): string { return this._textContent; }
  set textContent(value: string) {
    this._textContent = String(value);
    this._innerHTML = '';
    for (const child of this.childNodes) child.parent = null;
    this.childNodes.length = 0;
  }

  get innerHTML(): string { return this._innerHTML; }
  set innerHTML(value: string) {
    this._innerHTML = String(value);
    for (const child of this.childNodes) child.parent = null;
    this.childNodes.length = 0;
    if (this._innerHTML.trim()) {
      const child = new FakeNode(this._innerHTML.includes('<svg') ? 'svg' : 'div');
      child._innerHTML = this._innerHTML;
      child.parent = this;
      this.childNodes.push(child);
    }
  }

  get firstChild(): FakeNode | null { return this.childNodes[0] ?? null; }

  appendChild(child: FakeNode): FakeNode {
    child.parent = this;
    this.childNodes.push(child);
    return child;
  }

  remove(): void {
    this.isConnected = false;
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
  removeAttribute(name: string): void { delete this.attributes[name]; }

  addEventListener(type: string, listener: (...args: any[]) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: (...args: any[]) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  listenerCount(type?: string): number {
    if (type !== undefined) return (this.listeners.get(type) ?? new Set()).size;
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }
}

function fakeEl(tag: string, className = '', text?: string): FakeNode {
  const node = new FakeNode(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function nodesWhere(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode[] {
  const out: FakeNode[] = [];
  const visit = (node: FakeNode): void => {
    for (const child of node.childNodes) {
      if (predicate(child)) out.push(child);
      visit(child);
    }
  };
  visit(root);
  return out;
}

function byClass(root: FakeNode, token: string): FakeNode[] {
  return nodesWhere(root, (node) => node.classList.contains(token));
}

function byTag(root: FakeNode, tag: string): FakeNode[] {
  return nodesWhere(root, (node) => node.tagName === tag);
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function flushMicrotasks(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

class FakeTimers {
  now = 0;
  private nextId = 1;
  private tasks = new Map<number, { at: number; callback: () => void }>();
  setTimeout = (callback: () => void, ms = 0): number => {
    const id = this.nextId;
    this.nextId += 1;
    this.tasks.set(id, { at: this.now + Math.max(0, Number(ms) || 0), callback });
    return id;
  };
  clearTimeout = (id: number): void => { this.tasks.delete(id); };
  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      let earliestId = 0;
      let earliest: { at: number; callback: () => void } | null = null;
      for (const [id, task] of this.tasks) {
        if (task.at <= target && (!earliest || task.at < earliest.at)) { earliest = task; earliestId = id; }
      }
      if (!earliest) break;
      this.tasks.delete(earliestId);
      this.now = earliest.at;
      earliest.callback();
    }
    this.now = target;
  }
  count(): number { return this.tasks.size; }
}

interface MermaidHarness {
  windowStub: any;
  documentStub: any;
  timers: FakeTimers;
  state: { sanitize: (value: string) => string; polarity: 'dark' | 'light'; ensurePending: Deferred<boolean> | null };
  initCalls: any[];
  calls: Array<{ id: string; code: string; deferred: Deferred<{ svg: string }>; temp: FakeNode }>;
  temps: Map<string, FakeNode>;
  queueCalls: { value: number };
  renderMode: 'promise' | 'throw' | 'undefined';
  renderMermaid: (component: Record<string, any>) => FakeNode;
  runMermaidRender: (wrap: FakeNode, code: string, component: Record<string, any>) => void;
  renderFigure: (component: Record<string, any>) => FakeNode;
  installMermaid(): any;
  setSanitizer(fn: (value: string) => string): void;
}

function createMermaidHarness(): MermaidHarness {
  const windowStub: any = { mermaid: undefined };
  const documentStub: any = {
    createElement: (tag: string): FakeNode => new FakeNode(tag),
    getElementById: (id: string): FakeNode | null => {
      const node = harness.temps.get(id);
      return node && node.isConnected ? node : null;
    },
  };
  const timers = new FakeTimers();
  const state = {
    sanitize: (value: string): string => value,
    polarity: 'dark' as 'dark' | 'light',
    ensurePending: null as Deferred<boolean> | null,
  };
  const context = vm.createContext({
    window: windowStub,
    document: documentStub,
    el: fakeEl,
    isPlainObject: (value: unknown): boolean => value !== null && typeof value === 'object' && !Array.isArray(value),
    SANITIZE_LIMITS: { mermaidChars: 64 * 1024, imageChars: 8 * 1024 * 1024 },
    sanitizeSvg: (value: string): string => state.sanitize(String(value ?? '')),
    componentPolarity: (): string => state.polarity,
    queueHitReport: (): void => { harness.queueCalls.value += 1; },
    ensureMermaid: (): Promise<boolean> => {
      if (state.ensurePending) return state.ensurePending.promise;
      return Promise.resolve(Boolean(windowStub.mermaid));
    },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    visualCitationMeta: (): null => null,
    renderVisualCitationFigure: (): never => { throw new Error('not used'); },
    appendRichText: (target: FakeNode, text: unknown): void => {
      const span = fakeEl('span', '', String(text ?? ''));
      target.appendChild(span);
    },
  });
  const constStart = hostJs.indexOf('  const MERMAID_RENDER_TIMEOUT_MS =');
  const constEnd = hostJs.indexOf('  function mermaidFallbackExcerpt(', constStart);
  assert.ok(constStart >= 0 && constEnd > constStart, 'missing Mermaid timeout/fallback constants');
  const mermaidConstants = hostJs.slice(constStart, constEnd);
  vm.runInContext([
    mermaidConstants,
    'let mermaidSerial = 0;',
    functionSource('ensureMermaidDispose'),
    functionSource('removeMermaidTemp'),
    functionSource('mermaidFallbackExcerpt'),
    functionSource('mermaidErrorSummary'),
    functionSource('mermaidRenderFallback'),
    functionSource('runMermaidRender'),
    functionSource('renderMermaid'),
    functionSource('renderFigure'),
  ].join('\n'), context);

  const harness: MermaidHarness = {
    windowStub, documentStub, timers, state, initCalls: [], calls: [], temps: new Map(), queueCalls: { value: 0 },
    renderMode: 'promise',
    renderMermaid: vm.runInContext('renderMermaid', context) as (component: Record<string, any>) => FakeNode,
    runMermaidRender: vm.runInContext('runMermaidRender', context) as (wrap: FakeNode, code: string, component: Record<string, any>) => void,
    renderFigure: vm.runInContext('renderFigure', context) as (component: Record<string, any>) => FakeNode,
    installMermaid(): any {
      const mermaid = {
        initialize: (options: any): void => { harness.initCalls.push(options); },
        render: (id: string, code: string): Promise<{ svg: string }> => {
          if (harness.renderMode === 'throw') throw new Error('boom');
          if (harness.renderMode === 'undefined') return undefined as any;
          const entry = deferred<{ svg: string }>();
          const temp = new FakeNode('div');
          temp.tagName = 'div';
          harness.temps.set(id, temp);
          harness.calls.push({ id, code, deferred: entry, temp });
          return entry.promise;
        },
      };
      harness.windowStub.mermaid = mermaid;
      return mermaid;
    },
    setSanitizer(fn: (value: string) => string): void { state.sanitize = fn; },
  };
  return harness;
}

function mermaidComponent(content: string): Record<string, any> {
  return { id: 'mermaid-edge', type: 'mermaid', diagram: { format: 'mermaid', content } };
}

// ---------------------------------------------------------------------------
// Mermaid empty / oversized / malformed input and status fallbacks.
// ---------------------------------------------------------------------------

test('empty, control-only and oversized Mermaid payloads fail closed to frameless visible text without calling the renderer', () => {
  const h = createMermaidHarness();
  h.installMermaid();

  const empty = h.renderMermaid(mermaidComponent('   '));
  assert.equal(empty.className, 'l1-mermaid l1-surface l1-diagram');
  assert.equal(empty.dataset.mermaidStatus, 'empty');
  assert.equal(byClass(empty, 'l1-error')[0]!.textContent, 'empty Mermaid payload');
  assert.equal(byClass(empty, 'l1-mermaid-fallback').length, 0);
  assert.equal(h.calls.length, 0);

  const oversizedText = 'flowchart LR\n' + 'x'.repeat(64 * 1024 + 10);
  const oversized = h.renderMermaid(mermaidComponent(oversizedText));
  assert.equal(oversized.dataset.mermaidStatus, 'oversized');
  assert.equal(byClass(oversized, 'l1-error')[0]!.textContent, 'Mermaid payload exceeds the 64KB host limit');
  const fallback = byClass(oversized, 'l1-mermaid-fallback')[0]!;
  assert.ok(fallback.textContent.startsWith('flowchart LR'), 'fallback shows a bounded source excerpt');
  assert.ok(fallback.textContent.length <= 1024, 'oversized source is never inserted at full length');
  assert.ok(fallback.textContent.endsWith('…'));
  assert.equal(h.calls.length, 0, 'oversized payload never reaches mermaid.render');

  const controlOnly = h.renderMermaid(mermaidComponent('\u0000\u0001\u0002'));
  assert.equal(controlOnly.dataset.mermaidStatus, 'empty');
  assert.equal(byClass(controlOnly, 'l1-error').length, 1);
  assert.equal(h.calls.length, 0);
});

test('successful Mermaid render uses strict initialize options, sanitizes SVG, cleans temp nodes and disposes cleanly', async () => {
  const h = createMermaidHarness();
  h.installMermaid();
  const code = 'flowchart LR\nA-->B';
  const wrap = h.renderMermaid(mermaidComponent(code));
  assert.equal(wrap.dataset.mermaidStatus, 'rendering');
  assert.equal(h.calls.length, 1);
  assert.equal(h.initCalls.length, 1);
  assert.equal(h.initCalls[0].securityLevel, 'strict');
  assert.equal(h.initCalls[0].maxTextSize, 60000);
  assert.equal(h.initCalls[0].maxEdges, 500);
  assert.equal(h.initCalls[0].htmlLabels, false);
  assert.equal(h.initCalls[0].theme, 'dark');
  assert.equal(h.calls[0]!.code, code);
  assert.equal(h.temps.get(h.calls[0]!.id)!.isConnected, true);
  assert.equal(typeof wrap.__l1Dispose, 'function');

  h.setSanitizer((value) => value.replace(/<script[\s\S]*?<\/script>/gi, ''));
  h.calls[0]!.deferred.resolve({ svg: '<svg><script>alert(1)</script><g></g></svg>' });
  await flushMicrotasks();
  assert.equal(wrap.dataset.mermaidStatus, 'rendered');
  assert.equal(byClass(wrap, 'l1-error').length, 0);
  assert.equal(byClass(wrap, 'l1-mermaid-fallback').length, 0);
  const output = byClass(wrap, 'l1-diagram').filter((node) => node !== wrap);
  assert.equal(output.length, 1, 'the sanitized output is wrapped in one l1-diagram');
  assert.equal(byTag(wrap, 'svg').length, 1);
  assert.equal(byTag(wrap, 'script').length, 0);
  assert.equal(h.temps.get(h.calls[0]!.id)!.isConnected, false, 'temporary mermaid node is removed');
  assert.equal(h.timers.count(), 0);

  wrap.__l1Dispose!();
  assert.equal(wrap.__l1Dispose, null);
  assert.equal(wrap.textContent, '');
  assert.equal(wrap.dataset.mermaidStatus, undefined);
  assert.equal(wrap.__l1MermaidDisposed, true);
});

test('rejected/sanitized Mermaid output falls back visibly with bounded source and removes temp state', async () => {
  const h = createMermaidHarness();
  h.installMermaid();
  h.setSanitizer(() => '');
  const code = 'flowchart LR\nA-->B';
  const wrap = h.renderMermaid(mermaidComponent(code));
  h.calls[0]!.deferred.resolve({ svg: '<svg><script>alert(1)</script></svg>' });
  await flushMicrotasks();
  assert.equal(wrap.dataset.mermaidStatus, 'sanitized');
  assert.equal(byClass(wrap, 'l1-error')[0]!.textContent, 'Mermaid output was rejected by sanitization');
  assert.equal(byClass(wrap, 'l1-mermaid-fallback')[0]!.textContent, code);
  assert.equal(byTag(wrap, 'svg').length, 0);
  assert.equal(h.temps.get(h.calls[0]!.id)!.isConnected, false);
  assert.equal(h.timers.count(), 0);
});

test('renderer rejections and synchronous renderer throws produce a visible inert fallback', async () => {
  const h = createMermaidHarness();
  h.installMermaid();
  h.renderMode = 'promise';
  const wrap = h.renderMermaid(mermaidComponent('flowchart LR\nbad-->'));
  const rejected = new Error('<img src=x onerror=alert(1)> invalid syntax');
  h.calls[0]!.deferred.reject(rejected);
  await flushMicrotasks();
  assert.equal(wrap.dataset.mermaidStatus, 'failed');
  const errorNode = byClass(wrap, 'l1-error')[0]!;
  assert.ok(errorNode.textContent.includes('Mermaid render failed:'));
  assert.ok(errorNode.textContent.includes('<img src=x onerror=alert(1)>'));
  assert.equal(byTag(wrap, 'img').length, 0, 'error text never becomes markup');
  assert.equal(byClass(wrap, 'l1-mermaid-fallback')[0]!.textContent, 'flowchart LR\nbad-->');
  assert.equal(h.temps.get(h.calls[0]!.id)!.isConnected, false);

  const h2 = createMermaidHarness();
  h2.installMermaid();
  h2.renderMode = 'throw';
  const thrown = h2.renderMermaid(mermaidComponent('flowchart LR\nA-->B'));
  assert.equal(thrown.dataset.mermaidStatus, 'failed');
  assert.ok(byClass(thrown, 'l1-error')[0]!.textContent.includes('Mermaid render failed: boom'));
  assert.equal(h2.timers.count(), 0);

  const h3 = createMermaidHarness();
  h3.installMermaid();
  h3.renderMode = 'undefined';
  const noResult = h3.renderMermaid(mermaidComponent('flowchart LR\nA-->B'));
  assert.equal(noResult.dataset.mermaidStatus, 'failed');
  assert.ok(byClass(noResult, 'l1-error')[0]!.textContent.includes('renderer returned no result'));
});

test('Mermaid render timeout shows a bounded fallback, cleans up its timer/temp SVG and ignores late resolution', async () => {
  const h = createMermaidHarness();
  h.installMermaid();
  const code = 'flowchart LR\nA-->B';
  const wrap = h.renderMermaid(mermaidComponent(code));
  const call = h.calls[0]!;
  assert.equal(h.timers.count(), 1);
  h.timers.advance(MERMAID_TIMEOUT_MS);
  assert.equal(wrap.dataset.mermaidStatus, 'timeout');
  assert.equal(byClass(wrap, 'l1-error')[0]!.textContent, 'Mermaid render timed out');
  assert.equal(byClass(wrap, 'l1-mermaid-fallback')[0]!.textContent, code);
  assert.equal(byTag(wrap, 'svg').length, 0);
  assert.equal(call.temp.isConnected, false, 'temporary SVG/node is removed on timeout');
  assert.equal(h.timers.count(), 0, 'timeout timer is consumed');

  call.deferred.resolve({ svg: '<svg>late</svg>' });
  await flushMicrotasks();
  assert.equal(wrap.dataset.mermaidStatus, 'timeout', 'late resolution must not overwrite the fallback');
  assert.equal(byTag(wrap, 'svg').length, 0);
});

test('repeated Mermaid render on one wrap invalidates the old generation and keeps only the latest SVG', async () => {
  const h = createMermaidHarness();
  h.installMermaid();
  const component = { id: 'mermaid-edge', diagram: { format: 'mermaid', content: 'first' } };
  const wrap = h.renderMermaid(mermaidComponent('flowchart LR\nfirst'));
  const first = h.calls[0]!;
  h.runMermaidRender(wrap, 'flowchart LR\nsecond', component);
  const second = h.calls[1]!;
  assert.ok(second.id !== first.id, 'each render gets a unique mermaid id');
  assert.equal(h.timers.count(), 1, 'starting a new render clears the old timer and keeps one timer');
  assert.equal(first.temp.isConnected, false, 'starting a new render removes the old temporary node');

  h.setSanitizer((value) => value);
  second.deferred.resolve({ svg: '<svg data-generation="second"></svg>' });
  await flushMicrotasks();
  assert.equal(wrap.dataset.mermaidStatus, 'rendered');
  assert.equal(byClass(wrap, 'l1-error').length, 0);
  assert.equal(wrap.childNodes.some((node) => node.innerHTML.includes('second')), true);

  first.deferred.resolve({ svg: '<svg data-generation="first"></svg>' });
  await flushMicrotasks();
  assert.equal(wrap.childNodes.some((node) => node.innerHTML.includes('first')), false, 'stale generation must not overwrite latest');
  assert.equal(wrap.childNodes.some((node) => node.innerHTML.includes('second')), true);
  assert.equal(h.timers.count(), 0);
});

test('Mermaid dispose cancels pending timeout/temp nodes and ignores a late render resolution', async () => {
  const h = createMermaidHarness();
  h.installMermaid();
  const wrap = h.renderMermaid(mermaidComponent('flowchart LR\nA-->B'));
  const call = h.calls[0]!;
  assert.equal(h.timers.count(), 1);
  const beforeQueue = h.queueCalls.value;
  wrap.__l1Dispose!();
  assert.equal(h.timers.count(), 0, 'pending Mermaid timer is cleared on dispose');
  assert.equal(call.temp.isConnected, false, 'temporary SVG node is removed on dispose');
  assert.equal(wrap.textContent, '');
  assert.equal(wrap.dataset.mermaidStatus, undefined);
  assert.equal(wrap.__l1Dispose, null);
  assert.equal(wrap.__l1MermaidDisposed, true);

  call.deferred.resolve({ svg: '<svg>late</svg>' });
  await flushMicrotasks();
  assert.equal(byTag(wrap, 'svg').length, 0);
  assert.equal(wrap.dataset.mermaidStatus, undefined);
  assert.equal(h.queueCalls.value, beforeQueue, 'disposed wrap never triggers a late hit-region refresh');
});

test('lazy Mermaid loading: unavailable/timeout fallback is visible and a late ensure cannot start rendering', async () => {
  const h = createMermaidHarness();
  const ensure = deferred<boolean>();
  h.state.ensurePending = ensure;
  const code = 'flowchart LR\nA-->B';
  const wrap = h.renderMermaid(mermaidComponent(code));
  assert.equal(wrap.dataset.mermaidStatus, 'loading');
  assert.equal(byClass(wrap, 'l1-muted')[0]!.textContent, 'Loading diagram renderer…');
  assert.equal(h.timers.count(), 1);

  ensure.resolve(false);
  await flushMicrotasks();
  assert.equal(wrap.dataset.mermaidStatus, 'unavailable');
  assert.equal(byClass(wrap, 'l1-error')[0]!.textContent, 'Mermaid renderer unavailable offline');
  assert.equal(byClass(wrap, 'l1-mermaid-fallback')[0]!.textContent, code);
  assert.equal(h.timers.count(), 0);

  const h2 = createMermaidHarness();
  const ensure2 = deferred<boolean>();
  h2.state.ensurePending = ensure2;
  const wrap2 = h2.renderMermaid(mermaidComponent(code));
  h2.timers.advance(MERMAID_TIMEOUT_MS);
  assert.equal(wrap2.dataset.mermaidStatus, 'timeout');
  h2.installMermaid();
  ensure2.resolve(true);
  await flushMicrotasks();
  assert.equal(h2.calls.length, 0, 'a timed-out lazy load never begins rendering');
  assert.equal(wrap2.dataset.mermaidStatus, 'timeout');
});

// ---------------------------------------------------------------------------
// Inline SVG figure fallback and optical figure listener cleanup.
// ---------------------------------------------------------------------------

test('oversized, empty and rejected inline SVG figures show a framed-free visible fallback instead of a blank img', () => {
  const h = createMermaidHarness();
  const empty = h.renderFigure({ id: 'f-empty', figure: { format: 'svg', content: '   ' } });
  assert.equal(empty.className, 'l1-figure l1-surface');
  assert.equal(empty.dataset.figureStatus, 'invalid');
  assert.equal(byTag(empty, 'img').length, 0);
  assert.ok(byClass(empty, 'l1-error')[0]!.textContent.includes('empty or rejected'));

  const oversized = h.renderFigure({ id: 'f-huge', figure: { format: 'svg', content: 'x'.repeat(8 * 1024 * 1024 + 1) } });
  assert.equal(oversized.dataset.figureStatus, 'invalid');
  assert.equal(byTag(oversized, 'img').length, 0);
  assert.ok(byClass(oversized, 'l1-error')[0]!.textContent.includes('8 MB host limit'));

  h.setSanitizer(() => '');
  const rejected = h.renderFigure({ id: 'f-reject', figure: { format: 'svg', content: '<svg><script>alert(1)</script></svg>' } });
  assert.equal(rejected.dataset.figureStatus, 'invalid');
  assert.equal(byTag(rejected, 'img').length, 0);
  assert.ok(byClass(rejected, 'l1-error')[0]!.textContent.includes('empty or rejected'));
});

test('a valid SVG figure keeps optical blend gating, removes its img load listener on dispose and stays frameless', () => {
  const h = createMermaidHarness();
  h.setSanitizer(() => '<svg><rect width="1" height="1"></rect></svg>');
  const wrap = h.renderFigure({ id: 'f-ok', polarity: 'dark', figure: { format: 'svg', content: '<svg></svg>' } });
  assert.equal(wrap.className, 'l1-figure l1-surface');
  assert.equal(wrap.dataset.figureStatus, undefined);
  const img = byTag(wrap, 'img')[0]!;
  assert.ok(img.className.includes('blend-invert'));
  assert.equal(img.listenerCount('load'), 1);
  assert.equal(typeof wrap.__l1Dispose, 'function');
  wrap.__l1Dispose!();
  assert.equal(img.listenerCount('load'), 0, 'figure image load listener is removed on unmount');
  assert.equal(wrap.__l1Dispose, null);

  const figureCssStart = hostCss.indexOf('\n.l1-figure {');
  assert.ok(figureCssStart >= 0);
  const open = hostCss.indexOf('{', figureCssStart);
  let depth = 0;
  let block = '';
  for (let i = open; i < hostCss.length; i += 1) {
    if (hostCss[i] === '{') depth += 1;
    else if (hostCss[i] === '}') { depth -= 1; if (depth === 0) { block = hostCss.slice(open + 1, i); break; } }
  }
  assert.doesNotMatch(block, /background\s*:/i);
  assert.doesNotMatch(block, /border\s*:/i);
  assert.doesNotMatch(block, /box-shadow\s*:/i);
});

test('Mermaid fallback CSS stays frameless, bounded and forced-colors safe; no focus stealing', () => {
  const mermaidCssStart = hostCss.indexOf('\n.l1-mermaid,\n.l1-diagram {');
  assert.ok(mermaidCssStart >= 0);
  const mermaidCss = hostCss.slice(mermaidCssStart, hostCss.indexOf('}', mermaidCssStart) + 1);
  assert.equal(/background\s*:/i.test(mermaidCss), false, 'Mermaid wrapper must not paint a card');
  assert.equal(/border\s*:/i.test(mermaidCss), false, 'Mermaid wrapper must not add a border');

  const fallbackCss = hostCss.slice(hostCss.indexOf('.l1-mermaid-fallback {'));
  const fallbackBlock = fallbackCss.slice(0, fallbackCss.indexOf('}') + 1);
  for (const token of ['background: transparent;', 'border: 0;', 'border-radius: 0;', 'box-shadow: none;', 'white-space: pre-wrap;', 'overflow-wrap: anywhere;', 'max-height: 45%;', 'overflow: auto;']) {
    assert.ok(fallbackBlock.includes(token), 'missing frameless Mermaid fallback CSS: ' + token);
  }
  assert.doesNotMatch(fallbackBlock, /animation\s*:|transition\s*:/);
  const inkResetAt = hostCss.indexOf('--l1-apca-ink-rgb: initial !important;');
  assert.ok(inkResetAt >= 0, 'missing global forced-colors APCA ink reset');
  const forcedStart = hostCss.lastIndexOf('@media (forced-colors: active) {', inkResetAt);
  assert.ok(forcedStart >= 0, 'missing global forced-colors media block');
  const forcedTail = hostCss.slice(forcedStart);
  assert.ok(forcedTail.includes('.l1-mermaid-fallback'));
  assert.ok(forcedTail.includes('CanvasText !important'));

  const mermaidSource = functionSource('renderMermaid') + functionSource('runMermaidRender');
  assert.doesNotMatch(mermaidSource, /\.focus\s*\(/);
  assert.doesNotMatch(mermaidSource, /window\.open|showModal|alert\s*\(/);
  assert.doesNotMatch(hostJs, /\.focus\s*\(/);
  assert.ok(functionSource('renderMermaid').includes("el('div', 'l1-mermaid l1-surface l1-diagram')"));
  assert.ok(functionSource('renderMermaid').includes('ensureMermaidDispose(wrap)'));
  assert.doesNotThrow(() => new vm.Script(hostJs, { filename: 'host.js' }));
});
