import type { RecallEntry, RecallQuery, Rect, TimestampMs } from './types.js';

export interface RecallLedger {
  append(input: {
    readonly ts: TimestampMs;
    readonly kind: string;
    readonly text: string;
    readonly region?: Rect;
    readonly metadata?: Readonly<Record<string, unknown>>;
  }): RecallEntry;
  query(q: RecallQuery): readonly RecallEntry[];
  clear(): void;
  close(): void;
}

/** Fast in-memory RecallLedger for tests and ephemeral sessions. */
export class InMemoryRecallLedger implements RecallLedger {
  private readonly entries: RecallEntry[] = [];
  private nextId = 1;
  private closed = false;

  append(input: {
    readonly ts: TimestampMs;
    readonly kind: string;
    readonly text: string;
    readonly region?: Rect;
    readonly metadata?: Readonly<Record<string, unknown>>;
  }): RecallEntry {
    if (this.closed) throw new Error('RecallLedger is closed');
    const entry: RecallEntry = {
      id: this.nextId++,
      ts: input.ts,
      kind: input.kind,
      text: input.text,
      ...(input.region ? { region: input.region } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    };
    this.entries.push(entry);
    return entry;
  }

  query(q: RecallQuery): readonly RecallEntry[] {
    const needle = q.text?.trim().toLowerCase();
    const limit = q.limit ?? 50;
    const offset = q.offset ?? 0;
    const out: RecallEntry[] = [];
    let skipped = 0;
    for (let i = this.entries.length - 1; i >= 0 && out.length < limit; i -= 1) {
      const e = this.entries[i]!;
      if (q.kind && e.kind !== q.kind) continue;
      if (q.sinceTs !== undefined && e.ts < q.sinceTs) continue;
      if (q.untilTs !== undefined && e.ts > q.untilTs) continue;
      if (needle && !e.text.toLowerCase().includes(needle)) continue;
      if (skipped < offset) {
        skipped += 1;
        continue;
      }
      out.push(e);
    }
    return out;
  }

  clear(): void {
    this.entries.length = 0;
  }

  close(): void {
    this.closed = true;
  }
}

/**
 * Durable SQLite RecallLedger backed by Node 22+ `node:sqlite`.
 * Uses OS-enforced `PRAGMA locking_mode = EXCLUSIVE` + WAL + FTS5 so there are
 * zero hand-rolled PID lockfiles or TOCTOU cross-process lock races.
 */
export async function openSqliteRecallLedger(dbPath: string): Promise<RecallLedger> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA locking_mode = EXCLUSIVE;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS recall_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        region_json TEXT,
        metadata_json TEXT
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS recall_entries_fts USING fts5(
        text,
        content='recall_entries',
        content_rowid='id'
      );
      CREATE TRIGGER IF NOT EXISTS recall_entries_ai AFTER INSERT ON recall_entries BEGIN
        INSERT INTO recall_entries_fts(rowid, text) VALUES (new.id, new.text);
      END;
      CREATE TRIGGER IF NOT EXISTS recall_entries_ad AFTER DELETE ON recall_entries BEGIN
        INSERT INTO recall_entries_fts(recall_entries_fts, rowid, text) VALUES ('delete', old.id, old.text);
      END;
      COMMIT;
    `);
  } catch (err) {
    db.close();
    throw err;
  }

  const insertStmt = db.prepare(
    'INSERT INTO recall_entries (ts, kind, text, region_json, metadata_json) VALUES (?, ?, ?, ?, ?)',
  );

  let closed = false;
  return {
    append(input) {
      if (closed) throw new Error('SqliteRecallLedger is closed');
      const regionJson = input.region ? JSON.stringify(input.region) : null;
      const metaJson = input.metadata ? JSON.stringify(input.metadata) : null;
      const res = insertStmt.run(input.ts, input.kind, input.text, regionJson, metaJson);
      return {
        id: Number(res.lastInsertRowid),
        ts: input.ts,
        kind: input.kind,
        text: input.text,
        ...(input.region ? { region: input.region } : {}),
        ...(input.metadata ? { metadata: input.metadata } : {}),
      };
    },
    query(q) {
      if (closed) throw new Error('SqliteRecallLedger is closed');
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      if (q.kind) {
        clauses.push('e.kind = ?');
        params.push(q.kind);
      }
      if (q.sinceTs !== undefined) {
        clauses.push('e.ts >= ?');
        params.push(q.sinceTs);
      }
      if (q.untilTs !== undefined) {
        clauses.push('e.ts <= ?');
        params.push(q.untilTs);
      }
      const needle = q.text?.trim();
      let sql: string;
      if (needle && needle.length >= 2) {
        const quoted = `"${needle.replaceAll('"', '""')}"`;
        clauses.push('recall_entries_fts MATCH ?');
        params.push(quoted);
        sql = `SELECT e.* FROM recall_entries e JOIN recall_entries_fts ON e.id = recall_entries_fts.rowid`;
      } else {
        if (needle) {
          clauses.push('e.text LIKE ?');
          params.push(`%${needle}%`);
        }
        sql = `SELECT e.* FROM recall_entries e`;
      }
      if (clauses.length > 0) sql += ` WHERE ${clauses.join(' AND ')}`;
      sql += ' ORDER BY e.ts DESC, e.id DESC LIMIT ? OFFSET ?';
      params.push(q.limit ?? 50, q.offset ?? 0);

      const rows = db.prepare(sql).all(...params) as Array<{
        id: number;
        ts: number;
        kind: string;
        text: string;
        region_json: string | null;
        metadata_json: string | null;
      }>;
      return rows.map((r) => ({
        id: r.id,
        ts: r.ts,
        kind: r.kind,
        text: r.text,
        ...(r.region_json ? { region: JSON.parse(r.region_json) as Rect } : {}),
        ...(r.metadata_json ? { metadata: JSON.parse(r.metadata_json) as Record<string, unknown> } : {}),
      }));
    },
    clear() {
      if (closed) throw new Error('SqliteRecallLedger is closed');
      db.exec('BEGIN IMMEDIATE; DELETE FROM recall_entries; COMMIT;');
    },
    close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
}
