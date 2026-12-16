import test from 'node:test';
import assert from 'node:assert/strict';
import { HybridAnchorTracker } from '../src/index.js';

test('HybridAnchorTracker applies dead-reckoning scroll delta and triggers anchor_lost after hysteresis', () => {
  const tracker = new HybridAnchorTracker({ minConfidence: 0.72, lostFrameThreshold: 3 });
  tracker.track(
    'a1',
    { kind: 'visual-patch', hwnd: 101, lastRect: { x: 100, y: 200, width: 300, height: 60 }, patchGpuHandle: 1, confidence: 1 },
    { x: 100, y: 200, width: 300, height: 60 },
  );

  const moved = tracker.applyScrollDelta('a1', 0, -40, 1_000);
  assert.equal(moved?.type, 'moved');
  if (moved?.type === 'moved') assert.equal(moved.rect.y, 160);

  assert.equal(tracker.applyVisualMatch('a1', { x: 100, y: 160, width: 300, height: 60 }, 0.5, 1_016), null);
  assert.equal(tracker.applyVisualMatch('a1', { x: 100, y: 160, width: 300, height: 60 }, 0.4, 1_032), null);
  const lost = tracker.applyVisualMatch('a1', { x: 100, y: 160, width: 300, height: 60 }, 0.3, 1_048);
  assert.equal(lost?.type, 'lost');
});
