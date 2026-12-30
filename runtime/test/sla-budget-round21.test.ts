import test from 'node:test';
import assert from 'node:assert/strict';
import { BackgroundJobTracker } from '../src/index.js';
import type { SlaClock } from '../src/index.js';

/** Deterministic clock/timer seam: advance() runs due timers in insertion order. */
class ManualClock implements SlaClock {
  time = 0;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();
  now(): number {
    return this.time;
  }
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.set(id, { at: this.time + Math.max(0, ms), fn });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.timers.delete(Number(handle));
  }
  get pendingTimers(): number {
    return this.timers.size;
  }
  advance(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      let dueId: number | undefined;
      let due: { at: number; fn: () => void } | undefined;
      for (const [id, timer] of this.timers) {
        if (timer.at <= target && (due === undefined || timer.at < due.at || (timer.at === due.at && dueId !== undefined && id < dueId))) {
          dueId = id;
          due = timer;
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

test('round21 acknowledge skips running jobs: only terminal jobs are removed and the active timer survives', async () => {
  const clock = new ManualClock();
  const tracker = new BackgroundJobTracker({ clock, hardSlaMs: 100 });
  const runningId = tracker.adopt(new Promise(() => undefined), { startedAt: 0, timeoutMs: 100 });
  let resolveDone!: (value: string) => void;
  const completedId = tracker.adopt(
    new Promise<string>((resolve) => { resolveDone = resolve; }),
    { startedAt: 0, timeoutMs: 100 },
  );
  resolveDone('done');
  await flush();
  assert.equal(tracker.get(completedId)?.status, 'completed');
  assert.equal(clock.pendingTimers, 1);

  // A stale/unfiltered acknowledgement list cannot drop the still-running job.
  assert.equal(tracker.acknowledge([runningId, completedId]), 1);
  assert.equal(tracker.get(completedId), undefined);
  assert.equal(tracker.get(runningId)?.status, 'running');
  assert.equal(tracker.size, 1);
  assert.equal(clock.pendingTimers, 1);

  // Running-only acknowledgement is a no-op: the hard-SLA timer still fires.
  assert.equal(tracker.acknowledge([runningId]), 0);
  assert.equal(tracker.get(runningId)?.status, 'running');
  assert.equal(clock.pendingTimers, 1);
  clock.advance(100);
  assert.equal(tracker.get(runningId)?.status, 'timed_out');
  assert.equal(tracker.get(runningId)?.errorCode, 'SLA_TIMEOUT');
  assert.equal(clock.pendingTimers, 0);
});

test('round21 10s hard timeout aborts the signal with SLA_TIMEOUT before onCancel', async () => {
  const clock = new ManualClock();
  const tracker = new BackgroundJobTracker({ clock });
  const order: string[] = [];
  let signal: AbortSignal | undefined;
  const jobId = tracker.adoptWithSignal((s) => {
    signal = s;
    s.addEventListener('abort', () => {
      order.push('signal-abort');
      assert.equal(s.reason, 'SLA_TIMEOUT');
    });
    return new Promise<never>((_resolve, reject) => {
      s.addEventListener('abort', () => reject(new Error('cooperative abort')), { once: true });
    });
  }, {
    startedAt: 0,
    onCancel: () => { order.push('onCancel'); },
  });
  assert.ok(signal);
  assert.equal(signal.aborted, false);
  assert.equal(clock.pendingTimers, 1);
  clock.advance(9999);
  assert.equal(tracker.get(jobId)?.status, 'running');
  assert.equal(signal.aborted, false);
  clock.advance(1);

  const timedOut = tracker.get(jobId);
  assert.equal(timedOut?.status, 'timed_out');
  assert.equal(timedOut?.errorCode, 'SLA_TIMEOUT');
  assert.equal(signal.aborted, true);
  assert.equal(signal.reason, 'SLA_TIMEOUT');
  assert.deepEqual(order, ['signal-abort', 'onCancel']);
  assert.equal(clock.pendingTimers, 0);

  // The cooperative rejection settles after the timeout and cannot overwrite it.
  await flush();
  assert.equal(tracker.get(jobId)?.status, 'timed_out');
  assert.equal(order.filter((entry) => entry === 'onCancel').length, 1);
});

test('round21 cancel aborts cooperatively before onCancel and clears the timer', async () => {
  const clock = new ManualClock();
  const tracker = new BackgroundJobTracker({ clock, hardSlaMs: 100 });
  const order: string[] = [];
  let signal: AbortSignal | undefined;
  const jobId = tracker.adoptWithSignal((s) => {
    signal = s;
    s.addEventListener('abort', () => order.push('abort'));
    return new Promise<void>(() => undefined);
  }, {
    startedAt: 0,
    onCancel: () => order.push('onCancel'),
  });
  assert.ok(signal);
  assert.equal(clock.pendingTimers, 1);
  assert.equal(tracker.cancel(jobId), true);
  assert.equal(tracker.cancel(jobId), false);
  assert.equal(signal.aborted, true);
  assert.equal(signal.reason, 'SLA_CANCELLED');
  assert.deepEqual(order, ['abort', 'onCancel']);
  assert.equal(clock.pendingTimers, 0);
  assert.equal(tracker.size, 0);
});

test('round21 cancelAll (runWithSignal) aborts every job signal before onCancel hooks', () => {
  const clock = new ManualClock();
  const tracker = new BackgroundJobTracker({ clock, hardSlaMs: 100 });
  const order: string[] = [];
  const signals: AbortSignal[] = [];
  for (const tag of ['a', 'b']) {
    tracker.runWithSignal((signal) => {
      signals.push(signal);
      signal.addEventListener('abort', () => order.push(`${tag}:abort`));
      return new Promise<void>(() => undefined);
    }, {
      startedAt: 0,
      onCancel: () => order.push(`${tag}:onCancel`),
    });
  }
  assert.equal(tracker.cancelAll('USER_CANCEL'), 2);
  assert.equal(signals.length, 2);
  for (const signal of signals) {
    assert.equal(signal.aborted, true);
    assert.equal(signal.reason, 'USER_CANCEL');
  }
  assert.deepEqual(order, ['a:abort', 'a:onCancel', 'b:abort', 'b:onCancel']);
  assert.equal(tracker.size, 0);
  assert.equal(clock.pendingTimers, 0);
});

test('round21 maxRetainedJobs evicts only the oldest terminal jobs and never running jobs', async () => {
  const clock = new ManualClock();
  const tracker = new BackgroundJobTracker({ clock, hardSlaMs: 1000, maxRetainedJobs: 2 });
  const runningId = tracker.adopt(new Promise(() => undefined), { startedAt: 0 });
  const completedIds: string[] = [];
  for (let index = 0; index < 3; index += 1) {
    completedIds.push(tracker.adopt(Promise.resolve(index), { startedAt: 0 }));
    await flush();
  }
  // The running job was adopted first, yet is never evicted by the terminal cap.
  assert.deepEqual(
    tracker.snapshot().map((job) => job.jobId),
    [runningId, completedIds[1], completedIds[2]],
  );
  assert.equal(tracker.get(runningId)?.status, 'running');
  assert.equal(tracker.get(completedIds[0]!), undefined);
  assert.equal(tracker.size, 3);
  assert.equal(tracker.get(completedIds[1]!)?.status, 'completed');

  // When the running job times out it becomes terminal and oldest-terminal eviction resumes.
  clock.advance(1000);
  assert.equal(tracker.get(runningId)?.status, 'timed_out');
  assert.deepEqual(
    tracker.snapshot().map((job) => job.jobId),
    [runningId, completedIds[2]],
  );
  assert.equal(tracker.size, 2);
  assert.equal(clock.pendingTimers, 0);
});

test('round21 etaMs is an optional progress field passed through snapshots and omitted when undefined', () => {
  const clock = new ManualClock();
  const tracker = new BackgroundJobTracker({ clock, hardSlaMs: 10000 });
  const withEta = tracker.adopt(new Promise(() => undefined), {
    progress: { phase: 'running', completedSteps: 1, totalSteps: 4, percent: 25, etaMs: 2500 },
  });
  const withoutEta = tracker.adopt(new Promise(() => undefined), {
    progress: { phase: 'running', percent: 10 },
  });
  const explicitUndefined = tracker.adopt(new Promise(() => undefined), {
    progress: { phase: 'running', etaMs: undefined },
  });

  const withEtaSnapshot = tracker.get(withEta);
  assert.equal(withEtaSnapshot?.progress.etaMs, 2500);
  assert.equal(Object.hasOwn(withEtaSnapshot?.progress ?? {}, 'etaMs'), true);
  assert.equal(JSON.stringify(withEtaSnapshot).includes('"etaMs":2500'), true);
  assert.equal(Object.hasOwn(tracker.get(withoutEta)?.progress ?? {}, 'etaMs'), false);
  assert.equal(Object.hasOwn(tracker.get(explicitUndefined)?.progress ?? {}, 'etaMs'), false);
  assert.equal(JSON.stringify(tracker.get(withoutEta)?.progress).includes('etaMs'), false);

  // Later progress mutations flow through, and clearing etaMs removes the field.
  assert.equal(tracker.setProgress(withEta, { etaMs: 900 }), true);
  assert.equal(tracker.get(withEta)?.progress.etaMs, 900);
  assert.equal(tracker.setProgress(withEta, { etaMs: undefined }), true);
  assert.equal(Object.hasOwn(tracker.get(withEta)?.progress ?? {}, 'etaMs'), false);
  tracker.dispose();
});
