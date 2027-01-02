/**
 * #374: paint-local structured `do` step protocol.
 *
 * This is an additive, optional paint payload extension: no new top-level MCP
 * primitive is introduced. A client can validate and replay these local steps
 * without an LLM round trip, including incrementally via paint's begin/delta/ready
 * stream. The protocol carries structured annotation, formula, curve, callout and
 * label steps; interaction is declarative (`interactive`, per-step rect/point).
 * Validation fails closed and all budgets are bounded so malformed or oversized
 * payloads never create local replay work.
 */

import { z } from 'zod';
import type { Point, Rect } from './types.js';

export const LOCAL_DO_PROTOCOL_VERSION = 'newtype.local-do.v1' as const;
export type LocalDoProtocolVersion = typeof LOCAL_DO_PROTOCOL_VERSION;
export const LOCAL_DO_MAX_STEPS = 128;
export const LOCAL_DO_MAX_CURVE_POINTS = 2048;
export const LOCAL_DO_MAX_TEXT_CHARS = 16384;
export const LOCAL_DO_MAX_STEP_ID_CHARS = 128;
export const LOCAL_DO_MAX_OBJECT_ID_CHARS = 256;

export type LocalDoPlayback = 'immediate' | 'manual';
export type LocalDoMode = 'replace' | 'append';
export type LocalDoStepType = 'annotation' | 'formula' | 'curve' | 'callout' | 'label';

export interface LocalDoStyle {
  readonly strokeColor?: string;
  readonly fillColor?: string;
  readonly strokeWidth?: number;
  readonly fontSize?: number;
  /** Computed text ink (OKLab/OKLCH contrast plan); falls back to host CSS when omitted. */
  readonly textColor?: string;
  /** Unitless line-height (adaptive typesetting plan); omitted keeps host CSS. */
  readonly lineHeight?: number;
  /** When true, rect is an exact box: renderers use height (not min-height) and clip overflow. */
  readonly boxFit?: boolean;
  readonly opacity?: number;
}

interface LocalDoStepBaseFields {
  readonly stepId: string;
  /** Optional structured object reference from a local circle hit-test. */
  readonly targetObjectId?: string;
  /** Optional screen-space rectangle for local placement. */
  readonly rect?: Rect;
  /** Optional screen-space anchor point for local placement. */
  readonly point?: Point;
  readonly zIndex?: number;
  readonly ttlMs?: number;
  /** Whether the local client may start interaction without a model turn. */
  readonly interactive?: boolean;
  readonly style?: LocalDoStyle;
}

export interface LocalDoAnnotationStep extends LocalDoStepBaseFields {
  readonly type: 'annotation';
  readonly text: string;
}

export interface LocalDoFormulaStep extends LocalDoStepBaseFields {
  readonly type: 'formula';
  /** KaTeX/LaTeX source rendered locally by the client. */
  readonly latex: string;
  readonly display?: boolean;
}

export interface LocalDoCurveStep extends LocalDoStepBaseFields {
  readonly type: 'curve';
  readonly points: readonly Point[];
  readonly closed?: boolean;
  readonly smooth?: boolean;
}

export interface LocalDoCalloutStep extends LocalDoStepBaseFields {
  readonly type: 'callout';
  readonly text: string;
  readonly from: Point;
  readonly to: Point;
  readonly arrow?: boolean;
}

export interface LocalDoLabelStep extends LocalDoStepBaseFields {
  readonly type: 'label';
  readonly text: string;
}

export type LocalDoStep =
  | LocalDoAnnotationStep
  | LocalDoFormulaStep
  | LocalDoCurveStep
  | LocalDoCalloutStep
  | LocalDoLabelStep;

export interface LocalDoProtocol {
  readonly protocol: LocalDoProtocolVersion;
  readonly steps: readonly LocalDoStep[];
  /** Default 'replace': this payload is a complete snapshot. 'append' merges by stepId. */
  readonly mode?: LocalDoMode;
  /** Default 'immediate': local replay starts as soon as validation passes. */
  readonly playback?: LocalDoPlayback;
}

/** State returned by the deterministic local step replay. */
export interface LocalDoReplayState {
  readonly protocol: LocalDoProtocolVersion;
  readonly playback: LocalDoPlayback;
  readonly steps: readonly LocalDoStep[];
}

export interface LocalDoValidationIssue {
  readonly path: string;
  readonly message: string;
}

export type LocalDoValidationResult =
  | { readonly ok: true; readonly value: LocalDoProtocol }
  | { readonly ok: false; readonly issues: readonly LocalDoValidationIssue[] };

const localDoPointSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
}).strict();

const localDoRectSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().positive(),
  height: z.number().finite().positive(),
}).strict().refine((rect) => Number.isFinite(rect.x + rect.width) && Number.isFinite(rect.y + rect.height), {
  message: 'rect edges must be finite',
});

const localDoStyleSchema = z.object({
  strokeColor: z.string().min(1).max(64).optional(),
  fillColor: z.string().min(1).max(64).optional(),
  strokeWidth: z.number().finite().positive().max(256).optional(),
  fontSize: z.number().finite().min(1).max(512).optional(),
  textColor: z.string().min(1).max(64).optional(),
  lineHeight: z.number().finite().min(1).max(4).optional(),
  boxFit: z.boolean().optional(),
  opacity: z.number().finite().min(0).max(1).optional(),
}).strict();

const nonBlankText = (maxChars: number) => z.string().min(1).max(maxChars)
  .refine((value) => value.trim().length > 0, { message: 'must not be blank' });
const localDoId = z.string().min(1).max(LOCAL_DO_MAX_STEP_ID_CHARS)
  .refine((value) => value.trim().length > 0, { message: 'stepId must not be blank' });

const localDoStepBaseShape = {
  stepId: localDoId,
  targetObjectId: z.string().min(1).max(LOCAL_DO_MAX_OBJECT_ID_CHARS).optional(),
  rect: localDoRectSchema.optional(),
  point: localDoPointSchema.optional(),
  zIndex: z.number().finite().optional(),
  ttlMs: z.number().finite().positive().optional(),
  interactive: z.boolean().optional(),
  style: localDoStyleSchema.optional(),
};

export const localDoAnnotationStepSchema = z.object({
  ...localDoStepBaseShape,
  type: z.literal('annotation'),
  text: nonBlankText(LOCAL_DO_MAX_TEXT_CHARS),
}).strict();

export const localDoFormulaStepSchema = z.object({
  ...localDoStepBaseShape,
  type: z.literal('formula'),
  latex: nonBlankText(LOCAL_DO_MAX_TEXT_CHARS),
  display: z.boolean().optional(),
}).strict();

export const localDoCurveStepSchema = z.object({
  ...localDoStepBaseShape,
  type: z.literal('curve'),
  points: z.array(localDoPointSchema).min(2).max(LOCAL_DO_MAX_CURVE_POINTS),
  closed: z.boolean().optional(),
  smooth: z.boolean().optional(),
}).strict();

export const localDoCalloutStepSchema = z.object({
  ...localDoStepBaseShape,
  type: z.literal('callout'),
  text: nonBlankText(LOCAL_DO_MAX_TEXT_CHARS),
  from: localDoPointSchema,
  to: localDoPointSchema,
  arrow: z.boolean().optional(),
}).strict();

export const localDoLabelStepSchema = z.object({
  ...localDoStepBaseShape,
  type: z.literal('label'),
  text: nonBlankText(LOCAL_DO_MAX_TEXT_CHARS),
}).strict();

export const localDoStepSchema = z.discriminatedUnion('type', [
  localDoAnnotationStepSchema,
  localDoFormulaStepSchema,
  localDoCurveStepSchema,
  localDoCalloutStepSchema,
  localDoLabelStepSchema,
]);

export const localDoProtocolSchema = z.object({
  protocol: z.literal(LOCAL_DO_PROTOCOL_VERSION),
  steps: z.array(localDoStepSchema).max(LOCAL_DO_MAX_STEPS),
  mode: z.enum(['replace', 'append']).optional(),
  playback: z.enum(['immediate', 'manual']).optional(),
}).strict().superRefine((value, ctx) => {
  const seen = new Set<string>();
  value.steps.forEach((step, index) => {
    if (seen.has(step.stepId)) {
      ctx.addIssue({
        code: 'custom',
        path: ['steps', index, 'stepId'],
        message: 'duplicate stepId: ' + step.stepId,
      });
    }
    seen.add(step.stepId);
  });
});

function issuePath(path: readonly PropertyKey[]): string {
  return path.length > 0 ? path.map(String).join('.') : '(root)';
}

/** Shape + semantic validator for one localDo protocol payload. Never throws. */
export function validateLocalDoProtocol(value: unknown): LocalDoValidationResult {
  const parsed = localDoProtocolSchema.safeParse(value);
  if (parsed.success) return { ok: true, value: parsed.data as LocalDoProtocol };
  return {
    ok: false,
    issues: parsed.error.issues.map((issue) => ({
      path: issuePath(issue.path),
      message: issue.message,
    })),
  };
}

/** One-line diagnostic helper for MCP paint boundary errors. */
export function formatLocalDoIssues(issues: readonly LocalDoValidationIssue[]): string {
  return issues.slice(0, 8).map((issue) => issue.path + ': ' + issue.message).join('; ');
}

/** Parse or throw a compact paint-boundary error (reuses the same validator). */
export function assertLocalDoProtocol(value: unknown): LocalDoProtocol {
  const result = validateLocalDoProtocol(value);
  if (!result.ok) throw new Error('invalid localDo: ' + formatLocalDoIssues(result.issues));
  return result.value;
}

/** Merge incoming append-mode steps by stepId; replacement keeps the original position. */
export function mergeLocalDoSteps(previous: readonly LocalDoStep[], incoming: readonly LocalDoStep[]): readonly LocalDoStep[] {
  const merged = [...previous];
  const indexById = new Map<string, number>();
  for (let i = 0; i < merged.length; i += 1) {
    const id = merged[i]!.stepId;
    if (!indexById.has(id)) indexById.set(id, i);
  }
  for (const step of incoming) {
    const existing = indexById.get(step.stepId);
    if (existing !== undefined) {
      merged[existing] = step;
    } else {
      indexById.set(step.stepId, merged.length);
      merged.push(step);
    }
  }
  return merged;
}

/** Merge one paint-local protocol with an earlier materialized localDo snapshot. */
export function mergeLocalDoProtocol(previous: LocalDoProtocol | undefined, incoming: LocalDoProtocol): LocalDoProtocol {
  if (previous === undefined || incoming.mode !== 'append') return incoming;
  const playback = incoming.playback ?? previous.playback;
  return {
    protocol: LOCAL_DO_PROTOCOL_VERSION,
    steps: mergeLocalDoSteps(previous.steps, incoming.steps),
    mode: 'replace',
    ...(playback !== undefined ? { playback } : {}),
  };
}

/** Apply one already-validated protocol to a replay state (replace or append). */
export function applyLocalDoProtocol(
  previous: LocalDoReplayState | undefined,
  incoming: LocalDoProtocol,
): LocalDoReplayState {
  const steps = incoming.mode === 'append'
    ? mergeLocalDoSteps(previous?.steps ?? [], incoming.steps)
    : incoming.steps;
  return {
    protocol: LOCAL_DO_PROTOCOL_VERSION,
    playback: incoming.playback ?? previous?.playback ?? 'immediate',
    steps: [...steps],
  };
}

export function emptyLocalDoReplayState(): LocalDoReplayState {
  return { protocol: LOCAL_DO_PROTOCOL_VERSION, playback: 'immediate', steps: [] };
}

/**
 * Replay an ordered paint-stream localDo sequence entirely locally.
 * Invalid input returns null (fail closed); an empty sequence returns the empty state.
 */
export function replayLocalDoProtocols(protocols: readonly unknown[]): LocalDoReplayState | null {
  let state: LocalDoReplayState | undefined;
  for (const protocol of protocols) {
    const checked = validateLocalDoProtocol(protocol);
    if (!checked.ok) return null;
    state = applyLocalDoProtocol(state, checked.value);
  }
  return state ?? emptyLocalDoReplayState();
}
