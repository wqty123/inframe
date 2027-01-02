/**
 * #374: wire the web-mv3 DOM structure boxes into the local circle hit-test and
 * the paint-local `localDo` protocol. Pure data adaptation: no LLM, network,
 * DOM or host call is involved. Top-level MCP primitives stay untouched.
 */
import {
  hitTestCircle,
  normalizeCircleStroke,
  type CircleHit,
  type CircleHitCandidate,
  type CircleHitTestOptions,
  type CircleHitTestResult,
} from '../circle-hit-test.js';
import type { LocalDoAnnotationStep, LocalDoCurveStep, LocalDoProtocol, LocalDoStep, LocalDoStyle } from '../local-do-steps.js';
import { webSnapshotToSceneCandidates } from './structure.js';
import type { WebPageSnapshot } from './protocol.js';

export const WEB_MV3_CIRCLE_HIT_SOURCE = 'web-mv3' as const;

export interface WebMv3CircleHitOptions extends CircleHitTestOptions {
  /** Optional host window id copied into hit references (projection layout.hwnd). */
  readonly hwnd?: number;
  /** Include password blocks as box-only candidates (text stays empty). Default false. */
  readonly includePassword?: boolean;
}

/**
 * Convert a real web-mv3 snapshot's clipped SceneCandidates into CircleHitCandidates.
 * IDs are the same `dom:<documentKey>:<ref>` ids used by LivingNode/SceneCandidate,
 * so a hit resolves to the exact DOM block without another lookup or model turn.
 */
export function webMv3CircleHitCandidates(
  snapshot: WebPageSnapshot,
  options: Pick<WebMv3CircleHitOptions, 'hwnd' | 'includePassword'> = {},
): CircleHitCandidate[] {
  const hwnd = Number.isSafeInteger(options.hwnd) && (options.hwnd as number) > 0
    ? options.hwnd as number
    : undefined;
  const candidates: CircleHitCandidate[] = [];
  for (const candidate of webSnapshotToSceneCandidates(snapshot)) {
    if (options.includePassword !== true && candidate.surfaceKind === 'password_field') continue;
    candidates.push({
      id: candidate.id,
      source: WEB_MV3_CIRCLE_HIT_SOURCE,
      kind: candidate.kind,
      label: candidate.label,
      ...(candidate.text !== undefined ? { text: candidate.text } : {}),
      box: candidate.box,
      ...(hwnd !== undefined ? { hwnd } : {}),
    });
  }
  return candidates;
}

/** Run the zero-LLM local circle hit-test over the snapshot's real DOM text boxes. */
export function hitTestWebMv3Circle(
  snapshot: WebPageSnapshot,
  strokeInput: unknown,
  options: WebMv3CircleHitOptions = {},
): CircleHitTestResult {
  const { hwnd, includePassword, viewport, ...hitOptions } = options;
  const candidates = webMv3CircleHitCandidates(snapshot, { hwnd, includePassword });
  return hitTestCircle(strokeInput, candidates, {
    ...hitOptions,
    viewport: viewport ?? { x: 0, y: 0, width: snapshot.viewport.width, height: snapshot.viewport.height },
  });
}

export interface WebMv3CircleAnnotationOptions {
  readonly text: string;
  readonly stepId?: string;
  readonly interactive?: boolean;
  readonly zIndex?: number;
  readonly style?: LocalDoStyle;
}

function fallbackStepId(referenceId: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < referenceId.length; i += 1) {
    hash ^= referenceId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return 'web-circle-' + (hash >>> 0).toString(36);
}

/**
 * Build the localDo annotation step for a selected circle hit. The step keeps
 * the hit's structured reference in targetObjectId and its screen rect/point
 * for local placement; the text is still untrusted page-derived output until
 * the localDo validator/overlay escape it.
 */
export function circleHitToLocalDoAnnotationStep(
  hit: CircleHit,
  options: WebMv3CircleAnnotationOptions,
): LocalDoAnnotationStep {
  if (typeof options.text !== 'string' || options.text.trim().length === 0) {
    throw new Error('web-mv3 circle annotation text must not be blank');
  }
  const box = hit.contextSlice.box;
  const stepId = options.stepId ?? fallbackStepId(hit.reference.id);
  if (typeof stepId !== 'string' || stepId.trim().length === 0 || stepId.length > 128) {
    throw new Error('web-mv3 circle annotation stepId must be a non-blank string of at most 128 chars');
  }
  return {
    stepId,
    type: 'annotation',
    text: options.text,
    targetObjectId: hit.reference.id,
    rect: { ...box },
    point: { x: box.x + box.width / 2, y: box.y + box.height / 2 },
    ...(options.interactive !== undefined ? { interactive: options.interactive } : {}),
    zIndex: options.zIndex ?? 10,
    style: options.style ?? { strokeColor: '#2563eb', fillColor: '#eff6ff', strokeWidth: 2 },
  };
}

/** Wrap one annotation step in the versioned paint-local protocol. */
export function webMv3CircleLocalDoProtocol(step: LocalDoStep): LocalDoProtocol {
  return {
    protocol: 'newtype.local-do.v1',
    mode: 'replace',
    playback: 'immediate',
    steps: [step],
  };
}

export interface WebMv3CircleCurveOptions {
  readonly stepId?: string;
  readonly targetObjectId?: string;
  readonly interactive?: boolean;
  readonly zIndex?: number;
  readonly style?: LocalDoStyle;
  /** Default true: close the sampled centerline before perfect-freehand outlining. */
  readonly closed?: boolean;
  /** Default true: serialize the outline with quadratic curve segments. */
  readonly smooth?: boolean;
}

function curveStepFallbackId(points: readonly { readonly x: number; readonly y: number }[]): string {
  let hash = 0x811c9dc5;
  for (const point of points) {
    const token = Math.round(point.x * 10) + ',' + Math.round(point.y * 10) + ';';
    for (let i = 0; i < token.length; i += 1) {
      hash ^= token.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
  }
  return 'web-circle-ink-' + (hash >>> 0).toString(36);
}

/**
 * Turn the captured freehand circle stroke into a paint-local localDo curve.
 * The overlay expands this centerline through perfect-freehand into a closed,
 * filled SVG <path>; the raw pointer points never reach the DOM as a polyline.
 */
export function circleStrokeToLocalDoCurveStep(
  strokeInput: unknown,
  options: WebMv3CircleCurveOptions = {},
): LocalDoCurveStep {
  const normalized = normalizeCircleStroke(strokeInput);
  if (!normalized) throw new Error('web-mv3 circle curve needs a finite, non-degenerate stroke');
  const stepId = options.stepId ?? curveStepFallbackId(normalized.points);
  if (typeof stepId !== 'string' || stepId.trim().length === 0 || stepId.length > 128) {
    throw new Error('web-mv3 circle curve stepId must be a non-blank string of at most 128 chars');
  }
  if (options.targetObjectId !== undefined
    && (typeof options.targetObjectId !== 'string' || options.targetObjectId.trim().length === 0)) {
    throw new Error('web-mv3 circle curve targetObjectId must be a non-blank string');
  }
  return {
    stepId,
    type: 'curve',
    points: normalized.points.map((point) => ({ x: point.x, y: point.y })),
    closed: options.closed !== false,
    ...(options.smooth !== undefined ? { smooth: options.smooth } : {}),
    ...(options.targetObjectId !== undefined ? { targetObjectId: options.targetObjectId } : {}),
    ...(options.interactive !== undefined ? { interactive: options.interactive } : {}),
    zIndex: options.zIndex ?? 20,
    style: options.style ?? { strokeColor: '#2563eb' },
  };
}
