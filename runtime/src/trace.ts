/**
 * Five-stage QPC-pinned latency trace (issue #40 §2).
 *
 * The QPC timestamp originates in `win-layer1` and is carried unchanged
 * through runtime, model round-trip and paint/injection. Stage attribution is
 * explicit so optimization follows Amdahl's law instead of intuition.
 */
export type TraceStage = 't_capture' | 't_prefill' | 't_decode' | 't_dispatch' | 't_app';

export const TRACE_STAGES: readonly TraceStage[] = [
  't_capture',
  't_prefill',
  't_decode',
  't_dispatch',
  't_app',
];

export interface TokenSplit {
  readonly fresh: number;
  readonly cached: number;
}

export interface LatencyTrace {
  readonly captureQpcMs: number;
  readonly stages: Readonly<Record<TraceStage, number>>;
  readonly tokens: TokenSplit;
  readonly totalMs: number;
  readonly within50Ms: boolean;
}

const zeroStages = (): Record<TraceStage, number> => ({
  t_capture: 0,
  t_prefill: 0,
  t_decode: 0,
  t_dispatch: 0,
  t_app: 0,
});

export class LatencyTracer {
  private readonly captureQpcMs: number;
  private readonly stages = zeroStages();
  private tokens: TokenSplit = { fresh: 0, cached: 0 };

  constructor(captureQpcMs: number) {
    this.captureQpcMs = captureQpcMs;
  }

  record(stage: TraceStage, durationMs: number): this {
    if (!Number.isFinite(durationMs) || durationMs < 0) {
      throw new Error(`INVALID_TRACE_STAGE: ${stage}`);
    }
    this.stages[stage] = durationMs;
    return this;
  }

  setTokens(tokens: TokenSplit): this {
    if (!Number.isFinite(tokens.fresh) || !Number.isFinite(tokens.cached) || tokens.fresh < 0 || tokens.cached < 0) {
      throw new Error('INVALID_TOKEN_SPLIT');
    }
    this.tokens = { fresh: tokens.fresh, cached: tokens.cached };
    return this;
  }

  export(): LatencyTrace {
    const totalMs = TRACE_STAGES.reduce((sum, stage) => sum + this.stages[stage], 0);
    return {
      captureQpcMs: this.captureQpcMs,
      stages: { ...this.stages },
      tokens: { ...this.tokens },
      totalMs: Number(totalMs.toFixed(3)),
      within50Ms: totalMs < 50,
    };
  }
}
