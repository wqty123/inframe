import type { Rect, TimestampMs } from './primitives.js';

export type AnchorHandle =
  | { kind: 'dom-node'; surfaceId: string; selector: string; generation: number }
  | { kind: 'a11y-element'; hwnd: number; runtimeId: number[] }
  | { kind: 'visual-patch'; hwnd: number; lastRect: Rect; patchGpuHandle: number; confidence: number };

export type AnchorLostReason = 'scrolled_out' | 'occluded' | 'window_closed' | 'low_confidence';

export type AnchorUpdate =
  | { type: 'moved'; anchorId: string; rect: Rect; confidence: number; source: 'dom' | 'a11y' | 'dead_reckoning' | 'gpu_ncc'; ts: TimestampMs }
  | { type: 'lost'; anchorId: string; reason: AnchorLostReason; ts: TimestampMs };

export interface AnchorTrackerPort {
  track(anchorId: string, handle: AnchorHandle, initialRect: Rect): void;
  applyScrollDelta(anchorId: string, deltaX: number, deltaY: number, ts: TimestampMs): AnchorUpdate | null;
  applyVisualMatch(anchorId: string, rect: Rect, confidence: number, ts: TimestampMs): AnchorUpdate | null;
  release(anchorId: string): void;
  releaseAll(): void;
}
