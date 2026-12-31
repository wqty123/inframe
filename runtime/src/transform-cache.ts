/**
 * Scenario B/C fast-path translation cache (#323).
 *
 * Content-addressed in-memory LRU keyed by the canonical semantic text hash,
 * source/target locale key, policy id and (optionally) provider id. It mirrors
 * the documented transform_cache key shape and keeps real lookup latency stats
 * for hits and misses. There are no model calls and no fallback strings here.
 */

import { createHash } from 'node:crypto';
import {
  TRANSFORM_TRANSLATION_MAX_CHARS,
  normalizeTransformTranslationText,
  resolveTransformLocaleProfile,
  type TransformLocaleKey,
} from './transform-interlayer.js';

export const TRANSFORM_CACHE_VERSION = 1 as const;
export const TRANSFORM_CACHE_DEFAULT_MAX_ENTRIES = 512;
export const TRANSFORM_CACHE_DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const TRANSFORM_CACHE_MAX_TRANSLATED_CHARS = 65_536;

export interface TransformCacheKeyInput {
  readonly text: string;
  readonly sourceLocale: string;
  readonly targetLocale: string;
  readonly policyId?: string;
  readonly providerId?: string;
}

export interface TransformCacheKey {
  readonly version: typeof TRANSFORM_CACHE_VERSION;
  readonly cacheKey: string;
  readonly normalizedTextHash: string;
  readonly normalizedText: string;
  readonly sourceLocale: TransformLocaleKey;
  readonly targetLocale: TransformLocaleKey;
  readonly policyId: string;
  readonly providerId: string;
}

export interface TransformCacheStoreMetadata {
  readonly providerModel?: string;
  readonly depthUsed?: number;
}

export interface TransformCacheEntry {
  readonly cacheKey: string;
  readonly normalizedTextHash: string;
  readonly sourceLocale: TransformLocaleKey;
  readonly targetLocale: TransformLocaleKey;
  readonly policyId: string;
  readonly providerId: string;
  readonly translatedText: string;
  readonly createdAt: number;
  readonly lastAccessedAt: number;
  readonly hitCount: number;
  readonly providerModel?: string;
  readonly depthUsed?: number;
}

export interface TransformCacheLookup {
  readonly key: TransformCacheKey;
  readonly entry: TransformCacheEntry | null;
  readonly hit: boolean;
  readonly latencyMs: number;
}

export interface TransformCacheStats {
  readonly entries: number;
  readonly maxEntries: number;
  readonly ttlMs: number;
  readonly lookups: number;
  readonly hits: number;
  readonly misses: number;
  readonly stores: number;
  readonly evictions: number;
  readonly expirations: number;
  readonly hitRate: number;
  readonly totalLookupMs: number;
  readonly averageLookupMs: number;
  readonly averageHitLookupMs: number;
  readonly averageMissLookupMs: number;
  readonly maxLookupMs: number;
  readonly lastLookupMs: number;
}

export interface TransformCacheOptions {
  readonly maxEntries?: number;
  readonly ttlMs?: number;
  readonly now?: () => number;
  readonly monotonicNow?: () => number;
}

/**
 * Selective invalidation filter for transform_cache entries. Every present field
 * must match; an empty filter invalidates the whole cache. Locale aliases are
 * canonicalised exactly like the lookup key so `en-US` matches `en`.
 */
export interface TransformCacheInvalidationFilter {
  readonly cacheKey?: string;
  readonly textHash?: string;
  readonly sourceLocale?: string;
  readonly targetLocale?: string;
  readonly policyId?: string;
  readonly providerId?: string;
}

/** Common contract of the in-memory LRU cache and the durable SQLite cache. */
export interface TransformCachePort {
  readonly size: number;
  lookup(input: TransformCacheKeyInput): TransformCacheLookup;
  store(key: TransformCacheKey, translatedText: string, metadata?: TransformCacheStoreMetadata): TransformCacheEntry;
  invalidate(filter?: TransformCacheInvalidationFilter): number;
  clear(resetStats?: boolean): void;
  getStats(): TransformCacheStats;
  pruneExpired?(): number;
  close?(): void;
}

function normalizeCacheLocale(locale: unknown, field: string): TransformLocaleKey {
  if (typeof locale !== 'string' || locale.trim().length === 0) {
    throw new TypeError('transform cache ' + field + ' must be a non-empty locale string');
  }
  const profile = resolveTransformLocaleProfile(locale);
  if (profile.fallback) {
    throw new RangeError('transform cache ' + field + ' is not a supported canonical locale: ' + locale);
  }
  return profile.locale;
}

function normalizeCacheTag(value: unknown, fallback: string, field: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.trim().length === 0 || value.trim().length > 128 || /[\u0000-\u001F\u007F]/.test(value)) {
    throw new TypeError('transform cache ' + field + ' must be a bounded non-empty string');
  }
  return value.trim();
}

function normalizeFilterTag(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.trim().length > 128 || /[\u0000-\u001F\u007F]/.test(value)) {
    throw new TypeError('transform cache invalidate ' + field + ' must be a bounded non-empty string');
  }
  return value.trim();
}

function normalizeFilterString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError('transform cache invalidate ' + field + ' must be a non-empty string');
  }
  return value;
}

/** Validate and canonicalise a cache invalidation filter (shared by every backend). */
export function normalizeTransformCacheInvalidationFilter(
  filter: TransformCacheInvalidationFilter = {},
): TransformCacheInvalidationFilter {
  if (filter === null || typeof filter !== 'object' || Array.isArray(filter)) {
    throw new TypeError('transform cache invalidate filter must be an object');
  }
  const normalized: { -readonly [K in keyof TransformCacheInvalidationFilter]: TransformCacheInvalidationFilter[K] } = {};
  if (filter.cacheKey !== undefined) normalized.cacheKey = normalizeFilterString(filter.cacheKey, 'cacheKey');
  if (filter.textHash !== undefined) normalized.textHash = normalizeFilterString(filter.textHash, 'textHash');
  if (filter.sourceLocale !== undefined) normalized.sourceLocale = normalizeCacheLocale(filter.sourceLocale, 'sourceLocale');
  if (filter.targetLocale !== undefined) normalized.targetLocale = normalizeCacheLocale(filter.targetLocale, 'targetLocale');
  if (filter.policyId !== undefined) normalized.policyId = normalizeFilterTag(filter.policyId, 'policyId');
  if (filter.providerId !== undefined) normalized.providerId = normalizeFilterTag(filter.providerId, 'providerId');
  return normalized;
}

/** True when one cache entry satisfies every field of an already-normalised filter. */
export function transformCacheEntryMatchesFilter(
  entry: TransformCacheEntry,
  filter: TransformCacheInvalidationFilter,
): boolean {
  if (filter.cacheKey !== undefined && entry.cacheKey !== filter.cacheKey) return false;
  if (filter.textHash !== undefined && entry.normalizedTextHash !== filter.textHash) return false;
  if (filter.sourceLocale !== undefined && entry.sourceLocale !== filter.sourceLocale) return false;
  if (filter.targetLocale !== undefined && entry.targetLocale !== filter.targetLocale) return false;
  if (filter.policyId !== undefined && entry.policyId !== filter.policyId) return false;
  if (filter.providerId !== undefined && entry.providerId !== filter.providerId) return false;
  return true;
}

/** Build the deterministic content-addressed transform_cache key. */
export function createTransformCacheKey(input: TransformCacheKeyInput): TransformCacheKey {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('transform cache key input must be an object');
  }
  if (typeof input.text !== 'string' || input.text.length === 0) {
    throw new TypeError('transform cache text must be a non-empty string');
  }
  if (input.text.length > TRANSFORM_TRANSLATION_MAX_CHARS) {
    throw new RangeError('transform cache text exceeds the bounded translation length');
  }
  const normalizedText = normalizeTransformTranslationText(input.text);
  if (normalizedText.length === 0) {
    throw new TypeError('transform cache text must not normalize to empty');
  }
  const normalizedTextHash = createHash('sha256').update(normalizedText, 'utf8').digest('hex');
  const sourceLocale = normalizeCacheLocale(input.sourceLocale, 'sourceLocale');
  const targetLocale = normalizeCacheLocale(input.targetLocale, 'targetLocale');
  const policyId = normalizeCacheTag(input.policyId, 'default', 'policyId');
  const providerId = normalizeCacheTag(input.providerId, 'default', 'providerId');
  const cacheKey = 'transform_cache:v' + TRANSFORM_CACHE_VERSION + ':'
    + normalizedTextHash + ':' + sourceLocale + ':' + targetLocale + ':' + policyId + ':' + providerId;
  return {
    version: TRANSFORM_CACHE_VERSION,
    cacheKey,
    normalizedTextHash,
    normalizedText,
    sourceLocale,
    targetLocale,
    policyId,
    providerId,
  };
}

function cacheReadNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Bounded LRU content-addressed transform cache. Lookups measure real monotonic
 * latency (including key construction) and report hit/miss aggregates.
 */
export class TransformCache implements TransformCachePort {
  readonly maxEntries: number;
  readonly ttlMs: number;
  private readonly entries = new Map<string, TransformCacheEntry>();
  private readonly now: () => number;
  private readonly monotonicNow: () => number;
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

  constructor(options: TransformCacheOptions = {}) {
    const maxEntries = options.maxEntries ?? TRANSFORM_CACHE_DEFAULT_MAX_ENTRIES;
    if (!Number.isInteger(maxEntries) || maxEntries <= 0) {
      throw new RangeError('transform cache maxEntries must be a positive integer');
    }
    const ttlMs = options.ttlMs ?? TRANSFORM_CACHE_DEFAULT_TTL_MS;
    if (!Number.isFinite(ttlMs) || ttlMs < 0) {
      throw new RangeError('transform cache ttlMs must be a non-negative finite number');
    }
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.now = options.now ?? Date.now;
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
  }

  get size(): number {
    return this.entries.size;
  }

  lookup(input: TransformCacheKeyInput): TransformCacheLookup {
    const started = this.monotonicNow();
    const key = createTransformCacheKey(input);
    let entry = this.entries.get(key.cacheKey) ?? null;
    if (entry !== null && this.ttlMs > 0 && this.now() - entry.createdAt > this.ttlMs) {
      this.entries.delete(key.cacheKey);
      this.expirations += 1;
      entry = null;
    }
    let hit = false;
    if (entry !== null) {
      hit = true;
      this.hits += 1;
      const accessedAt = this.now();
      entry = Object.freeze({ ...entry, lastAccessedAt: accessedAt, hitCount: entry.hitCount + 1 });
      this.entries.delete(key.cacheKey);
      this.entries.set(key.cacheKey, entry);
    } else {
      this.misses += 1;
    }
    this.lookups += 1;
    const elapsed = cacheReadNumber(this.monotonicNow() - started);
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
    const existing = this.entries.get(key.cacheKey);
    const now = this.now();
    const entry: TransformCacheEntry = {
      cacheKey: key.cacheKey,
      normalizedTextHash: key.normalizedTextHash,
      sourceLocale: key.sourceLocale,
      targetLocale: key.targetLocale,
      policyId: key.policyId,
      providerId: key.providerId,
      translatedText,
      createdAt: existing?.createdAt ?? now,
      lastAccessedAt: now,
      hitCount: existing?.hitCount ?? 0,
      ...(metadata.providerModel !== undefined ? { providerModel: metadata.providerModel } : {}),
      ...(metadata.depthUsed !== undefined ? { depthUsed: metadata.depthUsed } : {}),
    };
    if (existing !== undefined) this.entries.delete(key.cacheKey);
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
      this.evictions += 1;
    }
    this.entries.set(key.cacheKey, Object.freeze(entry));
    this.stores += 1;
    return entry;
  }

  clear(resetStats = true): void {
    this.entries.clear();
    if (resetStats) this.resetStats();
  }

  /** Remove every entry matching the filter; returns how many were removed. */
  invalidate(filter: TransformCacheInvalidationFilter = {}): number {
    const normalized = normalizeTransformCacheInvalidationFilter(filter);
    const empty = Object.keys(normalized).length === 0;
    let removed = 0;
    for (const [cacheKey, entry] of [...this.entries]) {
      if (empty || transformCacheEntryMatchesFilter(entry, normalized)) {
        this.entries.delete(cacheKey);
        removed += 1;
      }
    }
    return removed;
  }

  /** Drop every TTL-expired entry eagerly; returns how many were removed. */
  pruneExpired(): number {
    if (this.ttlMs <= 0) return 0;
    const now = this.now();
    let removed = 0;
    for (const [cacheKey, entry] of [...this.entries]) {
      if (now - entry.createdAt > this.ttlMs) {
        this.entries.delete(cacheKey);
        this.expirations += 1;
        removed += 1;
      }
    }
    return removed;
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
    return {
      entries: this.entries.size,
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
}
