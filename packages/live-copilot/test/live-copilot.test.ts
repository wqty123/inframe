import test from 'node:test';
import assert from 'node:assert/strict';
import type { IReversibleAction, RollbackReport, TransactionRecord } from '@inframe/core-types';
import {
  CopilotError,
  LiveCopilotController,
  advanceCursor,
  planCursorPath,
  type CopilotEvent,
  type CopilotPlan,
  type CopilotTransactionPort,
  type LiveCopilotConfig,
  type LiveCopilotDeps,
} from '../src/index.js';

async function waitFor(predicate: () => boolean, label = 'condition'): Promise<void> {
  for (let i = 0; i < 1_000; i += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`timed out waiting for ${label}`);
}

type FakeAction = IReversibleAction & { readonly log: string[] };

function fakeAction(id: string, opts: { failCommit?: boolean; failRollback?: boolean } = {}): FakeAction {
  const log: string[] = [];
  return {
    log,
    metadata: {
      actionId: id,
      kind: 'dom_text_replace',
      description: `action ${id}`,
      sessionId: 'sess_test',
      anchorFingerprint: `fp_${id}`,
    },
    async prepare() {
      log.push(`prepare:${id}`);
    },
    async preview() {
      log.push(`preview:${id}`);
    },
    async commit() {
      if (opts.failCommit) throw new Error(`commit failed for ${id}`);
      log.push(`commit:${id}`);
      return { text: `committed:${id}` };
    },
    async rollback() {
      if (opts.failRollback) throw new Error(`rollback failed for ${id}`);
      log.push(`rollback:${id}`);
    },
  };
}

/**
 * Faithful in-memory `TransactionCoordinator` double for the new port contract:
 * - `execute(..., { prepared: true })` skips `action.prepare()`
 * - committed actions live on a LIFO stack
 * - `rollbackAction(id)` pops the topmost matching entry and rolls it back once
 *   (returns false when untracked, rethrows on rollback failure, entry stays off)
 * - failed `execute` cleans the action up best-effort, like the coordinator
 */
class FakeTransaction implements CopilotTransactionPort {
  readonly calls: string[] = [];
  private readonly stack: Array<{ readonly actionId: string; readonly action: IReversibleAction }> = [];
  private readonly untracked: Set<string>;

  constructor(options: { readonly untracked?: readonly string[] } = {}) {
    this.untracked = new Set(options.untracked ?? []);
  }

  get size(): number {
    return this.stack.length;
  }

  get actionIds(): readonly string[] {
    return this.stack.map((entry) => entry.actionId);
  }

  async execute(
    action: IReversibleAction,
    withPreview = false,
    options: { readonly prepared?: boolean } = {},
  ): Promise<TransactionRecord> {
    const id = action.metadata.actionId;
    const prepared = options.prepared === true;
    this.calls.push(`execute:${id}:${prepared ? 'prepared' : 'prepare'}`);
    try {
      if (!prepared) await action.prepare();
      if (withPreview && action.preview) await action.preview();
      await action.commit();
    } catch (err) {
      try {
        await action.rollback();
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }
    if (!this.untracked.has(id)) this.stack.push({ actionId: id, action });
    return { actionId: id, metadata: action.metadata, state: 'committed', updatedAtMs: 1 };
  }

  async rollbackAction(actionId: string): Promise<boolean> {
    for (let i = this.stack.length - 1; i >= 0; i -= 1) {
      const entry = this.stack[i];
      if (entry.actionId !== actionId) continue;
      this.stack.splice(i, 1);
      this.calls.push(`rollbackAction:${actionId}`);
      await entry.action.rollback();
      return true;
    }
    this.calls.push(`rollbackAction:${actionId}:untracked`);
    return false;
  }

  async rollbackAll(): Promise<RollbackReport> {
    const succeededIds: string[] = [];
    const failed: Array<{ actionId: string; error: string }> = [];
    let totalAttempted = 0;
    while (this.stack.length > 0) {
      const entry = this.stack.pop();
      if (!entry) break;
      totalAttempted += 1;
      try {
        await entry.action.rollback();
        succeededIds.push(entry.actionId);
      } catch (err) {
        failed.push({ actionId: entry.actionId, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { totalAttempted, succeededIds, failed };
  }
}

function makeController(
  config: LiveCopilotConfig = {},
  deps: LiveCopilotDeps = {},
  events: CopilotEvent[] = [],
): LiveCopilotController {
  return new LiveCopilotController(config, { ...deps, onEvent: (e) => events.push(e) });
}

// ------------------------------------------------------------------ pure cursor math

test('advanceCursor moves at the requested speed without overshooting', () => {
  // 900 px/s for 16 ms -> 14.4 px
  const step = advanceCursor({ x: 0, y: 0 }, { x: 100, y: 0 }, 16, 900);
  assert.ok(Math.abs(step.x - 14.4) < 1e-9);
  assert.equal(step.y, 0);
  assert.equal(step.arrived, false);
  assert.ok(Math.abs(step.remainingPx - 85.6) < 1e-9);

  const last = advanceCursor({ x: 99, y: 0 }, { x: 100, y: 0 }, 16, 900);
  assert.deepEqual(last, { x: 100, y: 0, arrived: true, remainingPx: 0 });

  // Degenerate inputs never move or divide by zero.
  assert.deepEqual(advanceCursor({ x: 5, y: 5 }, { x: 5, y: 5 }, 16, 900), { x: 5, y: 5, arrived: true, remainingPx: 0 });
  assert.deepEqual(advanceCursor({ x: 1, y: 2 }, { x: 9, y: 9 }, 0, 900), { x: 1, y: 2, arrived: false, remainingPx: Math.hypot(8, 7) });
  assert.deepEqual(advanceCursor({ x: 1, y: 2 }, { x: 9, y: 9 }, 16, 0), { x: 1, y: 2, arrived: false, remainingPx: Math.hypot(8, 7) });
});

test('planCursorPath produces a monotonic straight-line path ending on the target', () => {
  const path = planCursorPath({ x: 0, y: 0 }, { x: 30, y: 40 }, { speedPxPerSec: 500, frameMs: 16 });
  assert.deepEqual(path[0], { x: 0, y: 0, tsMs: 0 });
  const last = path[path.length - 1];
  assert.deepEqual({ x: last.x, y: last.y }, { x: 30, y: 40 });
  for (let i = 1; i < path.length; i += 1) {
    assert.ok(path[i].tsMs > path[i - 1].tsMs);
  }
  // 50 px at 500 px/s -> 100 ms -> 8 frames of 8 px + start point
  assert.equal(path.length, 1 + Math.ceil(100 / 16));
});

// ------------------------------------------------------------------ plan execution

test('startActing runs plan steps in order, honors run() hooks and returns to the prior state', async () => {
  const events: CopilotEvent[] = [];
  const controller = makeController({}, {}, events);
  controller.startListening();
  assert.equal(controller.getState(), 'listening');

  const calls: string[] = [];
  const plan: CopilotPlan = {
    id: 'p1',
    title: 'Fix layout',
    steps: [
      { id: 's1', label: 'Move pointer', run: ({ stepId }) => void calls.push(stepId) },
      { id: 's2', label: 'Click', run: ({ stepId }) => void calls.push(stepId) },
    ],
  };
  controller.loadPlan(plan);
  // loading a plan while listening keeps the listening state
  assert.equal(controller.getState(), 'listening');
  controller.startActing();
  assert.equal(controller.getState(), 'acting');
  await controller.whenSettled();

  assert.deepEqual(calls, ['s1', 's2']);
  assert.equal(controller.getState(), 'listening');
  assert.deepEqual(
    events.filter((e) => e.type === 'step_completed').map((e) => e.stepId),
    ['s1', 's2'],
  );
  assert.equal(events.filter((e) => e.type === 'plan_completed').length, 1);
  assert.deepEqual(
    events
      .filter((e): e is Extract<CopilotEvent, { type: 'state_changed' }> => e.type === 'state_changed')
      .map((e) => `${e.from}->${e.to}`),
    ['idle->listening', 'listening->acting', 'acting->listening'],
  );
});

test('a plan run from idle returns to idle when it completes', async () => {
  const controller = makeController();
  controller.loadPlan({ id: 'p', steps: [{ id: 's1', label: 'one', run: () => {} }] });
  controller.startActing();
  await controller.whenSettled();
  assert.equal(controller.getState(), 'idle');
});

test('startActing with no plan is a plain state transition (legacy contract)', () => {
  const controller = makeController();
  controller.startActing();
  assert.equal(controller.getState(), 'acting');
  assert.equal(controller.onPhysicalPointerMove(true), false);
  assert.equal(controller.getState(), 'acting');
  assert.equal(controller.onPhysicalPointerMove(false), true);
  assert.equal(controller.getState(), 'human_override');
});

// ------------------------------------------------------------------ speculation + actions

test('speculate() pre-prepares the next action so startActing commits without re-preparing', async () => {
  const events: CopilotEvent[] = [];
  const controller = makeController({}, {}, events);
  const action = fakeAction('a1');
  controller.loadPlan({ id: 'p1', steps: [{ id: 's1', label: 'replace text', action }] });

  assert.equal(await controller.speculate(), true);
  assert.equal(await controller.speculate(), true);
  assert.deepEqual(action.log, ['prepare:a1']);
  assert.equal(events.filter((e) => e.type === 'speculation_prepared').length, 1);

  controller.startActing();
  await controller.whenSettled();
  assert.deepEqual(action.log, ['prepare:a1', 'commit:a1']);
  assert.equal(controller.getState(), 'idle');

  const report = await controller.rollbackAll();
  assert.deepEqual(report.succeededIds, ['a1']);
  assert.equal(report.totalAttempted, 1);
  assert.deepEqual(action.log, ['prepare:a1', 'commit:a1', 'rollback:a1']);
  // second rollback has nothing left to undo
  const second = await controller.rollbackAll();
  assert.equal(second.totalAttempted, 0);
});

test('speculate() rolls back a prepared action when the plan is replaced mid-prepare', async () => {
  const controller = makeController();
  let releasePrepare!: () => void;
  const log: string[] = [];
  const slowAction: IReversibleAction = {
    metadata: { actionId: 'slow', kind: 'dom_text_replace', description: 'slow', sessionId: 's' },
    prepare: () =>
      new Promise<void>((resolve) => {
        log.push('prepare:start');
        releasePrepare = () => {
          log.push('prepare:done');
          resolve();
        };
      }),
    commit: async () => ({}),
    rollback: async () => {
      log.push('rollback');
    },
  };
  controller.loadPlan({ id: 'p1', steps: [{ id: 's1', label: 'slow', action: slowAction }] });
  const speculating = controller.speculate();
  await waitFor(() => log.includes('prepare:start'));
  controller.stopListening();
  controller.loadPlan({ id: 'p2', steps: [] });
  releasePrepare();
  assert.equal(await speculating, false);
  assert.deepEqual(log, ['prepare:start', 'prepare:done', 'rollback']);
});

test('replacing a plan rolls back a staged (prepared, uncommitted) action', async () => {
  const controller = makeController();
  const a1 = fakeAction('a1');
  controller.startListening();
  controller.loadPlan({ id: 'p1', steps: [{ id: 's1', label: 'stage', action: a1 }] });
  assert.equal(await controller.speculate(), true);
  assert.deepEqual(a1.log, ['prepare:a1']);

  controller.loadPlan({ id: 'p2', steps: [] });
  await controller.whenSettled();
  assert.deepEqual(a1.log, ['prepare:a1', 'rollback:a1']);
  assert.equal(controller.getPlan()?.id, 'p2');
});

test('actions execute through the transaction port and ledger receives commit/rollback events', async () => {
  const tx = new FakeTransaction();
  const ledgerEntries: Array<{ kind: string; payload: Record<string, unknown> }> = [];
  const controller = makeController(
    {},
    {
      transaction: tx,
      ledger: {
        appendEvent: (entry) => {
          ledgerEntries.push({ kind: entry.kind, payload: entry.payload });
          return entry;
        },
      },
      sessionId: 'sess_42',
    },
  );
  const action = fakeAction('tx1');
  controller.loadPlan({ id: 'p1', steps: [{ id: 's1', label: 'tx step', action }] });
  controller.startActing();
  await controller.whenSettled();
  assert.deepEqual(tx.calls, ['execute:tx1:prepare']);
  assert.deepEqual(tx.actionIds, ['tx1']);
  assert.deepEqual(action.log, ['prepare:tx1', 'commit:tx1']);

  const report = await controller.rollbackAll();
  assert.deepEqual(report, { totalAttempted: 1, succeededIds: ['tx1'], failed: [] });
  assert.deepEqual(tx.calls, ['execute:tx1:prepare', 'rollbackAction:tx1']);
  assert.deepEqual(action.log, ['prepare:tx1', 'commit:tx1', 'rollback:tx1']);
  assert.equal(tx.size, 0);
  assert.ok(ledgerEntries.some((e) => e.payload.copilot === 'step_committed'));
  assert.ok(ledgerEntries.some((e) => e.payload.copilot === 'rollback'));
});

test('with a transaction port, speculate + confirm prepares and commits each action exactly once', async () => {
  const tx = new FakeTransaction();
  const controller = makeController({}, { transaction: tx });
  const a1 = fakeAction('a1');
  const irr = fakeAction('irr');
  controller.loadPlan({
    id: 'p1',
    steps: [
      { id: 's1', label: 'first', action: a1 },
      { id: 's2', label: 'send', irreversible: true, action: irr },
    ],
  });

  assert.equal(await controller.speculate(), true);
  assert.deepEqual(a1.log, ['prepare:a1']);
  controller.startActing();
  await waitFor(() => controller.getState() === 'paused_for_confirmation', 'confirmation pause');
  assert.deepEqual(a1.log, ['prepare:a1', 'commit:a1']);
  // requestConfirmation() staged the irreversible action; speculating again is a no-op
  assert.deepEqual(irr.log, ['prepare:irr']);
  assert.equal(await controller.speculate(), true);
  assert.deepEqual(irr.log, ['prepare:irr']);

  controller.confirm();
  await controller.whenSettled();
  assert.equal(controller.getState(), 'idle');
  assert.deepEqual(a1.log, ['prepare:a1', 'commit:a1']);
  assert.deepEqual(irr.log, ['prepare:irr', 'commit:irr']);
  assert.deepEqual(tx.actionIds, ['a1', 'irr']);
  assert.deepEqual(tx.calls, ['execute:a1:prepared', 'execute:irr:prepared']);

  const report = await controller.rollbackAll();
  assert.deepEqual(report, { totalAttempted: 2, succeededIds: ['irr', 'a1'], failed: [] });
  assert.deepEqual(a1.log, ['prepare:a1', 'commit:a1', 'rollback:a1']);
  assert.deepEqual(irr.log, ['prepare:irr', 'commit:irr', 'rollback:irr']);
  assert.deepEqual(tx.calls, [
    'execute:a1:prepared',
    'execute:irr:prepared',
    'rollbackAction:irr',
    'rollbackAction:a1',
  ]);
  assert.equal(tx.size, 0);
  // the coordinator has nothing left to undo a second time
  assert.equal((await tx.rollbackAll()).totalAttempted, 0);
});

test('with a transaction port, startActing without speculate prepares through the coordinator once', async () => {
  const tx = new FakeTransaction();
  const controller = makeController({}, { transaction: tx });
  const a1 = fakeAction('a1');
  controller.loadPlan({ id: 'p1', steps: [{ id: 's1', label: 'tx', action: a1 }] });
  controller.startActing();
  await controller.whenSettled();
  assert.deepEqual(a1.log, ['prepare:a1', 'commit:a1']);
  assert.deepEqual(tx.calls, ['execute:a1:prepare']);
  assert.deepEqual(tx.actionIds, ['a1']);
});

test('human override rolls back committed actions once through the transaction stack', async () => {
  const events: CopilotEvent[] = [];
  const tx = new FakeTransaction();
  const controller = makeController({}, { transaction: tx }, events);
  controller.startListening();
  controller.setCursor({ x: 0, y: 0 });
  const a1 = fakeAction('a1');
  const a2 = fakeAction('a2');
  controller.loadPlan({
    id: 'p1',
    steps: [
      { id: 's1', label: 'first', action: a1 },
      { id: 's2', label: 'second', action: a2 },
      { id: 's3', label: 'glide', target: { x: 400, y: 0 } },
    ],
  });
  controller.startActing();
  await waitFor(() => events.some((e) => e.type === 'step_started' && e.stepId === 's3'), 'cursor step start');
  assert.deepEqual(tx.actionIds, ['a1', 'a2']);
  assert.deepEqual(a1.log, ['prepare:a1', 'commit:a1']);
  assert.deepEqual(a2.log, ['prepare:a2', 'commit:a2']);

  assert.equal(controller.onPhysicalPointerMove(false), true);
  await controller.whenSettled();

  assert.equal(controller.getState(), 'human_override');
  assert.deepEqual(a1.log, ['prepare:a1', 'commit:a1', 'rollback:a1']);
  assert.deepEqual(a2.log, ['prepare:a2', 'commit:a2', 'rollback:a2']);
  assert.equal(tx.size, 0);
  assert.equal((await tx.rollbackAll()).totalAttempted, 0);
  assert.deepEqual(a1.log, ['prepare:a1', 'commit:a1', 'rollback:a1']);
  const rollback = events.find((e): e is Extract<CopilotEvent, { type: 'rollback' }> => e.type === 'rollback');
  assert.deepEqual(rollback?.report.succeededIds, ['a2', 'a1']);
});

test('panic stop rolls back committed actions once through the transaction stack', async () => {
  const events: CopilotEvent[] = [];
  const tx = new FakeTransaction();
  const controller = makeController({ doubleEscWindowMs: 300 }, { transaction: tx }, events);
  controller.setCursor({ x: 0, y: 0 });
  const a1 = fakeAction('a1');
  controller.loadPlan({
    id: 'p1',
    steps: [
      { id: 's1', label: 'commit', action: a1 },
      { id: 's2', label: 'glide', target: { x: 500, y: 0 } },
    ],
  });
  controller.startActing();
  await waitFor(() => events.some((e) => e.type === 'step_started' && e.stepId === 's2'), 'cursor step start');
  assert.deepEqual(tx.actionIds, ['a1']);

  assert.equal(controller.onEscKey(1_000, false), false);
  assert.equal(controller.onEscKey(1_100, false), true);
  await controller.whenSettled();

  assert.equal(controller.getState(), 'idle');
  assert.deepEqual(a1.log, ['prepare:a1', 'commit:a1', 'rollback:a1']);
  assert.equal(tx.size, 0);
  assert.equal((await tx.rollbackAll()).totalAttempted, 0);
  const rollback = events.find((e): e is Extract<CopilotEvent, { type: 'rollback' }> => e.type === 'rollback');
  assert.deepEqual(rollback?.report.succeededIds, ['a1']);
});

test('a rollbackAction miss is reported as failure and never triggers a direct action.rollback', async () => {
  const events: CopilotEvent[] = [];
  const tx = new FakeTransaction({ untracked: ['a2'] });
  const controller = makeController({}, { transaction: tx }, events);
  const a1 = fakeAction('a1');
  const a2 = fakeAction('a2');
  controller.loadPlan({
    id: 'p1',
    steps: [
      { id: 's1', label: 'first', action: a1 },
      { id: 's2', label: 'second', action: a2 },
    ],
  });
  controller.startActing();
  await controller.whenSettled();

  const report = await controller.rollbackAll();
  assert.equal(report.totalAttempted, 2);
  assert.deepEqual(report.succeededIds, ['a1']);
  assert.deepEqual(report.failed, [{ actionId: 'a2', error: 'NOT_TRACKED_BY_TRANSACTION' }]);
  assert.deepEqual(a2.log, ['prepare:a2', 'commit:a2']);
  assert.deepEqual(a1.log, ['prepare:a1', 'commit:a1', 'rollback:a1']);
  assert.equal(tx.size, 0);
  const rollback = events.find((e): e is Extract<CopilotEvent, { type: 'rollback' }> => e.type === 'rollback');
  assert.deepEqual(rollback?.report.failed, [{ actionId: 'a2', error: 'NOT_TRACKED_BY_TRANSACTION' }]);
});

test('a transaction rollback failure is reported without retrying or double-rolling back', async () => {
  const tx = new FakeTransaction();
  const controller = makeController({}, { transaction: tx });
  const a1 = fakeAction('a1', { failRollback: true });
  const a2 = fakeAction('a2');
  controller.loadPlan({
    id: 'p1',
    steps: [
      { id: 's1', label: 'a1', action: a1 },
      { id: 's2', label: 'a2', action: a2 },
    ],
  });
  controller.startActing();
  await controller.whenSettled();

  const report = await controller.rollbackAll();
  assert.equal(report.totalAttempted, 2);
  assert.deepEqual(report.succeededIds, ['a2']);
  assert.deepEqual(report.failed, [{ actionId: 'a1', error: 'rollback failed for a1' }]);
  assert.equal(tx.size, 0);
  assert.deepEqual(a1.log, ['prepare:a1', 'commit:a1']);
  assert.equal((await controller.rollbackAll()).totalAttempted, 0);
});

test('a failing step with a transaction port rolls back earlier commits through the coordinator', async () => {
  const events: CopilotEvent[] = [];
  const tx = new FakeTransaction();
  const controller = makeController({}, { transaction: tx }, events);
  controller.startListening();
  const a1 = fakeAction('a1');
  const a2 = fakeAction('a2');
  const bad = fakeAction('bad', { failCommit: true });
  controller.loadPlan({
    id: 'p1',
    steps: [
      { id: 's1', label: 'a1', action: a1 },
      { id: 's2', label: 'a2', action: a2 },
      { id: 's3', label: 'bad', action: bad },
      { id: 's4', label: 'never', run: () => assert.fail('step after failure must not run') },
    ],
  });
  controller.startActing();
  await controller.whenSettled();

  assert.equal(controller.getState(), 'listening');
  assert.deepEqual(a1.log, ['prepare:a1', 'commit:a1', 'rollback:a1']);
  assert.deepEqual(a2.log, ['prepare:a2', 'commit:a2', 'rollback:a2']);
  assert.deepEqual(bad.log, ['prepare:bad', 'rollback:bad']);
  assert.equal(tx.size, 0);
  assert.equal((await tx.rollbackAll()).totalAttempted, 0);
  const aborted = events.find((e): e is Extract<CopilotEvent, { type: 'plan_aborted' }> => e.type === 'plan_aborted');
  assert.equal(aborted?.reason, 'step_failed');
  assert.equal(aborted?.failedStepId, 's3');
  const rollback = events.find((e): e is Extract<CopilotEvent, { type: 'rollback' }> => e.type === 'rollback');
  assert.deepEqual(rollback?.report.succeededIds, ['a2', 'a1']);
});

// ------------------------------------------------------------------ irreversible confirmation

test('irreversible steps pause for confirmation; confirm() commits the pre-staged action', async () => {
  const events: CopilotEvent[] = [];
  const controller = makeController({ confirmationTimeoutMs: 0 }, {}, events);
  controller.startListening();
  const action = fakeAction('irr1');
  controller.loadPlan({
    id: 'p1',
    title: 'Send reply',
    steps: [{ id: 's1', label: 'Send email', irreversible: true, action }],
  });
  controller.startActing();
  await waitFor(() => controller.getState() === 'paused_for_confirmation', 'confirmation pause');

  const pending = controller.getPendingConfirmation();
  assert.equal(pending?.stepId, 's1');
  assert.equal(events.filter((e) => e.type === 'confirmation_required').length, 1);
  // the irreversible action was speculatively prepared while waiting, not committed
  assert.deepEqual(action.log, ['prepare:irr1']);
  // coaching overlay flags the step
  const overlay = controller.getCoachingOverlay();
  assert.equal(overlay?.visible, true);
  assert.deepEqual(overlay?.lines, ['Send email (asks first)']);

  // loadPlan is refused while the controller is busy
  assert.throws(() => controller.loadPlan({ id: 'other', steps: [] }), /COPILOT_BUSY/);

  controller.confirm();
  assert.equal(controller.getState(), 'acting');
  await controller.whenSettled();
  assert.equal(controller.getState(), 'listening');
  assert.deepEqual(action.log, ['prepare:irr1', 'commit:irr1']);
  assert.equal(controller.getPendingConfirmation(), null);
  assert.equal(events.filter((e) => e.type === 'plan_completed').length, 1);
});

test('reject() aborts the plan and rolls back already committed steps LIFO', async () => {
  const events: CopilotEvent[] = [];
  const controller = makeController({ confirmationTimeoutMs: 0 }, {}, events);
  controller.startListening();
  const a1 = fakeAction('a1');
  const a2 = fakeAction('a2');
  const irr = fakeAction('irr');
  controller.loadPlan({
    id: 'p1',
    steps: [
      { id: 's1', label: 'first', action: a1 },
      { id: 's2', label: 'second', action: a2 },
      { id: 's3', label: 'irreversible', irreversible: true, action: irr },
    ],
  });
  controller.startActing();
  await waitFor(() => controller.getState() === 'paused_for_confirmation', 'confirmation pause');
  assert.deepEqual(a1.log, ['prepare:a1', 'commit:a1']);
  assert.deepEqual(a2.log, ['prepare:a2', 'commit:a2']);
  assert.deepEqual(irr.log, ['prepare:irr']);

  controller.reject();
  await controller.whenSettled();

  assert.equal(controller.getState(), 'listening');
  // committed steps rolled back LIFO; the staged irreversible action was discarded
  assert.deepEqual(a2.log, ['prepare:a2', 'commit:a2', 'rollback:a2']);
  assert.deepEqual(a1.log, ['prepare:a1', 'commit:a1', 'rollback:a1']);
  assert.deepEqual(irr.log, ['prepare:irr', 'rollback:irr']);
  const rollback = events.find((e): e is Extract<CopilotEvent, { type: 'rollback' }> => e.type === 'rollback');
  assert.deepEqual(rollback?.report.succeededIds, ['a2', 'a1']);
  const aborted = events.find((e): e is Extract<CopilotEvent, { type: 'plan_aborted' }> => e.type === 'plan_aborted');
  assert.equal(aborted?.reason, 'rejected');
  assert.ok(events.some((e) => e.type === 'step_skipped' && e.reason === 'rejected'));
  // nothing left for a manual undo
  assert.equal((await controller.rollbackAll()).totalAttempted, 0);
});

test('a confirmation that outlives confirmationTimeoutMs is auto-rejected by tick()', async () => {
  let clock = 10_000;
  const events: CopilotEvent[] = [];
  const controller = makeController(
    { confirmationTimeoutMs: 5_000 },
    { now: () => clock },
    events,
  );
  const a1 = fakeAction('a1');
  const irr = fakeAction('irr');
  controller.loadPlan({
    id: 'p1',
    steps: [
      { id: 's1', label: 'reversible', action: a1 },
      { id: 's2', label: 'irreversible', irreversible: true, action: irr },
    ],
  });
  controller.startActing();
  await waitFor(() => controller.getState() === 'paused_for_confirmation', 'confirmation pause');

  controller.tick(14_999);
  assert.equal(controller.getState(), 'paused_for_confirmation');
  clock = 15_000;
  controller.tick(15_000);
  await controller.whenSettled();

  const aborted = events.find((e): e is Extract<CopilotEvent, { type: 'plan_aborted' }> => e.type === 'plan_aborted');
  assert.equal(aborted?.reason, 'confirmation_timeout');
  assert.equal(controller.getState(), 'idle');
  assert.deepEqual(a1.log, ['prepare:a1', 'commit:a1', 'rollback:a1']);
  assert.deepEqual(irr.log, ['prepare:irr', 'rollback:irr']);
});

test('pauseBeforeIrreversible:false executes irreversible steps without pausing', async () => {
  const controller = makeController({ pauseBeforeIrreversible: false });
  const irr = fakeAction('irr');
  controller.loadPlan({ id: 'p1', steps: [{ id: 's1', label: 'irreversible', irreversible: true, action: irr }] });
  controller.startActing();
  await controller.whenSettled();
  assert.deepEqual(irr.log, ['prepare:irr', 'commit:irr']);
  assert.equal(controller.getState(), 'idle');
});

// ------------------------------------------------------------------ human priority override

test('physical pointer move during acting preempts the plan and rolls back committed actions', async () => {
  const events: CopilotEvent[] = [];
  const controller = makeController({}, {}, events);
  controller.startListening();
  controller.setCursor({ x: 0, y: 0 });
  const a1 = fakeAction('a1');
  controller.loadPlan({
    id: 'p1',
    steps: [
      { id: 's1', label: 'commit first', action: a1 },
      { id: 's2', label: 'glide to button', target: { x: 400, y: 0 } },
    ],
  });
  controller.startActing();
  await waitFor(() => events.some((e) => e.type === 'step_started' && e.stepId === 's2'), 'cursor step start');
  assert.deepEqual(a1.log, ['prepare:a1', 'commit:a1']);

  // one injected frame moves toward the target but does not arrive
  const frame = controller.moveCursorTowards({ x: 400, y: 0 }, 16);
  assert.equal(frame?.arrived, false);
  assert.ok(events.some((e) => e.type === 'pointer_injected'));

  // injected input is ignored
  assert.equal(controller.onPhysicalPointerMove(true), false);
  assert.equal(controller.getState(), 'acting');

  // physical input takes over immediately
  assert.equal(controller.onPhysicalPointerMove(false), true);
  assert.equal(controller.getState(), 'human_override');
  await controller.whenSettled();

  assert.deepEqual(a1.log, ['prepare:a1', 'commit:a1', 'rollback:a1']);
  assert.ok(events.some((e) => e.type === 'human_override' && e.source === 'pointer'));
  assert.ok(events.some((e) => e.type === 'plan_aborted' && e.reason === 'human_override'));
  const rollback = events.find((e): e is Extract<CopilotEvent, { type: 'rollback' }> => e.type === 'rollback');
  assert.deepEqual(rollback?.report.succeededIds, ['a1']);

  // a further physical move while overridden does not take over again
  assert.equal(controller.onPhysicalPointerMove(false), false);

  controller.reset();
  assert.equal(controller.getState(), 'idle');
  assert.equal(controller.getPlan(), null);
});

test('physical keyboard input while awaiting confirmation overrides and discards the staged action', async () => {
  const events: CopilotEvent[] = [];
  const controller = makeController({ confirmationTimeoutMs: 0 }, {}, events);
  const a1 = fakeAction('a1');
  const irr = fakeAction('irr');
  controller.loadPlan({
    id: 'p1',
    steps: [
      { id: 's1', label: 'reversible', action: a1 },
      { id: 's2', label: 'irreversible', irreversible: true, action: irr },
    ],
  });
  controller.startActing();
  await waitFor(() => controller.getState() === 'paused_for_confirmation', 'confirmation pause');

  assert.equal(controller.onPhysicalKey(true), false);
  assert.equal(controller.onPhysicalKey(false), true);
  await controller.whenSettled();

  assert.equal(controller.getState(), 'human_override');
  assert.equal(controller.getPendingConfirmation(), null);
  assert.deepEqual(a1.log, ['prepare:a1', 'commit:a1', 'rollback:a1']);
  assert.deepEqual(irr.log, ['prepare:irr', 'rollback:irr']);
  assert.ok(events.some((e) => e.type === 'human_override' && e.source === 'key'));
  // settled confirmation must not resurrect the run
  controller.confirm();
  await controller.whenSettled();
  assert.equal(controller.getState(), 'human_override');
  assert.deepEqual(irr.log, ['prepare:irr', 'rollback:irr']);
});

test('physical pointer movement while listening is not a takeover', () => {
  const controller = makeController();
  controller.startListening();
  assert.equal(controller.onPhysicalPointerMove(false), false);
  assert.equal(controller.onPhysicalPointerMove(true), false);
  assert.equal(controller.onPhysicalKey(false), false);
  assert.equal(controller.getState(), 'listening');
});

// ------------------------------------------------------------------ double Esc panic stop

test('double Esc within the window is a panic stop from acting; injected or slow Esc does not fire', async () => {
  const events: CopilotEvent[] = [];
  const controller = makeController({ doubleEscWindowMs: 300 }, {}, events);
  controller.setCursor({ x: 0, y: 0 });
  const a1 = fakeAction('a1');
  controller.loadPlan({
    id: 'p1',
    steps: [
      { id: 's1', label: 'commit', action: a1 },
      { id: 's2', label: 'glide', target: { x: 500, y: 0 } },
    ],
  });
  controller.startActing();
  await waitFor(() => events.some((e) => e.type === 'step_started' && e.stepId === 's2'), 'cursor wait');

  assert.equal(controller.onEscKey(1_000, true), false);
  assert.equal(controller.onEscKey(1_000, false), false); // first real Esc only arms
  assert.equal(controller.getState(), 'acting');
  // an injected Esc in between does not complete the chord
  assert.equal(controller.onEscKey(1_050, true), false);
  assert.equal(controller.onEscKey(1_300, false), true); // exactly at the window boundary
  assert.equal(controller.getState(), 'idle');
  await controller.whenSettled();

  assert.deepEqual(a1.log, ['prepare:a1', 'commit:a1', 'rollback:a1']);
  assert.ok(events.some((e) => e.type === 'panic_stop'));
  assert.ok(events.some((e) => e.type === 'plan_aborted' && e.reason === 'panic_stop'));
  assert.ok(events.some((e) => e.type === 'step_skipped' && e.reason === 'panic_stop'));
});

test('slow Esc presses outside the window do not trigger a panic stop', () => {
  const controller = makeController({ doubleEscWindowMs: 300 });
  assert.equal(controller.onEscKey(1_000, false), false);
  assert.equal(controller.onEscKey(1_400, false), false);
  assert.equal(controller.onEscKey(1_800, false), false);
  assert.equal(controller.getState(), 'idle');
});

test('panic stop while waiting for confirmation settles the pause and rolls back', async () => {
  const events: CopilotEvent[] = [];
  const controller = makeController({ confirmationTimeoutMs: 0 }, {}, events);
  const a1 = fakeAction('a1');
  const irr = fakeAction('irr');
  controller.loadPlan({
    id: 'p1',
    steps: [
      { id: 's1', label: 'reversible', action: a1 },
      { id: 's2', label: 'irreversible', irreversible: true, action: irr },
    ],
  });
  controller.startActing();
  await waitFor(() => controller.getState() === 'paused_for_confirmation', 'pause');
  assert.equal(controller.onEscKey(10, false), false);
  assert.equal(controller.onEscKey(100, false), true);
  await controller.whenSettled();
  assert.equal(controller.getState(), 'idle');
  assert.deepEqual(a1.log, ['prepare:a1', 'commit:a1', 'rollback:a1']);
  assert.deepEqual(irr.log, ['prepare:irr', 'rollback:irr']);
});

// ------------------------------------------------------------------ pointer actuation in plans

test('a step with target waits for moveCursorTowards to arrive, scaled by cursorSpeedMultiplier', async () => {
  const events: CopilotEvent[] = [];
  const controller = makeController({ cursorSpeedMultiplier: 2, cursorBaseSpeedPxPerSec: 1000 }, {}, events);
  controller.setCursor({ x: 0, y: 0 });
  controller.loadPlan({
    id: 'p1',
    steps: [
      { id: 's1', label: 'move right', target: { x: 100, y: 0 } },
      { id: 's2', label: 'click after arrival', run: () => {} },
    ],
  });
  controller.startActing();

  // speed = 1000 * 2 = 2000 px/s -> 32 px per 16 ms frame
  const first = controller.moveCursorTowards({ x: 100, y: 0 }, 16);
  assert.ok(first && Math.abs(first.x - 32) < 1e-9);
  assert.equal(first?.arrived, false);
  await new Promise<void>((resolve) => setImmediate(resolve));
  // step s2 must not have started while the cursor is still travelling
  assert.equal(controller.getStepIndex(), 0);
  assert.equal(events.filter((e) => e.type === 'step_started').length, 1);

  let guard = 0;
  while (controller.getStepIndex() < 2 && guard < 20) {
    const step = controller.moveCursorTowards({ x: 100, y: 0 }, 16);
    assert.ok(step);
    if (step?.arrived) break;
    guard += 1;
  }
  await controller.whenSettled();
  assert.deepEqual(controller.getCursor(), { x: 100, y: 0 });
  assert.equal(controller.getState(), 'idle');
  assert.deepEqual(
    events.filter((e): e is Extract<CopilotEvent, { type: 'step_completed' }> => e.type === 'step_completed').map((e) => e.stepId),
    ['s1', 's2'],
  );
  const injected = events.filter((e): e is Extract<CopilotEvent, { type: 'pointer_injected' }> => e.type === 'pointer_injected');
  // 32 px, 64 px, 96 px, 100 px -> 4 injected frames
  assert.equal(injected.length, 4);
  assert.deepEqual(injected[injected.length - 1], { ...injected[injected.length - 1], x: 100, y: 0 });
});

test('a step target without a known cursor is reported once and does not block', async () => {
  const events: CopilotEvent[] = [];
  const controller = makeController({}, {}, events);
  controller.loadPlan({ id: 'p1', steps: [{ id: 's1', label: 'move', target: { x: 42, y: 24 } }] });
  assert.equal(controller.moveCursorTowards({ x: 1, y: 1 }, 16), null);
  controller.startActing();
  await controller.whenSettled();
  assert.deepEqual(controller.getCursor(), null);
  assert.ok(events.some((e) => e.type === 'pointer_injected' && e.x === 42 && e.y === 24));
  assert.equal(events.filter((e) => e.type === 'step_completed').length, 1);
});

test('moveCursorTowards ignores targets that do not match the waiting step target', async () => {
  const events: CopilotEvent[] = [];
  const controller = makeController({}, {}, events);
  controller.setCursor({ x: 0, y: 0 });
  controller.loadPlan({
    id: 'p1',
    steps: [
      { id: 's1', label: 'glide', target: { x: 100, y: 0 } },
      { id: 's2', label: 'after', run: () => {} },
    ],
  });
  controller.startActing();
  await waitFor(() => events.some((e) => e.type === 'step_started' && e.stepId === 's1'), 'target step start');

  // a wrong y and a wrong x are both no-ops: no motion, no injection, no step advance
  assert.equal(controller.moveCursorTowards({ x: 100, y: 1 }, 16), null);
  assert.equal(controller.moveCursorTowards({ x: 99, y: 0 }, 16), null);
  assert.deepEqual(controller.getCursor(), { x: 0, y: 0 });
  assert.equal(events.filter((e) => e.type === 'pointer_injected').length, 0);
  assert.equal(controller.getStepIndex(), 0);
  assert.equal(controller.getState(), 'acting');

  // the matching target (equal coordinates, not the same object) still advances
  let frame = controller.moveCursorTowards({ x: 100, y: 0 }, 16);
  assert.ok(frame && frame.x > 0 && frame.x < 100);
  let guard = 0;
  while (controller.getStepIndex() < 2 && guard < 20) {
    frame = controller.moveCursorTowards({ x: 100, y: 0 }, 16);
    assert.ok(frame);
    if (frame.arrived) break;
    guard += 1;
  }
  await controller.whenSettled();
  assert.deepEqual(controller.getCursor(), { x: 100, y: 0 });
  assert.equal(controller.getState(), 'idle');
  assert.deepEqual(
    events.filter((e): e is Extract<CopilotEvent, { type: 'step_completed' }> => e.type === 'step_completed').map((e) => e.stepId),
    ['s1', 's2'],
  );
});

test('moveCursorTowards is a no-op without a waiting cursor step or target', () => {
  const events: CopilotEvent[] = [];
  const controller = makeController({}, {}, events);
  controller.setCursor({ x: 5, y: 5 });
  assert.equal(controller.moveCursorTowards({ x: 50, y: 50 }, 16), null);
  assert.deepEqual(controller.getCursor(), { x: 5, y: 5 });
  assert.equal(controller.moveCursorTowards({ x: 5, y: 5 }, 0), null);
  assert.equal(events.filter((e) => e.type === 'pointer_injected').length, 0);

  const unknownCursor = makeController();
  assert.equal(unknownCursor.moveCursorTowards({ x: 1, y: 1 }, 16), null);
});

test('cursorTarget is cleared once the target step completes so stale targets cannot move the cursor', async () => {
  const events: CopilotEvent[] = [];
  const controller = makeController({}, {}, events);
  controller.setCursor({ x: 0, y: 0 });
  controller.loadPlan({
    id: 'p1',
    steps: [
      { id: 's1', label: 'glide', target: { x: 10, y: 0 } },
      { id: 's2', label: 'after', run: () => {} },
    ],
  });
  controller.startActing();
  const frame = controller.moveCursorTowards({ x: 10, y: 0 }, 16);
  assert.equal(frame?.arrived, true);
  await controller.whenSettled();
  assert.equal(controller.getState(), 'idle');
  assert.deepEqual(controller.getCursor(), { x: 10, y: 0 });

  assert.equal(controller.moveCursorTowards({ x: 10, y: 0 }, 16), null);
  assert.equal(controller.moveCursorTowards({ x: 50, y: 50 }, 16), null);
  assert.deepEqual(controller.getCursor(), { x: 10, y: 0 });
});

test('a takeover clears cursorTarget synchronously before the async rollback settles', async () => {
  const events: CopilotEvent[] = [];
  const controller = makeController({}, {}, events);
  controller.setCursor({ x: 0, y: 0 });
  controller.loadPlan({
    id: 'p1',
    steps: [
      { id: 's1', label: 'glide', target: { x: 100, y: 0 } },
      { id: 's2', label: 'after', run: () => {} },
    ],
  });
  controller.startActing();
  const first = controller.moveCursorTowards({ x: 100, y: 0 }, 16);
  assert.ok(first);

  assert.equal(controller.onPhysicalPointerMove(false), true);
  // the takeover handler already invalidated the target; no further injected motion is possible
  assert.equal(controller.moveCursorTowards({ x: 100, y: 0 }, 16), null);
  assert.deepEqual(controller.getCursor(), { x: first.x, y: first.y });
  await controller.whenSettled();
  assert.equal(controller.getState(), 'human_override');
  assert.equal(events.filter((e) => e.type === 'pointer_injected').length, 1);
});

test('a takeover during an in-flight transaction commit rolls the action back once through the coordinator', async () => {
  const tx = new FakeTransaction();
  const controller = makeController({}, { transaction: tx });
  const log: string[] = [];
  const gate: { release: (() => void) | null } = { release: null };
  const action: IReversibleAction = {
    metadata: { actionId: 'slow', kind: 'dom_text_replace', description: 'slow', sessionId: 's' },
    prepare: async () => {
      log.push('prepare:slow');
    },
    commit: () =>
      new Promise<Record<string, unknown>>((resolve) => {
        log.push('commit:slow');
        gate.release = () => resolve({ ok: true });
      }),
    rollback: async () => {
      log.push('rollback:slow');
    },
  };
  controller.loadPlan({ id: 'p1', steps: [{ id: 's1', label: 'slow', action }] });
  controller.startActing();
  await waitFor(() => gate.release !== null, 'commit start');

  assert.equal(controller.onPhysicalPointerMove(false), true);
  if (gate.release) gate.release();
  await controller.whenSettled();

  assert.equal(controller.getState(), 'human_override');
  assert.deepEqual(log, ['prepare:slow', 'commit:slow', 'rollback:slow']);
  assert.equal(tx.size, 0);
  assert.equal((await tx.rollbackAll()).totalAttempted, 0);
  assert.equal((await controller.rollbackAll()).totalAttempted, 0);
});

// ------------------------------------------------------------------ failure paths

test('a failing step aborts the plan, rolls back earlier steps LIFO and returns to the resume state', async () => {
  const events: CopilotEvent[] = [];
  const controller = makeController({}, {}, events);
  controller.startListening();
  const ok1 = fakeAction('ok1');
  const ok2 = fakeAction('ok2');
  const bad = fakeAction('bad', { failCommit: true });
  controller.loadPlan({
    id: 'p1',
    steps: [
      { id: 's1', label: 'ok1', action: ok1 },
      { id: 's2', label: 'ok2', action: ok2 },
      { id: 's3', label: 'bad', action: bad },
      { id: 's4', label: 'never', run: () => assert.fail('step after failure must not run') },
    ],
  });
  controller.startActing();
  await controller.whenSettled();

  assert.equal(controller.getState(), 'listening');
  const aborted = events.find((e): e is Extract<CopilotEvent, { type: 'plan_aborted' }> => e.type === 'plan_aborted');
  assert.equal(aborted?.reason, 'step_failed');
  assert.equal(aborted?.failedStepId, 's3');
  assert.deepEqual(ok2.log, ['prepare:ok2', 'commit:ok2', 'rollback:ok2']);
  assert.deepEqual(ok1.log, ['prepare:ok1', 'commit:ok1', 'rollback:ok1']);
  assert.deepEqual(bad.log, ['prepare:bad']);
});

test('a failing rollback is reported in the rollback report without stopping the rest', async () => {
  const events: CopilotEvent[] = [];
  const controller = makeController({}, {}, events);
  const a1 = fakeAction('a1', { failRollback: true });
  const a2 = fakeAction('a2');
  controller.loadPlan({
    id: 'p1',
    steps: [
      { id: 's1', label: 'a1', action: a1 },
      { id: 's2', label: 'a2', action: a2 },
    ],
  });
  controller.startActing();
  await controller.whenSettled();
  const report = await controller.rollbackAll();
  assert.equal(report.totalAttempted, 2);
  assert.deepEqual(report.succeededIds, ['a2']);
  assert.deepEqual(report.failed, [{ actionId: 'a1', error: 'rollback failed for a1' }]);
});

// ------------------------------------------------------------------ plan loading preconditions

test('loadPlan fails closed while committed actions are unrolled and leaves state intact', async () => {
  const events: CopilotEvent[] = [];
  const tx = new FakeTransaction();
  const controller = makeController({}, { transaction: tx }, events);
  const a1 = fakeAction('a1');
  const plan: CopilotPlan = { id: 'p1', steps: [{ id: 's1', label: 'commit', action: a1 }] };
  controller.loadPlan(plan);
  controller.startActing();
  await controller.whenSettled();
  assert.deepEqual(tx.actionIds, ['a1']);
  assert.equal(controller.getState(), 'idle');

  let thrown: unknown;
  try {
    controller.loadPlan({ id: 'p2', steps: [{ id: 't1', label: 'new', run: () => {} }] });
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown instanceof CopilotError);
  assert.equal(thrown.code, 'INFRAME_COPILOT_UNROLLED_TRANSACTIONS');
  assert.match(thrown.message, /INFRAME_COPILOT_UNROLLED_TRANSACTIONS/);
  // plan, step progress, committed actions and events are untouched
  assert.equal(controller.getPlan(), plan);
  assert.equal(controller.getStepIndex(), 1);
  assert.deepEqual(tx.actionIds, ['a1']);
  assert.equal(events.filter((e) => e.type === 'plan_loaded').length, 1);

  // after rolling back first, a new plan loads normally
  const report = await controller.rollbackAll();
  assert.deepEqual(report.succeededIds, ['a1']);
  controller.loadPlan({ id: 'p2', steps: [{ id: 't1', label: 'new', run: () => {} }] });
  assert.equal(controller.getPlan()?.id, 'p2');
  assert.equal(controller.getStepIndex(), 0);
});

test('stopListening keeps committed actions undoable and loadPlan still requires rollback first', async () => {
  const controller = makeController();
  controller.startListening();
  const a1 = fakeAction('a1');
  controller.loadPlan({ id: 'p1', steps: [{ id: 's1', label: 'commit', action: a1 }] });
  controller.startActing();
  await controller.whenSettled();
  assert.equal(controller.getState(), 'listening');

  controller.stopListening();
  assert.equal(controller.getState(), 'idle');
  assert.equal(controller.getPlan(), null);
  let thrown: unknown;
  try {
    controller.loadPlan({ id: 'p2', steps: [] });
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown instanceof CopilotError);
  assert.equal(thrown.code, 'INFRAME_COPILOT_UNROLLED_TRANSACTIONS');

  const report = await controller.rollbackAll();
  assert.deepEqual(report.succeededIds, ['a1']);
  assert.deepEqual(a1.log, ['prepare:a1', 'commit:a1', 'rollback:a1']);
  controller.loadPlan({ id: 'p2', steps: [] });
  assert.equal(controller.getPlan()?.id, 'p2');
});

// ------------------------------------------------------------------ coaching overlay

test('coaching overlay follows the plan lifecycle and expires via tick()', () => {
  let clock = 1_000;
  const events: CopilotEvent[] = [];
  const controller = makeController({ coachingTtlMs: 4_000 }, { now: () => clock }, events);
  assert.equal(controller.getCoachingOverlay(), null);

  controller.loadPlan({
    id: 'p1',
    title: 'Translate',
    steps: [
      { id: 's1', label: 'Select text' },
      { id: 's2', label: 'Replace', irreversible: true },
    ],
  });
  const overlay = controller.getCoachingOverlay();
  assert.deepEqual(overlay, {
    visible: true,
    title: 'Translate',
    lines: ['Select text', 'Replace (asks first)'],
    expiresAtMs: 5_000,
  });

  controller.tick(4_999);
  assert.equal(controller.getCoachingOverlay()?.visible, true);
  clock = 5_000;
  controller.tick(5_000);
  assert.equal(controller.getCoachingOverlay()?.visible, false);
  assert.equal(events.filter((e) => e.type === 'coaching').length, 2);
});

test('dismissCoaching hides the overlay; coachingTtlMs 0 never expires', () => {
  const controller = makeController({ coachingTtlMs: 0 });
  controller.loadPlan({ id: 'p1', steps: [{ id: 's1', label: 'x' }] });
  assert.equal(controller.getCoachingOverlay()?.expiresAtMs, null);
  controller.tick(999_999_999);
  assert.equal(controller.getCoachingOverlay()?.visible, true);
  controller.dismissCoaching();
  assert.equal(controller.getCoachingOverlay()?.visible, false);
  controller.dismissCoaching(); // idempotent
});

test('a throwing event listener does not break the state machine', async () => {
  const controller = new LiveCopilotController();
  controller.onEvent(() => {
    throw new Error('bad listener');
  });
  const seen: string[] = [];
  controller.onEvent((e) => seen.push(e.type));
  controller.loadPlan({ id: 'p1', steps: [{ id: 's1', label: 'x', run: () => {} }] });
  controller.startActing();
  await controller.whenSettled();
  assert.ok(seen.includes('plan_loaded'));
  assert.ok(seen.includes('plan_completed'));
  assert.equal(controller.getState(), 'idle');
});

test('stopListening clears a loaded plan but is ignored while acting', async () => {
  const controller = makeController();
  controller.startListening();
  controller.loadPlan({ id: 'p1', steps: [{ id: 's1', label: 'glide', target: { x: 10, y: 0 } }] });
  controller.setCursor({ x: 0, y: 0 });
  controller.startActing();
  controller.stopListening();
  assert.equal(controller.getState(), 'acting');
  controller.onPhysicalPointerMove(false);
  await controller.whenSettled();
  controller.reset();
  controller.startListening();
  controller.stopListening();
  assert.equal(controller.getState(), 'idle');
  assert.equal(controller.getPlan(), null);
});
