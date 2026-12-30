import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MAX_RETAINED_BACKGROUND_JOBS,
  InframeRuntime,
  startInframeMcpHttpServer,
} from '../src/index.js';
import { runActionPipeline } from '../src/mcp-transport.js';
import type {
  ActionOp,
  PipelineStep,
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

async function callTool(url: string, id: number, name: string, args: unknown): Promise<any> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await res.text();
  assert.equal(res.status, 200, text.slice(0, 300));
  const json = parseSseJson(text);
  assert.equal(json.error, undefined, JSON.stringify(json.error));
  assert.ok(json.result?.structuredContent, `missing structuredContent: ${JSON.stringify(json).slice(0, 300)}`);
  return json.result.structuredContent;
}

const op = (id: string): ActionOp => ({ id, kind: 'test_op', summary: `op ${id}`, payload: {} });
const step = (id: string, extra: Omit<PipelineStep, 'action'> = {}): PipelineStep => ({ action: op(id), ...extra });

test('round22 runtime slaBudget bounds terminal background-job retention (default 64, explicit override)', async () => {
  assert.equal(DEFAULT_MAX_RETAINED_BACKGROUND_JOBS, 64);

  // No slaBudget passed: the runtime still wires the default 64-terminal-job cap.
  const rtDefault = new InframeRuntime({ permissionMode: 'full_access' });
  await rtDefault.start();
  try {
    for (let index = 0; index < 65; index += 1) {
      rtDefault.backgroundJobs.adopt(Promise.resolve(index), { timeoutMs: null });
    }
    await flush();
    assert.equal(rtDefault.backgroundJobs.size, 64);
    assert.equal(rtDefault.backgroundJobs.get('bg-1'), undefined);
    assert.equal(rtDefault.backgroundJobs.get('bg-2')?.status, 'completed');
    assert.equal(rtDefault.backgroundJobs.get('bg-65')?.status, 'completed');
  } finally {
    await rtDefault.stop();
  }

  // Explicit slaBudget.maxRetainedJobs is passed through to the tracker; running
  // jobs are never evicted by the terminal cap.
  const clock = new ManualClock();
  const rt = new InframeRuntime({
    permissionMode: 'full_access',
    slaBudget: { clock, maxRetainedJobs: 2 },
  });
  await rt.start();
  try {
    const runningId = rt.backgroundJobs.adopt(new Promise(() => undefined), { startedAt: 0 });
    const completedIds: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      completedIds.push(rt.backgroundJobs.adopt(Promise.resolve(index), { startedAt: 0 }));
    }
    await flush();
    assert.deepEqual(
      rt.backgroundJobs.snapshot().map((job) => job.jobId),
      [runningId, completedIds[1], completedIds[2]],
    );
    assert.equal(rt.backgroundJobs.get(completedIds[0]!), undefined);
    assert.equal(rt.backgroundJobs.get(runningId)?.status, 'running');
    assert.equal(clock.pendingTimers, 1);
  } finally {
    await rt.stop();
  }
  assert.equal(rt.backgroundJobs.size, 0);
  assert.equal(clock.pendingTimers, 0);
});

test('round22 8s background then 10s SLA_TIMEOUT aborts the pipeline: later steps stop, only the active lane rolls back', async () => {
  const clock = new ManualClock();
  const rt = new InframeRuntime({
    permissionMode: 'full_access',
    slaBudget: { clock, softDegradeMs: 8000, hardSlaMs: 10000 },
  });
  const commits: string[] = [];
  const rollbacks: string[] = [];
  let slowStarted!: () => void;
  const slowStart = new Promise<void>((resolve) => { slowStarted = resolve; });
  let releaseSlow!: () => void;
  const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });
  const driver: RuntimeActionDriver = {
    prepare: () => ({}),
    commit: async (opened) => {
      commits.push(opened.id);
      if (opened.id === 'slow-2') { slowStarted(); await slowGate; }
    },
    rollback: (opened) => { rollbacks.push(opened.id); },
  };
  const handle = await startInframeMcpHttpServer(rt, { actionDriver: driver });
  try {
    // Another lane's committed work must survive the abort.
    const other = await callTool(handle.url, 1, 'inframe.act', {
      action: op('other-1'),
      laneId: 'hwnd:8202',
    });
    assert.equal(other.ok, true);
    assert.equal(rt.executor.committedCountFor('hwnd:8202'), 1);

    const pendingResponse = callTool(handle.url, 2, 'inframe.act', {
      pipeline: [step('step-1'), step('slow-2'), step('never-3'), step('never-4')],
      laneId: 'hwnd:8201',
    });
    await slowStart;
    assert.deepEqual(commits, ['other-1', 'step-1', 'slow-2']);

    clock.advance(8000);
    const backgrounded = await pendingResponse;
    assert.equal(backgrounded.status, 'backgrounded');
    assert.equal(backgrounded.elapsedMs, 8000);
    assert.equal(backgrounded.progress.totalSteps, 4);
    assert.equal(backgrounded.progress.completedSteps, 1);
    assert.equal(rt.executor.committedCountFor('hwnd:8201'), 1);

    clock.advance(2000);
    await flush();
    await flush();
    const timedOut = rt.backgroundJobs.get(backgrounded.jobId);
    assert.equal(timedOut?.status, 'timed_out');
    assert.equal(timedOut?.errorCode, 'SLA_TIMEOUT');

    // The hard-SLA abort stopped the awaiting step and unwound the active lane's
    // committed stack; the other lane stays untouched.
    assert.equal(rt.executor.committedCountFor('hwnd:8201'), 0);
    assert.equal(rt.executor.committedCountFor('hwnd:8202'), 1);
    assert.deepEqual(rollbacks, ['step-1']);
    assert.deepEqual(commits, ['other-1', 'step-1', 'slow-2']);

    // Releasing the late driver call cannot land the aborted step or start steps 3/4.
    releaseSlow();
    await flush();
    await flush();
    assert.equal(rt.executor.committedCountFor('hwnd:8201'), 0);
    assert.equal(rt.executor.committedCountFor('hwnd:8202'), 1);
    assert.deepEqual(commits, ['other-1', 'step-1', 'slow-2']);
    assert.deepEqual(rollbacks, ['step-1', 'slow-2']);

    const observed = await callTool(handle.url, 3, 'inframe.observe', {});
    assert.equal(observed.backgroundJobs.length, 1);
    assert.equal(observed.backgroundJobs[0].jobId, backgrounded.jobId);
    assert.equal(observed.backgroundJobs[0].status, 'timed_out');
    assert.equal('ok' in observed.backgroundJobs[0], false);
    const idle = await callTool(handle.url, 4, 'inframe.observe', {});
    assert.equal('backgroundJobs' in idle, false);
  } finally {
    releaseSlow();
    await handle.close();
  }
});

test('round22 tracker cancel aborts a backgrounded pipeline signal and clears only its lane', async () => {
  const clock = new ManualClock();
  const rt = new InframeRuntime({
    permissionMode: 'full_access',
    slaBudget: { clock, softDegradeMs: 8000, hardSlaMs: 10000 },
  });
  const commits: string[] = [];
  const rollbacks: string[] = [];
  let slowStarted!: () => void;
  const slowStart = new Promise<void>((resolve) => { slowStarted = resolve; });
  let releaseSlow!: () => void;
  const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });
  const driver: RuntimeActionDriver = {
    prepare: () => ({}),
    commit: async (opened) => {
      commits.push(opened.id);
      if (opened.id === 'cancel-2') { slowStarted(); await slowGate; }
    },
    rollback: (opened) => { rollbacks.push(opened.id); },
  };
  const handle = await startInframeMcpHttpServer(rt, { actionDriver: driver });
  try {
    const pendingResponse = callTool(handle.url, 1, 'inframe.act', {
      pipeline: [step('cancel-1'), step('cancel-2'), step('cancel-3')],
      laneId: 'hwnd:8301',
    });
    await slowStart;
    clock.advance(8000);
    const backgrounded = await pendingResponse;
    assert.equal(backgrounded.status, 'backgrounded');
    assert.equal(rt.executor.committedCountFor('hwnd:8301'), 1);

    assert.equal(rt.backgroundJobs.cancel(backgrounded.jobId, 'SLA_CANCELLED'), true);
    await flush();
    await flush();
    assert.equal(rt.backgroundJobs.size, 0);
    assert.equal(rt.executor.committedCountFor('hwnd:8301'), 0);
    assert.deepEqual(rollbacks, ['cancel-1']);

    releaseSlow();
    await flush();
    await flush();
    assert.deepEqual(commits, ['cancel-1', 'cancel-2']);
    assert.deepEqual(rollbacks, ['cancel-1', 'cancel-2']);
    assert.equal(rt.executor.committedCountFor('hwnd:8301'), 0);
  } finally {
    releaseSlow();
    await handle.close();
  }
});

test('round22 runActionPipeline signal abort stops an awaiting step immediately and rolls back only its lane', async () => {
  const rt = new InframeRuntime({ permissionMode: 'full_access' });
  await rt.start();
  try {
    const commits: string[] = [];
    const rollbacks: string[] = [];
    let gateStarted!: () => void;
    const gateStart = new Promise<void>((resolve) => { gateStarted = resolve; });
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    const driver: RuntimeActionDriver = {
      prepare: () => ({}),
      commit: async (opened) => {
        commits.push(opened.id);
        if (opened.id === 'a2') { gateStarted(); await gate; }
      },
      rollback: (opened) => { rollbacks.push(opened.id); },
    };
    const otherLane = await runActionPipeline(rt, driver, [step('other-1')], { laneId: 'hwnd:9002' });
    assert.equal(otherLane.ok, true);
    assert.equal(rt.executor.committedCountFor('hwnd:9002'), 1);

    const controller = new AbortController();
    const pending = runActionPipeline(rt, driver, [step('a1'), step('a2', { onFail: 'fallback_next' }), step('a3')], {
      laneId: 'hwnd:9001',
      signal: controller.signal,
    });
    await gateStart;
    assert.equal(rt.executor.committedCountFor('hwnd:9001'), 1);

    controller.abort('SLA_TIMEOUT');
    const aborted = await pending; // resolves promptly although a2's driver call is still pending
    assert.equal(aborted.ok, false);
    if (aborted.ok) assert.fail('expected abort failure');
    assert.equal(aborted.code, 'SLA_TIMEOUT');
    assert.equal(aborted.completedSteps, 1);
    assert.equal(aborted.failedStep, 1);
    // Abort wins over onFail:'fallback_next' — the pipeline never resumes or finishes.
    assert.equal(aborted.onFail, 'fallback_next');
    assert.equal(rt.executor.committedCountFor('hwnd:9001'), 0);
    assert.equal(rt.executor.committedCountFor('hwnd:9002'), 1);
    assert.deepEqual(commits, ['other-1', 'a1', 'a2']);
    assert.deepEqual(rollbacks, ['a1']);

    // A late resume cannot commit: the aborted step rolls itself back after the gate.
    releaseGate();
    await flush();
    await flush();
    assert.equal(rt.executor.committedCountFor('hwnd:9001'), 0);
    assert.equal(rt.executor.committedCountFor('hwnd:9002'), 1);
    assert.deepEqual(commits, ['other-1', 'a1', 'a2']);
    assert.deepEqual(rollbacks, ['a1', 'a2']);

    // A pre-aborted signal never starts a step and leaves both lanes untouched.
    const preAborted = new AbortController();
    preAborted.abort('SLA_TIMEOUT');
    const pre = await runActionPipeline(rt, driver, [step('never')], {
      laneId: 'hwnd:9001',
      signal: preAborted.signal,
    });
    assert.equal(pre.ok, false);
    if (pre.ok) assert.fail('expected pre-abort failure');
    assert.equal(pre.code, 'SLA_TIMEOUT');
    assert.equal(commits.includes('never'), false);
    assert.equal(rt.executor.committedCountFor('hwnd:9001'), 0);
    assert.equal(rt.executor.committedCountFor('hwnd:9002'), 1);
  } finally {
    await rt.stop();
  }
});

test('round22 AbortSignal interrupts an awaited expectation and rolls back that lane only', async () => {
  const rt = new InframeRuntime({ permissionMode: 'full_access' });
  await rt.start();
  try {
    const commits: string[] = [];
    const rollbacks: string[] = [];
    let waitingResolve!: () => void;
    const waiting = new Promise<void>((resolve) => { waitingResolve = resolve; });
    const driver: RuntimeActionDriver = {
      prepare: () => ({}),
      commit: (opened) => { commits.push(opened.id); },
      rollback: (opened) => { rollbacks.push(opened.id); },
    };
    const controller = new AbortController();
    const pending = runActionPipeline(rt, driver, [{
      action: op('e1'),
      expect: { uiaNameContains: 'never-present', timeoutMs: 30_000 },
      onFail: 'abort',
    }, step('e2')], {
      laneId: 'hwnd:9101',
      signal: controller.signal,
      getSceneCandidates: () => { waitingResolve(); return []; },
    });
    await waiting;
    assert.equal(rt.executor.committedCountFor('hwnd:9101'), 1);
    controller.abort('SLA_TIMEOUT');
    const aborted = await pending;
    assert.equal(aborted.ok, false);
    if (aborted.ok) assert.fail('expected abort failure');
    assert.equal(aborted.code, 'SLA_TIMEOUT');
    assert.equal(aborted.failedStep, 0);
    assert.equal(aborted.completedSteps, 0);
    assert.deepEqual(commits, ['e1']);
    assert.deepEqual(rollbacks, ['e1']);
    assert.equal(rt.executor.committedCountFor('hwnd:9101'), 0);
    assert.equal(commits.includes('e2'), false);
  } finally {
    await rt.stop();
  }
});

test('round22 10s hard timeout aborts a backgrounded single action and rolls back its lane', async () => {
  const clock = new ManualClock();
  const rt = new InframeRuntime({
    permissionMode: 'full_access',
    slaBudget: { clock, softDegradeMs: 8000, hardSlaMs: 10000 },
  });
  const commits: string[] = [];
  const rollbacks: string[] = [];
  let startedResolve!: () => void;
  const started = new Promise<void>((resolve) => { startedResolve = resolve; });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const driver: RuntimeActionDriver = {
    prepare: () => ({}),
    commit: async (opened) => {
      commits.push(opened.id);
      if (opened.id === 'single-slow') { startedResolve(); await gate; }
    },
    rollback: (opened) => { rollbacks.push(opened.id); },
  };
  const handle = await startInframeMcpHttpServer(rt, { actionDriver: driver });
  try {
    const pendingResponse = callTool(handle.url, 1, 'inframe.act', {
      action: op('single-slow'),
      laneId: 'hwnd:8401',
    });
    await started;
    clock.advance(8000);
    const backgrounded = await pendingResponse;
    assert.equal(backgrounded.status, 'backgrounded');
    assert.equal(backgrounded.elapsedMs, 8000);

    clock.advance(2000);
    await flush();
    await flush();
    assert.equal(rt.backgroundJobs.get(backgrounded.jobId)?.status, 'timed_out');
    assert.equal(rt.executor.committedCountFor('hwnd:8401'), 0);

    release();
    await flush();
    await flush();
    // The late driver commit cannot land after the lane generation bump.
    assert.equal(rt.executor.committedCountFor('hwnd:8401'), 0);
    assert.deepEqual(commits, ['single-slow']);
    assert.deepEqual(rollbacks, ['single-slow']);
  } finally {
    release();
    await handle.close();
  }
});
