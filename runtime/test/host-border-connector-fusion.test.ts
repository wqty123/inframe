import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HOST_CONNECTOR_FUSION_HARD_GATES, HOST_CONNECTOR_FUSION_LATENCY_BUDGET_MS, HOST_CONNECTOR_FUSION_PROTOCOL,
  connectorAnchorFromHostSample, planHostConnectorFusionFromSample,
} from '../src/host-border-connector-fusion.js';
import { sampleHostBorderStyleFromComputed } from '../src/host-border-style-sampler.js';
import { CONNECTOR_CHROME, CONNECTOR_PRIMITIVE_PROTOCOL } from '../src/web-mv3/connector-primitive.js';

const baseStyle: Record<string, string> = {
  'background-color': 'rgb(248, 250, 252)', 'background-image': 'none', 'color': 'rgb(10, 20, 30)',
  'border-top-width': '2px', 'border-right-width': '4px', 'border-bottom-width': '6px', 'border-left-width': '12px',
  'border-top-style': 'solid', 'border-right-style': 'solid', 'border-bottom-style': 'solid', 'border-left-style': 'solid',
  'border-top-color': 'rgb(37, 99, 235)', 'border-right-color': 'rgba(16, 185, 129, 0.5)', 'border-bottom-color': 'rgb(220, 38, 38)', 'border-left-color': 'rgba(0, 0, 0, 0)',
  'border-top-left-radius': '12px', 'border-top-right-radius': '25px', 'border-bottom-right-radius': '5px', 'border-bottom-left-radius': '16px',
  'padding-top': '4px', 'padding-right': '11px', 'padding-bottom': '4px', 'padding-left': '11px',
  'font-size': '16px', 'line-height': '24px', 'border-image-source': 'none',
};
function computed(overrides: Record<string, string> = {}) {
  const values = { ...baseStyle, ...overrides };
  return { getPropertyValue(name: string) { return values[name] ?? ''; } };
}
const target = { kind: 'rect' as const, rect: { x: 400, y: 100, width: 160, height: 60 } };
const inputRect = { x: 100, y: 100, width: 200, height: 40 };

test('host connector fusion: bordered input anchor becomes rect-edge and auto-solves stroke/marker/content', () => {
  const sample = sampleHostBorderStyleFromComputed({ style: computed(), rect: inputRect, element: { tagName: 'INPUT', id: 'bordered-input' }, maxAncestorDepth: 0 });
  assert.ok(sample);
  const fused = planHostConnectorFusionFromSample(sample, { target, anchorEdge: 'right', path: 'elbow', stroke: { style: 'dashed', width: 2.5, opacity: 0.9 }, marker: { start: 'dot', end: 'arrow' }, content: 'Check this field' });
  assert.equal(fused.protocol, HOST_CONNECTOR_FUSION_PROTOCOL);
  assert.equal(fused.connector.protocol, CONNECTOR_PRIMITIVE_PROTOCOL);
  assert.equal(fused.anchorInput.kind, 'rect-edge');
  assert.equal(fused.anchorInput.edge, 'right'); assert.equal(fused.anchorInput.align, 'center');
  assert.equal(fused.connector.anchor.kind, 'rect-edge'); assert.deepEqual(fused.connector.anchor.point, { x: 300, y: 120 });
  assert.equal(fused.connector.stroke.style, 'dashed'); assert.equal(fused.connector.stroke.width, 2.5);
  assert.equal(fused.connector.stroke.colorSource, 'oklch-auto');
  assert.equal(fused.connector.stroke.contrast?.ok, true); assert.equal(fused.contrast.ok, true);
  assert.equal(fused.connector.marker.color, fused.connector.stroke.color);
  assert.ok(fused.connector.marker.items.length >= 2);
  for (const item of fused.connector.marker.items) assert.ok(item.fill === fused.connector.stroke.color || item.fill === 'none');
  assert.equal(fused.connector.content.text, 'Check this field');
  assert.ok(fused.connector.content.styleText.includes('color:' + fused.connector.stroke.color));
  assert.deepEqual(fused.connector.chrome, CONNECTOR_CHROME);
  assert.equal(fused.connector.chrome.border, 0); assert.equal(fused.connector.chrome.pointerEvents, 'none');
  assert.deepEqual(fused.connector.content.style, { border: 0, borderRadius: 0, boxShadow: 'none', background: 'transparent', outline: 'none', pointerEvents: 'none' });
  assert.equal(fused.gates.allPassed, true);
  for (const name of HOST_CONNECTOR_FUSION_HARD_GATES) assert.equal(fused.gates[name], true, name);
  assert.equal(HOST_CONNECTOR_FUSION_HARD_GATES.length, 6);
  assert.equal(fused.gates.zeroExtraLatency, true);
  assert.ok(fused.latency.totalMs >= 0 && fused.latency.totalMs <= HOST_CONNECTOR_FUSION_LATENCY_BUDGET_MS);
  assert.equal(fused.latency.modelCalls, 0); assert.equal(fused.latency.awaits, 0);
  assert.equal(fused.policy.openSourceFirst, true); assert.equal(fused.policy.zeroScenarioSpecificHack, true);
});

test('host connector fusion: nearest anchor edge follows target direction for bordered and fallback samples', () => {
  const sample = sampleHostBorderStyleFromComputed({ style: computed(), rect: inputRect, maxAncestorDepth: 0 });
  assert.ok(sample);
  const nearest = planHostConnectorFusionFromSample(sample, { target });
  assert.equal(nearest.anchorInput.kind, 'rect-edge'); assert.equal(nearest.anchorInput.edge, 'right');
  const leftTarget = { kind: 'point' as const, x: 20, y: 120 };
  const leftFusion = planHostConnectorFusionFromSample(sample, { target: leftTarget });
  assert.equal(leftFusion.anchorInput.kind, 'rect-edge');
  if (leftFusion.anchorInput.kind === 'rect-edge') assert.equal(leftFusion.anchorInput.edge, 'left');
  const fallbackSample = sampleHostBorderStyleFromComputed({ style: computed({ 'border-top-width': '0px', 'border-right-width': '0px', 'border-bottom-width': '0px', 'border-left-width': '0px', 'border-top-style': 'none', 'border-right-style': 'none', 'border-bottom-style': 'none', 'border-left-style': 'none' }), rect: inputRect, maxAncestorDepth: 0 });
  assert.ok(fallbackSample); assert.equal(fallbackSample.anchor.kind, 'fallback-rect');
  const fallback = planHostConnectorFusionFromSample(fallbackSample, { target });
  assert.equal(fallback.anchorInput.kind, 'rect-edge'); assert.equal(fallback.connector.anchor.kind, 'rect-edge');
});

test('host connector fusion: borderless text line anchors at the sampled baseline', () => {
  const style = computed({
    'background-color': 'rgb(255, 255, 255)', 'border-top-width': '0px', 'border-right-width': '0px', 'border-bottom-width': '0px', 'border-left-width': '0px',
    'border-top-style': 'none', 'border-right-style': 'none', 'border-bottom-style': 'none', 'border-left-style': 'none',
    'border-top-left-radius': '0px', 'border-top-right-radius': '0px', 'border-bottom-right-radius': '0px', 'border-bottom-left-radius': '0px',
  });
  const line = { rect: { x: 100, y: 200, width: 300, height: 24 }, baselineY: 219, text: 'Plain text line' };
  const sample = sampleHostBorderStyleFromComputed({ style, rect: { x: 100, y: 200, width: 300, height: 24 }, lineBoxes: [line], maxAncestorDepth: 0 });
  assert.ok(sample); assert.equal(sample.anchor.kind, 'text-line');
  const anchor = connectorAnchorFromHostSample(sample, { target: { kind: 'point', x: 600, y: 219 } });
  assert.equal(anchor.kind, 'text-baseline'); assert.equal(anchor.rect.x, 100);
  assert.equal(anchor.align, 'start'); assert.ok(Math.abs((anchor.baselineRatio ?? 0) - 19 / 24) < 1e-9);
  const fused = planHostConnectorFusionFromSample(sample, { target: { kind: 'point', x: 600, y: 219 }, content: 'Text note' });
  assert.equal(fused.connector.anchor.kind, 'text-baseline');
  assert.deepEqual(fused.connector.anchor.point, { x: 100, y: 219 });
  assert.equal(fused.gates.allPassed, true);
  assert.equal(fused.connector.content.style.border, 0);
});

test('host connector fusion: alpha chain and gradient backgrounds drive adaptive high-contrast colors', () => {
  const transparent = computed({ 'background-color': 'rgba(0, 0, 0, 0)', 'border-top-width': '0px', 'border-right-width': '0px', 'border-bottom-width': '0px', 'border-left-width': '0px', 'border-top-style': 'none', 'border-right-style': 'none', 'border-bottom-style': 'none', 'border-left-style': 'none', 'border-top-left-radius': '0px', 'border-top-right-radius': '0px', 'border-bottom-right-radius': '0px', 'border-bottom-left-radius': '0px' });
  const parent = computed({ 'background-color': 'rgba(255, 255, 255, 0.5)' });
  const grand = computed({ 'background-color': 'rgb(0, 128, 255)' });
  const alphaSample = sampleHostBorderStyleFromComputed({ style: transparent, rect: inputRect, ancestors: [parent, grand], maxAncestorDepth: 2 });
  assert.ok(alphaSample); assert.equal(alphaSample.background.kind, 'composited');
  const alphaFusion = planHostConnectorFusionFromSample(alphaSample, { target, content: 'Alpha note' });
  assert.equal(alphaFusion.gates.highContrastAuto, true);
  assert.equal(alphaFusion.connector.stroke.contrast?.ok, true);
  assert.ok(alphaFusion.connector.stroke.contrast.sampleCount >= 1);
  const gradientStyle = computed({ 'background-color': 'rgba(0, 0, 0, 0)', 'background-image': 'linear-gradient(90deg, rgb(15, 23, 42) 0%, rgb(30, 41, 59) 100%)' });
  const gradientSample = sampleHostBorderStyleFromComputed({ style: gradientStyle, rect: inputRect, maxAncestorDepth: 0 });
  assert.ok(gradientSample); assert.equal(gradientSample.background.kind, 'gradient-fallback');
  const gradientFusion = planHostConnectorFusionFromSample(gradientSample, { target, content: 'Gradient note' });
  assert.equal(gradientFusion.contrast.ok, true);
  assert.ok(gradientFusion.contrast.sampleCount >= 2);
  assert.equal(gradientFusion.gates.highContrastAuto, true);
  assert.equal(gradientFusion.connector.marker.color, gradientFusion.connector.stroke.color);
  const lightSample = sampleHostBorderStyleFromComputed({ style: computed({ 'background-color': 'rgb(255, 255, 255)' }), rect: inputRect, maxAncestorDepth: 0 });
  const darkSample = sampleHostBorderStyleFromComputed({ style: computed({ 'background-color': 'rgb(15, 23, 42)' }), rect: inputRect, maxAncestorDepth: 0 });
  assert.ok(lightSample && darkSample);
  const light = planHostConnectorFusionFromSample(lightSample, { target });
  const dark = planHostConnectorFusionFromSample(darkSample, { target });
  assert.notEqual(light.connector.stroke.color, dark.connector.stroke.color);
});

test('host connector fusion: marker color cannot override solved auto contrast', () => {
  const sample = sampleHostBorderStyleFromComputed({ style: computed({ 'background-color': 'rgb(15, 23, 42)' }), rect: inputRect, maxAncestorDepth: 0 });
  assert.ok(sample);
  const withMarker = planHostConnectorFusionFromSample(sample, { target, marker: { end: 'arrow', size: 10 }, content: 'Dark field' });
  assert.deepEqual(withMarker.connector.marker.items.map((item) => item.kind), ['arrow']);
  assert.equal(withMarker.connector.marker.color, withMarker.connector.stroke.color);
  assert.ok(withMarker.connector.marker.items.every((item) => item.fill === withMarker.connector.stroke.color || item.fill === 'none'));
});
