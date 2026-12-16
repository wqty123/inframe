/**
 * Runtime-side gaze pipeline (issue #37 §1 / P4-2).
 *
 * Wires the normalized external gaze stream (OpenSeeFace / EyeGestures / hardware
 * bridge) into both `AttentionEngine` (fixations, deictic binding) and the
 * `AsyncSpeculativePrewarmer` (150ms dwell -> daemon `sense/prewarm`). The
 * pipeline also implements `ObservePrewarmProvider`, so `InframeRuntime.observe`
 * can attach the already-warmed local ROI context with zero API/token cost.
 */
import { AttentionEngine, ExternalGazeStreamAdapter } from './attention.js';
import type { ObservePrewarmProvider } from './bridge.js';
import type { WarmedContext } from './fastpath.js';
import type { NativeLayer1Client } from './native-ipc.js';
import { AsyncSpeculativePrewarmer, type AsyncPrewarmBudget } from './prewarm-bridge.js';
import type { GazeSample, WordTiming } from './reference.js';
import type { ExternalGazeSample, ScreenSize } from './types.js';

export type PrewarmClient = Pick<NativeLayer1Client, 'sensePrewarm'>;

export interface GazePrewarmPipelineOptions {
  /** Shared engine: pass `runtime.attention` or an engine passed to `InframeRuntime`. */
  readonly engine: AttentionEngine;
  readonly screen: ScreenSize;
  readonly client: PrewarmClient;
  readonly dwellMs?: number;
  readonly ttlMs?: number;
  readonly roiSize?: number;
  readonly retryBackoffMs?: number;
  readonly now?: () => number;
  readonly minConfidence?: number;
  readonly onError?: (error: unknown) => void;
}

const HISTORY_WINDOW_MS = 5000;
const HISTORY_CAP = 512;

export class GazePrewarmPipeline implements ObservePrewarmProvider {
  readonly prewarmer: AsyncSpeculativePrewarmer;
  readonly adapter: ExternalGazeStreamAdapter;
  private readonly gazes: GazeSample[] = [];
  private disposed = false;

  constructor(options: GazePrewarmPipelineOptions) {
    this.prewarmer = new AsyncSpeculativePrewarmer({
      screen: options.screen,
      prewarm: (roi) => options.client.sensePrewarm({ roi }),
      ...(options.dwellMs !== undefined ? { dwellMs: options.dwellMs } : {}),
      ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
      ...(options.roiSize !== undefined ? { roiSize: options.roiSize } : {}),
      ...(options.retryBackoffMs !== undefined ? { retryBackoffMs: options.retryBackoffMs } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.onError !== undefined ? { onError: options.onError } : {}),
    });
    this.adapter = new ExternalGazeStreamAdapter({
      engine: options.engine,
      screen: options.screen,
      ...(options.minConfidence !== undefined ? { minConfidence: options.minConfidence } : {}),
      onGaze: (sample) => this.onGaze(sample),
      onBlink: (ts) => this.prewarmer.pushGaze({ ts, x: 0, y: 0, confidence: 0, sigmaPx: 0 }),
    });
  }

  /** Normalized sensor sample -> AttentionEngine + local dwell prewarm. */
  pushSample(sample: ExternalGazeSample): boolean {
    if (this.disposed) return false;
    return this.adapter.pushSample(sample);
  }

  /**
   * Resolves the `[t_word - 200ms, t_word]` gaze context from the warmed ROI
   * cache; returns `null` when nothing was warmed. Zero API/tokens.
   */
  resolveWord(word: WordTiming): WarmedContext | null {
    if (this.disposed) return null;
    const context = this.prewarmer.contextForWord(word, this.gazes);
    if (!context) return null;
    return this.prewarmer.take(context);
  }

  budget(): AsyncPrewarmBudget {
    return this.prewarmer.budget();
  }

  flush(): Promise<void> {
    return this.prewarmer.flush();
  }

  dispose(): void {
    this.disposed = true;
    this.prewarmer.dispose();
    this.gazes.length = 0;
    this.adapter.flush();
  }

  private onGaze(sample: GazeSample): void {
    this.gazes.push(sample);
    const cutoff = sample.ts - HISTORY_WINDOW_MS;
    while (this.gazes.length > 0 && this.gazes[0]!.ts < cutoff) this.gazes.shift();
    if (this.gazes.length > HISTORY_CAP) this.gazes.splice(0, this.gazes.length - HISTORY_CAP);
    this.prewarmer.pushGaze(sample);
  }
}
