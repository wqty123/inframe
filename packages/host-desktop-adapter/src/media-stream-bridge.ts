import type { CopilotEvent, CopilotPlan, LiveCopilotController } from '@inframe/live-copilot';

export interface VideoFrameInput {
  readonly tsMs: number;
  readonly width: number;
  readonly height: number;
  /** Raw RGBA pixels (optional when the encoder pulls frames itself). */
  readonly rgba?: Uint8Array;
  readonly keyFrameRequested?: boolean;
}

export interface AudioChunkInput {
  readonly tsMs: number;
  readonly sampleRateHz: number;
  readonly channels: number;
  /** Little-endian signed 16-bit PCM samples (interleaved). */
  readonly pcm16: Int16Array;
}

export interface EncoderConfig {
  readonly kind: 'video' | 'audio';
  readonly codec: string;
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
  readonly bitrateKbps?: number;
  readonly sampleRateHz?: number;
  readonly channels?: number;
}

export interface EncodedPacketDraft {
  readonly tsMs: number;
  readonly durationMs?: number;
  readonly keyFrame?: boolean;
  readonly payload: Uint8Array;
}

/** Port over a local media encoder (WebCodecs `VideoEncoder`/`AudioEncoder`, WASM Opus/VP8/AV1…). */
export interface MediaEncoderPort {
  configure(config: EncoderConfig): Promise<void> | void;
  encode(frame: VideoFrameInput | AudioChunkInput, context: { readonly seq: number }): Promise<EncodedPacketDraft | null> | EncodedPacketDraft | null;
  close?(): Promise<void> | void;
}

export interface EncodedMediaPacket {
  readonly kind: 'video' | 'audio';
  readonly sessionId: string;
  readonly callId: string;
  readonly trackSeq: number;
  readonly tsMs: number;
  readonly durationMs?: number;
  readonly keyFrame: boolean;
  readonly codec: string;
  readonly byteLength: number;
  readonly payload: Uint8Array;
}

export interface MediaTranscript {
  readonly sessionId: string;
  readonly text: string;
  readonly tsMs: number;
  readonly final: boolean;
}

export interface LocalMediaBridgeConfig {
  readonly sessionId: string;
  readonly callId?: string;
  readonly video?: {
    readonly codec: string;
    readonly width: number;
    readonly height: number;
    readonly fps: number;
    readonly bitrateKbps?: number;
  };
  readonly audio?: {
    readonly codec: string;
    readonly sampleRateHz: number;
    readonly channels: number;
    readonly bitrateKbps?: number;
  };
  /** Bounded outbound queue length (drop-oldest). Defaults to 64. */
  readonly maxQueuedPackets?: number;
}

export interface LocalMediaBridgeDeps {
  readonly videoEncoder?: MediaEncoderPort;
  readonly audioEncoder?: MediaEncoderPort;
  /** Downstream sender (WebRTC track / local muxer). Returning/throwing marks the packet undelivered. */
  readonly onPacket?: (packet: EncodedMediaPacket) => void;
  readonly onTranscript?: (transcript: MediaTranscript) => void;
  readonly now?: () => number;
}

export type MediaBridgeState = 'idle' | 'streaming' | 'stopped' | 'failed';

export type MediaBridgeErrorCode =
  | 'MEDIA_BRIDGE_INVALID_CONFIG'
  | 'MEDIA_BRIDGE_ALREADY_STREAMING'
  | 'MEDIA_ENCODER_CONFIGURE_FAILED'
  | 'MEDIA_NOT_STREAMING'
  | 'MEDIA_TRACK_DISABLED'
  | 'MEDIA_FRAME_INVALID'
  | 'MEDIA_TIMESTAMP_REGRESSION';

export class MediaBridgeError extends Error {
  readonly code: MediaBridgeErrorCode;

  constructor(code: MediaBridgeErrorCode, message: string) {
    super(message);
    this.name = 'MediaBridgeError';
    this.code = code;
  }
}

export interface MediaBridgeStats {
  readonly state: MediaBridgeState;
  readonly videoFramesIn: number;
  readonly audioChunksIn: number;
  readonly packetsEncoded: number;
  readonly videoPacketsOut: number;
  readonly audioPacketsOut: number;
  readonly droppedOldest: number;
  readonly droppedByEncoder: number;
  readonly sinkFailures: number;
  readonly queuedPackets: number;
  readonly transcriptsSeen: number;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Local audio/video stream bridge for the live copilot: pushes captured frames
 * through injected local encoders, maintains a bounded drop-oldest outbound
 * queue for the WebRTC / muxer sender, and carries speech transcripts.
 */
export class LocalMediaStreamBridge {
  readonly sessionId: string;
  readonly callId: string;

  private readonly config: LocalMediaBridgeConfig;
  private readonly videoEncoder: MediaEncoderPort | undefined;
  private readonly audioEncoder: MediaEncoderPort | undefined;
  private readonly onPacket: ((packet: EncodedMediaPacket) => void) | undefined;
  private readonly maxQueuedPackets: number;
  private readonly now: () => number;

  private state: MediaBridgeState = 'idle';
  private queue: EncodedMediaPacket[] = [];
  private transcriptListener: ((transcript: MediaTranscript) => void) | undefined;

  private videoSeq = 0;
  private audioSeq = 0;
  private lastVideoTs: number | null = null;
  private lastAudioTs: number | null = null;
  private videoFramesIn = 0;
  private audioChunksIn = 0;
  private packetsEncoded = 0;
  private videoPacketsOut = 0;
  private audioPacketsOut = 0;
  private droppedOldest = 0;
  private droppedByEncoder = 0;
  private sinkFailures = 0;
  private transcriptsSeen = 0;

  constructor(config: LocalMediaBridgeConfig, deps: LocalMediaBridgeDeps = {}) {
    if (!config || typeof config.sessionId !== 'string' || config.sessionId.length === 0) {
      throw new MediaBridgeError('MEDIA_BRIDGE_INVALID_CONFIG', 'sessionId is required');
    }
    if (!config.video && !config.audio) {
      throw new MediaBridgeError('MEDIA_BRIDGE_INVALID_CONFIG', 'At least one of video or audio config is required');
    }
    if (config.video) {
      const v = config.video;
      if (
        typeof v.codec !== 'string' ||
        v.codec.length === 0 ||
        !Number.isInteger(v.width) ||
        !Number.isInteger(v.height) ||
        v.width <= 0 ||
        v.height <= 0 ||
        !isFiniteNumber(v.fps) ||
        v.fps <= 0
      ) {
        throw new MediaBridgeError('MEDIA_BRIDGE_INVALID_CONFIG', 'Video config requires codec, positive integer width/height and fps');
      }
      if (!deps.videoEncoder) {
        throw new MediaBridgeError('MEDIA_BRIDGE_INVALID_CONFIG', 'Video config requires a videoEncoder');
      }
    }
    if (config.audio) {
      const a = config.audio;
      if (
        typeof a.codec !== 'string' ||
        a.codec.length === 0 ||
        !Number.isInteger(a.sampleRateHz) ||
        a.sampleRateHz <= 0 ||
        !Number.isInteger(a.channels) ||
        a.channels <= 0
      ) {
        throw new MediaBridgeError('MEDIA_BRIDGE_INVALID_CONFIG', 'Audio config requires codec, positive integer sampleRateHz and channels');
      }
      if (!deps.audioEncoder) {
        throw new MediaBridgeError('MEDIA_BRIDGE_INVALID_CONFIG', 'Audio config requires an audioEncoder');
      }
    }
    if (config.maxQueuedPackets !== undefined && (!Number.isInteger(config.maxQueuedPackets) || config.maxQueuedPackets <= 0)) {
      throw new MediaBridgeError('MEDIA_BRIDGE_INVALID_CONFIG', 'maxQueuedPackets must be a positive integer');
    }

    this.config = config;
    this.sessionId = config.sessionId;
    this.callId = config.callId ?? `call_${config.sessionId}`;
    this.videoEncoder = deps.videoEncoder;
    this.audioEncoder = deps.audioEncoder;
    this.onPacket = deps.onPacket;
    this.transcriptListener = deps.onTranscript;
    this.maxQueuedPackets = config.maxQueuedPackets ?? 64;
    this.now = deps.now ?? (() => Date.now());
  }

  getState(): MediaBridgeState {
    return this.state;
  }

  /** Replace the transcript listener (single consumer). */
  setTranscriptListener(listener: ((transcript: MediaTranscript) => void) | undefined): void {
    this.transcriptListener = listener;
  }

  async start(): Promise<void> {
    if (this.state === 'streaming') {
      throw new MediaBridgeError('MEDIA_BRIDGE_ALREADY_STREAMING', 'LocalMediaStreamBridge is already streaming');
    }
    const configured: Array<{ encoder: MediaEncoderPort; config: EncoderConfig; close: () => Promise<void> | void }> = [];
    try {
      if (this.config.video && this.videoEncoder) {
        const cfg = this.config.video;
        await this.videoEncoder.configure({
          kind: 'video',
          codec: cfg.codec,
          width: cfg.width,
          height: cfg.height,
          fps: cfg.fps,
          ...(cfg.bitrateKbps === undefined ? {} : { bitrateKbps: cfg.bitrateKbps }),
        });
        configured.push({ encoder: this.videoEncoder, config: { kind: 'video', codec: cfg.codec }, close: () => this.videoEncoder?.close?.() });
      }
      if (this.config.audio && this.audioEncoder) {
        const cfg = this.config.audio;
        await this.audioEncoder.configure({
          kind: 'audio',
          codec: cfg.codec,
          sampleRateHz: cfg.sampleRateHz,
          channels: cfg.channels,
          ...(cfg.bitrateKbps === undefined ? {} : { bitrateKbps: cfg.bitrateKbps }),
        });
        configured.push({ encoder: this.audioEncoder, config: { kind: 'audio', codec: cfg.codec }, close: () => this.audioEncoder?.close?.() });
      }
    } catch (err) {
      // Roll back the track that did configure before failing loudly.
      for (const item of configured.reverse()) {
        try {
          await item.close();
        } catch {
          // best-effort rollback of partial configuration
        }
      }
      this.state = 'failed';
      throw new MediaBridgeError(
        'MEDIA_ENCODER_CONFIGURE_FAILED',
        `Media encoder configure failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    this.state = 'streaming';
    this.lastVideoTs = null;
    this.lastAudioTs = null;
  }

  async stop(): Promise<void> {
    if (this.state !== 'streaming' && this.state !== 'failed') return;
    try {
      this.drainQueue();
    } catch {
      // sink errors are counted, never thrown from stop()
    }
    const closers: Array<Promise<void> | void> = [];
    if (this.videoEncoder?.close) closers.push(Promise.resolve().then(() => this.videoEncoder?.close?.()));
    if (this.audioEncoder?.close) closers.push(Promise.resolve().then(() => this.audioEncoder?.close?.()));
    for (const closer of closers) {
      try {
        await closer;
      } catch {
        // closing the other track must still happen
      }
    }
    this.state = 'stopped';
  }

  async pushVideoFrame(frame: VideoFrameInput): Promise<EncodedMediaPacket | null> {
    this.assertStreaming();
    const cfg = this.config.video;
    if (!cfg || !this.videoEncoder) {
      throw new MediaBridgeError('MEDIA_TRACK_DISABLED', 'Video track is not configured');
    }
    if (
      !frame ||
      !isFiniteNumber(frame.tsMs) ||
      !Number.isInteger(frame.width) ||
      !Number.isInteger(frame.height) ||
      frame.width !== cfg.width ||
      frame.height !== cfg.height
    ) {
      throw new MediaBridgeError(
        'MEDIA_FRAME_INVALID',
        `Video frame must be ${cfg.height}x${cfg.width}... expected ${cfg.width}x${cfg.height} with finite tsMs`,
      );
    }
    if (this.lastVideoTs !== null && frame.tsMs < this.lastVideoTs) {
      throw new MediaBridgeError(
        'MEDIA_TIMESTAMP_REGRESSION',
        `Video timestamp ${frame.tsMs} is earlier than previous ${this.lastVideoTs}`,
      );
    }
    this.lastVideoTs = frame.tsMs;
    this.videoFramesIn += 1;
    const seq = (this.videoSeq += 1);
    const draft = await this.videoEncoder.encode(frame, { seq });
    return this.acceptDraft('video', seq, frame.tsMs, cfg.codec, draft);
  }

  async pushAudioChunk(chunk: AudioChunkInput): Promise<EncodedMediaPacket | null> {
    this.assertStreaming();
    const cfg = this.config.audio;
    if (!cfg || !this.audioEncoder) {
      throw new MediaBridgeError('MEDIA_TRACK_DISABLED', 'Audio track is not configured');
    }
    if (
      !chunk ||
      !isFiniteNumber(chunk.tsMs) ||
      chunk.sampleRateHz !== cfg.sampleRateHz ||
      chunk.channels !== cfg.channels ||
      !(chunk.pcm16 instanceof Int16Array) ||
      chunk.pcm16.length === 0 ||
      chunk.pcm16.length % cfg.channels !== 0
    ) {
      throw new MediaBridgeError(
        'MEDIA_FRAME_INVALID',
        `Audio chunk must be ${cfg.sampleRateHz}Hz/${cfg.channels}ch non-empty interleaved Int16 PCM`,
      );
    }
    if (this.lastAudioTs !== null && chunk.tsMs < this.lastAudioTs) {
      throw new MediaBridgeError(
        'MEDIA_TIMESTAMP_REGRESSION',
        `Audio timestamp ${chunk.tsMs} is earlier than previous ${this.lastAudioTs}`,
      );
    }
    this.lastAudioTs = chunk.tsMs;
    this.audioChunksIn += 1;
    const seq = (this.audioSeq += 1);
    const draft = await this.audioEncoder.encode(chunk, { seq });
    return this.acceptDraft('audio', seq, chunk.tsMs, cfg.codec, draft);
  }

  /** Feed a speech transcript (interim or final) to the registered listener. */
  pushTranscript(input: { readonly text: string; readonly tsMs: number; readonly final: boolean }): MediaTranscript | null {
    if (!input || typeof input.text !== 'string' || input.text.trim().length === 0 || !isFiniteNumber(input.tsMs)) {
      return null;
    }
    const transcript: MediaTranscript = {
      sessionId: this.sessionId,
      text: input.text.trim(),
      tsMs: input.tsMs,
      final: input.final === true,
    };
    this.transcriptsSeen += 1;
    this.transcriptListener?.(transcript);
    return transcript;
  }

  /** Retry delivery of queued packets (call after a sink failure clears). */
  flushQueue(): number {
    return this.drainQueue();
  }

  getStats(): MediaBridgeStats {
    return {
      state: this.state,
      videoFramesIn: this.videoFramesIn,
      audioChunksIn: this.audioChunksIn,
      packetsEncoded: this.packetsEncoded,
      videoPacketsOut: this.videoPacketsOut,
      audioPacketsOut: this.audioPacketsOut,
      droppedOldest: this.droppedOldest,
      droppedByEncoder: this.droppedByEncoder,
      sinkFailures: this.sinkFailures,
      queuedPackets: this.queue.length,
      transcriptsSeen: this.transcriptsSeen,
    };
  }

  getNow(): number {
    return this.now();
  }

  // ---------------------------------------------------------------- Internals

  private assertStreaming(): void {
    if (this.state !== 'streaming') {
      throw new MediaBridgeError('MEDIA_NOT_STREAMING', `Media bridge is ${this.state}, not streaming`);
    }
  }

  private acceptDraft(
    kind: 'video' | 'audio',
    seq: number,
    fallbackTsMs: number,
    codec: string,
    draft: EncodedPacketDraft | null,
  ): EncodedMediaPacket | null {
    if (draft === null || draft === undefined) {
      this.droppedByEncoder += 1;
      return null;
    }
    const packet: EncodedMediaPacket = {
      kind,
      sessionId: this.sessionId,
      callId: this.callId,
      trackSeq: seq,
      tsMs: isFiniteNumber(draft.tsMs) ? draft.tsMs : fallbackTsMs,
      ...(draft.durationMs === undefined ? {} : { durationMs: draft.durationMs }),
      keyFrame: draft.keyFrame === true,
      codec,
      byteLength: draft.payload.byteLength,
      payload: draft.payload,
    };
    this.packetsEncoded += 1;
    if (this.queue.length >= this.maxQueuedPackets) {
      this.queue.shift();
      this.droppedOldest += 1;
    }
    this.queue.push(packet);
    this.drainQueue();
    return packet;
  }

  private drainQueue(): number {
    if (!this.onPacket) return 0;
    let delivered = 0;
    while (this.queue.length > 0) {
      const head = this.queue[0] as EncodedMediaPacket;
      try {
        this.onPacket(head);
      } catch {
        this.sinkFailures += 1;
        break;
      }
      this.queue.shift();
      delivered += 1;
      if (head.kind === 'video') this.videoPacketsOut += 1;
      else this.audioPacketsOut += 1;
    }
    return delivered;
  }
}

export interface TranscriptPlanInput {
  readonly sessionId: string;
  readonly text: string;
  readonly tsMs: number;
}

/** Turns a final utterance into a `CopilotPlan` (host LLM / local planner / template). */
export interface TranscriptPlanSource {
  planFromUtterance(input: TranscriptPlanInput): CopilotPlan | null | Promise<CopilotPlan | null>;
}

export type DispatchRejectionReason = 'not_active' | 'interim' | 'controller_busy' | 'no_plan' | 'planner_failed';

export type TranscriptDispatchResult =
  | {
      readonly dispatched: true;
      readonly planId: string;
      readonly actionStarted: boolean;
    }
  | {
      readonly dispatched: false;
      readonly reason: DispatchRejectionReason;
      readonly error?: string;
    };

export interface CopilotMediaSessionOptions {
  readonly bridge: LocalMediaStreamBridge;
  readonly controller: LiveCopilotController;
  readonly planSource: TranscriptPlanSource;
  /** Start actuating right after a plan is loaded. Defaults to true. */
  readonly autoAct?: boolean;
  /** Observe controller events (state changes, overrides, rollbacks…). */
  readonly onCopilotEvent?: (event: CopilotEvent) => void;
}

/**
 * Connects the local A/V stream bridge to `LiveCopilotController`: starting the
 * session puts the controller into `listening`, final speech transcripts are
 * turned into `CopilotPlan`s and handed to the controller, and stopping tears
 * both sides down. Physical override / panic-stop stay owned by the controller.
 */
export class CopilotMediaSession {
  private readonly bridge: LocalMediaStreamBridge;
  private readonly controller: LiveCopilotController;
  private readonly planSource: TranscriptPlanSource;
  private readonly autoAct: boolean;
  private readonly onCopilotEvent: ((event: CopilotEvent) => void) | undefined;

  private active = false;
  private unsubscribeEvents: (() => void) | null = null;
  private lastResult: TranscriptDispatchResult | null = null;
  private dispatchedPlans = 0;
  private transcriptsSeen = 0;

  constructor(options: CopilotMediaSessionOptions) {
    this.bridge = options.bridge;
    this.controller = options.controller;
    this.planSource = options.planSource;
    this.autoAct = options.autoAct !== false;
    this.onCopilotEvent = options.onCopilotEvent;
  }

  isActive(): boolean {
    return this.active;
  }

  async start(): Promise<void> {
    if (this.active) {
      throw new MediaBridgeError('MEDIA_BRIDGE_ALREADY_STREAMING', 'CopilotMediaSession is already active');
    }
    await this.bridge.start();
    this.controller.startListening();
    this.bridge.setTranscriptListener((transcript) => {
      void this.handleTranscript(transcript);
    });
    if (this.onCopilotEvent) {
      this.unsubscribeEvents = this.controller.onEvent((event) => this.onCopilotEvent?.(event));
    }
    this.active = true;
  }

  async stop(): Promise<void> {
    if (!this.active) return;
    this.active = false;
    this.bridge.setTranscriptListener(undefined);
    this.unsubscribeEvents?.();
    this.unsubscribeEvents = null;
    this.controller.stopListening();
    await this.bridge.stop();
  }

  /** Route a transcript to the planner and, when a plan comes back, to the controller. */
  async handleTranscript(transcript: { readonly text: string; readonly tsMs: number; readonly final: boolean }): Promise<TranscriptDispatchResult> {
    if (!this.active) {
      this.lastResult = { dispatched: false, reason: 'not_active' };
      return this.lastResult;
    }
    this.transcriptsSeen += 1;
    if (!transcript.final || transcript.text.trim().length === 0) {
      this.lastResult = { dispatched: false, reason: 'interim' };
      return this.lastResult;
    }
    const state = this.controller.getState();
    if (state === 'acting' || state === 'paused_for_confirmation') {
      this.lastResult = { dispatched: false, reason: 'controller_busy' };
      return this.lastResult;
    }

    let plan: CopilotPlan | null;
    try {
      plan = await this.planSource.planFromUtterance({
        sessionId: this.bridge.sessionId,
        text: transcript.text.trim(),
        tsMs: transcript.tsMs,
      });
    } catch (err) {
      this.lastResult = {
        dispatched: false,
        reason: 'planner_failed',
        error: err instanceof Error ? err.message : String(err),
      };
      return this.lastResult;
    }
    if (!plan) {
      this.lastResult = { dispatched: false, reason: 'no_plan' };
      return this.lastResult;
    }

    // The controller may have moved to acting while the planner was running.
    const current = this.controller.getState();
    if (current === 'acting' || current === 'paused_for_confirmation') {
      this.lastResult = { dispatched: false, reason: 'controller_busy' };
      return this.lastResult;
    }
    if (current === 'idle' || current === 'human_override') {
      // Make sure the controller is listening before loading a plan.
      try {
        this.controller.startListening();
      } catch {
        // if it cannot listen, loadPlan will fail below and be reported as busy
      }
    }
    try {
      this.controller.loadPlan(plan);
    } catch (err) {
      this.lastResult = {
        dispatched: false,
        reason: 'controller_busy',
        error: err instanceof Error ? err.message : String(err),
      };
      return this.lastResult;
    }
    let actionStarted = false;
    if (this.autoAct) {
      this.controller.startActing();
      actionStarted = true;
    }
    this.dispatchedPlans += 1;
    this.lastResult = { dispatched: true, planId: plan.id, actionStarted };
    return this.lastResult;
  }

  getLastResult(): TranscriptDispatchResult | null {
    return this.lastResult;
  }

  getStats(): { readonly active: boolean; readonly transcriptsSeen: number; readonly dispatchedPlans: number; readonly controllerState: string } {
    return {
      active: this.active,
      transcriptsSeen: this.transcriptsSeen,
      dispatchedPlans: this.dispatchedPlans,
      controllerState: this.controller.getState(),
    };
  }
}
