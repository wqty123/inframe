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
    // Tokenizer migration (issue #89): a pre-existing unicode61 FTS table makes
    // CREATE IF NOT EXISTS a silent no-op, leaving CJK recall blind. Detect the
    // legacy table by its SQL text and rebuild it empty — recall entries are
    // re-indexed below via the trigger path on next append; the rebuild is a
    // one-time cost.
    let migratedFromLegacy = false;
    try {
      const existing = db.prepare(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='recall_entries_fts'",
      ).get() as { sql?: string } | undefined;
      if (existing?.sql && !existing.sql.includes('trigram')) {
        db.exec(`
          DROP TABLE recall_entries_fts;
          DELETE FROM sqlite_sequence WHERE name = 'recall_entries_fts';
        `);
        migratedFromLegacy = true;
      }
    } catch {
      // Probe failure must never block startup.
    }
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      -- Standard WAL concurrency (issue #89 P0): locking_mode=EXCLUSIVE made
      -- concurrent MCP clients crash with SQLITE_BUSY; WAL + busy_timeout gives
      -- cross-process readers/writers snapshot isolation with bounded waiting.
      PRAGMA busy_timeout = 5000;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS recall_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        region_json TEXT,
        metadata_json TEXT
      );
      -- trigram tokenizer (issue #89 P1): unicode61 never segments Chinese, so
      -- recall was blind to CJK keywords; trigram matches CJK substrings.
      CREATE VIRTUAL TABLE IF NOT EXISTS recall_entries_fts USING fts5(
        text,
        content='recall_entries',
        content_rowid='id',
        tokenize='trigram'
      );
      CREATE TRIGGER IF NOT EXISTS recall_entries_ai AFTER INSERT ON recall_entries BEGIN
        INSERT INTO recall_entries_fts(rowid, text) VALUES (new.id, new.text);
      END;
      CREATE TRIGGER IF NOT EXISTS recall_entries_ad AFTER DELETE ON recall_entries BEGIN
        INSERT INTO recall_entries_fts(recall_entries_fts, rowid, text) VALUES ('delete', old.id, old.text);
      END;
      COMMIT;
    `);
    // FTS rebuild (issue #92): a migration drops the index but leaves entries in
    // the content table — without 'rebuild', pre-migration memory is permanently
    // invisible to recall. Also rebuild when the index count diverges from the
    // content table (partial corruption/aborted migrations).
    try {
      const entriesCount = (db.prepare('SELECT COUNT(*) AS n FROM recall_entries').get() as { n: number }).n;
      const ftsCount = (db.prepare('SELECT COUNT(*) AS n FROM recall_entries_fts').get() as { n: number }).n;
      if (migratedFromLegacy || entriesCount !== ftsCount) {
        db.exec("INSERT INTO recall_entries_fts(recall_entries_fts) VALUES('rebuild');");
      }
    } catch {
      // Rebuild failure must never block startup; recall degrades to LIKE below.
    }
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
      // trigram requires >= 3 characters (issue #92): 1-2 char queries — every
      // short CJK keyword like "微信"/"公式" — silently MATCH nothing, so they
      // must take the parameterized LIKE path with %/_ escaped.
      if (needle && needle.length >= 3) {
        const quoted = `"${needle.replaceAll('"', '""')}"`;
        clauses.push('recall_entries_fts MATCH ?');
        params.push(quoted);
        sql = `SELECT e.* FROM recall_entries e JOIN recall_entries_fts ON e.id = recall_entries_fts.rowid`;
      } else {
        if (needle) {
          const escaped = needle.replace(/[\\%_]/g, (ch) => `\\${ch}`);
          clauses.push("e.text LIKE ? ESCAPE '\\'");
          params.push(`%${escaped}%`);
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
