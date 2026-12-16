/**
 * Speculative local fast path (issue #37 §1).
 *
 * Gaze dwell prewarms UIA/OCR/background context with zero API calls. When a
 * voice word arrives, only that already-hot context is handed off; a local
 * deictic question is clipped to a 512x512 ROI, and full-frame work is reserved
 * for global orchestration instructions.
 */
import type { Rect, ScreenSize } from './types.js';
import { detectDeictic, ReferenceFusion, type GazeSample, type WordTiming } from './reference.js';

export interface LocalContextData {
  readonly uia: readonly string[];
  readonly ocr: readonly string[];
  readonly background: readonly [number, number, number];
}

export interface WarmedContext extends LocalContextData {
  readonly roi: Rect;
  readonly warmedAt: number;
}

export interface DwellRegion {
  readonly key: string;
  readonly roi: Rect;
  readonly startedAt: number;
  readonly durationMs: number;
}

export interface LocalBudget {
  readonly apiCalls: 0;
  readonly tokens: 0;
  readonly prewarms: number;
  readonly roiHandoffs: number;
  readonly fullFrameHandoffs: 0;
}

export interface SpeculativeOptions {
  readonly screen: ScreenSize;
  readonly roiSize?: number;
  readonly dwellMs?: number;
  readonly ttlMs?: number;
  readonly now?: () => number;
  /** Purely local warm callback: UIA + OCR + paper background sampling. */
  readonly warm?: (roi: Rect) => LocalContextData;
}

export function centeredRoi(screen: ScreenSize, x: number, y: number, requestedSize: number): Rect {
  const size = Math.max(1, Math.min(requestedSize, screen.width, screen.height));
  return {
    x: Math.max(0, Math.min(Math.round(x - size / 2), screen.width - size)),
    y: Math.max(0, Math.min(Math.round(y - size / 2), screen.height - size)),
    width: size,
    height: size,
  };
}

const roiKey = (x: number, y: number, size: number): string => `${Math.floor(x / size)}:${Math.floor(y / size)}`;

const contains = (r: Rect, x: number, y: number): boolean =>
  x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height;

/** Tracks gaze dwell and warms local context before any voice input arrives. */
export class SpeculativePrewarmer {
  private readonly screen: ScreenSize;
  private readonly roiSize: number;
  private readonly dwellMs: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly warm: (roi: Rect) => LocalContextData;
  private readonly contexts = new Map<string, WarmedContext>();
  private activeKey: string | null = null;
  private activeStartedAt = 0;
  private activeWarmed = false;
  private lastGaze: GazeSample | null = null;
  private prewarmCount = 0;
  private handoffCount = 0;

  constructor(options: SpeculativeOptions) {
    this.screen = options.screen;
    this.roiSize = options.roiSize ?? 512;
    this.dwellMs = options.dwellMs ?? 150;
    this.ttlMs = options.ttlMs ?? 5000;
    this.now = options.now ?? (() => Date.now());
    this.warm = options.warm ?? (() => ({ uia: [], ocr: [], background: [255, 255, 255] }));
  }

  /** Feeds one gaze sample; returns contexts warmed by this sample. */
  push(gaze: GazeSample): readonly DwellRegion[] {
    const now = this.now();
    if (!(gaze.confidence > 0)) {
      this.closeActive(now);
      return [];
    }
    const key = roiKey(gaze.x, gaze.y, this.roiSize);
    if (key !== this.activeKey || now - this.activeStartedAt > this.ttlMs) {
      this.closeActive(now);
      this.activeKey = key;
      this.activeStartedAt = now;
      this.activeWarmed = false;
    }
    this.lastGaze = gaze;
    const warmed: DwellRegion[] = [];
    if (!this.activeWarmed && now - this.activeStartedAt >= this.dwellMs) {
      const region = this.warmActive(now);
      if (region) warmed.push(region);
    }
    this.evict(now);
    return warmed;
  }

  /** Selects the prewarmed context for the gaze inside `[t_word - 200, t_word]`. */
  contextForWord(word: WordTiming, gazes: readonly GazeSample[]): WarmedContext | null {
    const fusion = new ReferenceFusion();
    for (const gaze of gazes) fusion.pushGaze(gaze);
    const gaze = fusion.gazeAtWord(word);
    if (!gaze) return null;
    let best: WarmedContext | null = null;
    for (const context of this.contexts.values()) {
      if (context.warmedAt > word.endMs || word.endMs - context.warmedAt > this.ttlMs) continue;
      if (!contains(context.roi, gaze.x, gaze.y)) continue;
      if (!best || context.warmedAt > best.warmedAt) best = context;
    }
    return best ? { ...best, roi: { ...best.roi }, uia: [...best.uia], ocr: [...best.ocr] } : null;
  }

  /** VAD end / explicit trigger: 0ms local handoff, still zero API calls here. */
  take(context: WarmedContext | null): WarmedContext | null {
    if (!context) return null;
    this.handoffCount += 1;
    return { ...context, roi: { ...context.roi }, uia: [...context.uia], ocr: [...context.ocr] };
  }

  budget(): LocalBudget {
    return {
      apiCalls: 0,
      tokens: 0,
      prewarms: this.prewarmCount,
      roiHandoffs: this.handoffCount,
      fullFrameHandoffs: 0,
    };
  }

  private closeActive(now: number): void {
    if (this.activeKey && !this.activeWarmed && now - this.activeStartedAt >= this.dwellMs) {
      this.warmActive(now);
    }
    this.activeKey = null;
    this.activeStartedAt = 0;
    this.activeWarmed = false;
    this.lastGaze = null;
  }

  private warmActive(now: number): DwellRegion | null {
    if (!this.activeKey || !this.lastGaze) return null;
    const roi = centeredRoi(this.screen, this.lastGaze.x, this.lastGaze.y, this.roiSize);
    const data = this.warm(roi);
    this.contexts.set(this.activeKey, { ...data, roi, warmedAt: now });
    this.prewarmCount += 1;
    this.activeWarmed = true;
    return { key: this.activeKey, roi, startedAt: this.activeStartedAt, durationMs: now - this.activeStartedAt };
  }

  private evict(now: number): void {
    for (const [key, context] of this.contexts) {
      if (now - context.warmedAt > this.ttlMs) this.contexts.delete(key);
    }
  }
}

export type RoiTier = 'uia_text' | 'local_dml' | 'full_scan';

export interface RoiPlan {
  readonly tier: RoiTier;
  readonly roi: Rect;
  readonly sendImage: boolean;
  readonly reason: string;
  readonly localBudgetMs: number;
}

export interface RoiPlanInput {
  readonly phrase: string;
  readonly word: WordTiming;
  readonly gaze: GazeSample | null;
  readonly context: WarmedContext | null;
  readonly screen: ScreenSize;
  readonly roiSize?: number;
}

const GLOBAL_PATTERN = /全部|所有|整页|整个屏幕|全局|排成|重新布局|重排|对齐/;

/** Short-circuits UIA text → local ROI model → global orchestration. */
export class RoiPlanner {
  plan(input: RoiPlanInput): RoiPlan {
    const roiSize = input.roiSize ?? 512;
    if (GLOBAL_PATTERN.test(input.phrase)) {
      return {
        tier: 'full_scan',
        roi: { x: 0, y: 0, width: input.screen.width, height: input.screen.height },
        sendImage: false,
        reason: 'global_orchestration_uses_state_graph',
        localBudgetMs: 50,
      };
    }
    if (!input.gaze) {
      return {
        tier: 'uia_text',
        roi: centeredRoi(input.screen, input.screen.width / 2, input.screen.height / 2, roiSize),
        sendImage: false,
        reason: 'no_gaze_falls_back_to_text',
        localBudgetMs: 5,
      };
    }
    const roi = centeredRoi(input.screen, input.gaze.x, input.gaze.y, roiSize);
    if (input.context && detectDeictic(input.phrase).deictic && contains(input.context.roi, input.gaze.x, input.gaze.y)) {
      return { tier: 'uia_text', roi: input.context.roi, sendImage: false, reason: 'prewarmed_uia_ocr', localBudgetMs: 5 };
    }
    if (detectDeictic(input.phrase).deictic) {
      return { tier: 'local_dml', roi, sendImage: true, reason: 'roi_only_no_full_frame', localBudgetMs: 30 };
    }
    return { tier: 'uia_text', roi, sendImage: false, reason: 'text_metadata_suffices', localBudgetMs: 5 };
  }
}
