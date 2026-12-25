import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AdaptiveConformalThreshold,
  AttentionEngine,
  IDT_ACI_HARD_MAX_PX,
  IdtFixationDetector,
} from '../src/attention.js';

/** Deterministic 32-bit LCG so coverage and reset assertions are reproducible. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1_664_525, state) + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

/** Drive the detector with seeded jitter around (500, 500) at a 62.5Hz sample cadence. */
function driveDetector(detector: IdtFixationDetector, amplitudePx: number, samples: number, seed: number) {
  const rand = seededRandom(seed);
  const fixations: Array<ReturnType<IdtFixationDetector['push']>> = [];
  const thresholds: number[] = [];
  for (let i = 0; i < samples; i += 1) {
    const x = 500 + (rand() * 2 - 1) * amplitudePx;
    const y = 500 + (rand() * 2 - 1) * amplitudePx;
    fixations.push(detector.push(x, y, 0.9, i * 16));
    thresholds.push(detector.dispersionThresholdPx);
  }
  return { fixations, thresholds };
}

test('ACI quantile threshold converges to the 90% coverage target (#132 proposal 5)', () => {
  // Exponential(mean 25px) dispersion scores: the population 90th percentile is ~57.6px,
  // well below the hard cap, so a correct ACI loop should hit the coverage target.
  const rand = seededRandom(0xac1);
  const tracker = new AdaptiveConformalThreshold({ initialThresholdPx: 45 });
  let covered = 0;
  let total = 0;
  for (let i = 0; i < 6_000; i += 1) {
    const scorePx = -Math.log(1 - rand()) * 25;
    if (i >= 3_000) {
      total += 1;
      if (scorePx <= tracker.thresholdPx) covered += 1;
    }
    tracker.observe(scorePx);
  }
  const coverage = covered / total;
  assert.ok(coverage >= 0.87 && coverage <= 0.93, `expected ~0.90 coverage, got ${coverage}`);
  assert.ok(tracker.thresholdPx > 45, `threshold should widen from 45, got ${tracker.thresholdPx}`);
  assert.ok(tracker.thresholdPx >= 4 && tracker.thresholdPx <= IDT_ACI_HARD_MAX_PX);
  assert.equal(tracker.sampleCount, 256);
  assert.notEqual(tracker.quantileLevel, 0.9);
});

test('IdtFixationDetector ACI threshold tightens on steady gaze and widens on noisy gaze', () => {
  const steady = new IdtFixationDetector(45, 100, { adaptive: true });
  assert.equal(steady.adaptiveThresholdEnabled, true);
  const steadyRun = driveDetector(steady, 5, 6_000, 7);
  assert.ok(steady.dispersionThresholdPx < 30, `steady threshold should tighten below 30px, got ${steady.dispersionThresholdPx}`);
  assert.ok(steady.dispersionThresholdPx >= 4, 'steady threshold stays above the floor');
  assert.ok(steadyRun.fixations.some((fixation) => fixation !== null), 'steady gaze still yields fixations');
  const steadyTail = steadyRun.thresholds.slice(-1_000);
  assert.ok(Math.max(...steadyTail) - Math.min(...steadyTail) < 10, 'threshold should settle near its converged value');

  const noisy = new IdtFixationDetector(45, 100, { adaptive: true });
  const noisyRun = driveDetector(noisy, 20, 6_000, 11);
  assert.ok(noisy.dispersionThresholdPx > 45, `noisy threshold should widen above 45px, got ${noisy.dispersionThresholdPx}`);
  assert.ok(noisy.dispersionThresholdPx <= IDT_ACI_HARD_MAX_PX);
  assert.ok(noisyRun.fixations.some((fixation) => fixation !== null));
});

test('ACI dispersion threshold is hard-capped at 90px regardless of requested options', () => {
  assert.equal(IDT_ACI_HARD_MAX_PX, 90);
  const tracker = new AdaptiveConformalThreshold({
    initialThresholdPx: 150, maxThresholdPx: 400, targetCoverage: 0.99, stepSize: 0.05,
  });
  assert.ok(tracker.thresholdPx <= 90, 'constructor must clamp the initial threshold');
  const rand = seededRandom(0xbad);
  let peak = tracker.thresholdPx;
  for (let i = 0; i < 4_000; i += 1) {
    tracker.observe(rand() * 100_000);
    peak = Math.max(peak, tracker.thresholdPx);
  }
  assert.equal(peak, 90);
  assert.equal(tracker.thresholdPx <= 90, true);

  const detector = new IdtFixationDetector(500, 100, { adaptive: true, maxThresholdPx: 300 });
  assert.equal(detector.dispersionThresholdPx, 90);
  driveDetector(detector, 80, 3_000, 13);
  assert.ok(detector.dispersionThresholdPx <= 90);
});

test('ACI threshold adaptation is decoupled from the regression-saccade gate', () => {
  const trail = Array.from({ length: 20 }, (_, i) => ({
    x: i % 2 === 0 ? 100 : 220, y: 300, confidence: 0.9, ts: 1_000 + i * 40,
  }));
  const legacyEngine = new AttentionEngine();
  const adaptiveEngine = new AttentionEngine();
  for (const sample of trail) {
    legacyEngine.ingest({ kind: 'gaze', ...sample, sigmaPx: 20, dwellMs: 0 });
    adaptiveEngine.ingest({ kind: 'gaze', ...sample, sigmaPx: 20, dwellMs: 0 });
  }
  const before = legacyEngine.detectCognitiveBlockage(1_800, trail);
  assert.equal(before.detected, true);
  assert.equal(before.source, 'gaze');
  assert.ok((before.regressionSaccades ?? 0) > 0);

  // The adaptive threshold moves (45 -> 90 on this alternating saccade train) but the
  // saccade-gate heuristic reads only the gaze trail and must return the same decision.
  const detector = new IdtFixationDetector(45, 100, { adaptive: true });
  for (const sample of trail) detector.push(sample.x, sample.y, sample.confidence, sample.ts);
  assert.notEqual(detector.dispersionThresholdPx, 45, 'threshold should have adapted');
  const after = adaptiveEngine.detectCognitiveBlockage(1_800, trail);
  assert.deepEqual(after, before);
  assert.deepEqual(adaptiveEngine.gazeTrail(2_000, 1_800), legacyEngine.gazeTrail(2_000, 1_800));
});

test('IdtFixationDetector reset restores the initial threshold and reproduces identical runs', () => {
  const detector = new IdtFixationDetector(45, 100, { adaptive: true });
  const first = driveDetector(detector, 12, 3_000, 0x5eed);
  assert.ok(detector.dispersionThresholdPx < 45);

  detector.reset();
  assert.equal(detector.dispersionThresholdPx, 45);
  assert.equal(detector.flush(), null);
  const second = driveDetector(detector, 12, 3_000, 0x5eed);
  assert.deepEqual(second.thresholds, first.thresholds);
  assert.deepEqual(second.fixations, first.fixations);

  const tracker = new AdaptiveConformalThreshold({ initialThresholdPx: 30 });
  const rand = seededRandom(3);
  for (let i = 0; i < 500; i += 1) tracker.observe(rand() * 100);
  const beforeReset = tracker.thresholdPx;
  tracker.reset();
  assert.equal(tracker.thresholdPx, 30);
  assert.equal(tracker.sampleCount, 0);
  assert.equal(tracker.quantileLevel, 0.9);
  const randAgain = seededRandom(3);
  for (let i = 0; i < 500; i += 1) tracker.observe(randAgain() * 100);
  assert.equal(tracker.thresholdPx, beforeReset);
});

test('IdtFixationDetector keeps the legacy fixed gate unless ACI is explicitly enabled', () => {
  const detector = new IdtFixationDetector(45, 100);
  assert.equal(detector.adaptiveThresholdEnabled, false);
  assert.equal(detector.dispersionThresholdPx, 45);
  const run = driveDetector(detector, 20, 1_000, 99);
  assert.equal(detector.dispersionThresholdPx, 45);
  assert.equal(run.thresholds.every((threshold) => threshold === 45), true);

  const explicitOff = new IdtFixationDetector(45, 100, {
    adaptive: false, stepSize: 0.5, targetCoverage: 0.99,
  });
  assert.equal(explicitOff.adaptiveThresholdEnabled, false);
  assert.deepEqual(driveDetector(explicitOff, 20, 1_000, 99), run);
});
