/**
 * #374: lifecycle for the web-mv3 circle-to-ask floating commentary.
 *
 * This is the glue that joins the #422 zero-occlusion placement planner to the
 * #424 synchronous stale-overlay cleanup:
 *   - planWebMv3CircleToAskOverlay(snapshot, circleResult, options) picks a
 *     zero-overlap, viewport-contained rect and returns the exact zero-chrome
 *     rendering contract (transparent, no border box, one 1px bottom hairline).
 *   - createWebMv3CircleToAskOverlayLifecycle mounts that commentary with the
 *     STALE_OVERLAY_ATTRIBUTE marker and a StaleOverlayCleanup controller.
 *     Scroll, window blur, visibilitychange, resize, popstate/hashchange,
 *     pagehide and Navigation API context switches synchronously remove it
 *     (no rAF, no timer, no focus call).
 *
 * The lifecycle is intentionally DOM-light and never calls focus().
 */
import type { Rect } from '../types.js';
import type { WebPageSnapshot } from './protocol.js';
import {
  deriveWebMv3HostAnnotationStyle,
  planWebMv3HostAnnotationConnector,
  type WebMv3CircleToAskResult,
  type WebMv3HostAnnotationStyle,
  type WebMv3HostConnectorOptions,
} from './circle-to-ask.js';
import type { HostBorderStyleSample } from '../host-border-style-sampler.js';
import { connectorSvgMarkup, type ConnectorPlan } from './connector-primitive.js';
import {
  ZERO_OCCLUSION_CHROME,
  planWebMv3OcclusionPlacement,
  type OcclusionEdge,
  type OcclusionObstacle,
  type ZeroOcclusionPlacementResult,
} from './occlusion-placement.js';
import {
  STALE_OVERLAY_ATTRIBUTE,
  createStaleOverlayCleanup,
  type StaleCleanupDocumentLike,
  type StaleCleanupEvidence,
  type StaleCleanupReason,
  type StaleCleanupWindowLike,
  type StaleOverlayCleanup,
} from './stale-cleanup.js';

export const CIRCLE_TO_ASK_OVERLAY_PROTOCOL = 'newtype.web-mv3.circle-to-ask-overlay.v1' as const;
export const CIRCLE_TO_ASK_OVERLAY_DEFAULT_WIDTH = 260;
export const CIRCLE_TO_ASK_OVERLAY_DEFAULT_HEIGHT = 30;
export const CIRCLE_TO_ASK_OVERLAY_DEFAULT_Z_INDEX = 2147483645;

export interface WebMv3CircleToAskOverlayOptions {
  readonly width?: number;
  readonly height?: number;
  readonly text?: string;
  /** Safe CSS colour token; invalid values fall back to currentColor. */
  readonly textColor?: string;
  readonly preferredEdges?: readonly OcclusionEdge[];
  readonly gap?: number;
  readonly viewportInset?: number;
  readonly extraObstacles?: readonly OcclusionObstacle[];
  /** Marker value for the stale-cleanup selector attribute. */
  readonly staleMarker?: string;
  readonly domId?: string;
  readonly zIndex?: number;
  /** Real sampleHostBorderStyle() result from the selected host element. */
  readonly hostStyleSample?: HostBorderStyleSample;
  /** Optional frameless connector to the selected target; requires hostStyleSample. */
  readonly connector?: boolean | WebMv3HostConnectorOptions;
}

export interface WebMv3CircleToAskOverlayPlan {
  readonly protocol: typeof CIRCLE_TO_ASK_OVERLAY_PROTOCOL;
  readonly stepId: string;
  readonly targetObjectId: string;
  readonly text: string;
  readonly rect: Rect;
  readonly placement: ZeroOcclusionPlacementResult;
  readonly placementOk: boolean;
  readonly chrome: typeof ZERO_OCCLUSION_CHROME;
  readonly domId: string;
  readonly staleMarker: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly styleText: string;
  readonly hostStyle: WebMv3HostAnnotationStyle | null;
  readonly connector: ConnectorPlan | null;
  readonly connectorSvg: string | null;
}

function finitePositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function roundPx(value: number): string {
  return (Math.round(value * 100) / 100).toString();
}

function token(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) return undefined;
  return /^[#(),.%\sa-zA-Z0-9_-]+$/.test(value) ? value : undefined;
}

function safeDomSuffix(stepId: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < stepId.length; i += 1) {
    hash ^= stepId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function overlayStyleText(
  rect: Rect, chrome: typeof ZERO_OCCLUSION_CHROME, options: WebMv3CircleToAskOverlayOptions,
  hostStyle: WebMv3HostAnnotationStyle | null,
): string {
  const color = token(options.textColor) ?? (hostStyle ? token(hostStyle.textColor) ?? 'currentColor' : 'currentColor');
  const underlineColor = hostStyle ? token(hostStyle.strokeColor) ?? 'currentColor' : 'currentColor';
  // Strict zero-plate contract: the commentary never renders a background fill.
  const background = chrome.background;
  const zIndex = Number.isFinite(options.zIndex) ? Math.trunc(options.zIndex as number) : CIRCLE_TO_ASK_OVERLAY_DEFAULT_Z_INDEX;
  return [
    'position:fixed',
    'left:' + roundPx(rect.x) + 'px',
    'top:' + roundPx(rect.y) + 'px',
    'width:' + roundPx(rect.width) + 'px',
    'height:' + roundPx(rect.height) + 'px',
    'box-sizing:border-box',
    'margin:0',
    'padding:0',
    'border:' + chrome.border + 'px',
    'border-bottom:' + chrome.underline.widthPx + 'px ' + chrome.underline.style + ' ' + underlineColor,
    'border-radius:' + chrome.borderRadius + 'px',
    'box-shadow:' + chrome.boxShadow,
    'background:' + background,
    'outline:0',
    'outline-width:0',
    'color:' + color,
    'font:13px/18px Arial,sans-serif',
    'white-space:nowrap',
    'overflow:hidden',
    'pointer-events:none',
    'z-index:' + zIndex,
  ].join(';');
}

/**
 * Plan the floating commentary for one circle-to-ask result. Returns null
 * without a valid selected target, no question step, or no placeable rect.
 * A plan with placementOk=false is the honest least-overlap fallback; callers
 * must not present it as a zero-occlusion success.
 */
export function planWebMv3CircleToAskOverlay(
  snapshot: WebPageSnapshot,
  result: WebMv3CircleToAskResult,
  options: WebMv3CircleToAskOverlayOptions = {},
): WebMv3CircleToAskOverlayPlan | null {
  if (!snapshot || !result || result.status !== 'needs_model' || !result.questionStep) return null;
  const step = result.questionStep;
  const targetObjectId = typeof step.targetObjectId === 'string' && step.targetObjectId.length > 0
    ? step.targetObjectId
    : result.selected && result.selected.reference && typeof result.selected.reference.id === 'string'
      ? result.selected.reference.id
      : null;
  if (!targetObjectId) return null;
  const hostStyle = options.hostStyleSample ? deriveWebMv3HostAnnotationStyle(options.hostStyleSample) : null;
  if (options.hostStyleSample && !hostStyle) return null;
  const width = finitePositive(options.width) ? options.width : CIRCLE_TO_ASK_OVERLAY_DEFAULT_WIDTH;
  const height = finitePositive(options.height) ? options.height : CIRCLE_TO_ASK_OVERLAY_DEFAULT_HEIGHT;
  const placement = planWebMv3OcclusionPlacement(snapshot, targetObjectId, { width, height }, {
    ...(options.preferredEdges !== undefined ? { preferredEdges: options.preferredEdges } : {}),
    ...(options.gap !== undefined ? { gap: options.gap } : {}),
    ...(options.viewportInset !== undefined ? { viewportInset: options.viewportInset } : {}),
    ...(options.extraObstacles !== undefined ? { extraObstacles: options.extraObstacles } : {}),
  });
  if (!placement) return null;
  const text = typeof options.text === 'string' && options.text.trim().length > 0 ? options.text : step.text;
  if (typeof text !== 'string' || text.trim().length === 0) return null;
  const connectorRequested = options.connector === true
    || (typeof options.connector === 'object' && options.connector !== null && !Array.isArray(options.connector));
  let connector: ConnectorPlan | null = null;
  if (connectorRequested) {
    if (!hostStyle || !options.hostStyleSample) return null;
    connector = planWebMv3HostAnnotationConnector(
      options.hostStyleSample, placement, hostStyle,
      typeof options.connector === 'object' && options.connector !== null ? options.connector : {},
    );
    if (!connector) return null;
  }
  const connectorSvg = connector ? connectorSvgMarkup(connector) : null;
  const staleMarker = typeof options.staleMarker === 'string' && options.staleMarker.length > 0
    ? options.staleMarker
    : 'circle-ask:' + step.stepId;
  const domId = typeof options.domId === 'string' && options.domId.length > 0
    ? options.domId
    : 'newtype-circle-ask-' + safeDomSuffix(step.stepId);
  const attributes: Record<string, string> = {
    [STALE_OVERLAY_ATTRIBUTE]: staleMarker,
    'data-newtype-zero-occlusion': '1',
    'data-circle-to-ask-step-id': step.stepId,
    'data-circle-to-ask-target-object-id': targetObjectId,
    'aria-hidden': 'true',
  };
  if (hostStyle) attributes['data-host-sampled-style'] = '1';
  if (connector) {
    attributes['data-circle-to-ask-connector'] = '1';
    attributes['data-connector-primitive'] = connector.protocol;
  }
  return {
    protocol: CIRCLE_TO_ASK_OVERLAY_PROTOCOL,
    stepId: step.stepId,
    targetObjectId,
    text,
    rect: { ...placement.rect },
    placement,
    placementOk: placement.ok,
    chrome: ZERO_OCCLUSION_CHROME,
    domId,
    staleMarker,
    attributes,
    styleText: overlayStyleText(placement.rect, ZERO_OCCLUSION_CHROME, options, hostStyle),
    hostStyle,
    connector,
    connectorSvg,
  };
}

/** Minimal DOM contract used by the lifecycle; real Document/Window satisfy it. */
export interface WebMv3OverlayDocumentLike extends StaleCleanupDocumentLike {
  createElement(tagName: 'div'): HTMLElement;
  body: HTMLElement | null;
  documentElement?: HTMLElement | null;
}

export interface WebMv3CircleToAskOverlayLifecycleOptions extends WebMv3CircleToAskOverlayOptions {
  readonly window: StaleCleanupWindowLike;
  readonly document: WebMv3OverlayDocumentLike;
  readonly snapshot: WebPageSnapshot;
  readonly result: WebMv3CircleToAskResult;
  readonly now?: () => number;
  readonly onClear?: (evidence: StaleCleanupEvidence) => void;
}

export interface WebMv3CircleToAskOverlayLifecycle {
  readonly plan: WebMv3CircleToAskOverlayPlan;
  readonly element: HTMLElement;
  /** Optional second marked node carrying the connector SVG; removed by the same stale cleanup. */
  readonly connectorElement: HTMLElement | null;
  readonly cleanup: StaleOverlayCleanup;
  readonly visible: boolean;
  readonly lastClear: StaleCleanupEvidence | null;
  readonly clearCount: number;
  clear(reason?: StaleCleanupReason): StaleCleanupEvidence;
  stop(): void;
}

function cssAttributeValue(value: string): string {
  // Marker is generated/trusted, but escape quotes/backslashes for safe selector use.
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function positionedConnectorSvg(svg: string): string {
  // The serializer emits absolute viewport coordinates in its viewBox. A fixed
  // SVG at (0,0) would map the viewBox origin to the top-left, so place the SVG
  // element at the viewBox min-x/min-y (its real painted origin).
  const box = /viewBox="([^"]+)"/.exec(svg);
  let left = 0;
  let top = 0;
  if (box) {
    const parts = box[1]!.trim().split(/\s+/).map(Number);
    if (parts.length === 4 && parts.every(Number.isFinite)) { left = parts[0]!; top = parts[1]!; }
  }
  return svg.replace('<svg ', '<svg style="position:fixed;left:' + left + 'px;top:' + top + 'px;pointer-events:none;overflow:visible" ');
}

/**
 * Mount a zero-occlusion circle-to-ask commentary and start the #424 synchronous
 * stale-cleanup lifecycle. Returns null when the placement is not zero-overlap
 * (fail closed instead of showing a chrome or overlapping fallback as success).
 */
export function createWebMv3CircleToAskOverlayLifecycle(
  options: WebMv3CircleToAskOverlayLifecycleOptions,
): WebMv3CircleToAskOverlayLifecycle | null {
  if (!options || !options.window || !options.document || !options.snapshot || !options.result) return null;
  const plan = planWebMv3CircleToAskOverlay(options.snapshot, options.result, options);
  if (!plan || !plan.placementOk) return null;
  const documentRef = options.document;
  const parent = documentRef.body ?? documentRef.documentElement ?? null;
  if (!parent) return null;
  const element = documentRef.createElement('div');
  element.id = plan.domId;
  for (const [name, value] of Object.entries(plan.attributes)) element.setAttribute(name, value);
  element.textContent = plan.text;
  element.style.cssText = plan.styleText;
  parent.appendChild(element);

  let connectorElement: HTMLElement | null = null;
  if (plan.connectorSvg) {
    connectorElement = documentRef.createElement('div');
    connectorElement.id = plan.domId + '-connector';
    connectorElement.setAttribute(STALE_OVERLAY_ATTRIBUTE, plan.staleMarker);
    connectorElement.setAttribute('data-newtype-zero-occlusion', '1');
    connectorElement.setAttribute('data-circle-to-ask-connector', '1');
    connectorElement.setAttribute('aria-hidden', 'true');
    const connectorZ = Number.isFinite(options.zIndex)
      ? Math.trunc(options.zIndex as number) : CIRCLE_TO_ASK_OVERLAY_DEFAULT_Z_INDEX;
    connectorElement.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;pointer-events:none;border:0;'
      + 'border-radius:0;box-shadow:none;background:transparent;outline:none;z-index:' + (connectorZ - 1);
    connectorElement.innerHTML = positionedConnectorSvg(plan.connectorSvg);
    parent.appendChild(connectorElement);
  }

  let lifecycle: WebMv3CircleToAskOverlayLifecycle | null = null;
  const cleanup = createStaleOverlayCleanup({
    window: options.window,
    document: documentRef,
    selector: '[' + STALE_OVERLAY_ATTRIBUTE + '="' + cssAttributeValue(plan.staleMarker) + '"]',
    ...(options.now !== undefined ? { now: options.now } : {}),
    onClear: (evidence) => {
      try { if (element.isConnected) element.remove(); } catch { /* transient cleanup is best effort */ }
      try { if (connectorElement && connectorElement.isConnected) connectorElement.remove(); } catch { /* best effort */ }
      try { options.onClear?.(evidence); } catch { /* never break the event path */ }
    },
  });
  lifecycle = {
    plan,
    element,
    connectorElement,
    cleanup,
    get visible() { return element.isConnected && (connectorElement === null || connectorElement.isConnected); },
    get lastClear() { return cleanup.lastClear; },
    get clearCount() { return cleanup.clearCount; },
    clear(reason = 'manual') { return cleanup.clear(reason); },
    stop() { cleanup.stop(); },
  };
  cleanup.start();
  return lifecycle;
}

/** Recognise the natural alias. */
export const mountWebMv3CircleToAskOverlay = createWebMv3CircleToAskOverlayLifecycle;
