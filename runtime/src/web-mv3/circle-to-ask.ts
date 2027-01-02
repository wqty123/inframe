/**
 * #374: unified circle-to-ask glue.
 *
 * One pure-TS orchestration path now exists between a real web-mv3 DOM snapshot
 * (circle hit-test + localDo steps, #403/#409) and the existing observe primitive:
 *   1. turn the DOM snapshot into SceneCandidates and run the local circle hit-test
 *      (zero LLM; the selected target uses the same dom:<documentKey>:<ref> id);
 *   2. feed the selected box centre as a selection attention signal, carry the
 *      question as observe intent and pass the snapshot candidates explicitly;
 *   3. return the real ObserveResult plus a validated localDo question step.
 * The follow-up answer is adapted by adaptive-local-do.ts (typesetting + contrast
 * solvers) into the same stepId for the Idiomorph overlay replacement.
 * No top-level MCP primitive is added.
 */
import {
  hitTestWebMv3Circle,
  circleHitToLocalDoAnnotationStep,
  webMv3CircleLocalDoProtocol,
  type WebMv3CircleAnnotationOptions,
} from './circle-local-do.js';
import type { CircleHit, CircleHitTestOptions, CircleHitTestResult } from '../circle-hit-test.js';
import type { AttentionSignal, ObserveRequest, ObserveResult } from '../types.js';
import { webSnapshotToSceneCandidates } from './structure.js';
import type { WebMv3RuntimeSink } from './host-ingest.js';
import type { LocalDoAnnotationStep, LocalDoProtocol, LocalDoStyle } from '../local-do-steps.js';
import type { WebPageSnapshot } from './protocol.js';
import {
  HOST_BORDER_STYLE_SAMPLER_PROTOCOL,
  type HostBorderStyleSample,
  type HostBorderSide,
} from '../host-border-style-sampler.js';
import {
  solvePerceptualContrast,
  type PerceptualBackground,
  type PerceptualContrastResult,
  type PerceptualRgb,
} from '../perceptual-contrast.js';
import {
  CONNECTOR_CHROME,
  planConnector,
  type ConnectorAnchor,
  type ConnectorEdge,
  type ConnectorMarkerOptions,
  type ConnectorPathSpec,
  type ConnectorPlan,
  type ConnectorStroke,
  type ConnectorStrokeStyle,
} from './connector-primitive.js';
import type { ZeroOcclusionPlacementResult } from './occlusion-placement.js';

export const CIRCLE_TO_ASK_PROTOCOL = 'newtype.circle-to-ask.v1' as const;

export const WEB_MV3_HOST_ANNOTATION_STYLE_PROTOCOL = 'newtype.web-mv3.host-annotation-style.v1' as const;

/** Derivable, declarative frameless style from a real host border/background sample. */
export interface WebMv3HostAnnotationStyle {
  readonly protocol: typeof WEB_MV3_HOST_ANNOTATION_STYLE_PROTOCOL;
  readonly hostProtocol: typeof HOST_BORDER_STYLE_SAMPLER_PROTOCOL;
  readonly contrastBackground: PerceptualBackground;
  readonly contrast: PerceptualContrastResult;
  readonly textColor: string;
  /** Strict zero-plate contract: always transparent; contrast uses pure ink polarity + the one-pixel hairline only. */
  readonly fillColor: string;
  readonly strokeColor: string;
  readonly strokeColorSource: 'sampled-border' | 'oklch-auto';
  readonly strokeWidth: number;
  readonly strokeStyle: ConnectorStrokeStyle;
  readonly chrome: typeof CONNECTOR_CHROME;
}

export interface WebMv3HostConnectorOptions {
  /** Caller drives the connector presentation; default is an edge-facing rounded elbow. */
  readonly path?: ConnectorPathSpec;
  readonly stroke?: ConnectorStroke;
  readonly marker?: ConnectorMarkerOptions;
  readonly edge?: ConnectorEdge;
  readonly offset?: number;
}

function hostCssRgb(rgb: PerceptualRgb): string {
  return 'rgb(' + Math.round(rgb[0]) + ', ' + Math.round(rgb[1]) + ', ' + Math.round(rgb[2]) + ')';
}

const HOST_EDGE_NORMALS: Readonly<Record<HostBorderSide, { readonly x: number; readonly y: number }>> = {
  top: { x: 0, y: -1 }, right: { x: 1, y: 0 }, bottom: { x: 0, y: 1 }, left: { x: -1, y: 0 },
};

function hostOppositeEdge(edge: ConnectorEdge): ConnectorEdge {
  if (edge === 'top') return 'bottom';
  if (edge === 'right') return 'left';
  if (edge === 'bottom') return 'top';
  return 'right';
}

function hostConnectorEdge(host: HostBorderStyleSample, placement: ZeroOcclusionPlacementResult): ConnectorEdge {
  if (placement.edge === 'top' || placement.edge === 'right' || placement.edge === 'bottom' || placement.edge === 'left') {
    return placement.edge;
  }
  const cx = placement.rect.x + placement.rect.width / 2;
  const cy = placement.rect.y + placement.rect.height / 2;
  let best: ConnectorEdge = 'right';
  let bestDistance = Infinity;
  for (const side of ['top', 'right', 'bottom', 'left'] as const) {
    const midpoint = host.anchor.edgeMidpoints[side];
    const distance = (midpoint.x - cx) * (midpoint.x - cx) + (midpoint.y - cy) * (midpoint.y - cy);
    if (distance < bestDistance) { bestDistance = distance; best = side; }
  }
  return best;
}

function hostConnectorAnchor(host: HostBorderStyleSample, edge: ConnectorEdge, offset: number): ConnectorAnchor {
  const anchor = host.anchor;
  const normal = HOST_EDGE_NORMALS[edge];
  if ((anchor.kind === 'bordered-box' || anchor.kind === 'fallback-rect')) {
    return { kind: 'rect-edge', rect: anchor.rect, edge, align: 'center', offset };
  }
  if (anchor.kind === 'text-line' && anchor.lineBox && anchor.baselineY !== null
    && (edge === 'left' || edge === 'right') && offset === 0) {
    const ratio = Math.max(0, Math.min(1, (anchor.baselineY - anchor.lineBox.y) / anchor.lineBox.height));
    return { kind: 'text-baseline', rect: anchor.lineBox, align: edge === 'right' ? 'end' : 'start', baselineRatio: ratio };
  }
  const midpoint = anchor.edgeMidpoints[edge];
  return {
    kind: 'point', x: midpoint.x + normal.x * offset, y: midpoint.y + normal.y * offset,
    nx: normal.x, ny: normal.y,
  };
}

/**
 * Turn a real sampled host into a declarative frameless style: text ink from
 * OKLab/OKLCH contrast with plates disabled (pure black/white ink fallback for
 * mid-tones), accent stroke from a visible sampled border when that colour is
 * readable, and stroke width/style from the actual visible border. Background
 * fill is always transparent. Caller-supplied connector options stay independent.
 */
export function deriveWebMv3HostAnnotationStyle(host: HostBorderStyleSample | null | undefined): WebMv3HostAnnotationStyle | null {
  if (!host || host.protocol !== HOST_BORDER_STYLE_SAMPLER_PROTOCOL) return null;
  // #374 reflection: zero background plate/box. Solve ink against the sampled
  // background with plates forbidden; mid-tones retry the pure black/white ink
  // polarity (and a hairline stroke), so readability never adds a filled box.
  let contrast = solvePerceptualContrast(host.contrastBackground, { allowPlate: false });
  if (!contrast) return null;
  if (!contrast.ok) {
    const pureInk = solvePerceptualContrast(host.contrastBackground, {
      allowPlate: false, foregroundCandidates: [[0, 0, 0], [255, 255, 255]],
    });
    if (pureInk?.ok) contrast = pureInk;
  }
  if (!contrast.ok) return null;
  const textColor = hostCssRgb(contrast.foreground);
  const fillColor = 'transparent';
  let strokeColor = textColor;
  let strokeColorSource: WebMv3HostAnnotationStyle['strokeColorSource'] = 'oklch-auto';
  if (host.border.visible && host.border.visibleColor) {
    const candidate = solvePerceptualContrast(host.contrastBackground, {
      foregroundCandidates: [host.border.visibleColor.rgb], allowPlate: false,
    });
    if (candidate && candidate.ok) {
      strokeColor = hostCssRgb(host.border.visibleColor.rgb);
      strokeColorSource = 'sampled-border';
    }
  }
  const sides = host.border.visible ? host.border.visibleSides : [];
  let strokeStyle: ConnectorStrokeStyle = 'solid';
  const styles = [...new Set(sides.map((side) => host.border.styles[side]))];
  if (styles.length === 1 && (styles[0] === 'dashed' || styles[0] === 'dotted')) strokeStyle = styles[0];
  const widths = sides.map((side) => host.border.effectiveWidths[side]).filter((width) => Number.isFinite(width) && width > 0);
  const strokeWidth = widths.length > 0 ? Math.max(1, Math.min(3, Math.max(...widths))) : 2;
  return {
    protocol: WEB_MV3_HOST_ANNOTATION_STYLE_PROTOCOL,
    hostProtocol: host.protocol,
    contrastBackground: host.contrastBackground,
    contrast,
    textColor,
    fillColor,
    strokeColor,
    strokeColorSource,
    strokeWidth,
    strokeStyle,
    chrome: CONNECTOR_CHROME,
  };
}

/**
 * Compose a host-sampled connector to the zero-occlusion overlaid commentary.
 * Anchor side is the sampled target anchor edge that faces the placement; the
 * target is the actual placement landing rect. Via/bend/stroke/marker params
 * remain caller-controlled, so bracket, dashed curves, etc. are not special-cased.
 */
export function planWebMv3HostAnnotationConnector(
  hostStyleSample: HostBorderStyleSample,
  placement: ZeroOcclusionPlacementResult,
  hostStyle: WebMv3HostAnnotationStyle,
  options: WebMv3HostConnectorOptions = {},
): ConnectorPlan | null {
  if (!hostStyleSample || hostStyleSample.protocol !== HOST_BORDER_STYLE_SAMPLER_PROTOCOL) return null;
  if (!placement || !hostStyle) return null;
  const offset = typeof options.offset === 'number' && Number.isFinite(options.offset) ? options.offset : 0;
  const edge = options.edge ?? hostConnectorEdge(hostStyleSample, placement);
  const orientation = edge === 'left' || edge === 'right' ? 'horizontal-first' : 'vertical-first';
  const anchor = hostConnectorAnchor(hostStyleSample, edge, offset);
  const path: ConnectorPathSpec = options.path ?? { kind: 'elbow', orientation, cornerRadius: 6 };
  const stroke: ConnectorStroke = {
    style: hostStyle.strokeStyle,
    width: hostStyle.strokeWidth,
    color: hostStyle.strokeColor,
    background: hostStyle.contrastBackground,
    ...options.stroke,
  };
  return planConnector({
    anchor,
    target: { kind: 'placement', placement, edge: hostOppositeEdge(edge), align: 'center' },
    path,
    stroke,
    marker: options.marker ?? { start: 'arrow', size: 8 },
  });
}

/** The runtime slice this glue needs; NewtypeRuntime satisfies it without changes. */
export interface CircleToAskRuntime extends WebMv3RuntimeSink {
  observe(request: ObserveRequest, nowTs?: number): ObserveResult;
  ingestAttentionSignal(signal: AttentionSignal): void;
}

export interface WebMv3CircleToAskOptions {
  readonly question: string;
  /** Layout hwnd used for SceneCandidate hwnd metadata and the selection cue. */
  readonly hwnd: number;
  readonly stepId?: string;
  /** Inject a clock for deterministic callers; defaults to Date.now(). */
  readonly nowTs?: number;
  readonly includePassword?: boolean;
  readonly hitTestOptions?: CircleHitTestOptions;
  readonly interactive?: boolean;
  readonly zIndex?: number;
  readonly style?: LocalDoStyle;
}

export interface WebMv3CircleToAskTimings {
  readonly hitTestMs: number;
  readonly observeMs: number;
  readonly totalMs: number;
}

export interface WebMv3CircleToAskResult {
  readonly protocol: typeof CIRCLE_TO_ASK_PROTOCOL;
  /** 'needs_model' means the observe payload is ready for the Agent; 'no_hit' keeps the pixel fallback. */
  readonly status: 'needs_model' | 'no_hit';
  readonly question: string;
  readonly hitTest: CircleHitTestResult;
  readonly selected: CircleHit | null;
  readonly selectionPoint: { readonly x: number; readonly y: number } | null;
  readonly observeRequest: ObserveRequest | null;
  readonly observe: ObserveResult | null;
  readonly focusResolved: boolean;
  readonly questionStep: LocalDoAnnotationStep | null;
  readonly questionProtocol: LocalDoProtocol | null;
  readonly candidateCount: number;
  readonly timings: WebMv3CircleToAskTimings;
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * Run the circle-to-ask front half against a live runtime: ingest DOM candidates,
 * hit-test the stroke locally, send a selection cue and issue one real observe with
 * the question as intent. The returned localDo question step is ready for the
 * overlay; it is not itself a model call or a top-level primitive.
 */
export function runWebMv3CircleToAsk(
  runtime: CircleToAskRuntime,
  snapshot: WebPageSnapshot,
  strokeInput: unknown,
  options: WebMv3CircleToAskOptions,
): WebMv3CircleToAskResult {
  const started = performance.now();
  if (typeof options.question !== 'string' || options.question.trim().length === 0) {
    throw new Error('circle-to-ask requires a non-blank question');
  }
  if (!Number.isSafeInteger(options.hwnd) || options.hwnd <= 0) {
    throw new Error('circle-to-ask requires a positive safe-integer hwnd');
  }
  const sceneCandidates = webSnapshotToSceneCandidates(snapshot);
  runtime.ingestSceneCandidates(sceneCandidates, options.hwnd);

  const hitStarted = performance.now();
  const hitTest = hitTestWebMv3Circle(snapshot, strokeInput, {
    ...options.hitTestOptions,
    hwnd: options.hwnd,
    includePassword: options.includePassword,
  });
  const hitTestMs = performance.now() - hitStarted;
  const selected = hitTest.selected;

  let observation: ObserveResult | null = null;
  let observeRequest: ObserveRequest | null = null;
  let selectionPoint: { x: number; y: number } | null = null;
  let questionStep: LocalDoAnnotationStep | null = null;
  let questionProtocol: LocalDoProtocol | null = null;
  let focusResolved = false;
  let observeMs = 0;
  const nowTs = options.nowTs ?? Date.now();

  if (selected !== null) {
    const box = selected.contextSlice.box;
    selectionPoint = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    runtime.ingestAttentionSignal({ kind: 'selection', x: selectionPoint.x, y: selectionPoint.y, ts: nowTs });
    const observeRequestDraft: ObserveRequest = {
      viewMode: 'full',
      intent: options.question,
      candidates: sceneCandidates,
    };
    observeRequest = observeRequestDraft;
    const observeStarted = performance.now();
    observation = runtime.observe(observeRequestDraft, nowTs);
    observeMs = performance.now() - observeStarted;
    focusResolved = observation.focus?.resolvedCandidate?.id === selected.reference.id;
    const annotationOptions: WebMv3CircleAnnotationOptions = {
      text: options.question,
      ...(options.stepId !== undefined ? { stepId: options.stepId } : {}),
      ...(options.interactive !== undefined ? { interactive: options.interactive } : {}),
      ...(options.zIndex !== undefined ? { zIndex: options.zIndex } : {}),
      ...(options.style !== undefined ? { style: options.style } : {}),
    };
    questionStep = circleHitToLocalDoAnnotationStep(selected, annotationOptions);
    questionProtocol = webMv3CircleLocalDoProtocol(questionStep);
  }

  return {
    protocol: CIRCLE_TO_ASK_PROTOCOL,
    status: selected !== null ? 'needs_model' : 'no_hit',
    question: options.question,
    hitTest,
    selected,
    selectionPoint,
    observeRequest,
    observe: observation,
    focusResolved,
    questionStep,
    questionProtocol,
    candidateCount: sceneCandidates.length,
    timings: { hitTestMs: roundMs(hitTestMs), observeMs: roundMs(observeMs), totalMs: roundMs(performance.now() - started) },
  };
}
