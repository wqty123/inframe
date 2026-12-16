/**
 * P3-1 local translation pipeline (roadmap).
 *
 * Combines the content-addressed `LocalTranslationCache` with viewport batch
 * coalescing: rapid scroll/hover bursts collapse into one local model pass,
 * identical items in the same batch are translated once, and a cloud fallback
 * runs only for items the local engine declined or dropped.
 */
import { LocalTranslationCache, type LocalCacheOptions, type LocalTranslationRequest } from './local-cache.js';
import type { FastPathDomainHint, FastPathItem, LocalTranslationEngine } from './local-engine.js';

export interface FastPathResult {
  readonly id: string;
  readonly translatedText: string;
  readonly source: 'cache' | 'local_model' | 'cloud_fallback';
  readonly latencyMs: number;
  readonly cacheKey: string;
}

export interface FastPathStats {
  readonly cacheHits: number;
  readonly localRuns: number;
  readonly cloudFallbacks: number;
  readonly batchesFlushed: number;
  readonly savedExternalApiCalls: number;
  readonly cacheSize: number;
  /** Cache counters from the underlying content-addressed cache. */
  readonly cacheEvictions: number;
  readonly cacheExpired: number;
}

export interface TranslationPipelineOptions {
  readonly localEngine: LocalTranslationEngine;
  readonly cloudFallback?: LocalTranslationEngine;
  /** Applied to items that omit `sourceLang`; defaults to `'auto'`. */
  readonly defaultSourceLang?: string;
  readonly maxBatchSize?: number;
  readonly flushWindowMs?: number;
  /** Share an existing cache; otherwise one is built from `cacheOptions`. */
  readonly cache?: LocalTranslationCache;
  readonly cacheOptions?: LocalCacheOptions;
  /** Monotonic millisecond clock; injected for deterministic tests. */
  readonly now?: () => number;
}

interface PendingRequest {
  readonly item: FastPathItem;
  readonly request: LocalTranslationRequest;
  readonly cacheKey: string;
  readonly enqueuedAt: number;
  readonly resolve: (result: FastPathResult) => void;
  readonly reject: (err: unknown) => void;
}

const normalizeText = (text: string): string => text.trim().replace(/\s+/g, ' ');

export class LocalTranslationPipeline {
  private readonly cache: LocalTranslationCache;
  private readonly now: () => number;
  private readonly maxBatchSize: number;
  private readonly flushWindowMs: number;
  private readonly defaultSourceLang: string;
  private queue: PendingRequest[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private localRuns = 0;
  private cloudFallbacks = 0;
  private batchesFlushed = 0;
  private cacheHitCount = 0;

  constructor(private readonly options: TranslationPipelineOptions) {
    this.cache = options.cache ?? new LocalTranslationCache(options.cacheOptions);
    this.maxBatchSize = Math.max(1, Math.floor(options.maxBatchSize ?? 32));
    this.flushWindowMs = Math.max(0, Math.floor(options.flushWindowMs ?? 25));
    this.defaultSourceLang = options.defaultSourceLang ?? 'auto';
    this.now = options.now ?? (() => Date.now());
  }

  enqueue(item: FastPathItem): Promise<FastPathResult> {
    const start = this.now();
    const request = this.toRequest(item);
    const cacheKey = this.cache.key(request);

    const hit = this.cache.cache.get(cacheKey);
    if (hit !== undefined) {
      this.cacheHitCount += 1;
      return Promise.resolve({
        id: item.id,
        translatedText: hit,
        source: 'cache',
        latencyMs: this.now() - start,
        cacheKey,
      });
    }

    return new Promise<FastPathResult>((resolve, reject) => {
      this.queue.push({ item, request, cacheKey, enqueuedAt: start, resolve, reject });
      if (this.queue.length >= this.maxBatchSize) {
        void this.flushNow();
      } else if (!this.flushTimer) {
        // Not unref'd: a pending flush must keep the event loop alive until it
        // fires, otherwise an awaited enqueue can be abandoned by Node exiting.
        this.flushTimer = setTimeout(() => {
          this.flushTimer = undefined;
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

    // Deduplicate identical cache keys within the same viewport batch.
    const uniqueItems: FastPathItem[] = [];
    const byKey = new Map<string, PendingRequest[]>();
    for (const req of batch) {
      const group = byKey.get(req.cacheKey);
      if (group) {
        group.push(req);
      } else {
        byKey.set(req.cacheKey, [req]);
        uniqueItems.push({ ...req.item, text: req.request.text, sourceLang: req.request.sourceLanguage });
      }
    }

    try {
      const localMap = await this.options.localEngine.translateBatch(uniqueItems);
      const missingItems: FastPathItem[] = [];

      for (const item of uniqueItems) {
        const req = byKey.get(this.cache.key(this.toRequest(item)))?.[0];
        if (!req) continue;
        const translated = localMap.get(item.id);
        if (translated !== undefined) {
          this.localRuns += 1;
          this.cache.cache.set(req.cacheKey, translated);
          for (const pending of byKey.get(req.cacheKey) ?? []) {
            pending.resolve({
              id: pending.item.id,
              translatedText: translated,
              source: 'local_model',
              latencyMs: this.now() - pending.enqueuedAt,
              cacheKey: pending.cacheKey,
            });
          }
        } else {
          missingItems.push(item);
        }
      }

      if (missingItems.length === 0) return;

      if (!this.options.cloudFallback) {
        for (const item of missingItems) {
          const key = this.cache.key(this.toRequest(item));
          for (const pending of byKey.get(key) ?? []) {
            pending.reject(new Error(`Local engine returned no translation for item ${item.id} and no cloud fallback is configured`));
          }
        }
        return;
      }

      const cloudMap = await this.options.cloudFallback.translateBatch(missingItems);
      for (const item of missingItems) {
        const key = this.cache.key(this.toRequest(item));
        const translated = cloudMap.get(item.id);
        if (translated !== undefined) {
          this.cloudFallbacks += 1;
          this.cache.cache.set(key, translated);
          for (const pending of byKey.get(key) ?? []) {
            pending.resolve({
              id: pending.item.id,
              translatedText: translated,
              source: 'cloud_fallback',
              latencyMs: this.now() - pending.enqueuedAt,
              cacheKey: pending.cacheKey,
            });
          }
        } else {
          for (const pending of byKey.get(key) ?? []) {
            pending.reject(new Error(`Both local and cloud engines returned no translation for item ${item.id}`));
          }
        }
      }
    } catch (err) {
      for (const pending of batch) {
        pending.reject(err);
      }
    }
  }

  getStats(): FastPathStats {
    const cacheStats = this.cache.stats();
    return {
      cacheHits: this.cacheHitCount,
      localRuns: this.localRuns,
      cloudFallbacks: this.cloudFallbacks,
      batchesFlushed: this.batchesFlushed,
      savedExternalApiCalls: this.cacheHitCount + this.localRuns,
      cacheSize: cacheStats.size,
      cacheEvictions: cacheStats.evictions,
      cacheExpired: cacheStats.expired,
    };
  }

  dispose(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    const queued = this.queue.splice(0, this.queue.length);
    for (const pending of queued) {
      pending.reject(new Error('Translation pipeline disposed before the batch was flushed'));
    }
  }

  private toRequest(item: FastPathItem): LocalTranslationRequest {
    const domainHint: FastPathDomainHint | undefined = item.domainHint;
    return {
      engineId: this.options.localEngine.modelId,
      sourceLanguage: item.sourceLang ?? this.defaultSourceLang,
      targetLanguage: item.targetLang,
      text: normalizeText(item.text),
      ...(domainHint === undefined ? {} : { domainHint }),
    };
  }
}
