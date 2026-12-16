import type {
  IReversibleAction,
  RollbackReport,
  TransactionRecord
} from '@inframe/core-types';
import type { LedgerStore } from './index.js';

interface TrackedAction {
  readonly action: IReversibleAction;
  record: TransactionRecord;
}

/**
 * Coordinates prepare -> preview -> commit -> LIFO rollback across heterogeneous
 * Layer 1–4 surfaces (DOM, DirectWrite hooks, wallpapers, desktop icons) and logs
 * every transition into the Recall Ledger.
 */
export class TransactionCoordinator {
  private readonly stack: TrackedAction[] = [];

  constructor(private readonly ledger: LedgerStore) {}

  async execute(action: IReversibleAction, withPreview = false): Promise<TransactionRecord> {
    const id = action.metadata.actionId;
    const entry: TrackedAction = {
      action,
      record: {
        actionId: id,
        metadata: action.metadata,
        state: 'prepared',
        updatedAtMs: Date.now()
      }
    };

    try {
      await action.prepare();
      if (withPreview && action.preview) {
        await action.preview();
        entry.record = { ...entry.record, state: 'previewing', updatedAtMs: Date.now() };
      }

      const commitPayload = await action.commit();
      entry.record = { ...entry.record, state: 'committed', updatedAtMs: Date.now() };
      this.stack.push(entry);

      this.ledger.appendEvent({
        ts: entry.record.updatedAtMs,
        sessionId: action.metadata.sessionId,
        kind: 'action_exec',
        anchorFingerprint: action.metadata.anchorFingerprint,
        payload: {
          actionId: id,
          kind: action.metadata.kind,
          state: 'committed',
          ...commitPayload
        }
      });

      return entry.record;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      entry.record = {
        ...entry.record,
        state: 'failed',
        updatedAtMs: Date.now(),
        error: msg
      };
      // Best-effort cleanup of partially prepared action
      try {
        await action.rollback();
      } catch {
        // Ignore rollback failure on failed prepare
      }
      throw err;
    }
  }

  async rollbackLast(): Promise<boolean> {
    const last = this.stack.pop();
    if (!last) return false;
    await last.action.rollback();
    const now = Date.now();
    last.record = { ...last.record, state: 'rolled_back', updatedAtMs: now };
    this.ledger.appendEvent({
      ts: now,
      sessionId: last.action.metadata.sessionId,
      kind: 'action_exec',
      anchorFingerprint: last.action.metadata.anchorFingerprint,
      payload: {
        actionId: last.action.metadata.actionId,
        kind: last.action.metadata.kind,
        state: 'rolled_back'
      }
    });
    return true;
  }

  /**
   * Scenario F / Panic Stop teardown: rolls back all committed actions in strict LIFO order,
   * continuing even if one individual rollback fails so no residual hooks or assets remain stuck.
   */
  async rollbackAll(): Promise<RollbackReport> {
    const succeededIds: string[] = [];
    const failed: { actionId: string; error: string }[] = [];
    let totalAttempted = 0;

    while (this.stack.length > 0) {
      const item = this.stack.pop()!;
      totalAttempted += 1;
      const id = item.action.metadata.actionId;
      try {
        await item.action.rollback();
        const now = Date.now();
        item.record = { ...item.record, state: 'rolled_back', updatedAtMs: now };
        succeededIds.push(id);
        this.ledger.appendEvent({
          ts: now,
          sessionId: item.action.metadata.sessionId,
          kind: 'action_exec',
          anchorFingerprint: item.action.metadata.anchorFingerprint,
          payload: { actionId: id, kind: item.action.metadata.kind, state: 'rolled_back' }
        });
      } catch (err) {
        failed.push({
          actionId: id,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }

    return { totalAttempted, succeededIds, failed };
  }

  getActiveCount(): number {
    return this.stack.length;
  }
}
