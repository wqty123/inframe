export interface LatencyTrace {
  readonly traceId: string;
  readonly frameSeq: number;
  readonly capture_qpc_ms: number;
  t_capture: number;
  t_prefill: number;
  t_decode: number;
  t_dispatch: number;
  t_app: number;
  fresh_prefill_tokens: number;
  cached_prefill_tokens: number;
  readonly createdTs: number;
  updatedTs: number;
  complete: boolean;
}

export interface ModelTimingHint {
  readonly t_prefill?: number;
  readonly t_decode?: number;
  readonly fresh_prefill_tokens?: number;
  readonly cached_prefill_tokens?: number;
}

/**
 * Per-frame latency attribution store. Native capture supplies capture_qpc_ms; MCP
 * clients may optionally annotate model prefill/decode/token splits; the connector
 * fills dispatch and next-frame app-response latency. Values are wall-clock ms.
 */
export class InteractionTraceRecorder {
  private readonly traces: LatencyTrace[] = [];
  private currentFrameSeq = -1;
  private nextId = 1;
  private activeInteractionTraceId: string | null = null;

  beginCapture(frameSeq: number, capture_qpc_ms: number, captureMs: number, nowTs = Date.now()): LatencyTrace {
    if (frameSeq === this.currentFrameSeq) {
      const existing = this.traces.find((trace) => trace.frameSeq === frameSeq);
      if (existing) {
        existing.t_capture = captureMs;
        existing.updatedTs = nowTs;
        return existing;
      }
    }
    this.currentFrameSeq = frameSeq;
    const trace: LatencyTrace = {
      traceId: `trace:${this.nextId++}`,
      frameSeq,
      capture_qpc_ms,
      t_capture: captureMs,
      t_prefill: 0,
      t_decode: 0,
      t_dispatch: 0,
      t_app: 0,
      fresh_prefill_tokens: 0,
      cached_prefill_tokens: 0,
      createdTs: nowTs,
      updatedTs: nowTs,
      complete: false,
    };
    this.traces.push(trace);
    if (this.traces.length > 128) this.traces.splice(0, this.traces.length - 128);
    return trace;
  }


  /**
   * Pins subsequent dispatch/app-response attribution to the capture frame visible when
   * an MCP paint/act interaction started. Native polling continues to begin newer frame
   * traces concurrently; without this pin those newer frames would steal the interaction's
   * dispatch and model timings.
   */
  beginInteraction(): boolean {
    const trace = this.latest();
    if (!trace) return false;
    this.activeInteractionTraceId = trace.traceId;
    return true;
  }

  private mutableTrace(traceId: string | null): LatencyTrace | undefined {
    if (!traceId) return undefined;
    return this.traces.find((trace) => trace.traceId === traceId);
  }

  annotateLatestModelTiming(hint: ModelTimingHint, nowTs = Date.now()): boolean {
    const trace = this.mutableTrace(this.activeInteractionTraceId) ?? this.latest();
    if (!trace) return false;
    if (hint.t_prefill !== undefined) trace.t_prefill = hint.t_prefill;
    if (hint.t_decode !== undefined) trace.t_decode = hint.t_decode;
    if (hint.fresh_prefill_tokens !== undefined) trace.fresh_prefill_tokens = hint.fresh_prefill_tokens;
    if (hint.cached_prefill_tokens !== undefined) trace.cached_prefill_tokens = hint.cached_prefill_tokens;
    trace.updatedTs = nowTs;
    return true;
  }

  recordDispatch(ms: number, nowTs = Date.now()): boolean {
    const trace = this.mutableTrace(this.activeInteractionTraceId) ?? this.latest();
    if (!trace) return false;
    trace.t_dispatch = ms;
    trace.updatedTs = nowTs;
    return true;
  }

  recordAppResponse(ms: number, nowTs = Date.now()): boolean {
    const trace = this.mutableTrace(this.activeInteractionTraceId) ?? this.latest();
    if (!trace) return false;
    trace.t_app = ms;
    trace.complete = true;
    trace.updatedTs = nowTs;
    if (this.activeInteractionTraceId === trace.traceId) {
      this.activeInteractionTraceId = null;
    }
    return true;
  }

  latest(): LatencyTrace | undefined {
    return this.traces[this.traces.length - 1];
  }

  listRecent(limit = 32): readonly LatencyTrace[] {
    return this.traces.slice(-limit).map((trace) => ({ ...trace }));
  }
}
