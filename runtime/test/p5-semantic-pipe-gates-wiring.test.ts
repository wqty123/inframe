import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SemanticPipeBuffer,
  planSemanticPipeChartTransform,
  toOverlayPatch,
} from '../src/semantic-pipe.js';
import type { SemanticPipePayload } from '../src/semantic-pipe.js';

function seriesPayload(overrides: Partial<SemanticPipePayload> = {}): SemanticPipePayload {
  return {
    pipeId: 'p5-series',
    sourceHwnd: 101,
    sourceBounds: { x: 10, y: 20, width: 300, height: 120 },
    schemaKind: 'series',
    data: { chartType: 'line', series: [{ label: 'cpu', values: [1, 2, 3] }], xCategories: ['a', 'b', 'c'] },
    provenance: { observer: 'uia', confidence: 0.95 },
    qpcTick: 42,
    nodeId: 'uia:4242:chart',
    sourceSubstrate: 'pixel',
    ...overrides,
  };
}

test('P-5 semantic-pipe payload round-trips nodeId/sourceSubstrate and validates them', () => {
  const buffer = new SemanticPipeBuffer({ capacity: 2, ttlMs: 1_000, now: () => 0 });
  const stored = buffer.write(seriesPayload());
  assert.equal(stored.nodeId, 'uia:4242:chart');
  assert.equal(stored.sourceSubstrate, 'pixel');
  assert.equal(buffer.read('p5-series')?.nodeId, 'uia:4242:chart');
  assert.equal(JSON.parse(buffer.toStructuredJson('p5-series')!).sourceSubstrate, 'pixel');

  assert.throws(() => buffer.write(seriesPayload({ nodeId: '' })), TypeError);
  assert.throws(() => buffer.write(seriesPayload({ sourceSubstrate: 'bogus' as never })), TypeError);
  assert.throws(() => toOverlayPatch(seriesPayload(), { sourceSubstrate: 'bogus' as never }), TypeError);
  assert.throws(() => toOverlayPatch(seriesPayload(), { nodeId: '' }), TypeError);
  assert.throws(() => toOverlayPatch(seriesPayload(), { expectedEpoch: -1 }), RangeError);
  assert.throws(() => toOverlayPatch(seriesPayload({ nodeId: undefined })), TypeError);
  assert.throws(() => toOverlayPatch(seriesPayload(), { expectedEpoch: 0x1_0000_0000_0000 }), RangeError);
});

test('P-5 pixel/ocr series projects a placeholder skeleton and an explicit async chart plan', () => {
  const patch = toOverlayPatch(seriesPayload());
  assert.equal(patch.chart, undefined, 'pixel series must not become an interactive chart immediately');
  assert.equal(patch.kind, 'text');
  assert.equal(patch.content.includes('cpu: 1, 2, 3'), true);
  const p = patch.semantics.parameters!;
  assert.equal(p.nodeId, 'uia:4242:chart');
  assert.equal(p.sourceSubstrate, 'pixel');
  assert.equal(p.chartTransformMode, 'async_vlm_extraction');
  assert.equal(p.chartTransformPhase, 'placeholder_skeleton');
  assert.equal(p.chartTransformJobId, 'semantic-pipe:p5-series');
  assert.equal(p.instantChartConversionAllowed, false);
  assert.equal(patch.target, undefined);

  const guarded = toOverlayPatch(seriesPayload(), { expectedEpoch: 7 });
  assert.deepEqual(guarded.target, { nodeId: 'uia:4242:chart', expectedEpoch: 7 });
  assert.equal(guarded.chart, undefined);
  assert.equal(toOverlayPatch(seriesPayload({ sourceSubstrate: 'ocr' })).chart, undefined);
});

test('P-5 vector dom/pdf series keeps the direct interactive chart projection', () => {
  for (const sourceSubstrate of ['dom', 'pdf'] as const) {
    const patch = toOverlayPatch(seriesPayload({ sourceSubstrate }));
    assert.ok(patch.chart, sourceSubstrate + ' series keeps its inline chart');
    assert.equal(patch.semantics.parameters?.chartTransformMode, 'vector_direct');
    assert.equal(patch.semantics.parameters?.chartTransformPhase, 'ready');
    assert.equal(patch.semantics.parameters?.instantChartConversionAllowed, true);
  }
});

test('P-5 planSemanticPipeChartTransform is nodeId-addressed and fails closed without addressing', () => {
  const plan = planSemanticPipeChartTransform(seriesPayload(), 'job-1');
  assert.equal(plan.pipeId, 'p5-series');
  assert.equal(plan.schemaKind, 'series');
  assert.equal(plan.nodeId, 'uia:4242:chart');
  assert.equal(plan.jobId, 'job-1');
  assert.equal(plan.mode, 'async_vlm_extraction');
  assert.equal(plan.phase, 'placeholder_skeleton');
  assert.equal(plan.instantConversionAllowed, false);
  const pdf = planSemanticPipeChartTransform(seriesPayload({ sourceSubstrate: 'pdf' }), 'job-2');
  assert.equal(pdf.mode, 'vector_direct');
  assert.equal(pdf.phase, 'ready');
  assert.equal(pdf.instantConversionAllowed, true);
  assert.throws(() => planSemanticPipeChartTransform(seriesPayload({ nodeId: undefined }), 'job'), TypeError);
  assert.throws(() => planSemanticPipeChartTransform(seriesPayload({ sourceSubstrate: undefined }), 'job'), TypeError);
  assert.throws(() => planSemanticPipeChartTransform(seriesPayload({ schemaKind: 'table', data: { columns: [], rows: [] } }), 'job'), TypeError);
  assert.throws(() => planSemanticPipeChartTransform(seriesPayload(), ''), TypeError);
});
