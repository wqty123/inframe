import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as vm from 'node:vm';

interface ClassListStub {
  toggle(name: string, force?: boolean): boolean;
  contains(name: string): boolean;
}

interface RootStub {
  classList: ClassListStub;
  dataset: Record<string, string>;
}

interface MotionBinding {
  readonly active: boolean;
  dispose(): void;
}

interface MotionApi {
  createReducedMotionBinding(
    matchMediaFn: ((query: string) => unknown) | null,
    hostRoot: RootStub,
    htmlRoot: RootStub,
  ): MotionBinding;
  initializeReducedMotionPreference(): MotionBinding;
  prefersReducedMotion(): boolean;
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

interface MotionHarness {
  root: RootStub;
  html: RootStub;
  window: { matchMedia?: (query: string) => unknown };
  query: FakeMediaQuery[];
  callCount(): number;
  api: MotionApi;
}

const HOST_DIR = new URL('../../../native/win-layer1/assets/l1-host/', import.meta.url);
const hostJs = readFileSync(new URL('host.js', HOST_DIR), 'utf8');
const hostCss = readFileSync(new URL('host.css', HOST_DIR), 'utf8');
const motionStart = hostJs.indexOf('// <l1-motion-pure>');
const motionEnd = hostJs.indexOf('// </l1-motion-pure>', motionStart);
assert.ok(motionStart >= 0 && motionEnd > motionStart, 'host.js must expose the l1-motion-pure block');
const motionBlock = hostJs.slice(motionStart, motionEnd);

function makeRootStub(): RootStub {
  const classes = new Set<string>();
  return {
    classList: {
      toggle(name: string, force?: boolean): boolean {
        const next = force === undefined ? !classes.has(name) : Boolean(force);
        if (next) classes.add(name);
        else classes.delete(name);
        return next;
      },
      contains(name: string): boolean {
        return classes.has(name);
      },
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
    listenerCount(): number {
      return listeners.size;
    },
  };
  if (mode === 'event') {
    query.addEventListener = (type, listener) => {
      if (type === 'change') listeners.add(listener);
    };
    query.removeEventListener = (type, listener) => {
      if (type === 'change') listeners.delete(listener);
    };
  } else {
    query.addListener = (listener) => listeners.add(listener);
    query.removeListener = (listener) => listeners.delete(listener);
  }
  return query;
}

function createMotionHarness(queries: FakeMediaQuery[] = []): MotionHarness {
  const root = makeRootStub();
  const html = makeRootStub();
  let calls = 0;
  const windowStub: { matchMedia?: (query: string) => unknown } = {
    matchMedia: (query: string) => {
      calls += 1;
      assert.equal(query, '(prefers-reduced-motion: reduce)');
      const next = queries.shift();
      if (!next) throw new Error('unexpected matchMedia call');
      return next;
    },
  };
  const context = vm.createContext({
    root,
    document: { documentElement: html },
    window: windowStub,
  });
  vm.runInContext(motionBlock, context);
  const api = vm.runInContext(
    '({ createReducedMotionBinding, initializeReducedMotionPreference, prefersReducedMotion })',
    context,
  ) as MotionApi;
  return { root, html, window: windowStub, query: queries, callCount: () => calls, api };
}

function atRuleBlock(header: string): string {
  const start = hostCss.indexOf(header);
  assert.ok(start >= 0, 'missing CSS at-rule: ' + header);
  const open = hostCss.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < hostCss.length; index += 1) {
    if (hostCss[index] === '{') depth += 1;
    else if (hostCss[index] === '}') {
      depth -= 1;
      if (depth === 0) return hostCss.slice(open + 1, index);
    }
  }
  throw new Error('unterminated CSS at-rule: ' + header);
}

function functionSource(name: string): string {
  const marker = '  function ' + name + '(';
  const start = hostJs.indexOf(marker);
  assert.ok(start >= 0, 'missing host function: ' + name);
  const end = hostJs.indexOf('\n  }', start);
  assert.ok(end > start, 'unterminated host function: ' + name);
  return hostJs.slice(start, end + 4);
}

test('reduced-motion binding toggles host classes/state and disposes its change listener', () => {
  const h = createMotionHarness();
  const query = makeMediaQuery(true);
  const binding = h.api.createReducedMotionBinding(() => query, h.root, h.html);
  assert.equal(binding.active, true);
  assert.equal(h.root.classList.contains('l1-reduced-motion'), true);
  assert.equal(h.root.dataset.motion, 'reduced');
  assert.equal(h.html.classList.contains('l1-reduced-motion'), true);
  assert.equal(query.listenerCount(), 1);

  query.setMatches(false);
  assert.equal(binding.active, false);
  assert.equal(h.root.classList.contains('l1-reduced-motion'), false);
  assert.equal(h.root.dataset.motion, 'full');
  assert.equal(h.html.classList.contains('l1-reduced-motion'), false);

  binding.dispose();
  binding.dispose();
  assert.equal(query.listenerCount(), 0);
  query.setMatches(true);
  assert.equal(h.root.classList.contains('l1-reduced-motion'), false, 'a disposed binding must ignore later events');
  assert.equal(binding.active, false);
});

test('reduced-motion binding supports the legacy MediaQueryList listener API', () => {
  const h = createMotionHarness();
  const query = makeMediaQuery(true, 'legacy');
  const binding = h.api.createReducedMotionBinding(() => query, h.root, h.html);
  assert.equal(h.root.classList.contains('l1-reduced-motion'), true);
  assert.equal(query.listenerCount(), 1);
  query.setMatches(false);
  assert.equal(binding.active, false);
  assert.equal(h.root.dataset.motion, 'full');
  binding.dispose();
  assert.equal(query.listenerCount(), 0);
});

test('initializeReducedMotionPreference disposes the previous binding on re-init and handles missing matchMedia', () => {
  const first = makeMediaQuery(true);
  const second = makeMediaQuery(false);
  const third = makeMediaQuery(true);
  const h = createMotionHarness([first, second, third]);
  assert.equal(h.api.prefersReducedMotion(), false);
  assert.equal(h.callCount(), 0, 'the media query is only touched at explicit initialization');

  h.api.initializeReducedMotionPreference();
  assert.equal(first.listenerCount(), 1);
  assert.equal(h.api.prefersReducedMotion(), true);
  assert.equal(h.root.dataset.motion, 'reduced');

  h.api.initializeReducedMotionPreference();
  assert.equal(first.listenerCount(), 0, 'previous listener must be disposed on re-init');
  assert.equal(second.listenerCount(), 1);
  assert.equal(h.api.prefersReducedMotion(), false);
  assert.equal(h.root.classList.contains('l1-reduced-motion'), false);
  assert.equal(h.root.dataset.motion, 'full');

  second.setMatches(true);
  assert.equal(h.api.prefersReducedMotion(), true);
  assert.equal(h.root.classList.contains('l1-reduced-motion'), true);
  h.api.initializeReducedMotionPreference();
  assert.equal(second.listenerCount(), 0);
  assert.equal(third.listenerCount(), 1);
  assert.equal(h.api.prefersReducedMotion(), true);

  h.window.matchMedia = undefined;
  h.api.initializeReducedMotionPreference();
  assert.equal(third.listenerCount(), 0);
  assert.equal(h.api.prefersReducedMotion(), false);
  assert.equal(h.root.classList.contains('l1-reduced-motion'), false);
  assert.equal(h.root.dataset.motion, 'full');
});

test('host wiring initializes motion state at startup and exposes the current reduced state', () => {
  const start = functionSource('start');
  assert.ok(start.includes('initializeReducedMotionPreference();'));
  assert.ok(hostJs.includes('motion: {\n      reduced: () => prefersReducedMotion(),\n      reinitialize: () => initializeReducedMotionPreference().active,\n    },'));
  for (const token of [
    'prefers-reduced-motion: reduce',
    "classList.toggle('l1-reduced-motion', active)",
    "dataset.motion = active ? 'reduced' : 'full'",
    "removeEventListener('change', listener)",
    'removeListener(listener)',
    'disposed = true',
    '// <l1-motion-pure>',
    '// </l1-motion-pure>',
  ]) {
    assert.ok(hostJs.includes(token), 'missing reduced-motion wiring: ' + token);
  }
  assert.doesNotThrow(() => new vm.Script(hostJs, { filename: 'host.js' }));
});

test('reduced-motion CSS disables decorative pulses, transitions and chart/quiz/live-surface motion', () => {
  const reduced = atRuleBlock('@media (prefers-reduced-motion: reduce)');
  assert.ok(reduced.includes('scroll-behavior: auto !important'));
  assert.ok(reduced.includes('animation: none !important'));
  assert.ok(reduced.includes('transition: none !important'));
  for (const selector of [
    '#l1-root.l1-presence-active::after',
    '#l1-root[data-presence="processing"]::after',
    '.l1-progress > span',
    '.l1-quiz-option:hover',
    '.l1-live-canvas',
    '.l1-live-slider',
    '.l1-chart-range-band',
    '.l1-chart-range-edge',
    '.l1-chart,',
    '.l1-quiz,',
    '.l1-live-surface,',
    'transition-duration: 0s !important',
  ]) {
    assert.ok(reduced.includes(selector), 'missing reduced-motion selector/rule: ' + selector);
  }

  assert.ok(hostCss.includes('#l1-root.l1-reduced-motion .l1-chart,'));
  assert.ok(hostCss.includes('#l1-root.l1-reduced-motion .l1-quiz,'));
  assert.ok(hostCss.includes('#l1-root.l1-reduced-motion .l1-live-surface,'));
  assert.equal(hostCss.includes('.l1-ink-caret'), false, 'single-underline ink has no animated caret column');
  assert.ok(hostCss.includes('#l1-root.l1-reduced-motion.l1-presence-active::after'));
  assert.ok(hostCss.includes('#l1-root.l1-reduced-motion .l1-quiz-option:hover'));
});

test('forced-colors CSS preserves focus, quiz selection, chart range and spatial selection marks', () => {
  const forced = atRuleBlock('@media (forced-colors: active)');
  for (const token of [
    'button:focus-visible',
    '[contenteditable="true"]:focus-visible',
    'outline: 2px solid Highlight !important',
    '.l1-quiz-option.is-selected',
    '.l1-quiz-option.is-correct',
    '.l1-quiz-option.is-incorrect',
    '.l1-chart-range-band',
    '.l1-chart-range-edge',
    '.l1-chart-crosshair',
    '.l1-chart-tooltip',
    '.l1-chart-point',
    '.l1-spatial-frame',
    '.l1-spatial-marquee',
    '.l1-spatial-handle',
    '.l1-spatial-curve-handle',
    '.l1-spatial-pin',
    'Highlight',
    'HighlightText',
    'CanvasText',
    'Canvas',
    'Mark',
    'forced-color-adjust: none',
    '.l1-live-slider input[type="range"]',
  ]) {
    assert.ok(forced.includes(token), 'missing forced-colors token: ' + token);
  }
  assert.ok(forced.includes('outline-offset: -2px'));
  assert.ok(forced.includes('box-shadow: none'));
});
