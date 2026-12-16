/**
 * P3-1 local fast-path cache (roadmap).
 *
 * Local translation / NMT engines are expensive enough that repeated UI text
 * should not be recomputed. This module provides a content-addressed, TTL and
 * LRU bounded cache plus a request-coalescing wrapper so the same `(engine,
 * language pair, text)` is translated at most once while a request is in
 * flight. It stays fully local: no API calls, no tokens, no remote state.
 */
import { createHash } from 'node:crypto';

export interface LocalCacheOptions {
  /** Maximum number of retained entries (default 256). */
  readonly maxEntries?: number;
  /** Entry lifetime in milliseconds (default 60_000). */
  readonly ttlMs?: number;
  /** Injectable clock for deterministic tests. */
  readonly now?: () => number;
}

export interface LocalCacheStats {
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
  readonly expired: number;
  readonly size: number;
  readonly bytes: number;
  readonly inflight: number;
}

export interface LocalTranslationRequest {
  /** Stable local engine id, e.g. `bergamot/en-zh`. */
  readonly engineId: string;
  readonly sourceLanguage: string;
  readonly targetLanguage: string;
  readonly text: string;
  /** Optional fast-path domain hint; part of the cache key when present. */
  readonly domainHint?: string;
}

export interface CachedTranslation {
  readonly text: string;
  readonly key: string;
  readonly cached: boolean;
}

/** Deterministic JSON serialization with sorted object keys. */
export function canonicalCacheJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalCacheJson).join(',')}]`;
  const object = value as Record<string, unknown>;
  const keys = Object.keys(object).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalCacheJson(object[key])}`).join(',')}}`;
}

/** SHA-256 content key. Order and value types are part of the key. */
export function contentKey(parts: readonly unknown[]): string {
  const hash = createHash('sha256');
  for (const part of parts) {
    const encoded = canonicalCacheJson(part);
    hash.update(`${encoded.length}:${encoded};`);
  }
  return hash.digest('hex');
}

function estimateBytes(value: unknown): number {
  try {
    return Buffer.byteLength(canonicalCacheJson(value), 'utf8');
  } catch {
    return 0;
  }
}

interface Entry<T> {
  readonly value: T;
  readonly createdAt: number;
  lastUsedAt: number;
  readonly bytes: number;
}

/** Content-addressed local cache with TTL, LRU eviction and request coalescing. */
export class ContentAddressedCache<T> {
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, Entry<T>>();
  private readonly inflight = new Map<string, Promise<T>>();
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private expired = 0;
  private bytes = 0;

  constructor(options: LocalCacheOptions = {}) {
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? 256));
    this.ttlMs = Math.max(1, Math.floor(options.ttlMs ?? 60_000));
    this.now = options.now ?? (() => Date.now());
  }

  key(parts: readonly unknown[]): string {
    return contentKey(parts);
  }

  get(key: string): T | undefined {
    return this.lookup(key)?.value;
  }

  private lookup(key: string): Entry<T> | null {
    const entry = this.entries.get(key);
    if (!entry) {
      this.misses += 1;
      return null;
    }
    const now = this.now();
    if (now - entry.createdAt > this.ttlMs) {
      this.remove(key, 'expired');
      this.misses += 1;
      return null;
    }
    entry.lastUsedAt = now;
    // Touch LRU order: Map iteration follows insertion order.
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.hits += 1;
    return entry;
  }

  set(key: string, value: T, bytes = estimateBytes(value)): void {
    const now = this.now();
    const previous = this.entries.get(key);
    if (previous) this.bytes -= previous.bytes;
    this.entries.set(key, {
      value,
      createdAt: now,
      lastUsedAt: now,
      bytes: Math.max(0, bytes),
    });
    this.bytes += Math.max(0, bytes);
    this.trim();
  }

  has(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    if (this.now() - entry.createdAt > this.ttlMs) {
      this.remove(key, 'expired');
      return false;
    }
    return true;
  }

  delete(key: string): boolean {
    return this.remove(key, 'evictions');
  }

  clear(): void {
    this.entries.clear();
    this.bytes = 0;
  }

  /**
   * Returns a cached value or runs `producer` once per key. Concurrent callers
   * share the same in-flight promise, so duplicate local inference is avoided.
   */
  async getOrPut(key: string, producer: () => T | Promise<T>, bytes?: number): Promise<{ value: T; cached: boolean }> {
    const hit = this.lookup(key);
    if (hit) return { value: hit.value, cached: true };
    const running = this.inflight.get(key);
    if (running) return { value: await running, cached: true };

    const promise = (async () => {
      const value = await producer();
      this.set(key, value, bytes);
      return value;
    })();
    this.inflight.set(key, promise);
    try {
      return { value: await promise, cached: false };
    } finally {
      this.inflight.delete(key);
    }
  }

  stats(): LocalCacheStats {
    return {
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      expired: this.expired,
      size: this.entries.size,
      bytes: this.bytes,
      inflight: this.inflight.size,
    };
  }

  private trim(): void {
    const now = this.now();
    for (const [key, entry] of [...this.entries]) {
      if (now - entry.createdAt > this.ttlMs) this.remove(key, 'expired');
    }
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.remove(oldest.value, 'evictions');
    }
  }

  private remove(key: string, reason: 'expired' | 'evictions'): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    this.entries.delete(key);
    this.bytes -= entry.bytes;
    if (reason === 'expired') this.expired += 1;
    else this.evictions += 1;
    return true;
  }
}

/** Translation cache keyed by engine id, language pair and exact source text. */
export class LocalTranslationCache {
  readonly cache: ContentAddressedCache<string>;

  constructor(options: LocalCacheOptions = {}) {
    this.cache = new ContentAddressedCache<string>(options);
  }

  key(request: LocalTranslationRequest): string {
    return this.cache.key([
      'local-translation/v1',
      request.engineId,
      request.sourceLanguage,
      request.targetLanguage,
      request.domainHint ?? '',
      request.text,
    ]);
  }

  async translate(
    request: LocalTranslationRequest,
    engine: (request: LocalTranslationRequest) => string | Promise<string>,
  ): Promise<CachedTranslation> {
    const key = this.key(request);
    const result = await this.cache.getOrPut(key, () => engine(request), estimateBytes(request.text));
    return { text: result.value, key, cached: result.cached };
  }

  stats(): LocalCacheStats {
    return this.cache.stats();
  }
}
