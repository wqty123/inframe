import { randomUUID } from 'node:crypto';
import { AttentionEngine } from './attention.js';
import { OverlaySurfaceManager } from './overlay.js';
import { ReversibleExecutor } from './executor.js';
import { InMemoryRecallLedger, type RecallLedger } from './ledger.js';
import type {
  ActionResolver,
  ConfirmWriteHandler,
  ObserveRequest,
  ObserveResult,
  PaintOp,
  PermissionMode,
  PrewarmedObserveContext,
  RecallEntry,
  RecallQuery,
  ReversibleAction,
} from './types.js';

/** Resolves a spoken phrase to context warmed by a preceding gaze dwell (zero API). */
export interface ObservePrewarmProvider {
  resolveWord(word: {
    readonly word: string;
    readonly startMs: number;
    readonly endMs: number;
  }): PrewarmedObserveContext | null;
}

export type RuntimeState = 'STOPPED' | 'STARTING' | 'ACTIVE' | 'PAUSED' | 'STOPPING';

/**
 * Strict loopback validation for local MCP Streamable HTTP bridges.
 * Explicitly validates 4 IPv4 octets in 127.0.0.0/8 so domains like `127.evil.com`
 * are rejected.
 */
export function isStrictLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase();
  if (h === 'localhost' || h === '::1' || h === '[::1]') return true;
  const parts = h.split('.');
  if (parts.length !== 4 || parts[0] !== '127') return false;
  return parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false;
    const n = Number(part);
    return n >= 0 && n <= 255;
  });
}

export function isAllowedLoopbackOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return true; // Non-browser stdio/CLI clients omit Origin
  try {
    const parsed = new URL(originHeader);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return isStrictLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

export interface InframeRuntimeOptions {
  readonly permissionMode?: PermissionMode;
  readonly onConfirmWrite?: ConfirmWriteHandler;
  /**
   * Optional resolver turning wire-level `ActionOp` descriptors (e.g. MCP `inframe.act`)
   * into concrete reversible actions. Without it, MCP writes fail closed before any side effect.
   */
  readonly actionResolver?: ActionResolver;
  readonly ledger?: RecallLedger;
  /** If true, `stop()` closes the provided ledger; defaults to false for externally owned ledgers. */
  readonly ownsLedger?: boolean;
  /** Optional shared attention engine (e.g. also fed by a gaze prewarm pipeline). */
  readonly attention?: AttentionEngine;
  /**
   * Optional local prewarm provider (e.g. `GazePrewarmPipeline`) resolving
   * `t_word - 200ms` gaze-dwell context into `observe().prewarmed`.
   */
  readonly prewarm?: ObservePrewarmProvider;
}

/**
 * Unified Inframe v2 Runtime exposing the 4 universal primitives (`observe`, `paint`,
 * `act`, `recall`) to any Agent via MCP / ACP.
 */
export class InframeRuntime {
  readonly attention: AttentionEngine;
  readonly overlay = new OverlaySurfaceManager();
  readonly executor: ReversibleExecutor;
  readonly ledger: RecallLedger;
  readonly actionResolver: ActionResolver | undefined;
  readonly prewarm: ObservePrewarmProvider | undefined;

  private readonly ownsLedger: boolean;
  private state: RuntimeState = 'STOPPED';
  private sessionToken: string | null = null;

  constructor(options: InframeRuntimeOptions = {}) {
    this.attention = options.attention ?? new AttentionEngine();
    this.executor = new ReversibleExecutor({
      permissionMode: options.permissionMode ?? 'confirm_writes',
      onConfirmWrite: options.onConfirmWrite,
    });
    this.actionResolver = options.actionResolver;
    this.prewarm = options.prewarm;
    this.ledger = options.ledger ?? new InMemoryRecallLedger();
    this.ownsLedger = options.ownsLedger ?? options.ledger === undefined;
  }

  getState(): RuntimeState {
    return this.state;
  }

  getSessionToken(): string | null {
    return this.sessionToken;
  }

  async start(): Promise<void> {
    if (this.state !== 'STOPPED') {
      throw new Error(`Cannot start InframeRuntime from state ${this.state}`);
    }
    this.state = 'STARTING';
    this.sessionToken = `inframe_${randomUUID()}`;
    this.state = 'ACTIVE';
  }

  pause(): void {
    if (this.state === 'ACTIVE') this.state = 'PAUSED';
  }

  resume(): void {
    if (this.state === 'PAUSED') this.state = 'ACTIVE';
  }

  async stop(): Promise<void> {
    if (this.state === 'STOPPED' || this.state === 'STOPPING') return;
    this.state = 'STOPPING';
    try {
      this.overlay.clear();
      this.attention.reset();
      await this.executor.preemptAndRollbackAll();
      if (this.ownsLedger) {
        this.ledger.close();
      }
    } finally {
      this.sessionToken = null;
      this.state = 'STOPPED';
    }
  }

  private assertActive(): void {
    if (this.state !== 'ACTIVE') {
      throw new Error(`InframeRuntime is not ACTIVE (current state: ${this.state})`);
    }
  }

  /** Primitive 1: `inframe.observe` */
  observe(req: ObserveRequest = {}, nowTs = Date.now()): ObserveResult {
    this.assertActive();
    const spokenTs = req.spokenTs ?? nowTs;
    if (req.intent) {
      this.attention.bindUtterance(req.intent, spokenTs);
    }
    const focus = this.attention.resolveFocus(nowTs, req.candidates ?? []);
    const prewarmed =
      req.intent && this.prewarm
        ? this.prewarm.resolveWord({ word: req.intent, startMs: spokenTs - 200, endMs: spokenTs })
        : null;
    if (req.intent) {
      this.ledger.append({
        ts: nowTs,
        kind: 'observe',
        text: req.intent,
        ...(focus.resolvedCandidate ? { region: focus.resolvedCandidate.box } : {}),
      });
    }
    return {
      ts: nowTs,
      focus,
      ...(req.intent ? { intent: req.intent } : {}),
      ...(prewarmed ? { prewarmed } : {}),
      activeOverlays: this.overlay.listActive(nowTs),
      recentSignalsCount: this.attention.recentSignalsCount,
    };
  }

  /** Primitive 2: `inframe.paint` */
  paint(op: PaintOp, nowTs = Date.now()): readonly PaintOp[] {
    this.assertActive();
    return this.overlay.apply(op, nowTs);
  }

  /** Primitive 3: `inframe.act` */
  async act(action: ReversibleAction, withPreview = false, nowTs = Date.now()): Promise<void> {
    this.assertActive();
    await this.executor.execute(action, withPreview);
    this.ledger.append({
      ts: nowTs,
      kind: 'act',
      text: `${action.op.kind}: ${action.op.summary}`,
    });
  }

  /** Primitive 4: `inframe.recall` */
  recall(query: RecallQuery): readonly RecallEntry[] {
    this.assertActive();
    return this.ledger.query(query);
  }
}

export const UNIVERSAL_MCP_TOOL_NAMES = [
  'inframe.observe',
  'inframe.paint',
  'inframe.act',
  'inframe.recall',
] as const;
