import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as vm from 'node:vm';

interface BackgroundStatus {
  state: 'background' | 'degraded';
  label: string;
  etaMs: number | null;
  text: string;
}

interface StreamPureApi {
  streamPhaseOf(component: unknown): string;
  streamSkeletonActive(component: unknown): boolean;
  streamSkeletonNext(previous: unknown, incoming: unknown): boolean;
  normalizeBackgroundStatus(component: unknown): BackgroundStatus | null;
  streamStatusLabel(value: unknown): string;
  streamStatusEtaText(etaMs: number): string;
  STREAM_SKELETON_ROWS: number;
}

const HOST_DIR = new URL('../../../native/win-layer1/assets/l1-host/', import.meta.url);
const hostJs = readFileSync(new URL('host.js', HOST_DIR), 'utf8');
const hostCss = readFileSync(new URL('host.css', HOST_DIR), 'utf8');

function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isPlainObject(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function functionSource(name: string): string {
  const marker = '  function ' + name + '(';
  const start = hostJs.indexOf(marker);
  assert.ok(start >= 0, 'missing host function: ' + name);
  const end = hostJs.indexOf('\n  }', start);
  assert.ok(end > start, 'unterminated host function: ' + name);
  return hostJs.slice(start, end + 4);
}

const pureStart = hostJs.indexOf('// <l1-stream-status-pure>');
const pureEnd = hostJs.indexOf('// </l1-stream-status-pure>', pureStart);
assert.ok(pureStart >= 0 && pureEnd > pureStart, 'host.js must expose the l1-stream-status-pure block');
const streamPure = hostJs.slice(pureStart, pureEnd);

function createPureApi(): StreamPureApi {
  const context = vm.createContext({});
  return vm.runInContext(
    streamPure + '\n;({ streamPhaseOf, streamSkeletonActive, streamSkeletonNext, normalizeBackgroundStatus, streamStatusLabel, streamStatusEtaText, STREAM_SKELETON_ROWS })',
    context,
  ) as StreamPureApi;
}

const pureApi = createPureApi();

class FakeNode {
  tagName: string;
  className = '';
  textContent = '';
  dataset: Record<string, string | undefined> = {};
  attributes: Record<string, string> = {};
  childNodes: FakeNode[] = [];
  parent: FakeNode | null = null;
  listeners = new Map<string, Array<(...args: any[]) => void>>();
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

  appendChild(child: FakeNode): FakeNode {
    this.childNodes.push(child);
    child.parent = this;
    return child;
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

  replaceWith(node: FakeNode): void {
    const parent = this.parent;
    if (!parent) return;
    const index = parent.childNodes.indexOf(this);
    if (index < 0) return;
    parent.childNodes.splice(index, 1, node);
    node.parent = parent;
    this.parent = null;
  }

  remove(): void {
    const parent = this.parent;
    if (!parent) return;
    const index = parent.childNodes.indexOf(this);
    if (index >= 0) parent.childNodes.splice(index, 1);
    this.parent = null;
  }

  querySelector(selector: string): FakeNode | null {
    const match = /^\[data-component-id="(.+)"\]$/.exec(selector);
    if (!match) return null;
    const id = match[1];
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

function findAll(root: FakeNode, token: string): FakeNode[] {
  const found: FakeNode[] = [];
  const visit = (node: FakeNode): void => {
    if (hasClass(node, token)) found.push(node);
    for (const child of node.childNodes) visit(child);
  };
  visit(root);
  return found;
}

function listenerCount(root: FakeNode): number {
  let total = root.listeners.size;
  for (const child of root.childNodes) total += listenerCount(child);
  return total;
}

interface StreamHarness {
  root: FakeNode;
  state: { components: Map<string, Record<string, any>> };
  renderIncoming: (raw: Record<string, unknown>) => void;
}

function createStreamHarness(): StreamHarness {
  const state: { components: Map<string, Record<string, any>> } = { components: new Map() };
  const root = new FakeNode('div');
  const context = vm.createContext({
    state,
    root,
    // #350: normalizeComponent now reads the page-global catalog; this VM slice has no catalog loader.
    defaultCatalog: null,
    isPlainObject,
    CSS: { escape: (value: string): string => String(value) },
    interactiveTypes: new Set(['quiz_card', 'chart', 'table', 'live_surface']),
    componentDrag: null,
    cancelComponentDrag: (): void => {},
    applyComponentTheme: (): void => {},
    applyPosition: (): void => {},
    applyStoredLayoutState: (): void => {},
    disposeComponentObservers: (): number => 0,
    syncSpatialChrome: (): void => {},
    queueHitReport: (): void => {},
    scheduleQuizFit: (): void => {},
    clearComponents: (): void => {
      state.components.clear();
      root.childNodes.length = 0;
    },
    removeComponent: (id: string): void => {
      state.components.delete(id);
      const node = root.querySelector('[data-component-id="' + id + '"]');
      if (node) { node.parent?.childNodes.splice(node.parent.childNodes.indexOf(node), 1); node.parent = null; }
    },
    document: { createElement: (tag: string): FakeNode => new FakeNode(tag) },
    el: (tag: string, className = '', text?: string): FakeNode => {
      const node = new FakeNode(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    },
    buildContent: (component: Record<string, unknown>): FakeNode => {
      const node = new FakeNode('div');
      node.className = 'l1-body-text l1-surface';
      node.textContent = String(component.content ?? '');
      return node;
    },
  });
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
    functionSource('afterMountCatalogContent'),
    functionSource('renderIncoming'),
  ].join('\n');
  vm.runInContext(code, context);
  const renderIncoming = vm.runInContext('renderIncoming', context) as (raw: Record<string, unknown>) => void;
  return { root, state, renderIncoming };
}

const RECT = { x: 0, y: 0, width: 420, height: 160 };

function beginComponent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    op: 'begin',
    streamId: 'stream-1',
    rect: RECT,
    kind: 'text',
    content: '⋯ 0%',
    semantics: { parameters: { phase: 'skeleton' } },
    ...overrides,
  };
}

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

function streamAtRuleBlock(header: string): string {
  const block = atRuleBlocks(header).find((body) => body.includes('l1-stream-skeleton-line'));
  assert.ok(block, 'missing stream-specific CSS at-rule: ' + header);
  return block!;
}

test('stream skeleton state covers begin, explicit streaming/pending, phase and delta/ready transitions', () => {
  assert.equal(pureApi.streamSkeletonActive(null), false);
  assert.equal(pureApi.streamSkeletonActive({ op: 'begin' }), true);
  assert.equal(pureApi.streamSkeletonActive({ op: 'delta', contentDelta: 'x' }), false);
  assert.equal(pureApi.streamSkeletonActive({ op: 'ready', content: 'x' }), false);
  assert.equal(pureApi.streamSkeletonActive({ op: 'upsert', streaming: true }), true);
  assert.equal(pureApi.streamSkeletonActive({ op: 'upsert', pending: true }), true);
  assert.equal(pureApi.streamSkeletonActive({ op: 'upsert', streamState: 'skeleton' }), true);
  assert.equal(pureApi.streamSkeletonActive({ op: 'upsert', pending: false }), false);
  assert.equal(pureApi.streamSkeletonActive({ semantics: { parameters: { phase: 'skeleton' } } }), true);
  assert.equal(pureApi.streamSkeletonActive({ semantics: { parameters: { phase: 'streaming' } } }), false);
  assert.equal(pureApi.streamSkeletonActive({ op: 'begin', __l1StreamSkeleton: false }), false, 'internal false beats stale begin');
  assert.equal(pureApi.streamSkeletonActive({ op: 'begin', __l1StreamSkeleton: true }), true, 'internal true is authoritative');
  assert.equal(pureApi.streamPhaseOf({ semantics: { parameters: { phase: 'SKELETON' } } }), 'skeleton');

  assert.equal(pureApi.streamSkeletonNext(null, beginComponent()), true);
  assert.equal(pureApi.streamSkeletonNext({ __l1StreamSkeleton: true }, { op: 'delta', contentDelta: 'a' }), false);
  assert.equal(pureApi.streamSkeletonNext({ __l1StreamSkeleton: true }, {
    op: 'delta', content: '⋯', semantics: { parameters: { phase: 'skeleton' } },
  }), true, 'a projection update that still says skeleton keeps the skeleton');
  assert.equal(pureApi.streamSkeletonNext({ __l1StreamSkeleton: true }, { op: 'ready', content: 'done' }), false);
  assert.equal(pureApi.streamSkeletonNext(null, { op: 'upsert', streaming: true }), true);
  assert.equal(pureApi.streamSkeletonNext(null, { op: 'upsert', content: 'full' }), false);
  assert.equal(pureApi.streamSkeletonNext(null, { content: 'full' }), false, 'missing op defaults to upsert');
  assert.equal(pureApi.streamSkeletonNext({ __l1StreamSkeleton: true }, { content: 'full' }), false, 'op-less upsert clears a stale skeleton');
  assert.equal(pureApi.streamSkeletonNext({ __l1StreamSkeleton: true }, { op: 'upsert', content: 'full' }), false);
  assert.equal(pureApi.streamSkeletonNext({ __l1StreamSkeleton: true }, { op: 'upsert', semantics: { parameters: { phase: 'skeleton' } } }), true);
});

test('normalizeBackgroundStatus accepts degraded/backgroundJob shapes, formats labels/ETAs and fails closed', () => {
  assert.deepEqual(plain(pureApi.normalizeBackgroundStatus({
    backgroundJob: { state: 'background', label: 'Deep analysis', etaMs: 12000 },
  })), {
    state: 'background',
    label: 'Deep analysis',
    etaMs: 12000,
    text: 'Background · Deep analysis · ~12s',
  });
  assert.deepEqual(plain(pureApi.normalizeBackgroundStatus({ degraded: true })), {
    state: 'degraded',
    label: '',
    etaMs: null,
    text: 'Degraded mode',
  });
  assert.deepEqual(plain(pureApi.normalizeBackgroundStatus({
    degraded: { state: 'degraded', label: 'Reduced fidelity', etaMs: 7000 },
  })), {
    state: 'degraded',
    label: 'Reduced fidelity',
    etaMs: 7000,
    text: 'Degraded mode · Reduced fidelity · ~7s',
  });
  assert.deepEqual(plain(pureApi.normalizeBackgroundStatus({
    degraded: true,
    backgroundJob: { label: 'Long task', etaMs: 5000 },
  })), {
    state: 'degraded',
    label: 'Long task',
    etaMs: 5000,
    text: 'Degraded mode · Long task · ~5s',
  });
  assert.deepEqual(plain(pureApi.normalizeBackgroundStatus({ backgroundJob: { state: 'degraded' } })), {
    state: 'degraded',
    label: '',
    etaMs: null,
    text: 'Degraded mode',
  });
  assert.deepEqual(plain(pureApi.normalizeBackgroundStatus({ background_job: 'background' })), {
    state: 'background',
    label: '',
    etaMs: null,
    text: 'Background',
  });

  const cleaned = pureApi.normalizeBackgroundStatus({
    backgroundJob: { state: 'background', label: '  Deep\n analysis\tjob  ', etaMs: 70000 },
  });
  assert.ok(cleaned);
  assert.equal(cleaned.label, 'Deep analysis job');
  assert.equal(cleaned.text, 'Background · Deep analysis job · ~2m');
  assert.equal(cleaned.etaMs, 70000);

  const truncated = pureApi.normalizeBackgroundStatus({
    backgroundJob: { state: 'background', label: 'x'.repeat(120) },
  });
  assert.ok(truncated);
  assert.equal(truncated.label.length, 80);
  assert.ok(truncated.label.endsWith('…'));

  for (const invalid of [
    null, undefined, 'text', 7, {},
    { degraded: false },
    { degraded: '', backgroundJob: null },
    { backgroundJob: { state: 'bogus' } },
    { degraded: 'bogus' },
    { backgroundJob: [] },
    { backgroundJob: {} } as unknown, // empty object falls back to background keyword? see below
  ].slice(0, 10)) {
    const result = pureApi.normalizeBackgroundStatus(invalid);
    assert.equal(result, null, 'expected null for ' + JSON.stringify(invalid));
  }
  // An object with no explicit state still counts as its metadata keyword.
  assert.equal(pureApi.normalizeBackgroundStatus({ backgroundJob: {} })?.state, 'background');

  assert.equal(pureApi.normalizeBackgroundStatus({ backgroundJob: { state: 'background', etaMs: 0 } })?.etaMs, null);
  assert.equal(pureApi.normalizeBackgroundStatus({ backgroundJob: { state: 'background', etaMs: -50 } })?.etaMs, null);
  assert.equal(pureApi.normalizeBackgroundStatus({ backgroundJob: { state: 'background', etaMs: NaN } })?.etaMs, null);
  assert.equal(pureApi.streamStatusEtaText(500), '~1s');
  assert.equal(pureApi.streamStatusEtaText(3600000), '~1h');
  assert.equal(pureApi.streamStatusEtaText(90000000), '>24h');
});

test('begin mount shows a frameless skeleton and the first body delta replaces it with no residual nodes', () => {
  const h = createStreamHarness();
  h.renderIncoming(beginComponent());
  assert.equal(h.root.childNodes.length, 1);
  const first = h.root.childNodes[0]!;
  assert.equal(first.dataset.componentId, 'stream-1');
  assert.equal(first.dataset.streamState, 'skeleton');
  assert.equal(first.dataset.componentType, 'text');
  const skeletons = findAll(first, 'l1-stream-skeleton');
  assert.equal(skeletons.length, 1);
  const skeleton = skeletons[0]!;
  assert.equal(skeleton.attributes.role, 'status');
  assert.equal(skeleton.attributes['aria-live'], 'polite');
  assert.ok(skeleton.attributes['aria-label']?.includes('Generating'));
  assert.equal(skeleton.dataset.streamSkeleton, '1');
  const rows = findAll(skeleton, 'l1-stream-skeleton-line');
  assert.equal(rows.length, 3);
  assert.equal(rows.every((row) => row.attributes['aria-hidden'] === 'true'), true);
  assert.equal(findAll(first, 'l1-body-text').length, 0, 'the begin label is not painted while the skeleton is active');
  assert.equal(first.listeners.size, 0);
  assert.equal(listenerCount(first), 0);
  assert.equal(h.state.components.get('stream-1')!.__l1StreamSkeleton, true);
  assert.equal(h.state.components.get('stream-1')!.__l1StreamSkeletonShown, true);

  h.renderIncoming({
    op: 'delta', streamId: 'stream-1', content: '', contentDelta: 'First',
    semantics: { parameters: { phase: 'streaming' } },
  });
  assert.equal(h.root.childNodes.length, 1, 'the old node is replaced, not stacked');
  const second = h.root.childNodes[0]!;
  assert.notEqual(second, first);
  assert.equal(first.parent, null);
  assert.equal(skeleton.parent, first, 'old skeleton lives only in the detached node');
  assert.equal(findAll(h.root, 'l1-stream-skeleton').length, 0);
  assert.equal(findAll(h.root, 'l1-stream-skeleton-line').length, 0);
  assert.equal(second.dataset.streamState, undefined);
  const body = findAll(second, 'l1-body-text')[0]!;
  assert.equal(body.textContent, 'First', 'the begin skeleton label (⋯ 0%) must not leak into the first delta text');
  assert.ok(hasClass(body, 'l1-stream-settled'), 'first settled content gets the smooth, motion-safe fade');
  assert.equal(h.state.components.get('stream-1')!.__l1StreamSkeleton, false);
  assert.equal(h.state.components.get('stream-1')!.__l1StreamSkeletonShown, false);

  h.renderIncoming({ op: 'delta', streamId: 'stream-1', contentDelta: ' second' });
  const third = h.root.childNodes[0]!;
  assert.equal(findAll(third, 'l1-stream-skeleton').length, 0);
  const body3 = findAll(third, 'l1-body-text')[0]!;
  assert.equal(body3.textContent, 'First second');
  assert.equal(hasClass(body3, 'l1-stream-settled'), false, 'the settle fade is not re-applied per delta');

  h.renderIncoming({
    op: 'ready', streamId: 'stream-1', content: 'First second.',
    semantics: { parameters: { phase: 'ready' } },
  });
  const fourth = h.root.childNodes[0]!;
  assert.equal(findAll(fourth, 'l1-stream-skeleton').length, 0);
  assert.equal(findAll(fourth, 'l1-body-text')[0]!.textContent, 'First second.');
  assert.equal(h.root.childNodes.length, 1);
});

test('ready directly after begin and explicit streaming upserts also clear the skeleton', () => {
  const h = createStreamHarness();
  h.renderIncoming(beginComponent({ streamId: 'stream-ready' }));
  const old = h.root.childNodes[0]!;
  h.renderIncoming({
    op: 'ready', streamId: 'stream-ready', content: 'Done',
    semantics: { parameters: { phase: 'ready' } },
  });
  assert.equal(old.parent, null);
  const readyNode = h.root.childNodes[0]!;
  assert.equal(findAll(readyNode, 'l1-stream-skeleton').length, 0);
  assert.equal(findAll(readyNode, 'l1-body-text')[0]!.textContent, 'Done');
  assert.ok(hasClass(findAll(readyNode, 'l1-body-text')[0]!, 'l1-stream-settled'));

  const pending = createStreamHarness();
  pending.renderIncoming({
    op: 'upsert', id: 'pending-upsert', rect: RECT, kind: 'text', content: '', streaming: true,
  });
  const pendingNode = pending.root.childNodes[0]!;
  assert.equal(findAll(pendingNode, 'l1-stream-skeleton').length, 1);
  assert.equal(pending.state.components.get('pending-upsert')!.__l1StreamSkeleton, true);
  pending.renderIncoming({ op: 'delta', streamId: 'pending-upsert', contentDelta: 'Ready' });
  const resolved = pending.root.childNodes[0]!;
  assert.equal(findAll(resolved, 'l1-stream-skeleton').length, 0);
  assert.equal(findAll(resolved, 'l1-body-text')[0]!.textContent, 'Ready');

  const projection = createStreamHarness();
  projection.renderIncoming(beginComponent({ streamId: 'stream-proj' }));
  projection.renderIncoming({
    op: 'delta', streamId: 'stream-proj', content: '⋯ 0%',
    semantics: { parameters: { phase: 'skeleton' } },
  });
  assert.equal(findAll(projection.root.childNodes[0]!, 'l1-stream-skeleton').length, 1, 'a skeleton-phase projection delta keeps the skeleton');
  projection.renderIncoming({
    op: 'delta', streamId: 'stream-proj', content: '', contentDelta: 'Hi',
    semantics: { parameters: { phase: 'streaming' } },
  });
  const projFinal = projection.root.childNodes[0]!;
  assert.equal(findAll(projFinal, 'l1-stream-skeleton').length, 0);
  assert.equal(findAll(projFinal, 'l1-body-text')[0]!.textContent, 'Hi', 'no skeleton label residue after the real delta');
});

test('degraded and backgroundJob metadata render one lightweight text-only status hint', () => {
  const h = createStreamHarness();
  h.renderIncoming({
    op: 'upsert', id: 'job-1', rect: RECT, kind: 'text', content: 'partial',
    backgroundJob: { state: 'background', label: 'Deep analysis', etaMs: 12000 },
  });
  const jobNode = h.root.querySelector('[data-component-id="job-1"]')!;
  const hints = findAll(jobNode, 'l1-background-status');
  assert.equal(hints.length, 1);
  const hint = hints[0]!;
  assert.equal(hint.textContent, 'Background · Deep analysis · ~12s');
  assert.equal(hint.dataset.backgroundState, 'background');
  assert.equal(hint.attributes.role, 'status');
  assert.equal(hint.attributes['aria-live'], 'polite');
  assert.equal('tabindex' in hint.attributes, false);
  assert.equal(hint.listeners.size, 0);
  assert.equal(hint.childNodes.length, 0, 'single-line text only, no icon/control nodes');
  assert.equal(listenerCount(jobNode), 0);
  assert.ok(hasClass(hint, 'l1-background-status--background'));

  h.renderIncoming({
    op: 'upsert', id: 'degraded-1', rect: RECT, kind: 'text', content: 'summary',
    degraded: { state: 'degraded', label: 'Reduced fidelity', etaMs: 7000 },
  });
  const degradedNode = h.root.querySelector('[data-component-id="degraded-1"]')!;
  const degradedHint = findAll(degradedNode, 'l1-background-status')[0]!;
  assert.equal(degradedHint.dataset.backgroundState, 'degraded');
  assert.equal(degradedHint.textContent, 'Degraded mode · Reduced fidelity · ~7s');
  assert.ok(hasClass(degradedHint, 'l1-background-status--degraded'));
  assert.equal(degradedHint.listeners.size, 0);

  h.renderIncoming({
    op: 'upsert', id: 'bg-2', rect: RECT, kind: 'text', content: 'plain',
    degraded: false, backgroundJob: null,
  });
  const plainNode = h.root.querySelector('[data-component-id="bg-2"]')!;
  assert.equal(findAll(plainNode, 'l1-background-status').length, 0);
  assert.equal(plainNode.childNodes.length, 2, 'only the content node and drag handle exist');
  assert.equal(hasClass(plainNode.childNodes[1]!, 'l1-drag-handle'), true);
  assert.equal(plainNode.listeners.size, 0);
  assert.equal(listenerCount(plainNode), 0);

  const bare = createStreamHarness();
  bare.renderIncoming({ op: 'upsert', id: 'plain-1', rect: RECT, kind: 'text', content: 'x' });
  const bareNode = bare.root.querySelector('[data-component-id="plain-1"]')!;
  assert.equal(findAll(bareNode, 'l1-background-status').length, 0);
  assert.equal(bareNode.childNodes.length, 2);

  assert.equal(pureApi.normalizeBackgroundStatus({ id: 'plain', content: 'x' }), null);
});

test('skeleton and status builders add no listeners, timers, focus calls or popups when metadata is absent', () => {
  for (const name of [
    'streamSkeletonActive', 'streamSkeletonNext', 'normalizeBackgroundStatus',
    'buildStreamSkeleton', 'buildBackgroundStatus',
  ]) {
    const source = functionSource(name);
    assert.doesNotMatch(source, /addEventListener|setInterval|setTimeout|matchMedia|requestAnimationFrame/, name + ' must not add listeners or timers');
    assert.doesNotMatch(source, /\.focus\s*\(|window\.open|showModal|alert\s*\(/, name + ' must not focus or open chrome');
  }
  const statusBuilder = functionSource('buildBackgroundStatus');
  const nullIndex = statusBuilder.indexOf('if (!status) return null;');
  const elIndex = statusBuilder.indexOf("el('div'");
  assert.ok(nullIndex >= 0 && elIndex > nullIndex, 'missing status metadata must return before creating any node');
  assert.ok(!statusBuilder.includes('innerHTML'));
  assert.ok(!functionSource('buildStreamSkeleton').includes('innerHTML'));
  assert.doesNotMatch(hostJs, /\.focus\s*\(/);
  assert.doesNotThrow(() => new vm.Script(hostJs, { filename: 'host.js' }));
});

test('skeleton and status CSS stay frameless, ink-driven, reduced-motion static and forced-colors safe', () => {
  assert.ok(pureApi.STREAM_SKELETON_ROWS === 3);
  const skeletonCss = cssBlock('.l1-stream-skeleton');
  assert.ok(skeletonCss.includes('background: transparent;'));
  assert.ok(skeletonCss.includes('border: 0;'));
  assert.ok(skeletonCss.includes('box-shadow: none;'));
  assert.ok(skeletonCss.includes('backdrop-filter: none;'));
  assert.ok(skeletonCss.includes('pointer-events: none;'));
  assert.equal(skeletonCss.includes('border-radius: 999px'), false, 'no rim/chrome on the wrapper');

  const lineCss = cssBlock('.l1-stream-skeleton-line');
  assert.ok(lineCss.includes('rgba(var(--l1-apca-ink-rgb, var(--l1-ink-rgb)), .18)'));
  assert.ok(lineCss.includes('animation: l1-stream-shimmer 1.5s ease-in-out infinite;'));
  assert.ok(lineCss.includes('linear-gradient(90deg'));
  assert.ok(hostCss.includes('@keyframes l1-stream-shimmer'));
  assert.ok(hostCss.includes('.l1-stream-settled { animation: l1-stream-settle .16s ease-out both; }'));

  const statusCss = cssBlock('.l1-background-status');
  for (const token of [
    'position: absolute;', 'background: transparent;', 'border: 0;', 'box-shadow: none;',
    'white-space: nowrap;', 'overflow: hidden;', 'text-overflow: ellipsis;', 'pointer-events: none;',
    'color: rgba(var(--l1-apca-ink-rgb, var(--l1-ink-rgb)), .72);',
  ]) {
    assert.ok(statusCss.includes(token), 'missing status CSS: ' + token);
  }
  assert.ok(hostCss.includes('.l1-background-status--degraded'));

  const reduced = streamAtRuleBlock('@media (prefers-reduced-motion: reduce)');
  for (const token of [
    '.l1-stream-skeleton-line {',
    'animation: none !important;',
    'background-image: none;',
    '.l1-stream-settled { animation: none !important; }',
  ]) {
    assert.ok(reduced.includes(token), 'missing reduced-motion gate: ' + token);
  }
  assert.ok(hostCss.includes('#l1-root.l1-reduced-motion .l1-stream-skeleton-line'));
  assert.ok(hostCss.includes('#l1-root.l1-reduced-motion .l1-stream-settled { animation: none !important; }'));

  const forced = streamAtRuleBlock('@media (forced-colors: active)');
  for (const token of [
    '.l1-stream-skeleton {',
    'background: GrayText !important;',
    'background-image: none !important;',
    'animation: none !important;',
    'forced-color-adjust: none;',
    '.l1-background-status {',
    'color: CanvasText !important;',
    'text-shadow: none !important;',
  ]) {
    assert.ok(forced.includes(token), 'missing forced-colors gate: ' + token);
  }
  assert.ok(hostCss.includes('@media (forced-colors: active)'));
});
