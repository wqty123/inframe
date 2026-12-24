import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { IReversibleAction } from '@inframe/core-types';
import {
  InMemoryLedgerStore,
  TransactionCoordinator,
  type LedgerEntry,
  type LedgerStore,
} from '../src/index.js';

type ActionCalls = {
  prepare: number;
  preview: number;
  commit: number;
  rollback: number;
};

type ActionOptions = {
  readonly failCommit?: boolean;
  readonly failRollback?: boolean;
  readonly onRollback?: () => void;
};

function makeAction(
  id: string,
  kind: IReversibleAction['metadata']['kind'],
  options: ActionOptions = {},
): { action: IReversibleAction; calls: ActionCalls } {
  const calls: ActionCalls = { prepare: 0, preview: 0, commit: 0, rollback: 0 };
  const action: IReversibleAction = {
    metadata: {
      actionId: id,
      kind,
      description: id,
      sessionId: 's1',
      anchorFingerprint: `fp_${id}`,
    },
    async prepare() {
      calls.prepare += 1;
    },
    async preview() {
      calls.preview += 1;
    },
    async commit() {
      calls.commit += 1;
      if (options.failCommit) throw new Error(`commit failed: ${id}`);
      return { ok: true };
    },
    async rollback() {
      calls.rollback += 1;
      options.onRollback?.();
      if (options.failRollback) throw new Error(`rollback failed: ${id}`);
    },
  };
  return { action, calls };
}

class RecordingLedger implements LedgerStore {
  readonly events: LedgerEntry[] = [];
  private seq = 0;

  appendEvent(entry: Omit<LedgerEntry, 'id'>): LedgerEntry {
    const full: LedgerEntry = { ...entry, id: (this.seq += 1) };
    this.events.push(full);
    return full;
  }

  upsertSpatialRecall(): void {}

  lookupSpatialRecall(): null {
    return null;
  }

  getCachedTransform(): null {
    return null;
  }

  putCachedTransform(): void {}

  clearAll(): void {
    this.events.length = 0;
  }
}

describe('TransactionCoordinator', () => {
  it('commits heterogeneous actions and rolls back in strict LIFO order even on partial failure', async () => {
    const ledger = new InMemoryLedgerStore();
    const coordinator = new TransactionCoordinator(ledger);
    const order: string[] = [];

    const makeLocalAction = (id: string, kind: IReversibleAction['metadata']['kind'], failRollback = false): IReversibleAction => ({
      metadata: { actionId: id, kind, description: id, sessionId: 's1' },
      async prepare() {},
      async commit() {
        order.push(`commit:${id}`);
        return { ok: true };
      },
      async rollback() {
        order.push(`rollback:${id}`);
        if (failRollback) throw new Error('simulated rollback error');
      }
    });

    await coordinator.execute(makeLocalAction('a1', 'wallpaper_replace'));
    await coordinator.execute(makeLocalAction('a2', 'desktop_icon_move', true));
    await coordinator.execute(makeLocalAction('a3', 'overlay_frame'));

    assert.equal(coordinator.getActiveCount(), 3);
    const report = await coordinator.rollbackAll();

    assert.equal(report.totalAttempted, 3);
    assert.deepEqual(report.succeededIds, ['a3', 'a1']);
    assert.equal(report.failed.length, 1);
    assert.equal(report.failed[0].actionId, 'a2');
    assert.deepEqual(order, [
      'commit:a1',
      'commit:a2',
      'commit:a3',
      'rollback:a3',
      'rollback:a2',
      'rollback:a1'
    ]);
    assert.equal(coordinator.getActiveCount(), 0);
  });

  it('execute skips prepare when options.prepared is true and still previews, commits and logs', async () => {
    const ledger = new RecordingLedger();
    const coordinator = new TransactionCoordinator(ledger);

    const a1 = makeAction('a1', 'wallpaper_replace');
    const record1 = await coordinator.execute(a1.action, false, { prepared: true });
    assert.equal(a1.calls.prepare, 0);
    assert.equal(a1.calls.preview, 0);
    assert.equal(a1.calls.commit, 1);
    assert.equal(record1.state, 'committed');
    assert.equal(record1.actionId, 'a1');
    assert.equal(coordinator.getActiveCount(), 1);

    // Preview still runs for an already-prepared action.
    const a2 = makeAction('a2', 'overlay_frame');
    const record2 = await coordinator.execute(a2.action, true, { prepared: true });
    assert.equal(a2.calls.prepare, 0);
    assert.equal(a2.calls.preview, 1);
    assert.equal(a2.calls.commit, 1);
    assert.equal(record2.state, 'committed');

    // Default and explicit prepared:false prepare exactly once.
    const a3 = makeAction('a3', 'dom_text_replace');
    const record3 = await coordinator.execute(a3.action, true);
    assert.equal(a3.calls.prepare, 1);
    assert.equal(a3.calls.preview, 1);
    assert.equal(a3.calls.commit, 1);
    assert.equal(record3.state, 'committed');

    const a4 = makeAction('a4', 'desktop_icon_move');
    await coordinator.execute(a4.action, false, { prepared: false });
    assert.equal(a4.calls.prepare, 1);
    assert.equal(a4.calls.commit, 1);

    assert.equal(coordinator.getActiveCount(), 4);
    assert.deepEqual(
      ledger.events.map((e) => [e.kind, e.payload.actionId, e.payload.state]),
      [
        ['action_exec', 'a1', 'committed'],
        ['action_exec', 'a2', 'committed'],
        ['action_exec', 'a3', 'committed'],
        ['action_exec', 'a4', 'committed'],
      ],
    );
  });

  it('execute(prepared: true) keeps best-effort rollback and error reporting when commit fails', async () => {
    const ledger = new RecordingLedger();
    const coordinator = new TransactionCoordinator(ledger);
    const failing = makeAction('bad', 'policy_apply', { failCommit: true });

    await assert.rejects(
      () => coordinator.execute(failing.action, false, { prepared: true }),
      /commit failed: bad/,
    );
    assert.equal(failing.calls.prepare, 0);
    assert.equal(failing.calls.rollback, 1);
    assert.equal(coordinator.getActiveCount(), 0);
    assert.equal(ledger.events.length, 0);
  });

  it('rollbackAction rolls back only the targeted action and the rest keep LIFO order', async () => {
    const ledger = new RecordingLedger();
    const coordinator = new TransactionCoordinator(ledger);
    const log: string[] = [];

    const a1 = makeAction('a1', 'wallpaper_replace', { onRollback: () => log.push('rollback:a1') });
    const a2 = makeAction('a2', 'overlay_frame', { onRollback: () => log.push('rollback:a2') });
    const a3 = makeAction('a3', 'dom_text_replace', { onRollback: () => log.push('rollback:a3') });
    await coordinator.execute(a1.action);
    await coordinator.execute(a2.action);
    await coordinator.execute(a3.action);

    assert.equal(await coordinator.rollbackAction('a2'), true);
    assert.deepEqual(log, ['rollback:a2']);
    assert.equal(a2.calls.rollback, 1);
    assert.equal(coordinator.getActiveCount(), 2);

    const rolledEvent = ledger.events.at(-1);
    assert.ok(rolledEvent);
    assert.equal(rolledEvent.kind, 'action_exec');
    assert.equal(rolledEvent.sessionId, 's1');
    assert.equal(rolledEvent.anchorFingerprint, 'fp_a2');
    assert.deepEqual(rolledEvent.payload, { actionId: 'a2', kind: 'overlay_frame', state: 'rolled_back' });

    // Unknown or already-removed ids return false without side effects.
    const eventsBefore = ledger.events.length;
    assert.equal(await coordinator.rollbackAction('missing'), false);
    assert.equal(await coordinator.rollbackAction('a2'), false);
    assert.equal(ledger.events.length, eventsBefore);
    assert.equal(coordinator.getActiveCount(), 2);
    assert.deepEqual(log, ['rollback:a2']);

    // rollbackAll must not roll a2 back a second time.
    const report = await coordinator.rollbackAll();
    assert.equal(report.totalAttempted, 2);
    assert.deepEqual(report.succeededIds, ['a3', 'a1']);
    assert.deepEqual(report.failed, []);
    assert.deepEqual(log, ['rollback:a2', 'rollback:a3', 'rollback:a1']);
    assert.equal(a2.calls.rollback, 1);
    assert.equal(coordinator.getActiveCount(), 0);
  });

  it('rollbackAction picks the topmost entry when actionIds collide', async () => {
    const ledger = new RecordingLedger();
    const coordinator = new TransactionCoordinator(ledger);
    const log: string[] = [];

    const first = makeAction('dup', 'overlay_frame', { onRollback: () => log.push('rollback:first') });
    const second = makeAction('dup', 'overlay_frame', { onRollback: () => log.push('rollback:second') });
    const other = makeAction('other', 'policy_apply', { onRollback: () => log.push('rollback:other') });
    await coordinator.execute(first.action);
    await coordinator.execute(second.action);
    await coordinator.execute(other.action);

    assert.equal(await coordinator.rollbackAction('dup'), true);
    assert.deepEqual(log, ['rollback:second']);
    assert.equal(coordinator.getActiveCount(), 2);

    assert.equal(await coordinator.rollbackAction('dup'), true);
    assert.deepEqual(log, ['rollback:second', 'rollback:first']);
    assert.equal(coordinator.getActiveCount(), 1);

    const report = await coordinator.rollbackAll();
    assert.equal(report.totalAttempted, 1);
    assert.deepEqual(report.succeededIds, ['other']);
    assert.deepEqual(log, ['rollback:second', 'rollback:first', 'rollback:other']);
    assert.equal(coordinator.getActiveCount(), 0);
  });

  it('rollbackAction rethrows rollback failures after removing the entry so it is never retried', async () => {
    const ledger = new RecordingLedger();
    const coordinator = new TransactionCoordinator(ledger);
    const log: string[] = [];

    const ok = makeAction('ok', 'wallpaper_replace', { onRollback: () => log.push('rollback:ok') });
    const bad = makeAction('bad', 'overlay_frame', {
      failRollback: true,
      onRollback: () => log.push('rollback:bad'),
    });
    await coordinator.execute(ok.action, false, { prepared: true });
    await coordinator.execute(bad.action, false, { prepared: true });

    const eventsBefore = ledger.events.length;
    await assert.rejects(() => coordinator.rollbackAction('bad'), /rollback failed: bad/);
    assert.equal(bad.calls.rollback, 1);
    assert.equal(coordinator.getActiveCount(), 1);
    // A failed rollback must not log a rolled_back event.
    assert.equal(ledger.events.length, eventsBefore);

    // The failed entry is gone: rollbackAll and a second rollbackAction skip it.
    assert.equal(await coordinator.rollbackAction('bad'), false);
    const report = await coordinator.rollbackAll();
    assert.equal(report.totalAttempted, 1);
    assert.deepEqual(report.succeededIds, ['ok']);
    assert.deepEqual(report.failed, []);
    assert.equal(bad.calls.rollback, 1);
    assert.deepEqual(log, ['rollback:bad', 'rollback:ok']);
    assert.equal(coordinator.getActiveCount(), 0);
  });
});
