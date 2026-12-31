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

const contrastStart = hostJs.indexOf('// <l1-contrast-pure>');
const contrastEnd = hostJs.indexOf('// </l1-contrast-pure>', contrastStart);
assert.ok(contrastStart >= 0 && contrastEnd > contrastStart, 'missing l1-contrast-pure block');
const contrastPure = hostJs.slice(contrastStart, contrastEnd);

interface ApcaApi {
  parseApcaRgb(value: unknown): number[] | null;
  parseApcaAlpha(value: unknown): number | null;
  parseApcaContrastLc(value: unknown): number | null;
  resolveHostApcaThemePatch(patch: unknown): Record<string, any>;
  hostApcaCssVariables(apca: unknown): Record<string, string>;
  applyHostApcaThemeVars(style: unknown, apca: unknown): void;
  hostApcaStateHasValues(apca: unknown): boolean;
  effectiveHostOpticalBlendMode(source: unknown, fallbackMode: string | null): string | null;
}

function createApcaApi(): ApcaApi {
  const context = vm.createContext({});
  return vm.runInContext(
    contrastPure + '\n;({ parseApcaRgb, parseApcaAlpha, parseApcaContrastLc, resolveHostApcaThemePatch, hostApcaCssVariables, applyHostApcaThemeVars, hostApcaStateHasValues, effectiveHostOpticalBlendMode })',
    context,
  ) as ApcaApi;
}

function makeStyleStub(): { values: Map<string, string>; setProperty(name: string, value: string): void; removeProperty(name: string): string } {
  const values = new Map<string, string>();
  return {
    values,
    setProperty(name: string, value: string): void { values.set(name, String(value)); },
    removeProperty(name: string): string {
      const previous = values.get(name) ?? '';
      values.delete(name);
      return previous;
    },
  };
}

// ---------------------------------------------------------------------------
// Malformed APCA colors / alpha / contrast tokens: fail open, never emit
// NaN/Infinity/out-of-range/invalid CSS custom properties.
// ---------------------------------------------------------------------------

test('APCA color/alpha/contrast validators reject malformed values and keep valid boundaries', () => {
  const api = createApcaApi();
  assert.equal(api.parseApcaContrastLc(80), 80);
  assert.equal(api.parseApcaContrastLc(-108), -108);
  assert.equal(api.parseApcaContrastLc(106), 106);
  for (const bad of [107, -109, 1e9, Infinity, -Infinity, NaN, '80', null, undefined]) {
    assert.equal(api.parseApcaContrastLc(bad), null, 'contrast Lc must fail open for ' + String(bad));
  }
  for (const bad of [[NaN, 0, 0], [256, 0, 0], [-1, 0, 0], [0, 0], [0, 0, 'x'], [0, 0, Infinity], '0,0', '0,0,0,0', { r: 0, g: 0, b: NaN }]) {
    assert.equal(api.parseApcaRgb(bad), null, 'malformed RGB must fail open');
  }
  assert.deepEqual(plain(api.parseApcaRgb('10, 20, 30')), [10, 20, 30]);
  for (const bad of [NaN, Infinity, -0.1, '0.2', null, undefined, 0.56]) {
    const result = api.parseApcaAlpha(bad);
    if (bad === 0.56) assert.equal(result, 0.55, 'alpha above the cap is clamped, never opaque');
    else assert.equal(result, null, 'malformed alpha must fail open for ' + String(bad));
  }

  const resolvedBad = api.resolveHostApcaThemePatch({
    hostInkRgb: [0, 0, 0],
    hostScrimRgb: [0, 0, 0],
    hostScrimAlpha: 0.2,
    hostContrastLc: 999,
  });
  assert.deepEqual(plain(resolvedBad), {
    inkRgb: [0, 0, 0], contrastLc: null, scrimRgb: [0, 0, 0], scrimAlpha: 0.2, blendMode: null,
  }, 'only the out-of-range contrast is dropped (and its derived blend fails open); valid ink/scrim stay bounded and safe');
  const resolvedBadAll = api.resolveHostApcaThemePatch({
    hostInkRgb: [NaN, 0, 0], hostScrim: [0, 0, 0, NaN], hostScrimAlpha: Infinity,
    hostContrastLc: -300, hostOpticalBlendMode: 'not-a-mode',
  });
  assert.deepEqual(plain(resolvedBadAll), {
    inkRgb: null, contrastLc: null, scrimRgb: null, scrimAlpha: 0, blendMode: null,
  });
  for (const badCompact of [
    { hostInkRgb: [0, 0, 0], hostScrim: [0, 0, 0, -1] },
    { hostInkRgb: [0, 0, 0], hostScrim: { rgb: [0, 0, 0], alpha: Infinity } },
    { hostInkRgb: [0, 0, 0], hostScrimRgb: [300, 0, 0], hostScrimAlpha: 0.2 },
    { hostInkRgb: [0, 0, 0], hostScrim: 'rgba(0, 0, 0, .3)' },
  ]) {
    const r = api.resolveHostApcaThemePatch(badCompact);
    assert.equal(r.scrimRgb, null, 'malformed scrim must not write a scrim');
    assert.equal(r.scrimAlpha, 0);
  }
  assert.equal(api.hostApcaStateHasValues({ inkRgb: [NaN, 0, 0], blendMode: 'overlay', contrastLc: Infinity }), false);
  assert.equal(api.hostApcaStateHasValues({ inkRgb: null, scrimRgb: null, scrimAlpha: 0, blendMode: null, contrastLc: null }), false);
  assert.equal(api.hostApcaStateHasValues({ blendMode: 'normal' }), true);
  assert.equal(api.hostApcaStateHasValues({ scrimRgb: [0, 0, 0], scrimAlpha: 0.2 }), true);
});

test('hostApcaCssVariables revalidates at the style-injection gate and never emits NaN or invalid CSS', () => {
  const api = createApcaApi();
  const malformed = {
    inkRgb: [NaN, 0, 0], scrimRgb: [300, 0, 0], scrimAlpha: NaN,
    contrastLc: Infinity, blendMode: 'overlay',
  };
  assert.deepEqual(plain(api.hostApcaCssVariables(malformed)), {});
  const mixed = api.hostApcaCssVariables({
    inkRgb: [0, 0, 0], scrimRgb: [0, 0, 0], scrimAlpha: 0.25,
    contrastLc: 80, blendMode: 'multiply',
  });
  assert.deepEqual(plain(mixed), {
    '--l1-apca-ink-rgb': '0, 0, 0',
    '--l1-apca-scrim': 'rgba(0, 0, 0, 0.25)',
    '--l1-apca-scrim-rgb': '0, 0, 0',
    '--l1-apca-scrim-alpha': '0.25',
    '--l1-optical-blend-mode': 'multiply',
    '--l1-apca-contrast-lc': '80',
  });
  const partial = api.hostApcaCssVariables({
    inkRgb: [0, 0, 0], scrimRgb: [0, 0, 0], scrimAlpha: NaN,
    contrastLc: 9999, blendMode: 'screen',
  });
  assert.deepEqual(plain(partial), {
    '--l1-apca-ink-rgb': '0, 0, 0',
    '--l1-optical-blend-mode': 'screen',
  });
  const text = JSON.stringify([api.hostApcaCssVariables(malformed), partial, mixed]);
  assert.doesNotMatch(text, /NaN|Infinity|undefined/);

  const style = makeStyleStub();
  for (const key of ['--l1-apca-ink-rgb', '--l1-apca-scrim', '--l1-apca-scrim-rgb', '--l1-apca-scrim-alpha', '--l1-optical-blend-mode', '--l1-apca-contrast-lc']) {
    style.setProperty(key, 'stale');
  }
  api.applyHostApcaThemeVars(style, malformed);
  assert.equal(style.values.size, 0, 'malformed snapshot removes all stale APCA vars');
  api.applyHostApcaThemeVars(style, {
    inkRgb: [0, 0, 0], scrimRgb: [0, 0, 0], scrimAlpha: NaN,
    contrastLc: 9999, blendMode: 'multiply',
  });
  assert.deepEqual([...style.values.keys()].sort(), ['--l1-apca-ink-rgb', '--l1-optical-blend-mode']);
  assert.equal(style.values.get('--l1-apca-ink-rgb'), '0, 0, 0');
  assert.equal(style.values.get('--l1-optical-blend-mode'), 'multiply');
});

test('malformed forcedColors/reducedMotion flags fail open to normal blend, valid flags still apply', () => {
  const api = createApcaApi();
  assert.equal(api.effectiveHostOpticalBlendMode({ hostOpticalBlendMode: 'screen', hostMotion: 'full' }, 'normal'), 'screen');
  assert.equal(api.effectiveHostOpticalBlendMode({ hostOpticalBlendMode: 'screen', hostForcedColors: true }, 'screen'), 'normal');
  assert.equal(api.effectiveHostOpticalBlendMode({ hostOpticalBlendMode: 'screen', hostMotion: 'none' }, 'screen'), 'normal');
  for (const source of [
    { hostOpticalBlendMode: 'screen', hostMotion: 'reduced' },
    { hostOpticalBlendMode: 'screen', hostMotion: 0 },
    { hostOpticalBlendMode: 'screen', hostForcedColors: 'true' },
    { hostOpticalBlendMode: 'screen', hostForcedColors: 1 },
  ]) {
    assert.equal(api.effectiveHostOpticalBlendMode(source, 'screen'), 'normal', 'malformed flag fails open: ' + JSON.stringify(source));
  }
  assert.equal(api.effectiveHostOpticalBlendMode({ hostOpticalBlendMode: 'multiply' }, 'screen'), 'multiply');
});

// ---------------------------------------------------------------------------
// prefers-contrast: more binding (class/data mirror, disposable listeners)
// ---------------------------------------------------------------------------

interface RootStub {
  classList: { toggle(name: string, force?: boolean): boolean; contains(name: string): boolean };
  dataset: Record<string, string>;
}

interface FakeMediaQuery {
  matches: boolean;
  setMatches(next: boolean): void;
  listenerCount(): number;
  addEventListener?: (type: string, listener: (event: { matches: boolean }) => void) => void;
  removeEventListener?: (type: string, listener: (event: { matches: boolean }) => void) => void;
  addListener?: (listener: (event: { matches: boolean }) => void) => void;
  removeListener?: (listener: (event: { matches: boolean }) => void) => void;
}

function makeRootStub(): RootStub {
  const classes = new Set<string>();
  return {
    classList: {
      toggle(name: string, force?: boolean): boolean {
        const next = force === undefined ? !classes.has(name) : Boolean(force);
        if (next) classes.add(name); else classes.delete(name);
        return next;
      },
      contains(name: string): boolean { return classes.has(name); },
    },
    dataset: {},
  };
}

function makeMediaQuery(initialMatches: boolean, mode: 'event' | 'legacy' = 'event'): FakeMediaQuery {
  const listeners = new Set<(event: { matches: boolean }) => void>();
  const query: FakeMediaQuery = {
    matches: initialMatches,
    setMatches(next: boolean): void {
      query.matches = next;
      for (const listener of [...listeners]) listener({ matches: next });
    },
    listenerCount(): number { return listeners.size; },
  };
  if (mode === 'event') {
    query.addEventListener = (type, listener) => { if (type === 'change') listeners.add(listener); };
    query.removeEventListener = (type, listener) => { if (type === 'change') listeners.delete(listener); };
  } else {
    query.addListener = (listener) => listeners.add(listener);
    query.removeListener = (listener) => listeners.delete(listener);
  }
  return query;
}

const motionStart = hostJs.indexOf('// <l1-motion-pure>');
const motionEnd = hostJs.indexOf('// </l1-motion-pure>', motionStart);
assert.ok(motionStart >= 0 && motionEnd > motionStart, 'missing l1-motion-pure block');
const motionBlock = hostJs.slice(motionStart, motionEnd);

interface ContrastBinding {
  readonly active: boolean;
  dispose(): void;
}

interface ContrastApi {
  createContrastPreferenceBinding(matchMediaFn: ((query: string) => unknown) | null, hostRoot: RootStub, htmlRoot: RootStub): ContrastBinding;
  initializeContrastPreference(): ContrastBinding;
  prefersMoreContrast(): boolean;
}

function createContrastHarness(queries: FakeMediaQuery[] = []): {
  root: RootStub; html: RootStub; window: { matchMedia?: (query: string) => unknown };
  callCount(): number; api: ContrastApi;
} {
  const root = makeRootStub();
  const html = makeRootStub();
  let calls = 0;
  const windowStub: { matchMedia?: (query: string) => unknown } = {
    matchMedia: (query: string) => {
      calls += 1;
      assert.equal(query, '(prefers-contrast: more)');
      const next = queries.shift();
      if (!next) throw new Error('unexpected matchMedia call');
      return next;
    },
  };
  const context = vm.createContext({ root, document: { documentElement: html }, window: windowStub });
  vm.runInContext(motionBlock, context);
  const api = vm.runInContext(
    '({ createContrastPreferenceBinding, initializeContrastPreference, prefersMoreContrast })',
    context,
  ) as ContrastApi;
  return { root, html, window: windowStub, callCount: () => calls, api };
}

test('prefers-contrast binding mirrors class/data to root/html and disposes its change listener', () => {
  const h = createContrastHarness();
  const query = makeMediaQuery(true);
  const binding = h.api.createContrastPreferenceBinding(() => query, h.root, h.html);
  assert.equal(binding.active, true);
  assert.equal(h.root.classList.contains('l1-contrast-more'), true);
  assert.equal(h.root.dataset.contrast, 'more');
  assert.equal(h.html.classList.contains('l1-contrast-more'), true);
  assert.equal(query.listenerCount(), 1);

  query.setMatches(false);
  assert.equal(binding.active, false);
  assert.equal(h.root.classList.contains('l1-contrast-more'), false);
  assert.equal(h.root.dataset.contrast, 'normal');
  assert.equal(h.html.classList.contains('l1-contrast-more'), false);
  binding.dispose();
  binding.dispose();
  assert.equal(query.listenerCount(), 0);
  query.setMatches(true);
  assert.equal(binding.active, false, 'a disposed contrast binding ignores later events');
  assert.equal(h.root.classList.contains('l1-contrast-more'), false);
});

test('prefers-contrast legacy listener API and reinitialization dispose previous listeners', () => {
  const legacy = createContrastHarness();
  const legacyQuery = makeMediaQuery(true, 'legacy');
  const legacyBinding = legacy.api.createContrastPreferenceBinding(() => legacyQuery, legacy.root, legacy.html);
  assert.equal(legacy.root.dataset.contrast, 'more');
  assert.equal(legacyQuery.listenerCount(), 1);
  legacyQuery.setMatches(false);
  assert.equal(legacy.root.dataset.contrast, 'normal');
  legacyBinding.dispose();
  assert.equal(legacyQuery.listenerCount(), 0);

  const first = makeMediaQuery(false);
  const second = makeMediaQuery(true);
  const h = createContrastHarness([first, second]);
  assert.equal(h.api.prefersMoreContrast(), false);
  assert.equal(h.callCount(), 0, 'preference is only read during explicit initialization');
  h.api.initializeContrastPreference();
  assert.equal(first.listenerCount(), 1);
  assert.equal(h.root.dataset.contrast, 'normal');
  h.api.initializeContrastPreference();
  assert.equal(first.listenerCount(), 0, 're-init disposes the previous contrast listener');
  assert.equal(second.listenerCount(), 1);
  assert.equal(h.api.prefersMoreContrast(), true);
  assert.equal(h.root.classList.contains('l1-contrast-more'), true);
  h.window.matchMedia = undefined;
  h.api.initializeContrastPreference();
  assert.equal(second.listenerCount(), 0);
  assert.equal(h.api.prefersMoreContrast(), false);
  assert.equal(h.root.classList.contains('l1-contrast-more'), false);
  assert.equal(h.root.dataset.contrast, 'normal');
});

test('startup initializes prefers-contrast and exposes its state without changing the motion API', () => {
  assert.ok(functionSource('start').includes('initializeContrastPreference();'));
  assert.ok(hostJs.includes("const PREFERS_CONTRAST_MEDIA_QUERY = '(prefers-contrast: more)';"));
  assert.ok(hostJs.includes("hostRoot.classList.toggle('l1-contrast-more', active)"));
  assert.ok(hostJs.includes("hostRoot.dataset.contrast = active ? 'more' : 'normal'"));
  assert.ok(hostJs.includes('contrast: {\n      more: () => prefersMoreContrast(),\n      reinitialize: () => initializeContrastPreference().active,\n    },'));
  assert.ok(hostJs.includes('motion: {\n      reduced: () => prefersReducedMotion(),\n      reinitialize: () => initializeReducedMotionPreference().active,\n    },'));
  assert.ok(hostJs.includes("removeEventListener('change', listener)"));
  assert.ok(hostJs.includes('removeListener(listener)'));
  assert.doesNotThrow(() => new vm.Script(hostJs, { filename: 'host.js' }));
});

// ---------------------------------------------------------------------------
// prefers-contrast CSS stays frameless and fails optical blending open.
// ---------------------------------------------------------------------------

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

test('prefers-contrast: more CSS fails blend/filter open and rises to solid APCA ink without any card chrome', () => {
  const blocks = atRuleBlocks('@media (prefers-contrast: more)');
  assert.ok(blocks.length > 0, 'missing prefers-contrast media block');
  const block = blocks[blocks.length - 1]!;
  for (const token of [
    '.l1-component {', '--l1-optical-blend-mode: normal !important;', '--l1-muted-opacity: 1;',
    '.l1-figure img.blend-invert,', '.l1-figure img.blend-multiply',
    'filter: none !important; mix-blend-mode: normal !important;',
    '.l1-body-text,', '.l1-visual-citation', '.l1-figure-caption',
    'color: rgb(var(--l1-apca-ink-rgb, var(--l1-ink-rgb))) !important;',
    'fill: rgb(var(--l1-apca-ink-rgb, var(--l1-ink-rgb))) !important;',
  ]) assert.ok(block.includes(token), 'missing prefers-contrast CSS: ' + token);
  assert.doesNotMatch(block, /\bbackground(?:-color|-image)?\s*:/i, 'more-contrast must not add a background panel');
  assert.doesNotMatch(block, /\bborder(?:-[a-z]+)?\s*:/i, 'more-contrast must not add a border');
  assert.doesNotMatch(block, /\bbox-shadow\s*:/i, 'more-contrast must not add a card shadow');
  assert.doesNotMatch(block, /\bbackdrop-filter\s*:/i);

  const rootMirror = block; // scope guard above; verify selector mirror separately below
  assert.ok(hostCss.includes('#l1-root.l1-contrast-more .l1-component {'));
  assert.ok(hostCss.includes('#l1-root.l1-contrast-more .l1-figure img.blend-invert,'));
  assert.ok(hostCss.includes('#l1-root.l1-contrast-more .l1-body-text,'));
  assert.ok(hostCss.includes('--l1-muted-opacity: 1;'));
  assert.ok(hostCss.includes('#l1-root.l1-contrast-more .l1-chart-axis-label,'));
  assert.ok(hostCss.includes('#l1-root.l1-contrast-more .l1-source { opacity: 1; }'));

  const forced = atRuleBlocks('@media (forced-colors: active)').find((block) =>
    block.includes('--l1-apca-ink-rgb: initial !important;') && block.includes('text-shadow: none !important;'))!;
  assert.ok(forced, 'missing global forced-colors APCA guard block');
  assert.ok(forced.includes('--l1-apca-scrim: transparent !important;'));
  assert.ok(forced.includes('--l1-apca-ink-rgb: initial !important;'));
  assert.ok(forced.includes('text-shadow: none !important;'));
  assert.ok(forced.includes('mix-blend-mode: normal !important;'));
  const reduced = atRuleBlocks('@media (prefers-reduced-motion: reduce)').find((block) =>
    block.includes('--l1-optical-blend-mode: normal !important;') && block.includes('.l1-figure'))!;
  assert.ok(reduced, 'missing global reduced-motion blend guard block');
  assert.ok(reduced.includes('--l1-optical-blend-mode: normal !important;'));
  assert.ok(hostCss.includes('.l1-visual-citation {\n  background: transparent;\n  border: 0;'));
});

// ---------------------------------------------------------------------------
// Node removal / clear_all: theme custom properties, data attributes, internal
// node state and registered disposers are cleaned; root theme preference stays.
// ---------------------------------------------------------------------------

class CleanNode {
  nodeType = 1;
  tagName: string;
  className = '';
  dataset: Record<string, string | undefined> = {};
  attributes: Record<string, string> = {};
  childNodes: CleanNode[] = [];
  parent: CleanNode | null = null;
  lang = '';
  style = makeStyleStub();
  isConnectedRoot = false;
  private _textContent = '';
  __l1Dispose: (() => void) | null = null;
  __l1ApcaApplied?: boolean;
  __l1LayoutTransform?: { x: number; y: number };
  __l1DragDx?: number;
  __l1VisibleRects?: unknown[];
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
    for (const child of this.childNodes) child.parent = null;
    this.childNodes.length = 0;
  }

  appendChild(child: CleanNode): CleanNode {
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

  removeAttribute(name: string): void {
    delete this.attributes[name];
    if (name === 'lang') this.lang = '';
  }

  setAttribute(name: string, value: unknown): void {
    this.attributes[name] = String(value);
    if (name === 'class') this.className = String(value);
    if (name === 'lang') this.lang = String(value);
  }

  querySelector(selector: string): CleanNode | null {
    const match = /^\[data-component-id="(.*)"\]$/.exec(selector);
    if (!match) return null;
    const id = match[1];
    const visit = (node: CleanNode): CleanNode | null => {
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

  querySelectorAll(selector: string): CleanNode[] {
    if (selector !== '*' && selector !== '.l1-component') return [];
    const found: CleanNode[] = [];
    const visit = (node: CleanNode): void => {
      for (const child of node.childNodes) {
        if (selector === '*' || child.classList.contains('l1-component')) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }
}

function createCleanupHarness(): {
  root: CleanNode;
  state: { components: Map<string, any>; quiz: Map<string, any>; table: Map<string, any>; chart: Map<string, any> };
  api: { removeComponent(id: string): void; clearComponents(): void; disposeComponentObservers(scope: unknown): number };
} {
  const root = new CleanNode('div');
  root.isConnectedRoot = true;
  root.className = 'l1-root';
  root.dataset.motion = 'full';
  root.dataset.contrast = 'normal';
  root.classList.add('l1-contrast-more');
  root.style.setProperty('--host-bg-rgb', '18, 22, 30');
  root.style.setProperty('--l1-apca-ink-rgb', '240, 240, 240');
  const state = {
    components: new Map<string, any>(),
    quiz: new Map<string, any>(),
    table: new Map<string, any>(),
    chart: new Map<string, any>(),
  };
  let spatialLayerNode: CleanNode | null = null;
  const context = vm.createContext({
    root,
    state,
    isPlainObject: (v: unknown): boolean => v !== null && typeof v === 'object' && !Array.isArray(v),
    CSS: { escape: (v: unknown): string => String(v) },
    componentDrag: null,
    cancelComponentDrag: (): void => {},
    inkState: { blocks: [] },
    inkDeactivate: (): void => {},
    spatial: { selected: new Set(), baseline: new Map(), pins: [], annotating: false, pinTargetId: null, marquee: null, resize: null, adjust: null },
    spatialLayerNode,
    spatialCloseFeedback: (): void => {},
    spatialSelectionChanged: (): void => {},
    queueHitReport: (): void => {},
    syncSpatialChrome: (): void => {},
  });
  vm.runInContext(contrastPure, context);
  const cleanupStart = hostJs.indexOf('  // <l1-observer-cleanup-pure>');
  const cleanupEnd = hostJs.indexOf('  // </l1-observer-cleanup-pure>', cleanupStart);
  assert.ok(cleanupStart >= 0 && cleanupEnd > cleanupStart, 'missing observer cleanup block');
  vm.runInContext(hostJs.slice(cleanupStart, cleanupEnd), context);
  vm.runInContext([functionSource('removeComponent'), functionSource('clearComponents')].join('\n'), context);
  const api = vm.runInContext('({ removeComponent, clearComponents, disposeComponentObservers })', context) as {
    removeComponent(id: string): void; clearComponents(): void; disposeComponentObservers(scope: unknown): number;
  };
  return { root, state, api };
}

function themedComponent(id: string): { node: CleanNode; child: CleanNode; disposed: () => number } {
  const node = new CleanNode('section');
  node.className = 'l1-component l1-type-text';
  node.dataset.componentId = id;
  node.dataset.componentType = 'text';
  node.dataset.polarity = 'light';
  node.dataset.hostPolarity = 'light';
  node.dataset.streamState = 'skeleton';
  node.lang = 'ja';
  node.__l1ApcaApplied = true;
  node.__l1LayoutTransform = { x: 0, y: 0 };
  node.__l1DragDx = 0;
  node.__l1VisibleRects = [{ left: 0, top: 0, right: 10, bottom: 10 }];
  for (const [key, value] of [
    ['--host-bg-rgb', '246, 244, 238'], ['--host-polarity', 'light'], ['--l1-accent-rgb', '112, 196, 255'],
    ['--l1-font-scale', '1'], ['--l1-ink-rgb', '22, 28, 38'], ['--l1-apca-ink-rgb', '0, 0, 0'],
    ['--l1-apca-scrim', 'rgba(0, 0, 0, 0.25)'], ['--l1-apca-scrim-rgb', '0, 0, 0'],
    ['--l1-apca-scrim-alpha', '0.25'], ['--l1-optical-blend-mode', 'multiply'], ['--l1-apca-contrast-lc', '80'],
  ] as Array<[string, string]>) node.style.setProperty(key, value);

  let disposed = 0;
  const child = new CleanNode('div');
  child.className = 'l1-figure l1-visual-citation';
  node.appendChild(child);
  child.__l1Dispose = (): void => { disposed += 1; };
  return { node, child, disposed: () => disposed };
}

function assertCleanThemeNode(node: CleanNode): void {
  assert.equal(node.style.values.size, 0, 'all theme CSS custom properties are removed');
  assert.deepEqual(Object.keys(node.dataset), [], 'all data attributes are removed');
  assert.equal(node.lang, '', 'language attribute is cleared');
  assert.equal(node.__l1ApcaApplied, undefined, 'APCA applied marker is removed with the other internal per-node state');
  for (const key of Object.keys(node)) {
    if (key.startsWith('__l1') && key !== '__l1Dispose') assert.fail('internal node state residue: ' + key);
  }
  assert.equal(node.__l1Dispose, null);
}

test('removeComponent cleans theme CSS custom properties, data attributes, internal state and disposers', () => {
  const h = createCleanupHarness();
  const { node, child, disposed } = themedComponent('remove-me');
  h.root.appendChild(node);
  h.state.components.set('remove-me', node);
  h.api.removeComponent('remove-me');
  assert.equal(disposed(), 1, 'registered disposer/listener cleanup runs before state reset');
  assert.equal(child.__l1Dispose, null);
  assert.equal(node.parent, null);
  assertCleanThemeNode(node);
  assert.equal(h.state.components.has('remove-me'), false);
  assert.equal(Object.keys(h.root.dataset).length, 2, 'root motion/contrast data stays global');
  assert.equal(h.root.dataset.contrast, 'normal');
  assert.equal(h.root.style.values.get('--host-bg-rgb'), '18, 22, 30');
});

test('clear_all cleans every component node state while preserving root preference vars and listeners', () => {
  const h = createCleanupHarness();
  const a = themedComponent('clear-a');
  const b = themedComponent('clear-b');
  h.root.appendChild(a.node);
  h.root.appendChild(b.node);
  h.state.components.set('clear-a', a.node);
  h.state.components.set('clear-b', b.node);
  h.api.clearComponents();
  assert.equal(h.root.childNodes.length, 0);
  assert.equal(h.state.components.size, 0);
  assert.equal(a.disposed(), 1);
  assert.equal(b.disposed(), 1);
  assertCleanThemeNode(a.node);
  assertCleanThemeNode(b.node);
  assert.equal(h.root.dataset.motion, 'full');
  assert.equal(h.root.dataset.contrast, 'normal');
  assert.equal(h.root.classList.contains('l1-contrast-more'), true);
  assert.equal(h.root.style.values.get('--l1-apca-ink-rgb'), '240, 240, 240');
});

test('disposeComponentObservers never resets the global root theme when called with the host root', () => {
  const h = createCleanupHarness();
  const { node, child } = themedComponent('direct');
  h.root.appendChild(node);
  assert.equal(h.api.disposeComponentObservers(h.root), 1, 'the child disposer is still invoked on the root pass');
  assert.equal(child.__l1Dispose, null);
  assert.equal(node.style.values.size, 0);
  assert.deepEqual(Object.keys(node.dataset), []);
  assert.equal(h.root.dataset.contrast, 'normal');
  assert.equal(h.root.style.values.get('--l1-apca-ink-rgb'), '240, 240, 240');
});

test('cleanup wiring is shared by mount replacement, renderAll and clear_all', () => {
  assert.ok(functionSource('mountComponent').includes('disposeComponentObservers(existing)'));
  assert.ok(functionSource('renderAll').includes('disposeComponentObservers(root)'));
  assert.ok(functionSource('clearComponents').includes('disposeComponentObservers(root)'));
  assert.ok(functionSource('disposeComponentObservers').includes('resetComponentNodeState(node)'));
  assert.ok(functionSource('disposeComponentObservers').includes("classList.contains('l1-component')"));
});
