import type { GazeAttentionEvidence, TimestampMs } from '@inframe/core-types';
import type { AttentionBus } from './index.js';

/** Tobii Streams SDK delivers 120–250 Hz gaze samples (Tier B). */
export const TOBII_MIN_SAMPLE_RATE_HZ = 120;
export const TOBII_MAX_SAMPLE_RATE_HZ = 250;
export const TOBII_DEFAULT_SAMPLE_RATE_HZ = 120;
/** Hardware gaze uncertainty radius (px) used for `GazeAttentionEvidence.sigmaPx`. */
export const TOBII_DEFAULT_SIGMA_PX = 20;

export type TobiiValidity = 'valid' | 'low_confidence' | 'invalid' | 'outside_tracker';

export type TobiiGazeSampleRaw = {
  /** Host monotonic timestamp in ms (bridge maps the device clock domain). */
  readonly tsMs: TimestampMs;
  /** Normalized screen coordinates in [0,1] (primary display). */
  readonly x: number;
  readonly y: number;
  readonly validity: TobiiValidity;
  readonly pupilDiameterMm?: number;
  readonly eye?: 'both' | 'left' | 'right';
};

export interface TobiiStreamError {
  readonly code: string;
  readonly message: string;
}

export interface TobiiDeviceInfo {
  readonly deviceId: string;
  readonly model?: string;
}

/**
 * Port over the native Tobii Streams SDK bridge (C/C++). The bridge is
 * responsible for eye-tracker discovery, coordinate mapping to normalized
 * [0,1] screen space and translating device timestamps into the host clock.
 */
export interface TobiiStreamsBridgePort {
  start(options: { readonly sampleRateHz: number }): Promise<void> | void;
  stop(): Promise<void> | void;
  onSample(listener: (sample: TobiiGazeSampleRaw) => void): () => void;
  onError?(listener: (error: TobiiStreamError) => void): () => void;
  getDeviceInfo?(): TobiiDeviceInfo;
}

export type TobiiAdapterState = 'idle' | 'running' | 'stopped' | 'disconnected';

export type TobiiAdapterErrorCode =
  | 'TOBII_RATE_UNSUPPORTED'
  | 'TOBII_ALREADY_RUNNING'
  | 'TOBII_START_FAILED'
  | 'TOBII_NOT_RUNNING'
  | 'TOBII_INVALID_OPTIONS';

export class TobiiAdapterError extends Error {
  readonly code: TobiiAdapterErrorCode;

  constructor(code: TobiiAdapterErrorCode, message: string) {
    super(message);
    this.name = 'TobiiAdapterError';
    this.code = code;
  }
}

export interface TobiiHardwareAdapterOptions {
  readonly bridge: TobiiStreamsBridgePort;
  /** Optional AttentionBus that receives `{ t: 'gaze' }` events for accepted samples. */
  readonly bus?: Pick<AttentionBus, 'ingest'>;
  /** Requested sampling rate; must be within 120–250 Hz. Defaults to 120. */
  readonly sampleRateHz?: number;
  /** Samples below this validity-derived confidence are dropped. Defaults to 0.65. */
  readonly minConfidence?: number;
  /** Convert normalized coords to screen pixels for emitted evidence/events when provided. */
  readonly screen?: { readonly width: number; readonly height: number };
  /** Spatial uncertainty radius (px). Defaults to 20px (hardware tier). */
  readonly sigmaPx?: number;
  /** Normalized dwell radius; samples moving further reset the dwell timer. Defaults to 0.01. */
  readonly dwellRadius?: number;
  /** Called on every adapter state transition. */
  readonly onStateChange?: (state: TobiiAdapterState) => void;
  /** Inject a clock for tests; defaults to `Date.now`. */
  readonly now?: () => number;
}

export interface TobiiAdapterStats {
  readonly acceptedSamples: number;
  readonly droppedInvalid: number;
  readonly droppedLowConfidence: number;
  readonly droppedOutOfOrder: number;
  readonly emittedEvents: number;
  readonly measuredHz: number;
  readonly lastSampleTsMs: TimestampMs | null;
}

function validityConfidence(validity: TobiiValidity): number {
  switch (validity) {
    case 'valid':
      return 1;
    case 'low_confidence':
      return 0.5;
    case 'invalid':
    case 'outside_tracker':
    default:
      return 0;
  }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Hardware eye-tracker adapter (Tier B): normalizes Tobii streams into the same
 * `AttentionEvent { t: 'gaze' }` and `GazeAttentionEvidence` shapes the webcam
 * pipeline produces, so downstream fusion is modality-agnostic.
 */
export class TobiiHardwareAdapter {
  readonly sampleRateHz: number;

  private readonly bridge: TobiiStreamsBridgePort;
  private readonly bus: Pick<AttentionBus, 'ingest'> | undefined;
  private readonly minConfidence: number;
  private readonly screen: { readonly width: number; readonly height: number } | undefined;
  private readonly sigmaPx: number;
  private readonly dwellRadius: number;
  private readonly onStateChange: ((state: TobiiAdapterState) => void) | undefined;
  private readonly now: () => number;

  private state: TobiiAdapterState = 'idle';
  private unsubscribeSample: (() => void) | null = null;
  private unsubscribeError: (() => void) | null = null;
  private lastError: TobiiStreamError | null = null;

  private lastAcceptedTsMs: TimestampMs | null = null;
  private lastRawTsMs: TimestampMs | null = null;
  private dwellAnchor: { readonly x: number; readonly y: number } | null = null;
  private dwellStartTs: TimestampMs | null = null;
  private lastEvidence: GazeAttentionEvidence | null = null;

  private acceptedSamples = 0;
  private droppedInvalid = 0;
  private droppedLowConfidence = 0;
  private droppedOutOfOrder = 0;
  private emittedEvents = 0;
  /** Arrival timestamps of recent accepted samples, used for the measured-Hz window. */
  private arrivalWindow: Array<{ readonly tsMs: TimestampMs; readonly arrivedAt: number }> = [];

  constructor(options: TobiiHardwareAdapterOptions) {
    const rate = options.sampleRateHz ?? TOBII_DEFAULT_SAMPLE_RATE_HZ;
    if (!Number.isInteger(rate) || rate < TOBII_MIN_SAMPLE_RATE_HZ || rate > TOBII_MAX_SAMPLE_RATE_HZ) {
      throw new TobiiAdapterError(
        'TOBII_RATE_UNSUPPORTED',
        `Tobii sampling rate ${String(rate)}Hz is outside the supported ${TOBII_MIN_SAMPLE_RATE_HZ}–${TOBII_MAX_SAMPLE_RATE_HZ}Hz range`,
      );
    }
    if (options.minConfidence !== undefined && (!isFiniteNumber(options.minConfidence) || options.minConfidence < 0 || options.minConfidence > 1)) {
      throw new TobiiAdapterError('TOBII_INVALID_OPTIONS', 'minConfidence must be within [0,1]');
    }
    if (options.dwellRadius !== undefined && (!isFiniteNumber(options.dwellRadius) || options.dwellRadius < 0)) {
      throw new TobiiAdapterError('TOBII_INVALID_OPTIONS', 'dwellRadius must be >= 0');
    }
    this.bridge = options.bridge;
    this.bus = options.bus;
    this.sampleRateHz = rate;
    this.minConfidence = options.minConfidence ?? 0.65;
    this.screen = options.screen;
    this.sigmaPx = options.sigmaPx ?? TOBII_DEFAULT_SIGMA_PX;
    this.dwellRadius = options.dwellRadius ?? 0.01;
    this.onStateChange = options.onStateChange;
    this.now = options.now ?? (() => Date.now());
  }

  getState(): TobiiAdapterState {
    return this.state;
  }

  getLastError(): TobiiStreamError | null {
    return this.lastError;
  }

  getDeviceInfo(): TobiiDeviceInfo | null {
    try {
      return this.bridge.getDeviceInfo?.() ?? null;
    } catch {
      return null;
    }
  }

  async start(): Promise<void> {
    if (this.state === 'running') {
      throw new TobiiAdapterError('TOBII_ALREADY_RUNNING', 'TobiiHardwareAdapter is already streaming');
    }
    this.unsubscribeSample = this.bridge.onSample((sample) => this.handleSample(sample));
    this.unsubscribeError = this.bridge.onError?.((error) => this.handleBridgeError(error)) ?? null;
    try {
      await this.bridge.start({ sampleRateHz: this.sampleRateHz });
    } catch (err) {
      this.cleanupSubscriptions();
      this.setState('stopped');
      throw new TobiiAdapterError(
        'TOBII_START_FAILED',
        `Failed to start Tobii streaming: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    this.lastError = null;
    this.lastAcceptedTsMs = null;
    this.lastRawTsMs = null;
    this.dwellAnchor = null;
    this.dwellStartTs = null;
    this.lastEvidence = null;
    this.arrivalWindow = [];
    this.setState('running');
  }

  async stop(): Promise<void> {
    if (this.state !== 'running' && this.state !== 'disconnected') {
      return;
    }
    const wasRunning = this.state === 'running';
    this.cleanupSubscriptions();
    this.lastEvidence = null;
    this.dwellAnchor = null;
    this.dwellStartTs = null;
    this.setState('stopped');
    if (wasRunning) {
      await this.bridge.stop();
    }
  }

  /** Latest gaze evidence in px (or normalized when no `screen` was supplied). */
  currentEvidence(): GazeAttentionEvidence | null {
    return this.lastEvidence;
  }

  getStats(): TobiiAdapterStats {
    return {
      acceptedSamples: this.acceptedSamples,
      droppedInvalid: this.droppedInvalid,
      droppedLowConfidence: this.droppedLowConfidence,
      droppedOutOfOrder: this.droppedOutOfOrder,
      emittedEvents: this.emittedEvents,
      measuredHz: this.measureHz(),
      lastSampleTsMs: this.lastAcceptedTsMs,
    };
  }

  // ---------------------------------------------------------------- Internals

  private handleSample(sample: TobiiGazeSampleRaw): void {
    if (this.state !== 'running') return;

    if (
      !sample ||
      !isFiniteNumber(sample.tsMs) ||
      !isFiniteNumber(sample.x) ||
      !isFiniteNumber(sample.y) ||
      sample.x < 0 ||
      sample.x > 1 ||
      sample.y < 0 ||
      sample.y > 1
    ) {
      this.droppedInvalid += 1;
      this.lastEvidence = null;
      return;
    }
    if (this.lastRawTsMs !== null && sample.tsMs < this.lastRawTsMs) {
      this.droppedOutOfOrder += 1;
      return;
    }
    this.lastRawTsMs = sample.tsMs;

    const confidence = validityConfidence(sample.validity);
    if (confidence <= 0) {
      this.droppedInvalid += 1;
      this.lastEvidence = null;
      this.dwellAnchor = null;
      this.dwellStartTs = null;
      return;
    }
    if (confidence < this.minConfidence) {
      this.droppedLowConfidence += 1;
      this.lastEvidence = null;
      this.dwellAnchor = null;
      this.dwellStartTs = null;
      return;
    }
    if (this.lastAcceptedTsMs !== null && sample.tsMs <= this.lastAcceptedTsMs) {
      // Duplicate timestamp: count as out-of-order and ignore.
      this.droppedOutOfOrder += 1;
      return;
    }

    if (
      this.dwellAnchor === null ||
      this.dwellStartTs === null ||
      Math.hypot(sample.x - this.dwellAnchor.x, sample.y - this.dwellAnchor.y) > this.dwellRadius
    ) {
      this.dwellAnchor = { x: sample.x, y: sample.y };
      this.dwellStartTs = sample.tsMs;
    }
    const dwellMs = Math.max(0, sample.tsMs - (this.dwellStartTs ?? sample.tsMs));

    const scaleX = this.screen ? this.screen.width : 1;
    const scaleY = this.screen ? this.screen.height : 1;
    const evidence: GazeAttentionEvidence = {
      x: sample.x * scaleX,
      y: sample.y * scaleY,
      dwellMs,
      confidence,
      sigmaPx: this.sigmaPx,
    };
    this.lastEvidence = evidence;
    this.lastAcceptedTsMs = sample.tsMs;
    this.acceptedSamples += 1;
    this.arrivalWindow.push({ tsMs: sample.tsMs, arrivedAt: this.now() });
    if (this.arrivalWindow.length > 512) {
      this.arrivalWindow.splice(0, this.arrivalWindow.length - 512);
    }

    if (this.bus) {
      this.bus.ingest({
        t: 'gaze',
        x: evidence.x,
        y: evidence.y,
        dwellMs,
        conf: confidence,
        ts: sample.tsMs,
      });
      this.emittedEvents += 1;
    }
  }

  private handleBridgeError(error: TobiiStreamError): void {
    this.lastError = error;
    if (error.code === 'TOBII_DEVICE_DISCONNECTED') {
      this.cleanupSubscriptions();
      this.lastEvidence = null;
      this.dwellAnchor = null;
      this.dwellStartTs = null;
      this.setState('disconnected');
    }
  }

  private measureHz(): number {
    if (this.arrivalWindow.length < 2) return 0;
    // Use the last 1s of *sample* timestamps (device clock) when available.
    const latest = this.arrivalWindow[this.arrivalWindow.length - 1] as { tsMs: number; arrivedAt: number };
    const cutoff = latest.tsMs - 1000;
    let count = 0;
    let earliest: number | null = null;
    for (let i = this.arrivalWindow.length - 1; i >= 0; i -= 1) {
      const entry = this.arrivalWindow[i] as { tsMs: number; arrivedAt: number };
      if (entry.tsMs < cutoff) break;
      count += 1;
      earliest = entry.tsMs;
    }
    if (count < 2 || earliest === null) return 0;
    const spanMs = latest.tsMs - earliest;
    if (!(spanMs > 0)) return 0;
    return ((count - 1) / spanMs) * 1000;
  }

  private cleanupSubscriptions(): void {
    try {
      this.unsubscribeSample?.();
    } catch {
      // bridge cleanup failure must not block teardown
    }
    try {
      this.unsubscribeError?.();
    } catch {
      // ignore
    }
    this.unsubscribeSample = null;
    this.unsubscribeError = null;
  }

  private setState(state: TobiiAdapterState): void {
    this.state = state;
    this.onStateChange?.(state);
  }
}
