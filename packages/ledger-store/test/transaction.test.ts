import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { IReversibleAction } from '@inframe/core-types';
import { InMemoryLedgerStore, TransactionCoordinator } from '../src/index.js';

describe('TransactionCoordinator', () => {
  it('commits heterogeneous actions and rolls back in strict LIFO order even on partial failure', async () => {
    const ledger = new InMemoryLedgerStore();
    const coordinator = new TransactionCoordinator(ledger);
    const order: string[] = [];

    const makeAction = (id: string, kind: IReversibleAction['metadata']['kind'], failRollback = false): IReversibleAction => ({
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

    await coordinator.execute(makeAction('a1', 'wallpaper_replace'));
    await coordinator.execute(makeAction('a2', 'desktop_icon_move', true));
    await coordinator.execute(makeAction('a3', 'overlay_frame'));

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
});
