/**
 * Multi-turn constant-context acceptance harness (issue #40 §3 / P4-4).
 *
 * Each model turn sends only:
 * - a bounded scene summary (top `summaryLimit` objects nearest the focus ROI,
 *   labels truncated to `maxLabelChars`),
 * - the focus ROI rect + shared-memory frame descriptor (no Base64 pixels),
 * - the optimistic-lock `stateVersion` and the turn intent.
 *
 * It deliberately does NOT replay `SpatialWorkspace.changes()` or prior frames.
 * `measureMultiTurnContext` reports per-turn serialized payload sizes so tests /
 * benchmarks can prove the visual input stays constant while history grows.
 */
import type { SpatialWorkspace } from './layerfs.js';
import type { SpatialObject } from './spatial.js';
import type { Rect } from './types.js';

export const DEFAULT_SUMMARY_LIMIT = 12;
export const DEFAULT_MAX_LABEL_CHARS = 48;

export interface ContextSummaryObject {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly box: Rect;
}

export interface ContextFrameDescriptor {
  readonly frameId: string;
  readonly handle: number;
  readonly offset: number;
  readonly size: number;
  readonly width: number;
  readonly height: number;
  readonly stride: number;
  readonly encoding: 'bgra8';
}

export interface TurnContextScene {
  readonly summary: readonly ContextSummaryObject[];
  readonly focusRoi: Rect;
  readonly frame: ContextFrameDescriptor;
}

export interface TurnContextPayload {
  readonly turn: number;
  readonly intent: string;
  readonly stateVersion: number;
  readonly scene: TurnContextScene;
}

export interface TurnContextInput {
  readonly turn: number;
  readonly intent: string;
  readonly stateVersion: number;
  readonly objects: readonly SpatialObject[];
  readonly focusRoi: Rect;
  readonly frame: ContextFrameDescriptor;
  readonly summaryLimit?: number;
  readonly maxLabelChars?: number;
}

export interface TurnContextMeasurement {
  readonly turn: number;
  readonly totalBytes: number;
  readonly visualBytes: number;
  readonly estimatedTokens: number;
  readonly summaryObjects: number;
}

export interface MultiTurnContextMeasurement {
  readonly turns: readonly TurnContextMeasurement[];
  readonly maxVisualBytes: number;
  readonly minVisualBytes: number;
  readonly visualGrowthBytes: number;
  readonly maxTotalBytes: number;
  readonly maxEstimatedTokens: number;
  /** True when the visual payload did not grow across turns. */
  readonly constantVisualInput: boolean;
}

function intRect(rect: Rect): Rect {
  return {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

function truncateLabel(label: string, maxChars: number): string {
  if (label.length <= maxChars) return label;
  return `${label.slice(0, Math.max(0, maxChars - 1))}…`;
}

/** Deterministic bounded scene summary ordered by distance to the focus ROI centre. */
export function buildContextSummary(
  objects: readonly SpatialObject[],
  focusRoi: Rect,
  limit: number = DEFAULT_SUMMARY_LIMIT,
  maxLabelChars: number = DEFAULT_MAX_LABEL_CHARS,
): readonly ContextSummaryObject[] {
  if (!Number.isFinite(limit) || limit < 1) throw new Error('CONTEXT_SUMMARY_LIMIT_INVALID');
  if (!Number.isFinite(maxLabelChars) || maxLabelChars < 1) throw new Error('CONTEXT_LABEL_LIMIT_INVALID');
  const roi = intRect(focusRoi);
  const cx = roi.x + roi.width / 2;
  const cy = roi.y + roi.height / 2;
  const distance = (object: SpatialObject): number =>
    Math.hypot(object.box.x + object.box.width / 2 - cx, object.box.y + object.box.height / 2 - cy);
  return [...objects]
    .sort((a, b) => {
      const d = distance(a) - distance(b);
      if (d !== 0) return d;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    })
    .slice(0, Math.floor(limit))
    .map((object) => ({
      id: object.id,
      kind: object.kind,
      label: truncateLabel(object.label, Math.floor(maxLabelChars)),
      box: intRect(object.box),
    }));
}

export function buildTurnContextPayload(input: TurnContextInput): TurnContextPayload {
  const summary = buildContextSummary(
    input.objects,
    input.focusRoi,
    input.summaryLimit ?? DEFAULT_SUMMARY_LIMIT,
    input.maxLabelChars ?? DEFAULT_MAX_LABEL_CHARS,
  );
  return {
    turn: input.turn,
    intent: input.intent,
    stateVersion: input.stateVersion,
    scene: {
      summary,
      focusRoi: intRect(input.focusRoi),
      frame: { ...input.frame },
    },
  };
}

export function measureMultiTurnContext(
  contexts: readonly TurnContextPayload[],
): MultiTurnContextMeasurement {
  if (contexts.length === 0) throw new Error('MULTI_TURN_CONTEXT_REQUIRES_TURNS');
  const turns: TurnContextMeasurement[] = contexts.map((payload) => {
    const totalBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    const visualBytes = Buffer.byteLength(JSON.stringify(payload.scene), 'utf8');
    return {
      turn: payload.turn,
      totalBytes,
      visualBytes,
      estimatedTokens: Math.ceil(totalBytes / 4),
      summaryObjects: payload.scene.summary.length,
    };
  });
  const visuals = turns.map((t) => t.visualBytes);
  const maxVisualBytes = Math.max(...visuals);
  const minVisualBytes = Math.min(...visuals);
  const visualGrowthBytes = maxVisualBytes - minVisualBytes;
  return {
    turns,
    maxVisualBytes,
    minVisualBytes,
    visualGrowthBytes,
    maxTotalBytes: Math.max(...turns.map((t) => t.totalBytes)),
    maxEstimatedTokens: Math.max(...turns.map((t) => t.estimatedTokens)),
    constantVisualInput: visualGrowthBytes === 0,
  };
}

/**
 * Bytes that a naive full-history replay would send for the current workspace
 * state; grows monotonically as turns mutate/commit and exists only as the
 * baseline contrast for `measureMultiTurnContext`.
 */
export function measureHistoryReplayBytes(workspace: SpatialWorkspace): number {
  return Buffer.byteLength(
    JSON.stringify({ changes: workspace.changes(), objects: workspace.snapshot() }),
    'utf8',
  );
}
