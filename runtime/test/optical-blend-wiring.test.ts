import assert from 'node:assert/strict';
import test from 'node:test';
import * as runtimeIndex from '../src/index.js';
import * as opticalPolicy from '../src/optical-blend-policy.js';
import * as fileAnchorStore from '../src/file-anchor-store.js';
import * as annotationBundle from '../src/developer-annotation-bundle.js';
import * as gazeSidecar from '../src/gaze-sidecar.js';
import {
  DEFAULT_SCRIM_MAX_ALPHA,
  NewtypeRuntime,
  Layer1RuntimeConnector,
  UNIVERSAL_MCP_TOOL_NAMES,
  deriveHostOpticalTheme,
  normalizeLayoutSyncOpticalPatch,
  normalizeLayoutSyncOpticalPayload,
  normalizePaintOpticalMetadata,
  selectBackgroundSampleRgb,
  selectOpticalBlendPolicy,
  type ApcaInkTokens,
  type PaintOp,
  type Rect,
} from '../src/index.js';
import type { Layer1Rpc, NativeObserveResult } from '../src/native-layer1.js';

const BOUNDS: Rect = { x: 100, y: 100, width: 200, height: 80 };
type OpticalPaint = PaintOp & Partial<ApcaInkTokens> & { readonly style?: { readonly backgroundRgb?: readonly [number, number, number] } };

test('index exports the recent #237 pure-TS primitives and keeps the four MCP primitives', () => {
  for (const module of [opticalPolicy, fileAnchorStore, annotationBundle, gazeSidecar]) {
    for (const [name, value] of Object.entries(module)) {
      assert.ok(name in runtimeIndex, `index missing export ${name}`);
      assert.equal((runtimeIndex as Record<string, unknown>)[name], value, `index export ${name}`);
    }
  }
  assert.equal(typeof runtimeIndex.selectOpticalBlendPolicy, 'function');
  assert.equal(typeof runtimeIndex.normalizeVisualCitationPayload, 'function');
  assert.equal(typeof runtimeIndex.FileAnchorStore, 'function');
  assert.equal(typeof runtimeIndex.DeveloperAnnotationBundleBuilder, 'function');
  assert.equal(typeof runtimeIndex.GazeSidecar, 'function');
  assert.deepEqual([...UNIVERSAL_MCP_TOOL_NAMES], [
    'newtype.observe', 'newtype.paint', 'newtype.act', 'newtype.recall',
  ]);
});

test('optical metadata normalization stays inert and allocation-free without a background sample', async () => {
  const plain: PaintOp = { op: 'upsert', id: 'plain', rect: BOUNDS, kind: 'text', content: 'x' };
  assert.equal(normalizePaintOpticalMetadata(plain), plain);
  assert.equal(deriveHostOpticalTheme(undefined), null);
  assert.equal(deriveHostOpticalTheme([300, 0, 0]), null);
  const invalid: PaintOp = {
    op: 'upsert', id: 'invalid-bg', rect: BOUNDS, kind: 'text', content: 'x',
    style: { backgroundRgb: [300, 0, 0] },
  };
  assert.equal(normalizePaintOpticalMetadata(invalid), invalid);
  assert.equal(selectBackgroundSampleRgb(BOUNDS, []), undefined);
  const payload: { kind: string; patches: Array<Record<string, unknown>> } = {
    kind: 'layout_sync',
    patches: [{ id: 'no-sample' }, { id: 'invalid-sample', hostBgRgb: [300, 0, 0] }],
  };
  assert.equal(normalizeLayoutSyncOpticalPayload(payload), payload);
  assert.equal(normalizeLayoutSyncOpticalPatch(payload.patches[0]), payload.patches[0]);

  const runtime = new NewtypeRuntime();
  await runtime.start();
  const active = runtime.paint(plain);
  const stored = active.find((op) => op.op === 'upsert' && op.id === 'plain') as OpticalPaint | undefined;
  assert.ok(stored);
  assert.equal('hostInkRgb' in stored, false);
  assert.equal('hostOpticalBlendMode' in stored, false);
  assert.equal('hostScrimAlpha' in stored, false);
  await runtime.stop();
});

test('light, dark and high-saturation backgrounds derive APCA-compliant host optical tokens', () => {
  const cases: ReadonlyArray<{ name: string; bg: [number, number, number]; mode: 'multiply' | 'screen' }> = [
    { name: 'light', bg: [246, 244, 238], mode: 'multiply' },
    { name: 'dark', bg: [12, 16, 24], mode: 'screen' },
    { name: 'high-saturation noise', bg: [255, 64, 0], mode: 'screen' },
  ];
  for (const item of cases) {
    const input: PaintOp = {
      op: 'upsert', id: item.name, rect: BOUNDS, kind: 'text', content: 'x',
      style: { backgroundRgb: item.bg },
    };
    const normalized = normalizePaintOpticalMetadata(input) as OpticalPaint;
    const expected = selectOpticalBlendPolicy({ backgroundRgb: item.bg });
    assert.notEqual(normalized, input, `${item.name} background produces a new payload`);
    assert.equal(normalized.hostOpticalBlendMode, item.mode, item.name);
    assert.deepEqual(normalized.hostBgRgb, item.bg, item.name);
    assert.equal(normalized.hostPolarity, expected.polarity, item.name);
    assert.deepEqual(normalized.hostInkRgb, expected.inkRgb, item.name);
    assert.equal(normalized.hostContrastLc, expected.contrastLc, item.name);
    assert.equal(normalized.hostContrastTargetLc, expected.targetLc, item.name);
    assert.ok(Math.abs(normalized.hostContrastLc ?? 0) >= (normalized.hostContrastTargetLc ?? 0), item.name);
    assert.equal(expected.meetsTarget, true, item.name);
    if (expected.scrimAlpha > 0) {
      assert.ok((normalized.hostScrimAlpha ?? 0) > 0, `${item.name} scrim alpha`);
      assert.ok((normalized.hostScrimAlpha ?? 1) <= DEFAULT_SCRIM_MAX_ALPHA, `${item.name} capped scrim`);
      assert.deepEqual(normalized.hostScrimRgb, expected.scrimRgb, `${item.name} scrim colour`);
    } else {
      assert.equal('hostScrimAlpha' in normalized, false, `${item.name} has no scrim alpha`);
      assert.equal('hostScrimRgb' in normalized, false, `${item.name} has no scrim rgb`);
    }
    assert.equal(normalized.frameless, true);
    assert.equal(normalized.surface, 'transparent');
    assert.equal(normalized.border, 'none');
    assert.equal(normalizePaintOpticalMetadata(normalized), normalized, 'already-normalized payload is idempotent');
  }
  assert.ok((normalizePaintOpticalMetadata({
    op: 'upsert', id: 'noise-scrim', rect: BOUNDS, kind: 'text', content: 'x',
    style: { backgroundRgb: [255, 64, 0] },
  }) as OpticalPaint).hostScrimAlpha! > 0);
});

test('layout_sync normalization enriches only patches that carry a valid background sample', () => {
  const payload: { kind: string; patches: Array<Record<string, unknown>> } = {
    kind: 'layout_sync',
    patches: [{ id: 'light', hostBgRgb: [246, 244, 238] }, { id: 'no-sample' }],
  };
  const normalized = normalizeLayoutSyncOpticalPayload(payload);
  assert.notEqual(normalized, payload);
  assert.equal(normalized.patches[1], payload.patches[1], 'no-sample patch stays by reference');
  const light = normalized.patches[0]!;
  assert.equal(light.hostOpticalBlendMode, 'multiply');
  assert.deepEqual(light.hostInkRgb, [0, 0, 0]);
  assert.equal(light.hostPolarity, 'light');
  assert.ok((light.hostContrastLc as number) >= 75);
  assert.equal('hostInkRgb' in payload.patches[0]!, false, 'input patch is not mutated');
});

test('bridge paint derives tokens from the observation visual sample context', async () => {
  const runtime = new NewtypeRuntime();
  await runtime.start();
  const dark: readonly [number, number, number] = [12, 16, 24];
  runtime.ingestVisualSamples([{
    rect: BOUNDS, marginPx: 32, backgroundRgb: dark, marginRgb: dark,
    contrast: 1, marginWhitespaceRatio: 0,
  }]);
  const active = runtime.paint({ op: 'upsert', id: 'observed-dark', rect: BOUNDS, kind: 'text', content: 'x' });
  const stored = active.find((op) => op.op === 'upsert' && op.id === 'observed-dark') as OpticalPaint | undefined;
  assert.ok(stored);
  const expected = selectOpticalBlendPolicy({ backgroundRgb: dark });
  assert.equal(stored.hostOpticalBlendMode, 'screen');
  assert.equal(stored.hostPolarity, expected.polarity);
  assert.deepEqual(stored.hostInkRgb, expected.inkRgb);
  assert.equal(stored.hostContrastLc, expected.contrastLc);
  await runtime.stop();
});

test('Layer1RuntimeConnector paint payload carries derived tokens for caller and observed backgrounds', async () => {
  const painted: PaintOp[] = [];
  const rpc = { paint: async (op: PaintOp) => { painted.push(op); } } as unknown as Layer1Rpc;
  const runtime = new NewtypeRuntime();
  await runtime.start();
  const connector = new Layer1RuntimeConnector(runtime, rpc);
  try {
    await connector.paint({
      op: 'upsert', id: 'caller-light', rect: BOUNDS, kind: 'text', content: 'x',
      style: { backgroundRgb: [246, 244, 238] },
    });
    const fromCaller = painted.at(-1) as OpticalPaint;
    assert.equal(fromCaller.hostOpticalBlendMode, 'multiply');
    assert.deepEqual(fromCaller.hostInkRgb, [0, 0, 0]);
    assert.equal(fromCaller.hostPolarity, 'light');

    const internals = connector as unknown as { latestVisualSamples: NativeObserveResult['visualSamples'] };
    internals.latestVisualSamples = [{
      rect: BOUNDS, marginPx: 32, backgroundRgb: [12, 16, 24], marginRgb: [12, 16, 24],
      contrast: 1, marginWhitespaceRatio: 0,
    }];
    await connector.paint({ op: 'upsert', id: 'observed-dark', rect: BOUNDS, kind: 'text', content: 'x' });
    const fromObservation = painted.at(-1) as OpticalPaint;
    assert.ok(fromObservation.style?.backgroundRgb, 'observation sample fills the style background');
    const expected = selectOpticalBlendPolicy({ backgroundRgb: fromObservation.style!.backgroundRgb });
    assert.equal(fromObservation.hostOpticalBlendMode, expected.blendMode);
    assert.deepEqual(fromObservation.hostInkRgb, expected.inkRgb);
    assert.equal(fromObservation.hostContrastLc, expected.contrastLc);
  } finally {
    await runtime.stop();
  }
});
