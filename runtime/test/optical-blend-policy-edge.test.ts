import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as vm from 'node:vm';

import {
  APCA_BODY_TEXT_TARGET_LC,
  APCA_VERSION,
  DEFAULT_SCRIM_MAX_ALPHA,
  OPTICAL_BLEND_MODES,
  apcaContrast,
  chooseOpticalBlendMode,
  mapApcaInkTokens,
  polarityForSrgb,
  selectOpticalBlendPolicy,
  srgbChannelToLinear,
} from '../src/optical-blend-policy.js';
import {
  deriveHostOpticalTheme,
  normalizeLayoutSyncOpticalPatch,
  normalizePaintOpticalMetadata,
  selectBackgroundSampleRgb,
} from '../src/layer1-client.js';

const HOST_DIR = new URL('../../../native/win-layer1/assets/l1-host/', import.meta.url);
const hostJs = readFileSync(new URL('host.js', HOST_DIR), 'utf8');
const hostCss = readFileSync(new URL('host.css', HOST_DIR), 'utf8');
const contrastStart = hostJs.indexOf('// <l1-contrast-pure>');
const contrastEnd = hostJs.indexOf('// </l1-contrast-pure>', contrastStart);
assert.ok(contrastStart >= 0 && contrastEnd > contrastStart, 'missing l1-contrast-pure block');
const contrastPure = hostJs.slice(contrastStart, contrastEnd);

const BOUNDS = { x: 100, y: 100, width: 200, height: 80 };

function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function close(actual: number, expected: number, tolerance = 0.01): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, 'expected ' + expected + ' +/- ' + tolerance + ', got ' + actual);
}

interface HostOpticalApi {
  parseRgb(value: unknown): number[] | null;
  parseApcaRgb(value: unknown): number[] | null;
  parseApcaAlpha(value: unknown): number | null;
  parseApcaContrastLc(value: unknown): number | null;
  resolveHostThemePatch(patch: unknown): { rgb: number[] | null; polarity: string | null };
  resolveHostApcaThemePatch(patch: unknown): Record<string, any>;
  hostApcaCssVariables(apca: unknown): Record<string, string>;
  applyHostApcaThemeVars(style: unknown, apca: unknown): void;
  hostApcaStateHasValues(apca: unknown): boolean;
  effectiveHostOpticalBlendMode(source: unknown, fallback: unknown): string | null;
  hostThemeSource(component: unknown): Record<string, any>;
  polarityForRgb(rgb: unknown): string;
  srgbChannelToLinear(channel: number): number;
  validHostPolarity(value: unknown): string | null;
}

function createHostApi(): HostOpticalApi {
  const api = vm.runInContext(
    contrastPure + '\n;({' +
      'parseRgb, parseApcaRgb, parseApcaAlpha, parseApcaContrastLc, resolveHostThemePatch, ' +
      'resolveHostApcaThemePatch, hostApcaCssVariables, applyHostApcaThemeVars, ' +
      'hostApcaStateHasValues, effectiveHostOpticalBlendMode, hostThemeSource, ' +
      'polarityForRgb, srgbChannelToLinear, validHostPolarity' +
    '})',
    vm.createContext({}),
  ) as HostOpticalApi;
  return api;
}

function createStyleSpy(): { values: Map<string, string>; setProperty(name: string, value: string): void; removeProperty(name: string): string } {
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
// APCA 0.1.9 golden vectors must agree across runtime policy and host parser.
// ---------------------------------------------------------------------------

test('APCA golden vectors and polarity match on both optical-policy ends', () => {
  const api = createHostApi();
  assert.equal(APCA_VERSION, '0.1.9');
  assert.equal(APCA_BODY_TEXT_TARGET_LC, 75);
  const vectors: Array<{ ink: [number, number, number]; background: [number, number, number]; lc: number }> = [
    { ink: [0x88, 0x88, 0x88], background: [255, 255, 255], lc: 63.05647 },
    { ink: [255, 255, 255], background: [0x88, 0x88, 0x88], lc: -68.54146 },
    { ink: [0x11, 0x22, 0x33], background: [0xdd, 0xee, 0xff], lc: 91.66831 },
    { ink: [0xdd, 0xee, 0xff], background: [0x11, 0x22, 0x33], lc: -93.06770 },
  ];
  for (const vector of vectors) {
    const actual = apcaContrast(vector.ink, vector.background);
    close(actual, vector.lc, 0.01);
    assert.equal(api.parseApcaContrastLc(actual), actual, 'host must accept the policy vector');
    assert.deepEqual(plain(api.parseApcaRgb(vector.ink)), vector.ink);
    const mode = actual > 0 ? 'multiply' : 'screen';
    const vars = api.hostApcaCssVariables({ inkRgb: vector.ink, contrastLc: actual, blendMode: mode });
    assert.equal(vars['--l1-apca-contrast-lc'], String(actual));
    assert.equal(vars['--l1-optical-blend-mode'], mode);
    assert.deepEqual(vars['--l1-apca-ink-rgb'], vector.ink.join(', '));
  }

  // Exact APCA maximum (+106.04067) must survive the host bound; 107 stays malformed.
  const maxLc = apcaContrast([0, 0, 0], [255, 255, 255]);
  const minLc = apcaContrast([255, 255, 255], [0, 0, 0]);
  close(maxLc, 106.04067, 0.01);
  close(minLc, -107.88473, 0.01);
  assert.equal(api.parseApcaContrastLc(maxLc), maxLc, 'host max must admit the APCA golden maximum');
  assert.equal(api.parseApcaContrastLc(minLc), minLc);
  assert.equal(api.parseApcaContrastLc(107), null);
  const maxVars = api.hostApcaCssVariables({ inkRgb: [0, 0, 0], contrastLc: maxLc, blendMode: 'multiply' });
  assert.equal(maxVars['--l1-apca-contrast-lc'], String(maxLc));
  assert.equal(maxVars['--l1-optical-blend-mode'], 'multiply');

  for (const rgb of [[0, 0, 0], [88, 88, 88], [190, 190, 190], [191, 191, 191], [255, 255, 255]]) {
    assert.equal(api.polarityForRgb(rgb), polarityForSrgb(rgb), 'host/policy polarity must match for ' + JSON.stringify(rgb));
  }
  for (const normalized of [0, 0.04045, 0.5, 1]) {
    close(api.srgbChannelToLinear(normalized * 255), srgbChannelToLinear(normalized), 1e-12);
  }
  assert.deepEqual([...OPTICAL_BLEND_MODES], ['multiply', 'screen', 'normal']);
});

// ---------------------------------------------------------------------------
// NaN / out-of-range RGB, RGBA transparency and opaque-background metadata.
// ---------------------------------------------------------------------------

test('NaN, out-of-range and RGBA/alpha-bearing colors fail closed in policy and host parsers', () => {
  const api = createHostApi();
  const invalidBackgrounds: unknown[] = [
    [Number.NaN, 0, 0], [0, Number.POSITIVE_INFINITY, 0], [0, 0, Number.NEGATIVE_INFINITY],
    [-1, 0, 0], [0, 0, 256], [1, 2], null, undefined, 'ffffff', { r: 255 },
    new Uint8Array(3), [0, 0, 0, 0], [255, 255, 255, 0.01], '0,0,0,0', { r: 0, g: 0, b: 0, a: 0 },
  ];
  for (const backgroundRgb of invalidBackgrounds) {
    const p = selectOpticalBlendPolicy({ backgroundRgb });
    assert.equal(p.ok, false, 'invalid background must fail closed: ' + String(backgroundRgb));
    assert.equal(p.blendMode, 'normal');
    assert.equal(p.contrastLc, 0);
    assert.equal(p.scrimAlpha, 0);
    assert.equal(p.scrimRgb, null);
    assert.equal(p.glow, false);
    assert.equal(p.tokens.hostBgRgb, null);
    assert.equal(p.tokens.hostInkRgb, null);
    assert.equal(p.tokens.hostOpticalBlendMode, 'normal');
    assert.equal(p.tokens.frameless, true);
    assert.equal(p.tokens.surface, 'transparent');
  }
  assert.equal(selectOpticalBlendPolicy({ backgroundRgb: [255, 255, 255] }).ok, true);
  assert.equal(selectOpticalBlendPolicy({ backgroundRgb: [255, 255, 255], inkRgb: [300, 0, 0] }).ok, false);
  assert.equal(selectOpticalBlendPolicy({ backgroundRgb: [Number.NaN, 0, 0] }).tokens.hostOpticalBlendMode, 'normal');

  const badColors: unknown[] = [
    [Number.NaN, 0, 0], [0, 0, 256], [-1, 0, 0], [0, 0], [0, 0, 0, 0], [255, 0, 0, 0.01],
    '0,0', '0,0,0,0', { r: 0, g: 0, b: 0, a: 0 }, { r: 0, g: 0, b: 0, alpha: 0 }, { r: 0, g: 0, b: 0, opacity: 0 },
  ];
  for (const value of badColors) {
    assert.equal(api.parseRgb(value), null, 'strict theme RGB must reject: ' + JSON.stringify(value));
    assert.equal(api.parseApcaRgb(value), null, 'APCA RGB must reject: ' + JSON.stringify(value));
  }
  assert.deepEqual(plain(api.parseRgb([1, 2, 3])), [1, 2, 3]);
  assert.deepEqual(plain(api.parseRgb('255, 255, 255')), [255, 255, 255]);
  assert.deepEqual(plain(api.parseApcaRgb([255, 255, 255])), [255, 255, 255]);
  assert.equal(api.parseApcaRgb([0, 0, 0, 0]), null, 'fully transparent RGBA is not opaque black');
  assert.equal(api.parseRgb([0, 0, 0, 0]), null);
});

test('extreme transparent background metadata and RGBA samples fail closed without throwing', () => {
  const api = createHostApi();
  for (const alphaMetadata of [
    { backgroundAlpha: 0 }, { backgroundAlpha: 0.01 }, { backgroundAlpha: 0.5 },
    { backgroundAlpha: Number.NaN }, { backgroundAlpha: Infinity }, { backgroundAlpha: -0.1 },
    { backgroundAlpha: 2 }, { backgroundAlpha: null }, { backgroundAlpha: '1' },
    { backgroundOpacity: 0 }, { backgroundOpacity: 0.99 }, { backgroundOpacity: 'opaque' },
  ]) {
    const p = selectOpticalBlendPolicy({ backgroundRgb: [255, 255, 255], ...alphaMetadata });
    assert.equal(p.ok, false, 'non-opaque alpha metadata must fail closed: ' + JSON.stringify(alphaMetadata));
    assert.equal(p.blendMode, 'normal');
    assert.equal(p.tokens.hostOpticalBlendMode, 'normal');
    assert.equal(p.scrimAlpha, 0);
    assert.equal(p.tokens.hostBgRgb, null);
  }
  const opaque = selectOpticalBlendPolicy({ backgroundRgb: [255, 255, 255], backgroundAlpha: 1 });
  assert.equal(opaque.ok, true);
  assert.equal(opaque.blendMode, 'multiply');
  assert.equal(deriveHostOpticalTheme([255, 255, 255], { backgroundAlpha: 0 }), null);
  assert.equal(deriveHostOpticalTheme([255, 255, 255], { backgroundOpacity: 0.99 }), null);
  assert.ok(deriveHostOpticalTheme([255, 255, 255]));
  assert.ok(deriveHostOpticalTheme([255, 255, 255], { backgroundAlpha: 1 }));

  const paintAlphaZero = {
    op: 'upsert', id: 'alpha-zero', rect: BOUNDS, kind: 'text', content: 'x',
    style: { backgroundRgb: [255, 255, 255], backgroundAlpha: 0 },
  };
  assert.equal(normalizePaintOpticalMetadata(paintAlphaZero as any), paintAlphaZero, 'non-opaque paint keeps exact input');
  const paintAlphaOne = {
    op: 'upsert', id: 'alpha-one', rect: BOUNDS, kind: 'text', content: 'x',
    style: { backgroundRgb: [255, 255, 255], backgroundAlpha: 1 },
  };
  const normalPaint = normalizePaintOpticalMetadata(paintAlphaOne as any) as Record<string, any>;
  assert.notEqual(normalPaint, paintAlphaOne);
  assert.equal(normalPaint.hostOpticalBlendMode, 'multiply');
  const patchAlphaZero = { id: 'patch-alpha-zero', hostBgRgb: [255, 255, 255], backgroundAlpha: 0 };
  assert.equal(normalizeLayoutSyncOpticalPatch(patchAlphaZero as any), patchAlphaZero);

  const goodSample = {
    rect: BOUNDS, marginPx: 32, backgroundRgb: [255, 255, 255], marginRgb: [250, 250, 250],
    contrast: 4, marginWhitespaceRatio: 0.9,
  };
  assert.deepEqual(plain(selectBackgroundSampleRgb(BOUNDS, [goodSample as any])), [250, 250, 250]);
  assert.equal(selectBackgroundSampleRgb(BOUNDS, [{ ...goodSample, backgroundAlpha: 0 }] as any), undefined);
  assert.equal(selectBackgroundSampleRgb(BOUNDS, [{ ...goodSample, backgroundOpacity: 0.8 }] as any), undefined);
  assert.equal(selectBackgroundSampleRgb(BOUNDS, [{ ...goodSample, backgroundRgb: [255, 255, 255, 0] }] as any), undefined);
  assert.deepEqual(plain(selectBackgroundSampleRgb(BOUNDS, [{ ...goodSample, backgroundAlpha: 1 }] as any)), [250, 250, 250]);
});

test('missing visual-sample metadata is skipped fail-closed and a valid opaque sample is still selected', () => {
  const api = createHostApi();
  const goodSample = {
    rect: BOUNDS, marginPx: 32, backgroundRgb: [255, 255, 255], marginRgb: [250, 250, 250],
    contrast: 4, marginWhitespaceRatio: 0.9,
  };
  const malformedSamples: any[] = [
    null, undefined, {}, { rect: BOUNDS },
    { rect: null, backgroundRgb: [255, 255, 255], marginRgb: [250, 250, 250], marginWhitespaceRatio: 0.9 },
    { rect: { x: 0, y: 0, width: 10 }, backgroundRgb: [255, 255, 255], marginRgb: [250, 250, 250], marginWhitespaceRatio: 0.9 },
    { rect: BOUNDS, backgroundRgb: [255, 255, 255], marginRgb: [250, 250, 250] },
    { rect: BOUNDS, backgroundRgb: [255, 255, 255], marginRgb: [250, 250, 250], marginWhitespaceRatio: Number.NaN },
    { rect: BOUNDS, backgroundRgb: [255, 255, 255], marginRgb: [250, 250, 250], marginWhitespaceRatio: 2 },
    { rect: BOUNDS, backgroundRgb: [255, 255, 255], marginRgb: [250, 250, 250], marginWhitespaceRatio: 0.9, backgroundAlpha: 0 },
  ];
  for (const sample of malformedSamples) {
    assert.doesNotThrow(() => selectBackgroundSampleRgb(BOUNDS, [sample]));
    assert.equal(selectBackgroundSampleRgb(BOUNDS, [sample]), undefined, 'malformed sample must be skipped');
  }
  assert.equal(selectBackgroundSampleRgb(BOUNDS, []), undefined);
  assert.equal(selectBackgroundSampleRgb(BOUNDS, null as any), undefined);
  assert.equal(selectBackgroundSampleRgb(null as any, [goodSample as any]), undefined);
  assert.deepEqual(plain(selectBackgroundSampleRgb(BOUNDS, [null as any, goodSample as any])), [250, 250, 250]);

  assert.equal(selectOpticalBlendPolicy({}).ok, false);
  assert.equal(selectOpticalBlendPolicy({ backgroundRgb: [255, 255, 255] }).ok, true);
  assert.deepEqual(plain(api.resolveHostThemePatch(null)), { rgb: null, polarity: null });
  assert.deepEqual(plain(api.resolveHostThemePatch({})), { rgb: null, polarity: null });
  assert.deepEqual(plain(api.resolveHostThemePatch({ hostBgRgb: [255, 255, 255], hostPolarity: 'neon' })), { rgb: [255, 255, 255], polarity: 'light' });
  assert.deepEqual(plain(api.resolveHostThemePatch({ hostBgRgb: [0, 0, 0], hostPolarity: 'neon' })), { rgb: [0, 0, 0], polarity: 'dark' });
  assert.equal(api.validHostPolarity('neon'), null);
  assert.deepEqual(plain(api.resolveHostApcaThemePatch(undefined)), { inkRgb: null, contrastLc: null, scrimRgb: null, scrimAlpha: 0, blendMode: null });
  assert.deepEqual(plain(api.hostThemeSource(null)), {});
  assert.equal('hostOpticalBlendMode' in api.hostThemeSource({ id: 'plain' }), false);
});

// ---------------------------------------------------------------------------
// Missing sample signal, malformed flags, illegal blend-mode gates, token sanitizer.
// ---------------------------------------------------------------------------

test('bare blend modes and malformed flags fail closed; mapApcaInkTokens sanitizer drops malformed policy data', () => {
  const api = createHostApi();
  assert.equal(api.effectiveHostOpticalBlendMode({}, 'overlay'), 'normal');
  assert.equal(api.effectiveHostOpticalBlendMode({}, 'screen'), 'screen');
  assert.deepEqual(plain(api.hostApcaCssVariables({ blendMode: 'screen' })), {}, 'a mode without ink/scrim/contrast metadata must not emit');
  assert.deepEqual(plain(api.hostApcaCssVariables({ blendMode: 'normal' })), {});
  const withInk = api.hostApcaCssVariables({ inkRgb: [0, 0, 0], blendMode: 'screen' });
  assert.equal(withInk['--l1-optical-blend-mode'], 'screen', 'partial snapshots with bottom ink remain usable');
  const style = createStyleSpy();
  style.setProperty('--l1-optical-blend-mode', 'screen');
  api.applyHostApcaThemeVars(style, { blendMode: 'screen' });
  assert.equal(style.values.size, 0, 'blend-only snapshot clears stale variables instead of emitting a mode');

  const forcedInvalid = selectOpticalBlendPolicy({ backgroundRgb: [255, 255, 255], forcedColors: 'yes' as any });
  assert.equal(forcedInvalid.forcedColors, true);
  assert.equal(forcedInvalid.blendMode, 'normal');
  assert.equal(forcedInvalid.scrimAlpha, 0);
  assert.equal(forcedInvalid.tokens.hostOpticalBlendMode, 'normal');
  assert.equal(forcedInvalid.tokens.hostForcedColors, true);
  assert.equal(forcedInvalid.tokens.hostSystemInkColor, 'CanvasText');
  const reducedInvalid = selectOpticalBlendPolicy({ backgroundRgb: [0, 0, 0], reducedMotion: 'yes' as any });
  assert.equal(reducedInvalid.reducedMotion, true);
  assert.equal(reducedInvalid.glow, false);
  assert.equal(reducedInvalid.tokens.hostMotion, 'none');
  assert.equal(chooseOpticalBlendMode([255, 255, 255], [0, 0, 0], { forcedColors: 'yes' as any }), 'normal');

  const source = selectOpticalBlendPolicy({ backgroundRgb: [128, 128, 128] });
  const sanitized = mapApcaInkTokens({
    ...source,
    backgroundRgb: [Number.NaN, 0, 0] as any,
    inkRgb: [Number.NaN, 0, 0] as any,
    contrastLc: Number.NaN,
    blendMode: 'overlay' as any,
    polarity: 'dark',
    glow: true,
  });
  assert.equal(sanitized.hostBgRgb, null);
  assert.equal(sanitized.hostInkRgb, null);
  assert.equal(sanitized.hostPolarity, null);
  assert.equal(sanitized.hostContrastLc, 0);
  assert.equal(sanitized.hostOpticalBlendMode, 'normal');
  assert.equal(sanitized.hostGlow, false);
  assert.equal('hostScrimRgb' in sanitized, false);
  assert.equal(sanitized.frameless, true);
  assert.equal(sanitized.surface, 'transparent');
  assert.equal(sanitized.border, 'none');
  assert.equal(sanitized.boxShadow, 'none');
  assert.equal(sanitized.backdropFilter, 'none');

  const explicitBogus = mapApcaInkTokens({ ...source, blendMode: 'overlay' as any });
  assert.equal(explicitBogus.hostOpticalBlendMode, 'normal');
  assert.deepEqual(explicitBogus.hostBgRgb, source.backgroundRgb);
  const safeSource = api.hostThemeSource({ hostInkRgb: [0, 0, 0], hostContrastLc: 80, hostOpticalBlendMode: 'overlay' });
  assert.equal(safeSource.hostOpticalBlendMode, 'normal');
  const safeVars = api.hostApcaCssVariables(api.resolveHostApcaThemePatch(safeSource));
  assert.equal(safeVars['--l1-optical-blend-mode'], 'normal');
  assert.equal(api.parseApcaAlpha(0.9), DEFAULT_SCRIM_MAX_ALPHA, 'alpha still clamps to translucent cap');
});

test('frameless optical tokens and blend-target CSS stay borderless/background-free with no focus stealing', () => {
  for (const backgroundRgb of [[255, 255, 255], [0, 0, 0], [128, 128, 128], [255, 64, 0]]) {
    const p = selectOpticalBlendPolicy({ backgroundRgb });
    assert.equal(p.tokens.frameless, true);
    assert.equal(p.tokens.surface, 'transparent');
    assert.equal(p.tokens.border, 'none');
    assert.equal(p.tokens.boxShadow, 'none');
    assert.equal(p.tokens.backdropFilter, 'none');
    assert.ok(OPTICAL_BLEND_MODES.includes(p.blendMode));
  }
  const target = '.l1-figure,\n.l1-visual-citation,\n.l1-math,\n.l1-math-inline,\n.l1-ink-block {\n  mix-blend-mode: var(--l1-optical-blend-mode, normal);\n}';
  assert.ok(hostCss.includes(target));
  const open = hostCss.indexOf('{', hostCss.indexOf(target));
  let depth = 0;
  let block = '';
  for (let i = open; i < hostCss.length; i += 1) {
    if (hostCss[i] === '{') depth += 1;
    else if (hostCss[i] === '}') {
      depth -= 1;
      if (depth === 0) { block = hostCss.slice(open + 1, i); break; }
    }
  }
  for (const forbidden of ['background', 'border', 'box-shadow', 'backdrop-filter', 'position', 'z-index']) {
    assert.equal(block.includes(forbidden), false, 'optical blend target must not add chrome: ' + forbidden);
  }
  assert.ok(hostCss.includes('--l1-optical-blend-mode: normal;'));
  assert.doesNotMatch(hostJs, /\.focus\s*\(/);
  assert.doesNotThrow(() => new vm.Script(hostJs, { filename: 'host.js' }));
});
