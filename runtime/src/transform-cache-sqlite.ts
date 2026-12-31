/**
 * Durable content-addressed transform_cache (#342, Scenario B/C fast path).
 *
 * Same key shape as the in-memory TransformCache: SHA-256 of the normalised
 * text + source/target locale + policy id + provider/model id. Backed by
 * node:sqlite (WAL + busy_timeout) so a hot transform block survives a
 * runtime restart. Lookups use one prepared SELECT plus an LRU touch UPDATE;
 * they never invoke a model. LRU eviction, TTL expiry, selective invalidation
 * and a bounded close() are all explicit so BYOK teardown leaks nothing.
 */

import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  TRANSFORM_CACHE_DEFAULT_MAX_ENTRIES,
  TRANSFORM_CACHE_DEFAULT_TTL_MS,
  TRANSFORM_CACHE_MAX_TRANSLATED_CHARS,
  createTransformCacheKey,
  normalizeTransformCacheInvalidationFilter,
  type TransformCacheEntry,
  type TransformCacheInvalidationFilter,
  type TransformCacheKey,
  type TransformCacheKeyInput,
  type TransformCacheLookup,
  type TransformCacheOptions,
  type TransformCachePort,
  type TransformCacheStats,
  type TransformCacheStoreMetadata,
} from './transform-cache.js';

export interface SqliteTransformCacheOptions extends TransformCacheOptions {}

interface TransformCacheRow {
  readonly cache_key: string;
  readonly text_hash: string;
  readonly source_lang: string;
  readonly target_lang: string;
  readonly policy_id: string;
  readonly provider_id: string;
  readonly translated_text: string;
  readonly provider_model: string | null;
  readonly depth_used: number | null;
  readonly created_at: number;
  readonly last_accessed_at: number;
  readonly hit_count: number;
}

const TRANSFORM_CACHE_SQL = [
  'PRAGMA journal_mode = WAL;',
  'PRAGMA synchronous = NORMAL;',
  'PRAGMA busy_timeout = 5000;',
  'CREATE TABLE IF NOT EXISTS transform_cache (',
  '  cache_key TEXT PRIMARY KEY,',
  '  text_hash TEXT NOT NULL,',
  '  source_lang TEXT NOT NULL,',
  '  target_lang TEXT NOT NULL,',
  '  policy_id TEXT NOT NULL,',
  '  provider_id TEXT NOT NULL,',
  '  translated_text TEXT NOT NULL,',
  '  provider_model TEXT,',
  '  depth_used REAL,',
  '  created_at INTEGER NOT NULL,',
  '  last_accessed_at INTEGER NOT NULL,',
  '  hit_count INTEGER NOT NULL DEFAULT 0',
  ');',
  'CREATE INDEX IF NOT EXISTS transform_cache_lru ON transform_cache(last_accessed_at);',
  'CREATE INDEX IF NOT EXISTS transform_cache_policy ON transform_cache(policy_id);',
  'CREATE INDEX IF NOT EXISTS transform_cache_target ON transform_cache(target_lang);',
  'CREATE INDEX IF NOT EXISTS transform_cache_hash ON transform_cache(text_hash);',
].join('\n');

function readLatency(value: number): number {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function rowToEntry(row: TransformCacheRow): TransformCacheEntry {
  return {
    cacheKey: row.cache_key,
    normalizedTextHash: row.text_hash,
    sourceLocale: row.source_lang as TransformCacheEntry['sourceLocale'],
    targetLocale: row.target_lang as TransformCacheEntry['targetLocale'],
    policyId: row.policy_id,
    providerId: row.provider_id,
    translatedText: row.translated_text,
    createdAt: row.created_at,
    lastAccessedAt: row.last_accessed_at,
    hitCount: row.hit_count,
    ...(row.provider_model !== null ? { providerModel: row.provider_model } : {}),
    ...(row.depth_used !== null ? { depthUsed: row.depth_used } : {}),
  };
}

/**
 * SQLite-backed TransformCachePort. One instance owns one DatabaseSync handle;
 * close() is idempotent and every later call fails closed.
 */
export class SqliteTransformCache implements TransformCachePort {
  readonly maxEntries: number;
  readonly ttlMs: number;
  private readonly db: DatabaseSync;
  private readonly getStmt: StatementSync;
  private readonly deleteStmt: StatementSync;
  private readonly touchStmt: StatementSync;
  private readonly countStmt: StatementSync;
  private readonly now: () => number;
  private readonly monotonicNow: () => number;
  private closed = false;
  private lookups = 0;
  private hits = 0;
  private misses = 0;
  private stores = 0;
  private evictions = 0;
  private expirations = 0;
  private totalLookupMs = 0;
  private hitLookupMs = 0;
  private missLookupMs = 0;
  private maxLookupMs = 0;
  private lastLookupMs = 0;

  constructor(db: DatabaseSync, options: SqliteTransformCacheOptions = {}) {
    const maxEntries = options.maxEntries ?? TRANSFORM_CACHE_DEFAULT_MAX_ENTRIES;
    if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
      throw new RangeError('transform cache maxEntries must be a positive integer');
    }
    const ttlMs = options.ttlMs ?? TRANSFORM_CACHE_DEFAULT_TTL_MS;
    if (!Number.isFinite(ttlMs) || ttlMs < 0) {
      throw new RangeError('transform cache ttlMs must be a non-negative finite number');
    }
    this.db = db;
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.now = options.now ?? Date.now;
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
    this.getStmt = db.prepare('SELECT * FROM transform_cache WHERE cache_key = ?');
    this.deleteStmt = db.prepare('DELETE FROM transform_cache WHERE cache_key = ?');
    this.touchStmt = db.prepare('UPDATE transform_cache SET last_accessed_at = ?, hit_count = hit_count + 1 WHERE cache_key = ?');
    this.countStmt = db.prepare('SELECT COUNT(*) AS n FROM transform_cache');
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('SqliteTransformCache is closed');
  }

  private count(): number {
    const row = this.countStmt.get() as { n?: number | bigint } | undefined;
    const value = row?.n ?? 0;
    return typeof value === 'bigint' ? Number(value) : Number(value);
  }

  get size(): number {
    this.assertOpen();
    return this.count();
  }

  lookup(input: TransformCacheKeyInput): TransformCacheLookup {
    this.assertOpen();
    const started = this.monotonicNow();
    const key = createTransformCacheKey(input);
    let entry: TransformCacheEntry | null = null;
    const row = this.getStmt.get(key.cacheKey) as unknown as TransformCacheRow | undefined;
    if (row !== undefined) entry = rowToEntry(row);
    if (entry !== null && this.ttlMs > 0 && this.now() - entry.createdAt > this.ttlMs) {
      this.deleteStmt.run(key.cacheKey);
      this.expirations += 1;
      entry = null;
    }
    let hit = false;
    if (entry !== null) {
      hit = true;
      this.hits += 1;
      const accessedAt = this.now();
      this.touchStmt.run(accessedAt, key.cacheKey);
      entry = { ...entry, lastAccessedAt: accessedAt, hitCount: entry.hitCount + 1 };
    } else {
      this.misses += 1;
    }
    this.lookups += 1;
    const elapsed = readLatency(this.monotonicNow() - started);
    this.totalLookupMs += elapsed;
    this.lastLookupMs = elapsed;
    this.maxLookupMs = Math.max(this.maxLookupMs, elapsed);
    if (hit) this.hitLookupMs += elapsed;
    else this.missLookupMs += elapsed;
    return { key, entry, hit, latencyMs: elapsed };
  }

  store(
    key: TransformCacheKey,
    translatedText: string,
    metadata: TransformCacheStoreMetadata = {},
  ): TransformCacheEntry {
    this.assertOpen();
    if (key === null || typeof key !== 'object' || typeof key.cacheKey !== 'string') {
      throw new TypeError('transform cache store requires a cache key');
    }
    if (typeof translatedText !== 'string' || translatedText.trim().length === 0) {
      throw new TypeError('transform cache translatedText must be a non-empty string');
    }
    if (translatedText.length > TRANSFORM_CACHE_MAX_TRANSLATED_CHARS) {
      throw new RangeError('transform cache translatedText exceeds the bounded cache value length');
    }
    if (metadata.providerModel !== undefined && typeof metadata.providerModel !== 'string') {
      throw new TypeError('transform cache providerModel must be a string when present');
    }
    if (metadata.depthUsed !== undefined && (typeof metadata.depthUsed !== 'number' || !Number.isFinite(metadata.depthUsed))) {
      throw new TypeError('transform cache depthUsed must be a finite number when present');
    }
    const existing = this.getStmt.get(key.cacheKey) as unknown as TransformCacheRow | undefined;
    const now = this.now();
    const entry: TransformCacheEntry = {
      cacheKey: key.cacheKey,
      normalizedTextHash: key.normalizedTextHash,
      sourceLocale: key.sourceLocale,
      targetLocale: key.targetLocale,
      policyId: key.policyId,
      providerId: key.providerId,
      translatedText,
      createdAt: existing?.created_at ?? now,
      lastAccessedAt: now,
      hitCount: existing?.hit_count ?? 0,
      ...(metadata.providerModel !== undefined ? { providerModel: metadata.providerModel } : {}),
      ...(metadata.depthUsed !== undefined ? { depthUsed: metadata.depthUsed } : {}),
    };
    this.db.prepare(
      'INSERT OR REPLACE INTO transform_cache (cache_key, text_hash, source_lang, target_lang, policy_id, provider_id, translated_text, provider_model, depth_used, created_at, last_accessed_at, hit_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      entry.cacheKey,
      entry.normalizedTextHash,
      entry.sourceLocale,
      entry.targetLocale,
      entry.policyId,
      entry.providerId,
      entry.translatedText,
      entry.providerModel ?? null,
      entry.depthUsed ?? null,
      entry.createdAt,
      entry.lastAccessedAt,
      entry.hitCount,
    );
    this.stores += 1;
    const extra = this.count() - this.maxEntries;
    if (extra > 0) {
      const result = this.db.prepare(
        'DELETE FROM transform_cache WHERE cache_key IN (SELECT cache_key FROM transform_cache ORDER BY last_accessed_at ASC, rowid ASC LIMIT ?)',
      ).run(extra);
      const changes = typeof result.changes === 'bigint' ? Number(result.changes) : result.changes;
      this.evictions += Math.max(0, changes);
    }
    return entry;
  }

  /** Remove every entry matching the filter; returns how many were removed. */
  invalidate(filter: TransformCacheInvalidationFilter = {}): number {
    this.assertOpen();
    const normalized = normalizeTransformCacheInvalidationFilter(filter);
    const clauses: string[] = [];
    const params: string[] = [];
    if (normalized.cacheKey !== undefined) { clauses.push('cache_key = ?'); params.push(normalized.cacheKey); }
    if (normalized.textHash !== undefined) { clauses.push('text_hash = ?'); params.push(normalized.textHash); }
    if (normalized.sourceLocale !== undefined) { clauses.push('source_lang = ?'); params.push(normalized.sourceLocale); }
    if (normalized.targetLocale !== undefined) { clauses.push('target_lang = ?'); params.push(normalized.targetLocale); }
    if (normalized.policyId !== undefined) { clauses.push('policy_id = ?'); params.push(normalized.policyId); }
    if (normalized.providerId !== undefined) { clauses.push('provider_id = ?'); params.push(normalized.providerId); }
    const before = this.count();
    this.db.prepare(
      clauses.length === 0
        ? 'DELETE FROM transform_cache'
        : 'DELETE FROM transform_cache WHERE ' + clauses.join(' AND '),
    ).run(...params);
    const removed = before - this.count();
    return Math.max(0, removed);
  }

  /** Drop every TTL-expired entry eagerly; returns how many were removed. */
  pruneExpired(): number {
    this.assertOpen();
    if (this.ttlMs <= 0) return 0;
    const cutoff = this.now() - this.ttlMs;
    const result = this.db.prepare('DELETE FROM transform_cache WHERE created_at < ?').run(cutoff);
    const changes = typeof result.changes === 'bigint' ? Number(result.changes) : result.changes;
    this.expirations += Math.max(0, changes);
    return Math.max(0, changes);
  }

  clear(resetStats = true): void {
    this.assertOpen();
    this.db.exec('DELETE FROM transform_cache');
    if (resetStats) this.resetStats();
  }

  resetStats(): void {
    this.lookups = 0;
    this.hits = 0;
    this.misses = 0;
    this.stores = 0;
    this.evictions = 0;
    this.expirations = 0;
    this.totalLookupMs = 0;
    this.hitLookupMs = 0;
    this.missLookupMs = 0;
    this.maxLookupMs = 0;
    this.lastLookupMs = 0;
  }

  getStats(): TransformCacheStats {
    this.assertOpen();
    return {
      entries: this.count(),
      maxEntries: this.maxEntries,
      ttlMs: this.ttlMs,
      lookups: this.lookups,
      hits: this.hits,
      misses: this.misses,
      stores: this.stores,
      evictions: this.evictions,
      expirations: this.expirations,
      hitRate: this.lookups === 0 ? 0 : this.hits / this.lookups,
      totalLookupMs: this.totalLookupMs,
      averageLookupMs: this.lookups === 0 ? 0 : this.totalLookupMs / this.lookups,
      averageHitLookupMs: this.hits === 0 ? 0 : this.hitLookupMs / this.hits,
      averageMissLookupMs: this.misses === 0 ? 0 : this.missLookupMs / this.misses,
      maxLookupMs: this.maxLookupMs,
      lastLookupMs: this.lastLookupMs,
    };
  }

  get stats(): TransformCacheStats {
    return this.getStats();
  }

  /** Idempotent teardown: closes the DatabaseSync handle; later calls fail closed. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

/** Open a durable transform cache at dbPath (WAL, prepared statements, LRU). */
export async function openSqliteTransformCache(
  dbPath: string,
  options: SqliteTransformCacheOptions = {},
): Promise<SqliteTransformCache> {
  if (typeof dbPath !== 'string' || dbPath.trim().length === 0) {
    throw new TypeError('transform cache dbPath must be a non-empty path');
  }
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(TRANSFORM_CACHE_SQL);
    return new SqliteTransformCache(db, options);
  } catch (error) {
    try { db.close(); } catch { /* preserve the primary startup failure */ }
    throw error;
  }
}
