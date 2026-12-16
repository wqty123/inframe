import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DeicticTimeline,
  IdtFixationDetector,
  OneEuroFilter2D,
} from '../src/gaze-pipeline.js';

test('OneEuroFilter2D dampens jitter during fixation and IdtFixationDetector extracts clean fixations', () => {
  const filter = new OneEuroFilter2D(1.0, 0.007);
  const detector = new IdtFixationDetector({ maxDispersion: 0.03, minDurationMs: 100 });

  const rawPoints = [
    { x: 0.25, y: 0.4, ts: 1000 },
    { x: 0.255, y: 0.402, ts: 1050 },
    { x: 0.248, y: 0.399, ts: 1120 },
    { x: 0.252, y: 0.401, ts: 1180 },
  ];

  for (const p of rawPoints) {
    const s = filter.filter(p.x, p.y, p.ts);
    detector.push({ x: s.x, y: s.y, conf: 0.9, ts: p.ts });
  }

  // Saccade jump to another region flushes the first fixation
  const fix1 = detector.push({ x: 0.78, y: 0.62, conf: 0.9, ts: 1240 });
  assert.ok(fix1 !== null);
  assert.ok(fix1.durationMs >= 150);
  assert.ok(Math.abs(fix1.cx - 0.25) < 0.02);
});

test('DeicticTimeline binds multi-deictic utterances with eye-voice span compensation', () => {
  const timeline = new DeicticTimeline(200);
  timeline.recordFixation({ cx: 0.22, cy: 0.35, startTs: 1000, endTs: 1400, durationMs: 400 });
  timeline.recordFixation({ cx: 0.75, cy: 0.65, startTs: 2600, endTs: 3000, durationMs: 400 });

  const a1 = timeline.bindUtterance('Why did this chart drop?', 1400);
  const a2 = timeline.bindUtterance('Was it this change?', 3000);

  assert.equal(a1?.gazeFixation?.cx, 0.22);
  assert.equal(a1?.outlineStyle, 'gaze_blue_ring');
  assert.equal(a2?.gazeFixation?.cx, 0.75);
  assert.equal(timeline.getAttachments().length, 2);
});
