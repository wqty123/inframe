import type { Rect, WriteDepth } from '@inframe/core-types';

export * from './lease.js';
export * from './transaction.js';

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
`;

export type LedgerEventKind =
  | 'attention_snap'
  | 'frame_open'
  | 'frame_close'
  | 'policy_set'
  | 'policy_revoke'
  | 'action_exec'
  | 'surface_diff';

export type LedgerEntry = {
  id: number;
  ts: number;
  sessionId: string;
  kind: LedgerEventKind;
  anchorFingerprint?: string;
  payload: Record<string, unknown>;
};

export type SpatialRecallRecord = {
  anchorFingerprint: string;
  appName: string;
  pageUrl?: string;
  lastRect: Rect;
  summary: string;
  lastEventId: number;
  updatedAt: number;
};

export type TransformCacheRecord = {
  textHash: string;
  targetLang: string;
  policyId: string;
  translatedText: string;
  depthUsed: WriteDepth;
  updatedAt: number;
};

export interface LedgerStore {
  appendEvent(entry: Omit<LedgerEntry, 'id'>): LedgerEntry;
  upsertSpatialRecall(record: SpatialRecallRecord): void;
  lookupSpatialRecall(anchorFingerprint: string): SpatialRecallRecord | null;
  getCachedTransform(textHash: string, targetLang: string, policyId: string): TransformCacheRecord | null;
  putCachedTransform(record: TransformCacheRecord): void;
  clearAll(): void;
}

export class InMemoryLedgerStore implements LedgerStore {
  private seq = 0;
  private events: LedgerEntry[] = [];
  private recall = new Map<string, SpatialRecallRecord>();
  private cache = new Map<string, TransformCacheRecord>();

  appendEvent(entry: Omit<LedgerEntry, 'id'>): LedgerEntry {
    const full: LedgerEntry = { ...entry, id: ++this.seq };
    this.events.push(full);
    return full;
  }

  upsertSpatialRecall(record: SpatialRecallRecord): void {
    this.recall.set(record.anchorFingerprint, record);
  }

  lookupSpatialRecall(anchorFingerprint: string): SpatialRecallRecord | null {
    return this.recall.get(anchorFingerprint) ?? null;
  }

  getCachedTransform(textHash: string, targetLang: string, policyId: string): TransformCacheRecord | null {
    return this.cache.get(`${textHash}::${targetLang}::${policyId}`) ?? null;
  }

  putCachedTransform(record: TransformCacheRecord): void {
    this.cache.set(`${record.textHash}::${record.targetLang}::${record.policyId}`, record);
  }

  clearAll(): void {
    this.events = [];
    this.recall.clear();
    this.cache.clear();
  }
}
