import assert from 'node:assert/strict';
import test from 'node:test';
import {
  RoiPlanner,
  SpeculativePrewarmer,
  type LocalContextData,
} from '../src/fastpath.js';
import type { GazeSample, WordTiming } from '../src/reference.js';
import type { Rect } from '../src/types.js';

const screen = { width: 1920, height: 1080 };
const gaze = (ts: number, x: number, y: number): GazeSample => ({ ts, x, y, confidence: 0.9, sigmaPx: 20 });
const word: WordTiming = { word: '这里', startMs: 150, endMs: 170 };

test('Speculative prewarm stays local and zero-API until dwell exceeds 150ms', () => {
  let clock = 0;
  const warmed: Rect[] = [];
  const local: LocalContextData = { uia: ['段落 p12'], ocr: ['这里没看懂'], background: [250, 249, 246] };
  const prewarmer = new SpeculativePrewarmer({
    screen,
    ttlMs: 1000,
    now: () => clock,
    warm: (roi) => { warmed.push(roi); return local; },
  });
  const pushAt = (ts: number, x = 500, y = 500) => {
    clock = ts;
    return prewarmer.push(gaze(ts, x, y));
  };

  assert.equal(pushAt(0).length, 0);
  assert.equal(pushAt(100).length, 0);
  assert.equal(warmed.length, 0, 'no warm before dwell threshold');

  const regions = pushAt(160);
  assert.equal(regions.length, 1);
  assert.deepEqual(regions[0]!.roi, { x: 244, y: 244, width: 512, height: 512 });
  assert.deepEqual(warmed, [regions[0]!.roi]);
  assert.deepEqual(prewarmer.budget(), {
    apiCalls: 0,
    tokens: 0,
    prewarms: 1,
    roiHandoffs: 0,
    fullFrameHandoffs: 0,
  });

  const gazes = [gaze(160, 500, 500)];
  const context = prewarmer.contextForWord(word, gazes);
  assert.deepEqual(context?.uia, ['段落 p12']);
  assert.ok(prewarmer.take(context));
  assert.equal(prewarmer.budget().roiHandoffs, 1);
  assert.equal(prewarmer.budget().fullFrameHandoffs, 0);

  assert.equal(pushAt(1200, 1500, 800).length, 0);
  assert.equal(prewarmer.contextForWord({ word: '这里', startMs: 1200, endMs: 1210 }, [gaze(1200, 500, 500)]), null,
    'stale prewarmed context must be evicted');
});

test('ROI planner short-circuits text, local ROI and global orchestration', () => {
  const planner = new RoiPlanner();
  const point = gaze(160, 900, 500);
  const context = {
    roi: { x: 700, y: 300, width: 512, height: 512 },
    uia: ['段落'],
    ocr: ['这里'],
    background: [250, 250, 250] as [number, number, number],
    warmedAt: 160,
  };

  const started = performance.now();
  const hot = planner.plan({ phrase: '这里没看懂', word, gaze: point, context, screen });
  const elapsed = performance.now() - started;
  assert.equal(hot.tier, 'uia_text');
  assert.equal(hot.sendImage, false);
  assert.equal(hot.localBudgetMs, 5);
  assert.ok(elapsed < 50, `planning took ${elapsed.toFixed(2)}ms`);

  const cold = planner.plan({ phrase: '这里没看懂', word, gaze: point, context: null, screen });
  assert.equal(cold.tier, 'local_dml');
  assert.equal(cold.sendImage, true);
  assert.deepEqual(cold.roi, { x: 644, y: 244, width: 512, height: 512 });

  const global = planner.plan({ phrase: '把所有图表排成心形', word, gaze: point, context: null, screen });
  assert.equal(global.tier, 'full_scan');
  assert.equal(global.sendImage, false, 'global orchestration must use the state graph, not a full-frame upload');
  assert.deepEqual(global.roi, { x: 0, y: 0, width: 1920, height: 1080 });

  const noGaze = planner.plan({ phrase: '这里', word, gaze: null, context: null, screen });
  assert.equal(noGaze.tier, 'uia_text');
  assert.equal(noGaze.sendImage, false);
});
