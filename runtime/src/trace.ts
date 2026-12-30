import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Optional per-stage QPC spans for one capture frame, in milliseconds
 * (grab -> copy -> encode -> diff -> publish). Every field is optional so a
 * partial or unavailable observation never has to fabricate a number; callers
 * should omit the whole object when the ticks/frequency cannot be trusted.
 */
export interface QpcStageSpansMs {
  readonly grabCopy?: number;
  readonly copyEncode?: number;
  readonly encodeDiff?: number;
  readonly diffPublish?: number;
  readonly total?: number;
}

export interface LatencyTrace {
  readonly traceId: string;
  readonly frameSeq: number;
  readonly capture_qpc_ms: number;
  /**
   * Optional capture-stage attribution derived from the native five-stage QPC
   * ticks. Omitted unless a caller supplies trustworthy tick/frequency data;
   * `capture_qpc_ms` keeps its original timestamp semantics unchanged.
   */
  qpcStageSpansMs?: QpcStageSpansMs;
  t_capture: number;
  t_prefill: number;
  t_decode: number;
  t_dispatch: number;
  t_app: number;
  fresh_prefill_tokens: number;
  cached_prefill_tokens: number;
  readonly createdTs: number;
  updatedTs: number;
  complete: boolean;
}

export interface ModelTimingHint {
  readonly t_prefill?: number;
  readonly t_decode?: number;
  readonly fresh_prefill_tokens?: number;
  readonly cached_prefill_tokens?: number;
}

/** Descriptive stats for one QPC stage over the recent trace window. */
export interface QpcStageSampleSummary {
  readonly count: number;
  readonly min: number;
  readonly median: number;
  readonly p95: number;
  readonly max: number;
}

/** Result of `InteractionTraceRecorder.summarizeRecent(limit)` (read-only). */
export interface RecentQpcSummary {
  /** Traces inspected: newest min(limit, MAX_TRACES). */
  readonly traceCount: number;
  /** Traces that supplied at least one finite `qpcStageSpansMs` stage. */
  readonly qpcTraceCount: number;
  readonly completeCount: number;
  /** Per-stage aggregates; `null` when no trace in the window supplied that stage. */
  readonly stages: Readonly<Record<keyof QpcStageSpansMs, QpcStageSampleSummary | null>>;
}

const MAX_TRACES = 128;
const MAX_PINNED_INTERACTIONS = 128;
const QPC_STAGE_KEYS = ['grabCopy', 'copyEncode', 'encodeDiff', 'diffPublish', 'total'] as const;
const DEFAULT_RECENT_TRACE_LIMIT = 32;

/** Deterministic limit: 0/negative -> empty, NaN -> default, +Infinity -> capped, fractions floor. */
function normalizeRecentLimit(limit: number): number {
  if (typeof limit !== 'number' || Number.isNaN(limit)) return DEFAULT_RECENT_TRACE_LIMIT;
  if (limit <= 0) return 0;
  return Math.min(Math.floor(limit), MAX_TRACES);
}

function finiteNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Copy only trustworthy QPC stage durations: finite, non-negative numbers. */
function sanitizeQpcStageSpansMs(spans: unknown): QpcStageSpansMs | undefined {
  if (spans === null || typeof spans !== 'object' || Array.isArray(spans)) return undefined;
  const sanitized: Record<string, number> = {};
  const source = spans as Record<string, unknown>;
  for (const key of QPC_STAGE_KEYS) {
    const value = finiteNonNegativeNumber(source[key]);
    if (value !== undefined) sanitized[key] = value;
  }
  return Object.keys(sanitized).length > 0 ? sanitized as QpcStageSpansMs : undefined;
}

/** Shallow trace copy, also copying the mutable qpcStageSpansMs sub-object. */
function cloneLatencyTrace(trace: LatencyTrace): LatencyTrace {
  const qpcStageSpansMs = trace.qpcStageSpansMs;
  return {
    ...trace,
    ...(qpcStageSpansMs !== undefined ? { qpcStageSpansMs: { ...qpcStageSpansMs } } : {}),
  };
}

/** Internal backing for qpcStageSpansMs; getters hand out fresh shallow copies only. */
const qpcStageSpansByTrace = new WeakMap<LatencyTrace, QpcStageSpansMs>();

function attachQpcStageSpansMs(trace: LatencyTrace, spans: QpcStageSpansMs): void {
  qpcStageSpansByTrace.set(trace, spans);
  if (Object.prototype.hasOwnProperty.call(trace, 'qpcStageSpansMs')) return;
  Object.defineProperty(trace, 'qpcStageSpansMs', {
    enumerable: true,
    configurable: true,
    get(): QpcStageSpansMs | undefined {
      const current = qpcStageSpansByTrace.get(trace);
      return current === undefined ? undefined : { ...current };
    },
    set(value: QpcStageSpansMs | undefined): void {
      const sanitized = sanitizeQpcStageSpansMs(value);
      if (sanitized === undefined) {
        qpcStageSpansByTrace.delete(trace);
        delete (trace as { qpcStageSpansMs?: QpcStageSpansMs }).qpcStageSpansMs;
      } else {
        qpcStageSpansByTrace.set(trace, sanitized);
      }
    },
  });
}

/** Async-local interaction binding for concurrent tool calls (issue #105/#121). */
interface InteractionContext {
  readonly recorder: InteractionTraceRecorder;
  readonly interactionId: string;
}
const interactionContext = new AsyncLocalStorage<InteractionContext>();

/**
 * Monotonic clock for trace timestamps (issue #105/#121). We anchor `performance.now()`
 * (hrtime fallback) to the wall clock once at module load so trace timestamps are
 * immune to NTP/manual clock jumps while remaining comparable with the wall-clock
 * `sinceTs` watermarks that MCP callers pass to `observe`.
 */
const rawMonotonicNow = typeof performance !== 'undefined' && typeof performance.now === 'function'
  ? () => performance.now()
  : () => Number(process.hrtime.bigint()) / 1_000_000;
const MONOTONIC_EPOCH_OFFSET_MS = Date.now() - rawMonotonicNow();

export function monotonicNowMs(): number {
  return MONOTONIC_EPOCH_OFFSET_MS + rawMonotonicNow();
}

function summarizeQpcStage(values: readonly number[]): QpcStageSampleSummary | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 0
    ? (sorted[middle - 1]! + sorted[middle]!) / 2
    : sorted[middle]!;
  // Nearest-rank p95: index ceil(0.95 * n) - 1 (same convention as attention's quantile).
  const p95Index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  return {
    count: sorted.length,
    min: sorted[0]!,
    median,
    p95: sorted[p95Index]!,
    max: sorted[sorted.length - 1]!,
  };
}

/**
 * Per-frame latency attribution store. Native capture supplies capture_qpc_ms; MCP
 * clients may optionally annotate model prefill/decode/token splits; the connector
 * fills dispatch and next-frame app-response latency. Values are monotonic ms.
 *
 * Interaction pinning is indexed by trace/interaction id (issue #105): concurrent
 * interactions never overwrite each other's single slot, and annotations without a
 * live pin are dropped instead of being written onto an unrelated newer frame.
 */
export class InteractionTraceRecorder {
  private readonly traces: LatencyTrace[] = [];
  private readonly tracesById = new Map<string, LatencyTrace>();
  private readonly traceIdByFrame = new Map<number, string>();
  private readonly interactionTraceIds = new Map<string, string>();
  private currentFrameSeq = -1;
  private nextId = 1;
  private activeInteractionTraceId: string | null = null;

  /**
   * Runs `fn` with `interactionId` pinned for every async continuation started inside
   * (AsyncLocalStorage). Concurrent MCP paint/act calls therefore never resolve each
   * other's dispatch/response timing through the legacy single slot.
   */
  runInInteraction<T>(interactionId: string, fn: () => T): T {
    return interactionContext.run({ recorder: this, interactionId }, fn);
  }

  /** Interaction bound to the current async execution, if any. */
  currentInteractionId(): string | undefined {
    const store = interactionContext.getStore();
    return store?.recorder === this ? store.interactionId : undefined;
  }

  private resolveInteractionId(interactionId?: string): string | undefined {
    return interactionId ?? this.currentInteractionId();
  }

  beginCapture(
    frameSeq: number,
    capture_qpc_ms: number,
    captureMs: number,
    nowTs = monotonicNowMs(),
    qpcStageSpansMs?: QpcStageSpansMs,
  ): LatencyTrace {
    const safeCaptureMs = finiteNonNegativeNumber(captureMs) ?? 0;
    const safeNowTs = finiteNonNegativeNumber(nowTs) ?? monotonicNowMs();
    const safeCaptureQpcMs = finiteNonNegativeNumber(capture_qpc_ms) ?? 0;
    const safeQpcStageSpansMs = sanitizeQpcStageSpansMs(qpcStageSpansMs);
    if (frameSeq === this.currentFrameSeq) {
      const existingId = this.traceIdByFrame.get(frameSeq);
      const existing = existingId ? this.tracesById.get(existingId) : undefined;
      if (existing) {
        existing.t_capture = safeCaptureMs;
        if (safeQpcStageSpansMs !== undefined) attachQpcStageSpansMs(existing, safeQpcStageSpansMs);
        existing.updatedTs = safeNowTs;
        return existing;
      }
    }
    this.currentFrameSeq = frameSeq;
    const trace: LatencyTrace = {
      traceId: `trace:${this.nextId++}`,
      frameSeq,
      capture_qpc_ms: safeCaptureQpcMs,
      t_capture: safeCaptureMs,
      t_prefill: 0,
      t_decode: 0,
      t_dispatch: 0,
      t_app: 0,
      fresh_prefill_tokens: 0,
      cached_prefill_tokens: 0,
      createdTs: safeNowTs,
      updatedTs: safeNowTs,
      complete: false,
    };
    if (safeQpcStageSpansMs !== undefined) attachQpcStageSpansMs(trace, safeQpcStageSpansMs);
    this.traces.push(trace);
    this.tracesById.set(trace.traceId, trace);
    this.traceIdByFrame.set(frameSeq, trace.traceId);
    if (this.traces.length > MAX_TRACES) {
      const evicted = this.traces.splice(0, this.traces.length - MAX_TRACES);
      for (const old of evicted) {
        this.tracesById.delete(old.traceId);
        if (this.traceIdByFrame.get(old.frameSeq) === old.traceId) this.traceIdByFrame.delete(old.frameSeq);
        if (this.activeInteractionTraceId === old.traceId) this.activeInteractionTraceId = null;
        for (const [interactionId, traceId] of this.interactionTraceIds) {
          if (traceId === old.traceId) this.interactionTraceIds.delete(interactionId);
        }
      }
    }
    return trace;
  }

  /**
   * Pins subsequent attribution to the capture frame visible when an interaction
   * started. With an explicit `interactionId`, concurrent callers each hold their own
   * pin (Map-indexed); without one, the legacy single active slot is used.
   */
  beginInteraction(interactionId?: string): boolean {
    const trace = this.latest();
    if (!trace) return false;
    const resolved = this.resolveInteractionId(interactionId);
    if (resolved !== undefined) {
      this.interactionTraceIds.delete(resolved);
      this.interactionTraceIds.set(resolved, trace.traceId);
      if (this.interactionTraceIds.size > MAX_PINNED_INTERACTIONS) {
        const oldest = this.interactionTraceIds.keys().next().value;
        if (oldest !== undefined) this.interactionTraceIds.delete(oldest);
      }
      return true;
    }
    this.activeInteractionTraceId = trace.traceId;
    return true;
  }

  /** Resolve only an explicit/live pin — never fall back to `latest()` (issue #105). */
  private pinnedTrace(interactionId?: string): LatencyTrace | undefined {
    const resolved = this.resolveInteractionId(interactionId);
    if (resolved !== undefined) {
      const traceId = this.interactionTraceIds.get(resolved);
      return traceId ? this.tracesById.get(traceId) : undefined;
    }
    return this.activeInteractionTraceId ? this.tracesById.get(this.activeInteractionTraceId) : undefined;
  }

  private traceStillPinned(traceId: string): boolean {
    for (const pinned of this.interactionTraceIds.values()) {
      if (pinned === traceId) return true;
    }
    return false;
  }

  annotateLatestModelTiming(hint: ModelTimingHint, nowTs = monotonicNowMs(), interactionId?: string): boolean {
    const trace = this.pinnedTrace(interactionId);
    if (!trace || hint === null || typeof hint !== 'object') return false;
    const tPrefill = finiteNonNegativeNumber(hint.t_prefill);
    if (tPrefill !== undefined) trace.t_prefill = tPrefill;
    const tDecode = finiteNonNegativeNumber(hint.t_decode);
    if (tDecode !== undefined) trace.t_decode = tDecode;
    const freshTokens = finiteNonNegativeNumber(hint.fresh_prefill_tokens);
    if (freshTokens !== undefined) trace.fresh_prefill_tokens = freshTokens;
    const cachedTokens = finiteNonNegativeNumber(hint.cached_prefill_tokens);
    if (cachedTokens !== undefined) trace.cached_prefill_tokens = cachedTokens;
    const safeNowTs = finiteNonNegativeNumber(nowTs);
    if (safeNowTs !== undefined) trace.updatedTs = safeNowTs;
    return true;
  }

  recordDispatch(ms: number, nowTs = monotonicNowMs(), interactionId?: string): boolean {
    const trace = this.pinnedTrace(interactionId);
    if (!trace) return false;
    const safeMs = finiteNonNegativeNumber(ms);
    if (safeMs !== undefined) trace.t_dispatch = safeMs;
    const safeNowTs = finiteNonNegativeNumber(nowTs);
    if (safeNowTs !== undefined) trace.updatedTs = safeNowTs;
    return true;
  }

  recordAppResponse(ms: number, nowTs = monotonicNowMs(), interactionId?: string): boolean {
    const resolved = this.resolveInteractionId(interactionId);
    const trace = this.pinnedTrace(resolved);
    if (!trace) return false;
    const safeMs = finiteNonNegativeNumber(ms);
    if (safeMs !== undefined) trace.t_app = safeMs;
    trace.complete = true;
    const safeNowTs = finiteNonNegativeNumber(nowTs);
    if (safeNowTs !== undefined) trace.updatedTs = safeNowTs;
    if (resolved !== undefined) {
      this.interactionTraceIds.delete(resolved);
      if (this.activeInteractionTraceId === trace.traceId && !this.traceStillPinned(trace.traceId)) {
        this.activeInteractionTraceId = null;
      }
    } else if (this.activeInteractionTraceId === trace.traceId) {
      this.activeInteractionTraceId = null;
    }
    return true;
  }

  latest(): LatencyTrace | undefined {
    return this.traces[this.traces.length - 1];
  }

  listRecent(limit = 32): readonly LatencyTrace[] {
    const count = normalizeRecentLimit(limit);
    if (count === 0) return [];
    return this.traces.slice(-Math.min(count, this.traces.length)).map(cloneLatencyTrace);
  }

  /**
   * Read-only, on-demand QPC stage aggregator over the newest `limit` traces.
   * Never mutates the ring / pins / updatedTs and never evicts. Traces without a
   * finite stage value are skipped for that stage (not coerced to zero).
   */
  summarizeRecent(limit = 32): RecentQpcSummary {
    const requested = normalizeRecentLimit(limit);
    const window = requested > 0 ? this.traces.slice(-Math.min(requested, this.traces.length)) : [];
    const valuesByStage: Record<keyof QpcStageSpansMs, number[]> = {
      grabCopy: [], copyEncode: [], encodeDiff: [], diffPublish: [], total: [],
    };
    let qpcTraceCount = 0;
    let completeCount = 0;
    for (const trace of window) {
      if (trace.complete) completeCount += 1;
      const spans = trace.qpcStageSpansMs;
      if (spans === undefined) continue;
      let contributed = false;
      for (const key of QPC_STAGE_KEYS) {
        const value = spans[key];
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
          valuesByStage[key].push(value);
          contributed = true;
        }
      }
      if (contributed) qpcTraceCount += 1;
    }
    const stages = {} as Record<keyof QpcStageSpansMs, QpcStageSampleSummary | null>;
    for (const key of QPC_STAGE_KEYS) stages[key] = summarizeQpcStage(valuesByStage[key]);
    return { traceCount: window.length, qpcTraceCount, completeCount, stages };
  }

  /**
   * Drop the explicit interaction pin for `interactionId` without touching the
   * bounded trace history (e.g. a call ended early / was preempted). Returns true
   * when a pin existed.
   */
  clearInteraction(interactionId: string): boolean {
    return this.interactionTraceIds.delete(interactionId);
  }
}
