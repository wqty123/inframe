import type { Rect, TimestampMs } from '@inframe/core-types';
import {
  DeicticTimeline,
  IdtFixationDetector,
  OneEuroFilter2D,
  type DeicticAttachment,
  type Fixation,
  type GazeSample,
} from './gaze-pipeline.js';

/**
 * ExternalGazeStreamAdapter — thin, source-agnostic intake for external eye trackers.
 *
 * Inframe does NOT implement eye-tracking CV or calibration math in TypeScript.
 * Desktop inference is delegated to a native component (OpenSeeFace ONNX models +
 * ONNX Runtime DirectML inside `native/win-layer1`, or vendor bridges such as Tobii),
 * which must emit the standardized sample shape below. This adapter only:
 *
 *   validate → normalize to screen pixels → OneEuroFilter2D
 *            → IdtFixationDetector → DeicticTimeline (≈200ms Eye-Voice Span)
 *
 * Fail-closed rules:
 * - `screen` pixel dimensions are mandatory; normalized samples are meaningless without them.
 * - Malformed / non-monotonic / low-confidence / high-sigma samples are dropped with a
 *   typed reason and counted — they never enter the filter pipeline.
 * - Lifecycle is an explicit state machine (`idle → starting → running → stopping → stopped`)
 *   with epoch guards so concurrent `start()` calls coalesce, `stop()` during an in-flight
 *   `start()` aborts it (late `connect()` / `subscribe()` results are discarded), and samples
 *   from a previous session can never leak into a new one.
 */

export const EXTERNAL_GAZE_DEFAULT_MIN_CONFIDENCE = 0.65;
export const EXTERNAL_GAZE_DEFAULT_MAX_SIGMA_RATIO = 0.05;

export type ExternalGazeAdapterState = 'idle' | 'starting' | 'running' | 'stopping' | 'stopped';

/** Screen size in physical pixels. */
export type ExternalGazeScreen = { width: number; height: number };

/**
 * Standardized external gaze sample.
 * - `tsMs`: monotonic timestamp in milliseconds (same clock domain as the consumer).
 * - `xNorm` / `yNorm`: normalized screen coordinates in `[0, 1]`.
 * - `confidence`: `[0, 1]`.
 * - `sigmaPx`: standard deviation of the estimate, in screen pixels (`>= 0`).
 */
export type ExternalGazeSample = {
  tsMs: number;
  xNorm: number;
  yNorm: number;
  confidence: number;
  sigmaPx: number;
};

/**
 * Push source (e.g. a native IPC bridge or a device SDK wrapper).
 * `connect()` may reject to signal an unavailable device; `subscribe()` returns an
 * unsubscribe function. Sources must not deliver samples synchronously from inside
 * `subscribe()` — those arrive while the adapter is still `starting` and are dropped.
 */
export type ExternalGazeSource = {
  readonly id: string;
  connect?(): Promise<void> | void;
  subscribe(listener: (sample: ExternalGazeSample) => void): () => void;
};

export type ExternalGazeFilterOptions = {
  minCutoff?: number;
  beta?: number;
  dCutoff?: number;
};

export type ExternalGazeFixationOptions = {
  maxDispersion?: number;
  minDurationMs?: number;
  minConf?: number;
};

export type ExternalGazeStreamAdapterOptions = {
  /** REQUIRED. Screen pixel dimensions used to map normalized coordinates to pixels. */
  screen: ExternalGazeScreen;
  /** Optional push source; when omitted, callers feed samples through `push()`. */
  source?: ExternalGazeSource;
  /** Samples below this confidence are dropped before filtering. Default 0.65. */
  minConfidence?: number;
  /** Samples with `sigmaPx` above this threshold are dropped. Default 5% of the smaller screen side. */
  maxSigmaPx?: number;
  filter?: ExternalGazeFilterOptions;
  fixation?: ExternalGazeFixationOptions;
  /** Eye-Voice Span compensation forwarded to `DeicticTimeline`. Default 200ms. */
  eyeVoiceLeadMs?: number;
};

export type ExternalGazeErrorCode =
  | 'GAZE_ADAPTER_INVALID_SCREEN'
  | 'GAZE_ADAPTER_INVALID_CONFIG'
  | 'GAZE_ADAPTER_START_ABORTED'
  | 'GAZE_ADAPTER_START_FAILED'
  | 'GAZE_ADAPTER_STOPPING'
  | 'GAZE_ADAPTER_BUSY';

export class ExternalGazeStreamError extends Error {
  readonly code: ExternalGazeErrorCode;

  constructor(code: ExternalGazeErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'ExternalGazeStreamError';
    this.code = code;
  }
}

export type ExternalGazeDropReason =
  | 'not_running'
  | 'invalid_sample'
  | 'non_monotonic_timestamp'
  | 'low_confidence'
  | 'high_sigma';

export type ExternalGazeAcceptedSample = {
  accepted: true;
  tsMs: number;
  /** Filtered position in screen pixels. */
  screenPx: { x: number; y: number };
  /** Filtered normalized sample handed to the fixation detector. */
  sample: GazeSample;
  fixation: Fixation | null;
  confidence: number;
  sigmaPx: number;
};

export type ExternalGazeRejectedSample = {
  accepted: false;
  reason: ExternalGazeDropReason;
};

export type ExternalGazePushResult = ExternalGazeAcceptedSample | ExternalGazeRejectedSample;

export type ExternalGazeAdapterStats = {
  acceptedCount: number;
  droppedByReason: Record<ExternalGazeDropReason, number>;
  fixationCount: number;
  lastAcceptedTsMs: number | null;
};

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function validateScreen(screen: unknown): ExternalGazeScreen {
  if (typeof screen !== 'object' || screen === null) {
    throw new ExternalGazeStreamError(
      'GAZE_ADAPTER_INVALID_SCREEN',
      'screen { width, height } in pixels is required',
    );
  }
  const { width, height } = screen as Partial<ExternalGazeScreen>;
  if (!isNonNegativeInteger(width) || !isNonNegativeInteger(height)) {
    throw new ExternalGazeStreamError(
      'GAZE_ADAPTER_INVALID_SCREEN',
      `screen width/height must be positive integers, got ${String(width)}x${String(height)}`,
    );
  }
  return { width, height };
}

function validateSample(raw: unknown): ExternalGazeSample | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { tsMs, xNorm, yNorm, confidence, sigmaPx } = raw as Record<string, unknown>;
  if (!isFiniteNumber(tsMs) || tsMs < 0) return null;
  if (!isFiniteNumber(xNorm) || xNorm < 0 || xNorm > 1) return null;
  if (!isFiniteNumber(yNorm) || yNorm < 0 || yNorm > 1) return null;
  if (!isFiniteNumber(confidence) || confidence < 0 || confidence > 1) return null;
  if (!isFiniteNumber(sigmaPx) || sigmaPx < 0) return null;
  return { tsMs, xNorm, yNorm, confidence, sigmaPx };
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function createEmptyStats(): ExternalGazeAdapterStats {
  return {
    acceptedCount: 0,
    droppedByReason: {
      not_running: 0,
      invalid_sample: 0,
      non_monotonic_timestamp: 0,
      low_confidence: 0,
      high_sigma: 0,
    },
    fixationCount: 0,
    lastAcceptedTsMs: null,
  };
}

export class ExternalGazeStreamAdapter {
  readonly screen: ExternalGazeScreen;
  readonly minConfidence: number;
  readonly maxSigmaPx: number;

  private readonly source?: ExternalGazeSource;
  private readonly filterOptions: Required<ExternalGazeFilterOptions>;
  private readonly fixationOptions: ExternalGazeFixationOptions;
  private readonly eyeVoiceLeadMs: number;

  private currentState: ExternalGazeAdapterState = 'idle';
  private epoch = 0;
  private startPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private unsubscribe: (() => void) | null = null;

  private filter: OneEuroFilter2D;
  private detector: IdtFixationDetector;
  private readonly timeline: DeicticTimeline;
  private lastTsMs: number | null = null;
  private stats: ExternalGazeAdapterStats = createEmptyStats();

  constructor(options: ExternalGazeStreamAdapterOptions) {
    if (typeof options !== 'object' || options === null) {
      throw new ExternalGazeStreamError(
        'GAZE_ADAPTER_INVALID_SCREEN',
        'ExternalGazeStreamAdapter requires an options object with screen { width, height }',
      );
    }
    this.screen = validateScreen(options.screen);

    const minConfidence = options.minConfidence ?? EXTERNAL_GAZE_DEFAULT_MIN_CONFIDENCE;
    if (!isFiniteNumber(minConfidence) || minConfidence < 0 || minConfidence > 1) {
      throw new ExternalGazeStreamError(
        'GAZE_ADAPTER_INVALID_CONFIG',
        `minConfidence must be within [0, 1], got ${String(minConfidence)}`,
      );
    }
    this.minConfidence = minConfidence;

    const defaultMaxSigma =
      Math.max(1, Math.min(this.screen.width, this.screen.height) * EXTERNAL_GAZE_DEFAULT_MAX_SIGMA_RATIO);
    const maxSigmaPx = options.maxSigmaPx ?? defaultMaxSigma;
    if (!isFiniteNumber(maxSigmaPx) || maxSigmaPx <= 0) {
      throw new ExternalGazeStreamError(
        'GAZE_ADAPTER_INVALID_CONFIG',
        `maxSigmaPx must be a finite positive number, got ${String(maxSigmaPx)}`,
      );
    }
    this.maxSigmaPx = maxSigmaPx;

    const filter = options.filter ?? {};
    const minCutoff = filter.minCutoff ?? 1.0;
    const beta = filter.beta ?? 0.007;
    const dCutoff = filter.dCutoff ?? 1.0;
    if (!isFiniteNumber(minCutoff) || minCutoff <= 0 || !isFiniteNumber(dCutoff) || dCutoff <= 0
      || !isFiniteNumber(beta) || beta < 0) {
      throw new ExternalGazeStreamError(
        'GAZE_ADAPTER_INVALID_CONFIG',
        `invalid filter options: minCutoff=${String(minCutoff)} beta=${String(beta)} dCutoff=${String(dCutoff)}`,
      );
    }
    this.filterOptions = { minCutoff, beta, dCutoff };

    const fixation = options.fixation ?? {};
    if (fixation.maxDispersion !== undefined && (!isFiniteNumber(fixation.maxDispersion) || fixation.maxDispersion <= 0)) {
      throw new ExternalGazeStreamError(
        'GAZE_ADAPTER_INVALID_CONFIG',
        `fixation.maxDispersion must be > 0, got ${String(fixation.maxDispersion)}`,
      );
    }
    if (fixation.minDurationMs !== undefined && (!isFiniteNumber(fixation.minDurationMs) || fixation.minDurationMs < 0)) {
      throw new ExternalGazeStreamError(
        'GAZE_ADAPTER_INVALID_CONFIG',
        `fixation.minDurationMs must be >= 0, got ${String(fixation.minDurationMs)}`,
      );
    }
    if (
      fixation.minConf !== undefined &&
      (!isFiniteNumber(fixation.minConf) || fixation.minConf < 0 || fixation.minConf > 1)
    ) {
      throw new ExternalGazeStreamError(
        'GAZE_ADAPTER_INVALID_CONFIG',
        `fixation.minConf must be within [0, 1], got ${String(fixation.minConf)}`,
      );
    }
    this.fixationOptions = { ...fixation };

    const eyeVoiceLeadMs = options.eyeVoiceLeadMs ?? 200;
    if (!isFiniteNumber(eyeVoiceLeadMs) || eyeVoiceLeadMs < 0) {
      throw new ExternalGazeStreamError(
        'GAZE_ADAPTER_INVALID_CONFIG',
        `eyeVoiceLeadMs must be >= 0, got ${String(eyeVoiceLeadMs)}`,
      );
    }
    this.eyeVoiceLeadMs = eyeVoiceLeadMs;

    if (options.source !== undefined) {
      const source = options.source;
      if (
        typeof source !== 'object' ||
        source === null ||
        typeof source.id !== 'string' ||
        source.id.length === 0 ||
        typeof source.subscribe !== 'function' ||
        (source.connect !== undefined && typeof source.connect !== 'function')
      ) {
        throw new ExternalGazeStreamError(
          'GAZE_ADAPTER_INVALID_CONFIG',
          'source must provide a non-empty id and a subscribe(listener) function',
        );
      }
      this.source = source;
    }

    this.filter = this.createFilter();
    this.detector = this.createDetector();
    this.timeline = new DeicticTimeline(this.eyeVoiceLeadMs);
  }

  get state(): ExternalGazeAdapterState {
    return this.currentState;
  }

  get isRunning(): boolean {
    return this.currentState === 'running';
  }

  get sourceId(): string | null {
    return this.source?.id ?? null;
  }

  /**
   * Transitions `idle`/`stopped` → `starting` → `running`.
   * - While `starting`, concurrent calls return the SAME in-flight promise (no double subscribe).
   * - While `stopping`, calls reject with `GAZE_ADAPTER_STOPPING`.
   * - While `running`, calls resolve immediately (idempotent).
   * - If `stop()` interrupts a pending start, the start promise rejects with
   *   `GAZE_ADAPTER_START_ABORTED` and the late source is never subscribed.
   */
  start(): Promise<void> {
    if (this.currentState === 'running') return Promise.resolve();
    if (this.currentState === 'starting') {
      return this.startPromise ?? Promise.reject(
        new ExternalGazeStreamError('GAZE_ADAPTER_START_ABORTED', 'start() was aborted'),
      );
    }
    if (this.currentState === 'stopping') {
      return Promise.reject(
        new ExternalGazeStreamError('GAZE_ADAPTER_STOPPING', 'cannot start() while stop() is in progress'),
      );
    }
    const epoch = ++this.epoch;
    this.currentState = 'starting';
    this.startPromise = null;
    const promise = this.runStart(epoch);
    this.startPromise = promise;
    return promise;
  }

  private async runStart(epoch: number): Promise<void> {
    try {
      // Yield once so a synchronous stop() right after start() can invalidate this
      // epoch before any device I/O happens, and concurrent start() observes `starting`.
      await Promise.resolve();
      this.assertStartEpoch(epoch);
      const source = this.source;
      if (source) {
        if (source.connect) {
          await source.connect();
          this.assertStartEpoch(epoch);
        }
        const unsubscribe = source.subscribe((sample) => {
          // Late callbacks from an unsubscribed/old session are ignored, never thrown.
          if (this.epoch !== epoch || this.currentState !== 'running') return;
          this.push(sample);
        });
        if (this.epoch !== epoch || this.currentState !== 'starting') {
          try {
            unsubscribe();
          } catch {
            // teardown errors of a stale subscription are intentionally ignored
          }
          throw new ExternalGazeStreamError(
            'GAZE_ADAPTER_START_ABORTED',
            'start() was aborted by stop() while subscribing to the gaze source',
          );
        }
        if (typeof unsubscribe !== 'function') {
          throw new ExternalGazeStreamError(
            'GAZE_ADAPTER_START_FAILED',
            `gaze source ${source.id} subscribe() did not return an unsubscribe function`,
          );
        }
        this.unsubscribe = unsubscribe;
      }
      this.assertStartEpoch(epoch);
      this.currentState = 'running';
    } catch (err) {
      if (this.epoch !== epoch) {
        // stop() took ownership of the state machine: surface the abort, never touch state.
        throw err instanceof ExternalGazeStreamError
          ? err
          : new ExternalGazeStreamError('GAZE_ADAPTER_START_ABORTED', 'start() was aborted by stop()', err);
      }
      this.currentState = 'idle';
      this.detachSubscription();
      this.resetPipeline();
      if (err instanceof ExternalGazeStreamError) throw err;
      const detail = err instanceof Error ? err.message : String(err);
      throw new ExternalGazeStreamError(
        'GAZE_ADAPTER_START_FAILED',
        `gaze source ${this.source?.id ?? 'unknown'} failed to start: ${detail}`,
        err,
      );
    } finally {
      if (this.epoch === epoch) {
        this.startPromise = null;
      }
    }
  }

  private assertStartEpoch(epoch: number): void {
    if (this.epoch !== epoch || this.currentState !== 'starting') {
      throw new ExternalGazeStreamError('GAZE_ADAPTER_START_ABORTED', 'start() was aborted by stop()');
    }
  }

  /**
   * Transitions `starting`/`running` → `stopping` → `stopped`.
   * Detaches the source immediately, waits for a pending `start()` to settle (aborted),
   * detaches anything a late start attached, resets the filter pipeline, and resolves
   * exactly once even if `unsubscribe()` throws or `stop()` is called concurrently.
   */
  stop(): Promise<void> {
    if (this.currentState === 'stopping') {
      return this.stopPromise ?? Promise.resolve();
    }
    if (this.currentState === 'idle' || this.currentState === 'stopped') {
      this.currentState = 'stopped';
      return Promise.resolve();
    }
    // Invalidate any pending start and every callback bound to the old epoch.
    this.epoch += 1;
    this.currentState = 'stopping';
    const pendingStart = this.startPromise;
    const promise = this.runStop(pendingStart);
    this.stopPromise = promise;
    return promise;
  }

  private async runStop(pendingStart: Promise<void> | null): Promise<void> {
    try {
      this.detachSubscription();
      if (pendingStart) {
        try {
          await pendingStart;
        } catch {
          // An aborted or failed start is the expected outcome of stopping mid-start.
        }
      }
      // A start that finished in the same tick may have subscribed just before observing
      // the new epoch; detach once more after it settles.
      this.detachSubscription();
      this.resetPipeline();
    } finally {
      this.startPromise = null;
      this.stopPromise = null;
      this.currentState = 'stopped';
    }
  }

  /**
   * Feeds one standardized sample through the pipeline.
   * Never throws for malformed samples — returns `{ accepted: false, reason }` instead.
   */
  push(raw: ExternalGazeSample): ExternalGazePushResult {
    if (this.currentState !== 'running') {
      return this.reject('not_running');
    }
    const sample = validateSample(raw);
    if (!sample) {
      return this.reject('invalid_sample');
    }
    if (this.lastTsMs !== null && sample.tsMs <= this.lastTsMs) {
      return this.reject('non_monotonic_timestamp');
    }
    if (sample.confidence < this.minConfidence) {
      return this.reject('low_confidence');
    }
    if (sample.sigmaPx > this.maxSigmaPx) {
      return this.reject('high_sigma');
    }

    const px = sample.xNorm * this.screen.width;
    const py = sample.yNorm * this.screen.height;
    const smoothed = this.filter.filter(px, py, sample.tsMs);
    const normalized: GazeSample = {
      x: clamp01(smoothed.x / this.screen.width),
      y: clamp01(smoothed.y / this.screen.height),
      conf: sample.confidence,
      ts: sample.tsMs,
    };
    const fixation = this.detector.push(normalized);
    if (fixation) {
      this.timeline.recordFixation(fixation);
      this.stats.fixationCount += 1;
    }
    this.lastTsMs = sample.tsMs;
    this.stats.acceptedCount += 1;
    this.stats.lastAcceptedTsMs = sample.tsMs;
    return {
      accepted: true,
      tsMs: sample.tsMs,
      screenPx: { x: smoothed.x, y: smoothed.y },
      sample: normalized,
      fixation,
      confidence: sample.confidence,
      sigmaPx: sample.sigmaPx,
    };
  }

  /** Binds a spoken deictic phrase to the gaze fixation ≈`eyeVoiceLeadMs` earlier. */
  bindUtterance(
    phrase: string,
    spokenTs: TimestampMs,
    selectedRegion?: Rect,
  ): DeicticAttachment | null {
    return this.timeline.bindUtterance(phrase, spokenTs, selectedRegion);
  }

  getAttachments(): DeicticAttachment[] {
    return this.timeline.getAttachments();
  }

  getStats(): ExternalGazeAdapterStats {
    return {
      acceptedCount: this.stats.acceptedCount,
      droppedByReason: { ...this.stats.droppedByReason },
      fixationCount: this.stats.fixationCount,
      lastAcceptedTsMs: this.stats.lastAcceptedTsMs,
    };
  }

  /**
   * Clears the filter, fixation detector, timeline and counters. Rejected with
   * `GAZE_ADAPTER_BUSY` while a start/stop transition is in flight.
   */
  reset(): void {
    if (this.currentState === 'starting' || this.currentState === 'stopping') {
      throw new ExternalGazeStreamError(
        'GAZE_ADAPTER_BUSY',
        `cannot reset() while adapter is ${this.currentState}`,
      );
    }
    this.resetPipeline();
    this.timeline.clear();
    this.stats = createEmptyStats();
  }

  private reject(reason: ExternalGazeDropReason): ExternalGazeRejectedSample {
    this.stats.droppedByReason[reason] += 1;
    return { accepted: false, reason };
  }

  private detachSubscription(): void {
    const unsubscribe = this.unsubscribe;
    this.unsubscribe = null;
    if (unsubscribe) {
      try {
        unsubscribe();
      } catch {
        // Source teardown failures must never block stop().
      }
    }
  }

  private resetPipeline(): void {
    this.filter = this.createFilter();
    this.detector = this.createDetector();
    this.lastTsMs = null;
  }

  private createFilter(): OneEuroFilter2D {
    return new OneEuroFilter2D(
      this.filterOptions.minCutoff,
      this.filterOptions.beta,
      this.filterOptions.dCutoff,
    );
  }

  private createDetector(): IdtFixationDetector {
    return new IdtFixationDetector(this.fixationOptions);
  }
}
