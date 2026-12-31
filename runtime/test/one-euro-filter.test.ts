import assert from 'node:assert/strict';
import test from 'node:test';
import {
  OneEuroFilter,
  OneEuroFilter2D,
  oneEuroAlpha,
  smoothOneEuroStroke,
  type OneEuroStrokeSample,
} from '../src/index.js';

function stddev(values: readonly number[]): number {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  return Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length);
}

test('OneEuroFilter suppresses low-speed jitter while tracking the mean', () => {
  const filter = new OneEuroFilter({ minCutoff: 1, beta: 0.007, dCutoff: 1 });
  const raw: number[] = [];
  const filtered: number[] = [];
  let ts = 0;
  for (let i = 0; i < 120; i += 1) {
    ts += 16;
    const value = 100 + (i % 2 === 0 ? 2 : -2); // +/-2px alternating jitter
    raw.push(value);
    const out = filter.filter(value, ts);
    assert.ok(out !== null);
    filtered.push(out);
  }
  const rawTail = raw.slice(40);
  const filteredTail = filtered.slice(40);
  assert.ok(stddev(filteredTail) < stddev(rawTail) / 4,
    'low-speed jitter stddev should drop by >4x, got ' + stddev(filteredTail) + ' vs ' + stddev(rawTail));
  const mean = filteredTail.reduce((sum, value) => sum + value, 0) / filteredTail.length;
  assert.ok(Math.abs(mean - 100) < 0.25, 'filtered mean stays at the jitter centre, got ' + mean);
});

test('OneEuroFilter low lag on fast saccades: beta adapts the cutoff', () => {
  const fast = new OneEuroFilter({ minCutoff: 1, beta: 0.007, dCutoff: 1 });
  const slow = new OneEuroFilter({ minCutoff: 1, beta: 0, dCutoff: 1 });
  let fastOut = 0;
  let slowOut = 0;
  fast.filter(0, 0);
  slow.filter(0, 0);
  for (let i = 1; i <= 25; i += 1) {
    const ts = i * 16;
    const value = i * 20; // 1250 px/s ramp
    fastOut = fast.filter(value, ts)!;
    slowOut = slow.filter(value, ts)!;
  }
  const fastLag = 500 - fastOut;
  const slowLag = 500 - slowOut;
  assert.ok(fastLag < 60, 'velocity-adaptive filter should stay near the latest saccade sample, lag=' + fastLag);
  assert.ok(fastLag < slowLag / 2, 'beta must reduce lag versus a frozen 1 Hz cutoff (fast=' + fastLag + ', slow=' + slowLag + ')');
});

test('OneEuroFilter2D gaze debounce suppresses 2D jitter at low speed', () => {
  const filter = new OneEuroFilter2D();
  const out: Array<{ x: number; y: number }> = [];
  let ts = 0;
  for (let i = 0; i < 120; i += 1) {
    ts += 16;
    const point = filter.filter(300 + (i % 2 === 0 ? 2 : -2), 200 + (i % 3 === 0 ? 1 : -1), ts);
    assert.ok(point !== null);
    out.push(point);
  }
  const tail = out.slice(40);
  const xs = tail.map((point) => point.x);
  const ys = tail.map((point) => point.y);
  assert.ok(stddev(xs) < 0.8, 'x jitter should collapse from +/-2, stddev=' + stddev(xs));
  assert.ok(stddev(ys) < 0.5, 'y jitter should collapse from +/-1, stddev=' + stddev(ys));
});

test('Spatial Ink stroke smoothing follows a fast stroke without fixed-cutoff lag', () => {
  const stroke: OneEuroStrokeSample[] = Array.from({ length: 25 }, (_, i) => ({
    x: i * 20,
    y: i * 10,
    tsMs: i * 16,
  }));
  const smoothed = smoothOneEuroStroke(stroke);
  assert.equal(smoothed.length, stroke.length);
  const last = smoothed.at(-1);
  assert.ok(last !== null && last !== undefined);
  const lag = Math.hypot(500 - last.x, 250 - last.y);
  assert.ok(lag < 45, 'fast stroke endpoint lag should stay bounded, got ' + lag);

  const steady: OneEuroStrokeSample[] = Array.from({ length: 120 }, (_, i) => ({
    x: 50 + (i % 2 === 0 ? 2 : -2),
    y: 50 + (i % 2 === 0 ? 2 : -2),
    tsMs: i * 16,
  }));
  const steadyOut = smoothOneEuroStroke(steady);
  const tail = steadyOut.slice(40).filter((point): point is { x: number; y: number } => point !== null);
  assert.ok(stddev(tail.map((point) => point.x)) < stddev(steady.slice(40).map((sample) => sample.x)) / 4,
    'slow ink jitter is suppressed');
});

test('reset, zero/backwards timestamps and malformed samples fail closed without poisoning state', () => {
  const filter = new OneEuroFilter();
  assert.equal(filter.filter(Number.NaN, 100), null);
  assert.equal(filter.filter(10, Number.POSITIVE_INFINITY), null);
  assert.equal(filter.filter(10, Number.NaN), null);
  assert.equal(filter.lastValue, null, 'rejected samples never initialise state');
  assert.equal(filter.filter(10, 100), 10);
  assert.equal(filter.lastValue, 10);
  assert.equal(filter.filter(20, 100), null, 'duplicate timestamp is rejected');
  assert.equal(filter.filter(20, 99), null, 'rolled-back timestamp is rejected');
  assert.equal(filter.filter(Number.NaN, 120), null);
  const continued = filter.filter(20, 132);
  assert.ok(continued !== null && continued > 10 && continued < 20,
    'rejected samples leave the filter smoothing state intact, got ' + continued);
  filter.reset();
  assert.equal(filter.lastValue, null);
  assert.equal(filter.filter(50, 1), 50, 'reset starts a fresh timestamp epoch');

  const filter2d = new OneEuroFilter2D();
  assert.equal(filter2d.filter(Number.NaN, 10, 1000), null);
  assert.equal(filter2d.filter(10, Number.POSITIVE_INFINITY, 1000), null);
  assert.deepEqual(filter2d.filter(10, 10, 1000), { x: 10, y: 10 });
  assert.equal(filter2d.filter(100, 100, 1000), null);
  assert.equal(filter2d.filter(100, 100, 999), null);
  filter2d.reset();
  assert.deepEqual(filter2d.filter(50, 50, 1), { x: 50, y: 50 });

  const aligned = smoothOneEuroStroke([
    { x: 0, y: 0, tsMs: 10 },
    { x: 1, y: 1, tsMs: 10 },   // duplicate ts -> null
    { x: Number.NaN, y: 1, tsMs: 20 }, // non-finite -> null
    { x: 2, y: 2, tsMs: 30 },   // continues from the last accepted state
  ]);
  assert.equal(aligned[0]?.x, 0);
  assert.equal(aligned[1], null);
  assert.equal(aligned[2], null);
  const fourth = aligned[3];
  assert.ok(fourth !== null && fourth !== undefined && fourth.x > 0 && fourth.x < 2);
});

test('invalid One Euro Filter parameters fail loudly', () => {
  assert.throws(() => new OneEuroFilter({ minCutoff: 0 }), RangeError);
  assert.throws(() => new OneEuroFilter({ minCutoff: -1 }), RangeError);
  assert.throws(() => new OneEuroFilter({ minCutoff: Number.NaN }), RangeError);
  assert.throws(() => new OneEuroFilter({ beta: -0.01 }), RangeError);
  assert.throws(() => new OneEuroFilter({ beta: Number.POSITIVE_INFINITY }), RangeError);
  assert.throws(() => new OneEuroFilter({ dCutoff: 0 }), RangeError);
  assert.throws(() => new OneEuroFilter(null as unknown as { minCutoff?: number }), TypeError);
  assert.throws(() => new OneEuroFilter2D(0), RangeError);
  assert.throws(() => new OneEuroFilter2D(1, -1), RangeError);
  assert.throws(() => new OneEuroFilter2D(1, 0.007, 0), RangeError);
  assert.throws(() => smoothOneEuroStroke([], { beta: -1 }), RangeError);
  // beta 0 and positive cutoffs are valid; alpha stays in (0, 1].
  assert.doesNotThrow(() => new OneEuroFilter({ minCutoff: 1, beta: 0, dCutoff: 1 }));
  const alpha = oneEuroAlpha(1, 0.016);
  assert.ok(alpha > 0 && alpha < 1);
  assert.ok(Math.abs(alpha - 1 / (1 + 1 / (2 * Math.PI * 0.016))) < 1e-12);
});
