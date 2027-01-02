/**
 * #374: DOM overlay renderer for paint-local `localDo` steps.
 *
 * The overlay is updated in place with bigskysoftware/idiomorph (0BSD, 0.9.0)
 * rather than replacing innerHTML: stable step ids let Idiomorph keep the existing
 * step elements, text nodes and focus while only changed text/attributes move.
 * Curve steps are expanded with perfect-freehand (MIT, npm 1.2.3) into closed,
 * filled, smooth quadratic SVG <path> contours; raw <polyline> markup is gone.
 */
import { Idiomorph } from 'idiomorph';
import type { LocalDoStep, LocalDoStyle } from '../local-do-steps.js';
import {
  SPATIAL_INK_CONTOUR_DEFAULTS,
  getSpatialInkContour,
  spatialInkContourToSvgPath,
} from '../spatial-ink-contour.js';

export const LOCAL_DO_OVERLAY_STEP_ATTR = 'data-local-do-step-id';
export const LOCAL_DO_OVERLAY_TYPE_ATTR = 'data-local-do-type';

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      default: return '&#39;';
    }
  });
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function numberPx(value: number): string {
  return (Math.round(value * 100) / 100).toString();
}

/** Stable DOM id for a stepId (FNV-1a); the original id stays in a data attribute. */
export function localDoStepDomId(stepId: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < stepId.length; i += 1) {
    hash ^= stepId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return 'newtype-local-do-step-' + (hash >>> 0).toString(16).padStart(8, '0');
}

function safeStyleToken(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) return undefined;
  return /^[#(),.%\sa-zA-Z0-9_-]+$/.test(value) ? value : undefined;
}

function styleString(step: LocalDoStep): string {
  const style: LocalDoStyle | undefined = step.style;
  const parts = ['position:absolute', 'box-sizing:border-box', 'pointer-events:none', 'white-space:pre-line'];
  if (step.rect) {
    parts.push('left:' + numberPx(step.rect.x) + 'px');
    parts.push('top:' + numberPx(step.rect.y) + 'px');
    parts.push('width:' + numberPx(step.rect.width) + 'px');
    if (style?.boxFit === true) {
      // Adaptive typesetting plans an exact box; never grow beyond the target rect.
      parts.push('padding:5px 8px');
      parts.push('height:' + numberPx(step.rect.height) + 'px');
      parts.push('overflow:hidden');
      parts.push('overflow-wrap:anywhere');
    } else {
      parts.push('min-height:' + numberPx(step.rect.height) + 'px');
    }
  } else if (step.point) {
    parts.push('left:' + numberPx(step.point.x) + 'px');
    parts.push('top:' + numberPx(step.point.y) + 'px');
  }
  const accent = safeStyleToken(style?.strokeColor);
  if (accent !== undefined) parts.push('border-color:' + accent);
  const fill = safeStyleToken(style?.fillColor);
  if (fill !== undefined) parts.push('background-color:' + fill);
  if (finite(style?.fontSize) && style.fontSize >= 1 && style.fontSize <= 512) {
    parts.push('font-size:' + numberPx(style.fontSize) + 'px');
  }
  const ink = safeStyleToken(style?.textColor);
  if (ink !== undefined) parts.push('color:' + ink);
  if (finite(style?.lineHeight) && style.lineHeight >= 1 && style.lineHeight <= 4) {
    parts.push('line-height:' + numberPx(style.lineHeight));
  }
  if (finite(style?.strokeWidth) && style.strokeWidth > 0 && style.strokeWidth <= 256) {
    parts.push('border-width:' + numberPx(Math.min(style.strokeWidth, 8)) + 'px');
    parts.push('border-style:solid');
  }
  if (finite(style?.opacity) && style.opacity >= 0 && style.opacity <= 1) {
    parts.push('opacity:' + numberPx(style.opacity));
  }
  return parts.join(';');
}

function curveMarkup(step: LocalDoStep & { type: 'curve' }): string {
  const contour = getSpatialInkContour(step.points, {
    closed: step.closed === true,
    size: localDoCurveSize(step.style?.strokeWidth),
  });
  if (contour.length === 0) return '<span class="newtype-local-do-text"></span>';
  const pathD = spatialInkContourToSvgPath(contour, { smooth: step.smooth !== false });
  if (pathD.length === 0) return '<span class="newtype-local-do-text"></span>';
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  for (const point of contour) {
    if (point[0] < minX) minX = point[0]; if (point[0] > maxX) maxX = point[0];
    if (point[1] < minY) minY = point[1]; if (point[1] > maxY) maxY = point[1];
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) {
    return '<span class="newtype-local-do-text"></span>';
  }
  const left = Math.floor(minX) - 1;
  const top = Math.floor(minY) - 1;
  const width = Math.max(1, Math.ceil(maxX) + 1 - left);
  const height = Math.max(1, Math.ceil(maxY) + 1 - top);
  const accent = safeStyleToken(step.style?.strokeColor) ?? '#2563eb';
  return '<svg class="newtype-local-do-curve" width="' + numberPx(width) + '" height="' + numberPx(height)
    + '" viewBox="' + numberPx(left) + ' ' + numberPx(top) + ' ' + numberPx(width) + ' ' + numberPx(height)
    + '" style="position:absolute;left:' + numberPx(left) + 'px;top:' + numberPx(top) + 'px;pointer-events:none" aria-hidden="true">'
    + '<path class="newtype-local-do-ink" d="' + pathD + '" fill="' + accent + '" fill-rule="nonzero" stroke="none" data-ink-renderer="perfect-freehand"></path></svg>';
}

/** Map the localDo strokeWidth onto perfect-freehand's base diameter. */
function localDoCurveSize(strokeWidth: number | undefined): number {
  if (strokeWidth === undefined || !Number.isFinite(strokeWidth) || strokeWidth <= 0) {
    return SPATIAL_INK_CONTOUR_DEFAULTS.size;
  }
  return Math.min(64, Math.max(1, strokeWidth * 2));
}

function stepBody(step: LocalDoStep): string {
  switch (step.type) {
    case 'annotation':
    case 'label':
    case 'callout':
      return '<div class="newtype-local-do-card"><span class="newtype-local-do-text">' + escapeHtml(step.text) + '</span></div>';
    case 'formula':
      return '<code class="newtype-local-do-formula">' + escapeHtml(step.latex) + '</code>';
    case 'curve':
      return curveMarkup(step);
    default:
      return '<span class="newtype-local-do-text"></span>';
  }
}

/** Markup for all localDo steps; stable DOM ids + data attributes are Idiomorph keys. */
export function localDoOverlayHtml(steps: readonly LocalDoStep[]): string {
  return steps.map((step) => {
    const style = styleString(step);
    const target = step.targetObjectId === undefined
      ? ''
      : ' data-local-do-target-object-id="' + escapeHtml(step.targetObjectId) + '"';
    return '<div id="' + localDoStepDomId(step.stepId) + '" ' + LOCAL_DO_OVERLAY_STEP_ATTR + '="' + escapeHtml(step.stepId)
      + '" ' + LOCAL_DO_OVERLAY_TYPE_ATTR + '="' + escapeHtml(step.type) + '" class="newtype-local-do-step newtype-local-do-'
      + escapeHtml(step.type) + '" style="' + style + '"' + target + ' aria-hidden="true">' + stepBody(step) + '</div>';
  }).join('');
}

export interface LocalDoOverlayMorphStats {
  readonly added: number;
  readonly removed: number;
  readonly morphed: number;
  readonly attributeUpdates: number;
}

export interface LocalDoOverlayMorphOptions {
  /** Let Idiomorph skip changing the currently focused element. */
  readonly ignoreActive?: boolean;
  readonly ignoreActiveValue?: boolean;
  /** Restore focus after a morph; focus inside our overlay is outside this root. */
  readonly restoreFocus?: boolean;
}

/**
 * Morph the overlay children toward the localDo steps via Idiomorph (innerHTML).
 * Returns callback counts as structural evidence: an in-place text update should
 * report 0 added / 0 removed / 1 morphed and leaves the existing text node alive.
 */
export function morphLocalDoOverlay(
  root: Element,
  steps: readonly LocalDoStep[],
  options: LocalDoOverlayMorphOptions = {},
): LocalDoOverlayMorphStats {
  const stats = { added: 0, removed: 0, morphed: 0, attributeUpdates: 0 };
  Idiomorph.morph(root, localDoOverlayHtml(steps), {
    morphStyle: 'innerHTML',
    ignoreActive: options.ignoreActive ?? true,
    ignoreActiveValue: options.ignoreActiveValue ?? true,
    restoreFocus: options.restoreFocus ?? true,
    callbacks: {
      beforeNodeAdded: () => { stats.added += 1; },
      beforeNodeRemoved: () => { stats.removed += 1; },
      beforeNodeMorphed: () => { stats.morphed += 1; },
      beforeAttributeUpdated: () => { stats.attributeUpdates += 1; },
    },
  });
  return stats;
}
