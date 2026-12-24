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
