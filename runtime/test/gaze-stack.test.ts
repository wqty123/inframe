import assert from 'node:assert/strict';
import test from 'node:test';
import { GazePronounStack, RegressionHintDetector, type AttentionSample } from '../src/gaze-stack.js';

const screen = { width: 1920, height: 1080 };
const fixation = (ts: number, x: number, y: number, targetId: string): AttentionSample => ({
  ts, x, y, targetId, confidence: 0.95, sigmaPx: 18,
});

test('Gaze pronoun stack resolves $1/$2 and expires after 5s', () => {
  const stack = new GazePronounStack(screen, { roiSize: 128, dwellMs: 150 });
  stack.push(fixation(0, 100, 100, 'chart-A'));
  assert.equal(stack.push(fixation(160, 100, 100, 'chart-A')).length, 1);
  stack.push(fixation(300, 500, 100, 'chart-B'));
  assert.equal(stack.push(fixation(460, 500, 100, 'chart-B')).length, 1);
  stack.push(fixation(600, 900, 100, 'chart-C'));
  stack.push(fixation(760, 900, 100, 'chart-C'));

  assert.deepEqual(stack.slotsSnapshot().map((slot) => [slot.pronoun, slot.targetId]), [
    ['$1', 'chart-A'],
    ['$2', 'chart-B'],
    ['$3', 'chart-C'],
  ]);

  const pair = stack.resolve('把这两个对齐');
  assert.deepEqual(pair.tokens, ['$1', '$2']);
  assert.deepEqual(pair.slots.map((slot) => slot.targetId), ['chart-A', 'chart-B']);

  const second = stack.resolve('$2 改成中文');
  assert.deepEqual(second.slots.map((slot) => slot.targetId), ['chart-B']);

  const expired = stack.resolve('这两个', 6000);
  assert.deepEqual(expired.slots, [], 'fixations older than 5s must not resolve');
});

test('Regression saccades raise a microglow that fades after 1s of gaze absence', () => {
  const detector = new RegressionHintDetector(screen, { roiSize: 128, regressionWindowMs: 1200, fadeMs: 1000 });
  assert.equal(detector.push(fixation(0, 200, 200, 'p1')).visible, false);
  assert.equal(detector.push(fixation(300, 800, 200, 'p2')).visible, false);

  const regression = detector.push(fixation(600, 200, 200, 'p1'));
  assert.equal(regression.visible, true);
  assert.equal(regression.reason, 'regression');
  assert.deepEqual(regression.roi, { x: 136, y: 136, width: 128, height: 128 });

  assert.equal(detector.tick(1599).visible, true, 'still visible within 1s');
  assert.equal(detector.tick(1601).visible, false, 'faded after 1s without gaze');

  detector.push(fixation(2000, 200, 200, 'p3'));
  detector.push(fixation(2300, 800, 200, 'p4'));
  const again = detector.push(fixation(2600, 200, 200, 'p3'));
  assert.equal(again.visible, true);
  const held = detector.push(fixation(3500, 200, 200, 'p3'));
  assert.equal(held.visible, true, 'gaze inside the ROI refreshes the hint');
  assert.equal(detector.tick(4501).visible, false);
});
