import { createHash } from 'node:crypto';

export interface FastPathItem {
  readonly id: string;
  readonly text: string;
  readonly sourceLang?: string;
  readonly targetLang: string;
  readonly domainHint?: 'ui' | 'game_dialogue' | 'paper' | 'general';
}

export interface FastPathResult {
  readonly id: string;
  readonly translatedText: string;
  readonly source: 'cache' | 'local_model' | 'cloud_fallback';
  readonly latencyMs: number;
  readonly cacheKey: string;
}

export interface LocalTranslationEngine {
  readonly modelId: string;
  translateBatch(items: readonly FastPathItem[]): Promise<Map<string, string>>;
}

export interface FastPathStats {
  readonly cacheHits: number;
  readonly localRuns: number;
  readonly cloudFallbacks: number;
  readonly batchesFlushed: number;
  readonly savedExternalApiCalls: number;
  readonly cacheSize: number;
}

interface CacheEntry {
  readonly value: string;
  readonly expiresAt: number;
}

/**
 * Content-addressed LRU cache with TTL for zero-API-cost repeated UI/dialogue strings.
 */
export class ContentAddressedCache {
  private readonly store = new Map<string, CacheEntry>();

  constructor(
    private readonly maxEntries = 4096,
    private readonly defaultTtlMs = 24 * 60 * 60 * 1000
  ) {}

  static computeKey(text: string, targetLang: string, modelId: string, domainHint = 'general'): string {
    const normalized = text.trim().replace(/\s+/g, ' ');
    return createHash('sha256')
      .update(`${modelId}\0${targetLang}\0${domainHint}\0${normalized}`)
      .digest('hex');
  }

  get(key: string, now = Date.now()): string | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.store.delete(key);
      return undefined;
    }
    // Refresh LRU recency
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  set(key: string, value: string, now = Date.now(), ttlMs = this.defaultTtlMs): void {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }
    this.store.set(key, { value, expiresAt: now + ttlMs });
  }

  get size(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }
}

interface PendingRequest {
  readonly item: FastPathItem;
  readonly cacheKey: string;
  readonly enqueuedAt: number;
  readonly resolve: (result: FastPathResult) => void;
  readonly reject: (err: unknown) => void;
}

export interface FastPathPipelineOptions {
  readonly localEngine: LocalTranslationEngine;
  readonly cloudFallback?: LocalTranslationEngine;
  readonly maxBatchSize?: number;
  readonly flushWindowMs?: number;
  readonly maxCacheEntries?: number;
  readonly cacheTtlMs?: number;
}

/**
 * Zero/low-cost local translation & OCR post-processing pipeline with:
 * 1. Content-addressed SHA-256 deduplication & LRU cache
 * 2. Viewport batch coalescing (collapsing rapid scroll/hover bursts into 1 model pass)
 * 3. Optional cloud fallback only when local engine declines or fails
 */
export class FastPathPipeline {
  private readonly cache: ContentAddressedCache;
  private readonly maxBatchSize: number;
  private readonly flushWindowMs: number;
  private queue: PendingRequest[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | undefined;

  private cacheHits = 0;
  private localRuns = 0;
  private cloudFallbacks = 0;
  private batchesFlushed = 0;

  constructor(private readonly options: FastPathPipelineOptions) {
    this.cache = new ContentAddressedCache(options.maxCacheEntries, options.cacheTtlMs);
    this.maxBatchSize = options.maxBatchSize ?? 32;
    this.flushWindowMs = options.flushWindowMs ?? 25;
  }

  enqueue(item: FastPathItem): Promise<FastPathResult> {
    const start = Date.now();
    const cacheKey = ContentAddressedCache.computeKey(
      item.text,
      item.targetLang,
      this.options.localEngine.modelId,
      item.domainHint
    );

    const cached = this.cache.get(cacheKey, start);
    if (cached !== undefined) {
      this.cacheHits += 1;
      return Promise.resolve({
        id: item.id,
        translatedText: cached,
        source: 'cache',
        latencyMs: Date.now() - start,
        cacheKey
      });
    }

    return new Promise<FastPathResult>((resolve, reject) => {
      this.queue.push({ item, cacheKey, enqueuedAt: start, resolve, reject });
      if (this.queue.length >= this.maxBatchSize) {
        void this.flushNow();
      } else if (!this.flushTimer) {
        this.flushTimer = setTimeout(() => {
          void this.flushNow();
        }, this.flushWindowMs);
      }
    });
  }

  async flushNow(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.queue.length === 0) return;

    const batch = this.queue.splice(0, this.maxBatchSize);
    this.batchesFlushed += 1;

    // Deduplicate identical cacheKeys within the same viewport batch
    const uniqueItems: FastPathItem[] = [];
    const byKey = new Map<string, PendingRequest[]>();
    for (const req of batch) {
      const group = byKey.get(req.cacheKey);
      if (group) {
        group.push(req);
      } else {
        byKey.set(req.cacheKey, [req]);
        uniqueItems.push(req.item);
      }
    }

    try {
      const localMap = await this.options.localEngine.translateBatch(uniqueItems);
      const missingItems: FastPathItem[] = [];

      for (const item of uniqueItems) {
        const key = ContentAddressedCache.computeKey(
          item.text,
          item.targetLang,
          this.options.localEngine.modelId,
          item.domainHint
        );
        const translated = localMap.get(item.id);
        if (translated !== undefined) {
          this.localRuns += 1;
          this.cache.set(key, translated);
          for (const req of byKey.get(key) ?? []) {
            req.resolve({
              id: req.item.id,
              translatedText: translated,
              source: 'local_model',
              latencyMs: Date.now() - req.enqueuedAt,
              cacheKey: key
            });
          }
        } else {
          missingItems.push(item);
        }
      }

      if (missingItems.length > 0) {
        if (!this.options.cloudFallback) {
          for (const item of missingItems) {
            const key = ContentAddressedCache.computeKey(
              item.text,
              item.targetLang,
              this.options.localEngine.modelId,
              item.domainHint
            );
            for (const req of byKey.get(key) ?? []) {
              req.reject(new Error(`Local engine returned no translation for item ${item.id} and no cloud fallback is configured`));
            }
          }
          return;
        }

        const cloudMap = await this.options.cloudFallback.translateBatch(missingItems);
        for (const item of missingItems) {
          const key = ContentAddressedCache.computeKey(
            item.text,
            item.targetLang,
            this.options.localEngine.modelId,
            item.domainHint
          );
          const translated = cloudMap.get(item.id);
          if (translated !== undefined) {
            this.cloudFallbacks += 1;
            this.cache.set(key, translated);
            for (const req of byKey.get(key) ?? []) {
              req.resolve({
                id: req.item.id,
                translatedText: translated,
                source: 'cloud_fallback',
                latencyMs: Date.now() - req.enqueuedAt,
                cacheKey: key
              });
            }
          } else {
            for (const req of byKey.get(key) ?? []) {
              req.reject(new Error(`Both local and cloud engines returned no translation for item ${item.id}`));
            }
          }
        }
      }
    } catch (err) {
      for (const req of batch) {
        req.reject(err);
      }
    }
  }

  getStats(): FastPathStats {
    return {
      cacheHits: this.cacheHits,
      localRuns: this.localRuns,
      cloudFallbacks: this.cloudFallbacks,
      batchesFlushed: this.batchesFlushed,
      savedExternalApiCalls: this.cacheHits + this.localRuns,
      cacheSize: this.cache.size
    };
  }

  dispose(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.queue = [];
    this.cache.clear();
  }
}

export * from './engine.js';
export * from './benchmark.js';
