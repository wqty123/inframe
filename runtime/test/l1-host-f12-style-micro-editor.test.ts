import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as vm from 'node:vm';

const HOST_DIR = new URL('../../../native/win-layer1/assets/l1-host/', import.meta.url);
const hostJs = readFileSync(new URL('host.js', HOST_DIR), 'utf8');
const hostCss = readFileSync(new URL('host.css', HOST_DIR), 'utf8');
const protocol = readFileSync(new URL('protocol.md', HOST_DIR), 'utf8');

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

const pureStart = hostJs.indexOf('// <l1-spatial-pure>');
const pureEnd = hostJs.indexOf('// </l1-spatial-pure>', pureStart);
assert.ok(pureStart >= 0 && pureEnd > pureStart, 'host.js must expose l1-spatial-pure');
const pureBlock = hostJs.slice(pureStart, pureEnd);
const styleBlockStart = hostJs.indexOf('  const SPATIAL_STYLE_CONTROLS = [');
const styleBlockEnd = hostJs.indexOf('  function spatialSetAnnotating(', styleBlockStart);
assert.ok(styleBlockStart >= 0 && styleBlockEnd > styleBlockStart, 'host.js must expose F12 style editor block');
const styleBlock = hostJs.slice(styleBlockStart, styleBlockEnd);

class FakeStyle {
  private readonly values = new Map<string, string>();
  [key: string]: unknown;

  getPropertyValue(name: string): string {
    return this.values.get(name) ?? '';
  }
  setProperty(name: string, value: string): void {
    this.values.set(name, String(value));
  }
  removeProperty(name: string): string {
    const old = this.values.get(name) ?? '';
    this.values.delete(name);
    return old;
  }
}

function matchesSelector(node: FakeNode, selector: string): boolean {
  return selector.split(',').some((part) => {
    const text = part.trim();
    if (text.startsWith('.')) return node.className.split(/\s+/).includes(text.slice(1));
    if (text === 'input' || text === 'button' || text === 'textarea') return node.tagName === text;
    if (text === '[contenteditable="true"]') return node.attributes.contenteditable === 'true';
    if (text.startsWith('.')) return false;
    return node.tagName === text;
  });
}

class FakeNode {
  tagName: string;
  className: string;
  textContent = '';
  value = '';
  type = '';
  min = '';
  max = '';
  step = '';
  title = '';
  dataset: Record<string, string | undefined> = {};
  style = new FakeStyle();
  attributes: Record<string, string> = {};
  children: FakeNode[] = [];
  parent: FakeNode | null = null;
  listeners = new Map<string, Array<(event: Record<string, any>) => void>>();
  removed = false;
  _rect = { x: 10, y: 20, width: 300, height: 120 };
  _computed: any;

  constructor(tagName: string, className = '', textContent = '') {
    this.tagName = tagName;
    this.className = className;
    this.textContent = textContent;
    this._computed = makeComputed(this);
  }

  appendChild(child: FakeNode): FakeNode {
    child.parent = this;
    this.children.push(child);
    return child;
  }

  addEventListener(type: string, listener: (event: Record<string, any>) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  setAttribute(name: string, value: unknown): void {
    this.attributes[name] = String(value);
  }

  removeAttribute(name: string): void {
    delete this.attributes[name];
  }

  contains(target: unknown): boolean {
    let current = target as FakeNode | null;
    while (current) {
      if (current === this) return true;
      current = current.parent;
    }
    return false;
  }

  closest(selector: string): FakeNode | null {
    let current: FakeNode | null = this;
    while (current) {
      if (matchesSelector(current, selector)) return current;
      current = current.parent;
    }
    return null;
  }

  dispatch(type: string, event: Record<string, any> = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  getBoundingClientRect(): { x: number; y: number; width: number; height: number } {
    let width = this._rect.width;
    let height = this._rect.height;
    if (Object.prototype.hasOwnProperty.call(this.dataset, 'spatialStyleWidth')) {
      const next = Number.parseFloat(this.style.getPropertyValue('--l1-style-width'));
      if (Number.isFinite(next) && next > 0) width = next;
    }
    if (Object.prototype.hasOwnProperty.call(this.dataset, 'spatialStyleHeight')) {
      const next = Number.parseFloat(this.style.getPropertyValue('--l1-style-height'));
      if (Number.isFinite(next) && next > 0) height = next;
    }
    return { x: this._rect.x, y: this._rect.y, width, height };
  }
}

function makeComputed(node: FakeNode): any {
  return {
    color: 'rgb(22, 28, 38)',
    fontSize: node._computed ? node._computed.fontSize : '14px',
    paddingTop: '4px',
    letterSpacing: 'normal',
    borderTopLeftRadius: '6px',
    getPropertyValue(name: string): string {
      if (name === '--l1-accent-rgb') return '112, 196, 255';
      return '';
    },
  };
}

interface EditorHarness {
  spatial: any;
  state: any;
  node: FakeNode;
  queue: () => number;
  syncs: () => number;
  sent: Array<{ action: string; cardId: string; payload: Record<string, any> }>;
  api: Record<string, any>;
  context: vm.Context;
}

function createEditorHarness(): EditorHarness {
  const node = new FakeNode('div', 'l1-component');
  node.dataset.componentId = 'note-1';
  const nodes = new Map<string, FakeNode>([['note-1', node]]);
  let queueCount = 0;
  let syncCount = 0;
  const sent: EditorHarness['sent'] = [];
  const spatial: any = {
    active: true,
    selected: new Set(['note-1']),
    annotating: false,
    pinTargetId: 'note-1',
    pins: [],
    baseline: new Map([['note-1', { x: 10, y: 20, width: 300, height: 120 }]]),
    marquee: null, resize: null, adjust: null, feedback: null, seq: 0,
    style: { open: false, elementId: null, original: null, target: null, node: null, bar: null, prior: null },
  };
  const state = {
    components: new Map([['note-1', { id: 'note-1', type: 'text' }]]),
    theme: { polarity: 'dark', fontScale: 1, accentRgb: [112, 196, 255] },
  };
  const windowStub: any = {
    devicePixelRatio: 1,
    innerWidth: 1200,
    innerHeight: 800,
    getComputedStyle: (target: FakeNode) => target._computed,
  };
  const context = vm.createContext({
    spatial, state, window: windowStub,
    document: { createElement: (tag: string) => new FakeNode(tag) },
    Element: FakeNode,
    componentDrag: null,
    activeChartScrubCancel: null,
    isPlainObject: (value: unknown): boolean => value !== null && typeof value === 'object' && !Array.isArray(value),
    clamp: (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value)),
    spatialComponentNode: (id: string) => nodes.get(String(id)) ?? null,
    spatialElementBounds: (id: string): any => {
      const target = nodes.get(String(id));
      return target ? target.getBoundingClientRect() : null;
    },
    spatialSetSelection: (ids: string[]) => {
      spatial.selected = new Set(ids.map(String));
      syncCount += 1;
    },
    syncSpatialChrome: (): void => { syncCount += 1; },
    queueHitReport: (): void => { queueCount += 1; },
    sendSpatialEvent: (action: string, cardId: string, payload: Record<string, any>): void => {
      sent.push({ action, cardId, payload });
    },
  });
  vm.runInContext([
    pureBlock, styleBlock,
    functionSource('el'),
    functionSource('compileSpatialAnnotations'),
    functionSource('spatialHandleKey'),
    functionSource('onSpatialWindowKeyDown'),
  ].join('\n'), context);
  const api = vm.runInContext(
    '({ compileSpatialAnnotations, spatialHandleKey, onSpatialWindowKeyDown, spatialStyleStateSnapshot, '
    + 'spatialBuildStyleBar, spatialStyleSet, spatialStyleState, spatialStyleIsOpen, spatialCancelStyle, spatialOpenStyle, spatialToggleStyle })',
    context,
  );
  return { spatial, state, node, queue: () => queueCount, syncs: () => syncCount, sent, api, context };
}

function styleField(input: FakeNode): string {
  return String(input.dataset.spatialStyleField);
}

test('host style whitelist rejects CSS-injection and out-of-range values, canonicalizes diffs and keeps deterministic order', () => {
  const context = vm.createContext({});
  vm.runInContext(pureBlock + '\n;({ SPATIAL_STYLE_FIELDS, spatialStyleColorToHex, spatialStyleNormalizeValue, spatialStyleNormalizeDiff, spatialStyleDiffSummary, spatialStyleBarPlacement })', context);
  const api = vm.runInContext('({ SPATIAL_STYLE_FIELDS, spatialStyleColorToHex, spatialStyleNormalizeValue, spatialStyleNormalizeDiff, spatialStyleDiffSummary, spatialStyleBarPlacement })', context);
  assert.deepEqual(plain(api.SPATIAL_STYLE_FIELDS), ['color', 'accent', 'fontSize', 'padding', 'spacing', 'width', 'height', 'radius']);
  assert.equal(api.spatialStyleColorToHex('rgb(22, 28, 38)'), '#161c26');
  assert.equal(api.spatialStyleColorToHex('112, 196, 255'), '#70c4ff');
  assert.equal(api.spatialStyleColorToHex('#ABC'), '#aabbcc');
  assert.equal(api.spatialStyleColorToHex([255, 0, 128]), '#ff0080');
  assert.equal(api.spatialStyleColorToHex('red; background:url(x)'), null);
  assert.equal(api.spatialStyleColorToHex('var(--x)'), null);
  assert.equal(api.spatialStyleNormalizeValue('fontSize', '18px'), null, 'CSS unit text is not accepted as a numeric input');
  assert.equal(api.spatialStyleNormalizeValue('fontSize', '18'), 18);
  assert.equal(api.spatialStyleNormalizeValue('fontSize', 3), null);
  assert.equal(api.spatialStyleNormalizeValue('width', 0), null);
  assert.equal(api.spatialStyleNormalizeValue('radius', 5000), null);
  assert.equal(api.spatialStyleNormalizeValue('background', '#fff'), null);
  assert.equal(api.spatialStyleNormalizeValue('color', '#abc; color:red'), null);
  assert.equal(api.spatialStyleNormalizeValue('fontSize', Number.NaN), null);
  const normalized = api.spatialStyleNormalizeDiff([
    { field: 'width', original: 100, target: 140 },
    { field: 'color', original: '#161c26', target: '#FF5500' },
    { field: 'fontSize', original: 14, target: 18 },
    { field: 'padding', original: 4, target: 4 },
  ]);
  assert.deepEqual(plain(normalized), [
    { field: 'color', original: '#161c26', target: '#ff5500' },
    { field: 'fontSize', original: 14, target: 18 },
    { field: 'width', original: 100, target: 140 },
  ]);
  assert.equal(api.spatialStyleNormalizeDiff([{ field: 'fontSize', original: 14, target: 18 }, { field: 'fontSize', original: 14, target: 20 }]), null);
  assert.equal(api.spatialStyleNormalizeDiff([{ field: 'background', original: '#fff', target: '#000' }]), null);
  assert.ok(api.spatialStyleDiffSummary(normalized).includes('fontSize 14px -> 18px'));
  assert.deepEqual(plain(api.spatialStyleBarPlacement({ x: 10, y: 20, width: 100, height: 50 }, 1200, 800)), { left: 10, top: 78, width: 600 });
  assert.equal(api.spatialStyleBarPlacement({ x: 1000, y: 750, width: 100, height: 50 }, 1200, 800).left <= 600, true);
});

test('F12 toggles a compact frameless style strip only for a single spatial selection', () => {
  const h = createEditorHarness();
  h.api.onSpatialWindowKeyDown({ key: 'F12', code: 'F12', target: null, cancelable: true, preventDefault() {} });
  assert.equal(h.spatial.style.open, true);
  assert.equal(h.spatial.style.elementId, 'note-1');
  const bar = h.api.spatialBuildStyleBar({ x: 10, y: 20, width: 300, height: 120 });
  assert.equal(bar.className, 'l1-spatial-style');
  assert.equal(bar.getAttribute?.('aria-label') ?? bar.attributes['aria-label'], 'F12 in-place style. Enter applies, Esc reverts.');
  assert.equal(bar.dataset.spatialStyleFor, 'note-1');
  const inputs = bar.children.filter((child: FakeNode) => child.children.some((sub: FakeNode) => sub.tagName === 'input'));
  assert.equal(inputs.length, 8, 'eight whitelisted controls (two colors, font, padding, spacing, width, height, radius)');
  const fields = bar.children.flatMap((child: FakeNode) => child.children.filter((sub: FakeNode) => sub.tagName === 'input').map(styleField));
  assert.deepEqual(fields, ['color', 'accent', 'fontSize', 'padding', 'spacing', 'width', 'height', 'radius']);
  for (const control of bar.children.filter((child: FakeNode) => child.children.some((sub: FakeNode) => sub.tagName === 'input'))) {
    const input = control.children.find((sub: FakeNode) => sub.tagName === 'input')!;
    assert.equal(input.dataset.hitAction, 'spatial_style_field');
  }
  assert.ok(bar.children.some((child: FakeNode) => child.dataset.hitAction === 'spatial_style_commit'));
  assert.ok(bar.children.some((child: FakeNode) => child.dataset.hitAction === 'spatial_style_cancel'));
  assert.equal(h.sent.length, 0);

  // F12 is inert for an empty / multi-selection context.
  const multi = createEditorHarness();
  multi.spatial.selected = new Set(['note-1', 'other']);
  multi.api.onSpatialWindowKeyDown({ key: 'F12', code: 'F12', target: null, cancelable: true, preventDefault() {} });
  assert.equal(multi.spatial.style.open, false);
});

test('in-place style preview writes only canonical whitelisted vars/attrs, updates width measurement and calls queueHitReport', () => {
  const h = createEditorHarness();
  h.api.onSpatialWindowKeyDown({ key: 'F12', target: null, cancelable: true, preventDefault() {} });
  assert.equal(h.spatial.style.open, true);
  assert.equal(h.node.style.getPropertyValue('--l1-style-font-size'), '');
  const beforeHits = h.queue();
  assert.equal(h.api.spatialStyleSet('fontSize', 18), true);
  assert.equal(h.spatial.style.target.fontSize, 18);
  assert.equal(h.node.dataset.spatialStyleFontSize, '1');
  assert.equal(h.node.style.getPropertyValue('--l1-style-font-size'), '18px');
  assert.equal(h.queue(), beforeHits + 1);
  assert.equal(h.api.spatialStyleSet('color', '#FF5500'), true);
  assert.equal(h.node.style.getPropertyValue('--l1-style-color-rgb'), '255, 85, 0');
  assert.equal(h.api.spatialStyleSet('accent', 'rgb(1, 2, 3)'), true);
  assert.equal(h.node.style.getPropertyValue('--l1-style-accent-rgb'), '1, 2, 3');
  assert.equal(h.api.spatialStyleSet('width', 360), true);
  assert.equal(h.node.style.getPropertyValue('--l1-style-width'), '360px');
  assert.equal(h.node.getBoundingClientRect().width, 360);
  assert.equal(h.api.spatialStyleSet('height', '150'), true);
  assert.equal(h.node.style.getPropertyValue('--l1-style-height'), '150px');
  assert.equal(h.api.spatialStyleSet('padding', 12), true);
  assert.equal(h.spatial.style.target.padding, 12);
  assert.equal(h.api.spatialStyleSet('radius', 22), true);
  assert.equal(h.api.spatialStyleSet('spacing', 3.5), true);
  const beforeBad = h.queue();
  assert.equal(h.api.spatialStyleSet('background', 'url(javascript:alert(1))'), false);
  assert.equal(h.api.spatialStyleSet('fontSize', 'calc(1px + 2px)'), false);
  assert.equal(h.api.spatialStyleSet('color', '#fff; background: url(https://evil)'), false);
  assert.equal(h.api.spatialStyleSet('width', -1), false);
  assert.equal(h.queue(), beforeBad, 'rejected values do not alter state or force a hit report');
  const snapshot = plain(h.api.spatialStyleStateSnapshot());
  assert.equal(snapshot.open, true);
  assert.equal(snapshot.elementId, 'note-1');
  assert.deepEqual(snapshot.styleDiff, [
    { field: 'color', original: '#161c26', target: '#ff5500' },
    { field: 'accent', original: '#70c4ff', target: '#010203' },
    { field: 'fontSize', original: 14, target: 18 },
    { field: 'padding', original: 4, target: 12 },
    { field: 'spacing', original: 0, target: 3.5 },
    { field: 'width', original: 300, target: 360 },
    { field: 'height', original: 120, target: 150 },
    { field: 'radius', original: 6, target: 22 },
  ]);
  assert.ok(snapshot.summary.includes('color #161c26 -> #ff5500'));
  const bar = h.api.spatialBuildStyleBar({ x: 10, y: 20, width: 360, height: 150 });
  const fontInput = bar.children.flatMap((child: FakeNode) => child.children).find((sub: FakeNode) => sub.dataset.spatialStyleField === 'fontSize')!;
  assert.equal(fontInput.value, '18');
  fontInput.value = '20';
  fontInput.dispatch('input', { stopPropagation() {} });
  assert.equal(h.spatial.style.target.fontSize, 20);
  assert.equal(h.node.style.getPropertyValue('--l1-style-font-size'), '20px');
  assert.equal(fontInput.parent?.children.find((sub: FakeNode) => sub.className === 'l1-spatial-style-readout')?.textContent, '20px');
});

test('one Enter compiles styleDiff with width geometry and annotations once, leaves the preview, and works from a focused control', () => {
  const h = createEditorHarness();
  h.api.onSpatialWindowKeyDown({ key: 'F12', target: null, cancelable: true, preventDefault() {} });
  h.api.spatialStyleSet('color', '#ff5500');
  h.api.spatialStyleSet('fontSize', 18);
  h.api.spatialStyleSet('width', 360);
  h.spatial.pins.push({ id: 'pin-1', elementId: 'note-1', nx: 0.5, ny: 0.25, label: 'tighter' });
  h.spatial.annotating = true;
  const bar = h.api.spatialBuildStyleBar({ x: 10, y: 20, width: 360, height: 120 });
  const fontInput = bar.children.flatMap((child: FakeNode) => child.children).find((sub: FakeNode) => sub.dataset.spatialStyleField === 'fontSize')!;
  const event = { key: 'Enter', target: fontInput, cancelable: true, preventDefault() {} };
  h.api.onSpatialWindowKeyDown(event);
  assert.equal(h.sent.length, 1, 'single Enter emits exactly one spatial_patch');
  const sent = h.sent[0]!;
  assert.equal(sent.action, 'spatial_patch');
  assert.equal(sent.cardId, 'note-1');
  const payload = plain(sent.payload) as any;
  assert.equal(payload.elementId, 'note-1');
  assert.deepEqual(payload.styleDiff, [
    { field: 'color', original: '#161c26', target: '#ff5500' },
    { field: 'fontSize', original: 14, target: 18 },
    { field: 'width', original: 300, target: 360 },
  ]);
  assert.equal(payload.annotations.length, 1);
  assert.equal(payload.annotations[0].id, 'pin-1');
  assert.equal(payload.annotations[0].px, 190);
  assert.equal(payload.targetBounds.width, 360);
  assert.equal(payload.transformDelta.dw, 60);
  assert.deepEqual(payload.transformDelta, { dx: 0, dy: 0, dw: 60, dh: 0, scaleX: 1.2, scaleY: 1 });
  assert.equal(h.spatial.style.open, false);
  assert.equal(h.spatial.pins.length, 0);
  assert.equal(h.node.dataset.spatialStyleFontSize, '1', 'committed preview stays visible after Enter');
  assert.equal(h.node.style.getPropertyValue('--l1-style-font-size'), '18px');

  h.api.onSpatialWindowKeyDown(event);
  assert.equal(h.sent.length, 1, 'a second Enter is a no-op after the patch is committed');

  // Apply button is the same single-commit path.
  const h2 = createEditorHarness();
  h2.api.onSpatialWindowKeyDown({ key: 'F12', target: null, cancelable: true, preventDefault() {} });
  h2.api.spatialStyleSet('fontSize', 17);
  const bar2 = h2.api.spatialBuildStyleBar({ x: 10, y: 20, width: 300, height: 120 });
  const apply = bar2.children.find((child: FakeNode) => child.dataset.hitAction === 'spatial_style_commit')!;
  apply.dispatch('click', { preventDefault() {}, stopPropagation() {} });
  assert.equal(h2.sent.length, 1);
  assert.deepEqual(plain(h2.sent[0]!.payload.styleDiff), [{ field: 'fontSize', original: 14, target: 17 }]);
});

test('Esc cancels and restores the exact captured prior attrs/vars, without clearing the selection', () => {
  const h = createEditorHarness();
  // Simulate a prior committed preview: red text had its marker/var before this editing session.
  h.node.dataset.spatialStyleColor = '1';
  h.node.style.setProperty('--l1-style-color-rgb', '255, 0, 0');
  h.node._computed.color = 'rgb(255, 0, 0)';
  h.api.onSpatialWindowKeyDown({ key: 'F12', target: null, cancelable: true, preventDefault() {} });
  assert.equal(h.spatial.style.original.color, '#ff0000');
  h.api.spatialStyleSet('color', '#00ff00');
  h.api.spatialStyleSet('fontSize', 21);
  assert.equal(h.node.style.getPropertyValue('--l1-style-color-rgb'), '0, 255, 0');
  assert.equal(h.node.dataset.spatialStyleFontSize, '1');
  const beforeHits = h.queue();
  const handled = h.api.spatialHandleKey('escape');
  assert.equal(handled, true);
  assert.equal(h.spatial.style.open, false);
  assert.equal(h.sent.length, 0, 'cancel never emits an Agent patch');
  assert.equal(h.node.dataset.spatialStyleColor, '1', 'prior committed marker is restored');
  assert.equal(h.node.style.getPropertyValue('--l1-style-color-rgb'), '255, 0, 0', 'prior committed value is restored');
  assert.equal(Object.prototype.hasOwnProperty.call(h.node.dataset, 'spatialStyleFontSize'), false);
  assert.equal(h.node.style.getPropertyValue('--l1-style-font-size'), '');
  assert.equal(h.spatial.selected.size, 1, 'Esc cancels only the style edit, not the selection');
  assert.equal(h.queue(), beforeHits + 1);
});

test('F12 style bar/protocol contract is frameless, APCA-aware, whitelist-only and has no focus call', () => {
  const cssStart = hostCss.indexOf('.l1-spatial-style {');
  const cssEnd = hostCss.indexOf('/* #237 gate 6:', cssStart);
  assert.ok(cssStart >= 0 && cssEnd > cssStart, 'host.css must expose F12 style chrome');
  const styleCss = hostCss.slice(cssStart, cssEnd).replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(styleCss.includes('background: transparent'));
  assert.ok(styleCss.includes('border: 0'));
  assert.ok(styleCss.includes('box-shadow: none'));
  assert.ok(styleCss.includes('backdrop-filter: none'));
  assert.ok(styleCss.includes('pointer-events: auto'));
  assert.ok(styleCss.includes('var(--l1-apca-ink-rgb, var(--l1-ink-rgb))'));
  assert.doesNotMatch(styleCss, /#[0-9a-fA-F]{3,6}\b/);
  for (const field of ['color', 'accent', 'font-size', 'padding', 'spacing', 'width', 'height', 'radius']) {
    assert.ok(hostCss.includes('[data-spatial-style-' + field + ']'), 'missing preview selector: ' + field);
  }
  assert.ok(hostCss.includes('forced-colors: active'));
  assert.ok(hostCss.includes('.l1-spatial-style button') || hostCss.includes('.l1-spatial-style input'));
  assert.ok(!styleBlock.includes('component.type ==='));
  assert.doesNotMatch(hostJs, /\.focus\s*\(/);
  assert.ok(functionSource('spatialStyleSet').includes('queueHitReport()'));
  assert.ok(functionSource('spatialBuildStyleBar').includes("dataset.hitAction = 'spatial_style_field'"));
  assert.ok(functionSource('spatialBuildStyleBar').includes("dataset.hitAction = 'spatial_style_commit'"));
  assert.ok(functionSource('compileSpatialAnnotations').includes('spatialCompileAnnotationPatch(elementId, originalBounds, targetBounds, annotations, styleDiff)'));
  assert.ok(functionSource('onSpatialWindowKeyDown').includes("key === 'f12'"));
  assert.ok(functionSource('spatialHandleKey').includes('spatialCancelStyle()'));
  assert.ok(protocol.includes('### 4.4 F12 / PPT-style in-place style micro-adjust'));
  assert.ok(protocol.includes('styleDiff'));
  assert.ok(protocol.includes('spatial_style'));
  assert.ok(protocol.includes('Esc'));
  assert.ok(protocol.includes('queueHitReport()'));
  assert.ok(hostJs.includes("case 'spatial_style':"));
  assert.ok(hostJs.includes('style: {\n        open: (elementId) => spatialOpenStyle(elementId)'));
  assert.ok(hostJs.includes("case 'spatial_style'"));
  assert.ok(hostJs.includes('spatial.style.elementId === [...spatial.selected][0]'));
  assert.ok(hostJs.includes('spatialStyleCloseCommitted'));
});
