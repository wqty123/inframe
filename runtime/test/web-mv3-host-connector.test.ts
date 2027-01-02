import assert from 'node:assert/strict';
import test from 'node:test';
import {
  deriveWebMv3HostAnnotationStyle,
  planWebMv3CircleToAskOverlay,
  planWebMv3HostAnnotationConnector,
  createWebMv3CircleToAskOverlayLifecycle,
  runWebMv3CircleToAsk,
  webBlockNodeId,
  STALE_OVERLAY_ATTRIBUTE,
} from '../src/index.js';
import {
  HOST_BORDER_STYLE_SAMPLER_PROTOCOL,
  sampleHostBorderStyleFromComputed,
} from '../src/host-border-style-sampler.js';
import { solvePerceptualContrast } from '../src/perceptual-contrast.js';
import { makeBlock, makeSnapshot } from './web-mv3-fixture.js';

const TARGET_RECT = { x: 160, y: 200, width: 320, height: 48 };
const LIGHT_STYLE: Record<string, string> = {
  'background-color': 'rgb(238, 242, 255)', 'background-image': 'none', 'color': 'rgb(15, 23, 42)',
  'border-top-width': '2px', 'border-right-width': '2px', 'border-bottom-width': '2px', 'border-left-width': '2px',
  'border-top-style': 'dashed', 'border-right-style': 'dashed', 'border-bottom-style': 'dashed', 'border-left-style': 'dashed',
  'border-top-color': 'rgb(30, 58, 138)', 'border-right-color': 'rgb(30, 58, 138)',
  'border-bottom-color': 'rgb(30, 58, 138)', 'border-left-color': 'rgb(30, 58, 138)',
  'border-top-left-radius': '12px', 'border-top-right-radius': '12px',
  'border-bottom-right-radius': '12px', 'border-bottom-left-radius': '12px',
  'padding-top': '8px', 'padding-right': '12px', 'padding-bottom': '8px', 'padding-left': '12px',
  'font-size': '18px', 'line-height': '26px', 'border-image-source': 'none',
};
const DARK_STYLE: Record<string, string> = {
  ...LIGHT_STYLE, 'background-color': 'rgb(16, 21, 31)', 'color': 'rgb(230, 237, 243)',
  'border-top-color': 'rgb(191, 219, 254)', 'border-right-color': 'rgb(191, 219, 254)',
  'border-bottom-color': 'rgb(191, 219, 254)', 'border-left-color': 'rgb(191, 219, 254)',
};
const MID_TONE_STYLE: Record<string, string> = {
  ...LIGHT_STYLE, 'background-color': 'rgb(122, 122, 122)', 'color': 'rgb(15, 23, 42)',
  'border-top-color': 'rgb(0, 0, 0)', 'border-right-color': 'rgb(0, 0, 0)',
  'border-bottom-color': 'rgb(0, 0, 0)', 'border-left-color': 'rgb(0, 0, 0)',
};
function computed(overrides: Record<string, string> = {}, base: Record<string, string> = LIGHT_STYLE) {
  const values = { ...base, ...overrides };
  return { getPropertyValue(name: string) { return values[name] ?? ''; } };
}
function hostSample(overrides: Record<string, string> = {}, base: Record<string, string> = LIGHT_STYLE) {
  const sample = sampleHostBorderStyleFromComputed({
    style: computed(overrides, base), rect: TARGET_RECT,
    element: { tagName: 'P', id: 'target', className: 'circle-target' },
  });
  assert.ok(sample);
  return sample;
}
function flowSnapshot() {
  return makeSnapshot({
    documentKey: 'web:7:host-connector', viewport: { width: 1000, height: 600 },
    blocks: [
      makeBlock({ ref: 'w1', selector: '#heading', tagName: 'h1', heading: 1, text: 'Heading text', rect: { x: 160, y: 40, width: 500, height: 32 } }),
      makeBlock({ ref: 'w2', selector: '#target', text: 'Circle this exact DOM text block', rect: TARGET_RECT }),
      makeBlock({ ref: 'w3', selector: '#input', tagName: 'input', text: 'focus input', editable: true, rect: { x: 160, y: 360, width: 260, height: 32 } }),
    ],
  });
}
function ellipseStroke(x: number, y: number, rx: number, ry: number, count = 24) {
  const points = [];
  for (let i = 0; i < count; i += 1) {
    const angle = -Math.PI / 2 + (i * 2 * Math.PI) / count;
    points.push({ x: x + Math.cos(angle) * rx, y: y + Math.sin(angle) * ry });
  }
  points.push({ ...points[0]! });
  return points;
}
async function flowResult(snapshot = flowSnapshot()) {
  const { NewtypeRuntime } = await import('../src/bridge.js');
  const runtime = new NewtypeRuntime();
  await runtime.start();
  try {
    const result = runWebMv3CircleToAsk(runtime, snapshot, ellipseStroke(320, 224, 184, 46), {
      question: 'What is this DOM block?', hwnd: 4242, stepId: 'circle-host-1', nowTs: 50000,
    });
    assert.equal(result.status, 'needs_model');
    assert.ok(result.questionStep);
    return result;
  } finally {
    await runtime.stop();
  }
}

test('host sampler style: OKLCH text + sampled border accent + sampled border width/style, still frameless', () => {
  const host = hostSample();
  assert.equal(host.protocol, HOST_BORDER_STYLE_SAMPLER_PROTOCOL);
  const style = deriveWebMv3HostAnnotationStyle(host);
  assert.ok(style);
  assert.equal(style.protocol, 'newtype.web-mv3.host-annotation-style.v1');
  assert.equal(style.hostProtocol, HOST_BORDER_STYLE_SAMPLER_PROTOCOL);
  const expectedContrast = solvePerceptualContrast(host.contrastBackground, { allowPlate: false });
  assert.deepEqual(style.contrast, expectedContrast);
  assert.equal(style.contrast.ok, true);
  assert.equal(style.contrast.strategy, 'foreground_only');
  assert.equal(style.textColor, 'rgb(20, 20, 20)');
  assert.equal(style.fillColor, 'transparent');
  assert.equal(style.strokeColor, 'rgb(30, 58, 138)');
  assert.equal(style.strokeColorSource, 'sampled-border');
  assert.equal(style.strokeWidth, 2);
  assert.equal(style.strokeStyle, 'dashed');
  assert.equal(style.chrome.border, 0);
  assert.equal(style.chrome.boxShadow, 'none');
  assert.equal(style.chrome.background, 'transparent');
  assert.equal(deriveWebMv3HostAnnotationStyle(null), null);
  assert.equal(deriveWebMv3HostAnnotationStyle({ ...host, protocol: 'wrong' as never }), null);
});

test('host sampler style: light, dark and mid-tone backgrounds all enforce zero plate with high-contrast ink polarity', () => {
  const cases = [
    { name: 'light', base: LIGHT_STYLE, textColor: 'rgb(20, 20, 20)' },
    { name: 'dark', base: DARK_STYLE, textColor: 'rgb(245, 245, 245)' },
    { name: 'mid-tone', base: MID_TONE_STYLE, textColor: 'rgb(0, 0, 0)' },
  ];
  for (const { name, base, textColor } of cases) {
    const style = deriveWebMv3HostAnnotationStyle(hostSample({}, base));
    assert.ok(style, name + ' host style must exist');
    assert.equal(style.fillColor, 'transparent', name + ' must never draw a contrast plate fill');
    assert.equal(style.chrome.background, 'transparent');
    assert.equal(style.contrast.plate, null, name + ' must not even propose a plate');
    assert.notEqual(style.contrast.strategy, 'plate', name + ' strategy must not be plate');
    assert.equal(style.contrast.strategy, 'foreground_only', name + ' uses ink polarity only');
    assert.equal(style.contrast.ok, true, name + ' ink must reach contrast target without a plate');
    assert.equal(style.textColor, textColor, name + ' pure ink polarity');
    assert.ok(style.contrast.minWcagContrastRatio >= 4.5, name + ' contrast ratio ' + style.contrast.minWcagContrastRatio);
    assert.notEqual(style.textColor, 'rgb(37, 99, 235)', 'must not hardcode the legacy blue ink');
  }
  const mid = deriveWebMv3HostAnnotationStyle(hostSample({}, MID_TONE_STYLE));
  assert.ok(mid);
  assert.equal(mid.strokeColor, 'rgb(0, 0, 0)', 'mid-tone hairline falls back to the same high-contrast ink');
  assert.equal(mid.strokeColorSource, 'sampled-border');
});

test('host-sampled circle overlay plan composes frameless text style and optional connector to placement', async () => {
  const snapshot = flowSnapshot();
  const result = await flowResult(snapshot);
  const host = hostSample();
  const plan = planWebMv3CircleToAskOverlay(snapshot, result, {
    width: 260, height: 30, hostStyleSample: host,
    connector: {
      path: { kind: 'bezier', bend: -18 },
      stroke: { width: 3 }, marker: { end: 'dot', size: 9 },
    },
  });
  assert.ok(plan);
  assert.equal(plan.placementOk, true);
  assert.equal(plan.placement.overlapArea, 0);
  assert.ok(plan.hostStyle);
  assert.equal(plan.hostStyle.textColor, 'rgb(20, 20, 20)');
  assert.equal(plan.hostStyle.strokeColor, 'rgb(30, 58, 138)');
  assert.ok(plan.connector);
  assert.equal(plan.connector.protocol, 'newtype.connector-primitive.v1');
  assert.equal(plan.connector.path.kind, 'bezier');
  assert.equal(plan.connector.path.points.length, 4);
  assert.ok(plan.connector.path.d.includes(' C'));
  assert.ok(plan.connector.path.samplePoints.length >= 16);
  assert.equal(plan.connector.anchor.kind, 'rect-edge');
  assert.equal(plan.connector.anchor.edge, plan.placement.edge);
  assert.equal(plan.connector.target.kind, 'placement');
  assert.equal(plan.connector.target.placement, plan.placement);
  assert.equal(plan.connector.target.edge, plan.placement.edge === 'right' ? 'left' : 'right');
  assert.equal(plan.connector.stroke.style, 'dashed');
  assert.equal(plan.connector.stroke.width, 3);
  assert.equal(plan.connector.stroke.color, 'rgb(30, 58, 138)');
  assert.deepEqual(plan.connector.marker.items.map((m) => m.role + ':' + m.kind), ['end:dot']);
  assert.ok(plan.connectorSvg && plan.connectorSvg.includes('data-connector-path="bezier"'));
  assert.ok(plan.styleText.includes('color:rgb(20, 20, 20)'));
  assert.ok(plan.styleText.includes('border-bottom:1px solid rgb(30, 58, 138)'));
  assert.ok(plan.styleText.includes('background:transparent'));
  assert.equal(plan.styleText.includes('box-shadow:0 '), false);
  assert.equal(plan.attributes['data-host-sampled-style'], '1');
  assert.equal(plan.attributes['data-circle-to-ask-connector'], '1');
  assert.equal(plan.attributes['data-connector-primitive'], 'newtype.connector-primitive.v1');
  assert.equal(plan.attributes[STALE_OVERLAY_ATTRIBUTE], plan.staleMarker);

  const withoutConnector = planWebMv3CircleToAskOverlay(snapshot, result, { hostStyleSample: host });
  assert.ok(withoutConnector && withoutConnector.hostStyle);
  assert.equal(withoutConnector.connector, null);
  assert.equal(withoutConnector.connectorSvg, null);
  assert.equal(planWebMv3CircleToAskOverlay(snapshot, result, { connector: true }), null);
});

class FakeEventTarget {
  readonly listeners = new Map<string, Set<(...args: any[]) => void>>();
  addEventListener(type: string, listener: (...args: any[]) => void): void {
    const set = this.listeners.get(type) ?? new Set(); set.add(listener); this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: (...args: any[]) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  dispatch(type: string): void { for (const listener of [...(this.listeners.get(type) ?? new Set())]) listener({ type }); }
  listenerCount(type: string): number { return this.listeners.get(type)?.size ?? 0; }
}
class FakeElement {
  attributes = new Map<string, string>(); style = { cssText: '' }; id = ''; textContent = ''; innerHTML = ''; isConnected = false; owner: FakeDocument | null = null;
  constructor(readonly tagName: string) {}
  setAttribute(name: string, value: string): void { this.attributes.set(name, String(value)); }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  remove(): void { this.isConnected = false; this.owner?.nodes.delete(this); }
}
class FakeDocument extends FakeEventTarget {
  visibilityState = 'visible'; readonly nodes = new Set<FakeElement>();
  readonly body = { appendChild: (node: FakeElement): FakeElement => { this.nodes.add(node); node.isConnected = true; return node; } };
  createElement(): FakeElement { const element = new FakeElement('div'); element.owner = this; return element; }
  querySelectorAll(selector: string): FakeElement[] {
    const match = /^\[data-newtype-web-mv3-overlay="(.*)"\]$/.exec(selector);
    return [...this.nodes].filter((node) => match ? node.attributes.get(STALE_OVERLAY_ATTRIBUTE) === match[1] : selector === '[data-newtype-web-mv3-overlay]');
  }
}
class FakeWindow extends FakeEventTarget { readonly navigation = new FakeEventTarget(); readonly innerWidth = 1000; readonly innerHeight = 600; }

test('host-sampled overlay lifecycle mounts connector as a marked sibling and clears both synchronously on scroll/manual', async () => {
  const snapshot = flowSnapshot();
  const result = await flowResult(snapshot);
  const host = hostSample();
  for (const mode of ['scroll', 'manual'] as const) {
    const window = new FakeWindow();
    const document = new FakeDocument();
    let clock = 0;
    const lifecycle = createWebMv3CircleToAskOverlayLifecycle({
      window: window as never, document: document as never, snapshot, result, now: () => { clock += 0.25; return clock; },
      hostStyleSample: host, connector: { path: 'straight' },
    });
    assert.ok(lifecycle, 'host-style lifecycle should mount: ' + mode);
    assert.ok(lifecycle.connectorElement);
    assert.equal(document.nodes.size, 2, 'overlay text node plus connector node');
    assert.equal(lifecycle.element.getAttribute(STALE_OVERLAY_ATTRIBUTE), lifecycle.plan.staleMarker);
    assert.equal(lifecycle.connectorElement!.getAttribute(STALE_OVERLAY_ATTRIBUTE), lifecycle.plan.staleMarker);
    assert.equal(lifecycle.connectorElement!.getAttribute('data-newtype-zero-occlusion'), '1');
    assert.ok(lifecycle.connectorElement!.innerHTML.includes('<svg'));
    assert.ok(lifecycle.connectorElement!.innerHTML.includes('data-connector-path="straight"'));
    assert.equal(lifecycle.visible, true);
    if (mode === 'scroll') window.dispatch('scroll');
    else lifecycle.clear('manual');
    assert.equal(lifecycle.visible, false);
    assert.equal(document.nodes.size, 0, mode + ' must remove overlay and connector');
    assert.equal(lifecycle.connectorElement!.isConnected, false);
    assert.equal(lifecycle.lastClear?.reason, mode === 'manual' ? 'manual' : 'scroll');
    assert.equal(lifecycle.lastClear?.elapsedMs, 0.25, 'synchronous clear, not deferred');
    assert.equal(lifecycle.lastClear?.cleared, 2, 'both marked overlay nodes cleared');
    lifecycle.stop();
    assert.equal(window.listenerCount('scroll'), 0);
  }
});
