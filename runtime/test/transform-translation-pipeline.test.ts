import assert from 'node:assert/strict';
import test from 'node:test';
import { NewtypeRuntime } from '../src/bridge.js';
import { TransformCache, createTransformCacheKey } from '../src/transform-cache.js';
import {
  TransformTranslationError,
  TransformTranslationPipeline,
  type TransformTranslationProvider,
  type TransformTranslationProviderRequest,
} from '../src/transform-translation.js';
import type { TransformInterlayerTarget } from '../src/transform-interlayer.js';

const TARGET: TransformInterlayerTarget = {
  elementId: 'text-en-ja-1',
  bounds: { x: 10, y: 20, width: 320, height: 70 },
  sourceHwnd: 77,
};

const TRANSLATIONS: Readonly<Record<string, string>> = {
  'Hello 42%': 'こんにちは 42%',
  'こんにちは 42%': 'Hello 42%',
  'OpenAI builds tools': 'OpenAIがツールを作る',
};

interface RecordingProvider extends TransformTranslationProvider {
  readonly calls: TransformTranslationProviderRequest[];
}

function recordingProvider(): RecordingProvider {
  const calls: TransformTranslationProviderRequest[] = [];
  const provider: RecordingProvider = {
    id: 'fake-nmt-v1',
    calls,
    async translate(request) {
      calls.push(request);
      const translated = TRANSLATIONS[request.text];
      if (translated === undefined) throw new Error('test NMT has no rule for: ' + request.text);
      return { translatedText: translated, model: 'nmt-test-model', depthUsed: 1 };
    },
  };
  return provider;
}

async function expectTranslationError(promise: Promise<unknown>, code: string, pattern?: RegExp): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof TransformTranslationError, 'expected TransformTranslationError, got ' + String(error));
    assert.equal(error.code, code);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

test('transform cache is content-addressed by normalized text, locales, policy and provider', () => {
  const key = createTransformCacheKey({
    text: 'Hello 42%', sourceLocale: 'en-US', targetLocale: 'ja-JP', policyId: 'en-ja', providerId: 'nmt-a',
  });
  assert.equal(key.version, 1);
  assert.equal(key.sourceLocale, 'en');
  assert.equal(key.targetLocale, 'ja');
  assert.equal(key.normalizedText, 'hello 42%');
  assert.equal(key.normalizedTextHash.length, 64);
  assert.match(key.cacheKey, /^transform_cache:v1:/);
  const same = createTransformCacheKey({
    text: '  Hello   42 %  ', sourceLocale: 'en', targetLocale: 'ja', policyId: 'en-ja', providerId: 'nmt-a',
  });
  assert.equal(same.cacheKey, key.cacheKey, 'whitespace and locale aliases fold to one content-addressed key');
  assert.notEqual(createTransformCacheKey({ text: 'Hello 42%', sourceLocale: 'en', targetLocale: 'en' }).cacheKey, key.cacheKey);
  assert.notEqual(createTransformCacheKey({ text: 'Hello 42%', sourceLocale: 'en', targetLocale: 'ja', policyId: 'other', providerId: 'nmt-a' }).cacheKey, key.cacheKey);
  assert.notEqual(createTransformCacheKey({ text: 'Hello 42%', sourceLocale: 'en', targetLocale: 'ja', policyId: 'en-ja', providerId: 'nmt-b' }).cacheKey, key.cacheKey);
  assert.throws(() => createTransformCacheKey({ text: '', sourceLocale: 'en', targetLocale: 'ja' }), TypeError);
  assert.throws(() => createTransformCacheKey({ text: 'x', sourceLocale: 'not a locale', targetLocale: 'ja' }), RangeError);
});

test('transform cache reports real hit/miss/eviction/expiration and latency statistics', () => {
  let tick = 0;
  let now = 1000;
  const cache = new TransformCache({
    maxEntries: 2,
    ttlMs: 100,
    now: () => now,
    monotonicNow: () => { tick += 1; return tick; },
  });
  const input = { text: 'Hello 42%', sourceLocale: 'en', targetLocale: 'ja', policyId: 'p' };
  const miss = cache.lookup(input);
  assert.equal(miss.hit, false);
  assert.equal(miss.entry, null);
  let stats = cache.getStats();
  assert.equal(stats.lookups, 1);
  assert.equal(stats.hits, 0);
  assert.equal(stats.misses, 1);
  assert.equal(stats.stores, 0);
  assert.equal(stats.totalLookupMs, 1);
  assert.equal(stats.averageLookupMs, 1);
  assert.equal(stats.averageMissLookupMs, 1);
  assert.equal(stats.maxLookupMs, 1);
  cache.store(miss.key, 'こんにちは 42%', { providerModel: 'nmt-test-model', depthUsed: 1 });
  const hit = cache.lookup(input);
  assert.equal(hit.hit, true);
  assert.equal(hit.entry?.translatedText, 'こんにちは 42%');
  assert.equal(hit.entry?.hitCount, 1);
  assert.equal(hit.entry?.providerModel, 'nmt-test-model');
  stats = cache.getStats();
  assert.equal(stats.lookups, 2);
  assert.equal(stats.hits, 1);
  assert.equal(stats.misses, 1);
  assert.equal(stats.stores, 1);
  assert.equal(stats.hitRate, 0.5);
  assert.equal(stats.totalLookupMs, 2);
  assert.equal(stats.averageHitLookupMs, 1);
  assert.equal(stats.averageMissLookupMs, 1);
  assert.equal(stats.lastLookupMs, 1);

  now = 1200;
  const expired = cache.lookup(input);
  assert.equal(expired.hit, false, 'TTL expiry must be a miss');
  stats = cache.getStats();
  assert.equal(stats.expirations, 1);
  assert.equal(stats.entries, 0);

  const lru = new TransformCache({ maxEntries: 2, ttlMs: 0 });
  const inputs = [1, 2, 3].map((index) => ({ text: 'Line ' + index, sourceLocale: 'en', targetLocale: 'ja' }));
  const first = lru.lookup(inputs[0]!);
  lru.store(first.key, 'line one');
  const second = lru.lookup(inputs[1]!);
  lru.store(second.key, 'line two');
  assert.equal(lru.lookup(inputs[0]!).hit, true, 'hit promotes the entry to most recent');
  const third = lru.lookup(inputs[2]!);
  lru.store(third.key, 'line three');
  assert.equal(lru.lookup(inputs[1]!).hit, false, 'the least recently used entry was evicted');
  assert.equal(lru.lookup(inputs[0]!).hit, true);
  assert.equal(lru.getStats().evictions, 1);
  assert.equal(lru.size, 2);
});

test('translation pipeline misses once, hits cache on repeat, reports latency stats, and translates both EN->JA and JA->EN', async () => {
  const provider = recordingProvider();
  const cache = new TransformCache();
  const pipeline = new TransformTranslationPipeline({ provider, cache, timeoutMs: 1000 });
  const first = await pipeline.translate({ text: 'Hello 42%', sourceLocale: 'en', targetLocale: 'ja', policyId: 'en-ja' });
  assert.equal(first.translatedText, 'こんにちは 42%');
  assert.equal(first.cacheHit, false);
  assert.equal(first.providerCalled, true);
  assert.equal(first.providerId, 'fake-nmt-v1');
  assert.equal(first.providerModel, 'nmt-test-model');
  assert.equal(first.depthUsed, 1);
  assert.equal(first.consistency.ok, true, JSON.stringify(first.consistency));
  assert.equal(first.providerLatencyMs >= 0, true);
  assert.equal(first.totalLatencyMs >= first.providerLatencyMs, true);
  assert.equal(first.cacheLookupLatencyMs >= 0, true);
  assert.equal(provider.calls.length, 1);
  assert.equal(provider.calls[0]!.sourceLocale, 'en');
  assert.equal(provider.calls[0]!.targetLocale, 'ja');
  assert.equal(provider.calls[0]!.policyId, 'en-ja');

  const second = await pipeline.translate({ text: '  Hello   42 %  ', sourceLocale: 'en-US', targetLocale: 'ja-JP', policyId: 'en-ja' });
  assert.equal(second.translatedText, first.translatedText);
  assert.equal(second.cacheKey, first.cacheKey, 'normalized equivalent text/locale hits the same cache entry');
  assert.equal(second.cacheHit, true);
  assert.equal(second.providerCalled, false);
  assert.equal(second.providerLatencyMs, 0);
  assert.equal(provider.calls.length, 1, 'cache hit must not call the NMT provider');

  const reverse = await pipeline.translate({ text: 'こんにちは 42%', sourceLocale: 'ja', targetLocale: 'en', policyId: 'ja-en' });
  assert.equal(reverse.translatedText, 'Hello 42%');
  assert.equal(reverse.cacheHit, false);
  assert.equal(reverse.providerCalled, true);
  assert.equal(provider.calls.length, 2);

  const stats = pipeline.getStats();
  assert.equal(stats.requests, 3);
  assert.equal(stats.cacheHits, 1);
  assert.equal(stats.cacheMisses, 2);
  assert.equal(stats.providerCalls, 2);
  assert.equal(stats.providerSuccesses, 2);
  assert.equal(stats.providerFailures, 0);
  assert.equal(stats.totalProviderLatencyMs >= 0, true);
  assert.equal(stats.averageProviderLatencyMs >= 0, true);
  assert.equal(stats.lastRequest?.cacheHit, false);
  assert.equal(stats.lastRequest?.providerCalled, true);
  assert.equal(stats.cache.hits, 1);
  assert.equal(stats.cache.misses, 2);
  assert.equal(stats.cache.stores, 2);
  assert.equal(stats.cache.hitRate, 1 / 3);
  assert.equal(stats.cache.averageLookupMs >= 0, true);
  assert.equal(stats.cache.averageHitLookupMs >= 0, true);
  assert.equal(stats.cache.averageMissLookupMs >= 0, true);
  assert.equal(pipeline.stats.cache.lookups, 3);
});

test('translation pipeline fails loudly when the NMT provider is absent and never returns a fallback string', async () => {
  const pipeline = new TransformTranslationPipeline({ cache: new TransformCache() });
  await expectTranslationError(
    pipeline.translate({ text: 'Hello 42%', sourceLocale: 'en', targetLocale: 'ja' }),
    'TRANSFORM_TRANSLATION_PROVIDER_UNCONFIGURED',
    /no NMT\/translation provider|fake fallback/,
  );
  const stats = pipeline.getStats();
  assert.equal(stats.requests, 1);
  assert.equal(stats.cacheMisses, 1);
  assert.equal(stats.providerCalls, 0);
  assert.equal(stats.cache.stores, 0, 'a missing-provider failure must not populate the cache');
  assert.equal(pipeline.cache.size, 0);
});

test('translation pipeline maps provider failures, invalid output, timeout and cancellation to explicit codes', async () => {
  const failing = new TransformTranslationPipeline({
    provider: { id: 'broken-nmt', async translate() { throw new Error('NMT offline'); } },
  });
  await expectTranslationError(
    failing.translate({ text: 'Hello', sourceLocale: 'en', targetLocale: 'ja' }),
    'TRANSFORM_TRANSLATION_PROVIDER_FAILED',
    /NMT offline/,
  );
  assert.equal(failing.getStats().providerFailures, 1);
  assert.equal(failing.cache.size, 0);

  const invalid = new TransformTranslationPipeline({
    provider: { id: 'bad-output', async translate() { return { translatedText: '   ' }; } },
  });
  await expectTranslationError(
    invalid.translate({ text: 'Hello', sourceLocale: 'en', targetLocale: 'ja' }),
    'TRANSFORM_TRANSLATION_INVALID_OUTPUT',
    /empty translatedText/,
  );
  assert.equal(invalid.cache.size, 0);

  let timeoutSignal: AbortSignal | undefined;
  const hanging: TransformTranslationProvider = {
    id: 'slow-nmt',
    async translate(request) {
      timeoutSignal = request.signal;
      return await new Promise<string>(() => {});
    },
  };
  const timed = new TransformTranslationPipeline({ provider: hanging, timeoutMs: 30 });
  await expectTranslationError(
    timed.translate({ text: 'Hello', sourceLocale: 'en', targetLocale: 'ja' }),
    'TRANSFORM_TRANSLATION_PROVIDER_TIMEOUT',
    /timed out after 30ms/,
  );
  assert.equal(timeoutSignal?.aborted, true);
  assert.equal(timed.getStats().providerTimeouts, 1);
  assert.equal(timed.cache.size, 0);

  const controller = new AbortController();
  const cancellable = new TransformTranslationPipeline({ provider: hanging, timeoutMs: 1000 });
  const pending = cancellable.translate({ text: 'Hello', sourceLocale: 'en', targetLocale: 'ja', signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  await expectTranslationError(pending, 'TRANSFORM_TRANSLATION_CANCELLED');
  assert.equal(cancellable.getStats().providerCancelled, 1);
  assert.equal(cancellable.cache.size, 0);
});

test('runtime translateTransformOverlay applies overlay ops end-to-end for EN->JA, reuses transform_cache, and gates policy-excluded surfaces', async () => {
  const provider = recordingProvider();
  const cache = new TransformCache();
  const runtime = new NewtypeRuntime({
    languagePolicy: { id: 'runtime-en-ja', targetLanguage: 'ja', enabled: true },
    transformTranslation: { provider, cache, timeoutMs: 1000 },
  });
  await runtime.start();
  try {
    const first = await runtime.translateTransformOverlay({ target: TARGET, text: 'Hello 42%', sourceLocale: 'en' });
    assert.equal(first.translatedText, 'こんにちは 42%');
    assert.equal(first.sourceLocale, 'en');
    assert.equal(first.targetLocale, 'ja');
    assert.equal(first.cacheHit, false);
    assert.deepEqual(first.ops.map((op) => op.op), ['begin', 'delta', 'ready']);
    assert.equal(first.session.remapLocale, 'ja');
    const active = runtime.overlay.get(first.session.streamId);
    assert.ok(active);
    assert.equal(active.content, 'こんにちは 42%');
    assert.equal(runtime.transformSessions.size, 1);
    assert.equal(provider.calls.length, 1);

    const second = await runtime.translateTransformOverlay({ target: TARGET, text: '  Hello   42 %  ', sourceLocale: 'en-US' });
    assert.equal(second.translatedText, 'こんにちは 42%');
    assert.equal(second.cacheHit, true);
    assert.equal(second.providerCalled, false);
    assert.equal(provider.calls.length, 1, 'runtime cache hit must not call the provider again');
    assert.equal(runtime.overlay.get(second.session.streamId)?.content, 'こんにちは 42%');
    const stats = runtime.transformTranslation.getStats();
    assert.equal(stats.requests, 2);
    assert.equal(stats.cacheHits, 1);
    assert.equal(stats.cacheMisses, 1);
    assert.equal(stats.providerCalls, 1);
    assert.equal(stats.cache.hitRate, 0.5);
    const ledger = runtime.recall({ text: 'transform.translate', limit: 10 });
    assert.equal(ledger.length, 2);
    assert.equal(ledger[0]!.metadata?.cacheHit, true);
    assert.equal(ledger[1]!.metadata?.cacheHit, false);

    const sessionsBeforeExcluded = runtime.transformSessions.size;
    await expectTranslationError(
      runtime.translateTransformOverlay({ target: TARGET, text: 'Hello 42%', sourceLocale: 'en', surfaceKind: 'code_block' }),
      'TRANSFORM_TRANSLATION_SURFACE_EXCLUDED',
      /code_block/,
    );
    assert.equal(runtime.transformSessions.size, sessionsBeforeExcluded, 'excluded surface creates no session');
    await expectTranslationError(
      runtime.translateTransformOverlay({ target: TARGET, text: 'Hello 42%', sourceLocale: 'en', targetLocale: 'en' }),
      'TRANSFORM_TRANSLATION_INVALID_REQUEST',
      /targetLocale/,
    );
  } finally {
    await runtime.stop();
  }
});

test('runtime explicit targetLocale supports JA->EN when language policy is disabled; missing provider rolls back the overlay and fails loudly', async () => {
  const provider = recordingProvider();
  const runtime = new NewtypeRuntime({ transformTranslation: { provider, cache: new TransformCache() } });
  await runtime.start();
  try {
    await expectTranslationError(
      runtime.translateTransformOverlay({ target: TARGET, text: 'Hello 42%', sourceLocale: 'en' }),
      'TRANSFORM_TRANSLATION_INVALID_REQUEST',
      /targetLocale is required/,
    );
    const reverse = await runtime.translateTransformOverlay({
      target: TARGET, text: 'こんにちは 42%', sourceLocale: 'ja', targetLocale: 'en',
    });
    assert.equal(reverse.translatedText, 'Hello 42%');
    assert.equal(reverse.targetLocale, 'en');
    assert.equal(runtime.overlay.get(reverse.session.streamId)?.content, 'Hello 42%');
    assert.equal(reverse.ops.map((op) => op.op).join(','), 'begin,delta,ready');
  } finally {
    await runtime.stop();
  }

  const bare = new NewtypeRuntime({ languagePolicy: { targetLanguage: 'ja', enabled: true } });
  await bare.start();
  try {
    await expectTranslationError(
      bare.translateTransformOverlay({ target: TARGET, text: 'Hello 42%', sourceLocale: 'en' }),
      'TRANSFORM_TRANSLATION_PROVIDER_UNCONFIGURED',
      /no NMT\/translation provider/,
    );
    assert.equal(bare.overlay.get('transform:' + TARGET.elementId), undefined, 'skeleton must roll back when provider is absent');
    assert.equal(bare.transformSessions.size, 0, 'failed translation session is disposed');
    assert.equal(bare.transformTranslation.getStats().cacheMisses, 1);
    assert.equal(bare.transformTranslation.getStats().cache.stores, 0);
  } finally {
    await bare.stop();
  }
});
