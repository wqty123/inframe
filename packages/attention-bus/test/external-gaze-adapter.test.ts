import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ExternalGazeStreamAdapter,
  ExternalGazeStreamError,
  type ExternalGazeErrorCode,
  type ExternalGazeSample,
  type ExternalGazeSource,
} from '../src/index.js';

const SCREEN = { width: 1920, height: 1080 };

function sample(tsMs: number, over: Partial<ExternalGazeSample> = {}): ExternalGazeSample {
  return { tsMs, xNorm: 0.5, yNorm: 0.5, confidence: 0.9, sigmaPx: 4, ...over };
}

function deferred(): { promise: Promise<void>; resolve: () => void; reject: (err: unknown) => void } {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function isErrorCode(code: ExternalGazeErrorCode) {
  return (err: unknown): boolean => err instanceof ExternalGazeStreamError && err.code === code;
}

test('ExternalGazeStreamAdapter requires screen pixel dimensions and validates options', () => {
  assert.throws(
    () => new ExternalGazeStreamAdapter(undefined as unknown as { screen: { width: number; height: number } }),
    isErrorCode('GAZE_ADAPTER_INVALID_SCREEN'),
  );
  for (const badScreen of [
    undefined,
    null,
    {},
    { width: 0, height: 1080 },
    { width: 1920, height: 0 },
    { width: -1920, height: 1080 },
    { width: 1920.5, height: 1080 },
    { width: Number.NaN, height: 1080 },
    { width: '1920', height: 1080 },
  ]) {
    assert.throws(
      () => new ExternalGazeStreamAdapter({ screen: badScreen as unknown as { width: number; height: number } }),
      isErrorCode('GAZE_ADAPTER_INVALID_SCREEN'),
      `screen ${JSON.stringify(badScreen)} must be rejected`,
    );
  }

  const invalidConfigs: Array<Record<string, unknown>> = [
    { screen: SCREEN, minConfidence: 1.5 },
    { screen: SCREEN, minConfidence: Number.NaN },
    { screen: SCREEN, maxSigmaPx: 0 },
    { screen: SCREEN, maxSigmaPx: Number.POSITIVE_INFINITY },
    { screen: SCREEN, filter: { minCutoff: 0 } },
    { screen: SCREEN, filter: { beta: -0.1 } },
    { screen: SCREEN, filter: { dCutoff: Number.NaN } },
    { screen: SCREEN, fixation: { maxDispersion: 0 } },
    { screen: SCREEN, fixation: { minDurationMs: -1 } },
    { screen: SCREEN, fixation: { minConf: 2 } },
    { screen: SCREEN, eyeVoiceLeadMs: -1 },
    { screen: SCREEN, source: { id: '', subscribe: () => () => {} } },
    { screen: SCREEN, source: { id: 'x' } },
    { screen: SCREEN, source: { id: 'x', connect: 'yes', subscribe: () => () => {} } },
  ];
  for (const options of invalidConfigs) {
    assert.throws(
      () => new ExternalGazeStreamAdapter(options as unknown as ConstructorParameters<typeof ExternalGazeStreamAdapter>[0]),
      isErrorCode('GAZE_ADAPTER_INVALID_CONFIG'),
      `config ${JSON.stringify(options)} must be rejected`,
    );
  }

  const adapter = new ExternalGazeStreamAdapter({ screen: SCREEN });
  assert.equal(adapter.state, 'idle');
  assert.deepEqual(adapter.screen, SCREEN);
  assert.equal(adapter.minConfidence, 0.65);
  assert.equal(adapter.maxSigmaPx, 54); // 5% of the smaller side (1080)
});

test('ExternalGazeStreamAdapter converts normalized coordinates to pixels and gates on state', async () => {
  const adapter = new ExternalGazeStreamAdapter({ screen: SCREEN });

  // Samples before start() are rejected, never buffered.
  const before = adapter.push(sample(1000, { xNorm: 0.5, yNorm: 0.25 }));
  assert.deepEqual(before, { accepted: false, reason: 'not_running' });

  await adapter.start();
  assert.equal(adapter.state, 'running');
  assert.equal(adapter.isRunning, true);

  const first = adapter.push(sample(1000, { xNorm: 0.5, yNorm: 0.25, confidence: 0.9, sigmaPx: 3 }));
  assert.equal(first.accepted, true);
  if (first.accepted) {
    assert.deepEqual(first.screenPx, { x: 960, y: 270 });
    assert.deepEqual(first.sample, { x: 0.5, y: 0.25, conf: 0.9, ts: 1000 });
    assert.equal(first.confidence, 0.9);
    assert.equal(first.sigmaPx, 3);
    assert.equal(first.fixation, null);
  }

  // Many samples: the 1€ filter smooths and stays inside the screen bounds.
  for (let i = 1; i <= 40; i++) {
    const res = adapter.push(sample(1000 + i * 4, { xNorm: 0.5 + (i % 2 === 0 ? 0.002 : -0.002), yNorm: 0.25 }));
    assert.equal(res.accepted, true);
    if (res.accepted) {
      assert.ok(res.screenPx.x >= 0 && res.screenPx.x <= SCREEN.width);
      assert.ok(res.sample.x >= 0 && res.sample.x <= 1);
    }
  }
  assert.equal(adapter.getStats().acceptedCount, 41);
  assert.equal(adapter.getStats().lastAcceptedTsMs, 1160);

  await adapter.stop();
  assert.equal(adapter.state, 'stopped');
  assert.deepEqual(adapter.push(sample(1200)), { accepted: false, reason: 'not_running' });
  assert.equal(adapter.getStats().droppedByReason.not_running, 2);
});

test('ExternalGazeStreamAdapter drops malformed, non-monotonic, low-confidence and high-sigma samples', async () => {
  const adapter = new ExternalGazeStreamAdapter({ screen: SCREEN, minConfidence: 0.6, maxSigmaPx: 20 });
  await adapter.start();

  const malformed: unknown[] = [
    null,
    undefined,
    {},
    { tsMs: Number.NaN, xNorm: 0.5, yNorm: 0.5, confidence: 0.9, sigmaPx: 1 },
    { tsMs: -1, xNorm: 0.5, yNorm: 0.5, confidence: 0.9, sigmaPx: 1 },
    { tsMs: 1, xNorm: 1.01, yNorm: 0.5, confidence: 0.9, sigmaPx: 1 },
    { tsMs: 1, xNorm: 0.5, yNorm: -0.01, confidence: 0.9, sigmaPx: 1 },
    { tsMs: 1, xNorm: 0.5, yNorm: 0.5, confidence: 1.01, sigmaPx: 1 },
    { tsMs: 1, xNorm: 0.5, yNorm: 0.5, confidence: 0.9, sigmaPx: -0.1 },
    { tsMs: 1, xNorm: 0.5, yNorm: 0.5, confidence: 0.9 },
    { tsMs: 1, xNorm: 0.5, yNorm: 0.5, confidence: Number.NaN, sigmaPx: 1 },
  ];
  for (const raw of malformed) {
    assert.deepEqual(adapter.push(raw as ExternalGazeSample), { accepted: false, reason: 'invalid_sample' });
  }

  const ok1 = adapter.push(sample(1000, { sigmaPx: 20 }));
  assert.equal(ok1.accepted, true); // sigmaPx == maxSigmaPx is accepted

  // Same or older timestamp: dropped without advancing the accepted clock.
  assert.deepEqual(adapter.push(sample(1000)), { accepted: false, reason: 'non_monotonic_timestamp' });
  assert.deepEqual(adapter.push(sample(999)), { accepted: false, reason: 'non_monotonic_timestamp' });

  // Confidence gate (checked before sigma and without advancing the clock).
  assert.deepEqual(adapter.push(sample(1004, { confidence: 0.59 })), { accepted: false, reason: 'low_confidence' });
  // Sigma gate.
  assert.deepEqual(adapter.push(sample(1004, { sigmaPx: 20.01 })), { accepted: false, reason: 'high_sigma' });

  // Same timestamp as the dropped samples is still valid because they were not accepted.
  const ok2 = adapter.push(sample(1004, { confidence: 0.6, sigmaPx: 0 }));
  assert.equal(ok2.accepted, true);

  const stats = adapter.getStats();
  assert.equal(stats.acceptedCount, 2);
  assert.equal(stats.lastAcceptedTsMs, 1004);
  assert.equal(stats.droppedByReason.invalid_sample, malformed.length);
  assert.equal(stats.droppedByReason.non_monotonic_timestamp, 2);
  assert.equal(stats.droppedByReason.low_confidence, 1);
  assert.equal(stats.droppedByReason.high_sigma, 1);
  assert.equal(stats.droppedByReason.not_running, 0);
  await adapter.stop();
});

test('ExternalGazeStreamAdapter feeds OneEuroFilter2D -> IdtFixationDetector -> DeicticTimeline', async () => {
  const adapter = new ExternalGazeStreamAdapter({ screen: SCREEN, eyeVoiceLeadMs: 200 });
  await adapter.start();

  let fixation: { cx: number; cy: number; startTs: number; endTs: number; durationMs: number } | null = null;
  // 250Hz dwell at screen centre for 400ms -> saccade to (0.8, 0.8).
  for (let i = 0; i < 100 && !fixation; i++) {
    const res = adapter.push(sample(1000 + i *4, { xNorm: 0.5, yNorm: 0.5, sigmaPx: 2 }));
    assert.equal(res.accepted, true);
    if (res.accepted && res.fixation) fixation = res.fixation;
  }
  for (let i = 0; i < 40 && !fixation; i++) {
    const res = adapter.push(sample(1400 + i * 4, { xNorm: 0.8, yNorm: 0.8, sigmaPx: 2 }));
    assert.equal(res.accepted, true);
    if (res.accepted && res.fixation) fixation = res.fixation;
  }

  assert.ok(fixation, 'a fixation must be emitted when gaze leaves the dwell point');
  assert.ok(Math.abs(fixation!.cx - 0.5) < 0.02, `cx ~0.5, got ${fixation!.cx}`);
  assert.ok(Math.abs(fixation!.cy - 0.5) < 0.02, `cy ~0.5, got ${fixation!.cy}`);
  assert.ok(fixation!.durationMs >= 100, `durationMs >= 100, got ${fixation!.durationMs}`);
  assert.equal(adapter.getStats().fixationCount, 1);

  // Eye-Voice Span: a deictic phrase spoken 200ms after fixation end binds to it.
  const attachment = adapter.bindUtterance('what is this', fixation!.endTs + 200);
  assert.ok(attachment);
  assert.equal(attachment!.outlineStyle, 'gaze_blue_ring');
  assert.deepEqual(attachment!.gazeFixation, fixation);
  assert.equal(attachment!.phrase, 'what is this');
  assert.equal(adapter.getAttachments().length, 1);

  // Non-deictic phrase without a selection is not attached.
  assert.equal(adapter.bindUtterance('plain statement', fixation!.endTs + 200), null);

  // Explicit region selection bypasses gaze binding and uses the selection box style.
  const boxed = adapter.bindUtterance('this one', fixation!.endTs + 600, { x: 10, y: 20, width: 30, height: 40 });
  assert.ok(boxed);
  assert.equal(boxed!.outlineStyle, 'selection_box');
  assert.deepEqual(boxed!.selectedRegion, { x: 10, y: 20, width: 30, height: 40 });
  assert.equal(adapter.getAttachments().length, 2);
  await adapter.stop();
});

test('ExternalGazeStreamAdapter: concurrent start() coalesces onto one pending connect', async () => {
  const gate = deferred();
  let connectCalls = 0;
  let subscribeCalls = 0;
  let unsubscribed = 0;
  const listeners: Array<(s: ExternalGazeSample) => void> = [];
  const source: ExternalGazeSource = {
    id: 'native-openseeface',
    connect: () => {
      connectCalls += 1;
      return gate.promise;
    },
    subscribe: (l) => {
      subscribeCalls += 1;
      listeners.push(l);
      return () => {
        unsubscribed += 1;
      };
    },
  };
  const adapter = new ExternalGazeStreamAdapter({ screen: SCREEN, source });
  const p1 = adapter.start();
  const p2 = adapter.start();
  assert.strictEqual(p1, p2, 'concurrent start() must return the same in-flight promise');
  assert.equal(adapter.state, 'starting');
  assert.equal(subscribeCalls, 0);
  // start() yields once before touching the source, then awaits connect().
  await Promise.resolve();
  assert.equal(adapter.state, 'starting');
  assert.equal(connectCalls, 1);

  // reset() is rejected while the transition is in flight.
  assert.throws(() => adapter.reset(), isErrorCode('GAZE_ADAPTER_BUSY'));

  gate.resolve();
  await p1;
  assert.equal(adapter.state, 'running');
  assert.equal(connectCalls, 1);
  assert.equal(subscribeCalls, 1);
  assert.equal(listeners.length, 1);

  listeners[0]!(sample(1000));
  assert.equal(adapter.getStats().acceptedCount, 1);
  await adapter.stop();
  assert.equal(unsubscribed, 1);
  // A late callback from the unsubscribed source must not enter the pipeline.
  listeners[0]!(sample(1004));
  assert.equal(adapter.getStats().acceptedCount, 1);
  assert.equal(adapter.state, 'stopped');
});

test('ExternalGazeStreamAdapter: stop() during a pending start aborts it and never subscribes', async () => {
  const gate = deferred();
  let subscribeCalls = 0;
  const source: ExternalGazeSource = {
    id: 'slow-device',
    connect: () => gate.promise,
    subscribe: () => {
      subscribeCalls += 1;
      return () => {};
    },
  };
  const adapter = new ExternalGazeStreamAdapter({ screen: SCREEN, source });
  const startPromise = adapter.start();
  assert.equal(adapter.state, 'starting');

  const stopPromise = adapter.stop();
  const stopAgain = adapter.stop();
  assert.strictEqual(stopPromise, stopAgain, 'concurrent stop() must coalesce');
  assert.equal(adapter.state, 'stopping');
  await assert.rejects(adapter.start(), isErrorCode('GAZE_ADAPTER_STOPPING'));

  gate.resolve();
  await assert.rejects(startPromise, isErrorCode('GAZE_ADAPTER_START_ABORTED'));
  await stopPromise;
  assert.equal(adapter.state, 'stopped');
  assert.equal(subscribeCalls, 0, 'an aborted start must never subscribe to the source');

  // Restart after the aborted attempt works normally.
  await adapter.start();
  assert.equal(adapter.state, 'running');
  assert.equal(subscribeCalls, 1);
  await adapter.stop();
});

test('ExternalGazeStreamAdapter: stop() in the same tick as start() aborts before connect', async () => {
  let connectCalls = 0;
  let subscribeCalls = 0;
  const source: ExternalGazeSource = {
    id: 'instant',
    connect: () => {
      connectCalls += 1;
    },
    subscribe: () => {
      subscribeCalls += 1;
      return () => {};
    },
  };
  const adapter = new ExternalGazeStreamAdapter({ screen: SCREEN, source });
  const startPromise = adapter.start();
  const stopPromise = adapter.stop();
  await assert.rejects(startPromise, isErrorCode('GAZE_ADAPTER_START_ABORTED'));
  await stopPromise;
  assert.equal(adapter.state, 'stopped');
  assert.equal(connectCalls, 0);
  assert.equal(subscribeCalls, 0);
  await adapter.stop(); // idempotent on stopped
  assert.equal(adapter.state, 'stopped');
});

test('ExternalGazeStreamAdapter: failed source connect maps to typed error and allows retry', async () => {
  let fail = true;
  let subscribeCalls = 0;
  let unsubscribed = 0;
  const source: ExternalGazeSource = {
    id: 'flaky',
    connect: async () => {
      if (fail) throw new Error('camera busy');
    },
    subscribe: () => {
      subscribeCalls += 1;
      return () => {
        unsubscribed += 1;
      };
    },
  };
  const adapter = new ExternalGazeStreamAdapter({ screen: SCREEN, source });
  await assert.rejects(
    adapter.start(),
    (err: unknown) => err instanceof ExternalGazeStreamError
      && err.code === 'GAZE_ADAPTER_START_FAILED'
      && /camera busy/.test(err.message),
  );
  assert.equal(adapter.state, 'idle');
  assert.equal(subscribeCalls, 0);

  fail = false;
  await adapter.start();
  assert.equal(adapter.state, 'running');
  assert.equal(subscribeCalls, 1);

  // subscribe() returning a non-function fails closed and detaches nothing stale.
  await adapter.stop();
  assert.equal(unsubscribed, 1);
  const brokenSource = {
    id: 'broken-subscribe',
    subscribe: () => 'not-a-function' as unknown as () => void,
  } as ExternalGazeSource;
  const broken = new ExternalGazeStreamAdapter({ screen: SCREEN, source: brokenSource });
  await assert.rejects(broken.start(), isErrorCode('GAZE_ADAPTER_START_FAILED'));
  assert.equal(broken.state, 'idle');
});

test('ExternalGazeStreamAdapter: unsubscribe errors do not block stop(), restart resets the pipeline', async () => {
  const listeners: Array<(s: ExternalGazeSample) => void> = [];
  let unsubscribeCalls = 0;
  const source: ExternalGazeSource = {
    id: 'throws-on-unsubscribe',
    subscribe: (l) => {
      listeners.push(l);
      return () => {
        unsubscribeCalls += 1;
        throw new Error('driver teardown failed');
      };
    },
  };
  const adapter = new ExternalGazeStreamAdapter({ screen: SCREEN, source });
  await adapter.start();
  assert.equal(listeners.length, 1);
  assert.equal(adapter.push(sample(5000)).accepted, true);

  // Only the listener bound to the current epoch may feed the adapter.
  const firstListener = listeners[0];
  await adapter.stop();
  assert.equal(adapter.state, 'stopped');
  assert.equal(unsubscribeCalls, 1);
  firstListener(sample(5004));
  assert.equal(adapter.getStats().acceptedCount, 1);

  // Restart: a fresh subscription is attached and timestamps restart below the old clock.
  await adapter.start();
  assert.equal(listeners.length, 2);
  assert.notStrictEqual(listeners[1], firstListener);
  firstListener(sample(5008));
  assert.equal(adapter.getStats().acceptedCount, 1, 'stale listener must stay detached after restart');
  listeners[1](sample(100, { confidence: 0.9 }));
  assert.equal(adapter.getStats().acceptedCount, 2, 'pipeline clock resets on restart');

  // reset() clears timeline + stats but is rejected during transitions.
  const attachment = adapter.bindUtterance('look at this', 500);
  assert.ok(attachment);
  adapter.reset();
  assert.equal(adapter.state, 'running');
  assert.equal(adapter.getStats().acceptedCount, 0);
  assert.equal(adapter.getAttachments().length, 0);
  await adapter.stop();
  assert.equal(unsubscribeCalls, 2);
});
