import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HOST_BORDER_STYLE_SAMPLER_PROTOCOL,
  compositeHostColors,
  parseHostCssColor,
  parseHostCssGradient,
  sampleHostBorderStyleFromComputed,
} from '../src/host-border-style-sampler.js';
import { solvePerceptualContrast, samplePerceptualBackground } from '../src/perceptual-contrast.js';

const baseStyle: Record<string, string> = {
  'background-color': 'rgb(255, 255, 255)', 'background-image': 'none', 'color': 'rgb(10, 20, 30)',
  'border-top-width': '0px', 'border-right-width': '0px', 'border-bottom-width': '0px', 'border-left-width': '0px',
  'border-top-style': 'none', 'border-right-style': 'none', 'border-bottom-style': 'none', 'border-left-style': 'none',
  'border-top-color': 'rgb(0, 0, 0)', 'border-right-color': 'rgb(0, 0, 0)', 'border-bottom-color': 'rgb(0, 0, 0)', 'border-left-color': 'rgb(0, 0, 0)',
  'border-top-left-radius': '0px', 'border-top-right-radius': '0px', 'border-bottom-right-radius': '0px', 'border-bottom-left-radius': '0px',
  'padding-top': '0px', 'padding-right': '0px', 'padding-bottom': '0px', 'padding-left': '0px',
  'font-size': '16px', 'line-height': '24px', 'border-image-source': 'none',
};
function computed(overrides: Record<string, string> = {}) {
  const values = { ...baseStyle, ...overrides };
  return { getPropertyValue(name: string) { return values[name] ?? ''; } };
}
const RECT = { x: 10, y: 20, width: 200, height: 100 };

test('host sampler: bordered control geometry, visible border colors and rounded corners', () => {
  const style = computed({
    'border-top-width': '3px', 'border-right-width': '6px', 'border-bottom-width': '6px', 'border-left-width': '0px',
    'border-top-style': 'solid', 'border-right-style': 'solid', 'border-bottom-style': 'solid', 'border-left-style': 'none',
    'border-top-color': 'rgb(37, 99, 235)', 'border-right-color': 'rgba(255, 0, 0, 0.5)', 'border-bottom-color': 'transparent', 'border-left-color': 'rgb(0, 128, 0)',
    'padding-top': '5px', 'padding-right': '7px', 'padding-bottom': '11px', 'padding-left': '13px',
    'border-top-left-radius': '18px 7px', 'border-top-right-radius': '10% 5%',
    'border-bottom-right-radius': '24px', 'border-bottom-left-radius': '9px 11px',
  });
  const sample = sampleHostBorderStyleFromComputed({ style, rect: RECT, element: { tagName: 'BUTTON', id: 'save', className: 'primary' } });
  assert.ok(sample);
  assert.equal(sample.protocol, HOST_BORDER_STYLE_SAMPLER_PROTOCOL);
  assert.equal(sample.element.tagName, 'button'); assert.equal(sample.element.id, 'save');
  assert.deepEqual(sample.border.widths, { top: 3, right: 6, bottom: 6, left: 0 });
  assert.deepEqual(sample.border.effectiveWidths, { top: 3, right: 6, bottom: 0, left: 0 });
  assert.deepEqual(sample.border.visibleSides, ['top', 'right']);
  assert.equal(sample.border.visible, true);
  assert.equal(sample.border.visibleColors.length, 2);
  assert.deepEqual(sample.border.visibleColor?.rgb, [37, 99, 235]);
  assert.equal(sample.border.colors.bottom?.alpha, 0);
  assert.equal(sample.border.sides.find((side) => side.side === 'left')?.visible, false);
  assert.equal(sample.border.mixed, true);
  assert.deepEqual(sample.border.paddingBox, { x: 10, y: 23, width: 194, height: 91 });
  assert.deepEqual(sample.border.contentBox, { x: 23, y: 28, width: 174, height: 75 });
  assert.deepEqual(sample.border.radius.topLeft, { x: 18, y: 7 });
  assert.deepEqual(sample.border.radius.topRight, { x: 20, y: 5 });
  assert.equal(sample.border.hasRadius, true); assert.equal(sample.border.roundedNormalized, false);
  assert.equal(sample.border.corners.length, 4); assert.equal(sample.border.contour.length, 20);
  const topLeft = sample.border.corners[0]!;
  assert.equal(topLeft.corner, 'topLeft'); assert.equal(topLeft.rounded, true);
  assert.ok(topLeft.midPoint.x >= 10 && topLeft.midPoint.x <= 28 && topLeft.midPoint.y >= 20 && topLeft.midPoint.y <= 27);
  assert.equal(sample.anchor.kind, 'bordered-box');
  assert.deepEqual(sample.anchor.rect, RECT);
  assert.deepEqual(sample.anchor.edgeMidpoints.top, { x: 110, y: 20 });
  assert.deepEqual(sample.anchor.edgeMidpoints.right, { x: 210, y: 70 });
  assert.equal(sample.anchor.cornerRadii, sample.border.radius);
  assert.equal(sample.contrastBackground, sample.background.contrastBackground);
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(sample)));
});

test('host sampler: asymmetric radii are scaled to CSS border-radius limits', () => {
  const style = computed({
    'border-top-width': '1px', 'border-left-width': '1px', 'border-top-style': 'solid', 'border-left-style': 'solid',
    'border-top-color': 'rgb(0, 0, 0)', 'border-left-color': 'rgb(0, 0, 0)',
    'border-top-left-radius': '150px', 'border-top-right-radius': '150px',
    'border-bottom-left-radius': '150px', 'border-bottom-right-radius': '150px',
  });
  const sample = sampleHostBorderStyleFromComputed({ style, rect: RECT });
  assert.ok(sample);
  assert.equal(sample.border.roundedNormalized, true);
  assert.equal(sample.border.radius.topLeft.x, 100); assert.equal(sample.border.radius.topRight.x, 100);
  assert.ok(sample.border.radius.topLeft.y <= 50);
});

test('host sampler: borderless text line uses line-box/baseline anchor and fallback rect', () => {
  const style = computed({ 'background-color': 'rgba(0, 0, 0, 0)', 'font-size': '16px', 'line-height': '24px' });
  const ancestors = [computed({ 'background-color': 'rgb(255, 255, 255)' })];
  const lineBoxes = [{ rect: { x: 40, y: 100, width: 280, height: 24 }, text: 'First line of plain text' }];
  const sample = sampleHostBorderStyleFromComputed({ style, rect: RECT, ancestors, lineBoxes, element: { tagName: 'p' } });
  assert.ok(sample);
  assert.equal(sample.border.visible, false);
  assert.equal(sample.anchor.kind, 'text-line');
  assert.deepEqual(sample.anchor.rect, lineBoxes[0]!.rect);
  assert.deepEqual(sample.anchor.fallbackRect, RECT);
  assert.equal(sample.anchor.baselineY, sample.textLine?.baselineY);
  assert.ok(sample.anchor.baselineY! > 100 && sample.anchor.baselineY! < 124);
  assert.equal(sample.anchor.edgeMidpoints.top.x, 180);
  assert.equal(sample.textLine?.text, 'First line of plain text');
  const noLine = sampleHostBorderStyleFromComputed({ style, rect: RECT, ancestors });
  assert.ok(noLine);
  assert.equal(noLine.anchor.kind, 'fallback-rect');
  assert.deepEqual(noLine.anchor.rect, RECT); assert.equal(noLine.textLine, null);
});

test('host sampler: compositing semi-transparent background colors up the ancestor chain', () => {
  const target = computed({ 'background-color': 'rgba(0, 0, 0, 0.25)' });
  const parent = computed({ 'background-color': 'rgba(255, 255, 255, 0.5)' });
  const grand = computed({ 'background-color': 'rgb(0, 128, 255)' });
  const sample = sampleHostBorderStyleFromComputed({ style: target, rect: RECT, ancestors: [parent, grand] });
  assert.ok(sample);
  assert.equal(sample.background.kind, 'composited');
  assert.equal(sample.background.opaque, true); assert.equal(sample.background.fallback, 'none');
  assert.deepEqual(sample.background.opaqueRgb, [95.625, 143.625, 191.25]);
  assert.equal(sample.background.layers.length, 3);
  assert.deepEqual(sample.background.rgba, [95.625, 143.625, 191.25, 1]);
  assert.ok(solvePerceptualContrast(sample.contrastBackground));
});

test('host sampler: transparent chain falls back to an explicit canvas color', () => {
  const transparent = computed({ 'background-color': 'rgba(0, 0, 0, 0)', 'background-image': 'none' });
  const sample = sampleHostBorderStyleFromComputed({ style: transparent, rect: RECT, ancestors: [computed({ 'background-color': 'transparent' })] });
  assert.ok(sample);
  assert.equal(sample.background.kind, 'transparent-fallback');
  assert.equal(sample.background.fallback, 'canvas-default');
  assert.deepEqual(sample.background.opaqueRgb, [255, 255, 255]);
  assert.deepEqual(sample.background.contrastBackground, [255, 255, 255]);
  assert.equal(sample.background.opaque, true);
  const custom = sampleHostBorderStyleFromComputed({ style: transparent, rect: RECT, fallbackBackgroundRgb: [12, 34, 56] });
  assert.deepEqual(custom?.background.opaqueRgb, [12, 34, 56]);
});

test('host sampler: gradient ancestor becomes a gradient fallback accepted by the contrast solver', () => {
  const image = 'linear-gradient(90deg, rgb(255, 0, 0) 0%, rgb(0, 0, 255) 100%)';
  const stops = parseHostCssGradient(image);
  assert.ok(stops && stops.length === 2);
  assert.deepEqual(stops[0]!.rgb, [255, 0, 0]); assert.equal(stops[0]!.at, 0);
  assert.deepEqual(stops[1]!.rgb, [0, 0, 255]); assert.equal(stops[1]!.at, 1);
  const transparent = computed({ 'background-color': 'rgba(0, 0, 0, 0)' });
  const sample = sampleHostBorderStyleFromComputed({ style: transparent, rect: RECT, ancestors: [computed({ 'background-color': 'transparent', 'background-image': image })] });
  assert.ok(sample);
  assert.equal(sample.background.kind, 'gradient-fallback');
  assert.equal(sample.background.fallback, 'gradient');
  assert.equal(sample.background.opaqueRgb, null);
  const gradientBackground = sample.background.contrastBackground as { kind?: string; stops?: unknown[] };
  assert.equal(gradientBackground.kind, 'gradient');
  assert.equal(sample.background.gradientStops?.length, 2);
  assert.equal(gradientBackground.stops?.length, 2);
  assert.ok(samplePerceptualBackground(sample.contrastBackground));
  const solved = solvePerceptualContrast(sample.contrastBackground, { foregroundCandidates: [[20, 20, 20], [245, 245, 245]] });
  assert.ok(solved); assert.ok((solved?.sampleCount ?? 0) >= 2);
});

test('host sampler: CSS color parser and compositing basic cases', () => {
  assert.equal(parseHostCssColor('transparent')?.alpha, 0);
  assert.deepEqual(parseHostCssColor('rgba(255, 0, 0, 0.5)')?.rgb, [255, 0, 0]);
  assert.equal(parseHostCssColor('rgba(255, 0, 0, 0.5)')?.alpha, 0.5);
  assert.deepEqual(parseHostCssColor('rgb(10 20 30 / 50%)')?.rgb, [10, 20, 30]);
  assert.equal(parseHostCssColor('rgb(10 20 30 / 50%)')?.alpha, 0.5);
  assert.deepEqual(parseHostCssColor('color(srgb 1 0 0 / 0.5)')?.rgb, [255, 0, 0]);
  assert.deepEqual(parseHostCssColor('#102030')?.rgb, [16, 32, 48]);
  assert.equal(parseHostCssColor('#10203080')?.alpha, 0.501961);
  assert.equal(parseHostCssColor('not-a-color'), null);
  const c = compositeHostColors({ css: 'rgba(0, 0, 0, 0.5)', rgb: [0, 0, 0], alpha: 0.5 }, { css: 'rgb(255, 255, 255)', rgb: [255, 255, 255], alpha: 1 });
  assert.deepEqual(c.rgb, [127.5, 127.5, 127.5]); assert.equal(c.alpha, 1);
});
