import test from 'node:test';
import assert from 'node:assert/strict';
import { AttentionBus } from '../src/index.js';

test('AttentionBus weights dwell + regression + hover∩gaze and decays over time', () => {
  const bus = new AttentionBus({ halfLifeMs: 8_000 });
  bus.ingest({ t: 'gaze', x: 100, y: 100, dwellMs: 1200, conf: 0.9, ts: 10_000 });
  bus.ingest({ t: 'hover', target: 'eq_1', enterTs: 9_000, leaveTs: 10_500, dwellMs: 3_000 });
  bus.ingest({ t: 'regress', target: 'eq_1', count: 2, ts: 10_500 });

  const wNow = bus.computeContextWeights(10_500);
  assert.ok(wNow.eq_1 > 2.5, `expected high weight, got ${wNow.eq_1}`);

  const wHalf = bus.computeContextWeights(18_500);
  assert.ok(Math.abs(wHalf.eq_1 - wNow.eq_1 / 2) < 0.05);
});

test('AttentionBus emits expand_node and fade_out modulation signals', () => {
  const bus = new AttentionBus({ nodeFocusExpandMs: 1_200, awayFadeOutMs: 4_000 });
  const bounds = { x: 0, y: 0, width: 200, height: 200 };

  bus.ingest({ t: 'pointer', x: 50, y: 50, ts: 1_000 });
  assert.equal(bus.evaluateModulation(bounds, 'node_a', 1_000).kind, 'none');
  assert.equal(bus.evaluateModulation(bounds, 'node_a', 2_300).kind, 'expand_node');

  bus.ingest({ t: 'pointer', x: 500, y: 500, ts: 2_400 });
  assert.equal(bus.evaluateModulation(bounds, null, 6_500).kind, 'fade_out');
});
