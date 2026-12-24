/**
 * Skydive-grade live co-pilot controller (`@inframe/live-copilot`).
 *
 * A deterministic state machine for speculative, human-priority actuation:
 * - plans are lists of steps; steps may carry an `IReversibleAction`, a `run`
 *   hook and/or a screen-space pointer target
 * - while the user is still speaking, `speculate()` pre-prepares the next
 *   reversible action so committing after confirmation is instant
 * - irreversible steps pause for explicit confirmation (`confirm()` / `reject()`)
 * - any non-injected physical pointer/keyboard input during acting (or while
 *   waiting for confirmation) preempts the copilot: the run is aborted and
 *   every committed reversible action is rolled back LIFO
 * - a double Esc (non-injected, within `doubleEscWindowMs`) is a panic stop
 * - pointer motion is driven by the host frame loop through
 *   `moveCursorTowards(target, dtMs)`, scaled by `cursorSpeedMultiplier`
 * - a coaching overlay describes the current plan and expires on its own
 *
 * The controller owns no timers: time enters through arguments (`nowMs`,
 * `dtMs`) so hosts and tests stay deterministic.
 */
import type { IReversibleAction, RollbackReport, TransactionRecord } from '@inframe/core-types';

export type CopilotState = 'idle' | 'listening' | 'acting' | 'paused_for_confirmation' | 'human_override';

export type CopilotPoint = { readonly x: number; readonly y: number };

export type CopilotStep = {
  readonly id: string;
  readonly label: string;
  /** Requires explicit `confirm()` when `pauseBeforeIrreversible` is on. */
  readonly irreversible?: boolean;
  /** Reversible action executed through the transaction port (or directly). */
  readonly action?: IReversibleAction;
  /** Injected actuation hook (synthetic input, clipboard, agent call, …). */
  readonly run?: (ctx: { readonly planId: string; readonly stepId: string; readonly ts: number }) => void | Promise<void>;
  /** Screen-space pointer goal animated via `moveCursorTowards`. */
  readonly target?: CopilotPoint;
};

export type CopilotPlan = {
  readonly id: string;
  readonly title?: string;
  readonly steps: readonly CopilotStep[];
};

export type CoachingOverlay = {
  readonly visible: boolean;
  readonly title: string;
  readonly lines: readonly string[];
  readonly expiresAtMs: number | null;
};

export type CopilotAbortReason = 'rejected' | 'confirmation_timeout' | 'human_override' | 'panic_stop' | 'step_failed';

export type CopilotErrorCode = 'COPILOT_BUSY' | 'INFRAME_COPILOT_UNROLLED_TRANSACTIONS';

/** Typed controller error; `message` is prefixed with `code` for grep-able logs. */
export class CopilotError extends Error {
  readonly code: CopilotErrorCode;

  constructor(code: CopilotErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'CopilotError';
    this.code = code;
  }
}

export type CopilotEvent =
  | { readonly type: 'state_changed'; readonly from: CopilotState; readonly to: CopilotState; readonly ts: number }
  | { readonly type: 'plan_loaded'; readonly planId: string; readonly steps: number }
  | { readonly type: 'speculation_prepared'; readonly planId: string; readonly stepId: string }
  | { readonly type: 'step_started'; readonly planId: string; readonly stepId: string; readonly ts: number }
  | { readonly type: 'step_completed'; readonly planId: string; readonly stepId: string; readonly ts: number }
  | { readonly type: 'step_skipped'; readonly planId: string; readonly stepId: string; readonly reason: CopilotAbortReason }
  | {
      readonly type: 'confirmation_required';
      readonly planId: string;
      readonly stepId: string;
      readonly description: string;
      readonly ts: number;
    }
  | { readonly type: 'pointer_injected'; readonly x: number; readonly y: number; readonly ts: number }
  | { readonly type: 'human_override'; readonly source: 'pointer' | 'key'; readonly planId: string | null; readonly ts: number }
  | { readonly type: 'panic_stop'; readonly planId: string | null; readonly ts: number }
  | { readonly type: 'plan_aborted'; readonly planId: string; readonly reason: CopilotAbortReason; readonly failedStepId?: string }
  | { readonly type: 'plan_completed'; readonly planId: string }
  | { readonly type: 'rollback'; readonly planId: string | null; readonly report: RollbackReport }
  | { readonly type: 'coaching'; readonly overlay: CoachingOverlay };

/** Minimal transaction port; `TransactionCoordinator` from `@inframe/ledger-store` satisfies it. */
export interface CopilotTransactionPort {
  execute(
    action: IReversibleAction,
    withPreview?: boolean,
    options?: { readonly prepared?: boolean },
  ): Promise<TransactionRecord>;
  rollbackAction(actionId: string): Promise<boolean>;
}

/** Minimal ledger port; `LedgerStore.appendEvent` satisfies it structurally. */
export interface CopilotLedgerPort {
  appendEvent(entry: {
    ts: number;
    sessionId: string;
    kind: 'action_exec';
    anchorFingerprint?: string;
    payload: Record<string, unknown>;
  }): unknown;
}

export type LiveCopilotConfig = {
  /** Multiplier applied to `cursorBaseSpeedPxPerSec`. Default 1. */
  readonly cursorSpeedMultiplier?: number;
  /** Base synthetic pointer speed. Default 900 px/s. */
  readonly cursorBaseSpeedPxPerSec?: number;
  /** Window for double-Esc panic stop. Default 300 ms. */
  readonly doubleEscWindowMs?: number;
  /** Pause for `confirm()` before executing irreversible steps. Default true. */
  readonly pauseBeforeIrreversible?: boolean;
  /** Auto-reject a pending confirmation after this long; `0` disables. Default 15 000 ms. */
  readonly confirmationTimeoutMs?: number;
  /** Coaching overlay lifetime; `0` means it never expires on its own. Default 4 000 ms. */
  readonly coachingTtlMs?: number;
};

export type LiveCopilotDeps = {
  /** Injectable clock (ms). Defaults to `Date.now`. */
  readonly now?: () => number;
  readonly transaction?: CopilotTransactionPort;
  readonly ledger?: CopilotLedgerPort;
  readonly sessionId?: string;
  readonly onEvent?: (event: CopilotEvent) => void;
};

export type CursorStepResult = {
  readonly x: number;
  readonly y: number;
  readonly arrived: boolean;
  readonly remainingPx: number;
};

/**
 * Advances a synthetic cursor toward `target` by `dtMs` at `speedPxPerSec`,
 * never overshooting. Pure function; the host frame loop calls it (via
 * `moveCursorTowards`) so injected motion stays frame-rate independent.
 */
export function advanceCursor(current: CopilotPoint, target: CopilotPoint, dtMs: number, speedPxPerSec: number): CursorStepResult {
  const dx = target.x - current.x;
  const dy = target.y - current.y;
  const dist = Math.hypot(dx, dy);
  if (dist === 0 || dtMs <= 0 || speedPxPerSec <= 0) {
    return { x: current.x, y: current.y, arrived: dist === 0, remainingPx: dist };
  }
  const maxStep = (speedPxPerSec * dtMs) / 1000;
  if (maxStep >= dist) {
    return { x: target.x, y: target.y, arrived: true, remainingPx: 0 };
  }
  const ratio = maxStep / dist;
  return {
    x: current.x + dx * ratio,
    y: current.y + dy * ratio,
    arrived: false,
    remainingPx: dist - maxStep,
  };
}

/**
 * Pre-computes the full injected pointer path for a straight-line move at a
 * fixed frame cadence (used for replay/buffering; `moveCursorTowards` is the
 * live equivalent).
 */
export function planCursorPath(
  from: CopilotPoint,
  to: CopilotPoint,
  options: { readonly speedPxPerSec: number; readonly frameMs?: number },
): readonly (CopilotPoint & { readonly tsMs: number })[] {
  const frameMs = options.frameMs ?? 16;
  const speed = Math.max(1, options.speedPxPerSec);
  const points: Array<CopilotPoint & { tsMs: number }> = [{ x: from.x, y: from.y, tsMs: 0 }];
  let cursor: CopilotPoint = from;
  let ts = 0;
  // Hard cap protects against degenerate speeds producing unbounded paths.
  for (let guard = 0; guard < 100_000; guard += 1) {
    const next = advanceCursor(cursor, to, frameMs, speed);
    ts += frameMs;
    cursor = { x: next.x, y: next.y };
    points.push({ ...cursor, tsMs: ts });
    if (next.arrived) break;
  }
  return points;
}

type CommittedRecord = {
  readonly planId: string;
  readonly stepId: string;
  readonly action: IReversibleAction;
  readonly actionId: string;
  readonly direct: boolean;
};

type RollbackOutcome =
  | { readonly ok: true; readonly actionId: string }
  | { readonly ok: false; readonly actionId: string; readonly error: string };

type PendingConfirmation = {
  readonly planId: string;
  readonly stepId: string;
  readonly requestedAtMs: number;
  readonly resolve: (approved: boolean) => void;
};

export class LiveCopilotController {
  private state: CopilotState = 'idle';
  private readonly doubleEscWindowMs: number;
  private readonly cursorSpeedMultiplier: number;
  private readonly cursorBaseSpeedPxPerSec: number;
  private readonly pauseBeforeIrreversible: boolean;
  private readonly confirmationTimeoutMs: number;
  private readonly coachingTtlMs: number;
  private readonly now: () => number;
  private readonly transaction?: CopilotTransactionPort;
  private readonly ledger?: CopilotLedgerPort;
  private readonly sessionId: string;
  private readonly listeners = new Set<(event: CopilotEvent) => void>();

  private lastEscMs: number | null = null;
  private plan: CopilotPlan | null = null;
  private stepIndex = 0;
  private resumeState: 'idle' | 'listening' = 'idle';
  private runToken = 0;
  private pendingConfirmation: PendingConfirmation | null = null;
  private lastRejectReason: CopilotAbortReason = 'rejected';
  private committed: CommittedRecord[] = [];
  private prepared = new Map<string, IReversibleAction>();
  /** Step ids whose action is currently being prepared/committed by the run loop. */
  private handingOff = new Set<string>();
  private cursor: CopilotPoint | null = null;
  private cursorTarget: CopilotPoint | null = null;
  private cursorWaiters: Array<(arrived: boolean) => void> = [];
  private overlay: CoachingOverlay | null = null;
  private settled: Promise<void> = Promise.resolve();

  constructor(config: LiveCopilotConfig = {}, deps: LiveCopilotDeps = {}) {
    this.doubleEscWindowMs = config.doubleEscWindowMs ?? 300;
    this.cursorSpeedMultiplier = config.cursorSpeedMultiplier ?? 1;
    this.cursorBaseSpeedPxPerSec = config.cursorBaseSpeedPxPerSec ?? 900;
    this.pauseBeforeIrreversible = config.pauseBeforeIrreversible ?? true;
    this.confirmationTimeoutMs = config.confirmationTimeoutMs ?? 15_000;
    this.coachingTtlMs = config.coachingTtlMs ?? 4_000;
    this.now = deps.now ?? (() => Date.now());
    if (deps.transaction) this.transaction = deps.transaction;
    if (deps.ledger) this.ledger = deps.ledger;
    this.sessionId = deps.sessionId ?? 'live-copilot';
    if (deps.onEvent) this.listeners.add(deps.onEvent);
  }

  // ------------------------------------------------------------- inspection

  getState(): CopilotState {
    return this.state;
  }

  getPlan(): CopilotPlan | null {
    return this.plan;
  }

  /** Index of the step currently executing (or next to execute). */
  getStepIndex(): number {
    return this.stepIndex;
  }

  getCursor(): CopilotPoint | null {
    return this.cursor;
  }

  getPendingConfirmation(): { readonly planId: string; readonly stepId: string; readonly requestedAtMs: number } | null {
    const pending = this.pendingConfirmation;
    return pending ? { planId: pending.planId, stepId: pending.stepId, requestedAtMs: pending.requestedAtMs } : null;
  }

  getCoachingOverlay(): CoachingOverlay | null {
    return this.overlay;
  }

  onEvent(listener: (event: CopilotEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Resolves once every in-flight plan run / rollback triggered so far has settled. */
  whenSettled(): Promise<void> {
    return this.settled;
  }

  // ------------------------------------------------------------- listening / plan lifecycle

  /** idle → listening (the user is speaking / gesturing, nothing is actuated yet). */
  startListening(): void {
    if (this.state !== 'idle') return;
    this.setState('listening');
  }

  /** listening → idle. Ignored while acting / awaiting confirmation / overridden. */
  stopListening(): void {
    if (this.state !== 'listening') return;
    // Committed actions stay on the undo stack; stopListening never drops them.
    this.clearPlan(true);
    this.setState('idle');
  }

  /**
   * Installs a plan and shows the coaching overlay. Allowed while idle,
   * listening or in `human_override` (a new plan replaces the old one).
   * Fail-closed: refuses while committed actions have not been rolled back so
   * an undo stack can never be dropped silently. Call `rollbackAll()` first.
   */
  loadPlan(plan: CopilotPlan): void {
    if (this.state === 'acting' || this.state === 'paused_for_confirmation') {
      throw new CopilotError('COPILOT_BUSY', 'cannot load a plan while acting or awaiting confirmation');
    }
    if (this.committed.length > 0) {
      throw new CopilotError(
        'INFRAME_COPILOT_UNROLLED_TRANSACTIONS',
        `${this.committed.length} committed action(s) are still unrolled back; call rollbackAll() before loading a new plan`,
      );
    }
    this.clearPlan();
    this.plan = plan;
    this.stepIndex = 0;
    const ts = this.now();
    if (this.state === 'human_override') this.setState('listening');
    this.emit({ type: 'plan_loaded', planId: plan.id, steps: plan.steps.length });
    this.setOverlay({
      visible: true,
      title: plan.title ?? plan.id,
      lines: plan.steps.map((s) => (s.irreversible ? `${s.label} (asks first)` : s.label)),
      expiresAtMs: this.coachingTtlMs > 0 ? ts + this.coachingTtlMs : null,
    });
  }

  /**
   * Speculatively prepares the next pending step's reversible action so that
   * `startActing()` / `confirm()` can commit it without prepare latency.
   * Returns true when an action is prepared (or was already prepared).
   */
  async speculate(): Promise<boolean> {
    const plan = this.plan;
    const step = this.nextActionStep();
    if (!plan || !step || !step.action) return false;
    const already = this.prepared.get(step.id);
    if (already) return already === step.action;
    // The run loop is already preparing/committing this step's action.
    if (this.handingOff.has(step.id)) return true;
    const action = step.action;
    try {
      await action.prepare();
    } catch {
      return false;
    }
    // The plan may have been replaced or cleared while prepare() was in flight.
    if (this.plan !== plan) {
      await this.safeRollback(action);
      return false;
    }
    const existing = this.prepared.get(step.id);
    if (existing) {
      if (existing !== action) await this.safeRollback(action);
      return true;
    }
    this.prepared.set(step.id, action);
    this.emit({ type: 'speculation_prepared', planId: plan.id, stepId: step.id });
    return true;
  }

  /** Begins (or resumes from confirmation) executing the loaded plan. */
  startActing(): void {
    if (this.state === 'acting') return;
    if (this.state === 'paused_for_confirmation') {
      this.confirm();
      return;
    }
    if (this.state === 'human_override') {
      // An explicit new instruction starts a fresh run from the current step.
      this.setState('listening');
    }
    this.resumeState = this.state === 'listening' ? 'listening' : 'idle';
    this.setState('acting');
    if (!this.plan) return;
    if (this.stepIndex >= this.plan.steps.length) {
      this.emit({ type: 'plan_completed', planId: this.plan.id });
      this.setState(this.resumeState);
      return;
    }
    const token = ++this.runToken;
    this.track(this.runPlan(token));
  }

  /** Approves the paused irreversible step. No-op outside `paused_for_confirmation`. */
  confirm(): void {
    const pending = this.pendingConfirmation;
    if (!pending || this.state !== 'paused_for_confirmation') return;
    this.pendingConfirmation = null;
    this.setState('acting');
    pending.resolve(true);
  }

  /** Rejects the paused irreversible step: aborts the plan and rolls back. */
  reject(): void {
    const pending = this.pendingConfirmation;
    if (!pending || this.state !== 'paused_for_confirmation') return;
    this.pendingConfirmation = null;
    this.lastRejectReason = 'rejected';
    pending.resolve(false);
  }

  /**
   * Drives time-based transitions: confirmation timeout, coaching expiry.
   * Call from the host tick; the controller itself owns no timers.
   */
  tick(nowMs: number): void {
    const pending = this.pendingConfirmation;
    if (pending && this.confirmationTimeoutMs > 0 && nowMs - pending.requestedAtMs >= this.confirmationTimeoutMs) {
      this.pendingConfirmation = null;
      this.lastRejectReason = 'confirmation_timeout';
      pending.resolve(false);
    }
    if (this.overlay && this.overlay.visible && this.overlay.expiresAtMs !== null && nowMs >= this.overlay.expiresAtMs) {
      this.setOverlay({ ...this.overlay, visible: false });
    }
  }

  dismissCoaching(): void {
    if (!this.overlay) return;
    this.setOverlay({ ...this.overlay, visible: false });
  }

  // ------------------------------------------------------------- human priority

  /**
   * Raw pointer input. Injected (synthetic) moves are ignored. A physical move
   * while acting or awaiting confirmation preempts the copilot: the run is
   * aborted and committed actions are rolled back. Returns true on takeover.
   */
  onPhysicalPointerMove(isInjected: boolean): boolean {
    if (isInjected) return false;
    return this.takeOver('pointer');
  }

  /** Raw keyboard input; same preemption semantics as the pointer. */
  onPhysicalKey(isInjected: boolean): boolean {
    if (isInjected) return false;
    return this.takeOver('key');
  }

  /**
   * Esc key. A second non-injected Esc within `doubleEscWindowMs` is a panic
   * stop from any state: abort, roll back, go `idle`. Returns true when the
   * panic stop fired.
   */
  onEscKey(nowMs: number, isInjected: boolean): boolean {
    if (isInjected) return false;
    if (this.lastEscMs !== null && nowMs - this.lastEscMs <= this.doubleEscWindowMs) {
      this.lastEscMs = null;
      this.panicStop(nowMs);
      return true;
    }
    this.lastEscMs = nowMs;
    return false;
  }

  /** Leaves `human_override`: clears the interrupted plan and returns to `idle`. */
  reset(): void {
    this.runToken += 1;
    this.releaseCursorWaiters(false);
    this.settlePendingConfirmation(false);
    this.clearPlan(true);
    this.lastEscMs = null;
    this.setState('idle');
  }

  /**
   * Explicit undo (e.g. “放回去”): rolls back every committed action not yet
   * rolled back, LIFO. Allowed from idle / listening / human_override.
   */
  rollbackAll(): Promise<RollbackReport> {
    return this.track(this.rollbackCommitted('manual'));
  }

  // ------------------------------------------------------------- pointer actuation

  /** Sets the known cursor position (e.g. from the last physical pointer sample). */
  setCursor(position: CopilotPoint): void {
    this.cursor = { x: position.x, y: position.y };
  }

  /**
   * Advances the synthetic cursor one frame toward `target`, but only while a
   * plan step is waiting for that exact screen-space target (`cursorTarget`).
   * Without a matching `cursorTarget` this is a no-op returning `null`: the
   * cursor, the target and pending waiters are left untouched. Emits
   * `pointer_injected` only when the cursor actually moves and wakes the
   * waiting plan step once the target is reached.
   */
  moveCursorTowards(target: CopilotPoint, dtMs: number): CursorStepResult | null {
    const activeTarget = this.cursorTarget;
    if (!this.cursor || !activeTarget || dtMs <= 0) return null;
    if (activeTarget.x !== target.x || activeTarget.y !== target.y) return null;
    const speed = this.cursorBaseSpeedPxPerSec * Math.max(0, this.cursorSpeedMultiplier);
    const step = advanceCursor(this.cursor, target, dtMs, speed);
    const moved = step.x !== this.cursor.x || step.y !== this.cursor.y;
    this.cursor = { x: step.x, y: step.y };
    if (moved) {
      this.emit({ type: 'pointer_injected', x: step.x, y: step.y, ts: this.now() });
    }
    if (step.arrived) this.releaseCursorWaiters(true);
    return step;
  }

  // ------------------------------------------------------------- internals

  private emit(event: CopilotEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // A faulty subscriber must not corrupt the state machine.
      }
    }
  }

  private setState(next: CopilotState): void {
    if (this.state === next) return;
    const from = this.state;
    this.state = next;
    this.emit({ type: 'state_changed', from, to: next, ts: this.now() });
  }

  private setOverlay(overlay: CoachingOverlay | null): void {
    this.overlay = overlay;
    if (overlay) this.emit({ type: 'coaching', overlay });
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    const guarded = promise.catch(() => undefined) as Promise<unknown>;
    this.settled = this.settled.then(() => guarded).then(() => undefined);
    return promise;
  }

  private ledgerAppend(payload: Record<string, unknown>): void {
    if (!this.ledger) return;
    try {
      this.ledger.appendEvent({
        ts: this.now(),
        sessionId: this.sessionId,
        kind: 'action_exec',
        payload,
      });
    } catch {
      // Ledger failures never block actuation or rollback.
    }
  }

  private clearPlan(keepCommitted = false): void {
    this.plan = null;
    this.stepIndex = 0;
    this.cursorTarget = null;
    this.overlay = null;
    // Staged speculative actions were prepared directly and are not in any
    // transaction stack, so they must be rolled back directly.
    const staged = [...this.prepared.values()];
    this.prepared.clear();
    for (const action of staged) {
      this.track(this.safeRollback(action));
    }
    if (!keepCommitted) this.committed = [];
  }

  /** First pending step (from the current index) that carries a reversible action. */
  private nextActionStep(): CopilotStep | null {
    const plan = this.plan;
    if (!plan) return null;
    for (let i = this.stepIndex; i < plan.steps.length; i += 1) {
      const step = plan.steps[i];
      if (step.action) return step;
    }
    return null;
  }

  private takeOver(source: 'pointer' | 'key'): boolean {
    if (this.state !== 'acting' && this.state !== 'paused_for_confirmation') return false;
    const planId = this.plan?.id ?? null;
    // Invalidate the running plan loop synchronously so it cannot start new work.
    this.runToken += 1;
    this.releaseCursorWaiters(false);
    this.cursorTarget = null;
    this.overlay = null;
    this.settlePendingConfirmation(false);
    this.setState('human_override');
    this.emit({ type: 'human_override', source, planId, ts: this.now() });
    this.track(
      (async () => {
        const plan = this.plan;
        if (plan && this.stepIndex < plan.steps.length) {
          this.emit({ type: 'step_skipped', planId: plan.id, stepId: plan.steps[this.stepIndex].id, reason: 'human_override' });
          this.emit({ type: 'plan_aborted', planId: plan.id, reason: 'human_override' });
        }
        await this.discardPrepared();
        await this.rollbackCommitted('human_override');
      })(),
    );
    return true;
  }

  private panicStop(nowMs: number): void {
    const wasActive = this.state === 'acting' || this.state === 'paused_for_confirmation' || this.state === 'listening';
    const planId = this.plan?.id ?? null;
    this.runToken += 1;
    this.releaseCursorWaiters(false);
    this.cursorTarget = null;
    this.overlay = null;
    this.settlePendingConfirmation(false);
    this.lastRejectReason = 'panic_stop';
    this.emit({ type: 'panic_stop', planId, ts: nowMs });
    this.setState('idle');
    this.track(
      (async () => {
        const plan = this.plan;
        if (plan && wasActive) {
          if (this.stepIndex < plan.steps.length) {
            this.emit({ type: 'step_skipped', planId: plan.id, stepId: plan.steps[this.stepIndex].id, reason: 'panic_stop' });
          }
          this.emit({ type: 'plan_aborted', planId: plan.id, reason: 'panic_stop' });
        }
        await this.discardPrepared();
        await this.rollbackCommitted('panic_stop');
      })(),
    );
  }

  private async requestConfirmation(plan: CopilotPlan, step: CopilotStep, token: number): Promise<boolean> {
    // Pre-stage the irreversible action while the user decides.
    await this.speculate();
    if (token !== this.runToken) return false;
    return new Promise<boolean>((resolve) => {
      const requestedAtMs = this.now();
      this.lastRejectReason = 'rejected';
      this.pendingConfirmation = { planId: plan.id, stepId: step.id, requestedAtMs, resolve };
      this.setState('paused_for_confirmation');
      this.emit({
        type: 'confirmation_required',
        planId: plan.id,
        stepId: step.id,
        description: step.label,
        ts: requestedAtMs,
      });
    });
  }

  private settlePendingConfirmation(approved: boolean): void {
    const pending = this.pendingConfirmation;
    if (!pending) return;
    this.pendingConfirmation = null;
    pending.resolve(approved);
  }

  private releaseCursorWaiters(arrived: boolean): void {
    const waiters = this.cursorWaiters.splice(0, this.cursorWaiters.length);
    for (const wake of waiters) wake(arrived);
  }

  private async runPlan(token: number): Promise<void> {
    const plan = this.plan;
    if (!plan) return;

    for (let i = this.stepIndex; i < plan.steps.length; i += 1) {
      if (token !== this.runToken) return;
      const step = plan.steps[i];
      this.stepIndex = i;
      this.emit({ type: 'step_started', planId: plan.id, stepId: step.id, ts: this.now() });

      if (step.irreversible && this.pauseBeforeIrreversible) {
        const approved = await this.requestConfirmation(plan, step, token);
        if (token !== this.runToken) return;
        if (!approved) {
          const reason = this.lastRejectReason;
          this.emit({ type: 'step_skipped', planId: plan.id, stepId: step.id, reason });
          await this.abortPlan(token, reason);
          return;
        }
      }

      try {
        if (step.action) {
          const action = step.action;
          this.handingOff.add(step.id);
          try {
            if (this.transaction) {
              const alreadyPrepared = this.prepared.has(step.id);
              // The coordinator owns this action from here on; drop our staged
              // marker so cleanup can never roll it back a second time.
              this.prepared.delete(step.id);
              const record = await this.transaction.execute(action, false, { prepared: alreadyPrepared });
              if (token !== this.runToken) {
                const outcome = await this.rollbackEntry({
                  planId: plan.id,
                  stepId: step.id,
                  action,
                  actionId: record.actionId,
                  direct: false,
                });
                if (!outcome.ok) {
                  this.ledgerAppend({
                    copilot: 'rollback_failed',
                    planId: plan.id,
                    stepId: step.id,
                    actionId: outcome.actionId,
                    error: outcome.error,
                  });
                }
                return;
              }
              this.committed.push({
                planId: plan.id,
                stepId: step.id,
                action,
                actionId: record.actionId,
                direct: false,
              });
              this.ledgerAppend({ copilot: 'step_committed', planId: plan.id, stepId: step.id, actionId: record.actionId });
            } else {
              if (!this.prepared.has(step.id)) {
                await action.prepare();
              }
              this.prepared.delete(step.id);
              if (token !== this.runToken) {
                await this.safeRollback(action);
                return;
              }
              const payload = await action.commit();
              if (token !== this.runToken) {
                await this.safeRollback(action);
                return;
              }
              this.committed.push({
                planId: plan.id,
                stepId: step.id,
                action,
                actionId: action.metadata.actionId,
                direct: true,
              });
              this.ledgerAppend({
                copilot: 'step_committed',
                planId: plan.id,
                stepId: step.id,
                actionId: action.metadata.actionId,
                payload,
              });
            }
          } finally {
            this.handingOff.delete(step.id);
          }
        }
        if (token !== this.runToken) return;

        if (step.run) {
          await step.run({ planId: plan.id, stepId: step.id, ts: this.now() });
          if (token !== this.runToken) return;
        }

        if (step.target) {
          if (this.cursor === null) {
            this.emit({ type: 'pointer_injected', x: step.target.x, y: step.target.y, ts: this.now() });
          } else {
            const target: CopilotPoint = { x: step.target.x, y: step.target.y };
            this.cursorTarget = target;
            const dist = Math.hypot(target.x - this.cursor.x, target.y - this.cursor.y);
            if (dist > 0) {
              const arrival = await new Promise<boolean>((resolve) => {
                this.cursorWaiters.push(resolve);
              });
              if (!arrival || token !== this.runToken) {
                // A takeover/abort may already have installed a new plan target.
                if (this.cursorTarget === target) this.cursorTarget = null;
                return;
              }
            }
            if (this.cursorTarget === target) this.cursorTarget = null;
          }
        }

        this.emit({ type: 'step_completed', planId: plan.id, stepId: step.id, ts: this.now() });
        this.stepIndex = i + 1;
      } catch (err) {
        if (token !== this.runToken) return;
        const message = err instanceof Error ? err.message : String(err);
        this.emit({ type: 'step_skipped', planId: plan.id, stepId: step.id, reason: 'step_failed' });
        this.emit({ type: 'plan_aborted', planId: plan.id, reason: 'step_failed', failedStepId: step.id });
        this.ledgerAppend({ copilot: 'step_failed', planId: plan.id, stepId: step.id, message });
        this.runToken += 1;
        this.cursorTarget = null;
        this.overlay = null;
        await this.discardPrepared();
        await this.rollbackCommitted('step_failed');
        this.setState(this.resumeState);
        return;
      }
    }

    if (token !== this.runToken) return;
    this.emit({ type: 'plan_completed', planId: plan.id });
    this.overlay = null;
    this.runToken += 1;
    this.setState(this.resumeState);
  }

  private async abortPlan(token: number, reason: CopilotAbortReason): Promise<void> {
    if (token !== this.runToken) return;
    this.runToken += 1;
    this.releaseCursorWaiters(false);
    this.cursorTarget = null;
    this.overlay = null;
    const planId = this.plan?.id;
    if (planId) this.emit({ type: 'plan_aborted', planId, reason });
    await this.discardPrepared();
    await this.rollbackCommitted(reason);
    if (this.state !== 'human_override') this.setState(this.resumeState);
  }

  private async discardPrepared(): Promise<void> {
    const prepared = [...this.prepared.values()];
    this.prepared.clear();
    for (const action of prepared) {
      await this.safeRollback(action);
    }
  }

  private async safeRollback(action: IReversibleAction): Promise<void> {
    try {
      await action.rollback();
    } catch {
      // Best-effort cleanup of staged actions.
    }
  }

  private async rollbackEntry(entry: CommittedRecord): Promise<RollbackOutcome> {
    if (entry.direct) {
      try {
        await entry.action.rollback();
        return { ok: true, actionId: entry.actionId };
      } catch (err) {
        return { ok: false, actionId: entry.actionId, error: err instanceof Error ? err.message : String(err) };
      }
    }
    const transaction = this.transaction;
    if (!transaction) {
      return { ok: false, actionId: entry.actionId, error: 'TRANSACTION_UNAVAILABLE' };
    }
    try {
      const rolledBack = await transaction.rollbackAction(entry.actionId);
      return rolledBack
        ? { ok: true, actionId: entry.actionId }
        : { ok: false, actionId: entry.actionId, error: 'NOT_TRACKED_BY_TRANSACTION' };
    } catch (err) {
      return { ok: false, actionId: entry.actionId, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async rollbackCommitted(reason: string): Promise<RollbackReport> {
    const entries = this.committed.splice(0, this.committed.length).reverse();
    const succeededIds: string[] = [];
    const failed: Array<{ actionId: string; error: string }> = [];
    for (const entry of entries) {
      const outcome = await this.rollbackEntry(entry);
      if (outcome.ok) succeededIds.push(outcome.actionId);
      else failed.push({ actionId: outcome.actionId, error: outcome.error });
    }
    const report: RollbackReport = {
      totalAttempted: entries.length,
      succeededIds,
      failed,
    };
    this.emit({ type: 'rollback', planId: this.plan?.id ?? null, report });
    this.ledgerAppend({ copilot: 'rollback', reason, totalAttempted: report.totalAttempted, succeededIds, failed });
    return report;
  }
}
