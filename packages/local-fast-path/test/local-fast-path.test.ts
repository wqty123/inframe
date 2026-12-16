import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ContentAddressedCache,
  FastPathPipeline,
  type FastPathItem,
  type LocalTranslationEngine
} from '../src/index.js';

describe('@inframe/local-fast-path', () => {
  it('evicts least-recently-used entries in ContentAddressedCache', () => {
    const cache = new ContentAddressedCache(2, 60_000);
    cache.set('k1', 'v1', 1000);
    cache.set('k2', 'v2', 1000);
    assert.equal(cache.get('k1', 1001), 'v1'); // touch k1 so k2 is oldest
    cache.set('k3', 'v3', 1002);
    assert.equal(cache.get('k2', 1003), undefined);
    assert.equal(cache.get('k1', 1003), 'v1');
    assert.equal(cache.get('k3', 1003), 'v3');
  });

  it('coalesces viewport batches and deduplicates identical strings with zero external API calls', async () => {
    let engineCalls = 0;
    let totalTranslated = 0;
    const mockLocal: LocalTranslationEngine = {
      modelId: 'local-nmt-ja-zh-q4',
      async translateBatch(items: readonly FastPathItem[]) {
        engineCalls += 1;
        totalTranslated += items.length;
        const out = new Map<string, string>();
        for (const item of items) {
          out.set(item.id, `[ZH] ${item.text}`);
        }
        return out;
      }
    };

    const pipeline = new FastPathPipeline({
      localEngine: mockLocal,
      maxBatchSize: 8,
      flushWindowMs: 10
    });

    const [r1, r2, r3] = await Promise.all([
      pipeline.enqueue({ id: '1', text: 'おはようございます', targetLang: 'zh-CN', domainHint: 'game_dialogue' }),
      pipeline.enqueue({ id: '2', text: '  おはようございます  ', targetLang: 'zh-CN', domainHint: 'game_dialogue' }),
      pipeline.enqueue({ id: '3', text: '次へ進む', targetLang: 'zh-CN', domainHint: 'ui' })
    ]);

    assert.equal(engineCalls, 1);
    assert.equal(totalTranslated, 2); // '1' and '2' deduplicated into 1 model inference
    assert.equal(r1.translatedText, '[ZH] おはようございます');
    assert.equal(r2.translatedText, '[ZH] おはようございます');
    assert.equal(r3.source, 'local_model');

    // Second lookup hits cache directly
    const r4 = await pipeline.enqueue({ id: '4', text: '次へ進む', targetLang: 'zh-CN', domainHint: 'ui' });
    assert.equal(r4.source, 'cache');
    assert.equal(engineCalls, 1);

    const stats = pipeline.getStats();
    assert.equal(stats.cacheHits, 1);
    assert.equal(stats.cloudFallbacks, 0);
    assert.equal(stats.savedExternalApiCalls, 3);
    pipeline.dispose();
  });
});
