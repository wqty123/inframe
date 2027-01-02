import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as vm from 'node:vm';
import { normalizeVisualCitationPayload } from '../src/visual-citation-bridge.js';

interface StyleStub {
  values: Map<string, string>;
  setProperty(name: string, value: string): void;
  removeProperty(name: string): string;
}

interface ApcaState {
  inkRgb: number[] | null;
  contrastLc: number | null;
  scrimRgb: number[] | null;
  scrimAlpha: number;
  blendMode: 'multiply' | 'screen' | 'normal' | null;
}

interface ApcaApi {
  hostApcaPatchPresent(patch: unknown): boolean;
  resolveHostApcaThemePatch(patch: unknown): ApcaState;
  hostApcaCssVariables(apca: ApcaState | null): Record<string, string>;
  applyHostApcaThemeVars(style: StyleStub | null, apca: ApcaState | null): void;
}

interface CitationApi {
  visualCitationMeta(payload: unknown): Record<string, unknown> | null;
  visualCitationAnchor(payload: unknown): { documentId: string; page: number; bbox: { x: number; y: number; width: number; height: number } } | null;
}

const HOST_DIR = new URL('../../../native/win-layer1/assets/l1-host/', import.meta.url);
const hostJs = readFileSync(new URL('host.js', HOST_DIR), 'utf8');
const hostCss = readFileSync(new URL('host.css', HOST_DIR), 'utf8');
const PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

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

function atRuleBlockAt(index: number): string {
  assert.ok(index >= 0, 'missing CSS at-rule');
  const open = hostCss.indexOf('{', index);
  let depth = 0;
  for (let cursor = open; cursor < hostCss.length; cursor += 1) {
    if (hostCss[cursor] === '{') depth += 1;
    else if (hostCss[cursor] === '}') {
      depth -= 1;
      if (depth === 0) return hostCss.slice(open + 1, cursor);
    }
  }
  throw new Error('unterminated CSS at-rule');
}

function lastAtRuleBlock(header: string, marker?: string): string {
  let index = hostCss.lastIndexOf(header);
  while (index >= 0) {
    const block = atRuleBlockAt(index);
    if (!marker || block.includes(marker)) return block;
    index = hostCss.lastIndexOf(header, index - 1);
  }
  throw new Error('missing CSS at-rule: ' + header + (marker ? ' containing ' + marker : ''));
}

function makeStyleStub(): StyleStub {
  const values = new Map<string, string>();
  return {
    values,
    setProperty(name: string, value: string): void {
      values.set(name, String(value));
    },
    removeProperty(name: string): string {
      const previous = values.get(name) ?? '';
      values.delete(name);
      return previous;
    },
  };
}

function makeInitialTheme(): Record<string, unknown> {
  return {
    hostBgRgb: [18, 22, 30],
    polarity: 'dark',
    accentRgb: [112, 196, 255],
    fontScale: 1,
    lang: 'en',
    apca: { inkRgb: null, scrimRgb: null, scrimAlpha: 0, contrastLc: null, blendMode: null },
  };
}

function isPlainObject(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const contrastStart = hostJs.indexOf('// <l1-contrast-pure>');
const contrastEnd = hostJs.indexOf('// </l1-contrast-pure>', contrastStart);
assert.ok(contrastStart >= 0 && contrastEnd > contrastStart, 'host.js must expose the l1-contrast-pure block');
const contrastPure = hostJs.slice(contrastStart, contrastEnd);

function createApcaApi(): ApcaApi {
  const context = vm.createContext({});
  return vm.runInContext(
    contrastPure + '\n;({ hostApcaPatchPresent, resolveHostApcaThemePatch, hostApcaCssVariables, applyHostApcaThemeVars })',
    context,
  ) as ApcaApi;
}

const citationsStart = hostJs.indexOf('// <l1-visual-citation-pure>');
const citationsEnd = hostJs.indexOf('// </l1-visual-citation-pure>', citationsStart);
assert.ok(citationsStart >= 0 && citationsEnd > citationsStart, 'host.js must expose the l1-visual-citation-pure block');
const citationsPure = hostJs.slice(citationsStart, citationsEnd);
const citationContext = vm.createContext({ URL });
const citationApi = vm.runInContext(
  citationsPure + '\n;({ visualCitationMeta, visualCitationAnchor })',
  citationContext,
) as CitationApi;

function citationPayload(extra: Record<string, unknown> = {}): any {
  return {
    ...normalizeVisualCitationPayload({
      image: { dataUrl: PNG_DATA_URL, alt: 'Growth chart' },
      title: 'Quarterly growth',
      caption: 'Revenue rose 12%',
      source: { label: 'Example Report', url: 'https://example.com/report', domain: 'example.com' },
    }),
    ...extra,
  };
}

function anchoredPayload(): any {
  return citationPayload({
    documentId: 'doc-17',
    page: 3,
    bbox: { x: 12, y: 24, width: 300, height: 180 },
  });
}

class FakeNode {
  tagName: string;
  className = '';
  textContent = '';
  dataset: Record<string, string | undefined> = {};
  attributes: Record<string, string> = {};
  childNodes: FakeNode[] = [];
  listeners = new Map<string, Array<(event?: Record<string, unknown>) => void>>();
  type = '';
  src = '';
  alt = '';
  decoding = '';
  href = '';
  target = '';
  rel = '';
  referrerPolicy = '';
  classList = {
    add: (token: string): void => {
      const current = this.className.split(/\s+/).filter((part) => part.length > 0);
      if (!current.includes(token)) current.push(token);
      this.className = current.join(' ');
    },
  };

  constructor(tagName: string) {
    this.tagName = tagName;
  }

  appendChild(child: FakeNode): FakeNode {
    this.childNodes.push(child);
    return child;
  }

  setAttribute(name: string, value: unknown): void {
    this.attributes[name] = String(value);
  }

  addEventListener(type: string, listener: (event?: Record<string, unknown>) => void): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  emit(type: string, event: Record<string, unknown> = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function findNode(root: FakeNode, predicate: (node: FakeNode) => boolean): FakeNode | null {
  if (predicate(root)) return root;
  for (const child of root.childNodes) {
    const found = findNode(child, predicate);
    if (found) return found;
  }
  return null;
}

function makeCitationRenderHarness(): {
  render: (component: Record<string, unknown>, meta: unknown) => FakeNode;
  messages: Record<string, unknown>[];
} {
  const messages: Record<string, unknown>[] = [];
  const context = vm.createContext({
    el: (tag: string, className = '', text?: string): FakeNode => {
      const node = new FakeNode(tag);
      node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    },
    document: { createElement: (tag: string): FakeNode => new FakeNode(tag) },
    componentPolarity: (): string => 'light',
    queueHitReport: (): void => {},
    tsMs: (): number => 424242,
    post: (message: Record<string, unknown>): number => messages.push({ protocolVersion: 1, ...message }),
  });
  vm.runInContext(
    functionSource('sendUiEvent') + '\n' + functionSource('sendCitationFocusEvent') + '\n' + functionSource('renderVisualCitationFigure'),
    context,
  );
  const render = vm.runInContext('renderVisualCitationFigure', context) as (component: Record<string, unknown>, meta: unknown) => FakeNode;
  return { render, messages };
}

function makeApplyThemeHarness(): {
  applyTheme: (theme?: Record<string, unknown>, options?: { rerender?: boolean }) => void;
  state: { theme: Record<string, any> };
  rootEl: { style: StyleStub; dataset: Record<string, string>; lang: string };
  style: StyleStub;
} {
  const style = makeStyleStub();
  const rootEl = { style, dataset: {} as Record<string, string>, lang: '' };
  const state: { theme: Record<string, any> } = { theme: makeInitialTheme() };
  const context = vm.createContext({
    state,
    document: { documentElement: rootEl },
    isPlainObject,
    clamp: (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value)),
    hostLanguageTag: (): undefined => undefined,
    renderAll: (): void => {},
  });
  vm.runInContext(contrastPure, context);
  vm.runInContext(functionSource('applyTheme'), context);
  const applyTheme = vm.runInContext('applyTheme', context) as (theme?: Record<string, unknown>, options?: { rerender?: boolean }) => void;
  return { applyTheme, state, rootEl, style };
}

function makeComponentElement(): {
  style: StyleStub;
  dataset: Record<string, string>;
  lang: string;
  classList: { toggle: (name: string, force?: boolean) => boolean };
  removeAttribute: (name: string) => void;
} {
  return {
    style: makeStyleStub(),
    dataset: {},
    lang: '',
    classList: { toggle: (): boolean => false },
    removeAttribute: (): void => {},
  };
}

test('host APCA parser consumes #251 fields, compact hostScrim and derives the optical blend mode', () => {
  const api = createApcaApi();
  assert.equal(api.hostApcaPatchPresent({}), false);
  assert.equal(api.hostApcaPatchPresent({ hostInkRgb: [0, 0, 0] }), true);
  assert.equal(api.hostApcaPatchPresent({ hostScrim: { rgb: [0, 0, 0], alpha: .2 } }), true);

  const full = api.resolveHostApcaThemePatch({
    hostBgRgb: [255, 255, 255],
    hostPolarity: 'light',
    hostInkRgb: [0, 0, 0],
    hostScrimRgb: [0, 0, 0],
    hostScrimAlpha: 0.25,
    hostContrastLc: 80,
  });
  assert.deepEqual(plain(full), {
    inkRgb: [0, 0, 0],
    contrastLc: 80,
    scrimRgb: [0, 0, 0],
    scrimAlpha: 0.25,
    blendMode: 'multiply',
  });

  assert.equal(api.resolveHostApcaThemePatch({
    hostPolarity: 'dark',
    hostInkRgb: [255, 255, 255],
  }).blendMode, 'screen');
  assert.equal(api.resolveHostApcaThemePatch({
    hostInkRgb: [0, 0, 0],
    hostContrastLc: -70,
  }).blendMode, 'screen');
  assert.equal(api.resolveHostApcaThemePatch({
    hostInkRgb: [0, 0, 0],
    hostContrastLc: 70,
    hostOpticalBlendMode: 'screen',
  }).blendMode, 'screen');
  assert.equal(api.resolveHostApcaThemePatch({
    hostInkRgb: [0, 0, 0],
    hostContrastLc: 70,
    hostOpticalBlendMode: 'bogus',
  }).blendMode, 'multiply');

  const compact = api.resolveHostApcaThemePatch({
    hostInkRgb: [0, 0, 0],
    hostBgRgb: [255, 255, 255],
    hostScrim: [0, 0, 0, 0.2],
  });
  assert.deepEqual(plain(compact.scrimRgb), [0, 0, 0]);
  assert.equal(compact.scrimAlpha, 0.2);
  const compactObject = api.resolveHostApcaThemePatch({
    hostInkRgb: [255, 255, 255],
    hostScrim: { rgb: [255, 255, 255], alpha: 0.1 },
  });
  assert.deepEqual(plain(compactObject.scrimRgb), [255, 255, 255]);
  assert.equal(compactObject.scrimAlpha, 0.1);

  const capped = api.resolveHostApcaThemePatch({ hostInkRgb: [0, 0, 0], hostScrimRgb: [0, 0, 0], hostScrimAlpha: 4 });
  assert.equal(capped.scrimAlpha, 0.55, 'APCA scrim alpha must never become opaque');
  const invalid = api.resolveHostApcaThemePatch({
    hostInkRgb: [256, 0, 0],
    hostScrimRgb: [NaN, 0, 0],
    hostScrimAlpha: NaN,
    hostContrastLc: Infinity,
    hostOpticalBlendMode: 'multiply',
  });
  assert.deepEqual(plain(invalid), {
    inkRgb: null,
    contrastLc: null,
    scrimRgb: null,
    scrimAlpha: 0,
    // A valid explicit optical mode is independent of the malformed RGB fragments.
    blendMode: 'multiply',
  });
  assert.equal(api.resolveHostApcaThemePatch({ hostInkRgb: [0, 0, 0], hostScrimRgb: [0, 0, 0], hostScrimAlpha: 0 }).scrimRgb, null);
});

test('host APCA token map writes the CSS variables and removes stale values', () => {
  const api = createApcaApi();
  const state: ApcaState = {
    inkRgb: [0, 0, 0],
    contrastLc: 80,
    scrimRgb: [0, 0, 0],
    scrimAlpha: 0.25,
    blendMode: 'multiply',
  };
  assert.deepEqual(plain(api.hostApcaCssVariables(state)), {
    '--l1-apca-ink-rgb': '0, 0, 0',
    '--l1-apca-scrim': 'rgba(0, 0, 0, 0.25)',
    '--l1-apca-scrim-rgb': '0, 0, 0',
    '--l1-apca-scrim-alpha': '0.25',
    '--l1-optical-blend-mode': 'multiply',
    '--l1-apca-contrast-lc': '80',
  });
  const style = makeStyleStub();
  style.setProperty('--l1-apca-ink-rgb', 'old');
  style.setProperty('--l1-optical-blend-mode', 'screen');
  style.setProperty('--l1-apca-scrim', 'rgba(0, 0, 0, .1)');
  api.applyHostApcaThemeVars(style, {
    inkRgb: [255, 255, 255],
    contrastLc: -70,
    scrimRgb: null,
    scrimAlpha: 0,
    blendMode: 'screen',
  });
  assert.equal(style.values.get('--l1-apca-ink-rgb'), '255, 255, 255');
  assert.equal(style.values.get('--l1-optical-blend-mode'), 'screen');
  assert.equal(style.values.get('--l1-apca-contrast-lc'), '-70');
  assert.equal(style.values.has('--l1-apca-scrim'), false, 'no scrim must remove a stale scrim variable');
  assert.equal(style.values.has('--l1-apca-scrim-alpha'), false);
  api.applyHostApcaThemeVars(style, {
    inkRgb: null,
    contrastLc: null,
    scrimRgb: null,
    scrimAlpha: 0,
    blendMode: null,
  });
  assert.equal(style.values.size, 0, 'an empty APCA snapshot clears every token');
  assert.deepEqual(plain(api.hostApcaCssVariables(null)), {});
});

test('applyTheme maps APCA fields to root CSS variables and clears stale tokens on a new background', () => {
  const h = makeApplyThemeHarness();
  h.applyTheme({}, { rerender: false });
  h.applyTheme({
    hostBgRgb: [255, 255, 255],
    hostPolarity: 'light',
    hostInkRgb: [0, 0, 0],
    hostScrimRgb: [0, 0, 0],
    hostScrimAlpha: 0.25,
    hostContrastLc: 80,
  }, { rerender: false });
  assert.equal(h.rootEl.dataset.polarity, 'light');
  assert.equal(h.style.values.get('--l1-apca-ink-rgb'), '0, 0, 0');
  assert.equal(h.style.values.get('--l1-apca-scrim'), 'rgba(0, 0, 0, 0.25)');
  assert.equal(h.style.values.get('--l1-optical-blend-mode'), 'multiply');
  assert.equal(h.style.values.get('--l1-apca-contrast-lc'), '80');
  assert.deepEqual(plain(h.state.theme.apca), {
    inkRgb: [0, 0, 0],
    scrimRgb: [0, 0, 0],
    scrimAlpha: 0.25,
    contrastLc: 80,
    blendMode: 'multiply',
  });

  h.applyTheme({ hostBgRgb: [18, 22, 30], hostPolarity: 'dark' }, { rerender: false });
  assert.equal(h.style.values.has('--l1-apca-ink-rgb'), false);
  assert.equal(h.style.values.has('--l1-apca-scrim'), false);
  assert.equal(h.style.values.has('--l1-optical-blend-mode'), false);
  assert.deepEqual(plain(h.state.theme.apca), {
    inkRgb: null,
    scrimRgb: null,
    scrimAlpha: 0,
    contrastLc: null,
    blendMode: null,
  });

  h.applyTheme({
    tokens: { hostInkRgb: [255, 255, 255], hostOpticalBlendMode: 'screen', hostScrim: { rgb: [0, 0, 0], alpha: 0.3 }, hostContrastLc: -80 },
  }, { rerender: false });
  assert.equal(h.style.values.get('--l1-optical-blend-mode'), 'screen');
  assert.equal(h.style.values.get('--l1-apca-ink-rgb'), '255, 255, 255');
  assert.equal(h.style.values.get('--l1-apca-scrim'), 'rgba(0, 0, 0, 0.3)');
});

test('applyComponentTheme restores the per-component APCA snapshot and layout_sync persists it', () => {
  const state: { theme: Record<string, any> } = { theme: makeInitialTheme() };
  const context = vm.createContext({
    state,
    isPlainObject,
    clamp: (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value)),
    hostLanguageTag: (): undefined => undefined,
  });
  vm.runInContext(contrastPure, context);
  vm.runInContext(functionSource('applyComponentTheme'), context);
  const applyComponentTheme = vm.runInContext('applyComponentTheme', context) as (element: unknown, component: unknown) => void;
  const element = makeComponentElement();
  applyComponentTheme(element, {
    id: 'citation-card-1',
    host: {
      hostBgRgb: '255, 255, 255',
      hostPolarity: 'light',
      hostInkRgb: [0, 0, 0],
      hostScrimRgb: [0, 0, 0],
      hostScrimAlpha: 0.25,
      hostContrastLc: 80,
      hostOpticalBlendMode: 'multiply',
    },
  });
  assert.equal(element.style.values.get('--host-bg-rgb'), '255, 255, 255');
  assert.equal(element.style.values.get('--l1-apca-ink-rgb'), '0, 0, 0');
  assert.equal(element.style.values.get('--l1-apca-scrim'), 'rgba(0, 0, 0, 0.25)');
  assert.equal(element.style.values.get('--l1-optical-blend-mode'), 'multiply');

  const textStyled = makeComponentElement();
  applyComponentTheme(textStyled, {
    style: { textRgb: [240, 240, 240] },
    host: { hostInkRgb: [0, 0, 0], hostBgRgb: [255, 255, 255] },
  });
  assert.equal(textStyled.style.values.get('--l1-ink-rgb'), '240, 240, 240');
  assert.equal(textStyled.style.values.get('--l1-apca-ink-rgb'), '0, 0, 0');

  const layout = functionSource('handleLayoutSync');
  for (const token of [
    'hostApcaPatchPresent(patch)',
    'const apca = resolveHostApcaThemePatch(patch)',
    'applyHostApcaThemeVars(node.style, apca)',
    'host.hostInkRgb = apca.inkRgb.slice()',
    'host.hostScrimRgb = apca.scrimRgb.slice()',
    'host.hostScrimAlpha = apca.scrimAlpha',
    'host.hostContrastLc = apca.contrastLc',
    'host.hostOpticalBlendMode = apca.blendMode',
    'delete host.hostScrim',
  ]) {
    assert.ok(layout.includes(token), 'layout_sync must persist APCA snapshot: ' + token);
  }
  assert.ok(functionSource('applyComponentTheme').includes('applyHostApcaThemeVars(element.style, resolveHostApcaThemePatch(host))'));
  assert.ok(hostJs.includes('applyHostApcaThemeVars(rootEl.style, state.theme.apca)'));
});

test('visualCitationAnchor validates documentId/page/bbox and leaves the legacy meta shape untouched without a target', () => {
  const plainMeta = citationApi.visualCitationMeta(citationPayload());
  assert.ok(plainMeta);
  assert.equal('anchor' in plainMeta, false);

  const exact = citationApi.visualCitationMeta(anchoredPayload());
  assert.ok(exact);
  assert.deepEqual(plain(exact.anchor), {
    documentId: 'doc-17',
    page: 3,
    bbox: { x: 12, y: 24, width: 300, height: 180 },
  });

  const nested = citationApi.visualCitationMeta(citationPayload({
    documentId: 'ignored-top-level',
    page: 9,
    anchor: { documentId: 'doc-2', page: 4, bbox: [10, 20, 30, 40] },
  }));
  assert.ok(nested);
  assert.deepEqual(plain(nested.anchor), {
    documentId: 'doc-2',
    page: 4,
    bbox: { x: 10, y: 20, width: 30, height: 40 },
  });

  const citedAnchor = citationApi.visualCitationMeta(citationPayload({
    citationAnchor: { documentId: 'doc-3', page: 1, bbox: { left: 5, top: 6, width: 7, height: 8 } },
  }));
  assert.ok(citedAnchor);
  assert.deepEqual(plain(citedAnchor.anchor), {
    documentId: 'doc-3',
    page: 1,
    bbox: { x: 5, y: 6, width: 7, height: 8 },
  });

  const invalidCases: unknown[] = [
    citationPayload({ documentId: '', page: 1, bbox: { x: 0, y: 0, width: 10, height: 10 } }),
    citationPayload({ documentId: 'doc', page: 0, bbox: { x: 0, y: 0, width: 10, height: 10 } }),
    citationPayload({ documentId: 'doc', page: 1.5, bbox: { x: 0, y: 0, width: 10, height: 10 } }),
    citationPayload({ documentId: 'doc', page: 1, bbox: { x: 0, y: 0, width: 0, height: 10 } }),
    citationPayload({ documentId: 'doc', page: 1, bbox: { x: 0, y: 0, width: 10, height: NaN } }),
    citationPayload({ documentId: 'doc\u0000', page: 1, bbox: { x: 0, y: 0, width: 10, height: 10 } }),
    citationPayload({ documentId: 'doc', page: 1 }),
  ];
  for (const payload of invalidCases) assert.equal(citationApi.visualCitationAnchor(payload), null, 'invalid target must fail closed');

  const fallback = citationApi.visualCitationMeta(citationPayload({
    documentId: 'top-level-doc',
    page: 2,
    bbox: { x: 1, y: 2, width: 3, height: 4 },
    anchor: { documentId: '', page: 0, bbox: null },
  }));
  assert.ok(fallback);
  assert.equal((fallback.anchor as any).documentId, 'top-level-doc');
});

test('citation anchor renders only with a target and emits structured citation_focus through sendUiEvent/post', () => {
  const baseMeta = citationApi.visualCitationMeta(citationPayload());
  assert.ok(baseMeta);
  const anchoredMeta = citationApi.visualCitationMeta(anchoredPayload());
  assert.ok(anchoredMeta);

  const harness = makeCitationRenderHarness();
  const noAnchor = harness.render({ id: 'citation-card-1' }, baseMeta);
  assert.equal(findNode(noAnchor, (node) => node.className.includes('l1-citation-anchor')), null);
  assert.equal(harness.messages.length, 0);

  const wrap = harness.render({ id: 'citation-card-1' }, anchoredMeta);
  const anchor = findNode(wrap, (node) => node.tagName === 'button' && node.className.includes('l1-citation-anchor'));
  assert.ok(anchor, 'anchored citation must expose one inline marker');
  assert.equal(anchor.textContent, '↗');
  assert.equal(anchor.type, 'button');
  assert.equal(anchor.dataset.citationAnchor, '1');
  assert.ok(anchor.attributes['aria-label']?.includes('第 3 页'));
  const caption = wrap.childNodes[1]!;
  assert.equal(caption.childNodes[caption.childNodes.length - 1], anchor);

  let clickStops = 0;
  let clickPrevents = 0;
  anchor.emit('click', {
    stopPropagation(): void { clickStops += 1; },
    preventDefault(): void { clickPrevents += 1; },
  });
  assert.equal(clickStops, 1);
  assert.equal(clickPrevents, 1);
  anchor.emit('pointerenter', {});
  assert.equal(harness.messages.length, 2, 'click and hover each emit citation_focus');
  let pointerStops = 0;
  anchor.emit('pointerdown', { stopPropagation(): void { pointerStops += 1; } });
  assert.equal(pointerStops, 1);
  assert.equal(harness.messages.length, 2, 'pointerdown only stops the drag claim; it does not emit');

  const message = plain(harness.messages[0]!) as any;
  assert.equal(message.kind, 'interaction');
  assert.equal(message.protocolVersion, 1);
  assert.equal(message.cardId, 'citation-card-1');
  assert.equal(message.action, 'citation_focus');
  assert.equal(message.event, 'citation_focus');
  assert.equal(message.documentId, 'doc-17');
  assert.equal(message.page, 3);
  assert.deepEqual(message.bbox, { x: 12, y: 24, width: 300, height: 180 });
  assert.deepEqual(message.data, {
    event: 'citation_focus',
    documentId: 'doc-17',
    page: 3,
    bbox: { x: 12, y: 24, width: 300, height: 180 },
  });
  assert.equal(message.tsMs, 424242);
  assert.deepEqual(plain(harness.messages[1]!), message, 'hover emits the same structured payload');

  const renderSource = functionSource('renderVisualCitationFigure');
  assert.ok(renderSource.includes('l1-citation-anchor'));
  assert.doesNotMatch(renderSource, /\.focus\s*\(/);
  assert.doesNotMatch(renderSource, /window\.open|showModal|alert\s*\(/);
  assert.equal(hostJs.match(/sendUiEvent\([^\n]*'citation_focus'/g)?.length, 1);
});

test('APCA CSS consumes the new tokens for text/chart/table ink and adds a frameless anchor style', () => {
  assert.ok(hostCss.includes('--l1-apca-scrim: transparent;'));
  assert.ok(hostCss.includes('--l1-optical-blend-mode: normal;'));
  assert.ok(hostCss.includes('--l1-apca-contrast-lc: 0;'));

  const apcaStart = hostCss.indexOf('/* #237/#251/#255: APCA adaptive ink.');
  assert.ok(apcaStart > 0);
  const apca = hostCss.slice(apcaStart);
  assert.ok(apca.includes('color: rgb(var(--l1-apca-ink-rgb, var(--l1-ink-rgb)));'));
  assert.ok(apca.includes('mix-blend-mode: var(--l1-optical-blend-mode, normal);'));
  assert.ok(apca.includes('text-shadow: 0 0 14px rgba(var(--host-bg-rgb), .30), 0 0 12px var(--l1-apca-scrim);'));
  assert.ok(apca.includes('color: rgba(var(--l1-apca-ink-rgb, var(--l1-ink-rgb)), .84);'));
  assert.ok(apca.includes('fill: rgba(var(--l1-apca-ink-rgb, var(--l1-ink-rgb)), .52);'));
  assert.ok(apca.includes('border-top-color: rgba(var(--l1-apca-ink-rgb, var(--l1-ink-rgb)), .075);'));
  assert.ok(apca.includes('.l1-table td {'));

  const anchorCss = cssBlock('.l1-citation-anchor');
  assert.ok(anchorCss.includes('background: transparent;'));
  assert.ok(anchorCss.includes('border: 0;'));
  assert.ok(anchorCss.includes('box-shadow: none;'));
  assert.ok(anchorCss.includes('color: rgba(var(--l1-apca-ink-rgb, var(--l1-ink-rgb)), .78);'));
  assert.ok(anchorCss.includes('text-decoration-color: rgba(var(--l1-apca-ink-rgb, var(--l1-ink-rgb)), .36);'));
  assert.ok(anchorCss.includes('transition: opacity .14s ease, color .14s ease;'));
});

test('forced-colors and reduced-motion guards take precedence over the APCA tokens and anchor transition', () => {
  const forced = lastAtRuleBlock('@media (forced-colors: active)', '.l1-citation-anchor');
  for (const token of [
    '--l1-apca-ink-rgb: initial !important;',
    '--l1-apca-scrim: transparent !important;',
    '--l1-optical-blend-mode: normal !important;',
    'text-shadow: none !important;',
    'mix-blend-mode: normal !important;',
    '.l1-citation-anchor',
    'color: ButtonText !important;',
    'fill: CanvasText !important;',
    'border-top-color: GrayText !important;',
  ]) {
    assert.ok(forced.includes(token), 'missing forced-colors APCA reset: ' + token);
  }
  assert.ok(hostCss.includes('@media (prefers-reduced-motion: reduce) {\n  .l1-citation-anchor { transition: none !important; }\n}'));
  assert.ok(hostCss.includes('#l1-root.l1-reduced-motion .l1-citation-anchor { transition: none !important; }'));
  assert.doesNotMatch(hostCss.slice(hostCss.indexOf('/* #237/#251/#255: APCA adaptive ink.')), /animation\s*:/i);

  assert.doesNotThrow(() => new vm.Script(hostJs, { filename: 'host.js' }));
  assert.doesNotMatch(hostJs, /\.focus\s*\(/);
  assert.doesNotMatch(hostJs, /citation_focus[\s\S]{0,200}(?:window\.open|showModal|alert\s*\()/);
});


test('applyTheme writes the pure Spatial Ink contrast token from sampled background luminance', () => {
  const h = makeApplyThemeHarness();
  h.applyTheme({ hostBgRgb: [11, 18, 32], hostPolarity: 'dark' }, { rerender: false });
  assert.equal(h.style.values.get('--l1-spatial-ink-rgb'), '255, 255, 255');

  h.applyTheme({ hostBgRgb: [246, 249, 253], hostPolarity: 'light' }, { rerender: false });
  assert.equal(h.style.values.get('--l1-spatial-ink-rgb'), '10, 10, 10');

  h.applyTheme({ hostBgRgb: [119, 119, 119] }, { rerender: false });
  assert.equal(h.style.values.get('--l1-spatial-ink-rgb'), '255, 255, 255');
  h.applyTheme({ hostBgRgb: [120, 120, 120] }, { rerender: false });
  assert.equal(h.style.values.get('--l1-spatial-ink-rgb'), '10, 10, 10');

  // Luminance chooses the pure ink polarity even if explicit panel polarity disagrees.
  h.applyTheme({ hostBgRgb: [0, 0, 0], hostPolarity: 'light' }, { rerender: false });
  assert.equal(h.style.values.get('--l1-spatial-ink-rgb'), '255, 255, 255');
});
