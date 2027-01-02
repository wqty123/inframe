/**
 * #374: connect the adaptive typesetting solver (#410) and the OKLab/OKLCH
 * perceptual contrast solver to the live overlay text-replacement path.
 *
 * The planners in this module are deliberately pure and DOM-free: they turn a
 * target box, replacement text and sampled background into a bounded typeset +
 * contrast plan. The web-mv3 localDo overlay and the l1-host inline_mask_text
 * widget consume the resulting plan as concrete style/props values.
 */
import {
  solveAdaptiveTypesetting,
  type AdaptiveTypesetResult,
  type TypesetMeasureText,
  type TypesetPadding,
} from './adaptive-typesetting.js';
import {
  solvePerceptualContrast,
  type PerceptualBackground,
  type PerceptualContrastOptions,
  type PerceptualContrastResult,
  type PerceptualRgb,
} from './perceptual-contrast.js';

/** The small set of concrete style values both live overlay clients consume. */
export interface LiveOverlayTypesetStyle {
  /** Exact canvas/CSS font size chosen by the adaptive solver. */
  readonly fontSize: number;
  /** Unitless line-height chosen by the adaptive solver. */
  readonly lineHeight: number;
  /** Fully opaque CSS foreground selected in OKLab/OKLCH. */
  readonly textColor: string;
  /** Minimal translucent plate, or transparent when the foreground alone passes. */
  readonly backgroundColor: string;
  /** True when the result fits the target box with no overflow/ellipsis fallback. */
  readonly fits: boolean;
}

export interface LiveOverlayTypesetRequest {
  /** Replacement text that must fit the target box. */
  readonly text: string;
  /** Target box in CSS pixels. */
  readonly width: number;
  readonly height: number;
  /** Padding inside the target box (same semantics as adaptive-typesetting). */
  readonly padding?: TypesetPadding;
  /** Border width in CSS px, subtracted from both dimensions when non-zero. */
  readonly borderPx?: number;
  /** Preferred font size, minimum font size and preferred/minimum line-height. */
  readonly fontSize?: number;
  readonly minFontSize?: number;
  readonly lineHeight?: number;
  readonly minLineHeight?: number;
  readonly maxLines?: number;
  readonly overflowStrategy?: 'ellipsis' | 'overflow';
  readonly fontWeight?: number;
  readonly fontFamily?: string;
  /** Production callers can inject a Canvas/DirectWrite metrics function. */
  readonly measureText?: TypesetMeasureText;
  /** Sampled background colour(s) behind the transparent replacement surface. */
  readonly background: PerceptualBackground;
  readonly contrast?: PerceptualContrastOptions;
}

export interface LiveOverlayTypesetPlan {
  /** False when either the typeset fit or the contrast budget is not met. */
  readonly ok: boolean;
  /** False if font wrapping would overflow, truncate or drop an anchor. */
  readonly fits: boolean;
  readonly style: LiveOverlayTypesetStyle;
  readonly typeset: AdaptiveTypesetResult;
  readonly contrast: PerceptualContrastResult;
}

function finitePositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function cssRgb(rgb: PerceptualRgb): string {
  return 'rgb(' + rgb.map((channel) => Math.round(Math.min(255, Math.max(0, channel)))).join(', ') + ')';
}

function cssRgba(rgb: PerceptualRgb, alpha: number): string {
  const rounded = Math.max(0, Math.min(1, alpha));
  const alphaText = Number(rounded.toFixed(3)).toString();
  return 'rgba(' + rgb.map((channel) => Math.round(Math.min(255, Math.max(0, channel)))).join(', ') + ', ' + alphaText + ')';
}

/**
 * Plan a bounded live text replacement. Returns null for malformed box/text or
 * invalid contrast input; callers must not paint a plan with ok===false as if
 * it were readable. The solver (not a WCAG-only heuristic) owns both decisions.
 */
export function planLiveOverlayTypeset(request: LiveOverlayTypesetRequest): LiveOverlayTypesetPlan | null {
  if (request === null || typeof request !== 'object') return null;
  if (typeof request.text !== 'string' || request.text.trim().length === 0) return null;
  if (!finitePositive(request.width) || !finitePositive(request.height)) return null;
  const borderPx = request.borderPx === undefined ? 0 : request.borderPx;
  if (typeof borderPx !== 'number' || !Number.isFinite(borderPx) || borderPx < 0) return null;
  const innerWidth = request.width - borderPx * 2;
  const innerHeight = request.height - borderPx * 2;
  if (!finitePositive(innerWidth) || !finitePositive(innerHeight)) return null;

  const adaptiveOptions = {
    width: innerWidth,
    height: innerHeight,
    ...(request.padding !== undefined ? { padding: request.padding } : {}),
    ...(request.fontSize !== undefined ? { fontSize: request.fontSize } : {}),
    ...(request.minFontSize !== undefined ? { minFontSize: request.minFontSize } : {}),
    ...(request.lineHeight !== undefined ? { lineHeight: request.lineHeight } : {}),
    ...(request.minLineHeight !== undefined ? { minLineHeight: request.minLineHeight } : {}),
    ...(request.maxLines !== undefined ? { maxLines: request.maxLines } : {}),
    ...(request.overflowStrategy !== undefined ? { overflowStrategy: request.overflowStrategy } : {}),
    ...(request.fontWeight !== undefined ? { fontWeight: request.fontWeight } : {}),
    ...(request.fontFamily !== undefined ? { fontFamily: request.fontFamily } : {}),
    ...(request.measureText !== undefined ? { measureText: request.measureText } : {}),
  };
  const typeset = solveAdaptiveTypesetting(request.text, adaptiveOptions);
  if (!typeset) return null;
  const contrast = solvePerceptualContrast(request.background, request.contrast ?? {});
  if (!contrast) return null;

  const fits = typeset.ok && !typeset.overflowX && !typeset.overflowY
    && !typeset.truncated && typeset.droppedAnchors === 0;
  const plate = contrast.plate;
  const style: LiveOverlayTypesetStyle = {
    fontSize: typeset.fontSize,
    lineHeight: typeset.lineHeight,
    textColor: cssRgb(contrast.foreground),
    backgroundColor: plate ? cssRgba(plate.rgb, plate.alpha) : 'transparent',
    fits,
  };
  return { ok: fits && contrast.ok, fits, style, typeset, contrast };
}
