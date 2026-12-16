import type { AttentionEvent, AttentionState, Rect, Ref, Region } from '@inframe/core-types';

export * from './utility.js';
export * from './gaze-pipeline.js';
export * from './external-gaze-adapter.js';
export * from './multimodal-resolver.js';
export * from './scene-chain.js';

/** Compact the history buffer once the dead prefix reaches this many entries. */
const HISTORY_COMPACT_MIN_DEAD = 64;

function eventTimestamp(event: AttentionEvent): number {
  return event.t === 'hover' ? event.leaveTs : event.ts;
}

export type AttentionBusConfig = {
  windowMs?: number;
  halfLifeMs?: number;
  minGazeConfidence?: number;
  maxHoverVelocityPxPerMs?: number;
  alphaDwell?: number;
  betaRegress?: number;
  gammaIntersection?: number;
  nodeFocusExpandMs?: number;
  awayFadeOutMs?: number;
};

export type ModulationSignal =
  | { kind: 'none' }
  | { kind: 'expand_node'; nodeId: string; dwellMs: number }
  | { kind: 'fade_out'; awayMs: number };

type RefStats = {
  dwellMs: number;
  regressCount: number;
  lastTs: number;
  hasGazeOverlap: boolean;
};

export class AttentionBus {
  private readonly windowMs: number;
  private readonly halfLifeMs: number;
  private readonly minGazeConfidence: number;
  private readonly maxHoverVelocityPxPerMs: number;
  private readonly alpha: number;
  private readonly beta: number;
  private readonly gamma: number;
  private readonly nodeFocusExpandMs: number;
  private readonly awayFadeOutMs: number;

  private history: AttentionEvent[] = [];
  /** Index of the first live entry in `history` (dead prefix is not rescanned). */
  private historyHead = 0;
  private refStats = new Map<Ref, RefStats>();
  private lastPointer: { x: number; y: number; ts: number } | null = null;
  private currentRegion: Region = { x: 0, y: 0, width: 0, height: 0 };
  private lastGaze: { x: number; y: number; dwellMs: number; conf: number; ts: number } | null = null;
  private lastInFrameTs: number | null = null;
  private focusedNode: { id: string; sinceTs: number } | null = null;

  constructor(config: AttentionBusConfig = {}) {
    this.windowMs = config.windowMs ?? 30_000;
    this.halfLifeMs = config.halfLifeMs ?? 8_000;
    this.minGazeConfidence = config.minGazeConfidence ?? 0.65;
    this.maxHoverVelocityPxPerMs = config.maxHoverVelocityPxPerMs ?? 1.8;
    this.alpha = config.alphaDwell ?? 1.0;
    this.beta = config.betaRegress ?? 0.45;
    this.gamma = config.gammaIntersection ?? 0.8;
    this.nodeFocusExpandMs = config.nodeFocusExpandMs ?? 1_200;
    this.awayFadeOutMs = config.awayFadeOutMs ?? 4_000;
  }

  ingest(event: AttentionEvent): void {
    const ts = eventTimestamp(event);

    if (event.t === 'pointer') {
      if (this.lastPointer && event.ts > this.lastPointer.ts) {
        const dt = event.ts - this.lastPointer.ts;
        const dist = Math.hypot(event.x - this.lastPointer.x, event.y - this.lastPointer.y);
        const velocity = dist / dt;
        this.lastPointer = { x: event.x, y: event.y, ts: event.ts };
        if (velocity > this.maxHoverVelocityPxPerMs) {
          return;
        }
      } else {
        this.lastPointer = { x: event.x, y: event.y, ts: event.ts };
      }
      this.currentRegion = { x: event.x, y: event.y, width: 1, height: 1 };
    } else if (event.t === 'hover') {
      const prev = this.refStats.get(event.target) ?? {
        dwellMs: 0,
        regressCount: 0,
        lastTs: ts,
        hasGazeOverlap: false,
      };
      const gazeRecent =
        this.lastGaze !== null &&
        ts - this.lastGaze.ts <= 1_000 &&
        this.lastGaze.conf >= this.minGazeConfidence;
      this.refStats.set(event.target, {
        dwellMs: prev.dwellMs + Math.max(0, event.dwellMs),
        regressCount: prev.regressCount,
        lastTs: ts,
        hasGazeOverlap: prev.hasGazeOverlap || gazeRecent,
      });
    } else if (event.t === 'regress') {
      const prev = this.refStats.get(event.target) ?? {
        dwellMs: 0,
        regressCount: 0,
        lastTs: ts,
        hasGazeOverlap: false,
      };
      this.refStats.set(event.target, {
        ...prev,
        regressCount: prev.regressCount + Math.max(1, event.count),
        lastTs: ts,
      });
    } else if (event.t === 'gaze') {
      if (event.conf < this.minGazeConfidence) {
        return;
      }
      this.lastGaze = {
        x: event.x,
        y: event.y,
        dwellMs: event.dwellMs,
        conf: event.conf,
        ts: event.ts,
      };
      this.currentRegion = { x: event.x - 24, y: event.y - 24, width: 48, height: 48 };
    }

    this.history.push(event);
    this.prune(ts);
  }

  computeContextWeights(nowTs: number): Record<Ref, number> {
    this.prune(nowTs);
    const weights: Record<Ref, number> = {};
    for (const [ref, stat] of this.refStats.entries()) {
      const ageMs = Math.max(0, nowTs - stat.lastTs);
      const decay = Math.pow(0.5, ageMs / this.halfLifeMs);
      const raw =
        this.alpha * Math.min(stat.dwellMs / 3_000, 1.5) +
        this.beta * stat.regressCount +
        (stat.hasGazeOverlap ? this.gamma : 0);
      const decayed = Number((raw * decay).toFixed(4));
      if (decayed > 0.01) {
        weights[ref] = decayed;
      }
    }
    return weights;
  }

  getState(nowTs: number): AttentionState {
    this.prune(nowTs);
    const dwell: Record<Ref, number> = {};
    let maxWeight = 0;
    const weights = this.computeContextWeights(nowTs);
    for (const [ref, stat] of this.refStats.entries()) {
      dwell[ref] = stat.dwellMs;
      maxWeight = Math.max(maxWeight, weights[ref] ?? 0);
    }

    const gaze =
      this.lastGaze && nowTs - this.lastGaze.ts <= this.windowMs
        ? [{ region: this.currentRegion, ms: this.lastGaze.dwellMs }]
        : [];

    const confidence = Math.min(1, Number((maxWeight / 2.0).toFixed(3)));
    return {
      now: this.currentRegion,
      dwell,
      gaze,
      heat: [],
      history: this.history.slice(this.historyHead),
      confidence,
    };
  }

  evaluateModulation(
    unionBounds: Rect,
    focusedNodeId: string | null,
    nowTs: number,
    pinned = false,
  ): ModulationSignal {
    if (focusedNodeId) {
      if (!this.focusedNode || this.focusedNode.id !== focusedNodeId) {
        this.focusedNode = { id: focusedNodeId, sinceTs: nowTs };
      } else {
        const dwellMs = nowTs - this.focusedNode.sinceTs;
        if (dwellMs >= this.nodeFocusExpandMs) {
          return { kind: 'expand_node', nodeId: focusedNodeId, dwellMs };
        }
      }
    } else {
      this.focusedNode = null;
    }

    const pt = this.lastPointer;
    const inside =
      pt !== null &&
      pt.x >= unionBounds.x &&
      pt.x <= unionBounds.x + unionBounds.width &&
      pt.y >= unionBounds.y &&
      pt.y <= unionBounds.y + unionBounds.height;

    if (inside || pinned) {
      this.lastInFrameTs = nowTs;
      return { kind: 'none' };
    }

    if (this.lastInFrameTs === null) {
      this.lastInFrameTs = nowTs;
      return { kind: 'none' };
    }

    const awayMs = nowTs - this.lastInFrameTs;
    if (awayMs >= this.awayFadeOutMs) {
      return { kind: 'fade_out', awayMs };
    }
    return { kind: 'none' };
  }

  reset(): void {
    this.history = [];
    this.historyHead = 0;
    this.refStats.clear();
    this.lastPointer = null;
    this.lastGaze = null;
    this.lastInFrameTs = null;
    this.focusedNode = null;
  }

  /**
   * Head-pointer trim (no per-frame `Array.filter()`): events arrive in
   * non-decreasing timestamp order, so expired entries only ever form a dead prefix.
   * Advancing the head costs O(newly expired) — amortised O(1) per event — so a
   * 120–250Hz gaze stream never re-scans or reallocates the whole window per frame.
   * The dead prefix is compacted once it is >= 64 entries or at least half the buffer,
   * keeping retained memory within ~2x the live window.
   */
  private prune(nowTs: number): void {
    const cutoff = nowTs - this.windowMs;
    const history = this.history;
    let head = this.historyHead;
    while (head < history.length && eventTimestamp(history[head]) < cutoff) {
      head += 1;
    }
    this.historyHead = head;
    if (head > 0 && (head >= HISTORY_COMPACT_MIN_DEAD || head * 2 >= history.length)) {
      this.history = history.slice(head);
      this.historyHead = 0;
    }
    for (const [ref, stat] of this.refStats.entries()) {
      if (stat.lastTs < cutoff) {
        this.refStats.delete(ref);
      }
    }
  }
}
