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
  private readonly states = new Map<string, VersionedSpatialState>();
  private readonly historyBlobs = new Map<string, { readonly kind: string; readonly payload: unknown; readonly sizeBytes: number; readonly createdTs: TimestampMs }>();

  mount(host: SpatialHostRef, branch = 'main', nowTs = Date.now()): SpatialWorkspaceStatus {
    const key = workspaceKey(host.hostKey, branch);
    let workspace = this.workspaces.get(key);
    if (!workspace) {
      const headId = this.heads.get(key);
      const base = headId ? this.commits.get(headId) : undefined;
      workspace = {
        hostKey: host.hostKey,
        branch,
        ...(headId ? { baseCommitId: headId } : {}),
        entries: new Map((base?.entries ?? []).map((entry) => [entry.entryId, cloneEntry(entry)])),
        undoStack: [],
      };
      this.workspaces.set(key, workspace);
    }
    void nowTs;
    return this.status(host.hostKey, branch)!;
  }

  apply(host: SpatialHostRef, op: PaintOp, branch = 'main', nowTs = Date.now()): SpatialWorkspaceStatus {
    this.mount(host, branch, nowTs);
    const workspace = this.workspaces.get(workspaceKey(host.hostKey, branch))!;
    if (op.op === 'upsert') {
      const existing = workspace.entries.get(op.id);
      workspace.entries.set(op.id, {
        entryId: op.id,
        op,
        createdTs: existing?.createdTs ?? nowTs,
        updatedTs: nowTs,
        ...(op.anchor ? { semanticAnchor: `hwnd:${op.anchor.hwnd}` } : {}),
      });
      workspace.undoStack.push(() => {
        if (existing) workspace.entries.set(op.id, existing);
        else workspace.entries.delete(op.id);
      });
    } else if (op.op === 'remove') {
      const existing = workspace.entries.get(op.id);
      workspace.entries.delete(op.id);
      workspace.undoStack.push(() => {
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
      workspace.undoStack.push(() => {
        if (existing) workspace.entries.set(streamId, existing);
        else workspace.entries.delete(streamId);
      });
    } else if (op.op === 'delta' || op.op === 'ready') {
      // Merge streaming mutations into the existing entry exactly like the compositor.
      const { streamId } = op;
      const existing = workspace.entries.get(streamId);
      if (existing && existing.op.op === 'upsert') {
        const prev = existing.op;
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
          },
          updatedTs: nowTs,
        });
        workspace.undoStack.push(() => {
          workspace.entries.set(streamId, existing);
        });
      }
    } else if (op.op === 'cancelled') {
      const existing = workspace.entries.get(op.streamId);
      workspace.entries.delete(op.streamId);
      workspace.undoStack.push(() => {
        if (existing) workspace.entries.set(op.streamId, existing);
      });
    } else if (op.op === 'clear_all') {
      const before = new Map(workspace.entries);
      workspace.entries.clear();
      workspace.undoStack.push(() => {
        workspace.entries = new Map(before);
      });
    }
    return this.status(host.hostKey, branch)!;
  }

  rewind(hostKey: string, branch = 'main', steps = 1): boolean {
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
    return [...this.workspaces.keys()]
      .map((key) => {
        const [hostKey, branch] = key.split('\u0000');
        return this.status(hostKey!, branch!);
      })
      .filter((status): status is SpatialWorkspaceStatus => status !== undefined);
  }

  listCommits(hostKey?: string, branch?: string): readonly SpatialCommit[] {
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

  class SqliteSpatialLayerFS extends InMemorySpatialLayerFS {
    protected override persistCommit(commit: SpatialCommit): void {
      const entriesJson = JSON.stringify(commit.entries);
      // All three writes commit atomically (issue #65 P1): a crash between the entries
      // insert and the head update must never leave a head pointing at a missing commit.
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('INSERT OR IGNORE INTO spatial_objects (content_hash, json) VALUES (?, ?)')
          .run(commit.entriesHash, entriesJson);
        db.prepare(`INSERT OR IGNORE INTO spatial_commits
          (commit_id, host_key, branch, parent_commit_id, label, entries_hash, entries_json, created_ts)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(
            commit.commitId,
            commit.hostKey,
            commit.branch,
            commit.parentCommitId ?? null,
            commit.label,
            commit.entriesHash,
            entriesJson,
            commit.createdTs,
          );
        db.prepare(`INSERT INTO spatial_heads (host_key, branch, commit_id) VALUES (?, ?, ?)
          ON CONFLICT(host_key, branch) DO UPDATE SET commit_id = excluded.commit_id`)
          .run(commit.hostKey, commit.branch, commit.commitId);
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    }

    protected override persistBranchHead(hostKey: string, branch: string, commitId: string): void {
      db.prepare(`INSERT INTO spatial_heads (host_key, branch, commit_id) VALUES (?, ?, ?)
        ON CONFLICT(host_key, branch) DO UPDATE SET commit_id = excluded.commit_id`)
        .run(hostKey, branch, commitId);
    }

    protected override persistState(state: VersionedSpatialState): void {
      db.prepare(`INSERT INTO spatial_state (host_key, branch, version, state_json, updated_ts) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(host_key, branch) DO UPDATE SET
          version = excluded.version,
          state_json = excluded.state_json,
          updated_ts = excluded.updated_ts`)
        .run(state.hostKey, state.branch, state.version, JSON.stringify(state.state), state.updatedTs);
    }

    protected override persistHistoryBlob(ref: HistoryBlobRef, payload: unknown): void {
      db.prepare('INSERT OR IGNORE INTO history_blobs (blob_hash, kind, payload_json, size_bytes, created_ts) VALUES (?, ?, ?, ?, ?)')
        .run(ref.blobHash, ref.kind, JSON.stringify(payload), ref.sizeBytes, ref.createdTs);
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
      db.prepare(`INSERT INTO spatial_state (host_key, branch, version, state_json, updated_ts)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(host_key, branch) DO NOTHING`)
        .run(hostKey, branch, 0, 'null', nowTs);
      const result = db.prepare(`UPDATE spatial_state
        SET version = ?, state_json = ?, updated_ts = ?
        WHERE host_key = ? AND branch = ? AND version = ?`)
        .run(nextVersion, stateJson, nowTs, hostKey, branch, expectedVersion);
      if (Number(result.changes) !== 1) return null;
      return {
        hostKey,
        branch,
        version: nextVersion,
        state,
        updatedTs: nowTs,
      };
    }

    override readState<T = unknown>(hostKey: string, branch = 'main'): VersionedSpatialState<T> | undefined {
      const row = db.prepare('SELECT * FROM spatial_state WHERE host_key = ? AND branch = ?')
        .get(hostKey, branch) as { host_key: string; branch: string; version: number; state_json: string; updated_ts: number } | undefined;
      if (!row) return undefined;
      return {
        hostKey: row.host_key,
        branch: row.branch,
        version: row.version,
        state: JSON.parse(row.state_json) as T,
        updatedTs: row.updated_ts,
      };
    }

    override getHistoryBlob<T = unknown>(blobHash: string): T | undefined {
      const row = db.prepare('SELECT payload_json FROM history_blobs WHERE blob_hash = ?').get(blobHash) as { payload_json: string } | undefined;
      return row ? JSON.parse(row.payload_json) as T : undefined;
    }

    override listHistoryBlobs(kind?: string, offset = 0, limit = 50): HistoryBlobPage {
      const rows = (kind
        ? db.prepare('SELECT blob_hash, kind, size_bytes, created_ts FROM history_blobs WHERE kind = ? ORDER BY created_ts DESC LIMIT ? OFFSET ?').all(kind, limit + 1, offset)
        : db.prepare('SELECT blob_hash, kind, size_bytes, created_ts FROM history_blobs ORDER BY created_ts DESC LIMIT ? OFFSET ?').all(limit + 1, offset)) as Array<{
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
      db.close();
    }
  }

  const store = new SqliteSpatialLayerFS();
  const rows = db.prepare('SELECT * FROM spatial_commits ORDER BY created_ts ASC').all() as Array<{
    commit_id: string;
    host_key: string;
    branch: string;
    parent_commit_id: string | null;
    label: string;
    entries_hash: string;
    entries_json: string;
    created_ts: number;
  }>;
  for (const row of rows) {
    const commit: SpatialCommit = {
      commitId: row.commit_id,
      hostKey: row.host_key,
      branch: row.branch,
      ...(row.parent_commit_id ? { parentCommitId: row.parent_commit_id } : {}),
      label: row.label,
      entriesHash: row.entries_hash,
      entries: JSON.parse(row.entries_json) as SpatialWorkspaceEntry[],
      createdTs: row.created_ts,
    };
    store['commits'].set(commit.commitId, commit);
  }
  const heads = db.prepare('SELECT host_key, branch, commit_id FROM spatial_heads').all() as Array<{
    host_key: string;
    branch: string;
    commit_id: string;
  }>;
  for (const head of heads) {
    store['heads'].set(workspaceKey(head.host_key, head.branch), head.commit_id);
  }
  return store;
}
