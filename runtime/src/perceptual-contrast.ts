/**
 * #374: perceptual contrast matching for overlays and adaptive typesetting.
 *
 * All visibility decisions are made in OKLab/OKLCH (sRGB -> linear RGB ->
 * LMS -> cube-root -> OKLab).  The plain OKLab Euclidean delta E is the
 * primary readability score, with OKLab lightness delta as a guard against
 * hue-only matches, plus a WCAG ratio reported for diagnostics only.
 *
 * Backgrounds may be solid colours, sampled gradients, or a repeating texture
 * tile / weighted palette. The solver evaluates the worst case over all
 * sampled colours: a light ink that is readable on half of a gradient is not
 * accepted. If no palette foreground works, it searches the smallest
 * translucent black/white plate alpha that makes every sample readable, then
 * reports an honest `ok:false` when the configured target is unreachable.
 */

import {
  isValidSrgbRgb,
  relativeLuminance,
  srgbChannelToLinear,
  type RgbTuple,
} from './optical-blend-policy.js';

export type PerceptualRgb = RgbTuple;

export interface OklabColor {
  readonly L: number;
  readonly a: number;
  readonly b: number;
}

export interface OklchColor {
  readonly L: number;
  readonly C: number;
  /** Hue in degrees [0, 360). */
  readonly h: number;
}

export const OKLAB_WHITE_L = 1;
export const PERCEPTUAL_CONTRAST_DEFAULT_TARGET_DELTA_E = 0.5;
export const PERCEPTUAL_CONTRAST_DEFAULT_TARGET_DELTA_L = 0.25;
export const PERCEPTUAL_CONTRAST_DEFAULT_MAX_PLATE_ALPHA = 0.85;
export const PERCEPTUAL_CONTRAST_DEFAULT_GRADIENT_SAMPLES = 9;
export const PERCEPTUAL_CONTRAST_DEFAULT_FOREGROUNDS: readonly PerceptualRgb[] = [
  [20, 20, 20],
  [245, 245, 245],
];
export const PERCEPTUAL_CONTRAST_DEFAULT_PLATES: readonly PerceptualRgb[] = [
  [0, 0, 0],
  [255, 255, 255],
];
const OKLAB_EPSILON = 1e-9;
const PLATE_ALPHA_SEARCH_STEPS = 24;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function copyRgb(rgb: PerceptualRgb): PerceptualRgb {
  return [rgb[0], rgb[1], rgb[2]];
}

function asRgb(value: unknown): PerceptualRgb | null {
  return isValidSrgbRgb(value) ? copyRgb(value) : null;
}

function linearSrgbToOklab(r: number, g: number, b: number): OklabColor {
  const l_ = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m_ = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s_ = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;
  const l = Math.cbrt(l_);
  const m = Math.cbrt(m_);
  const s = Math.cbrt(s_);
  return {
    L: 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  };
}

/** Convert an sRGB [0..255] tuple to OKLab; invalid input returns null. */
export function srgbToOklab(rgb: unknown): OklabColor | null {
  const valid = asRgb(rgb);
  if (!valid) return null;
  return linearSrgbToOklab(
    srgbChannelToLinear(valid[0] / 255),
    srgbChannelToLinear(valid[1] / 255),
    srgbChannelToLinear(valid[2] / 255),
  );
}

function oklabToLinearSrgb(lab: OklabColor): [number, number, number] {
  const l_ = lab.L + 0.3963377774 * lab.a + 0.2158037573 * lab.b;
  const m_ = lab.L - 0.1055613458 * lab.a - 0.0638541728 * lab.b;
  const s_ = lab.L - 0.0894841775 * lab.a - 1.2914855480 * lab.b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ];
}

function linearChannelToSrgb(channel: number): number {
  const c = clamp01(channel);
  if (c <= 0.0031308) return c * 12.92;
  return 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

function srgbBytesFromLinear(linear: readonly [number, number, number]): PerceptualRgb {
  return [
    Math.round(clamp01(linearChannelToSrgb(linear[0])) * 255),
    Math.round(clamp01(linearChannelToSrgb(linear[1])) * 255),
    Math.round(clamp01(linearChannelToSrgb(linear[2])) * 255),
  ];
}

/** Convert OKLab back to clamped 8-bit sRGB; non-finite input returns null. */
export function oklabToSrgb(lab: unknown): PerceptualRgb | null {
  const record = asRecord(lab);
  if (!record) return null;
  const L = finiteNumber(record.L);
  const a = finiteNumber(record.a);
  const b = finiteNumber(record.b);
  if (L === undefined || a === undefined || b === undefined) return null;
  return srgbBytesFromLinear(oklabToLinearSrgb({ L, a, b }));
}

/** Convert an sRGB tuple to OKLCH (L, chroma, hue degrees); invalid input returns null. */
export function srgbToOklch(rgb: unknown): OklchColor | null {
  const lab = srgbToOklab(rgb);
  return lab ? oklabToOklch(lab) : null;
}

export function oklabToOklch(lab: OklabColor): OklchColor {
  const C = Math.hypot(lab.a, lab.b);
  const hue = (Math.atan2(lab.b, lab.a) * 180) / Math.PI;
  return { L: lab.L, C, h: hue < 0 ? hue + 360 : hue };
}

export function oklchToOklab(lch: OklchColor): OklabColor {
  const radians = (lch.h * Math.PI) / 180;
  return { L: lch.L, a: lch.C * Math.cos(radians), b: lch.C * Math.sin(radians) };
}

/** Convert OKLCH back to clamped 8-bit sRGB; non-finite input returns null. */
export function oklchToSrgb(lch: unknown): PerceptualRgb | null {
  const record = asRecord(lch);
  if (!record) return null;
  const L = finiteNumber(record.L);
  const C = finiteNumber(record.C);
  const h = finiteNumber(record.h);
  if (L === undefined || C === undefined || h === undefined || C < 0) return null;
  return srgbBytesFromLinear(oklabToLinearSrgb(oklchToOklab({ L, C, h })));
}

/** OKLab Euclidean perceptual difference (delta E OK). */
export function deltaEOK(a: OklabColor, b: OklabColor): number {
  return Math.hypot(a.L - b.L, a.a - b.a, a.b - b.b);
}

export interface OklchDifference {
  readonly deltaE: number;
  readonly deltaL: number;
  readonly deltaC: number;
  /** Circular hue separation in degrees; 0 when both colours are achromatic. */
  readonly deltaH: number;
}

export function oklchDifference(a: OklchColor, b: OklchColor): OklchDifference {
  const deltaE = deltaEOK(oklchToOklab(a), oklchToOklab(b));
  let deltaH = 0;
  if (a.C > OKLAB_EPSILON || b.C > OKLAB_EPSILON) {
    const raw = Math.abs(a.h - b.h) % 360;
    deltaH = Math.min(raw, 360 - raw);
  }
  return { deltaE, deltaL: Math.abs(a.L - b.L), deltaC: Math.abs(a.C - b.C), deltaH };
}

/** Perceptual pair metrics between two sRGB colours. */
export interface PerceptualPairMetrics extends OklchDifference {
  readonly foreground: PerceptualRgb;
  readonly background: PerceptualRgb;
  readonly wcagContrastRatio: number;
}

export function measurePerceptualPair(foreground: unknown, background: unknown): PerceptualPairMetrics | null {
  const fg = asRgb(foreground);
  const bg = asRgb(background);
  if (!fg || !bg) return null;
  const fgOklch = srgbToOklch(fg);
  const bgOklch = srgbToOklch(bg);
  if (!fgOklch || !bgOklch) return null;
  return {
    ...oklchDifference(fgOklch, bgOklch),
    foreground: fg,
    background: bg,
    wcagContrastRatio: wcagContrastRatio(fg, bg),
  };
}

/** WCAG 2 relative-luminance contrast ratio, reported only as a secondary diagnostic. */
export function wcagContrastRatio(a: PerceptualRgb, b: PerceptualRgb): number {
  const ya = relativeLuminance(a);
  const yb = relativeLuminance(b);
  const bright = Math.max(ya, yb);
  const dark = Math.min(ya, yb);
  return (bright + 0.05) / (dark + 0.05);
}

export interface PerceptualGradientStop {
  readonly rgb: PerceptualRgb;
  /** Normalized position 0..1; omitted stops are distributed evenly. */
  readonly at?: number;
}

export interface SolidPerceptualBackground {
  readonly kind: 'solid';
  readonly rgb: PerceptualRgb;
}

export interface GradientPerceptualBackground {
  readonly kind: 'gradient';
  readonly stops: readonly PerceptualGradientStop[];
  /** Number of evenly spaced samples (default 9, bounded 2..64). */
  readonly sampleCount?: number;
}

export interface TexturePerceptualBackground {
  readonly kind: 'texture';
  /** Weighted colours representative of one repeating texture period. */
  readonly colors?: readonly PerceptualRgb[];
  readonly weights?: readonly number[];
  /** Or a repeating tile grid of constant-colour cells (row-major). */
  readonly tile?: readonly (readonly PerceptualRgb[])[];
}

export type PerceptualBackground =
  | PerceptualRgb
  | SolidPerceptualBackground
  | GradientPerceptualBackground
  | TexturePerceptualBackground;

export interface PerceptualBackgroundSample {
  readonly rgb: PerceptualRgb;
  /** Normalized weight (weights in the returned array sum to 1). */
  readonly weight: number;
}

function gradientSamples(stops: readonly PerceptualGradientStop[], sampleCount: number): PerceptualBackgroundSample[] | null {
  if (stops.length === 0) return null;
  const parsed: Array<{ rgb: PerceptualRgb; at: number }> = [];
  for (let i = 0; i < stops.length; i += 1) {
    const stop = stops[i]!;
    const rgb = asRgb(stop.rgb);
    if (!rgb) return null;
    const at = finiteNumber(stop.at);
    parsed.push({ rgb, at: at === undefined ? NaN : at });
  }
  const allPositioned = parsed.every((stop) => Number.isFinite(stop.at));
  if (allPositioned) {
    for (const stop of parsed) if (stop.at < 0 || stop.at > 1) return null;
    parsed.sort((a, b) => a.at - b.at);
  } else {
    const span = Math.max(1, parsed.length - 1);
    parsed.forEach((stop, index) => { stop.at = index / span; });
  }
  if (parsed.length === 1) return [{ rgb: copyRgb(parsed[0]!.rgb), weight: 1 }];
  const samples: PerceptualBackgroundSample[] = [];
  for (let i = 0; i < sampleCount; i += 1) {
    const position = i / (sampleCount - 1);
    let left = parsed[0]!;
    let right = parsed[parsed.length - 1]!;
    for (let j = 0; j < parsed.length - 1; j += 1) {
      if (position >= parsed[j]!.at && position <= parsed[j + 1]!.at) {
        left = parsed[j]!;
        right = parsed[j + 1]!;
        break;
      }
    }
    const span = right.at - left.at;
    const t = span <= OKLAB_EPSILON ? 0 : clamp01((position - left.at) / span);
    const rgb: PerceptualRgb = [
      left.rgb[0] + (right.rgb[0] - left.rgb[0]) * t,
      left.rgb[1] + (right.rgb[1] - left.rgb[1]) * t,
      left.rgb[2] + (right.rgb[2] - left.rgb[2]) * t,
    ];
    samples.push({ rgb, weight: 1 / sampleCount });
  }
  return samples;
}

function textureSamples(texture: TexturePerceptualBackground): PerceptualBackgroundSample[] | null {
  if (texture.tile !== undefined) {
    if (!Array.isArray(texture.tile) || texture.tile.length === 0) return null;
    const counts = new Map<string, { rgb: PerceptualRgb; count: number }>();
    let total = 0;
    for (const row of texture.tile) {
      if (!Array.isArray(row)) return null;
      for (const cell of row) {
        const rgb = asRgb(cell);
        if (!rgb) return null;
        const key = rgb.join(',');
        const entry = counts.get(key);
        if (entry) entry.count += 1;
        else counts.set(key, { rgb, count: 1 });
        total += 1;
      }
    }
    if (total === 0) return null;
    return [...counts.values()].map((entry) => ({ rgb: entry.rgb, weight: entry.count / total }));
  }
  if (!Array.isArray(texture.colors) || texture.colors.length === 0) return null;
  const colors: PerceptualRgb[] = [];
  for (const color of texture.colors) {
    const rgb = asRgb(color);
    if (!rgb) return null;
    colors.push(rgb);
  }
  let weights: number[];
  if (texture.weights === undefined) {
    weights = colors.map(() => 1 / colors.length);
  } else {
    if (!Array.isArray(texture.weights) || texture.weights.length !== colors.length) return null;
    weights = [];
    let total = 0;
    for (const raw of texture.weights) {
      const weight = finiteNumber(raw);
      if (weight === undefined || weight <= 0) return null;
      weights.push(weight);
      total += weight;
    }
    if (!(total > 0) || !Number.isFinite(total)) return null;
    weights = weights.map((weight) => weight / total);
  }
  return colors.map((rgb, index) => ({ rgb, weight: weights[index]! }));
}

/** Sample a solid/gradient/texture background into normalized weighted colours. */
export function samplePerceptualBackground(
  background: unknown,
  options: { readonly gradientSampleCount?: number } = {},
): readonly PerceptualBackgroundSample[] | null {
  if (isValidSrgbRgb(background)) return [{ rgb: copyRgb(background), weight: 1 }];
  const record = asRecord(background);
  if (!record) return null;
  switch (record.kind) {
    case 'solid': {
      const rgb = asRgb(record.rgb);
      return rgb ? [{ rgb, weight: 1 }] : null;
    }
    case 'gradient': {
      if (!Array.isArray(record.stops)) return null;
      const stops: PerceptualGradientStop[] = [];
      for (const raw of record.stops) {
        const stop = asRecord(raw);
        if (!stop) return null;
        const rgb = asRgb(stop.rgb);
        if (!rgb) return null;
        const at = finiteNumber(stop.at);
        stops.push({ rgb, ...(at !== undefined ? { at } : {}) });
      }
      const rawCount = finiteNumber(record.sampleCount) ?? options.gradientSampleCount ?? PERCEPTUAL_CONTRAST_DEFAULT_GRADIENT_SAMPLES;
      const sampleCount = Math.trunc(rawCount);
      if (!Number.isFinite(sampleCount) || sampleCount < 2 || sampleCount > 64) return null;
      return gradientSamples(stops, sampleCount);
    }
    case 'texture':
      return textureSamples(record as unknown as TexturePerceptualBackground);
    default:
      return null;
  }
}

export interface PerceptualPlate {
  readonly rgb: PerceptualRgb;
  readonly alpha: number;
}

export interface PerceptualContrastOptions {
  readonly foregroundCandidates?: readonly PerceptualRgb[];
  readonly plateCandidates?: readonly PerceptualRgb[];
  readonly targetDeltaE?: number;
  readonly targetDeltaL?: number;
  readonly maxPlateAlpha?: number;
  readonly allowPlate?: boolean;
  readonly gradientSampleCount?: number;
}

export type PerceptualContrastStrategy = 'foreground_only' | 'plate' | 'unmet';

export interface PerceptualContrastResult {
  readonly ok: boolean;
  readonly strategy: PerceptualContrastStrategy;
  readonly foreground: PerceptualRgb;
  /** Recommended overlay plate colour; null leaves the sampled background untouched. */
  readonly plate: PerceptualPlate | null;
  readonly minDeltaE: number;
  readonly meanDeltaE: number;
  readonly minDeltaL: number;
  readonly minWcagContrastRatio: number;
  readonly sampleCount: number;
  readonly targetDeltaE: number;
  readonly targetDeltaL: number;
}

function mixRgb(background: PerceptualRgb, plate: PerceptualRgb, alpha: number): PerceptualRgb {
  const a = clamp01(alpha);
  return [
    background[0] + (plate[0] - background[0]) * a,
    background[1] + (plate[1] - background[1]) * a,
    background[2] + (plate[2] - background[2]) * a,
  ];
}

interface PreparedBackgroundSample {
  readonly rgb: PerceptualRgb;
  readonly weight: number;
  readonly lab: OklabColor;
}

interface PairEvaluation {
  readonly foreground: PerceptualRgb;
  readonly plate: PerceptualRgb | null;
  readonly alpha: number;
  readonly minDeltaE: number;
  readonly meanDeltaE: number;
  readonly minDeltaL: number;
  readonly minWcagContrastRatio: number;
  readonly meets: boolean;
}

function evaluatePair(
  foreground: PerceptualRgb,
  foregroundLab: OklabColor,
  samples: readonly PreparedBackgroundSample[],
  plate: PerceptualRgb | null,
  alpha: number,
  targetDeltaE: number,
  targetDeltaL: number,
): PairEvaluation {
  let minDeltaE = Infinity;
  let meanDeltaE = 0;
  let minDeltaL = Infinity;
  let minWcagContrastRatio = Infinity;
  let weightSum = 0;
  const foregroundY = relativeLuminance(foreground);
  for (const sample of samples) {
    const effective = plate && alpha > 0 ? mixRgb(sample.rgb, plate, alpha) : sample.rgb;
    const bgLab = plate && alpha > 0 ? srgbToOklab(effective) : sample.lab;
    if (!bgLab) continue;
    const de = deltaEOK(foregroundLab, bgLab);
    const dl = Math.abs(foregroundLab.L - bgLab.L);
    const backgroundY = relativeLuminance(effective);
    const contrast = (Math.max(foregroundY, backgroundY) + 0.05) / (Math.min(foregroundY, backgroundY) + 0.05);
    if (de < minDeltaE) minDeltaE = de;
    if (dl < minDeltaL) minDeltaL = dl;
    if (contrast < minWcagContrastRatio) minWcagContrastRatio = contrast;
    meanDeltaE += de * sample.weight;
    weightSum += sample.weight;
  }
  const weightedMean = weightSum > 0 ? meanDeltaE / weightSum : 0;
  return {
    foreground,
    plate,
    alpha,
    minDeltaE: Number.isFinite(minDeltaE) ? minDeltaE : 0,
    meanDeltaE: weightedMean,
    minDeltaL: Number.isFinite(minDeltaL) ? minDeltaL : 0,
    minWcagContrastRatio: Number.isFinite(minWcagContrastRatio) ? minWcagContrastRatio : 1,
    meets: minDeltaE + 1e-9 >= targetDeltaE && minDeltaL + 1e-9 >= targetDeltaL,
  };
}

function pickBest(evaluations: readonly PairEvaluation[]): PairEvaluation | null {
  let best: PairEvaluation | null = null;
  for (const evaluation of evaluations) {
    if (best === null
      || evaluation.minDeltaE > best.minDeltaE + 1e-9
      || (Math.abs(evaluation.minDeltaE - best.minDeltaE) <= 1e-9 && evaluation.minDeltaL > best.minDeltaL + 1e-9)) {
      best = evaluation;
    }
  }
  return best;
}

function deficitScore(evaluation: PairEvaluation, targetDeltaE: number, targetDeltaL: number): number {
  const shortE = Math.max(0, targetDeltaE - evaluation.minDeltaE) / Math.max(1e-9, targetDeltaE);
  const shortL = Math.max(0, targetDeltaL - evaluation.minDeltaL) / Math.max(1e-9, targetDeltaL);
  return shortE + shortL;
}

function pickBestUnmet(
  evaluations: readonly PairEvaluation[],
  targetDeltaE: number,
  targetDeltaL: number,
): PairEvaluation | null {
  let best: PairEvaluation | null = null;
  let bestDeficit = Infinity;
  for (const evaluation of evaluations) {
    const deficit = deficitScore(evaluation, targetDeltaE, targetDeltaL);
    if (deficit < bestDeficit - 1e-9
      || (Math.abs(deficit - bestDeficit) <= 1e-9 && (best === null || evaluation.minDeltaE > best.minDeltaE))) {
      best = evaluation;
      bestDeficit = deficit;
    }
  }
  return best;
}

function resultFor(evaluation: PairEvaluation, strategy: PerceptualContrastStrategy, sampleCount: number, targetDeltaE: number, targetDeltaL: number): PerceptualContrastResult {
  return {
    ok: evaluation.meets,
    strategy,
    foreground: evaluation.foreground,
    plate: evaluation.plate && evaluation.alpha > 0 ? { rgb: evaluation.plate, alpha: evaluation.alpha } : null,
    minDeltaE: evaluation.minDeltaE,
    meanDeltaE: evaluation.meanDeltaE,
    minDeltaL: evaluation.minDeltaL,
    minWcagContrastRatio: evaluation.minWcagContrastRatio,
    sampleCount,
    targetDeltaE,
    targetDeltaL,
  };
}

/**
 * Pick a foreground ink and, if needed, the minimal translucent plate that makes
 * every sampled background readable. Candidate lists are validated fail-closed;
 * callers get null for invalid backgrounds/options and an honest ok:false when
 * the target is unreachable within the configured plate alpha budget.
 */
export function solvePerceptualContrast(
  background: PerceptualBackground,
  options: PerceptualContrastOptions = {},
): PerceptualContrastResult | null {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) return null;
  const targetDeltaE = options.targetDeltaE ?? PERCEPTUAL_CONTRAST_DEFAULT_TARGET_DELTA_E;
  const targetDeltaL = options.targetDeltaL ?? PERCEPTUAL_CONTRAST_DEFAULT_TARGET_DELTA_L;
  const maxPlateAlpha = options.maxPlateAlpha ?? PERCEPTUAL_CONTRAST_DEFAULT_MAX_PLATE_ALPHA;
  if (!Number.isFinite(targetDeltaE) || targetDeltaE <= 0) return null;
  if (!Number.isFinite(targetDeltaL) || targetDeltaL < 0) return null;
  if (!Number.isFinite(maxPlateAlpha) || maxPlateAlpha < 0 || maxPlateAlpha > 1) return null;
  if (options.allowPlate !== undefined && typeof options.allowPlate !== 'boolean') return null;
  const rawFg = options.foregroundCandidates ?? PERCEPTUAL_CONTRAST_DEFAULT_FOREGROUNDS;
  const rawPlates = options.plateCandidates ?? PERCEPTUAL_CONTRAST_DEFAULT_PLATES;
  if (!Array.isArray(rawFg) || rawFg.length === 0 || !Array.isArray(rawPlates)) return null;
  const foregrounds: PerceptualRgb[] = [];
  for (const candidate of rawFg) {
    const rgb = asRgb(candidate);
    if (!rgb) return null;
    foregrounds.push(rgb);
  }
  const plates: PerceptualRgb[] = [];
  for (const candidate of rawPlates) {
    const rgb = asRgb(candidate);
    if (!rgb) return null;
    plates.push(rgb);
  }
  const allowPlate = options.allowPlate !== false && maxPlateAlpha > 0;
  const rawSamples = samplePerceptualBackground(background, {
    ...(options.gradientSampleCount !== undefined ? { gradientSampleCount: options.gradientSampleCount } : {}),
  });
  if (!rawSamples || rawSamples.length === 0) return null;
  const samples: PreparedBackgroundSample[] = [];
  for (const sample of rawSamples) {
    const lab = srgbToOklab(sample.rgb);
    if (!lab) return null;
    samples.push({ rgb: sample.rgb, weight: sample.weight, lab });
  }
  const fgLabs = foregrounds.map((foreground) => srgbToOklab(foreground)!);

  const noPlate: PairEvaluation[] = [];
  for (let i = 0; i < foregrounds.length; i += 1) {
    noPlate.push(evaluatePair(foregrounds[i]!, fgLabs[i]!, samples, null, 0, targetDeltaE, targetDeltaL));
  }
  const passingForeground = pickBest(noPlate.filter((evaluation) => evaluation.meets).slice());
  if (passingForeground) {
    return resultFor(passingForeground, 'foreground_only', samples.length, targetDeltaE, targetDeltaL);
  }

  const plateEvaluations: PairEvaluation[] = [];
  if (allowPlate) {
    for (const plate of plates) {
      for (let i = 0; i < foregrounds.length; i += 1) {
        const foreground = foregrounds[i]!;
        const foregroundLab = fgLabs[i]!;
        const atMax = evaluatePair(foreground, foregroundLab, samples, plate, maxPlateAlpha, targetDeltaE, targetDeltaL);
        if (!atMax.meets) continue;
        let low = 0;
        let high = maxPlateAlpha;
        for (let step = 0; step < PLATE_ALPHA_SEARCH_STEPS; step += 1) {
          const middle = (low + high) / 2;
          const evaluated = evaluatePair(foreground, foregroundLab, samples, plate, middle, targetDeltaE, targetDeltaL);
          if (evaluated.meets) high = middle;
          else low = middle;
        }
        const atHigh = evaluatePair(foreground, foregroundLab, samples, plate, high, targetDeltaE, targetDeltaL);
        plateEvaluations.push({ ...atHigh, alpha: high });
      }
    }
  }
  const passingPlate = pickBest(passingPlateCandidates(plateEvaluations));
  if (passingPlate) {
    return resultFor(passingPlate, 'plate', samples.length, targetDeltaE, targetDeltaL);
  }

  const unmet: PairEvaluation[] = [...noPlate];
  if (allowPlate) {
    for (const plate of plates) {
      for (let i = 0; i < foregrounds.length; i += 1) {
        unmet.push(evaluatePair(foregrounds[i]!, fgLabs[i]!, samples, plate, maxPlateAlpha, targetDeltaE, targetDeltaL));
      }
    }
  }
  const bestUnmet = pickBestUnmet(unmet, targetDeltaE, targetDeltaL);
  if (!bestUnmet) return null;
  return resultFor(bestUnmet, 'unmet', samples.length, targetDeltaE, targetDeltaL);
}

function passingPlateCandidates(evaluations: readonly PairEvaluation[]): PairEvaluation[] {
  let bestAlpha = Infinity;
  for (const evaluation of evaluations) {
    if (evaluation.meets && evaluation.alpha < bestAlpha) bestAlpha = evaluation.alpha;
  }
  if (!Number.isFinite(bestAlpha)) return [];
  return evaluations.filter((evaluation) => evaluation.meets && evaluation.alpha <= bestAlpha + 1e-9);
}
