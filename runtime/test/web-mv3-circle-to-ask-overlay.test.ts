import assert from 'node:assert/strict';
import test from 'node:test';
import {
  STALE_OVERLAY_ATTRIBUTE,
  STALE_OVERLAY_SELECTOR,
  ZERO_OCCLUSION_CHROME,
  createWebMv3CircleToAskOverlayLifecycle,
  planWebMv3CircleToAskOverlay,
  runWebMv3CircleToAsk,
  webBlockNodeId,
  type StaleCleanupDocumentLike,
  type StaleCleanupWindowLike,
  type WebMv3CircleToAskOverlayLifecycleOptions,
  type WebMv3CircleToAskResult,
} from '../src/index.js';
import { makeBlock, makeSnapshot } from './web-mv3-fixture.js';

function ellipseStroke(x: number, y: number, rx: number, ry: number, count = 24) {
  const points = [];
  for (let i = 0; i < count; i += 1) {
    const angle = -Math.PI / 2 + (i * 2 * Math.PI) / count;
    points.push({ x: x + Math.cos(angle) * rx, y: y + Math.sin(angle) * ry });
  }
  points.push({ ...points[0]! });
  return points;
}

function flowSnapshot() {
  return makeSnapshot({
    documentKey: 'web:7:circle-ask-overlay',
    viewport: { width: 1000, height: 600 },
    blocks: [
      makeBlock({ ref: 'w1', selector: '#heading', tagName: 'h1', heading: 1, text: 'Heading text', rect: { x: 160, y: 40, width: 500, height: 32 } }),
      makeBlock({ ref: 'w2', selector: '#target', text: 'Circle this exact DOM text block', rect: { x: 160, y: 200, width: 320, height: 48 } }),
      makeBlock({ ref: 'w3', selector: '#side', text: 'Adjacent side block', rect: { x: 490, y: 200, width: 180, height: 48 } }),
    ],
  });
}

async function flowResult(snapshot = flowSnapshot()): Promise<WebMv3CircleToAskResult> {
  const { NewtypeRuntime } = await import('../src/bridge.js');
  const runtime = new NewtypeRuntime();
  await runtime.start();
  try {
    const result = runWebMv3CircleToAsk(runtime, snapshot, ellipseStroke(320, 224, 180, 44), {
      question: 'What is this DOM block?', hwnd: 4242, stepId: 'circle-question-1', nowTs: 50000,
    });
    assert.equal(result.status, 'needs_model');
    assert.ok(result.questionStep);
    return result;
  } finally {
    await runtime.stop();
  }
}

test('circle-to-ask overlay plan links zero-occlusion placement and the stale cleanup marker', async () => {
  const snapshot = flowSnapshot();
  const result = await flowResult(snapshot);
  const targetId = webBlockNodeId(snapshot.documentKey, 'w2');
  const plan = planWebMv3CircleToAskOverlay(snapshot, result, { width: 260, height: 30 });
  assert.ok(plan);
  assert.equal(plan.placementOk, true);
  assert.equal(plan.protocol, 'newtype.web-mv3.circle-to-ask-overlay.v1');
  assert.equal(plan.stepId, 'circle-question-1');
  assert.equal(plan.targetObjectId, targetId);
  assert.equal(plan.text, 'What is this DOM block?');
  assert.equal(plan.chrome, ZERO_OCCLUSION_CHROME);
  assert.equal(plan.placement.overlapArea, 0);
  assert.equal(plan.placement.fitsViewport, true);
  assert.equal(plan.rect.x, plan.placement.rect.x);
  assert.equal(plan.rect.y, plan.placement.rect.y);
  assert.equal(plan.rect.width, 260);
  assert.equal(plan.rect.height, 30);
  assert.equal(plan.attributes[STALE_OVERLAY_ATTRIBUTE], 'circle-ask:circle-question-1');
  assert.equal(plan.staleMarker, 'circle-ask:circle-question-1');
  assert.equal(plan.attributes['data-newtype-zero-occlusion'], '1');
  assert.equal(plan.attributes['data-circle-to-ask-step-id'], 'circle-question-1');
  assert.equal(plan.attributes['data-circle-to-ask-target-object-id'], targetId);
  assert.equal(plan.attributes['aria-hidden'], 'true');
  for (const token of [
    'position:fixed', 'border:0px',
    'border-bottom:1px solid currentColor', 'border-radius:0px', 'box-shadow:none',
    'background:transparent', 'outline:0', 'outline-width:0', 'pointer-events:none',
  ]) assert.ok(plan.styleText.includes(token), 'missing zero-chrome CSS token: ' + token);
  assert.equal(plan.styleText.includes('box-shadow:0 '), false);
  assert.equal(plan.styleText.includes('background:rgb'), false);
  assert.equal(plan.styleText.includes('border-top'), false);
});

test('circle-to-ask overlay plan honors explicit text, size, stale marker and fails closed without placement', async () => {
  const snapshot = flowSnapshot();
  const result = await flowResult(snapshot);
  const plan = planWebMv3CircleToAskOverlay(snapshot, result, {
    width: 200, height: 28, text: 'Custom commentary', staleMarker: 'custom', domId: 'custom-ask-overlay', zIndex: 12,
  });
  assert.ok(plan);
  assert.equal(plan.text, 'Custom commentary');
  assert.equal(plan.rect.width, 200);
  assert.equal(plan.rect.height, 28);
  assert.equal(plan.staleMarker, 'custom');
  assert.equal(plan.domId, 'custom-ask-overlay');
  assert.equal(plan.attributes[STALE_OVERLAY_ATTRIBUTE], 'custom');
  assert.ok(plan.styleText.includes('z-index:12'));

  const impossible = planWebMv3CircleToAskOverlay(snapshot, result, { width: 2000, height: 30 });
  assert.ok(impossible);
  assert.equal(impossible.placementOk, false);
  assert.equal(impossible.placement.strategy, 'fallback');
  assert.equal(planWebMv3CircleToAskOverlay(snapshot, { ...result, status: 'no_hit', questionStep: null, selected: null }), null);
  assert.equal(planWebMv3CircleToAskOverlay(snapshot, { ...result, questionStep: null }), null);
});

class FakeEventTarget {
  readonly listeners = new Map<string, Set<(...args: any[]) => void>>();
  addEventListener(type: string, listener: (...args: any[]) => void, _options?: unknown): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: (...args: any[]) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  dispatch(type: string): void {
    for (const listener of [...(this.listeners.get(type) ?? new Set())]) listener({ type });
  }
  listenerCount(type: string): number { return this.listeners.get(type)?.size ?? 0; }
}

class FakeElement {
  attributes = new Map<string, string>();
  style = { cssText: '' };
  id = '';
  textContent = '';
  isConnected = false;
  owner: FakeDocument | null = null;
  readonly tagName: string;
  constructor(tagName: string) { this.tagName = tagName; }
  setAttribute(name: string, value: string): void { this.attributes.set(name, String(value)); }
  remove(): void { this.isConnected = false; this.owner?.nodes.delete(this); }
}

class FakeDocument extends FakeEventTarget {
  visibilityState = 'visible';
  readonly nodes = new Set<FakeElement>();
  readonly body = {
    appendChild: (node: FakeElement): FakeElement => {
      this.nodes.add(node);
      node.isConnected = true;
      return node;
    },
  };
  createElement(tagName: 'div'): FakeElement { const element = new FakeElement(tagName); element.owner = this; return element; }
  querySelectorAll(selector: string): FakeElement[] {
    const match = /^\[data-newtype-web-mv3-overlay="(.*)"\]$/.exec(selector);
    if (!match) return selector === STALE_OVERLAY_SELECTOR ? [...this.nodes] : [];
    return [...this.nodes].filter((node) => node.attributes.get(STALE_OVERLAY_ATTRIBUTE) === match[1]);
  }
}

class FakeWindow extends FakeEventTarget {
  readonly navigation = new FakeEventTarget();
  readonly innerWidth = 1000;
  readonly innerHeight = 600;
}

function mountWithFakes(result: WebMv3CircleToAskResult, snapshot: ReturnType<typeof flowSnapshot>, extra: Partial<WebMv3CircleToAskOverlayLifecycleOptions> = {}) {
  const window = new FakeWindow();
  const document = new FakeDocument();
  let clock = 0;
  const before = (document as any).nodes.size;
  const lifecycle = createWebMv3CircleToAskOverlayLifecycle({
    window: window as unknown as StaleCleanupWindowLike,
    document: document as unknown as StaleCleanupDocumentLike & { createElement: (tagName: 'div') => HTMLElement; body: HTMLElement | null },
    snapshot, result, now: () => { clock += 0.25; return clock; },
    ...extra,
  });
  return { window, document, lifecycle, before };
}

test('circle-to-ask overlay lifecycle mounts one marked zero-chrome node and clears synchronously for all stale events', async () => {
  const snapshot = flowSnapshot();
  const result = await flowResult(snapshot);
  const paths: ReadonlyArray<readonly [string, string | null, string]> = [
    ['scroll', null, 'scroll'], ['blur', null, 'blur'], ['visibilitychange', 'document', 'visibilitychange'],
    ['resize', null, 'resize'], ['popstate', null, 'context-switch'], ['hashchange', null, 'context-switch'],
    ['pagehide', null, 'context-switch'], ['navigate', 'navigation', 'context-switch'],
  ];
  for (const [event, target, reason] of paths) {
    const { window, document, lifecycle } = mountWithFakes(result, snapshot);
    assert.ok(lifecycle, 'lifecycle must exist for ' + event);
    assert.equal(lifecycle.visible, true);
    assert.equal(lifecycle.plan.placementOk, true);
    assert.equal(document.nodes.size, 1);
    assert.equal((lifecycle.element as unknown as FakeElement).attributes.get(STALE_OVERLAY_ATTRIBUTE), lifecycle.plan.staleMarker);
    assert.equal(document.querySelectorAll(STALE_OVERLAY_SELECTOR).length, 1);
    if (target === 'document') document.dispatch(event);
    else if (target === 'navigation') window.navigation.dispatch(event);
    else window.dispatch(event);
    assert.equal(lifecycle.visible, false, event + ' must remove the commentary synchronously');
    assert.equal(document.nodes.size, 0, event + ' leaves no stale node');
    assert.equal(lifecycle.lastClear?.reason, reason, event + ' cleanup reason');
    assert.equal(lifecycle.clearCount, 1);
    assert.equal(lifecycle.lastClear?.elapsedMs, 0.25, 'event clear is synchronous (injected clock)');
    lifecycle.stop();
    assert.equal(window.listenerCount('scroll'), 0);
  }
});

test('circle-to-ask overlay lifecycle fails closed for fallback placement and clears on manual/teardown', async () => {
  const snapshot = flowSnapshot();
  const result = await flowResult(snapshot);
  const impossible = mountWithFakes(result, snapshot, { width: 2000, height: 30 } as any);
  assert.equal(impossible.lifecycle, null, 'no overlapped fallback may be mounted as success');
  assert.equal(impossible.document.nodes.size, 0);
  const { window, document, lifecycle } = mountWithFakes(result, snapshot);
  assert.ok(lifecycle);
  const manual = lifecycle.clear('manual');
  assert.equal(manual.reason, 'manual');
  assert.equal(manual.cleared, 1);
  assert.equal(lifecycle.visible, false);
  assert.equal(document.nodes.size, 0);
  assert.equal(lifecycle.plan.stepId, 'circle-question-1');
  lifecycle.stop();
  assert.equal(window.listenerCount('scroll'), 0);
  assert.equal(window.listenerCount('blur'), 0);
});
