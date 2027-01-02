/**
 * #374 visual-fusion entry: host border/background sampler + declarative connector.
 *
 * One pure local call samples a real DOM element (border geometry, radii, opaque
 * effective/gradient background, anchor), converts that anchor into a connector
 * anchor (rect-edge for bordered boxes, text-baseline for plain text) and plans a
 * high-contrast OKLCH connector with marker and zero-chrome content slot.
 */
import {
  sampleHostBorderStyle,
  type HostBorderStyleSample,
  type HostBorderStyleSamplerOptions,
  type HostRgb,
} from './host-border-style-sampler.js';
import {
  CONNECTOR_CHROME,
  connectorContentSlot,
  planConnector,
  resolveConnectorTarget,
  type ConnectorAlign,
  type ConnectorAnchor,
  type ConnectorEdge,
  type ConnectorMarkerOptions,
  type ConnectorPathSpec,
  type ConnectorPlan,
  type ConnectorStroke,
  type ConnectorTarget,
} from './web-mv3/connector-primitive.js';
import type { PerceptualContrastOptions, PerceptualContrastResult } from './perceptual-contrast.js';

export const HOST_CONNECTOR_FUSION_PROTOCOL = 'newtype.host-connector-fusion.v1' as const;
/** Local deterministic interaction budget from the canonical engineering gates. */
export const HOST_CONNECTOR_FUSION_LATENCY_BUDGET_MS = 50;
export const HOST_CONNECTOR_FUSION_HARD_GATES = [
  'noSystemBorder', 'zeroFocusHijack', 'zeroExtraLatency', 'noHostDomStylePollution', 'zeroChromeContent', 'highContrastAuto',
] as const;

export interface HostConnectorFusionGates {
  readonly noSystemBorder: boolean;
  readonly zeroFocusHijack: boolean;
  readonly zeroExtraLatency: boolean;
  readonly noHostDomStylePollution: boolean;
  readonly zeroChromeContent: boolean;
  readonly highContrastAuto: boolean;
  readonly allPassed: boolean;
}
export interface HostConnectorFusionLatency {
  readonly samplingMs: number;
  readonly planningMs: number;
  readonly totalMs: number;
  readonly budgetMs: number;
  readonly withinBudget: boolean;
  readonly modelCalls: 0;
  readonly awaits: 0;
}
export interface HostConnectorFusionObservation {
  readonly mode: 'dom-before-after' | 'pure-read-only';
  readonly focusBefore: string;
  readonly focusAfter: string;
  readonly styleBefore: string;
  readonly styleAfter: string;
}
export interface HostConnectorFusionOptions {
  readonly target: ConnectorTarget;
  readonly anchorEdge?: ConnectorEdge | 'nearest';
  readonly anchorAlign?: ConnectorAlign;
  readonly anchorOffset?: number;
  readonly path?: ConnectorPathSpec;
  readonly stroke?: Omit<ConnectorStroke, 'color' | 'background' | 'contrast'>;
  readonly contrast?: PerceptualContrastOptions;
  /** Marker colour is always inherited from the solved connector stroke. */
  readonly marker?: Omit<ConnectorMarkerOptions, 'color'>;
  readonly content?: string | { readonly text?: string };
  readonly gradientSampleCount?: number;
  readonly fallbackBackgroundRgb?: HostRgb;
  readonly includeTextLine?: boolean;
  readonly maxAncestorDepth?: number;
  readonly now?: () => number;
}
export interface HostConnectorFusionResult {
  readonly protocol: typeof HOST_CONNECTOR_FUSION_PROTOCOL;
  readonly ok: true;
  readonly sample: HostBorderStyleSample;
  readonly anchorInput: ConnectorAnchor;
  readonly connector: ConnectorPlan;
  readonly contrast: PerceptualContrastResult;
  readonly gates: HostConnectorFusionGates;
  readonly latency: HostConnectorFusionLatency;
  readonly observation: HostConnectorFusionObservation;
  readonly policy: { readonly openSourceFirst: true; readonly zeroScenarioSpecificHack: true; readonly deterministicLocalOnly: true };
}
export interface HostConnectorFusionAnchorOptions {
  readonly anchorEdge?: ConnectorEdge | 'nearest';
  readonly anchorAlign?: ConnectorAlign;
  readonly anchorOffset?: number;
}

function nowDefault(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now();
  return Date.now();
}
function roundTime(value: number): number { return Math.round(Math.max(0, value) * 1000) / 1000; }

function targetCenter(target: ConnectorTarget): { x: number; y: number } {
  const frame = resolveConnectorTarget(target);
  if (frame.rect) return { x: frame.rect.x + frame.rect.width / 2, y: frame.rect.y + frame.rect.height / 2 };
  return { x: frame.point.x, y: frame.point.y };
}
function nearestEdgeToTarget(anchorRect: { x: number; y: number; width: number; height: number }, target: ConnectorTarget): ConnectorEdge {
  const point = targetCenter(target);
  const dx = point.x - (anchorRect.x + anchorRect.width / 2);
  const dy = point.y - (anchorRect.y + anchorRect.height / 2);
  if (Math.abs(dx) >= Math.abs(dy)) return dx < 0 ? 'left' : 'right';
  return dy < 0 ? 'top' : 'bottom';
}

/** Map the sampled host anchor (bordered box vs text baseline) into a ConnectorAnchor. */
export function connectorAnchorFromHostSample(
  sample: HostBorderStyleSample, options: HostConnectorFusionAnchorOptions & { readonly target?: ConnectorTarget } = {},
): ConnectorAnchor {
  const edgeOption = options.anchorEdge ?? 'nearest';
  const edge = (rect: { x: number; y: number; width: number; height: number }): ConnectorEdge => edgeOption === 'nearest'
    ? (options.target ? nearestEdgeToTarget(rect, options.target) : 'right') : edgeOption;
  const line = sample.anchor.kind === 'text-line' ? (sample.anchor.lineBox ?? sample.textLine?.rect ?? sample.anchor.rect) : null;
  if (line) {
    const baselineY = sample.anchor.baselineY ?? (line.y + line.height * 0.8);
    const ratio = line.height > 0 ? Math.min(1.2, Math.max(0, (baselineY - line.y) / line.height)) : 0.8;
    return { kind: 'text-baseline', rect: { ...line }, align: options.anchorAlign ?? 'start', baselineRatio: ratio, offsetY: options.anchorOffset ?? 0 };
  }
  return { kind: 'rect-edge', rect: { ...sample.anchor.rect }, edge: edge(sample.anchor.rect), align: options.anchorAlign ?? 'center', offset: options.anchorOffset ?? 0 };
}

function zeroChrome(content: ConnectorPlan['content']): boolean {
  return content.style.border === 0 && content.style.borderRadius === 0 && content.style.boxShadow === 'none'
    && content.style.background === 'transparent' && content.style.outline === 'none' && content.style.pointerEvents === 'none';
}
function computeGates(connector: ConnectorPlan, latencyMs: number, focusPreserved: boolean, hostStyleUnchanged: boolean): HostConnectorFusionGates {
  const chrome = connector.chrome;
  const noSystemBorder = chrome.border === 0 && chrome.borderRadius === 0 && chrome.boxShadow === 'none'
    && chrome.background === 'transparent' && chrome.outline === 'none' && chrome.pointerEvents === 'none';
  const zeroChromeContent = zeroChrome(connector.content);
  const contrast = connector.stroke.contrast;
  const highContrastAuto = connector.stroke.colorSource === 'oklch-auto' && !!contrast && contrast.ok === true
    && connector.marker.color === connector.stroke.color && connector.content.styleText.includes('color:' + connector.stroke.color);
  const zeroExtraLatency = Number.isFinite(latencyMs) && latencyMs >= 0 && latencyMs <= HOST_CONNECTOR_FUSION_LATENCY_BUDGET_MS;
  const gates: HostConnectorFusionGates = {
    noSystemBorder, zeroFocusHijack: focusPreserved, zeroExtraLatency, noHostDomStylePollution: hostStyleUnchanged,
    zeroChromeContent, highContrastAuto, allPassed: false,
  };
  return { ...gates, allPassed: noSystemBorder && focusPreserved && zeroExtraLatency && hostStyleUnchanged && zeroChromeContent && highContrastAuto };
}

function buildFromSample(sample: HostBorderStyleSample, options: HostConnectorFusionOptions, startedAt: number, now: () => number): HostConnectorFusionResult {
  const anchorInput = connectorAnchorFromHostSample(sample, { ...options, target: options.target });
  const markerInput = options.marker as ConnectorMarkerOptions | undefined;
  const markerRest = markerInput ? (() => { const { color: _ignoredColor, ...rest } = markerInput; return rest; })() : { end: 'arrow' as const };
  const strokeInput = { ...(options.stroke ?? {}), color: 'auto' as const, background: sample.contrastBackground, contrast: options.contrast } as ConnectorStroke;
  const connectorRaw = planConnector({ anchor: anchorInput, target: options.target, path: options.path, stroke: strokeInput, marker: markerRest, content: '' });
  if (!connectorRaw.stroke.contrast || connectorRaw.stroke.contrast.ok !== true) throw new Error('connector stroke auto-contrast did not solve');
  const text = typeof options.content === 'string' ? options.content : (options.content?.text ?? '');
  const content = connectorContentSlot(connectorRaw.target.rect, { text, textColor: connectorRaw.stroke.color });
  const connector: ConnectorPlan = { ...connectorRaw, content };
  const elapsed = now() - startedAt;
  const gates = computeGates(connector, elapsed, true, true);
  return {
    protocol: HOST_CONNECTOR_FUSION_PROTOCOL, ok: true, sample, anchorInput, connector, contrast: connectorRaw.stroke.contrast,
    gates, latency: { samplingMs: 0, planningMs: roundTime(elapsed), totalMs: roundTime(elapsed), budgetMs: HOST_CONNECTOR_FUSION_LATENCY_BUDGET_MS, withinBudget: gates.zeroExtraLatency, modelCalls: 0, awaits: 0 },
    observation: { mode: 'pure-read-only', focusBefore: 'not-observed', focusAfter: 'not-observed', styleBefore: 'not-observed', styleAfter: 'not-observed' },
    policy: { openSourceFirst: true, zeroScenarioSpecificHack: true, deterministicLocalOnly: true },
  };
}

/** Pure fusion entry when a HostBorderStyleSample was already sampled. */
export function planHostConnectorFusionFromSample(sample: HostBorderStyleSample, options: HostConnectorFusionOptions): HostConnectorFusionResult {
  const now = options.now ?? nowDefault;
  const startedAt = now();
  return buildFromSample(sample, options, startedAt, now);
}

function focusSnapshot(doc: Document): string {
  let active: Element | null = null; try { active = doc.activeElement; } catch { /* ignore */ }
  let start: number | null = null; let end: number | null = null; let direction = '';
  try { const anyActive = active as (HTMLInputElement | HTMLTextAreaElement | null); start = anyActive && typeof anyActive.selectionStart === 'number' ? anyActive.selectionStart : null; end = anyActive && typeof anyActive.selectionEnd === 'number' ? anyActive.selectionEnd : null; direction = anyActive ? String(anyActive.selectionDirection || '') : ''; } catch { /* ignore */ }
  return JSON.stringify({ tag: active ? active.tagName : null, id: active ? active.id : null, selectionStart: start, selectionEnd: end, selectionDirection: direction, hasFocus: typeof doc.hasFocus === 'function' ? doc.hasFocus() : null });
}
function hostStyleSnapshot(element: Element): string {
  const doc = element.ownerDocument; const view = doc.defaultView;
  let computed: Record<string, string> = {};
  try { const cs = view ? view.getComputedStyle(element) : null; computed = cs ? { borderTopWidth: cs.borderTopWidth, borderRightWidth: cs.borderRightWidth, borderBottomWidth: cs.borderBottomWidth, borderLeftWidth: cs.borderLeftWidth, backgroundColor: cs.backgroundColor, backgroundImage: cs.backgroundImage, color: cs.color } : {}; } catch { /* ignore */ }
  return JSON.stringify({ style: element.getAttribute('style'), className: element.getAttribute('class'), documentElementStyle: doc.documentElement ? doc.documentElement.getAttribute('style') : null, bodyStyle: doc.body ? doc.body.getAttribute('style') : null, styleSheets: doc.styleSheets ? doc.styleSheets.length : null, computed });
}

/**
 * DOM visual-fusion entry: sample the real element, plan the connector, then observe
 * focus/selection and host-style identity before/after. No DOM writes are performed.
 */
export function planHostConnectorFusion(element: Element, options: HostConnectorFusionOptions): HostConnectorFusionResult | null {
  if (!element || !element.ownerDocument) return null;
  const now = options.now ?? nowDefault; const startedAt = now();
  const doc = element.ownerDocument;
  const focusBefore = focusSnapshot(doc); const styleBefore = hostStyleSnapshot(element);
  const samplerOptions: HostBorderStyleSamplerOptions = {
    ...(options.gradientSampleCount !== undefined ? { gradientSampleCount: options.gradientSampleCount } : {}),
    ...(options.fallbackBackgroundRgb !== undefined ? { fallbackBackgroundRgb: options.fallbackBackgroundRgb } : {}),
    ...(options.includeTextLine !== undefined ? { includeTextLine: options.includeTextLine } : {}),
    ...(options.maxAncestorDepth !== undefined ? { maxAncestorDepth: options.maxAncestorDepth } : {}),
  };
  const sample = sampleHostBorderStyle(element, samplerOptions);
  if (!sample) return null;
  const samplingMs = now() - startedAt;
  const baseNow = now();
  const fused = buildFromSample(sample, options, baseNow, now);
  const totalMs = now() - startedAt;
  const focusAfter = focusSnapshot(doc); const styleAfter = hostStyleSnapshot(element);
  const focusPreserved = focusBefore === focusAfter; const hostStyleUnchanged = styleBefore === styleAfter;
  const gates = computeGates(fused.connector, totalMs, focusPreserved, hostStyleUnchanged);
  return {
    ...fused,
    gates,
    latency: { ...fused.latency, samplingMs: roundTime(samplingMs), totalMs: roundTime(totalMs), withinBudget: totalMs <= HOST_CONNECTOR_FUSION_LATENCY_BUDGET_MS },
    observation: { mode: 'dom-before-after', focusBefore, focusAfter, styleBefore, styleAfter },
  };
}

export const fuseHostElementWithConnector = planHostConnectorFusion;
export const sampleAndPlanHostConnectorFusion = planHostConnectorFusion;
