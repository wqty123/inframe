import assert from 'node:assert/strict';
import test from 'node:test';
import {
  APCA_BODY_TEXT_TARGET_LC,
  APCA_LARGE_TEXT_TARGET_LC,
  APCA_VERSION,
  DEFAULT_SCRIM_MAX_ALPHA,
  HIGH_SATURATION_THRESHOLD,
  OPTICAL_BLEND_MODES,
  SRGB_LINEAR_THRESHOLD,
  adaptiveScrimAlpha,
  apcaContrast,
  apcaContrastFromLuminance,
  apcaSrgbY,
  blendSrgb,
  chooseOpticalBlendMode,
  mapApcaInkTokens,
  polarityForSrgb,
  relativeLuminance,
  rgbSaturation,
  scrimPlanForInk,
  selectOpticalBlendPolicy,
  srgbChannelToLinear,
  suggestInkAndScrim,
  suggestInkRgb,
  tryAdaptiveScrimAlpha,
} from '../src/optical-blend-policy.js';
import type { OpticalBlendMode, OpticalBlendPolicy, RgbTuple } from '../src/optical-blend-policy.js';

function close(actual: number, expected: number, tolerance = 0.01): void {
  assert.ok(Math.abs(actual - expected) <= tolerance, 'expected ' + expected + ' +/- ' + tolerance + ', got ' + actual);
}

function policy(backgroundRgb: unknown, extra: Record<string, unknown> = {}): OpticalBlendPolicy {
  return selectOpticalBlendPolicy({ backgroundRgb, ...extra });
}

test('APCA 0.1.9 reference vectors, sRGB luminance and polarity match bg_sampler.rs', () => {
  assert.equal(APCA_VERSION, '0.1.9');
  close(apcaContrast([0x88, 0x88, 0x88], [255, 255, 255]), 63.05647);
  close(apcaContrast([255, 255, 255], [0x88, 0x88, 0x88]), -68.54146);
  close(apcaContrast([0x11, 0x22, 0x33], [0xdd, 0xee, 0xff]), 91.66831);
  close(apcaContrast([0xdd, 0xee, 0xff], [0x11, 0x22, 0x33]), -93.06770);
  close(apcaContrast([0, 0, 0], [255, 255, 255]), 106.04067);
  close(apcaContrast([255, 255, 255], [0, 0, 0]), -107.88473);
  assert.equal(apcaContrast([1, 2, 3], [1, 2, 3]), 0);
  assert.equal(apcaContrast([255, 255, 255], [255, 255, 255]), 0);
  close(apcaSrgbY([255, 255, 255]), 1, 1e-6);
  assert.equal(apcaSrgbY([0, 0, 0]), 0);

  close(relativeLuminance([255, 255, 255]), 1, 1e-6);
  assert.equal(relativeLuminance([0, 0, 0]), 0);
  close(relativeLuminance([255, 0, 0]), 0.2126, 1e-6);
  close(relativeLuminance([0, 255, 0]), 0.7152, 1e-6);
  close(relativeLuminance([0, 0, 255]), 0.0722, 1e-6);
  close(relativeLuminance([128, 128, 128]), 0.2158605, 1e-5);
  close(srgbChannelToLinear(SRGB_LINEAR_THRESHOLD), SRGB_LINEAR_THRESHOLD / 12.92, 1e-7);
  assert.equal(polarityForSrgb([190, 190, 190]), 'dark');
  assert.equal(polarityForSrgb([191, 191, 191]), 'light');
  assert.equal(rgbSaturation([128, 128, 128]), 0);
  assert.equal(rgbSaturation([255, 128, 0]), 1);
  assert.equal(apcaContrastFromLuminance(Number.NaN, 0.5), 0);
  assert.equal(apcaContrastFromLuminance(0.5, 0.5001), 0);
  assert.equal(apcaContrastFromLuminance(-0.01, 0.5), 0);
  assert.equal(apcaContrastFromLuminance(0.5, 1.11), 0);
});

test('light background chooses dark ink + multiply and emits borderless scrim-free tokens', () => {
  const white = policy([255, 255, 255]);
  assert.equal(white.ok, true);
  assert.deepEqual(white.backgroundRgb, [255, 255, 255]);
  assert.deepEqual(white.inkRgb, [0, 0, 0]);
  assert.equal(white.inkSuggested, true);
  assert.equal(white.polarity, 'light');
  assert.equal(white.blendMode, 'multiply');
  assert.equal(white.initialContrastLc, white.contrastLc);
  assert.equal(white.meetsTarget, true);
  assert.equal(white.lowContrast, false);
  assert.equal(white.scrimAlpha, 0);
  assert.equal(white.scrimRgb, null);
  assert.equal(white.adaptiveScrim, false);
  assert.equal(white.scrimReason, 'none');
  assert.equal(white.glow, false);
  assert.equal(white.saturation, 0);
  assert.equal(white.highSaturation, false);
  assert.equal('hostScrimAlpha' in white.tokens, false);
  assert.equal('hostScrimRgb' in white.tokens, false);

  const custom = policy([244, 239, 226], { inkRgb: [22, 28, 38] });
  assert.equal(custom.ok, true);
  assert.equal(custom.inkSuggested, false);
  assert.deepEqual(custom.inkRgb, [22, 28, 38]);
  assert.equal(custom.polarity, 'light');
  assert.equal(custom.blendMode, 'multiply');
  assert.equal(custom.scrimAlpha, 0);
  assert.equal(custom.meetsTarget, true);
  assert.ok(custom.contrastLc > 0);
  assert.equal(chooseOpticalBlendMode([255, 255, 255], [0, 0, 0]), 'multiply');
  assert.deepEqual([...OPTICAL_BLEND_MODES], ['multiply', 'screen', 'normal']);
});

test('dark background chooses light ink + screen; reducedMotion and forcedColors degrade cleanly', () => {
  const black = policy([0, 0, 0]);
  assert.equal(black.ok, true);
  assert.deepEqual(black.inkRgb, [255, 255, 255]);
  assert.equal(black.polarity, 'dark');
  assert.equal(black.blendMode, 'screen');
  assert.equal(black.glow, true);
  assert.ok(black.contrastLc < -100);
  assert.equal(black.meetsTarget, true);
  assert.equal(black.scrimAlpha, 0);
  assert.equal(black.tokens.hostOpticalBlendMode, 'screen');
  assert.equal(black.tokens.hostGlow, true);
  assert.equal(black.tokens.hostMotion, 'full');
  assert.equal(chooseOpticalBlendMode([0, 0, 0], [255, 255, 255]), 'screen');

  const still = policy([0, 0, 0], { reducedMotion: true });
  assert.equal(still.blendMode, 'screen', 'static optical blend is not motion');
  assert.equal(still.glow, false);
  assert.equal(still.tokens.hostMotion, 'none');
  assert.equal(still.tokens.hostGlow, false);
  assert.equal(still.meetsTarget, true);

  const forced = policy([0, 0, 0], { forcedColors: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.blendMode, 'normal');
  assert.equal(forced.glow, false);
  assert.equal(forced.scrimAlpha, 0);
  assert.equal(forced.scrimRgb, null);
  assert.equal(forced.tokens.hostForcedColors, true);
  assert.equal(forced.tokens.hostOpticalBlendMode, 'normal');
  assert.equal(forced.tokens.hostSystemInkColor, 'CanvasText');
  assert.equal(forced.tokens.hostSystemSurfaceColor, 'Canvas');
  assert.equal(forced.tokens.hostSystemSelectionColor, 'Highlight');
  assert.equal(forced.tokens.hostMotion, 'full');
  assert.equal(chooseOpticalBlendMode([0, 0, 0], [255, 255, 255], { forcedColors: true }), 'normal');

  const both = policy([0, 0, 0], { reducedMotion: true, forcedColors: true });
  assert.equal(both.blendMode, 'normal');
  assert.equal(both.tokens.hostMotion, 'none');
  assert.equal(both.tokens.hostForcedColors, true);
  assert.equal(both.glow, false);
});

test('mid-gray low contrast gets the minimal adaptive scrim alpha', () => {
  const gray = policy([128, 128, 128]);
  assert.equal(gray.ok, true);
  assert.deepEqual(gray.inkRgb, [255, 255, 255]);
  assert.equal(gray.polarity, 'dark');
  assert.equal(gray.blendMode, 'screen');
  assert.equal(gray.lowContrast, true);
  assert.equal(gray.highSaturation, false);
  assert.equal(gray.adaptiveScrim, true);
  assert.equal(gray.scrimReason, 'low-contrast');
  assert.deepEqual(gray.scrimRgb, [0, 0, 0]);
  close(gray.scrimAlpha, 0.0434, 0.001);
  assert.ok(gray.scrimAlpha > 0 && gray.scrimAlpha <= DEFAULT_SCRIM_MAX_ALPHA);
  assert.ok(gray.meetsTarget);
  assert.ok(Math.abs(gray.contrastLc) >= 75 - 1e-3);
  assert.equal(gray.tokens.hostScrimAlpha, gray.scrimAlpha);
  assert.deepEqual(gray.tokens.hostScrimRgb, [0, 0, 0]);

  close(adaptiveScrimAlpha([255, 255, 255], [128, 128, 128], 75), 0.0434, 0.001);
  assert.equal(
    adaptiveScrimAlpha([255, 255, 255], [128, 128, 128], 75),
    tryAdaptiveScrimAlpha([255, 255, 255], [128, 128, 128], 75, 0.55),
  );
  const large = policy([128, 128, 128], { targetLc: APCA_LARGE_TEXT_TARGET_LC });
  assert.equal(large.targetLc, 60);
  assert.equal(large.meetsTarget, true);
  assert.ok(large.scrimAlpha <= gray.scrimAlpha);
  assert.equal(large.tokens.hostContrastTargetLc, 60);
  assert.equal(APCA_BODY_TEXT_TARGET_LC, 75);
});

test('high-saturation boundaries match bg_sampler ink choices and use adaptive scrim alpha', () => {
  const cases: Array<{ background: RgbTuple; ink: RgbTuple; needsScrim: boolean }> = [
    { background: [255, 0, 0], ink: [255, 255, 255], needsScrim: true },
    { background: [0, 255, 0], ink: [0, 0, 0], needsScrim: false },
    { background: [0, 0, 255], ink: [255, 255, 255], needsScrim: false },
    { background: [255, 255, 0], ink: [0, 0, 0], needsScrim: false },
    { background: [0, 255, 255], ink: [0, 0, 0], needsScrim: false },
    { background: [255, 0, 255], ink: [255, 255, 255], needsScrim: true },
    { background: [255, 128, 0], ink: [255, 255, 255], needsScrim: true },
  ];
  for (const entry of cases) {
    const p = policy(entry.background);
    assert.equal(p.ok, true);
    assert.deepEqual(p.inkRgb, entry.ink, 'ink for ' + JSON.stringify(entry.background));
    assert.equal(p.highSaturation, true);
    assert.ok(p.saturation >= HIGH_SATURATION_THRESHOLD);
    assert.equal(p.meetsTarget, true);
    assert.ok(Math.abs(p.contrastLc) >= APCA_BODY_TEXT_TARGET_LC - 1e-3);
    assert.ok(p.scrimAlpha >= 0 && p.scrimAlpha <= DEFAULT_SCRIM_MAX_ALPHA);
    if (entry.needsScrim) {
      assert.ok(p.scrimAlpha > 0, 'expected adaptive scrim for ' + JSON.stringify(entry.background));
      assert.equal(p.scrimReason, 'high-saturation');
      assert.equal(p.adaptiveScrim, true);
      assert.notDeepEqual(p.scrimRgb, p.inkRgb);
    } else {
      assert.equal(p.scrimAlpha, 0);
      assert.equal(p.scrimReason, 'none');
      assert.equal(p.adaptiveScrim, false);
    }
    const sign: OpticalBlendMode = p.contrastLc < 0 ? 'screen' : 'multiply';
    assert.equal(p.blendMode, sign);
  }
});

test('custom ink uses scrimPlanForInk semantics; larger-text targets never use more alpha', () => {
  const light = policy([255, 128, 0], { inkRgb: [242, 247, 255] });
  assert.equal(light.ok, true);
  assert.equal(light.inkSuggested, false);
  assert.deepEqual(light.inkRgb, [242, 247, 255]);
  assert.ok(light.scrimAlpha > 0 && light.scrimAlpha <= DEFAULT_SCRIM_MAX_ALPHA);
  assert.equal(light.meetsTarget, true);
  assert.ok(light.contrastLc < 0);
  assert.deepEqual(light.scrimRgb, [0, 0, 0]);
  assert.equal(light.polarity, 'dark');
  assert.equal(light.blendMode, 'screen');
  assert.equal(light.scrimReason, 'high-saturation');

  const clean = policy([255, 255, 255], { inkRgb: [22, 28, 38] });
  assert.equal(clean.scrimAlpha, 0);
  assert.equal(clean.scrimRgb, null);
  assert.equal(clean.meetsTarget, true);
  assert.ok(clean.contrastLc > 0);
  assert.deepEqual(clean.inkRgb, [22, 28, 38]);

  const plan = scrimPlanForInk([128, 128, 128], [255, 255, 255], APCA_BODY_TEXT_TARGET_LC);
  assert.ok(plan);
  assert.equal(plan.meetsTarget, true);
  assert.ok(plan.scrimAlpha > 0);
  assert.ok(Math.abs(plan.contrastLc) >= APCA_BODY_TEXT_TARGET_LC - 1e-3);
  assert.equal(plan.targetLc, 75);
  assert.equal(scrimPlanForInk([255, 255, 255], [0, 0, 0])?.scrimAlpha, 0);
  assert.equal(scrimPlanForInk([128, 128, 128], [255, 255, 255], 60)!.scrimAlpha <= plan.scrimAlpha, true);
  assert.deepEqual(suggestInkRgb([255, 255, 255]), [0, 0, 0]);
  assert.deepEqual(suggestInkRgb([0, 0, 0]), [255, 255, 255]);
  const suggested = suggestInkAndScrim([128, 128, 128], 75);
  assert.ok(suggested);
  assert.equal(suggested.inkRgb[0], 255);
});

test('scrim options clamp alpha to the translucent cap and never mark an unreachable target met', () => {
  const cap0 = policy([128, 128, 128], { maxScrimAlpha: 0 });
  assert.equal(cap0.scrimAlpha, 0);
  assert.equal(cap0.scrimRgb, null);
  assert.equal(cap0.meetsTarget, false);
  assert.equal(cap0.adaptiveScrim, false);
  assert.equal(cap0.contrastLc, cap0.initialContrastLc);
  assert.equal(cap0.scrimReason, 'none');

  const capSmall = policy([128, 128, 128], { maxScrimAlpha: 0.02 });
  assert.equal(capSmall.scrimAlpha, 0.02);
  assert.equal(capSmall.meetsTarget, false);
  assert.deepEqual(capSmall.scrimRgb, [0, 0, 0]);
  assert.ok(capSmall.adaptiveScrim);

  const capTooBig = policy([128, 128, 128], { maxScrimAlpha: 2 });
  assert.ok(capTooBig.scrimAlpha <= DEFAULT_SCRIM_MAX_ALPHA);
  assert.equal(capTooBig.meetsTarget, true);
  const capNaN = policy([128, 128, 128], { maxScrimAlpha: Number.NaN });
  assert.equal(capNaN.scrimAlpha, capTooBig.scrimAlpha);

  const impossible = policy([128, 128, 128], { targetLc: 1000 });
  assert.equal(impossible.meetsTarget, false);
  assert.ok(impossible.scrimAlpha <= DEFAULT_SCRIM_MAX_ALPHA);
  assert.ok(impossible.scrimAlpha > 0);

  const invalidTarget = policy([128, 128, 128], { targetLc: Number.NaN });
  assert.equal(invalidTarget.targetLc, 75);
  assert.equal(invalidTarget.scrimAlpha, capTooBig.scrimAlpha);
});

test('mapApcaInkTokens is frameless and mirrors the policy; scrim tokens appear only when used', () => {
  const white = policy([255, 255, 255]);
  const gray = policy([128, 128, 128]);
  const red = policy([255, 0, 0]);
  const forced = policy([0, 0, 0], { forcedColors: true });
  const invalid = selectOpticalBlendPolicy({ backgroundRgb: [Number.NaN, 0, 0] });
  for (const p of [white, gray, red, forced, invalid]) {
    assert.deepEqual(mapApcaInkTokens(p), p.tokens);
    assert.equal(p.tokens.frameless, true);
    assert.equal(p.tokens.surface, 'transparent');
    assert.equal(p.tokens.border, 'none');
    assert.equal(p.tokens.boxShadow, 'none');
    assert.equal(p.tokens.backdropFilter, 'none');
    assert.equal(p.tokens.hostOpticalBlendMode, p.blendMode);
    assert.equal(p.tokens.hostGlow, p.glow);
    assert.equal(p.tokens.hostMotion, p.reducedMotion ? 'none' : 'full');
    assert.equal(p.tokens.hostForcedColors, p.forcedColors);
    assert.equal(p.tokens.hostContrastLc, p.contrastLc);
    assert.equal(p.tokens.hostContrastTargetLc, p.targetLc);
    assert.equal(p.tokens.hostBgRgb, p.backgroundRgb);
    assert.equal(p.tokens.hostInkRgb, p.inkRgb);
    assert.equal('hostScrimAlpha' in p.tokens, p.scrimAlpha > 0);
    assert.equal('hostScrimRgb' in p.tokens, p.scrimAlpha > 0);
  }
  assert.equal(white.tokens.hostPolarity, 'light');
  assert.equal(gray.tokens.hostScrimAlpha, gray.scrimAlpha);
  assert.deepEqual(red.tokens.hostScrimRgb, red.scrimRgb);
  assert.equal(forced.tokens.hostSystemInkColor, 'CanvasText');
  assert.equal(invalid.tokens.hostBgRgb, null);
  assert.equal(invalid.tokens.hostInkRgb, null);
});

test('invalid, NaN, infinite or out-of-range sRGB inputs fail open without throwing', () => {
  const invalidBackgrounds: unknown[] = [
    [Number.NaN, 0, 0],
    [0, Number.POSITIVE_INFINITY, 0],
    [0, 0, Number.NEGATIVE_INFINITY],
    [-1, 0, 0],
    [0, 0, 256],
    [1, 2],
    null,
    undefined,
    'ffffff',
    { r: 255 },
    new Uint8Array(3),
  ];
  for (const backgroundRgb of invalidBackgrounds) {
    let p: OpticalBlendPolicy | undefined;
    assert.doesNotThrow(() => { p = selectOpticalBlendPolicy({ backgroundRgb }); });
    assert.ok(p);
    assert.equal(p.ok, false);
    assert.equal(p.blendMode, 'normal');
    assert.equal(p.initialContrastLc, 0);
    assert.equal(p.contrastLc, 0);
    assert.equal(p.scrimAlpha, 0);
    assert.equal(p.scrimRgb, null);
    assert.equal(p.meetsTarget, false);
    assert.equal(p.glow, false);
    assert.equal(p.tokens.frameless, true);
    assert.equal(p.tokens.surface, 'transparent');
    assert.equal(p.tokens.border, 'none');
    assert.equal(p.tokens.hostOpticalBlendMode, 'normal');
  }
  for (const rawInput of [null, undefined, 'x', 7, [255, 255, 255]]) {
    assert.equal(selectOpticalBlendPolicy(rawInput).ok, false, 'raw non-object input must fail open');
  }
  assert.equal(selectOpticalBlendPolicy({ backgroundRgb: [255, 255, 255] }).ok, true);
  assert.equal(policy([255, 255, 255], { inkRgb: [Number.NaN, 0, 0] }).ok, false);
  assert.equal(policy([255, 255, 255], { inkRgb: 'white' }).ok, false);
  assert.equal(policy([255, 255, 255], { inkRgb: [300, 0, 0] }).ok, false);
  assert.equal(policy([255, 255, 255], { inkRgb: null }).ok, true);

  assert.equal(apcaContrast([Number.NaN, 0, 0], [255, 255, 255]), 0);
  assert.equal(apcaSrgbY('bad'), 0);
  assert.equal(relativeLuminance(null), 0);
  assert.equal(polarityForSrgb('bad'), null);
  assert.equal(rgbSaturation(null), 0);
  assert.deepEqual(blendSrgb([10, 20, 30], [0, 0, 0], Number.NaN), [10, 20, 30]);
  assert.deepEqual(blendSrgb([10, 20, 30], [0, 0, 0], -1), [10, 20, 30]);
  assert.deepEqual(blendSrgb([10, 20, 30], [0, 0, 0], 2), [0, 0, 0]);
  assert.equal(tryAdaptiveScrimAlpha([255, 255, 255], [128, 128, 128], Number.NaN, 0.55), null);
  assert.equal(tryAdaptiveScrimAlpha([255, 255, 255], [128, 128, 128], 75, Number.NaN), null);
  assert.equal(adaptiveScrimAlpha([255, 255, 255], [128, 128, 128], Number.NaN), 0);
  assert.equal(suggestInkAndScrim([Number.NaN, 0, 0]), null);
  assert.equal(scrimPlanForInk([Number.NaN, 0, 0], [0, 0, 0]), null);
  assert.equal(chooseOpticalBlendMode('bad', 'bad'), 'normal');
});
