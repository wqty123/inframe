import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ExecutorError, ReversibleExecutor, type ReversibleAction } from '../src/index.js';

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

describe('ReversibleExecutor — prepared-token release (issue #105/#112)', () => {
  it('rolls back when preempted right after prepare', async () => {
    const calls: string[] = [];
    const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
    const action = makeAction(calls, {
      prepare: () => {
        calls.push('prepare');
        // Physical user input arrives while prepare is in flight.
        void executor.preemptAndRollbackAll();
      },
    });
    await assert.rejects(() => executor.execute(action, false), expectExecutorError('PREEMPTED'));
    assert.deepEqual(calls, ['prepare', 'rollback']);
    assert.equal(executor.committedCount, 0);
  });

  it('rolls back the prepared token when preview throws', async () => {
    const calls: string[] = [];
    const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
    const action = makeAction(calls, {
      preview: () => {
        calls.push('preview');
        throw new Error('preview failed');
      },
    });
    await assert.rejects(() => executor.execute(action, true), /preview failed/);
    assert.deepEqual(calls, ['prepare', 'preview', 'rollback']);
  });

  it('rolls back when confirmation is missing or rejected', async () => {
    const missingCalls: string[] = [];
    const missing = new ReversibleExecutor({ permissionMode: 'confirm_writes' });
    const missingAction = makeAction(missingCalls);
    await assert.rejects(
      () => missing.execute(missingAction, true),
      expectExecutorError('CONFIRMATION_REQUIRED'),
    );
    assert.deepEqual(missingCalls, ['prepare', 'preview', 'rollback']);

    const rejectedCalls: string[] = [];
    const rejected = new ReversibleExecutor({ permissionMode: 'confirm_writes', onConfirmWrite: () => false });
    const rejectedAction = makeAction(rejectedCalls);
    await assert.rejects(
      () => rejected.execute(rejectedAction, true),
      expectExecutorError('CONFIRMATION_REJECTED'),
    );
    assert.deepEqual(rejectedCalls, ['prepare', 'preview', 'rollback']);
  });

  it('rolls back when preempted while awaiting confirmation', async () => {
    const calls: string[] = [];
    let executor!: ReversibleExecutor;
    executor = new ReversibleExecutor({
      permissionMode: 'confirm_writes',
      onConfirmWrite: async () => {
        calls.push('confirm');
        await executor.preemptAndRollbackAll();
        return true;
      },
    });
    const action = makeAction(calls);
    await assert.rejects(() => executor.execute(action, true), expectExecutorError('PREEMPTED'));
    assert.deepEqual(calls, ['prepare', 'preview', 'confirm', 'rollback']);
  });

  it('rolls back a partially applied commit failure and preserves the original error', async () => {
    const calls: string[] = [];
    const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
    const action = makeAction(calls, {
      commit: () => {
        calls.push('commit');
        throw new Error('commit failed halfway');
      },
      rollback: () => {
        calls.push('rollback');
        throw new Error('rollback also failed');
      },
    });
    await assert.rejects(
      () => executor.execute(action, false),
      (err: unknown) =>
        err instanceof Error &&
        err.message === 'commit failed halfway' &&
        err.cause instanceof Error &&
        err.cause.message === 'rollback also failed',
    );
    assert.deepEqual(calls, ['prepare', 'commit', 'rollback']);
  });

  it('keeps the happy path single-prepare and rollback-free until preemption', async () => {
    const calls: string[] = [];
    const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
    const action = makeAction(calls);
    await executor.execute(action, true);
    assert.deepEqual(calls, ['prepare', 'preview', 'commit']);
    assert.equal(executor.committedCount, 1);
    assert.equal(await executor.preemptAndRollbackAll(), 1);
    assert.deepEqual(calls, ['prepare', 'preview', 'commit', 'rollback']);
  });
});

describe('ReversibleExecutor — per-lane preemption (proposal 30)', () => {
  it('preemptLane rolls back only its lane; other windows and the default child-session lane stay committed', async () => {
    const calls: string[] = [];
    const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
    const windowA = makeAction(calls, {
      op: { id: 'win-a', kind: 'desktop_op', summary: 'Window A' },
      rollback: () => { calls.push('rollback:win-a'); },
    });
    const windowB = makeAction(calls, {
      op: { id: 'win-b', kind: 'desktop_op', summary: 'Window B' },
      rollback: () => { calls.push('rollback:win-b'); },
    });
    const background = makeAction(calls, {
      op: { id: 'child-session', kind: 'desktop_op', summary: 'Background child session' },
      rollback: () => { calls.push('rollback:child-session'); },
    });
    await executor.execute(windowA, false, 'hwnd:101');
    await executor.execute(windowB, false, 'hwnd:202');
    await executor.execute(background);
    assert.equal(executor.committedCount, 3);
    assert.equal(executor.committedCountFor('hwnd:101'), 1);
    assert.equal(executor.committedCountFor(), 1);

    assert.equal(await executor.preemptLane('hwnd:101'), 1);
    assert.equal(executor.committedCountFor('hwnd:101'), 0);
    assert.equal(executor.committedCountFor('hwnd:202'), 1);
    assert.equal(executor.committedCountFor(), 1);
    assert.deepEqual(calls, [
      'prepare', 'commit',
      'prepare', 'commit',
      'prepare', 'commit',
      'rollback:win-a',
    ]);

    assert.equal(await executor.preemptLane('hwnd:202'), 1);
    assert.equal(await executor.preemptLane('default'), 1);
    assert.equal(executor.committedCount, 0);
    assert.deepEqual(calls.slice(7), ['rollback:win-b', 'rollback:child-session']);
  });

  it('preemptLane invalidates only in-flight actions in its own lane', async () => {
    const callsA: string[] = [];
    const callsB: string[] = [];
    const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
    const actionA = makeAction(callsA, {
      op: { id: 'inflight-a', kind: 'desktop_op', summary: 'In-flight A' },
      prepare: async () => {
        callsA.push('prepare');
        await gateA;
      },
      rollback: () => { callsA.push('rollback'); },
    });
    const actionB = makeAction(callsB, {
      op: { id: 'inflight-b', kind: 'desktop_op', summary: 'In-flight B' },
    });

    const runA = executor.execute(actionA, false, 'hwnd:a');
    const runB = executor.execute(actionB, false, 'hwnd:b');
    assert.equal(await executor.preemptLane('hwnd:a'), 0);
    releaseA();
    await assert.rejects(runA, expectExecutorError('PREEMPTED'));
    await runB;

    assert.deepEqual(callsA, ['prepare', 'rollback']);
    assert.deepEqual(callsB, ['prepare', 'commit']);
    assert.equal(executor.committedCountFor('hwnd:b'), 1);
  });

  it('explicit shared laneId groups a cross-window atomic flow for one rollback', async () => {
    const calls: string[] = [];
    const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
    const stepA = makeAction(calls, {
      op: { id: 'flow-1:windowA', kind: 'desktop_op', summary: 'Window A step' },
      rollback: () => { calls.push('rollback:flow-1:windowA'); },
    });
    const stepB = makeAction(calls, {
      op: { id: 'flow-1:windowB', kind: 'desktop_op', summary: 'Window B step' },
      rollback: () => { calls.push('rollback:flow-1:windowB'); },
    });
    const stepC = makeAction(calls, {
      op: { id: 'flow-1:windowC', kind: 'desktop_op', summary: 'Window C step' },
      rollback: () => { calls.push('rollback:flow-1:windowC'); },
    });
    await executor.execute(stepA, false, 'flow-1');
    await executor.execute(stepB, { laneId: 'flow-1' });
    await executor.executeInLane('flow-1', stepC);
    assert.equal(executor.committedCountFor('flow-1'), 3);
    assert.equal(executor.committedCountFor('hwnd:windowA'), 0);

    // An unrelated window's physical input must not unwind the shared flow.
    assert.equal(await executor.preemptLane('hwnd:windowA'), 0);
    assert.equal(executor.committedCountFor('flow-1'), 3);

    assert.equal(await executor.preemptLane('flow-1'), 3);
    assert.deepEqual(calls.slice(-3), [
      'rollback:flow-1:windowC',
      'rollback:flow-1:windowB',
      'rollback:flow-1:windowA',
    ]);
    assert.equal(executor.committedCount, 0);
  });

  it('preemptAndRollbackAll aborts every lane in reverse global commit order and preempts in-flight work', async () => {
    const calls: string[] = [];
    const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
    const a = makeAction(calls, {
      op: { id: 'all-a', kind: 'desktop_op', summary: 'A' },
      rollback: () => { calls.push('rollback:a'); },
    });
    const b = makeAction(calls, {
      op: { id: 'all-b', kind: 'desktop_op', summary: 'B' },
      rollback: () => { calls.push('rollback:b'); },
    });
    const c = makeAction(calls, {
      op: { id: 'all-c', kind: 'desktop_op', summary: 'C' },
      rollback: () => { calls.push('rollback:c'); },
    });
    await executor.execute(a, false, 'hwnd:a');
    await executor.execute(b, false, 'hwnd:b');
    await executor.execute(c);

    let previewStarted!: () => void;
    const started = new Promise<void>((resolve) => { previewStarted = resolve; });
    let releaseD!: () => void;
    const gateD = new Promise<void>((resolve) => { releaseD = resolve; });
    const d = makeAction(calls, {
      op: { id: 'all-d', kind: 'desktop_op', summary: 'D' },
      preview: async () => {
        calls.push('preview:d');
        previewStarted();
        await gateD;
      },
      rollback: () => { calls.push('rollback:d'); },
    });
    const runD = executor.execute(d, true, 'hwnd:c');
    await started;

    assert.equal(await executor.preemptAndRollbackAll(), 3);
    releaseD();
    await assert.rejects(runD, expectExecutorError('PREEMPTED'));
    assert.equal(executor.committedCount, 0);
    assert.equal(executor.committedCountFor('hwnd:a'), 0);
    assert.equal(executor.committedCountFor('hwnd:b'), 0);
    assert.equal(executor.committedCountFor(), 0);
    assert.deepEqual(calls.filter((call) => call.startsWith('rollback:')), [
      'rollback:c',
      'rollback:b',
      'rollback:a',
      'rollback:d',
    ]);
  });

  it('rollbackLast(laneId) pops only the requested lane', async () => {
    const calls: string[] = [];
    const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
    await executor.execute(makeAction(calls), false, 'lane-a');
    await executor.execute(makeAction(calls, {
      op: { id: 'act-b', kind: 'desktop_op', summary: 'B' },
    }), false, 'lane-b');
    assert.equal(await executor.rollbackLast('lane-a'), true);
    assert.equal(executor.committedCountFor('lane-a'), 0);
    assert.equal(executor.committedCountFor('lane-b'), 1);
    assert.equal(await executor.rollbackLast('lane-a'), false);
    assert.equal(await executor.rollbackLast('lane-b'), true);
    assert.equal(executor.committedCount, 0);
  });

  it('preemptLane during commit unwinds the just-committed action exactly once', async () => {
    const calls: string[] = [];
    const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
    const action = makeAction(calls, {
      op: { id: 'commit-race', kind: 'desktop_op', summary: 'Commit race' },
      commit: async () => {
        calls.push('commit');
        await executor.preemptLane('lane-commit');
      },
      rollback: () => { calls.push('rollback'); },
    });
    await assert.rejects(
      () => executor.execute(action, false, 'lane-commit'),
      expectExecutorError('PREEMPTED'),
    );
    assert.deepEqual(calls, ['prepare', 'commit', 'rollback']);
    assert.equal(executor.committedCount, 0);
  });
});
