/**
 * Spatial LayerFS (issue #37 §2).
 *
 * Native runtime implementation of the "Immutable Base + Ephemeral Workspace +
 * Durable Spatial Store" model for spatial annotations:
 * - the host PDF/web page/code file is never modified; it is identified by a
 *   content fingerprint plus semantic anchors,
 * - multi-round spatial edits live in branchable, rewindable overlays,
 * - confirmed notes are content-addressed SQLite commits with LWW hot state.
 */
import { createHash } from 'node:crypto';
import type { Rect } from './types.js';
import type { SpatialObject } from './spatial.js';

/** Deterministic JSON with sorted object keys (stable across key insertion order). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const source = value as Record<string, unknown>;
  const keys = Object.keys(source).filter((key) => source[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(source[key])}`).join(',')}}`;
}

export function hashCanonical(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

export interface SemanticAnchors {
  readonly paragraph?: string;
  readonly uiaPath?: string;
  readonly formulaFeature?: string;
  readonly [key: string]: string | undefined;
}

export interface SpatialBaseIdentity {
  readonly fileHash: string;
  readonly pageHash?: string;
  readonly url?: string;
  readonly uiaPath?: string;
  readonly semanticAnchors?: SemanticAnchors;
}

export interface ImmutableBase {
  readonly baseId: string;
  readonly identity: SpatialBaseIdentity;
  readonly createdAt: number;
}

/** Identifies a host surface without writing to it. */
export function immutableBase(identity: SpatialBaseIdentity, createdAt = Date.now()): ImmutableBase {
  if (!identity.fileHash.trim()) throw new Error('SPATIAL_BASE_REQUIRES_FILE_HASH');
  return { baseId: hashCanonical(identity), identity, createdAt };
}

export type SpatialMutation =
  | { readonly kind: 'upsert'; readonly object: SpatialObject }
  | { readonly kind: 'remove'; readonly ids: readonly string[] }
  | { readonly kind: 'rename'; readonly id: string; readonly text: string }
  | { readonly kind: 'recolor'; readonly id: string; readonly fill: string }
  | { readonly kind: 'move'; readonly id: string; readonly box: Rect }
  | { readonly kind: 'group'; readonly ids: readonly string[]; readonly groupId: string }
  | {
      readonly kind: 'arrange';
      readonly ids: readonly string[];
      readonly layout: 'row' | 'grid' | 'heart';
      readonly bounds: Rect;
    };

export interface SpatialChange {
  readonly seq: number;
  readonly ts: number;
  readonly baseId: string;
  readonly branch: string;
  readonly mutation: SpatialMutation;
  readonly author?: string;
}

export interface SpatialCommit {
  readonly id: string;
  readonly baseId: string;
  readonly branch: string;
  readonly label: string;
  readonly createdAt: number;
  readonly changes: readonly SpatialChange[];
  readonly objects: readonly SpatialObject[];
}

export interface SpatialLwwValue {
  readonly value: unknown;
  readonly ts: number;
}

/** Optimistically locked current-state row (issue #40 §3). */
export interface SpatialStateRecord {
  readonly version: number;
  readonly value: unknown;
}

export interface SpatialWriteResult {
  readonly ok: boolean;
  readonly version: number;
}

export interface HistoryBlob {
  readonly id: string;
  readonly baseId: string;
  readonly kind: string;
  readonly createdAt: number;
  readonly payload: unknown;
}

export interface SpatialStore {
  putCommit(commit: SpatialCommit): void;
  getCommit(id: string): SpatialCommit | null;
  listCommits(baseId: string, limit?: number): readonly SpatialCommit[];
  /** Returns true when the write wins by timestamp. */
  putLww(key: string, value: unknown, ts: number): boolean;
  getLww(key: string): SpatialLwwValue | null;
  /** Applies only when `expectedVersion` matches, then increments the version. */
  writeState(baseId: string, value: unknown, expectedVersion: number): SpatialWriteResult;
  readState(baseId: string): SpatialStateRecord | null;
  putHistoryBlob(blob: HistoryBlob): void;
  getHistoryBlob(id: string): HistoryBlob | null;
  listHistoryBlobs(baseId: string, offset?: number, limit?: number): readonly HistoryBlob[];
  close(): void;
}

export function historyBlobId(blob: Omit<HistoryBlob, 'id'>): string {
  return hashCanonical(blob);
}

function cloneObject(object: SpatialObject): SpatialObject {
  return { ...object, box: { ...object.box }, style: { ...object.style } };
}

function requireObject(objects: Map<string, SpatialObject>, id: string): SpatialObject {
  const found = objects.get(id);
  if (!found) throw new Error(`SPATIAL_OBJECT_NOT_FOUND: ${id}`);
  return found;
}

function arrangeObjects(objects: Map<string, SpatialObject>, mutation: Extract<SpatialMutation, { kind: 'arrange' }>): void {
  const items = mutation.ids.map((id) => cloneObject(requireObject(objects, id)));
  const { bounds, layout } = mutation;
  if (layout === 'row') {
    const gap = 12;
    const total = items.reduce((sum, item) => sum + item.box.width, 0) + gap * Math.max(0, items.length - 1);
    let x = bounds.x + Math.max(0, (bounds.width - total) / 2);
    for (const item of items) {
      objects.set(item.id, {
        ...item,
        box: {
          ...item.box,
          x: Math.round(x),
          y: Math.round(bounds.y + (bounds.height - item.box.height) / 2),
        },
      });
      x += item.box.width + gap;
    }
    return;
  }
  if (layout === 'grid') {
    const cols = Math.max(1, Math.ceil(Math.sqrt(items.length)));
    const rows = Math.max(1, Math.ceil(items.length / cols));
    const cellW = bounds.width / cols;
    const cellH = bounds.height / rows;
    items.forEach((item, index) => {
      const col = index % cols;
      const row = Math.floor(index / cols);
      objects.set(item.id, {
        ...item,
        box: {
          ...item.box,
          x: Math.round(bounds.x + col * cellW + (cellW - item.box.width) / 2),
          y: Math.round(bounds.y + row * cellH + (cellH - item.box.height) / 2),
        },
      });
    });
    return;
  }
  const cx = bounds.x + bounds.width / 2;
  const cy = bounds.y + bounds.height / 2;
  const sx = Math.max(1, bounds.width / 34);
  const sy = Math.max(1, bounds.height / 30);
  const count = items.length;
  items.forEach((item, index) => {
    let px: number;
    let py: number;
    if (count === 1) {
      px = cx;
      py = cy;
    } else {
      const t = Math.PI + (index / count) * 2 * Math.PI;
      px = cx + sx * 16 * Math.sin(t) ** 3;
      py = cy - sy * (13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t));
    }
    objects.set(item.id, {
      ...item,
      box: { ...item.box, x: Math.round(px - item.box.width / 2), y: Math.round(py - item.box.height / 2) },
    });
  });
}

export function applySpatialMutation(
  objects: Map<string, SpatialObject>,
  mutation: SpatialMutation,
): Map<string, SpatialObject> {
  switch (mutation.kind) {
    case 'upsert':
      objects.set(mutation.object.id, cloneObject(mutation.object));
      break;
    case 'remove':
      for (const id of mutation.ids) objects.delete(id);
      break;
    case 'rename': {
      const object = requireObject(objects, mutation.id);
      objects.set(mutation.id, { ...object, text: mutation.text });
      break;
    }
    case 'recolor': {
      const object = requireObject(objects, mutation.id);
      objects.set(mutation.id, { ...object, style: { ...object.style, fill: mutation.fill } });
      break;
    }
    case 'move': {
      const object = requireObject(objects, mutation.id);
      objects.set(mutation.id, { ...object, box: { ...mutation.box } });
      break;
    }
    case 'group':
      for (const id of mutation.ids) {
        const object = requireObject(objects, id);
        objects.set(id, { ...object, groupId: mutation.groupId });
      }
      break;
    case 'arrange':
      arrangeObjects(objects, mutation);
      break;
  }
  return objects;
}

export function replaySpatialChanges(changes: readonly SpatialChange[]): readonly SpatialObject[] {
  const objects = new Map<string, SpatialObject>();
  for (const change of changes) applySpatialMutation(objects, change.mutation);
  return [...objects.values()].map(cloneObject);
}

/** Ephemeral, branchable overlay over one immutable host surface. */
export class SpatialWorkspace {
  private readonly branches = new Map<string, SpatialChange[]>();
  private readonly commits = new Map<string, SpatialCommit>();
  private current: string;
  private seq = 0;

  constructor(
    readonly base: ImmutableBase,
    initialBranch = 'main',
  ) {
    this.branches.set(initialBranch, []);
    this.current = initialBranch;
  }

  currentBranch(): string {
    return this.current;
  }

  branchNames(): readonly string[] {
    return [...this.branches.keys()];
  }

  changes(branch = this.current): readonly SpatialChange[] {
    const found = this.branches.get(branch);
    if (!found) throw new Error(`SPATIAL_BRANCH_NOT_FOUND: ${branch}`);
    return found.map((change) => ({ ...change }));
  }

  snapshot(branch = this.current): readonly SpatialObject[] {
    return replaySpatialChanges(this.changes(branch));
  }

  mutate(mutation: SpatialMutation, author?: string): SpatialChange {
    const change: SpatialChange = {
      seq: ++this.seq,
      ts: Date.now(),
      baseId: this.base.baseId,
      branch: this.current,
      mutation,
      ...(author ? { author } : {}),
    };
    this.branches.get(this.current)!.push(change);
    return change;
  }

  /** Pops the last N local changes; committed branches are unaffected. */
  rewind(steps = 1): number {
    const changes = this.branches.get(this.current)!;
    const removed = Math.min(Math.max(0, Math.floor(steps)), changes.length);
    changes.splice(changes.length - removed, removed);
    return removed;
  }

  branch(name: string, from = this.current, checkout = true): void {
    if (!name.trim()) throw new Error('SPATIAL_BRANCH_NAME_REQUIRED');
    if (this.branches.has(name)) throw new Error(`SPATIAL_BRANCH_EXISTS: ${name}`);
    this.branches.set(name, [...this.changes(from)]);
    if (checkout) this.current = name;
  }

  checkout(name: string): void {
    if (!this.branches.has(name)) throw new Error(`SPATIAL_BRANCH_NOT_FOUND: ${name}`);
    this.current = name;
  }

  commit(label: string, createdAt = Date.now()): SpatialCommit {
    const changes = this.changes();
    const objects = replaySpatialChanges(changes);
    const id = hashCanonical({ baseId: this.base.baseId, branch: this.current, label, changes, objects });
    const record: SpatialCommit = { id, baseId: this.base.baseId, branch: this.current, label, createdAt, changes, objects };
    this.commits.set(id, record);
    return record;
  }

  localCommit(id: string): SpatialCommit | null {
    return this.commits.get(id) ?? null;
  }

  /** Mounts a historical branch back onto the surface in one in-memory replay. */
  restore(commit: SpatialCommit): void {
    if (commit.baseId !== this.base.baseId) throw new Error('SPATIAL_BASE_MISMATCH');
    if (!this.branches.has(commit.branch)) this.branches.set(commit.branch, []);
    this.branches.set(commit.branch, commit.changes.map((change) => ({ ...change })));
    this.current = commit.branch;
    this.seq = Math.max(this.seq, ...commit.changes.map((change) => change.seq + 1), 0);
    this.commits.set(commit.id, commit);
  }
}

/** Fast in-memory store, useful for tests and ephemeral sessions. */
export class InMemorySpatialStore implements SpatialStore {
  private readonly commits = new Map<string, SpatialCommit>();
  private readonly lww = new Map<string, SpatialLwwValue>();
  private readonly states = new Map<string, SpatialStateRecord>();
  private readonly blobs = new Map<string, HistoryBlob>();

  putCommit(commit: SpatialCommit): void {
    this.commits.set(commit.id, commit);
  }

  getCommit(id: string): SpatialCommit | null {
    return this.commits.get(id) ?? null;
  }

  listCommits(baseId: string, limit = 50): readonly SpatialCommit[] {
    return [...this.commits.values()]
      .filter((commit) => commit.baseId === baseId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  }

  putLww(key: string, value: unknown, ts: number): boolean {
    const current = this.lww.get(key);
    if (current && current.ts > ts) return false;
    this.lww.set(key, { value, ts });
    return true;
  }

  getLww(key: string): SpatialLwwValue | null {
    return this.lww.get(key) ?? null;
  }

  writeState(baseId: string, value: unknown, expectedVersion: number): SpatialWriteResult {
    const current = this.states.get(baseId);
    const version = current?.version ?? 0;
    if (version !== expectedVersion) return { ok: false, version };
    const next = { version: version + 1, value };
    this.states.set(baseId, next);
    return { ok: true, version: next.version };
  }

  readState(baseId: string): SpatialStateRecord | null {
    return this.states.get(baseId) ?? null;
  }

  putHistoryBlob(blob: HistoryBlob): void {
    this.blobs.set(blob.id || historyBlobId(blob), blob);
  }

  getHistoryBlob(id: string): HistoryBlob | null {
    return this.blobs.get(id) ?? null;
  }

  listHistoryBlobs(baseId: string, offset = 0, limit = 20): readonly HistoryBlob[] {
    return [...this.blobs.values()]
      .filter((blob) => blob.baseId === baseId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(offset, offset + limit);
  }

  close(): void {
    this.commits.clear();
    this.lww.clear();
    this.states.clear();
    this.blobs.clear();
  }
}

/**
 * Durable single-file SQLite store. `locking_mode = EXCLUSIVE` matches the
 * RecallLedger contract; commits are content-addressed and LWW keys use a
 * guarded upsert so a stale writer can never overwrite a newer hot value.
 */
export async function openSqliteSpatialStore(dbPath: string): Promise<SpatialStore> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA locking_mode = EXCLUSIVE;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS spatial_commits (
        id TEXT PRIMARY KEY,
        base_id TEXT NOT NULL,
        branch TEXT NOT NULL,
        label TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS spatial_commits_base_idx
        ON spatial_commits(base_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS spatial_lww (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        ts INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS spatial_state (
        base_id TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        value_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS history_blobs (
        id TEXT PRIMARY KEY,
        base_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS history_blobs_base_idx
        ON history_blobs(base_id, created_at DESC);
      COMMIT;
    `);
  } catch (err) {
    db.close();
    throw err;
  }

  let closed = false;
  const ensureOpen = (): void => {
    if (closed) throw new Error('SqliteSpatialStore is closed');
  };
  const parseCommit = (row: unknown): SpatialCommit => JSON.parse((row as { payload_json: string }).payload_json) as SpatialCommit;
  const parseBlob = (row: unknown): HistoryBlob => {
    const value = row as {
      id: string; base_id: string; kind: string; created_at: number; payload_json: string;
    };
    return {
      id: value.id,
      baseId: value.base_id,
      kind: value.kind,
      createdAt: value.created_at,
      payload: JSON.parse(value.payload_json) as unknown,
    };
  };

  return {
    putCommit(commit) {
      ensureOpen();
      db.prepare(`
        INSERT INTO spatial_commits (id, base_id, branch, label, created_at, payload_json)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          base_id = excluded.base_id,
          branch = excluded.branch,
          label = excluded.label,
          created_at = excluded.created_at,
          payload_json = excluded.payload_json
      `).run(commit.id, commit.baseId, commit.branch, commit.label, commit.createdAt, canonicalJson(commit));
    },
    getCommit(id) {
      ensureOpen();
      const row = db.prepare('SELECT payload_json FROM spatial_commits WHERE id = ?').get(id);
      return row ? parseCommit(row) : null;
    },
    listCommits(baseId, limit = 50) {
      ensureOpen();
      const rows = db.prepare(
        'SELECT payload_json FROM spatial_commits WHERE base_id = ? ORDER BY created_at DESC, id DESC LIMIT ?',
      ).all(baseId, limit) as unknown[];
      return rows.map(parseCommit);
    },
    putLww(key, value, ts) {
      ensureOpen();
      const result = db.prepare(`
        INSERT INTO spatial_lww (key, value_json, ts) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          value_json = excluded.value_json,
          ts = excluded.ts
        WHERE excluded.ts >= spatial_lww.ts
      `).run(key, canonicalJson(value), ts);
      return result.changes > 0;
    },
    getLww(key) {
      ensureOpen();
      const row = db.prepare('SELECT value_json, ts FROM spatial_lww WHERE key = ?').get(key) as
        | { value_json: string; ts: number }
        | undefined;
      return row ? { value: JSON.parse(row.value_json) as unknown, ts: row.ts } : null;
    },
    writeState(baseId, value, expectedVersion) {
      ensureOpen();
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = db.prepare('SELECT version FROM spatial_state WHERE base_id = ?').get(baseId) as
          | { version: number }
          | undefined;
        const version = row?.version ?? 0;
        if (version !== expectedVersion) {
          db.exec('ROLLBACK');
          return { ok: false, version };
        }
        const next = version + 1;
        db.prepare(`
          INSERT INTO spatial_state (base_id, version, value_json) VALUES (?, ?, ?)
          ON CONFLICT(base_id) DO UPDATE SET version = excluded.version, value_json = excluded.value_json
        `).run(baseId, next, canonicalJson(value));
        db.exec('COMMIT');
        return { ok: true, version: next };
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    readState(baseId) {
      ensureOpen();
      const row = db.prepare('SELECT version, value_json FROM spatial_state WHERE base_id = ?').get(baseId) as
        | { version: number; value_json: string }
        | undefined;
      return row ? { version: row.version, value: JSON.parse(row.value_json) as unknown } : null;
    },
    putHistoryBlob(blob) {
      ensureOpen();
      const id = blob.id || historyBlobId(blob);
      db.prepare(`
        INSERT INTO history_blobs (id, base_id, kind, created_at, payload_json) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          base_id = excluded.base_id,
          kind = excluded.kind,
          created_at = excluded.created_at,
          payload_json = excluded.payload_json
      `).run(id, blob.baseId, blob.kind, blob.createdAt, canonicalJson(blob.payload));
    },
    getHistoryBlob(id) {
      ensureOpen();
      const row = db.prepare('SELECT * FROM history_blobs WHERE id = ?').get(id);
      return row ? parseBlob(row) : null;
    },
    listHistoryBlobs(baseId, offset = 0, limit = 20) {
      ensureOpen();
      const rows = db.prepare(
        'SELECT * FROM history_blobs WHERE base_id = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?',
      ).all(baseId, limit, offset) as unknown[];
      return rows.map(parseBlob);
    },
    close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
}
