import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as vm from 'node:vm';
import { normalizeVisualCitationPayload } from '../src/visual-citation-bridge.js';

const HOST_DIR = new URL('../../../native/win-layer1/assets/l1-host/', import.meta.url);
const hostJs = readFileSync(new URL('host.js', HOST_DIR), 'utf8');
const hostCss = readFileSync(new URL('host.css', HOST_DIR), 'utf8');
const hostHtml = readFileSync(new URL('index.html', HOST_DIR), 'utf8');

const PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const PNG_BASE64 = PNG_DATA_URL.slice(PNG_DATA_URL.indexOf(',') + 1);
const RECT = { x: 10, y: 20, width: 420, height: 160 };

function functionSource(name: string): string {
  const marker = '  function ' + name + '(';
  const start = hostJs.indexOf(marker);
  assert.ok(start >= 0, 'missing host function: ' + name);
  const end = hostJs.indexOf('\n  }', start);
  assert.ok(end > start, 'unterminated host function: ' + name);
  return hostJs.slice(start, end + 4);
}

function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isPlainObject(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

class FakeNode {
  nodeType = 1;
  tagName: string;
  className = '';
  innerHTML: string | undefined;
  textValue = '';
  dataset: Record<string, string | undefined> = {};
  attributes: Record<string, string> = {};
  childNodes: FakeNode[] = [];
  parent: FakeNode | null = null;
  listeners = new Map<string, Array<(...args: any[]) => void>>();
  src = '';
  alt = '';
  decoding = '';
  href = '';
  target = '';
  rel = '';
  referrerPolicy = '';
  type = '';
  isConnectedRoot = false;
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

  get textContent(): string {
    return this.textValue;
  }

  set textContent(value: string) {
    this.textValue = String(value);
    for (const child of this.childNodes) child.parent = null;
    this.childNodes.length = 0;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get isConnected(): boolean {
    let node: FakeNode = this;
    while (node.parent) node = node.parent;
    return node.isConnectedRoot === true;
  }

  appendChild(child: FakeNode): FakeNode {
    if (child.parent) child.remove();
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

  replaceWith(node: FakeNode): void {
    const parent = this.parent;
    if (!parent) return;
    const index = parent.childNodes.indexOf(this);
    if (index < 0) return;
    if (node.parent) node.remove();
    parent.childNodes[index] = node;
    node.parent = parent;
    this.parent = null;
  }

  setAttribute(name: string, value: unknown): void {
    this.attributes[name] = String(value);
    if (name === 'class') this.className = String(value);
  }

  addEventListener(type: string, listener: (...args: any[]) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emit(type: string, event: Record<string, any> = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  querySelector(selector: string): FakeNode | null {
    const idMatch = /^\[data-component-id="(.*)"\]$/.exec(selector);
    if (!idMatch) return null;
    const id = idMatch[1];
    const visit = (node: FakeNode): FakeNode | null => {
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

function hasClass(node: FakeNode, token: string): boolean {
  return node.className.split(/\s+/).includes(token);
}

function nodesWhere(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode[] {
  const found: FakeNode[] = [];
  const visit = (node: FakeNode): void => {
    if (predicate(node)) found.push(node);
    for (const child of node.childNodes) visit(child);
  };
  visit(root);
  return found;
}

function findByClass(root: FakeNode, token: string): FakeNode[] {
  return nodesWhere(root, (node) => hasClass(node, token));
}

function findByTag(root: FakeNode, tagName: string): FakeNode[] {
  return nodesWhere(root, (node) => node.tagName === tagName);
}

function fakeEl(tag: string, className = '', text?: string): FakeNode {
  const node = new FakeNode(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// ---------------------------------------------------------------------------
// #96/#73/#99/#237 streaming skeleton + SLA hint cleanup under high-frequency
// begin/delta/upsert/remove/clear_all switching.
// ---------------------------------------------------------------------------

const streamPureStart = hostJs.indexOf('// <l1-stream-status-pure>');
const streamPureEnd = hostJs.indexOf('// </l1-stream-status-pure>', streamPureStart);
assert.ok(streamPureStart >= 0 && streamPureEnd > streamPureStart, 'missing l1-stream-status-pure block');
const streamPure = hostJs.slice(streamPureStart, streamPureEnd);

interface StreamHarness {
  root: FakeNode;
  sandbox: any;
  renderIncoming: (raw: Record<string, any>) => void;
  renderAll: () => void;
  timers: { timeout: number; interval: number; raf: number };
}

function createStreamHarness(): StreamHarness {
  const root = new FakeNode('div');
  root.isConnectedRoot = true;
  const timers = { timeout: 0, interval: 0, raf: 0 };
  const state: any = {
    components: new Map<string, any>(),
    quiz: new Map<string, any>(),
    table: new Map<string, any>(),
    chart: new Map<string, any>(),
    theme: { hostBgRgb: [18, 22, 30], polarity: 'dark', accentRgb: [112, 196, 255], fontScale: 1, lang: 'en', apca: { inkRgb: null, scrimRgb: null, scrimAlpha: 0, contrastLc: null, blendMode: null } },
  };
  const sandbox: any = {
    state,
    root,
    isPlainObject,
    document: { createElement: (tag: string): FakeNode => new FakeNode(tag) },
    el: fakeEl,
    interactiveTypes: new Set(['quiz_card', 'chart', 'table', 'live_surface']),
    CSS: { escape: (value: unknown): string => String(value) },
    componentDrag: null,
    cancelComponentDragCalls: 0,
    cancelComponentDrag(): void {
      sandbox.cancelComponentDragCalls += 1;
      sandbox.componentDrag = null;
    },
    inkState: { blocks: [] },
    inkDeactivate: (): void => {},
    spatial: { selected: new Set<string>(), baseline: new Map<string, any>(), pins: [], annotating: false, pinTargetId: null, marquee: null, resize: null, adjust: null },
    spatialLayerNode: null,
    spatialCloseFeedback: (): void => {},
    spatialSelectionChanged: (): void => {},
    disposeComponentObservers: (): number => 0,
    queueHitReport: (): void => {},
    syncSpatialChrome: (): void => {},
    scheduleQuizFit: (): void => {},
    applyComponentTheme: (): void => {},
    applyPosition: (): void => {},
    applyStoredLayoutState: (): void => {},
    buildContent: (component: any): FakeNode => {
      const node = fakeEl('div', 'l1-body-text l1-surface');
      node.textContent = String(component.content ?? '');
      return node;
    },
    setTimeout: (..._args: any[]): number => { timers.timeout += 1; return 1; },
    setInterval: (..._args: any[]): number => { timers.interval += 1; return 1; },
    requestAnimationFrame: (..._args: any[]): number => { timers.raf += 1; return 1; },
    cancelAnimationFrame: (): void => {},
  };
  const context = vm.createContext(sandbox);
  sandbox.scheduleQuizFit = (): void => {};
  const code = [
    streamPure,
    functionSource('paintId'),
    functionSource('inferType'),
    functionSource('normalizeComponent'),
    functionSource('mergeDefined'),
    functionSource('mergeStreamingComponent'),
    functionSource('buildStreamSkeleton'),
    functionSource('buildBackgroundStatus'),
    functionSource('buildComponent'),
    functionSource('mountComponent'),
    functionSource('renderIncoming'),
    functionSource('removeComponent'),
    functionSource('clearComponents'),
    functionSource('renderAll'),
  ].join('\n');
  vm.runInContext(code, context);
  const renderIncoming = vm.runInContext('renderIncoming', context) as (raw: Record<string, any>) => void;
  const renderAll = vm.runInContext('renderAll', context) as () => void;
  return { root, sandbox, renderIncoming, renderAll, timers };
}

function beginComponent(streamId: string, overrides: Record<string, any> = {}): Record<string, any> {
  return {
    op: 'begin',
    streamId,
    rect: RECT,
    kind: 'text',
    content: '⋯ 0%',
    semantics: { parameters: { phase: 'skeleton' } },
    ...overrides,
  };
}

function skeletonNodes(root: FakeNode): FakeNode[] {
  return findByClass(root, 'l1-stream-skeleton');
}

function skeletonLines(root: FakeNode): FakeNode[] {
  return findByClass(root, 'l1-stream-skeleton-line');
}

function statusNodes(root: FakeNode): FakeNode[] {
  return findByClass(root, 'l1-background-status');
}

test('rapid begin/delta/upsert/remove/clear_all churn leaves zero skeleton/status residue and no timers', () => {
  const h = createStreamHarness();
  const ids = ['churn-a', 'churn-b', 'churn-c'];
  for (let i = 0; i < 48; i += 1) {
    const id = ids[i % ids.length]!;
    h.renderIncoming(beginComponent(id));
    assert.equal(skeletonNodes(h.root).length, 1, 'begin paints one frameless skeleton');
    assert.equal(skeletonLines(h.root).length, 3);

    h.renderIncoming({ op: 'delta', streamId: id, content: '', contentDelta: 'body ' + i });
    assert.equal(skeletonNodes(h.root).length, 0, 'first body delta removes the skeleton');
    assert.equal(h.root.childNodes.length, 1);
    const body = findByClass(h.root, 'l1-body-text')[0]!;
    assert.equal(body.textContent, 'body ' + i);
    assert.equal(body.textContent.includes('⋯'), false, 'skeleton label residue must not leak into the first delta');

    h.renderIncoming({ op: 'upsert', id, rect: RECT, kind: 'text', content: 'full ' + i });
    assert.equal(skeletonNodes(h.root).length, 0, 'a plain upsert clears any skeleton state');
    assert.equal(h.root.childNodes.length, 1);

    h.renderIncoming({
      op: 'upsert', id, rect: RECT, kind: 'text', content: 'job ' + i,
      backgroundJob: { state: 'background', label: 'Deep analysis ' + i, etaMs: 2500 },
    });
    assert.equal(statusNodes(h.root).length, 1, 'one text-only status hint for background metadata');
    assert.ok(statusNodes(h.root)[0]!.textContent.includes('Background · Deep analysis'));

    // Alternate removal / clear_all / metadata-clearing upsert every round.
    if (i % 3 === 0) {
      h.renderIncoming({ op: 'remove', id });
    } else if (i % 3 === 1) {
      h.renderIncoming({ op: 'clear_all' });
    } else {
      h.renderIncoming({ op: 'upsert', id, rect: RECT, kind: 'text', content: 'plain ' + i });
      assert.equal(statusNodes(h.root).length, 0, 'an upsert without metadata clears the old hint');
      h.renderIncoming({ op: 'clear_all' });
    }
    assert.equal(h.root.childNodes.length, 0, 'remove/clear_all leaves no component or skeleton node');
    assert.equal(h.sandbox.state.components.size, 0);
  }
  assert.equal(skeletonNodes(h.root).length, 0);
  assert.equal(statusNodes(h.root).length, 0);
  assert.equal(h.timers.timeout, 0, 'skeleton/status path must not schedule a timeout');
  assert.equal(h.timers.interval, 0, 'skeleton/status path must not schedule an interval');
  assert.equal(h.timers.raf, 0, 'this stream harness must not leave pending animation frames');
});

test('orphan delta/ready after remove or clear_all is ignored and cannot resurrect a skeleton', () => {
  const h = createStreamHarness();
  h.renderIncoming(beginComponent('ghost'));
  assert.equal(skeletonNodes(h.root).length, 1);
  h.renderIncoming({ op: 'clear_all' });
  assert.equal(h.root.childNodes.length, 0);

  // The dangerous case: a stale skeleton-phase projection delta would pass
  // streamSkeletonNext and previously mount a fresh skeleton after clear_all.
  h.renderIncoming({ op: 'delta', streamId: 'ghost', content: '⋯ 0%', semantics: { parameters: { phase: 'skeleton' } } });
  assert.equal(h.root.childNodes.length, 0, 'orphan skeleton-phase delta must not recreate a skeleton');
  assert.equal(h.sandbox.state.components.size, 0);
  h.renderIncoming({ op: 'delta', streamId: 'ghost', contentDelta: 'late body' });
  assert.equal(h.root.childNodes.length, 0, 'orphan body delta must not create an empty shell');
  h.renderIncoming({ op: 'ready', streamId: 'ghost', content: 'late ready' });
  assert.equal(h.root.childNodes.length, 0);

  h.renderIncoming(beginComponent('gone'));
  h.renderIncoming({ op: 'remove', id: 'gone' });
  h.renderIncoming({ op: 'delta', streamId: 'gone', content: '⋯', semantics: { parameters: { phase: 'skeleton' } } });
  h.renderIncoming({ op: 'ready', streamId: 'gone', content: 'late' });
  assert.equal(h.root.childNodes.length, 0, 'delta/ready after remove must stay detached');

  // A live stream keeps working and an unrelated orphan does not add a node.
  h.renderIncoming(beginComponent('live'));
  h.renderIncoming({ op: 'delta', streamId: 'unknown-stream', content: '⋯ 0%', semantics: { parameters: { phase: 'skeleton' } } });
  assert.equal(h.root.childNodes.length, 1, 'one orphan does not stack a second skeleton');
  assert.equal(skeletonNodes(h.root).length, 1);
  h.renderIncoming({ op: 'delta', streamId: 'live', content: '', contentDelta: 'Live body' });
  assert.equal(skeletonNodes(h.root).length, 0);
  assert.equal(findByClass(h.root, 'l1-body-text')[0]!.textContent, 'Live body');
});

test('skeleton->body contentDelta never prefixes the old skeleton label, even without content:""', () => {
  const noContent = createStreamHarness();
  noContent.renderIncoming(beginComponent('no-content', { content: '⋯ 0%' }));
  noContent.renderIncoming({ op: 'delta', streamId: 'no-content', contentDelta: 'First' });
  const firstBody = findByClass(noContent.root, 'l1-body-text')[0]!;
  assert.equal(firstBody.textContent, 'First');
  assert.equal(firstBody.textContent.includes('⋯'), false);
  assert.equal(skeletonNodes(noContent.root).length, 0);
  noContent.renderIncoming({ op: 'delta', streamId: 'no-content', contentDelta: ' second' });
  assert.equal(findByClass(noContent.root, 'l1-body-text')[0]!.textContent, 'First second');

  const withPrefix = createStreamHarness();
  withPrefix.renderIncoming(beginComponent('with-prefix', { content: '⋯ 0%' }));
  withPrefix.renderIncoming({ op: 'delta', streamId: 'with-prefix', content: 'Hi', contentDelta: ' there' });
  const prefixed = findByClass(withPrefix.root, 'l1-body-text')[0]!;
  assert.equal(prefixed.textContent, 'Hi there', 'a body prefix replaces the skeleton label too');
  assert.equal(prefixed.textContent.includes('⋯'), false);

  const zeroContent = createStreamHarness();
  zeroContent.renderIncoming(beginComponent('zero', { content: '⋯ 0%' }));
  zeroContent.renderIncoming({ op: 'delta', streamId: 'zero', content: '', contentDelta: 'Clean' });
  assert.equal(findByClass(zeroContent.root, 'l1-body-text')[0]!.textContent, 'Clean');

  const upsert = createStreamHarness();
  upsert.renderIncoming(beginComponent('upsert-full', { content: '⋯ 0%' }));
  upsert.renderIncoming({ op: 'upsert', id: 'upsert-full', rect: RECT, kind: 'text', content: 'Full body' });
  assert.equal(skeletonNodes(upsert.root).length, 0, 'a plain full upsert ends a skeleton stream');
  assert.equal(findByClass(upsert.root, 'l1-body-text')[0]!.textContent, 'Full body');
  assert.equal(upsert.sandbox.state.components.get('upsert-full').__l1StreamSkeleton, false);
});

test('background/degraded hint responds to metadata clearing, delta clearing and teardown without stale nodes', () => {
  const h = createStreamHarness();
  h.renderIncoming({
    op: 'upsert', id: 'job-1', rect: RECT, kind: 'text', content: 'partial',
    backgroundJob: { state: 'background', label: 'Deep analysis', etaMs: 12000 },
  });
  assert.equal(statusNodes(h.root).length, 1);
  assert.equal(statusNodes(h.root)[0]!.dataset.backgroundState, 'background');
  h.renderIncoming({ op: 'delta', streamId: 'job-1', contentDelta: ' plus', backgroundJob: null });
  assert.equal(statusNodes(h.root).length, 0, 'explicit backgroundJob:null clears the old hint');
  assert.equal(findByClass(h.root, 'l1-body-text')[0]!.textContent, 'partial plus');

  h.renderIncoming({ op: 'upsert', id: 'job-1', rect: RECT, kind: 'text', content: 'x', degraded: true });
  assert.equal(statusNodes(h.root).length, 1);
  assert.equal(statusNodes(h.root)[0]!.dataset.backgroundState, 'degraded');
  h.renderIncoming({ op: 'delta', streamId: 'job-1', contentDelta: ' more', degraded: false });
  assert.equal(statusNodes(h.root).length, 0, 'explicit degraded:false clears a degraded-only hint');
  assert.equal(findByClass(h.root, 'l1-body-text')[0]!.textContent, 'x more');
  const degradedAgain = createStreamHarness();
  degradedAgain.renderIncoming({ op: 'upsert', id: 'job-2', rect: RECT, kind: 'text', content: 'x', degraded: true });
  assert.equal(statusNodes(degradedAgain.root).length, 1);
  degradedAgain.renderIncoming({ op: 'upsert', id: 'job-2', rect: RECT, kind: 'text', content: 'plain without metadata' });
  assert.equal(statusNodes(degradedAgain.root).length, 0, 'upsert without metadata must not keep the old hint');
  assert.equal(findByClass(degradedAgain.root, 'l1-background-status').length, 0);

  for (let i = 0; i < 30; i += 1) {
    const id = 'status-' + (i % 3);
    h.renderIncoming({
      op: 'upsert', id, rect: RECT, kind: 'text', content: 'job ' + i,
      degraded: i % 2 === 0 ? true : undefined,
      backgroundJob: i % 2 === 1 ? { label: 'Bg ' + i } : undefined,
    });
    assert.equal(statusNodes(h.root).length, 1, 'exactly one hint is present per component');
    h.renderIncoming({ op: i % 2 === 0 ? 'clear_all' : 'remove', id });
    assert.equal(h.root.childNodes.length, 0);
    assert.equal(statusNodes(h.root).length, 0);
  }
  h.renderIncoming({ op: 'clear_all' });
  assert.equal(statusNodes(h.root).length, 0);
});

test('stream mount/remove/clear_all/renderAll cancel an active component drag (no stuck drag state)', () => {
  const h = createStreamHarness();
  const setDrag = (id: string): Record<string, any> => {
    const drag = { component: { id }, pointerId: 7 };
    h.sandbox.componentDrag = drag;
    return drag;
  };

  h.renderIncoming(beginComponent('drag-a'));
  setDrag('drag-a');
  h.renderIncoming({ op: 'delta', streamId: 'drag-a', content: '', contentDelta: 'body' });
  assert.equal(h.sandbox.cancelComponentDragCalls, 1, 'a streaming replacement cancels the drag for that id');
  assert.equal(h.sandbox.componentDrag, null, 'drag state is cleared, not left stuck');

  h.renderIncoming(beginComponent('drag-b'));
  setDrag('drag-b');
  h.renderIncoming({ op: 'clear_all' });
  assert.equal(h.sandbox.cancelComponentDragCalls, 2, 'clear_all cancels the active drag');
  assert.equal(h.sandbox.componentDrag, null);

  h.renderIncoming(beginComponent('drag-c'));
  setDrag('drag-c');
  h.renderIncoming({ op: 'remove', id: 'drag-c' });
  assert.equal(h.sandbox.cancelComponentDragCalls, 3, 'remove cancels the active drag');
  assert.equal(h.sandbox.componentDrag, null);

  h.renderIncoming(beginComponent('drag-d'));
  h.renderIncoming({ op: 'upsert', id: 'other-card', rect: RECT, kind: 'text', content: 'other' });
  const unrelatedDrag = setDrag('drag-d');
  h.renderIncoming({ op: 'remove', id: 'other-card' });
  assert.equal(h.sandbox.cancelComponentDragCalls, 3, 'removing another id must not cancel an unrelated drag');
  assert.equal(h.sandbox.componentDrag, unrelatedDrag);
  h.renderAll();
  assert.equal(h.sandbox.cancelComponentDragCalls, 4, 'renderAll cancels a drag before rebuilding');
  assert.equal(h.sandbox.componentDrag, null);

  assert.ok(functionSource('mountComponent').includes('cancelComponentDrag()'));
  assert.ok(functionSource('removeComponent').includes('cancelComponentDrag()'));
  assert.ok(functionSource('clearComponents').includes('cancelComponentDrag()'));
  assert.ok(functionSource('renderAll').includes('cancelComponentDrag()'));
  for (const name of ['renderIncoming', 'mergeStreamingComponent', 'mountComponent', 'removeComponent', 'clearComponents', 'renderAll', 'buildStreamSkeleton', 'buildBackgroundStatus', 'buildComponent']) {
    assert.doesNotMatch(functionSource(name), /setTimeout|setInterval|requestAnimationFrame/, name + ' must not schedule timers for skeleton/status cleanup');
  }
});

// ---------------------------------------------------------------------------
// Visual citation boundary: malformed/empty payloads fail closed, and the
// optical blend classes obey tokens / reduced-motion / forced-colors.
// ---------------------------------------------------------------------------

const citationsPureStart = hostJs.indexOf('// <l1-visual-citation-pure>');
const citationsPureEnd = hostJs.indexOf('// </l1-visual-citation-pure>', citationsPureStart);
assert.ok(citationsPureStart >= 0 && citationsPureEnd > citationsPureStart, 'missing l1-visual-citation-pure block');
const citationsPure = hostJs.slice(citationsPureStart, citationsPureEnd);

interface CitationApi {
  visualCitationMeta(payload: unknown): Record<string, any> | null;
  visualCitationImage(value: unknown): { mimeType: string; dataUrl: string; byteLength: number } | null;
  visualCitationSource(value: unknown): Record<string, any> | null | undefined;
}

const citationApi = vm.runInContext(
  citationsPure + '\n;({ visualCitationMeta, visualCitationImage, visualCitationSource })',
  vm.createContext({ URL }),
) as CitationApi;

function validCitationPayload(): Record<string, any> {
  return normalizeVisualCitationPayload({
    image: { dataUrl: PNG_DATA_URL, alt: 'Growth chart' },
    title: 'Quarterly growth',
    caption: 'Revenue rose 12%',
    source: { label: 'Example Report', url: 'https://example.com/report', domain: 'example.com' },
  }) as unknown as Record<string, any>;
}

test('visualCitationMeta accepts canonical normalized citations and fails closed on array, non-boolean and noncanonical inputs', () => {
  const base = validCitationPayload();
  const meta = citationApi.visualCitationMeta(base);
  assert.ok(meta);
  assert.equal(meta.imageSrc, PNG_DATA_URL);
  assert.equal(meta.opticalBlend, true);
  assert.equal(meta.source.label, 'Example Report');
  assert.equal(citationApi.visualCitationMeta({ ...base, opticalBlend: false })?.opticalBlend, false);
  assert.equal(citationApi.visualCitationMeta({ ...base, opticalBlend: undefined })?.opticalBlend, true);

  const clone = (): Record<string, any> => JSON.parse(JSON.stringify(base)) as Record<string, any>;
  // Low padding bits of the final data character are unused (I=8 -> J=9):
  // the host must reject non-canonical base64 now that the bridge does.
  const nonCanonical = clone();
  nonCanonical.image.dataUrl = PNG_DATA_URL.slice(0, -2) + 'J=';
  const urlSafe = clone();
  urlSafe.image.dataUrl = 'data:image/png;base64,' + PNG_BASE64.replace('+', '-');
  assert.ok(PNG_BASE64.includes('+'));
  const badCases: Array<[string, unknown]> = [
    ['array payload', [clone()]],
    ['array image', { ...clone(), image: [clone().image] }],
    ['array caption', { ...clone(), caption: [clone().caption] }],
    ['array source', { ...clone(), source: [] }],
    ['opticalBlend string', { ...clone(), opticalBlend: 'yes' }],
    ['opticalBlend number', { ...clone(), opticalBlend: 1 }],
    ['title number', { ...clone(), caption: { ...clone().caption, title: 42 } }],
    ['text object', { ...clone(), caption: { ...clone().caption, text: { raw: 'x' } } }],
    ['alt number', { ...clone(), image: { ...clone().image, alt: 7 } }],
    ['noncanonical tail bits', nonCanonical],
    ['URL-safe alias', urlSafe],
    ['blob image reference', { ...clone(), image: { ...clone().image, dataUrl: 'blob:https://example.com/1' } }],
    ['http image reference', { ...clone(), image: { ...clone().image, dataUrl: 'https://example.com/image.png' } }],
    ['noncanonical dataUrl newline', { ...clone(), image: { ...clone().image, dataUrl: PNG_DATA_URL + '\n' } }],
  ];
  for (const [name, bad] of badCases) assert.equal(citationApi.visualCitationMeta(bad), null, name + ' must fail closed');
  assert.equal(citationApi.visualCitationImage([PNG_DATA_URL]), null);
  assert.equal(citationApi.visualCitationSource([]), undefined);
});

test('invalid or empty visualCitation payload renders one frameless, inert plain-text fallback and no media/links', () => {
  const renderFigure = vm.runInContext(
    citationsPure + '\n' + functionSource('renderFigure') + '\n;renderFigure',
    vm.createContext({
      URL,
      el: fakeEl,
      document: { createElement: (tag: string): FakeNode => new FakeNode(tag) },
      isPlainObject,
      componentPolarity: (): string => 'dark',
      appendRichText: (target: FakeNode, text: unknown): void => { target.appendChild(fakeEl('span', '', String(text ?? ''))); },
      renderVisualCitationFigure: (): never => { throw new Error('invalid citation must not invoke the visual citation renderer'); },
      queueHitReport: (): void => {},
      sanitizeSvg: (value: string): string => value,
    }),
  ) as (component: Record<string, any>) => FakeNode;

  const invalidPayloads: unknown[] = [
    undefined,
    null,
    {},
    [],
    { kind: 'wrong', version: 1 },
    { kind: 'inline_visual_citation', version: 1, image: { dataUrl: '' }, caption: {} },
    { kind: 'inline_visual_citation', version: 1, image: { dataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' }, caption: {} },
    { kind: 'inline_visual_citation', version: 1, image: { dataUrl: 'data:image/png;base64,@@@@' }, caption: {} },
    { kind: 'inline_visual_citation', version: 1, caption: { title: '<img src=x onerror=alert(1)>' }, image: { dataUrl: PNG_DATA_URL + ' ' } },
  ];
  for (const payload of invalidPayloads) {
    if (payload === undefined || payload === null) continue;
    const node = renderFigure({ id: 'citation-bad', visualCitation: payload });
    assert.equal(node.className, 'l1-figure l1-surface l1-visual-citation');
    assert.equal(node.dataset.visualCitation, 'invalid');
    assert.equal(node.childNodes.length, 1);
    const notice = node.childNodes[0]!;
    assert.equal(notice.className, 'l1-error');
    assert.equal(notice.textContent, 'visual citation payload was rejected by the offline host', 'the rejection is static, never echoes hostile payload text');
    assert.equal(notice.childNodes.length, 0);
    assert.equal(findByTag(node, 'img').length, 0, 'invalid citation creates no image');
    assert.equal(findByTag(node, 'a').length, 0, 'invalid citation creates no source link');
    assert.equal(findByTag(node, 'button').length, 0, 'invalid citation creates no focusable anchor');
    assert.equal(node.listeners.size, 0);
    assert.equal(notice.listeners.size, 0);
    assert.equal(node.innerHTML, undefined);
    assert.equal(notice.innerHTML, undefined);
    assert.equal(node.attributes.tabindex, undefined);
  }
  assert.ok(functionSource('renderFigure').includes("invalid.dataset.visualCitation = 'invalid'"));
  assert.ok(functionSource('renderFigure').includes("invalid.appendChild(el('div', 'l1-error', 'visual citation payload was rejected by the offline host'))"));
  assert.ok(!citationsPure.includes('fetch('));
  assert.ok(!citationsPure.includes('XMLHttpRequest'));
});

interface CitationRenderOptions {
  polarity?: 'dark' | 'light';
}

function createCitationRenderHarness(options: CitationRenderOptions = {}): (component: Record<string, any>, meta: Record<string, any>) => FakeNode {
  const context = vm.createContext({
    el: fakeEl,
    document: { createElement: (tag: string): FakeNode => new FakeNode(tag) },
    componentPolarity: (): string => options.polarity ?? 'light',
    queueHitReport: (): void => {},
    tsMs: (): number => 424242,
    post: (): void => {},
    sendUiEvent: (): void => {},
  });
  // sendCitationFocusEvent is only used when an anchor exists; stub it so the
  // render path can be exercised without a full IPC harness.
  vm.runInContext('function sendCitationFocusEvent(){return true;}', context);
  vm.runInContext(functionSource('renderVisualCitationFigure'), context);
  return vm.runInContext('renderVisualCitationFigure', context) as (component: Record<string, any>, meta: Record<string, any>) => FakeNode;
}

function citationImageTag(wrap: FakeNode): FakeNode {
  return findByTag(wrap, 'img')[0]!;
}

test('citation optical blend follows host tokens and fails open for normal/invalid/forced/reduced flags', () => {
  const meta = citationApi.visualCitationMeta(validCitationPayload());
  assert.ok(meta);
  const render = createCitationRenderHarness({ polarity: 'dark' });

  assert.ok(hasClass(citationImageTag(render({ id: 'cit-a' }, meta)), 'blend-invert'), 'no token keeps legacy dark polarity blend');
  const lightRender = createCitationRenderHarness({ polarity: 'light' });
  assert.ok(hasClass(citationImageTag(lightRender({ id: 'cit-b' }, meta)), 'blend-multiply'));

  assert.ok(hasClass(citationImageTag(render({ id: 'cit-screen', hostOpticalBlendMode: 'screen' }, meta)), 'blend-invert'));
  assert.ok(hasClass(citationImageTag(render({ id: 'cit-multiply', hostOpticalBlendMode: 'multiply' }, meta)), 'blend-multiply'));
  assert.ok(hasClass(citationImageTag(lightRender({ id: 'cit-screen-light', hostOpticalBlendMode: 'screen' }, meta)), 'blend-invert'), 'an explicit screen token overrides light polarity');
  for (const [name, component] of [
    ['explicit normal', { id: 'c', hostOpticalBlendMode: 'normal' }],
    ['invalid token', { id: 'c', hostOpticalBlendMode: 'overlay' }],
    ['forced colors flag', { id: 'c', hostOpticalBlendMode: 'screen', hostForcedColors: true }],
    ['reduced motion flag', { id: 'c', hostOpticalBlendMode: 'screen', hostMotion: 'none' }],
    ['nested invalid', { id: 'c', host: { hostOpticalBlendMode: 'bogus' } }],
  ] as Array<[string, Record<string, any>]>) {
    const image = citationImageTag(render(component as any, meta));
    assert.equal(hasClass(image, 'blend-invert') || hasClass(image, 'blend-multiply'), false, name + ' must fail open to normal blend');
  }
  const nestedPrecedence = citationImageTag(render({ id: 'c', host: { hostOpticalBlendMode: 'multiply' }, hostOpticalBlendMode: 'screen' }, meta));
  assert.ok(hasClass(nestedPrecedence, 'blend-multiply'), 'persisted host snapshot wins over top-level token');
  const topFallback = citationImageTag(render({ id: 'c', host: {}, hostOpticalBlendMode: 'screen' }, meta));
  assert.ok(hasClass(topFallback, 'blend-invert'), 'top-level token used when host snapshot is missing');

  const noBlendMeta = citationApi.visualCitationMeta({ ...plain(validCitationPayload()), opticalBlend: false });
  assert.ok(noBlendMeta);
  const noBlendImage = citationImageTag(render({ id: 'c', hostOpticalBlendMode: 'screen' }, noBlendMeta));
  assert.equal(hasClass(noBlendImage, 'blend-invert') || hasClass(noBlendImage, 'blend-multiply'), false, 'opticalBlend:false always opts out');
});

test('generic figure images use the same token fail-open gating and remain frameless', () => {
  const context = vm.createContext({
    el: fakeEl,
    document: { createElement: (tag: string): FakeNode => new FakeNode(tag) },
    isPlainObject,
    componentPolarity: (): string => 'dark',
    visualCitationMeta: (): null => null,
    appendRichText: (target: FakeNode, text: unknown): void => { target.appendChild(fakeEl('span', '', String(text ?? ''))); },
    queueHitReport: (): void => {},
  });
  context.SANITIZE_LIMITS = { imageChars: 8 * 1024 * 1024 };
  vm.runInContext(functionSource('renderFigure'), context);
  const renderFigure = vm.runInContext('renderFigure', context) as (component: Record<string, any>) => FakeNode;
  const figure = { format: 'png', content: PNG_BASE64 };
  const imageFor = (component: Record<string, any>, spec: Record<string, any> = figure): FakeNode =>
    findByTag(renderFigure({ id: 'fig', figure: spec, ...component }), 'img')[0]!;

  const classic = imageFor({});
  assert.ok(hasClass(classic, 'blend-invert'));
  const forced = imageFor({ hostOpticalBlendMode: 'normal' });
  assert.equal(hasClass(forced, 'blend-invert') || hasClass(forced, 'blend-multiply'), false);
  const screen = imageFor({ hostOpticalBlendMode: 'screen' });
  assert.ok(hasClass(screen, 'blend-invert'));
  const multiply = imageFor({ hostOpticalBlendMode: 'multiply' });
  assert.ok(hasClass(multiply, 'blend-multiply'));
  const optedOut = imageFor({ hostOpticalBlendMode: 'screen' }, { ...figure, opticalBlend: false });
  assert.equal(hasClass(optedOut, 'blend-invert') || hasClass(optedOut, 'blend-multiply'), false);
  const wrap = renderFigure({ id: 'fig', figure });
  assert.ok(wrap.className.includes('l1-figure l1-surface'));
  assert.equal(findByClass(wrap, 'l1-stream-skeleton').length, 0);
});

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

function lastAtRuleBlock(header: string, marker?: string): string {
  const blocks = atRuleBlocks(header);
  const matching = marker ? blocks.filter((block) => block.includes(marker)) : blocks;
  assert.ok(matching.length > 0, 'missing CSS at-rule: ' + header + (marker ? ' containing ' + marker : ''));
  return matching[matching.length - 1]!;
}

test('reduced-motion and forced-colors media gates fail legacy figure/citation image blends open', () => {
  const reduced = lastAtRuleBlock('@media (prefers-reduced-motion: reduce)', '.l1-figure img.blend-invert');
  for (const token of [
    '.l1-figure img.blend-invert',
    '.l1-figure img.blend-multiply',
    'filter: none !important;',
    'mix-blend-mode: normal !important;',
    '.l1-visual-citation',
  ]) assert.ok(reduced.includes(token), 'missing reduced-motion image blend guard: ' + token);

  const forced = lastAtRuleBlock('@media (forced-colors: active)', '--l1-apca-scrim: transparent !important;');
  for (const token of [
    '--l1-apca-scrim: transparent !important;',
    '--l1-apca-ink-rgb: initial !important;',
    '.l1-figure',
    '.l1-visual-citation',
    '.l1-figure img.blend-invert',
    '.l1-figure img.blend-multiply',
    'filter: none !important;',
    'mix-blend-mode: normal !important;',
    'text-shadow: none !important;',
  ]) assert.ok(forced.includes(token), 'missing forced-colors image/scrim guard: ' + token);

  assert.ok(hostCss.includes('#l1-root.l1-reduced-motion .l1-figure img.blend-invert,'));
  assert.ok(hostCss.includes('#l1-root.l1-reduced-motion .l1-figure img.blend-multiply { filter: none !important; mix-blend-mode: normal !important; }'));
  assert.ok(hostCss.includes('.l1-figure img.blend-invert,'));
  const citationCss = cssBlock('.l1-visual-citation');
  for (const token of ['background: transparent;', 'border: 0;', 'border-radius: 0;', 'box-shadow: none;', 'backdrop-filter: none;']) {
    assert.ok(citationCss.includes(token), 'citation surface must remain frameless: ' + token);
  }
});

test('citation rendering stays offline-CSP safe, focus-free and APCA-scrim ink driven', () => {
  assert.ok(hostHtml.includes("connect-src 'none'"));
  assert.ok(hostHtml.includes("img-src 'self' data: blob:"));
  assert.ok(hostHtml.includes("script-src 'self'"));
  const renderSource = functionSource('renderVisualCitationFigure');
  assert.ok(renderSource.includes('textContent'));
  assert.ok(!renderSource.includes('innerHTML'));
  assert.ok(!renderSource.includes('fetch('));
  assert.ok(!renderSource.includes('.focus('));
  assert.doesNotMatch(renderSource, /window\.open|showModal|alert\s*\(/);
  assert.ok(renderSource.includes("link.rel = 'noopener noreferrer nofollow'"));
  assert.ok(renderSource.includes("link.referrerPolicy = 'no-referrer'"));
  assert.ok(citationsPure.includes("/^data:(image\\/(?:png|jpeg|webp|gif));base64$/i"));
  assert.ok(!citationsPure.includes('capture'));

  assert.ok(hostCss.includes('color: rgba(var(--l1-apca-ink-rgb, var(--l1-ink-rgb)), .72);'));
  assert.ok(hostCss.includes('text-shadow: 0 0 12px rgba(var(--host-bg-rgb), .45), 0 0 12px var(--l1-apca-scrim);'));
  assert.ok(hostCss.includes("--l1-apca-scrim: transparent;"));
  assert.ok(hostCss.includes('--l1-optical-blend-mode: normal;'));
  assert.ok(!hostJs.includes('.focus('), 'host must never move DOM focus programmatically');
  assert.doesNotThrow(() => new vm.Script(hostJs, { filename: 'host.js' }));
});
