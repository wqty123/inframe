import {
  HARD_PROTECTED_TARGETS,
  type ConfirmWriteHandler,
  type PermissionMode,
  type ReversibleAction,
} from './types.js';

export type ExecutorErrorCode =
  | 'PERMISSION_DENIED'
  | 'PROTECTED_TARGET_BLOCKED'
  | 'CONFIRMATION_REQUIRED'
  | 'CONFIRMATION_REJECTED'
  | 'PREEMPTED'
  | 'ROLLBACK_PARTIAL';

export class ExecutorError extends Error {
  constructor(
    readonly code: ExecutorErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ExecutorError';
  }
}

export interface ReversibleExecutorOptions {
  readonly permissionMode?: PermissionMode;
  readonly onConfirmWrite?: ConfirmWriteHandler;
}

/**
 * Single owner of the `prepare → preview → confirm → commit → rollback` lifecycle.
 * Guarantees:
 * - No double prepare or double rollback
 * - Previewed state is rolled back if confirmation is denied or commit fails
 * - Hard-protected targets (`password_field`, `secure_input`) are always blocked
 * - Physical user preemption immediately aborts and rolls back LIFO
 */
export class ReversibleExecutor {
  private readonly committed: ReversibleAction[] = [];
  private permissionMode: PermissionMode;
  private readonly onConfirmWrite: ConfirmWriteHandler | undefined;
  private preemptGeneration = 0;

  constructor(options: ReversibleExecutorOptions = {}) {
    this.permissionMode = options.permissionMode ?? 'confirm_writes';
    this.onConfirmWrite = options.onConfirmWrite;
  }

  getPermissionMode(): PermissionMode {
    return this.permissionMode;
  }

  setPermissionMode(mode: PermissionMode): void {
    this.permissionMode = mode;
  }

  get committedCount(): number {
    return this.committed.length;
  }

  async execute(action: ReversibleAction, withPreview = false): Promise<void> {
    if (action.op.targetKind && HARD_PROTECTED_TARGETS.has(action.op.targetKind)) {
      throw new ExecutorError(
        'PROTECTED_TARGET_BLOCKED',
        `Refusing to mutate hard-protected target kind "${action.op.targetKind}"`,
      );
    }

    if (this.permissionMode === 'read_only') {
      throw new ExecutorError('PERMISSION_DENIED', 'Write actions are blocked in read_only mode');
    }

    const gen = this.preemptGeneration;
    await action.prepare();
    // Issue #105/#112: prepare() has handed us a native PreparedAction token. From
    // this instant every exit path — preemption, rejection, preview/commit failure —
    // must release it through rollback(); leaking it strands prepared native state.
    let committed = false;
    try {
      if (this.preemptGeneration !== gen) {
        throw new ExecutorError('PREEMPTED', `Action "${action.op.id}" preempted during prepare`);
      }

      if (withPreview && action.preview) {
        await action.preview();
      }

      if (this.preemptGeneration !== gen) {
        throw new ExecutorError('PREEMPTED', `Action "${action.op.id}" preempted during preview`);
      }

      if (this.permissionMode === 'confirm_writes' || action.op.irreversible) {
        if (!this.onConfirmWrite) {
          throw new ExecutorError(
            'CONFIRMATION_REQUIRED',
            `Host confirmation callback is required for "${action.op.id}" under ${this.permissionMode} mode`,
          );
        }
        const approved = await this.onConfirmWrite({
          op: action.op,
          reason: action.op.irreversible ? 'irreversible_action' : 'confirm_writes',
        });
        if (!approved) {
          throw new ExecutorError('CONFIRMATION_REJECTED', `User rejected action "${action.op.id}"`);
        }
      }

      if (this.preemptGeneration !== gen) {
        throw new ExecutorError('PREEMPTED', `Action "${action.op.id}" preempted before commit`);
      }

      await action.commit();
      committed = true;
      // Only reversible actions enter the rollback stack (issue #78): pushing an
      // irreversible action meant its guaranteed-to-throw rollback() aborted the whole
      // LIFO unwind, silently abandoning every reversible action beneath it.
      if (action.op.irreversible !== true) {
        this.committed.push(action);
        // Bounded stack: long sessions must not grow memory without limit.
        while (this.committed.length > 64) {
          this.committed.shift();
        }
      }
    } catch (err) {
      if (!committed) {
        try {
          await action.rollback();
        } catch (rollbackErr) {
          // The original failure (rejection / preemption / partial commit) is the
          // actionable error. Keep it, but preserve the rollback failure for diagnosis.
          if (err instanceof Error && rollbackErr instanceof Error && err.cause === undefined) {
            (err as { cause?: unknown }).cause = rollbackErr;
          }
        }
      }
      throw err;
    }
  }

  /** Called on physical user pointer/Escape preemption: invalidates in-flight actions and rolls back LIFO. */
  async preemptAndRollbackAll(): Promise<number> {
    this.preemptGeneration += 1;
    return this.rollbackAll();
  }

  async rollbackLast(): Promise<boolean> {
    const action = this.committed.pop();
    if (!action) return false;
    await action.rollback();
    return true;
  }

  async rollbackAll(): Promise<number> {
    let count = 0;
    // Collect per-action failures instead of aborting the chain (issue #78): one wedged
    // rollback must never strand every reversible action beneath it.
    const failures: unknown[] = [];
    while (this.committed.length > 0) {
      const action = this.committed.pop()!;
      try {
        await action.rollback();
        count += 1;
      } catch (err) {
        failures.push(err);
      }
    }
    if (failures.length > 0) {
      throw new ExecutorError(
        'ROLLBACK_PARTIAL',
        `${failures.length} rollback step(s) failed after ${count} succeeded`,
      );
    }
    return count;
  }
}
