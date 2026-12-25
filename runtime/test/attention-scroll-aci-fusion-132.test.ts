import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AttentionEngine,
  IDT_ACI_HARD_MAX_PX,
  fuseScrollHesitationWithAci,
  type CognitiveBlockageDetection,
  type ScrollAciFusionSignal,
} from '../src/attention.js';

const quietGaze: CognitiveBlockageDetection = {
  detected: false,
  regressionSaccades: 0,
  dwellMs: 500,
  source: 'gaze',
  scrollDwellMs: 0,
  pointerMicroMovement: false,
};

const blockedGaze: CognitiveBlockageDetection = {
  detected: true,
  regressionSaccades: 4,
  dwellMs: 900,
  source: 'gaze',
  scrollDwellMs: 0,
  pointerMicroMovement: false,
};

test('scroll/ACI fusion gate quality maps baseline to 1 and the 90 px cap to 0', () => {
  const quality = (adaptiveThresholdPx: number, baselineThresholdPx?: number): number =>
    fuseScrollHesitationWithAci({
      blockage: quietGaze,
      scrollDwellMs: 0,
      adaptiveThresholdPx,
      ...(baselineThresholdPx === undefined ? {} : { baselineThresholdPx }),
    }).gazeGateQuality;

  assert.equal(quality(0), 1);
  assert.equal(quality(45), 1, 'at or below the baseline gate stays fully reliable');
  assert.ok(Math.abs(quality(67.5) - 0.5) < 1e-12, 'midpoint between baseline and cap is 0.5');
  assert.equal(quality(IDT_ACI_HARD_MAX_PX), 0);
  assert.equal(quality(1_000), 0, 'out-of-range thresholds clamp to the hard cap');
  assert.equal(quality(Number.NaN), 1, 'a non-finite threshold falls back to the baseline');
  assert.equal(quality(30, 30), 1, 'a custom baseline anchors the scale');
  assert.equal(quality(60, 30), 0.5, 'a custom baseline anchors the midpoint too');
  assert.equal(quality(90, 30), 0, 'a custom baseline still stops at the hard cap');
  assert.equal(quality(-5), 1);
});

test('reliable ACI keeps gaze precedence; wide ACI promotes scroll hesitation', () => {
  const input = { blockage: quietGaze, scrollDwellMs: 3_600 };
  const reliable = fuseScrollHesitationWithAci({ ...input, adaptiveThresholdPx: 45 });
  assert.equal(reliable.detected, false);
  assert.equal(reliable.source, 'gaze');
  assert.equal(reliable.scrollPromoted, false);
  assert.equal(reliable.scrollWeight, 1);
  assert.equal(reliable.priority, 0);

  const wide = fuseScrollHesitationWithAci({ ...input, adaptiveThresholdPx: 85 });
  assert.equal(wide.gazeGateQuality < 0.5, true);
  assert.equal(wide.detected, true);
  assert.equal(wide.source, 'scroll');
  assert.equal(wide.scrollPromoted, true);
  assert.equal(wide.priority, 0.75);

  // Exactly at the unreliable boundary (quality 0.5) the gaze verdict still wins.
  const boundary = fuseScrollHesitationWithAci({ ...input, adaptiveThresholdPx: 67.5 });
  assert.equal(boundary.gazeGateQuality, 0.5);
  assert.equal(boundary.scrollPromoted, false);
  assert.equal(boundary.detected, false);
  const pastBoundary = fuseScrollHesitationWithAci({ ...input, adaptiveThresholdPx: 68 });
  assert.equal(pastBoundary.scrollPromoted, true);

  // Gaze evidence that already detected a blockage is never overridden.
  const alreadyBlocked = fuseScrollHesitationWithAci({
    blockage: blockedGaze, scrollDwellMs: 3_600, adaptiveThresholdPx: 90,
  });
  assert.equal(alreadyBlocked.detected, true);
  assert.equal(alreadyBlocked.source, 'gaze');
  assert.equal(alreadyBlocked.scrollPromoted, false);
});

test('scroll hesitation weight is normalized and only a full dwell promotes', () => {
  const at = (scrollDwellMs: number, extra: { scrollBlockageDwellMs?: number } = {}): ScrollAciFusionSignal =>
    fuseScrollHesitationWithAci({
      blockage: quietGaze, scrollDwellMs, adaptiveThresholdPx: 85, ...extra,
    });

  const half = at(1_250);
  assert.equal(half.scrollWeight, 0.5);
  assert.equal(half.detected, false);
  assert.equal(half.priority, 0);

  const below = at(2_499);
  assert.ok(below.scrollWeight < 1);
  assert.equal(below.detected, false);

  assert.equal(at(2_500).scrollWeight, 1);
  assert.equal(at(2_500).detected, true);
  assert.equal(at(2_500).scrollPromoted, true);

  // A custom hesitation threshold rescales the weight.
  assert.equal(at(1_000, { scrollBlockageDwellMs: 1_000 }).detected, true);
  assert.equal(at(500, { scrollBlockageDwellMs: 1_000 }).scrollWeight, 0.5);

  // Invalid/negative dwell is treated as no hesitation, never as a negative weight.
  assert.equal(at(-50).scrollWeight, 0);
  assert.equal(at(Number.NaN).scrollWeight, 0);
  assert.equal(at(Number.POSITIVE_INFINITY).scrollWeight, 0);
});

test('fusion priority sums converging evidence and is modulated by ACI gate quality', () => {
  const priority = (blockage: CognitiveBlockageDetection, adaptiveThresholdPx: number, scrollDwellMs = 0): number =>
    fuseScrollHesitationWithAci({ blockage, scrollDwellMs, adaptiveThresholdPx }).priority;

  assert.equal(priority(blockedGaze, 45), 1, 'reliable gaze-only blockage is top priority');
  assert.equal(priority(blockedGaze, 67.5), 0.75);
  assert.equal(priority(blockedGaze, IDT_ACI_HARD_MAX_PX), 0.5, 'an unreliable gate halves gaze weight');

  // Both channels agreeing saturate the priority at 1.
  assert.equal(priority(blockedGaze, 67.5, 2_500), 1);
  assert.equal(priority(blockedGaze, 45, 2_500), 1);

  const pointer: CognitiveBlockageDetection = {
    detected: true, regressionSaccades: 0, dwellMs: 0, source: 'pointer', scrollDwellMs: 0, pointerMicroMovement: true,
  };
  assert.equal(priority(pointer, 45), 0.75);
  assert.equal(priority(quietGaze, 45, 2_500), 0, 'nothing detected means no hint priority');
  assert.ok(priority(quietGaze, 85, 2_500) > 0, 'a promoted scroll fallback has priority');
});

test('fusion never mutates its input and stays bounded for inconsistent states', () => {
  const frozen = Object.freeze({ ...quietGaze, scrollDwellMs: 0 });
  const result = fuseScrollHesitationWithAci({
    blockage: frozen, scrollDwellMs: 5_000, adaptiveThresholdPx: 85,
  });
  assert.equal(frozen.detected, false);
  assert.equal(frozen.source, 'gaze');
  assert.ok(result.priority >= 0 && result.priority <= 1);
  assert.ok(result.gazeGateQuality >= 0 && result.gazeGateQuality <= 1);
  assert.ok(result.scrollWeight >= 0 && result.scrollWeight <= 1);

  // A raw scroll dwell with a non-gaze/false verdict still recovers the scroll source.
  const orphan: CognitiveBlockageDetection = { ...quietGaze, source: 'none' };
  const recovered = fuseScrollHesitationWithAci({
    blockage: orphan, scrollDwellMs: 2_500, adaptiveThresholdPx: 45,
  });
  assert.equal(recovered.detected, true);
  assert.equal(recovered.source, 'scroll');
  assert.equal(recovered.scrollPromoted, false);
  assert.equal(recovered.priority, 0.75);
});

test('AttentionEngine fusion connects scroll_hesitation with ACI without changing blockage verdicts', () => {
  const engine = new AttentionEngine();
  engine.ingest({ kind: 'scroll_hesitation', ts: 1_000, dwellMs: 2_000 });
  engine.ingest({ kind: 'gaze', x: 400, y: 400, confidence: 0.9, sigmaPx: 20, dwellMs: 1_000, ts: 2_500 });

  const before = engine.detectCognitiveBlockage(2_600);
  assert.equal(before.source, 'gaze');
  assert.equal(before.detected, false);
  assert.equal(before.scrollDwellMs, 0, 'the gaze verdict still zeroes its scroll field');
  assert.equal(engine.scrollHesitationDwellMs(2_600), 3_600, 'the raw scroll channel stays readable');

  const reliable = engine.detectAciAttentionFusion(2_600, 45);
  assert.equal(reliable.detected, false);
  assert.equal(reliable.source, 'gaze');
  assert.equal(reliable.scrollPromoted, false);
  assert.equal(reliable.gazeGateQuality, 1);

  const unreliable = engine.detectAciAttentionFusion(2_600, 85);
  assert.equal(unreliable.detected, true);
  assert.equal(unreliable.source, 'scroll');
  assert.equal(unreliable.scrollPromoted, true);
  assert.equal(unreliable.scrollWeight, 1);
  assert.equal(unreliable.priority, 0.75);

  // The fusion call leaves the pre-existing verdict bit-for-bit unchanged.
  assert.deepEqual(engine.detectCognitiveBlockage(2_600), before);
  assert.deepEqual(engine.detectAciAttentionFusion(2_600, 85), unreliable);

  // Explicit options are honoured and a later scroll resets the hesitation channel.
  assert.equal(engine.detectAciAttentionFusion(2_600, 85, { scrollBlockageDwellMs: 10_000 }).scrollPromoted, false);
  engine.ingest({ kind: 'scroll', ts: 2_700, deltaY: 60 });
  const resumed = engine.detectAciAttentionFusion(2_800, 85);
  assert.equal(resumed.scrollPromoted, false);
  assert.equal(resumed.detected, false);
  assert.ok(resumed.scrollWeight < 1);
});

test('scroll-hesitation dwell expires at the evidence TTL for fusion as well', () => {
  const engine = new AttentionEngine();
  engine.ingest({ kind: 'scroll_hesitation', ts: 1_000, dwellMs: 1_500 });
  assert.equal(engine.scrollHesitationDwellMs(11_000), 11_500);
  assert.equal(engine.scrollHesitationDwellMs(11_001), 0, '10s TTL ends scroll evidence');
  assert.equal(engine.detectAciAttentionFusion(11_001, 85).detected, false);

  // Default TimeStamp argument is allowed (Date.now) without throwing.
  assert.equal(typeof engine.scrollHesitationDwellMs(), 'number');
  assert.equal(typeof engine.detectAciAttentionFusion(Date.now(), 45).detected, 'boolean');
});
