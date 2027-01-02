import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  SPATIAL_INK_LUMINANCE_SWITCH,
  SPATIAL_INK_ON_DARK_BG_HEX,
  SPATIAL_INK_ON_LIGHT_BG_HEX,
  SPATIAL_INK_PURE_LINE_CHROME,
  planMicroInputBarPureLinePresentation,
  relativeLuminance,
  spatialInkPaletteForBackground,
} from '../src/index.js';

const hostCss = readFileSync(new URL('../../../native/win-layer1/assets/l1-host/host.css', import.meta.url), 'utf8');
const hostJs = readFileSync(new URL('../../../native/win-layer1/assets/l1-host/host.js', import.meta.url), 'utf8');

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

test('spatial ink pure contrast switches at the white/#0a0a0a WCAG luminance crossover', () => {
  assert.ok(Number.isFinite(SPATIAL_INK_LUMINANCE_SWITCH));
  assert.ok(Math.abs(SPATIAL_INK_LUMINANCE_SWITCH - (Math.sqrt(1.05 * (relativeLuminance([10, 10, 10]) + 0.05)) - 0.05)) < 1e-12);
  assert.ok(relativeLuminance([119, 119, 119]) < SPATIAL_INK_LUMINANCE_SWITCH);
  assert.ok(relativeLuminance([120, 120, 120]) > SPATIAL_INK_LUMINANCE_SWITCH);
  assert.ok(SPATIAL_INK_LUMINANCE_SWITCH < 0.52, 'spatial ink switch is contrast-derived, not the 0.52 panel polarity threshold');

  const dark = spatialInkPaletteForBackground([11, 18, 32]);
  assert.ok(dark);
  assert.equal(dark.backgroundPolarity, 'dark');
  assert.deepEqual(dark.inkRgb, [255, 255, 255]);
  assert.equal(dark.inkHex, SPATIAL_INK_ON_DARK_BG_HEX);
  assert.equal(dark.inkCss, 'rgb(255, 255, 255)');
  assert.deepEqual(dark.underlineRgb, [255, 255, 255]);
  assert.equal(dark.underlineCss, 'rgb(255, 255, 255)');
  assert.equal(dark.contrast?.ok, true);
  assert.equal(dark.contrast?.strategy, 'foreground_only');
  assert.ok(dark.contrastRatio > 17, 'dark pure-white contrast ratio: ' + dark.contrastRatio);

  const light = spatialInkPaletteForBackground([246, 249, 253]);
  assert.ok(light);
  assert.equal(light.backgroundPolarity, 'light');
  assert.deepEqual(light.inkRgb, [10, 10, 10]);
  assert.equal(light.inkHex, SPATIAL_INK_ON_LIGHT_BG_HEX);
  assert.equal(light.inkCss, 'rgb(10, 10, 10)');
  assert.deepEqual(light.underlineRgb, [10, 10, 10]);
  assert.equal(light.underlineCss, 'rgb(10, 10, 10)');
  assert.equal(light.contrast?.ok, true);
  assert.equal(light.contrast?.strategy, 'foreground_only');
  assert.ok(light.contrastRatio > 17, 'light near-black contrast ratio: ' + light.contrastRatio);

  const justBelow = spatialInkPaletteForBackground([119, 119, 119]);
  const justAbove = spatialInkPaletteForBackground([120, 120, 120]);
  assert.ok(justBelow && justAbove);
  assert.equal(justBelow.backgroundPolarity, 'dark');
  assert.deepEqual(justBelow.inkRgb, [255, 255, 255]);
  assert.equal(justAbove.backgroundPolarity, 'light');
  assert.deepEqual(justAbove.inkRgb, [10, 10, 10]);
  assert.equal(spatialInkPaletteForBackground(null), null);
  assert.equal(spatialInkPaletteForBackground([NaN, 0, 0]), null);
  assert.equal(SPATIAL_INK_PURE_LINE_CHROME.borderTopWidth, 0);
  assert.equal(SPATIAL_INK_PURE_LINE_CHROME.borderBottomWidth, 1);
  assert.equal(SPATIAL_INK_PURE_LINE_CHROME.boxShadow, 'none');
  assert.equal(SPATIAL_INK_PURE_LINE_CHROME.backgroundColor, 'transparent');
});

test('micro_input_bar presentation contract is text plus a single pure bottom hairline', () => {
  const surface = planMicroInputBarPureLinePresentation([11, 18, 32]);
  assert.ok(surface);
  assert.equal(surface.protocol, 'newtype.micro_input_bar.pure-line.v1');
  assert.equal(surface.className, 'l1-micro-input-bar');
  assert.equal(surface.palette.inkHex, '#ffffff');
  assert.equal(surface.attributes['data-l1-micro-input-bar'], '1');
  assert.equal(surface.attributes['data-spatial-ink-pure-line'], '1');
  assert.equal(surface.chrome.borderTopWidth, 0);
  assert.equal(surface.chrome.borderBottomWidth, 1);
  for (const token of ['background:transparent', 'border:0', 'border-bottom:1px solid rgb(255, 255, 255)', 'border-radius:0', 'box-shadow:none', 'outline:none', 'color:rgb(255, 255, 255)', 'text-shadow:none']) {
    assert.ok(surface.styleText.includes(token), 'micro-input contract missing ' + token);
  }
  const light = planMicroInputBarPureLinePresentation([246, 249, 253]);
  assert.ok(light);
  assert.equal(light.palette.inkHex, '#0a0a0a');
  assert.ok(light.styleText.includes('border-bottom:1px solid rgb(10, 10, 10)'));
  assert.equal(planMicroInputBarPureLinePresentation('white'), null);
});

test('host CSS removes every Spatial Ink / feedback / micro input box chrome and keeps one pure underline', () => {
  assert.ok(hostCss.includes('--l1-spatial-ink-rgb: 255, 255, 255;'));
  assert.ok(hostCss.includes('--l1-spatial-ink-rgb: 10, 10, 10;'));
  const ink = cssBlock('.l1-ink-block');
  for (const token of [
    'background: transparent;', 'border: 0;', 'border-bottom: 1px solid rgb(var(--l1-spatial-ink-rgb, var(--l1-apca-ink-rgb, var(--l1-ink-rgb))));',
    'border-radius: 0;', 'box-shadow: none;', 'outline: none;', 'outline-width: 0;', 'outline-offset: 0;', 'text-shadow: none;',
  ]) assert.ok(ink.includes(token), 'missing .l1-ink-block pure-line token: ' + token);
  assert.equal(ink.includes('border-top'), false);
  assert.equal(ink.includes('border-left'), false);
  assert.equal(ink.includes('border-right'), false);
  for (const line of ink.split('\n')) {
    const token = line.trim();
    if (token.startsWith('text-shadow:')) assert.equal(token, 'text-shadow: none;', 'no text-shadow halo allowed');
  }

  const feedback = cssBlock('.l1-spatial-feedback input');
  for (const token of [
    '-webkit-appearance: none;', 'appearance: none;', 'background: transparent;', 'border: 0;',
    'border-bottom: 1px solid rgb(var(--l1-spatial-ink-rgb, var(--l1-apca-ink-rgb, var(--l1-ink-rgb))));',
    'border-radius: 0;', 'outline: none;', 'outline-width: 0;', 'outline-offset: 0;', 'box-shadow: none;', 'text-shadow: none;',
  ]) assert.ok(feedback.includes(token), 'missing .l1-spatial-feedback input pure-line token: ' + token);
  for (const line of feedback.split('\n')) {
    const token = line.trim();
    if (token.startsWith('text-shadow:')) assert.equal(token, 'text-shadow: none;', 'no text-shadow halo allowed');
  }
  assert.ok(hostCss.includes('.l1-spatial-feedback input::placeholder { color: rgb(var(--l1-spatial-ink-rgb, var(--l1-apca-ink-rgb, var(--l1-ink-rgb)))); opacity: 1; }'));

  const micro = cssBlock('.l1-micro-input-bar');
  assert.ok(micro.includes('background: transparent;'));
  assert.ok(micro.includes('border: 0;'));
  assert.ok(micro.includes('box-shadow: none;'));
  assert.ok(micro.includes('text-shadow: none;'));
  const microInput = cssBlock('.l1-micro-input-bar input,\n.l1-micro-input-bar [contenteditable="true"]');
  for (const token of ['appearance: none;', 'background: transparent;', 'border: 0;', 'border-bottom: 1px solid', 'border-radius: 0;', 'outline: none;', 'outline-width: 0;', 'box-shadow: none;', 'text-shadow: none;']) {
    assert.ok(microInput.includes(token), 'missing .l1-micro-input-bar input token: ' + token);
  }

  assert.ok(hostCss.includes('#l1-root .l1-spatial-feedback input:focus-visible,'));
  assert.ok(hostCss.includes('#l1-root .l1-micro-input-bar input:focus-visible,'));
  assert.ok(hostCss.includes('#l1-root .l1-ink-block:focus-visible,'));
  const suppressStart = hostCss.indexOf('NEVER inherit the generic focus ring');
  const suppress = hostCss.slice(suppressStart, hostCss.indexOf('}', suppressStart) + 1);
  assert.ok(suppress.includes('outline: none !important;'));
  assert.ok(suppress.includes('outline-width: 0 !important;'));
  assert.ok(suppress.includes('box-shadow: none !important;'));
  assert.ok(suppress.includes('border-radius: 0 !important;'));

  assert.ok(hostCss.includes('--l1-spatial-ink-rgb: initial !important;'));
  assert.ok(hostCss.includes('  .l1-spatial-feedback input,\n  .l1-micro-input-bar,\n  .l1-micro-input-bar input,\n  .l1-micro-input-bar [contenteditable="true"] { color: CanvasText !important; border-bottom-color: CanvasText !important; text-shadow: none !important; background: transparent !important; }'));
  const forcedAuditStart = hostCss.indexOf('/* #374 audit correction');
  assert.ok(forcedAuditStart > 0, 'explicit forced-colors outline correction missing');
  const forcedAudit = hostCss.slice(forcedAuditStart, forcedAuditStart + 2200);
  for (const token of [
    '.l1-ink-block:focus-visible,', '.l1-spatial-feedback input:focus-visible,',
    '.l1-micro-input-bar input:focus-visible,', '.l1-micro-input-bar [contenteditable="true"]:focus-visible',
    'outline: none !important;', 'outline-width: 0 !important;', 'outline-offset: 0 !important;', 'box-shadow: none !important;',
  ]) assert.ok(forcedAudit.includes(token), 'forced-colors outline correction missing token: ' + token);
});

test('host.js selects pure spatial ink at the luminance threshold and applyTheme writes the token', () => {
  assert.ok(hostJs.includes('const SPATIAL_INK_LUMINANCE_SWITCH = 0.18598100204733176;'));
  assert.ok(hostJs.includes('const SPATIAL_INK_ON_DARK_RGB = [255, 255, 255];'));
  assert.ok(hostJs.includes('const SPATIAL_INK_ON_LIGHT_RGB = [10, 10, 10];'));
  assert.ok(hostJs.includes('function spatialInkRgbForBackground(rgb)'));
  assert.ok(hostJs.includes("rootEl.style.setProperty('--l1-spatial-ink-rgb', spatialInkRgbForBackground(hostBgRgb).join(', '));"));
});
