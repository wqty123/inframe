import test from 'node:test';
import assert from 'node:assert/strict';
import type { AttentionEvent } from '@inframe/core-types';
import { AttentionBus } from '../src/index.js';

function eventTs(event: AttentionEvent): number {
  return event.t === 'hover' ? event.leaveTs : event.ts;
}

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

test('AttentionBus prunes history with a head pointer and compacts the dead prefix', () => {
  const bus = new AttentionBus({ windowMs: 1_000 });
  const internal = bus as unknown as { history: unknown[]; historyHead: number };
  const start = 10_000;

  // 10s of 250Hz gaze (2500 events) with a 1s window: at most 251 entries stay live.
  for (let i = 0; i < 2500; i++) {
    bus.ingest({ t: 'gaze', x: 100 + (i % 7), y: 100, dwellMs: 4, conf: 0.9, ts: start + i * 4 });
  }

  const now = start + 2499 * 4;
  const state = bus.getState(now);
  assert.equal(state.history.length, 251);
  const first = state.history[0];
  const last = state.history[state.history.length - 1];
  assert.equal(first?.t === 'gaze' ? first.ts : -1, now - 1_000);
  assert.equal(last?.t === 'gaze' ? last.ts : -1, now);

  // The backing array is compacted instead of growing to 2500 and being re-filtered per frame.
  assert.ok(internal.history.length <= 600, `backing array must stay bounded, got ${internal.history.length}`);
  assert.ok(internal.historyHead < internal.history.length);

  // Advancing time past the whole window drains the buffer completely.
  const later = bus.getState(now + 5_000);
  assert.deepEqual(later.history, []);
  assert.equal(internal.history.length, 0);
  assert.equal(internal.historyHead, 0);
});

test('AttentionBus head-pointer window matches filter semantics for mixed 4ms events', () => {
  const bus = new AttentionBus({ windowMs: 1_000 });
  const internal = bus as unknown as { history: AttentionEvent[]; historyHead: number };
  const ingested: AttentionEvent[] = [];

  const feed = (event: AttentionEvent, at: number): void => {
    ingested.push(event);
    bus.ingest(event);
    const live = bus.getState(at).history;
    const expected = ingested.filter((e) => eventTs(e) >= at - 1_000);
    assert.deepEqual(live, expected, `history mismatch at ts=${at}`);
  };

  for (let i = 0; i < 400; i++) {
    const ts = 1_000 + i * 4;
    const mod = i % 4;
    if (mod === 0) {
      feed({ t: 'pointer', x: 100, y: 100 + (i % 3), ts }, ts);
    } else if (mod === 1) {
      feed({ t: 'gaze', x: 100, y: 100, dwellMs: 4, conf: 0.9, ts }, ts);
    } else if (mod === 2) {
      feed({ t: 'hover', target: `n${i % 5}`, enterTs: ts - 8, leaveTs: ts, dwellMs: 8 }, ts);
    } else {
      feed({ t: 'regress', target: `n${i % 5}`, count: 1, ts }, ts);
    }
  }

  // 400 events * 4ms = 1.6s span, 1s window => ~250 live entries, backing buffer bounded.
  const tail = bus.getState(1_000 + 399 * 4).history;
  assert.ok(tail.length >= 248 && tail.length <= 252, `expected ~250 live entries, got ${tail.length}`);
  assert.ok(internal.history.length <= 600, `backing array must stay bounded, got ${internal.history.length}`);
  for (let i = 1; i < tail.length; i++) {
    assert.ok(eventTs(tail[i]!) > eventTs(tail[i - 1]!), 'history must stay in timestamp order');
  }

  bus.reset();
  assert.equal(internal.history.length, 0);
  assert.equal(internal.historyHead, 0);
  assert.deepEqual(bus.getState(1_000 + 399 * 4).history, []);
  assert.deepEqual(bus.computeContextWeights(1_000 + 399 * 4), {});
});
