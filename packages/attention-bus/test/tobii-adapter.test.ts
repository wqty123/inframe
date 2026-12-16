import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  TOBII_DEFAULT_SAMPLE_RATE_HZ,
  TobiiAdapterError,
  TobiiHardwareAdapter,
  type TobiiGazeSampleRaw,
  type TobiiStreamError,
  type TobiiStreamsBridgePort,
} from '../src/index.js';

interface FakeBridge {
  readonly bridge: TobiiStreamsBridgePort;
  emitSample(sample: TobiiGazeSampleRaw): void;
  emitError(error: TobiiStreamError): void;
  sampleListenerCount(): number;
  errorListenerCount(): number;
  readonly startCalls: Array<{ sampleRateHz: number }>;
  readonly stopCalls: () => number;
  setFailStart(err: Error | null): void;
}

function makeFakeBridge(): FakeBridge {
  const sampleListeners = new Set<(sample: TobiiGazeSampleRaw) => void>();
  const errorListeners = new Set<(error: TobiiStreamError) => void>();
  const startCalls: Array<{ sampleRateHz: number }> = [];
  let stopCalls = 0;
  let failStart: Error | null = null;
  const bridge: TobiiStreamsBridgePort = {
    start(options) {
      if (failStart) throw failStart;
      startCalls.push(options);
    },
    stop() {
      stopCalls += 1;
    },
    onSample(listener) {
      sampleListeners.add(listener);
      return () => sampleListeners.delete(listener);
    },
    onError(listener) {
      errorListeners.add(listener);
      return () => errorListeners.delete(listener);
    },
    getDeviceInfo: () => ({ deviceId: 'tobii-eye-tracker-5', model: 'Eye Tracker 5' }),
  };
  return {
    bridge,
    emitSample: (sample) => {
      for (const listener of [...sampleListeners]) listener(sample);
    },
    emitError: (error) => {
      for (const listener of [...errorListeners]) listener(error);
    },
    sampleListenerCount: () => sampleListeners.size,
    errorListenerCount: () => errorListeners.size,
    startCalls,
    stopCalls: () => stopCalls,
    setFailStart: (err) => {
      failStart = err;
    },
  };
}

function validSample(tsMs: number, x = 0.5, y = 0.5, validity: TobiiGazeSampleRaw['validity'] = 'valid'): TobiiGazeSampleRaw {
  return { tsMs, x, y, validity, pupilDiameterMm: 3.2 };
}

async function expectAdapterError(promise: Promise<unknown> | (() => unknown), code: string): Promise<void> {
  try {
    await (typeof promise === 'function' ? promise() : promise);
  } catch (err) {
    assert.ok(err instanceof TobiiAdapterError, `expected TobiiAdapterError, got ${String(err)}`);
    assert.equal(err.code, code);
    return;
  }
  assert.fail(`expected ${code}`);
}

describe('@inframe/attention-bus — TobiiHardwareAdapter', () => {
  it('validates sampling rate and options at construction', () => {
    const fake = makeFakeBridge();
    for (const badRate of [60, 119, 251, 300, 120.5, Number.NaN]) {
      assert.throws(
        () => new TobiiHardwareAdapter({ bridge: fake.bridge, sampleRateHz: badRate }),
        (err: unknown) => err instanceof TobiiAdapterError && err.code === 'TOBII_RATE_UNSUPPORTED',
      );
    }
    assert.throws(
      () => new TobiiHardwareAdapter({ bridge: fake.bridge, minConfidence: 1.5 }),
      (err: unknown) => err instanceof TobiiAdapterError && err.code === 'TOBII_INVALID_OPTIONS',
    );
    assert.throws(
      () => new TobiiHardwareAdapter({ bridge: fake.bridge, dwellRadius: -0.1 }),
      (err: unknown) => err instanceof TobiiAdapterError && err.code === 'TOBII_INVALID_OPTIONS',
    );
    assert.equal(new TobiiHardwareAdapter({ bridge: fake.bridge, sampleRateHz: 120 }).sampleRateHz, 120);
    assert.equal(new TobiiHardwareAdapter({ bridge: fake.bridge, sampleRateHz: 250 }).sampleRateHz, 250);
    assert.equal(new TobiiHardwareAdapter({ bridge: fake.bridge }).sampleRateHz, TOBII_DEFAULT_SAMPLE_RATE_HZ);
  });

  it('starts, forwards the requested rate, rejects double start and stops idempotently', async () => {
    const fake = makeFakeBridge();
    const states: string[] = [];
    const adapter = new TobiiHardwareAdapter({
      bridge: fake.bridge,
      sampleRateHz: 250,
      onStateChange: (state) => states.push(state),
    });

    assert.equal(adapter.getState(), 'idle');
    assert.equal(fake.sampleListenerCount(), 0);

    await adapter.start();
    assert.equal(adapter.getState(), 'running');
    assert.deepEqual(fake.startCalls, [{ sampleRateHz: 250 }]);
    assert.equal(fake.sampleListenerCount(), 1);
    assert.equal(fake.errorListenerCount(), 1);
    assert.deepEqual(adapter.getDeviceInfo(), { deviceId: 'tobii-eye-tracker-5', model: 'Eye Tracker 5' });

    await expectAdapterError(adapter.start(), 'TOBII_ALREADY_RUNNING');

    await adapter.stop();
    assert.equal(adapter.getState(), 'stopped');
    assert.equal(fake.sampleListenerCount(), 0);
    assert.equal(fake.errorListenerCount(), 0);
    assert.equal(fake.stopCalls(), 1);

    await adapter.stop();
    assert.equal(fake.stopCalls(), 1);
    assert.deepEqual(states, ['running', 'stopped']);

    // Restart after stop is allowed.
    await adapter.start();
    assert.equal(adapter.getState(), 'running');
    assert.equal(fake.startCalls.length, 2);
    await adapter.stop();
  });

  it('maps start failures to TOBII_START_FAILED and cleans up listeners', async () => {
    const fake = makeFakeBridge();
    fake.setFailStart(new Error('tracker busy'));
    const adapter = new TobiiHardwareAdapter({ bridge: fake.bridge });
    await expectAdapterError(adapter.start(), 'TOBII_START_FAILED');
    assert.equal(adapter.getState(), 'stopped');
    assert.equal(fake.sampleListenerCount(), 0);
    assert.equal(fake.errorListenerCount(), 0);
  });

  it('streams valid 120Hz samples into gaze evidence and AttentionBus events in screen pixels', async () => {
    const fake = makeFakeBridge();
    const busEvents: Array<Record<string, unknown>> = [];
    const adapter = new TobiiHardwareAdapter({
      bridge: fake.bridge,
      bus: { ingest: (event) => busEvents.push(event as unknown as Record<string, unknown>) },
      screen: { width: 1920, height: 1080 },
      now: () => 10_000,
    });
    await adapter.start();

    fake.emitSample(validSample(1000, 0.5, 0.25));
    fake.emitSample(validSample(1008, 0.5, 0.25));
    fake.emitSample(validSample(1016.67, 0.5, 0.25));

    assert.equal(busEvents.length, 3);
    assert.equal(busEvents[0]?.t, 'gaze');
    assert.equal(busEvents[0]?.x, 960);
    assert.equal(busEvents[0]?.y, 270);
    assert.equal(busEvents[0]?.conf, 1);
    assert.equal(busEvents[0]?.dwellMs, 0);
    assert.equal(busEvents[1]?.dwellMs, 8);
    assert.ok(Math.abs((busEvents[2]?.dwellMs as number) - 16.67) < 0.01);
    assert.equal(busEvents[2]?.ts, 1016.67);

    const evidence = adapter.currentEvidence();
    assert.ok(evidence !== null);
    assert.equal(evidence.x, 960);
    assert.equal(evidence.y, 270);
    assert.equal(evidence.sigmaPx, 20);
    assert.equal(evidence.confidence, 1);

    // A gaze jump beyond the dwell radius resets the dwell timer.
    fake.emitSample(validSample(1025, 0.62, 0.25));
    assert.equal(adapter.currentEvidence()?.dwellMs, 0);
    assert.equal((busEvents[3]?.x as number), 0.62 * 1920);

    const stats = adapter.getStats();
    assert.equal(stats.acceptedSamples, 4);
    assert.equal(stats.emittedEvents, 4);
    assert.equal(stats.lastSampleTsMs, 1025);
    await adapter.stop();
  });

  it('drops invalid, out-of-order, duplicate and low-confidence samples with per-reason counters', async () => {
    const fake = makeFakeBridge();
    const busEvents: unknown[] = [];
    const adapter = new TobiiHardwareAdapter({
      bridge: fake.bridge,
      bus: { ingest: (e) => busEvents.push(e) },
      minConfidence: 0.65,
    });
    await adapter.start();

    // normalized coordinates when no screen size is configured
    fake.emitSample(validSample(2000, 0.4, 0.6));
    assert.equal(adapter.currentEvidence()?.x, 0.4);

    fake.emitSample({ ...validSample(2008), x: Number.NaN });
    fake.emitSample({ ...validSample(2016), x: 1.2 });
    fake.emitSample({ ...validSample(2024), y: -0.01 });
    fake.emitSample(validSample(2032, 0.4, 0.6, 'invalid'));
    fake.emitSample(validSample(2040, 0.4, 0.6, 'outside_tracker'));
    assert.equal(adapter.currentEvidence(), null);

    // low confidence is dropped by default (0.5 < 0.65)
    fake.emitSample(validSample(2048, 0.4, 0.6, 'low_confidence'));
    assert.equal(adapter.currentEvidence(), null);

    // out-of-order timestamp (earlier than last accepted sample 2000)
    fake.emitSample(validSample(1990, 0.4, 0.6));
    // duplicate timestamp
    fake.emitSample(validSample(2000, 0.4, 0.6));

    const stats = adapter.getStats();
    assert.equal(stats.acceptedSamples, 1);
    assert.equal(stats.droppedInvalid, 5);
    assert.equal(stats.droppedLowConfidence, 1);
    assert.equal(stats.droppedOutOfOrder, 2);
    assert.equal(busEvents.length, 1);
    await adapter.stop();

    // With a relaxed threshold low-confidence samples are accepted with confidence 0.5.
    const relaxedFake = makeFakeBridge();
    const relaxed = new TobiiHardwareAdapter({ bridge: relaxedFake.bridge, minConfidence: 0.5 });
    await relaxed.start();
    relaxedFake.emitSample(validSample(3000, 0.4, 0.6, 'low_confidence'));
    assert.equal(relaxed.currentEvidence()?.confidence, 0.5);
    assert.equal(relaxed.getStats().acceptedSamples, 1);
    await relaxed.stop();
  });

  it('measures the effective sample rate over the trailing second', async () => {
    const fake = makeFakeBridge();
    const adapter = new TobiiHardwareAdapter({ bridge: fake.bridge, sampleRateHz: 120 });
    await adapter.start();

    const dt = 1000 / 120;
    for (let i = 0; i < 121; i += 1) {
      fake.emitSample(validSample(1000 + i * dt, 0.5, 0.5));
    }
    const hz120 = adapter.getStats().measuredHz;
    assert.ok(hz120 > 118 && hz120 < 122, `measuredHz=${hz120}`);

    // A bridge that only delivers 30Hz is reported as such (no silent pass).
    const slowFake = makeFakeBridge();
    const slow = new TobiiHardwareAdapter({ bridge: slowFake.bridge, sampleRateHz: 120 });
    await slow.start();
    for (let i = 0; i < 31; i += 1) {
      slowFake.emitSample(validSample(5000 + i * (1000 / 30), 0.5, 0.5));
    }
    const hz30 = slow.getStats().measuredHz;
    assert.ok(hz30 > 29 && hz30 < 31, `measuredHz=${hz30}`);
    await slow.stop();
    await adapter.stop();
  });

  it('handles device disconnect errors and allows restarting afterwards', async () => {
    const fake = makeFakeBridge();
    const states: string[] = [];
    const adapter = new TobiiHardwareAdapter({ bridge: fake.bridge, onStateChange: (s) => states.push(s) });
    await adapter.start();
    fake.emitSample(validSample(1000, 0.5, 0.5));
    assert.ok(adapter.currentEvidence() !== null);

    // Non-fatal errors keep streaming.
    fake.emitError({ code: 'TOBII_TEMPORARY_GLITCH', message: 'transient' });
    assert.equal(adapter.getState(), 'running');
    assert.equal(adapter.getLastError()?.code, 'TOBII_TEMPORARY_GLITCH');

    fake.emitError({ code: 'TOBII_DEVICE_DISCONNECTED', message: 'tracker unplugged' });
    assert.equal(adapter.getState(), 'disconnected');
    assert.equal(adapter.currentEvidence(), null);
    assert.equal(fake.sampleListenerCount(), 0);
    assert.equal(fake.errorListenerCount(), 0);

    // Late sample emissions after disconnect are ignored.
    fake.emitSample(validSample(1008, 0.5, 0.5));
    assert.equal(adapter.getStats().acceptedSamples, 1);

    // stop() from disconnected is a clean no-op towards the bridge, and restart works.
    await adapter.stop();
    assert.equal(adapter.getState(), 'stopped');
    assert.equal(fake.stopCalls(), 0);
    await adapter.start();
    assert.equal(adapter.getState(), 'running');
    assert.deepEqual(states, ['running', 'disconnected', 'stopped', 'running']);
    await adapter.stop();
  });
});
