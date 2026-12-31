import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as vm from 'node:vm';

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface DeletedItem {
  id: string;
  elementId: string;
  kind: string;
  bounds: Box;
}

interface DeletedPayload {
  ids: string[];
  bounds: Box | null;
  items: DeletedItem[];
}

interface RegenerateRequest {
  id: string;
  feedback: string;
  bounds: Box;
}

interface SpatialPureApi {
  spatialRectFromPoints(x1: number, y1: number, x2: number, y2: number): Box;
  spatialMarqueeSelection(items: readonly unknown[], box: Box): string[];
  spatialOverlayDeletedPayload(items: readonly unknown[]): DeletedPayload;
  spatialOverlayRegeneratePayload(id: unknown, feedback: unknown, bounds: unknown): RegenerateRequest | null;
  spatialFeedbackKeyAction(key: unknown): 'submit' | 'dismiss' | 'none';
  spatialFeedbackPlacement(
    bounds: Partial<Box> | null,
    viewportWidth: number,
    viewportHeight: number,
  ): { left: number; top: number };
}

const HOST_DIR = new URL('../../../native/win-layer1/assets/l1-host/', import.meta.url);
const hostJs = readFileSync(new URL('host.js', HOST_DIR), 'utf8');
const hostCss = readFileSync(new URL('host.css', HOST_DIR), 'utf8');

const pureStart = hostJs.indexOf('// <l1-spatial-pure>');
const pureEnd = hostJs.indexOf('// </l1-spatial-pure>', pureStart);
assert.ok(pureStart >= 0 && pureEnd > pureStart, 'host.js must expose the l1-spatial-pure block');
const pureBlock = hostJs.slice(pureStart, pureEnd);
const pureContext = vm.createContext({});
const spatialApi = vm.runInContext(
  pureBlock + '\n;({ spatialRectFromPoints, spatialMarqueeSelection, spatialOverlayDeletedPayload, spatialOverlayRegeneratePayload, spatialFeedbackKeyAction, spatialFeedbackPlacement })',
  pureContext,
) as SpatialPureApi;

function functionSource(name: string): string {
  const marker = '  function ' + name + '(';
  const start = hostJs.indexOf(marker);
  assert.ok(start >= 0, 'missing host function: ' + name);
  const end = hostJs.indexOf('\n  }', start);
  assert.ok(end > start, 'unterminated host function: ' + name);
  return hostJs.slice(start, end + 4);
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

function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

class FakeNode {
  tagName: string;
  className: string;
  textContent: string;
  value = '';
  placeholder = '';
  type = '';
  maxLength = 0;
  dataset: Record<string, string | undefined> = {};
  style: Record<string, string> = {};
  attributes: Record<string, string> = {};
  children: FakeNode[] = [];
  parent: FakeNode | null = null;
  listeners: Map<string, Array<(event: Record<string, unknown>) => void>> = new Map();
  removed = false;

  constructor(tagName: string, className = '', textContent = '') {
    this.tagName = tagName;
    this.className = className;
    this.textContent = textContent;
  }

  appendChild(child: FakeNode): FakeNode {
    this.children.push(child);
    child.parent = this;
    return child;
  }

  addEventListener(type: string, listener: (event: Record<string, unknown>) => void): void {
    const current = this.listeners.get(type) ?? [];
    current.push(listener);
    this.listeners.set(type, current);
  }

  setAttribute(name: string, value: unknown): void {
    this.attributes[name] = String(value);
  }

  closest(): FakeNode | null {
    return null;
  }

  contains(target: unknown): boolean {
    let cursor = target as FakeNode | null;
    while (cursor) {
      if (cursor === this) return true;
      cursor = cursor.parent;
    }
    return false;
  }

  remove(): void {
    this.removed = true;
    if (this.parent) {
      this.parent.children = this.parent.children.filter((child) => child !== this);
      this.parent = null;
    }
  }

  dispatch(type: string, event: Record<string, unknown>): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  getBoundingClientRect(): Box {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
}

interface PromptFeedbackState {
  elementId: string;
  bounds: Box;
  cssAnchor: Box;
  input: FakeNode;
  node: FakeNode;
}

test('marquee hit-testing selects every intersecting overlay item across kinds', () => {
  const items = [
    { elementId: 'formula-1', kind: 'math', bounds: { x: 0, y: 0, width: 100, height: 100 } },
    { elementId: 'chart-1', kind: 'chart', bounds: { x: 150, y: 10, width: 50, height: 50 } },
    { elementId: 'card-1', kind: 'text', bounds: { x: 99, y: 99, width: 20, height: 20 } },
    { elementId: 'table-1', kind: 'table', bounds: { x: 300, y: 300, width: 10, height: 10 } },
    null,
    { bounds: { x: 0, y: 0, width: 1000, height: 1000 } },
  ];
  const marquee = plain(spatialApi.spatialRectFromPoints(109, 109, 90, 90));
  assert.deepEqual(marquee, { x: 90, y: 90, width: 19, height: 19 });
  assert.deepEqual(plain(spatialApi.spatialMarqueeSelection(items, marquee)), ['formula-1', 'card-1']);
  assert.deepEqual(
    plain(spatialApi.spatialMarqueeSelection(items, { x: 150, y: 10, width: 50, height: 50 })),
    ['chart-1'],
  );
  assert.deepEqual(plain(spatialApi.spatialMarqueeSelection(items, { x: 500, y: 500, width: 1, height: 1 })), []);
  assert.deepEqual(plain(spatialApi.spatialMarqueeSelection([], marquee)), []);
});

test('overlay_deleted payload carries ids + union bounds for single and batch deletes', () => {
  const firstBounds: Box = { x: 10, y: 20, width: 100, height: 50 };
  const secondBounds: Box = { x: 200, y: 5, width: 50, height: 100 };
  const single = plain(spatialApi.spatialOverlayDeletedPayload([
    { elementId: 'formula-1', kind: 'math', bounds: firstBounds },
  ]));
  assert.deepEqual(single, {
    ids: ['formula-1'],
    bounds: { x: 10, y: 20, width: 100, height: 50 },
    items: [{
      id: 'formula-1',
      elementId: 'formula-1',
      kind: 'math',
      bounds: { x: 10, y: 20, width: 100, height: 50 },
    }],
  });
  assert.notEqual(single.items[0]!.bounds, firstBounds);
  single.items[0]!.bounds.x = -1;
  assert.equal(firstBounds.x, 10, 'payload bounds must not alias live item bounds');

  const batch = plain(spatialApi.spatialOverlayDeletedPayload([
    { elementId: 'chart-1', kind: 'chart', bounds: firstBounds },
    { elementId: 'table-1', kind: 'table', bounds: secondBounds },
  ]));
  assert.deepEqual(batch.ids, ['chart-1', 'table-1']);
  assert.deepEqual(batch.bounds, { x: 10, y: 5, width: 240, height: 100 });
  assert.deepEqual(batch.items.map((item) => item.bounds), [
    { x: 10, y: 20, width: 100, height: 50 },
    { x: 200, y: 5, width: 50, height: 100 },
  ]);
  assert.equal(batch.items[1]!.kind, 'table');

  assert.deepEqual(
    plain(spatialApi.spatialOverlayDeletedPayload([null, { elementId: '' }, { bounds: firstBounds }])),
    { ids: [], bounds: null, items: [] },
  );
});

test('single-click and batch deletion dynamically emit overlay_deleted after local removal', () => {
  const spatial = {
    selected: new Set<string>(),
    baseline: new Map<string, Box>(),
    pinTargetId: null as string | null,
    pins: [] as unknown[],
    annotating: false,
  };
  const state = { components: new Map<string, { type: string }>() };
  const boundsById = new Map<string, Box>();
  const nodes = new Map<string, FakeNode>();
  const sent: Array<{ action: string; cardId: string; payload: Record<string, unknown> }> = [];
  const timeline: string[] = [];
  const feedbackShown: Array<{ elementId: string; bounds: Box; anchor: Box | null }> = [];
  const context = vm.createContext({
    spatial,
    state,
    spatialElementBounds: (id: string) => boundsById.get(String(id)) ?? null,
    spatialComponentNode: (id: string) => nodes.get(String(id)) ?? null,
    removeComponent: (id: unknown) => {
      const key = String(id);
      state.components.delete(key);
      timeline.push('remove:' + key);
    },
    spatialSelectionChanged: () => {},
    spatialShowFeedback: (elementId: string, bounds: Box, anchor: Box | null) => {
      feedbackShown.push({ elementId, bounds, anchor });
    },
    sendSpatialEvent: (action: string, cardId: string, payload: Record<string, unknown>) => {
      sent.push({ action, cardId, payload });
      timeline.push('event:' + action);
    },
    queueHitReport: () => {},
  });
  vm.runInContext(pureBlock + '\n' + functionSource('spatialDeleteSelection'), context);
  const deleteSelection = vm.runInContext('spatialDeleteSelection', context) as () => void;

  const single: Box = { x: 12, y: 34, width: 56, height: 78 };
  spatial.selected = new Set(['formula-1']);
  spatial.baseline.set('stale', { x: 0, y: 0, width: 1, height: 1 });
  state.components.set('formula-1', { type: 'math' });
  boundsById.set('formula-1', single);
  const singleNode = new FakeNode('div');
  singleNode.getBoundingClientRect = () => ({ ...single });
  nodes.set('formula-1', singleNode);
  deleteSelection();

  assert.equal(spatial.selected.size, 0);
  assert.equal(spatial.baseline.size, 0);
  assert.equal(state.components.size, 0);
  assert.deepEqual(timeline, ['remove:formula-1', 'event:spatial_delete', 'event:overlay_deleted']);
  assert.equal(sent.length, 2);
  assert.equal(sent[0]!.action, 'spatial_delete');
  assert.deepEqual(plain(sent[0]!.payload), {
    elementIds: ['formula-1'],
    items: [{ elementId: 'formula-1', bounds: single, kind: 'math' }],
    feedback: '',
  });
  assert.equal(sent[1]!.action, 'overlay_deleted');
  assert.deepEqual(plain(sent[1]!.payload), {
    ids: ['formula-1'],
    bounds: single,
    items: [{
      id: 'formula-1',
      elementId: 'formula-1',
      kind: 'math',
      bounds: single,
    }],
  });
  assert.equal(feedbackShown.length, 1);
  assert.equal(feedbackShown[0]!.elementId, 'formula-1');
  assert.deepEqual(plain(feedbackShown[0]!.anchor), single);

  const chart: Box = { x: 10, y: 20, width: 100, height: 50 };
  const table: Box = { x: 200, y: 5, width: 50, height: 100 };
  sent.length = 0;
  timeline.length = 0;
  feedbackShown.length = 0;
  boundsById.clear();
  nodes.clear();
  state.components.set('chart-1', { type: 'chart' });
  state.components.set('table-1', { type: 'table' });
  boundsById.set('chart-1', chart);
  boundsById.set('table-1', table);
  spatial.selected = new Set(['chart-1', 'table-1']);
  deleteSelection();

  assert.equal(spatial.selected.size, 0);
  assert.equal(state.components.size, 0);
  assert.deepEqual(timeline, [
    'remove:chart-1',
    'remove:table-1',
    'event:spatial_delete',
    'event:overlay_deleted',
  ]);
  assert.equal(sent.length, 2);
  assert.equal(sent[1]!.action, 'overlay_deleted');
  const deleted = plain(sent[1]!.payload) as unknown as {
    ids: string[];
    bounds: Box;
    items: Array<{ id: string; bounds: Box }>;
  };
  assert.deepEqual(deleted.ids, ['chart-1', 'table-1']);
  assert.deepEqual(deleted.bounds, { x: 10, y: 5, width: 240, height: 100 });
  assert.deepEqual(deleted.items.map((item) => item.bounds), [chart, table]);
  assert.equal(feedbackShown.length, 0, 'batch deletion shows no single-item regenerate prompt');
});

test('single-click delete action bar emits legacy and overlay events after local removal', () => {
  const chrome = functionSource('syncSpatialChrome');
  assert.ok(chrome.includes("'Delete selected'"));
  assert.ok(chrome.includes("'Clear selection'"));
  assert.ok(chrome.includes("clearButton.dataset.hitAction = 'spatial_clear_selection'"));
  assert.ok(chrome.includes("spatialSetSelection([], 'replace')"));
  assert.ok(chrome.includes('spatialDeleteSelection();'));
  assert.ok(chrome.includes("toolbar.setAttribute('role', 'toolbar')"));

  const del = functionSource('spatialDeleteSelection');
  assert.ok(del.includes('spatialOverlayDeletedPayload(items)'));
  assert.ok(del.includes("{ elementIds: ids, items: items, feedback: '' }"));
  assert.ok(del.includes("sendSpatialEvent('spatial_delete'"));
  assert.ok(del.includes("sendSpatialEvent('overlay_deleted', items[0].elementId, overlayDeleted)"));
  const removedAt = del.indexOf('for (const item of items) removeComponent(item.elementId)');
  const overlaySentAt = del.indexOf("sendSpatialEvent('overlay_deleted'");
  assert.ok(removedAt >= 0 && overlaySentAt > removedAt, 'local removal must precede event emission');
  assert.ok(del.includes('items.length === 1 ? items[0] : null'));
  assert.ok(del.includes('if (overlayDeleted.ids.length)'));
  const send = functionSource('sendSpatialEvent');
  assert.ok(send.includes('...payload'));
  assert.ok(send.includes('data: payload'));
});

test('inline regenerate request normalizes feedback and Enter/Esc map to submit/dismiss', () => {
  const bounds: Box = { x: 1, y: 2, width: 3, height: 4 };
  assert.deepEqual(
    plain(spatialApi.spatialOverlayRegeneratePayload('chart-1', '   taller bars  ', bounds)),
    { id: 'chart-1', feedback: 'taller bars', bounds: { x: 1, y: 2, width: 3, height: 4 } },
  );
  assert.equal(spatialApi.spatialOverlayRegeneratePayload('chart-1', '   ', bounds), null);
  assert.equal(spatialApi.spatialOverlayRegeneratePayload('', 'feedback', bounds), null);
  assert.equal(spatialApi.spatialFeedbackKeyAction('Enter'), 'submit');
  assert.equal(spatialApi.spatialFeedbackKeyAction('escape'), 'dismiss');
  assert.equal(spatialApi.spatialFeedbackKeyAction('Esc'), 'dismiss');
  assert.equal(spatialApi.spatialFeedbackKeyAction('Tab'), 'none');

  assert.deepEqual(
    plain(spatialApi.spatialFeedbackPlacement({ x: 200, y: 300, width: 100, height: 80 }, 1000, 700)),
    { left: 200, top: 300 },
  );
  assert.deepEqual(
    plain(spatialApi.spatialFeedbackPlacement({ x: 990, y: 690, width: 100, height: 80 }, 1000, 700)),
    { left: 720, top: 668 },
  );
  assert.deepEqual(plain(spatialApi.spatialFeedbackPlacement({ x: -50, y: -20 }, 1000, 700)), { left: 4, top: 4 });
});

test('inline prompt Enter/Esc lifecycle runs the real handlers with offline DOM stubs', () => {
  const layer = new FakeNode('div', 'l1-spatial-layer');
  const sent: Array<{ action: string; cardId: string; payload: Record<string, unknown> }> = [];
  let hitReports = 0;
  const windowListeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const spatial: { feedback: PromptFeedbackState | null } = { feedback: null };
  const context = vm.createContext({
    spatial,
    spatialLayer: () => layer,
    el: (tag: string, className: string, text = '') => new FakeNode(tag, className, text),
    document: { createElement: (tag: string) => new FakeNode(tag) },
    window: {
      devicePixelRatio: 1,
      innerWidth: 1000,
      innerHeight: 700,
      addEventListener(type: string, listener: (...args: unknown[]) => void) {
        const current = windowListeners.get(type) ?? [];
        current.push(listener);
        windowListeners.set(type, current);
      },
    },
    queueHitReport: () => { hitReports += 1; },
    sendSpatialEvent: (action: string, cardId: string, payload: Record<string, unknown>) => {
      sent.push({ action, cardId, payload });
    },
    onSpatialPointerMove: () => {},
    onSpatialPointerUp: () => {},
    onSpatialPointerCancel: () => {},
    onSpatialWindowKeyDown: () => {},
    Element: FakeNode,
  });
  vm.runInContext(
    [
      pureBlock,
      functionSource('spatialShowFeedback'),
      functionSource('spatialCloseFeedback'),
      functionSource('spatialSubmitFeedback'),
      functionSource('installSpatialHandlers'),
    ].join('\n'),
    context,
  );
  const prompt = vm.runInContext(
    '({ spatialShowFeedback, spatialCloseFeedback, spatialSubmitFeedback })',
    context,
  ) as {
    spatialShowFeedback(elementId: string, bounds: Box, cssAnchor?: Box | null): void;
    spatialCloseFeedback(): void;
    spatialSubmitFeedback(): void;
  };

  const currentFeedback = (): PromptFeedbackState | null => spatial.feedback;
  const bounds: Box = { x: 10, y: 20, width: 200, height: 100 };
  prompt.spatialShowFeedback('chart-1', bounds, null);
  const first = spatial.feedback;
  if (!first) throw new Error('inline feedback prompt did not mount');
  assert.equal(first.node.style.left, '10px');
  assert.equal(first.node.style.top, '20px');
  assert.equal(first.node.dataset.spatialFeedbackFor, 'chart-1');
  assert.equal(first.node.children.length, 3);
  assert.equal(first.input.placeholder, 'not satisfied with this part');

  first.input.value = '  taller bars  ';
  first.input.dispatch('keydown', { key: 'Enter', preventDefault() {}, stopPropagation() {} });
  assert.equal(spatial.feedback, null);
  assert.equal(first.node.removed, true);
  assert.equal(layer.children.length, 0);
  assert.equal(sent.length, 2);
  assert.equal(sent[0]!.action, 'targeted_regenerate');
  assert.equal(sent[0]!.cardId, 'chart-1');
  assert.deepEqual(plain(sent[0]!.payload), {
    elementId: 'chart-1',
    bounds: { x: 10, y: 20, width: 200, height: 100 },
    feedback: 'taller bars',
  });
  assert.equal(sent[1]!.action, 'overlay_regenerate_requested');
  assert.equal(sent[1]!.cardId, 'chart-1');
  assert.deepEqual(plain(sent[1]!.payload), {
    id: 'chart-1',
    feedback: 'taller bars',
    bounds: { x: 10, y: 20, width: 200, height: 100 },
  });

  first.input.dispatch('keydown', { key: 'Enter', preventDefault() {}, stopPropagation() {} });
  assert.equal(sent.length, 2, 'a removed prompt cannot emit another request');

  prompt.spatialShowFeedback('chart-1', bounds, { x: 990, y: 690, width: 100, height: 80 });
  const second = currentFeedback();
  if (!second) throw new Error('second feedback prompt did not mount');
  assert.equal(second.node.style.left, '720px');
  assert.equal(second.node.style.top, '668px');
  second.input.value = 'discard me';
  second.input.dispatch('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(spatial.feedback, null);
  assert.equal(second.node.removed, true);
  assert.equal(sent.length, 2, 'Esc dismisses without emitting');

  prompt.spatialShowFeedback('chart-1', bounds, null);
  const third = currentFeedback();
  if (!third) throw new Error('third feedback prompt did not mount');
  third.input.value = '   ';
  third.input.dispatch('keydown', { key: 'Enter', preventDefault() {}, stopPropagation() {} });
  assert.equal(spatial.feedback, null);
  assert.equal(sent.length, 2, 'blank feedback does not emit');
  assert.ok(hitReports >= 4);

  vm.runInContext('installSpatialHandlers()', context);
  const pointerdown = windowListeners.get('pointerdown')?.[0];
  if (!pointerdown) throw new Error('pointerdown handler did not install');
  const pointerdownCount = windowListeners.get('pointerdown')!.length;
  prompt.spatialShowFeedback('chart-1', bounds, null);
  const clickAway = currentFeedback();
  if (!clickAway) throw new Error('click-away prompt did not mount');
  pointerdown({ target: clickAway.node, button: 0 });
  assert.equal(currentFeedback(), clickAway, 'pointerdown inside the prompt keeps it open');
  pointerdown({ target: new FakeNode('div'), button: 0 });
  assert.equal(spatial.feedback, null, 'pointerdown outside dismisses the prompt');
  assert.equal(clickAway.node.removed, true);
  assert.equal(windowListeners.get('pointerdown')!.length, pointerdownCount, 'dismissal adds no listeners');
  prompt.spatialCloseFeedback();
  assert.equal(spatial.feedback, null);
});

test('inline prompt lifecycle wires Enter submit and Esc dismiss, anchored at the deleted slot', () => {
  const show = functionSource('spatialShowFeedback');
  assert.ok(show.includes('spatialFeedbackKeyAction(event.key)'));
  assert.ok(show.includes("if (intent === 'submit')"));
  assert.ok(show.includes('spatialSubmitFeedback();'));
  assert.ok(show.includes("else if (intent === 'dismiss')"));
  assert.ok(show.includes('spatialCloseFeedback();'));
  assert.ok(show.includes('spatialFeedbackPlacement(anchor, window.innerWidth, window.innerHeight)'));
  assert.ok(show.includes('wrap.dataset.spatialFeedbackFor'));
  assert.ok(show.includes('cssAnchor: anchor'));

  const submit = functionSource('spatialSubmitFeedback');
  assert.ok(submit.includes('spatialOverlayRegeneratePayload(elementId, text, bounds)'));
  assert.ok(submit.includes("sendSpatialEvent('targeted_regenerate'"));
  assert.ok(submit.includes("sendSpatialEvent('overlay_regenerate_requested', elementId, request)"));
  assert.ok(submit.indexOf('spatialCloseFeedback();') < submit.indexOf('overlay_regenerate_requested'));
  assert.ok(submit.includes('if (!request) return;'));

  const close = functionSource('spatialCloseFeedback');
  assert.ok(close.includes('if (!feedback) return;'));
  assert.ok(close.includes('spatial.feedback = null;'));
  assert.ok(close.includes('feedback.node.remove();'));
  assert.ok(close.includes('queueHitReport();'));
  assert.ok(functionSource('spatialHandleKey').includes('spatialCloseFeedback();'));
});

test('click-away dismiss and cleanup leave no focus steal, listener leak or rAF loop', () => {
  const handlers = functionSource('installSpatialHandlers');
  const dismissAt = handlers.indexOf('if (spatial.feedback && (!target || !spatial.feedback.node.contains(target)))');
  assert.ok(dismissAt >= 0, 'pointerdown must dismiss an outside-clicked prompt');
  const closeAfterDismiss = handlers.indexOf('spatialCloseFeedback();', dismissAt);
  assert.ok(closeAfterDismiss > dismissAt);
  assert.ok(closeAfterDismiss < handlers.indexOf('const handleEl', dismissAt));
  assert.ok(handlers.includes('spatial.feedback.node.contains(target)'));

  assert.ok(functionSource('spatialSetActive').includes('spatialCloseFeedback();'));
  assert.ok(functionSource('renderAll').includes('spatialCloseFeedback();'));
  assert.ok(functionSource('clearComponents').includes('spatialCloseFeedback();'));
  assert.ok(!functionSource('clearComponents').includes('spatial.feedback = null;'));

  assert.doesNotMatch(hostJs, /\.focus\s*\(/);
  for (const name of ['spatialShowFeedback', 'spatialCloseFeedback', 'spatialSubmitFeedback']) {
    const body = functionSource(name);
    assert.doesNotMatch(body, /requestAnimationFrame|setInterval|window\.addEventListener|document\.addEventListener/);
  }

  const spatialStart = hostJs.indexOf('  // Universal spatial editing');
  const spatialEnd = hostJs.indexOf('  // Spatial ink typing');
  assert.ok(spatialStart >= 0 && spatialEnd > spatialStart);
  const spatialBlock = hostJs.slice(spatialStart, spatialEnd);
  assert.ok(!spatialBlock.includes("component.type === 'chart'"));
  assert.ok(!spatialBlock.includes("component.type === 'quiz_card'"));
  assert.ok(!spatialBlock.includes('component.type ==='));
  assert.doesNotThrow(() => new vm.Script(hostJs, { filename: 'host.js' }));
});

test('action bar CSS is frameless, optical and follows the host ink polarity', () => {
  const toolbar = cssBlock('.l1-spatial-toolbar');
  assert.ok(toolbar.includes('background: transparent'));
  assert.ok(toolbar.includes('border: 0'));
  assert.ok(toolbar.includes('box-shadow: none'));
  assert.ok(toolbar.includes('backdrop-filter: none'));
  assert.ok(toolbar.includes('pointer-events: auto'));

  assert.ok(hostCss.includes('color: rgba(var(--l1-ink-rgb), .92)'));
  assert.ok(hostCss.includes('.l1-spatial-toolbar .l1-spatial-clear { color: rgba(var(--l1-ink-rgb), .72); }'));
  assert.ok(hostCss.includes('.l1-spatial-toolbar .l1-spatial-clear:hover { color: rgba(var(--l1-ink-rgb), .95); }'));
  assert.ok(hostCss.includes('.l1-spatial-toolbar .l1-spatial-delete'));

  const feedback = cssBlock('.l1-spatial-feedback');
  assert.ok(feedback.includes('background: transparent'));
  assert.ok(feedback.includes('border: 0'));

  const spatialStart = hostCss.indexOf('/* ---- #156 universal spatial editing chrome');
  const spatialEnd = hostCss.indexOf('/* #237/#251/#255: APCA adaptive ink.', spatialStart);
  assert.ok(spatialStart >= 0 && spatialEnd > spatialStart, 'missing spatial CSS boundary');
  const spatialCss = hostCss.slice(spatialStart, spatialEnd);
  const withoutComments = spatialCss.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(withoutComments, /#[0-9a-fA-F]{3,6}\b/);
  assert.doesNotMatch(withoutComments, /rgb\(\s*255/);
});
