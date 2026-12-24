/**
 * `@inframe/plugin-entry` — Layer C orchestration: lifecycle state machine,
 * manifest/capability-lease enforcement and dependency assembly.
 *
 * Lifecycle (architecture contract / plugin detailed design §2.2):
 *   STOPPED → STARTING → ACTIVE ⇄ PAUSED → STOPPING → STOPPED
 *
 * - `start()` validates the manifest against the capabilities the host is
 *   willing to grant, issues a `CapabilityLease` (fail-closed: missing
 *   required capabilities abort the start with `CAPABILITY_DENIED`) and mounts
 *   the trigger router / attention bus.
 * - `pause()` stops triggers without destroying frame or attention state.
 * - `stop()` (Scenario F teardown) synchronously enters `STOPPING`: pauses
 *   triggers, closes every frame, resets attention, drops the lease and clears
 *   the session identifiers, then asynchronously rolls back every committed
 *   reversible action LIFO through the shared `TransactionCoordinator` and
 *   only once that completes enters `STOPPED`. `start()` while `STOPPING` is
 *   rejected with `PLUGIN_STOPPING`; once `stop()` resolves, `start()` begins
 *   a fresh session whose frames / ledger / session ids the old teardown can
 *   no longer touch.
 * - Ledger ownership: a host-supplied ledger (`options.ledger` or
 *   `new InframePlugin(ledger)`) belongs to the host and is never closed by
 *   `stop()`, so it can be reused across stop/start cycles. Pass
 *   `closeLedgerOnStop: true` to have the plugin close a closable ledger
 *   (e.g. `SqliteLedgerStore`) during teardown, after rollback completes. The
 *   default internally created `InMemoryLedgerStore` is not closable.
 * - Identifiers: `hostToken` / default `sessionId` are derived from
 *   `node:crypto` random bytes (`host_<32 hex>`, `sess_<32 hex>`); fixed
 *   values from options still win. Frame ids are `frame_<ts>_<seq>` with a
 *   per-plugin monotonic sequence so frames opened in the same millisecond
 *   never collide.
 * - Expired leases stop all actuation: `dispatchInput()` pauses the plugin
 *   and `executeReversible()` throws `LEASE_EXPIRED`.
 */
import { randomBytes } from 'node:crypto';
import type {
  CapabilityId,
  CapabilityLease,
  ContextBundle,
  IReversibleAction,
  InframeError,
  InframeErrorCode,
  LifecycleState,
  PluginManifest,
  Rect,
  Result,
  TransactionRecord,
} from '@inframe/core-types';
import { AttentionBus } from '@inframe/attention-bus';
import { TriggerRouter, type InputSnapshot } from '@inframe/trigger-router';
import {
  FrameController,
  inheritSurfaceTheme,
  placeInBlankSpace,
  type FrameState,
  type RGB,
} from '@inframe/surface-renderer';
import { AgentBridge, MockAgentAdapter } from '@inframe/agent-bridge';
import { InMemoryLedgerStore, TransactionCoordinator, type LedgerStore } from '@inframe/ledger-store';

export type { LifecycleState };

export const CORE_REQUIRED_CAPABILITIES: readonly CapabilityId[] = [
  'surface.overlay.transparent',
  'input.hotkey.non_conflicting',
  'storage.local.sqlite',
  'agent.bridge.stream',
];

export const CORE_OPTIONAL_CAPABILITIES: readonly CapabilityId[] = [
  'capture.wgc.gpu_texture',
  'attention.hover_dwell',
  'attention.gaze_stream',
  'surface.text.dom_write',
  'surface.text.process_hook_whitelist',
];

/** Manifest used when the host does not supply one (mirrors `plugin.manifest.json`). */
export const DEFAULT_PLUGIN_MANIFEST: PluginManifest = {
  id: 'inframe.screen-layer',
  version: '0.2.0-draft',
  displayName: 'inframe',
  description: 'Agent-agnostic Layer 1 screen companion with first-class attention input and in-place rendering.',
  runtime: {
    lifecycle: 'bound_to_agent',
    entry: 'dist/plugin-entry.mjs',
    nativeDaemon: 'native/win-layer1/inframe-daemon.exe',
  },
  capabilities: {
    required: [...CORE_REQUIRED_CAPABILITIES],
    optional: [...CORE_OPTIONAL_CAPABILITIES],
  },
  privacy: {
    attentionLocalOnly: true,
    indicatorAlwaysVisibleWhenActive: true,
    telemetry: 'none',
  },
};

export const DEFAULT_LEASE_TTL_MS = 8 * 60 * 60 * 1000;

export class InframePluginError extends Error {
  readonly code: InframeErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: InframeErrorCode, message: string, details?: Record<string, unknown>) {
    super(`${code}: ${message}`);
    this.name = 'InframePluginError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export type ManifestValidation =
  | { readonly ok: true; readonly value: { readonly manifest: PluginManifest; readonly lease: CapabilityLease } }
  | { readonly ok: false; readonly error: InframeError };

export type ManifestValidationContext = {
  readonly sessionId: string;
  readonly hostToken: string;
  readonly now: number;
  readonly leaseTtlMs?: number;
  /** Capabilities the host is actually willing to grant. Defaults to the manifest's required set. */
  readonly hostCapabilities?: readonly CapabilityId[];
};

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

/**
 * Validates manifest shape and privacy posture, then intersects the manifest's
 * requested capabilities with what the host grants. Pure function; never issues
 * a lease when a required capability is missing.
 */
export function validateManifest(manifest: PluginManifest, ctx: ManifestValidationContext): ManifestValidation {
  const invalid = (message: string, details?: Record<string, unknown>): ManifestValidation => ({
    ok: false,
    error: { code: 'PLUGIN_MANIFEST_INVALID', message, recoverable: false, ...(details ? { details } : {}) },
  });

  if (typeof manifest.id !== 'string' || manifest.id.trim().length === 0) return invalid('manifest.id must be a non-empty string');
  if (typeof manifest.version !== 'string' || manifest.version.trim().length === 0) {
    return invalid('manifest.version must be a non-empty string');
  }
  if (typeof manifest.displayName !== 'string' || manifest.displayName.trim().length === 0) {
    return invalid('manifest.displayName must be a non-empty string');
  }
  if (!manifest.runtime || manifest.runtime.lifecycle !== 'bound_to_agent') {
    return invalid('manifest.runtime.lifecycle must be "bound_to_agent"');
  }
  if (typeof manifest.runtime.entry !== 'string' || manifest.runtime.entry.trim().length === 0) {
    return invalid('manifest.runtime.entry must be a non-empty string');
  }
  if (!manifest.capabilities || !isStringArray(manifest.capabilities.required) || !isStringArray(manifest.capabilities.optional)) {
    return invalid('manifest.capabilities.required and .optional must be string arrays');
  }
  const required = manifest.capabilities.required as CapabilityId[];
  const optional = manifest.capabilities.optional as CapabilityId[];
  const duplicate = required.find((cap, i) => required.indexOf(cap) !== i);
  if (duplicate) return invalid(`manifest.capabilities.required lists "${duplicate}" more than once`);

  if (!manifest.privacy || manifest.privacy.telemetry !== 'none') {
    return invalid('manifest.privacy.telemetry must be "none": inframe never ships telemetry');
  }
  if (manifest.privacy.attentionLocalOnly !== true) {
    return invalid('manifest.privacy.attentionLocalOnly must be true: attention data stays on device');
  }
  if (manifest.privacy.indicatorAlwaysVisibleWhenActive !== true) {
    return invalid('manifest.privacy.indicatorAlwaysVisibleWhenActive must be true');
  }

  const hostCapabilities = ctx.hostCapabilities ?? required;
  const grantedSet = new Set<CapabilityId>(hostCapabilities);
  const missing = required.filter((cap) => !grantedSet.has(cap));
  if (missing.length > 0) {
    return {
      ok: false,
      error: {
        code: 'CAPABILITY_DENIED',
        message: `Host did not grant required capabilities: ${missing.join(', ')}`,
        recoverable: false,
        details: { missing, required },
      },
    };
  }

  const granted: CapabilityId[] = [];
  for (const cap of required) granted.push(cap);
  for (const cap of optional) {
    if (grantedSet.has(cap) && !granted.includes(cap)) granted.push(cap);
  }

  const ttl = ctx.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  const expiresAt = ttl > 0 ? ctx.now + ttl : Number.MAX_SAFE_INTEGER;
  return {
    ok: true,
    value: {
      manifest,
      lease: {
        sessionId: ctx.sessionId,
        hostToken: ctx.hostToken,
        granted,
        issuedAt: ctx.now,
        expiresAt,
      },
    },
  };
}

export type PluginEntryOptions = {
  /**
   * Ledger backing frame events, spatial recall and the transaction coordinator. Default in-memory.
   * Supplying a ledger keeps ownership with the host: it is not closed by `stop()` unless
   * `closeLedgerOnStop` is set to `true`.
   */
  readonly ledger?: LedgerStore;
  /**
   * Whether `stop()` closes a closable ledger (e.g. `SqliteLedgerStore`) once rollback has
   * completed. Defaults to `false` for every supplied ledger form (host owns it). Set to `true`
   * only when the plugin should take ownership of the ledger's lifetime.
   */
  readonly closeLedgerOnStop?: boolean;
  /** Manifest to validate at start. Default {@link DEFAULT_PLUGIN_MANIFEST}. */
  readonly manifest?: PluginManifest;
  /** Capabilities the host grants for this session. Defaults to the manifest's required set. */
  readonly hostCapabilities?: readonly CapabilityId[];
  /** Capability lease lifetime in ms; `0` issues a non-expiring lease. Default 8h. */
  readonly leaseTtlMs?: number;
  readonly now?: () => number;
  readonly sessionId?: string;
  readonly hostToken?: string;
  readonly attentionBus?: AttentionBus;
  readonly triggerRouter?: TriggerRouter;
  readonly frames?: FrameController;
  readonly agentBridge?: AgentBridge;
};

function isLedgerStore(value: unknown): value is LedgerStore {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as LedgerStore).appendEvent === 'function' &&
    typeof (value as LedgerStore).upsertSpatialRecall === 'function'
  );
}

type ClosableLedger = LedgerStore & { close?: () => void; isClosed?: boolean };

export class InframePlugin {
  readonly attentionBus: AttentionBus;
  readonly triggerRouter: TriggerRouter;
  readonly frames: FrameController;
  readonly agentBridge: AgentBridge;
  readonly ledger: LedgerStore;
  readonly transactions: TransactionCoordinator;
  readonly manifest: PluginManifest;

  private readonly hostCapabilities?: readonly CapabilityId[];
  private readonly leaseTtlMs: number;
  private readonly now: () => number;
  private readonly fixedSessionId?: string;
  private readonly fixedHostToken?: string;
  private readonly closeLedgerOnStop: boolean;

  private state: LifecycleState = 'STOPPED';
  private lease: CapabilityLease | null = null;
  private sessionId = '';
  private hostToken = '';
  private frameSeq = 0;
  private stopPromise: Promise<void> | null = null;

  constructor(ledgerOrOptions: LedgerStore | PluginEntryOptions = new InMemoryLedgerStore()) {
    const options: PluginEntryOptions = isLedgerStore(ledgerOrOptions) ? { ledger: ledgerOrOptions } : ledgerOrOptions;
    this.ledger = options.ledger ?? new InMemoryLedgerStore();
    this.attentionBus = options.attentionBus ?? new AttentionBus();
    this.triggerRouter = options.triggerRouter ?? new TriggerRouter();
    this.frames = options.frames ?? new FrameController();
    this.agentBridge = options.agentBridge ?? new AgentBridge();
    this.transactions = new TransactionCoordinator(this.ledger);
    this.manifest = options.manifest ?? DEFAULT_PLUGIN_MANIFEST;
    if (options.hostCapabilities) this.hostCapabilities = options.hostCapabilities;
    this.leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    this.now = options.now ?? (() => Date.now());
    if (options.sessionId !== undefined) this.fixedSessionId = options.sessionId;
    if (options.hostToken !== undefined) this.fixedHostToken = options.hostToken;
    this.closeLedgerOnStop = options.closeLedgerOnStop === true;

    if (!options.agentBridge) this.agentBridge.register(new MockAgentAdapter());
  }

  // ------------------------------------------------------------- inspection

  getState(): LifecycleState {
    return this.state;
  }

  getSessionId(): string {
    return this.sessionId;
  }

  getLease(): CapabilityLease | null {
    return this.lease;
  }

  /** True while a lease is held and not past `expiresAt` (injected clock). */
  isLeaseValid(): boolean {
    return this.lease !== null && this.now() < this.lease.expiresAt;
  }

  hasCapability(capability: CapabilityId): boolean {
    return this.lease !== null && this.lease.granted.includes(capability);
  }

  // ------------------------------------------------------------- lifecycle

  /**
   * STOPPED → STARTING → ACTIVE. Validates the manifest and issues the
   * capability lease. Throws {@link InframePluginError} (`PLUGIN_MANIFEST_INVALID`
   * or `CAPABILITY_DENIED`) and stays STOPPED when validation fails. Calling
   * start() on a running or paused plugin returns the existing lease unchanged.
   * Calling start() while a previous `stop()` teardown is still in flight
   * throws `PLUGIN_STOPPING` (the teardown must be awaited first).
   */
  start(sessionId?: string): CapabilityLease {
    if (this.state === 'STOPPING') {
      throw new InframePluginError('PLUGIN_STOPPING', 'cannot start plugin while stop() teardown is still in progress');
    }
    if (this.state !== 'STOPPED') {
      if (this.lease) return this.lease;
      throw new InframePluginError('CAPABILITY_DENIED', `cannot start plugin from state ${this.state}`);
    }
    this.state = 'STARTING';
    this.stopPromise = null;
    const sid = sessionId ?? this.fixedSessionId ?? `sess_${randomBytes(16).toString('hex')}`;
    const token = this.fixedHostToken ?? `host_${randomBytes(16).toString('hex')}`;

    const validation = validateManifest(this.manifest, {
      sessionId: sid,
      hostToken: token,
      now: this.now(),
      leaseTtlMs: this.leaseTtlMs,
      ...(this.hostCapabilities ? { hostCapabilities: this.hostCapabilities } : {}),
    });
    if (!validation.ok) {
      this.state = 'STOPPED';
      throw new InframePluginError(validation.error.code, validation.error.message, validation.error.details);
    }

    this.sessionId = sid;
    this.hostToken = token;
    this.lease = validation.value.lease;
    this.triggerRouter.setPaused(false);
    this.state = 'ACTIVE';
    return this.lease;
  }

  /** ACTIVE → PAUSED: triggers and actuation stop, frames / attention / ledger state are kept. */
  pause(): void {
    if (this.state !== 'ACTIVE') return;
    this.triggerRouter.setPaused(true);
    this.state = 'PAUSED';
  }

  /** PAUSED → ACTIVE. Throws `LEASE_EXPIRED` (and stays PAUSED) when the lease ran out. */
  resume(): void {
    if (this.state !== 'PAUSED') return;
    if (!this.isLeaseValid()) {
      throw new InframePluginError('LEASE_EXPIRED', `capability lease for session ${this.sessionId} expired`);
    }
    this.triggerRouter.setPaused(false);
    this.state = 'ACTIVE';
  }

  /**
   * Scenario F teardown. Synchronously: pause triggers, close every frame,
   * reset attention, drop the lease, clear the session identifiers and enter
   * `STOPPING`. Asynchronously (awaited by the returned promise): roll back
   * every committed reversible action LIFO, then close the ledger only when
   * `closeLedgerOnStop` is enabled and the ledger is closable (e.g.
   * `SqliteLedgerStore`); finally enter `STOPPED`.
   *
   * While `STOPPING`, `start()` is rejected with `PLUGIN_STOPPING` and no
   * actuation is possible (`dispatchInput()` returns null,
   * `executeReversible()` throws `CAPABILITY_DENIED`). Idempotent: calling
   * stop() during teardown returns the same in-flight promise; calling it
   * after completion returns an already-resolved promise.
   */
  stop(): Promise<void> {
    if (this.state === 'STOPPED') return this.stopPromise ?? Promise.resolve();
    if (this.state === 'STOPPING') return this.stopPromise ?? Promise.resolve();

    this.state = 'STOPPING';
    this.triggerRouter.setPaused(true);
    this.frames.closeAll();
    this.attentionBus.reset();
    this.lease = null;
    this.sessionId = '';
    this.hostToken = '';

    // The teardown promise is created synchronously so a re-entrant stop()
    // observes it, and the state only becomes STOPPED once it settles.
    const teardown = this.runTeardown();
    this.stopPromise = teardown;
    return teardown;
  }

  private async runTeardown(): Promise<void> {
    try {
      try {
        await this.transactions.rollbackAll();
      } catch {
        // rollbackAll already isolates per-action failures; nothing else to undo here.
      }
      if (this.closeLedgerOnStop) {
        const closable = this.ledger as ClosableLedger;
        if (typeof closable.close === 'function' && closable.isClosed !== true) {
          try {
            closable.close();
          } catch {
            // Closing errors must not mask a completed teardown.
          }
        }
      }
    } finally {
      this.state = 'STOPPED';
      this.stopPromise = null;
    }
  }

  // ------------------------------------------------------------- actuation

  /**
   * Executes a reversible action through the shared `TransactionCoordinator`
   * (prepare → commit, ledger `action_exec`). Requires ACTIVE state and a
   * valid lease; otherwise throws `CAPABILITY_DENIED` / `LEASE_EXPIRED`.
   */
  async executeReversible(action: IReversibleAction, withPreview = false): Promise<TransactionRecord> {
    this.assertActing();
    return this.transactions.execute(action, withPreview);
  }

  /**
   * Rolls back every committed reversible action (LIFO) without stopping the
   * plugin. When a `stop()` teardown is in flight, waits for it to finish
   * first (teardown owns the final rollback) so it never races the ledger
   * close.
   */
  async rollbackAllActions(): Promise<Result<{ rolledBack: number }>> {
    if (this.state === 'STOPPING') {
      const pending = this.stopPromise;
      if (pending) await pending;
    }
    try {
      const report = await this.transactions.rollbackAll();
      return { ok: true, value: { rolledBack: report.succeededIds.length } };
    } catch (err) {
      return {
        ok: false,
        error: {
          code: 'CAPABILITY_DENIED',
          message: err instanceof Error ? err.message : String(err),
          recoverable: true,
        },
      };
    }
  }

  /**
   * Evaluates attention + triggers for one input snapshot and, when a trigger
   * matches, opens a frame, streams the agent reply into it and records the
   * frame in the Ledger (event + spatial recall). Returns null when the plugin
   * is not ACTIVE, the lease expired (the plugin pauses itself), or no trigger
   * matched.
   */
  async dispatchInput(
    input: InputSnapshot,
    ctx: ContextBundle,
    opts: {
      intent: string;
      viewport: { width: number; height: number };
      occupiedRects?: Rect[];
      sampledBg?: RGB;
      nowTs?: number;
    },
  ): Promise<FrameState | null> {
    if (this.state !== 'ACTIVE') return null;
    if (!this.isLeaseValid()) {
      this.pause();
      return null;
    }

    const nowTs = opts.nowTs ?? this.now();
    const attention = this.attentionBus.getState(nowTs);
    const matched = this.triggerRouter.evaluate(input, attention);
    if (matched.length === 0) return null;

    const frameId = `frame_${nowTs}_${++this.frameSeq}`;
    const placement = placeInBlankSpace(
      ctx.anchor.rect,
      { width: 320, height: 180 },
      opts.viewport,
      opts.occupiedRects ?? [],
    );
    const theme = inheritSurfaceTheme(opts.sampledBg ?? { r: 255, g: 255, b: 255 });
    const frame = this.frames.open(frameId, placement, theme, this.hostToken);

    const openEvent = this.ledger.appendEvent({
      ts: nowTs,
      sessionId: this.sessionId,
      kind: 'frame_open',
      anchorFingerprint: ctx.anchor.fingerprint,
      payload: { frameId, intent: opts.intent, side: placement.side },
    });

    try {
      await this.agentBridge.invoke(ctx, opts.intent, (ev) => {
        this.frames.applyStreamEvent(frameId, ev);
      });
    } catch (err) {
      this.frames.close(frameId);
      this.ledger.appendEvent({
        ts: this.now(),
        sessionId: this.sessionId,
        kind: 'frame_close',
        anchorFingerprint: ctx.anchor.fingerprint,
        payload: { frameId, intent: opts.intent, error: err instanceof Error ? err.message : String(err) },
      });
      throw err;
    }

    this.ledger.upsertSpatialRecall({
      anchorFingerprint: ctx.anchor.fingerprint,
      appName: ctx.app.name,
      ...(ctx.page?.url === undefined ? {} : { pageUrl: ctx.page.url }),
      lastRect: ctx.anchor.rect,
      summary: frame.text.slice(0, 120),
      lastEventId: openEvent.id,
      updatedAt: this.now(),
    });

    return frame;
  }

  private assertActing(): void {
    if (this.state !== 'ACTIVE') {
      throw new InframePluginError('CAPABILITY_DENIED', `plugin is ${this.state}; write operations require ACTIVE state`);
    }
    if (!this.isLeaseValid()) {
      this.pause();
      throw new InframePluginError('LEASE_EXPIRED', `capability lease for session ${this.sessionId} expired`);
    }
  }
}
