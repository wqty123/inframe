/**
 * Pure optical blend policy + APCA ink token mapping (#73/#99/#237).
 *
 * This module mirrors the pure math semantics of native/win-layer1/src/bg_sampler.rs
 * (#249) and maps the result to host theme tokens:
 *
 *   light sampled background + dark ink -> multiply (keeps paper texture)
 *   dark sampled background + light ink -> screen (luminous blend)
 *   invalid / no-contrast / forced-colors -> normal
 *
 * Low-contrast and high-saturation boundaries get the smallest adaptive
 * black/white scrim alpha that reaches the APCA target (never opaque, capped at
 * DEFAULT_SCRIM_MAX_ALPHA). A scrim is always a translucent color+alpha hint;
 * this module never recommends a solid card fill, border, shadow or popup.
 *
 * Invalid, NaN, infinite or out-of-range sRGB inputs fail open: the policy
 * returns ok=false, blendMode='normal', no scrim and contrast 0 without
 * throwing. reducedMotion / forcedColors are explicit degradation flags.
 */

export const APCA_VERSION = '0.1.9' as const;
export const APCA_BODY_TEXT_TARGET_LC = 75;
export const APCA_LARGE_TEXT_TARGET_LC = 60;
/** Default translucent scrim cap: never an opaque box. */
export const DEFAULT_SCRIM_MAX_ALPHA = 0.55;
export const SRGB_LINEAR_THRESHOLD = 0.04045;
export const HOST_POLARITY_THRESHOLD = 0.52;
/** HSV-style saturation boundary that marks a high-saturation background. */
export const HIGH_SATURATION_THRESHOLD = 0.72;

export const OPTICAL_BLEND_MODES = ['multiply', 'screen', 'normal'] as const;
export type OpticalBlendMode = (typeof OPTICAL_BLEND_MODES)[number];

export type RgbTuple = readonly [number, number, number];
export type HostPolarity = 'light' | 'dark';

const APCA_MAIN_TRC = 2.4;
const APCA_R_CO = 0.2126729;
const APCA_G_CO = 0.7151522;
const APCA_B_CO = 0.0721750;
const APCA_NORM_BG = 0.56;
const APCA_NORM_TXT = 0.57;
const APCA_REV_TXT = 0.62;
const APCA_REV_BG = 0.65;
const APCA_BLK_THRS = 0.022;
const APCA_BLK_CLMP = 1.414;
const APCA_SCALE_BOW = 1.14;
const APCA_SCALE_WOB = 1.14;
const APCA_LO_BOW_OFFSET = 0.027;
const APCA_LO_WOB_OFFSET = 0.027;
const APCA_DELTA_Y_MIN = 0.0005;
const APCA_LO_CLIP = 0.1;

const SCRIM_DARK: RgbTuple = [0, 0, 0];
const SCRIM_LIGHT: RgbTuple = [255, 255, 255];
const SCRIM_SEARCH_STEPS = 24;

export function isValidSrgbRgb(value: unknown): value is RgbTuple {
  if (!Array.isArray(value) || value.length !== 3) return false;
  for (let index = 0; index < 3; index += 1) {
    const channel = value[index];
    if (typeof channel !== 'number' || !Number.isFinite(channel) || channel < 0 || channel > 255) {
      return false;
    }
  }
  return true;
}

function copyRgb(value: RgbTuple): RgbTuple {
  return [value[0], value[1], value[2]];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Piecewise sRGB EOTF (WCAG relative luminance); invalid channels fail open to 0. */
export function srgbChannelToLinear(channel: number): number {
  if (!Number.isFinite(channel)) return 0;
  const c = Math.min(1, Math.max(0, channel));
  if (c <= SRGB_LINEAR_THRESHOLD) return c / 12.92;
  return Math.pow((c + 0.055) / 1.055, 2.4);
}

/** WCAG-style linear-light relative luminance of a valid sRGB [0..255] triple. */
export function relativeLuminance(rgb: unknown): number {
  if (!isValidSrgbRgb(rgb)) return 0;
  return 0.2126 * srgbChannelToLinear(rgb[0] / 255)
    + 0.7152 * srgbChannelToLinear(rgb[1] / 255)
    + 0.0722 * srgbChannelToLinear(rgb[2] / 255);
}

/** Host linear-light polarity: light background -> dark ink is the default pairing. */
export function polarityForSrgb(rgb: unknown): HostPolarity | null {
  if (!isValidSrgbRgb(rgb)) return null;
  return relativeLuminance(rgb) > HOST_POLARITY_THRESHOLD ? 'light' : 'dark';
}

/** HSV-style saturation of a valid sRGB triple (0 for invalid inputs). */
export function rgbSaturation(rgb: unknown): number {
  if (!isValidSrgbRgb(rgb)) return 0;
  const maximum = Math.max(rgb[0], rgb[1], rgb[2]);
  const minimum = Math.min(rgb[0], rgb[1], rgb[2]);
  return maximum <= 0 ? 0 : (maximum - minimum) / maximum;
}

function apcaYFromSrgb(rgb: RgbTuple): number {
  const linear = (channel: number): number => {
    const encoded = channel / 255;
    return Math.pow(encoded, APCA_MAIN_TRC);
  };
  return APCA_R_CO * linear(rgb[0])
    + APCA_G_CO * linear(rgb[1])
    + APCA_B_CO * linear(rgb[2]);
}

/** Raw APCA G-4g linear-light Y for a valid sRGB triple; invalid input -> 0. */
export function apcaSrgbY(rgb: unknown): number {
  return isValidSrgbRgb(rgb) ? apcaYFromSrgb(rgb) : 0;
}

function apcaBlackSoftClamp(y: number): number {
  return y > APCA_BLK_THRS ? y : y + Math.pow(APCA_BLK_THRS - y, APCA_BLK_CLMP);
}

/**
 * Signed APCA 0.1.9 Lc from raw linear-light Y values.
 * Positive = dark ink on light background; negative = light ink on dark background.
 * Non-finite/out-of-range Y values fail open to 0.
 */
export function apcaContrastFromLuminance(textY: number, backgroundY: number): number {
  if (!Number.isFinite(textY) || !Number.isFinite(backgroundY)) return 0;
  if (Math.min(textY, backgroundY) < 0 || Math.max(textY, backgroundY) > 1.1) return 0;
  const text = apcaBlackSoftClamp(textY);
  const background = apcaBlackSoftClamp(backgroundY);
  if (Math.abs(background - text) < APCA_DELTA_Y_MIN) return 0;
  if (background > text) {
    const raw = (Math.pow(background, APCA_NORM_BG) - Math.pow(text, APCA_NORM_TXT)) * APCA_SCALE_BOW;
    return (raw < APCA_LO_CLIP ? 0 : raw - APCA_LO_BOW_OFFSET) * 100;
  }
  const raw = (Math.pow(background, APCA_REV_BG) - Math.pow(text, APCA_REV_TXT)) * APCA_SCALE_WOB;
  return (raw > -APCA_LO_CLIP ? 0 : raw + APCA_LO_WOB_OFFSET) * 100;
}

/** Signed APCA Lc for two sRGB colors (ink first, background second). */
export function apcaContrast(textRgb: unknown, backgroundRgb: unknown): number {
  if (!isValidSrgbRgb(textRgb) || !isValidSrgbRgb(backgroundRgb)) return 0;
  return apcaContrastFromLuminance(apcaYFromSrgb(textRgb), apcaYFromSrgb(backgroundRgb));
}

function blendSrgbContinuous(backgroundRgb: RgbTuple, scrimRgb: RgbTuple, alpha: number): RgbTuple {
  const a = Math.min(1, Math.max(0, alpha));
  const inverse = 1 - a;
  return [
    backgroundRgb[0] * inverse + scrimRgb[0] * a,
    backgroundRgb[1] * inverse + scrimRgb[1] * a,
    backgroundRgb[2] * inverse + scrimRgb[2] * a,
  ];
}

/**
 * sRGB-space alpha blend rounded to 8-bit. Non-finite alpha returns the
 * unchanged background; finite alpha is clamped to 0..=1.
 */
export function blendSrgb(backgroundRgb: unknown, scrimRgb: unknown, alpha: unknown): RgbTuple {
  if (!isValidSrgbRgb(backgroundRgb)) return [0, 0, 0];
  if (!isValidSrgbRgb(scrimRgb)) return copyRgb(backgroundRgb);
  if (typeof alpha !== 'number' || !Number.isFinite(alpha)) return copyRgb(backgroundRgb);
  const blended = blendSrgbContinuous(backgroundRgb, scrimRgb, alpha);
  return [
    Math.min(255, Math.max(0, Math.round(blended[0]))),
    Math.min(255, Math.max(0, Math.round(blended[1]))),
    Math.min(255, Math.max(0, Math.round(blended[2]))),
  ];
}

function contrastWithScrim(
  textRgb: RgbTuple,
  backgroundRgb: RgbTuple,
  scrimRgb: RgbTuple,
  alpha: number,
): number {
  return apcaContrast(
    textRgb,
    blendSrgbContinuous(backgroundRgb, scrimRgb, alpha),
  );
}

function scrimAlphaForColor(
  textRgb: RgbTuple,
  backgroundRgb: RgbTuple,
  scrimRgb: RgbTuple,
  targetLc: number,
  maxAlpha: number,
): number | null {
  const meets = (alpha: number): boolean => {
    const lc = contrastWithScrim(textRgb, backgroundRgb, scrimRgb, alpha);
    return Number.isFinite(lc) && Math.abs(lc) >= targetLc;
  };
  if (meets(0)) return 0;
  if (maxAlpha <= 0 || !meets(maxAlpha)) return null;
  let low = 0;
  let high = maxAlpha;
  for (let step = 0; step < SCRIM_SEARCH_STEPS; step += 1) {
    const middle = (low + high) * 0.5;
    if (meets(middle)) high = middle;
    else low = middle;
  }
  return high;
}

/**
 * Minimal scrim alpha (0..=maxAlpha) that reaches targetLc, trying black and
 * white scrims and choosing the smaller alpha. Returns null for invalid
 * targets/limits or when the target is unreachable within maxAlpha.
 * targetLc <= 0 needs no scrim (0); NaN/non-finite inputs fail open.
 */
export function tryAdaptiveScrimAlpha(
  textRgb: unknown,
  backgroundRgb: unknown,
  targetLc: unknown,
  maxAlpha: unknown,
): number | null {
  if (!isValidSrgbRgb(textRgb) || !isValidSrgbRgb(backgroundRgb)) return null;
  if (typeof targetLc !== 'number' || !Number.isFinite(targetLc)) return null;
  if (typeof maxAlpha !== 'number' || !Number.isFinite(maxAlpha) || maxAlpha < 0) return null;
  if (targetLc <= 0) return 0;
  const cap = Math.min(1, maxAlpha);
  const current = apcaContrast(textRgb, backgroundRgb);
  if (!Number.isFinite(current)) return null;
  if (Math.abs(current) >= targetLc) return 0;
  let best: number | null = null;
  for (const scrimRgb of [SCRIM_DARK, SCRIM_LIGHT]) {
    const alpha = scrimAlphaForColor(textRgb, backgroundRgb, scrimRgb, targetLc, cap);
    if (alpha !== null && (best === null || alpha < best)) best = alpha;
  }
  return best;
}

/** Convenience wrapper: default cap, returns 0 for invalid/unreachable. */
export function adaptiveScrimAlpha(textRgb: unknown, backgroundRgb: unknown, targetLc: unknown): number {
  return tryAdaptiveScrimAlpha(textRgb, backgroundRgb, targetLc, DEFAULT_SCRIM_MAX_ALPHA) ?? 0;
}

export interface ScrimPlan {
  readonly inkRgb: RgbTuple;
  /** Null when no scrim is needed (scrimAlpha === 0). */
  readonly scrimRgb: RgbTuple | null;
  readonly scrimAlpha: number;
  readonly contrastLc: number;
  readonly targetLc: number;
  readonly meetsTarget: boolean;
}

function normalizedTarget(targetLc: unknown): number {
  return typeof targetLc === 'number' && Number.isFinite(targetLc) && targetLc > 0
    ? targetLc
    : APCA_BODY_TEXT_TARGET_LC;
}

/**
 * Scrim plan for caller-provided ink, mirroring bg_sampler::scrim_plan.
 * Invalid ink/background -> null. targetLc NaN/non-positive -> body target 75.
 */
export function scrimPlanForInk(
  backgroundRgb: unknown,
  inkRgb: unknown,
  targetLc?: number,
): ScrimPlan | null {
  if (!isValidSrgbRgb(backgroundRgb) || !isValidSrgbRgb(inkRgb)) return null;
  const target = normalizedTarget(targetLc);
  const current = apcaContrast(inkRgb, backgroundRgb);
  let bestAlpha: number | null = null;
  let bestScrim: RgbTuple | null = null;
  let bestLc = current;
  for (const scrimRgb of [SCRIM_DARK, SCRIM_LIGHT]) {
    const alpha = scrimAlphaForColor(inkRgb, backgroundRgb, scrimRgb, target, DEFAULT_SCRIM_MAX_ALPHA);
    if (alpha !== null && (bestAlpha === null || alpha < bestAlpha)) {
      bestAlpha = alpha;
      bestScrim = scrimRgb;
      bestLc = contrastWithScrim(inkRgb, backgroundRgb, scrimRgb, alpha);
    }
  }
  if (bestAlpha !== null) {
    return {
      inkRgb: copyRgb(inkRgb),
      scrimRgb: bestAlpha > 0 ? copyRgb(bestScrim!) : null,
      scrimAlpha: bestAlpha,
      contrastLc: bestLc,
      targetLc: target,
      meetsTarget: true,
    };
  }
  // Target not reachable within the translucent cap: report the strongest
  // allowed attempt without pretending it met the target.
  let attemptScrim: RgbTuple = SCRIM_DARK;
  let attemptLc = current;
  for (const scrimRgb of [SCRIM_DARK, SCRIM_LIGHT]) {
    const lc = contrastWithScrim(inkRgb, backgroundRgb, scrimRgb, DEFAULT_SCRIM_MAX_ALPHA);
    if (Number.isFinite(lc) && Math.abs(lc) > Math.abs(attemptLc)) {
      attemptScrim = scrimRgb;
      attemptLc = lc;
    }
  }
  return {
    inkRgb: copyRgb(inkRgb),
    scrimRgb: copyRgb(attemptScrim),
    scrimAlpha: DEFAULT_SCRIM_MAX_ALPHA,
    contrastLc: attemptLc,
    targetLc: target,
    meetsTarget: false,
  };
}

/**
 * Chooses pure black or pure white ink with the larger |APCA Lc| for this
 * background (bg_sampler::suggest_ink_rgb).
 */
export function suggestInkRgb(backgroundRgb: unknown): RgbTuple {
  if (!isValidSrgbRgb(backgroundRgb)) return SCRIM_DARK;
  return Math.abs(apcaContrast(SCRIM_DARK, backgroundRgb))
    >= Math.abs(apcaContrast(SCRIM_LIGHT, backgroundRgb))
    ? copyRgb(SCRIM_DARK)
    : copyRgb(SCRIM_LIGHT);
}

/**
 * Suggests foreground ink plus a minimal translucent scrim for a sampled
 * background, mirroring bg_sampler::suggest_ink_and_scrim.
 * Invalid background -> null. targetLc NaN/non-positive -> body target 75.
 */
export function suggestInkAndScrim(backgroundRgb: unknown, targetLc?: number): ScrimPlan | null {
  if (!isValidSrgbRgb(backgroundRgb)) return null;
  const target = normalizedTarget(targetLc);
  const dark = scrimPlanForInk(backgroundRgb, SCRIM_DARK, target);
  const light = scrimPlanForInk(backgroundRgb, SCRIM_LIGHT, target);
  if (!dark || !light) return null;
  const chooseLight = dark.meetsTarget && light.meetsTarget
    ? light.scrimAlpha < dark.scrimAlpha
      || (light.scrimAlpha === dark.scrimAlpha && Math.abs(light.contrastLc) > Math.abs(dark.contrastLc))
    : dark.meetsTarget
      ? false
      : light.meetsTarget
        ? true
        : Math.abs(light.contrastLc) > Math.abs(dark.contrastLc);
  return chooseLight ? light : dark;
}

/**
 * Selects the optical blend mode for an ink/background pair.
 * APCA sign > 0 (dark ink on light background) -> multiply;
 * APCA sign < 0 (light ink on dark background) -> screen;
 * invalid input, zero contrast or forcedColors -> normal.
 */
export function chooseOpticalBlendMode(
  backgroundRgb: unknown,
  inkRgb: unknown,
  options: { readonly forcedColors?: boolean } = {},
): OpticalBlendMode {
  if (options && options.forcedColors !== undefined && options.forcedColors !== false) return 'normal';
  if (!isValidSrgbRgb(backgroundRgb) || !isValidSrgbRgb(inkRgb)) return 'normal';
  const lc = apcaContrast(inkRgb, backgroundRgb);
  if (!Number.isFinite(lc) || lc === 0) return 'normal';
  return lc > 0 ? 'multiply' : 'screen';
}

export interface OpticalBlendInput {
  readonly backgroundRgb: RgbTuple;
  /**
   * Optional sampled-background opacity. Only an explicitly opaque sample
   * (undefined metadata or exactly 1) is trusted; partial/extreme transparency
   * cannot predict the fused contrast and fails closed.
   */
  readonly backgroundAlpha?: number;
  /** Alias for backgroundAlpha (0..1); non-opaque samples fail closed too. */
  readonly backgroundOpacity?: number;
  /** Omit to let APCA suggest black or white ink + minimal scrim. */
  readonly inkRgb?: RgbTuple;
  readonly targetLc?: number;
  /** Optional lower cap; clamped to 0..=DEFAULT_SCRIM_MAX_ALPHA. */
  readonly maxScrimAlpha?: number;
  readonly reducedMotion?: boolean;
  readonly forcedColors?: boolean;
}

export type ScrimReason = 'none' | 'low-contrast' | 'high-saturation';

export interface OpticalBlendPolicy {
  readonly ok: boolean;
  readonly backgroundRgb: RgbTuple | null;
  readonly inkRgb: RgbTuple | null;
  readonly inkSuggested: boolean;
  readonly polarity: HostPolarity | null;
  readonly blendMode: OpticalBlendMode;
  /** Signed APCA Lc before any scrim (0 on invalid input). */
  readonly initialContrastLc: number;
  /** Signed APCA Lc at the reported scrimAlpha/background (0 on invalid input). */
  readonly contrastLc: number;
  readonly targetLc: number;
  readonly meetsTarget: boolean;
  readonly lowContrast: boolean;
  readonly saturation: number;
  readonly highSaturation: boolean;
  /** Null when no scrim is recommended (scrimAlpha === 0). */
  readonly scrimRgb: RgbTuple | null;
  readonly scrimAlpha: number;
  readonly adaptiveScrim: boolean;
  readonly scrimReason: ScrimReason;
  readonly glow: boolean;
  readonly reducedMotion: boolean;
  readonly forcedColors: boolean;
  readonly tokens: ApcaInkTokens;
}

export interface ApcaInkTokens {
  readonly hostBgRgb: RgbTuple | null;
  readonly hostPolarity: HostPolarity | null;
  readonly hostInkRgb: RgbTuple | null;
  readonly hostContrastLc: number;
  readonly hostContrastTargetLc: number;
  /** Optional trio, present only when scrimAlpha > 0. */
  readonly hostScrimRgb?: RgbTuple;
  readonly hostScrimAlpha?: number;
  readonly hostOpticalBlendMode: OpticalBlendMode;
  readonly hostGlow: boolean;
  readonly hostMotion: 'full' | 'none';
  readonly hostForcedColors: boolean;
  /** Frameless invariant: never an opaque card/background or border. */
  readonly frameless: true;
  readonly surface: 'transparent';
  readonly border: 'none';
  readonly boxShadow: 'none';
  readonly backdropFilter: 'none';
  readonly hostSystemInkColor: 'CanvasText' | null;
  readonly hostSystemSurfaceColor: 'Canvas' | null;
  readonly hostSystemSelectionColor: 'Highlight' | null;
}

function maxScrimAlphaFor(requested: unknown): number {
  if (typeof requested !== 'number' || !Number.isFinite(requested)) return DEFAULT_SCRIM_MAX_ALPHA;
  return Math.min(DEFAULT_SCRIM_MAX_ALPHA, Math.max(0, requested));
}

function fallbackPolicy(
  reducedMotion: boolean,
  forcedColors: boolean,
  targetLc: number,
): OpticalBlendPolicy {
  const base: Omit<OpticalBlendPolicy, 'tokens'> = {
    ok: false,
    backgroundRgb: null,
    inkRgb: null,
    inkSuggested: false,
    polarity: null,
    blendMode: 'normal',
    initialContrastLc: 0,
    contrastLc: 0,
    targetLc,
    meetsTarget: false,
    lowContrast: false,
    saturation: 0,
    highSaturation: false,
    scrimRgb: null,
    scrimAlpha: 0,
    adaptiveScrim: false,
    scrimReason: 'none',
    glow: false,
    reducedMotion,
    forcedColors,
  };
  return { ...base, tokens: mapApcaInkTokens(base) };
}

export function mapApcaInkTokens(policy: Omit<OpticalBlendPolicy, 'tokens'>): ApcaInkTokens {
  // Final runtime-side token gate: even a directly constructed/malformed policy
  // must never relay NaN/out-of-range RGB, illegal modes or bogus scrim data to
  // the host. Valid policy output (and the fallbackPolicy result) is unchanged.
  const source = isRecord(policy) ? policy as unknown as Partial<OpticalBlendPolicy> : {};
  const backgroundRgb = isValidSrgbRgb(source.backgroundRgb) ? source.backgroundRgb : null;
  // Once the sampled background is unusable, every derived sample-dependent
  // field is dropped too (no partial ink/scrim/polarity snapshot from bad data).
  const sampleValid = backgroundRgb !== null;
  const inkRgb = sampleValid && isValidSrgbRgb(source.inkRgb) ? source.inkRgb : null;
  const blendMode: OpticalBlendMode = sampleValid && OPTICAL_BLEND_MODES.includes(source.blendMode as OpticalBlendMode)
    ? source.blendMode as OpticalBlendMode
    : 'normal';
  const contrastLc = sampleValid && typeof source.contrastLc === 'number' && Number.isFinite(source.contrastLc)
    && source.contrastLc >= -108 && source.contrastLc <= 106.05
    ? source.contrastLc
    : 0;
  const targetLc = normalizedTarget(source.targetLc);
  const reducedMotion = source.reducedMotion === true
    || (source.reducedMotion !== undefined && typeof source.reducedMotion !== 'boolean');
  const forcedColors = source.forcedColors === true
    || (source.forcedColors !== undefined && typeof source.forcedColors !== 'boolean');
  const scrimRgb = sampleValid && isValidSrgbRgb(source.scrimRgb) ? source.scrimRgb : null;
  const scrimAlpha = sampleValid && typeof source.scrimAlpha === 'number'
    && Number.isFinite(source.scrimAlpha) && source.scrimAlpha > 0
    ? Math.min(DEFAULT_SCRIM_MAX_ALPHA, source.scrimAlpha)
    : 0;
  const polarity = sampleValid
    ? (source.polarity === 'light' || source.polarity === 'dark'
      ? source.polarity
      : polarityForSrgb(backgroundRgb))
    : null;
  const glow = sampleValid && source.glow === true && blendMode === 'screen' && !reducedMotion && !forcedColors;
  const tokens: ApcaInkTokens = {
    hostBgRgb: backgroundRgb,
    hostPolarity: polarity,
    hostInkRgb: inkRgb,
    hostContrastLc: contrastLc,
    hostContrastTargetLc: targetLc,
    hostOpticalBlendMode: blendMode,
    hostGlow: glow,
    hostMotion: reducedMotion ? 'none' : 'full',
    hostForcedColors: forcedColors,
    frameless: true,
    surface: 'transparent',
    border: 'none',
    boxShadow: 'none',
    backdropFilter: 'none',
    hostSystemInkColor: forcedColors ? 'CanvasText' : null,
    hostSystemSurfaceColor: forcedColors ? 'Canvas' : null,
    hostSystemSelectionColor: forcedColors ? 'Highlight' : null,
    ...(scrimAlpha > 0 && scrimRgb
      ? { hostScrimRgb: scrimRgb, hostScrimAlpha: scrimAlpha }
      : {}),
  };
  return tokens;
}

/**
 * Validates a mixed background/ink request and produces the complete optical
 * policy: blend mode, polarity, saturation boundary, minimal adaptive scrim,
 * APCA contrast and host token map. Any malformed input returns okay=false,
 * normal/no-scrim policy without throwing.
 */
export function selectOpticalBlendPolicy(input: unknown): OpticalBlendPolicy {
  const record = isRecord(input) ? input : {};
  const targetLc = normalizedTarget(record.targetLc);
  const reducedMotion = record.reducedMotion === true
    || (record.reducedMotion !== undefined && typeof record.reducedMotion !== 'boolean');
  const forcedColors = record.forcedColors === true
    || (record.forcedColors !== undefined && typeof record.forcedColors !== 'boolean');
  for (const key of ['backgroundAlpha', 'backgroundOpacity'] as const) {
    const alpha = record[key];
    if (alpha !== undefined && (typeof alpha !== 'number' || !Number.isFinite(alpha) || alpha !== 1)) {
      return fallbackPolicy(reducedMotion, forcedColors, targetLc);
    }
  }
  const backgroundValid = isValidSrgbRgb(record.backgroundRgb);
  const hasInk = record.inkRgb !== undefined && record.inkRgb !== null;
  const inkValid = !hasInk || isValidSrgbRgb(record.inkRgb);
  if (!backgroundValid || !inkValid) return fallbackPolicy(reducedMotion, forcedColors, targetLc);
  const background = copyRgb(record.backgroundRgb as RgbTuple);

  const maxAlpha = maxScrimAlphaFor(record.maxScrimAlpha);
  const plan = hasInk
    ? scrimPlanForInk(background, record.inkRgb, targetLc)
    : suggestInkAndScrim(background, targetLc);
  if (!plan) return fallbackPolicy(reducedMotion, forcedColors, targetLc);

  const initialContrastLc = apcaContrast(plan.inkRgb, background);
  const lowContrast = Math.abs(initialContrastLc) < targetLc;
  const saturation = rgbSaturation(background);
  const highSaturation = saturation >= HIGH_SATURATION_THRESHOLD;
  const effectivePlan = plan.scrimAlpha > maxAlpha
    ? scrimPlanWithLimit(background, plan.inkRgb, targetLc, maxAlpha)
    : plan;
  const scrimAlpha = forcedColors ? 0 : (effectivePlan?.scrimAlpha ?? 0);
  const scrimRgb = scrimAlpha > 0 && effectivePlan?.scrimRgb ? copyRgb(effectivePlan.scrimRgb) : null;
  const contrastLc = forcedColors ? initialContrastLc : (effectivePlan?.contrastLc ?? 0);
  const meetsTarget = forcedColors
    ? Math.abs(initialContrastLc) >= targetLc
    : Boolean(effectivePlan?.meetsTarget);
  const polarity = polarityForSrgb(background);
  const blendMode = forcedColors || !hasInk
    ? chooseOpticalBlendMode(background, plan.inkRgb, { forcedColors })
    : chooseOpticalBlendMode(background, record.inkRgb as RgbTuple, { forcedColors });
  const glow = blendMode === 'screen' && !reducedMotion && !forcedColors;
  const scrimReason: ScrimReason = scrimAlpha <= 0
    ? 'none'
    : highSaturation ? 'high-saturation' : 'low-contrast';
  const base: Omit<OpticalBlendPolicy, 'tokens'> = {
    ok: true,
    backgroundRgb: background,
    inkRgb: copyRgb(plan.inkRgb),
    inkSuggested: !hasInk,
    polarity,
    blendMode,
    initialContrastLc,
    contrastLc,
    targetLc,
    meetsTarget,
    lowContrast,
    saturation,
    highSaturation,
    scrimRgb,
    scrimAlpha,
    adaptiveScrim: scrimAlpha > 0,
    scrimReason,
    glow,
    reducedMotion,
    forcedColors,
  };
  return { ...base, tokens: mapApcaInkTokens(base) };
}

function scrimPlanWithLimit(
  backgroundRgb: RgbTuple,
  inkRgb: RgbTuple,
  targetLc: number,
  maxAlpha: number,
): ScrimPlan | null {
  if (maxAlpha >= DEFAULT_SCRIM_MAX_ALPHA) return scrimPlanForInk(backgroundRgb, inkRgb, targetLc);
  const current = apcaContrast(inkRgb, backgroundRgb);
  let bestAlpha: number | null = null;
  let bestScrim: RgbTuple | null = null;
  let bestLc = current;
  for (const scrimRgb of [SCRIM_DARK, SCRIM_LIGHT]) {
    const alpha = scrimAlphaForColor(inkRgb, backgroundRgb, scrimRgb, targetLc, maxAlpha);
    if (alpha !== null && (bestAlpha === null || alpha < bestAlpha)) {
      bestAlpha = alpha;
      bestScrim = scrimRgb;
      bestLc = contrastWithScrim(inkRgb, backgroundRgb, scrimRgb, alpha);
    }
  }
  if (bestAlpha !== null) {
    return {
      inkRgb: copyRgb(inkRgb),
      scrimRgb: bestAlpha > 0 ? copyRgb(bestScrim!) : null,
      scrimAlpha: bestAlpha,
      contrastLc: bestLc,
      targetLc,
      meetsTarget: true,
    };
  }
  let attemptScrim: RgbTuple = SCRIM_DARK;
  let attemptLc = current;
  for (const scrimRgb of [SCRIM_DARK, SCRIM_LIGHT]) {
    const lc = contrastWithScrim(inkRgb, backgroundRgb, scrimRgb, maxAlpha);
    if (Number.isFinite(lc) && Math.abs(lc) > Math.abs(attemptLc)) {
      attemptScrim = scrimRgb;
      attemptLc = lc;
    }
  }
  return {
    inkRgb: copyRgb(inkRgb),
    scrimRgb: copyRgb(attemptScrim),
    scrimAlpha: maxAlpha,
    contrastLc: attemptLc,
    targetLc,
    meetsTarget: false,
  };
}
