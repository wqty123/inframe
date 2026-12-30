import assert from 'node:assert/strict';
import test from 'node:test';
import { NewtypeRuntime } from '../src/index.js';

test('streaming paint renders first delta incrementally and commits only at ready', () => {
  const runtime = new NewtypeRuntime();
  runtime.start();
  runtime.paint({
    op: 'begin', streamId: 'stream:diagram', rect: { x: 10, y: 10, width: 200, height: 80 },
    kind: 'text', content: 'step 1', leaderTo: { x: 15, y: 5 },
  }, 100);
  runtime.paint({ op: 'delta', streamId: 'stream:diagram', contentDelta: ' → step 2' }, 120);
  const visible = runtime.overlay.get('stream:diagram');
  assert.equal(visible?.content, 'step 1 → step 2');
  assert.deepEqual(visible?.leaderTo, { x: 15, y: 5 });
  assert.equal(runtime.spatialLayerFS.status('screen', 'main'), undefined);
  runtime.paint({ op: 'ready', streamId: 'stream:diagram', contentDelta: ' done', ttlMs: 5_000 }, 150);
  assert.equal(runtime.overlay.get('stream:diagram')?.content, 'step 1 → step 2 done');
  assert.deepEqual(runtime.overlay.get('stream:diagram')?.leaderTo, { x: 15, y: 5 });
  const status = runtime.spatialLayerFS.status('screen', 'main');
  assert.equal(status?.entries.length, 1);
  assert.equal(status?.entries[0]?.op.op, 'upsert');
});

test('cancelled streaming paint removes the in-progress surface without durable history', () => {
  const runtime = new NewtypeRuntime();
  runtime.start();
  runtime.paint({
    op: 'begin', streamId: 'stream:cancel', rect: { x: 0, y: 0, width: 10, height: 10 },
    kind: 'callout', content: 'partial',
  });
  assert.deepEqual(runtime.overlay.activeStreams(), ['stream:cancel']);
  runtime.paint({ op: 'cancelled', streamId: 'stream:cancel' });
  assert.equal(runtime.overlay.get('stream:cancel'), undefined);
  assert.equal(runtime.spatialLayerFS.status('screen', 'main'), undefined);
});

test('runtime exposes recent input nacks for model-visible preemption feedback', () => {
  const runtime = new NewtypeRuntime();
  runtime.start();
  runtime.ingestInputNacks([{ seq: 1, tsMs: 1_000, kind: 'esc', reason: 'physical_escape_key' }]);
  assert.equal(runtime.observe({ viewMode: 'full' }, 1_200).inputNacks?.length, 1);
  assert.equal(runtime.observe({ viewMode: 'full' }, 7_000).inputNacks?.length, 0);
});

test('latency trace carries capture_qpc_ms and five structured phases', () => {
  const runtime = new NewtypeRuntime();
  runtime.start();
  runtime.traces.beginCapture(42, 12345.5, 4, 1_000);
  assert.equal(runtime.traces.beginInteraction(), true);
  runtime.traces.annotateLatestModelTiming({
    t_prefill: 8,
    t_decode: 20,
    fresh_prefill_tokens: 100,
    cached_prefill_tokens: 900,
  });
  // Polling may legitimately begin a newer native frame while the model is still writing.
  // Dispatch/app attribution must remain pinned to the frame that started the interaction.
  runtime.traces.beginCapture(43, 12346.5, 1, 1_050);
  runtime.traces.recordDispatch(3);
  runtime.traces.recordAppResponse(12);
  const trace = runtime.observe({ viewMode: 'full' }, 1_100).latencyTraces?.[0];
  assert.equal(trace?.capture_qpc_ms, 12345.5);
  assert.deepEqual([
    trace?.t_capture,
    trace?.t_prefill,
    trace?.t_decode,
    trace?.t_dispatch,
    trace?.t_app,
  ], [4, 8, 20, 3, 12]);
  assert.equal(trace?.complete, true);
});
