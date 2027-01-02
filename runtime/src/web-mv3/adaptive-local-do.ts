/**
 * #374: bridge circle-to-ask results into the adaptive-typesetting and OKLab/OKLCH
 * contrast exports from the shared solver modules. A follow-up answer is delivered
 * as a same-stepId localDo annotation replacement; its style carries the solved
 * font size/line height/text colour and translucent plate so the DOM overlay can
 * morph the existing text in place instead of replacing the whole card.
 */
import {
  ADAPTIVE_TYPESET_DEFAULT_FONT_SIZE,
  ADAPTIVE_TYPESET_DEFAULT_LINE_HEIGHT,
  ADAPTIVE_TYPESET_DEFAULT_MIN_LINE_HEIGHT,
  ADAPTIVE_TYPESET_DEFAULT_MIN_FONT_SIZE,
  solveAdaptiveTypesetting,
  type AdaptiveTypesetResult,
  type TypesetMeasureText,
  type TypesetPadding,
} from '../adaptive-typesetting.js';
import {
  solvePerceptualContrast,
  type PerceptualBackground,
  type PerceptualContrastOptions,
  type PerceptualContrastResult,
} from '../perceptual-contrast.js';
import {
  LOCAL_DO_PROTOCOL_VERSION,
  type LocalDoAnnotationStep,
  type LocalDoProtocol,
  type LocalDoStyle,
} from '../local-do-steps.js';

export interface AdaptiveLocalDoReplacementOptions {
  /** Actual sampled background behind the overlay (solid/gradient/texture). */
  readonly background?: PerceptualBackground;
  readonly padding?: TypesetPadding;
  /** Preferred starting font size; defaults to the step style or 18px. */
  readonly fontSize?: number;
  readonly minFontSize?: number;
  readonly lineHeight?: number;
  readonly minLineHeight?: number;
  readonly maxLines?: number;
  readonly overflowStrategy?: 'ellipsis' | 'overflow';
  readonly measureText?: TypesetMeasureText;
  readonly fontWeight?: number;
  readonly fontFamily?: string;
  readonly contrast?: PerceptualContrastOptions;
}

export interface AdaptiveLocalDoReplacement {
  /** Same stepId/targetObjectId as the question bubble, with answer text + solved style. */
  readonly step: LocalDoAnnotationStep;
  /** Append-mode localDo payload: replay replaces the existing step by stepId. */
  readonly protocol: LocalDoProtocol;
  readonly typeset: AdaptiveTypesetResult;
  readonly contrast: PerceptualContrastResult | null;
  readonly previousFontSize: number;
  /** Text actually rendered (solver lines with ellipsis when it had to truncate). */
  readonly visibleText: string;
}

function rgbCss(rgb: readonly number[]): string {
  return 'rgb(' + rgb.map((value) => Math.round(value)).join(',') + ')';
}

function rgbaCss(rgb: readonly number[], alpha: number): string {
  const a = Math.max(0, Math.min(1, Math.round(alpha * 1000) / 1000));
  return 'rgba(' + rgb.map((value) => Math.round(value)).join(',') + ',' + a + ')';
}

export function adaptLocalDoAnnotationStep(
  base: LocalDoAnnotationStep,
  text: string,
  options: AdaptiveLocalDoReplacementOptions = {},
): AdaptiveLocalDoReplacement {
  if (base.type !== 'annotation') throw new Error('adaptive replacement requires an annotation step');
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new Error('adaptive localDo replacement text must not be blank');
  }
  if (!base.rect) throw new Error('adaptive localDo replacement requires step.rect');
  const preferredFontSize = options.fontSize ?? base.style?.fontSize ?? ADAPTIVE_TYPESET_DEFAULT_FONT_SIZE;
  const typeset = solveAdaptiveTypesetting(text, {
    width: base.rect.width,
    height: base.rect.height,
    padding: options.padding ?? 8,
    fontSize: preferredFontSize,
    minFontSize: options.minFontSize ?? ADAPTIVE_TYPESET_DEFAULT_MIN_FONT_SIZE,
    lineHeight: options.lineHeight ?? base.style?.lineHeight ?? ADAPTIVE_TYPESET_DEFAULT_LINE_HEIGHT,
    minLineHeight: options.minLineHeight ?? ADAPTIVE_TYPESET_DEFAULT_MIN_LINE_HEIGHT,
    overflowStrategy: options.overflowStrategy ?? 'ellipsis',
    ...(options.maxLines !== undefined ? { maxLines: options.maxLines } : {}),
    ...(options.measureText !== undefined ? { measureText: options.measureText } : {}),
    ...(options.fontWeight !== undefined ? { fontWeight: options.fontWeight } : {}),
    ...(options.fontFamily !== undefined ? { fontFamily: options.fontFamily } : {}),
  });
  if (typeset === null) throw new Error('adaptive typesetting rejected the replacement input');

  const visibleText = typeset.truncated ? typeset.lines.map((line) => line.text).join('\n') : text;
  let style: LocalDoStyle = {
    ...(base.style ?? {}),
    fontSize: typeset.fontSize,
    lineHeight: typeset.lineHeight,
    boxFit: true,
  };
  let contrast: PerceptualContrastResult | null = null;
  if (options.background !== undefined) {
    contrast = solvePerceptualContrast(options.background, options.contrast ?? {});
    if (contrast !== null) {
      style = { ...style, textColor: rgbCss(contrast.foreground) };
      if (contrast.plate !== null) {
        style = { ...style, fillColor: rgbaCss(contrast.plate.rgb, contrast.plate.alpha) };
      } else if (contrast.strategy === 'foreground_only') {
        style = { ...style, fillColor: 'transparent' };
      }
    }
  }
  const step: LocalDoAnnotationStep = { ...base, text: visibleText, style };
  return {
    step,
    protocol: { protocol: LOCAL_DO_PROTOCOL_VERSION, mode: 'append', playback: 'immediate', steps: [step] },
    typeset,
    contrast,
    previousFontSize: preferredFontSize,
    visibleText,
  };
}
