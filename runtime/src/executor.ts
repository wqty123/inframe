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

/** Lane used by callers that do not select one explicitly. */
export const DEFAULT_LANE_ID = 'default';

/**
 * Selects an independent preemption/rollback lane: a window hwnd, a #90 child-session
 * id, or any caller-defined key. Numeric hwnds are normalized to their string form.
 */
export type LaneId = string | number;

/** Options-object form of `execute(action, options)`. */
export interface ExecuteActionOptions {
  readonly withPreview?: boolean;
  readonly laneId?: LaneId;
}

/** Optional lane selector accepted as the third argument of `execute()`. */
export interface LaneSelection {
  readonly laneId?: LaneId;
}

interface CommittedAction {
  readonly action: ReversibleAction;
  readonly seq: number;
}

interface LaneState {
  preemptGeneration: number;
  readonly committed: CommittedAction[];
  /** FIFO of execute() calls waiting for this lane's single execution slot. */
  readonly queue: QueuedExecution[];
  /** True while one queued execute() call owns the lane's execution slot. */
  running: boolean;
}

interface QueuedExecution {
  readonly actionId: string;
  /** Lane preemption generation captured when this call was queued. */
  readonly generation: number;
  readonly run: () => Promise<void>;
  readonly resolve: () => void;
  readonly reject: (err: unknown) => void;
}

/** Per-lane rollback bound (previously the bound of the single global stack). */
const MAX_COMMITTED_PER_LANE = 64;

function normalizeLaneId(laneId: LaneId | undefined | null): string {
  if (typeof laneId === 'number') return Number.isFinite(laneId) ? String(laneId) : DEFAULT_LANE_ID;
  if (typeof laneId === 'string') {
    const trimmed = laneId.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return DEFAULT_LANE_ID;
}

function resolveExecuteSelection(
  withPreviewOrOptions: boolean | ExecuteActionOptions,
  lane: LaneId | LaneSelection | undefined,
): { withPreview: boolean; laneId: string } {
  if (typeof withPreviewOrOptions === 'object' && withPreviewOrOptions !== null) {
    return {
      withPreview: withPreviewOrOptions.withPreview === true,
      laneId: normalizeLaneId(withPreviewOrOptions.laneId),
    };
  }
  const selected = typeof lane === 'object' && lane !== null ? lane.laneId : lane;
  return { withPreview: withPreviewOrOptions === true, laneId: normalizeLaneId(selected) };
}

/**
 * Single owner of the `prepare → preview → confirm → commit → rollback` lifecycle.
 * Guarantees:
 * - No double prepare or double rollback
 * - Previewed state is rolled back if confirmation is denied or commit fails
 * - Hard-protected targets (`password_field`, `secure_input`) are always blocked
 * - Physical user preemption immediately aborts and rolls back LIFO, per lane
 * - Preempting one lane (a window or child session) never invalidates another lane
 * - Concurrent execute() calls on one lane are a strict async FIFO queue (one
 *   prepare→commit→rollback lifecycle at a time); other lanes run concurrently
 */
export class ReversibleExecutor {
  /** Per-lane committed stacks and preemption generations. */
  private readonly lanes = new Map<string, LaneState>();
  private permissionMode: PermissionMode;
  private readonly onConfirmWrite: ConfirmWriteHandler | undefined;
  private commitSeq = 0;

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

  /** Total committed actions across every lane. */
  get committedCount(): number {
    let count = 0;
    for (const lane of this.lanes.values()) count += lane.committed.length;
    return count;
  }

  /** Committed actions in one lane (the default lane when omitted). */
  committedCountFor(laneId: LaneId = DEFAULT_LANE_ID): number {
    return this.lanes.get(normalizeLaneId(laneId))?.committed.length ?? 0;
  }

  /** Number of lanes that currently hold state. */
  get laneCount(): number {
    return this.lanes.size;
  }

  /**
   * True only when this lane exists and owns no live rollback state: no queued or
   * running execute() (so no prepared-token lifecycle is in flight on the lane) and
   * an empty committed stack. A missing lane is not idle. The preemption generation
   * is not rollback state, so a lane that was only bumped and has no committed
   * actions counts as idle and may be pruned.
   */
  isLaneIdle(laneId: LaneId = DEFAULT_LANE_ID): boolean {
    const lane = this.lanes.get(normalizeLaneId(laneId));
    return lane !== undefined
      && lane.queue.length === 0
      && !lane.running
      && lane.committed.length === 0;
  }

  /**
   * Reap one idle lane's entry from the lane table. Never rolls anything back,
   * never bumps a generation and never touches another lane. Returns true when the
   * idle lane was removed, false when it is missing or still active.
   */
  pruneLaneIfIdle(laneId: LaneId = DEFAULT_LANE_ID): boolean {
    const key = normalizeLaneId(laneId);
    if (!this.isLaneIdle(key)) return false;
    return this.lanes.delete(key);
  }

  /**
   * Unconditionally remove one lane from the executor, regardless of whether it is
   * idle, while preserving rollback and generation safety:
   * - bump the lane generation first so an in-flight prepare/preview/confirm/commit
   *   fails closed with PREEMPTED and unwinds its own prepared token;
   * - reject every still-queued execution on this lane with PREEMPTED;
   * - detach the committed stack and delete the lane entry before awaiting any
   *   rollback so a new execute() starts on a fresh lane and cannot be swallowed by
   *   this eviction (other lanes are never touched);
   * - roll the detached committed actions back LIFO and await them.
   * Returns true when the lane existed. A rollback failure rejects with
   * ROLLBACK_PARTIAL after the lane has already been removed.
   */
  async evictLane(laneId: LaneId = DEFAULT_LANE_ID): Promise<boolean> {
    const key = normalizeLaneId(laneId);
    const lane = this.lanes.get(key);
    if (!lane) return false;
    lane.preemptGeneration += 1;
    this.cancelQueuedLaneExecutions(lane);
    const committed = lane.committed.splice(0).reverse();
    this.lanes.delete(key);
    await this.rollbackEntries(committed);
    return true;
  }

  async execute(
    action: ReversibleAction,
    withPreviewOrOptions: boolean | ExecuteActionOptions = false,
    lane?: LaneId | LaneSelection,
  ): Promise<void> {
    const { withPreview, laneId } = resolveExecuteSelection(withPreviewOrOptions, lane);

    if (action.op.targetKind && HARD_PROTECTED_TARGETS.has(action.op.targetKind)) {
      throw new ExecutorError(
        'PROTECTED_TARGET_BLOCKED',
        `Refusing to mutate hard-protected target kind "${action.op.targetKind}"`,
      );
    }

    if (this.permissionMode === 'read_only') {
      throw new ExecutorError('PERMISSION_DENIED', 'Write actions are blocked in read_only mode');
    }

    const laneState = this.getOrCreateLane(laneId);
    // Queue per lane: the preemption generation is captured at enqueue time so a
    // preemption between enqueue and dequeue aborts the waiting call unredeemed.
    return this.enqueueLaneExecution(laneState, action, withPreview, laneState.preemptGeneration);
  }

  private enqueueLaneExecution(
    laneState: LaneState,
    action: ReversibleAction,
    withPreview: boolean,
    generation: number,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      laneState.queue.push({
        actionId: action.op.id,
        generation,
        run: () => this.runLaneExecution(laneState, action, withPreview, generation),
        resolve,
        reject,
      });
      this.pumpLane(laneState);
    });
  }

  /** Start the next queued call when this lane has no execution slot in use. */
  private pumpLane(laneState: LaneState): void {
    if (laneState.running) return;
    for (;;) {
      const next = laneState.queue.shift();
      if (!next) return;
      if (next.generation !== laneState.preemptGeneration) {
        next.reject(new ExecutorError('PREEMPTED', `Action "${next.actionId}" preempted while queued`));
        continue;
      }
      laneState.running = true;
      void (async () => {
        try {
          await next.run();
          next.resolve();
        } catch (err) {
          next.reject(err);
        } finally {
          laneState.running = false;
          this.pumpLane(laneState);
        }
      })();
      return;
    }
  }

  /** Reject every execute() call still waiting for this lane's execution slot. */
  private cancelQueuedLaneExecutions(laneState: LaneState): number {
    if (laneState.queue.length === 0) return 0;
    const queued = laneState.queue.splice(0);
    for (const task of queued) {
      task.reject(
        new ExecutorError('PREEMPTED', `Action "${task.actionId}" preempted while queued on its lane`),
      );
    }
    return queued.length;
  }

  /** One dequeued lane execution: the original prepare → preview → confirm → commit → rollback lifecycle. */
  private async runLaneExecution(
    laneState: LaneState,
    action: ReversibleAction,
    withPreview: boolean,
    gen: number,
  ): Promise<void> {
    await action.prepare();
    // Issue #105/#112: prepare() has handed us a native PreparedAction token. From
    // this instant every exit path — preemption, rejection, preview/commit failure —
    // must release it through rollback(); leaking it strands prepared native state.
    let committed = false;
    try {
      if (laneState.preemptGeneration !== gen) {
        throw new ExecutorError('PREEMPTED', `Action "${action.op.id}" preempted during prepare`);
      }

      if (withPreview && action.preview) {
        await action.preview();
      }

      if (laneState.preemptGeneration !== gen) {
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

      if (laneState.preemptGeneration !== gen) {
        throw new ExecutorError('PREEMPTED', `Action "${action.op.id}" preempted before commit`);
      }

      // Hot-switch race guard: the read_only check in execute() ran before
      // prepare/preview/confirm awaits. Re-check right before commit so flipping
      // the permission mode to read_only during those awaits still blocks the
      // write and rolls the prepared token back through the normal catch path.
      if (this.permissionMode === 'read_only') {
        throw new ExecutorError('PERMISSION_DENIED', 'Write actions are blocked in read_only mode');
      }

      await action.commit();
      committed = true;
      if (laneState.preemptGeneration !== gen) {
        // A per-lane preemption or global Esc landed while commit() was in flight.
        // That preemption's rollback pass could not see this action yet, so unwind
        // it here exactly once before surfacing PREEMPTED. Irreversible actions are
        // never pushed to a rollback stack (issue #78), so never call their
        // guaranteed-to-throw rollback().
        const preempted = new ExecutorError('PREEMPTED', `Action "${action.op.id}" preempted during commit`);
        if (action.op.irreversible !== true) {
          try {
            await action.rollback();
          } catch (rollbackErr) {
            if (rollbackErr instanceof Error && preempted.cause === undefined) {
              (preempted as { cause?: unknown }).cause = rollbackErr;
            }
          }
        }
        throw preempted;
      }
      // Only reversible actions enter the rollback stack (issue #78): pushing an
      // irreversible action meant its guaranteed-to-throw rollback() aborted the whole
      // LIFO unwind, silently abandoning every reversible action beneath it.
      if (action.op.irreversible !== true) {
        laneState.committed.push({ action, seq: ++this.commitSeq });
        // Bounded stack: long sessions must not grow memory without limit.
        while (laneState.committed.length > MAX_COMMITTED_PER_LANE) {
          laneState.committed.shift();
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

  /** Explicit cross-window/shared-lane entry point: `executeInLane('flow-1', action)`. */
  async executeInLane(laneId: LaneId, action: ReversibleAction, withPreview = false): Promise<void> {
    await this.execute(action, withPreview, laneId);
  }

  /**
   * Physical input in one window / child session: bump only this lane's
   * generation (invalidating its in-flight actions) and roll back only its
   * committed stack LIFO. Every other lane is left untouched.
   */
  async preemptLane(laneId: LaneId = DEFAULT_LANE_ID): Promise<number> {
    const lane = this.lanes.get(normalizeLaneId(laneId));
    // Unknown lane: nothing to preempt — do not allocate an empty lane entry.
    if (!lane) return 0;
    lane.preemptGeneration += 1;
    this.cancelQueuedLaneExecutions(lane);
    return this.rollbackEntries(lane.committed.splice(0).reverse());
  }

  /** Called on global physical user preemption / Escape: invalidates all in-flight actions and rolls back every lane LIFO. */
  async preemptAndRollbackAll(): Promise<number> {
    for (const lane of this.lanes.values()) {
      lane.preemptGeneration += 1;
      this.cancelQueuedLaneExecutions(lane);
    }
    return this.rollbackEntries(this.takeAllCommitted());
  }

  /** Rolls back the last committed action of a lane (the default lane when omitted). */
  async rollbackLast(laneId: LaneId = DEFAULT_LANE_ID): Promise<boolean> {
    const lane = this.lanes.get(normalizeLaneId(laneId));
    const entry = lane?.committed.pop();
    if (!entry) return false;
    await entry.action.rollback();
    return true;
  }

  /**
   * With a laneId: roll back that lane only. Without one: global unwind (Esc),
   * interleaving lanes in reverse global commit order so actions still unwind
   * LIFO as one timeline.
   */
  async rollbackAll(laneId?: LaneId): Promise<number> {
    if (laneId === undefined) return this.rollbackEntries(this.takeAllCommitted());
    const lane = this.lanes.get(normalizeLaneId(laneId));
    if (!lane) return 0;
    return this.rollbackEntries(lane.committed.splice(0).reverse());
  }

  /** Roll back one lane's committed stack without bumping its generation. */
  async rollbackLane(laneId: LaneId = DEFAULT_LANE_ID): Promise<number> {
    return this.rollbackAll(laneId);
  }

  private getOrCreateLane(laneId: string): LaneState {
    let lane = this.lanes.get(laneId);
    if (!lane) {
      lane = { preemptGeneration: 0, committed: [], queue: [], running: false };
      this.lanes.set(laneId, lane);
    }
    return lane;
  }

  /**
   * Snapshot every lane's stack synchronously, newest commit first. Detaching the
   * entries before any await keeps actions that commit after the preemption (in a
   * bumped generation) from being swallowed by the in-progress unwind.
   */
  private takeAllCommitted(): CommittedAction[] {
    const entries: CommittedAction[] = [];
    for (const lane of this.lanes.values()) {
      entries.push(...lane.committed.splice(0));
    }
    entries.sort((a, b) => b.seq - a.seq);
    return entries;
  }

  private async rollbackEntries(entries: readonly CommittedAction[]): Promise<number> {
    let count = 0;
    // Collect per-action failures instead of aborting the chain (issue #78): one wedged
    // rollback must never strand every reversible action beneath it.
    const failures: unknown[] = [];
    for (const entry of entries) {
      try {
        await entry.action.rollback();
        count += 1;
      } catch (err) {
        failures.push(err);
      }
    }
    if (failures.length > 0) {
      const partial = new ExecutorError(
        'ROLLBACK_PARTIAL',
        `${failures.length} rollback step(s) failed after ${count} succeeded`,
      );
      // Preserve the first rollback failure for diagnosis (the message alone loses
      // the original error object and stack).
      (partial as { cause?: unknown }).cause = failures[0];
      throw partial;
    }
    return count;
  }
}
