import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BackgroundJobTracker,
  INTERACTIVE_HARD_SLA_MS,
  INTERACTIVE_SOFT_DEGRADE_MS,
  InteractiveBudgetGuard,
  LOCAL_OP_SLA_MS,
  UNIVERSAL_MCP_TOOL_NAMES,
  withDeadline,
} from '../src/index.js';
import type { SlaClock } from '../src/index.js';

class ManualClock implements SlaClock {
  time = 0;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();
  now(): number { return this.time; }
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.set(id, { at: this.time + Math.max(0, ms), fn });
    return id;
  }
  clearTimeout(handle: unknown): void { this.timers.delete(Number(handle)); }
  get pendingTimers(): number { return this.timers.size; }
  advance(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      let dueId: number | undefined;
      let due: { at: number; fn: () => void } | undefined;
      for (const [id, timer] of this.timers) {
        if (timer.at <= target && (due === undefined || timer.at < due.at || (timer.at === due.at && dueId !== undefined && id < dueId))) {
          dueId = id; due = timer;
        }
      }
      if (due === undefined || dueId === undefined) break;
      this.timers.delete(dueId);
      this.time = Math.max(this.time, due.at);
      due.fn();
    }
    this.time = target;
  }
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test('SLA budget options are validated and clamped to the 50/300/8000/10000 gate constants', () => {
  assert.equal(LOCAL_OP_SLA_MS, 50);
  assert.equal(INTERACTIVE_SOFT_DEGRADE_MS, 8000);
  assert.equal(INTERACTIVE_HARD_SLA_MS, 10000);
  const defaults = new InteractiveBudgetGuard();
  assert.equal(defaults.softDegradeMs, 8000);
  assert.equal(defaults.hardSlaMs, 10000);
  const invalid = new InteractiveBudgetGuard({ softDegradeMs: Number.NaN, hardSlaMs: Number.POSITIVE_INFINITY });
  assert.equal(invalid.softDegradeMs, 8000);
  assert.equal(invalid.hardSlaMs, 10000);
  const negative = new InteractiveBudgetGuard({ softDegradeMs: -1, hardSlaMs: 0 });
  assert.equal(negative.softDegradeMs, 8000);
  assert.equal(negative.hardSlaMs, 10000);
  const oversized = new InteractiveBudgetGuard({ softDegradeMs: 999_999, hardSlaMs: 999_999 });
  assert.equal(oversized.softDegradeMs, 8000);
  assert.equal(oversized.hardSlaMs, 10000);
  const crossed = new InteractiveBudgetGuard({ softDegradeMs: 9000, hardSlaMs: 1000 });
  assert.equal(crossed.hardSlaMs, 1000);
  assert.equal(crossed.softDegradeMs, 1000, 'soft threshold cannot exceed the hard SLA');
  const tracker = new BackgroundJobTracker({ hardSlaMs: Number.POSITIVE_INFINITY });
  assert.equal((tracker as unknown as { hardSlaMs: number }).hardSlaMs, 10000);
  const smallTracker = new BackgroundJobTracker({ hardSlaMs: 100 });
  assert.equal((smallTracker as unknown as { hardSlaMs: number }).hardSlaMs, 100);
});

test('invalid elapsed values fail closed on SLA predicates', () => {
  const guard = new InteractiveBudgetGuard({ softDegradeMs: 8000, hardSlaMs: 10000 });
  assert.equal(guard.withinLocalSla(49), true);
  assert.equal(guard.withinLocalSla(50), true);
  assert.equal(guard.withinLocalSla(50.1), false);
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
    assert.equal(guard.withinLocalSla(bad), false, 'withinLocalSla ' + String(bad));
    assert.equal(guard.withinSoftDegrade(bad), false, 'withinSoftDegrade ' + String(bad));
    assert.equal(guard.exceedsHardSla(bad), true, 'exceedsHardSla ' + String(bad));
  }
  assert.equal(guard.withinSoftDegrade(7999), true);
  assert.equal(guard.withinSoftDegrade(8000), false);
  assert.equal(guard.exceedsHardSla(9999), false);
  assert.equal(guard.exceedsHardSla(10000), true);
});

test('non-finite clocks/timestamps and clock rollback never produce NaN timers or hang the guard', async () => {
  const clock = new ManualClock();
  clock.time = 1_000;
  const guard = new InteractiveBudgetGuard({ clock, softDegradeMs: 100, hardSlaMs: 500 });
  assert.equal(guard.elapsedSince(1_000), 0);
  clock.time = 500;
  assert.equal(guard.elapsedSince(1_000), 0, 'clock rollback clamps to zero instead of going negative');
  clock.time = 1_100;
  assert.equal(guard.elapsedSince(1_000), 100);
  assert.equal(guard.remainingSoftMs(1_000), 0);
  assert.equal(guard.remainingHardMs(1_000), 400);

  // A non-finite startedAt falls back to the current clock reading and still completes.
  clock.time = 1_100;
  const completed = await guard.race(Promise.resolve('ok'), Number.NaN);
  assert.equal(completed.status, 'completed');
  assert.ok(Number.isFinite(completed.startedAt));
  assert.ok(Number.isFinite(completed.elapsedMs));
  assert.equal(clock.pendingTimers, 0);

  // A broken now() makes the guard treat time as exhausted and background immediately
  // instead of scheduling a NaN-delay timer that could hang.
  const timers: number[] = [];
  const badClock: SlaClock = {
    now: () => Number.NaN,
    setTimeout: (_fn, ms) => { timers.push(ms); return 1; },
    clearTimeout: () => {},
  };
  const badGuard = new InteractiveBudgetGuard({ clock: badClock, softDegradeMs: 100, hardSlaMs: 500 });
  assert.equal(badGuard.now(), 0);
  assert.equal(badGuard.elapsedSince(0), Number.POSITIVE_INFINITY);
  const pendingPromise = new Promise<number>(() => {});
  const backgrounded = await badGuard.race(pendingPromise, 1_000);
  assert.equal(backgrounded.status, 'backgrounded');
  assert.equal(backgrounded.startedAt, 1_000);
  assert.equal(backgrounded.elapsedMs, 100, 'unknown elapsed fails safe at the soft-degrade boundary');
  assert.equal(timers.length, 0, 'no NaN-delay timer is scheduled');
  void pendingPromise;

  // A throwing timer seam rejects instead of leaving withDeadline pending forever.
  const throwingClock: SlaClock = {
    now: () => 0,
    setTimeout: () => { throw new Error('timer seam down'); },
    clearTimeout: () => {},
  };
  await assert.rejects(withDeadline(Promise.resolve(1), 100, { clock: throwingClock }), /timer seam down/);
});

test('BackgroundJobTracker sanitizes non-finite timestamps/timeouts, clears timers and settles once', async () => {
  const clock = new ManualClock();
  clock.time = 1_000;
  const tracker = new BackgroundJobTracker({ clock, hardSlaMs: 1_000 });
  let resolvePending!: (value: string) => void;
  const pending = new Promise<string>((resolve) => { resolvePending = resolve; });
  const id = tracker.adopt(pending, {
    startedAt: Number.NaN, elapsedMs: Number.POSITIVE_INFINITY, timeoutMs: Number.NaN, label: 'edge',
  });
  const snap = tracker.get(id);
  assert.ok(snap);
  assert.equal(snap.status, 'running');
  assert.equal(snap.startedTs, 1_000, 'invalid startedAt falls back to the current clock');
  assert.equal(snap.elapsedMs, 0, 'invalid elapsed falls back to computed elapsed');
  assert.equal(Number.isFinite(snap.elapsedMs), true);
  assert.equal(clock.pendingTimers, 1, 'invalid timeout falls back to the remaining hard SLA');
  resolvePending('done');
  await flush();
  const completed = tracker.get(id);
  assert.equal(completed?.status, 'completed');
  assert.equal(completed?.result, 'done');
  assert.equal(completed?.elapsedMs, 0);
  assert.equal(clock.pendingTimers, 0, 'completion clears the SLA timer');
  clock.advance(2_000);
  assert.equal(tracker.get(id)?.status, 'completed', 'late timeouts cannot overwrite a terminal state');
  assert.equal(tracker.acknowledge([id, id, 'missing']), 1, 'duplicate acknowledgements are idempotent');
  assert.equal(tracker.acknowledge([id]), 0);

  // A broken now()/setTimeout() must not hang: the job settles timed_out and clears state.
  const badClock = { now: () => Number.NaN, setTimeout: () => 7, clearTimeout: () => {} };
  const badTracker = new BackgroundJobTracker({ clock: badClock as unknown as SlaClock, hardSlaMs: 500 });
  const badId = badTracker.adopt(new Promise<number>(() => {}), { timeoutMs: 100 });
  const badSnap = badTracker.get(badId);
  assert.ok(badSnap);
  assert.equal(Number.isFinite(badSnap.elapsedMs), true);
  assert.equal(Number.isFinite(badSnap.startedTs), true);
  assert.equal(badSnap.status, 'running');

  const brokenTimerTracker = new BackgroundJobTracker({
    clock: { now: () => 1_000, setTimeout: () => { throw new Error('no timers'); }, clearTimeout: () => {} },
    hardSlaMs: 1_000,
  });
  const brokenId = brokenTimerTracker.adopt(new Promise<number>(() => {}), { timeoutMs: 100 });
  const brokenSnap = brokenTimerTracker.get(brokenId);
  assert.equal(brokenSnap?.status, 'timed_out', 'a throwing timer seam settles fail-closed instead of leaking a running job');
  assert.equal(brokenSnap?.errorCode, 'SLA_TIMEOUT');
  assert.equal(brokenTimerTracker.size, 1);
  assert.equal(brokenTimerTracker.cancel(brokenId), true, 'terminal jobs remain cancellable/cleanable');
  assert.equal(brokenTimerTracker.size, 0);
});

test('BackgroundJobTracker progress sanitization keeps non-finite eta and malformed patches out of snapshots', async () => {
  const clock = new ManualClock();
  clock.time = 50;
  const tracker = new BackgroundJobTracker({ clock, hardSlaMs: 1_000 });
  const id = tracker.adopt(new Promise<number>(() => {}), {
    progress: { phase: 'running', etaMs: 2_500, completedSteps: 1, totalSteps: 2 },
  });
  assert.equal(tracker.get(id)?.progress.etaMs, 2_500);
  assert.equal(tracker.setProgress(id, { etaMs: Number.NaN, currentStep: 1 }), true);
  assert.equal(Object.hasOwn(tracker.get(id)?.progress ?? {}, 'etaMs'), false, 'NaN eta is dropped from snapshots');
  assert.equal(tracker.setProgress(id, { etaMs: Number.POSITIVE_INFINITY }), true);
  assert.equal(Object.hasOwn(tracker.get(id)?.progress ?? {}, 'etaMs'), false);
  assert.equal(tracker.setProgress(id, { etaMs: -5 }), true);
  assert.equal(Object.hasOwn(tracker.get(id)?.progress ?? {}, 'etaMs'), false);
  assert.equal(tracker.setProgress(id, null as unknown as Record<string, never>), false);
  assert.equal(tracker.setProgress('missing', { etaMs: 1 }), false);
  assert.equal(tracker.cancelAll(), 1);
  assert.equal(clock.pendingTimers, 0, 'cancelAll clears every SLA timer');
  assert.equal(tracker.size, 0);
});

test('the universal four MCP primitives stay unchanged', () => {
  assert.deepEqual([...UNIVERSAL_MCP_TOOL_NAMES], [
    'newtype.observe', 'newtype.paint', 'newtype.act', 'newtype.recall',
  ]);
});
