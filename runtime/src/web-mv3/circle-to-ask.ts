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

export const CIRCLE_TO_ASK_PROTOCOL = 'newtype.circle-to-ask.v1' as const;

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
