/**
 * Async bridge between gaze-dwell detection and the daemon's zero-API
 * `sense/prewarm` endpoint (issue #37 §1).
 *
 * `SpeculativePrewarmer` in `fastpath.ts` is synchronous and useful for tests
 * and embedded callbacks. On Windows the actual warm is an NDJSON IPC call
 * (`NativeLayer1Client.sensePrewarm`), so this bridge keeps the same dwell /
 * expiry / zero-API semantics but:
 * - runs at most one daemon warm at a time (latest dwell region wins),
 * - coalesces repeated dwell triggers for the same region,
 * - fails closed (no context, error counter) without blocking gaze handling,
 * - supports `flush()` for deterministic tests and `dispose()` for shutdown.
 */
import { centeredRoi, type LocalBudget, type WarmedContext } from './fastpath.js';
import { ReferenceFusion, type GazeSample, type WordTiming } from './reference.js';
import type { NativeRoiPreheat } from './native-ipc.js';
import type { Rect, ScreenSize } from './types.js';

export type PrewarmFn = (roi: Rect) => Promise<NativeRoiPreheat>;

export interface AsyncPrewarmOptions {
  readonly screen: ScreenSize;
  /** Usually `(roi) => client.sensePrewarm({ roi })`. */
  readonly prewarm: PrewarmFn;
  readonly roiSize?: number;
  readonly dwellMs?: number;
  readonly ttlMs?: number;
  /** Backoff before retrying a failed region. */
  readonly retryBackoffMs?: number;
  readonly now?: () => number;
  readonly onError?: (error: unknown) => void;
}

export interface AsyncWarmRegion {
  readonly key: string;
  readonly roi: Rect;
  readonly startedAt: number;
  readonly durationMs: number;
}

export interface AsyncPrewarmBudget extends LocalBudget {
  readonly errors: number;
  readonly coalesced: number;
  readonly inFlight: number;
}

const roiKey = (x: number, y: number, size: number): string => `${Math.floor(x / size)}:${Math.floor(y / size)}`;

const contains = (r: Rect, x: number, y: number): boolean =>
  x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height;

const sameRect = (a: Rect, b: Rect): boolean =>
  a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

interface PendingWarm {
  readonly key: string;
  readonly roi: Rect;
  readonly startedAt: number;
}

export class AsyncSpeculativePrewarmer {
  private readonly screen: ScreenSize;
  private readonly prewarm: PrewarmFn;
  private readonly roiSize: number;
  private readonly dwellMs: number;
  private readonly ttlMs: number;
  private readonly retryBackoffMs: number;
  private readonly now: () => number;
  private readonly onError?: (error: unknown) => void;
  private readonly contexts = new Map<string, WarmedContext>();
  private activeKey: string | null = null;
  private activeStartedAt = 0;
  private activeWarmed = false;
  private lastGaze: GazeSample | null = null;
  private pending: PendingWarm | null = null;
  private activeRun: Promise<void> | null = null;
  private inflightKey: string | null = null;
  private lastFailureAt = -Infinity;
  private prewarmCount = 0;
  private handoffCount = 0;
  private errorCount = 0;
  private coalescedCount = 0;
  private generation = 0;
  private disposed = false;

  constructor(options: AsyncPrewarmOptions) {
    this.screen = options.screen;
    this.prewarm = options.prewarm;
    this.roiSize = options.roiSize ?? 512;
    this.dwellMs = options.dwellMs ?? 150;
    this.ttlMs = options.ttlMs ?? 5000;
    this.retryBackoffMs = options.retryBackoffMs ?? 250;
    this.now = options.now ?? (() => Date.now());
    this.onError = options.onError;
  }

  /** Feeds one gaze sample; dwell >= `dwellMs` schedules a background daemon warm. */
  pushGaze(gaze: GazeSample): void {
    if (this.disposed) return;
    const now = this.now();
    if (!(gaze.confidence > 0)) {
      this.closeActive(now);
      this.evict(now);
      return;
    }
    const key = roiKey(gaze.x, gaze.y, this.roiSize);
    if (key !== this.activeKey || now - this.activeStartedAt > this.ttlMs) {
      this.closeActive(now);
      this.activeKey = key;
      this.activeStartedAt = now;
      this.activeWarmed = false;
    }
    this.lastGaze = gaze;
    if (!this.activeWarmed && now - this.activeStartedAt >= this.dwellMs) {
      const roi = centeredRoi(this.screen, gaze.x, gaze.y, this.roiSize);
      this.scheduleWarm(key, roi, this.activeStartedAt, now);
    }
    this.evict(now);
  }

  /** Selects a warmed context for the gaze inside `[t_word - 200, t_word]`. */
  contextForWord(word: WordTiming, gazes: readonly GazeSample[]): WarmedContext | null {
    const fusion = new ReferenceFusion();
    for (const gaze of gazes) fusion.pushGaze(gaze);
    const gaze = fusion.gazeAtWord(word);
    if (!gaze) return null;
    let best: WarmedContext | null = null;
    for (const context of this.contexts.values()) {
      const age = word.endMs - context.warmedAt;
      if (age < 0 || age > this.ttlMs) continue;
      if (!contains(context.roi, gaze.x, gaze.y)) continue;
      if (!best || context.warmedAt > best.warmedAt) best = context;
    }
    return best ? this.cloneContext(best) : null;
  }

  /** VAD end / explicit trigger: local handoff, still zero API calls here. */
  take(context: WarmedContext | null): WarmedContext | null {
    if (!context) return null;
    this.handoffCount += 1;
    return this.cloneContext(context);
  }

  budget(): AsyncPrewarmBudget {
    return {
      apiCalls: 0,
      tokens: 0,
      prewarms: this.prewarmCount,
      roiHandoffs: this.handoffCount,
      fullFrameHandoffs: 0,
      errors: this.errorCount,
      coalesced: this.coalescedCount,
      inFlight: this.inflightKey === null ? 0 : 1,
    };
  }

  /** Resolves once no warm is active or pending. */
  async flush(): Promise<void> {
    for (;;) {
      const run = this.activeRun;
      if (!run) {
        if (this.pending && !this.disposed) {
          this.pump();
          continue;
        }
        return;
      }
      await run;
      if (this.activeRun === run) {
        // Defensive: the run completed without clearing itself.
        this.activeRun = null;
        if (this.disposed || !this.pending) return;
        this.pump();
      }
    }
  }

  /** Cancels pending work and ignores late daemon responses. */
  dispose(): void {
    this.disposed = true;
    this.generation += 1;
    this.pending = null;
    this.inflightKey = null;
    this.activeRun = null;
    this.contexts.clear();
    this.activeKey = null;
    this.activeWarmed = false;
    this.lastGaze = null;
  }

  private cloneContext(context: WarmedContext): WarmedContext {
    return {
      ...context,
      roi: { ...context.roi },
      uia: [...context.uia],
      ocr: [...context.ocr],
      background: [...context.background] as [number, number, number],
    };
  }

  private closeActive(now: number): void {
    if (this.activeKey && !this.activeWarmed && this.lastGaze && now - this.activeStartedAt >= this.dwellMs) {
      const roi = centeredRoi(this.screen, this.lastGaze.x, this.lastGaze.y, this.roiSize);
      this.scheduleWarm(this.activeKey, roi, this.activeStartedAt, now);
    }
    this.activeKey = null;
    this.activeStartedAt = 0;
    this.activeWarmed = false;
    this.lastGaze = null;
  }

  private scheduleWarm(key: string, roi: Rect, startedAt: number, now: number): void {
    const cached = this.contexts.get(key);
    if (cached && now - cached.warmedAt <= this.ttlMs && sameRect(cached.roi, roi)) {
      this.activeWarmed = true;
      return;
    }
    if (now - this.lastFailureAt < this.retryBackoffMs) return;
    if (this.inflightKey === key || this.pending?.key === key) {
      this.coalescedCount += 1;
      this.activeWarmed = true;
      return;
    }
    this.activeWarmed = true;
    // Latest-wins: a newer dwell region replaces an older queued one.
    if (this.pending && this.pending.key !== key) this.coalescedCount += 1;
    this.pending = { key, roi, startedAt };
    this.pump();
  }

  private pump(): void {
    if (this.disposed || this.activeRun) return;
    const job = this.pending;
    if (!job) return;
    this.pending = null;
    const gen = this.generation;
    this.inflightKey = job.key;

    const run = (async () => {
      try {
        const result = await this.prewarm(job.roi);
        if (this.disposed || gen !== this.generation) return;
        const context: WarmedContext = {
          roi: result.roi ? { x: result.roi.x, y: result.roi.y, width: result.roi.width, height: result.roi.height } : { ...job.roi },
          uia: [...result.uia],
          ocr: [...result.ocr],
          background: [result.background[0], result.background[1], result.background[2]],
          warmedAt: this.now(),
        };
        this.contexts.set(job.key, context);
        this.prewarmCount += 1;
      } catch (error) {
        if (this.disposed || gen !== this.generation) return;
        this.errorCount += 1;
        this.lastFailureAt = this.now();
        if (this.activeKey === job.key) this.activeWarmed = false;
        this.onError?.(error);
      } finally {
        if (gen === this.generation) {
          this.inflightKey = null;
          this.activeRun = null;
          if (!this.disposed && this.pending) this.pump();
        }
      }
    })();

    this.activeRun = run;
  }

  private evict(now: number): void {
    for (const [key, context] of this.contexts) {
      if (now - context.warmedAt > this.ttlMs) this.contexts.delete(key);
    }
  }
}
