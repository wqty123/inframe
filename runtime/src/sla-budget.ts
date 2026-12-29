/**
 * Round17 interactive SLA budget primitives.
 *
 * Four universal budgets bound the interactive path:
 * - LOCAL_OP_SLA_MS (50ms): local fast path (in-memory observe/paint/act bookkeeping);
 * - FIRST_VISUAL_FEEDBACK_SLA_MS (300ms): first visible feedback;
 * - INTERACTIVE_SOFT_DEGRADE_MS (8000ms): hand a still-running operation to a
 *   BackgroundJobTracker and return a visible `{status:'backgrounded', jobId,
 *   progress, elapsedMs}` response instead of hanging or faking early truncation;
 * - INTERACTIVE_HARD_SLA_MS (10000ms): hard deadline at which a tracked background
 *   job is marked `timed_out` and its cleanup callback is invoked.
 *
 * No new top-level MCP tool is introduced: background progress and completion are
 * surfaced through the existing `observe` result (`backgroundJobs`). When there are
 * no outstanding jobs the field is omitted entirely (idle zero extra token cost).
 */

export const LOCAL_OP_SLA_MS = 50;
export const FIRST_VISUAL_FEEDBACK_SLA_MS = 300;
export const INTERACTIVE_SOFT_DEGRADE_MS = 8000;
export const INTERACTIVE_HARD_SLA_MS = 10000;

/** Clock/timer seam: production uses real timers; tests inject a deterministic clock. */
export interface SlaClock {
  now(): number;
  setTimeout(handler: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const DEFAULT_SLA_CLOCK: SlaClock = {
  now: () => Date.now(),
  setTimeout: (handler, ms) => setTimeout(handler, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface InteractiveBudgetOptions {
  /** Request-side soft degrade threshold (default INTERACTIVE_SOFT_DEGRADE_MS). */
  readonly softDegradeMs?: number;
  /** Hard background-job deadline (default INTERACTIVE_HARD_SLA_MS). */
  readonly hardSlaMs?: number;
  /** Injectable clock/timer seam used for deterministic tests. */
  readonly clock?: SlaClock;
}

export interface InteractiveBudgetCompleted<T> {
  readonly status: 'completed';
  readonly value: T;
  readonly startedAt: number;
  readonly elapsedMs: number;
}

export interface InteractiveBudgetBackgrounded<T> {
  readonly status: 'backgrounded';
  /** The still-pending operation to adopt into a BackgroundJobTracker. */
  readonly pending: Promise<T>;
  readonly startedAt: number;
  readonly elapsedMs: number;
}

export type InteractiveBudgetResult<T> =
  | InteractiveBudgetCompleted<T>
  | InteractiveBudgetBackgrounded<T>;

function budgetValue(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/**
 * Generic guard for an interactive request: race the operation against the soft
 * degrade deadline. Before the deadline the concrete result is returned (the <50ms
 * local fast path never allocates a background job). At/after the deadline the
 * guard returns `status:'backgrounded'` with the pending promise without cancelling
 * it, so the caller can track it and observe progress/completion.
 */
export class InteractiveBudgetGuard {
  readonly softDegradeMs: number;
  readonly hardSlaMs: number;
  readonly clock: SlaClock;

  constructor(options: InteractiveBudgetOptions = {}) {
    this.softDegradeMs = budgetValue(options.softDegradeMs, INTERACTIVE_SOFT_DEGRADE_MS);
    this.hardSlaMs = budgetValue(options.hardSlaMs, INTERACTIVE_HARD_SLA_MS);
    this.clock = options.clock ?? DEFAULT_SLA_CLOCK;
  }

  now(): number {
    return this.clock.now();
  }

  elapsedSince(startedAt: number): number {
    return Math.max(0, this.now() - startedAt);
  }

  /** Alias used by callers that think in elapsed duration. */
  elapsed(startedAt: number): number {
    return this.elapsedSince(startedAt);
  }

  /** True when an elapsed duration fits the local-operation fast-path budget. */
  withinLocalSla(elapsedMs: number): boolean {
    return elapsedMs <= LOCAL_OP_SLA_MS;
  }

  /** True while an interactive request is still inside its soft-degrade budget. */
  withinSoftDegrade(elapsedMs: number): boolean {
    return elapsedMs < this.softDegradeMs;
  }

  /** True once elapsed time reaches the hard interactive SLA. */
  exceedsHardSla(elapsedMs: number): boolean {
    return elapsedMs >= this.hardSlaMs;
  }

  remainingSoftMs(startedAt: number): number {
    return Math.max(0, this.softDegradeMs - this.elapsedSince(startedAt));
  }

  remainingHardMs(startedAt: number): number {
    return Math.max(0, this.hardSlaMs - this.elapsedSince(startedAt));
  }

  /** Run a closure under the soft-degrade race (sync throws become rejections). */
  run<T>(operation: () => Promise<T> | T, startedAt = this.now()): Promise<InteractiveBudgetResult<T>> {
    let pending: Promise<T>;
    try {
      pending = Promise.resolve(operation());
    } catch (error) {
      return Promise.reject(error);
    }
    return this.race(pending, startedAt);
  }

  /**
   * Race an operation promise against the soft-degrade deadline. The timer is always
   * cleared on completion/rejection. On background the pending promise stays live and
   * keeps its rejection handler, so a late failure can never become an unhandled
   * rejection.
   */
  race<T>(operation: Promise<T>, startedAt = this.now()): Promise<InteractiveBudgetResult<T>> {
    const elapsedNow = this.elapsedSince(startedAt);
    if (elapsedNow >= this.softDegradeMs) {
      // Attach a no-op rejection handler until the caller adopts the pending promise.
      void operation.then(() => undefined, () => undefined);
      return Promise.resolve({ status: 'backgrounded', pending: operation, startedAt, elapsedMs: elapsedNow });
    }
    return new Promise<InteractiveBudgetResult<T>>((resolve, reject) => {
      let settled = false;
      const timer = this.clock.setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve({
          status: 'backgrounded',
          pending: operation,
          startedAt,
          elapsedMs: this.elapsedSince(startedAt),
        });
      }, this.softDegradeMs - elapsedNow);
      operation.then(
        (value) => {
          if (settled) return;
          settled = true;
          this.clock.clearTimeout(timer);
          resolve({ status: 'completed', value, startedAt, elapsedMs: this.elapsedSince(startedAt) });
        },
        (error) => {
          if (settled) return;
          settled = true;
          this.clock.clearTimeout(timer);
          reject(error);
        },
      );
    });
  }
}

/** Round39 ADR-8: discriminated outcome of racing an operation against a deadline. */
export type WithDeadlineOutcome<T> =
  | { readonly status: 'completed'; readonly value: T }
  | { readonly status: 'timed_out' };

export interface WithDeadlineOptions {
  /** Timer seam; defaults to the real clock. Tests can inject a deterministic clock. */
  readonly clock?: SlaClock;
}

/**
 * Round39 ADR-8: bound an operation by a hard deadline without throwing on timeout.
 * Returns `{ status: 'timed_out' }` once the budget expires (immediately when
 * `budgetMs <= 0`, in which case a thunk operation is not even started), otherwise
 * `{ status: 'completed', value }`. Early synchronous throws and rejections still
 * propagate. The timer is always cleared, and an operation that resolves/rejects
 * after the timeout is watched so its late rejection can never become unhandled.
 */
export function withDeadline<T>(
  operation: Promise<T> | (() => Promise<T> | T),
  budgetMs: number,
  options: WithDeadlineOptions = {},
): Promise<WithDeadlineOutcome<T>> {
  const clock = options.clock ?? DEFAULT_SLA_CLOCK;
  const budget = Number.isFinite(budgetMs) ? budgetMs : 0;
  if (budget <= 0) {
    // Never let an already-started operation's late rejection go unhandled.
    if (typeof operation !== 'function') {
      void Promise.resolve(operation).then(() => undefined, () => undefined);
    }
    return Promise.resolve({ status: 'timed_out' });
  }
  let pending: Promise<T>;
  try {
    pending = Promise.resolve(typeof operation === 'function' ? operation() : operation);
  } catch (error) {
    return Promise.reject(error);
  }
  return new Promise<WithDeadlineOutcome<T>>((resolve, reject) => {
    let settled = false;
    const timer = clock.setTimeout(() => {
      if (settled) return;
      settled = true;
      clock.clearTimeout(timer);
      // The abandoned operation keeps a rejection handler: failures arriving after
      // the timeout are swallowed instead of becoming unhandled rejections.
      void pending.then(() => undefined, () => undefined);
      resolve({ status: 'timed_out' });
    }, budget);
    pending.then(
      (value) => {
        if (settled) return;
        settled = true;
        clock.clearTimeout(timer);
        resolve({ status: 'completed', value });
      },
      (error) => {
        if (settled) return;
        settled = true;
        clock.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export type BackgroundJobStatus = 'running' | 'completed' | 'failed' | 'timed_out';

/** Structured, JSON-serializable progress attached to a background job. */
export interface BackgroundJobProgress {
  readonly phase?: string;
  readonly completedSteps?: number;
  readonly totalSteps?: number;
  readonly currentStep?: number;
  readonly percent?: number;
  /** Optional estimated time remaining (ms). Omitted from snapshots when undefined. */
  readonly etaMs?: number;
  readonly [key: string]: unknown;
}

/** One background job as exposed through `observe.backgroundJobs`. */
export interface BackgroundJobSnapshot {
  readonly jobId: string;
  readonly label?: string;
  readonly status: BackgroundJobStatus;
  readonly startedTs: number;
  readonly elapsedMs: number;
  readonly progress: BackgroundJobProgress;
  /** Terminal completion payload (same shape the act response would have had). */
  readonly result?: unknown;
  readonly error?: string;
  readonly errorCode?: string;
}

export interface BackgroundJobTrackerOptions {
  readonly clock?: SlaClock;
  /** Default hard deadline for adopted jobs (default INTERACTIVE_HARD_SLA_MS). */
  readonly hardSlaMs?: number;
  readonly idPrefix?: string;
  /**
   * Maximum number of terminal (completed/failed/timed_out) jobs retained for a
   * later observe acknowledgement. Oldest terminal jobs are evicted first. Running
   * jobs are never evicted. Omit for unbounded retention.
   */
  readonly maxRetainedJobs?: number;
}

export interface BackgroundJobAdoptOptions {
  readonly label?: string;
  readonly startedAt?: number;
  readonly elapsedMs?: number;
  /** Mutable progress object; later mutations are visible in snapshots. */
  readonly progress?: BackgroundJobProgress;
  /** ms from adoption until timed_out. Default: hardSlaMs - elapsedMs. null disables. */
  readonly timeoutMs?: number | null;
  /** Best-effort cleanup hook invoked on cancel or hard-SLA timeout. */
  readonly onCancel?: () => void;
  /**
   * Optional controller aborted (before onCancel) when the job is cancelled or its
   * hard SLA expires. adoptWithSignal() creates/passes one automatically.
   */
  readonly abortController?: AbortController;
}

interface TrackedJob {
  readonly jobId: string;
  readonly label?: string;
  status: BackgroundJobStatus;
  readonly startedTs: number;
  elapsedMs: number;
  readonly progress: BackgroundJobProgress;
  result?: unknown;
  hasResult: boolean;
  error?: string;
  errorCode?: string;
  timer: unknown;
  timerArmed: boolean;
  onCancel?: () => void;
  cancelNotified: boolean;
  abortController?: AbortController;
  /** Monotonic order in which this job became terminal (for oldest-first eviction). */
  terminalSequence?: number;
}

interface JobSettlement {
  readonly status: 'completed' | 'failed' | 'timed_out';
  readonly hasResult?: boolean;
  readonly result?: unknown;
  readonly error?: string;
  readonly errorCode?: string;
}

function errorDetails(error: unknown): { error: string; errorCode?: string } {
  try {
    if (error instanceof Error) {
      const code = (error as { code?: unknown }).code;
      return { error: error.message, ...(typeof code === 'string' && code ? { errorCode: code } : {}) };
    }
    if (error && typeof error === 'object') {
      const record = error as { message?: unknown; code?: unknown };
      let message: string | undefined;
      if (typeof record.message === 'string') {
        message = record.message;
      } else {
        try {
          const json: unknown = JSON.stringify(error);
          if (typeof json === 'string') message = json;
        } catch {
          // Circular references, BigInt members or a throwing toJSON must not
          // escape this rejection handler: settle() below must always run.
        }
      }
      if (message === undefined) {
        try {
          message = String(error);
        } catch {
          message = '[unserializable rejection]';
        }
      }
      return {
        error: message,
        ...(typeof record.code === 'string' && record.code ? { errorCode: record.code } : {}),
      };
    }
    return { error: String(error) };
  } catch {
    // Hostile getters / throwing coercion still must never prevent settlement.
    return { error: '[unserializable rejection]' };
  }
}

/**
 * Tracks operations that were handed off after the soft-degrade deadline. The
 * tracker is intentionally transport-agnostic: its snapshots are surfaced by
 * `observe` and terminal jobs stay visible for exactly one observe acknowledgement.
 * Timers are cleared on settlement, cancellation and timeout.
 */
export class BackgroundJobTracker {
  private readonly clock: SlaClock;
  private readonly hardSlaMs: number;
  private readonly idPrefix: string;
  private readonly maxRetainedJobs: number | undefined;
  private readonly jobs = new Map<string, TrackedJob>();
  private nextId = 0;
  private nextTerminalSequence = 0;

  constructor(options: BackgroundJobTrackerOptions = {}) {
    this.clock = options.clock ?? DEFAULT_SLA_CLOCK;
    this.hardSlaMs = budgetValue(options.hardSlaMs, INTERACTIVE_HARD_SLA_MS);
    this.idPrefix = options.idPrefix ?? 'bg';
    const maxRetainedJobs = options.maxRetainedJobs;
    this.maxRetainedJobs = typeof maxRetainedJobs === 'number' && Number.isFinite(maxRetainedJobs) && maxRetainedJobs >= 0
      ? Math.floor(maxRetainedJobs)
      : undefined;
  }

  /** Number of jobs currently retained (running + not yet acknowledged terminal). */
  get size(): number {
    return this.jobs.size;
  }

  hasOutstanding(): boolean {
    return this.jobs.size > 0;
  }

  now(): number {
    return this.clock.now();
  }

  /**
   * Adopt an already-running operation as a background job. The returned job id is
   * what the act response reports; the same id later appears in observe snapshots.
   */
  adopt<T>(operation: Promise<T>, options: BackgroundJobAdoptOptions = {}): string {
    const startedTs = options.startedAt ?? this.clock.now();
    const elapsedAtAdopt = options.elapsedMs ?? Math.max(0, this.clock.now() - startedTs);
    const jobId = `${this.idPrefix}-${++this.nextId}`;
    const job: TrackedJob = {
      jobId,
      ...(options.label !== undefined ? { label: options.label } : {}),
      status: 'running',
      startedTs,
      elapsedMs: elapsedAtAdopt,
      progress: options.progress ?? { phase: 'running' },
      hasResult: false,
      timer: undefined,
      timerArmed: false,
      ...(options.onCancel ? { onCancel: options.onCancel } : {}),
      cancelNotified: false,
      ...(options.abortController ? { abortController: options.abortController } : {}),
    };
    this.jobs.set(jobId, job);
    const timeoutMs = options.timeoutMs === undefined
      ? Math.max(0, this.hardSlaMs - elapsedAtAdopt)
      : options.timeoutMs;
    if (timeoutMs !== null) this.armTimeout(job, timeoutMs);
    // Always observe the operation: even after a bare adoption the tracker holds a
    // rejection handler, so a late failure never becomes an unhandled rejection.
    Promise.resolve(operation).then(
      (value) => this.settle(jobId, { status: 'completed', hasResult: true, result: value }),
      (error) => {
        const details = errorDetails(error);
        this.settle(jobId, { status: 'failed', error: details.error, ...(details.errorCode ? { errorCode: details.errorCode } : {}) });
      },
    );
    return jobId;
  }

  /** Alias for adopt(). */
  track<T>(operation: Promise<T>, options: BackgroundJobAdoptOptions = {}): string {
    return this.adopt(operation, options);
  }

  /**
   * Adopt an operation that accepts an AbortSignal. The tracker owns the controller
   * and aborts it with SLA_TIMEOUT on the hard deadline, or with the cancel reason on
   * cancel()/cancelAll(). Existing bare-Promise adopt() callers are unaffected.
   */
  adoptWithSignal<T>(
    operation: (signal: AbortSignal) => Promise<T> | T,
    options: BackgroundJobAdoptOptions = {},
  ): string {
    const abortController = options.abortController ?? new AbortController();
    let pending: Promise<T>;
    try {
      pending = Promise.resolve(operation(abortController.signal));
    } catch (error) {
      pending = Promise.reject(error);
    }
    return this.adopt(pending, { ...options, abortController });
  }

  /** Alias for adoptWithSignal(). */
  runWithSignal<T>(
    operation: (signal: AbortSignal) => Promise<T> | T,
    options: BackgroundJobAdoptOptions = {},
  ): string {
    return this.adoptWithSignal(operation, options);
  }

  setProgress(jobId: string, patch: BackgroundJobProgress): boolean {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== 'running') return false;
    Object.assign(job.progress, patch);
    return true;
  }

  snapshot(): BackgroundJobSnapshot[] {
    return [...this.jobs.values()].map((job) => this.toSnapshot(job));
  }

  get(jobId: string): BackgroundJobSnapshot | undefined {
    const job = this.jobs.get(jobId);
    return job ? this.toSnapshot(job) : undefined;
  }

  /** Alias for get(); convenient for act helpers. */
  snapshotFor(jobId: string): BackgroundJobSnapshot | undefined {
    return this.get(jobId);
  }

  /**
   * Drop terminal jobs after observe has delivered their snapshot. Running jobs are
   * never dropped: the caller only acknowledges snapshot entries whose status was
   * terminal, so a job completing during observe cannot lose its completion event.
   */
  acknowledge(jobIds: readonly string[]): number {
    let removed = 0;
    for (const jobId of jobIds) {
      const job = this.jobs.get(jobId);
      if (!job) continue;
      // A stale/unfiltered acknowledgement must never clear an active timer or drop
      // a running job without going through cancel()/timeout cleanup.
      if (job.status === 'running') continue;
      this.clearJobTimer(job);
      this.jobs.delete(jobId);
      removed += 1;
    }
    return removed;
  }

  /**
   * Remove a job immediately (cleanup). Aborts its AbortController first (when
   * present), then invokes its best-effort cancel hook.
   */
  cancel(jobId: string, reason: string = 'SLA_CANCELLED'): boolean {
    const job = this.jobs.get(jobId);
    if (!job) return false;
    this.clearJobTimer(job);
    this.jobs.delete(jobId);
    this.abortJob(job, reason);
    this.notifyCancel(job);
    return true;
  }

  /** Cancel and drop every tracked job (runtime stop / shutdown cleanup). */
  cancelAll(reason: string = 'SLA_CANCELLED'): number {
    const jobs = [...this.jobs.values()];
    this.jobs.clear();
    for (const job of jobs) {
      this.clearJobTimer(job);
      this.abortJob(job, reason);
      this.notifyCancel(job);
    }
    return jobs.length;
  }

  dispose(): void {
    this.cancelAll();
  }

  private armTimeout(job: TrackedJob, timeoutMs: number): void {
    job.timer = this.clock.setTimeout(() => {
      if (job.status !== 'running') return;
      const elapsedMs = Math.max(0, this.clock.now() - job.startedTs);
      this.settle(job.jobId, {
        status: 'timed_out',
        error: `interactive hard SLA exceeded after ${elapsedMs}ms`,
        errorCode: 'SLA_TIMEOUT',
      });
      // Cooperative cancellation: signal the operation before running its cleanup hook.
      this.abortJob(job, 'SLA_TIMEOUT');
      this.notifyCancel(job);
    }, Math.max(0, timeoutMs));
    job.timerArmed = true;
  }

  private settle(jobId: string, patch: JobSettlement): void {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== 'running') return;
    job.status = patch.status;
    if (patch.hasResult) {
      job.result = patch.result;
      job.hasResult = true;
    }
    if (patch.error !== undefined) job.error = patch.error;
    if (patch.errorCode !== undefined) job.errorCode = patch.errorCode;
    job.elapsedMs = Math.max(0, this.clock.now() - job.startedTs);
    this.clearJobTimer(job);
    job.terminalSequence = ++this.nextTerminalSequence;
    this.enforceRetention();
  }

  private clearJobTimer(job: TrackedJob): void {
    if (!job.timerArmed) return;
    this.clock.clearTimeout(job.timer);
    job.timerArmed = false;
    job.timer = undefined;
  }

  private notifyCancel(job: TrackedJob): void {
    if (job.cancelNotified) return;
    job.cancelNotified = true;
    try {
      job.onCancel?.();
    } catch {
      // Best-effort cleanup: a throwing cancel hook must not leak the job/timer.
    }
  }

  /** Abort cooperatively; abort listeners are best-effort and must not leak jobs. */
  private abortJob(job: TrackedJob, reason: string): void {
    const controller = job.abortController;
    if (!controller || controller.signal.aborted) return;
    try {
      controller.abort(reason);
    } catch {
      // Best-effort cancellation: a throwing abort listener must not leak the job.
    }
  }

  /**
   * Enforce bounded terminal retention: evict the oldest terminal jobs only.
   * Running jobs are never evicted by the cap.
   */
  private enforceRetention(): void {
    const maxRetainedJobs = this.maxRetainedJobs;
    if (maxRetainedJobs === undefined) return;
    let terminalCount = 0;
    for (const job of this.jobs.values()) {
      if (job.status !== 'running') terminalCount += 1;
    }
    while (terminalCount > maxRetainedJobs) {
      let oldest: TrackedJob | undefined;
      for (const job of this.jobs.values()) {
        if (job.status === 'running') continue;
        if (oldest === undefined || (job.terminalSequence ?? 0) < (oldest.terminalSequence ?? 0)) {
          oldest = job;
        }
      }
      if (oldest === undefined) break;
      this.jobs.delete(oldest.jobId);
      terminalCount -= 1;
    }
  }

  /** Copy progress, omitting an explicitly-undefined etaMs so snapshots stay stable. */
  private progressSnapshot(progress: BackgroundJobProgress): BackgroundJobProgress {
    const copy = { ...progress };
    if (copy.etaMs === undefined) delete copy.etaMs;
    return copy;
  }

  private toSnapshot(job: TrackedJob): BackgroundJobSnapshot {
    const elapsedMs = job.status === 'running'
      ? Math.max(0, this.clock.now() - job.startedTs)
      : job.elapsedMs;
    return {
      jobId: job.jobId,
      ...(job.label !== undefined ? { label: job.label } : {}),
      status: job.status,
      startedTs: job.startedTs,
      elapsedMs,
      progress: this.progressSnapshot(job.progress),
      ...(job.hasResult ? { result: job.result } : {}),
      ...(job.error !== undefined ? { error: job.error } : {}),
      ...(job.errorCode !== undefined ? { errorCode: job.errorCode } : {}),
    };
  }
}
