/**
 * #374: pure spatial-ink contrast policy (one text colour + one bottom hairline).
 *
 * The old panel polarity token (HOST_POLARITY_THRESHOLD = 0.52) decides paper
 * theme, not the highest-contrast ink for a pure text line. Spatial Ink needs
 * the latter: pure white (#ffffff) on dark surfaces and deep black (#0a0a0a) on
 * light surfaces, with no box, border, fill, outline or shadow.
 *
 * Threshold: the linear-light luminance at which WCAG contrast of #ffffff and
 * #0a0a0a is exactly equal. Derived from relativeLuminance(#0a0a0a); for a
 * neutral surface this switches around sRGB 120 (not the panel polarity 190).
 * The chosen foreground is also checked through the existing OKLab/OKLCH
 * solver (solvePerceptualContrast; allowPlate:false: no fill is introduced).
 */
import {
  isValidSrgbRgb,
  relativeLuminance,
  type RgbTuple,
} from './optical-blend-policy.js';
import { solvePerceptualContrast, type PerceptualContrastResult } from './perceptual-contrast.js';

export const SPATIAL_INK_PURE_LINE_PROTOCOL = 'newtype.spatial-ink.pure-line.v1' as const;
export const SPATIAL_INK_ON_DARK_BG_RGB = [255, 255, 255] as const;
export const SPATIAL_INK_ON_LIGHT_BG_RGB = [10, 10, 10] as const;
export const SPATIAL_INK_ON_DARK_BG_HEX = '#ffffff' as const;
export const SPATIAL_INK_ON_LIGHT_BG_HEX = '#0a0a0a' as const;
export const SPATIAL_INK_LUMINANCE_SWITCH = Math.sqrt(
  1.05 * (relativeLuminance(SPATIAL_INK_ON_LIGHT_BG_RGB) + 0.05),
) - 0.05;

export interface SpatialInkPureLinePalette {
  readonly protocol: typeof SPATIAL_INK_PURE_LINE_PROTOCOL;
  readonly backgroundRgb: RgbTuple;
  readonly backgroundLuminance: number;
  /** Background polarity; text ink is the opposite high-contrast pure colour. */
  readonly backgroundPolarity: 'light' | 'dark';
  readonly threshold: number;
  readonly inkRgb: RgbTuple;
  readonly inkHex: '#ffffff' | '#0a0a0a';
  readonly inkCss: string;
  readonly underlineRgb: RgbTuple;
  readonly underlineCss: string;
  readonly contrast: PerceptualContrastResult | null;
  readonly contrastRatio: number;
}

export const SPATIAL_INK_PURE_LINE_CHROME = Object.freeze({
  borderTopWidth: 0,
  borderRightWidth: 0,
  borderLeftWidth: 0,
  borderBottomWidth: 1,
  borderBottomStyle: 'solid',
  borderRadius: 0,
  boxShadow: 'none',
  backgroundColor: 'transparent',
  outlineStyle: 'none',
  textShadow: 'none',
});

function rgbCss(rgb: RgbTuple): string {
  return 'rgb(' + Math.round(rgb[0]) + ', ' + Math.round(rgb[1]) + ', ' + Math.round(rgb[2]) + ')';
}

function wcagRatio(a: RgbTuple, b: RgbTuple): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Pure white/black ink decision for a real sampled background RGB. */
export function spatialInkPaletteForBackground(backgroundRgb: unknown): SpatialInkPureLinePalette | null {
  if (!isValidSrgbRgb(backgroundRgb)) return null;
  const backgroundLuminance = relativeLuminance(backgroundRgb);
  const backgroundPolarity = backgroundLuminance > SPATIAL_INK_LUMINANCE_SWITCH ? 'light' : 'dark';
  const inkRgb: RgbTuple = backgroundPolarity === 'light'
    ? SPATIAL_INK_ON_LIGHT_BG_RGB
    : SPATIAL_INK_ON_DARK_BG_RGB;
  const inkHex = backgroundPolarity === 'light' ? SPATIAL_INK_ON_LIGHT_BG_HEX : SPATIAL_INK_ON_DARK_BG_HEX;
  const contrast = solvePerceptualContrast(backgroundRgb, {
    foregroundCandidates: [inkRgb], allowPlate: false,
  });
  const inkCss = rgbCss(inkRgb);
  return {
    protocol: SPATIAL_INK_PURE_LINE_PROTOCOL,
    backgroundRgb: [backgroundRgb[0], backgroundRgb[1], backgroundRgb[2]],
    backgroundLuminance,
    backgroundPolarity,
    threshold: SPATIAL_INK_LUMINANCE_SWITCH,
    inkRgb,
    inkHex,
    inkCss,
    underlineRgb: inkRgb,
    underlineCss: inkCss,
    contrast,
    contrastRatio: wcagRatio(inkRgb, backgroundRgb),
  };
}
