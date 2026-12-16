import { randomUUID } from 'node:crypto';
import { createServer, type Server as NodeHttpServer } from 'node:http';
import type { Readable, Writable } from 'node:stream';
import { McpServer, createMcpHandler, type McpHttpHandler } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { z } from 'zod';
import { AttentionEngine } from './attention.js';
import { OverlaySurfaceManager } from './overlay.js';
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
  VoiceEvent,
  GazePronounBinding,
  SpeculativeLocalContext,
} from './types.js';

export type RuntimeState = 'STOPPED' | 'STARTING' | 'ACTIVE' | 'PAUSED' | 'STOPPING';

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
  ingestSceneCandidates(candidates: readonly SceneCandidate[]): void {
    this.sceneCandidates = [...candidates];
    this.spatialObjects.updateFromCandidates(candidates);
  }

  /** Cache daemon-side paper/background measurements for adaptive rendering decisions. */
  ingestVisualSamples(samples: readonly import('./types.js').VisualSample[]): void {
    this.visualSamples = [...samples];
  }


  /** Cache speculative local-only context warmed after gaze dwell; no model/API tokens are involved. */
  ingestSpeculativeContext(context: SpeculativeLocalContext): void {
    this.speculativeContext = context;
  }

  private resolveGazePronouns(nowTs: TimestampMs, candidates: readonly SceneCandidate[]): readonly GazePronounBinding[] {
    const trail = this.attention.gazeTrail(5_000, nowTs);
    if (trail.length === 0) return [];
    const stats = new Map<string, { candidate: SceneCandidate; lastGazeTs: TimestampMs; sampleCount: number }>();
    for (const sample of trail) {
      const hit = candidates.find((candidate) =>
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

  private assertActive(): void {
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
    this.overlay.apply(op, nowTs);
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
  }

  latestVoiceEventStamp(): number {
    return this.voiceEvents.reduce((latest, event) => Math.max(latest, event.emittedTsMs ?? event.endMs), 0);
  }

  /** Primitive 1: `inframe.observe` */
  observe(req: ObserveRequest = {}, nowTs = Date.now()): ObserveResult {
    this.assertActive();
    if (req.intent) {
      this.attention.bindUtterance(req.intent, req.spokenTs ?? nowTs);
    }
    const candidates = req.candidates ?? this.sceneCandidates;
    const focus = this.attention.resolveFocus(nowTs, candidates);
    const blockage = this.attention.detectCognitiveBlockage(nowTs);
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
      ...(since(voiceWindow.filter((event) => event.kind === 'transcript'), (event) => event.emittedTsMs ?? event.endMs).at(-1)
        ? { latestUtterance: since(voiceWindow.filter((event) => event.kind === 'transcript'), (event) => event.emittedTsMs ?? event.endMs).at(-1) }
        : {}),
      latencyTraces: since(this.traces.listRecent(8), (trace) => trace.updatedTs),
      spatialObjects: req.includeSpatialObjects === false
        ? []
        : since(this.spatialObjects.listActive(nowTs), (object) => object.firstSeenTs),
      visualSamples: this.visualSamples,
      spatialWorkspaces: this.spatialLayerFS.listStatuses(),
      gazePronouns: this.resolveGazePronouns(nowTs, candidates),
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
    this.assertActive();
    const active = this.overlay.apply(op, nowTs);
    const targetId = op.op === 'clear_all' ? undefined : ('id' in op ? op.id : op.streamId);
    const materialized = targetId ? this.overlay.get(targetId) : undefined;
    this.spatialObjects.updateFromPaint(op, nowTs, materialized);
    const isL0 = targetId?.startsWith('l0:') === true;
    if (!isL0) {
      if (op.op === 'clear_all') {
        for (const status of this.spatialLayerFS.listStatuses()) {
          this.spatialLayerFS.apply({ hostKey: status.hostKey }, op, status.branch, nowTs);
        }
      } else if (op.op === 'upsert' || op.op === 'remove') {
        const host = this.spatialHostForPaint(op);
        this.spatialLayerFS.apply(host, op, this.spatialBranch(host.hostKey), nowTs);
      } else if (op.op === 'ready' && materialized) {
        // A stream is ephemeral while tokens are arriving; only the ready snapshot
        // enters durable Spatial LayerFS history.
        const host = this.spatialHostForPaint(materialized);
        this.spatialLayerFS.apply(host, materialized, this.spatialBranch(host.hostKey), nowTs);
      }
    }
    return active;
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

export const UNIVERSAL_MCP_TOOL_NAMES = [
  'inframe.observe',
  'inframe.paint',
  'inframe.act',
  'inframe.recall',
] as const;

/** Validates a dotted-quad IPv4 loopback `host[:port]` authority without DNS or userinfo parsing. */
export function isStrictIPv4LoopbackAuthority(authority: string): boolean {
  const value = authority.trim();
  if (!value || /[\s@\\[\]%]/.test(value)) return false;
  const match = /^([^:]+)(?::(\d{1,5}))?$/.exec(value);
  if (!match) return false;
  const [, host, portText] = match;
  if (!host || !isStrictIPv4LoopbackHost(host)) return false;
  if (portText !== undefined) {
    const port = Number(portText);
    if (!Number.isInteger(port) || port < 0 || port > 65535) return false;
  }
  return true;
}

/**
 * Origin validation for the Streamable HTTP bridge. Unlike the generic loopback
 * helper above, this intentionally accepts only literal dotted-quad IPv4 loopback
 * authorities; `localhost`, IPv6, userinfo, and DNS names are rejected.
 */
export function isAllowedStrictIPv4LoopbackOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return true; // Non-browser stdio/CLI clients omit Origin
  const match = /^https?:\/\/([^/?#]+)/i.exec(originHeader.trim());
  if (!match?.[1]) return false;
  return isStrictIPv4LoopbackAuthority(match[1]);
}

/** JSON-shaped driver used by MCP clients, which cannot pass function closures over the wire. */
export interface RuntimeActionDriver {
  prepare(op: ActionOp): Promise<unknown> | unknown;
  preview?(op: ActionOp, state: unknown): Promise<void> | void;
  commit(op: ActionOp, state: unknown): Promise<void> | void;
  rollback(op: ActionOp, state: unknown): Promise<void> | void;
}

export function createDriverBackedAction(op: ActionOp, driver: RuntimeActionDriver): ReversibleAction {
  let state: unknown;
  return {
    op,
    prepare: async () => {
      state = await driver.prepare(op);
    },
    ...(driver.preview
      ? {
          preview: async () => {
            await driver.preview!(op, state);
          },
        }
      : {}),
    commit: async () => {
      await driver.commit(op, state);
    },
    rollback: async () => {
      await driver.rollback(op, state);
    },
  };
}

export class UnsupportedRuntimeActionDriver implements RuntimeActionDriver {
  prepare(op: ActionOp): never {
    throw new Error(`No RuntimeActionDriver is configured for action kind "${op.kind}"`);
  }
  commit(): void {}
  rollback(): void {}
}

const pointSchema = z.object({ x: z.number(), y: z.number() }).strict();
const rectSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
}).strict();

const sceneCandidateSchema = z.object({
  id: z.string().min(1),
  kind: z.string().min(1),
  label: z.string(),
  box: rectSchema,
  text: z.string().optional(),
  prior: z.number().optional(),
}).strict();

const fixationSchema = z.object({
  cx: z.number(),
  cy: z.number(),
  startTs: z.number(),
  endTs: z.number(),
  durationMs: z.number(),
  confidence: z.number(),
}).strict();

const deicticRefSchema = z.object({
  phrase: z.string(),
  spokenTs: z.number(),
  targetPoint: pointSchema,
  fixation: fixationSchema.optional(),
}).strict();

const observeInputSchema = z.object({
  intent: z.string().min(1).optional(),
  spokenTs: z.number().nonnegative().optional(),
  candidates: z.array(sceneCandidateSchema).max(512).optional(),
  includeRecentMs: z.number().positive().optional(),
  waitForVoiceMs: z.number().positive().max(30_000).optional(),
  sinceTs: z.number().nonnegative().optional(),
  includeOverlays: z.boolean().optional(),
  includeSpatialObjects: z.boolean().optional(),
}).strict();

const observeOutputSchema = z.object({
  ts: z.number(),
  focus: z.object({
    ts: z.number(),
    pointer: pointSchema.nullable(),
    selection: pointSchema.nullable(),
    gaze: z.object({
      x: z.number(),
      y: z.number(),
      confidence: z.number(),
      sigmaPx: z.number(),
      dwellMs: z.number(),
    }).strict().nullable(),
    resolvedCandidate: sceneCandidateSchema.nullable(),
    deicticRefs: z.array(deicticRefSchema),
  }).strict(),
  intent: z.string().optional(),
  activeOverlays: z.array(z.unknown()),
  recentSignalsCount: z.number(),
  inputNacks: z.array(z.object({
    seq: z.number(),
    tsMs: z.number(),
    kind: z.string(),
    reason: z.string(),
  }).strict()).optional(),
  voiceEvents: z.array(z.object({
    text: z.string(),
    kind: z.string(),
    startMs: z.number(),
    endMs: z.number(),
    isFinal: z.boolean(),
    emittedTsMs: z.number().optional(),
    endToEmitMs: z.number().optional(),
    vadEndToEmitMs: z.number().optional(),
  }).strict()).optional(),
  latestUtterance: z.object({
    text: z.string(),
    kind: z.string(),
    startMs: z.number(),
    endMs: z.number(),
    isFinal: z.boolean(),
    emittedTsMs: z.number().optional(),
    endToEmitMs: z.number().optional(),
    vadEndToEmitMs: z.number().optional(),
  }).strict().optional(),
  spatialObjects: z.array(z.unknown()).optional(),
  visualSamples: z.array(z.unknown()).optional(),
  spatialWorkspaces: z.array(z.unknown()).optional(),
  gazePronouns: z.array(z.unknown()).optional(),
  cognitiveBlockage: z.unknown().optional(),
  latencyTraces: z.array(z.unknown()).optional(),
  speculativeContext: z.unknown().optional(),
}).strict();

const rgbSchema = z.tuple([z.number().int().min(0).max(255), z.number().int().min(0).max(255), z.number().int().min(0).max(255)]);
const overlayStyleSchema = z.object({
  backgroundRgb: rgbSchema.optional(),
  textRgb: rgbSchema.optional(),
  accentRgb: rgbSchema.optional(),
}).strict();

const paintAnchorSchema = z.object({
  hwnd: z.number().int().positive(),
  rect: rectSchema,
  coordinateSpace: z.enum(['clientPixels', 'clientNormalized']).optional(),
  scrollXRatio: z.number().min(0).max(1).optional(),
  scrollYRatio: z.number().min(0).max(1).optional(),
  hostKey: z.string().min(1).optional(),
  documentHash: z.string().min(1).optional(),
}).strict();

const paintPointSchema = z.object({
  x: z.number(),
  y: z.number(),
}).strict();

const paintImageSourceSchema = z.object({
  name: z.string().min(1),
  sizeBytes: z.number().positive(),
  headerBytes: z.number().positive(),
  width: z.number().positive(),
  height: z.number().positive(),
  originX: z.number(),
  originY: z.number(),
  format: z.literal('bgra8'),
  frameSeq: z.number().nonnegative(),
}).strict();

const paintSemanticsSchema = z.object({
  role: z.enum(['annotation', 'portal', 'live_surface', 'hint']),
  sourceHostKey: z.string().min(1).optional(),
  targetHostKey: z.string().min(1).optional(),
  sourceObjectId: z.string().min(1).optional(),
  sourceRect: rectSchema.optional(),
  interaction: z.enum(['drag', 'slider', 'reorder', 'inspect']).optional(),
  parameters: z.record(z.string(), z.union([z.number(), z.string(), z.boolean()])).optional(),
}).strict();

const paintKindSchema = z.enum(['text', 'callout', 'outline', 'image_patch', 'glint']);

const upsertPaintOpSchema = z.object({
  op: z.literal('upsert'),
  id: z.string().min(1),
  rect: rectSchema,
  kind: paintKindSchema,
  content: z.string(),
  zIndex: z.number().optional(),
  ttlMs: z.number().positive().optional(),
  createdAt: z.number().optional(),
  anchor: paintAnchorSchema.optional(),
  style: overlayStyleSchema.optional(),
  semantics: paintSemanticsSchema.optional(),
  image: paintImageSourceSchema.optional(),
  leaderTo: paintPointSchema.optional(),
}).strict();

const streamPaintMutationShape = {
  rect: rectSchema.optional(),
  kind: paintKindSchema.optional(),
  content: z.string().optional(),
  contentDelta: z.string().optional(),
  zIndex: z.number().optional(),
  anchor: paintAnchorSchema.optional(),
  style: overlayStyleSchema.optional(),
  semantics: paintSemanticsSchema.optional(),
  image: paintImageSourceSchema.optional(),
  leaderTo: paintPointSchema.optional(),
};

const paintOpSchema = z.discriminatedUnion('op', [
  upsertPaintOpSchema,
  z.object({
    op: z.literal('begin'),
    streamId: z.string().min(1),
    rect: rectSchema,
    kind: paintKindSchema,
    content: z.string(),
    zIndex: z.number().optional(),
    ttlMs: z.number().positive().optional(),
    anchor: paintAnchorSchema.optional(),
    style: overlayStyleSchema.optional(),
    semantics: paintSemanticsSchema.optional(),
    image: paintImageSourceSchema.optional(),
    leaderTo: paintPointSchema.optional(),
  }).strict(),
  z.object({
    op: z.literal('delta'),
    streamId: z.string().min(1),
    ...streamPaintMutationShape,
  }).strict(),
  z.object({
    op: z.literal('ready'),
    streamId: z.string().min(1),
    ttlMs: z.number().positive().optional(),
    ...streamPaintMutationShape,
  }).strict(),
  z.object({
    op: z.literal('cancelled'),
    streamId: z.string().min(1),
  }).strict(),
  z.object({
    op: z.literal('remove'),
    id: z.string().min(1),
  }).strict(),
  z.object({
    op: z.literal('clear_all'),
  }).strict(),
]);

const modelTimingHintSchema = z.object({
  t_prefill: z.number().nonnegative().optional(),
  t_decode: z.number().nonnegative().optional(),
  fresh_prefill_tokens: z.number().int().nonnegative().optional(),
  cached_prefill_tokens: z.number().int().nonnegative().optional(),
}).strict();

const paintInputSchema = z.object({
  op: paintOpSchema,
  nowTs: z.number().nonnegative().optional(),
  trace: modelTimingHintSchema.optional(),
}).strict();

const paintOutputSchema = z.object({
  activeOverlays: z.array(upsertPaintOpSchema),
}).strict();

const actionOpSchema = z.object({
  id: z.string().min(1),
  kind: z.string().min(1),
  summary: z.string().min(1),
  targetKind: z.string().optional(),
  irreversible: z.boolean().optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
}).strict();

const actInputSchema = z.object({
  action: actionOpSchema,
  withPreview: z.boolean().optional(),
  nowTs: z.number().nonnegative().optional(),
  trace: modelTimingHintSchema.optional(),
}).strict();

const actOutputSchema = z.object({
  ok: z.literal(true),
  actionId: z.string(),
  details: z.unknown().optional(),
}).strict();

const recallInputSchema = z.object({
  text: z.string().optional(),
  kind: z.string().optional(),
  sinceTs: z.number().optional(),
  untilTs: z.number().optional(),
  limit: z.number().int().positive().max(1000).optional(),
  offset: z.number().int().nonnegative().optional(),
}).strict();

const recallOutputSchema = z.object({
  entries: z.array(z.object({
    id: z.number(),
    ts: z.number(),
    kind: z.string(),
    text: z.string(),
    region: rectSchema.optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  }).strict()),
}).strict();

function jsonToolResult(value: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
    structuredContent: value,
  };
}

export interface InframeMcpServerOptions {
  readonly serverName?: string;
  readonly serverVersion?: string;
  readonly actionDriver?: RuntimeActionDriver;
  /** Optional native side-effect sink for paint operations; the in-memory overlay remains the returned active set. */
  readonly paintSink?: (op: PaintOp) => Promise<PaintOp | void> | PaintOp | void;
  /** Optional zero-copy ROI capture hook used to materialize semantic portals as image patches. */
  readonly captureRoi?: (roi: Rect) => Promise<PaintImageSource> | PaintImageSource;
  /** Optional live-gaze calibration sample capture hook backed by native Layer 1. */
  readonly captureGazeCalibrationPoint?: (request: {
    readonly screenXNorm: number;
    readonly screenYNorm: number;
    readonly maxAgeMs?: number;
  }) => Promise<unknown> | unknown;
  /** Optional affine gaze calibration fitting hook backed by native Layer 1. */
  readonly fitGazeCalibration?: (points: readonly {
    readonly eyeXNorm: number;
    readonly eyeYNorm: number;
    readonly screenXNorm: number;
    readonly screenYNorm: number;
  }[]) => Promise<unknown> | unknown;
  readonly maxToolInputElements?: number;
}

/** Mounts the four universal Inframe primitives onto an official MCP server instance. */
export function registerInframeMcpTools(
  server: McpServer,
  runtime: InframeRuntime,
  options: InframeMcpServerOptions = {},
): void {
  const actionDriver = options.actionDriver ?? new UnsupportedRuntimeActionDriver();

  server.registerTool(
    'inframe.observe',
    {
      title: 'Observe desktop focus and attention context',
      description: 'Resolve gaze/pointer/deictic attention, active overlay state, and optional caller-supplied scene candidates.',
      inputSchema: observeInputSchema,
      outputSchema: observeOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      // MCP is request/response, so the voice trigger itself is exposed as an explicit
      // local long-poll. The native connector has already long-polled Layer 1; this wait
      // only bridges the final runtime→agent handoff without any cloud/API cost.
      const waitMs = args.waitForVoiceMs ?? 0;
      const baseline = runtime.latestVoiceEventStamp();
      if (waitMs > 0) {
        const deadline = Date.now() + waitMs;
        while (Date.now() < deadline && runtime.latestVoiceEventStamp() <= baseline) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      }
      const { waitForVoiceMs: _waitForVoiceMs, ...request } = args;
      const result = runtime.observe(request);
      return jsonToolResult(result as unknown as Record<string, unknown>);
    },
  );

  server.registerTool(
    'inframe.paint',
    {
      title: 'Paint a transparent click-through desktop overlay',
      description: 'Apply an upsert/remove/clear_all overlay operation and return the active overlay set.',
      inputSchema: paintInputSchema,
      outputSchema: paintOutputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ op, nowTs, trace }) => {
      runtime.traces.beginInteraction();
      if (trace) runtime.traces.annotateLatestModelTiming(trace);
      const sunk = options.paintSink ? await options.paintSink(op as PaintOp) : undefined;
      const effectiveOp = (sunk ?? op) as PaintOp;
      const activeOverlays = runtime.paint(effectiveOp, nowTs);
      return jsonToolResult({ activeOverlays: [...activeOverlays] });
    },
  );

  server.registerTool(
    'inframe.act',
    {
      title: 'Execute a reversible desktop action',
      description: 'Execute a JSON-described action through the confirm_writes fail-closed reversible executor.',
      inputSchema: actInputSchema,
      outputSchema: actOutputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async ({ action, withPreview, nowTs, trace }) => {
      runtime.traces.beginInteraction();
      if (trace) runtime.traces.annotateLatestModelTiming(trace);
      const op = action as ActionOp;
      let details: unknown;
      if (op.kind.startsWith('spatial.')) {
        const payload = op.payload ?? {};
        const hostKey = typeof payload.hostKey === 'string' ? payload.hostKey : 'screen';
        const branch = typeof payload.branch === 'string' ? payload.branch : undefined;
        if (op.kind === 'spatial.commit') {
          const label = typeof payload.label === 'string' ? payload.label : 'spatial commit';
          const result = runtime.commitSpatialWorkspace(hostKey, branch, label, nowTs);
          details = { commitId: result.commit.commitId, alreadyExisted: result.alreadyExisted, entriesHash: result.commit.entriesHash };
        } else if (op.kind === 'spatial.rewind') {
          const steps = typeof payload.steps === 'number' ? payload.steps : 1;
          const rewound = runtime.rewindSpatialWorkspace(hostKey, branch, steps, nowTs);
          details = { rewound };
        } else if (op.kind === 'spatial.branch') {
          const toBranch = typeof payload.toBranch === 'string' ? payload.toBranch : branch;
          if (!toBranch) throw new Error('spatial.branch requires payload.toBranch');
          const branched = runtime.branchSpatialWorkspace(hostKey, branch, toBranch);
          details = { branched, branch: toBranch };
        } else if (op.kind === 'spatial.mount') {
          const workspace = runtime.mountSpatialWorkspace({ hostKey }, branch, nowTs);
          details = workspace;
        } else if (op.kind === 'spatial.state_update') {
          const expectedVersion = typeof payload.expectedVersion === 'number' ? payload.expectedVersion : 0;
          if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
            throw new Error('spatial.state_update expectedVersion must be a non-negative integer');
          }
          const updated = runtime.updateSpatialStateOptimistic(hostKey, branch, payload.state, expectedVersion, nowTs);
          if (!updated) throw new Error('spatial.state_update optimistic version conflict');
          details = updated;
        } else if (op.kind === 'spatial.history_put') {
          const kind = typeof payload.blobKind === 'string' && payload.blobKind ? payload.blobKind : 'artifact';
          const ref = runtime.putSpatialHistoryBlob(kind, payload.payload ?? null, nowTs);
          details = ref;
        } else if (op.kind === 'spatial.capture_gaze_point') {
          if (!options.captureGazeCalibrationPoint) {
            throw new Error('gaze calibration capture is unavailable without native Layer 1');
          }
          const screenXNorm = payload.screenXNorm;
          const screenYNorm = payload.screenYNorm;
          if (typeof screenXNorm !== 'number' || typeof screenYNorm !== 'number'
            || !Number.isFinite(screenXNorm) || !Number.isFinite(screenYNorm)
            || screenXNorm < 0 || screenXNorm > 1 || screenYNorm < 0 || screenYNorm > 1) {
            throw new Error('spatial.capture_gaze_point requires normalized finite screenXNorm/screenYNorm');
          }
          const maxAgeMs = typeof payload.maxAgeMs === 'number' && Number.isFinite(payload.maxAgeMs)
            ? Math.max(1, Math.round(payload.maxAgeMs))
            : undefined;
          details = await options.captureGazeCalibrationPoint({
            screenXNorm,
            screenYNorm,
            ...(maxAgeMs !== undefined ? { maxAgeMs } : {}),
          });
        } else if (op.kind === 'spatial.fit_gaze_calibration') {
          if (!options.fitGazeCalibration) {
            throw new Error('gaze calibration fitting is unavailable without native Layer 1');
          }
          if (!Array.isArray(payload.points)) {
            throw new Error('spatial.fit_gaze_calibration requires payload.points');
          }
          const points = payload.points.map((raw) => {
            if (!raw || typeof raw !== 'object') throw new Error('gaze calibration points must be objects');
            const point = raw as Record<string, unknown>;
            const out = {
              eyeXNorm: point.eyeXNorm,
              eyeYNorm: point.eyeYNorm,
              screenXNorm: point.screenXNorm,
              screenYNorm: point.screenYNorm,
            };
            if (!Object.values(out).every((value) => typeof value === 'number' && Number.isFinite(value))) {
              throw new Error('gaze calibration point coordinates must be finite numbers');
            }
            return out as { eyeXNorm: number; eyeYNorm: number; screenXNorm: number; screenYNorm: number };
          });
          details = await options.fitGazeCalibration(points);
        } else if (op.kind === 'spatial.portal' || op.kind === 'spatial.live_surface') {
          const id = typeof payload.id === 'string' && payload.id ? payload.id : `${op.kind}:${action.id}`;
          const role = op.kind === 'spatial.portal' ? 'portal' : 'live_surface';
          let image: PaintImageSource | undefined;
          const sourceObjectId = typeof payload.sourceObjectId === 'string' ? payload.sourceObjectId : undefined;
          const sourceRectValue = payload.sourceRect
            ?? (sourceObjectId ? runtime.spatialObjects.get(sourceObjectId)?.box : undefined);
          const parsedSourceRect = sourceRectValue ? rectSchema.safeParse(sourceRectValue) : undefined;
          if (role === 'portal' && options.captureRoi && parsedSourceRect?.success) {
            image = await options.captureRoi(parsedSourceRect.data);
          }
          const parsed = paintOpSchema.parse({
            op: 'upsert',
            id,
            rect: payload.rect,
            kind: typeof payload.patchKind === 'string' ? payload.patchKind : role === 'portal' ? 'image_patch' : 'callout',
            content: typeof payload.content === 'string' ? payload.content : op.summary,
            ttlMs: payload.ttlMs,
            zIndex: payload.zIndex,
            anchor: payload.anchor,
            style: payload.style,
            semantics: {
              role,
              sourceHostKey: payload.sourceHostKey,
              targetHostKey: payload.targetHostKey ?? hostKey,
              sourceObjectId: payload.sourceObjectId,
              ...(parsedSourceRect?.success ? { sourceRect: parsedSourceRect.data } : {}),
              interaction: payload.interaction ?? (role === 'live_surface' ? 'inspect' : undefined),
              parameters: payload.parameters,
            },
            ...(image ? { image } : {}),
          });
          const sunk = options.paintSink ? await options.paintSink(parsed as PaintOp) : undefined;
          runtime.paint((sunk ?? parsed) as PaintOp, nowTs);
          details = { paintId: id, role };
        } else if (op.kind === 'spatial.hide' || op.kind === 'spatial.close') {
          const rawId = typeof payload.id === 'string' ? payload.id : '';
          const id = rawId.startsWith('overlay:') ? rawId.slice('overlay:'.length) : rawId;
          if (!id) throw new Error(`${op.kind} requires payload.id`);
          const remove = { op: 'remove', id } as PaintOp;
          if (options.paintSink) await options.paintSink(remove);
          runtime.paint(remove, nowTs);
          details = { removed: id };
        } else if (
          op.kind === 'spatial.move'
          || op.kind === 'spatial.drag'
          || op.kind === 'spatial.slider'
          || op.kind === 'spatial.reorder'
          || op.kind === 'spatial.rename'
          || op.kind === 'spatial.recolor'
          || op.kind === 'spatial.update'
        ) {
          const rawId = typeof payload.id === 'string' ? payload.id : '';
          const id = rawId.startsWith('overlay:') ? rawId.slice('overlay:'.length) : rawId;
          if (!id) throw new Error(`${op.kind} requires payload.id`);
          const current = runtime.overlay.listActive(nowTs ?? Date.now()).find((entry) => entry.op === 'upsert' && entry.id === id);
          if (!current || current.op !== 'upsert') throw new Error(`${op.kind} target "${id}" is not active`);
          const mutation: Record<string, unknown> = {};
          if (op.kind === 'spatial.move' || op.kind === 'spatial.drag' || op.kind === 'spatial.update') {
            const dx = typeof payload.dx === 'number' ? payload.dx : 0;
            const dy = typeof payload.dy === 'number' ? payload.dy : 0;
            if (payload.rect && typeof payload.rect === 'object') {
              mutation.rect = payload.rect;
            } else if (dx !== 0 || dy !== 0 || op.kind === 'spatial.move' || op.kind === 'spatial.drag') {
              mutation.rect = { x: current.rect.x + dx, y: current.rect.y + dy, width: current.rect.width, height: current.rect.height };
            }
          }
          if (op.kind === 'spatial.slider') {
            if (typeof payload.value !== 'number' || !Number.isFinite(payload.value)) {
              throw new Error('spatial.slider requires finite payload.value');
            }
            const existingParameters = current.semantics?.parameters ?? {};
            const min = typeof payload.min === 'number' ? payload.min : typeof existingParameters.min === 'number' ? existingParameters.min : 0;
            const max = typeof payload.max === 'number' ? payload.max : typeof existingParameters.max === 'number' ? existingParameters.max : 1;
            if (!(max > min)) throw new Error('spatial.slider max must be greater than min');
            const value = Math.max(min, Math.min(max, payload.value));
            mutation.semantics = {
              ...(current.semantics ?? { role: 'live_surface' }),
              interaction: 'slider',
              parameters: { ...existingParameters, min, max, value },
            };
            if (typeof payload.content === 'string') mutation.content = payload.content;
          }
          if (op.kind === 'spatial.reorder') {
            if (typeof payload.zIndex === 'number' && Number.isFinite(payload.zIndex)) {
              mutation.zIndex = payload.zIndex;
            } else {
              const direction = typeof payload.direction === 'string' ? payload.direction : 'forward';
              const delta = direction === 'front' ? 1_000 : direction === 'back' ? -1_000 : direction === 'backward' ? -1 : 1;
              mutation.zIndex = (current.zIndex ?? 0) + delta;
            }
          }
          if ((op.kind === 'spatial.update' || op.kind === 'spatial.drag') && typeof payload.zIndex === 'number' && Number.isFinite(payload.zIndex)) {
            mutation.zIndex = payload.zIndex;
          }
          if (op.kind === 'spatial.update' && payload.parameters && typeof payload.parameters === 'object') {
            mutation.semantics = {
              ...(current.semantics ?? { role: 'live_surface' }),
              ...(typeof payload.interaction === 'string' ? { interaction: payload.interaction } : {}),
              parameters: { ...(current.semantics?.parameters ?? {}), ...payload.parameters as Record<string, number | string | boolean> },
            };
          }
          if (op.kind === 'spatial.rename') {
            if (typeof payload.content !== 'string' || payload.content.length === 0) {
              throw new Error('spatial.rename requires payload.content');
            }
            mutation.content = payload.content;
          } else if (op.kind === 'spatial.update' && typeof payload.content === 'string') {
            mutation.content = payload.content;
          }
          if (op.kind === 'spatial.recolor') {
            const inlineStyle = {
              ...(typeof payload.backgroundRgb === 'object' ? { backgroundRgb: payload.backgroundRgb } : {}),
              ...(typeof payload.textRgb === 'object' ? { textRgb: payload.textRgb } : {}),
              ...(typeof payload.accentRgb === 'object' ? { accentRgb: payload.accentRgb } : {}),
            };
            const supplied = payload.style && typeof payload.style === 'object' ? payload.style as Record<string, unknown> : inlineStyle;
            if (Object.keys(supplied).length === 0) throw new Error('spatial.recolor requires payload.style or RGB fields');
            mutation.style = { ...(current.style ?? {}), ...supplied };
          } else if (op.kind === 'spatial.update' && payload.style && typeof payload.style === 'object') {
            mutation.style = { ...(current.style ?? {}), ...payload.style as Record<string, unknown> };
          }
          if (Object.keys(mutation).length === 0) throw new Error(`${op.kind} did not specify a local mutation`);
          const updated = paintOpSchema.parse({ ...current, ...mutation });
          const sunk = options.paintSink ? await options.paintSink(updated as PaintOp) : undefined;
          runtime.paint((sunk ?? updated) as PaintOp, nowTs);
          details = {
            paintId: id,
            ...(mutation.rect ? { rect: mutation.rect } : {}),
            ...(mutation.content ? { content: mutation.content } : {}),
            ...(mutation.style ? { style: mutation.style } : {}),
            ...(mutation.zIndex !== undefined ? { zIndex: mutation.zIndex } : {}),
            ...(mutation.semantics ? { semantics: mutation.semantics } : {}),
          };
        } else if (op.kind === 'spatial.undo') {
          const steps = typeof payload.steps === 'number' ? payload.steps : 1;
          const rewound = runtime.rewindSpatialWorkspace(hostKey, branch, steps, nowTs);
          details = { rewound };
        } else {
          throw new Error(`Unsupported spatial action kind "${op.kind}"`);
        }
        await runtime.flushSpatialOverlaySync();
        runtime.ledger.append({
          ts: nowTs ?? Date.now(),
          kind: 'spatial_act',
          text: `${op.kind}: ${op.summary}`,
          metadata: payload,
        });
      } else {
        await runtime.act(createDriverBackedAction(op, actionDriver), withPreview ?? false, nowTs);
      }
      return jsonToolResult({ ok: true, actionId: action.id, ...(details === undefined ? {} : { details }) });
    },
  );

  server.registerTool(
    'inframe.recall',
    {
      title: 'Recall temporal and spatial interaction history',
      description: 'Query the local recall ledger by text, kind, time range, and limit.',
      inputSchema: recallInputSchema,
      outputSchema: recallOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async (query) => {
      return jsonToolResult({ entries: [...runtime.recall(query)] });
    },
  );
}

export function createInframeMcpServer(
  runtime: InframeRuntime,
  options: InframeMcpServerOptions = {},
): McpServer {
  const server = new McpServer(
    {
      name: options.serverName ?? 'inframe-runtime',
      version: options.serverVersion ?? '2.0.0',
    },
    {
      capabilities: { tools: {} },
      ...(options.maxToolInputElements !== undefined
        ? { maxToolInputElements: options.maxToolInputElements }
        : {}),
    },
  );
  registerInframeMcpTools(server, runtime, options);
  return server;
}

async function startRuntimeIfNeeded(runtime: InframeRuntime, manageRuntime: boolean): Promise<boolean> {
  if (!manageRuntime) return false;
  if (runtime.getState() === 'STOPPED') {
    await runtime.start();
    return true;
  }
  return false;
}

export interface InframeMcpStdioServerHandle {
  readonly server: McpServer;
  readonly transport: StdioServerTransport;
  close(): Promise<void>;
}

/** Serves the four primitives over official MCP stdio transport. */
export async function startInframeMcpStdioServer(
  runtime: InframeRuntime,
  options: InframeMcpServerOptions & {
    readonly manageRuntime?: boolean;
    readonly input?: Readable;
    readonly output?: Writable;
  } = {},
): Promise<InframeMcpStdioServerHandle> {
  const startedHere = await startRuntimeIfNeeded(runtime, options.manageRuntime ?? true);
  const server = createInframeMcpServer(runtime, options);
  const transport = new StdioServerTransport(options.input, options.output);
  await server.connect(transport);
  let closed = false;
  return {
    server,
    transport,
    close: async () => {
      if (closed) return;
      closed = true;
      await server.close();
      if (startedHere) await runtime.stop();
    },
  };
}

export interface InframeMcpHttpServerOptions extends InframeMcpServerOptions {
  /** Literal IPv4 loopback bind address. Defaults to 127.0.0.1; port defaults to ephemeral. */
  readonly host?: string;
  readonly port?: number;
  readonly path?: `/${string}`;
  readonly legacy?: 'stateless' | 'reject';
  readonly responseMode?: 'auto' | 'sse' | 'json';
  readonly manageRuntime?: boolean;
  readonly maxRequestBodySize?: number;
}

export interface InframeMcpHttpServerHandle {
  readonly server: NodeHttpServer;
  readonly mcpHandler: McpHttpHandler;
  readonly host: string;
  readonly port: number;
  readonly path: `/${string}`;
  readonly url: string;
  close(): Promise<void>;
}

function writeJsonError(res: import('node:http').ServerResponse, status: number, error: string): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error }));
}

/** Serves Streamable HTTP bound only to literal dotted-quad IPv4 loopback. */
export async function startInframeMcpHttpServer(
  runtime: InframeRuntime,
  options: InframeMcpHttpServerOptions = {},
): Promise<InframeMcpHttpServerHandle> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 0;
  const path = options.path ?? '/mcp';
  if (!isStrictIPv4LoopbackHost(host)) {
    throw new Error(`Refusing to bind MCP Streamable HTTP to non-IPv4-loopback host "${host}"`);
  }
  if (!path.startsWith('/') || path.includes('..')) {
    throw new Error(`Invalid MCP HTTP path "${path}"`);
  }

  const startedHere = await startRuntimeIfNeeded(runtime, options.manageRuntime ?? true);
  const mcpHandler = createMcpHandler(() => createInframeMcpServer(runtime, options), {
    legacy: options.legacy ?? 'stateless',
    ...(options.responseMode ? { responseMode: options.responseMode } : {}),
    ...(options.maxRequestBodySize ? { maxRequestBodySize: options.maxRequestBodySize } : {}),
  });
  const nodeHandler = toNodeHandler(mcpHandler, {
    ...(options.maxRequestBodySize ? { maxRequestBodySize: options.maxRequestBodySize } : {}),
  });

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const requestUrl = new URL(req.url ?? '/', `http://${host}`);
        if (requestUrl.pathname !== path) {
          writeJsonError(res, 404, 'not_found');
          return;
        }
        if (!isStrictIPv4LoopbackAuthority(req.headers.host ?? '')) {
          writeJsonError(res, 403, 'forbidden_host');
          return;
        }
        const origin = req.headers.origin;
        if (!isAllowedStrictIPv4LoopbackOrigin(Array.isArray(origin) ? origin[0] : origin)) {
          writeJsonError(res, 403, 'forbidden_origin');
          return;
        }
        await nodeHandler(req, res);
      } catch (error) {
        writeJsonError(res, 500, error instanceof Error ? error.message : 'internal_error');
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('MCP HTTP server did not bind a TCP port');
  }

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    await mcpHandler.close();
    if (startedHere) await runtime.stop();
  };

  return {
    server,
    mcpHandler,
    host,
    port: address.port,
    path,
    url: `http://${host}:${address.port}${path}`,
    close,
  };
}
