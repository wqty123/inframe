import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { DaemonOwnerLease, Rect, WriteDepth } from '@inframe/core-types';
import { DataDirLeaseManager } from './lease.js';
import { LEDGER_SCHEMA_VERSION, SQLITE_FTS_SCHEMA, SQLITE_SCHEMA } from './schema.js';
import type {
  LedgerEntry,
  LedgerEventKind,
  LedgerStore,
  SpatialRecallRecord,
  TransformCacheRecord,
} from './index.js';

export const LEDGER_DB_FILENAME = 'inframe-ledger.db';

export type SqliteLedgerStoreOptions = {
  /** Directory holding local inframe state (created if missing). */
  dataDir: string;
  /** Ledger database filename inside `dataDir`. Defaults to `inframe-ledger.db`. */
  filename?: string;
  /** Owner PID recorded in the data-dir lease. Defaults to `process.pid`. */
  ownerPid?: number;
  /** Clock injection (ms since epoch). Defaults to `Date.now`. */
  now?: () => number;
  /**
   * Shared lease manager. Pass the same instance to every store opened in the
   * process to get mutual exclusion on `dataDir`; a private manager is created
   * when omitted.
   */
  leaseManager?: DataDirLeaseManager;
  /** SQLite `busy_timeout` in ms. Defaults to 3000. */
  busyTimeoutMs?: number;
};

export type ListEventsOptions = {
  sinceTs?: number;
  untilTs?: number;
  kind?: LedgerEventKind;
  anchorFingerprint?: string;
  sessionId?: string;
  /** Max rows returned. Defaults to 100. */
  limit?: number;
  /** Defaults to `desc` (newest first). */
  order?: 'asc' | 'desc';
};

export type SearchEventsOptions = Omit<ListEventsOptions, 'order'> & {
  /**
   * `fts` — FTS5 MATCH only (word/token matches, e.g. `translation`, `注意力`).
   * `substring` — `LIKE` scan, matches any substring (e.g. 2-char CJK `含税`).
   * `auto` (default) — FTS5 first, substring scan only when FTS5 returns nothing.
   */
  mode?: 'auto' | 'fts' | 'substring';
};

type EventRow = {
  id: number;
  ts: number;
  session_id: string;
  kind: string;
  anchor_fingerprint: string | null;
  payload_json: string;
};

type RecallRow = {
  anchor_fingerprint: string;
  app_name: string;
  page_url: string | null;
  last_rect_json: string;
  summary: string;
  last_event_id: number;
  updated_at: number;
};

type TransformRow = {
  text_hash: string;
  target_lang: string;
  policy_id: string;
  translated_text: string;
  depth_used: number;
  updated_at: number;
};

const DEFAULT_LIST_LIMIT = 100;

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function toEntry(row: EventRow): LedgerEntry {
  const entry: LedgerEntry = {
    id: Number(row.id),
    ts: Number(row.ts),
    sessionId: row.session_id,
    kind: row.kind as LedgerEventKind,
    payload: parseJson<Record<string, unknown>>(row.payload_json, { raw: row.payload_json }),
  };
  if (row.anchor_fingerprint !== null) entry.anchorFingerprint = row.anchor_fingerprint;
  return entry;
}

function toRecall(row: RecallRow): SpatialRecallRecord {
  const record: SpatialRecallRecord = {
    anchorFingerprint: row.anchor_fingerprint,
    appName: row.app_name,
    lastRect: parseJson<Rect>(row.last_rect_json, { x: 0, y: 0, width: 0, height: 0 }),
    summary: row.summary,
    lastEventId: Number(row.last_event_id),
    updatedAt: Number(row.updated_at),
  };
  if (row.page_url !== null) record.pageUrl = row.page_url;
  return record;
}

function toTransform(row: TransformRow): TransformCacheRecord {
  return {
    textHash: row.text_hash,
    targetLang: row.target_lang,
    policyId: row.policy_id,
    translatedText: row.translated_text,
    depthUsed: Number(row.depth_used) as WriteDepth,
    updatedAt: Number(row.updated_at),
  };
}

function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Quotes every whitespace-separated term so user text can never be parsed as
 * FTS5 operators (`AND`, `OR`, `NOT`, `NEAR`, `*`, column filters, ...).
 */
export function toFtsMatchQuery(raw: string): string {
  const terms = raw
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  if (terms.length === 0) return '';
  return terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ');
}

/**
 * Durable, single-owner Recall Ledger backed by `node:sqlite` (SQLite in WAL
 * mode). Implements the same {@link LedgerStore} contract as
 * `InMemoryLedgerStore` and adds temporal listing + FTS5 search for agent
 * recall (`inframe_recall_ledger`).
 *
 * All statements are prepared with bound parameters; no user text is ever
 * concatenated into SQL.
 */
export class SqliteLedgerStore implements LedgerStore {
  readonly dataDir: string;
  readonly dbPath: string;
  readonly lease: DaemonOwnerLease;

  private readonly db: DatabaseSync;
  private readonly leaseManager: DataDirLeaseManager;
  private readonly clock: () => number;

  private readonly stmtInsertEvent: StatementSync;
  private readonly stmtUpsertRecall: StatementSync;
  private readonly stmtGetRecall: StatementSync;
  private readonly stmtGetTransform: StatementSync;
  private readonly stmtPutTransform: StatementSync;

  constructor(options: SqliteLedgerStoreOptions) {
    if (!options || typeof options.dataDir !== 'string' || options.dataDir.length === 0) {
      throw new Error('LEDGER_DATA_DIR_REQUIRED');
    }
    this.clock = options.now ?? (() => Date.now());
    this.dataDir = options.dataDir;
    mkdirSync(this.dataDir, { recursive: true });

    this.leaseManager = options.leaseManager ?? new DataDirLeaseManager();
    this.lease = this.leaseManager.acquire(
      options.ownerPid ?? process.pid,
      this.dataDir,
      this.clock(),
    );

    this.dbPath = join(this.dataDir, options.filename ?? LEDGER_DB_FILENAME);
    try {
      this.db = new DatabaseSync(this.dbPath);
    } catch (err) {
      this.leaseManager.release(this.lease.leaseToken);
      throw err;
    }

    try {
      const busyTimeoutMs = options.busyTimeoutMs ?? 3_000;
      this.db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(busyTimeoutMs))}`);
      this.db.exec(SQLITE_SCHEMA);
      this.db.exec(SQLITE_FTS_SCHEMA);
      this.db.exec(`PRAGMA user_version = ${LEDGER_SCHEMA_VERSION}`);
      this.backfillFts();
    } catch (err) {
      try {
        this.db.close();
      } catch {
        // Keep the original initialization error and still release the lease below.
      }
      this.leaseManager.release(this.lease.leaseToken);
      throw err;
    }

    this.stmtInsertEvent = this.db.prepare(
      `INSERT INTO ledger_events (ts, session_id, kind, anchor_fingerprint, payload_json)
       VALUES (?, ?, ?, ?, ?)`,
    );
    this.stmtUpsertRecall = this.db.prepare(
      `INSERT INTO spatial_recall_index
         (anchor_fingerprint, app_name, page_url, last_rect_json, summary, last_event_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(anchor_fingerprint) DO UPDATE SET
         app_name = excluded.app_name,
         page_url = excluded.page_url,
         last_rect_json = excluded.last_rect_json,
         summary = excluded.summary,
         last_event_id = excluded.last_event_id,
         updated_at = excluded.updated_at`,
    );
    this.stmtGetRecall = this.db.prepare(
      `SELECT anchor_fingerprint, app_name, page_url, last_rect_json, summary, last_event_id, updated_at
       FROM spatial_recall_index WHERE anchor_fingerprint = ?`,
    );
    this.stmtGetTransform = this.db.prepare(
      `SELECT text_hash, target_lang, policy_id, translated_text, depth_used, updated_at
       FROM transform_cache WHERE text_hash = ? AND target_lang = ? AND policy_id = ?`,
    );
    this.stmtPutTransform = this.db.prepare(
      `INSERT INTO transform_cache
         (text_hash, target_lang, policy_id, translated_text, depth_used, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(text_hash, target_lang, policy_id) DO UPDATE SET
         translated_text = excluded.translated_text,
         depth_used = excluded.depth_used,
         updated_at = excluded.updated_at`,
    );
  }

  get isClosed(): boolean {
    return !this.db.isOpen;
  }

  /** Active SQLite journal mode, e.g. `wal`. */
  getJournalMode(): string {
    const row = this.db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined;
    return String(row?.journal_mode ?? '').toLowerCase();
  }

  // ---------------------------------------------------------------- LedgerStore

  appendEvent(entry: Omit<LedgerEntry, 'id'>): LedgerEntry {
    const info = this.stmtInsertEvent.run(
      entry.ts,
      entry.sessionId,
      entry.kind,
      entry.anchorFingerprint ?? null,
      JSON.stringify(entry.payload ?? {}),
    );
    return { ...entry, id: Number(info.lastInsertRowid) };
  }

  upsertSpatialRecall(record: SpatialRecallRecord): void {
    this.stmtUpsertRecall.run(
      record.anchorFingerprint,
      record.appName,
      record.pageUrl ?? null,
      JSON.stringify(record.lastRect),
      record.summary,
      record.lastEventId,
      record.updatedAt,
    );
  }

  lookupSpatialRecall(anchorFingerprint: string): SpatialRecallRecord | null {
    const row = this.stmtGetRecall.get(anchorFingerprint) as unknown as RecallRow | undefined;
    return row ? toRecall(row) : null;
  }

  getCachedTransform(textHash: string, targetLang: string, policyId: string): TransformCacheRecord | null {
    const row = this.stmtGetTransform.get(textHash, targetLang, policyId) as unknown as TransformRow | undefined;
    return row ? toTransform(row) : null;
  }

  putCachedTransform(record: TransformCacheRecord): void {
    this.stmtPutTransform.run(
      record.textHash,
      record.targetLang,
      record.policyId,
      record.translatedText,
      record.depthUsed,
      record.updatedAt,
    );
  }

  /**
   * Clears every ledger table in one explicit transaction. The FTS index is
   * maintained by the `ledger_events_fts_ad` delete trigger, so no separate
   * `ledger_events_fts` delete is needed (or performed) here.
   */
  clearAll(): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec(`
        DELETE FROM ledger_events;
        DELETE FROM spatial_recall_index;
        DELETE FROM transform_cache;
      `);
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Transaction already aborted/closed by SQLite; surface the original error.
      }
      throw err;
    }
  }

  // ---------------------------------------------------------------- Recall queries

  getEventCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM ledger_events').get() as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  listEvents(options: ListEventsOptions = {}): LedgerEntry[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (options.sinceTs !== undefined) {
      where.push('ts >= ?');
      params.push(options.sinceTs);
    }
    if (options.untilTs !== undefined) {
      where.push('ts <= ?');
      params.push(options.untilTs);
    }
    if (options.kind !== undefined) {
      where.push('kind = ?');
      params.push(options.kind);
    }
    if (options.anchorFingerprint !== undefined) {
      where.push('anchor_fingerprint = ?');
      params.push(options.anchorFingerprint);
    }
    if (options.sessionId !== undefined) {
      where.push('session_id = ?');
      params.push(options.sessionId);
    }

    const order = options.order === 'asc' ? 'ASC' : 'DESC';
    const limit = this.normalizeLimit(options.limit);
    const sql =
      `SELECT id, ts, session_id, kind, anchor_fingerprint, payload_json FROM ledger_events` +
      (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '') +
      ` ORDER BY ts ${order}, id ${order} LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params, limit) as unknown as EventRow[];
    return rows.map(toEntry);
  }

  searchEvents(query: string, options: SearchEventsOptions = {}): LedgerEntry[] {
    const mode = options.mode ?? 'auto';
    const trimmed = query.trim();
    if (trimmed.length === 0) return [];

    if (mode !== 'substring') {
      const match = toFtsMatchQuery(trimmed);
      if (match.length > 0) {
        const hits = this.searchFts(match, options);
        if (hits.length > 0 || mode === 'fts') return hits;
      } else if (mode === 'fts') {
        return [];
      }
    }
    return this.searchSubstring(trimmed, options);
  }

  // ---------------------------------------------------------------- Lifecycle

  /**
   * Releases the data-dir lease and closes the database. Idempotent. The lease
   * is released even if `db.close()` throws.
   */
  close(): void {
    if (!this.db.isOpen) return;
    try {
      this.db.close();
    } finally {
      this.leaseManager.release(this.lease.leaseToken);
    }
  }

  // ---------------------------------------------------------------- Internals

  private normalizeLimit(limit: number | undefined): number {
    if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIST_LIMIT;
    return Math.min(1_000, Math.max(1, Math.trunc(limit)));
  }

  private filterClauses(
    options: ListEventsOptions,
  ): { clauses: string[]; params: Array<string | number> } {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (options.sinceTs !== undefined) {
      clauses.push('e.ts >= ?');
      params.push(options.sinceTs);
    }
    if (options.untilTs !== undefined) {
      clauses.push('e.ts <= ?');
      params.push(options.untilTs);
    }
    if (options.kind !== undefined) {
      clauses.push('e.kind = ?');
      params.push(options.kind);
    }
    if (options.anchorFingerprint !== undefined) {
      clauses.push('e.anchor_fingerprint = ?');
      params.push(options.anchorFingerprint);
    }
    if (options.sessionId !== undefined) {
      clauses.push('e.session_id = ?');
      params.push(options.sessionId);
    }
    return { clauses, params };
  }

  private searchFts(match: string, options: SearchEventsOptions): LedgerEntry[] {
    const { clauses, params } = this.filterClauses(options);
    const limit = this.normalizeLimit(options.limit);
    // NOTE: the FTS table must not be aliased — `ledger_events_fts MATCH ?`
    // only binds to the real table name.
    const sql =
      `SELECT e.id, e.ts, e.session_id, e.kind, e.anchor_fingerprint, e.payload_json
       FROM ledger_events_fts
       JOIN ledger_events e ON e.id = ledger_events_fts.rowid
       WHERE ledger_events_fts MATCH ?` +
      (clauses.length > 0 ? ` AND ${clauses.join(' AND ')}` : '') +
      ` ORDER BY e.ts DESC, e.id DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(match, ...params, limit) as unknown as EventRow[];
    return rows.map(toEntry);
  }

  private searchSubstring(term: string, options: SearchEventsOptions): LedgerEntry[] {
    const { clauses, params } = this.filterClauses(options);
    const limit = this.normalizeLimit(options.limit);
    const pattern = `%${escapeLike(term)}%`;
    const sql =
      `SELECT e.id, e.ts, e.session_id, e.kind, e.anchor_fingerprint, e.payload_json
       FROM ledger_events e
       WHERE (e.payload_json LIKE ? ESCAPE '\\'
              OR e.kind LIKE ? ESCAPE '\\'
              OR COALESCE(e.anchor_fingerprint, '') LIKE ? ESCAPE '\\')` +
      (clauses.length > 0 ? ` AND ${clauses.join(' AND ')}` : '') +
      ` ORDER BY e.ts DESC, e.id DESC LIMIT ?`;
    const rows = this.db
      .prepare(sql)
      .all(pattern, pattern, pattern, ...params, limit) as unknown as EventRow[];
    return rows.map(toEntry);
  }

  /**
   * Indexes rows that predate the FTS table (or were inserted while triggers
   * were absent). `ledger_events.id` is AUTOINCREMENT, so ids are monotonic
   * and already-indexed rows are always a prefix.
   */
  private backfillFts(): void {
    const maxIndexed = this.db
      .prepare('SELECT MAX(rowid) AS m FROM ledger_events_fts')
      .get() as { m: number | null } | undefined;
    const since = Number(maxIndexed?.m ?? 0);
    this.db
      .prepare(
        `INSERT INTO ledger_events_fts(rowid, body)
         SELECT id, kind || ' ' || COALESCE(anchor_fingerprint, '') || ' ' || payload_json
         FROM ledger_events WHERE id > ? ORDER BY id ASC`,
      )
      .run(since);
  }
}
