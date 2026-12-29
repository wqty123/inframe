import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ExecutorError,
  InteractionTraceRecorder,
  OverlaySurfaceManager,
  ReversibleExecutor,
  type PaintOp,
  type QpcStageSpansMs,
  type ReversibleAction,
} from '../src/index.js';

const RECT = { x: 10, y: 10, width: 40, height: 20 };

function makeAction(calls: string[], overrides: Partial<ReversibleAction> = {}): ReversibleAction {
  return {
    op: { id: 'act-1', kind: 'desktop_op', summary: 'Move icon' },
    prepare: () => { calls.push('prepare'); },
    preview: () => { calls.push('preview'); },
    commit: () => { calls.push('commit'); },
    rollback: () => { calls.push('rollback'); },
    ...overrides,
  };
}

function expectExecutorError(code: string) {
  return (err: unknown) => err instanceof ExecutorError && err.code === code;
}

function upsert(id: string, content: string, ttlMs?: number): PaintOp {
  return ttlMs === undefined
    ? { op: 'upsert', id, rect: RECT, kind: 'callout', content }
    : { op: 'upsert', id, rect: RECT, kind: 'callout', content, ttlMs };
}

test('executor re-checks read_only right before commit after a hot permission switch', async () => {
  const calls: string[] = [];
  const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
  const action = makeAction(calls, {
    preview: () => {
      calls.push('preview');
      executor.setPermissionMode('read_only');
    },
  });
  await assert.rejects(
    () => executor.execute(action, true),
    expectExecutorError('PERMISSION_DENIED'),
    'a read_only switch during preview must still block commit',
  );
  assert.deepEqual(calls, ['prepare', 'preview', 'rollback']);
  assert.equal(executor.committedCount, 0);
});

test('executor re-checks read_only after awaiting confirmation before commit', async () => {
  const calls: string[] = [];
  const executor = new ReversibleExecutor({
    permissionMode: 'confirm_writes',
    onConfirmWrite: async () => {
      calls.push('confirm');
      executor.setPermissionMode('read_only');
      return true;
    },
  });
  const action = makeAction(calls);
  await assert.rejects(() => executor.execute(action, true), expectExecutorError('PERMISSION_DENIED'));
  assert.deepEqual(calls, ['prepare', 'preview', 'confirm', 'rollback']);
  assert.equal(executor.committedCount, 0);
});

test('executor preemptLane does not allocate an empty lane for an unknown laneId', async () => {
  const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
  assert.equal(executor.laneCount, 0);
  assert.equal(await executor.preemptLane('never-seen'), 0);
  assert.equal(executor.laneCount, 0, 'unknown laneId preemption must not create lane state');
  assert.equal(executor.isLaneIdle('never-seen'), false, 'a missing lane is not idle');
  assert.equal(executor.pruneLaneIfIdle('never-seen'), false);
});

test('executor ROLLBACK_PARTIAL preserves failures[0] as cause', async () => {
  const calls: string[] = [];
  const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
  const firstRollbackFailure = new Error('latest rollback failed');
  const secondRollbackFailure = new Error('earlier rollback failed');
  await executor.execute(makeAction(calls, {
    op: { id: 'earlier', kind: 'desktop_op', summary: 'Earlier' },
    rollback: () => { calls.push('rollback:earlier'); throw secondRollbackFailure; },
  }), false, 'lane-rp');
  await executor.execute(makeAction(calls, {
    op: { id: 'latest', kind: 'desktop_op', summary: 'Latest' },
    rollback: () => { calls.push('rollback:latest'); throw firstRollbackFailure; },
  }), false, 'lane-rp');

  await assert.rejects(
    () => executor.preemptLane('lane-rp'),
    (err: unknown) => err instanceof ExecutorError
      && err.code === 'ROLLBACK_PARTIAL'
      && err.cause === firstRollbackFailure
      && err.message === '2 rollback step(s) failed after 0 succeeded',
  );
  assert.deepEqual(calls.slice(-2), ['rollback:latest', 'rollback:earlier']);
  assert.equal(executor.committedCountFor('lane-rp'), 0);
});

test('overlay clear_all notifies listeners for cleared surfaces and clears the eviction backlog', () => {
  const overlay = new OverlaySurfaceManager();
  const notified: string[] = [];
  overlay.onEvict((id) => notified.push(id));
  overlay.applyFast(upsert('ttl', 'expired', 5), 0);
  overlay.listActive(5);
  assert.deepEqual(notified, ['ttl']);
  assert.deepEqual(overlay.drainEvictions(), ['ttl']);

  // Put a new pending TTL eviction in the backlog, then add two live surfaces.
  overlay.applyFast(upsert('ttl2', 'expired', 5), 10);
  overlay.listActive(15);
  overlay.applyFast(upsert('live-a', 'a'), 20);
  overlay.applyFast(upsert('live-b', 'b'), 20);
  notified.length = 0;
  overlay.applyFast({ op: 'clear_all' }, 30);
  assert.deepEqual([...notified].sort(), ['live-a', 'live-b']);
  assert.deepEqual(overlay.drainEvictions(), [], 'clear_all must purge the stale eviction backlog');
  assert.equal(overlay.activeCount(30), 0);
});

test('overlay clear() notifies listeners for cleared surfaces and clears the eviction backlog', () => {
  const overlay = new OverlaySurfaceManager();
  const notified: string[] = [];
  overlay.onEvict((id) => notified.push(id));
  overlay.applyFast(upsert('ttl', 'expired', 5), 0);
  overlay.listActive(5);
  assert.deepEqual(overlay.drainEvictions(), ['ttl']);
  overlay.applyFast(upsert('ttl2', 'expired', 5), 10);
  overlay.listActive(15);
  overlay.applyFast(upsert('live', 'live'), 20);
  notified.length = 0;
  overlay.clear();
  assert.deepEqual(notified, ['live']);
  assert.deepEqual(overlay.drainEvictions(), [], 'clear() must purge the stale eviction backlog');
  assert.equal(overlay.activeCount(20), 0);
});

test('trace summarizeRecent(limit) aggregates QPC stages read-only over the newest traces', () => {
  const recorder = new InteractionTraceRecorder();
  const spans1: QpcStageSpansMs = { grabCopy: 1, copyEncode: 2, encodeDiff: 1, diffPublish: 0.5, total: 4.5 };
  const spans2: QpcStageSpansMs = { grabCopy: 3, total: 8 };
  recorder.beginCapture(1, 10, 5, 100, spans1);
  recorder.beginInteraction('i1');
  recorder.recordAppResponse(4, 101, 'i1');
  recorder.beginCapture(2, 11, 6, 200, spans2);
  recorder.beginInteraction('i2');
  recorder.recordAppResponse(5, 201, 'i2');
  recorder.beginCapture(3, 12, 7, 300);

  const before = recorder.listRecent(10);
  const short = recorder.summarizeRecent(2);
  assert.equal(short.traceCount, 2, 'only the newest two traces are summarized');
  assert.equal(short.qpcTraceCount, 1);
  assert.equal(short.completeCount, 1);
  assert.deepEqual(short.stages.grabCopy, { count: 1, min: 3, median: 3, p95: 3, max: 3 });
  assert.deepEqual(short.stages.total, { count: 1, min: 8, median: 8, p95: 8, max: 8 });
  assert.equal(short.stages.copyEncode, null, 'stages no recent trace supplied are null, never zero');

  const all = recorder.summarizeRecent(10);
  assert.equal(all.traceCount, 3);
  assert.equal(all.qpcTraceCount, 2);
  assert.equal(all.completeCount, 2);
  assert.deepEqual(all.stages.grabCopy, { count: 2, min: 1, median: 2, p95: 3, max: 3 });
  assert.deepEqual(all.stages.copyEncode, { count: 1, min: 2, median: 2, p95: 2, max: 2 });
  assert.deepEqual(all.stages.diffPublish, { count: 1, min: 0.5, median: 0.5, p95: 0.5, max: 0.5 });
  assert.deepEqual(all.stages.total, { count: 2, min: 4.5, median: 6.25, p95: 8, max: 8 });

  const empty = recorder.summarizeRecent(0);
  assert.equal(empty.traceCount, 0);
  assert.equal(empty.stages.grabCopy, null);
  assert.deepEqual(recorder.listRecent(10), before, 'summarizeRecent is read-only');
});

test('trace clearInteraction(id) drops the pin without touching bounded trace history', () => {
  const recorder = new InteractionTraceRecorder();
  recorder.beginCapture(1, 10, 5, 100);
  assert.equal(recorder.beginInteraction('int-1'), true);
  assert.equal(recorder.recordDispatch(2, 101, 'int-1'), true);
  assert.equal(recorder.clearInteraction('int-1'), true);
  assert.equal(recorder.recordDispatch(3, 102, 'int-1'), false, 'a cleared pin must not receive attribution');
  assert.equal(recorder.clearInteraction('int-1'), false, 'clearing an already-gone pin is a no-op');
  assert.equal(recorder.clearInteraction('never'), false);
  assert.equal(recorder.listRecent(1).length, 1, 'trace history survives clearing an interaction pin');

  assert.equal(recorder.beginInteraction('int-1'), true, 'a fresh interaction can pin the latest trace again');
  assert.equal(recorder.recordDispatch(4, 103, 'int-1'), true);
});
