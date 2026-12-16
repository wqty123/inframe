import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TimestampMs } from '@inframe/core-types';
import type { GazeSample } from './gaze-pipeline.js';

/** MediaPipe FaceMesh landmark indices used by the Tier A webcam gaze pipeline. */
export const FACE_MESH_INDICES = {
  RIGHT_EYE_OUTER: 33,
  RIGHT_EYE_INNER: 133,
  LEFT_EYE_INNER: 362,
  LEFT_EYE_OUTER: 263,
  RIGHT_EYE_TOP: 159,
  RIGHT_EYE_BOTTOM: 145,
  LEFT_EYE_TOP: 386,
  LEFT_EYE_BOTTOM: 374,
  RIGHT_IRIS_CENTER: 468,
  LEFT_IRIS_CENTER: 473,
  NOSE_TIP: 1,
  CHIN: 152,
} as const;

/** MediaPipe FaceLandmarker emits 468 face + 10 iris points. */
export const FACE_MESH_LANDMARK_COUNT = 478;
/** Minimum number of landmarks needed to read every index above (0..473). */
export const FACE_MESH_MIN_LANDMARKS = 474;

/** Rest ratio `(noseTip.y - eyeMidpoint.y) / IOD` at zero pitch, used by `estimateHeadPose`. */
export const REST_NOSE_DROP_RATIO = 0.55;
/** Head-pose drift (degrees) beyond which the compensator re-baselines its reference features. */
export const HEAD_POSE_SHIFT_THRESHOLD_DEG = 2;

export interface Landmark3D {
  readonly x: number;
  readonly y: number;
  readonly z?: number;
}

export type GazeFeatures = readonly [number, number, number, number];

export interface HeadPoseEstimate {
  readonly yawDeg: number;
  readonly pitchDeg: number;
  readonly rollDeg: number;
}

export type GazeCalibrationErrorCode =
  | 'GAZE_LANDMARKS_TOO_FEW'
  | 'GAZE_LANDMARKS_INVALID'
  | 'GAZE_CALIBRATION_INSUFFICIENT_SAMPLES'
  | 'GAZE_CALIBRATION_INVALID_SAMPLE'
  | 'GAZE_CALIBRATION_SINGULAR'
  | 'GAZE_CALIBRATION_NOT_FITTED'
  | 'GAZE_CALIBRATION_INVALID_PROFILE'
  | 'GAZE_FEATURE_DIM_MISMATCH';

export class GazeCalibrationError extends Error {
  readonly code: GazeCalibrationErrorCode;

  constructor(code: GazeCalibrationErrorCode, message: string) {
    super(message);
    this.name = 'GazeCalibrationError';
    this.code = code;
  }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function assertLandmarks(landmarks: readonly Landmark3D[]): void {
  if (!Array.isArray(landmarks) || landmarks.length < FACE_MESH_MIN_LANDMARKS) {
    throw new GazeCalibrationError(
      'GAZE_LANDMARKS_TOO_FEW',
      `Expected at least ${FACE_MESH_MIN_LANDMARKS} FaceMesh landmarks, received ${Array.isArray(landmarks) ? landmarks.length : 0}`,
    );
  }
  for (const index of [
    FACE_MESH_INDICES.RIGHT_EYE_OUTER,
    FACE_MESH_INDICES.RIGHT_EYE_INNER,
    FACE_MESH_INDICES.LEFT_EYE_INNER,
    FACE_MESH_INDICES.LEFT_EYE_OUTER,
    FACE_MESH_INDICES.RIGHT_EYE_TOP,
    FACE_MESH_INDICES.RIGHT_EYE_BOTTOM,
    FACE_MESH_INDICES.LEFT_EYE_TOP,
    FACE_MESH_INDICES.LEFT_EYE_BOTTOM,
    FACE_MESH_INDICES.RIGHT_IRIS_CENTER,
    FACE_MESH_INDICES.LEFT_IRIS_CENTER,
    FACE_MESH_INDICES.NOSE_TIP,
  ]) {
    const point = landmarks[index];
    if (!point || !isFiniteNumber(point.x) || !isFiniteNumber(point.y)) {
      throw new GazeCalibrationError('GAZE_LANDMARKS_INVALID', `Landmark ${index} is missing or non-finite`);
    }
  }
}

function dist(a: Landmark3D, b: Landmark3D): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function mid(a: Landmark3D, b: Landmark3D): { x: number; y: number } {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

/**
 * Scale-invariant gaze features: per-eye iris offset from the eye-corner midpoint,
 * divided by the inter-ocular distance (distance between the two eye centers).
 * Order: `[rightDx, rightDy, leftDx, leftDy]` (image coordinates, y down).
 */
export function extractGazeFeatures(landmarks: readonly Landmark3D[]): GazeFeatures {
  assertLandmarks(landmarks);
  const rOuter = landmarks[FACE_MESH_INDICES.RIGHT_EYE_OUTER] as Landmark3D;
  const rInner = landmarks[FACE_MESH_INDICES.RIGHT_EYE_INNER] as Landmark3D;
  const lInner = landmarks[FACE_MESH_INDICES.LEFT_EYE_INNER] as Landmark3D;
  const lOuter = landmarks[FACE_MESH_INDICES.LEFT_EYE_OUTER] as Landmark3D;
  const rightIris = landmarks[FACE_MESH_INDICES.RIGHT_IRIS_CENTER] as Landmark3D;
  const leftIris = landmarks[FACE_MESH_INDICES.LEFT_IRIS_CENTER] as Landmark3D;

  const rightCenter = mid(rOuter, rInner);
  const leftCenter = mid(lOuter, lInner);
  const iod = Math.hypot(leftCenter.x - rightCenter.x, leftCenter.y - rightCenter.y);
  if (!(iod > 1e-6)) {
    throw new GazeCalibrationError('GAZE_LANDMARKS_INVALID', 'Degenerate eye geometry: inter-ocular distance is zero');
  }
  return [
    (rightIris.x - rightCenter.x) / iod,
    (rightIris.y - rightCenter.y) / iod,
    (leftIris.x - leftCenter.x) / iod,
    (leftIris.y - leftCenter.y) / iod,
  ];
}

/**
 * Estimate head pose in degrees from FaceMesh landmarks:
 * yaw from horizontal nose-tip offset relative to the eye-line midpoint,
 * pitch from the nose-tip drop ratio (relative to `REST_NOSE_DROP_RATIO`),
 * roll from the inclination of the eye line.
 */
export function estimateHeadPose(landmarks: readonly Landmark3D[]): HeadPoseEstimate {
  assertLandmarks(landmarks);
  const rOuter = landmarks[FACE_MESH_INDICES.RIGHT_EYE_OUTER] as Landmark3D;
  const rInner = landmarks[FACE_MESH_INDICES.RIGHT_EYE_INNER] as Landmark3D;
  const lInner = landmarks[FACE_MESH_INDICES.LEFT_EYE_INNER] as Landmark3D;
  const lOuter = landmarks[FACE_MESH_INDICES.LEFT_EYE_OUTER] as Landmark3D;
  const nose = landmarks[FACE_MESH_INDICES.NOSE_TIP] as Landmark3D;

  const rightCenter = mid(rOuter, rInner);
  const leftCenter = mid(lOuter, lInner);
  const eyeMid = mid(rightCenter, leftCenter);
  const iod = Math.hypot(leftCenter.x - rightCenter.x, leftCenter.y - rightCenter.y);
  if (!(iod > 1e-6)) {
    throw new GazeCalibrationError('GAZE_LANDMARKS_INVALID', 'Degenerate eye geometry: inter-ocular distance is zero');
  }

  const toDeg = 180 / Math.PI;
  const yawDeg = Math.atan2((nose.x - eyeMid.x) / iod, 1) * toDeg;
  const pitchDeg = Math.atan2((nose.y - eyeMid.y) / iod - REST_NOSE_DROP_RATIO, 1) * toDeg;
  const rollDeg = Math.atan2(leftCenter.y - rightCenter.y, leftCenter.x - rightCenter.x) * toDeg;
  return { yawDeg, pitchDeg, rollDeg };
}

export type EyeOpennessConfidence = {
  /** 0..1 across both eyes, derived from eyelid opening / eye width. */
  readonly confidence: number;
  readonly rightRatio: number;
  readonly leftRatio: number;
};

/** Blink / eyelid-closure confidence: open eyes (~0.28+ ratio) → 1, closed eyes (≤ 0.08) → 0. */
export function estimateEyeOpenness(landmarks: readonly Landmark3D[]): EyeOpennessConfidence {
  assertLandmarks(landmarks);
  const ratioOf = (topIdx: number, bottomIdx: number, outerIdx: number, innerIdx: number): number => {
    const top = landmarks[topIdx] as Landmark3D;
    const bottom = landmarks[bottomIdx] as Landmark3D;
    const width = dist(landmarks[outerIdx] as Landmark3D, landmarks[innerIdx] as Landmark3D);
    if (!(width > 1e-6)) return 0;
    return Math.abs(bottom.y - top.y) / width;
  };
  const rightRatio = ratioOf(
    FACE_MESH_INDICES.RIGHT_EYE_TOP,
    FACE_MESH_INDICES.RIGHT_EYE_BOTTOM,
    FACE_MESH_INDICES.RIGHT_EYE_OUTER,
    FACE_MESH_INDICES.RIGHT_EYE_INNER,
  );
  const leftRatio = ratioOf(
    FACE_MESH_INDICES.LEFT_EYE_TOP,
    FACE_MESH_INDICES.LEFT_EYE_BOTTOM,
    FACE_MESH_INDICES.LEFT_EYE_OUTER,
    FACE_MESH_INDICES.LEFT_EYE_INNER,
  );
  const map = (ratio: number): number => Math.min(1, Math.max(0, (ratio - 0.08) / 0.2));
  const confidence = (map(rightRatio) + map(leftRatio)) / 2;
  return { confidence, rightRatio, leftRatio };
}

export interface HeadPoseCompensationResult {
  readonly features: GazeFeatures;
  readonly rawFeatures: GazeFeatures;
  readonly pose: HeadPoseEstimate;
  readonly poseDeltaDeg: { readonly yawDeg: number; readonly pitchDeg: number };
  readonly shifted: boolean;
}

/**
 * Head-pose compensation (Tier A step 2): when yaw/pitch drift beyond
 * `HEAD_POSE_SHIFT_THRESHOLD_DEG` from the current baseline, the feature-space
 * jump observed at that moment is folded into a bias so the downstream
 * calibration keeps predicting the same gaze point for an unchanged gaze.
 */
export class HeadPoseCompensator {
  private baselinePose: HeadPoseEstimate | null = null;
  private baselineRawFeatures: GazeFeatures | null = null;
  private lastRawFeatures: GazeFeatures | null = null;
  private bias: [number, number, number, number] = [0, 0, 0, 0];

  constructor(private readonly thresholdDeg: number = HEAD_POSE_SHIFT_THRESHOLD_DEG) {}

  get isCalibrated(): boolean {
    return this.baselinePose !== null;
  }

  /** Anchor the pose baseline at the calibration reference frame. */
  calibrate(landmarks: readonly Landmark3D[]): HeadPoseEstimate {
    const pose = estimateHeadPose(landmarks);
    const raw = extractGazeFeatures(landmarks);
    this.baselinePose = pose;
    this.baselineRawFeatures = raw;
    this.lastRawFeatures = raw;
    this.bias = [0, 0, 0, 0];
    return pose;
  }

  reset(): void {
    this.baselinePose = null;
    this.baselineRawFeatures = null;
    this.lastRawFeatures = null;
    this.bias = [0, 0, 0, 0];
  }

  process(landmarks: readonly Landmark3D[]): HeadPoseCompensationResult {
    const pose = estimateHeadPose(landmarks);
    const raw = extractGazeFeatures(landmarks);

    if (this.baselinePose === null || this.lastRawFeatures === null) {
      this.baselinePose = pose;
      this.baselineRawFeatures = raw;
      this.lastRawFeatures = raw;
      return {
        features: raw,
        rawFeatures: raw,
        pose,
        poseDeltaDeg: { yawDeg: 0, pitchDeg: 0 },
        shifted: false,
      };
    }

    const yawDelta = pose.yawDeg - this.baselinePose.yawDeg;
    const pitchDelta = pose.pitchDeg - this.baselinePose.pitchDeg;
    let shifted = false;
    if (Math.abs(yawDelta) > this.thresholdDeg || Math.abs(pitchDelta) > this.thresholdDeg) {
      // Fold the feature jump caused by the pose change into the bias; keep the
      // bias bounded so runaway drift cannot accumulate indefinitely.
      const limit = 0.25;
      for (let i = 0; i < 4; i += 1) {
        const next = this.bias[i] + (raw[i] - this.lastRawFeatures[i]);
        this.bias[i] = Math.max(-limit, Math.min(limit, next));
      }
      this.baselinePose = pose;
      this.baselineRawFeatures = raw;
      shifted = true;
    }
    this.lastRawFeatures = raw;

    const features: GazeFeatures = [
      raw[0] - this.bias[0],
      raw[1] - this.bias[1],
      raw[2] - this.bias[2],
      raw[3] - this.bias[3],
    ];
    return {
      features,
      rawFeatures: raw,
      pose,
      poseDeltaDeg: { yawDeg: yawDelta, pitchDeg: pitchDelta },
      shifted,
    };
  }

  /** Current accumulated bias and baseline, for diagnostics / persistence. */
  snapshot(): { readonly bias: GazeFeatures; readonly baselinePose: HeadPoseEstimate | null; readonly baselineFeatures: GazeFeatures | null } {
    return {
      bias: [this.bias[0], this.bias[1], this.bias[2], this.bias[3]],
      baselinePose: this.baselinePose,
      baselineFeatures: this.baselineRawFeatures,
    };
  }
}

// ------------------------------------------------------------------ Calibration

export interface CalibrationTarget {
  readonly x: number;
  readonly y: number;
}

export interface CalibrationSample {
  readonly features: readonly number[];
  readonly target: CalibrationTarget;
}

export interface KernelRidgeOptions {
  /** RBF kernel width: `k(a,b) = exp(-gamma * ||a-b||^2)`. Omit to auto-fit via the median-heuristic `1 / (2 * meanSqDist)`. */
  readonly gamma?: number;
  /** Ridge regularisation. Defaults to 0.01. */
  readonly lambda?: number;
  /** Persisted monitor / device identity for per-device calibration profiles. */
  readonly deviceId?: string;
  readonly dpiScale?: number;
}

export interface CalibrationProfileJson {
  readonly version: 1;
  readonly kind: 'kernel_ridge_rbf';
  readonly deviceId: string;
  readonly dpiScale: number;
  readonly gamma: number;
  readonly lambda: number;
  readonly featureDim: number;
  readonly sampleCount: number;
  readonly trainingRmse: number;
  readonly trainFeatures: readonly (readonly number[])[];
  readonly alphaX: readonly number[];
  readonly alphaY: readonly number[];
}

/** 5-point or 9-point on-screen calibration targets in normalized [0,1] coordinates. */
export function createCalibrationTargets(points: 5 | 9): readonly CalibrationTarget[] {
  const INSET = 0.1;
  if (points === 5) {
    return [
      { x: INSET, y: INSET },
      { x: 1 - INSET, y: INSET },
      { x: 0.5, y: 0.5 },
      { x: INSET, y: 1 - INSET },
      { x: 1 - INSET, y: 1 - INSET },
    ];
  }
  const axis = [INSET, 0.5, 1 - INSET];
  const targets: CalibrationTarget[] = [];
  for (const y of axis) {
    for (const x of axis) {
      targets.push({ x, y });
    }
  }
  return targets;
}

function solveLinearSystem(matrix: number[][], rhs: number[]): number[] {
  const n = rhs.length;
  const a = matrix.map((row, i) => [...row, rhs[i] as number]);
  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    let pivotAbs = Math.abs(a[col]?.[col] ?? 0);
    for (let row = col + 1; row < n; row += 1) {
      const candidate = Math.abs(a[row]?.[col] ?? 0);
      if (candidate > pivotAbs) {
        pivotAbs = candidate;
        pivot = row;
      }
    }
    if (!(pivotAbs > 1e-12)) {
      throw new GazeCalibrationError('GAZE_CALIBRATION_SINGULAR', 'Calibration system is singular; collect distinct targets or raise lambda');
    }
    if (pivot !== col) {
      const tmp = a[col] as number[];
      a[col] = a[pivot] as number[];
      a[pivot] = tmp;
    }
    const pivotRow = a[col] as number[];
    const pivotValue = pivotRow[col] as number;
    for (let row = col + 1; row < n; row += 1) {
      const targetRow = a[row] as number[];
      const factor = (targetRow[col] as number) / pivotValue;
      if (factor === 0) continue;
      for (let k = col; k <= n; k += 1) {
        targetRow[k] = (targetRow[k] as number) - factor * (pivotRow[k] as number);
      }
    }
  }
  const solution = new Array<number>(n).fill(0);
  for (let row = n - 1; row >= 0; row -= 1) {
    const rowValues = a[row] as number[];
    let sum = rowValues[n] as number;
    for (let k = row + 1; k < n; k += 1) {
      sum -= (rowValues[k] as number) * (solution[k] as number);
    }
    solution[row] = sum / (rowValues[row] as number);
  }
  return solution;
}

function rbf(a: readonly number[], b: readonly number[], gamma: number): number {
  let sq = 0;
  for (let i = 0; i < a.length; i += 1) {
    const d = (a[i] as number) - (b[i] as number);
    sq += d * d;
  }
  return Math.exp(-gamma * sq);
}

/**
 * 5/9-point kernel ridge regression mapping normalized eye features → screen
 * coordinates (Tier A step 4). Solved in closed form: `(K + λI) α = y`.
 */
export class KernelRidgeCalibration {
  /** Resolved RBF width; auto-fitted during `fit()` when no explicit gamma was supplied. */
  gamma: number;
  readonly lambda: number;
  readonly deviceId: string;
  readonly dpiScale: number;

  private readonly configuredGamma: number | undefined;
  private trainFeatures: number[][] = [];
  private alphaX: number[] = [];
  private alphaY: number[] = [];
  private fitted = false;
  private trainingRmseValue = 0;

  constructor(options: KernelRidgeOptions = {}) {
    if (options.gamma !== undefined && !(options.gamma > 0)) {
      throw new GazeCalibrationError('GAZE_CALIBRATION_INVALID_PROFILE', 'gamma must be > 0 when provided');
    }
    this.configuredGamma = options.gamma;
    this.gamma = options.gamma ?? 1;
    this.lambda = options.lambda ?? 0.01;
    this.deviceId = options.deviceId ?? 'default';
    this.dpiScale = options.dpiScale ?? 1;
    if (!(this.lambda >= 0) || !Number.isFinite(this.lambda)) {
      throw new GazeCalibrationError('GAZE_CALIBRATION_INVALID_PROFILE', 'lambda must be >= 0');
    }
  }

  get isFitted(): boolean {
    return this.fitted;
  }

  get sampleCount(): number {
    return this.trainFeatures.length;
  }

  get trainingRmse(): number {
    return this.trainingRmseValue;
  }

  fit(samples: readonly CalibrationSample[]): void {
    if (!Array.isArray(samples) || samples.length < 5) {
      throw new GazeCalibrationError(
        'GAZE_CALIBRATION_INSUFFICIENT_SAMPLES',
        `At least 5 calibration samples are required, received ${Array.isArray(samples) ? samples.length : 0}`,
      );
    }
    const dim = samples[0]?.features.length ?? 0;
    if (dim === 0) {
      throw new GazeCalibrationError('GAZE_CALIBRATION_INVALID_SAMPLE', 'Calibration samples need at least one feature');
    }
    const features: number[][] = [];
    const targetX: number[] = [];
    const targetY: number[] = [];
    for (const sample of samples) {
      if (
        !sample ||
        !Array.isArray(sample.features) ||
        sample.features.length !== dim ||
        sample.features.some((v: number) => !isFiniteNumber(v)) ||
        !sample.target ||
        !isFiniteNumber(sample.target.x) ||
        !isFiniteNumber(sample.target.y)
      ) {
        throw new GazeCalibrationError('GAZE_CALIBRATION_INVALID_SAMPLE', 'Calibration sample has malformed features or target');
      }
      features.push([...sample.features]);
      targetX.push(sample.target.x);
      targetY.push(sample.target.y);
    }

    const n = features.length;
    if (this.configuredGamma === undefined) {
      // Median/mean heuristic: keep the RBF kernel well-conditioned for the
      // observed feature scale (eye offsets are ~1e-2, so a fixed gamma like 4
      // would collapse every kernel entry to ~1).
      let sumSq = 0;
      let pairs = 0;
      for (let i = 0; i < n; i += 1) {
        for (let j = i + 1; j < n; j += 1) {
          const a = features[i] as number[];
          const b = features[j] as number[];
          let sq = 0;
          for (let k = 0; k < dim; k += 1) {
            const d = (a[k] as number) - (b[k] as number);
            sq += d * d;
          }
          sumSq += sq;
          pairs += 1;
        }
      }
      const meanSq = pairs > 0 ? sumSq / pairs : 0;
      this.gamma = meanSq > 1e-12 ? 1 / (2 * meanSq) : 1;
    }
    const matrix: number[][] = [];
    for (let i = 0; i < n; i += 1) {
      const row: number[] = [];
      for (let j = 0; j < n; j += 1) {
        row.push(rbf(features[i] as number[], features[j] as number[], this.gamma));
      }
      (row as number[])[i] = (row[i] as number) + this.lambda;
      matrix.push(row);
    }

    const alphaX = solveLinearSystem(matrix, targetX);
    const alphaY = solveLinearSystem(matrix, targetY);

    let sqErr = 0;
    for (let i = 0; i < n; i += 1) {
      let px = 0;
      let py = 0;
      for (let j = 0; j < n; j += 1) {
        const k = rbf(features[i] as number[], features[j] as number[], this.gamma);
        px += (alphaX[j] as number) * k;
        py += (alphaY[j] as number) * k;
      }
      sqErr += ((px - (targetX[i] as number)) ** 2 + (py - (targetY[i] as number)) ** 2) / 2;
    }

    this.trainFeatures = features;
    this.alphaX = alphaX;
    this.alphaY = alphaY;
    this.fitted = true;
    this.trainingRmseValue = Math.sqrt(sqErr / n);
  }

  predict(features: readonly number[]): CalibrationTarget {
    if (!this.fitted) {
      throw new GazeCalibrationError('GAZE_CALIBRATION_NOT_FITTED', 'Calibration model has not been fitted');
    }
    if (!Array.isArray(features) || features.length !== (this.trainFeatures[0]?.length ?? -1)) {
      throw new GazeCalibrationError(
        'GAZE_FEATURE_DIM_MISMATCH',
        `Expected ${this.trainFeatures[0]?.length ?? 0} features, received ${Array.isArray(features) ? features.length : 0}`,
      );
    }
    if (features.some((v) => !isFiniteNumber(v))) {
      throw new GazeCalibrationError('GAZE_CALIBRATION_INVALID_SAMPLE', 'Gaze features contain non-finite values');
    }
    let x = 0;
    let y = 0;
    for (let i = 0; i < this.trainFeatures.length; i += 1) {
      const k = rbf(features, this.trainFeatures[i] as number[], this.gamma);
      x += (this.alphaX[i] as number) * k;
      y += (this.alphaY[i] as number) * k;
    }
    return { x, y };
  }

  toJSON(): CalibrationProfileJson {
    if (!this.fitted) {
      throw new GazeCalibrationError('GAZE_CALIBRATION_NOT_FITTED', 'Cannot serialise an unfitted calibration model');
    }
    return {
      version: 1,
      kind: 'kernel_ridge_rbf',
      deviceId: this.deviceId,
      dpiScale: this.dpiScale,
      gamma: this.gamma,
      lambda: this.lambda,
      featureDim: this.trainFeatures[0]?.length ?? 0,
      sampleCount: this.trainFeatures.length,
      trainingRmse: this.trainingRmseValue,
      trainFeatures: this.trainFeatures.map((row) => [...row]),
      alphaX: [...this.alphaX],
      alphaY: [...this.alphaY],
    };
  }

  static fromJSON(profile: unknown): KernelRidgeCalibration {
    if (typeof profile !== 'object' || profile === null) {
      throw new GazeCalibrationError('GAZE_CALIBRATION_INVALID_PROFILE', 'Calibration profile must be an object');
    }
    const p = profile as Partial<CalibrationProfileJson>;
    if (
      p.version !== 1 ||
      p.kind !== 'kernel_ridge_rbf' ||
      !isFiniteNumber(p.gamma) ||
      !isFiniteNumber(p.lambda) ||
      !isFiniteNumber(p.featureDim) ||
      !Array.isArray(p.trainFeatures) ||
      !Array.isArray(p.alphaX) ||
      !Array.isArray(p.alphaY)
    ) {
      throw new GazeCalibrationError('GAZE_CALIBRATION_INVALID_PROFILE', 'Calibration profile is missing required fields');
    }
    const n = p.trainFeatures.length;
    if (n < 5 || p.alphaX.length !== n || p.alphaY.length !== n) {
      throw new GazeCalibrationError('GAZE_CALIBRATION_INVALID_PROFILE', 'Calibration profile has inconsistent sample arrays');
    }
    const dim = p.featureDim;
    if (dim <= 0) {
      throw new GazeCalibrationError('GAZE_CALIBRATION_INVALID_PROFILE', 'Calibration profile has invalid featureDim');
    }
    for (let i = 0; i < n; i += 1) {
      const row = p.trainFeatures[i] as readonly number[] | undefined;
      if (
        !Array.isArray(row) ||
        row.length !== dim ||
        row.some((v: number) => !isFiniteNumber(v)) ||
        !isFiniteNumber(p.alphaX[i]) ||
        !isFiniteNumber(p.alphaY[i])
      ) {
        throw new GazeCalibrationError('GAZE_CALIBRATION_INVALID_PROFILE', `Calibration profile entry ${i} is malformed`);
      }
    }
    const model = new KernelRidgeCalibration({
      gamma: p.gamma,
      lambda: p.lambda,
      deviceId: typeof p.deviceId === 'string' ? p.deviceId : 'default',
      dpiScale: isFiniteNumber(p.dpiScale) ? p.dpiScale : 1,
    });
    model.trainFeatures = p.trainFeatures.map((row) => [...row]);
    model.alphaX = [...p.alphaX];
    model.alphaY = [...p.alphaY];
    model.fitted = true;
    model.trainingRmseValue = isFiniteNumber(p.trainingRmse) ? p.trainingRmse : 0;
    return model;
  }
}

// ------------------------------------------------------------------ Storage

export interface CalibrationStoragePort {
  load(deviceId: string, dpiScale: number): unknown | null;
  save(profile: CalibrationProfileJson): void;
  remove?(deviceId: string, dpiScale: number): void;
}

export class InMemoryCalibrationStorage implements CalibrationStoragePort {
  private readonly store = new Map<string, string>();

  private key(deviceId: string, dpiScale: number): string {
    return `${deviceId}::${dpiScale}`;
  }

  load(deviceId: string, dpiScale: number): unknown | null {
    const raw = this.store.get(this.key(deviceId, dpiScale));
    if (raw === undefined) return null;
    return JSON.parse(raw) as unknown;
  }

  save(profile: CalibrationProfileJson): void {
    this.store.set(this.key(profile.deviceId, profile.dpiScale), JSON.stringify(profile));
  }

  remove(deviceId: string, dpiScale: number): void {
    this.store.delete(this.key(deviceId, dpiScale));
  }
}

function sanitizeFileToken(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, '_');
}

/** One JSON profile per `(deviceId, dpiScale)` under `directory`; writes are atomic (temp + rename). */
export class FileCalibrationStorage implements CalibrationStoragePort {
  constructor(private readonly directory: string) {}

  private filePath(deviceId: string, dpiScale: number): string {
    return join(this.directory, `gaze-calibration_${sanitizeFileToken(deviceId)}_dpi${dpiScale}.json`);
  }

  load(deviceId: string, dpiScale: number): unknown | null {
    let raw: string;
    try {
      raw = readFileSync(this.filePath(deviceId, dpiScale), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      throw new GazeCalibrationError('GAZE_CALIBRATION_INVALID_PROFILE', `Calibration file for ${deviceId}@${dpiScale} is not valid JSON`);
    }
  }

  save(profile: CalibrationProfileJson): void {
    mkdirSync(this.directory, { recursive: true });
    const path = this.filePath(profile.deviceId, profile.dpiScale);
    const tmp = `${path}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, `${JSON.stringify(profile, null, 2)}\n`, 'utf8');
      renameSync(tmp, path);
    } finally {
      try {
        unlinkSync(tmp);
      } catch {
        // renamed or never created
      }
    }
  }

  remove(deviceId: string, dpiScale: number): void {
    try {
      unlinkSync(this.filePath(deviceId, dpiScale));
    } catch {
      // already absent
    }
  }
}

/** Per-device, per-DPI calibration profile persistence (Tier A step 4). */
export class GazeCalibrationRepository {
  constructor(private readonly storage: CalibrationStoragePort) {}

  save(model: KernelRidgeCalibration): CalibrationProfileJson {
    const profile = model.toJSON();
    this.storage.save(profile);
    return profile;
  }

  load(deviceId: string, dpiScale: number): KernelRidgeCalibration | null {
    const raw = this.storage.load(deviceId, dpiScale);
    if (raw === null || raw === undefined) return null;
    const model = KernelRidgeCalibration.fromJSON(raw);
    if (model.deviceId !== deviceId || model.dpiScale !== dpiScale) {
      throw new GazeCalibrationError(
        'GAZE_CALIBRATION_INVALID_PROFILE',
        `Stored calibration profile belongs to ${model.deviceId}@${model.dpiScale}, expected ${deviceId}@${dpiScale}`,
      );
    }
    return model;
  }

  remove(deviceId: string, dpiScale: number): void {
    this.storage.remove?.(deviceId, dpiScale);
  }
}

// ------------------------------------------------------------------ Gaze samples

/**
 * Convert a predicted normalized screen point to a `GazeSample` for downstream
 * filter/detector stages, clamping out-of-screen predictions into [0,1].
 */
export function toGazeSample(target: CalibrationTarget, confidence: number, ts: TimestampMs): GazeSample {
  return {
    x: Math.min(1, Math.max(0, target.x)),
    y: Math.min(1, Math.max(0, target.y)),
    conf: Math.min(1, Math.max(0, confidence)),
    ts,
  };
}
