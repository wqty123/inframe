import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  NewtypeRuntime,
  TransformCache,
  openSqliteTransformCache,
  type TransformInterlayerTarget,
  type TransformTranslationProvider,
  type TransformTranslationProviderRequest,
  type TransformViewportBlockRequest,
} from '../src/index.js';

const TRANSLATIONS: Readonly<Record<string, string>> = {
  Alpha: 'アルファ',
  Beta: 'ベータ',
  Gamma: 'ガンマ',
  Delta: 'デルタ',
  Epsilon: 'イプシロン',
};

interface RecordingProvider extends TransformTranslationProvider {
  readonly calls: TransformTranslationProviderRequest[];
  disposed: number;
}

function recordingProvider(options: { delayMs?: number } = {}): RecordingProvider {
  const calls: TransformTranslationProviderRequest[] = [];
  const provider: RecordingProvider = {
    id: 'fake-nmt-v1',
    calls,
    disposed: 0,
    async translate(request) {
      calls.push(request);
      if (options.delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      const translated = TRANSLATIONS[request.text];
      if (translated === undefined) throw new Error('test NMT has no rule for: ' + request.text);
      return { translatedText: translated, model: 'nmt-test-model', depthUsed: 1 };
    },
    dispose() { provider.disposed += 1; },
  };
  return provider;
}

function target(elementId: string): TransformInterlayerTarget {
  return { elementId, bounds: { x: 10, y: 20, width: 320, height: 70 }, sourceHwnd: 77 };
}

function block(elementId: string, text: string, priority?: TransformViewportBlockRequest['priority']): TransformViewportBlockRequest {
  return { target: target(elementId), text, sourceLocale: 'en', ...(priority !== undefined ? { priority } : {}) };
}

function policy(id = 'runtime-en-ja') {
  return { id, targetLanguage: 'ja' as const, enabled: true };
}

test('#342 viewport-first block transform: viewport -> visible -> offscreen, stable rank, begin skeleton under 300ms', async () => {
  const provider = recordingProvider({ delayMs: 15 });
  const runtime = new NewtypeRuntime({
    languagePolicy: policy(),
    transformTranslation: { provider, timeoutMs: 1000 },
  });
  await runtime.start();
  try {
    const result = await runtime.translateTransformViewport([
      block('off', 'Gamma', 'offscreen'),
      block('vis1', 'Beta', 'visible'),
      block('vp', 'Alpha', 'viewport'),
      block('vis2', 'Delta'), // absent priority ranks as visible, after vis1
    ]);
    assert.deepEqual(result.order, ['vp', 'vis1', 'vis2', 'off']);
    assert.equal(result.results.length, 4);
    assert.ok(result.firstFrameMs < 300, 'first frame must fit the 300ms budget, got ' + result.firstFrameMs);
    assert.deepEqual(
      result.results.map((entry) => entry.session.streamId),
      ['transform:vp', 'transform:vis1', 'transform:vis2', 'transform:off'],
    );
    for (const entry of result.results) {
      assert.deepEqual(entry.ops.map((op) => op.op), ['begin', 'delta', 'ready']);
    }
    assert.equal(runtime.overlay.get('transform:vp')?.content, 'アルファ');
    assert.equal(runtime.overlay.get('transform:off')?.content, 'ガンマ');
    assert.equal(runtime.transformSessions.size, 4);
    assert.equal(provider.calls.length, 4, 'one provider call per uncached viewport block');
  } finally {
    await runtime.stop();
  }
});

test('#342 viewport batch reuses transform_cache hits and does not call the provider again', async () => {
  const provider = recordingProvider();
  const cache = new TransformCache();
  const runtime = new NewtypeRuntime({
    languagePolicy: policy(),
    transformTranslation: { provider, cache, timeoutMs: 1000 },
  });
  await runtime.start();
  try {
    const warm = await runtime.translateTransformOverlay({ target: target('vp'), text: 'Alpha', sourceLocale: 'en' });
    assert.equal(warm.cacheHit, false);
    assert.equal(cache.size, 1);
    const callsBefore = provider.calls.length;

    const result = await runtime.translateTransformViewport([
      block('off', 'Gamma', 'offscreen'),
      block('vp', 'Alpha', 'viewport'),
      block('vis', 'Beta', 'visible'),
    ]);
    assert.equal(result.results[0]!.cacheHit, true, 'viewport block was a transform_cache hit');
    assert.equal(result.results[0]!.providerCalled, false);
    assert.equal(result.results[0]!.translatedText, 'アルファ');
    assert.equal(provider.calls.length, callsBefore + 2, 'only the two uncached blocks reach the provider');
    assert.deepEqual(result.order, ['vp', 'vis', 'off']);
    assert.deepEqual(result.results.map((entry) => entry.cacheHit), [true, false, false]);

    await assert.rejects(
      runtime.translateTransformViewport([{ ...block('bad', 'Alpha'), priority: 'urgent' as never }]),
      (error: unknown) => error instanceof Error && /priority must be viewport/.test(error.message),
    );
  } finally {
    await runtime.stop();
  }
});

test('#342 language policy swap invalidates transform_cache entries for the previous policy', async () => {
  const provider = recordingProvider();
  const cache = new TransformCache();
  const runtime = new NewtypeRuntime({
    languagePolicy: policy('p1'),
    transformTranslation: { provider, cache, timeoutMs: 1000 },
  });
  await runtime.start();
  try {
    await runtime.translateTransformOverlay({ target: target('vp'), text: 'Alpha', sourceLocale: 'en' });
    assert.equal(cache.size, 1);
    runtime.setLanguagePolicy(policy('p1'));
    assert.equal(cache.size, 1, 'an identical policy must not throw away cached translations');
    runtime.setLanguagePolicy(policy('p2'));
    assert.equal(cache.size, 0, 'switching policy invalidates the old policy cache entries');
    runtime.setLanguagePolicy(policy('p2'));
    await runtime.translateTransformOverlay({ target: target('vp'), text: 'Alpha', sourceLocale: 'en' });
    assert.equal(cache.size, 1);
    assert.equal(runtime.invalidateTransformCache({ providerId: 'fake-nmt-v1' }), 1);
    assert.equal(cache.size, 0);
  } finally {
    await runtime.stop();
  }
});

test('#342 Scenario F BYOK teardown: stop() disposes the provider once and aborts in-flight work', async () => {
  const provider = recordingProvider();
  const runtime = new NewtypeRuntime({
    languagePolicy: policy(),
    transformTranslation: { provider, timeoutMs: 1000 },
  });
  await runtime.start();
  await runtime.translateTransformOverlay({ target: target('vp'), text: 'Alpha', sourceLocale: 'en' });
  await runtime.stop();
  assert.equal(provider.disposed, 1, 'stop() awaits the provider dispose hook once');
  await runtime.stop();
  assert.equal(provider.disposed, 1, 'repeated stop() is idempotent for provider teardown');
  await runtime.start();
  await runtime.stop();
  assert.equal(provider.disposed, 2, 'a fresh start() arms one more dispose on the next stop()');

  let aborted = false;
  let disposed = 0;
  const slow: TransformTranslationProvider = {
    id: 'byok-slow',
    async translate(request) {
      request.signal.addEventListener('abort', () => { aborted = true; });
      return await new Promise<string>(() => {});
    },
    dispose() { disposed += 1; },
  };
  const hanging = new NewtypeRuntime({
    languagePolicy: policy(),
    transformTranslation: { provider: slow, timeoutMs: 60_000 },
  });
  await hanging.start();
  const pending = hanging.translateTransformOverlay({ target: target('vp'), text: 'Alpha', sourceLocale: 'en' });
  pending.catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 20));
  await hanging.stop();
  assert.equal(aborted, true, 'in-flight provider signal is aborted by stop()');
  assert.equal(disposed, 1);
  await assert.rejects(pending);
});

test('#342 owned SQLite transform_cache is closed by stop() while its rows persist for the next runtime', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'newtype-transform-cache-owns-'));
  const dbPath = join(dir, 'transform-cache.sqlite');
  try {
    const cache = await openSqliteTransformCache(dbPath, { ttlMs: 0 });
    const runtime = new NewtypeRuntime({
      languagePolicy: policy(),
      transformTranslation: { provider: recordingProvider(), cache, timeoutMs: 1000 },
      ownsTransformCache: true,
    });
    await runtime.start();
    await runtime.translateTransformOverlay({ target: target('vp'), text: 'Alpha', sourceLocale: 'en' });
    assert.equal(cache.size, 1);
    await runtime.stop();
    assert.throws(() => cache.size, /closed/, 'owned SQLite handle is closed by stop()');

    const reopened = await openSqliteTransformCache(dbPath, { ttlMs: 0 });
    assert.equal(reopened.lookup({ text: 'Alpha', sourceLocale: 'en', targetLocale: 'ja', policyId: 'runtime-en-ja', providerId: 'fake-nmt-v1' }).hit, true);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
