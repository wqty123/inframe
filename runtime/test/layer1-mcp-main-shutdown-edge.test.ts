import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SHUTDOWN_CLOSE_TIMEOUT_MS,
  SHUTDOWN_FORCE_EXIT_MS,
  createShutdownController,
} from '../src/layer1-mcp-main.js';

class TrackedTimers {
  private readonly active = new Set<ReturnType<typeof setTimeout>>();
  unrefCalls = 0;
  readonly setTimer = (handler: () => void, ms: number): unknown => {
    const handle = setTimeout(handler, ms);
    this.active.add(handle);
    const originalUnref = handle.unref.bind(handle);
    handle.unref = () => { this.unrefCalls += 1; originalUnref(); return handle; };
    return handle;
  };
  readonly clearTimer = (raw: unknown): void => {
    const handle = raw as ReturnType<typeof setTimeout>;
    this.active.delete(handle);
    clearTimeout(handle);
  };
  get pending(): number { return this.active.size; }
}

test('shutdown constants and fast close clean up every timer and the bounded timeout is unrefed', async () => {
  assert.equal(SHUTDOWN_CLOSE_TIMEOUT_MS, 3_000);
  assert.equal(SHUTDOWN_FORCE_EXIT_MS, 10_000);
  const timers = new TrackedTimers();
  const order: string[] = [];
  const exits: number[] = [];
  const errors: unknown[] = [];
  const controller = createShutdownController({
    closeTimeoutMs: SHUTDOWN_CLOSE_TIMEOUT_MS,
    acpHandoff: { close: async () => { order.push('acp.close'); } },
    handle: { close: async () => { order.push('handle.close'); } },
    exit: (code) => exits.push(code),
    reportError: (error) => errors.push(error),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  const p = controller.shutdown();
  assert.equal(controller.promise, p);
  await p;
  assert.deepEqual(order, ['acp.close', 'handle.close']);
  assert.deepEqual(exits, [0]);
  assert.deepEqual(errors, []);
  assert.equal(timers.pending, 0, 'fast shutdown must clear both close timers and the force-exit timer');
  assert.ok(timers.unrefCalls >= 2, 'bounded close timeout handles must be unrefed');

  const again = controller.shutdown();
  assert.equal(again, p, 'repeated shutdown shares the same resolved promise');
  await again;
  assert.deepEqual(order, ['acp.close', 'handle.close'], 'no duplicate close on repeat');
  assert.deepEqual(exits, [0], 'exit is called once');
  assert.equal(timers.pending, 0);
});

test('permanently hanging acpHandoff.close and handle.close return at the bounded timeout instead of hanging', async () => {
  const timers = new TrackedTimers();
  const order: string[] = [];
  const exits: number[] = [];
  const errors: unknown[] = [];
  const controller = createShutdownController({
    closeTimeoutMs: 20,
    acpHandoff: { close: () => new Promise<void>(() => {}) },
    handle: { close: async () => { order.push('handle.close'); } },
    exit: (code) => exits.push(code),
    reportError: (error) => errors.push(error),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  const started = Date.now();
  await controller.shutdown();
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 15, 'shutdown waited for the bounded timeout, elapsed ' + elapsed);
  assert.ok(elapsed < 1_000, 'shutdown did not hang, elapsed ' + elapsed);
  assert.deepEqual(order, ['handle.close'], 'teardown continues after the timed-out acp close');
  assert.deepEqual(exits, [1]);
  assert.ok(errors.some((error) => /acpHandoff\.close.*timed out/.test(String((error as Error)?.message ?? error))));
  assert.equal(timers.pending, 0, 'no timer remains after the timeout path');
  assert.ok(timers.unrefCalls >= 2);

  // The same bound covers the other teardown hook (handle.close can hang too).
  const handleTimers = new TrackedTimers();
  const handleErrors: unknown[] = [];
  const handleExits: number[] = [];
  const handleOnly = createShutdownController({
    closeTimeoutMs: 20,
    handle: { close: () => new Promise<void>(() => {}) },
    exit: (code) => handleExits.push(code),
    reportError: (error) => handleErrors.push(error),
    setTimer: handleTimers.setTimer,
    clearTimer: handleTimers.clearTimer,
  });
  const handleStarted = Date.now();
  await handleOnly.shutdown();
  assert.ok(Date.now() - handleStarted >= 15);
  assert.deepEqual(handleExits, [1]);
  assert.ok(handleErrors.some((error) => /handle\.close.*timed out/.test(String((error as Error)?.message ?? error))));
  assert.equal(handleTimers.pending, 0);
});

test('throwing/rejecting close hooks are reported, finalize safely and late rejections are not unhandled', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    let handleCalls = 0;
    for (const mode of ['acp-reject', 'acp-throw', 'handle-reject', 'handle-throw'] as const) {
      const timers = new TrackedTimers();
      const errors: unknown[] = [];
      const exits: number[] = [];
      handleCalls = 0;
      const boom = new Error(mode + ' boom');
      const acpHandoff = mode.startsWith('acp')
        ? { close: mode === 'acp-throw' ? (() => { throw boom; }) : (() => Promise.reject(boom)) }
        : { close: async () => {} };
      const handle = {
        close: mode === 'handle-throw'
          ? (() => { handleCalls += 1; throw boom; })
          : async () => { handleCalls += 1; if (mode === 'handle-reject') throw boom; },
      };
      const controller = createShutdownController({
        closeTimeoutMs: 50,
        acpHandoff, handle,
        exit: (code) => exits.push(code),
        reportError: (error) => errors.push(error),
        setTimer: timers.setTimer,
        clearTimer: timers.clearTimer,
      });
      const started = Date.now();
      await controller.shutdown();
      assert.ok(Date.now() - started < 1_000, 'failed close must not hang: ' + mode);
      assert.equal(handleCalls, 1, 'handle.close runs exactly once: ' + mode);
      assert.deepEqual(exits, [1], mode);
      assert.ok(errors.includes(boom), 'the original rejection/throw is reported, not swallowed: ' + mode);
      assert.equal(timers.pending, 0, 'error paths still clear all timers: ' + mode);
    }

    // A close promise that rejects after the bounded timeout stays observed (no unhandledRejection).
    const timers = new TrackedTimers();
    let rejectLate!: (error: Error) => void;
    const late = new Promise<void>((_resolve, reject) => { rejectLate = reject; });
    const errors: unknown[] = [];
    const exits: number[] = [];
    const controller = createShutdownController({
      closeTimeoutMs: 10,
      acpHandoff: { close: () => late },
      handle: { close: async () => {} },
      exit: (code) => exits.push(code),
      reportError: (error) => errors.push(error),
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });
    await controller.shutdown();
    assert.deepEqual(exits, [1]);
    rejectLate(new Error('late acp rejection'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    assert.equal(unhandled.length, 0, 'late rejection has a handler and never becomes unhandled');
    assert.ok(errors.some((error) => String((error as Error)?.message ?? error).includes('late acp rejection')));
    assert.equal(timers.pending, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('concurrent and reentrant shutdown calls share one promise and close exactly once', async () => {
  const timers = new TrackedTimers();
  const exits: number[] = [];
  let acpCalls = 0;
  let handleCalls = 0;
  let releaseAcp!: () => void;
  let reentrant: Promise<void> | null = null;
  let controller!: ReturnType<typeof createShutdownController>;
  controller = createShutdownController({
    acpHandoff: {
      close: () => {
        acpCalls += 1;
        reentrant = controller.shutdown();
        return new Promise<void>((resolve) => { releaseAcp = resolve; });
      },
    },
    handle: { close: async () => { handleCalls += 1; } },
    exit: (code) => exits.push(code),
    reportError: () => {},
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  const first = controller.shutdown();
  const second = controller.shutdown();
  assert.equal(first, second, 'concurrent calls share the exact same Promise');
  assert.equal(controller.promise, first);
  assert.equal(reentrant, first, 'a close hook calling shutdown reentrantly gets the same Promise');
  assert.equal(acpCalls, 1, 'close is not invoked twice');
  const third = controller.shutdown();
  assert.equal(third, first);
  releaseAcp();
  await Promise.all([first, second, third]);
  assert.equal(acpCalls, 1);
  assert.equal(handleCalls, 1);
  assert.deepEqual(exits, [0]);
  assert.equal(controller.shutdown(), first, 'after completion calls still share the settled promise');
  assert.equal(acpCalls, 1);
  assert.equal(handleCalls, 1);
  assert.equal(timers.pending, 0);
});
