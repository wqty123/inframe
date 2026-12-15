import type { FastPathItem, LocalTranslationEngine } from './index.js';
import { languagePairKey } from './engine.js';

export interface LocalTranslationBenchmarkOptions {
  readonly engine: LocalTranslationEngine;
  readonly corpus: readonly FastPathItem[];
  /** Items per `translateBatch()` call; mirrors `FastPathPipelineOptions.maxBatchSize`. */
  readonly batchSize?: number;
  /** Monotonic millisecond clock; injected for deterministic benchmark tests. */
  readonly now?: () => number;
  /** Budget per batch (default 40ms, M1-3 acceptance target). */
  readonly targetMsPerBatch?: number;
  /** Applied to corpus items that omit `sourceLang` when grouping by pair. */
  readonly defaultSourceLang?: string;
}

export interface PairBenchmarkStats {
  readonly items: number;
  readonly batches: number;
  readonly meanBatchMs: number;
  readonly maxBatchMs: number;
}

export interface LocalTranslationBenchmarkReport {
  readonly engineModelId: string;
  readonly totalItems: number;
  readonly batchCount: number;
  readonly perBatchMs: readonly number[];
  readonly meanBatchMs: number;
  readonly p95BatchMs: number;
  readonly maxBatchMs: number;
  readonly targetMsPerBatch: number;
  readonly withinTarget: boolean;
  readonly missingTranslations: number;
  readonly byPair: Readonly<Record<string, PairBenchmarkStats>>;
}

function percentile(sortedAsc: readonly number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil(p * sortedAsc.length) - 1));
  return sortedAsc[idx] ?? 0;
}

/**
 * Deterministic batch-latency benchmark for a `LocalTranslationEngine`.
 * Sends the corpus through `translateBatch()` in fixed-size chunks and records
 * wall-clock (or injected-clock) time per batch; `withinTarget` tells whether
 * every batch stayed within the M1-3 `< 40ms/batch` budget.
 */
export async function runLocalTranslationBenchmark(
  options: LocalTranslationBenchmarkOptions,
): Promise<LocalTranslationBenchmarkReport> {
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? 32));
  const now = options.now ?? (() => performance.now());
  const targetMsPerBatch = options.targetMsPerBatch ?? 40;
  const defaultSourceLang = options.defaultSourceLang;

  const perBatchMs: number[] = [];
  const pairTotals = new Map<string, { items: number; batches: number; totalMs: number; maxMs: number }>();
  let missingTranslations = 0;
  let batchCount = 0;

  for (let start = 0; start < options.corpus.length; start += batchSize) {
    const chunk = options.corpus.slice(start, start + batchSize);
    const t0 = now();
    const translations = await options.engine.translateBatch(chunk);
    const elapsed = now() - t0;
    perBatchMs.push(elapsed);
    batchCount += 1;

    for (const item of chunk) {
      if (typeof translations.get(item.id) !== 'string') missingTranslations += 1;
    }

    const pairsInChunk = new Set(chunk.map((item) => languagePairKey(item.sourceLang ?? defaultSourceLang, item.targetLang)));
    for (const pair of pairsInChunk) {
      const existing = pairTotals.get(pair) ?? { items: 0, batches: 0, totalMs: 0, maxMs: 0 };
      const itemsInPair = chunk.filter((item) => languagePairKey(item.sourceLang ?? defaultSourceLang, item.targetLang) === pair).length;
      existing.items += itemsInPair;
      existing.batches += 1;
      existing.totalMs += elapsed;
      existing.maxMs = Math.max(existing.maxMs, elapsed);
      pairTotals.set(pair, existing);
    }
  }

  const totalMs = perBatchMs.reduce((sum, ms) => sum + ms, 0);
  const sorted = [...perBatchMs].sort((a, b) => a - b);
  const byPair: Record<string, PairBenchmarkStats> = {};
  for (const [pair, totals] of pairTotals) {
    byPair[pair] = {
      items: totals.items,
      batches: totals.batches,
      meanBatchMs: totals.batches === 0 ? 0 : totals.totalMs / totals.batches,
      maxBatchMs: totals.maxMs,
    };
  }

  return {
    engineModelId: options.engine.modelId,
    totalItems: options.corpus.length,
    batchCount,
    perBatchMs,
    meanBatchMs: batchCount === 0 ? 0 : totalMs / batchCount,
    p95BatchMs: percentile(sorted, 0.95),
    maxBatchMs: sorted.length === 0 ? 0 : (sorted[sorted.length - 1] as number),
    targetMsPerBatch,
    withinTarget: perBatchMs.every((ms) => ms <= targetMsPerBatch),
    missingTranslations,
    byPair,
  };
}
