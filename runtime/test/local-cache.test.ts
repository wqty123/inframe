import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ContentAddressedCache,
  LocalTranslationCache,
  canonicalCacheJson,
  contentKey,
  type LocalTranslationRequest,
} from '../src/local-cache.js';

test('content keys are canonical, order-sensitive and type-sensitive', () => {
  assert.equal(
    canonicalCacheJson({ b: 2, a: [1, { d: 4, c: 3 }] }),
    '{"a":[1,{"c":3,"d":4}],"b":2}',
  );
  const request = ['bergamot/en-zh', 'en', 'zh-CN', '打开设置'];
  assert.equal(contentKey(request), contentKey([...request]));
  assert.notEqual(contentKey(request), contentKey([...request].reverse()));
  assert.notEqual(contentKey(['x', 1]), contentKey(['x', '1']));
});

test('cache applies TTL and LRU bounds with explicit counters', () => {
  let clock = 0;
  const cache = new ContentAddressedCache<string>({ maxEntries: 2, ttlMs: 100, now: () => clock });
  cache.set('a', 'A');
  clock = 10;
  cache.set('b', 'B');
  assert.equal(cache.get('a'), 'A'); // touch: b becomes least-recently-used
  clock = 20;
  cache.set('c', 'C');
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('c'), 'C');

  clock = 130;
  assert.equal(cache.get('a'), undefined);
  assert.equal(cache.has('c'), false);
  const stats = cache.stats();
  assert.equal(stats.evictions, 1);
  assert.equal(stats.expired, 2);
  assert.equal(stats.size, 0);
  assert.equal(stats.bytes, 0);
});

test('translation cache coalesces concurrent local work and reuses content keys', async () => {
  let clock = 1000;
  const cache = new LocalTranslationCache({ ttlMs: 1000, now: () => clock });
  const request: LocalTranslationRequest = {
    engineId: 'bergamot/en-zh',
    sourceLanguage: 'en',
    targetLanguage: 'zh-CN',
    text: 'Open settings',
  };

  let calls = 0;
  const engine = async (req: LocalTranslationRequest) => {
    calls += 1;
    await Promise.resolve();
    return `译:${req.text}`;
  };
  const [first, second] = await Promise.all([cache.translate(request, engine), cache.translate(request, engine)]);
  assert.equal(calls, 1, 'duplicate in-flight local inference must be coalesced');
  assert.equal(first?.text, '译:Open settings');
  assert.equal(first?.cached, false);
  assert.equal(second?.cached, true);
  assert.equal(first?.key, cache.key(request));

  clock += 10;
  const third = await cache.translate(request, engine);
  assert.equal(calls, 1);
  assert.equal(third.cached, true);
  assert.equal(cache.stats().hits >= 1, true);
  assert.equal(cache.stats().inflight, 0);
});

test('getOrPut handles undefined values without duplicate producers', async () => {
  const cache = new ContentAddressedCache<undefined>();
  let calls = 0;
  const producer = async () => {
    calls += 1;
    return undefined;
  };
  const a = await cache.getOrPut('k', producer);
  const b = await cache.getOrPut('k', producer);
  assert.equal(calls, 1);
  assert.equal(a.cached, false);
  assert.equal(b.cached, true);
});
