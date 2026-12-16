import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AsyncSpeculativePrewarmer,
} from '../src/prewarm-bridge.js';
import type { NativeRoiPreheat } from '../src/native-ipc.js';
import type { GazeSample, WordTiming } from '../src/reference.js';
import type { Rect, ScreenSize } from '../src/types.js';

const screen: ScreenSize = { width: 1920, height: 1080 };
const gaze = (ts: number, x: number, y: number): GazeSample => ({ ts, x, y, confidence: 0.9, sigmaPx: 20 });

function preheatFor(roi: Rect, overrides: Partial<NativeRoiPreheat> = {}): NativeRoiPreheat {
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
    ...overrides,
  };
}

test('async prewarmer warms only after 150ms dwell and hands off zero-API context', async () => {
  let clock = 0;
  const calls: Rect[] = [];
  const bridge = new AsyncSpeculativePrewarmer({
    screen,
    now: () => clock,
    prewarm: async (roi) => {
      calls.push(roi);
      return preheatFor(roi, { elapsedMs: 3 });
    },
  });

  bridge.pushGaze(gaze(0, 500, 500));
  bridge.pushGaze(gaze(100, 500, 500));
  await bridge.flush();
  assert.equal(calls.length, 0, 'no warm before dwell threshold');

  clock = 160;
  bridge.pushGaze(gaze(160, 500, 500));
  await bridge.flush();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { x: 244, y: 244, width: 512, height: 512 });

  // Further samples in the same warm region must not re-invoke the daemon.
  clock = 200;
  bridge.pushGaze(gaze(200, 510, 505));
  await bridge.flush();
  assert.equal(calls.length, 1);

  const word: WordTiming = { word: '这里', startMs: 150, endMs: 170 };
  const gazes = [gaze(160, 500, 500)];
  const context = bridge.contextForWord(word, gazes);
  assert.deepEqual(context?.uia, ['段落 p12']);
  assert.deepEqual(context?.ocr, ['这里没看懂']);
  assert.deepEqual(context?.background, [250, 249, 246]);
  assert.ok(bridge.take(context));
  assert.deepEqual(bridge.budget(), {
    apiCalls: 0,
    tokens: 0,
    prewarms: 1,
    roiHandoffs: 1,
    fullFrameHandoffs: 0,
    errors: 0,
    coalesced: 0,
    inFlight: 0,
  });
});

test('async prewarmer runs one daemon warm at a time and latest dwell region wins', async () => {
  let clock = 0;
  const first: { release?: () => void } = {};
  const calls: Rect[] = [];
  const bridge = new AsyncSpeculativePrewarmer({
    screen,
    now: () => clock,
    prewarm: (roi) => {
      calls.push(roi);
      if (calls.length === 1) {
        return new Promise<NativeRoiPreheat>((resolve) => {
          first.release = () => resolve(preheatFor(roi));
        });
      }
      return Promise.resolve(preheatFor(roi));
    },
  });

  bridge.pushGaze(gaze(0, 200, 200));
  clock = 160;
  bridge.pushGaze(gaze(160, 200, 200));
  assert.equal(calls.length, 1, 'first region starts immediately');
  assert.equal(bridge.budget().inFlight, 1);

  // Dwell on a second region while the first is still in flight: queued, not started.
  clock = 320;
  bridge.pushGaze(gaze(320, 1500, 800));
  clock = 480;
  bridge.pushGaze(gaze(480, 1500, 800));
  assert.equal(calls.length, 1, 'second warm waits for the active call');
  assert.equal(bridge.budget().coalesced, 0);

  first.release?.();
  await bridge.flush();
  assert.equal(calls.length, 2, 'queued region runs after the first completes');
  assert.deepEqual(calls[1], { x: 1244, y: 544, width: 512, height: 512 });
  assert.equal(bridge.budget().prewarms, 2);
  assert.equal(bridge.budget().inFlight, 0);
});

test('async prewarmer keeps only the latest queued region while one warm is in flight', async () => {
  let clock = 0;
  const flights: { release?: () => void } = {};
  const calls: Rect[] = [];
  const bridge = new AsyncSpeculativePrewarmer({
    screen,
    now: () => clock,
    prewarm: (roi) => {
      calls.push(roi);
      if (calls.length === 1) {
        return new Promise<NativeRoiPreheat>((resolve) => {
          flights.release = () => resolve(preheatFor(roi));
        });
      }
      return Promise.resolve(preheatFor(roi));
    },
  });

  bridge.pushGaze(gaze(0, 200, 200));
  clock = 160;
  bridge.pushGaze(gaze(160, 200, 200));
  assert.equal(calls.length, 1);

  // Second region queues while the first is in flight.
  clock = 320;
  bridge.pushGaze(gaze(320, 1500, 800));
  clock = 480;
  bridge.pushGaze(gaze(480, 1500, 800));
  assert.equal(calls.length, 1, 'second region is still queued');

  // Third region replaces the queued second region before it starts.
  clock = 490;
  bridge.pushGaze(gaze(490, 1600, 700));
  clock = 660;
  bridge.pushGaze(gaze(660, 1600, 700));
  assert.equal(bridge.budget().coalesced, 1, 'older queued region is coalesced away');

  flights.release?.();
  await bridge.flush();
  assert.equal(calls.length, 2, 'only the latest queued region runs after the first completes');
  assert.deepEqual(calls[1], { x: 1344, y: 444, width: 512, height: 512 });
  assert.equal(bridge.budget().prewarms, 2);
  assert.equal(bridge.budget().inFlight, 0);
});

test('async prewarmer fails closed on daemon error and retries after backoff', async () => {
  let clock = 0;
  const errors: unknown[] = [];
  let calls = 0;
  const bridge = new AsyncSpeculativePrewarmer({
    screen,
    now: () => clock,
    onError: (error) => errors.push(error),
    prewarm: async (roi) => {
      calls += 1;
      if (calls === 1) throw new Error('CAPTURE_DISABLED');
      return preheatFor(roi, { fromCache: true, reusedFrame: true });
    },
  });

  bridge.pushGaze(gaze(0, 500, 500));
  clock = 160;
  bridge.pushGaze(gaze(160, 500, 500));
  await bridge.flush();
  assert.equal(calls, 1);
  assert.equal(errors.length, 1);
  assert.equal(bridge.budget().errors, 1);
  assert.equal(bridge.budget().prewarms, 0);
  assert.equal(bridge.contextForWord({ word: '这里', startMs: 150, endMs: 170 }, [gaze(160, 500, 500)]), null);

  // Within the retry backoff no new call is made.
  clock = 300;
  bridge.pushGaze(gaze(300, 500, 500));
  await bridge.flush();
  assert.equal(calls, 1);

  // After the backoff the same region is retried and succeeds.
  clock = 450;
  bridge.pushGaze(gaze(450, 500, 500));
  await bridge.flush();
  assert.equal(calls, 2);
  assert.equal(bridge.budget().errors, 1);
  assert.equal(bridge.budget().prewarms, 1);
  const context = bridge.contextForWord({ word: '这里', startMs: 440, endMs: 460 }, [gaze(450, 500, 500)]);
  assert.deepEqual(context?.uia, ['段落 p12']);
});

test('async prewarmer ignores late results after dispose and does not warm after shutdown', async () => {
  let clock = 0;
  const flights: { release?: () => void } = {};
  const bridge = new AsyncSpeculativePrewarmer({
    screen,
    now: () => clock,
    prewarm: (roi) =>
      new Promise<NativeRoiPreheat>((resolve) => {
        flights.release = () => resolve(preheatFor(roi));
      }),
  });

  bridge.pushGaze(gaze(0, 500, 500));
  clock = 160;
  bridge.pushGaze(gaze(160, 500, 500));
  bridge.dispose();
  flights.release?.();
  await bridge.flush();
  assert.equal(bridge.budget().prewarms, 0, 'result after dispose is dropped');
  assert.equal(bridge.contextForWord({ word: '这里', startMs: 150, endMs: 170 }, [gaze(160, 500, 500)]), null);

  bridge.pushGaze(gaze(1000, 500, 500));
  clock = 1200;
  bridge.pushGaze(gaze(1200, 500, 500));
  await bridge.flush();
  assert.equal(bridge.budget().prewarms, 0);
});
