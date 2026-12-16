import type {
  GazeAttentionEvidence,
  MultimodalEvidence,
  MultimodalTargetResolution,
  PointerAttentionEvidence,
  SpatialReferringConstraint,
  TimestampMs,
  VisualEntityCandidate,
} from '@inframe/core-types';
import type { DeicticAttachment, Fixation } from './gaze-pipeline.js';
import { DeicticTimeline, IdtFixationDetector, OneEuroFilter2D } from './gaze-pipeline.js';
import { GazeCalibrationError, HeadPoseCompensator, estimateEyeOpenness } from './gaze-calibration.js';
import type { KernelRidgeCalibration, Landmark3D } from './gaze-calibration.js';
import { MultimodalDeicticResolver } from './multimodal-resolver.js';
import type { AttentionBus } from './index.js';

export interface WebcamGazePipelineOptions {
  /** Fitted 5/9-point calibration model (see `KernelRidgeCalibration`). */
  readonly calibration: KernelRidgeCalibration;
  readonly compensator?: HeadPoseCompensator;
  readonly filter?: OneEuroFilter2D;
  readonly fixationDetector?: IdtFixationDetector;
  /** Eye-voice span compensation (ms); used when the pipeline constructs its own timeline. Defaults to 200. */
  readonly eyeVoiceLeadMs?: number;
  readonly timeline?: DeicticTimeline;
  readonly resolver?: MultimodalDeicticResolver;
  /** Frames below this eyelid-openness confidence are dropped. Defaults to 0.65. */
  readonly minConfidence?: number;
  /** Screen pixel size used to express `GazeAttentionEvidence` in px. Defaults to 1920×1080. */
  readonly screen?: { readonly width: number; readonly height: number };
  /** Spatial uncertainty radius attached to gaze evidence. Defaults to 75px (webcam tier). */
  readonly sigmaPx?: number;
}

export interface GazeFrameInput {
  readonly landmarks: readonly Landmark3D[];
  readonly tsMs: TimestampMs;
  /** Optional override (e.g. MediaPipe presence/face confidence); defaults to eyelid openness. */
  readonly confidence?: number;
}

export interface GazeFrameResult {
  readonly accepted: boolean;
  readonly headPoseShifted: boolean;
  readonly confidence: number;
  /** Calibration prediction in normalized [0,1] screen coords (before filtering). */
  readonly rawScreen?: { readonly x: number; readonly y: number };
  /** 1€-filtered normalized screen point. */
  readonly filtered?: { readonly x: number; readonly y: number };
  /** Fixation completed on this frame (flushed by a saccade), if any. */
  readonly fixation: Fixation | null;
}

export interface GazePipelineStats {
  readonly acceptedFrames: number;
  readonly droppedFrames: number;
  readonly fixations: number;
  readonly headPoseShifts: number;
}

const DEFAULT_SCREEN = { width: 1920, height: 1080 } as const;
const DWELL_RADIUS = 0.03;

/**
 * Tier A webcam gaze pipeline (M3-1 steps 1–5):
 * FaceMesh landmarks → scale-invariant features → head-pose compensation →
 * kernel-ridge calibration → 1€ filter → I-DT fixations → DeicticTimeline →
 * `MultimodalDeicticResolver`.
 */
export class WebcamGazePipeline {
  private readonly calibration: KernelRidgeCalibration;
  private readonly compensator: HeadPoseCompensator;
  private readonly filter: OneEuroFilter2D;
  private readonly detector: IdtFixationDetector;
  private readonly timeline: DeicticTimeline;
  private readonly resolver: MultimodalDeicticResolver;
  private readonly minConfidence: number;
  private readonly screen: { readonly width: number; readonly height: number };
  private readonly sigmaPx: number;

  private lastGaze: GazeAttentionEvidence | null = null;
  private dwellAnchor: { x: number; y: number } | null = null;
  private dwellStartTs: TimestampMs | null = null;
  private acceptedFrames = 0;
  private droppedFrames = 0;
  private fixationCount = 0;
  private headPoseShifts = 0;

  constructor(options: WebcamGazePipelineOptions) {
    this.calibration = options.calibration;
    this.compensator = options.compensator ?? new HeadPoseCompensator();
    this.filter = options.filter ?? new OneEuroFilter2D(1.0, 0.007);
    this.detector = options.fixationDetector ?? new IdtFixationDetector({ maxDispersion: 0.03, minDurationMs: 100 });
    this.timeline = options.timeline ?? new DeicticTimeline(options.eyeVoiceLeadMs ?? 200);
    this.resolver = options.resolver ?? new MultimodalDeicticResolver();
    this.minConfidence = options.minConfidence ?? 0.65;
    this.screen = options.screen ?? DEFAULT_SCREEN;
    this.sigmaPx = options.sigmaPx ?? 75;
  }

  processFrame(input: GazeFrameInput): GazeFrameResult {
    const { landmarks, tsMs } = input;
    const confidence = input.confidence ?? estimateEyeOpenness(landmarks).confidence;
    if (typeof confidence !== 'number' || !Number.isFinite(confidence)) {
      throw new GazeCalibrationError('GAZE_CALIBRATION_INVALID_SAMPLE', 'Frame confidence must be a finite number');
    }

    const compensated = this.compensator.process(landmarks);
    if (compensated.shifted) this.headPoseShifts += 1;

    if (confidence < this.minConfidence) {
      this.droppedFrames += 1;
      this.lastGaze = null;
      this.dwellAnchor = null;
      this.dwellStartTs = null;
      return { accepted: false, headPoseShifted: compensated.shifted, confidence, fixation: null };
    }

    const prediction = this.calibration.predict(compensated.features);
    const rawX = Math.min(1, Math.max(0, prediction.x));
    const rawY = Math.min(1, Math.max(0, prediction.y));
    const filteredRaw = this.filter.filter(rawX, rawY, tsMs);
    const filtered = { x: filteredRaw.x, y: filteredRaw.y };

    if (
      this.dwellAnchor === null ||
      this.dwellStartTs === null ||
      Math.hypot(filtered.x - this.dwellAnchor.x, filtered.y - this.dwellAnchor.y) > DWELL_RADIUS
    ) {
      this.dwellAnchor = filtered;
      this.dwellStartTs = tsMs;
    }
    const dwellMs = Math.max(0, tsMs - (this.dwellStartTs ?? tsMs));

    const fixation = this.detector.push({ x: filtered.x, y: filtered.y, conf: confidence, ts: tsMs });
    if (fixation) {
      this.fixationCount += 1;
      this.timeline.recordFixation(fixation);
    }

    this.acceptedFrames += 1;
    this.lastGaze = {
      x: filtered.x * this.screen.width,
      y: filtered.y * this.screen.height,
      dwellMs,
      confidence: Math.min(1, Math.max(0, confidence)),
      sigmaPx: this.sigmaPx,
    };
    return {
      accepted: true,
      headPoseShifted: compensated.shifted,
      confidence,
      rawScreen: { x: rawX, y: rawY },
      filtered,
      fixation,
    };
  }

  /** Flush the in-progress fixation window (e.g. when the user stops looking at the screen). */
  flush(): Fixation | null {
    const fixation = this.detector.flush();
    if (fixation) {
      this.fixationCount += 1;
      this.timeline.recordFixation(fixation);
    }
    this.dwellAnchor = null;
    this.dwellStartTs = null;
    return fixation;
  }

  /** Latest gaze evidence in screen pixels, or null when the last frame was dropped. */
  currentGazeEvidence(): GazeAttentionEvidence | null {
    return this.lastGaze;
  }

  /** Bind a spoken deictic phrase to the fixation ~`eyeVoiceLeadMs` earlier (Eye-Voice Span). */
  bindUtterance(phrase: string, spokenTs: TimestampMs, selectedRegion?: Parameters<DeicticTimeline['bindUtterance']>[2]): DeicticAttachment | null {
    return this.timeline.bindUtterance(phrase, spokenTs, selectedRegion);
  }

  /** Fuse current gaze evidence with optional pointer / spatial-language evidence. */
  resolveTarget(
    candidates: readonly VisualEntityCandidate[],
    extra: {
      readonly pointer?: PointerAttentionEvidence;
      readonly spatial?: SpatialReferringConstraint;
      readonly gazeOverride?: GazeAttentionEvidence;
    } = {},
  ): MultimodalTargetResolution {
    const gaze = extra.gazeOverride ?? this.lastGaze ?? undefined;
    const evidence: MultimodalEvidence = {
      ...(gaze ? { gaze } : {}),
      ...(extra.pointer ? { pointer: extra.pointer } : {}),
      ...(extra.spatial ? { spatial: extra.spatial } : {}),
    };
    return this.resolver.resolve(candidates, evidence);
  }

  /** Push the latest gaze evidence into an `AttentionBus` as a `{ t: 'gaze' }` event. */
  ingestIntoBus(bus: Pick<AttentionBus, 'ingest'>, tsMs?: TimestampMs): boolean {
    if (!this.lastGaze) return false;
    const ts = tsMs ?? Date.now();
    bus.ingest({
      t: 'gaze',
      x: this.lastGaze.x,
      y: this.lastGaze.y,
      dwellMs: this.lastGaze.dwellMs,
      conf: this.lastGaze.confidence,
      ts,
    });
    return true;
  }

  getTimeline(): DeicticTimeline {
    return this.timeline;
  }

  getCalibration(): KernelRidgeCalibration {
    return this.calibration;
  }

  getCompensator(): HeadPoseCompensator {
    return this.compensator;
  }

  getStats(): GazePipelineStats {
    return {
      acceptedFrames: this.acceptedFrames,
      droppedFrames: this.droppedFrames,
      fixations: this.fixationCount,
      headPoseShifts: this.headPoseShifts,
    };
  }
}
