import { randomUUID } from 'node:crypto';
import { createServer, type Server as NodeHttpServer } from 'node:http';
import type { Readable, Writable } from 'node:stream';
import { McpServer, createMcpHandler, type McpHttpHandler } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { z } from 'zod';
import { AttentionEngine } from './attention.js';
import { OverlaySurfaceManager, parseComponentMovedData } from './overlay.js';
import { ReversibleExecutor } from './executor.js';
import { InMemoryRecallLedger, type RecallLedger } from './ledger.js';
import { SpatialObjectGraph } from './spatial.js';
import { InteractionTraceRecorder } from './trace.js';
import {
  InMemorySpatialLayerFS,
  type SpatialHostRef,
  type SpatialWorkspaceStatus,
} from './spatial-layerfs.js';
import type {
  ActionOp,
  ConfirmWriteHandler,
  InputNackEvent,
  ObserveRequest,
  ObserveResult,
  PaintOp,
  PaintImageSource,
  PermissionMode,
  Rect,

  RecallEntry,
  RecallQuery,
  ReversibleAction,
  SceneCandidate,
  TimestampMs,
  UiEvent,
  VoiceEvent,
  GazePronounBinding,
  SpeculativeLocalContext,
} from './types.js';

export type RuntimeState = 'STOPPED' | 'STARTING' | 'ACTIVE' | 'PAUSED' | 'STOPPING';

/** Compact paint acknowledgement for hot-path callers (issue #93/#105). */
export interface PaintAck {
  readonly ok: true;
  readonly op: PaintOp['op'];
  readonly paintId?: string;
}

/**
 * Strict loopback validation for local MCP Streamable HTTP bridges.
 * Explicitly validates 4 IPv4 octets in 127.0.0.0/8 so domains like `127.evil.com`
 * are rejected.
 */
/** Strict dotted-quad IPv4 loopback validation: exactly 4 decimal octets in 127.0.0.0/8. */
export function isStrictIPv4LoopbackHost(hostname: string): boolean {
  const parts = hostname.trim().split('.');
  if (parts.length !== 4 || parts[0] !== '127') return false;
  return parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false;
    const n = Number(part);
    return n >= 0 && n <= 255;
  });
}

export function isStrictLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase();
  if (h === 'localhost' || h === '::1' || h === '[::1]') return true;
  return isStrictIPv4LoopbackHost(h);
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
  readonly ledger?: RecallLedger;
  /** If true, `stop()` closes the provided ledger; defaults to false for externally owned ledgers. */
  readonly ownsLedger?: boolean;
  readonly spatialLayerFS?: InMemorySpatialLayerFS;
  readonly ownsSpatialLayerFS?: boolean;
}

/**
 * Unified Inframe v2 Runtime exposing the 4 universal primitives (`observe`, `paint`,
 * `act`, `recall`) to any Agent via MCP / ACP.
 */
export class InframeRuntime {
  readonly attention = new AttentionEngine();
  readonly overlay = new OverlaySurfaceManager();
  private readonly overlayEvictionWired = (() => {
    // TTL-expired overlay cards must leave the spatial object graph too —
    // otherwise ghost nodes keep polluting relations and growing the O(N^2)
    // matrix (issue #85).
    this.overlay.onEvict((surfaceId) => this.spatialObjects.evictOverlaySurface(surfaceId));
    return true;
  })();
  readonly executor: ReversibleExecutor;
  readonly ledger: RecallLedger;
  readonly spatialObjects = new SpatialObjectGraph();
  readonly spatialLayerFS: InMemorySpatialLayerFS;
  readonly traces = new InteractionTraceRecorder();

  private readonly ownsLedger: boolean;
  private readonly ownsSpatialLayerFS: boolean;
  private readonly activeSpatialBranches = new Map<string, string>();
  private readonly spatialHostByPaintId = new Map<string, SpatialHostRef>();
  private readonly spatialHwndByHostKey = new Map<string, number>();
  private readonly inputNacks: InputNackEvent[] = [];
  private readonly voiceEvents: VoiceEvent[] = [];
  /** Monotonic voice-event sequence (issue #95/#106): wall-clock/emitted stamps can
   * repeat or jump backwards, making `waitForVoiceEvent` wake spuriously or hang. */
  private voiceEventSeq = 0;
  private readonly voiceEventListeners = new Set<() => void>();
  private readonly uiEvents: UiEvent[] = [];
  private readonly uiEventListeners = new Set<() => void>();
  private sceneCandidates: readonly SceneCandidate[] = [];
  private visualSamples: readonly import('./types.js').VisualSample[] = [];
  private speculativeContext: SpeculativeLocalContext | undefined;
  private state: RuntimeState = 'STOPPED';
  private sessionToken: string | null = null;
  private spatialOverlayListener: ((op: PaintOp) => void | Promise<void>) | null = null;
  private spatialOverlaySyncChain: Promise<void> = Promise.resolve();

  constructor(options: InframeRuntimeOptions = {}) {
    this.executor = new ReversibleExecutor({
      permissionMode: options.permissionMode ?? 'confirm_writes',
      onConfirmWrite: options.onConfirmWrite,
    });
    this.ledger = options.ledger ?? new InMemoryRecallLedger();
    this.ownsLedger = options.ownsLedger ?? options.ledger === undefined;
    this.spatialLayerFS = options.spatialLayerFS ?? new InMemorySpatialLayerFS();
    this.ownsSpatialLayerFS = options.ownsSpatialLayerFS ?? options.spatialLayerFS === undefined;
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
      if (this.ownsSpatialLayerFS) {
        this.spatialLayerFS.close();
      }
    } finally {
      this.sessionToken = null;
      this.state = 'STOPPED';
    }
  }

  /** Replace the current native scene candidate snapshot used when callers do not pass explicit candidates. */
  ingestSceneCandidates(candidates: readonly SceneCandidate[], hwnd?: number): void {
    this.sceneCandidates = [...candidates];
    this.spatialObjects.updateFromCandidates(candidates, Date.now(), hwnd);
  }

  /** Cache daemon-side paper/background measurements for adaptive rendering decisions. */
  ingestVisualSamples(samples: readonly import('./types.js').VisualSample[]): void {
    this.visualSamples = [...samples];
  }


  /** Cache speculative local-only context warmed after gaze dwell; no model/API tokens are involved. */
  ingestSpeculativeContext(context: SpeculativeLocalContext): void {
    this.speculativeContext = context;
  }

  private resolveGazePronouns(
    trail: ReadonlyArray<{ x: number; y: number; confidence: number; ts: TimestampMs }>,
    candidates: readonly SceneCandidate[],
  ): readonly GazePronounBinding[] {
    if (trail.length === 0) return [];
    // Leaf-first (issue #95/#103): a gaze point inside both a container (window/panel)
    // and its child control must resolve to the smallest-area leaf, not whichever
    // candidate happens to be listed first (usually the top-level window).
    const ordered = candidates.length <= 1
      ? candidates
      : candidates
          .map((candidate, index) => ({ candidate, index, area: Math.max(0, candidate.box.width) * Math.max(0, candidate.box.height) }))
          .sort((a, b) => a.area - b.area || a.index - b.index)
          .map((entry) => entry.candidate);
    const stats = new Map<string, { candidate: SceneCandidate; lastGazeTs: TimestampMs; sampleCount: number }>();
    for (const sample of trail) {
      const hit = ordered.find((candidate) =>
        sample.x >= candidate.box.x &&
        sample.x <= candidate.box.x + candidate.box.width &&
        sample.y >= candidate.box.y &&
        sample.y <= candidate.box.y + candidate.box.height);
      if (!hit) continue;
      const existing = stats.get(hit.id);
      if (existing) {
        existing.lastGazeTs = Math.max(existing.lastGazeTs, sample.ts);
        existing.sampleCount += 1;
      } else {
        stats.set(hit.id, { candidate: hit, lastGazeTs: sample.ts, sampleCount: 1 });
      }
    }
    const ranked = [...stats.values()].sort((a, b) => b.lastGazeTs - a.lastGazeTs || b.sampleCount - a.sampleCount).slice(0, 3);
    return ranked.map((entry, index) => ({
      pronoun: (index === 0 ? '$1' : index === 1 ? '$2' : '$3') as '$1' | '$2' | '$3',
      candidateId: entry.candidate.id,
      label: entry.candidate.label,
      box: entry.candidate.box,
      lastGazeTs: entry.lastGazeTs,
      sampleCount: entry.sampleCount,
    }));
  }

  assertActive(): void {
    if (this.state !== 'ACTIVE') {
      throw new Error(`InframeRuntime is not ACTIVE (current state: ${this.state})`);
    }
  }

  private spatialHostForPaint(op: PaintOp): SpatialHostRef {
    const targetId = op.op === 'clear_all' ? undefined : ('id' in op ? op.id : op.streamId);
    const anchor = (op.op === 'upsert' || op.op === 'begin') ? op.anchor : undefined;
    if (anchor && targetId) {
      // A caller/native-supplied content or URL fingerprint is more immutable than a
      // title-derived host key and therefore takes precedence for Spatial LayerFS identity.
      const hostKey = anchor.documentHash
        ? `hash:${anchor.documentHash}`
        : anchor.hostKey ?? `hwnd:${anchor.hwnd}`;
      const host = {
        hostKey,
        ...(anchor.documentHash ? { fingerprint: anchor.documentHash } : {}),
        hwnd: anchor.hwnd,
      };
      this.noteSpatialHostHwnd(hostKey, anchor.hwnd);
      this.spatialHostByPaintId.set(targetId, host);
      return host;
    }
    if (targetId) {
      const existing = this.spatialHostByPaintId.get(targetId);
      if (existing) {
        if (op.op === 'remove' || op.op === 'cancelled') this.spatialHostByPaintId.delete(targetId);
        return existing;
      }
      const targetHostKey = op.op === 'upsert' || op.op === 'begin' || op.op === 'delta' || op.op === 'ready'
        ? op.semantics?.targetHostKey
        : undefined;
      if (targetHostKey) {
        const host = { hostKey: targetHostKey };
        this.spatialHostByPaintId.set(targetId, host);
        return host;
      }
    }
    return { hostKey: 'screen' };
  }

  private spatialBranch(hostKey: string): string {
    return this.activeSpatialBranches.get(hostKey) ?? 'main';
  }

  /** Registers the platform overlay sink used only for runtime-initiated Spatial LayerFS
   * restoration/rewind operations. Ordinary model paints already flow through the MCP paintSink;
   * this listener closes the gap for branch mounts and rewinds, which mutate overlay state inside
   * the runtime rather than arriving as new external paint calls.
   */
  setSpatialOverlayListener(listener: ((op: PaintOp) => void | Promise<void>) | null): void {
    this.spatialOverlayListener = listener;
  }

  /** Waits for Spatial LayerFS overlay restoration ops queued so far to reach the native sink. */
  async flushSpatialOverlaySync(): Promise<void> {
    await this.spatialOverlaySyncChain;
  }

  /** Records the live OS window currently hosting a stable semantic document/workspace. */
  noteSpatialHostHwnd(hostKey: string, hwnd: number): void {
    if (!hostKey || !Number.isFinite(hwnd) || hwnd <= 0) return;
    this.spatialHwndByHostKey.set(hostKey, Math.trunc(hwnd));
  }

  activeSpatialBranch(hostKey: string): string {
    return this.spatialBranch(hostKey);
  }

  private queueSpatialOverlayOp(op: PaintOp): void {
    const listener = this.spatialOverlayListener;
    if (!listener) return;
    this.spatialOverlaySyncChain = this.spatialOverlaySyncChain
      .then(() => listener(op))
      .catch(() => {});
  }

  private applyOverlayUntracked(op: PaintOp, nowTs = Date.now()): void {
    this.overlay.applyFast(op, nowTs);
    const materialized = op.op === 'clear_all'
      ? undefined
      : this.overlay.get('id' in op ? op.id : op.streamId);
    this.spatialObjects.updateFromPaint(op, nowTs, materialized);
    this.queueSpatialOverlayOp(op);
  }

  private rebindSpatialEntryOp(hostKey: string, op: PaintOp, liveHwnd?: number): PaintOp {
    const hwnd = liveHwnd ?? this.spatialHwndByHostKey.get(hostKey);
    if (!hwnd || (op.op !== 'upsert' && op.op !== 'begin') || !op.anchor || op.anchor.hwnd === hwnd) {
      return op;
    }
    return {
      ...op,
      anchor: {
        ...op.anchor,
        hwnd,
        hostKey,
      },
    };
  }

  private syncSpatialWorkspace(status: SpatialWorkspaceStatus, nowTs = Date.now(), liveHwnd?: number): void {
    for (const entry of status.entries) {
      this.applyOverlayUntracked(this.rebindSpatialEntryOp(status.hostKey, entry.op, liveHwnd), nowTs);
      // Register restored entries with their owning host (issue #77): without this a
      // later `remove` falls back to hostKey 'screen' and the card survives forever in
      // the document's real workspace as a zombie that resurrects on every remount.
      this.spatialHostByPaintId.set(entry.entryId, {
        hostKey: status.hostKey,
        ...(liveHwnd !== undefined ? { hwnd: liveHwnd } : {}),
      });
    }
  }

  mountSpatialWorkspace(host: SpatialHostRef, branch?: string, nowTs = Date.now()): SpatialWorkspaceStatus {
    const currentBranch = this.spatialBranch(host.hostKey);
    const selectedBranch = branch ?? currentBranch;
    if (selectedBranch !== currentBranch) {
      const previous = this.spatialLayerFS.status(host.hostKey, currentBranch);
      for (const entry of previous?.entries ?? []) {
        this.applyOverlayUntracked({ op: 'remove', id: entry.entryId }, nowTs);
      }
    }
    this.activeSpatialBranches.set(host.hostKey, selectedBranch);
    if (host.hwnd) this.noteSpatialHostHwnd(host.hostKey, host.hwnd);
    const status = this.spatialLayerFS.mount(host, selectedBranch, nowTs);
    this.syncSpatialWorkspace(status, nowTs, host.hwnd);
    return status;
  }

  commitSpatialWorkspace(hostKey = 'screen', branch?: string, label = 'spatial commit', nowTs = Date.now()) {
    const selectedBranch = branch ?? this.spatialBranch(hostKey);
    return this.spatialLayerFS.commit(hostKey, selectedBranch, label, nowTs);
  }

  rewindSpatialWorkspace(hostKey = 'screen', branch?: string, steps = 1, nowTs = Date.now()): boolean {
    const selectedBranch = branch ?? this.spatialBranch(hostKey);
    const before = this.spatialLayerFS.status(hostKey, selectedBranch);
    const changed = this.spatialLayerFS.rewind(hostKey, selectedBranch, steps);
    if (!changed) return false;
    const after = this.spatialLayerFS.status(hostKey, selectedBranch);
    const afterIds = new Set((after?.entries ?? []).map((entry) => entry.entryId));
    for (const entry of before?.entries ?? []) {
      if (!afterIds.has(entry.entryId)) {
        this.applyOverlayUntracked({ op: 'remove', id: entry.entryId }, nowTs);
      }
    }
    if (after) this.syncSpatialWorkspace(after, nowTs);
    return true;
  }

  branchSpatialWorkspace(hostKey = 'screen', fromBranch?: string, toBranch = 'branch'): boolean {
    const source = fromBranch ?? this.spatialBranch(hostKey);
    const changed = this.spatialLayerFS.branch(hostKey, source, toBranch);
    if (changed) {
      this.activeSpatialBranches.set(hostKey, toBranch);
      this.mountSpatialWorkspace({ hostKey }, toBranch);
    }
    return changed;
  }

  updateSpatialStateOptimistic(
    hostKey = 'screen',
    branch: string | undefined,
    state: unknown,
    expectedVersion: number,
    nowTs = Date.now(),
  ) {
    return this.spatialLayerFS.updateStateOptimistic(
      hostKey,
      branch ?? this.spatialBranch(hostKey),
      state,
      expectedVersion,
      nowTs,
    );
  }

  putSpatialHistoryBlob(kind: string, payload: unknown, nowTs = Date.now()) {
    return this.spatialLayerFS.putHistoryBlob(kind, payload, nowTs);
  }

  ingestInputNacks(events: readonly InputNackEvent[]): void {
    this.inputNacks.push(...events);
    if (this.inputNacks.length > 64) this.inputNacks.splice(0, this.inputNacks.length - 64);
  }

  ingestVoiceEvents(events: readonly VoiceEvent[]): void {
    this.voiceEvents.push(...events);
    if (this.voiceEvents.length > 128) this.voiceEvents.splice(0, this.voiceEvents.length - 128);
    if (events.length > 0) {
      this.voiceEventSeq += events.length;
      for (const listener of [...this.voiceEventListeners]) listener();
    }
  }

  /** Monotonic voice-event watermark for `waitForVoiceEvent` (issue #95/#106). */
  latestVoiceEventStamp(): number {
    return this.voiceEventSeq;
  }

  latestVoiceEventSeq(): number {
    return this.voiceEventSeq;
  }

  /** UI interaction events from interactive overlay content (quiz answers, chip expands,
   * dismissals). The L1 WebView2 composition layer is the eventual producer; the contract
   * lands first so agents can already long-poll the channel (issue #70). */
  private uiEventSeq = 0;

  ingestUiEvents(events: readonly UiEvent[]): void {
    this.uiEvents.push(...events);
    if (this.uiEvents.length > 128) this.uiEvents.splice(0, this.uiEvents.length - 128);
    // Live Surface persistence (issue #91 gap 4): final interaction state rides the
    // debounced release event — it must survive the 30s in-memory ring so a later
    // recall can rehydrate the exact parametric state the user left behind.
    for (const event of events) {
      const name = (event as { event?: string }).event ?? '';
      if (name === 'liveSurface.state' || name === 'liveSurface.dissolved') {
        const id = (event as { id?: string }).id ?? 'unknown';
        this.ledger.append({
          ts: event.tsMs || Date.now(),
          kind: 'observe',
          text: `liveSurface:${id} ${name} ${JSON.stringify(event).slice(0, 2000)}`,
        });
      }
      if (event.action === 'component_moved' || name === 'component_moved') {
        this.applyComponentMovedEvent(event);
      }
    }
    if (events.length > 0) {
      // Monotonic ingestion sequence (issue #77): wall-clock tsMs can repeat within the
      // same millisecond or jump backwards on clock adjustments, silently losing events
      // in after-stamp comparisons. The internal wait contract uses this counter instead.
      this.uiEventSeq += events.length;
      for (const listener of [...this.uiEventListeners]) listener();
    }
  }

  latestUiEventSeq(): number {
    return this.uiEventSeq;
  }

  /**
   * Persist a completed component drag (issue #99). The native overlay shifts its
   * own anchor first and echoes the enriched `component_moved` event; runtime must
   * adopt the same rect + anchor in the overlay manager and the Spatial LayerFS
   * workspace, otherwise a later observe/restore/scroll would snap back to the
   * pre-drag position. The event itself stays in `uiEvents` (observe + waiters) so
   * the host page's hit-region refresh / interaction path is unaffected.
   */
  private applyComponentMovedEvent(event: UiEvent): void {
    const payload = parseComponentMovedData(event.data);
    if (!payload) return;
    const id = event.cardId || payload.id || '';
    if (!id) return;
    const moved = this.overlay.moveComponent(id, payload.dx, payload.dy, payload.rect, payload.anchor);
    if (!moved) return;
    const nowTs = Number.isFinite(event.tsMs) && event.tsMs > 0 ? event.tsMs : Date.now();
    this.spatialObjects.updateFromPaint(moved, nowTs, moved);
    if (!id.startsWith('l0:')) {
      const host = this.spatialHostByPaintId.get(id) ?? this.spatialHostForPaint(moved);
      this.spatialLayerFS.applyFast(host, moved, this.spatialBranch(host.hostKey), nowTs);
    }
  }

  latestUiEventStamp(): number {
    return this.uiEvents.reduce((latest, event) => Math.max(latest, event.tsMs), 0);
  }

  waitForUiEvent(afterSeq: number, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    if (this.latestUiEventSeq() > afterSeq) return Promise.resolve(true);
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (value: boolean) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.uiEventListeners.delete(listener);
        resolve(value);
      };
      const listener = () => {
        if (this.latestUiEventSeq() > afterSeq) finish(true);
      };
      const onAbort = () => finish(false);
      this.uiEventListeners.add(listener);
      signal?.addEventListener('abort', onAbort);
      timer = setTimeout(() => finish(false), timeoutMs);
    });
  }

  waitForVoiceEvent(afterSeq: number, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    if (this.latestVoiceEventSeq() > afterSeq) return Promise.resolve(true);
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (value: boolean) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.voiceEventListeners.delete(listener);
        resolve(value);
      };
      const listener = () => {
        if (this.latestVoiceEventSeq() > afterSeq) finish(true);
      };
      const onAbort = () => finish(false);
      this.voiceEventListeners.add(listener);
      signal?.addEventListener('abort', onAbort);
      timer = setTimeout(() => finish(false), timeoutMs);
    });
  }

  /** Primitive 1: `inframe.observe` */
  observe(req: ObserveRequest = {}, nowTs = Date.now()): ObserveResult {
    this.assertActive();
    if (req.intent) {
      this.attention.bindUtterance(req.intent, req.spokenTs ?? nowTs);
    }
    const candidates = req.candidates ?? this.sceneCandidates;
    const focus = this.attention.resolveFocus(nowTs, candidates);
    // One shared gaze trail per observe (issue #95/#103): priming, pronouns and
    // cognitive-blockage detection all read the same ring snapshot instead of
    // scanning/materializing the signal buffer three times.
    const gazeTrail = this.attention.gazeTrail(5_000, nowTs);
    const blockage = this.attention.detectCognitiveBlockage(nowTs, gazeTrail);
    if (req.intent) {
      this.ledger.append({
        ts: nowTs,
        kind: 'observe',
        text: req.intent,
        ...(focus.resolvedCandidate ? { region: focus.resolvedCandidate.box } : {}),
      });
    }
    const sinceTs = req.sinceTs;
    const since = <T>(items: readonly T[], tsOf: (item: T) => number): T[] =>
      sinceTs === undefined ? [...items] : items.filter((item) => tsOf(item) >= sinceTs);
    const overlays = sinceTs === undefined
      ? [...this.overlay.listActive(nowTs)]
      : this.overlay.listActive(nowTs).filter((op) => (op.createdAt ?? 0) >= sinceTs);
    const voiceWindow = this.voiceEvents.filter((event) => nowTs - event.endMs <= 10_000);
    return {
      ts: nowTs,
      focus,
      ...(req.intent ? { intent: req.intent } : {}),
      activeOverlays: req.includeOverlays === false ? [] : overlays,
      recentSignalsCount: this.attention.recentSignalsCount,
      inputNacks: since(this.inputNacks.filter((event) => nowTs - event.tsMs <= 5_000), (event) => event.tsMs),
      voiceEvents: since(voiceWindow, (event) => event.emittedTsMs ?? event.endMs),
      uiEvents: since(this.uiEvents.filter((event) => nowTs - event.tsMs <= 30_000), (event) => event.tsMs),
      ...(since(voiceWindow.filter((event) => event.kind === 'transcript'), (event) => event.emittedTsMs ?? event.endMs).at(-1)
        ? { latestUtterance: since(voiceWindow.filter((event) => event.kind === 'transcript'), (event) => event.emittedTsMs ?? event.endMs).at(-1) }
        : {}),
      latencyTraces: since(this.traces.listRecent(8), (trace) => trace.updatedTs),
      spatialObjects: req.includeSpatialObjects === false
        ? []
        : since(this.spatialObjects.listActive(nowTs), (object) => object.lastSeenTs),
      visualSamples: this.visualSamples,
      // Token-lean default (issue #77): dumping every workspace's full entry list into
      // each observe call scales linearly with usage and explodes agent context cost.
      // Summaries carry the state needed for most decisions; full entries are opt-in.
      spatialWorkspaces: req.includeWorkspaces === true
        ? this.spatialLayerFS.listStatuses()
        : this.spatialLayerFS.listStatusSummaries(),
      gazePronouns: this.resolveGazePronouns(gazeTrail, candidates),
      cognitiveBlockage: {
        detected: blockage.detected,
        regressionSaccades: blockage.regressionSaccades,
        dwellMs: blockage.dwellMs,
        hint: blockage.detected ? '这里可能需要一点提示' : '',
        expiresTs: nowTs + 1_000,
      },
      ...(this.speculativeContext && nowTs - this.speculativeContext.warmedTs <= 2_000
        ? { speculativeContext: this.speculativeContext }
        : {}),
    };
  }

  /** Primitive 2: `inframe.paint` */
  paint(op: PaintOp, nowTs = Date.now()): readonly PaintOp[] {
    this.applyPaint(op, nowTs);
    return this.overlay.listActive(nowTs);
  }

  /** Hot-path paint: applies via zero-copy overlay/layerfs paths and returns a compact
   * ack instead of re-serializing the full active overlay set (issue #93/#105). */
  paintFast(op: PaintOp, nowTs = Date.now()): PaintAck {
    const targetId = this.applyPaint(op, nowTs);
    return {
      ok: true,
      op: op.op,
      ...(targetId !== undefined ? { paintId: targetId } : {}),
    };
  }

  private applyPaint(op: PaintOp, nowTs: number): string | undefined {
    this.assertActive();
    this.overlay.applyFast(op, nowTs);
    const targetId = op.op === 'clear_all' ? undefined : ('id' in op ? op.id : op.streamId);
    const materialized = targetId ? this.overlay.get(targetId) : undefined;
    this.spatialObjects.updateFromPaint(op, nowTs, materialized);
    const isL0 = targetId?.startsWith('l0:') === true;
    if (!isL0) {
      if (op.op === 'clear_all') {
        for (const status of this.spatialLayerFS.listStatusSummaries()) {
          this.spatialLayerFS.applyFast({ hostKey: status.hostKey }, op, status.branch, nowTs);
        }
      } else if (op.op === 'upsert' || op.op === 'remove') {
        const host = this.spatialHostForPaint(op);
        this.spatialLayerFS.applyFast(host, op, this.spatialBranch(host.hostKey), nowTs);
      } else if (op.op === 'ready' && materialized) {
        // A stream is ephemeral while tokens are arriving; only the ready snapshot
        // enters durable Spatial LayerFS history.
        const host = this.spatialHostForPaint(materialized);
        this.spatialLayerFS.applyFast(host, materialized, this.spatialBranch(host.hostKey), nowTs);
      }
    }
    return targetId;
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

  /**
   * PDF text-layer direct ingestion (issue #89 P2): exact document text lands in
   * the recall ledger once per document — OCR never reaches this fidelity.
   */
  recordDocumentText(hostKey: string, text: string, nowTs = Date.now()): void {
    this.assertActive();
    const trimmed = text.replace(/\s+/g, ' ').trim();
    if (trimmed.length === 0) return;
    this.ledger.append({
      ts: nowTs,
      kind: 'observe',
      text: `document:${hostKey} ${trimmed.slice(0, 8000)}`,
    });
  }

  /** Primitive 4: `inframe.recall` */
  recall(query: RecallQuery): readonly RecallEntry[] {
    this.assertActive();
    if (query.kind === 'spatial_workspace' || query.kind === 'spatial_branch') {
      const needle = query.text?.toLowerCase();
      return this.spatialLayerFS.listStatuses()
        .filter((status) => !needle || status.hostKey.toLowerCase().includes(needle) || status.branch.toLowerCase().includes(needle))
        .slice(0, query.limit ?? 100)
        .map((status, index) => ({
          id: index + 1,
          ts: Date.now(),
          kind: query.kind!,
          text: `${status.hostKey}/${status.branch}`,
          metadata: status as unknown as Record<string, unknown>,
        }));
    }
    if (query.kind === 'spatial_commit') {
      const needle = query.text?.toLowerCase();
      return this.spatialLayerFS.listCommits()
        .filter((commit) => !needle || commit.hostKey.toLowerCase().includes(needle) || commit.branch.toLowerCase().includes(needle) || commit.label.toLowerCase().includes(needle))
        .slice(0, query.limit ?? 100)
        .map((commit, index) => ({
          id: index + 1,
          ts: commit.createdTs,
          kind: 'spatial_commit',
          text: `${commit.hostKey}/${commit.branch}: ${commit.label}`,
          metadata: commit as unknown as Record<string, unknown>,
        }));
    }
    if (query.kind === 'latency_trace') {
      return this.traces.listRecent(query.limit ?? 32).map((trace, index) => ({
        id: index + 1,
        ts: trace.updatedTs,
        kind: 'latency_trace',
        text: `${trace.traceId}: frame ${trace.frameSeq}`,
        metadata: trace as unknown as Record<string, unknown>,
      }));
    }
    if (query.kind === 'spatial_history') {
      const page = this.spatialLayerFS.listHistoryBlobs(query.text || undefined, query.offset ?? 0, query.limit ?? 50);
      return page.entries.map((entry, index) => ({
        id: (query.offset ?? 0) + index + 1,
        ts: entry.createdTs,
        kind: 'spatial_history',
        text: `${entry.kind}:${entry.blobHash}`,
        metadata: {
          ...entry,
          ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}),
        },
      }));
    }
    if (query.kind === 'spatial_history_blob') {
      const blobHash = query.text ?? '';
      const payload = this.spatialLayerFS.getHistoryBlob(blobHash);
      return payload === undefined ? [] : [{
        id: 1,
        ts: Date.now(),
        kind: 'spatial_history_blob',
        text: blobHash,
        metadata: { payload },
      }];
    }
    if (query.kind === 'spatial_object') {
      const needle = query.text?.toLowerCase();
      return this.spatialObjects.listActive(query.untilTs ?? Date.now())
        .filter((object) => !needle || object.label.toLowerCase().includes(needle) || object.objectId.toLowerCase().includes(needle))
        .filter((object) => (query.sinceTs ?? 0) <= object.lastSeenTs)
        .slice(0, query.limit ?? 100)
        .map((object) => {
          let numericId = 0;
          for (const char of object.objectId) numericId = (numericId * 31 + char.charCodeAt(0)) | 0;
          return {
            id: Math.abs(numericId),
            ts: object.lastSeenTs,
            kind: object.kind,
            text: object.label,
            region: object.box,
            metadata: object as unknown as Record<string, unknown>,
          };
        });
    }
    return this.ledger.query(query);
  }
}


// MCP transport layer lives in mcp-transport.ts (issue #62 god-file split);
// re-exported here so existing `./bridge.js` import sites keep working.
export * from './mcp-transport.js';
