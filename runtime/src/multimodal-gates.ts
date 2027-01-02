/**
 * P-5 Multimodal Input Gates & Async `pixel -> chart` Flow Contract (Refs #374).
 *
 * Covers the three #374-mandated input components plus the honest async
 * `substrate: 'pixel'` chart conversion boundary:
 * 1) Hotkey push-to-talk voice (`sherpa-onnx`, NO always-on VAD, idle zero CPU).
 * 2) OSS gaze consumer `(x, y, confidence)` with `confidence < 0.65` pointer
 *    fallback, One-Euro low-pass smoothing, and `>200ms` dropout prefetch cancel.
 * 3) Hotkey micro-input bar for Chinese TSF/IME composition (brief focus borrow,
 *    immediate focus return on submit/Enter or cancel).
 * 4) Explicit async extraction skeleton for `pixel -> chart` (never pretends a
 *    bitmap becomes an interactive chart instantaneously by swapping `nodeId`).
 */
import { OneEuroFilter2D } from './one-euro-filter.js';
import {
  LocalDeterministicRouter,
  type LocalDeterministicCommandRoute,
  type Substrate,
} from './living-node.js';
import type { Point, TsfHostGateDecision, TsfHostStatus } from './types.js';
import {
  spatialInkPaletteForBackground,
  SPATIAL_INK_PURE_LINE_CHROME,
  type SpatialInkPureLinePalette,
} from './spatial-ink-style.js';

export const DEFAULT_ALWAYS_ON_VAD = false as const;
export const GAZE_MIN_CONFIDENCE = 0.65;
export const GAZE_DROPOUT_CANCEL_PREFETCH_MS = 200;

export interface PushToTalkAsrPort {
  startStreaming(): void;
  stopAndRelease(): void;
}

export interface UtteranceDispatchResult {
  readonly text: string;
  readonly localRoute: LocalDeterministicCommandRoute | null;
  readonly handledLocally: boolean;
}

/**
 * Push-to-talk voice controller bound strictly to hotkey press/release.
 * Default always-on Silero VAD is disabled so idle CPU stays at zero.
 */
export class PushToTalkVoiceController {
  readonly alwaysOnVad = DEFAULT_ALWAYS_ON_VAD;
  private active = false;
  private readonly router: LocalDeterministicRouter;

  constructor(
    private readonly asr: PushToTalkAsrPort,
    router?: LocalDeterministicRouter,
  ) {
    this.router = router ?? new LocalDeterministicRouter();
  }

  get isActive(): boolean {
    return this.active;
  }

  pressHotkey(): boolean {
    if (this.active) return false;
    this.active = true;
    this.asr.startStreaming();
    return true;
  }

  releaseHotkey(): boolean {
    if (!this.active) return false;
    this.active = false;
    this.asr.stopAndRelease();
    return true;
  }

  toggleHotkey(): boolean {
    if (this.active) {
      this.releaseHotkey();
      return false;
    }
    this.pressHotkey();
    return true;
  }

  dispatchTranscript(rawText: string): UtteranceDispatchResult {
    const text = rawText.trim();
    const localRoute = this.router.routeCommandWord(text);
    return {
      text,
      localRoute,
      handledLocally: localRoute !== null,
    };
  }
}

export interface GazeSampleInput {
  readonly x: number;
  readonly y: number;
  readonly confidence: number;
  readonly tsMs: number;
}

export interface GazeGateOutput {
  readonly source: 'gaze' | 'pointer';
  readonly point: Point | null;
  readonly accepted: boolean;
  readonly cancelDwellPrefetch: boolean;
  readonly reason?: 'low_confidence' | 'invalid_sample' | 'dropout_timeout';
}

/**
 * Consumer-side gate for OSS eye-tracking `(x, y, confidence)` streams:
 * - drops samples with `confidence < 0.65` and falls back to pointer;
 * - smooths accepted samples with `OneEuroFilter2D`;
 * - cancels dwell prefetch after `>200ms` continuous dropout.
 */
export class GazeConsumerGate {
  private readonly filter: OneEuroFilter2D;
  private lastAcceptedTsMs: number | null = null;
  private lastPointerPoint: Point | null = null;

  constructor(
    private readonly minConfidence = GAZE_MIN_CONFIDENCE,
    private readonly dropoutCancelMs = GAZE_DROPOUT_CANCEL_PREFETCH_MS,
  ) {
    this.filter = new OneEuroFilter2D(1.0, 0.007, 1.0);
  }

  updatePointerFallback(point: Point): void {
    if (Number.isFinite(point.x) && Number.isFinite(point.y)) {
      this.lastPointerPoint = { x: point.x, y: point.y };
    }
  }

  reset(): void {
    this.filter.reset();
    this.lastAcceptedTsMs = null;
  }

  ingest(sample: GazeSampleInput): GazeGateOutput {
    if (
      !Number.isFinite(sample.x) ||
      !Number.isFinite(sample.y) ||
      !Number.isFinite(sample.confidence) ||
      !Number.isFinite(sample.tsMs)
    ) {
      const cancel = this.isDroppedOut(sample.tsMs);
      return {
        source: 'pointer',
        point: this.lastPointerPoint,
        accepted: false,
        cancelDwellPrefetch: cancel,
        reason: 'invalid_sample',
      };
    }

    if (sample.confidence < this.minConfidence) {
      const cancel = this.isDroppedOut(sample.tsMs);
      return {
        source: 'pointer',
        point: this.lastPointerPoint,
        accepted: false,
        cancelDwellPrefetch: cancel,
        reason: cancel ? 'dropout_timeout' : 'low_confidence',
      };
    }

    const smoothed = this.filter.filter(sample.x, sample.y, sample.tsMs);
    if (smoothed === null) {
      const cancel = this.isDroppedOut(sample.tsMs);
      return {
        source: 'pointer',
        point: this.lastPointerPoint,
        accepted: false,
        cancelDwellPrefetch: cancel,
        reason: 'invalid_sample',
      };
    }

    const wasDroppedOut = this.isDroppedOut(sample.tsMs);
    this.lastAcceptedTsMs = sample.tsMs;
    return {
      source: 'gaze',
      point: smoothed,
      accepted: true,
      cancelDwellPrefetch: wasDroppedOut,
    };
  }

  checkDropout(nowTsMs: number): boolean {
    return this.isDroppedOut(nowTsMs);
  }

  private isDroppedOut(nowTsMs: number): boolean {
    if (this.lastAcceptedTsMs === null || !Number.isFinite(nowTsMs)) return false;
    return nowTsMs - this.lastAcceptedTsMs > this.dropoutCancelMs;
  }
}

export interface MicroInputCommitResult {
  readonly text: string;
  readonly localRoute: LocalDeterministicCommandRoute | null;
  readonly returnFocusToHwnd: number;
  readonly focusBorrowed: false;
}

export interface MicroInputCancelResult {
  readonly returnFocusToHwnd: number;
  readonly focusBorrowed: false;
}

/**
 * Hotkey micro-input bar state machine compatible with Chinese TSF/IME.
 * Addresses the `WS_EX_NOACTIVATE` conflict by borrowing foreground focus briefly
 * during composition and immediately returning it on Enter/commit or cancel.
 *
 * HARD UX RULE (#374): any host-rendered micro_input_bar may show ONLY one thin
 * bottom hairline underline directly on the screen canvas. It is transparent
 * with no box/fill/border/shadow/dialog/focus chrome. This controller is logical
 * state only; it owns no DOM or visual chrome.
 */
export class MicroInputBarController {
  private openState = false;
  private previousHwnd: number | null = null;
  private composingText = '';
  private readonly router: LocalDeterministicRouter;

  constructor(router?: LocalDeterministicRouter) {
    this.router = router ?? new LocalDeterministicRouter();
  }

  get isOpen(): boolean {
    return this.openState;
  }

  get focusBorrowed(): boolean {
    return this.openState;
  }

  get composition(): string {
    return this.composingText;
  }

  open(previousForegroundHwnd: number): void {
    if (!Number.isSafeInteger(previousForegroundHwnd) || previousForegroundHwnd <= 0) {
      throw new RangeError(`previousForegroundHwnd must be a positive safe integer, got ${String(previousForegroundHwnd)}`);
    }
    this.previousHwnd = previousForegroundHwnd;
    this.composingText = '';
    this.openState = true;
  }

  updateComposition(text: string): void {
    if (!this.openState) throw new Error('micro-input bar is not open');
    this.composingText = text;
  }

  commit(finalText = this.composingText): MicroInputCommitResult {
    if (!this.openState || this.previousHwnd === null) {
      throw new Error('micro-input bar is not open');
    }
    const returnFocusToHwnd = this.previousHwnd;
    const text = finalText.trim();
    this.openState = false;
    this.previousHwnd = null;
    this.composingText = '';
    return {
      text,
      localRoute: this.router.routeCommandWord(text),
      returnFocusToHwnd,
      focusBorrowed: false,
    };
  }

  cancel(): MicroInputCancelResult {
    if (!this.openState || this.previousHwnd === null) {
      throw new Error('micro-input bar is not open');
    }
    const returnFocusToHwnd = this.previousHwnd;
    this.openState = false;
    this.previousHwnd = null;
    this.composingText = '';
    return {
      returnFocusToHwnd,
      focusBorrowed: false,
    };
  }
}


export const MICRO_INPUT_BAR_PURE_LINE_PROTOCOL = 'newtype.micro_input_bar.pure-line.v1' as const;

/**
 * Pure presentation contract for the logical micro_input_bar fallback.
 * Audit: this repository currently has no host DOM renderer for micro_input_bar
 * (only MicroInputBarController state); browsers/companions that do render it
 * use this single-underline text contract and the .l1-micro-input-bar CSS.
 */
export interface MicroInputBarPureLinePresentation {
  readonly protocol: typeof MICRO_INPUT_BAR_PURE_LINE_PROTOCOL;
  readonly className: 'l1-micro-input-bar';
  readonly palette: SpatialInkPureLinePalette;
  readonly chrome: typeof SPATIAL_INK_PURE_LINE_CHROME;
  readonly attributes: Readonly<Record<string, string>>;
  readonly styleText: string;
}

export function planMicroInputBarPureLinePresentation(
  backgroundRgb: unknown,
): MicroInputBarPureLinePresentation | null {
  const palette = spatialInkPaletteForBackground(backgroundRgb);
  if (!palette) return null;
  return {
    protocol: MICRO_INPUT_BAR_PURE_LINE_PROTOCOL,
    className: 'l1-micro-input-bar',
    palette,
    chrome: SPATIAL_INK_PURE_LINE_CHROME,
    attributes: Object.freeze({ 'data-l1-micro-input-bar': '1', 'data-spatial-ink-pure-line': '1' }),
    styleText: 'background:transparent;border:0;border-bottom:1px solid ' + palette.underlineCss
      + ';border-radius:0;box-shadow:none;outline:none;color:' + palette.inkCss
      + ';text-shadow:none;pointer-events:auto;',
  };
}

export interface AsyncChartExtractionPlan {
  readonly nodeId: string;
  readonly sourceSubstrate: Substrate;
  readonly jobId: string;
  readonly mode: 'vector_direct' | 'async_vlm_extraction';
  readonly phase: 'ready' | 'placeholder_skeleton';
  readonly instantConversionAllowed: boolean;
}

/**
 * #374 P-5 honesty boundary: only vector `dom` / `pdf` substrates can become
 * interactive charts directly. `substrate: 'pixel'` (and `'ocr'`/`'uia'`/`'dwrite'`
 * bitmaps) MUST flow through an async data-extraction / VLM / LLM job with a
 * placeholder skeleton showing progress.
 */
export function planNodeToChartTransform(
  nodeId: string,
  sourceSubstrate: Substrate,
  jobId: string,
): AsyncChartExtractionPlan {
  if (typeof nodeId !== 'string' || nodeId.length === 0) {
    throw new TypeError('nodeId must be a non-empty string');
  }
  if (sourceSubstrate === 'dom' || sourceSubstrate === 'pdf') {
    return {
      nodeId,
      sourceSubstrate,
      jobId,
      mode: 'vector_direct',
      phase: 'ready',
      instantConversionAllowed: true,
    };
  }
  return {
    nodeId,
    sourceSubstrate,
    jobId,
    mode: 'async_vlm_extraction',
    phase: 'placeholder_skeleton',
    instantConversionAllowed: false,
  };
}

/**
 * #374 P-5: choose the owner of hotkey Chinese/IME composition from the native
 * TSF host's observed diagnostics. A routing-active host still needs positive
 * TIP-consumption evidence before it may disable the micro-input fallback:
 * `keyConsumed` (TestKeyDown/Up eaten=true) or actual composition evidence
 * (candidate visible/seen or a commit). Until then the micro-input bar keeps
 * ownership so keys cannot silently fall into a TSF path the TIP ignores.
 * The micro-input controller is bookkeeping only: this gate never calls Win32
 * foreground/focus APIs, so the HOST_ZERO_FOCUS_CONTRACT remains intact.
 */
export function gateTsfHostMicroInput(status: TsfHostStatus | null | undefined): TsfHostGateDecision {
  if (status === null || status === undefined) {
    return { route: 'micro_input_bar', reason: 'tsf_host_unobserved', tsfHostAvailable: false, openMicroInputBar: true };
  }
  const degraded = typeof status.keySinkDegradedReason === 'string' && status.keySinkDegradedReason.length > 0;
  const unavailable = typeof status.unavailableReason === 'string' && status.unavailableReason.length > 0;
  if (degraded) {
    return { route: 'micro_input_bar', reason: 'tsf_host_degraded', tsfHostAvailable: false, openMicroInputBar: true };
  }
  if (unavailable) {
    return { route: 'micro_input_bar', reason: 'tsf_host_unavailable', tsfHostAvailable: false, openMicroInputBar: true };
  }
  if (status.routingActive) {
    const tipConsumptionObserved = status.keyConsumed === true
      || status.candidateVisible === true
      || (status.candidateSeen ?? 0) > 0
      || (status.commitSeen ?? 0) > 0;
    if (!tipConsumptionObserved) {
      return { route: 'micro_input_bar', reason: 'tsf_host_unverified', tsfHostAvailable: false, openMicroInputBar: true };
    }
    return { route: 'tsf_host', reason: 'tsf_host_active', tsfHostAvailable: true, openMicroInputBar: false };
  }
  return { route: 'micro_input_bar', reason: 'tsf_host_inactive', tsfHostAvailable: false, openMicroInputBar: true };
}
