import type {
  AttentionSignal,
  AttentionSpotlight,
  DeicticRef,
  DesktopObservationFallback,
  DesktopTextSummary,
  DesktopWindowSummary,
  ExternalGazeSample,
  Fixation,
  FocusFrame,
  Point,
  Rect,
  SceneCandidate,
  ScreenSize,
  SpotlightBudget,
  SpotlightControl,
  SpotlightFocusCenter,
  SpotlightFreeMargin,
  SpotlightFovea,
  SpotlightLandmark,
  SpotlightParafovea,
  SpotlightPeriphery,
  SpotlightText,
  SpotlightWindowHandle,
  SpotlightWindowSkeleton,
  TimestampMs,
  UiEvent,
  UiaDiffFieldChange,
  UiaDiffNode,
  UiaDiffNodeChange,
  UiaStructuralDiff,
  VisualSample,
} from './types.js';
import type { SpatialObject } from './spatial.js';

/**
 * Bounded O(1) ring buffer so 120–250Hz gaze/pointer streams never trigger
 * per-event full-array scans or GC churn.
 */
export class RingBuffer<T> {
  private readonly items: Array<T | undefined>;
  private head = 0;
  private count = 0;

  constructor(readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new Error(`RingBuffer capacity must be a positive integer, got ${capacity}`);
    }
    this.items = new Array<T | undefined>(capacity);
  }

  get size(): number {
    return this.count;
  }

  push(item: T): void {
    const idx = (this.head + this.count) % this.capacity;
    this.items[idx] = item;
    if (this.count < this.capacity) {
      this.count += 1;
    } else {
      this.head = (this.head + 1) % this.capacity;
    }
  }

  pruneWhile(shouldDrop: (item: T) => boolean): number {
    let dropped = 0;
    while (this.count > 0) {
      const oldest = this.items[this.head] as T;
      if (!shouldDrop(oldest)) break;
      this.items[this.head] = undefined;
      this.head = (this.head + 1) % this.capacity;
      this.count -= 1;
      dropped += 1;
    }
    return dropped;
  }

  toArray(): T[] {
    const out: T[] = [];
    for (let i = 0; i < this.count; i += 1) {
      out.push(this.items[(this.head + i) % this.capacity] as T);
    }
    return out;
  }

  clear(): void {
    this.items.fill(undefined);
    this.head = 0;
    this.count = 0;
  }
}

/** Lightweight 1€ low-pass adaptive filter for 2D gaze coordinates. */
export class OneEuroFilter2D {
  private prevX: number | null = null;
  private prevY: number | null = null;
  private prevDx = 0;
  private prevDy = 0;
  private prevTs: TimestampMs | null = null;

  constructor(
    private readonly minCutoff = 1.0,
    private readonly beta = 0.007,
    private readonly dCutoff = 1.0,
  ) {}

  private alpha(cutoff: number, dtSec: number): number {
    const tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau / dtSec);
  }

  filter(x: number, y: number, ts: TimestampMs): Point | null {
    // Fail closed on non-finite coordinates or timestamps: they must never enter
    // the filter state (a single NaN would poison every later filtered sample).
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(ts)) return null;
    if (this.prevX === null || this.prevY === null || this.prevTs === null) {
      this.prevX = x;
      this.prevY = y;
      this.prevDx = 0;
      this.prevDy = 0;
      this.prevTs = ts;
      return { x, y };
    }
    // Zero/negative dt or a rolled-back timestamp: ignore the sample and keep the
    // last stable filtered state instead of resetting or dividing by zero.
    if (ts <= this.prevTs) return null;
    const dtSec = Math.max(1e-4, (ts - this.prevTs) / 1000);
    const ad = this.alpha(this.dCutoff, dtSec);
    const dx = (x - this.prevX) / dtSec;
    const dy = (y - this.prevY) / dtSec;
    this.prevDx = ad * dx + (1 - ad) * this.prevDx;
    this.prevDy = ad * dy + (1 - ad) * this.prevDy;

    const speed = Math.hypot(this.prevDx, this.prevDy);
    const cutoff = this.minCutoff + this.beta * speed;
    const a = this.alpha(cutoff, dtSec);
    const fx = a * x + (1 - a) * this.prevX;
    const fy = a * y + (1 - a) * this.prevY;

    this.prevX = fx;
    this.prevY = fy;
    this.prevTs = ts;
    return { x: fx, y: fy };
  }

  reset(): void {
    this.prevX = null;
    this.prevY = null;
    this.prevDx = 0;
    this.prevDy = 0;
    this.prevTs = null;
  }
}

/** Absolute hard ceiling for the adaptive fixation-dispersion threshold (#132 proposal 5). */
export const IDT_ACI_HARD_MAX_PX = 90;

export interface AdaptiveConformalThresholdOptions {
  /** Long-run coverage target (1 - α). Default 0.9. */
  readonly targetCoverage?: number;
  /** ACI step size γ applied to the miscoverage level. Default 0.01. */
  readonly stepSize?: number;
  /** Bounded window of recent dispersion scores used for the empirical quantile. Default 256. */
  readonly windowSize?: number;
  /** Threshold used before the score window has warmed up. Default 45. */
  readonly initialThresholdPx?: number;
  /** Lower floor for the adaptive threshold. Default 4. */
  readonly minThresholdPx?: number;
  /** Upper bound, itself clamped to the absolute 90 px hard cap. Default 90. */
  readonly maxThresholdPx?: number;
  /** Scores required before the empirical quantile replaces the initial threshold. Default 16. */
  readonly warmupSamples?: number;
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Online conformal (ACI) threshold for a non-negative dispersion score (#132 proposal 5).
 *
 * After each observation the miscoverage level is updated as
 *   α_{t+1} = α_t + γ (α - 1{score > q_t})
 * and q_{t+1} is the empirical (1 - α_{t+1}) quantile of a bounded window of recent
 * scores. A miscovered score pushes α down (higher quantile / wider threshold), a
 * covered score pushes α up. This is the Adaptive Conformal Inference loop, with the
 * quantile clipped to [minThresholdPx, 90px] so noisy gaze can never widen the
 * fixation gate beyond the hard 90 px ceiling.
 */
export class AdaptiveConformalThreshold {
  private readonly alpha: number;
  private readonly stepSize: number;
  private readonly warmupSamples: number;
  private readonly minThresholdPx: number;
  private readonly maxThresholdPx: number;
  private readonly initialThresholdPx: number;
  private readonly scores: RingBuffer<number>;
  private level: number;
  private threshold: number;

  constructor(options: AdaptiveConformalThresholdOptions = {}) {
    const targetCoverage = clampNumber(options.targetCoverage ?? 0.9, 0.5, 0.99);
    this.alpha = 1 - targetCoverage;
    this.stepSize = clampNumber(options.stepSize ?? 0.01, 1e-4, 0.5);
    this.maxThresholdPx = clampNumber(options.maxThresholdPx ?? IDT_ACI_HARD_MAX_PX, 1, IDT_ACI_HARD_MAX_PX);
    this.minThresholdPx = clampNumber(options.minThresholdPx ?? 4, 0, this.maxThresholdPx);
    this.initialThresholdPx = clampNumber(options.initialThresholdPx ?? 45, this.minThresholdPx, this.maxThresholdPx);
    const windowSize = Math.max(1, Math.floor(options.windowSize ?? 256));
    // A warmup longer than the window would never produce a quantile.
    this.warmupSamples = Math.max(1, Math.min(Math.floor(options.warmupSamples ?? 16), windowSize));
    this.scores = new RingBuffer<number>(windowSize);
    this.level = this.alpha;
    this.threshold = this.initialThresholdPx;
  }

  /** Current dispersion threshold in pixels; never above 90. */
  get thresholdPx(): number {
    return this.threshold;
  }

  /** Current conformal quantile level (1 - α_t). */
  get quantileLevel(): number {
    return 1 - this.level;
  }

  /** Number of scores in the bounded calibration window. */
  get sampleCount(): number {
    return this.scores.size;
  }

  /**
   * Record a dispersion score. Callers compare the score with `thresholdPx` BEFORE
   * calling observe; the returned value is the threshold for the next score.
   */
  observe(scorePx: number): number {
    if (!Number.isFinite(scorePx)) return this.threshold;
    const miscoverage = scorePx > this.threshold ? 1 : 0;
    this.level = clampNumber(this.level + this.stepSize * (this.alpha - miscoverage), 0.001, 0.5);
    this.scores.push(scorePx);
    if (this.scores.size >= this.warmupSamples) {
      const sorted = this.scores.toArray().sort((a, b) => a - b);
      const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(this.quantileLevel * sorted.length) - 1));
      this.threshold = clampNumber(sorted[index] ?? this.threshold, this.minThresholdPx, this.maxThresholdPx);
    }
    return this.threshold;
  }

  /** Deterministic reset to the initial level, empty window and initial threshold. */
  reset(): void {
    this.scores.clear();
    this.level = this.alpha;
    this.threshold = this.initialThresholdPx;
  }
}

export interface IdtFixationDetectorOptions extends Omit<AdaptiveConformalThresholdOptions, 'initialThresholdPx'> {
  /**
   * Enable Online Conformal (ACI) adaptation of the dispersion threshold. Default
   * false so existing callers keep the legacy fixed-threshold behavior exactly.
   */
  readonly adaptive?: boolean;
}

/** Dispersion-threshold fixation detector (I-DT) operating in screen pixels. */
export class IdtFixationDetector {
  // Incremental bounding-box + running sums (issue #95/#103): the old detector
  // spread the whole window into a fresh array and rescanned it on every 120-250Hz
  // gaze sample, making fixation detection O(n^2) per fixation.
  private count = 0;
  private minX = 0;
  private maxX = 0;
  private minY = 0;
  private maxY = 0;
  private sumX = 0;
  private sumY = 0;
  private sumConf = 0;
  private firstTs: TimestampMs = 0;
  private lastTs: TimestampMs = 0;
  /** Monotonic high-water timestamp for accepted samples; reset() starts a new epoch. */
  private lastSeenTs: TimestampMs = Number.NEGATIVE_INFINITY;
  private readonly aci: AdaptiveConformalThreshold | null;

  constructor(
    private readonly maxDispersionPx = 45,
    private readonly minDurationMs = 100,
    options: IdtFixationDetectorOptions = {},
  ) {
    this.aci = options.adaptive
      ? new AdaptiveConformalThreshold({
          targetCoverage: options.targetCoverage,
          stepSize: options.stepSize,
          windowSize: options.windowSize,
          minThresholdPx: options.minThresholdPx,
          maxThresholdPx: options.maxThresholdPx,
          warmupSamples: options.warmupSamples,
          initialThresholdPx: maxDispersionPx,
        })
      : null;
  }

  /** Current dispersion gate in pixels (adaptive when enabled, fixed otherwise). */
  get dispersionThresholdPx(): number {
    return this.aci ? this.aci.thresholdPx : this.maxDispersionPx;
  }

  /** True when the ACI adaptive threshold is enabled. */
  get adaptiveThresholdEnabled(): boolean {
    return this.aci !== null;
  }

  push(x: number, y: number, conf: number, ts: TimestampMs): Fixation | null {
    // Fail closed on malformed sample values and out-of-order/duplicate timestamps:
    // leave the in-progress window and ACI calibration state untouched.
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(conf) || !Number.isFinite(ts)) return null;
    if (ts <= this.lastSeenTs) return null;
    this.lastSeenTs = ts;
    if (this.count === 0) {
      this.startWindow(x, y, conf, ts);
      return null;
    }
    const nextMinX = Math.min(this.minX, x);
    const nextMaxX = Math.max(this.maxX, x);
    const nextMinY = Math.min(this.minY, y);
    const nextMaxY = Math.max(this.maxY, y);
    const dispersion = (nextMaxX - nextMinX) + (nextMaxY - nextMinY);
    const accepted = dispersion <= this.dispersionThresholdPx;
    // ACI calibration observes every candidate window dispersion (covered or not) and
    // updates only the fixation gate. Saccade gating (detectCognitiveBlockage) reads
    // the gaze trail independently and is intentionally untouched.
    this.aci?.observe(dispersion);
    if (accepted) {
      this.count += 1;
      this.minX = nextMinX;
      this.maxX = nextMaxX;
      this.minY = nextMinY;
      this.maxY = nextMaxY;
      this.sumX += x;
      this.sumY += y;
      this.sumConf += conf;
      this.lastTs = ts;
      return null;
    }
    const flushed = this.buildFixation();
    this.startWindow(x, y, conf, ts);
    return flushed;
  }

  flush(): Fixation | null {
    const flushed = this.buildFixation();
    this.count = 0;
    return flushed;
  }

  /** Clear the in-progress window and deterministic adaptive calibration state. */
  reset(): void {
    this.count = 0;
    this.lastSeenTs = Number.NEGATIVE_INFINITY;
    this.minX = 0;
    this.maxX = 0;
    this.minY = 0;
    this.maxY = 0;
    this.sumX = 0;
    this.sumY = 0;
    this.sumConf = 0;
    this.firstTs = 0;
    this.lastTs = 0;
    this.aci?.reset();
  }

  private startWindow(x: number, y: number, conf: number, ts: TimestampMs): void {
    this.count = 1;
    this.minX = x;
    this.maxX = x;
    this.minY = y;
    this.maxY = y;
    this.sumX = x;
    this.sumY = y;
    this.sumConf = conf;
    this.firstTs = ts;
    this.lastTs = ts;
  }

  private buildFixation(): Fixation | null {
    if (this.count < 2) return null;
    const durationMs = this.lastTs - this.firstTs;
    if (durationMs < this.minDurationMs) return null;
    return {
      cx: this.sumX / this.count,
      cy: this.sumY / this.count,
      startTs: this.firstTs,
      endTs: this.lastTs,
      durationMs,
      confidence: this.sumConf / this.count,
    };
  }
}

export interface AttentionEngineOptions {
  readonly windowMs?: number;
  readonly maxBufferedSignals?: number;
  readonly eyeVoiceLeadMs?: number;
  readonly minGazeConfidence?: number;
  /** Threshold (ms) for the gaze-free scroll-dwell blockage fallback. Default 2500. */
  readonly scrollBlockageDwellMs?: number;
}

/**
 * Scroll activity channel (#132 proposals 4/5): emitted for wheel/touch/keyboard
 * scrolling. `deltaX`/`deltaY` are optional; a signal with both deltas explicitly
 * set to zero is treated as a no-op and does not reset the scroll-dwell timer.
 */
export interface ScrollAttentionSignal {
  readonly kind: 'scroll';
  readonly ts: TimestampMs;
  readonly deltaX?: number;
  readonly deltaY?: number;
}

/**
 * Scroll-hesitation channel (#132 proposals 4/5): reports how long the viewport
 * has stayed at the same scroll offset. When `dwellMs` is omitted, the engine
 * derives the dwell from the elapsed time since `ts`. Any later scroll activity
 * invalidates the report.
 */
export interface ScrollHesitationAttentionSignal {
  readonly kind: 'scroll_hesitation';
  readonly ts: TimestampMs;
  readonly dwellMs?: number;
}

/**
 * AttentionEngine input union: every existing channel from types.ts plus the
 * gaze-free scroll fallback channels introduced in #132.
 */
export type AttentionSignalInput = AttentionSignal | ScrollAttentionSignal | ScrollHesitationAttentionSignal;

/** Evidence family that produced (or best explained) the blockage result. */
export type CognitiveBlockageSource = 'gaze' | 'scroll' | 'pointer' | 'none';

export interface CognitiveBlockageDetection {
  readonly detected: boolean;
  readonly regressionSaccades: number;
  /** Gaze dwell when gaze is available, otherwise the derived scroll dwell. */
  readonly dwellMs: number;
  readonly source: CognitiveBlockageSource;
  readonly scrollDwellMs: number;
  readonly pointerMicroMovement: boolean;
}

/** Baseline fixed I-DT gate (px) the ACI threshold starts from, when not supplied. */
const ACI_FUSION_BASELINE_GATE_PX = 45;
/** Below this gate-quality score a gaze verdict is treated as unreliable. */
const ACI_FUSION_UNRELIABLE_BELOW = 0.5;

/** Inputs for the pure scroll-hesitation + ACI attention fusion (#132 follow-up). */
export interface ScrollAciFusionInput {
  /** Current gaze/pointer/scroll verdict from `AttentionEngine.detectCognitiveBlockage`. */
  readonly blockage: CognitiveBlockageDetection;
  /**
   * Scroll-hesitation dwell measured independently of the winning blockage source
   * (e.g. `engine.scrollHesitationDwellMs(nowTs)`). The gaze verdict zeroes
   * `blockage.scrollDwellMs`, so the fusion path needs the raw channel value.
   */
  readonly scrollDwellMs: number;
  /** Current ACI dispersion threshold (`IdtFixationDetector.dispersionThresholdPx`). */
  readonly adaptiveThresholdPx: number;
  /** Baseline fixed gate the ACI threshold started from. Default 45 px. */
  readonly baselineThresholdPx?: number;
  /** Scroll dwell that counts as hesitation evidence (ms). Default 2500. */
  readonly scrollBlockageDwellMs?: number;
}

/** Fused scroll-hesitation + ACI guidance (#132 follow-up). All values are bounded. */
export interface ScrollAciFusionSignal {
  readonly detected: boolean;
  readonly source: CognitiveBlockageSource;
  /**
   * 0..1 reliability of the current ACI fixation gate: 1 while the adaptive
   * threshold is at or below the baseline gate, fading to 0 at the 90 px cap.
   */
  readonly gazeGateQuality: number;
  /** 0..1 normalization of scroll dwell against the hesitation threshold. */
  readonly scrollWeight: number;
  /** 0..1 hint priority: converging evidence raises it, an unreliable ACI gate lowers gaze weight. */
  readonly priority: number;
  /** True when scroll hesitation overrode a negative gaze verdict with an unreliable ACI gate. */
  readonly scrollPromoted: boolean;
}

/**
 * Pure scroll-hesitation + ACI fusion (#132 follow-up). It never mutates engine
 * state and never touches the existing `detectCognitiveBlockage` verdict, so the
 * legacy gaze/scroll precedence and the fixed I-DT gate stay bit-for-bit stable.
 *
 * Rules:
 * - `gazeGateQuality` is 1 at/below the baseline gate and 0 at the 90 px ACI cap.
 * - A negative gaze verdict is *not* overridden while the ACI gate is reliable.
 *   Once the gate has widened past the midpoint of [baseline, 90] the gaze gate
 *   is treated as unreliable and sustained scroll hesitation promotes the verdict
 *   to source `scroll` (the gaze-free fallback).
 * - Priority sums independent channel evidence (gaze weighted by gate quality,
 *   scroll hesitation, pointer micro-movement) and is 0 when nothing is detected.
 */
export function fuseScrollHesitationWithAci(input: ScrollAciFusionInput): ScrollAciFusionSignal {
  const baseline = input.baselineThresholdPx !== undefined
    && Number.isFinite(input.baselineThresholdPx)
    && input.baselineThresholdPx > 0
    ? clampNumber(input.baselineThresholdPx, 1, IDT_ACI_HARD_MAX_PX)
    : ACI_FUSION_BASELINE_GATE_PX;
  const gate = Number.isFinite(input.adaptiveThresholdPx)
    ? clampNumber(input.adaptiveThresholdPx, 0, IDT_ACI_HARD_MAX_PX)
    : baseline;
  const gazeGateQuality = gate <= baseline
    ? 1
    : gate >= IDT_ACI_HARD_MAX_PX || baseline >= IDT_ACI_HARD_MAX_PX
      ? 0
      : clampNumber(1 - (gate - baseline) / (IDT_ACI_HARD_MAX_PX - baseline), 0, 1);
  const dwellThreshold = input.scrollBlockageDwellMs !== undefined
    && Number.isFinite(input.scrollBlockageDwellMs)
    && input.scrollBlockageDwellMs > 0
    ? input.scrollBlockageDwellMs
    : DEFAULT_SCROLL_BLOCKAGE_DWELL_MS;
  const rawDwell = Number.isFinite(input.scrollDwellMs) ? Math.max(0, input.scrollDwellMs) : 0;
  const scrollWeight = clampNumber(rawDwell / dwellThreshold, 0, 1);
  const scrollHesitation = scrollWeight >= 1;
  const gazeSource = input.blockage.source === 'gaze';
  const gazeDetected = gazeSource && input.blockage.detected;
  const scrollFallback = !input.blockage.detected
    && scrollHesitation
    && (!gazeSource || gazeGateQuality < ACI_FUSION_UNRELIABLE_BELOW);
  const scrollPromoted = scrollFallback && gazeSource;
  const detected = input.blockage.detected || scrollFallback;
  const source: CognitiveBlockageSource = scrollFallback ? 'scroll' : input.blockage.source;
  const evidence: number[] = [];
  if (gazeDetected) evidence.push(0.5 + 0.5 * gazeGateQuality);
  if (scrollHesitation) evidence.push(0.75);
  if (input.blockage.pointerMicroMovement) evidence.push(0.75);
  const summed = evidence.reduce((sum, value) => sum + value, 0);
  const priority = detected ? clampNumber(Math.max(0.5, summed), 0, 1) : 0;
  return { detected, source, gazeGateQuality, scrollWeight, priority, scrollPromoted };
}

// Gaze path constants (unchanged since #66/#78/#95).
const GAZE_BLOCKAGE_WINDOW_MS = 2_000;
const GAZE_BLOCKAGE_DWELL_MS = 2_500;
// Gaze-free fallback (#132): secondary evidence for no-camera / weak-light use.
const DEFAULT_SCROLL_BLOCKAGE_DWELL_MS = 2_500;
/** A last-scroll or hesitation timestamp older than this is no longer evidence. */
const SCROLL_EVIDENCE_TTL_MS = 10_000;
/** Scroll activity within this window suppresses the pointer fallback. */
const SCROLL_ACTIVE_WINDOW_MS = 750;
/** Upper bound for a deictic utterance phrase accepted into the deictic ring. */
export const DEICTIC_PHRASE_MAX_CHARS = 512;
const POINTER_MICRO_LOOKBACK_MS = 3_000;
const POINTER_MICRO_MIN_SPAN_MS = 1_500;
const POINTER_MICRO_MAX_SPREAD_PX = 18;
const POINTER_MICRO_MIN_PATH_PX = 18;
const POINTER_MICRO_MIN_SAMPLES = 4;

function scrollSignalShowsMovement(signal: ScrollAttentionSignal): boolean {
  // A bare {kind:'scroll', ts} still means the user scrolled; only explicit
  // zero deltas (e.g. a wheel event that produced no motion) are a no-op.
  if (signal.deltaX === undefined && signal.deltaY === undefined) return true;
  const dx = signal.deltaX ?? 0;
  const dy = signal.deltaY ?? 0;
  return Number.isFinite(dx) && Number.isFinite(dy) && (dx !== 0 || dy !== 0);
}

/**
 * Unified multimodal attention engine: fuses pointer, external open-source gaze
 * streams, hotkeys, and spoken/typed deictic utterances with O(1) ring buffering.
 */
export class AttentionEngine {
  private readonly windowMs: number;
  private readonly eyeVoiceLeadMs: number;
  private readonly minGazeConfidence: number;
  private readonly scrollBlockageDwellMs: number;
  private readonly signals: RingBuffer<AttentionSignalInput>;
  private readonly fixations = new RingBuffer<Fixation>(128);
  private readonly deicticRefs = new RingBuffer<DeicticRef>(32);
  private readonly pointerSamples = new RingBuffer<{ x: number; y: number; ts: TimestampMs }>(512);

  private lastPointer: { x: number; y: number; ts: TimestampMs } | null = null;
  private lastSelection: { x: number; y: number; ts: TimestampMs } | null = null;
  private lastGaze: { x: number; y: number; confidence: number; sigmaPx: number; dwellMs: number; ts: TimestampMs } | null = null;
  private lastScrollActivityTs: TimestampMs | null = null;
  private lastScrollHesitation: { ts: TimestampMs; dwellMs: number } | null = null;
  /** Newest timestamp observed across ingested signals (expiry guard for late utterances). */
  private latestObservedTs: TimestampMs | null = null;

  constructor(options: AttentionEngineOptions = {}) {
    this.windowMs = options.windowMs ?? 30_000;
    this.eyeVoiceLeadMs = options.eyeVoiceLeadMs ?? 200;
    // Unified confidence gating (issue #66 P0): the ExternalGazeStreamAdapter admits
    // samples at >= 0.18 because real webcam gaze quality scores sit at 0.2-0.4 in
    // ordinary lighting. The engine default must not contradict that upstream decision —
    // silent downstream drops at 0.65 previously ate nearly every valid sample.
    this.minGazeConfidence = options.minGazeConfidence ?? 0.15;
    this.scrollBlockageDwellMs = options.scrollBlockageDwellMs ?? DEFAULT_SCROLL_BLOCKAGE_DWELL_MS;
    this.signals = new RingBuffer<AttentionSignalInput>(options.maxBufferedSignals ?? 4096);
  }

  ingest(signal: AttentionSignalInput): void {
    const ts = signal.kind === 'utterance' ? signal.spokenTs : signal.ts;
    // Malformed timestamp/coordinate inputs are dropped before they can reach the
    // rings, the focus resolver or the blocker heuristics (no NaN propagation).
    if (!Number.isFinite(ts)) return;
    if (signal.kind === 'pointer' || signal.kind === 'selection') {
      if (!Number.isFinite(signal.x) || !Number.isFinite(signal.y)) return;
    } else if (signal.kind === 'gaze') {
      if (!Number.isFinite(signal.x) || !Number.isFinite(signal.y)
        || !Number.isFinite(signal.confidence) || !Number.isFinite(signal.sigmaPx)
        || !Number.isFinite(signal.dwellMs)) return;
    }
    if (this.latestObservedTs === null || ts > this.latestObservedTs) {
      this.latestObservedTs = ts;
    }
    if (signal.kind === 'pointer') {
      this.lastPointer = { x: signal.x, y: signal.y, ts };
      this.pointerSamples.push({ x: signal.x, y: signal.y, ts });
    } else if (signal.kind === 'selection') {
      this.lastSelection = { x: signal.x, y: signal.y, ts };
    } else if (signal.kind === 'gaze') {
      if (signal.confidence < this.minGazeConfidence) return;
      this.lastGaze = {
        x: signal.x,
        y: signal.y,
        confidence: signal.confidence,
        sigmaPx: signal.sigmaPx,
        dwellMs: signal.dwellMs,
        ts,
      };
    } else if (signal.kind === 'scroll') {
      if (scrollSignalShowsMovement(signal)) this.lastScrollActivityTs = ts;
    } else if (signal.kind === 'scroll_hesitation') {
      const dwellMs = signal.dwellMs;
      this.lastScrollHesitation = {
        ts,
        dwellMs: typeof dwellMs === 'number' && Number.isFinite(dwellMs) ? Math.max(0, dwellMs) : 0,
      };
    } else if (signal.kind === 'utterance') {
      this.bindUtterance(signal.phrase, signal.spokenTs);
    }

    this.signals.push(signal);
    const cutoff = ts - this.windowMs;
    this.signals.pruneWhile((s) => (s.kind === 'utterance' ? s.spokenTs : s.ts) < cutoff);
  }

  recordFixation(fixation: Fixation): void {
    this.fixations.push(fixation);
  }

  bindUtterance(phrase: string, spokenTs: TimestampMs): DeicticRef | null {
    // Expired utterance validation (issue #103/#116): a queued/late ASR revision must
    // not bind to whatever the user has since looked at or moved the pointer to.
    if (!Number.isFinite(spokenTs)) return null;
    if (typeof phrase !== 'string') return null;
    if (phrase.trim().length === 0 || phrase.length > DEICTIC_PHRASE_MAX_CHARS) return null;
    if (this.latestObservedTs !== null && this.latestObservedTs - spokenTs > this.windowMs) return null;
    const targetTs = spokenTs - this.eyeVoiceLeadMs;
    const allFixations = this.fixations.toArray();
    let bestFix: Fixation | undefined;
    let bestDist = Infinity;

    for (const fix of allFixations) {
      const dist = targetTs < fix.startTs ? fix.startTs - targetTs : targetTs > fix.endTs ? targetTs - fix.endTs : 0;
      if (dist <= 600 && dist < bestDist) {
        bestDist = dist;
        bestFix = fix;
      }
    }

    const point = bestFix
      ? { x: bestFix.cx, y: bestFix.cy }
      : this.lastSelection
        ? { x: this.lastSelection.x, y: this.lastSelection.y }
        : this.lastPointer
          ? { x: this.lastPointer.x, y: this.lastPointer.y }
          : this.lastGaze
            ? { x: this.lastGaze.x, y: this.lastGaze.y }
            : null;
    if (!point) return null;

    const ref: DeicticRef = {
      phrase,
      spokenTs,
      targetPoint: point,
      ...(bestFix ? { fixation: bestFix } : {}),
    };
    this.deicticRefs.push(ref);
    return ref;
  }

  resolveFocus(nowTs: TimestampMs, candidates: readonly SceneCandidate[] = []): FocusFrame {
    const cutoff = nowTs - this.windowMs;
    this.signals.pruneWhile((s) => (s.kind === 'utterance' ? s.spokenTs : s.ts) < cutoff);

    const activeGaze = this.lastGaze && nowTs - this.lastGaze.ts <= 2_000 ? this.lastGaze : null;
    const activePointer = this.lastPointer && nowTs - this.lastPointer.ts <= 10_000 ? { x: this.lastPointer.x, y: this.lastPointer.y } : null;
    const activeSelection = this.lastSelection && nowTs - this.lastSelection.ts <= 10_000 ? { x: this.lastSelection.x, y: this.lastSelection.y } : null;

    let bestCandidate: SceneCandidate | null = null;
    let bestScore = -Infinity;
    for (const cand of candidates) {
      const cx = cand.box.x + cand.box.width / 2;
      const cy = cand.box.y + cand.box.height / 2;
      let score = Math.log(Math.max(1e-3, cand.prior ?? 0.5));
      let hasEvidence = false;

      if (activePointer) {
        hasEvidence = true;
        const inside =
          activePointer.x >= cand.box.x &&
          activePointer.x <= cand.box.x + cand.box.width &&
          activePointer.y >= cand.box.y &&
          activePointer.y <= cand.box.y + cand.box.height;
        const dist = Math.hypot(activePointer.x - cx, activePointer.y - cy);
        // Pointer evidence decays with stillness (issue #66 P0): a mouse parked inside a
        // control must not permanently outrank an active, confident gaze elsewhere.
        // Pointer signals only advance their timestamp on movement, so age measures
        // stillness; after ~2-3s without moving, deliberate gaze wins.
        const pointerAgeMs = this.lastPointer ? nowTs - this.lastPointer.ts : 10_000;
        const stillnessDecay = Math.exp(-pointerAgeMs / 1_500);
        // The ENTIRE pointer term decays with stillness (issue #78): decaying only the
        // inside-bonus left the quadratic distance penalty at full strength, so a mouse
        // parked 600px away for 8s still crushed active gaze by 30+ log-odds.
        score += stillnessDecay * (inside ? 4.0 : -(dist * dist) / (2 * 60 * 60));
      }
      if (activeSelection) {
        hasEvidence = true;
        const inside =
          activeSelection.x >= cand.box.x &&
          activeSelection.x <= cand.box.x + cand.box.width &&
          activeSelection.y >= cand.box.y &&
          activeSelection.y <= cand.box.y + cand.box.height;
        const dist = Math.hypot(activeSelection.x - cx, activeSelection.y - cy);
        score += inside ? 5.0 : -(dist * dist) / (2 * 45 * 45);
      }
      if (activeGaze) {
        hasEvidence = true;
        const dist = Math.hypot(activeGaze.x - cx, activeGaze.y - cy);
        const sigma = Math.max(15, activeGaze.sigmaPx);
        // Gaze-first comparable scale (issue #66 P0): gaze evidence is POSITIVE near the
        // fixation point, not capped at zero. A confident on-target gaze (~4.5 * conf)
        // beats a stale pointer once the mouse has been still for a couple of seconds,
        // while a noisy far-off gaze still goes negative.
        score += activeGaze.confidence * (4.5 - (dist * dist) / (2 * sigma * sigma));
      }
      if (hasEvidence && score > bestScore) {
        bestScore = score;
        bestCandidate = cand;
      }
    }

    return {
      ts: nowTs,
      pointer: activePointer,
      selection: activeSelection,
      gaze: activeGaze
        ? {
            x: activeGaze.x,
            y: activeGaze.y,
            confidence: activeGaze.confidence,
            sigmaPx: activeGaze.sigmaPx,
            dwellMs: activeGaze.dwellMs,
          }
        : null,
      resolvedCandidate: bestCandidate,
      deicticRefs: this.deicticRefs.toArray(),
    };
  }

  /** Recent filtered gaze positions in timestamp order, used for ROI warming and gaze pronouns. */
  gazeTrail(windowMs: number, nowTs = Date.now()): ReadonlyArray<{ x: number; y: number; confidence: number; ts: TimestampMs }> {
    return this.signals.toArray()
      .filter((signal): signal is Extract<AttentionSignal, { kind: 'gaze' }> =>
        signal.kind === 'gaze' && nowTs - signal.ts <= windowMs)
      .map((signal) => ({ x: signal.x, y: signal.y, confidence: signal.confidence, ts: signal.ts }));
  }

  /**
   * Deterministic local regression-saccade heuristic. It intentionally uses only the
   * in-memory gaze trail: horizontal direction reversals in a short window indicate
   * rereading/confusion, while long stable dwell is a weaker blockage signal.
   */
  detectCognitiveBlockage(
    nowTs = Date.now(),
    sharedTrail?: ReadonlyArray<{ x: number; y: number; confidence: number; ts: TimestampMs }>,
  ): CognitiveBlockageDetection {
    // Reuse the caller's gaze trail when provided (issue #95): one observe call
    // otherwise materialized the same ring buffer for pronouns and blockage scoring.
    const trail = sharedTrail ?? this.gazeTrail(2_000, nowTs);
    let reversals = 0;
    let previousDirection = 0;
    let previousX: number | undefined;
    let previousY: number | undefined;
    let previousTs: TimestampMs | undefined;
    for (const sample of trail) {
      if (nowTs - sample.ts > 2_000) continue;
      if (previousX !== undefined && previousY !== undefined && previousTs !== undefined) {
        const dt = Math.max(1, sample.ts - previousTs);
        const dx = sample.x - previousX;
        const dy = sample.y - previousY;
        // Ignore tremor/noise; require a meaningful horizontal saccade.
        if (Math.abs(dx) / dt > 0.12 && Math.abs(dx) > 12) {
          const direction = Math.sign(dx);
          // Line-return exclusion (issue #78): normal reading sweeps right, then snaps
          // back left AND DOWN to the next line. That is fluent reading, not cognitive
          // blockage — only same-line re-reads (small backward jump, no downward move)
          // count as regression saccades.
          const isLineReturn = direction < 0 && (dx < -120 || dy > 10);
          if (!isLineReturn && previousDirection !== 0 && direction !== previousDirection) reversals += 1;
          previousDirection = direction;
        }
      }
      previousX = sample.x;
      previousY = sample.y;
      previousTs = sample.ts;
    }
    const recentGaze = (this.lastGaze !== null && nowTs - this.lastGaze.ts <= GAZE_BLOCKAGE_WINDOW_MS)
      || trail.some((sample) => nowTs - sample.ts <= GAZE_BLOCKAGE_WINDOW_MS);
    if (recentGaze) {
      // Gaze path: identical thresholds and semantics to the original heuristic.
      const dwellMs = this.lastGaze && nowTs - this.lastGaze.ts <= GAZE_BLOCKAGE_WINDOW_MS ? this.lastGaze.dwellMs : 0;
      return {
        detected: reversals >= 3 || dwellMs >= GAZE_BLOCKAGE_DWELL_MS,
        regressionSaccades: reversals,
        dwellMs,
        source: 'gaze',
        scrollDwellMs: 0,
        pointerMicroMovement: false,
      };
    }

    // Gaze-free fallback (#132 proposals 4/5): a missing camera, weak light or
    // dropped low-confidence gaze must not silently disable blockage detection.
    // Sustained scroll dwell and pointer micro-movement (jitter without traversal)
    // stand in for the gaze-dwell / regression-saccade evidence.
    const scrollDwellMs = this.computeScrollDwellMs(nowTs);
    const scrollActive = this.lastScrollActivityTs !== null
      && nowTs - this.lastScrollActivityTs >= 0
      && nowTs - this.lastScrollActivityTs <= SCROLL_ACTIVE_WINDOW_MS;
    const pointerMicroMovement = !scrollActive && this.hasPointerMicroMovement(nowTs);
    const scrollDetected = scrollDwellMs >= this.scrollBlockageDwellMs;
    const detected = scrollDetected || pointerMicroMovement;
    return {
      detected,
      regressionSaccades: reversals,
      dwellMs: scrollDwellMs,
      source: detected ? (scrollDetected ? 'scroll' : 'pointer') : scrollDwellMs > 0 ? 'scroll' : 'none',
      scrollDwellMs,
      pointerMicroMovement,
    };
  }

  /**
   * Scroll-hesitation dwell at `nowTs`, independent of whether recent gaze
   * currently wins `detectCognitiveBlockage` (the gaze verdict zeroes its own
   * `scrollDwellMs`). Pure read; exposes the raw channel to fusion callers.
   */
  scrollHesitationDwellMs(nowTs: TimestampMs = Date.now()): number {
    return this.computeScrollDwellMs(nowTs);
  }

  /**
   * Scroll-hesitation + ACI fusion signal (#132 follow-up): combines the existing
   * blockage verdict, the raw scroll-hesitation dwell and the caller's current
   * ACI dispersion threshold (`IdtFixationDetector.dispersionThresholdPx`).
   * Purely additive: it mutates no state and leaves `detectCognitiveBlockage`
   * (and the legacy fixed-gate path) exactly as they were.
   */
  detectAciAttentionFusion(
    nowTs: TimestampMs,
    adaptiveThresholdPx: number,
    options: { readonly baselineThresholdPx?: number; readonly scrollBlockageDwellMs?: number } = {},
  ): ScrollAciFusionSignal {
    return fuseScrollHesitationWithAci({
      blockage: this.detectCognitiveBlockage(nowTs),
      scrollDwellMs: this.computeScrollDwellMs(nowTs),
      adaptiveThresholdPx,
      baselineThresholdPx: options.baselineThresholdPx,
      scrollBlockageDwellMs: options.scrollBlockageDwellMs ?? this.scrollBlockageDwellMs,
    });
  }

  /** Dwell accumulated at the same scroll offset, from explicit hesitation reports and/or the last scroll activity. */
  private computeScrollDwellMs(nowTs: TimestampMs): number {
    let dwellMs = 0;
    const hesitation = this.lastScrollHesitation;
    if (hesitation && nowTs - hesitation.ts >= 0 && nowTs - hesitation.ts <= SCROLL_EVIDENCE_TTL_MS) {
      const invalidatedByScroll = this.lastScrollActivityTs !== null && this.lastScrollActivityTs > hesitation.ts;
      if (!invalidatedByScroll) dwellMs = Math.max(dwellMs, hesitation.dwellMs + Math.max(0, nowTs - hesitation.ts));
    }
    const lastScroll = this.lastScrollActivityTs;
    if (lastScroll !== null) {
      const age = nowTs - lastScroll;
      if (age >= 0 && age <= SCROLL_EVIDENCE_TTL_MS) dwellMs = Math.max(dwellMs, age);
    }
    return dwellMs;
  }

  private hasPointerMicroMovement(nowTs: TimestampMs): boolean {
    const sinceTs = Math.max(nowTs - POINTER_MICRO_LOOKBACK_MS, this.lastScrollActivityTs ?? Number.NEGATIVE_INFINITY);
    const samples = this.pointerSamples.toArray()
      .filter((sample) => sample.ts >= sinceTs && sample.ts <= nowTs)
      .sort((a, b) => a.ts - b.ts);
    if (samples.length < POINTER_MICRO_MIN_SAMPLES) return false;
    const first = samples[0];
    const last = samples[samples.length - 1];
    if (!first || !last || last.ts - first.ts < POINTER_MICRO_MIN_SPAN_MS) return false;
    let minX = first.x;
    let maxX = first.x;
    let minY = first.y;
    let maxY = first.y;
    let pathPx = 0;
    let previous = first;
    for (let i = 1; i < samples.length; i += 1) {
      const sample = samples[i];
      if (!sample) continue;
      pathPx += Math.hypot(sample.x - previous.x, sample.y - previous.y);
      minX = Math.min(minX, sample.x);
      maxX = Math.max(maxX, sample.x);
      minY = Math.min(minY, sample.y);
      maxY = Math.max(maxY, sample.y);
      previous = sample;
    }
    const spreadPx = Math.max(maxX - minX, maxY - minY);
    // Small-area jitter with real path length; purposeful large travel is not a hesitation.
    return spreadPx <= POINTER_MICRO_MAX_SPREAD_PX && pathPx >= POINTER_MICRO_MIN_PATH_PX;
  }

  latestDeicticRef(): DeicticRef | null {
    return this.deicticRefs.toArray().at(-1) ?? null;
  }

  get recentSignalsCount(): number {
    return this.signals.size;
  }

  reset(): void {
    this.signals.clear();
    this.fixations.clear();
    this.deicticRefs.clear();
    this.lastPointer = null;
    this.lastSelection = null;
    this.lastGaze = null;
    this.lastScrollActivityTs = null;
    this.lastScrollHesitation = null;
    this.pointerSamples.clear();
    this.latestObservedTs = null;
  }
}

/* ------------------------------------------------------------------------- *
 * Issue #114 Phase 1 - token-budgeted three-ring Attention Spotlight.
 * Pure and deterministic: the same focus/candidates/objects/budget always
 * produce the same spotlight (no wall-clock or random input is read here).
 * ------------------------------------------------------------------------- */

export const SPOTLIGHT_DEFAULT_TOKEN_BUDGET = 400;
export const SPOTLIGHT_MIN_TOKEN_BUDGET = 80;
export const SPOTLIGHT_FOVEA_RADIUS_PX = 240;
export const SPOTLIGHT_BUDGET_SHARES = { fovea: 0.6, parafovea: 0.25, periphery: 0.15 } as const;

export interface AttentionSpotlightInput {
  readonly focus: FocusFrame;
  readonly candidates: readonly SceneCandidate[];
  readonly spatialObjects?: readonly SpatialObject[];
  readonly visualSamples?: readonly VisualSample[];
  readonly uiEvents?: readonly UiEvent[];
  readonly hwnd?: number;
  readonly tokenBudget?: number;
  readonly windowTitle?: string;
  readonly documentUri?: string;
  readonly page?: number;
  /** When true, fovea text/control entries carry `untrusted: true` *before* budgeting
   * so the hard token budget accounts for the prompt-injection boundary field. */
  readonly untrustedScreenText?: boolean;
  /** #323 bare-observe fallback: bounded top-level desktop window enumeration. */
  readonly desktopWindows?: readonly DesktopWindowSummary[];
  readonly desktopTextSummary?: DesktopTextSummary;
}

/* ------------------------------------------------------------------------- *
 * Issue #323 - bounded, fail-soft bare-observe desktop fallback builders.
 * These helpers are pure so the probe's raw Win32 rows can be sanitized and
 * budgeted deterministically without touching the live desktop in unit tests.
 * ------------------------------------------------------------------------- */

export const BARE_OBSERVE_DESKTOP_WINDOW_LIMIT = 16;
export const BARE_OBSERVE_DESKTOP_TITLE_LIMIT = 120;
export const BARE_OBSERVE_TEXT_SUMMARY_LIMIT = 240;
export const BARE_OBSERVE_DESKTOP_PROBE_BUDGET_MS = 50;

export interface DesktopFallbackBuildOptions {
  readonly maxWindows?: number;
  readonly maxTitleChars?: number;
  readonly maxSummaryChars?: number;
}

function boundedPositiveInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

export function sanitizeDesktopWindowTitle(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxChars);
}

/**
 * Normalize raw Win32 window rows into a bounded, foreground-first list plus a
 * lightweight title summary. Skips empty titles, invalid/non-positive rects,
 * duplicate hwnds and non-finite handles. Input rows never need to be pre-sorted.
 */
export function buildBareObserveDesktopFallback(
  rawWindows: readonly DesktopWindowSummary[],
  options: DesktopFallbackBuildOptions = {},
): DesktopObservationFallback {
  const maxWindows = boundedPositiveInteger(options.maxWindows, BARE_OBSERVE_DESKTOP_WINDOW_LIMIT, 1, 64);
  const maxTitleChars = boundedPositiveInteger(options.maxTitleChars, BARE_OBSERVE_DESKTOP_TITLE_LIMIT, 8, 512);
  const maxSummaryChars = boundedPositiveInteger(options.maxSummaryChars, BARE_OBSERVE_TEXT_SUMMARY_LIMIT, 8, 2048);
  if (!Array.isArray(rawWindows) || rawWindows.length === 0) {
    return { windows: [], textSummary: null };
  }
  const byHwnd = new Map<number, DesktopWindowSummary>();
  for (const raw of rawWindows) {
    if (raw === null || typeof raw !== 'object') continue;
    const hwnd = raw.hwnd;
    if (!Number.isSafeInteger(hwnd) || hwnd <= 0) continue;
    const title = sanitizeDesktopWindowTitle(raw.title, maxTitleChars);
    if (title.length === 0) continue;
    const rect = raw.rect;
    if (rect === null || typeof rect !== 'object') continue;
    if (!finiteNumber(rect.x) || !finiteNumber(rect.y) || !finiteNumber(rect.width) || !finiteNumber(rect.height)) continue;
    if (rect.width <= 0 || rect.height <= 0) continue;
    const normalized: DesktopWindowSummary = {
      hwnd,
      title,
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      foreground: raw.foreground === true,
      ...(finiteNumber(raw.processId) && raw.processId > 0 ? { processId: raw.processId } : {}),
    };
    const existing = byHwnd.get(hwnd);
    if (existing === undefined || (normalized.foreground && !existing.foreground)) byHwnd.set(hwnd, normalized);
  }
  const valid = [...byHwnd.values()];
  if (valid.length === 0) return { windows: [], textSummary: null };
  const ordered = [...valid.filter((window) => window.foreground), ...valid.filter((window) => !window.foreground)];
  const limited = ordered.slice(0, maxWindows);
  const truncated = ordered.length > maxWindows;
  const foreground = limited.find((window) => window.foreground);
  const summaryParts = limited.slice(0, 8).map((window) => (window.foreground ? 'foreground: ' : '') + window.title);
  let summaryText = summaryParts.join(' | ');
  const summaryTruncated = summaryText.length > maxSummaryChars;
  if (summaryTruncated) summaryText = summaryText.slice(0, maxSummaryChars).trimEnd();
  const textSummary: DesktopTextSummary | null = summaryText.length === 0 ? null : {
    source: 'window-titles',
    text: summaryText,
    windowCount: limited.length,
    ...(foreground !== undefined ? { foregroundTitle: foreground.title, foregroundHwnd: foreground.hwnd } : {}),
    ...(summaryTruncated ? { truncated: true as const } : {}),
  };
  return {
    windows: limited,
    textSummary,
    ...(truncated ? { truncated: true as const } : {}),
  };
}

/** Turn bounded desktop window rows into ordinary UIA window SceneCandidates. */
export function bareObserveDesktopWindowCandidates(
  windows: readonly DesktopWindowSummary[],
): SceneCandidate[] {
  const candidates: SceneCandidate[] = [];
  if (!Array.isArray(windows)) return candidates;
  for (const window of windows) {
    if (window === null || typeof window !== 'object') continue;
    if (!Number.isSafeInteger(window.hwnd) || window.hwnd <= 0) continue;
    if (typeof window.title !== 'string' || window.title.length === 0) continue;
    const rect = window.rect;
    if (rect === null || typeof rect !== 'object') continue;
    if (!finiteNumber(rect.x) || !finiteNumber(rect.y)) continue;
    if (!finiteNumber(rect.width) || !finiteNumber(rect.height)) continue;
    if (rect.width <= 0 || rect.height <= 0) continue;
    candidates.push({
      id: 'desktop-window:' + window.hwnd,
      kind: 'uia.window',
      label: window.title,
      box: rect,
    });
  }
  return candidates;
}

/** Spatial Ink anchor carried in spatialInkPrompt/spatialInk.activated UI events. */
export interface SpatialInkAnchor {
  readonly id?: string;
  readonly text?: string;
  readonly x: number;
  readonly y: number;
  readonly tsMs?: number;
}

const NON_ASCII_TEXT = /[^\x00-\x7f]/;
const NON_ASCII_CODE_POINT = /[\uD800-\uDBFF][\uDC00-\uDFFF]|[^\x00-\x7f]/g;

/**
 * Weighted token volume of already-serialized text in quarter-token units:
 * ASCII UTF-16 code units cost 1, non-ASCII code points cost 4 (a surrogate pair
 * is one code point), and 4 units = 1 estimated token (ceil). Regex matching keeps
 * the common all-ASCII path out of per-character JavaScript loops. This is the
 * exact integral quantity behind estimateTextTokens, also used for incremental
 * weighted-cap comparisons without re-stringifying a growing array.
 */
function estimateTextWeight(text: string): number {
  if (!NON_ASCII_TEXT.test(text)) return text.length;
  let weighted = text.length;
  NON_ASCII_CODE_POINT.lastIndex = 0;
  for (let match = NON_ASCII_CODE_POINT.exec(text); match !== null; match = NON_ASCII_CODE_POINT.exec(text)) {
    weighted += 4 - match[0].length;
  }
  return weighted;
}

/** The weighted-units quantity behind estimateTokens for any JSON value. */
function estimateValueWeight(value: unknown): number {
  return estimateTextWeight(typeof value === 'string' ? value : JSON.stringify(value) ?? '');
}

function estimateTextTokens(text: string): number {
  return Math.ceil(estimateTextWeight(text) / 4);
}

/**
 * Deterministic token volume estimator used for spotlight trimming. Counts UTF-16
 * code units of JSON text (strings pass through unchanged): ASCII costs 1 unit, any
 * non-ASCII (e.g. CJK) costs 4 units, and 4 units = 1 estimated token (ceil).
 */
export function estimateTokens(value: unknown): number {
  return estimateTextTokens(typeof value === 'string' ? value : JSON.stringify(value) ?? '');
}

export function normalizeSpotlightBudget(total: number | undefined): number {
  if (total === undefined || !Number.isFinite(total)) return SPOTLIGHT_DEFAULT_TOKEN_BUDGET;
  const rounded = Math.floor(total);
  return Math.max(SPOTLIGHT_MIN_TOKEN_BUDGET, Math.min(10_000, rounded));
}

/** Split a total token budget into the 60% / 25% / 15% ring caps. */
export function splitSpotlightBudget(total: number): SpotlightBudget {
  const normalized = normalizeSpotlightBudget(total);
  const fovea = Math.floor(normalized * SPOTLIGHT_BUDGET_SHARES.fovea);
  const parafovea = Math.floor(normalized * SPOTLIGHT_BUDGET_SHARES.parafovea);
  return { total: normalized, fovea, parafovea, periphery: normalized - fovea - parafovea };
}

const SPOTLIGHT_WINDOW_ROLES: ReadonlySet<string> = new Set(['window', 'document', 'pane']);

interface SpotlightKindInfo {
  readonly role: string | undefined;
  readonly patterns: readonly string[];
  readonly windowContainer: boolean;
}

const SPOTLIGHT_KIND_CACHE_LIMIT = 256;
const SPOTLIGHT_KIND_CACHE = new Map<string, SpotlightKindInfo>();
const NON_UIA_KIND_INFO: SpotlightKindInfo = {
  role: undefined,
  patterns: Object.freeze([]),
  windowContainer: false,
};

/** Per-kind role/pattern/window classification is pure; cache it across observes. */
function spotlightKindInfo(kind: string): SpotlightKindInfo {
  if (!kind.startsWith('uia.')) return NON_UIA_KIND_INFO;
  const cached = SPOTLIGHT_KIND_CACHE.get(kind);
  if (cached !== undefined) return cached;
  const roleText = kind.slice(4).trim().toLowerCase();
  const role = roleText.length > 0 ? roleText : undefined;
  const info: SpotlightKindInfo = {
    role,
    patterns: role === undefined ? EMPTY_SPOTLIGHT_PATTERNS : supportedPatternsFor(role),
    windowContainer: role !== undefined && SPOTLIGHT_WINDOW_ROLES.has(role),
  };
  if (SPOTLIGHT_KIND_CACHE.size >= SPOTLIGHT_KIND_CACHE_LIMIT) SPOTLIGHT_KIND_CACHE.clear();
  SPOTLIGHT_KIND_CACHE.set(kind, info);
  return info;
}

function roleFromKind(kind: string): string | undefined {
  return spotlightKindInfo(kind).role;
}

function isWindowContainerKind(kind: string): boolean {
  return spotlightKindInfo(kind).windowContainer;
}

/**
 * SceneCandidate carries only a UIA control type, not native pattern bits. Pattern
 * support is therefore derived deterministically from the control type; unknown
 * control types are not treated as actionable and report an empty pattern list.
 */
const UIA_ACTION_PATTERNS: Readonly<Record<string, readonly string[]>> = {
  button: ['Invoke'],
  buttonicon: ['Invoke'],
  hyperlink: ['Invoke'],
  edit: ['Value', 'Text'],
  checkbox: ['Toggle'],
  radiobutton: ['SelectionItem'],
  combobox: ['ExpandCollapse', 'Value', 'Selection'],
  listitem: ['SelectionItem', 'Invoke'],
  menuitem: ['Invoke'],
  tabitem: ['SelectionItem'],
  slider: ['RangeValue'],
  spinner: ['RangeValue'],
  treeitem: ['SelectionItem', 'ExpandCollapse'],
  splitbutton: ['Invoke', 'ExpandCollapse'],
  datagrid: ['Grid', 'Selection'],
  dataitem: ['SelectionItem', 'Invoke'],
  tree: ['ExpandCollapse', 'Selection'],
  menu: ['ExpandCollapse'],
  menubar: ['ExpandCollapse'],
  tab: ['SelectionItem'],
  list: ['SelectionItem'],
};

const EMPTY_SPOTLIGHT_PATTERNS: readonly string[] = Object.freeze([]);

function supportedPatternsFor(role: string): readonly string[] {
  return UIA_ACTION_PATTERNS[role] ?? EMPTY_SPOTLIGHT_PATTERNS;
}

function rectArea(rect: Rect): number {
  return Math.max(0, rect.width) * Math.max(0, rect.height);
}

function rectCenter(rect: Rect): Point {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

function pointInRect(rect: Rect, x: number, y: number): boolean {
  return x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height;
}

function distanceToRect(rect: Rect, x: number, y: number): number {
  const dx = Math.max(rect.x - x, 0, x - (rect.x + rect.width));
  const dy = Math.max(rect.y - y, 0, y - (rect.y + rect.height));
  return Math.hypot(dx, dy);
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/**
 * Latest Spatial Ink anchor among the recent uiEvents. Accepts the spatialInkPrompt
 * payload ({anchors:[{id,text,x,y,tsMs}]}) and spatialInk.activated ({id,x,y} in
 * data or top-level). Newest tsMs wins; ties keep the later event.
 */
export function latestSpatialInkAnchor(events: readonly UiEvent[] | undefined): SpatialInkAnchor | undefined {
  if (!events || events.length === 0) return undefined;
  let best: SpatialInkAnchor | undefined;
  let bestTs = -Infinity;
  const consider = (x: unknown, y: unknown, ts: unknown, id: unknown, text: unknown): void => {
    if (!finiteNumber(x) || !finiteNumber(y)) return;
    const stamp = finiteNumber(ts) ? ts : 0;
    if (stamp <= bestTs) return;
    best = {
      x,
      y,
      ...(typeof id === 'string' && id ? { id } : {}),
      ...(typeof text === 'string' && text ? { text } : {}),
      ...(finiteNumber(ts) ? { tsMs: ts } : {}),
    };
    bestTs = stamp;
  };
  for (const event of events) {
    const record = asRecord(event);
    if (!record) continue;
    const data = asRecord(record.data);
    const eventName = typeof record.event === 'string'
      ? record.event
      : data && typeof data.event === 'string' ? data.event : event.action;
    const isPrompt = event.action === 'spatialInkPrompt' || eventName === 'spatialInkPrompt';
    const isActivated = event.action === 'spatialInk.activated' || eventName === 'spatialInk.activated';
    if (isPrompt) {
      const payload = data ?? record;
      const anchors = Array.isArray(payload.anchors) ? payload.anchors : [];
      const fallbackTs = finiteNumber(payload.submittedAtMs) ? payload.submittedAtMs : event.tsMs;
      for (const rawAnchor of anchors) {
        const anchor = asRecord(rawAnchor);
        if (!anchor) continue;
        consider(anchor.x, anchor.y, finiteNumber(anchor.tsMs) ? anchor.tsMs : fallbackTs, anchor.id, anchor.text);
      }
    }
    if (isActivated) {
      const payload = data ?? record;
      consider(
        payload.x ?? record.x,
        payload.y ?? record.y,
        finiteNumber(payload.tsMs) ? payload.tsMs : event.tsMs,
        payload.id ?? record.id,
        payload.text ?? record.text,
      );
    }
  }
  return best;
}

/**
 * Focus priority: Spatial Ink anchor > UIA selection > EyeTrax gaze > pointer hover.
 * When none of those exist the resolved scene candidate's centre is used, else none.
 */
export function selectSpotlightFocus(
  focus: FocusFrame,
  uiEvents?: readonly UiEvent[],
): SpotlightFocusCenter {
  const ink = latestSpatialInkAnchor(uiEvents);
  if (ink) {
    return { priority: 'spatial_ink', x: ink.x, y: ink.y, ...(ink.text ? { text: ink.text } : {}) };
  }
  if (focus.selection) return { priority: 'uia_selection', x: focus.selection.x, y: focus.selection.y };
  if (focus.gaze) return { priority: 'gaze', x: focus.gaze.x, y: focus.gaze.y };
  if (focus.pointer) return { priority: 'pointer', x: focus.pointer.x, y: focus.pointer.y };
  if (focus.resolvedCandidate) {
    const center = rectCenter(focus.resolvedCandidate.box);
    return { priority: 'candidate', x: center.x, y: center.y };
  }
  return { priority: 'none' };
}

interface WindowGroup {
  hwnd: number;
  title?: string;
  app?: string;
  windowBox?: Rect;
}

function processLabelFromObjectId(objectId: string): string | undefined {
  if (!objectId.startsWith('uia:')) return undefined;
  let end = 4;
  while (end < objectId.length) {
    const code = objectId.charCodeAt(end);
    if (code < 48 || code > 57) break;
    end += 1;
  }
  if (end === 4 || objectId.charCodeAt(end) !== 58) return undefined;
  return 'pid:' + objectId.slice(4, end);
}

function groupWindows(objects: readonly SpatialObject[]): WindowGroup[] {
  const byHwnd = new Map<number, WindowGroup>();
  let activeHwnd: number | undefined;
  let activeGroup: WindowGroup | undefined;
  for (const object of objects) {
    if (object.source === 'overlay' || !finiteNumber(object.hwnd)) continue;
    const hwnd = object.hwnd;
    let group = activeGroup;
    if (group === undefined || activeHwnd !== hwnd) {
      group = byHwnd.get(hwnd);
      if (!group) {
        group = { hwnd };
        byHwnd.set(hwnd, group);
      }
      activeHwnd = hwnd;
      activeGroup = group;
    }
    const app = processLabelFromObjectId(object.objectId);
    if (app) group.app = app;
    const kindInfo = spotlightKindInfo(object.kind);
    if ((kindInfo.role === 'window' || kindInfo.role === 'document')
      && /^uia\.(window|document)$/i.test(object.kind)) {
      if (!group.windowBox || rectArea(object.box) > rectArea(group.windowBox)) {
        group.windowBox = object.box;
        group.title = object.label;
      }
    }
  }
  return [...byHwnd.values()].sort((a, b) => a.hwnd - b.hwnd);
}

/**
 * Usable blank left/right page margins inside the focused window: the gap between
 * the window edge and the outermost content candidate. Falls back to the best
 * measured visual sample when there is no window/content geometry yet.
 */
export function computeFreeMargins(
  windowBox: Rect | undefined,
  windowCandidateId: string | undefined,
  candidates: readonly SceneCandidate[],
  visualSamples: readonly VisualSample[],
): SpotlightFreeMargin[] {
  if (windowBox && windowBox.width > 0 && windowBox.height > 0) {
    const content = candidates.filter((candidate) => {
      if (candidate.id === windowCandidateId) return false;
      if (candidate.box.width <= 0 || candidate.box.height <= 0) return false;
      if (isWindowContainerKind(candidate.kind)) return false;
      const center = rectCenter(candidate.box);
      return pointInRect(windowBox, center.x, center.y);
    });
    if (content.length > 0) {
      let leftEdge = Infinity;
      let rightEdge = -Infinity;
      for (const candidate of content) {
        leftEdge = Math.min(leftEdge, candidate.box.x);
        rightEdge = Math.max(rightEdge, candidate.box.x + candidate.box.width);
      }
      const leftWidth = Math.max(0, Math.round(leftEdge - windowBox.x));
      const rightWidth = Math.max(0, Math.round(windowBox.x + windowBox.width - rightEdge));
      const margins: SpotlightFreeMargin[] = [];
      if (leftWidth > 0) {
        margins.push({ side: 'left', x: windowBox.x, y: windowBox.y, width: leftWidth, height: windowBox.height, px: leftWidth });
      }
      if (rightWidth > 0) {
        margins.push({ side: 'right', x: Math.round(rightEdge), y: windowBox.y, width: rightWidth, height: windowBox.height, px: rightWidth });
      }
      return margins;
    }
  }
  let best: VisualSample | undefined;
  for (const sample of visualSamples) {
    if (!(sample.rect.width > 0) || !(sample.rect.height > 0) || !(sample.marginPx > 0)) continue;
    if (!best || sample.marginWhitespaceRatio > best.marginWhitespaceRatio) best = sample;
  }
  if (!best) return [];
  const width = Math.min(best.marginPx, Math.floor(best.rect.width / 2));
  if (!(width > 0)) return [];
  return [
    { side: 'left', x: best.rect.x, y: best.rect.y, width, height: best.rect.height, px: width },
    { side: 'right', x: best.rect.x + best.rect.width - width, y: best.rect.y, width, height: best.rect.height, px: width },
  ];
}

export interface ScenePlacementHints {
  readonly windowBox?: Rect;
  readonly screen?: Rect;
  readonly freeMargins: SpotlightFreeMargin[];
  readonly occupiedRects: Rect[];
}

/**
 * Compact safe/free-region hints used by opt-in newtype.paint placement="auto".
 * Reuses the same window/content classification and computeFreeMargins as the
 * observe spotlight, without building the spotlight envelope or touching its budget.
 */
export function computePlacementHints(
  candidates: readonly SceneCandidate[],
  visualSamples: readonly VisualSample[],
): ScenePlacementHints {
  let windowCandidate: SceneCandidate | undefined;
  for (const candidate of candidates) {
    if (!isWindowContainerKind(candidate.kind) || candidate.box.width <= 0 || candidate.box.height <= 0) continue;
    if (!windowCandidate || rectArea(candidate.box) > rectArea(windowCandidate.box)) windowCandidate = candidate;
  }
  const windowBox = windowCandidate?.box;
  const freeMargins = computeFreeMargins(windowBox, windowCandidate?.id, candidates, visualSamples);
  const occupiedRects: Rect[] = [];
  for (const candidate of candidates) {
    if (candidate.id === windowCandidate?.id) continue;
    if (candidate.box.width > 0 && candidate.box.height > 0) occupiedRects.push(candidate.box);
  }
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  const include = (rect: Rect): void => {
    if (!(rect.width > 0) || !(rect.height > 0)) return;
    minX = Math.min(minX, rect.x); minY = Math.min(minY, rect.y);
    maxX = Math.max(maxX, rect.x + rect.width); maxY = Math.max(maxY, rect.y + rect.height);
  };
  for (const candidate of candidates) include(candidate.box);
  for (const sample of visualSamples) include(sample.rect);
  const screen = Number.isFinite(minX) ? { x: minX, y: minY, width: maxX - minX, height: maxY - minY } : undefined;
  return {
    ...(windowBox ? { windowBox } : {}),
    ...(screen ? { screen } : {}),
    freeMargins,
    occupiedRects: occupiedRects.slice(0, 256),
  };
}

function sortByDistance<T extends { readonly box: Rect; readonly id: string }>(
  items: readonly T[],
  x: number | undefined,
  y: number | undefined,
): T[] {
  // Without a focus point every distance is Infinity and the old comparator
  // returned NaN (all equal), so the stable sort is exactly the input order.
  if (x === undefined || y === undefined) return [...items];
  const distanceOf = (item: T): number =>
    x !== undefined && y !== undefined ? distanceToRect(item.box, x, y) : Number.POSITIVE_INFINITY;
  return [...items].sort((a, b) => {
    const delta = distanceOf(a) - distanceOf(b);
    if (delta !== 0) return delta;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

const EMPTY_FOVEA_WEIGHT = estimateValueWeight({ texts: [], controls: [] });
const EMPTY_PERIPHERY_WEIGHT = estimateValueWeight({ windows: [] });

function fitFovea(
  texts: readonly SpotlightText[],
  controls: readonly SpotlightControl[],
  cap: number,
): { fovea: SpotlightFovea; dropped: boolean } {
  const fovea = { texts: [] as SpotlightText[], controls: [] as SpotlightControl[] };
  let dropped = false;
  const weightedCap = cap * 4;
  let usedWeight = EMPTY_FOVEA_WEIGHT;
  for (const control of controls) {
    const deltaWeight = (fovea.controls.length === 0 ? 0 : 1) + estimateValueWeight(control);
    if (usedWeight + deltaWeight > weightedCap) {
      dropped = true;
      continue;
    }
    fovea.controls.push(control);
    usedWeight += deltaWeight;
  }
  for (const text of texts) {
    const deltaWeight = (fovea.texts.length === 0 ? 0 : 1) + estimateValueWeight(text);
    if (usedWeight + deltaWeight > weightedCap) {
      dropped = true;
      continue;
    }
    fovea.texts.push(text);
    usedWeight += deltaWeight;
  }
  return { fovea, dropped };
}

function fitParafovea(
  template: SpotlightWindowSkeleton,
  margins: readonly SpotlightFreeMargin[],
  landmarks: readonly SpotlightLandmark[],
  cap: number,
): { parafovea: SpotlightParafovea; dropped: boolean } {
  let skeleton: SpotlightWindowSkeleton = { ...template, freeMargins: [] };
  let dropped = false;
  const weightedCap = cap * 4;
  const dropOrder: ReadonlyArray<'documentUri' | 'page' | 'box' | 'app' | 'title' | 'hwnd'> = [
    'documentUri', 'page', 'box', 'app', 'title', 'hwnd',
  ];
  let dropIndex = 0;
  let containerWeight = estimateValueWeight({ window: skeleton, landmarks: [] });
  while (containerWeight > weightedCap && dropIndex < dropOrder.length) {
    const field = dropOrder[dropIndex];
    dropIndex += 1;
    if (field && skeleton[field] !== undefined) {
      const next: Record<string, unknown> = { ...skeleton };
      delete next[field];
      skeleton = next as unknown as SpotlightWindowSkeleton;
      dropped = true;
      containerWeight = estimateValueWeight({ window: skeleton, landmarks: [] });
    }
  }
  let usedWeight = containerWeight;
  const keptMargins: SpotlightFreeMargin[] = [];
  const keptLandmarks: SpotlightLandmark[] = [];
  for (const margin of margins) {
    const deltaWeight = (keptMargins.length === 0 ? 0 : 1) + estimateValueWeight(margin);
    if (usedWeight + deltaWeight > weightedCap) {
      dropped = true;
      continue;
    }
    keptMargins.push(margin);
    usedWeight += deltaWeight;
  }
  for (const landmark of landmarks) {
    const deltaWeight = (keptLandmarks.length === 0 ? 0 : 1) + estimateValueWeight(landmark);
    if (usedWeight + deltaWeight > weightedCap) {
      dropped = true;
      continue;
    }
    keptLandmarks.push(landmark);
    usedWeight += deltaWeight;
  }
  return { parafovea: { window: { ...skeleton, freeMargins: keptMargins }, landmarks: keptLandmarks }, dropped };
}

function fitPeriphery(
  windows: readonly SpotlightWindowHandle[],
  cap: number,
): { periphery: SpotlightPeriphery; dropped: boolean } {
  const kept: SpotlightWindowHandle[] = [];
  let dropped = false;
  const weightedCap = cap * 4;
  let usedWeight = EMPTY_PERIPHERY_WEIGHT;
  for (const window of windows) {
    const deltaWeight = (kept.length === 0 ? 0 : 1) + estimateValueWeight(window);
    if (usedWeight + deltaWeight > weightedCap) {
      dropped = true;
      continue;
    }
    kept.push(window);
    usedWeight += deltaWeight;
  }
  return { periphery: { windows: kept }, dropped };
}

/** Internal structural seam used by the deterministic legacy-oracle test. */
interface SpotlightFitters {
  readonly fitFovea: typeof fitFovea;
  readonly fitParafovea: typeof fitParafovea;
  readonly fitPeriphery: typeof fitPeriphery;
}

const DEFAULT_SPOTLIGHT_FITTERS: SpotlightFitters = { fitFovea, fitParafovea, fitPeriphery };

const SPOTLIGHT_MAX_CANDIDATES = 1024;

/**
 * Bounded, deterministic candidate intake for the three-ring spotlight: duplicate
 * handles are last-wins (same rule as the UIA diff) and the scan stops at 1024
 * unique handles so an oversized node list cannot blow up per-observe work.
 */
function dedupeSpotlightCandidates(candidates: readonly SceneCandidate[]): SceneCandidate[] {
  if (candidates.length === 0) return candidates as SceneCandidate[];
  const byId = new Map<string, SceneCandidate>();
  for (const candidate of candidates) {
    if (byId.size >= SPOTLIGHT_MAX_CANDIDATES) break;
    if (candidate === null || typeof candidate !== 'object') continue;
    if (typeof candidate.id !== 'string' || candidate.id.length === 0) continue;
    if (typeof candidate.kind !== 'string') continue;
    byId.set(candidate.id, candidate);
  }
  return [...byId.values()];
}

/**
 * `fitters` is an optional test seam only; production callers get the weighted
 * incremental fitFovea/fitParafovea/fitPeriphery implementation by default.
 */
export function buildAttentionSpotlight(
  input: AttentionSpotlightInput,
  fitters: SpotlightFitters = DEFAULT_SPOTLIGHT_FITTERS,
): AttentionSpotlight {
  const total = normalizeSpotlightBudget(input.tokenBudget);
  const budget = splitSpotlightBudget(total);
  const candidates = dedupeSpotlightCandidates(input.candidates ?? []);
  const visualSamples = input.visualSamples ?? [];
  const uiEvents = input.uiEvents ?? [];
  const spatialObjects = input.spatialObjects ?? [];
  const center = selectSpotlightFocus(input.focus, uiEvents);
  const groups = groupWindows(spatialObjects);
  const desktopForeground = input.desktopWindows?.find((window) => window.foreground === true)
    ?? input.desktopWindows?.[0];

  let windowCandidate: SceneCandidate | undefined;
  const candidateKindInfos = new Array<SpotlightKindInfo>(candidates.length);
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index] as SceneCandidate;
    const kindInfo = spotlightKindInfo(candidate.kind);
    candidateKindInfos[index] = kindInfo;
    if (!kindInfo.windowContainer) continue;
    if (!windowCandidate || rectArea(candidate.box) > rectArea(windowCandidate.box)) windowCandidate = candidate;
  }
  const mainGroup = input.hwnd !== undefined ? groups.find((group) => group.hwnd === input.hwnd) : undefined;
  const windowBox = desktopForeground?.rect ?? windowCandidate?.box ?? mainGroup?.windowBox;
  const windowTitle = desktopForeground?.title ?? input.windowTitle ?? (windowCandidate ? normalizeUiaLabel(windowCandidate.label) : undefined) ?? mainGroup?.title;
  const windowApp = mainGroup?.app;
  const hwnd = desktopForeground?.hwnd ?? input.hwnd ?? mainGroup?.hwnd;
  const margins = computeFreeMargins(windowBox, windowCandidate?.id, candidates, visualSamples);

  let scopeX = center.x;
  let scopeY = center.y;
  if ((scopeX === undefined || scopeY === undefined) && windowBox) {
    const fallbackCenter = rectCenter(windowBox);
    scopeX = fallbackCenter.x;
    scopeY = fallbackCenter.y;
  }

  const containerBox = input.focus.resolvedCandidate?.box;
  const untrustedFlag = input.untrustedScreenText === true ? { untrusted: true as const } : {};
  const needsCandidateCenter = containerBox !== undefined || windowBox !== undefined;
  const hasFocusPoint = scopeX !== undefined && scopeY !== undefined;
  const texts: SpotlightText[] = [];
  const controls: SpotlightControl[] = [];
  const landmarkPool: Array<{ landmark: SpotlightLandmark; distance: number; prior: number }> = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index] as SceneCandidate;
    const kindInfo = candidateKindInfos[index] as SpotlightKindInfo;
    if (kindInfo.windowContainer) continue;
    const role = kindInfo.role;
    const patterns = kindInfo.patterns;
    const actionable = role !== undefined && patterns.length > 0;
    const distance = scopeX !== undefined && scopeY !== undefined
      ? distanceToRect(candidate.box, scopeX, scopeY)
      : Number.POSITIVE_INFINITY;
    let candidateCenterX = 0;
    let candidateCenterY = 0;
    if (needsCandidateCenter) {
      candidateCenterX = candidate.box.x + candidate.box.width / 2;
      candidateCenterY = candidate.box.y + candidate.box.height / 2;
    }
    const inContainer = containerBox !== undefined
      && pointInRect(containerBox, candidateCenterX, candidateCenterY);
    const inFovea = scopeX !== undefined && scopeY !== undefined
      && (distance <= SPOTLIGHT_FOVEA_RADIUS_PX || inContainer || pointInRect(candidate.box, scopeX, scopeY));
    if (actionable && role !== undefined) {
      if (inFovea) {
        controls.push({
          id: candidate.id,
          role,
          name: normalizeUiaLabel(candidate.label),
          supportedPatterns: patterns,
          box: candidate.box,
          ...untrustedFlag,
        });
      } else if (windowBox === undefined || pointInRect(windowBox, candidateCenterX, candidateCenterY)) {
        // Quiet-window suppression (issue #114): a control outside the focused window
        // stays a one-line periphery handle, never a parafovea landmark. Only the
        // focused window contributes nearby landmarks.
        // Without a focus point the stable sort is a no-op, so only the first five
        // landmark slots can survive the later slice; skip allocating the rest.
        if (hasFocusPoint || landmarkPool.length < 5) {
          landmarkPool.push({
            landmark: { id: candidate.id, role, label: normalizeUiaLabel(candidate.label), box: candidate.box },
            distance,
            prior: candidate.prior ?? 0.5,
          });
        }
      }
      continue;
    }
    if (!inFovea) continue;
    const text = candidate.text ?? (candidate.kind.startsWith('ocr.') ? candidate.label : undefined);
    if (typeof text === 'string' && text.length > 0) {
      texts.push({ id: candidate.id, text, box: candidate.box, ...untrustedFlag });
    }
  }

  if (scopeX !== undefined && scopeY !== undefined && landmarkPool.length > 1) {
    landmarkPool.sort((a, b) => {
      const delta = a.distance - b.distance;
      if (delta !== 0) return delta;
      if (a.prior !== b.prior) return b.prior - a.prior;
      return a.landmark.id < b.landmark.id ? -1 : a.landmark.id > b.landmark.id ? 1 : 0;
    });
  }
  const landmarks = landmarkPool.slice(0, 5).map((entry) => entry.landmark);

  const windowSkeleton: SpotlightWindowSkeleton = {
    ...(hwnd !== undefined ? { hwnd } : {}),
    ...(windowApp ? { app: windowApp } : {}),
    ...(windowTitle ? { title: windowTitle } : {}),
    ...(input.documentUri ? { documentUri: input.documentUri } : {}),
    ...(input.page !== undefined ? { page: input.page } : {}),
    ...(windowBox ? { box: windowBox } : {}),
    freeMargins: [],
  };

  const peripheryCandidates: SpotlightWindowHandle[] = groups
    .filter((group) => group.hwnd !== hwnd)
    .map((group) => ({
      hwnd: group.hwnd,
      app: group.app ?? 'unknown',
      title: group.title ?? '',
      handle: 'win:' + group.hwnd,
    }));

  const fittedFovea = fitters.fitFovea(sortByDistance(texts, scopeX, scopeY), sortByDistance(controls, scopeX, scopeY), budget.fovea);
  const fittedParafovea = fitters.fitParafovea(windowSkeleton, margins, landmarks, budget.parafovea);
  const fittedPeriphery = fitters.fitPeriphery(peripheryCandidates, budget.periphery);

  const keptTexts = [...fittedFovea.fovea.texts];
  const keptControls = [...fittedFovea.fovea.controls];
  let skeletonKept = { ...fittedParafovea.parafovea.window };
  const keptMargins = [...fittedParafovea.parafovea.window.freeMargins];
  const keptLandmarks = [...fittedParafovea.parafovea.landmarks];
  const keptWindows = [...fittedPeriphery.periphery.windows];
  const keptDesktopWindows = input.desktopWindows !== undefined ? [...input.desktopWindows] : [];
  let keptDesktopTextSummary: DesktopTextSummary | undefined = input.desktopTextSummary;
  let trimmed = fittedFovea.dropped || fittedParafovea.dropped || fittedPeriphery.dropped;

  let skeletonDropIndex = 0;
  const skeletonDropOrder: ReadonlyArray<'documentUri' | 'page' | 'box' | 'app' | 'title' | 'hwnd'> = [
    'documentUri', 'page', 'box', 'app', 'title', 'hwnd',
  ];
  const trimOnce = (): boolean => {
    if (keptTexts.length > 0) {
      keptTexts.pop();
      trimmed = true;
      return true;
    }
    if (keptControls.length > 0) {
      keptControls.pop();
      trimmed = true;
      return true;
    }
    if (keptLandmarks.length > 0) {
      keptLandmarks.pop();
      trimmed = true;
      return true;
    }
    if (keptMargins.length > 0) {
      keptMargins.pop();
      trimmed = true;
      return true;
    }
    if (keptWindows.length > 0) {
      keptWindows.pop();
      trimmed = true;
      return true;
    }
    while (skeletonDropIndex < skeletonDropOrder.length) {
      const field = skeletonDropOrder[skeletonDropIndex];
      skeletonDropIndex += 1;
      if (field && skeletonKept[field] !== undefined) {
        const next: Record<string, unknown> = { ...skeletonKept };
        delete next[field];
        skeletonKept = next as unknown as SpotlightWindowSkeleton;
        trimmed = true;
        return true;
      }
    }
    if (keptDesktopWindows.length > 0) {
      keptDesktopWindows.pop();
      trimmed = true;
      return true;
    }
    if (keptDesktopTextSummary !== undefined) {
      keptDesktopTextSummary = undefined;
      trimmed = true;
      return true;
    }
    return false;
  };
  const rebuild = (): AttentionSpotlight => ({
    focus: center,
    budget,
    usedTokens: 0,
    fovea: { texts: [...keptTexts], controls: [...keptControls] },
    parafovea: { window: { ...skeletonKept, freeMargins: [...keptMargins] }, landmarks: [...keptLandmarks] },
    periphery: { windows: [...keptWindows] },
    ...(keptDesktopWindows.length > 0 ? { desktopWindows: [...keptDesktopWindows] } : {}),
    ...(keptDesktopTextSummary !== undefined ? { desktopTextSummary: keptDesktopTextSummary } : {}),
    ...(trimmed ? { truncated: true } : {}),
  });

  let draft = rebuild();
  draft = { ...draft, usedTokens: estimateTokens(draft) };
  let guard = 0;
  while (estimateTokens(draft) > total && guard < 10_000) {
    guard += 1;
    if (!trimOnce()) break;
    draft = rebuild();
    draft = { ...draft, usedTokens: estimateTokens(draft) };
  }
  return draft;
}

/* ------------------------------------------------------------------------- *
 * Issue #114 - UIA structural incremental diff (changed nodes + handles).
 * Operates on the flat UIA scene-candidate snapshot the runtime already holds,
 * keyed by the stable candidate id (the node handle). Only changed nodes are
 * emitted; unchanged nodes cost nothing. Deterministic and pure.
 * ------------------------------------------------------------------------- */

/** Build the compact, handle-keyed UIA snapshot (non-UIA candidates excluded). */
export function buildUiaDiffSnapshot(candidates: readonly SceneCandidate[]): UiaDiffNode[] {
  const nodes: UiaDiffNode[] = [];
  for (const candidate of candidates) {
    // Bounded snapshot: at most 512 UIA nodes (the native observe maxUiaNodes cap).
    if (nodes.length >= UIA_DIFF_MAX_NODES) break;
    if (candidate === null || typeof candidate !== 'object') continue;
    if (typeof candidate.kind !== 'string' || !candidate.kind.startsWith('uia.')) continue;
    if (typeof candidate.id !== 'string') continue;
    nodes.push({
      handle: candidate.id,
      kind: candidate.kind,
      label: normalizeUiaLabel(candidate.label),
      box: candidate.box,
      ...(candidate.text !== undefined ? { text: normalizeUiaLabel(candidate.text) } : {}),
      ...(candidate.prior !== undefined ? { prior: candidate.prior } : {}),
    });
  }
  nodes.sort((a, b) => (a.handle < b.handle ? -1 : a.handle > b.handle ? 1 : 0));
  return nodes;
}

/** Bounded UIA snapshot size (mirrors the native observe `maxUiaNodes: 512` cap). */
export const UIA_DIFF_MAX_NODES = 512;

/** Deterministic label normalization for untrusted/malformed UIA labels. */
function normalizeUiaLabel(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  try { return String(value); } catch { return ''; }
}

const UI_DIFF_TEXT_ENCODER = new TextEncoder();

function jsonByteLength(value: unknown): number {
  const text = JSON.stringify(value) ?? '';
  return NON_ASCII_TEXT.test(text) ? UI_DIFF_TEXT_ENCODER.encode(text).length : text.length;
}

function uiaNodeFieldChanges(before: UiaDiffNode, after: UiaDiffNode): UiaDiffFieldChange[] | undefined {
  let fields: UiaDiffFieldChange[] | undefined;
  if (before.kind !== after.kind) (fields ??= []).push({ field: 'kind', before: before.kind, after: after.kind });
  if (before.label !== after.label) (fields ??= []).push({ field: 'label', before: before.label, after: after.label });
  const boxFields: ReadonlyArray<'x' | 'y' | 'width' | 'height'> = ['x', 'y', 'width', 'height'];
  for (const key of boxFields) {
    if (before.box[key] !== after.box[key]) {
      (fields ??= []).push({ field: 'box.' + key, before: before.box[key], after: after.box[key] });
    }
  }
  if (before.text !== after.text) (fields ??= []).push({ field: 'text', before: before.text, after: after.text });
  if (before.prior !== after.prior) (fields ??= []).push({ field: 'prior', before: before.prior, after: after.prior });
  return fields;
}

/** Map.set kept the last node for a duplicate handle; snapshots are sorted by
 * handle, so that is the last node of the run with the same handle. */
function lastNodePerHandle(nodes: readonly UiaDiffNode[]): UiaDiffNode[] {
  const unique: UiaDiffNode[] = [];
  for (const node of nodes) {
    if (unique.length > 0 && unique[unique.length - 1]!.handle === node.handle) {
      unique[unique.length - 1] = node;
    } else {
      unique.push(node);
    }
  }
  return unique;
}

/**
 * Diff two UIA candidate snapshots. `previous === undefined` is the baseline call:
 * every current node is reported as `added` and `baseline: true` is set. On later
 * calls only added/removed/changed nodes (each with its stable `handle`) are kept.
 * `fullBytes`/`diffBytes` mirror the native UiaDiff envelope so callers can use
 * either source; `compressionRatio` is `diffBytes / fullBytes`.
 */
export function diffUiaSnapshots(
  previous: readonly SceneCandidate[] | undefined,
  current: readonly SceneCandidate[],
): UiaStructuralDiff {
  // buildUiaDiffSnapshot sorts by handle, so walk the two snapshots with cursors
  // instead of materialising Maps, a Set union and another sort for every call.
  const before = lastNodePerHandle(buildUiaDiffSnapshot(previous ?? []));
  const currentNodes = buildUiaDiffSnapshot(current);
  const after = lastNodePerHandle(currentNodes);

  const changes: UiaDiffNodeChange[] = [];
  let unchangedCount = 0;
  let beforeIndex = 0;
  let afterIndex = 0;
  while (beforeIndex < before.length && afterIndex < after.length) {
    const oldNode = before[beforeIndex]!;
    const newNode = after[afterIndex]!;
    if (oldNode.handle < newNode.handle) {
      changes.push({ handle: oldNode.handle, kind: 'removed', node: oldNode });
      beforeIndex += 1;
    } else if (newNode.handle < oldNode.handle) {
      changes.push({ handle: newNode.handle, kind: 'added', node: newNode });
      afterIndex += 1;
    } else {
      const fields = uiaNodeFieldChanges(oldNode, newNode);
      if (fields === undefined) unchangedCount += 1;
      else changes.push({ handle: oldNode.handle, kind: 'changed', fields });
      beforeIndex += 1;
      afterIndex += 1;
    }
  }
  for (; beforeIndex < before.length; beforeIndex += 1) {
    const node = before[beforeIndex]!;
    changes.push({ handle: node.handle, kind: 'removed', node });
  }
  for (; afterIndex < after.length; afterIndex += 1) {
    const node = after[afterIndex]!;
    changes.push({ handle: node.handle, kind: 'added', node });
  }

  // Serialize the current snapshot once for both byte and token accounting; an
  // all-ASCII snapshot also needs no TextEncoder allocation.
  const fullJson = JSON.stringify(currentNodes);
  const fullAscii = !NON_ASCII_TEXT.test(fullJson);
  const fullBytes = fullAscii ? fullJson.length : UI_DIFF_TEXT_ENCODER.encode(fullJson).length;
  const fullTokens = fullAscii ? Math.ceil(fullJson.length / 4) : estimateTokens(fullJson);
  const changeCount = changes.length;
  const nodeCount = currentNodes.length;
  const baseline = previous === undefined;
  const diffTokens = estimateTokens(changes);
  const build = (diffBytes: number): UiaStructuralDiff => ({
    changes,
    changeCount,
    fullBytes,
    diffBytes,
    fullTokens,
    diffTokens,
    compressionRatio: fullBytes === 0 ? (diffBytes === 0 ? 0 : 1) : diffBytes / fullBytes,
    nodeCount,
    unchangedCount,
    ...(baseline ? { baseline: true as const } : {}),
  });
  // diffBytes includes the envelope itself, so iterate until the digit width settles.
  let diffBytes = 0;
  let result = build(diffBytes);
  for (let i = 0; i < 8; i += 1) {
    const measured = jsonByteLength(result);
    if (measured === diffBytes) break;
    diffBytes = measured;
    result = build(diffBytes);
  }
  return result;
}


export interface ExternalGazeStreamAdapterOptions {
  /**
   * Set when the upstream source already performs temporal smoothing and fixation
   * detection (EyeTrax Kalman + EyeTrackLib I-DT). Skips the local OneEuro filter and
   * I-DT detector so the two pipelines never double-filter or double-count (issue #66).
   */
  readonly upstreamProcessed?: boolean;
  readonly engine: AttentionEngine;
  /** Mandatory pixel dimensions so normalized [0,1] samples never leak into pixel space. */
  readonly screen: ScreenSize;
  readonly minConfidence?: number;
  readonly defaultSigmaPx?: number;
  readonly dwellRadiusPx?: number;
  /** Optional ACI adaptive I-DT dispersion threshold (#132 proposal 5); omitted keeps the legacy fixed 45 px gate. */
  readonly adaptiveFixationThreshold?: IdtFixationDetectorOptions;
}

/**
 * Thin sensor-agnostic adapter consuming normalized gaze streams from mature
 * open-source trackers (OpenSeeFace ONNX, EyeTrax, EyeGestures, or hardware bridges).
 */
export class ExternalGazeStreamAdapter {
  private readonly filter = new OneEuroFilter2D();
  private readonly detector: IdtFixationDetector;
  private readonly minConfidence: number;
  private readonly defaultSigmaPx: number;
  private readonly dwellRadiusPx: number;

  private upstreamProcessed = false;
  private lastTs: TimestampMs | null = null;
  private dwellAnchor: Point | null = null;
  private dwellStartTs: TimestampMs | null = null;

  constructor(private readonly options: ExternalGazeStreamAdapterOptions) {
    if (!(options.screen.width > 0) || !(options.screen.height > 0)) {
      throw new Error('ExternalGazeStreamAdapter requires positive screen dimensions in pixels');
    }
    // OpenSeeFace pupil-heatmap peaks are quality scores, not calibrated correctness
    // probabilities. Real webcam frames commonly track coherently around 0.2–0.4 in
    // ordinary lighting; reject only near-loss/blink samples and let sigmaPx carry the
    // remaining uncertainty into candidate scoring.
    this.minConfidence = options.minConfidence ?? 0.18;
    this.defaultSigmaPx = options.defaultSigmaPx ?? 65;
    this.dwellRadiusPx = options.dwellRadiusPx ?? 45;
    this.upstreamProcessed = options.upstreamProcessed ?? false;
    this.detector = new IdtFixationDetector(undefined, undefined, options.adaptiveFixationThreshold);
  }

  pushSample(sample: ExternalGazeSample): boolean {
    if (
      !Number.isFinite(sample.tsMs) ||
      !Number.isFinite(sample.xNorm) ||
      !Number.isFinite(sample.yNorm) ||
      !Number.isFinite(sample.confidence) ||
      sample.xNorm < 0 ||
      sample.xNorm > 1 ||
      sample.yNorm < 0 ||
      sample.yNorm > 1
    ) {
      return false;
    }
    if (this.lastTs !== null && sample.tsMs <= this.lastTs) {
      return false;
    }
    this.lastTs = sample.tsMs;

    if (sample.confidence < this.minConfidence) {
      // Flush in-progress fixation on blink/loss so pre- and post-blink samples never merge.
      const flushed = this.detector.flush();
      if (flushed) this.options.engine.recordFixation(flushed);
      this.dwellAnchor = null;
      this.dwellStartTs = null;
      return false;
    }

    // Virtual-desktop origin offset (issue #78): monitors left/above the primary live at
    // negative virtual coordinates, so normalized gaze must be translated by the origin
    // or every sample on multi-monitor layouts lands displaced.
    const pxX = (this.options.screen.originX ?? 0) + sample.xNorm * this.options.screen.width;
    const pxY = (this.options.screen.originY ?? 0) + sample.yNorm * this.options.screen.height;
    const filtered = this.upstreamProcessed
      ? { x: pxX, y: pxY }
      : this.filter.filter(pxX, pxY, sample.tsMs);
    if (filtered === null) return false;

    if (
      this.dwellAnchor === null ||
      this.dwellStartTs === null ||
      Math.hypot(filtered.x - this.dwellAnchor.x, filtered.y - this.dwellAnchor.y) > this.dwellRadiusPx
    ) {
      this.dwellAnchor = filtered;
      this.dwellStartTs = sample.tsMs;
    }
    const dwellMs = Math.max(0, sample.tsMs - this.dwellStartTs);

    if (!this.upstreamProcessed) {
      const fixation = this.detector.push(filtered.x, filtered.y, sample.confidence, sample.tsMs);
      if (fixation) {
        this.options.engine.recordFixation(fixation);
      }
    }

    this.options.engine.ingest({
      kind: 'gaze',
      x: filtered.x,
      y: filtered.y,
      confidence: sample.confidence,
      sigmaPx: sample.sourceSigmaPx ?? this.defaultSigmaPx,
      dwellMs,
      ts: sample.tsMs,
    });
    return true;
  }

  flush(): Fixation | null {
    const fix = this.detector.flush();
    if (fix) this.options.engine.recordFixation(fix);
    this.dwellAnchor = null;
    this.dwellStartTs = null;
    return fix;
  }
}
