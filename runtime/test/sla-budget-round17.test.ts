import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BackgroundJobTracker,
  NewtypeRuntime,
  InteractiveBudgetGuard,
  FIRST_VISUAL_FEEDBACK_SLA_MS,
  INTERACTIVE_HARD_SLA_MS,
  INTERACTIVE_SOFT_DEGRADE_MS,
  LOCAL_OP_SLA_MS,
  UNIVERSAL_MCP_TOOL_NAMES,
  startNewtypeMcpHttpServer,
} from '../src/index.js';
import type {
  RuntimeActionDriver,
  SlaClock,
} from '../src/index.js';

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

function parseSseJson(text: string): any {
  const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
  assert.ok(dataLine, `missing SSE data line in ${text.slice(0, 200)}`);
  return JSON.parse(dataLine.slice('data: '.length));
}

async function postMcp(url: string, body: unknown): Promise<any> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  assert.equal(res.status, 200, text.slice(0, 300));
  return parseSseJson(text);
}

async function callTool(url: string, id: number, name: string, args: unknown): Promise<any> {
  const json = await postMcp(url, {
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  assert.equal(json.error, undefined, JSON.stringify(json.error));
  assert.ok(json.result?.structuredContent, `missing structuredContent: ${JSON.stringify(json).slice(0, 300)}`);
  return json.result.structuredContent;
}

test('round17 SLA constants are exactly the four budget thresholds', () => {
  assert.equal(LOCAL_OP_SLA_MS, 50);
  assert.equal(FIRST_VISUAL_FEEDBACK_SLA_MS, 300);
  assert.equal(INTERACTIVE_SOFT_DEGRADE_MS, 8000);
  assert.equal(INTERACTIVE_HARD_SLA_MS, 10000);
});

test('round17 guard keeps a <50ms local fast path synchronous and clears its timer', async () => {
  const clock = new ManualClock();
  const guard = new InteractiveBudgetGuard({ clock, softDegradeMs: 100, hardSlaMs: 500 });
  const startedAt = guard.now();
  const outcome = await guard.run(() => Promise.resolve('fast'), startedAt);
  assert.equal(outcome.status, 'completed');
  if (outcome.status !== 'completed') assert.fail('expected completion');
  assert.equal(outcome.value, 'fast');
  assert.equal(outcome.elapsedMs, 0);
  assert.ok(outcome.elapsedMs < LOCAL_OP_SLA_MS);
  assert.equal(guard.withinLocalSla(outcome.elapsedMs), true);
  assert.equal(clock.pendingTimers, 0);

  // A rejection before the deadline still propagates and clears the timer.
  await assert.rejects(guard.race(Promise.reject(new Error('boom'))), /boom/);
  assert.equal(clock.pendingTimers, 0);
});

test('round17 guard returns structured backgrounded handoff at softDegradeMs instead of hanging', async () => {
  const clock = new ManualClock();
  const guard = new InteractiveBudgetGuard({ clock, softDegradeMs: 8000, hardSlaMs: 10000 });
  let resolvePending!: (value: string) => void;
  const pending = new Promise<string>((resolve) => { resolvePending = resolve; });
  const startedAt = guard.now();
  let settled = false;
  const raced = guard.race(pending, startedAt);
  void raced.then(() => { settled = true; });
  clock.advance(7999);
  await flush();
  assert.equal(settled, false);
  clock.advance(1);
  const outcome = await raced;
  assert.equal(outcome.status, 'backgrounded');
  if (outcome.status !== 'backgrounded') assert.fail('expected backgrounded');
  assert.equal(outcome.startedAt, 0);
  assert.equal(outcome.elapsedMs, 8000);
  assert.equal(outcome.pending, pending);
  resolvePending('done');
  assert.equal(await outcome.pending, 'done');
});

test('round17 tracker exposes progress/completion, consumes terminal once, idle snapshot is empty', async () => {
  const clock = new ManualClock();
  const tracker = new BackgroundJobTracker({ clock, hardSlaMs: 1000 });
  const progress = { phase: 'running', completedSteps: 0, totalSteps: 2, percent: 0 };
  let resolveOp!: (value: unknown) => void;
  const op = new Promise<unknown>((resolve) => { resolveOp = resolve; });
  const jobId = tracker.adopt(op, { label: 'act.pipeline', startedAt: 0, elapsedMs: 0, progress });
  assert.equal(tracker.snapshot().length, 1);
  assert.equal(tracker.get(jobId)?.status, 'running');
  clock.advance(10);
  progress.completedSteps = 1;
  progress.percent = 50;
  const running = tracker.get(jobId);
  assert.equal(running?.elapsedMs, 10);
  assert.equal(running?.progress.completedSteps, 1);
  assert.equal(running?.progress.percent, 50);
  resolveOp({ ok: true, completedSteps: 2 });
  await flush();
  const completed = tracker.get(jobId);
  assert.equal(completed?.status, 'completed');
  assert.deepEqual(completed?.result, { ok: true, completedSteps: 2 });
  assert.equal(clock.pendingTimers, 0);
  // Terminal jobs survive until an observe acknowledgement, then disappear completely.
  assert.equal(tracker.acknowledge([jobId]), 1);
  assert.deepEqual(tracker.snapshot(), []);
  assert.equal(tracker.size, 0);
  assert.equal(tracker.hasOutstanding(), false);
});

test('round17 tracker hard-SLA timeout marks timed_out, invokes cleanup, clears timers, ignores late result', async () => {
  const clock = new ManualClock();
  const tracker = new BackgroundJobTracker({ clock, hardSlaMs: 100 });
  let cancelCount = 0;
  let resolveOp!: (value: string) => void;
  const op = new Promise<string>((resolve) => { resolveOp = resolve; });
  const jobId = tracker.adopt(op, {
    label: 'slow',
    startedAt: 0,
    elapsedMs: 0,
    progress: { phase: 'running' },
    onCancel: () => { cancelCount += 1; },
  });
  clock.advance(99);
  assert.equal(tracker.get(jobId)?.status, 'running');
  clock.advance(1);
  const timedOut = tracker.get(jobId);
  assert.equal(timedOut?.status, 'timed_out');
  assert.equal(timedOut?.errorCode, 'SLA_TIMEOUT');
  assert.match(timedOut?.error ?? '', /hard SLA/);
  assert.equal(cancelCount, 1);
  assert.equal(clock.pendingTimers, 0);
  resolveOp('late');
  await flush();
  assert.equal(tracker.get(jobId)?.status, 'timed_out');
  assert.equal(tracker.acknowledge([jobId]), 1);
  assert.equal(tracker.size, 0);
});

test('round17 tracker cancel removes the job and its timer immediately; late settlement is ignored', async () => {
  const clock = new ManualClock();
  const tracker = new BackgroundJobTracker({ clock, hardSlaMs: 100 });
  let cancelCount = 0;
  let resolveOp!: (value: string) => void;
  const op = new Promise<string>((resolve) => { resolveOp = resolve; });
  const jobId = tracker.adopt(op, { startedAt: 0, onCancel: () => { cancelCount += 1; } });
  assert.equal(clock.pendingTimers, 1);
  assert.equal(tracker.cancel(jobId), true);
  assert.equal(tracker.cancel(jobId), false);
  assert.equal(tracker.size, 0);
  assert.equal(clock.pendingTimers, 0);
  assert.equal(cancelCount, 1);
  resolveOp('late');
  await flush();
  assert.equal(tracker.size, 0);
  assert.deepEqual(tracker.snapshot(), []);
});

test('round17 tracker surfaces failures with their error and errorCode', async () => {
  const tracker = new BackgroundJobTracker();
  const failing = Object.assign(new Error('driver exploded'), { code: 'ACTION_FAILED' });
  const jobId = tracker.adopt(Promise.reject(failing), { timeoutMs: null });
  await flush();
  const failed = tracker.get(jobId);
  assert.equal(failed?.status, 'failed');
  assert.equal(failed?.error, 'driver exploded');
  assert.equal(failed?.errorCode, 'ACTION_FAILED');
});

test('round17 observe without background jobs keeps the exact pre-SLA idle shape', async () => {
  const rt = new NewtypeRuntime({ permissionMode: 'full_access' });
  await rt.start();
  try {
    const first = rt.observe({});
    assert.equal('backgroundJobs' in first, false);
    const idle = rt.observe({ sinceRev: first.rev });
    assert.equal('backgroundJobs' in idle, false);
    assert.deepEqual(Object.keys(idle).sort(), ['rev', 'ts', 'viewMode']);
    assert.ok(!JSON.stringify(idle).includes('backgroundJobs'));
  } finally {
    await rt.stop();
  }
});

test('round17 runtime stop cancels tracked jobs and clears hard-SLA timers', async () => {
  const clock = new ManualClock();
  const rt = new NewtypeRuntime({ permissionMode: 'full_access', slaBudget: { clock, softDegradeMs: 20, hardSlaMs: 100 } });
  await rt.start();
  const jobId = rt.backgroundJobs.adopt(new Promise(() => undefined), { startedAt: 0, timeoutMs: 100 });
  assert.equal(rt.backgroundJobs.size, 1);
  assert.equal(clock.pendingTimers, 1);
  await rt.stop();
  assert.equal(rt.backgroundJobs.size, 0);
  assert.equal(rt.backgroundJobs.get(jobId), undefined);
  assert.equal(clock.pendingTimers, 0);
});

test('round17 newtype.act soft-degrades a slow single action, observe shows progress/completion, lanes preserved', async () => {
  const clock = new ManualClock();
  const rt = new NewtypeRuntime({
    permissionMode: 'full_access',
    slaBudget: { clock, softDegradeMs: 8000, hardSlaMs: 10000 },
  });
  let commitStarted!: () => void;
  const started = new Promise<void>((resolve) => { commitStarted = resolve; });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const driver: RuntimeActionDriver = {
    prepare: () => ({}),
    commit: async (op) => {
      if (op.id === 'slow-1') {
        commitStarted();
        await gate;
      }
    },
    rollback: () => {},
  };
  const handle = await startNewtypeMcpHttpServer(rt, { actionDriver: driver });
  try {
    const list = await postMcp(handle.url, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.deepEqual(
      list.result.tools.map((tool: { name: string }) => tool.name),
      ['newtype.observe', 'newtype.paint', 'newtype.act', 'newtype.recall'],
    );
    assert.equal(list.result.tools.length, UNIVERSAL_MCP_TOOL_NAMES.length);
    assert.equal(UNIVERSAL_MCP_TOOL_NAMES.length, 4);

    const pendingResponse = callTool(handle.url, 2, 'newtype.act', {
      action: { id: 'slow-1', kind: 'test_op', summary: 'slow action', payload: {} },
      laneId: 'hwnd:7101',
    });
    await started;
    clock.advance(INTERACTIVE_SOFT_DEGRADE_MS);
    const backgrounded = await pendingResponse;
    assert.equal(backgrounded.status, 'backgrounded');
    assert.equal(typeof backgrounded.jobId, 'string');
    assert.equal(backgrounded.elapsedMs, 8000);
    assert.deepEqual(backgrounded.progress, { phase: 'running', completedSteps: 0, totalSteps: 1, percent: 0 });
    assert.equal('ok' in backgrounded, false);
    assert.equal(rt.executor.committedCountFor('hwnd:7101'), 0);

    // While the job is pending, observe automatically exposes it.
    const observedRunning = await callTool(handle.url, 3, 'newtype.observe', {});
    assert.equal(observedRunning.backgroundJobs.length, 1);
    assert.equal(observedRunning.backgroundJobs[0].jobId, backgrounded.jobId);
    assert.equal(observedRunning.backgroundJobs[0].status, 'running');
    assert.equal(observedRunning.backgroundJobs[0].label, 'act');
    assert.equal(observedRunning.backgroundJobs[0].elapsedMs, 8000);

    // Per-lane executor semantics: another lane still executes while this one is in flight.
    const otherLane = await callTool(handle.url, 4, 'newtype.act', {
      action: { id: 'fast-2', kind: 'test_op', summary: 'fast other lane', payload: {} },
      laneId: 'hwnd:7202',
    });
    assert.equal(otherLane.ok, true);
    assert.equal(rt.executor.committedCountFor('hwnd:7202'), 1);
    assert.equal(rt.executor.committedCountFor('hwnd:7101'), 0);

    release();
    await flush();
    const observedCompleted = await callTool(handle.url, 5, 'newtype.observe', {});
    assert.equal(observedCompleted.backgroundJobs.length, 1);
    const finished = observedCompleted.backgroundJobs[0];
    assert.equal(finished.jobId, backgrounded.jobId);
    assert.equal(finished.status, 'completed');
    assert.deepEqual(finished.result, { ok: true, actionId: 'slow-1' });
    assert.equal(finished.progress.phase, 'completed');
    assert.equal(finished.progress.percent, 100);
    assert.equal(rt.executor.committedCountFor('hwnd:7101'), 1);

    // Completion was delivered exactly once; the next observe is idle again.
    const afterAck = await callTool(handle.url, 6, 'newtype.observe', { sinceRev: observedCompleted.rev });
    assert.equal('backgroundJobs' in afterAck, false);
    assert.deepEqual(Object.keys(afterAck).sort(), ['rev', 'ts', 'viewMode']);
  } finally {
    release();
    await handle.close();
  }
});

test('round17 backgrounded pipeline reports progress and its completion result through observe', async () => {
  const clock = new ManualClock();
  const rt = new NewtypeRuntime({
    permissionMode: 'full_access',
    slaBudget: { clock, softDegradeMs: 8000, hardSlaMs: 10000 },
  });
  let step2Started!: () => void;
  const started = new Promise<void>((resolve) => { step2Started = resolve; });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const committed: string[] = [];
  const driver: RuntimeActionDriver = {
    prepare: () => ({}),
    commit: async (op) => {
      if (op.id === 'p2') { step2Started(); await gate; }
      committed.push(op.id);
    },
    rollback: () => {},
  };
  const handle = await startNewtypeMcpHttpServer(rt, { actionDriver: driver });
  try {
    const pendingResponse = callTool(handle.url, 1, 'newtype.act', {
      pipeline: [
        { action: { id: 'p1', kind: 'test_op', summary: 'step 1' } },
        { action: { id: 'p2', kind: 'test_op', summary: 'step 2' } },
      ],
      laneId: 'hwnd:7303',
    });
    await started;
    clock.advance(8000);
    const backgrounded = await pendingResponse;
    assert.equal(backgrounded.status, 'backgrounded');
    assert.equal(backgrounded.elapsedMs, 8000);
    assert.equal(backgrounded.progress.totalSteps, 2);
    assert.equal(backgrounded.progress.completedSteps, 1);
    assert.equal(backgrounded.progress.percent, 50);
    assert.deepEqual(committed, ['p1']);

    const observedRunning = await callTool(handle.url, 2, 'newtype.observe', {});
    assert.equal(observedRunning.backgroundJobs.length, 1);
    assert.equal(observedRunning.backgroundJobs[0].label, 'act.pipeline');
    assert.equal(observedRunning.backgroundJobs[0].progress.completedSteps, 1);

    release();
    await flush();
    const observedCompleted = await callTool(handle.url, 3, 'newtype.observe', {});
    const finished = observedCompleted.backgroundJobs[0];
    assert.equal(finished.status, 'completed');
    assert.equal(finished.result.ok, true);
    assert.equal(finished.result.completedSteps, 2);
    assert.equal(typeof finished.result.finalRev, 'number');
    assert.deepEqual(committed, ['p1', 'p2']);
    assert.equal(rt.executor.committedCountFor('hwnd:7303'), 2);

    const idle = await callTool(handle.url, 4, 'newtype.observe', {});
    assert.equal('backgroundJobs' in idle, false);
  } finally {
    release();
    await handle.close();
  }
});

test('round17 background failure is surfaced once in observe with error code', async () => {
  const clock = new ManualClock();
  const rt = new NewtypeRuntime({
    permissionMode: 'full_access',
    slaBudget: { clock, softDegradeMs: 20, hardSlaMs: 100 },
  });
  let signalStarted!: () => void;
  const started = new Promise<void>((resolve) => { signalStarted = resolve; });
  let failCommit!: (error: Error) => void;
  const driver: RuntimeActionDriver = {
    prepare: () => ({}),
    commit: () => {
      signalStarted();
      return new Promise<void>((_resolve, reject) => { failCommit = (error) => reject(error); });
    },
    rollback: () => {},
  };
  const handle = await startNewtypeMcpHttpServer(rt, { actionDriver: driver });
  try {
    const pending = callTool(handle.url, 1, 'newtype.act', {
      action: { id: 'fail-1', kind: 'test_op', summary: 'fails after backgrounding' },
    });
    await started;
    clock.advance(20);
    const backgrounded = await pending;
    assert.equal(backgrounded.status, 'backgrounded');
    failCommit(Object.assign(new Error('late failure'), { code: 'ACTION_FAILED' }));
    await flush();
    await flush();
    const observed = await callTool(handle.url, 2, 'newtype.observe', {});
    assert.equal(observed.backgroundJobs.length, 1);
    assert.equal(observed.backgroundJobs[0].status, 'failed');
    assert.match(observed.backgroundJobs[0].error, /late failure/);
    assert.equal(observed.backgroundJobs[0].errorCode, 'ACTION_FAILED');
    const idle = await callTool(handle.url, 3, 'newtype.observe', {});
    assert.equal('backgroundJobs' in idle, false);
  } finally {
    await handle.close();
  }
});

