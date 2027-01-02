/**
 * #374: web-mv3 live overlay text-replacement bridge.
 *
 * A real WebBlock (rect + sampled backgroundRgb from the MV3 content script)
 * and replacement text are passed through the adaptive typesetting solver and
 * the OKLab/OKLCH contrast solver before the localDo overlay is morphed. The
 * resulting annotation step carries concrete font-size, line-height, ink and
 * plate colors plus boxFit:true so the rendered overlay remains inside the
 * original DOM block's bounds.
 */
import type { AdaptiveTypesetResult, TypesetMeasureText, TypesetPadding } from '../adaptive-typesetting.js';
import type { PerceptualBackground, PerceptualContrastOptions, PerceptualContrastResult } from '../perceptual-contrast.js';
import { planLiveOverlayTypeset } from '../live-overlay-typeset.js';
import type { LocalDoAnnotationStep, LocalDoStyle } from '../local-do-steps.js';
import { webBlockNodeId } from './structure.js';
import type { WebBlock, WebPageSnapshot } from './protocol.js';

/** Host localDo overlay CSS (see the L1-style fixture + local-do-overlay styleString). */
export const WEB_MV3_LIVE_TEXT_PADDING: TypesetPadding = Object.freeze({ top: 5, right: 8, bottom: 5, left: 8 });
export const WEB_MV3_LIVE_TEXT_BORDER_PX = 2;

export interface WebMv3LiveTextReplacementOptions {
  readonly stepId?: string;
  readonly interactive?: boolean;
  readonly zIndex?: number;
  readonly padding?: TypesetPadding;
  readonly borderPx?: number;
  readonly fontSize?: number;
  readonly minFontSize?: number;
  readonly lineHeight?: number;
  readonly minLineHeight?: number;
  readonly maxLines?: number;
  readonly overflowStrategy?: 'ellipsis' | 'overflow';
  readonly fontWeight?: number;
  readonly fontFamily?: string;
  readonly measureText?: TypesetMeasureText;
  readonly contrast?: PerceptualContrastOptions;
  /** Explicit sampled background; otherwise WebBlock.backgroundRgb is used. */
  readonly background?: PerceptualBackground;
  readonly strokeColor?: string;
  readonly strokeWidth?: number;
}

export interface WebMv3LiveTextReplacementPlan {
  readonly blockRef: string;
  readonly nodeId: string;
  readonly step: LocalDoAnnotationStep;
  readonly typeset: AdaptiveTypesetResult;
  readonly contrast: PerceptualContrastResult;
  /** True only when bounded typesetting and OKLab/OKLCH contrast both pass. */
  readonly ok: boolean;
  /** True when the bounded typeset fit passes (no overflow/ellipsis/anchor loss). */
  readonly fits: boolean;
}

function fallbackStepId(blockRef: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < blockRef.length; i += 1) {
    hash ^= blockRef.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return 'web-live-text-' + (hash >>> 0).toString(36);
}

/**
 * Plan one live replacement for a WebBlock (matched by nodeId or block ref).
 * Null means missing block/background or invalid solver input; an ok:false plan
 * is returned honestly when text cannot fit or contrast cannot reach the targets.
 */
export function planWebMv3LiveTextReplacement(
  snapshot: WebPageSnapshot,
  target: string,
  text: string,
  options: WebMv3LiveTextReplacementOptions = {},
): WebMv3LiveTextReplacementPlan | null {
  if (!snapshot || !Array.isArray(snapshot.blocks) || typeof snapshot.documentKey !== 'string') return null;
  const nodeId = typeof target === 'string' && target.length > 0 ? target : '';
  if (nodeId.length === 0) return null;
  const block: WebBlock | undefined = snapshot.blocks.find((entry) =>
    entry.ref === target || webBlockNodeId(snapshot.documentKey, entry.ref) === target);
  if (!block) return null;
  const background = options.background ?? block.backgroundRgb;
  if (background === undefined) return null;
  const plan = planLiveOverlayTypeset({
    text,
    width: block.rect.width,
    height: block.rect.height,
    padding: options.padding ?? WEB_MV3_LIVE_TEXT_PADDING,
    borderPx: options.borderPx ?? WEB_MV3_LIVE_TEXT_BORDER_PX,
    fontSize: options.fontSize ?? (block.fontPx !== undefined && block.fontPx > 0 ? block.fontPx : undefined),
    ...(options.minFontSize !== undefined ? { minFontSize: options.minFontSize } : {}),
    lineHeight: options.lineHeight ?? 1.45,
    minLineHeight: options.minLineHeight ?? 1.15,
    ...(options.maxLines !== undefined ? { maxLines: options.maxLines } : {}),
    ...(options.overflowStrategy !== undefined ? { overflowStrategy: options.overflowStrategy } : {}),
    ...(options.fontWeight !== undefined ? { fontWeight: options.fontWeight } : {}),
    ...(options.fontFamily !== undefined ? { fontFamily: options.fontFamily } : {}),
    ...(options.measureText !== undefined ? { measureText: options.measureText } : {}),
    background,
    ...(options.contrast !== undefined ? { contrast: options.contrast } : {}),
  });
  if (!plan) return null;
  const blockNodeId = webBlockNodeId(snapshot.documentKey, block.ref);
  const style: LocalDoStyle = {
    strokeColor: options.strokeColor ?? '#2563eb',
    strokeWidth: options.strokeWidth ?? 2,
    fillColor: plan.style.backgroundColor,
    fontSize: plan.style.fontSize,
    lineHeight: plan.style.lineHeight,
    textColor: plan.style.textColor,
    boxFit: true,
  };
  const step: LocalDoAnnotationStep = {
    stepId: options.stepId ?? fallbackStepId(block.ref),
    type: 'annotation',
    text,
    targetObjectId: blockNodeId,
    rect: { ...block.rect },
    point: { x: block.rect.x + block.rect.width / 2, y: block.rect.y + block.rect.height / 2 },
    ...(options.interactive !== undefined ? { interactive: options.interactive } : {}),
    zIndex: options.zIndex ?? 20,
    style,
  };
  return { blockRef: block.ref, nodeId: blockNodeId, step, typeset: plan.typeset, contrast: plan.contrast, ok: plan.ok, fits: plan.fits };
}
