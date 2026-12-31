import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ExecutorError,
  MAX_ACTION_ID_CHARS,
  MAX_ACTION_KIND_CHARS,
  MAX_ACTION_PAYLOAD_CHARS,
  MAX_ACTION_SUMMARY_CHARS,
  ReversibleExecutor,
  UNIVERSAL_MCP_TOOL_NAMES,
} from '../src/index.js';
import type { ActionOp, ReversibleAction } from '../src/index.js';

function makeAction(calls: string[] = [], opOverrides: Partial<ActionOp> = {}): ReversibleAction {
  return {
    op: { id: 'act-1', kind: 'desktop_op', summary: 'Move icon', ...opOverrides },
    prepare: () => { calls.push('prepare'); },
    preview: () => { calls.push('preview'); },
    commit: () => { calls.push('commit'); },
    rollback: () => { calls.push('rollback'); },
  };
}

function isInvalidAction(err: unknown): boolean {
  return err instanceof ExecutorError && err.code === 'INVALID_ACTION';
}

test('malformed actions, kinds, payloads and hooks fail closed before any lane or hook callback', async () => {
  const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
  let hookCalls = 0;
  const hooks = () => ({ prepare: () => { hookCalls += 1; }, preview: () => { hookCalls += 1; }, commit: () => { hookCalls += 1; }, rollback: () => { hookCalls += 1; } });
  const base = (): unknown => ({ op: { id: 'act-1', kind: 'desktop_op', summary: 'Move icon' }, ...hooks() });
  const circular: Record<string, unknown> = { self: undefined };
  circular.self = circular;
  const tooDeep: unknown[] = [];
  let cursor: unknown[] = tooDeep;
  for (let i = 0; i < 40; i += 1) { const next: unknown[] = []; cursor.push(next); cursor = next; }
  const invalid: unknown[] = [
    null, undefined, 7, 'action', [], () => undefined,
    { ...(base() as object), op: null }, { ...(base() as object), op: [] },
    { ...(base() as object), op: { id: ' ', kind: 'desktop_op', summary: 's' } },
    { ...(base() as object), op: { id: 'x'.repeat(MAX_ACTION_ID_CHARS + 1), kind: 'desktop_op', summary: 's' } },
    { ...(base() as object), op: { id: 'a', kind: '', summary: 's' } },
    { ...(base() as object), op: { id: 'a', kind: '   ', summary: 's' } },
    { ...(base() as object), op: { id: 'a', kind: 'x'.repeat(MAX_ACTION_KIND_CHARS + 1), summary: 's' } },
    { ...(base() as object), op: { id: 'a', kind: 'desktop_op', summary: 7 } },
    { ...(base() as object), op: { id: 'a', kind: 'desktop_op', summary: 'x'.repeat(MAX_ACTION_SUMMARY_CHARS + 1) } },
    { ...(base() as object), op: { id: 'a', kind: 'desktop_op', summary: 's', irreversible: 'yes' } },
    { ...(base() as object), op: { id: 'a', kind: 'desktop_op', summary: 's', targetKind: 7 } },
    { ...(base() as object), op: { id: 'a', kind: 'desktop_op', summary: 's', payload: [] } },
    { ...(base() as object), op: { id: 'a', kind: 'desktop_op', summary: 's', payload: { x: Number.NaN } } },
    { ...(base() as object), op: { id: 'a', kind: 'desktop_op', summary: 's', payload: { timeoutMs: Number.POSITIVE_INFINITY } } },
    { ...(base() as object), op: { id: 'a', kind: 'desktop_op', summary: 's', payload: { nested: [1, { b: Number.NEGATIVE_INFINITY }] } } },
    { ...(base() as object), op: { id: 'a', kind: 'desktop_op', summary: 's', payload: { big: 'x'.repeat(MAX_ACTION_PAYLOAD_CHARS + 100) } } },
    { ...(base() as object), op: { id: 'a', kind: 'desktop_op', summary: 's', payload: circular } },
    { ...(base() as object), op: { id: 'a', kind: 'desktop_op', summary: 's', payload: { deep: tooDeep } } },
    { ...(base() as object), op: { id: 'a', kind: 'desktop_op', summary: 's', payload: { values: Array.from({ length: 5000 }, (_, i) => i) } } },
    { ...(base() as object), op: { id: 'a', kind: 'desktop_op', summary: 's', payload: { fn: () => 1 } } },
    { ...(base() as object), op: { id: 'a', kind: 'desktop_op', summary: 's' }, prepare: undefined },
    { ...(base() as object), op: { id: 'a', kind: 'desktop_op', summary: 's' }, commit: 7 },
    { ...(base() as object), op: { id: 'a', kind: 'desktop_op', summary: 's' }, rollback: undefined },
    { ...(base() as object), op: { id: 'a', kind: 'desktop_op', summary: 's' }, preview: 7 },
  ];
  for (const action of invalid) {
    await assert.rejects(() => executor.execute(action as ReversibleAction), isInvalidAction);
  }
  assert.equal(hookCalls, 0, 'no hook may run for a rejected descriptor');
  assert.equal(executor.laneCount, 0, 'invalid actions must not allocate a lane');
  assert.equal(executor.committedCount, 0);

  // A valid bounded payload still executes unchanged.
  const calls: string[] = [];
  const good = makeAction(calls, { payload: { x: 1, y: 2, timeoutMs: 5_000, nested: [1, true, 'ok', null] } });
  await executor.execute(good);
  assert.deepEqual(calls, ['prepare', 'commit']);
  assert.equal(executor.committedCount, 1);
});

test('permission mode is validated, protected target kinds are normalized, and confirmation is a strict boolean gate', async () => {
  assert.throws(() => new ReversibleExecutor({ permissionMode: 'fullaccess' as never }), TypeError);
  assert.throws(() => new ReversibleExecutor({ onConfirmWrite: 7 as never }), TypeError);
  const executor = new ReversibleExecutor({ permissionMode: 'confirm_writes' });
  assert.equal(executor.getPermissionMode(), 'confirm_writes');
  assert.throws(() => executor.setPermissionMode('admin' as never), TypeError);
  assert.equal(executor.getPermissionMode(), 'confirm_writes', 'invalid mode change must not alter the gate');

  const protectedCalls: string[] = [];
  const protectedAction = makeAction(protectedCalls, { targetKind: ' Password_Field ' });
  await assert.rejects(
    () => executor.execute(protectedAction),
    (err: unknown) => err instanceof ExecutorError && err.code === 'PROTECTED_TARGET_BLOCKED',
  );
  assert.deepEqual(protectedCalls, []);
  assert.equal(executor.laneCount, 0);

  // read_only blocks before any lane allocation or hook call.
  const readonly = new ReversibleExecutor({ permissionMode: 'read_only' });
  const readCalls: string[] = [];
  await assert.rejects(
    () => readonly.execute(makeAction(readCalls)),
    (err: unknown) => err instanceof ExecutorError && err.code === 'PERMISSION_DENIED',
  );
  assert.deepEqual(readCalls, []);
  assert.equal(readonly.laneCount, 0);

  let confirmValue: unknown = true;
  const confirming = new ReversibleExecutor({
    permissionMode: 'confirm_writes',
    onConfirmWrite: () => confirmValue as boolean,
  });
  const confirmCalls: string[] = [];
  for (const value of [1, 'yes', {}, [], null, undefined]) {
    confirmValue = value;
    confirmCalls.length = 0;
    await assert.rejects(
      () => confirming.execute(makeAction(confirmCalls)),
      (err: unknown) => err instanceof ExecutorError && err.code === 'CONFIRMATION_REJECTED',
      'truthy non-boolean confirm value must be rejected: ' + String(value),
    );
    assert.deepEqual(confirmCalls, ['prepare', 'rollback'], String(value));
  }
  confirmValue = true;
  confirmCalls.length = 0;
  await confirming.execute(makeAction(confirmCalls));
  assert.deepEqual(confirmCalls, ['prepare', 'commit']);

  // Irreversible actions need confirmation even in full_access.
  const full = new ReversibleExecutor({ permissionMode: 'full_access' });
  const irreversibleCalls: string[] = [];
  await assert.rejects(
    () => full.execute(makeAction(irreversibleCalls, { irreversible: true })),
    (err: unknown) => err instanceof ExecutorError && err.code === 'CONFIRMATION_REQUIRED',
  );
  assert.deepEqual(irreversibleCalls, ['prepare', 'rollback']);

  // Switching to read_only while a confirmation is pending blocks before commit.
  let resolveConfirm!: (approved: boolean) => void;
  let confirmEntered!: () => void;
  const entered = new Promise<void>((resolve) => { confirmEntered = resolve; });
  const hotSwitch = new ReversibleExecutor({
    permissionMode: 'confirm_writes',
    onConfirmWrite: () => { confirmEntered(); return new Promise<boolean>((resolve) => { resolveConfirm = resolve; }); },
  });
  const hotCalls: string[] = [];
  const running = hotSwitch.execute(makeAction(hotCalls));
  await entered;
  hotSwitch.setPermissionMode('read_only');
  resolveConfirm(true);
  await assert.rejects(running, (err: unknown) => err instanceof ExecutorError && err.code === 'PERMISSION_DENIED');
  assert.deepEqual(hotCalls, ['prepare', 'rollback']);
  assert.equal(hotSwitch.committedCount, 0);
});

test('rollback stack is bounded per lane, unwinds LIFO once, and repeated rollback is idempotent', async () => {
  const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
  const rolled: string[] = [];
  for (let i = 0; i < 70; i += 1) {
    const id = 'act-' + i;
    await executor.execute({
      op: { id, kind: 'desktop_op', summary: 'step ' + i },
      prepare: () => undefined,
      commit: () => undefined,
      rollback: () => { rolled.push(id); },
    });
  }
  assert.equal(executor.committedCountFor(), 64, 'bounded stack keeps at most 64 commits');
  assert.equal(executor.committedCount, 64);
  assert.equal(await executor.rollbackAll(), 64);
  assert.equal(rolled[0], 'act-69', 'LIFO unwind starts with the newest commit');
  assert.equal(rolled[rolled.length - 1], 'act-6', 'the six oldest commits were evicted from the bounded stack');
  assert.equal(rolled.includes('act-0'), false);
  assert.equal(await executor.rollbackAll(), 0, 'second rollback must not replay actions');
  assert.equal(rolled.length, 64);

  const singleCalls: string[] = [];
  const single = new ReversibleExecutor({ permissionMode: 'full_access' });
  await single.execute(makeAction(singleCalls, { id: 'one' }));
  await single.execute(makeAction(singleCalls, { id: 'two' }));
  assert.equal(await single.rollbackLast(), true);
  assert.equal(await single.rollbackLast(), true);
  assert.equal(await single.rollbackLast(), false);
  assert.equal(singleCalls.filter((call) => call === 'rollback').length, 2, 'each committed action rolls back once');

  // A failed rollback unwinds the stack once (continuing past failures), never replays on retry.
  const partial = new ReversibleExecutor({ permissionMode: 'full_access' });
  let partialRollbacks = 0;
  await partial.execute({
    op: { id: 'p1', kind: 'desktop_op', summary: 'ok' },
    prepare: () => undefined, commit: () => undefined,
    rollback: () => { partialRollbacks += 1; },
  });
  await partial.execute({
    op: { id: 'p2', kind: 'desktop_op', summary: 'fails' },
    prepare: () => undefined, commit: () => undefined,
    rollback: () => { partialRollbacks += 1; throw new Error('rollback wedged'); },
  });
  await assert.rejects(
    () => partial.rollbackAll(),
    (err: unknown) => err instanceof ExecutorError && err.code === 'ROLLBACK_PARTIAL',
  );
  assert.equal(partialRollbacks, 2, 'one failure must not abort the actions beneath it');
  assert.equal(partial.committedCount, 0);
  assert.equal(await partial.rollbackAll(), 0, 'the stack stays consumed after a partial rollback');

  // Concurrent rollbackAll calls cannot double-rollback the same stack.
  let pendingResolve!: () => void;
  const gate = new Promise<void>((resolve) => { pendingResolve = resolve; });
  const concurrent = new ReversibleExecutor({ permissionMode: 'full_access' });
  let concurrentRollbacks = 0;
  await concurrent.execute({
    op: { id: 'c1', kind: 'desktop_op', summary: 'gate' },
    prepare: () => undefined, commit: () => undefined,
    rollback: async () => { concurrentRollbacks += 1; await gate; },
  });
  const first = concurrent.rollbackAll();
  const second = concurrent.rollbackAll();
  pendingResolve();
  assert.deepEqual(await Promise.all([first, second]), [1, 0]);
  assert.equal(concurrentRollbacks, 1);
});

test('the universal four MCP primitives stay unchanged', () => {
  assert.deepEqual([...UNIVERSAL_MCP_TOOL_NAMES], [
    'newtype.observe', 'newtype.paint', 'newtype.act', 'newtype.recall',
  ]);
});
