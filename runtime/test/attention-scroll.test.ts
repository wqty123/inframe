import assert from 'node:assert/strict';
import test from 'node:test';
import { AttentionEngine } from '../src/attention.js';

test('gaze-free scroll dwell exposes blockage after a paused scroll burst (#132)', () => {
  const engine = new AttentionEngine();
  engine.ingest({ kind: 'scroll', ts: 1_000, deltaY: 120 });
  engine.ingest({ kind: 'scroll', ts: 1_200, deltaY: 120 });

  const early = engine.detectCognitiveBlockage(3_000);
  assert.equal(early.detected, false);
  assert.equal(early.source, 'scroll');
  assert.equal(early.scrollDwellMs, 1_800);

  const dwell = engine.detectCognitiveBlockage(3_700);
  assert.equal(dwell.detected, true);
  assert.equal(dwell.source, 'scroll');
  assert.equal(dwell.dwellMs, 2_500);
  assert.equal(dwell.scrollDwellMs, 2_500);
  assert.equal(dwell.regressionSaccades, 0);
  assert.equal(dwell.pointerMicroMovement, false);

  // Stale scroll evidence must not linger forever (user walked away from the desk).
  assert.equal(engine.detectCognitiveBlockage(11_300).detected, false);
});

test('scroll_hesitation dwell grows with elapsed time and is reset by later scrolling', () => {
  const engine = new AttentionEngine();
  engine.ingest({ kind: 'scroll_hesitation', ts: 1_000, dwellMs: 2_000 });
  assert.equal(engine.detectCognitiveBlockage(1_200).detected, false);
  assert.equal(engine.detectCognitiveBlockage(1_200).scrollDwellMs, 2_200);
  assert.equal(engine.detectCognitiveBlockage(1_500).detected, true);

  engine.ingest({ kind: 'scroll', ts: 2_000, deltaY: -80 });
  const resumed = engine.detectCognitiveBlockage(2_100);
  assert.equal(resumed.detected, false);
  assert.equal(resumed.scrollDwellMs, 100);
  assert.equal(resumed.source, 'scroll');

  // Omitted dwellMs falls back to elapsed time since the hesitation timestamp.
  const derived = new AttentionEngine();
  derived.ingest({ kind: 'scroll_hesitation', ts: 1_000 });
  assert.equal(derived.detectCognitiveBlockage(3_400).detected, false);
  assert.equal(derived.detectCognitiveBlockage(3_600).detected, true);
});

test('active scrolling keeps the scroll fallback clear', () => {
  const engine = new AttentionEngine();
  for (let ts = 0; ts <= 5_000; ts += 100) {
    engine.ingest({ kind: 'scroll', ts, deltaY: ts % 200 === 0 ? 120 : -120 });
  }
  const active = engine.detectCognitiveBlockage(5_000);
  assert.equal(active.detected, false);
  assert.equal(active.scrollDwellMs, 0);

  // An explicit zero-delta scroll is not motion and must not hide the pause that follows.
  engine.ingest({ kind: 'scroll', ts: 5_100, deltaX: 0, deltaY: 0 });
  const still = engine.detectCognitiveBlockage(7_500);
  assert.equal(still.detected, true);
  assert.equal(still.scrollDwellMs, 2_500);
});

test('pointer jitter without traversal triggers the gaze-free fallback', () => {
  const engine = new AttentionEngine();
  const jitter: ReadonlyArray<readonly [number, number]> = [
    [100, 100], [106, 102], [98, 99], [105, 101], [99, 100], [104, 102],
  ];
  jitter.forEach(([x, y], index) => engine.ingest({ kind: 'pointer', x, y, ts: 1_000 + index * 400 }));

  const blocked = engine.detectCognitiveBlockage(3_000);
  assert.equal(blocked.source, 'pointer');
  assert.equal(blocked.detected, true);
  assert.equal(blocked.pointerMicroMovement, true);
  assert.equal(blocked.dwellMs, 0);

  // After the lookback window the jitter is stale and must not linger.
  assert.equal(engine.detectCognitiveBlockage(6_000).detected, false);
});

test('sustained purposeful pointer travel is not micro-movement', () => {
  const engine = new AttentionEngine();
  for (let i = 0; i < 6; i += 1) {
    engine.ingest({ kind: 'pointer', x: 100 + i * 80, y: 100, ts: 1_000 + i * 400 });
  }
  const result = engine.detectCognitiveBlockage(3_000);
  assert.equal(result.pointerMicroMovement, false);
  assert.equal(result.detected, false);
});

test('recent confident gaze keeps the original gaze path and takes precedence', () => {
  const engine = new AttentionEngine();
  // Scroll dwell alone would say "blocked" here ...
  engine.ingest({ kind: 'scroll', ts: 0, deltaY: 100 });
  // ... but a confident gaze sample inside the 2s window keeps the gaze path.
  engine.ingest({ kind: 'gaze', x: 10, y: 10, confidence: 0.9, sigmaPx: 20, dwellMs: 100, ts: 3_000 });
  const gaze = engine.detectCognitiveBlockage(3_100);
  assert.equal(gaze.source, 'gaze');
  assert.equal(gaze.detected, false);
  assert.equal(gaze.scrollDwellMs, 0);
  assert.equal(gaze.pointerMicroMovement, false);

  // Regression saccades still drive detection exactly as before (#78/#95).
  const now = 10_000;
  const xs = [100, 180, 110, 175, 105, 170];
  xs.forEach((x, index) => engine.ingest({
    kind: 'gaze', x, y: 200, confidence: 0.9, sigmaPx: 20, dwellMs: 100, ts: now - 500 + index * 50,
  }));
  const trail = engine.gazeTrail(2_000, now);
  const regression = engine.detectCognitiveBlockage(now, trail);
  assert.equal(regression.detected, true);
  assert.equal((regression.regressionSaccades ?? 0) >= 2, true);
  assert.equal(regression.source, 'gaze');

  // Existing gaze-dwell threshold still applies.
  const dweller = new AttentionEngine();
  dweller.ingest({ kind: 'gaze', x: 10, y: 10, confidence: 0.9, sigmaPx: 20, dwellMs: 2_500, ts: 1_000 });
  assert.equal(dweller.detectCognitiveBlockage(1_500).detected, true);
});

test('low-confidence gaze is ignored and the scroll fallback still applies', () => {
  const engine = new AttentionEngine();
  engine.ingest({ kind: 'scroll', ts: 0, deltaY: 200 });
  engine.ingest({ kind: 'gaze', x: 100, y: 100, confidence: 0.05, sigmaPx: 40, dwellMs: 5_000, ts: 2_600 });
  const result = engine.detectCognitiveBlockage(2_600);
  assert.equal(result.source, 'scroll');
  assert.equal(result.detected, true);
  assert.equal(result.scrollDwellMs, 2_600);
});

test('reset clears scroll fallback state and scroll signals participate in age pruning', () => {
  const engine = new AttentionEngine({ windowMs: 1_000 });
  engine.ingest({ kind: 'scroll', ts: 1_000, deltaY: 50 });
  assert.equal(engine.recentSignalsCount, 1);
  engine.ingest({ kind: 'scroll_hesitation', ts: 1_100, dwellMs: 50 });
  assert.equal(engine.recentSignalsCount, 2);
  engine.ingest({ kind: 'utterance', phrase: 'later', spokenTs: 5_000 });
  // windowMs=1000: the scroll signals at ts 1000/1100 are pruned by their ts.
  assert.equal(engine.recentSignalsCount, 1);

  engine.reset();
  const cleared = engine.detectCognitiveBlockage(8_000);
  assert.equal(cleared.detected, false);
  assert.equal(cleared.scrollDwellMs, 0);
  assert.equal(cleared.pointerMicroMovement, false);
  assert.equal(cleared.source, 'none');
});
