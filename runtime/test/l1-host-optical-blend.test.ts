import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as vm from 'node:vm';
import { normalizePaintOpticalMetadata } from '../src/layer1-client.js';

interface StyleCall {
  kind: 'set' | 'remove';
  name: string;
  value?: string;
}

interface StyleSpy {
  values: Map<string, string>;
  calls: StyleCall[];
  setProperty(name: string, value: string): void;
  removeProperty(name: string): string;
}

interface OpticalApi {
  hostThemeSource(component: unknown): Record<string, any>;
  hostApcaStateHasValues(apca: unknown): boolean;
  effectiveHostOpticalBlendMode(source: unknown, fallbackMode: string | null): string | null;
}

const HOST_DIR = new URL('../../../native/win-layer1/assets/l1-host/', import.meta.url);
const hostJs = readFileSync(new URL('host.js', HOST_DIR), 'utf8');
const hostCss = readFileSync(new URL('host.css', HOST_DIR), 'utf8');
const ALLOWED_MODES = new Set(['multiply', 'screen', 'normal']);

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

const contrastStart = hostJs.indexOf('// <l1-contrast-pure>');
const contrastEnd = hostJs.indexOf('// </l1-contrast-pure>', contrastStart);
assert.ok(contrastStart >= 0 && contrastEnd > contrastStart, 'host.js must expose the l1-contrast-pure block');
const contrastPure = hostJs.slice(contrastStart, contrastEnd);

function createOpticalApi(): OpticalApi {
  const context = vm.createContext({});
  return vm.runInContext(
    contrastPure + '\n;({ hostThemeSource, hostApcaStateHasValues, effectiveHostOpticalBlendMode })',
    context,
  ) as OpticalApi;
}

function createStyleSpy(): StyleSpy {
  const values = new Map<string, string>();
  const calls: StyleCall[] = [];
  return {
    values,
    calls,
    setProperty(name: string, value: string): void {
      calls.push({ kind: 'set', name, value: String(value) });
      values.set(name, String(value));
    },
    removeProperty(name: string): string {
      calls.push({ kind: 'remove', name });
      const previous = values.get(name) ?? '';
      values.delete(name);
      return previous;
    },
  };
}

function createElementHarness(): {
  element: Record<string, any>;
  style: StyleSpy;
} {
  const style = createStyleSpy();
  return {
    element: {
      lang: '',
      dataset: {} as Record<string, string>,
      style,
      classList: { toggle: (): boolean => false },
      removeAttribute: (): void => {},
    },
    style,
  };
}

function createComponentHarness(): {
  applyComponentTheme(element: unknown, component: unknown): void;
} {
  const context = vm.createContext({
    state: {
      theme: {
        hostBgRgb: [18, 22, 30],
        polarity: 'dark',
        accentRgb: [112, 196, 255],
        fontScale: 1,
        lang: 'en',
        apca: { inkRgb: null, scrimRgb: null, scrimAlpha: 0, contrastLc: null, blendMode: null },
      },
    },
    isPlainObject,
    clamp: (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value)),
    hostLanguageTag: (): undefined => undefined,
  });
  vm.runInContext(contrastPure, context);
  vm.runInContext(functionSource('applyComponentTheme'), context);
  const applyComponentTheme = vm.runInContext('applyComponentTheme', context) as (element: unknown, component: unknown) => void;
  return { applyComponentTheme };
}

function normalizedPaint(backgroundRgb: [number, number, number], id = 'inline-figure'): Record<string, any> {
  const input = {
    op: 'upsert',
    id,
    rect: { x: 0, y: 0, width: 360, height: 180 },
    kind: 'figure',
    content: '',
    style: { backgroundRgb },
  };
  const normalized = normalizePaintOpticalMetadata(input as any) as unknown as Record<string, any>;
  assert.ok(normalized.hostOpticalBlendMode, '#257 normalization must produce a top-level optical token');
  assert.equal('host' in normalized, false);
  return normalized;
}

function cssBlockAt(start: number): string {
  const open = hostCss.indexOf('{', start);
  let depth = 0;
  for (let cursor = open; cursor < hostCss.length; cursor += 1) {
    if (hostCss[cursor] === '{') depth += 1;
    else if (hostCss[cursor] === '}') {
      depth -= 1;
      if (depth === 0) return hostCss.slice(open + 1, cursor);
    }
  }
  throw new Error('unterminated CSS block');
}

function lastAtRuleBlock(header: string, marker?: string): string {
  let index = hostCss.lastIndexOf(header);
  while (index >= 0) {
    const block = cssBlockAt(index);
    if (!marker || block.includes(marker)) return block;
    index = hostCss.lastIndexOf(header, index - 1);
  }
  throw new Error('missing CSS at-rule: ' + header + (marker ? ' containing ' + marker : ''));
}

test('hostThemeSource merges top-level #257 tokens without mutating the persisted host snapshot', () => {
  const api = createOpticalApi();
  const host = { hostOpticalBlendMode: 'screen', hostScrimRgb: [0, 0, 0], hostScrimAlpha: 0.2 };
  const component = {
    id: 'inline-figure',
    host,
    hostOpticalBlendMode: 'multiply',
    hostInkRgb: [0, 0, 0],
    hostBgRgb: [246, 244, 238],
    hostPolarity: 'light',
    hostMotion: 'full',
    hostForcedColors: false,
    hostContrastLc: 99.48,
  };
  const source = api.hostThemeSource(component);
  assert.equal(source.hostOpticalBlendMode, 'screen', 'the persisted layout_sync host snapshot wins');
  assert.deepEqual(source.hostInkRgb, [0, 0, 0], 'top-level #257 tokens fill fields absent from host');
  assert.deepEqual(source.hostBgRgb, [246, 244, 238]);
  assert.equal(source.hostPolarity, 'light');
  assert.equal(source.hostMotion, 'full');
  assert.equal(source.hostForcedColors, false);
  assert.deepEqual(source.hostScrimRgb, [0, 0, 0]);
  assert.equal(source.hostScrimAlpha, 0.2);
  assert.equal(Object.prototype.hasOwnProperty.call(host, 'hostInkRgb'), false, 'must not mutate the input host object');
  assert.equal(Object.prototype.hasOwnProperty.call(host, 'hostBgRgb'), false);

  const topOnly = api.hostThemeSource({ hostOpticalBlendMode: 'multiply' });
  assert.equal(topOnly.hostOpticalBlendMode, 'multiply');
  const empty = api.hostThemeSource({ id: 'plain-text' });
  assert.equal('hostOpticalBlendMode' in empty, false, 'absent tokens must stay absent');
  assert.equal(api.hostApcaStateHasValues({ inkRgb: null, contrastLc: null, scrimRgb: null, scrimAlpha: 0, blendMode: null }), false);
  assert.equal(api.hostApcaStateHasValues({ inkRgb: null, contrastLc: null, scrimRgb: null, scrimAlpha: 0, blendMode: 'normal' }), true);
});

test('invalid/forced/reduced optical tokens fail closed to normal, valid tokens pass through', () => {
  const api = createOpticalApi();
  assert.equal(api.effectiveHostOpticalBlendMode({}, 'screen'), 'screen');
  assert.equal(api.effectiveHostOpticalBlendMode({ hostOpticalBlendMode: 'multiply' }, 'screen'), 'multiply');
  assert.equal(api.effectiveHostOpticalBlendMode({ hostOpticalBlendMode: 'bogus' }, 'screen'), 'normal');
  assert.equal(api.effectiveHostOpticalBlendMode({ hostOpticalBlendMode: '' }, 'screen'), 'normal');
  assert.equal(api.effectiveHostOpticalBlendMode({ hostOpticalBlendMode: 'multiply', hostForcedColors: true }, 'multiply'), 'normal');
  assert.equal(api.effectiveHostOpticalBlendMode({ hostOpticalBlendMode: 'screen', hostMotion: 'none' }, 'screen'), 'normal');
  assert.equal(api.effectiveHostOpticalBlendMode({ hostOpticalBlendMode: 'screen', hostMotion: 'full' }, 'normal'), 'screen');

  assert.equal(api.hostThemeSource({ hostInkRgb: [0, 0, 0], hostContrastLc: 80, hostOpticalBlendMode: 'bogus' }).hostOpticalBlendMode, 'normal');
  assert.equal(api.hostThemeSource({ hostInkRgb: [0, 0, 0], hostContrastLc: 80, hostOpticalBlendMode: 'screen', hostForcedColors: true }).hostOpticalBlendMode, 'normal');
  assert.equal(api.hostThemeSource({ hostInkRgb: [0, 0, 0], hostContrastLc: 80, hostMotion: 'none' }).hostOpticalBlendMode, 'normal');
  assert.equal(api.hostThemeSource({ hostInkRgb: [0, 0, 0], hostContrastLc: 80, hostOpticalBlendMode: 'screen' }).hostOpticalBlendMode, 'screen');
});

test('applyComponentTheme consumes normalized top-level paint tokens for frameless optical nodes', () => {
  const { applyComponentTheme } = createComponentHarness();
  const light = normalizedPaint([246, 244, 238]);
  assert.equal(light.hostOpticalBlendMode, 'multiply');
  const lightEl = createElementHarness();
  applyComponentTheme(lightEl.element, light);
  assert.equal(lightEl.style.values.get('--l1-optical-blend-mode'), 'multiply');
  assert.equal(lightEl.style.values.get('--l1-apca-ink-rgb'), '0, 0, 0');
  assert.equal(lightEl.style.values.get('--host-bg-rgb'), '246, 244, 238');
  assert.equal(lightEl.element.dataset.polarity, 'light');
  assert.equal(lightEl.element.__l1ApcaApplied, true);

  const dark = normalizedPaint([12, 16, 24], 'inline-formula');
  assert.equal(dark.hostOpticalBlendMode, 'screen');
  const darkEl = createElementHarness();
  applyComponentTheme(darkEl.element, dark);
  assert.equal(darkEl.style.values.get('--l1-optical-blend-mode'), 'screen');
  assert.equal(darkEl.style.values.get('--l1-apca-ink-rgb'), '255, 255, 255');
  assert.equal(darkEl.element.dataset.polarity, 'dark');

  const noisy = normalizedPaint([255, 64, 0], 'inline-annotation');
  assert.equal(noisy.hostOpticalBlendMode, 'screen');
  assert.ok(noisy.hostScrimAlpha > 0);
  const noisyEl = createElementHarness();
  applyComponentTheme(noisyEl.element, noisy);
  assert.equal(noisyEl.style.values.get('--l1-optical-blend-mode'), 'screen');
  assert.ok((noisyEl.style.values.get('--l1-apca-scrim') ?? '').startsWith('rgba(0, 0, 0, '));
  for (const el of [lightEl, darkEl, noisyEl]) {
    assert.ok(ALLOWED_MODES.has(el.style.values.get('--l1-optical-blend-mode') ?? ''));
    assert.equal(el.style.values.has('--l1-optical-blend-mode') && el.element.__l1ApcaApplied, true);
  }
  assert.match(functionSource('applyComponentTheme'), /const host = hostThemeSource\(component\);/);
  assert.match(functionSource('handleLayoutSync'), /apca\.blendMode = effectiveHostOpticalBlendMode\(patch, apca\.blendMode\);/);
});

test('invalid, forcedColors and reduced-motion tokens fall back to normal in the real apply path', () => {
  const { applyComponentTheme } = createComponentHarness();
  const light = normalizedPaint([246, 244, 238]);
  const dark = normalizedPaint([12, 16, 24]);
  const cases: Array<{ name: string; source: Record<string, any> }> = [
    { name: 'invalid token', source: { ...light, hostOpticalBlendMode: 'overlay' } },
    { name: 'empty token', source: { ...light, hostOpticalBlendMode: '' } },
    { name: 'forced colors flag', source: { ...dark, hostOpticalBlendMode: 'screen', hostForcedColors: true } },
    { name: 'reduced motion flag', source: { ...dark, hostOpticalBlendMode: 'screen', hostMotion: 'none' } },
  ];
  for (const entry of cases) {
    const { element, style } = createElementHarness();
    applyComponentTheme(element, entry.source);
    assert.equal(style.values.get('--l1-optical-blend-mode'), 'normal', entry.name + ' must fail open to normal');
    assert.ok(element.__l1ApcaApplied);
  }
  const explicit = { ...light, hostOpticalBlendMode: 'screen' };
  const { element, style } = createElementHarness();
  applyComponentTheme(element, explicit);
  assert.equal(style.values.get('--l1-optical-blend-mode'), 'screen', 'a valid explicit token is respected');
});

test('tokenless components get zero extra style/DOM writes and clearing a prior token snapshot is exact', () => {
  const { applyComponentTheme } = createComponentHarness();
  const { element, style } = createElementHarness();
  applyComponentTheme(element, { id: 'plain-text', content: 'plain' });
  assert.equal(style.calls.length, 0, 'no token must not write or remove any style variable');
  assert.equal(element.__l1ApcaApplied, undefined);
  assert.equal(style.values.has('--l1-optical-blend-mode'), false);

  applyComponentTheme(element, { id: 'plain-text', content: 'plain again' });
  assert.equal(style.calls.length, 0, 'repeated tokenless paint remains a zero-style-write path');

  const withToken = normalizedPaint([246, 244, 238]);
  applyComponentTheme(element, withToken);
  assert.equal(style.values.get('--l1-optical-blend-mode'), 'multiply');
  assert.equal(element.__l1ApcaApplied, true);
  const afterToken = style.calls.length;

  applyComponentTheme(element, { id: 'plain-text', content: 'tokens removed' });
  assert.ok(style.calls.length > afterToken, 'removing tokens clears the previous snapshot');
  assert.equal(style.values.has('--l1-optical-blend-mode'), false);
  assert.equal(style.values.has('--l1-apca-ink-rgb'), false);
  assert.equal(element.__l1ApcaApplied, false);
  const clearedAt = style.calls.length;
  applyComponentTheme(element, { id: 'plain-text', content: 'still tokenless' });
  assert.equal(style.calls.length, clearedAt, 'after the clear the tokenless path is inert again');

  for (const name of ['hostThemeSource', 'effectiveHostOpticalBlendMode', 'hostApcaStateHasValues']) {
    const source = functionSource(name);
    assert.doesNotMatch(source, /addEventListener|setInterval|setTimeout|matchMedia|requestAnimationFrame/, name + ' must not register listeners or timers');
  }
});

test('optical blend CSS targets only frameless figure/formula/annotation nodes and keeps no card chrome', () => {
  const target = '.l1-figure,\n.l1-visual-citation,\n.l1-math,\n.l1-math-inline,\n.l1-ink-block {\n  mix-blend-mode: var(--l1-optical-blend-mode, normal);\n}';
  assert.ok(hostCss.includes(target), 'expected the no-chrome optical blend target group');
  const targetBlock = cssBlockAt(hostCss.indexOf(target));
  for (const forbidden of ['background', 'border', 'box-shadow', 'backdrop-filter', 'position', 'z-index']) {
    assert.equal(targetBlock.includes(forbidden), false, 'optical blend target must not add chrome: ' + forbidden);
  }
  assert.ok(hostCss.includes('--l1-optical-blend-mode: normal;'));
  assert.ok(hostCss.includes('.l1-component {'));
  assert.match(functionSource('handleLayoutSync'), /node\.__l1ApcaApplied = hasLayoutApca;/);
});

test('forced-colors and reduced-motion guards force optical blending back to normal', () => {
  const reduced = lastAtRuleBlock('@media (prefers-reduced-motion: reduce)', '.l1-figure');
  for (const token of [
    '.l1-component',
    '.l1-figure',
    '.l1-visual-citation',
    '.l1-math',
    '.l1-math-inline',
    '.l1-ink-block',
    '--l1-optical-blend-mode: normal !important;',
  ]) {
    assert.ok(reduced.includes(token), 'missing reduced-motion blend guard: ' + token);
  }
  assert.ok(hostCss.includes('#l1-root.l1-reduced-motion,\n#l1-root.l1-reduced-motion .l1-component,'));
  assert.ok(hostCss.includes('#l1-root.l1-reduced-motion .l1-ink-block { --l1-optical-blend-mode: normal !important; }'));

  const forced = lastAtRuleBlock('@media (forced-colors: active)', '.l1-figure');
  for (const token of [
    '--l1-optical-blend-mode: normal !important;',
    'mix-blend-mode: normal !important;',
    '.l1-figure',
    '.l1-visual-citation',
    '.l1-math',
    '.l1-math-inline',
    '.l1-ink-block',
  ]) {
    assert.ok(forced.includes(token), 'missing forced-colors optical blend guard: ' + token);
  }
  assert.match(functionSource('effectiveHostOpticalBlendMode'), /source\.hostForcedColors === true \|\| source\.hostMotion === 'none'/);
});
