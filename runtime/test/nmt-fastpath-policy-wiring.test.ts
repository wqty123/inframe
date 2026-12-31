import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LocalNmtTransformAdapter,
  LocalNmtWorkerClient,
  NmtWorkerError,
  NewtypeRuntime,
  TransformCache,
  TransformTranslationError,
  localNmtWorkerOptionsFromEnv,
  type TransformInterlayerTarget,
  type TransformTranslationProviderRequest,
} from '../src/index.js';

const TARGET: TransformInterlayerTarget = {
  elementId: 'text-en-ja-nmt-wiring',
  bounds: { x: 10, y: 20, width: 320, height: 70 },
  sourceHwnd: 77,
};

interface FakeNmtCounters {
  calls: number;
  disposed: number;
  requests: TransformTranslationProviderRequest[];
}

function fakeNmtClient(
  behavior: (request: TransformTranslationProviderRequest) => unknown,
  counters: FakeNmtCounters,
): LocalNmtWorkerClient {
  const client = {
    id: 'local-ctranslate2:int8:int8:test-model',
    config: {
      modelId: 'test-model',
      quantization: 'int8',
      computeType: 'int8',
      timeoutMs: 1000,
      providerId: 'local-ctranslate2:int8:int8:test-model',
    },
    async translate(request: TransformTranslationProviderRequest) {
      counters.calls += 1;
      counters.requests.push(request);
      const result = behavior(request);
      if (result instanceof Error) throw result;
      return result;
    },
    async dispose() { counters.disposed += 1; },
  };
  return client as unknown as LocalNmtWorkerClient;
}

async function expectTranslationError(promise: Promise<unknown>, code: string, pattern?: RegExp): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof TransformTranslationError, 'expected TransformTranslationError, got ' + String(error));
    assert.equal(error.code, code);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

test('PolicyRouter fast path: local NMT adapter shares transform_cache and cache hits bypass the worker', async () => {
  const counters: FakeNmtCounters = { calls: 0, disposed: 0, requests: [] };
  const client = fakeNmtClient((request) => ({
    translatedText: 'CT2:' + request.targetLocale + ':' + request.text,
    model: 'ctranslate2:int8:int8:test-model',
    depthUsed: 1,
    backend: 'ctranslate2',
    quantization: 'int8',
    modelId: 'test-model',
    device: 'cpu',
  }), counters);
  const cache = new TransformCache();
  const runtime = new NewtypeRuntime({
    languagePolicy: { id: 'policy-nmt-wiring', targetLanguage: 'ja', enabled: true },
    transformTranslation: { cache },
    localNmt: client,
  });
  await runtime.start();
  try {
    assert.ok(runtime.localNmtAdapter instanceof LocalNmtTransformAdapter);
    assert.equal(runtime.localNmtAdapter?.cache, cache, 'adapter must reuse the durable transform_cache port');
    assert.equal(runtime.localNmtAdapter?.client, client);

    const first = await runtime.translateTransformOverlay({ target: TARGET, text: 'Hello cache', sourceLocale: 'en' });
    assert.equal(first.translatedText, 'CT2:ja:Hello cache');
    assert.equal(first.targetLocale, 'ja');
    assert.equal(first.policyId, 'policy-nmt-wiring');
    assert.equal(first.cacheHit, false);
    assert.equal(first.providerCalled, true);
    assert.equal(first.backend, 'ctranslate2');
    assert.equal(first.quantization, 'int8');
    assert.equal(counters.calls, 1);
    assert.equal(counters.requests[0]?.targetLocale, 'ja');
    assert.equal(counters.requests[0]?.text, 'Hello cache');
    assert.equal(runtime.transformTranslation.getStats().cacheMisses, 1);

    const second = await runtime.translateTransformOverlay({ target: TARGET, text: '  Hello   cache ', sourceLocale: 'en-US' });
    assert.equal(second.translatedText, 'CT2:ja:Hello cache');
    assert.equal(second.cacheHit, true, 'normalized content-addressed cache hit must skip provider');
    assert.equal(second.providerCalled, false);
    assert.equal(second.backend, 'ctranslate2');
    assert.equal(counters.calls, 1, 'cache hit must not call local NMT worker');
    const stats = runtime.transformTranslation.getStats();
    assert.equal(stats.cacheHits, 1);
    assert.equal(stats.cacheMisses, 1);
    assert.equal(stats.providerCalls, 1);

    const otherPolicy = await runtime.translateTransformOverlay({
      target: TARGET, text: 'Hello cache', sourceLocale: 'en', policyId: 'other-policy',
    });
    assert.equal(otherPolicy.policyId, 'other-policy');
    assert.equal(otherPolicy.cacheHit, false, 'policy id is part of the transform_cache key');
    assert.equal(counters.calls, 2);

    const before = runtime.transformTranslation.getStats();
    const sessionCount = runtime.transformSessions.size;
    await expectTranslationError(
      runtime.translateTransformOverlay({ target: TARGET, text: 'Hero', sourceLocale: 'en', surfaceKind: 'code_block' }),
      'TRANSFORM_TRANSLATION_SURFACE_EXCLUDED',
      /code_block/,
    );
    const after = runtime.transformTranslation.getStats();
    assert.equal(runtime.transformSessions.size, sessionCount, 'excluded surface creates no session');
    assert.equal(after.requests, before.requests, 'policy excluded surface never reaches cache/provider routing');
    assert.equal(counters.calls, 2);
    assert.equal(runtime.overlay.get('transform:' + TARGET.elementId)?.content, 'CT2:ja:Hello cache');
  } finally {
    await runtime.stop();
  }
  assert.equal(counters.disposed, 1, 'runtime dispose reaches the local NMT worker client');
});

test('deterministic offline fallback: missing local model yields labelled mock text, never a cached/poisoned hit', async () => {
  const runtime = new NewtypeRuntime({
    languagePolicy: { id: 'offline-policy', targetLanguage: 'ja', enabled: true },
    localNmt: {},
  });
  await runtime.start();
  try {
    assert.ok(runtime.localNmtAdapter instanceof LocalNmtTransformAdapter);
    const client = runtime.localNmtAdapter?.client as LocalNmtWorkerClient;
    assert.ok(client instanceof LocalNmtWorkerClient);

    const first = await runtime.translateTransformOverlay({ target: TARGET, text: 'Hello offline', sourceLocale: 'en' });
    assert.equal(first.translatedText, '[mock-fallback:model-path-missing] Hello offline');
    assert.equal(first.backend, 'mock-fallback');
    assert.equal(first.fallbackReason, 'model-path-missing');
    assert.equal(first.providerModel, 'mock-fallback:model-path-missing');
    assert.equal(first.cacheHit, false);
    assert.equal(first.providerCalled, true);
    assert.equal(client.getStats().spawns, 0, 'missing preflight artifacts must never spawn a worker');

    const second = await runtime.translateTransformOverlay({ target: TARGET, text: 'Hello offline', sourceLocale: 'en-US' });
    assert.equal(second.cacheKey, first.cacheKey);
    assert.equal(second.translatedText, first.translatedText, 'fallback text is deterministic');
    assert.equal(second.cacheHit, false, 'mock fallback must not satisfy a transform_cache hit');
    assert.equal(second.providerCalled, true);
    assert.equal(second.backend, 'mock-fallback');
    assert.equal(second.fallbackReason, 'model-path-missing');
    assert.equal(runtime.transformTranslation.getStats().cache.stores, 0);
    assert.equal((runtime.localNmtAdapter?.cache as TransformCache).size, 0);

    const ledger = runtime.recall({ text: 'transform.translate', limit: 10 });
    assert.equal(ledger.length, 2);
    const metadata = ledger[0]!.metadata as Record<string, unknown>;
    assert.equal(metadata.backend, 'mock-fallback');
    assert.equal(metadata.fallbackReason, 'model-path-missing');
    assert.equal(metadata.providerModel, 'mock-fallback:model-path-missing');
  } finally {
    await runtime.stop();
  }
});

test('error isolation: worker error rejects the translation, rolls back its overlay session, and later calls recover', async () => {
  const counters: FakeNmtCounters = { calls: 0, disposed: 0, requests: [] };
  const client = fakeNmtClient((request) => {
    if (request.text.includes('FAIL')) {
      throw new NmtWorkerError('NMT_WORKER_FAILED', 'simulated worker crash');
    }
    return {
      translatedText: 'CT2:' + request.targetLocale + ':' + request.text,
      model: 'ctranslate2:int8:int8:test-model',
      backend: 'ctranslate2',
      quantization: 'int8',
      modelId: 'test-model',
      device: 'cpu',
    };
  }, counters);
  const runtime = new NewtypeRuntime({
    languagePolicy: { id: 'error-isolation', targetLanguage: 'ja', enabled: true },
    localNmt: client,
  });
  await runtime.start();
  try {
    await expectTranslationError(
      runtime.translateTransformOverlay({ target: TARGET, text: 'FAIL this request', sourceLocale: 'en' }),
      'TRANSFORM_TRANSLATION_PROVIDER_FAILED',
      /simulated worker crash/,
    );
    assert.equal(runtime.overlay.get('transform:' + TARGET.elementId), undefined, 'failed overlay skeleton is rolled back');
    assert.equal(runtime.transformSessions.size, 0, 'failed session is disposed');
    assert.equal(runtime.transformTranslation.getStats().providerFailures, 1);

    const recovered = await runtime.translateTransformOverlay({ target: TARGET, text: 'Recovered text', sourceLocale: 'en' });
    assert.equal(recovered.translatedText, 'CT2:ja:Recovered text');
    assert.equal(recovered.backend, 'ctranslate2');
    assert.equal(runtime.overlay.get('transform:' + TARGET.elementId)?.content, 'CT2:ja:Recovered text');
    assert.equal(counters.calls, 2);
  } finally {
    await runtime.stop();
  }
});

test('explicit transformTranslation provider keeps precedence and localNmt stays inert', async () => {
  const counters: FakeNmtCounters = { calls: 0, disposed: 0, requests: [] };
  const localClient = fakeNmtClient(() => {
    throw new Error('local client must not be called');
  }, counters);
  const providerCalls: string[] = [];
  const explicitProvider = {
    id: 'explicit-byok-provider',
    async translate(request: TransformTranslationProviderRequest) {
      providerCalls.push(request.text);
      return { translatedText: 'explicit:' + request.text, model: 'explicit-model' };
    },
  };
  const runtime = new NewtypeRuntime({
    languagePolicy: { id: 'explicit-provider', targetLanguage: 'ja', enabled: true },
    transformTranslation: { provider: explicitProvider, cache: new TransformCache() },
    localNmt: localClient,
  });
  await runtime.start();
  try {
    assert.equal(runtime.localNmtAdapter, null);
    const result = await runtime.translateTransformOverlay({ target: TARGET, text: 'Provider wins', sourceLocale: 'en' });
    assert.equal(result.translatedText, 'explicit:Provider wins');
    assert.deepEqual(providerCalls, ['Provider wins']);
    assert.equal(counters.calls, 0);
  } finally {
    await runtime.stop();
  }
});


test('localNmt:true resolves production NEWTYPE_NMT_* options and honors the disable switch', async () => {
  const previous = {
    enabled: process.env.NEWTYPE_NMT_ENABLED,
    model: process.env.NEWTYPE_NMT_MODEL_PATH,
    tokenizer: process.env.NEWTYPE_NMT_TOKENIZER_PATH,
    modelId: process.env.NEWTYPE_NMT_MODEL_ID,
  };
  try {
    process.env.NEWTYPE_NMT_ENABLED = '0';
    const disabled = new NewtypeRuntime({ localNmt: true });
    assert.equal(disabled.localNmtAdapter, null);

    delete process.env.NEWTYPE_NMT_ENABLED;
    delete process.env.NEWTYPE_NMT_MODEL_PATH;
    delete process.env.NEWTYPE_NMT_TOKENIZER_PATH;
    delete process.env.NEWTYPE_NMT_MODEL_ID;
    const enabled = new NewtypeRuntime({
      languagePolicy: { id: 'env-nmt-wiring', targetLanguage: 'ja', enabled: true },
      localNmt: true,
    });
    assert.ok(enabled.localNmtAdapter instanceof LocalNmtTransformAdapter);
    await enabled.start();
    try {
      const result = await enabled.translateTransformOverlay({ target: TARGET, text: 'Env fallback', sourceLocale: 'en' });
      assert.equal(result.translatedText, '[mock-fallback:model-path-missing] Env fallback');
      assert.equal(result.backend, 'mock-fallback');
      assert.equal(result.fallbackReason, 'model-path-missing');
    } finally {
      await enabled.stop();
    }
  } finally {
    if (previous.enabled === undefined) delete process.env.NEWTYPE_NMT_ENABLED;
    else process.env.NEWTYPE_NMT_ENABLED = previous.enabled;
    if (previous.model === undefined) delete process.env.NEWTYPE_NMT_MODEL_PATH;
    else process.env.NEWTYPE_NMT_MODEL_PATH = previous.model;
    if (previous.tokenizer === undefined) delete process.env.NEWTYPE_NMT_TOKENIZER_PATH;
    else process.env.NEWTYPE_NMT_TOKENIZER_PATH = previous.tokenizer;
    if (previous.modelId === undefined) delete process.env.NEWTYPE_NMT_MODEL_ID;
    else process.env.NEWTYPE_NMT_MODEL_ID = previous.modelId;
  }
});

test('local NMT env resolver enables production fast path by default, parses bounds, and supports explicit disable', () => {
  assert.deepEqual(localNmtWorkerOptionsFromEnv({}), {});
  assert.equal(localNmtWorkerOptionsFromEnv({ NEWTYPE_NMT_ENABLED: '0' }), null);
  assert.equal(localNmtWorkerOptionsFromEnv({ NEWTYPE_NMT_ENABLED: 'false', NEWTYPE_NMT_MODEL_PATH: 'C:/ignored' }), null);
  const resolved = localNmtWorkerOptionsFromEnv({
    NEWTYPE_NMT_MODEL_PATH: 'C:/models/jp-int8',
    NEWTYPE_NMT_TOKENIZER_PATH: 'C:/models/tokenizer.model',
    NEWTYPE_NMT_MODEL_ID: 'jp-int8-v1',
    NEWTYPE_NMT_QUANTIZATION: 'int8',
    NEWTYPE_NMT_COMPUTE_TYPE: 'int8',
    NEWTYPE_NMT_DEVICE: 'cpu',
    NEWTYPE_NMT_INTRA_THREADS: '2',
    NEWTYPE_NMT_INTER_THREADS: '1',
    NEWTYPE_NMT_TIMEOUT_MS: '4000',
    NEWTYPE_NMT_STOP_GRACE_MS: '250',
    NEWTYPE_NMT_PYTHON: 'python.exe',
    NEWTYPE_NMT_WORKER_SCRIPT: 'C:/workers/nmt/ctranslate2_worker.py',
  });
  assert.deepEqual(resolved, {
    modelPath: 'C:/models/jp-int8',
    tokenizerPath: 'C:/models/tokenizer.model',
    modelId: 'jp-int8-v1',
    quantization: 'int8',
    computeType: 'int8',
    device: 'cpu',
    intraThreads: 2,
    interThreads: 1,
    timeoutMs: 4000,
    pythonExe: 'python.exe',
    workerScriptPath: 'C:/workers/nmt/ctranslate2_worker.py',
    stopGraceMs: 250,
  });
  assert.throws(
    () => localNmtWorkerOptionsFromEnv({ NEWTYPE_NMT_INTRA_THREADS: 'not-a-number' }),
    (error: unknown) => error instanceof NmtWorkerError && error.code === 'NMT_WORKER_INVALID_CONFIG',
  );
});
