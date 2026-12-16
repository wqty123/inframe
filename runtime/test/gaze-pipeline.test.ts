import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AttentionEngine,
  GazePrewarmPipeline,
  InframeRuntime,
  type NativePrewarmRequest,
  type NativeRoiPreheat,
  type Rect,
  type ScreenSize,
} from '../src/index.js';

const screen: ScreenSize = { width: 1920, height: 1080 };

function preheatFor(roi: Rect): NativeRoiPreheat {
  return {
    roi,
    uia: ['段落 p12'],
    ocr: ['这里没看懂'],
    background: [250, 249, 246],
    frameSeq: 1,
    frameHash: '0000000000000001',
    reusedFrame: false,
    fromCache: false,
    ringSize: 1,
    elapsedMs: 4,
    budgetMs: 50,
    withinBudget: true,
  };
}

function makeClient(calls: Rect[]): { sensePrewarm(p: NativePrewarmRequest): Promise<NativeRoiPreheat> } {
  return {
    sensePrewarm: async (params) => {
      const roi = params.roi ?? { x: 0, y: 0, width: 512, height: 512 };
      calls.push(roi);
      return preheatFor(roi);
    },
  };
}

test('gaze dwell warms a ROI and runtime.observe returns it as prewarmed context', async () => {
  let clock = 0;
  const calls: Rect[] = [];
  const engine = new AttentionEngine();
  const pipeline = new GazePrewarmPipeline({
    engine,
    screen,
    client: makeClient(calls),
    now: () => clock,
  });
  const runtime = new InframeRuntime({ attention: engine, prewarm: pipeline });
  await runtime.start();

  const pushAt = (ts: number, xNorm = 0.5, yNorm = 0.5, confidence = 0.9): boolean => {
    clock = ts;
    return pipeline.pushSample({ tsMs: ts, xNorm, yNorm, confidence });
  };

  assert.equal(pushAt(1000), true);
  assert.equal(pushAt(1040), true);
  assert.equal(pushAt(1080), true);
  assert.equal(pushAt(1120), true);
  await pipeline.flush();
  assert.equal(calls.length, 0, 'no warm before 150ms dwell');

  assert.equal(pushAt(1160), true);
  await pipeline.flush();
  assert.equal(calls.length, 1, 'dwell >= 150ms triggers exactly one daemon warm');
  assert.deepEqual(calls[0], { x: 704, y: 284, width: 512, height: 512 });
  assert.ok(engine.recentSignalsCount >= 5, 'samples still reach AttentionEngine');

  const obs = runtime.observe({ intent: '这里', spokenTs: 1200 }, 1200);
  assert.equal(obs.intent, '这里');
  assert.deepEqual(obs.prewarmed, {
    roi: { x: 704, y: 284, width: 512, height: 512 },
    warmedAt: 1160,
    uia: ['段落 p12'],
    ocr: ['这里没看懂'],
    background: [250, 249, 246],
  });
  assert.equal(pipeline.budget().apiCalls, 0);
  assert.equal(pipeline.budget().tokens, 0);
  assert.equal(pipeline.budget().roiHandoffs, 1);
  assert.equal(pipeline.budget().fullFrameHandoffs, 0);

  await runtime.stop();
  pipeline.dispose();
});

test('blink resets dwell tracking and stale/non-deictic observe omits prewarmed', async () => {
  let clock = 0;
  const calls: Rect[] = [];
  const engine = new AttentionEngine();
  const pipeline = new GazePrewarmPipeline({
    engine,
    screen,
    client: makeClient(calls),
    now: () => clock,
  });
  const runtime = new InframeRuntime({ attention: engine, prewarm: pipeline });
  await runtime.start();

  const pushAt = (ts: number, confidence = 0.9): boolean => {
    clock = ts;
    return pipeline.pushSample({ tsMs: ts, xNorm: 0.5, yNorm: 0.5, confidence });
  };

  assert.equal(pushAt(1000), true);
  assert.equal(pushAt(1080), true);
  // Confidence loss (blink) closes the active dwell; 80ms is below the 150ms threshold.
  assert.equal(pushAt(1140, 0.1), false);
  assert.equal(pushAt(1160), true);
  await pipeline.flush();
  assert.equal(calls.length, 0, 'blink must reset the dwell timer');

  assert.equal(pushAt(1320), true);
  await pipeline.flush();
  assert.equal(calls.length, 1);
  assert.equal(pipeline.budget().prewarms, 1);

  const noIntent = runtime.observe({}, 1330);
  assert.equal(noIntent.prewarmed, undefined);
  // Word ended before the warm timestamp: fail closed, no stale context handed off.
  const stale = runtime.observe({ intent: '这里', spokenTs: 1200 }, 1330);
  assert.equal(stale.prewarmed, undefined);
  assert.equal(pipeline.budget().roiHandoffs, 0);

  await runtime.stop();
  pipeline.dispose();
});

test('runtime without a prewarm provider omits prewarmed; disposed pipeline fails closed', async () => {
  const runtime = new InframeRuntime();
  await runtime.start();
  const obs = runtime.observe({ intent: '这里', spokenTs: 500 }, 500);
  assert.equal(obs.prewarmed, undefined);
  await runtime.stop();

  const calls: Rect[] = [];
  const pipeline = new GazePrewarmPipeline({
    engine: new AttentionEngine(),
    screen,
    client: makeClient(calls),
  });
  pipeline.dispose();
  assert.equal(pipeline.pushSample({ tsMs: 10, xNorm: 0.5, yNorm: 0.5, confidence: 0.9 }), false);
  assert.equal(pipeline.resolveWord({ word: '这里', startMs: 0, endMs: 100 }), null);
});

test('pipeline hands off only warmed context whose ROI contains the eye-voice-span gaze', async () => {
  let clock = 0;
  const calls: Rect[] = [];
  const pipeline = new GazePrewarmPipeline({
    engine: new AttentionEngine(),
    screen,
    client: makeClient(calls),
    now: () => clock,
  });
  const push = (ts: number, xNorm: number, yNorm: number): void => {
    clock = ts;
    pipeline.pushSample({ tsMs: ts, xNorm, yNorm, confidence: 0.9 });
  };
  push(1000, 0.5, 0.5);
  push(1160, 0.5, 0.5);
  await pipeline.flush();
  assert.equal(calls.length, 1);

  const hit = pipeline.resolveWord({ word: '这里', startMs: 1100, endMs: 1300 });
  assert.ok(hit);
  assert.deepEqual(hit.roi, { x: 704, y: 284, width: 512, height: 512 });
  assert.equal(hit.warmedAt, 1160);

  // Gaze on the far corner during the eye-voice span does not reuse the centre ROI.
  push(1400, 0.05, 0.05);
  push(1500, 0.05, 0.05);
  await pipeline.flush();
  assert.equal(calls.length, 1, 'short 100ms dwell at the corner must not warm');
  const miss = pipeline.resolveWord({ word: '那里', startMs: 1400, endMs: 1600 });
  assert.equal(miss, null, 'no warmed ROI covers the corner gaze');
  pipeline.dispose();
});
