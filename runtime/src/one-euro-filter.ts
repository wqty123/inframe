/**
 * One Euro Filter (1€ filter) — shared runtime helper for velocity-adaptive
 * low-pass smoothing of gaze samples (EyeTrax debounce) and Spatial Ink strokes.
 *
 * Attribution: algorithm by Géry Casiez, Nicolas Roussel and Daniel Vogel,
 * "1€ Filter: A Simple Speed-Based Low-Pass Filter for Noisy Input in
 * Interactive Systems", CHI 2012, doi:10.1145/2207676.2208639.
 * Reference implementation: https://github.com/casiez/OneEuroFilter (the
 * published npm package \`1eurofilter\` declares BSD-3-Clause). This file is an
 * independent TypeScript implementation of the published equations, not a
 * copy of upstream source.
 *
 * A first-order low-pass filter with an adaptive cutoff: a low cutoff at low
 * speed suppresses jitter, while speed raises the cutoff to cut lag during
 * fast saccades and strokes. The filter reads timestamps only (no wall clock)
 * and fails closed on non-finite input or non-increasing timestamps.
 */

import type { Point, TimestampMs } from './types.js';

export const ONE_EURO_DEFAULT_MIN_CUTOFF = 1.0;
export const ONE_EURO_DEFAULT_BETA = 0.007;
export const ONE_EURO_DEFAULT_D_CUTOFF = 1.0;

export interface OneEuroFilterParameters {
  /** Minimum cutoff frequency in Hz (default 1.0). Lower -> more jitter reduction. */
  readonly minCutoff?: number;
  /** Speed coefficient (default 0.007). Higher -> less lag on fast motion. */
  readonly beta?: number;
  /** Cutoff frequency for the derivative estimate in Hz (default 1.0). */
  readonly dCutoff?: number;
}

function positiveFinite(value: number, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError('one-euro ' + field + ' must be a positive finite number');
  }
  return value;
}

function nonNegativeFinite(value: number, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError('one-euro ' + field + ' must be a finite non-negative number');
  }
  return value;
}

/** First-order low-pass alpha: alpha = 1 / (1 + tau / dt), tau = 1 / (2 * pi * cutoff). */
export function oneEuroAlpha(cutoffHz: number, dtSec: number): number {
  const tau = 1 / (2 * Math.PI * cutoffHz);
  return 1 / (1 + tau / dtSec);
}

function validateOneEuroParameters(parameters: OneEuroFilterParameters): {
  readonly minCutoff: number;
  readonly beta: number;
  readonly dCutoff: number;
} {
  if (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)) {
    throw new TypeError('one-euro filter parameters must be an object');
  }
  return {
    minCutoff: positiveFinite(parameters.minCutoff ?? ONE_EURO_DEFAULT_MIN_CUTOFF, 'minCutoff'),
    beta: nonNegativeFinite(parameters.beta ?? ONE_EURO_DEFAULT_BETA, 'beta'),
    dCutoff: positiveFinite(parameters.dCutoff ?? ONE_EURO_DEFAULT_D_CUTOFF, 'dCutoff'),
  };
}

/**
 * Scalar 1€ filter. Returns null for non-finite input or a timestamp that does
 * not advance, leaving the last stable state untouched (fail closed).
 */
export class OneEuroFilter {
  readonly minCutoff: number;
  readonly beta: number;
  readonly dCutoff: number;
  private prevValue: number | null = null;
  private prevFiltered: number | null = null;
  private prevDerivative = 0;
  private prevTs: number | null = null;

  constructor(parameters: OneEuroFilterParameters = {}) {
    const resolved = validateOneEuroParameters(parameters);
    this.minCutoff = resolved.minCutoff;
    this.beta = resolved.beta;
    this.dCutoff = resolved.dCutoff;
  }

  /** Latest filtered value, or null before the first accepted sample / after reset. */
  get lastValue(): number | null {
    return this.prevFiltered;
  }

  filter(value: number, timestampMs: TimestampMs): number | null {
    if (!Number.isFinite(value) || !Number.isFinite(timestampMs)) return null;
    if (this.prevValue === null || this.prevFiltered === null || this.prevTs === null) {
      this.prevValue = value;
      this.prevFiltered = value;
      this.prevDerivative = 0;
      this.prevTs = timestampMs;
      return value;
    }
    if (timestampMs <= this.prevTs) return null;
    const dtSec = Math.max(1e-4, (timestampMs - this.prevTs) / 1000);
    const rawDerivative = (value - this.prevValue) / dtSec;
    const aDerivative = oneEuroAlpha(this.dCutoff, dtSec);
    this.prevDerivative = aDerivative * rawDerivative + (1 - aDerivative) * this.prevDerivative;
    const cutoff = this.minCutoff + this.beta * Math.abs(this.prevDerivative);
    const alpha = oneEuroAlpha(cutoff, dtSec);
    const filtered = alpha * value + (1 - alpha) * this.prevFiltered;
    this.prevValue = value;
    this.prevFiltered = filtered;
    this.prevTs = timestampMs;
    return filtered;
  }

  reset(): void {
    this.prevValue = null;
    this.prevFiltered = null;
    this.prevDerivative = 0;
    this.prevTs = null;
  }
}

/**
 * 2D 1€ filter shared by the EyeTrax gaze debounce path
 * (ExternalGazeStreamAdapter) and Spatial Ink stroke smoothing. Speed is the
 * vector magnitude of the filtered derivative so both axes share one adaptive
 * cutoff. The positional constructor signature is the original one.
 */
export class OneEuroFilter2D {
  readonly minCutoff: number;
  readonly beta: number;
  readonly dCutoff: number;
  private prevX: number | null = null;
  private prevY: number | null = null;
  private prevDx = 0;
  private prevDy = 0;
  private prevTs: TimestampMs | null = null;

  constructor(
    minCutoff = ONE_EURO_DEFAULT_MIN_CUTOFF,
    beta = ONE_EURO_DEFAULT_BETA,
    dCutoff = ONE_EURO_DEFAULT_D_CUTOFF,
  ) {
    this.minCutoff = positiveFinite(minCutoff, 'minCutoff');
    this.beta = nonNegativeFinite(beta, 'beta');
    this.dCutoff = positiveFinite(dCutoff, 'dCutoff');
  }

  private alpha(cutoff: number, dtSec: number): number {
    return oneEuroAlpha(cutoff, dtSec);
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

/** One ordered Spatial Ink pointer sample (pixel coordinates + monotonic ms timestamp). */
export interface OneEuroStrokeSample {
  readonly x: number;
  readonly y: number;
  readonly tsMs: number;
}

/**
 * Smooth an ordered ink stroke with one fresh OneEuroFilter2D. The returned
 * array is aligned with the input: rejected samples (non-finite, zero dt or
 * rolled-back timestamp) become null and the filter state is not disturbed.
 */
export function smoothOneEuroStroke(
  samples: readonly OneEuroStrokeSample[],
  parameters: OneEuroFilterParameters = {},
): readonly (Point | null)[] {
  const resolved = validateOneEuroParameters(parameters);
  const filter = new OneEuroFilter2D(resolved.minCutoff, resolved.beta, resolved.dCutoff);
  return samples.map((sample) => filter.filter(sample.x, sample.y, sample.tsMs));
}
