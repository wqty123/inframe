import assert from 'node:assert/strict';
import test from 'node:test';
import { LatencyTracer, TRACE_STAGES } from '../src/trace.js';

test('trace carries the QPC timestamp and all five Amdahl stages', () => {
  const trace = new LatencyTracer(9_876_543)
    .record('t_capture', 12)
    .record('t_prefill', 180)
    .record('t_decode', 240)
    .record('t_dispatch', 8)
    .record('t_app', 30)
    .setTokens({ fresh: 320, cached: 96 })
    .export();

  assert.equal(trace.captureQpcMs, 9_876_543);
  assert.deepEqual(Object.keys(trace.stages).sort(), [...TRACE_STAGES].sort());
  assert.equal(trace.totalMs, 470);
  assert.equal(trace.within50Ms, false);
  assert.deepEqual(trace.tokens, { fresh: 320, cached: 96 });
  const json = JSON.stringify(trace);
  assert.ok(json.includes('captureQpcMs'));
  assert.ok(json.includes('t_dispatch'));
});

test('local fast path trace stays under the 50ms budget', () => {
  const trace = new LatencyTracer(1)
    .record('t_capture', 18)
    .record('t_dispatch', 6)
    .setTokens({ fresh: 0, cached: 0 })
    .export();
  assert.equal(trace.totalMs, 24);
  assert.equal(trace.within50Ms, true);
  assert.deepEqual(trace.tokens, { fresh: 0, cached: 0 }, 'zero-API local prewarm must emit zero tokens');
});

test('invalid stage durations fail closed', () => {
  assert.throws(() => new LatencyTracer(1).record('t_capture', -1), /INVALID_TRACE_STAGE/);
  assert.throws(() => new LatencyTracer(1).setTokens({ fresh: -1, cached: 0 }), /INVALID_TOKEN_SPLIT/);
});
