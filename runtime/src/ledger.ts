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

const HAN_CHAR = /^\p{Script=Han}$/u;
const HAN_SHORT_QUERY = /^\p{Script=Han}{1,2}$/u;
const HAN_ONLY_QUERY = /^\p{Script=Han}+$/u;

/** Han unigram/bigram keys for the 1-2 char Chinese inverted index. */
const recallQueryGrams = (text: string): string[] => {
  const chars = Array.from(text);
  const grams = new Set<string>();
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!;
    if (!HAN_CHAR.test(ch)) continue;
    grams.add(ch);
    const next = chars[i + 1];
    if (next !== undefined && HAN_CHAR.test(next)) grams.add(ch + next);
  }
  return Array.from(grams);
};

export const RECALL_QUERY_DEFAULT_LIMIT = 50;
export const RECALL_QUERY_MAX_LIMIT = 1000;
export const RECALL_QUERY_MAX_TEXT_CHARS = 256;
const RECALL_QUERY_MAX_OFFSET = 1_000_000;
/** Shared fail-closed result: zero matches never allocates a fresh array. */
const EMPTY_RECALL_QUERY_RESULT: readonly RecallEntry[] = Object.freeze([]);

export interface NormalizedRecallQuery {
  readonly text?: string;
  readonly kind?: string;
  readonly sinceTs?: number;
  readonly untilTs?: number;
  readonly limit: number;
  readonly offset: number;
}

/**
 * #114 fail-closed normalization for a RecallQuery. Returns null when the query is
 * malformed (non-finite/reversed time window, non-numeric/negative limit, blank or
 * over-long text, non-string/over-long kind, invalid offset) so callers can return
 * the shared empty result without touching SQLite/indexes. Valid limits are clamped
 * to the 1..1000 range; negative offsets clamp to 0. Blank kind is treated as a
 * missing (unfiltered) kind, preserving the old `!q.kind` behavior.
 */
export function normalizeRecallQuery(q: RecallQuery): NormalizedRecallQuery | null {
  if (q === null || typeof q !== 'object' || Array.isArray(q)) return null;
  const raw = q as unknown as Record<string, unknown>;
  const since = raw.sinceTs;
  const until = raw.untilTs;
  if (since !== undefined && (typeof since !== 'number' || !Number.isFinite(since))) return null;
  if (until !== undefined && (typeof until !== 'number' || !Number.isFinite(until))) return null;
  if (since !== undefined && until !== undefined && (since as number) > (until as number)) return null;

  let text: string | undefined;
  if (raw.text !== undefined) {
    if (typeof raw.text !== 'string') return null;
    text = raw.text.trim();
    if (text.length === 0 || text.length > RECALL_QUERY_MAX_TEXT_CHARS) return null;
  }

  let kind: string | undefined;
  if (raw.kind !== undefined) {
    if (typeof raw.kind !== 'string') return null;
    const trimmedKind = raw.kind.trim();
    if (trimmedKind.length > 128) return null;
    if (trimmedKind.length > 0) kind = trimmedKind;
  }

  let limit = RECALL_QUERY_DEFAULT_LIMIT;
  if (raw.limit !== undefined) {
    if (typeof raw.limit !== 'number' || Number.isNaN(raw.limit)) return null;
    if (raw.limit === 0) return null;
    if (raw.limit < 0) return null;
    limit = Number.isFinite(raw.limit)
      ? Math.min(RECALL_QUERY_MAX_LIMIT, Math.max(1, Math.floor(raw.limit)))
      : RECALL_QUERY_MAX_LIMIT;
  }

  let offset = 0;
  if (raw.offset !== undefined) {
    if (typeof raw.offset !== 'number' || !Number.isFinite(raw.offset)) return null;
    offset = Math.max(0, Math.floor(raw.offset));
    if (offset > RECALL_QUERY_MAX_OFFSET) return null;
  }
  return {
    ...(text !== undefined ? { text } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(since !== undefined ? { sinceTs: since as number } : {}),
    ...(until !== undefined ? { untilTs: until as number } : {}),
    limit,
    offset,
  };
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
    const normalized = normalizeRecallQuery(q);
    if (normalized === null) return EMPTY_RECALL_QUERY_RESULT;
    const needle = normalized.text?.toLowerCase();
    const limit = normalized.limit;
    const offset = normalized.offset;
    const out: RecallEntry[] = [];
    let skipped = 0;
    for (let i = this.entries.length - 1; i >= 0 && out.length < limit; i -= 1) {
      const e = this.entries[i]!;
      if (normalized.kind !== undefined && e.kind !== normalized.kind) continue;
      if (normalized.sinceTs !== undefined && e.ts < normalized.sinceTs) continue;
      if (normalized.untilTs !== undefined && e.ts > normalized.untilTs) continue;
      if (needle && !e.text.toLowerCase().includes(needle)) continue;
      if (skipped < offset) {
        skipped += 1;
        continue;
      }
      out.push(e);
    }
    return out.length === 0 ? EMPTY_RECALL_QUERY_RESULT : out;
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
  let shortIndexReady = true;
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
      -- Short-query inverted index (issue #147 proposal 23): an FTS5 trigram
      -- cannot match 1-2 character CJK keywords such as 公式/微信, which had to
      -- fall back to a full-table LIKE scan. Index unique Han unigrams and
      -- bigrams per entry so short queries are a targeted index lookup.
      CREATE TABLE IF NOT EXISTS recall_entries_grams (
        gram TEXT NOT NULL,
        entry_id INTEGER NOT NULL,
        PRIMARY KEY (gram, entry_id)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS recall_entries_grams_entry ON recall_entries_grams(entry_id);
      CREATE TRIGGER IF NOT EXISTS recall_entries_grams_ad AFTER DELETE ON recall_entries BEGIN
        DELETE FROM recall_entries_grams WHERE entry_id = old.id;
      END;
      -- P1: one-time gram backfill marker. After the legacy backfill succeeds we
      -- persist this flag so every restart is O(1) instead of rescanning all
      -- non-Chinese rows through NOT EXISTS.
      CREATE TABLE IF NOT EXISTS recall_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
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
    // Auto-migrate old databases (issue #147 proposal 23): entries written
    // before the gram table existed get a one-time index backfill. The persisted
    // recall_meta marker makes later startups O(1): non-Chinese rows are no
    // longer re-scanned through NOT EXISTS every restart. Startup stays
    // non-fatal; short queries fall back to LIKE if this fails.
    try {
      const backfillDone = db
        .prepare("SELECT value FROM recall_meta WHERE key = 'grams_backfill_v1'")
        .get() as { value?: string } | undefined;
      if (backfillDone?.value !== 'done') {
        const missing = db.prepare(
          'SELECT e.id, e.text FROM recall_entries e WHERE length(e.text) > 0 AND NOT EXISTS (SELECT 1 FROM recall_entries_grams g WHERE g.entry_id = e.id)',
        ).all() as Array<{ id: number; text: string }>;
        const toFill = missing
          .map((row) => ({ id: row.id, grams: recallQueryGrams(row.text) }))
          .filter((row) => row.grams.length > 0);
        if (toFill.length > 0) {
          db.exec('BEGIN IMMEDIATE;');
          try {
            const fill = db.prepare(
              'INSERT OR IGNORE INTO recall_entries_grams(gram, entry_id) SELECT value, ? FROM json_each(?)',
            );
            for (const row of toFill) fill.run(row.id, JSON.stringify(row.grams));
            db.exec('COMMIT;');
          } catch (err) {
            try { db.exec('ROLLBACK;'); } catch { /* ignore rollback failure */ }
            throw err;
          }
        }
        db.prepare(
          "INSERT OR REPLACE INTO recall_meta(key, value) VALUES('grams_backfill_v1', 'done')",
        ).run();
      }
    } catch {
      shortIndexReady = false;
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

  const insertGramStmt = prepared(
    'INSERT OR IGNORE INTO recall_entries_grams(gram, entry_id) SELECT value, ? FROM json_each(?)',
  );

  type LedgerRow = {
    id: number;
    ts: number;
    kind: string;
    text: string;
    region_json: string | null;
    metadata_json: string | null;
  };
  const rowToEntry = (r: LedgerRow): RecallEntry => ({
    id: r.id,
    ts: r.ts,
    kind: r.kind,
    text: r.text,
    ...(r.region_json ? { region: JSON.parse(r.region_json) as Rect } : {}),
    ...(r.metadata_json ? { metadata: JSON.parse(r.metadata_json) as Record<string, unknown> } : {}),
  });

  // Sliding hot ring (issue #147 proposal 23): keep the newest 384 entries in
  // the same (ts DESC, id DESC) order SQLite uses. Memory answers any query
  // whose sinceTs is at/after hotOldestTs (complete window), or any page whose
  // offset+limit matches all fit in the ring. This replaces the old ring that
  // stopped serving memory after the very first eviction.
  const HOT_CAPACITY = 384;
  const hotRing: RecallEntry[] = [];
  // Smallest sinceTs for which the ring is complete: max evicted ts + 1, so
  // timestamp ties at the boundary fall outside; -Infinity while no eviction.
  let hotOldestTs = Number.NEGATIVE_INFINITY;
  let hotComplete = false;

  const insertHot = (entry: RecallEntry): void => {
    let lo = 0;
    let hi = hotRing.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const other = hotRing[mid]!;
      if (other.ts > entry.ts || (other.ts === entry.ts && other.id > entry.id)) lo = mid + 1;
      else hi = mid;
    }
    hotRing.splice(lo, 0, entry);
  };

  try {
    const existingRows = (prepared('SELECT COUNT(*) AS n FROM recall_entries').get() as { n: number }).n;
    if (existingRows === 0) {
      hotComplete = true;
    } else {
      const rows = prepared('SELECT * FROM recall_entries ORDER BY ts DESC, id DESC LIMIT ?').all(HOT_CAPACITY) as LedgerRow[];
      for (const row of rows) hotRing.push(rowToEntry(row));
      if (existingRows <= HOT_CAPACITY) {
        hotComplete = true;
      } else {
        const boundary = prepared('SELECT ts FROM recall_entries ORDER BY ts DESC, id DESC LIMIT 1 OFFSET ?').get(HOT_CAPACITY) as { ts: number } | undefined;
        if (boundary) hotOldestTs = boundary.ts + 1;
      }
    }
  } catch {
    hotComplete = false;
  }

  const queryHot = (q: NormalizedRecallQuery, needle: string | undefined): readonly RecallEntry[] | undefined => {
    const limit = q.limit ?? 50;
    const offset = q.offset ?? 0;
    if (limit < 0) return undefined; // preserve SQLite's LIMIT -1 (unbounded) semantics
    if (limit === 0) return EMPTY_RECALL_QUERY_RESULT;
    const lowerNeedle = needle?.toLowerCase();
    const rawNeedle = needle !== undefined && HAN_ONLY_QUERY.test(needle);
    const out: RecallEntry[] = [];
    let skipped = 0;
    for (let i = 0; i < hotRing.length; i += 1) {
      const entry = hotRing[i]!;
      if (q.kind && entry.kind !== q.kind) continue;
      if (q.sinceTs !== undefined && entry.ts < q.sinceTs) continue;
      if (q.untilTs !== undefined && entry.ts > q.untilTs) continue;
      if (needle) {
        // Han has no case: avoid allocating a lowercased copy per entry.
        if (rawNeedle ? !entry.text.includes(needle) : !entry.text.toLowerCase().includes(lowerNeedle!)) continue;
      }
      if (skipped < offset) {
        skipped += 1;
        continue;
      }
      out.push(entry);
      if (out.length >= limit) break;
    }
    if (hotComplete) return out.length === 0 ? EMPTY_RECALL_QUERY_RESULT : out;
    if (q.sinceTs !== undefined && hotOldestTs !== Number.NEGATIVE_INFINITY && q.sinceTs >= hotOldestTs) {
      return out.length === 0 ? EMPTY_RECALL_QUERY_RESULT : out;
    }
    // The ring is a prefix of the global (ts DESC, id DESC) order. If it filled
    // the whole page, no out-of-ring row can sort ahead of these matches.
    if (out.length === limit) return out;
    return undefined;
  };

  let closed = false;
  return {
    append(input) {
      if (closed) throw new Error('SqliteRecallLedger is closed');
      const regionJson = input.region ? JSON.stringify(input.region) : null;
      const metaJson = input.metadata ? JSON.stringify(input.metadata) : null;
      const grams = recallQueryGrams(input.text);
      let entryId = 0;
      db.exec('BEGIN IMMEDIATE;');
      try {
        const res = insertStmt.run(input.ts, input.kind, input.text, regionJson, metaJson);
        entryId = Number(res.lastInsertRowid);
        // Empty gram sets (non-Chinese text) must not pay for json_each('[]'), and
        // when the short index is unavailable we must not write grams the query
        // path will ignore: both lanes consistently fall back to LIKE.
        if (shortIndexReady && grams.length > 0) {
          insertGramStmt.run(entryId, JSON.stringify(grams));
        }
        db.exec('COMMIT;');
      } catch (err) {
        try { db.exec('ROLLBACK;'); } catch { /* ignore rollback failure */ }
        throw err;
      }
      const entry: RecallEntry = {
        id: entryId,
        ts: input.ts,
        kind: input.kind,
        text: input.text,
        ...(input.region ? { region: input.region } : {}),
        ...(input.metadata ? { metadata: input.metadata } : {}),
      };
      if (hotRing.length < HOT_CAPACITY) {
        insertHot(entry);
      } else {
        const oldest = hotRing[hotRing.length - 1]!;
        if (entry.ts > oldest.ts || (entry.ts === oldest.ts && entry.id > oldest.id)) {
          insertHot(entry);
          const evicted = hotRing.pop()!;
          hotOldestTs = Math.max(hotOldestTs, evicted.ts + 1);
          hotComplete = false;
        } else {
          hotOldestTs = Math.max(hotOldestTs, entry.ts + 1);
          hotComplete = false;
        }
      }
      return entry;
    },
    query(q) {
      if (closed) throw new Error('SqliteRecallLedger is closed');
      const normalized = normalizeRecallQuery(q);
      if (normalized === null) return EMPTY_RECALL_QUERY_RESULT;
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      if (normalized.kind !== undefined) {
        clauses.push('e.kind = ?');
        params.push(normalized.kind);
      }
      if (normalized.sinceTs !== undefined) {
        clauses.push('e.ts >= ?');
        params.push(normalized.sinceTs);
      }
      if (normalized.untilTs !== undefined) {
        clauses.push('e.ts <= ?');
        params.push(normalized.untilTs);
      }
      const needle = normalized.text;
      const hotResult = queryHot(normalized, needle);
      if (hotResult) return hotResult;
      let sql: string;
      // trigram requires >= 3 characters (issue #92). Short 1-2 char queries
      // (every short CJK keyword such as 微信/公式) use the gram index instead
      // of a full-table LIKE scan (issue #147 proposal 23).
      const needleLength = needle ? Array.from(needle).length : 0;
      if (needle && HAN_SHORT_QUERY.test(needle)) {
        if (shortIndexReady) {
          clauses.push('g.gram = ?');
          params.push(needle);
          // CROSS JOIN pins the gram lookup as the driving table even when a
          // kind/time filter could tempt the planner into scanning by kind.
          sql = `SELECT e.* FROM recall_entries_grams g CROSS JOIN recall_entries e ON e.id = g.entry_id`;
        } else {
          const escaped = needle.replace(/[\\%_]/g, (ch) => `\\${ch}`);
          clauses.push("e.text LIKE ? ESCAPE '\\'");
          params.push(`%${escaped}%`);
          sql = `SELECT e.* FROM recall_entries e`;
        }
      } else if (needle && needleLength >= 3) {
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
      params.push(normalized.limit, normalized.offset);

      const rows = prepared(sql).all(...params) as LedgerRow[];
      return rows.length === 0 ? EMPTY_RECALL_QUERY_RESULT : rows.map(rowToEntry);
    },
    clear() {
      if (closed) throw new Error('SqliteRecallLedger is closed');
      db.exec('BEGIN IMMEDIATE; DELETE FROM recall_entries; DELETE FROM recall_entries_grams; COMMIT;');
      hotRing.length = 0;
      hotOldestTs = Number.NEGATIVE_INFINITY;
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
