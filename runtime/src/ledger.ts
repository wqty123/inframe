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

  constructor(private readonly maxEntries = 10_000) {
    if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
      throw new Error(`maxEntries must be a positive integer, got ${maxEntries}`);
    }
  }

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
    // Bounded ring (issue #92/#111): ephemeral sessions previously grew the ledger
    // without limit for the whole process lifetime.
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }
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
 * Uses standard WAL + busy_timeout (no EXCLUSIVE lock) and an FTS5 trigram index,
 * so there are zero hand-rolled PID lockfiles or TOCTOU cross-process lock races
 * and concurrent MCP clients wait briefly instead of failing with SQLITE_BUSY.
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
        db.exec('DROP TABLE IF EXISTS recall_entries_fts;');
        migratedFromLegacy = true;
        try {
          db.exec("DELETE FROM sqlite_sequence WHERE name = 'recall_entries_fts';");
        } catch {
          // sqlite_sequence may not exist on a fresh/empty database.
        }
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
      -- Recall ordering index (issue #92/#111): kind-filtered queries sorted by
      -- (ts DESC, id DESC) previously scanned the whole table.
      CREATE INDEX IF NOT EXISTS recall_entries_kind_ts_id ON recall_entries(kind, ts DESC, id DESC);
      CREATE INDEX IF NOT EXISTS recall_entries_ts_id ON recall_entries(ts DESC, id DESC);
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

  // Statement cache (issue #92/#111): query() previously recompiled SQL on every call.
  const stmtCache = new Map<string, ReturnType<typeof db.prepare>>();
  const prepared = (sql: string) => {
    let stmt = stmtCache.get(sql);
    if (!stmt) {
      stmt = db.prepare(sql);
      stmtCache.set(sql, stmt);
    }
    return stmt;
  };
  const insertStmt = prepared(
    'INSERT INTO recall_entries (ts, kind, text, region_json, metadata_json) VALUES (?, ?, ?, ?, ?)',
  );

  // Memory hot ring (issue #92/#111): when every row since open/clear fits in the
  // ring, filter/kind/time queries are answered without touching SQLite at all.
  const HOT_CAPACITY = 128;
  const hotRing: RecallEntry[] = [];
  let hotComplete = false;
  try {
    const existingRows = (prepared('SELECT COUNT(*) AS n FROM recall_entries').get() as { n: number }).n;
    hotComplete = existingRows === 0;
  } catch {
    hotComplete = false;
  }

  const queryHot = (q: RecallQuery, needle: string | undefined): readonly RecallEntry[] | undefined => {
    if (!hotComplete || needle) return undefined;
    const limit = q.limit ?? 50;
    const offset = q.offset ?? 0;
    const out: RecallEntry[] = [];
    let skipped = 0;
    for (let i = hotRing.length - 1; i >= 0 && out.length < limit; i -= 1) {
      const entry = hotRing[i]!;
      if (q.kind && entry.kind !== q.kind) continue;
      if (q.sinceTs !== undefined && entry.ts < q.sinceTs) continue;
      if (q.untilTs !== undefined && entry.ts > q.untilTs) continue;
      if (skipped < offset) {
        skipped += 1;
        continue;
      }
      out.push(entry);
    }
    return out;
  };

  let closed = false;
  return {
    append(input) {
      if (closed) throw new Error('SqliteRecallLedger is closed');
      const regionJson = input.region ? JSON.stringify(input.region) : null;
      const metaJson = input.metadata ? JSON.stringify(input.metadata) : null;
      const res = insertStmt.run(input.ts, input.kind, input.text, regionJson, metaJson);
      const entry: RecallEntry = {
        id: Number(res.lastInsertRowid),
        ts: input.ts,
        kind: input.kind,
        text: input.text,
        ...(input.region ? { region: input.region } : {}),
        ...(input.metadata ? { metadata: input.metadata } : {}),
      };
      if (hotComplete) {
        hotRing.push(entry);
        if (hotRing.length > HOT_CAPACITY) {
          hotRing.shift();
          hotComplete = false;
        }
      }
      return entry;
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
      const hotResult = queryHot(q, needle);
      if (hotResult) return hotResult;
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

      const rows = prepared(sql).all(...params) as Array<{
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
      hotRing.length = 0;
      hotComplete = true;
    },
    close() {
      if (closed) return;
      closed = true;
      stmtCache.clear();
      db.close();
    },
  };
}
