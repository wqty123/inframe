import { connect as connectNet } from 'node:net';
import type { Duplex } from 'node:stream';
import type { NewtypeRuntime, RuntimeActionDriver } from './bridge.js';
import type { ActionOp, ChildSessionControlResult, ChildSessionLaunchOptIn, ChildSessionStatus, InputNackEvent, MaskContour, PaintOp, Rect, ReversibleAction, SceneCandidate } from './types.js';
import { ExternalGazeStreamAdapter } from './attention.js';
import { mask8BoundsFromSharedPayload, mask8RleFromSharedPayload, openValidatedWindowsSharedMemory } from './shared-memory.js';
import { FIRST_VISUAL_FEEDBACK_SLA_MS } from './sla-budget.js';
import type { QpcStageSpansMs } from './trace.js';

export const LAYER1_PIPE_NAME = '\\\\.\\pipe\\newtype-layer1-v2';
/** #126 one-release compatibility alias served by the renamed daemon for old runtime clients. */
export const LEGACY_LAYER1_PIPE_NAME = '\\\\.\\pipe\\inframe-layer1-v2';

export interface NativeCaptureFrameMeta {
  readonly frameSeq: number;
  readonly timestampQpcUs: number;
  readonly width: number;
  readonly height: number;
  readonly dirtyRects: readonly Rect[];
  /**
   * Optional native five-stage QPC ticks (grab -> copy -> encode -> diff ->
   * publish, non-decreasing). Absent on older daemons; when present with
   * `qpcFreqHz` it feeds `qpcTicksToStageSpansMs` for LatencyTrace attribution.
   */
  readonly qpcTicks?: readonly number[];
  /** Optional QueryPerformanceFrequency (Hz) paired with `qpcTicks`. */
  readonly qpcFreqHz?: number;
}

export interface NativeOcrWord {
  readonly text: string;
  readonly rect: Rect;
}

export interface NativeUiaNode {
  readonly name: string;
  readonly automationId: string;
  readonly className: string;
  readonly controlType: string;
  readonly processId: number;
  readonly nativeWindowHandle?: number;
  readonly runtimeId?: readonly number[];
  readonly rect: Rect;
  readonly enabled: boolean;
  readonly offscreen: boolean;
  readonly children: readonly NativeUiaNode[];
}

export interface NativeHotkeyEvent {
  readonly key: string;
  readonly pressed: boolean;
  readonly tsMs: number;
}

export interface NativeVisualSampleRequest {
  readonly rect: Rect;
  readonly marginPx?: number;
}

export interface NativeObserveRequest {
  readonly includeUia?: boolean;
  readonly includeOcr?: boolean;
  readonly includeCaptureMeta?: boolean;
  readonly uiaDepth?: number;
  readonly maxUiaNodes?: number;
  readonly visualSamples?: readonly NativeVisualSampleRequest[];
  readonly roi?: Rect;
  readonly waitEventsMs?: number;
  /** Issue #114 Phase 2: incremental UIA diff request. */
  readonly showDiff?: boolean;
  readonly maxDiffNotifications?: number;
}

/**
 * Capture stream contracts mirrored from the Rust `capture_stream.rs` module
 * (#156 / PR #159). One metadata-only envelope covers ROI pixels, recognised
 * text and vector geometry; pixel bytes stay behind the opaque numeric
 * `payloadRef` and are never serialised into JSON.
 */
export const CAPTURE_STAGE_COUNT = 5;
export const CAPTURE_STAGE_NAMES = ['grab', 'copy', 'encode', 'diff', 'publish'] as const;
export type CaptureQpcStageName = (typeof CAPTURE_STAGE_NAMES)[number];
/** QPC ticks for grab -> copy -> encode -> diff -> publish (non-decreasing). */
export type CaptureQpcTicks = readonly [number, number, number, number, number];

/** Bit flags carried by a CaptureStreamFrame (same bits as the Rust contract). */
export const CAPTURE_FRAME_FLAGS = {
  NONE: 0,
  KEYFRAME: 1 << 0,
  SKIPPED: 1 << 1,
  PARTIAL: 1 << 2,
} as const;

/** Capture payload family; serialises to the Rust camelCase enum names. */
export type CaptureKind = 'roi' | 'text' | 'geometry';

/** Stable identity of a capture source: window handle plus capture kind. */
export interface CaptureSourceHandle {
  /** Window handle; 0 denotes a global / virtual-desktop source. */
  readonly hwnd: number;
  readonly kind: CaptureKind;
}

/** One changed screen-space rectangle produced for a frame. */
export interface CaptureDiffRef {
  readonly frameSeq: number;
  readonly rect: Rect;
  /** Encoded patch bytes attributable to this rectangle (0 if unknown). */
  readonly bytes: number;
}

/** Metadata-only frame envelope. `payloadRef` is opaque, never pixel bytes. */
export interface CaptureStreamFrame {
  readonly frameSeq: number;
  readonly source: CaptureSourceHandle;
  readonly qpcTicks: CaptureQpcTicks;
  /** Backend payload size in bytes (0 on a skipped frame). */
  readonly bytes: number;
  readonly flags?: number;
  readonly diffRefs?: readonly CaptureDiffRef[];
  readonly roi?: Rect;
  /** Opaque numeric backend token (shared-memory slot / generation). */
  readonly payloadRef?: number;
  /**
   * Optional runtime-only geometry streaming hint; native captures omit it.
   * See `orderCaptureStreamEventsByPriority` for the viewport-first transform.
   */
  readonly priority?: CapturePriorityHint;
}

/** Incremental changed rectangles for one frame. */
export interface CaptureDiffEvent {
  readonly frameSeq: number;
  readonly source: CaptureSourceHandle;
  readonly diffRefs: readonly CaptureDiffRef[];
  /** Total encoded patch bytes referenced by `diffRefs`. */
  readonly bytes: number;
  readonly flags?: number;
}

/** Sequence-gap padding for skipped or missing frame numbers. */
export interface CaptureStreamPadding {
  /** Last observed frame sequence before the gap. */
  readonly afterSeq: number;
  /** Next frame sequence that follows the gap. */
  readonly nextSeq: number;
}

/**
 * Unified stream envelope, externally tagged exactly like Rust serde:
 * `{frame}`, `{diff}` or `{padding}` (exactly one key).
 */
export type NativeCaptureStreamEvent =
  | { readonly frame: CaptureStreamFrame }
  | { readonly diff: CaptureDiffEvent }
  | { readonly padding: CaptureStreamPadding };

/** Alias for the mirrored contract name used by `NativeObserveResult.streamEvents`. */
export type CaptureStreamEvent = NativeCaptureStreamEvent;

/** Response of `layer1.captureStream.poll` (metadata only, never pixels). */
export interface NativeCaptureStreamPoll {
  readonly events: readonly NativeCaptureStreamEvent[];
  readonly pending: number;
  readonly pendingLimit: number;
  readonly droppedEvents: number;
  readonly coalescedEvents: number;
  readonly lastFrame?: CaptureStreamFrame;
}

/**
 * Generic viewport-first geometry streaming hint: `viewport` geometry belongs to
 * the current viewport, `visible` is other on-screen geometry, `offscreen` is
 * the rest and is delivered only after the visible tiers.
 */
export type CapturePriorityHint = 'viewport' | 'visible' | 'offscreen';

/** The fixed viewport-first delivery order. */
export const CAPTURE_PRIORITY_ORDER: readonly CapturePriorityHint[] = ['viewport', 'visible', 'offscreen'];

/**
 * Viewport-tier geometry is due inside the existing first-visual-feedback SLA
 * from `sla-budget.ts`; offscreen geometry is drained after the visible tiers.
 */
export const CAPTURE_VIEWPORT_FIRST_BUDGET_MS = FIRST_VISUAL_FEEDBACK_SLA_MS;

/** True when viewport-tier geometry's first feedback fits the shared SLA budget. */
export function viewportFirstFeedbackWithinBudget(elapsedMs: number): boolean {
  return Number.isFinite(elapsedMs) && elapsedMs >= 0 && elapsedMs <= CAPTURE_VIEWPORT_FIRST_BUDGET_MS;
}

/** Stable viewport-first rank (unknown/absent hints count as `visible`). */
export function capturePriorityRank(priority: CapturePriorityHint | undefined): number {
  return priority === 'viewport' ? 0 : priority === 'offscreen' ? 2 : 1;
}

/** Why a frame or diff event cannot enter the stream (Rust error-code mirror). */
export type CaptureStreamViolationCode =
  | 'qpc_regressed'
  | 'qpc_went_backwards'
  | 'sequence_not_advancing'
  | 'diff_ref_frame_mismatch'
  | 'diff_ref_empty_rect'
  | 'empty_roi'
  | 'skipped_frame_has_payload'
  | 'skipped_frame_is_keyframe'
  | 'diff_without_frame'
  | 'diff_frame_mismatch'
  | 'empty_diff';

export interface CaptureStreamViolation {
  readonly code: CaptureStreamViolationCode;
  readonly frameSeq?: number;
  readonly stage?: number;
  readonly previous?: number;
  readonly current?: number;
}

function captureRectIsValid(rect: Rect): boolean {
  return rect.width > 0 && rect.height > 0;
}

/** Mirrors Rust `validate_qpc_ticks`: every stage must be >= the previous one. */
export function validateCaptureQpcTicks(ticks: CaptureQpcTicks): CaptureStreamViolation | null {
  if (!(ticks[0] >= 0)) return { code: 'qpc_regressed', stage: 0, previous: 0, current: ticks[0] };
  let previous = ticks[0];
  for (let stage = 1; stage < CAPTURE_STAGE_COUNT; stage += 1) {
    const current = ticks[stage]!;
    if (!(current >= previous)) {
      return { code: 'qpc_regressed', stage, previous, current };
    }
    previous = current;
  }
  return null;
}

/** Mirrors Rust `validate_frame`: all history-free frame checks. */
export function validateCaptureStreamFrame(frame: CaptureStreamFrame): CaptureStreamViolation | null {
  const tickViolation = validateCaptureQpcTicks(frame.qpcTicks);
  if (tickViolation) return tickViolation;
  const flags = frame.flags ?? 0;
  if ((flags & CAPTURE_FRAME_FLAGS.SKIPPED) !== 0) {
    if ((flags & CAPTURE_FRAME_FLAGS.KEYFRAME) !== 0) return { code: 'skipped_frame_is_keyframe', frameSeq: frame.frameSeq };
    if (frame.bytes !== 0 || (frame.diffRefs?.length ?? 0) !== 0) {
      return { code: 'skipped_frame_has_payload', frameSeq: frame.frameSeq };
    }
  }
  if (frame.roi && !captureRectIsValid(frame.roi)) return { code: 'empty_roi', frameSeq: frame.frameSeq };
  for (const diffRef of frame.diffRefs ?? []) {
    if (diffRef.frameSeq !== frame.frameSeq) {
      return { code: 'diff_ref_frame_mismatch', frameSeq: frame.frameSeq, previous: frame.frameSeq, current: diffRef.frameSeq };
    }
    if (!captureRectIsValid(diffRef.rect)) return { code: 'diff_ref_empty_rect', frameSeq: frame.frameSeq };
  }
  return null;
}

/** Mirrors Rust `validate_transition` for two consecutive frames of one source. */
export function validateCaptureStreamTransition(
  previous: CaptureStreamFrame,
  next: CaptureStreamFrame,
): CaptureStreamViolation | null {
  const frameViolation = validateCaptureStreamFrame(next);
  if (frameViolation) return frameViolation;
  if (next.frameSeq <= previous.frameSeq) {
    return { code: 'sequence_not_advancing', previous: previous.frameSeq, current: next.frameSeq };
  }
  const previousPublish = previous.qpcTicks[CAPTURE_STAGE_COUNT - 1]!;
  const grab = next.qpcTicks[0];
  if (grab < previousPublish) return { code: 'qpc_went_backwards', previous: previousPublish, current: grab };
  return null;
}

/** Mirrors Rust `accept_diff` validation against the most recently accepted frame. */
export function validateCaptureStreamDiffEvent(
  diff: CaptureDiffEvent,
  lastFrame: CaptureStreamFrame | null,
): CaptureStreamViolation | null {
  if (!lastFrame) return { code: 'diff_without_frame' };
  if (diff.frameSeq !== lastFrame.frameSeq) {
    return { code: 'diff_frame_mismatch', frameSeq: lastFrame.frameSeq, current: diff.frameSeq };
  }
  if (diff.diffRefs.length === 0) return { code: 'empty_diff', frameSeq: diff.frameSeq };
  for (const diffRef of diff.diffRefs) {
    if (diffRef.frameSeq !== diff.frameSeq) {
      return { code: 'diff_ref_frame_mismatch', frameSeq: diff.frameSeq, previous: diff.frameSeq, current: diffRef.frameSeq };
    }
    if (!captureRectIsValid(diffRef.rect)) return { code: 'diff_ref_empty_rect', frameSeq: diff.frameSeq };
  }
  return null;
}

/** Mirrors Rust `CaptureStreamFrame::diff_event` (skipped frames have no diff). */
export function captureFrameDiffEvent(frame: CaptureStreamFrame): CaptureDiffEvent | null {
  if (((frame.flags ?? 0) & CAPTURE_FRAME_FLAGS.SKIPPED) !== 0 || (frame.diffRefs?.length ?? 0) === 0) return null;
  const bytes = (frame.diffRefs ?? []).reduce((total, ref) => Math.min(0xffffffff, total + ref.bytes), 0);
  return { frameSeq: frame.frameSeq, source: frame.source, diffRefs: frame.diffRefs ?? [], bytes };
}

/** The frame sequence an event belongs to (padding reports its next sequence). */
export function captureStreamEventFrameSeq(event: NativeCaptureStreamEvent): number {
  if ('frame' in event) return event.frame.frameSeq;
  if ('diff' in event) return event.diff.frameSeq;
  return event.padding.nextSeq;
}

/** Clock seam for the five-stage QPC sampler. */
export type CaptureTickReader = () => number;

/** High-resolution Node clock (QPC-backed on Windows); reported as microseconds. */
export function readCaptureQpcTick(): number {
  return Math.round(performance.now() * 1000);
}

/** Mirrors `sample_qpc_stages_with`: five readings, each clamped to the last. */
export function sampleCaptureQpcStagesWith(readTick: CaptureTickReader): CaptureQpcTicks {
  let previous = 0;
  const ticks: number[] = [];
  for (let stage = 0; stage < CAPTURE_STAGE_COUNT; stage += 1) {
    const raw = readTick();
    previous = Math.max(previous, Number.isFinite(raw) ? raw : previous);
    ticks.push(previous);
  }
  return ticks as unknown as CaptureQpcTicks;
}

/** Mirrors `sample_qpc_stages` using the real high-resolution clock. */
export function sampleCaptureQpcStages(): CaptureQpcTicks {
  return sampleCaptureQpcStagesWith(readCaptureQpcTick);
}

/**
 * Pure capture-stage attribution: convert five non-decreasing QPC ticks
 * (grab -> copy -> encode -> diff -> publish) into millisecond spans.
 *
 * Invalid input is deterministic and never throws: when the frequency is
 * missing/non-finite/non-positive, fewer than five ticks are supplied, any tick
 * is not a finite non-negative number, or the ticks go backwards the whole
 * result is `undefined` (no partial/negative/NaN spans are emitted).
 */
export function qpcTicksToStageSpansMs(
  ticks?: readonly number[] | null,
  qpcFreqHz?: number | null,
): QpcStageSpansMs | undefined {
  if (typeof qpcFreqHz !== 'number' || !Number.isFinite(qpcFreqHz) || qpcFreqHz <= 0) return undefined;
  if (!Array.isArray(ticks) || ticks.length < CAPTURE_STAGE_COUNT) return undefined;
  const values: number[] = [];
  for (let stage = 0; stage < CAPTURE_STAGE_COUNT; stage += 1) {
    const tick = ticks[stage];
    if (typeof tick !== 'number' || !Number.isFinite(tick) || tick < 0) return undefined;
    values.push(tick);
  }
  const grab = values[0]!;
  const copy = values[1]!;
  const encode = values[2]!;
  const diff = values[3]!;
  const publish = values[4]!;
  if (copy < grab || encode < copy || diff < encode || publish < diff) return undefined;
  const toMs = (ticksDelta: number): number => (ticksDelta / qpcFreqHz) * 1000;
  return {
    grabCopy: toMs(copy - grab),
    copyEncode: toMs(encode - copy),
    encodeDiff: toMs(diff - encode),
    diffPublish: toMs(publish - diff),
    total: toMs(publish - grab),
  };
}

/**
 * Reads the optional QPC stage attribution carried by a native observe result:
 * top-level `qpcTicks`/`qpcFreqHz` first, then the capture-frame mirror. Returns
 * `undefined` for older daemons or any invalid tick/frequency pair so
 * LatencyTrace simply omits `qpcStageSpansMs`.
 */
export function qpcStageSpansFromObserveResult(
  native: Pick<NativeObserveResult, 'capture' | 'qpcTicks' | 'qpcFreqHz'>,
): QpcStageSpansMs | undefined {
  return qpcTicksToStageSpansMs(
    native.qpcTicks ?? native.capture?.qpcTicks,
    native.qpcFreqHz ?? native.capture?.qpcFreqHz,
  );
}

/** Mirrors `CaptureQpcSampler`: start records grab, advance records the next stage. */
export class CaptureQpcSampler {
  private readonly ticks: number[] = [];
  private last = 0;

  constructor(private readonly readTick: CaptureTickReader = readCaptureQpcTick) {
    this.advance();
  }

  /** Number of stage ticks recorded so far (1..=5 after construction). */
  get stagesRecorded(): number {
    return this.ticks.length;
  }

  /** Tick of the most recently recorded stage. */
  get lastTick(): number {
    return this.last;
  }

  /** Record the next stage, clamped to be >= the previous stage. */
  advance(): number | null {
    if (this.ticks.length >= CAPTURE_STAGE_COUNT) return null;
    const raw = this.readTick();
    this.last = Math.max(this.last, Number.isFinite(raw) ? raw : this.last);
    this.ticks.push(this.last);
    return this.last;
  }

  /** Fill any unrecorded stages with the last tick and return all five. */
  finish(): CaptureQpcTicks {
    while (this.ticks.length < CAPTURE_STAGE_COUNT) this.advance();
    return this.ticks as unknown as CaptureQpcTicks;
  }
}

/**
 * Generic viewport-first streaming transform. Stream events are grouped by
 * frame sequence (so the `{frame}` envelope, its `{diff}` and its leading
 * `{padding}` stay contiguous) and groups are stably ordered `viewport` ->
 * `visible` -> `offscreen` using the optional frame `priority` hint. Absent
 * hints rank as `visible`, so an unhinted stream keeps its original order.
 */
export function orderCaptureStreamEventsByPriority(
  events: readonly NativeCaptureStreamEvent[],
): NativeCaptureStreamEvent[] {
  interface Group {
    priority: CapturePriorityHint | undefined;
    readonly events: NativeCaptureStreamEvent[];
  }
  const groups = new Map<number, Group>();
  for (const event of events) {
    const seq = captureStreamEventFrameSeq(event);
    let group = groups.get(seq);
    if (!group) {
      group = { priority: undefined, events: [] };
      groups.set(seq, group);
    }
    if ('frame' in event && event.frame.priority !== undefined) group.priority = event.frame.priority;
    group.events.push(event);
  }
  return [...groups.values()]
    .map((group, index) => ({ group, index, rank: capturePriorityRank(group.priority) }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .flatMap((entry) => entry.group.events);
}

/** Single-flight result of native `layer1.inputGap` quiet-window check. */
export interface NativeInputGapResult {
  readonly status: 'READY' | 'USER_ACTIVE' | 'TIMEOUT' | string;
  readonly ready: boolean;
  readonly quietForMs: number;
  readonly maxWaitMs: number;
  readonly waitedMs: number;
  readonly sequence: number;
  readonly lastInputAgeMs: number;
}

export interface NativeGazeSample {
  readonly tsMs: number;
  readonly xNorm: number;
  readonly yNorm: number;
  readonly confidence: number;
  readonly sigmaPx: number;
  /** Uncalibrated eye-feature coordinates used only for guided affine calibration. */
  readonly rawEyeXNorm?: number;
  readonly rawEyeYNorm?: number;
}

export interface NativeAsrWordEvent {
  readonly text: string;
  readonly kind?: 'deictic' | 'transcript' | string;
  readonly startMs: number;
  readonly endMs: number;
  readonly isFinal: boolean;
  readonly emittedTsMs?: number;
  /** Signed local decode overhead; negative means streaming emission led nominal word end. */
  readonly endToEmitMs?: number;
  readonly vadEndToEmitMs?: number;
}

export interface NativeAiStatus {
  readonly onnxLoaded: boolean;
  readonly asrEnabled: boolean;
  readonly asrRunning: boolean;
  readonly visionEnabled: boolean;
  readonly bufferedAsrEvents: number;
  readonly lastAsrTsMs?: number;
  readonly lastOnnxError?: string;
  readonly lastAsrError?: string;
  readonly lastVisionError?: string;
}

export interface NativeGazeCalibration {
  readonly a: number;
  readonly b: number;
  readonly tx: number;
  readonly c: number;
  readonly d: number;
  readonly ty: number;
}

export interface NativeGazeCalibrationPoint {
  readonly eyeXNorm: number;
  readonly eyeYNorm: number;
  readonly screenXNorm: number;
  readonly screenYNorm: number;
}

export interface NativeSegmentationMaskRle {
  readonly width: number;
  readonly height: number;
  readonly originX?: number;
  readonly originY?: number;
  readonly threshold: number;
  readonly predictedIou: number;
  readonly counts: readonly number[];
  readonly foregroundPixels: number;
}

/**
 * `layer1.ai.segment` result (issue #89 P2.3): the legacy mask plus the validated
 * Marching Squares halo contours. `contours` is optional on the RPC contract so
 * mask-only providers and older fakes remain assignable; callers default to [].
 */
export interface NativeTightBbox {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export interface NativeSegmentPointResult extends NativeSegmentationMaskRle {
  readonly contours?: readonly MaskContour[];
  readonly tightBbox?: NativeTightBbox;
}

/** `layer1.ai.segmentShared` result: zero-copy mask descriptor + vector halo contours. */
export interface NativeSegmentPointSharedResult {
  readonly shared: NativeSharedMemoryDescriptor;
  readonly predictedIou: number;
  readonly foregroundPixels: number;
  readonly bounds?: Rect;
  readonly contours?: readonly MaskContour[];
  readonly tightBbox?: NativeTightBbox;
}

/**
 * Issue #149 low-resolution contour-only result (`contoursOnly: true`): screen-space
 * contours with svgPath + conservative screen bounds, with no full-resolution mask.
 * `layer1.ai.segment` and `layer1.ai.segmentShared` both return this shape in that mode.
 */
export interface NativeLowResSegmentResult {
  readonly contours?: readonly MaskContour[];
  readonly tightBbox?: NativeTightBbox;
  readonly bounds?: Rect;
  readonly predictedIou: number;
  readonly foregroundPixels: number;
  readonly threshold: number;
  readonly lowResWidth: number;
  readonly lowResHeight: number;
  readonly originalWidth: number;
  readonly originalHeight: number;
  readonly originX: number;
  readonly originY: number;
}

export interface NativeDesktopElement {
  readonly label: string;
  readonly score: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface NativeVisualSample {
  readonly rect: Rect;
  readonly marginPx: number;
  readonly backgroundRgb: readonly [number, number, number];
  readonly marginRgb: readonly [number, number, number];
  readonly contrast: number;
  readonly marginWhitespaceRatio: number;
}

export interface NativeSharedMemoryDescriptor {
  readonly name: string;
  readonly sizeBytes: number;
  readonly headerBytes: number;
  readonly width: number;
  readonly height: number;
  readonly originX: number;
  readonly originY: number;
  readonly format: string;
  readonly frameSeq: number;
}

export interface NativePointerSample {
  readonly x: number;
  readonly y: number;
  readonly tsMs: number;
  readonly leftDown?: boolean;
}

export interface NativeTextSelectionInfo {
  readonly text: string;
  /** Screen-space `[x, y, w, h]` per UIA text range (issue #75 upgrade B). */
  readonly rects?: ReadonlyArray<readonly [number, number, number, number]>;
  readonly tsMs: number;
}

export interface NativeObserveResult {
  readonly tsMs: number;
  readonly capture?: NativeCaptureFrameMeta;
  /**
   * Optional five-stage QPC ticks for the observed frame (mirrors
   * `capture.qpcTicks`; kept top-level so it is available without capture).
   */
  readonly qpcTicks?: readonly number[];
  /** Optional QueryPerformanceFrequency (Hz) paired with `qpcTicks`. */
  readonly qpcFreqHz?: number;
  readonly ocrWords: readonly NativeOcrWord[];
  readonly uia: readonly NativeUiaNode[];
  readonly hotkeyEvents: readonly NativeHotkeyEvent[];
  readonly visualSamples?: readonly NativeVisualSample[];
  /** Legacy daemon gaze queue — always empty since issue #65 moved gaze to the EyeTrax sidecar. */
  readonly gazeSamples?: readonly NativeGazeSample[];
  readonly asrWordEvents: readonly NativeAsrWordEvent[];
  readonly inputNacks?: readonly InputNackEvent[];
  readonly uiEvents?: readonly import('./types.js').UiEvent[];
  readonly aiStatus?: NativeAiStatus;
  readonly foregroundWindow?: NativeWindowInfo;
  readonly pointer?: NativePointerSample;
  readonly textSelection?: NativeTextSelectionInfo;
  /** showDiff metadata from native sense (issue #114 Phase 2). */
  readonly diff?: import('./types.js').ObserveDiffMeta;
  readonly uiaDiff?: unknown;
  readonly diffSupported?: boolean;
  readonly diffFallback?: boolean;
  readonly diffOccupation?: unknown;
  /** 30s WindowInputMonitor reminder. */
  readonly externalWindowActivity?: readonly import('./types.js').ExternalWindowActivity[];
  /**
   * Optional metadata-only capture stream (#156): ROI / text / geometry frames,
   * incremental diff events and sequence padding. Absent on older daemons (the
   * field is then omitted entirely); never carries bitmap bytes in JSON.
   */
  readonly streamEvents?: readonly NativeCaptureStreamEvent[];
  /** ADR-13: hook outbox/mouse-forward drop counters. Only present when nonzero. */
  readonly inputHealth?: {
    readonly outboxDrops: number;
    readonly mouseForwardDrops: number;
    readonly criticalFallbackEnqueues?: number;
  };
  /** #132: degraded-only PDF backend status; absent when healthy or explicit lopdf. */
  readonly pdfBackend?: {
    readonly requested: 'auto' | 'lopdf' | 'pdfium';
    readonly active: 'pdfium' | 'lopdf';
    readonly loaded: boolean;
    readonly reason?: string;
  };
  /** Round50 ADR-2a optional host TSF candidate/commit diagnostics. */
  readonly tsfHost?: {
    readonly routingActive: boolean;
    readonly candidateVisible: boolean;
    readonly candidateSeen?: number;
    readonly commitSeen?: number;
    readonly queueDrops?: number;
    readonly unavailableReason?: string;
    readonly keySinkDegradedReason?: string;
  };
  /** #374 follow-up: optional T0 TileField classification snapshot (metadata only, no pixels). */
  readonly tileFieldStats?: import('./tile-field-stats.js').T0TileFieldSnapshot;
}

export interface NativeWindowInfo {
  readonly hwnd: number;
  readonly title: string;
  readonly className: string;
  readonly processId: number;
  readonly clientX?: number;
  readonly clientY?: number;
  readonly clientWidth?: number;
  readonly clientHeight?: number;
  readonly documentUri?: string;
  readonly documentHash?: string;
  /** Opaque document-scoped anchor key (hash when available, otherwise URI). */
  readonly documentKey?: string;
  readonly scrollXRatio?: number;
  readonly scrollYRatio?: number;
  readonly scrollXViewPercent?: number;
  readonly scrollYViewPercent?: number;
}

export interface DocumentTable {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly string[])[];
  readonly cellRects: readonly (readonly Rect[])[];
  readonly bounds: Rect;
}

export interface DocumentTextResult {
  readonly path: string;
  readonly pageCount: number;
  readonly pages: readonly number[];
  readonly text: string;
  readonly textLayerEmpty: boolean;
  /** Optional deterministic geometric tables; omitted when none were detected. */
  readonly tables?: readonly DocumentTable[];
}

export interface Layer1Rpc {
  documentText?(params: { path?: string; uri?: string; pages?: number[] }): Promise<DocumentTextResult>;
  /** Round61 child-session internal RPCs. Optional for older daemon/fake clients. */
  childSessionBackendStatus?(): Promise<ChildSessionStatus>;
  childSessionRequestLaunch?(optIn: ChildSessionLaunchOptIn): Promise<ChildSessionControlResult>;
  childSessionStop?(params?: { readonly reason?: string }): Promise<ChildSessionControlResult>;
  observe(req?: NativeObserveRequest): Promise<NativeObserveResult>;
  windowInfo(hwnd: number): Promise<NativeWindowInfo>;
  paint(op: PaintOp): Promise<void>;
  prepareAction(action: ActionOp): Promise<string>;
  previewAction(token: string): Promise<void>;
  commitAction(token: string): Promise<void>;
  rollbackAction(token: string): Promise<void>;
  /** Monotonic physical-input sequence; optional for older fakes/daemons. */
  inputSequence?(): Promise<{ readonly sequence: number }>;
  inputGap?(params?: { quietForMs?: number; maxWaitMs?: number }): Promise<NativeInputGapResult>;
  aiStatus(): Promise<NativeAiStatus>;
  segmentPoint(x: number, y: number, threshold?: number, roi?: Rect, sourceHwnd?: number): Promise<NativeSegmentPointResult>;
  segmentPointShared(x: number, y: number, threshold?: number, roi?: Rect, sourceHwnd?: number): Promise<NativeSegmentPointSharedResult>;
  segmentPointLowRes?(x: number, y: number, threshold?: number, roi?: Rect, sourceHwnd?: number): Promise<NativeLowResSegmentResult>;
  segmentPointSharedLowRes?(x: number, y: number, threshold?: number, roi?: Rect, sourceHwnd?: number): Promise<NativeLowResSegmentResult>;
  captureRoi(roi: Rect, sourceHwnd?: number): Promise<NativeSharedMemoryDescriptor>;
  /** Optional metadata-only capture stream drain (mirrors `layer1.captureStream.poll`). */
  captureStreamPoll?(maxEvents?: number): Promise<NativeCaptureStreamPoll>;
  detectElements(roi?: Rect): Promise<readonly NativeDesktopElement[]>;
  shutdown(): Promise<void>;
  close(): void;
}


// Pipe client implementation lives in layer1-client.ts (issue #62 god-file split);
// re-exported so existing `./native-layer1.js` import sites keep working.
export * from './layer1-client.js';
