/**
 * SQLite schema for the local Recall Ledger (`SqliteLedgerStore`).
 *
 * `SQLITE_SCHEMA` is the base relational schema shared with the in-memory
 * store's documentation; `SQLITE_FTS_SCHEMA` adds the FTS5 temporal search
 * index on top of `ledger_events`. Both are idempotent (`IF NOT EXISTS`) so
 * they run on every open.
 */

export const LEDGER_SCHEMA_VERSION = 1;

export const SQLITE_SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS ledger_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  anchor_fingerprint TEXT,
  payload_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS spatial_recall_index (
  anchor_fingerprint TEXT PRIMARY KEY,
  app_name TEXT NOT NULL,
  page_url TEXT,
  last_rect_json TEXT NOT NULL,
  summary TEXT NOT NULL,
  last_event_id INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS transform_cache (
  text_hash TEXT NOT NULL,
  target_lang TEXT NOT NULL,
  policy_id TEXT NOT NULL,
  translated_text TEXT NOT NULL,
  depth_used INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (text_hash, target_lang, policy_id)
);

CREATE INDEX IF NOT EXISTS idx_ledger_events_ts ON ledger_events (ts);
CREATE INDEX IF NOT EXISTS idx_ledger_events_anchor ON ledger_events (anchor_fingerprint);
CREATE INDEX IF NOT EXISTS idx_ledger_events_kind ON ledger_events (kind);
`;

/**
 * Standalone FTS5 index: `rowid` mirrors `ledger_events.id`, `body` is a
 * flattened text of kind + anchor fingerprint + raw payload JSON so agents can
 * recall prior frames/actions by free text.
 *
 * A regular (not external-content) FTS5 table is used on purpose: deleting by
 * `rowid` is well-defined and cannot desynchronise the index when nullable
 * columns are involved.
 */
export const SQLITE_FTS_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS ledger_events_fts USING fts5(
  body,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS ledger_events_fts_ai AFTER INSERT ON ledger_events BEGIN
  INSERT INTO ledger_events_fts(rowid, body)
  VALUES (new.id, new.kind || ' ' || COALESCE(new.anchor_fingerprint, '') || ' ' || new.payload_json);
END;

CREATE TRIGGER IF NOT EXISTS ledger_events_fts_ad AFTER DELETE ON ledger_events BEGIN
  DELETE FROM ledger_events_fts WHERE rowid = old.id;
END;

CREATE TRIGGER IF NOT EXISTS ledger_events_fts_au AFTER UPDATE ON ledger_events BEGIN
  DELETE FROM ledger_events_fts WHERE rowid = old.id;
  INSERT INTO ledger_events_fts(rowid, body)
  VALUES (new.id, new.kind || ' ' || COALESCE(new.anchor_fingerprint, '') || ' ' || new.payload_json);
END;
`;
