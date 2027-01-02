import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LOCAL_FIRST_FEEDBACK_ACTIONS,
  LOCAL_FIRST_FEEDBACK_BUDGETS,
  evaluateLocalFirstFeedbackGate,
  localFirstFeedbackPercentile,
} from '../src/web-mv3/local-first-feedback-gate.js';

function sample(n: number, value = 8): number[] { return Array.from({ length: n }, () => value); }

test('local-first feedback gate uses linear p50/p95 and passes under budget', () => {
  const samples = {
    strokeStart: [5, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    circleHitHighlight: sample(8, 20),
    idiomorphInPlace: sample(8, 10),
    scrollClear: sample(8, 15),
  };
  assert.equal(LOCAL_FIRST_FEEDBACK_BUDGETS.strokeStart.p95Ms, 16.7, 'one 60Hz frame budget is 16.7ms');
  assert.equal(LOCAL_FIRST_FEEDBACK_BUDGETS.idiomorphInPlace.p95Ms, 16.7);
  const result = evaluateLocalFirstFeedbackGate(samples);
  assert.equal(result.pass, true, JSON.stringify(result.failures));
  assert.equal(result.actions.strokeStart.p50Ms, 10.5);
  assert.equal(result.actions.strokeStart.p95Ms, 14.55);
  assert.equal(result.actions.strokeStart.maxMs, 15);
  assert.equal(localFirstFeedbackPercentile([1, 2, 3, 4], 0.5), 2.5);
});

test('local-first feedback gate fails on p95, max, or insufficient samples', () => {
  const slow = {
    strokeStart: sample(8, 17),
    circleHitHighlight: sample(8, 20),
    idiomorphInPlace: sample(8, 10),
    scrollClear: sample(8, 15),
  };
  const r1 = evaluateLocalFirstFeedbackGate(slow);
  assert.equal(r1.pass, false);
  assert.ok(r1.failures.some((f) => f.includes('strokeStart: p95')));

  const burst = { ...slow, strokeStart: [...sample(8, 8), 99] };
  const r2 = evaluateLocalFirstFeedbackGate(burst);
  assert.equal(r2.pass, false);
  assert.ok(r2.failures.some((f) => f.includes('strokeStart: max')));

  const missing = { ...slow, strokeStart: sample(4, 8) };
  const r3 = evaluateLocalFirstFeedbackGate(missing);
  assert.equal(r3.pass, false);
  assert.ok(r3.failures.some((f) => f.includes('insufficient samples')));
  assert.equal(Object.keys(r3.actions).length, LOCAL_FIRST_FEEDBACK_ACTIONS.length);
});

test('local-first feedback gate rejects empty / non-finite samples fail-closed', () => {
  const r = evaluateLocalFirstFeedbackGate({ strokeStart: [Number.NaN, -1], circleHitHighlight: [], idiomorphInPlace: [], scrollClear: [] });
  assert.equal(r.pass, false);
  assert.equal(r.actions.strokeStart.count, 0);
  for (const action of LOCAL_FIRST_FEEDBACK_ACTIONS) assert.equal(r.actions[action].pass, false);
});
