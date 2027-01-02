import { createHash } from 'node:crypto';
import type { PaintOp, TimestampMs } from './types.js';
import { mergeLocalDoProtocol } from './local-do-steps.js';

export interface SpatialHostRef {
  /** Stable semantic host identity, for example `pdf:sha256:<hash>`, `url:<canonical-url>`, or `hwnd:<n>`. */
  readonly hostKey: string;
  readonly fingerprint?: string;
  readonly uri?: string;
  readonly hwnd?: number;
}

export interface SpatialWorkspaceEntry {
  readonly entryId: string;
  readonly op: PaintOp;
  readonly createdTs: TimestampMs;
  readonly updatedTs: TimestampMs;
  readonly semanticAnchor?: string;
}

export interface SpatialCommit {
  readonly commitId: string;
  readonly hostKey: string;
  readonly branch: string;
  readonly parentCommitId?: string;
  /** Merge commits only: the merged source head, so later merges see both ancestry lines. */
  readonly mergedSourceCommitId?: string;
  readonly label: string;
  readonly entriesHash: string;
  readonly entries: readonly SpatialWorkspaceEntry[];
  readonly createdTs: TimestampMs;
}

export interface SpatialWorkspaceStatus {
  readonly hostKey: string;
  readonly branch: string;
  readonly baseCommitId?: string;
  readonly entries: readonly SpatialWorkspaceEntry[];
  readonly uncommittedCount: number;
  readonly rewindDepth: number;
}

export interface SpatialCommitResult {
  readonly commit: SpatialCommit;
  readonly alreadyExisted: boolean;
}

export type SpatialMergeConflictKind = 'both-modified' | 'both-added' | 'source-deleted' | 'target-deleted';

/** One entry-level conflict returned by `merge()`. Cloned entries are for inspection/decisions only. */
export interface SpatialMergeConflict {
  readonly entryId: string;
  readonly kind: SpatialMergeConflictKind;
  readonly baseHash?: string;
  readonly sourceHash?: string;
  readonly targetHash?: string;
  readonly base?: SpatialWorkspaceEntry;
  readonly source?: SpatialWorkspaceEntry;
  readonly target?: SpatialWorkspaceEntry;
}

export type SpatialMergeResolution = 'source' | 'target';

export interface SpatialMergeOptions {
  /** Per-entry Agent/user decisions for the conflicts reported by a previous merge attempt. */
  readonly resolutions?: Readonly<Record<string, SpatialMergeResolution>>;
  /** Tie-breaker for every conflict without an explicit `resolutions[entryId]` choice. */
  readonly defaultResolution?: SpatialMergeResolution;
  readonly label?: string;
  readonly nowTs?: TimestampMs;
}

export interface SpatialMergeResult {
  /** True when the target branch now contains the merged result (or was already up to date). */
  readonly ok: boolean;
  readonly alreadyUpToDate: boolean;
  /** Empty on a clean merge; populated when an Agent/user decision is required. */
  readonly conflicts: readonly SpatialMergeConflict[];
  readonly baseCommitId?: string;
  readonly sourceCommitId?: string;
  readonly targetCommitId?: string;
  /** The fast-forwarded source commit or the new merge commit when `ok` is true. */
  readonly mergeCommit?: SpatialCommit;
  readonly entries?: readonly SpatialWorkspaceEntry[];
  readonly reason?: string;
}

/** One entry changed between two durable commits (semantic comparison, not timestamps). */
export interface SpatialDiffModifiedEntry {
  readonly entryId: string;
  readonly before: SpatialWorkspaceEntry;
  readonly after: SpatialWorkspaceEntry;
}

/** Durable commit-to-commit diff; reads committed snapshots only, never the undo stack. */
export interface SpatialCommitDiff {
  readonly fromCommitId: string;
  readonly toCommitId: string;
  readonly added: readonly SpatialWorkspaceEntry[];
  readonly removed: readonly SpatialWorkspaceEntry[];
  readonly modified: readonly SpatialDiffModifiedEntry[];
  readonly unchangedCount: number;
}

export interface SpatialGCOptions {
  /** Report the exact set of garbage without mutating any table/map. */
  readonly dryRun?: boolean;
  /** SQLite only: VACUUM after committed deletions to reclaim file pages. */
  readonly vacuum?: boolean;
}

export interface SpatialGCBucketStats {
  readonly scanned: number;
  readonly reachable: number;
  readonly unreachable: number;
  readonly deleted: number;
  readonly reclaimedBytes: number;
}

export interface SpatialGCResult {
  /** False when reachability could not be proven (missing object / malformed commit). */
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly objects: SpatialGCBucketStats;
  readonly historyBlobs: SpatialGCBucketStats;
  readonly deletedObjects: number;
  readonly deletedHistoryBlobs: number;
  readonly wouldDeleteObjects: number;
  readonly wouldDeleteHistoryBlobs: number;
  readonly reclaimedBytes: number;
  readonly wouldReclaimBytes: number;
  readonly missingObjectHashes: readonly string[];
  readonly errors: readonly string[];
  readonly compacted: boolean;
}

interface SpatialGCObjectRow { readonly entryHash: string; readonly opJson: string; }
interface SpatialGCHistoryBlobRow { readonly blobHash: string; readonly payloadJson: string; readonly sizeBytes: number; }

interface SpatialGCSnapshot {
  readonly objects: readonly SpatialGCObjectRow[];
  readonly historyBlobs: readonly SpatialGCHistoryBlobRow[];
  readonly reachableObjectHashes: ReadonlySet<string>;
  readonly seedTexts: readonly string[];
  readonly missingObjectHashes: readonly string[];
  readonly errors: readonly string[];
}

const SPATIAL_GC_HASH_RE = /[0-9a-f]{64}/g;

function collectSpatialGCBlobRefs(text: string, candidates: ReadonlySet<string>, into: Set<string>): void {
  if (!text || candidates.size === 0) return;
  SPATIAL_GC_HASH_RE.lastIndex = 0;
  for (const match of text.matchAll(SPATIAL_GC_HASH_RE)) {
    const hash = match[0];
    if (candidates.has(hash)) into.add(hash);
  }
}

export interface VersionedSpatialState<T = unknown> {
  readonly hostKey: string;
  readonly branch: string;
  readonly version: number;
  readonly state: T;
  readonly updatedTs: TimestampMs;
}

export interface HistoryBlobRef {
  readonly blobHash: string;
  readonly kind: string;
  readonly sizeBytes: number;
  readonly createdTs: TimestampMs;
}

export interface HistoryBlobPage {
  readonly entries: readonly HistoryBlobRef[];
  readonly nextOffset?: number;
}

/** Zero-copy workspace summary returned by `listStatusSummaries()` (issue #93/#105). */
export interface SpatialWorkspaceSummary {
  readonly hostKey: string;
  readonly branch: string;
  readonly entryCount: number;
  readonly baseCommitId?: string;
  readonly uncommittedCount: number;
  readonly rewindDepth: number;
  readonly entries: readonly [];
}

/** Rich streaming fields shared by `delta`/`ready` (issues #93/#102/#105/#115/#116). */
type StreamExtras = {
  readonly quizDeck?: PaintUpsertFieldsView['quizDeck'];
  readonly chart?: PaintUpsertFieldsView['chart'];
  readonly table?: PaintUpsertFieldsView['table'];
  readonly figure?: PaintUpsertFieldsView['figure'];
  readonly liveSurface?: PaintUpsertFieldsView['liveSurface'];
  readonly surfaceMode?: PaintUpsertFieldsView['surfaceMode'];
  readonly opacity?: PaintUpsertFieldsView['opacity'];
  readonly fontSize?: PaintUpsertFieldsView['fontSize'];
  readonly fontWeight?: PaintUpsertFieldsView['fontWeight'];
  readonly fontItalic?: PaintUpsertFieldsView['fontItalic'];
  readonly fontFamily?: PaintUpsertFieldsView['fontFamily'];
  readonly localDo?: PaintUpsertFieldsView['localDo'];
  readonly ttlMs?: number;
};

type PaintUpsertFieldsView = Extract<PaintOp, { op: 'upsert' }>;

const DEFAULT_MAX_UNDO_DEPTH = 256;

/** Fixed-capacity in-memory LRU for history blob payloads (#134 proposal 8). */
export const DEFAULT_MAX_HISTORY_BLOB_CACHE = 64;
/** Default byte budget for the in-memory history blob LRU (64 MiB). */
export const DEFAULT_MAX_HISTORY_BLOB_BYTES = 64 * 1024 * 1024;

export interface CachedHistoryBlob {
  readonly kind: string;
  readonly payload: unknown;
  readonly sizeBytes: number;
  readonly createdTs: TimestampMs;
}

interface WorkspaceState {
  hostKey: string;
  branch: string;
  baseCommitId?: string;
  entries: Map<string, SpatialWorkspaceEntry>;
  undoStack: Array<() => void>;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(object[key])}`).join(',')}}`;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Semantic entry identity used for commit-level `entriesHash` (unchanged from the legacy format). */
function semanticEntryJson(entry: SpatialWorkspaceEntry): string {
  return stableStringify({ entryId: entry.entryId, op: entry.op, semanticAnchor: entry.semanticAnchor });
}

/**
 * Content address of one immutable workspace entry: `spatial_objects.entry_hash`.
 * Timestamps are included so reloading a manifest restores the entry losslessly.
 */
export function spatialEntryHash(entry: SpatialWorkspaceEntry): string {
  return sha256(stableStringify({
    entryId: entry.entryId,
    op: entry.op,
    createdTs: entry.createdTs,
    updatedTs: entry.updatedTs,
    semanticAnchor: entry.semanticAnchor,
  }));
}

function cloneEntry(entry: SpatialWorkspaceEntry): SpatialWorkspaceEntry {
  return JSON.parse(JSON.stringify(entry)) as SpatialWorkspaceEntry;
}

function workspaceKey(hostKey: string, branch: string): string {
  return `${hostKey}\u0000${branch}`;
}

export const SPATIAL_BRANCH_NAME_MAX_CHARS = 128;
const SPATIAL_BRANCH_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * #90/#114 fail-closed branch-name predicate. Rejects non-strings, empty or
 * whitespace-only names, names with surrounding whitespace, over-long names and
 * control characters (including NUL, the workspaceKey separator, which could
 * otherwise alias another host's workspace).
 */
export function isValidSpatialBranchName(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > SPATIAL_BRANCH_NAME_MAX_CHARS) return false;
  if (value !== value.trim()) return false;
  return !SPATIAL_BRANCH_CONTROL_RE.test(value);
}

/**
 * Spatial LayerFS: immutable host content + ephemeral overlay workspace + durable
 * content-addressed commits. Ephemeral edits are last-writer-wins per overlay id;
 * commits are immutable and rewind never rewrites them.
 */
export class InMemorySpatialLayerFS {
  protected readonly commits = new Map<string, SpatialCommit>();
  protected readonly heads = new Map<string, string>();
  private readonly workspaces = new Map<string, WorkspaceState>();
  protected readonly states = new Map<string, VersionedSpatialState>();
  protected readonly historyBlobs = new Map<string, CachedHistoryBlob>();
  /** Running sum of `sizeBytes` for entries currently in `historyBlobs`. */
  protected historyBlobCacheBytes = 0;
  /** In-memory mirror of the content-addressed `spatial_objects` entry map. */
  protected readonly entryObjects = new Map<string, SpatialWorkspaceEntry>();
  private readonly entryDigests = new WeakMap<SpatialWorkspaceEntry, { entryHash: string; semanticJson: string; objectJson: string }>();

  constructor(
    protected readonly maxUndoDepth = DEFAULT_MAX_UNDO_DEPTH,
    protected readonly maxHistoryBlobCache = DEFAULT_MAX_HISTORY_BLOB_CACHE,
    protected readonly maxHistoryBlobBytes = DEFAULT_MAX_HISTORY_BLOB_BYTES,
  ) {
    if (!Number.isInteger(maxUndoDepth) || maxUndoDepth <= 0) {
      throw new Error(`maxUndoDepth must be a positive integer, got ${maxUndoDepth}`);
    }
    if (!Number.isInteger(maxHistoryBlobCache) || maxHistoryBlobCache <= 0) {
      throw new Error(`maxHistoryBlobCache must be a positive integer, got ${maxHistoryBlobCache}`);
    }
    if (!Number.isInteger(maxHistoryBlobBytes) || maxHistoryBlobBytes <= 0) {
      throw new Error(`maxHistoryBlobBytes must be a positive integer, got ${maxHistoryBlobBytes}`);
    }
  }

  /** Hooks overridden by durable implementations to lazy-load host-scoped rows. */
  protected ensureHostLoaded(_hostKey: string): void {}
  protected ensureAllHostsLoaded(): void {}

  /** Per-object identity cache: hashing large card JSON happens once per immutable entry object. */
  protected entryDigest(entry: SpatialWorkspaceEntry): { entryHash: string; semanticJson: string; objectJson: string } {
    const cached = this.entryDigests.get(entry);
    if (cached) return cached;
    const digest = {
      entryHash: spatialEntryHash(entry),
      semanticJson: semanticEntryJson(entry),
      objectJson: JSON.stringify(entry),
    };
    this.entryDigests.set(entry, digest);
    return digest;
  }

  /** Commit-level entriesHash keeps the legacy formula (ordered semantic entry JSON). */
  private entriesHashOf(entries: readonly SpatialWorkspaceEntry[]): string {
    return sha256(`[${entries.map((entry) => this.entryDigest(entry).semanticJson).join(',')}]`);
  }

  /** Content-addressed interning: equal entries across commits/branches share one object. */
  protected internEntry(entry: SpatialWorkspaceEntry): SpatialWorkspaceEntry {
    const { entryHash } = this.entryDigest(entry);
    const existing = this.entryObjects.get(entryHash);
    if (existing) return existing;
    this.entryObjects.set(entryHash, entry);
    return entry;
  }

  /** Bounded undo history (issue #115): streaming deltas push one undo entry per token,
   * so an unbounded stack grew linearly with streamed content for the whole session. */
  private pushUndo(workspace: WorkspaceState, undo: () => void): void {
    workspace.undoStack.push(undo);
    if (workspace.undoStack.length > this.maxUndoDepth) {
      workspace.undoStack.splice(0, workspace.undoStack.length - this.maxUndoDepth);
    }
  }

  private ensureWorkspace(hostKey: string, branch: string, nowTs: number): WorkspaceState {
    this.ensureHostLoaded(hostKey);
    const key = workspaceKey(hostKey, branch);
    let workspace = this.workspaces.get(key);
    if (!workspace) {
      const headId = this.heads.get(key);
      const base = headId ? this.commits.get(headId) : undefined;
      workspace = {
        hostKey,
        branch,
        ...(headId ? { baseCommitId: headId } : {}),
        entries: new Map((base?.entries ?? []).map((entry) => [entry.entryId, this.internEntry(entry)])),
        undoStack: [],
      };
      this.workspaces.set(key, workspace);
    }
    void nowTs;
    return workspace;
  }

  mount(host: SpatialHostRef, branch = 'main', nowTs = Date.now()): SpatialWorkspaceStatus {
    if (!isValidSpatialBranchName(branch)) {
      throw new RangeError(`invalid spatial branch name: ${JSON.stringify(branch)}`);
    }
    this.ensureWorkspace(host.hostKey, branch, nowTs);
    return this.status(host.hostKey, branch)!;
  }

  apply(host: SpatialHostRef, op: PaintOp, branch = 'main', nowTs = Date.now()): SpatialWorkspaceStatus {
    this.applyFast(host, op, branch, nowTs);
    return this.status(host.hostKey, branch)!;
  }

  /** Apply an overlay op without cloning the whole workspace status (issue #93/#105). */
  applyFast(host: SpatialHostRef, op: PaintOp, branch = 'main', nowTs = Date.now()): void {
    if (!isValidSpatialBranchName(branch)) return;
    const workspace = this.ensureWorkspace(host.hostKey, branch, nowTs);
    if (op.op === 'upsert') {
      const existing = workspace.entries.get(op.id);
      workspace.entries.set(op.id, {
        entryId: op.id,
        op,
        createdTs: existing?.createdTs ?? nowTs,
        updatedTs: nowTs,
        ...(op.anchor ? { semanticAnchor: `hwnd:${op.anchor.hwnd}` } : {}),
      });
      this.pushUndo(workspace, () => {
        if (existing) workspace.entries.set(op.id, existing);
        else workspace.entries.delete(op.id);
      });
    } else if (op.op === 'remove') {
      const existing = workspace.entries.get(op.id);
      workspace.entries.delete(op.id);
      this.pushUndo(workspace, () => {
        if (existing) workspace.entries.set(op.id, existing);
      });
    } else if (op.op === 'begin') {
      // Streaming ops must NEVER clear the workspace (issue #76 — data-loss regression):
      // begin upserts the stream entry under its streamId so spatial commits capture it.
      const { streamId } = op;
      const existing = workspace.entries.get(streamId);
      // Full field passthrough (issue #79): dropping anchor/style/semantics/image/
      // leaderTo/zIndex/ttlMs meant restored cards lost anchoring and adaptive styling.
      const { streamId: _sid, op: _kind, ...upsertFields } = op;
      workspace.entries.set(streamId, {
        entryId: streamId,
        op: { ...upsertFields, op: 'upsert', id: streamId },
        createdTs: existing?.createdTs ?? nowTs,
        updatedTs: nowTs,
        ...(op.anchor ? { semanticAnchor: `hwnd:${op.anchor.hwnd}` } : {}),
      });
      // Streaming mutations are undoable AND mark the workspace dirty (issue #79): the
      // commit fast-path keys off undoStack emptiness, so without this every streamed
      // card after the first commit was silently never persisted.
      this.pushUndo(workspace, () => {
        if (existing) workspace.entries.set(streamId, existing);
        else workspace.entries.delete(streamId);
      });
    } else if (op.op === 'delta' || op.op === 'ready') {
      // Merge streaming mutations into the existing entry exactly like the compositor.
      const { streamId } = op;
      const existing = workspace.entries.get(streamId);
      if (existing && existing.op.op === 'upsert') {
        const prev = existing.op;
        const extras = op as unknown as StreamExtras;
        const mergedLocalDo = extras.localDo === undefined
          ? prev.localDo
          : prev.localDo === undefined
            ? extras.localDo
            : mergeLocalDoProtocol(prev.localDo, extras.localDo);
        let content = prev.content;
        if (op.content !== undefined) content = op.content;
        if (op.contentDelta !== undefined) content = `${content}${op.contentDelta}`;
        let diagram = prev.diagram;
        if (op.diagram !== undefined) {
          let dContent = diagram?.content;
          if (op.diagram.content !== undefined) dContent = op.diagram.content;
          if (op.diagram.contentDelta !== undefined) dContent = `${dContent ?? ''}${op.diagram.contentDelta}`;
          diagram = {
            format: op.diagram.format ?? diagram?.format ?? 'svg',
            ...(dContent !== undefined ? { content: dContent } : {}),
          };
        }
        workspace.entries.set(streamId, {
          ...existing,
          op: {
            ...prev,
            content,
            ...(op.rect !== undefined ? { rect: op.rect } : {}),
            ...(op.kind !== undefined ? { kind: op.kind } : {}),
            ...(op.zIndex !== undefined ? { zIndex: op.zIndex } : {}),
            ...(op.anchor !== undefined ? { anchor: op.anchor } : {}),
            ...(op.style !== undefined ? { style: op.style } : {}),
            ...(op.semantics !== undefined ? { semantics: op.semantics } : {}),
            ...(op.image !== undefined ? { image: op.image } : {}),
            ...(op.leaderTo !== undefined ? { leaderTo: op.leaderTo } : {}),
            ...(op.quiz !== undefined ? { quiz: op.quiz } : {}),
            ...(diagram !== undefined ? { diagram } : {}),
            ...(extras.quizDeck !== undefined ? { quizDeck: extras.quizDeck } : {}),
            ...(extras.chart !== undefined ? { chart: extras.chart } : {}),
            ...(extras.table !== undefined ? { table: extras.table } : {}),
            ...(extras.figure !== undefined ? { figure: extras.figure } : {}),
            ...(extras.liveSurface !== undefined ? { liveSurface: extras.liveSurface } : {}),
            ...(extras.surfaceMode !== undefined ? { surfaceMode: extras.surfaceMode } : {}),
            ...(extras.opacity !== undefined ? { opacity: extras.opacity } : {}),
            ...(extras.fontSize !== undefined ? { fontSize: extras.fontSize } : {}),
            ...(extras.fontWeight !== undefined ? { fontWeight: extras.fontWeight } : {}),
            ...(extras.fontItalic !== undefined ? { fontItalic: extras.fontItalic } : {}),
            ...(extras.fontFamily !== undefined ? { fontFamily: extras.fontFamily } : {}),
            ...(extras.ttlMs !== undefined ? { ttlMs: extras.ttlMs } : {}),
            ...(mergedLocalDo !== undefined ? { localDo: mergedLocalDo } : {}),
          },
          updatedTs: nowTs,
        });
        this.pushUndo(workspace, () => {
          workspace.entries.set(streamId, existing);
        });
      }
    } else if (op.op === 'cancelled') {
      const existing = workspace.entries.get(op.streamId);
      workspace.entries.delete(op.streamId);
      this.pushUndo(workspace, () => {
        if (existing) workspace.entries.set(op.streamId, existing);
      });
    } else if (op.op === 'clear_all') {
      const before = new Map(workspace.entries);
      workspace.entries.clear();
      this.pushUndo(workspace, () => {
        workspace.entries = new Map(before);
      });
    }
  }

  rewind(hostKey: string, branch = 'main', steps = 1): boolean {
    this.ensureHostLoaded(hostKey);
    if (!isValidSpatialBranchName(branch)) return false;
    if (!Number.isSafeInteger(steps) || steps < 1) return false;
    const workspace = this.workspaces.get(workspaceKey(hostKey, branch));
    if (!workspace) return false;
    // Cursor out of bounds: reject the whole request instead of a partial pop.
    if (steps > workspace.undoStack.length) return false;
    let rewound = false;
    for (let i = 0; i < steps && workspace.undoStack.length > 0; i += 1) {
      workspace.undoStack.pop()!();
      rewound = true;
    }
    return rewound;
  }

  commit(hostKey: string, branch = 'main', label = 'spatial commit', nowTs = Date.now()): SpatialCommitResult {
    this.ensureHostLoaded(hostKey);
    if (!isValidSpatialBranchName(branch)) {
      throw new RangeError(`invalid spatial branch name: ${JSON.stringify(branch)}`);
    }
    const key = workspaceKey(hostKey, branch);
    const workspace = this.workspaces.get(key) ?? {
      hostKey,
      branch,
      entries: new Map<string, SpatialWorkspaceEntry>(),
      undoStack: [],
    };
    this.workspaces.set(key, workspace);
    if (workspace.undoStack.length === 0 && workspace.baseCommitId) {
      const unchanged = this.commits.get(workspace.baseCommitId);
      if (unchanged) {
        this.heads.set(key, unchanged.commitId);
        return { commit: unchanged, alreadyExisted: true };
      }
    }
    // Entry objects are immutable (applyFast always replaces them), so commits share
    // references and equal entries are interned by their content hash.
    const entries = [...workspace.entries.values()].map((entry) => this.internEntry(entry));
    for (const entry of entries) workspace.entries.set(entry.entryId, entry);
    // Content addressing deliberately excludes wall-clock timestamps and labels: two
    // identical spatial snapshots must dedupe to the same immutable object even when
    // they were produced at different times or on different branch names.
    const entriesHash = this.entriesHashOf(entries);
    if (workspace.baseCommitId) {
      const base = this.commits.get(workspace.baseCommitId);
      if (base?.entriesHash === entriesHash) {
        workspace.undoStack.length = 0;
        this.heads.set(key, base.commitId);
        return { commit: base, alreadyExisted: true };
      }
    }
    const parentCommitId = this.heads.get(key);
    const commitId = sha256(stableStringify({ hostKey, parentCommitId, entriesHash }));
    const existing = this.commits.get(commitId);
    if (existing) {
      workspace.baseCommitId = commitId;
      workspace.undoStack.length = 0;
      this.heads.set(key, commitId);
      return { commit: existing, alreadyExisted: true };
    }
    const commit: SpatialCommit = {
      commitId,
      hostKey,
      branch,
      ...(parentCommitId ? { parentCommitId } : {}),
      label,
      entriesHash,
      entries,
      createdTs: nowTs,
    };
    this.commits.set(commitId, commit);
    this.heads.set(key, commitId);
    workspace.baseCommitId = commitId;
    workspace.undoStack.length = 0;
    this.persistCommit(commit);
    return { commit, alreadyExisted: false };
  }

  branch(hostKey: string, fromBranch: string, toBranch: string): boolean {
    if (!isValidSpatialBranchName(fromBranch) || !isValidSpatialBranchName(toBranch)) return false;
    if (fromBranch === toBranch) return false;
    this.ensureHostLoaded(hostKey);
    const fromKey = workspaceKey(hostKey, fromBranch);
    const toKey = workspaceKey(hostKey, toBranch);
    // Never overwrite an existing branch (main included): clobbering would discard
    // its workspace or head and would let a fork pollute the parent/main line.
    if (this.heads.has(toKey) || this.workspaces.has(toKey)) return false;
    const head = this.heads.get(fromKey);
    if (head) {
      this.heads.set(toKey, head);
      // Branch heads must survive restarts even before the branch's first commit
      // (issue #76): without this a branch created and never committed vanishes on
      // process restart.
      this.persistBranchHead(hostKey, toBranch, head);
    }
    const source = this.workspaces.get(fromKey);
    if (!head && !source) return false;
    if (source) {
      this.workspaces.set(toKey, {
        hostKey,
        branch: toBranch,
        ...(source.baseCommitId ? { baseCommitId: source.baseCommitId } : {}),
        // Copy-on-write: the branch shares immutable entry references until its own
        // applyFast replaces a map slot; edits on one branch never mutate the other.
        entries: new Map(source.entries),
        undoStack: [],
      });
    }
    return true;
  }

  /** All commits reachable from `startId`, following both the target parent and merged source. */
  private ancestorCommitIds(startId: string): Set<string> {
    const ancestors = new Set<string>();
    const stack: string[] = [startId];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (ancestors.has(id)) continue;
      ancestors.add(id);
      const commit = this.commits.get(id);
      if (!commit) continue;
      if (commit.parentCommitId) stack.push(commit.parentCommitId);
      if (commit.mergedSourceCommitId) stack.push(commit.mergedSourceCommitId);
    }
    return ancestors;
  }

  /** Breadth-first nearest common ancestor; parent order makes ties deterministic. */
  private commonAncestorId(sourceHead: string, targetAncestors: ReadonlySet<string>): string | undefined {
    const visited = new Set<string>([sourceHead]);
    let frontier: string[] = [sourceHead];
    while (frontier.length > 0) {
      const next: string[] = [];
      for (const id of frontier) {
        const commit = this.commits.get(id);
        if (!commit) continue;
        const parents: Array<string | undefined> = [commit.parentCommitId, commit.mergedSourceCommitId];
        for (const parent of parents) {
          if (!parent || visited.has(parent)) continue;
          if (targetAncestors.has(parent)) return parent;
          visited.add(parent);
          next.push(parent);
        }
      }
      frontier = next;
    }
    return undefined;
  }

  /**
   * Entry-level 3-Way merge (#134 proposal 8): merge `sourceBranch` into `targetBranch`.
   * The merge base is the nearest common ancestor over both the target-parent and
   * merged-source ancestry. Entries are compared by semantic entry JSON (timestamps
   * excluded), and non-overlapping changes are auto-merged into a new commit on the
   * target branch. Overlapping changes never overwrite anything: a stable (entryId-
   * sorted) conflict list is returned; pass `options.resolutions` or
   * `options.defaultResolution` to decide.
   */
  merge(hostKey: string, sourceBranch: string, targetBranch: string, options: SpatialMergeOptions = {}): SpatialMergeResult {
    this.ensureHostLoaded(hostKey);
    if (!isValidSpatialBranchName(sourceBranch) || !isValidSpatialBranchName(targetBranch)) {
      return { ok: false, alreadyUpToDate: false, conflicts: [], reason: 'invalid-branch' };
    }
    const sourceKey = workspaceKey(hostKey, sourceBranch);
    const targetKey = workspaceKey(hostKey, targetBranch);
    const sourceHead = this.heads.get(sourceKey);
    const targetHead = this.heads.get(targetKey);
    const blocked = {
      ok: false,
      alreadyUpToDate: false,
      conflicts: [] as readonly SpatialMergeConflict[],
      ...(sourceHead ? { sourceCommitId: sourceHead } : {}),
      ...(targetHead ? { targetCommitId: targetHead } : {}),
    };
    if (sourceBranch === targetBranch) return { ...blocked, reason: 'same-branch' };
    if (!sourceHead || !this.commits.has(sourceHead)) return { ...blocked, reason: 'missing-source-branch' };
    if (!targetHead || !this.commits.has(targetHead)) return { ...blocked, reason: 'missing-target-branch' };
    const targetWorkspace = this.workspaces.get(targetKey);
    if (targetWorkspace && targetWorkspace.undoStack.length > 0) {
      // A merge would replace uncommitted workspace edits: block instead of losing them.
      return { ...blocked, reason: 'target-has-uncommitted-changes' };
    }

    const targetAncestors = this.ancestorCommitIds(targetHead);
    if (targetAncestors.has(sourceHead)) {
      return { ...blocked, ok: true, alreadyUpToDate: true };
    }

    const sourceCommit = this.commits.get(sourceHead)!;
    if (this.ancestorCommitIds(sourceHead).has(targetHead)) {
      // Fast-forward: the target has no changes the source lacks.
      this.heads.set(targetKey, sourceHead);
      this.persistBranchHead(hostKey, targetBranch, sourceHead);
      if (targetWorkspace) {
        targetWorkspace.entries = new Map(sourceCommit.entries.map((entry) => [entry.entryId, entry]));
        targetWorkspace.baseCommitId = sourceHead;
        targetWorkspace.undoStack.length = 0;
      }
      return {
        ok: true,
        alreadyUpToDate: false,
        conflicts: [],
        baseCommitId: targetHead,
        sourceCommitId: sourceHead,
        targetCommitId: targetHead,
        mergeCommit: sourceCommit,
        entries: sourceCommit.entries.map(cloneEntry),
      };
    }
    // After a merge both ancestry lines matter: without the merged source link a later
    // merge would fall back to an older base and report false conflicts.
    const baseId = this.commonAncestorId(sourceHead, targetAncestors);
    if (!baseId) return { ...blocked, reason: 'no-common-ancestor' };

    const baseCommit = this.commits.get(baseId)!;
    const targetCommit = this.commits.get(targetHead)!;
    const baseEntries = new Map(baseCommit.entries.map((entry) => [entry.entryId, entry]));
    const sourceEntries = new Map(sourceCommit.entries.map((entry) => [entry.entryId, entry]));
    const targetEntries = new Map(targetCommit.entries.map((entry) => [entry.entryId, entry]));
    const entryIds = new Set<string>([
      ...baseCommit.entries.map((entry) => entry.entryId),
      ...sourceCommit.entries.map((entry) => entry.entryId),
      ...targetCommit.entries.map((entry) => entry.entryId),
    ]);
    const hashOf = (entry: SpatialWorkspaceEntry | undefined): string | undefined =>
      entry ? this.entryDigest(entry).entryHash : undefined;
    const semanticOf = (entry: SpatialWorkspaceEntry | undefined): string | undefined =>
      entry ? this.entryDigest(entry).semanticJson : undefined;
    const picked = new Map<string, SpatialWorkspaceEntry | undefined>();
    const conflicts: SpatialMergeConflict[] = [];
    const resolutions = options.resolutions ?? {};
    for (const entryId of entryIds) {
      const baseEntry = baseEntries.get(entryId);
      const sourceEntry = sourceEntries.get(entryId);
      const targetEntry = targetEntries.get(entryId);
      const baseHash = hashOf(baseEntry);
      const sourceHash = hashOf(sourceEntry);
      const targetHash = hashOf(targetEntry);
      const baseSemantic = semanticOf(baseEntry);
      const sourceSemantic = semanticOf(sourceEntry);
      const targetSemantic = semanticOf(targetEntry);
      // Compare semantic entry JSON, not entry hashes: hashes include createdTs/updatedTs,
      // so a branch that merely re-saved unchanged content must not look modified. This
      // also converges the same semantic edit made independently on both branches.
      if (sourceSemantic === targetSemantic) { picked.set(entryId, targetEntry); continue; }
      if (sourceSemantic === baseSemantic) { picked.set(entryId, targetEntry); continue; }
      if (targetSemantic === baseSemantic) { picked.set(entryId, sourceEntry); continue; }
      // Both sides changed the same entry differently (including add/add and delete/modify).
      const explicit = Object.prototype.hasOwnProperty.call(resolutions, entryId)
        ? resolutions[entryId]
        : undefined;
      const resolution = explicit ?? options.defaultResolution;
      if (resolution === 'source') { picked.set(entryId, sourceEntry); continue; }
      if (resolution === 'target') { picked.set(entryId, targetEntry); continue; }
      const kind: SpatialMergeConflictKind = !baseEntry
        ? 'both-added'
        : !sourceEntry
          ? 'source-deleted'
          : !targetEntry
            ? 'target-deleted'
            : 'both-modified';
      conflicts.push({
        entryId,
        kind,
        ...(baseHash ? { baseHash } : {}),
        ...(sourceHash ? { sourceHash } : {}),
        ...(targetHash ? { targetHash } : {}),
        ...(baseEntry ? { base: cloneEntry(baseEntry) } : {}),
        ...(sourceEntry ? { source: cloneEntry(sourceEntry) } : {}),
        ...(targetEntry ? { target: cloneEntry(targetEntry) } : {}),
      });
    }
    // Stable, branch-argument-independent conflict ordering (code-unit entryId compare).
    conflicts.sort((a, b) => (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0));
    if (conflicts.length > 0) {
      return {
        ok: false,
        alreadyUpToDate: false,
        conflicts,
        baseCommitId: baseId,
        sourceCommitId: sourceHead,
        targetCommitId: targetHead,
        reason: 'conflicts',
      };
    }

    const order = new Set<string>([
      ...targetCommit.entries.map((entry) => entry.entryId),
      ...sourceCommit.entries.map((entry) => entry.entryId),
      ...picked.keys(),
    ]);
    const mergedEntries: SpatialWorkspaceEntry[] = [];
    for (const entryId of order) {
      const entry = picked.get(entryId);
      if (entry) mergedEntries.push(this.internEntry(entry));
    }
    const entriesHash = this.entriesHashOf(mergedEntries);
    if (entriesHash === targetCommit.entriesHash) {
      return {
        ok: true,
        alreadyUpToDate: true,
        conflicts: [],
        baseCommitId: baseId,
        sourceCommitId: sourceHead,
        targetCommitId: targetHead,
      };
    }

    // The merged source head is part of the commit preimage so two merges of different
    // source heads with the same resulting entries keep distinct ancestry records.
    const commitId = sha256(stableStringify({ hostKey, parentCommitId: targetHead, entriesHash, mergedSourceCommitId: sourceHead }));
    let mergeCommit = this.commits.get(commitId);
    let created = false;
    if (!mergeCommit) {
      mergeCommit = {
        commitId,
        hostKey,
        branch: targetBranch,
        parentCommitId: targetHead,
        mergedSourceCommitId: sourceHead,
        label: options.label ?? `merge ${sourceBranch} into ${targetBranch}`,
        entriesHash,
        entries: mergedEntries,
        createdTs: options.nowTs ?? Date.now(),
      };
      this.commits.set(commitId, mergeCommit);
      created = true;
    }
    this.heads.set(targetKey, commitId);
    let workspace = targetWorkspace;
    if (!workspace) {
      workspace = { hostKey, branch: targetBranch, entries: new Map(), undoStack: [] };
      this.workspaces.set(targetKey, workspace);
    }
    workspace.entries = new Map(mergedEntries.map((entry) => [entry.entryId, entry]));
    workspace.baseCommitId = commitId;
    workspace.undoStack.length = 0;
    if (created) this.persistCommit(mergeCommit);
    else this.persistBranchHead(hostKey, targetBranch, commitId);
    return {
      ok: true,
      alreadyUpToDate: false,
      conflicts: [],
      baseCommitId: baseId,
      sourceCommitId: sourceHead,
      targetCommitId: targetHead,
      mergeCommit,
      entries: mergedEntries.map(cloneEntry),
    };
  }

  /**
   * Durable commit-to-commit diff. Reads immutable committed snapshots from the
   * commit store after lazy-loading persisted hosts, and never touches the mutable
   * workspace undoStack. Equality is semantic (timestamps excluded) to match merge.
   * Unknown commit ids fail closed with undefined rather than fabricating a result.
   */
  diff(commitA: string, commitB: string): SpatialCommitDiff | undefined {
    this.ensureAllHostsLoaded();
    const before = this.commits.get(commitA);
    const after = this.commits.get(commitB);
    if (!before || !after) return undefined;
    const beforeEntries = new Map(before.entries.map((entry) => [entry.entryId, entry]));
    const afterEntries = new Map(after.entries.map((entry) => [entry.entryId, entry]));
    const ids = new Set<string>([...beforeEntries.keys(), ...afterEntries.keys()]);
    const sortedIds = [...ids].sort();
    const added: SpatialWorkspaceEntry[] = [];
    const removed: SpatialWorkspaceEntry[] = [];
    const modified: SpatialDiffModifiedEntry[] = [];
    let unchangedCount = 0;
    for (const entryId of sortedIds) {
      const oldEntry = beforeEntries.get(entryId);
      const newEntry = afterEntries.get(entryId);
      if (!oldEntry && newEntry) {
        added.push(cloneEntry(newEntry));
      } else if (oldEntry && !newEntry) {
        removed.push(cloneEntry(oldEntry));
      } else if (oldEntry && newEntry) {
        if (semanticEntryJson(oldEntry) === semanticEntryJson(newEntry)) unchangedCount += 1;
        else modified.push({ entryId, before: cloneEntry(oldEntry), after: cloneEntry(newEntry) });
      }
    }
    return {
      fromCommitId: before.commitId,
      toCommitId: after.commitId,
      added,
      removed,
      modified,
      unchangedCount,
    };
  }


  status(hostKey: string, branch = 'main'): SpatialWorkspaceStatus | undefined {
    this.ensureHostLoaded(hostKey);
    if (!isValidSpatialBranchName(branch)) return undefined;
    const workspace = this.workspaces.get(workspaceKey(hostKey, branch));
    if (!workspace) return undefined;
    return {
      hostKey,
      branch,
      ...(workspace.baseCommitId ? { baseCommitId: workspace.baseCommitId } : {}),
      entries: [...workspace.entries.values()].map(cloneEntry),
      uncommittedCount: workspace.undoStack.length,
      rewindDepth: workspace.undoStack.length,
    };
  }

  listStatuses(): readonly SpatialWorkspaceStatus[] {
    this.ensureAllHostsLoaded();
    return [...this.workspaces.keys()]
      .map((key) => {
        const [hostKey, branch] = key.split('\u0000');
        return this.status(hostKey!, branch!);
      })
      .filter((status): status is SpatialWorkspaceStatus => status !== undefined);
  }

  /** Zero-copy workspace summaries for the observe hot path — never clones entries. */
  listStatusSummaries(): readonly SpatialWorkspaceSummary[] {
    this.ensureAllHostsLoaded();
    const summaries: SpatialWorkspaceSummary[] = [];
    for (const workspace of this.workspaces.values()) {
      summaries.push({
        hostKey: workspace.hostKey,
        branch: workspace.branch,
        entryCount: workspace.entries.size,
        ...(workspace.baseCommitId ? { baseCommitId: workspace.baseCommitId } : {}),
        uncommittedCount: workspace.undoStack.length,
        rewindDepth: workspace.undoStack.length,
        entries: [],
      });
    }
    return summaries;
  }

  listCommits(hostKey?: string, branch?: string): readonly SpatialCommit[] {
    if (branch !== undefined && !isValidSpatialBranchName(branch)) return [];
    if (hostKey) this.ensureHostLoaded(hostKey);
    else this.ensureAllHostsLoaded();
    return [...this.commits.values()]
      .filter((commit) => (!hostKey || commit.hostKey === hostKey) && (!branch || commit.branch === branch))
      .sort((a, b) => b.createdTs - a.createdTs)
      .map((commit) => ({ ...commit, entries: commit.entries.map(cloneEntry) }));
  }

  /**
   * Last-writer-wins mutable state with optimistic version checking. Models hold only
   * summaries/versions; large immutable artifacts live in history blobs and are paged in on demand.
   */
  updateStateOptimistic(
    hostKey: string,
    branch: string,
    state: unknown,
    expectedVersion: number,
    nowTs = Date.now(),
  ): VersionedSpatialState | null {
    if (!isValidSpatialBranchName(branch)) return null;
    const key = workspaceKey(hostKey, branch);
    const existing = this.states.get(key);
    const currentVersion = existing?.version ?? 0;
    if (currentVersion !== expectedVersion) return null;
    const next: VersionedSpatialState = {
      hostKey,
      branch,
      version: currentVersion + 1,
      state,
      updatedTs: nowTs,
    };
    this.states.set(key, next);
    this.persistState(next);
    return { ...next };
  }

  readState<T = unknown>(hostKey: string, branch = 'main'): VersionedSpatialState<T> | undefined {
    if (!isValidSpatialBranchName(branch)) return undefined;
    const state = this.states.get(workspaceKey(hostKey, branch));
    return state ? ({ ...state } as VersionedSpatialState<T>) : undefined;
  }

  putHistoryBlob(kind: string, payload: unknown, nowTs = Date.now()): HistoryBlobRef {
    const json = stableStringify(payload);
    const blobHash = sha256(json);
    const ref = {
      blobHash,
      kind,
      sizeBytes: Buffer.byteLength(json),
      createdTs: nowTs,
    };
    if (!this.historyBlobs.has(blobHash)) {
      this.rememberHistoryBlob(blobHash, { kind, payload, sizeBytes: ref.sizeBytes, createdTs: nowTs });
      this.persistHistoryBlob(ref, payload);
    } else {
      this.touchHistoryBlob(blobHash);
    }
    return ref;
  }

  /** Insert/refresh at the MRU end; evict the oldest blobs beyond the count OR byte budget. */
  private rememberHistoryBlob(blobHash: string, blob: CachedHistoryBlob): void {
    const previous = this.historyBlobs.get(blobHash);
    if (previous) {
      this.historyBlobs.delete(blobHash);
      this.historyBlobCacheBytes -= previous.sizeBytes;
    }
    // A single object larger than the whole budget is never cached: evicting the whole
    // working set still would not fit it. Durable stores reload it on each read instead.
    if (blob.sizeBytes > this.maxHistoryBlobBytes) return;
    this.historyBlobs.set(blobHash, blob);
    this.historyBlobCacheBytes += blob.sizeBytes;
    while (
      this.historyBlobs.size > this.maxHistoryBlobCache
      || this.historyBlobCacheBytes > this.maxHistoryBlobBytes
    ) {
      const oldest = this.historyBlobs.keys().next().value;
      if (oldest === undefined) break;
      const evicted = this.historyBlobs.get(oldest);
      this.historyBlobs.delete(oldest);
      if (evicted) this.historyBlobCacheBytes -= evicted.sizeBytes;
    }
  }

  private touchHistoryBlob(blobHash: string): void {
    const blob = this.historyBlobs.get(blobHash);
    if (!blob) return;
    this.historyBlobs.delete(blobHash);
    this.historyBlobs.set(blobHash, blob);
  }

  getHistoryBlob<T = unknown>(blobHash: string): T | undefined {
    const cached = this.historyBlobs.get(blobHash);
    if (cached) {
      this.touchHistoryBlob(blobHash);
      return cached.payload as T | undefined;
    }
    // Cold (LRU-evicted) blobs reload on demand from the durable implementation.
    const loaded = this.loadHistoryBlob(blobHash);
    if (!loaded) return undefined;
    this.rememberHistoryBlob(blobHash, loaded);
    return loaded.payload as T | undefined;
  }

  /** Databases override this to reload an LRU-evicted blob from `history_blobs`. */
  protected loadHistoryBlob(_blobHash: string): CachedHistoryBlob | undefined { return undefined; }

  /** Current in-memory history blob cache usage, including the byte budget counters. */
  historyBlobCacheStats(): { readonly count: number; readonly bytes: number; readonly maxCount: number; readonly maxBytes: number } {
    return {
      count: this.historyBlobs.size,
      bytes: this.historyBlobCacheBytes,
      maxCount: this.maxHistoryBlobCache,
      maxBytes: this.maxHistoryBlobBytes,
    };
  }

  listHistoryBlobs(kind?: string, offset = 0, limit = 50): HistoryBlobPage {
    const entries = [...this.historyBlobs.entries()]
      .filter(([, blob]) => !kind || blob.kind === kind)
      .sort((a, b) => b[1].createdTs - a[1].createdTs)
      .map(([blobHash, blob]) => ({
        blobHash,
        kind: blob.kind,
        sizeBytes: blob.sizeBytes,
        createdTs: blob.createdTs,
      }));
    const page = entries.slice(offset, offset + limit);
    return {
      entries: page,
      ...(offset + limit < entries.length ? { nextOffset: offset + limit } : {}),
    };
  }

  /** Hooks overridden by durable implementations. */

  /** Entries currently held only by open workspaces; used to keep blob payloads referenced by uncommitted state. */
  protected spatialGCLiveWorkspaceEntries(): readonly SpatialWorkspaceEntry[] {
    const entries: SpatialWorkspaceEntry[] = [];
    for (const workspace of this.workspaces.values()) entries.push(...workspace.entries.values());
    return entries;
  }

  /** In-memory reachability snapshot: committed entries are the only object-GC roots. */
  protected spatialGCSnapshot(): SpatialGCSnapshot {
    this.ensureAllHostsLoaded();
    const objects: SpatialGCObjectRow[] = [];
    for (const [entryHash, entry] of this.entryObjects) {
      objects.push({ entryHash, opJson: this.entryDigest(entry).objectJson });
    }
    const historyBlobs: SpatialGCHistoryBlobRow[] = [];
    for (const [blobHash, blob] of this.historyBlobs) {
      historyBlobs.push({ blobHash, payloadJson: stableStringify(blob.payload), sizeBytes: blob.sizeBytes });
    }
    const reachableObjectHashes = new Set<string>();
    const seedTexts: string[] = [];
    for (const commit of this.commits.values()) {
      for (const entry of commit.entries) {
        const digest = this.entryDigest(entry);
        reachableObjectHashes.add(digest.entryHash);
        seedTexts.push(digest.objectJson);
      }
    }
    for (const state of this.states.values()) seedTexts.push(stableStringify(state.state));
    for (const entry of this.spatialGCLiveWorkspaceEntries()) seedTexts.push(this.entryDigest(entry).objectJson);
    const missingObjectHashes = [...reachableObjectHashes].filter((hash) => !this.entryObjects.has(hash)).sort();
    return { objects, historyBlobs, reachableObjectHashes, seedTexts, missingObjectHashes, errors: [] };
  }

  protected spatialGCVacuum(): boolean { return false; }

  protected applySpatialGCDeletions(objectHashes: readonly string[], blobHashes: readonly string[]): void {
    for (const hash of objectHashes) this.entryObjects.delete(hash);
    for (const hash of blobHashes) {
      const blob = this.historyBlobs.get(hash);
      if (blob) this.historyBlobCacheBytes = Math.max(0, this.historyBlobCacheBytes - blob.sizeBytes);
      this.historyBlobs.delete(hash);
    }
  }

  /** Shared GC planner/executor over an in-memory or SQLite raw snapshot. */
  protected runSpatialGC(snapshot: SpatialGCSnapshot, options: SpatialGCOptions = {}): SpatialGCResult {
    const dryRun = options.dryRun === true;
    const candidates = new Set(snapshot.historyBlobs.map((blob) => blob.blobHash));
    const byHash = new Map(snapshot.historyBlobs.map((blob) => [blob.blobHash, blob]));
    const reachableBlobHashes = new Set<string>();
    for (const text of snapshot.seedTexts) collectSpatialGCBlobRefs(text, candidates, reachableBlobHashes);
    // Referenced blobs may themselves embed another blob hash: compute the transitive closure.
    for (let cursor = 0; cursor < reachableBlobHashes.size; cursor += 1) {
      const hash = [...reachableBlobHashes][cursor]!;
      const blob = byHash.get(hash);
      if (blob) collectSpatialGCBlobRefs(blob.payloadJson, candidates, reachableBlobHashes);
    }
    const unreachableObjects = snapshot.objects.filter((object) => !snapshot.reachableObjectHashes.has(object.entryHash));
    const unreachableBlobs = snapshot.historyBlobs.filter((blob) => !reachableBlobHashes.has(blob.blobHash));
    const objectWouldReclaim = unreachableObjects.reduce((total, object) => total + Buffer.byteLength(object.opJson), 0);
    const blobWouldReclaim = unreachableBlobs.reduce((total, blob) => total + blob.sizeBytes, 0);
    const missing = [...snapshot.missingObjectHashes].sort();
    const errors = [...snapshot.errors];
    if (missing.length > 0) errors.push(`missing reachable spatial_objects: ${missing.join(', ')}`);
    const ok = errors.length === 0;
    let deletedObjects = 0; let deletedHistoryBlobs = 0; let reclaimedBytes = 0; let compacted = false;
    if (!dryRun && ok) {
      if (unreachableObjects.length > 0 || unreachableBlobs.length > 0) {
        this.applySpatialGCDeletions(unreachableObjects.map((object) => object.entryHash), unreachableBlobs.map((blob) => blob.blobHash));
      }
      deletedObjects = unreachableObjects.length;
      deletedHistoryBlobs = unreachableBlobs.length;
      reclaimedBytes = objectWouldReclaim + blobWouldReclaim;
      if (options.vacuum === true) compacted = this.spatialGCVacuum();
    }
    return {
      ok,
      dryRun,
      objects: {
        scanned: snapshot.objects.length,
        reachable: snapshot.objects.length - unreachableObjects.length,
        unreachable: unreachableObjects.length,
        deleted: deletedObjects,
        reclaimedBytes: dryRun || !ok ? 0 : objectWouldReclaim,
      },
      historyBlobs: {
        scanned: snapshot.historyBlobs.length,
        reachable: snapshot.historyBlobs.length - unreachableBlobs.length,
        unreachable: unreachableBlobs.length,
        deleted: deletedHistoryBlobs,
        reclaimedBytes: dryRun || !ok ? 0 : blobWouldReclaim,
      },
      deletedObjects,
      deletedHistoryBlobs,
      wouldDeleteObjects: ok ? unreachableObjects.length : 0,
      wouldDeleteHistoryBlobs: ok ? unreachableBlobs.length : 0,
      reclaimedBytes,
      wouldReclaimBytes: ok ? objectWouldReclaim + blobWouldReclaim : 0,
      missingObjectHashes: missing,
      errors,
      compacted,
    };
  }

  /** Reclaim content-addressed entry objects and history blobs not referenced by any commit/state/workspace. */
  gc(options: SpatialGCOptions = {}): SpatialGCResult {
    return this.runSpatialGC(this.spatialGCSnapshot(), options);
  }

  /** Alias for GC with optional SQLite VACUUM page reclamation. */
  compact(options: SpatialGCOptions = {}): SpatialGCResult {
    return this.gc({ ...options, vacuum: options.vacuum ?? true });
  }

  /** Friendly alias for callers that prefer a descriptive name. */
  collectGarbage(options: SpatialGCOptions = {}): SpatialGCResult {
    return this.gc(options);
  }

  protected persistBranchHead(_hostKey: string, _branch: string, _commitId: string): void {}
  protected persistCommit(_commit: SpatialCommit): void {}
  protected persistState(_state: VersionedSpatialState): void {}
  protected persistHistoryBlob(_ref: HistoryBlobRef, _payload: unknown): void {}

  close(): void {}
}

/** Durable single-file SQLite Spatial LayerFS. Commits are loaded eagerly so remount is a memory lookup (~50ms). */
export async function openSqliteSpatialLayerFS(
  dbPath: string,
  options: { readonly maxUndoDepth?: number; readonly maxHistoryBlobCache?: number; readonly maxHistoryBlobBytes?: number } = {},
): Promise<InMemorySpatialLayerFS> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  // Migrate the pre-#134 spatial_objects(content_hash, json) snapshot cache into the new
  // entry-level (entry_hash, op_json) table. `spatial_commits.entries_json` keeps the
  // legacy full-array read path, so even an unmigrated object row is recoverable.
  const legacyObjectColumns = db.prepare('PRAGMA table_info(spatial_objects)').all() as Array<{ name: string }>;
  if (legacyObjectColumns.length > 0 && !legacyObjectColumns.some((column) => column.name === 'entry_hash')) {
    const legacyRows = db.prepare('SELECT json FROM spatial_objects').all() as Array<{ json: string }>;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('ALTER TABLE spatial_objects RENAME TO spatial_objects_legacy');
      db.exec('CREATE TABLE spatial_objects (entry_hash TEXT PRIMARY KEY, op_json TEXT NOT NULL)');
      const insertObject = db.prepare('INSERT OR IGNORE INTO spatial_objects (entry_hash, op_json) VALUES (?, ?)');
      for (const legacy of legacyRows) {
        let parsed: unknown;
        try { parsed = JSON.parse(legacy.json); } catch { continue; }
        if (!Array.isArray(parsed)) continue;
        for (const item of parsed) {
          if (!item || typeof item !== 'object' || typeof (item as { entryId?: unknown }).entryId !== 'string') continue;
          const entry = item as SpatialWorkspaceEntry;
          insertObject.run(spatialEntryHash(entry), JSON.stringify(entry));
        }
      }
      db.exec('DROP TABLE spatial_objects_legacy');
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  // No locking_mode=EXCLUSIVE (issue #65 P1): WAL already gives snapshot isolation for
  // readers while a writer commits; EXCLUSIVE only bought contention for other processes.
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    -- Bounded writer wait (issue #105/#115): concurrent MCP clients must retry
    -- instead of failing instantly with SQLITE_BUSY.
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS spatial_objects (
      entry_hash TEXT PRIMARY KEY,
      op_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS spatial_commits (
      commit_id TEXT PRIMARY KEY,
      host_key TEXT NOT NULL,
      branch TEXT NOT NULL,
      parent_commit_id TEXT,
      merged_source_commit_id TEXT,
      label TEXT NOT NULL,
      entries_hash TEXT NOT NULL,
      entries_json TEXT NOT NULL,
      created_ts INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS spatial_heads (
      host_key TEXT NOT NULL,
      branch TEXT NOT NULL,
      commit_id TEXT NOT NULL,
      PRIMARY KEY (host_key, branch)
    );
    CREATE INDEX IF NOT EXISTS spatial_commits_host_branch ON spatial_commits(host_key, branch, created_ts DESC);
    CREATE TABLE IF NOT EXISTS spatial_state (
      host_key TEXT NOT NULL,
      branch TEXT NOT NULL,
      version INTEGER NOT NULL,
      state_json TEXT NOT NULL,
      updated_ts INTEGER NOT NULL,
      PRIMARY KEY (host_key, branch)
    );
    CREATE TABLE IF NOT EXISTS history_blobs (
      blob_hash TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      created_ts INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS history_blobs_kind_created ON history_blobs(kind, created_ts DESC);
  `);

  // Older databases predate merge ancestry: add the nullable column in place.
  const commitColumns = db.prepare('PRAGMA table_info(spatial_commits)').all() as Array<{ name: string }>;
  if (!commitColumns.some((column) => column.name === 'merged_source_commit_id')) {
    db.exec('ALTER TABLE spatial_commits ADD COLUMN merged_source_commit_id TEXT');
  }

  // Reuse prepared statements (issue #105): db.prepare() per commit/state/blob call
  // recompiled SQL on every hot-path write.
  const stmtCache = new Map<string, ReturnType<typeof db.prepare>>();
  const prepared = (sql: string) => {
    let stmt = stmtCache.get(sql);
    if (!stmt) {
      stmt = db.prepare(sql);
      stmtCache.set(sql, stmt);
    }
    return stmt;
  };
  const SQL = {
    insertCommit: `INSERT OR IGNORE INTO spatial_commits
      (commit_id, host_key, branch, parent_commit_id, merged_source_commit_id, label, entries_hash, entries_json, created_ts)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    insertObject: 'INSERT OR IGNORE INTO spatial_objects (entry_hash, op_json) VALUES (?, ?)',
    selectObject: 'SELECT op_json FROM spatial_objects WHERE entry_hash = ?',
    upsertHead: `INSERT INTO spatial_heads (host_key, branch, commit_id) VALUES (?, ?, ?)
      ON CONFLICT(host_key, branch) DO UPDATE SET commit_id = excluded.commit_id`,
    upsertState: `INSERT INTO spatial_state (host_key, branch, version, state_json, updated_ts) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(host_key, branch) DO UPDATE SET
        version = excluded.version,
        state_json = excluded.state_json,
        updated_ts = excluded.updated_ts`,
    insertStateIfAbsent: `INSERT INTO spatial_state (host_key, branch, version, state_json, updated_ts)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(host_key, branch) DO NOTHING`,
    casState: `UPDATE spatial_state
      SET version = ?, state_json = ?, updated_ts = ?
      WHERE host_key = ? AND branch = ? AND version = ?`,
    selectState: 'SELECT * FROM spatial_state WHERE host_key = ? AND branch = ?',
    insertBlob: 'INSERT OR IGNORE INTO history_blobs (blob_hash, kind, payload_json, size_bytes, created_ts) VALUES (?, ?, ?, ?, ?)',
    selectBlob: 'SELECT payload_json, kind, size_bytes, created_ts FROM history_blobs WHERE blob_hash = ?',
    listBlobsByKind: 'SELECT blob_hash, kind, size_bytes, created_ts FROM history_blobs WHERE kind = ? ORDER BY created_ts DESC LIMIT ? OFFSET ?',
    listBlobs: 'SELECT blob_hash, kind, size_bytes, created_ts FROM history_blobs ORDER BY created_ts DESC LIMIT ? OFFSET ?',
    selectCommitsByHost: 'SELECT * FROM spatial_commits WHERE host_key = ? ORDER BY created_ts ASC',
    selectHeadsByHost: 'SELECT host_key, branch, commit_id FROM spatial_heads WHERE host_key = ?',
    selectDistinctHosts: 'SELECT DISTINCT host_key FROM spatial_commits UNION SELECT DISTINCT host_key FROM spatial_heads',
  } as const;

  type CommitRow = {
    commit_id: string;
    host_key: string;
    branch: string;
    parent_commit_id: string | null;
    merged_source_commit_id: string | null;
    label: string;
    entries_hash: string;
    entries_json: string;
    created_ts: number;
  };
  class SqliteSpatialLayerFS extends InMemorySpatialLayerFS {
    private readonly loadedHostKeys = new Set<string>();
    private allHostKeysLoaded = false;

    /** Resolve a commit row: legacy rows hold the full entries array, new rows a
     *  lightweight entryId -> entry_hash manifest pointing into spatial_objects. */
    private resolveCommitRow(row: CommitRow): SpatialCommit {
      const parsed = JSON.parse(row.entries_json) as unknown;
      let entries: SpatialWorkspaceEntry[];
      if (Array.isArray(parsed)) {
        entries = parsed as SpatialWorkspaceEntry[];
      } else if (parsed && typeof parsed === 'object') {
        entries = [];
        for (const [entryId, entryHash] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof entryHash !== 'string') continue;
          const entry = this.resolveEntryObject(entryHash);
          if (!entry) throw new Error(`spatial_objects missing ${entryHash} for entry ${entryId} in commit ${row.commit_id}`);
          if (entry.entryId === entryId) entries.push(entry);
        }
      } else {
        entries = [];
      }
      return {
        commitId: row.commit_id,
        hostKey: row.host_key,
        branch: row.branch,
        ...(row.parent_commit_id ? { parentCommitId: row.parent_commit_id } : {}),
        ...(row.merged_source_commit_id ? { mergedSourceCommitId: row.merged_source_commit_id } : {}),
        label: row.label,
        entriesHash: row.entries_hash,
        entries,
        createdTs: row.created_ts,
      };
    }

    private resolveEntryObject(entryHash: string): SpatialWorkspaceEntry | undefined {
      const cached = this.entryObjects.get(entryHash);
      if (cached) return cached;
      const row = prepared(SQL.selectObject).get(entryHash) as { op_json: string } | undefined;
      if (!row) return undefined;
      const entry = JSON.parse(row.op_json) as SpatialWorkspaceEntry;
      // Seed the digest cache so an immediate re-commit never re-hashes the payload.
      this.entryDigest(entry);
      this.entryObjects.set(entryHash, entry);
      return entry;
    }

    /** Lazy-load commits/heads per hostKey instead of parsing the entire DB at open (issue #105). */
    private loadHost(hostKey: string): void {
      if (this.loadedHostKeys.has(hostKey)) return;
      this.loadedHostKeys.add(hostKey);
      const rows = prepared(SQL.selectCommitsByHost).all(hostKey) as CommitRow[];
      for (const row of rows) {
        if (!this.commits.has(row.commit_id)) this.commits.set(row.commit_id, this.resolveCommitRow(row));
      }
      const heads = prepared(SQL.selectHeadsByHost).all(hostKey) as Array<{ host_key: string; branch: string; commit_id: string }>;
      for (const head of heads) {
        this.heads.set(workspaceKey(head.host_key, head.branch), head.commit_id);
      }
    }

    protected override ensureHostLoaded(hostKey: string): void {
      this.loadHost(hostKey);
    }

    protected override ensureAllHostsLoaded(): void {
      if (this.allHostKeysLoaded) return;
      this.allHostKeysLoaded = true;
      const hosts = prepared(SQL.selectDistinctHosts).all() as Array<{ host_key: string }>;
      for (const host of hosts) this.loadHost(host.host_key);
    }

    protected override persistCommit(commit: SpatialCommit): void {
      // Entry-level content-addressed dedupe (#134 proposal 8): one row per immutable
      // entry object, while the commit row keeps only the lightweight entryId ->
      // entry_hash manifest (legacy commits still hold a full entries_json array).
      const manifest: Record<string, string> = {};
      for (const entry of commit.entries) manifest[entry.entryId] = this.entryDigest(entry).entryHash;
      const manifestJson = JSON.stringify(manifest);
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const entry of commit.entries) {
          const digest = this.entryDigest(entry);
          prepared(SQL.insertObject).run(digest.entryHash, digest.objectJson);
        }
        prepared(SQL.insertCommit).run(
          commit.commitId,
          commit.hostKey,
          commit.branch,
          commit.parentCommitId ?? null,
          commit.mergedSourceCommitId ?? null,
          commit.label,
          commit.entriesHash,
          manifestJson,
          commit.createdTs,
        );
        prepared(SQL.upsertHead).run(commit.hostKey, commit.branch, commit.commitId);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      this.loadedHostKeys.add(commit.hostKey);
    }

    protected override persistBranchHead(hostKey: string, branch: string, commitId: string): void {
      prepared(SQL.upsertHead).run(hostKey, branch, commitId);
    }

    protected override persistState(state: VersionedSpatialState): void {
      prepared(SQL.upsertState)
        .run(state.hostKey, state.branch, state.version, JSON.stringify(state.state), state.updatedTs);
    }

    protected override persistHistoryBlob(ref: HistoryBlobRef, payload: unknown): void {
      prepared(SQL.insertBlob).run(ref.blobHash, ref.kind, JSON.stringify(payload), ref.sizeBytes, ref.createdTs);
    }

    override updateStateOptimistic(
      hostKey: string,
      branch: string,
      state: unknown,
      expectedVersion: number,
      nowTs = Date.now(),
    ): VersionedSpatialState | null {
      // Atomic SQL compare-and-swap (issue #65 P1): the version check rides the UPDATE
      // itself, so two concurrent writers can never both pass a read-check-write race.
      const nextVersion = expectedVersion + 1;
      const stateJson = JSON.stringify(state);
      // Insert-or-init + CAS update share one IMMEDIATE transaction so the in-memory
      // mirror (this.states) is only advanced after the durable row committed.
      db.exec('BEGIN IMMEDIATE');
      try {
        prepared(SQL.insertStateIfAbsent).run(hostKey, branch, 0, 'null', nowTs);
        const result = prepared(SQL.casState)
          .run(nextVersion, stateJson, nowTs, hostKey, branch, expectedVersion);
        if (Number(result.changes) !== 1) {
          db.exec('ROLLBACK');
          this.syncStateCache(hostKey, branch);
          return null;
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      const next: VersionedSpatialState = {
        hostKey,
        branch,
        version: nextVersion,
        state,
        updatedTs: nowTs,
      };
      this.states.set(workspaceKey(hostKey, branch), next);
      return { ...next };
    }

    /** Reload one state row into the in-memory mirror so base-class readers stay coherent. */
    private syncStateCache(hostKey: string, branch: string): void {
      const row = prepared(SQL.selectState).get(hostKey, branch) as {
        host_key: string; branch: string; version: number; state_json: string; updated_ts: number;
      } | undefined;
      const key = workspaceKey(hostKey, branch);
      if (!row) {
        this.states.delete(key);
        return;
      }
      this.states.set(key, {
        hostKey: row.host_key,
        branch: row.branch,
        version: row.version,
        state: JSON.parse(row.state_json) as unknown,
        updatedTs: row.updated_ts,
      });
    }

    override readState<T = unknown>(hostKey: string, branch = 'main'): VersionedSpatialState<T> | undefined {
      const row = prepared(SQL.selectState)
        .get(hostKey, branch) as { host_key: string; branch: string; version: number; state_json: string; updated_ts: number } | undefined;
      if (!row) {
        this.states.delete(workspaceKey(hostKey, branch));
        return undefined;
      }
      const state = {
        hostKey: row.host_key,
        branch: row.branch,
        version: row.version,
        state: JSON.parse(row.state_json) as T,
        updatedTs: row.updated_ts,
      };
      this.states.set(workspaceKey(hostKey, branch), state as VersionedSpatialState);
      return state;
    }

    override getHistoryBlob<T = unknown>(blobHash: string): T | undefined {
      return super.getHistoryBlob<T>(blobHash);
    }

    /** LRU-evicted history blobs come back from SQLite only when they are read again. */
    protected override loadHistoryBlob(blobHash: string): CachedHistoryBlob | undefined {
      const row = prepared(SQL.selectBlob).get(blobHash) as
        | { payload_json: string; kind: string; size_bytes: number; created_ts: number }
        | undefined;
      if (!row) return undefined;
      return {
        kind: row.kind,
        payload: JSON.parse(row.payload_json) as unknown,
        sizeBytes: row.size_bytes,
        createdTs: row.created_ts,
      };
    }

    override listHistoryBlobs(kind?: string, offset = 0, limit = 50): HistoryBlobPage {
      const rows = (kind
        ? prepared(SQL.listBlobsByKind).all(kind, limit + 1, offset)
        : prepared(SQL.listBlobs).all(limit + 1, offset)) as Array<{
          blob_hash: string; kind: string; size_bytes: number; created_ts: number;
        }>;
      const entries = rows.slice(0, limit).map((row) => ({
        blobHash: row.blob_hash,
        kind: row.kind,
        sizeBytes: row.size_bytes,
        createdTs: row.created_ts,
      }));
      return {
        entries,
        ...(rows.length > limit ? { nextOffset: offset + limit } : {}),
      };
    }


    /** SQLite GC snapshot: read raw manifests + tables so a missing object does not throw before we can report it. */
    protected override spatialGCSnapshot(): SpatialGCSnapshot {
      const commitRows = prepared('SELECT entries_json FROM spatial_commits').all() as Array<{ entries_json: string }>;
      const objectRows = prepared('SELECT entry_hash, op_json FROM spatial_objects').all() as Array<{ entry_hash: string; op_json: string }>;
      const blobRows = prepared('SELECT blob_hash, payload_json, size_bytes FROM history_blobs').all() as Array<{ blob_hash: string; payload_json: string; size_bytes: number }>;
      const stateRows = prepared('SELECT state_json FROM spatial_state').all() as Array<{ state_json: string }>;
      const reachableObjectHashes = new Set<string>();
      const seedTexts: string[] = [];
      const errors: string[] = [];
      for (const row of commitRows) {
        seedTexts.push(row.entries_json);
        let parsed: unknown;
        try { parsed = JSON.parse(row.entries_json); } catch { errors.push('malformed spatial_commits.entries_json'); continue; }
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (!item || typeof item !== 'object' || typeof (item as { entryId?: unknown }).entryId !== 'string') {
              errors.push('malformed legacy spatial_commits.entries_json entry'); continue;
            }
            try { reachableObjectHashes.add(spatialEntryHash(item as SpatialWorkspaceEntry)); }
            catch { errors.push('unhashable legacy spatial_commits.entries_json entry'); }
          }
        } else if (parsed && typeof parsed === 'object') {
          for (const value of Object.values(parsed as Record<string, unknown>)) {
            if (typeof value === 'string') reachableObjectHashes.add(value);
            else errors.push('malformed spatial_commits.entries_json manifest');
          }
        } else {
          errors.push('malformed spatial_commits.entries_json shape');
        }
      }
      const objects = objectRows.map((row) => ({ entryHash: row.entry_hash, opJson: row.op_json }));
      const objectByHash = new Map(objects.map((object) => [object.entryHash, object]));
      for (const hash of reachableObjectHashes) {
        const object = objectByHash.get(hash);
        if (object) seedTexts.push(object.opJson);
      }
      for (const row of stateRows) seedTexts.push(row.state_json);
      for (const state of this.states.values()) seedTexts.push(stableStringify(state.state));
      for (const entry of this.spatialGCLiveWorkspaceEntries()) seedTexts.push(this.entryDigest(entry).objectJson);
      const missingObjectHashes = [...reachableObjectHashes].filter((hash) => !objectByHash.has(hash)).sort();
      return {
        objects,
        historyBlobs: blobRows.map((row) => ({ blobHash: row.blob_hash, payloadJson: row.payload_json, sizeBytes: row.size_bytes })),
        reachableObjectHashes, seedTexts, missingObjectHashes, errors,
      };
    }

    protected override applySpatialGCDeletions(objectHashes: readonly string[], blobHashes: readonly string[]): void {
      db.exec('BEGIN IMMEDIATE');
      try {
        const deleteObject = prepared('DELETE FROM spatial_objects WHERE entry_hash = ?');
        const deleteBlob = prepared('DELETE FROM history_blobs WHERE blob_hash = ?');
        for (const hash of objectHashes) deleteObject.run(hash);
        for (const hash of blobHashes) deleteBlob.run(hash);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      for (const hash of objectHashes) this.entryObjects.delete(hash);
      for (const hash of blobHashes) {
        const cached = this.historyBlobs.get(hash);
        if (cached) this.historyBlobCacheBytes = Math.max(0, this.historyBlobCacheBytes - cached.sizeBytes);
        this.historyBlobs.delete(hash);
      }
    }

    protected override spatialGCVacuum(): boolean {
      try { db.exec('VACUUM'); return true; } catch { return false; }
    }

    override close(): void {
      if (this.closed) return;
      this.closed = true;
      stmtCache.clear();
      db.close();
    }

    private closed = false;
  }

  // Host-scoped lazy loading (issue #105): opening the DB no longer parses every
  // persisted commit JSON; rows load on the first access for their hostKey, and
  // full listings load all hosts once.
  return new SqliteSpatialLayerFS(options.maxUndoDepth, options.maxHistoryBlobCache, options.maxHistoryBlobBytes);
}
