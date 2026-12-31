import assert from 'node:assert/strict';
import test from 'node:test';
import {
  Layer1RuntimeConnector,
  NewtypeRuntime,
  SpatialInkStrokeConsumer,
  smoothOneEuroStroke,
  type Point,
  type SpatialInkStrokeSample,
} from '../src/index.js';
import type { Layer1Rpc } from '../src/native-layer1.js';

function stddev(values: readonly number[]): number {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  return Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length);
}

function strokeSamples(prefix = 'jitter', pointer: string | number = 'pen'): SpatialInkStrokeSample[] {
  return Array.from({ length: 120 }, (_, index) => ({
    strokeId: prefix,
    pointerId: pointer,
    x: 100 + (index % 2 === 0 ? 2 : -2),
    y: 50 + (index % 2 === 0 ? 1 : -1),
    tsMs: index * 16,
  }));
}

test('SpatialInkStrokeConsumer suppresses jitter and matches shared smoothOneEuroStroke on one stroke', () => {
  const consumer = new SpatialInkStrokeConsumer();
  const samples = strokeSamples();
  const filtered = samples.map((sample) => consumer.consume(sample));
  assert.equal(consumer.acceptedSamples, samples.length);
  assert.equal(consumer.rejectedSamples, 0);
  assert.equal(consumer.strokeId, 'jitter');
  assert.equal(consumer.pointerId, 'pen');
  assert.deepEqual(consumer.lastPoint, filtered.at(-1));

  const tail = filtered.slice(40).filter((point): point is Point => point !== null);
  const rawTail = samples.slice(40);
  assert.ok(stddev(tail.map((point) => point.x)) < stddev(rawTail.map((sample) => sample.x)) / 4,
    'Spatial Ink x jitter should collapse by more than 4x');
  assert.ok(stddev(tail.map((point) => point.y)) < 0.5, 'Spatial Ink y jitter stays near the centre');
  const mean = tail.reduce((sum, point) => sum + point.x, 0) / tail.length;
  assert.ok(Math.abs(mean - 100) < 0.25, 'filtered stroke stays on the jitter centre');

  assert.deepEqual(filtered, smoothOneEuroStroke(samples),
    'stateful boundary must use the exact shared OneEuro stroke equations');
});

test('SpatialInkStrokeConsumer stays low-lag through a fast stroke', () => {
  const consumer = new SpatialInkStrokeConsumer();
  const samples: SpatialInkStrokeSample[] = Array.from({ length: 25 }, (_, index) => ({
    strokeId: 'fast', pointerId: 7,
    x: index * 20, y: index * 10, tsMs: index * 16,
  }));
  const filtered = samples.map((sample) => consumer.consume(sample));
  const last = filtered.at(-1);
  assert.ok(last !== null && last !== undefined);
  const lag = Math.hypot(500 - last.x, 250 - last.y);
  assert.ok(lag < 45, 'velocity-adaptive stroke endpoint lag should stay bounded, got ' + lag);
  assert.equal(consumer.strokeId, 'fast');
  assert.equal(consumer.pointerId, 7);
});

test('SpatialInkStrokeConsumer fails closed on malformed, non-finite and non-monotonic samples without poisoning state', () => {
  const consumer = new SpatialInkStrokeConsumer();
  assert.equal(consumer.consume({ strokeId: 'bad', pointerId: 'p', x: Number.NaN, y: 0, tsMs: 100 }), null);
  assert.equal(consumer.strokeId, null, 'malformed first sample must not start/filter a stroke');

  assert.deepEqual(consumer.consume({ strokeId: 's', pointerId: 'p', x: 10, y: 20, tsMs: 100 }), { x: 10, y: 20 });
  const stable = consumer.lastPoint;
  assert.ok(stable !== null);
  const invalid: SpatialInkStrokeSample[] = [
    { strokeId: 's', pointerId: 'p', x: Number.POSITIVE_INFINITY, y: 20, tsMs: 110 },
    { strokeId: 's', pointerId: 'p', x: 12, y: Number.NaN, tsMs: 110 },
    { strokeId: 's', pointerId: 'p', x: 12, y: 22, tsMs: Number.NaN },
    { strokeId: 's', pointerId: 'p', x: 12, y: 22, tsMs: 100 }, // duplicate timestamp
    { strokeId: 's', pointerId: 'p', x: 12, y: 22, tsMs: 99 },  // rolled back timestamp
  ];
  for (const sample of invalid) assert.equal(consumer.consume(sample), null);
  assert.equal(consumer.consume({ strokeId: 'bad\u0001id', pointerId: 'p', x: 12, y: 22, tsMs: 110 }), null,
    'malformed stroke id fails closed');
  assert.deepEqual(consumer.lastPoint, stable, 'rejected samples leave the last stable output untouched');
  assert.equal(consumer.strokeId, 's');
  assert.equal(consumer.pointerId, 'p');
  assert.equal(consumer.acceptedSamples, 1);
  assert.ok(consumer.rejectedSamples >= 7);

  const continued = consumer.consume({ strokeId: 's', pointerId: 'p', x: 20, y: 30, tsMs: 116 });
  assert.ok(continued !== null && continued.x > 10 && continued.x < 20,
    'rejected samples leave smoothing state intact, got ' + String(continued?.x));
});

test('SpatialInkStrokeConsumer resets on stroke end and ignores stale end events from another stroke', () => {
  const consumer = new SpatialInkStrokeConsumer();
  const first: SpatialInkStrokeSample[] = [
    { strokeId: 'stroke-a', pointerId: 'p1', x: 0, y: 0, tsMs: 100 },
    { strokeId: 'stroke-a', pointerId: 'p1', x: 100, y: 100, tsMs: 116 },
  ];
  const filtered = first.map((sample) => consumer.consume(sample));
  assert.ok(filtered[1] !== null && filtered[1]!.x < 100, 'active stroke is being smoothed');

  assert.equal(consumer.endStroke('other-stroke'), false, 'stale end event for another stroke is ignored');
  assert.equal(consumer.strokeId, 'stroke-a');
  assert.equal(consumer.endStroke('stroke-a'), true);
  assert.equal(consumer.strokeId, null);
  assert.equal(consumer.pointerId, null);
  assert.equal(consumer.lastPoint, null);

  const restarted = consumer.consume({ strokeId: 'stroke-a', pointerId: 'p1', x: 500, y: 500, tsMs: 50 });
  assert.deepEqual(restarted, { x: 500, y: 500 },
    'same stroke id after end starts a fresh filter/timestamp epoch, even with an earlier timestamp');
  assert.equal(consumer.endStroke(), true, 'omitting stroke id ends the active stroke');
  assert.equal(consumer.endStroke(), false);
});

test('SpatialInkStrokeConsumer resets on pointer switch and new stroke id without blending epochs', () => {
  const consumer = new SpatialInkStrokeConsumer();
  consumer.consume({ strokeId: 'same', pointerId: 'a', x: 0, y: 0, tsMs: 100 });
  const smoothed = consumer.consume({ strokeId: 'same', pointerId: 'a', x: 200, y: 0, tsMs: 116 });
  assert.ok(smoothed !== null && smoothed.x > 0 && smoothed.x < 200, 'same pointer continues smoothing');

  const switched = consumer.consume({ strokeId: 'same', pointerId: 'b', x: 500, y: 0, tsMs: 132 });
  assert.deepEqual(switched, { x: 500, y: 0 }, 'pointer switch must start a fresh filter at the raw sample');
  assert.equal(consumer.pointerId, 'b');

  const numericPointer = consumer.consume({ strokeId: 'same', pointerId: 7, x: 300, y: 0, tsMs: 116 });
  assert.deepEqual(numericPointer, { x: 300, y: 0 },
    'pointer identity switch also resets the monotonic timestamp epoch');
  assert.equal(consumer.pointerId, 7);

  const newStroke = consumer.consume({ strokeId: 'next', pointerId: 7, x: 600, y: 0, tsMs: 134 });
  assert.deepEqual(newStroke, { x: 600, y: 0 }, 'new strokeId starts fresh even on the same pointer');
  assert.equal(consumer.strokeId, 'next');
});

test('Layer1RuntimeConnector routes Spatial Ink samples through the runtime consumer and runtime/close resets it', async () => {
  const runtime = new NewtypeRuntime();
  const client = {
    close() {},
  } as unknown as Layer1Rpc;
  const connector = new Layer1RuntimeConnector(runtime, client);
  assert.deepEqual(
    connector.pushSpatialInkStrokeSample({ strokeId: 'connector', pointerId: 11, x: 0, y: 0, tsMs: 100 }),
    { x: 0, y: 0 },
  );
  const filtered = connector.pushSpatialInkStrokeSample({ strokeId: 'connector', pointerId: 11, x: 100, y: 0, tsMs: 116 });
  assert.ok(filtered !== null && filtered.x < 100);
  assert.equal(runtime.spatialInkStrokeConsumer.strokeId, 'connector');
  assert.equal(runtime.spatialInkStrokeConsumer.lastPoint, filtered);

  assert.equal(connector.endSpatialInkStroke('connector'), true);
  assert.equal(runtime.spatialInkStrokeConsumer.strokeId, null);
  connector.pushSpatialInkStrokeSample({ strokeId: 'connector', pointerId: 11, x: 5, y: 5, tsMs: 132 });

  runtime.resetTransientState();
  assert.equal(runtime.spatialInkStrokeConsumer.strokeId, null, 'session reset clears in-flight ink filter state');
  connector.pushSpatialInkStrokeSample({ strokeId: 'connector', pointerId: 11, x: 5, y: 5, tsMs: 148 });
  await connector.close();
  assert.equal(runtime.spatialInkStrokeConsumer.strokeId, null, 'connector close clears spatial ink consumer state');
});
