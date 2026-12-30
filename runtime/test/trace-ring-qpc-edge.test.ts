import assert from 'node:assert/strict';
import test from 'node:test';
import { InteractionTraceRecorder, type QpcStageSpansMs } from '../src/index.js';

interface MutableTraceView {
  capture_qpc_ms: number;
  t_capture: number;
  t_prefill: number;
  t_decode: number;
  t_dispatch: number;
  t_app: number;
  fresh_prefill_tokens: number;
  cached_prefill_tokens: number;
  createdTs: number;
  updatedTs: number;
  complete: boolean;
  qpcStageSpansMs?: Record<string, number | undefined>;
}

function asMutable(trace: unknown): MutableTraceView {
  return trace as MutableTraceView;
}

test('listRecent(0) returns [] and limits normalize deterministically without slicing everything', () => {
  const recorder = new InteractionTraceRecorder();
  for (let i = 1; i <= 5; i += 1) recorder.beginCapture(i, i, i, 100 + i);
  assert.deepEqual(recorder.listRecent(0), [], 'slice(-0) must not return the full ring');
  assert.deepEqual(recorder.listRecent(-1), [], 'negative limits fail closed to empty');
  assert.deepEqual(recorder.listRecent(-0), []);
  assert.deepEqual(recorder.listRecent(-Infinity), []);
  assert.deepEqual(recorder.listRecent(0.9), [], 'fractional below one floors to empty');
  assert.deepEqual(recorder.listRecent(2.9).map((trace) => trace.frameSeq), [4, 5]);
  assert.deepEqual(recorder.listRecent(100).map((trace) => trace.frameSeq), [1, 2, 3, 4, 5]);
  assert.equal(recorder.listRecent(NaN).length, 5, 'NaN limit falls back to the bounded default window');
  assert.equal(recorder.listRecent(Infinity).length, 5, 'Infinity limit is capped to the ring maximum');
  assert.deepEqual(recorder.listRecent().map((trace) => trace.frameSeq), [1, 2, 3, 4, 5]);
  // Repeated normalized calls must be stable (no mutation of the ring).
  assert.deepEqual(recorder.listRecent(0), []);
  assert.equal(recorder.listRecent(1)[0]?.frameSeq, 5);
});

test('returned trace records isolate nested qpcStageSpansMs copies while latest stays a live handle', () => {
  const recorder = new InteractionTraceRecorder();
  const inputSpans: QpcStageSpansMs = { grabCopy: 1, copyEncode: 2, total: 3 };
  const captured = recorder.beginCapture(1, 10, 5, 100, inputSpans);
  (inputSpans as unknown as Record<string, number>).grabCopy = 999;
  assert.equal(recorder.latest()?.qpcStageSpansMs?.grabCopy, 1, 'caller input object is copied on write');
  assert.equal(recorder.latest(), captured, 'existing live-identity contract for beginCapture/latest is preserved');

  const mutableCaptured = asMutable(captured);
  mutableCaptured.qpcStageSpansMs!.grabCopy = 888;
  assert.equal(recorder.latest()?.qpcStageSpansMs?.grabCopy, 1, 'beginCapture qpc spans are a fresh copy per read');
  assert.equal(asMutable(recorder.latest()).t_capture, 5);

  const latest = asMutable(recorder.latest());
  latest.qpcStageSpansMs!.copyEncode = 999;
  assert.equal(recorder.latest()?.qpcStageSpansMs?.copyEncode, 2, 'latest() qpc spans are not the stored object');

  // listRecent is a full shallow copy: both the outer record and nested spans are isolated.
  const listed = asMutable(recorder.listRecent(1)[0]);
  listed.t_capture = 1234;
  listed.qpcStageSpansMs!.total = 4321;
  assert.equal(recorder.latest()?.t_capture, 5);
  assert.equal(recorder.latest()?.qpcStageSpansMs?.total, 3);

  const again = asMutable(recorder.listRecent(1)[0]);
  again.qpcStageSpansMs!.grabCopy = 500;
  assert.equal(recorder.listRecent(1)[0]?.qpcStageSpansMs?.grabCopy, 1, 'each list call returns a fresh copy');
  assert.deepEqual(recorder.summarizeRecent(1).stages.grabCopy, { count: 1, min: 1, median: 1, p95: 1, max: 1 });

  // Same-frame beginCapture returns the same live record; its nested spans stay copy-on-read.
  const duplicate = asMutable(recorder.beginCapture(1, 10, 6, 200, { grabCopy: 4, total: 8 }));
  assert.equal(duplicate.t_capture, 6);
  assert.equal(duplicate.qpcStageSpansMs!.grabCopy, 4);
  (duplicate.qpcStageSpansMs as unknown as Record<string, number | undefined>).grabCopy = 555;
  assert.equal(recorder.latest()?.qpcStageSpansMs?.grabCopy, 4);
  assert.equal(duplicate, captured, 'same-frame beginCapture keeps the existing record identity');
});

test('ring capacity is 128 and eviction preserves newest-first ordering', () => {
  const recorder = new InteractionTraceRecorder();
  for (let frame = 1; frame <= 128; frame += 1) recorder.beginCapture(frame, frame * 2, frame, 1_000 + frame);
  const full = recorder.listRecent(1_000);
  assert.equal(full.length, 128);
  assert.equal(full[0]?.frameSeq, 1);
  assert.equal(full[127]?.frameSeq, 128);
  recorder.beginCapture(129, 258, 129, 1_129);
  const rolled = recorder.listRecent(1_000);
  assert.equal(rolled.length, 128, 'the ring never exceeds its capacity');
  assert.equal(rolled[0]?.frameSeq, 2, 'the oldest frame is evicted first');
  assert.equal(rolled[127]?.frameSeq, 129);
  assert.equal(rolled[0]?.traceId, 'trace:2');
  assert.deepEqual(recorder.listRecent(3).map((trace) => trace.frameSeq), [127, 128, 129]);
  assert.equal(recorder.listRecent().length, 32, 'default window is the newest 32');
  assert.equal(recorder.listRecent(NaN).length, 32, 'NaN uses the bounded default');
  assert.equal(recorder.listRecent(Infinity).length, 128, '+Infinity caps to the ring size');
  assert.equal(recorder.listRecent(1_000_000).length, 128);
  assert.equal(recorder.listRecent(-1).length, 0);
  assert.equal(recorder.listRecent(0).length, 0);
  assert.deepEqual(recorder.listRecent(2.9).map((trace) => trace.frameSeq), [128, 129]);
  assert.equal(recorder.listRecent(1.9).length, 1);
  assert.equal(recorder.summarizeRecent(0).traceCount, 0);
  assert.equal(recorder.summarizeRecent(-5).traceCount, 0);
  assert.equal(recorder.summarizeRecent(NaN).traceCount, 32);
  assert.equal(recorder.summarizeRecent(Infinity).traceCount, 128);
  assert.equal(recorder.summarizeRecent(2.9).traceCount, 2);
});

test('non-finite and negative QPC durations/timings are filtered without poisoning metrics', () => {
  const recorder = new InteractionTraceRecorder();
  const dirtySpans = { grabCopy: NaN, copyEncode: Infinity, encodeDiff: -1, diffPublish: 0, total: 4 } as unknown as QpcStageSpansMs;
  const trace = asMutable(recorder.beginCapture(1, NaN, -5, NaN, dirtySpans));
  assert.equal(trace.capture_qpc_ms, 0, 'non-finite capture_qpc_ms is normalized to a finite zero');
  assert.equal(trace.t_capture, 0, 'negative captureMs is normalized to zero');
  assert.equal(Number.isFinite(trace.createdTs), true);
  assert.equal(Number.isFinite(trace.updatedTs), true);
  assert.deepEqual(Object.keys(trace.qpcStageSpansMs ?? {}).sort(), ['diffPublish', 'total']);
  assert.equal(trace.qpcStageSpansMs?.grabCopy, undefined);
  assert.equal(trace.qpcStageSpansMs?.copyEncode, undefined);
  assert.equal(trace.qpcStageSpansMs?.encodeDiff, undefined);
  assert.equal(trace.qpcStageSpansMs?.diffPublish, 0, 'legitimate numeric zero stays zero');
  assert.equal(trace.qpcStageSpansMs?.total, 4);
  const summary = recorder.summarizeRecent(1);
  assert.equal(summary.qpcTraceCount, 1);
  assert.equal(summary.stages.grabCopy, null);
  assert.equal(summary.stages.copyEncode, null);
  assert.equal(summary.stages.encodeDiff, null);
  assert.deepEqual(summary.stages.diffPublish, { count: 1, min: 0, median: 0, p95: 0, max: 0 });
  assert.deepEqual(summary.stages.total, { count: 1, min: 4, median: 4, p95: 4, max: 4 });

  const allBad = recorder.beginCapture(2, 1, 2, 200, { grabCopy: NaN, total: -1 } as unknown as QpcStageSpansMs);
  assert.equal(allBad.qpcStageSpansMs, undefined, 'a spans object with no trustworthy values is omitted');
  // A later duplicate frame with all-invalid spans must not overwrite an earlier valid attribution.
  recorder.beginCapture(3, 3, 3, 300, { grabCopy: 7, total: 9 });
  recorder.beginCapture(3, 3, 4, 301, { grabCopy: NaN, total: Infinity } as unknown as QpcStageSpansMs);
  assert.equal(recorder.latest()?.qpcStageSpansMs?.grabCopy, 7);
  assert.equal(recorder.latest()?.qpcStageSpansMs?.total, 9);

  recorder.beginInteraction('edge');
  assert.equal(recorder.annotateLatestModelTiming({
    t_prefill: NaN, t_decode: Infinity, fresh_prefill_tokens: -1, cached_prefill_tokens: 5,
  }, 400, 'edge'), true);
  let now = recorder.latest()!;
  assert.equal(now.t_prefill, 0);
  assert.equal(now.t_decode, 0);
  assert.equal(now.fresh_prefill_tokens, 0);
  assert.equal(now.cached_prefill_tokens, 5);
  assert.equal(recorder.annotateLatestModelTiming({ t_prefill: 7, t_decode: 3 }, 401, 'edge'), true);
  assert.equal(recorder.latest()?.t_prefill, 7);
  assert.equal(recorder.latest()?.t_decode, 3);

  assert.equal(recorder.recordDispatch(NaN, 500, 'edge'), true);
  assert.equal(recorder.latest()?.t_dispatch, 0, 'bad dispatch timing must not become NaN');
  assert.equal(recorder.recordDispatch(12, 501, 'edge'), true);
  assert.equal(recorder.latest()?.t_dispatch, 12);
  assert.equal(recorder.recordDispatch(-1, 502, 'edge'), true);
  assert.equal(recorder.latest()?.t_dispatch, 12, 'negative dispatch does not replace a valid duration');
  assert.equal(recorder.recordAppResponse(Infinity, 600, 'edge'), true);
  now = recorder.latest()!;
  assert.equal(now.t_app, 0);
  assert.equal(now.complete, true, 'a malformed duration does not lose the completion state');
  assert.equal(now.updatedTs, 600);
  for (const key of ['capture_qpc_ms', 't_capture', 't_prefill', 't_decode', 't_dispatch', 't_app', 'createdTs', 'updatedTs'] as const) {
    assert.equal(Number.isFinite(now[key]), true, key + ' must stay finite');
  }
  for (const value of Object.values(now.qpcStageSpansMs ?? {})) assert.equal(Number.isFinite(value), true);
});
