import type {
  AnchorHandle,
  AnchorTrackerPort,
  AnchorUpdate,
  Rect,
  TimestampMs,
} from '@inframe/core-types';

type TrackedAnchor = {
  handle: AnchorHandle;
  rect: Rect;
  lowConfFrames: number;
  lost: boolean;
};

export type AnchorTrackerConfig = {
  minConfidence?: number;
  lostFrameThreshold?: number;
};

/**
 * 3-Tier Hybrid Anchor Tracker:
 * Tier 1: DOM / UIA structural updates
 * Tier 2: RawInput scroll-delta dead reckoning
 * Tier 3: WGC GPU 64x64 NCC visual alignment with confidence hysteresis
 */
export class HybridAnchorTracker implements AnchorTrackerPort {
  private readonly minConfidence: number;
  private readonly lostFrameThreshold: number;
  private anchors = new Map<string, TrackedAnchor>();

  constructor(config: AnchorTrackerConfig = {}) {
    this.minConfidence = config.minConfidence ?? 0.72;
    this.lostFrameThreshold = config.lostFrameThreshold ?? 3;
  }

  track(anchorId: string, handle: AnchorHandle, initialRect: Rect): void {
    this.anchors.set(anchorId, {
      handle,
      rect: { ...initialRect },
      lowConfFrames: 0,
      lost: false,
    });
  }

  applyScrollDelta(anchorId: string, deltaX: number, deltaY: number, ts: TimestampMs): AnchorUpdate | null {
    const entry = this.anchors.get(anchorId);
    if (!entry || entry.lost) return null;

    entry.rect = {
      ...entry.rect,
      x: entry.rect.x + deltaX,
      y: entry.rect.y + deltaY,
    };

    return {
      type: 'moved',
      anchorId,
      rect: { ...entry.rect },
      confidence: 0.9,
      source: 'dead_reckoning',
      ts,
    };
  }

  applyVisualMatch(anchorId: string, rect: Rect, confidence: number, ts: TimestampMs): AnchorUpdate | null {
    const entry = this.anchors.get(anchorId);
    if (!entry || entry.lost) return null;

    if (confidence < this.minConfidence) {
      entry.lowConfFrames += 1;
      if (entry.lowConfFrames >= this.lostFrameThreshold) {
        entry.lost = true;
        return {
          type: 'lost',
          anchorId,
          reason: 'low_confidence',
          ts,
        };
      }
      return null;
    }

    entry.lowConfFrames = 0;
    entry.rect = { ...rect };
    return {
      type: 'moved',
      anchorId,
      rect: { ...entry.rect },
      confidence,
      source: 'gpu_ncc',
      ts,
    };
  }

  release(anchorId: string): void {
    this.anchors.delete(anchorId);
  }

  releaseAll(): void {
    this.anchors.clear();
  }
}
