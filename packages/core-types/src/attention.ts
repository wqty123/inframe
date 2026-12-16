import type { Rect, Ref, Region, TimestampMs } from './primitives.js';

export type AttentionEvent =
  | { t: 'pointer'; x: number; y: number; ts: TimestampMs }
  | { t: 'hover'; target: Ref; enterTs: TimestampMs; leaveTs: TimestampMs; dwellMs: number }
  | { t: 'gaze'; x: number; y: number; dwellMs: number; conf: number; ts: TimestampMs }
  | { t: 'scroll'; target: Ref; delta: number; ts: TimestampMs }
  | { t: 'regress'; target: Ref; count: number; ts: TimestampMs }
  | { t: 'focus'; windowId: string; elementRef: Ref; ts: TimestampMs };

export type HeatmapCell = {
  x: number;
  y: number;
  intensity: number;
};

export type AttentionState = {
  now: Region;
  dwell: Record<Ref, number>;
  gaze: Array<{ region: Region; ms: number }>;
  heat: HeatmapCell[];
  history: AttentionEvent[];
  confidence: number;
};

export type AttentionDecision = {
  target?: { ref: Ref; prob: number };
  intent?: { kind: 'ask' | 'explain' | 'rewrite' | 'act' | 'ignore'; prob: number };
  timing?: { interrupt: boolean; prob: number };
  contextWeight?: Record<Ref, number>;
};

export type ModulationSignal =
  | { kind: 'none' }
  | { kind: 'expand_node'; nodeId: string; dwellMs: number }
  | { kind: 'fade_out'; awayMs: number };

export interface AttentionProvider {
  ingest(event: AttentionEvent): void;
  computeContextWeights(nowTs: TimestampMs): Record<Ref, number>;
  getState(nowTs: TimestampMs): AttentionState;
  evaluateModulation(
    unionBounds: Rect,
    focusedNodeId: string | null,
    nowTs: TimestampMs,
    pinned?: boolean,
  ): ModulationSignal;
  reset(): void;
}
