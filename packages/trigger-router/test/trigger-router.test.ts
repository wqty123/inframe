import test from 'node:test';
import assert from 'node:assert/strict';
import { TriggerRouter } from '../src/index.js';
import type { AttentionState } from '@inframe/core-types';

const baseAttention: AttentionState = {
  now: { x: 0, y: 0, width: 100, height: 100 },
  dwell: { para_1: 500 },
  gaze: [{ region: { x: 0, y: 0, width: 100, height: 100 }, ms: 2200 }],
  heat: [],
  history: [],
  confidence: 0.9,
};

test('TriggerRouter matches compound gazeDwell + Alt+Space predicate and honors blacklist', () => {
  const router = new TriggerRouter();
  router.setBlacklist(['valorant.exe']);

  const hits = router.evaluate({ appName: 'chrome.exe', keyChord: 'Alt+Space' }, baseAttention);
  assert.equal(hits.length, 2);

  const blocked = router.evaluate({ appName: 'VALORANT.EXE', keyChord: 'Alt+Space' }, baseAttention);
  assert.equal(blocked.length, 0);
});
