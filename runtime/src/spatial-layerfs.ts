import { createHash } from 'node:crypto';
import type { PaintOp, TimestampMs } from './types.js';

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
  readonly ttlMs?: number;
};

type PaintUpsertFieldsView = Extract<PaintOp, { op: 'upsert' }>;

const DEFAULT_MAX_UNDO_DEPTH = 256;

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

function cloneEntry(entry: SpatialWorkspaceEntry): SpatialWorkspaceEntry {
  return JSON.parse(JSON.stringify(entry)) as SpatialWorkspaceEntry;
}

function workspaceKey(hostKey: string, branch: string): string {
  return `${hostKey}\u0000${branch}`;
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
  private readonly historyBlobs = new Map<string, { readonly kind: string; readonly payload: unknown; readonly sizeBytes: number; readonly createdTs: TimestampMs }>();

  constructor(protected readonly maxUndoDepth = DEFAULT_MAX_UNDO_DEPTH) {
    if (!Number.isInteger(maxUndoDepth) || maxUndoDepth <= 0) {
      throw new Error(`maxUndoDepth must be a positive integer, got ${maxUndoDepth}`);
    }
  }

  /** Hooks overridden by durable implementations to lazy-load host-scoped rows. */
  protected ensureHostLoaded(_hostKey: string): void {}
  protected ensureAllHostsLoaded(): void {}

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
        entries: new Map((base?.entries ?? []).map((entry) => [entry.entryId, cloneEntry(entry)])),
        undoStack: [],
      };
      this.workspaces.set(key, workspace);
    }
    void nowTs;
    return workspace;
  }

  mount(host: SpatialHostRef, branch = 'main', nowTs = Date.now()): SpatialWorkspaceStatus {
    this.ensureWorkspace(host.hostKey, branch, nowTs);
    return this.status(host.hostKey, branch)!;
  }

  apply(host: SpatialHostRef, op: PaintOp, branch = 'main', nowTs = Date.now()): SpatialWorkspaceStatus {
    this.applyFast(host, op, branch, nowTs);
    return this.status(host.hostKey, branch)!;
  }

  /** Apply an overlay op without cloning the whole workspace status (issue #93/#105). */
  applyFast(host: SpatialHostRef, op: PaintOp, branch = 'main', nowTs = Date.now()): void {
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
            ...(extras.ttlMs !== undefined ? { ttlMs: extras.ttlMs } : {}),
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
    const workspace = this.workspaces.get(workspaceKey(hostKey, branch));
    if (!workspace || workspace.undoStack.length === 0 || steps <= 0) return false;
    let rewound = false;
    for (let i = 0; i < steps && workspace.undoStack.length > 0; i += 1) {
      workspace.undoStack.pop()!();
      rewound = true;
    }
    return rewound;
  }

  commit(hostKey: string, branch = 'main', label = 'spatial commit', nowTs = Date.now()): SpatialCommitResult {
    this.ensureHostLoaded(hostKey);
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
    const entries = [...workspace.entries.values()].map(cloneEntry);
    // Content addressing deliberately excludes wall-clock timestamps and labels: two
    // identical spatial snapshots must dedupe to the same immutable object even when
    // they were produced at different times or on different branch names.
    const entriesCanonical = stableStringify(entries.map((entry) => ({
      entryId: entry.entryId,
      op: entry.op,
      semanticAnchor: entry.semanticAnchor,
    })));
    const entriesHash = sha256(entriesCanonical);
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
    if (!fromBranch || !toBranch || fromBranch === toBranch) return false;
    this.ensureHostLoaded(hostKey);
    const fromKey = workspaceKey(hostKey, fromBranch);
    const head = this.heads.get(fromKey);
    if (head) {
      this.heads.set(workspaceKey(hostKey, toBranch), head);
      // Branch heads must survive restarts even before the branch's first commit
      // (issue #76): without this a branch created and never committed vanishes on
      // process restart.
      this.persistBranchHead(hostKey, toBranch, head);
    }
    const source = this.workspaces.get(fromKey);
    if (!head && !source) return false;
    if (source) {
      this.workspaces.set(workspaceKey(hostKey, toBranch), {
        hostKey,
        branch: toBranch,
        ...(source.baseCommitId ? { baseCommitId: source.baseCommitId } : {}),
        entries: new Map([...source.entries].map(([id, entry]) => [id, cloneEntry(entry)])),
        undoStack: [],
      });
    }
    return true;
  }

  status(hostKey: string, branch = 'main'): SpatialWorkspaceStatus | undefined {
    this.ensureHostLoaded(hostKey);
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
      this.historyBlobs.set(blobHash, { kind, payload, sizeBytes: ref.sizeBytes, createdTs: nowTs });
      this.persistHistoryBlob(ref, payload);
    }
    return ref;
  }

  getHistoryBlob<T = unknown>(blobHash: string): T | undefined {
    return this.historyBlobs.get(blobHash)?.payload as T | undefined;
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
  protected persistBranchHead(_hostKey: string, _branch: string, _commitId: string): void {}
  protected persistCommit(_commit: SpatialCommit): void {}
  protected persistState(_state: VersionedSpatialState): void {}
  protected persistHistoryBlob(_ref: HistoryBlobRef, _payload: unknown): void {}

  close(): void {}
}

/** Durable single-file SQLite Spatial LayerFS. Commits are loaded eagerly so remount is a memory lookup (~50ms). */
export async function openSqliteSpatialLayerFS(dbPath: string): Promise<InMemorySpatialLayerFS> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  // No locking_mode=EXCLUSIVE (issue #65 P1): WAL already gives snapshot isolation for
  // readers while a writer commits; EXCLUSIVE only bought contention for other processes.
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    -- Bounded writer wait (issue #105/#115): concurrent MCP clients must retry
    -- instead of failing instantly with SQLITE_BUSY.
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS spatial_objects (
      content_hash TEXT PRIMARY KEY,
      json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS spatial_commits (
      commit_id TEXT PRIMARY KEY,
      host_key TEXT NOT NULL,
      branch TEXT NOT NULL,
      parent_commit_id TEXT,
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
      (commit_id, host_key, branch, parent_commit_id, label, entries_hash, entries_json, created_ts)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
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
    selectBlob: 'SELECT payload_json FROM history_blobs WHERE blob_hash = ?',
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
    label: string;
    entries_hash: string;
    entries_json: string;
    created_ts: number;
  };
  const rowToCommit = (row: CommitRow): SpatialCommit => ({
    commitId: row.commit_id,
    hostKey: row.host_key,
    branch: row.branch,
    ...(row.parent_commit_id ? { parentCommitId: row.parent_commit_id } : {}),
    label: row.label,
    entriesHash: row.entries_hash,
    entries: JSON.parse(row.entries_json) as SpatialWorkspaceEntry[],
    createdTs: row.created_ts,
  });

  class SqliteSpatialLayerFS extends InMemorySpatialLayerFS {
    private readonly loadedHostKeys = new Set<string>();
    private allHostKeysLoaded = false;

    /** Lazy-load commits/heads per hostKey instead of parsing the entire DB at open (issue #105). */
    private loadHost(hostKey: string): void {
      if (this.loadedHostKeys.has(hostKey)) return;
      this.loadedHostKeys.add(hostKey);
      const rows = prepared(SQL.selectCommitsByHost).all(hostKey) as CommitRow[];
      for (const row of rows) {
        if (!this.commits.has(row.commit_id)) this.commits.set(row.commit_id, rowToCommit(row));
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
      const entriesJson = JSON.stringify(commit.entries);
      // Commits + head commit atomically (issue #65 P1). The entries JSON lives on the
      // commit row only — the legacy spatial_objects copy was pure double storage
      // (issue #105) and is no longer written.
      db.exec('BEGIN IMMEDIATE');
      try {
        prepared(SQL.insertCommit).run(
          commit.commitId,
          commit.hostKey,
          commit.branch,
          commit.parentCommitId ?? null,
          commit.label,
          commit.entriesHash,
          entriesJson,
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
      const row = prepared(SQL.selectBlob).get(blobHash) as { payload_json: string } | undefined;
      return row ? JSON.parse(row.payload_json) as T : undefined;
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
  return new SqliteSpatialLayerFS();
}
