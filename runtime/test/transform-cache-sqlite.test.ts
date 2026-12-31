import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  TransformCache,
  TransformTranslationPipeline,
  createTransformCacheKey,
  normalizeTransformCacheInvalidationFilter,
  openSqliteTransformCache,
  type TransformTranslationProvider,
} from '../src/index.js';

function tempDb(prefix = 'newtype-transform-cache-'): { dbPath: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dbPath: join(dir, 'transform-cache.sqlite'),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const INPUT = { text: 'Hello 42%', sourceLocale: 'en', targetLocale: 'ja', policyId: 'en-ja', providerId: 'fake-nmt-v1' };

test('SQLite transform_cache persists hits, hit_count and stats across reopen (Scenario B/C fast path)', async () => {
  const { dbPath, cleanup } = tempDb();
  try {
    const cache = await openSqliteTransformCache(dbPath, { ttlMs: 0, maxEntries: 8 });
    assert.equal(cache.size, 0);
    const miss = cache.lookup(INPUT);
    assert.equal(miss.hit, false);
    assert.equal(miss.entry, null);
    assert.equal(miss.key.normalizedTextHash.length, 64);
    cache.store(miss.key, 'こんにちは 42%', { providerModel: 'nmt-test-model', depthUsed: 1 });
    assert.equal(cache.size, 1);

    const hit = cache.lookup(INPUT);
    assert.equal(hit.hit, true);
    assert.equal(hit.entry?.translatedText, 'こんにちは 42%');
    assert.equal(hit.entry?.hitCount, 1);
    assert.equal(hit.entry?.providerModel, 'nmt-test-model');
    assert.equal(hit.entry?.depthUsed, 1);
    let stats = cache.getStats();
    assert.equal(stats.lookups, 2);
    assert.equal(stats.hits, 1);
    assert.equal(stats.misses, 1);
    assert.equal(stats.stores, 1);
    assert.equal(stats.hitRate, 0.5);
    assert.equal(stats.entries, 1);

    cache.close();
    cache.close(); // idempotent teardown
    assert.throws(() => cache.size, /closed/);
    assert.throws(() => cache.lookup(INPUT), /closed/);

    const reopened = await openSqliteTransformCache(dbPath, { ttlMs: 0 });
    assert.equal(reopened.size, 1, 'a stored translation survives a runtime restart');
    const again = reopened.lookup(INPUT);
    assert.equal(again.hit, true);
    assert.equal(again.entry?.translatedText, 'こんにちは 42%');
    assert.equal(again.entry?.hitCount, 2, 'hit_count persists in SQLite');
    assert.equal(reopened.getStats().hits, 1, 'in-process stats start fresh after reopen');
    reopened.close();
  } finally {
    cleanup();
  }
});

test('SQLite transform_cache enforces LRU eviction and TTL expiry with an injectable clock', async () => {
  const { dbPath, cleanup } = tempDb();
  try {
    let now = 1_000;
    const cache = await openSqliteTransformCache(dbPath, { maxEntries: 2, ttlMs: 0, now: () => now, monotonicNow: () => now });
    const inputs = [1, 2, 3].map((index) => ({ text: 'Line ' + index, sourceLocale: 'en', targetLocale: 'ja' }));
    const first = cache.lookup(inputs[0]!);
    cache.store(first.key, 'line one');
    now = 1_100;
    const second = cache.lookup(inputs[1]!);
    cache.store(second.key, 'line two');
    now = 1_200;
    assert.equal(cache.lookup(inputs[0]!).hit, true, 'hit promotes the entry to most recently used');
    now = 1_300;
    const third = cache.lookup(inputs[2]!);
    cache.store(third.key, 'line three');
    assert.equal(cache.lookup(inputs[1]!).hit, false, 'the least recently used row was evicted');
    assert.equal(cache.lookup(inputs[0]!).hit, true);
    assert.equal(cache.getStats().evictions, 1);
    assert.equal(cache.size, 2);
    cache.close();

    let clock = 5_000;
    const ttlCache = await openSqliteTransformCache(dbPath, { maxEntries: 8, ttlMs: 100, now: () => clock, monotonicNow: () => clock });
    ttlCache.clear();
    const miss = ttlCache.lookup(INPUT);
    ttlCache.store(miss.key, 'こんにちは 42%');
    clock = 5_050;
    assert.equal(ttlCache.lookup(INPUT).hit, true);
    clock = 5_200;
    assert.equal(ttlCache.lookup(INPUT).hit, false, 'TTL expiry must be a miss');
    assert.equal(ttlCache.getStats().expirations, 1);
    assert.equal(ttlCache.size, 0);

    const miss2 = ttlCache.lookup(INPUT);
    ttlCache.store(miss2.key, 'こんにちは 42%');
    clock = 5_400;
    assert.equal(ttlCache.pruneExpired(), 1);
    assert.equal(ttlCache.size, 0);
    ttlCache.close();
  } finally {
    cleanup();
  }
});

test('SQLite transform_cache selective invalidation canonicalises locale aliases and can clear everything', async () => {
  const { dbPath, cleanup } = tempDb();
  try {
    const cache = await openSqliteTransformCache(dbPath, { ttlMs: 0 });
    const seeds = [
      { text: 'Hello one', sourceLocale: 'en', targetLocale: 'ja', policyId: 'p1', providerId: 'a' },
      { text: 'Hello two', sourceLocale: 'en', targetLocale: 'ja', policyId: 'p2', providerId: 'a' },
      { text: 'Hello three', sourceLocale: 'en', targetLocale: 'zh-CN', policyId: 'p1', providerId: 'a' },
      { text: 'Hello four', sourceLocale: 'en', targetLocale: 'ja', policyId: 'p1', providerId: 'b' },
    ];
    for (const seed of seeds) cache.store(cache.lookup(seed).key, 'translated ' + seed.text);
    assert.equal(cache.size, 4);
    assert.equal(cache.invalidate({ targetLocale: 'ja-JP' }), 3);
    assert.equal(cache.size, 1);
    assert.equal(cache.lookup(seeds[2]!).hit, true, 'ZH-CN entry is untouched');
    cache.store(cache.lookup(seeds[0]!).key, 'translated hello one');
    assert.equal(cache.invalidate({ policyId: 'p1', providerId: 'a', textHash: createTransformCacheKey(seeds[0]!).normalizedTextHash }), 1);
    assert.equal(cache.size, 1);
    assert.equal(cache.invalidate(), 1);
    assert.equal(cache.size, 0);
    assert.throws(() => normalizeTransformCacheInvalidationFilter({ targetLocale: 'not a locale' }), RangeError);
    assert.throws(() => normalizeTransformCacheInvalidationFilter(null as never), TypeError);
    cache.close();
  } finally {
    cleanup();
  }
});

test('SQLite transform_cache hit path stays under the 5ms fast-path budget and pipeline reuses it', async () => {
  const { dbPath, cleanup } = tempDb();
  try {
    let providerCalls = 0;
    const provider: TransformTranslationProvider = {
      id: 'fake-nmt-v1',
      async translate(request) {
        providerCalls += 1;
        if (request.text === 'Hello 42%') return { translatedText: 'こんにちは 42%', model: 'nmt-test-model', depthUsed: 1 };
        return 'translated';
      },
    };
    const cache = await openSqliteTransformCache(dbPath, { ttlMs: 0 });
    const pipeline = new TransformTranslationPipeline({ provider, cache, timeoutMs: 1000 });
    const first = await pipeline.translate({ text: 'Hello 42%', sourceLocale: 'en', targetLocale: 'ja', policyId: 'en-ja' });
    assert.equal(first.cacheHit, false);
    assert.equal(first.providerCalled, true);
    assert.equal(providerCalls, 1);

    const second = await pipeline.translate({ text: '  Hello   42 %  ', sourceLocale: 'en-US', targetLocale: 'ja-JP', policyId: 'en-ja' });
    assert.equal(second.cacheHit, true);
    assert.equal(second.providerCalled, false);
    assert.equal(second.translatedText, first.translatedText);
    assert.equal(providerCalls, 1, 'a durable cache hit must not call the provider');
    cache.close();

    let reopenedProviderCalls = 0;
    const reopenedProvider: TransformTranslationProvider = {
      id: 'fake-nmt-v1', // provider/model key is part of the cache key
      async translate() { reopenedProviderCalls += 1; return 'should not be called on a cache hit'; },
    };
    const reopened = await openSqliteTransformCache(dbPath, { ttlMs: 0 });
    const reopenedPipeline = new TransformTranslationPipeline({ provider: reopenedProvider, cache: reopened, timeoutMs: 1000 });
    const fromDisk = await reopenedPipeline.translate({ text: 'Hello 42%', sourceLocale: 'en', targetLocale: 'ja', policyId: 'en-ja' });
    assert.equal(fromDisk.cacheHit, true, 'restart reuses the durable transform_cache');
    assert.equal(fromDisk.providerCalled, false);
    assert.equal(reopenedProviderCalls, 0);

    const budgetCache = await openSqliteTransformCache(dbPath, { ttlMs: 0, maxEntries: 64 });
    for (let index = 0; index < 200; index += 1) {
      const input = { text: 'Block ' + index, sourceLocale: 'en', targetLocale: 'ja', policyId: 'p', providerId: 'a' };
      budgetCache.store(budgetCache.lookup(input).key, 'ブロック ' + index);
    }
    const hitInput = { text: 'Block 137', sourceLocale: 'en', targetLocale: 'ja', policyId: 'p', providerId: 'a' };
    assert.equal(budgetCache.lookup(hitInput).hit, true);
    for (let index = 0; index < 100; index += 1) assert.equal(budgetCache.lookup(hitInput).hit, true);
    const stats = budgetCache.getStats();
    assert.ok(stats.averageHitLookupMs < 5, 'average hit lookup must be < 5ms, got ' + stats.averageHitLookupMs);
    assert.ok(stats.averageHitLookupMs >= 0);
    budgetCache.close();
    reopened.close();
  } finally {
    cleanup();
  }
});

test('in-memory TransformCache also supports selective invalidation and pruneExpired', () => {
  const cache = new TransformCache({ ttlMs: 100, maxEntries: 8, now: () => 10_000 });
  const inputs = [
    { text: 'Hello one', sourceLocale: 'en', targetLocale: 'ja', policyId: 'p1' },
    { text: 'Hello two', sourceLocale: 'en', targetLocale: 'ja', policyId: 'p2' },
    { text: 'Hello three', sourceLocale: 'en', targetLocale: 'zh-CN', policyId: 'p1' },
  ];
  for (const input of inputs) cache.store(cache.lookup(input).key, 't');
  assert.equal(cache.invalidate({ policyId: 'p1', targetLocale: 'ja-JP' }), 1);
  assert.equal(cache.size, 2);
  assert.equal(cache.invalidate({ textHash: createTransformCacheKey(inputs[1]!).normalizedTextHash }), 1);
  assert.equal(cache.invalidate(), 1);
  assert.equal(cache.size, 0);

  let agedNow = 20_000;
  const aged = new TransformCache({ ttlMs: 100, maxEntries: 8, now: () => agedNow });
  aged.store(aged.lookup(inputs[0]!).key, 't');
  agedNow = 20_200;
  assert.equal(aged.pruneExpired(), 1);
  assert.equal(aged.size, 0);
});

test('TransformTranslationPipeline dispose aborts in-flight provider calls and awaits provider teardown', async () => {
  let disposeCalls = 0;
  let aborted = false;
  let release: (() => void) | undefined;
  const provider: TransformTranslationProvider = {
    id: 'byok-slow',
    async translate(request) {
      request.signal.addEventListener('abort', () => { aborted = true; });
      return await new Promise<string>((resolve) => { release = () => resolve('late'); });
    },
    dispose() { disposeCalls += 1; },
  };
  const pipeline = new TransformTranslationPipeline({ provider, timeoutMs: 10_000 });
  const pending = pipeline.translate({ text: 'Hello', sourceLocale: 'en', targetLocale: 'ja' });
  pending.catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(typeof release, 'function', 'provider call is in flight');
  await pipeline.dispose();
  assert.equal(disposeCalls, 1);
  assert.equal(aborted, true, 'dispose aborts the in-flight provider signal');
  await assert.rejects(pending);
  await pipeline.dispose();
  assert.equal(disposeCalls, 2, 'each explicit dispose awaits the provider hook; runtime.stop() gates it');
});
