import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  LocalNmtTransformAdapter,
  LocalNmtWorkerClient,
  NmtWorkerError,
  TransformCache,
  classifyNmtProviderModel,
  createLocalNmtTransformAdapter,
  createTransformCacheKey,
  normalizeNmtWorkerConfig,
  type NmtFallbackReason,
  type NmtWorkerOptions,
  type TransformTranslationProviderRequest,
  type TransformTranslationRequest,
} from '../src/index.js';

const FAKE_WORKER_SOURCE = [
  "import { createInterface } from 'node:readline';",
  "const input = createInterface({ input: process.stdin });",
  "const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');",
  "input.on('line', (line) => {",
  "  let request;",
  "  try { request = JSON.parse(line); } catch { return; }",
  "  if (!request || request.type !== 'translate' || typeof request.id !== 'string') return;",
  "  const text = String(request.text ?? '');",
  "  if (text.includes('UNAVAILABLE')) {",
  "    send({ id: request.id, type: 'error', protocolVersion: 1, code: 'runtime-unavailable', message: 'ctranslate2 missing' });",
  "    return;",
  "  }",
  "  if (text.includes('FAIL')) {",
  "    send({ id: request.id, type: 'error', protocolVersion: 1, code: 'translation-failed', message: 'simulated failure' });",
  "    return;",
  "  }",
  "  const respond = () => send({",
  "    id: request.id, type: 'result', protocolVersion: 1,",
  "    translatedText: 'CT2[' + request.targetLocale + ']:' + text,",
  "    backend: 'ctranslate2', backendVersion: 'fake-4.9.4', depthUsed: 1,",
  "  });",
  "  if (text.includes('SLOW')) setTimeout(respond, 5000); else respond();",
  "});",
  "input.on('close', () => process.exit(0));",
].join('\n');

interface Fixture {
  readonly dir: string;
  readonly modelPath: string;
  readonly tokenizerPath: string;
  readonly workerPath: string;
  readonly cleanup: () => void;
}

function createFixture(options: { model?: boolean; tokenizer?: boolean; workerSource?: string } = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'newtype-nmt-client-'));
  const modelPath = join(dir, 'ct2-model');
  const tokenizerPath = join(dir, 'sentencepiece.model');
  const workerPath = join(dir, 'fake-worker.mjs');
  if (options.model !== false) {
    mkdirSync(modelPath, { recursive: true });
    writeFileSync(join(modelPath, 'model.bin'), 'fake-model');
    writeFileSync(join(modelPath, 'config.json'), '{}');
  }
  if (options.tokenizer !== false) writeFileSync(tokenizerPath, 'fake-sentencepiece');
  writeFileSync(workerPath, options.workerSource ?? FAKE_WORKER_SOURCE);
  return {
    dir, modelPath, tokenizerPath, workerPath,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function request(text: string, overrides: Partial<TransformTranslationProviderRequest> = {}): TransformTranslationProviderRequest {
  return {
    text,
    sourceLocale: 'en',
    targetLocale: 'ja',
    policyId: 'nmt-test-policy',
    signal: new AbortController().signal,
    ...overrides,
  };
}

function makeClient(fx: Fixture, extra: Partial<NmtWorkerOptions> = {}): LocalNmtWorkerClient {
  return new LocalNmtWorkerClient({
    modelPath: fx.modelPath,
    tokenizerPath: fx.tokenizerPath,
    workerScriptPath: fx.workerPath,
    pythonExe: process.execPath,
    modelId: 'tiny-test',
    timeoutMs: 4000,
    ...extra,
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function isNmtError(code: string): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof NmtWorkerError && error.code === code;
}

function assertConfigError(fn: () => unknown, pattern: RegExp): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof NmtWorkerError, 'expected NmtWorkerError');
    assert.equal(error.code, 'NMT_WORKER_INVALID_CONFIG');
    assert.match(error.message, pattern);
    return true;
  });
}

test('lazy init: construct performs zero spawn/model load; first translate spawns once and reuses the child', async () => {
  const fx = createFixture();
  const client = makeClient(fx, { modelId: 'lazy-model' });
  try {
    assert.equal(client.running, false);
    assert.equal(client.getStats().spawns, 0, 'constructor must not spawn a worker');
    assert.equal(client.getStats().translations, 0);

    const first = await client.translate(request('Hello'));
    assert.equal(first.backend, 'ctranslate2');
    assert.equal(first.translatedText, 'CT2[ja]:Hello');
    assert.equal(first.modelId, 'lazy-model');
    assert.equal(first.quantization, 'int8');
    assert.equal(first.computeType, 'int8');
    assert.equal(first.backendVersion, 'fake-4.9.4');
    assert.equal(client.getStats().spawns, 1);
    assert.equal(client.running, true);

    const second = await client.translate(request('Hello again'));
    assert.equal(second.translatedText, 'CT2[ja]:Hello again');
    assert.equal(client.getStats().spawns, 1, 'the same persistent worker is reused');
    assert.equal(client.getStats().translations, 2);
  } finally {
    await client.stop();
    assert.equal(client.running, false);
    fx.cleanup();
  }
});

test('missing local artifacts map to deterministic flagged mock fallbacks with zero spawn', async () => {
  const missingFx = createFixture({ model: false });
  const validFx = createFixture();
  const emptyModel = join(missingFx.dir, 'empty-model');
  mkdirSync(emptyModel, { recursive: true });
  const cases: Array<{ fx: Fixture; opts: Partial<NmtWorkerOptions>; reason: NmtFallbackReason }> = [
    { fx: missingFx, opts: { modelPath: undefined }, reason: 'model-path-missing' },
    { fx: missingFx, opts: { modelPath: join(missingFx.dir, 'does-not-exist') }, reason: 'model-not-found' },
    { fx: missingFx, opts: { modelPath: emptyModel }, reason: 'model-incomplete' },
    { fx: validFx, opts: { tokenizerPath: undefined }, reason: 'tokenizer-missing' },
    { fx: validFx, opts: { workerScriptPath: join(validFx.dir, 'missing-worker.py') }, reason: 'worker-script-missing' },
  ];
  try {
    for (const entry of cases) {
      const client = new LocalNmtWorkerClient({
        modelPath: entry.fx.modelPath,
        tokenizerPath: entry.fx.tokenizerPath,
        workerScriptPath: entry.fx.workerPath,
        pythonExe: process.execPath,
        modelId: 'fallback-model',
        ...entry.opts,
      });
      try {
        const first = await client.translate(request('Hello world'));
        const second = await client.translate(request('Hello world'));
        assert.equal(first.backend, 'mock-fallback', String(entry.reason));
        assert.equal(first.fallbackReason, entry.reason);
        assert.equal(first.translatedText, '[mock-fallback:' + entry.reason + '] Hello world');
        assert.equal(first.model, 'mock-fallback:' + entry.reason);
        assert.equal(second.translatedText, first.translatedText, 'mock fallback is deterministic');
        assert.equal(first.depthUsed, 0);
        assert.equal(client.getStats().spawns, 0, 'preflight absence must not spawn: ' + entry.reason);
        assert.equal(client.getStats().fallbacks, 2);
      } finally {
        await client.stop();
      }
    }
  } finally {
    missingFx.cleanup();
    validFx.cleanup();
  }
});

test('worker runtime-unavailable error maps to a labelled mock fallback instead of throwing', async () => {
  const fx = createFixture();
  const client = makeClient(fx);
  try {
    const result = await client.translate(request('UNAVAILABLE now'));
    assert.equal(result.backend, 'mock-fallback');
    assert.equal(result.fallbackReason, 'runtime-unavailable');
    assert.equal(result.translatedText, '[mock-fallback:runtime-unavailable] UNAVAILABLE now');
    assert.equal(client.getStats().spawns, 1);
    assert.equal(client.getStats().fallbacks, 1);
  } finally {
    await client.stop();
    fx.cleanup();
  }
});

test('spawn failure is a labelled mock fallback (missing python executable)', async () => {
  const fx = createFixture();
  const client = new LocalNmtWorkerClient({
    modelPath: fx.modelPath,
    tokenizerPath: fx.tokenizerPath,
    workerScriptPath: fx.workerPath,
    pythonExe: join(fx.dir, 'no-such-python.exe'),
    modelId: 'spawn-fail',
    timeoutMs: 1000,
    stopGraceMs: 100,
  });
  try {
    const result = await client.translate(request('Hello'));
    assert.equal(result.backend, 'mock-fallback');
    assert.equal(result.fallbackReason, 'worker-spawn-failed');
    assert.equal(client.getStats().spawnFailures, 1);
    assert.equal(client.getStats().fallbacks, 1);
    assert.equal(client.getStats().spawns, 1);
  } finally {
    await client.stop();
    fx.cleanup();
  }
});

test('non-availability worker errors reject structurally (never echo) and do not poison the worker', async () => {
  const fx = createFixture();
  const client = makeClient(fx);
  try {
    await assert.rejects(client.translate(request('FAIL now')), isNmtError('NMT_WORKER_FAILED'));
    const after = await client.translate(request('Recovered after error'));
    assert.equal(after.backend, 'ctranslate2');
    assert.equal(after.translatedText, 'CT2[ja]:Recovered after error');
    assert.equal(client.getStats().spawns, 1, 'per-request errors keep the worker alive');
  } finally {
    await client.stop();
    fx.cleanup();
  }
});

test('quantization config validation accepts INT8 / INT4-AWQ and rejects invalid combinations', () => {
  const int8 = normalizeNmtWorkerConfig({ quantization: 'INT8', computeType: 'INT8_FLOAT16', device: 'cpu', modelId: 'm-int8' });
  assert.equal(int8.quantization, 'int8');
  assert.equal(int8.computeType, 'int8_float16');
  assert.equal(int8.device, 'cpu');
  assert.equal(int8.providerId, 'local-ctranslate2:int8:int8_float16:m-int8');

  const defaults = normalizeNmtWorkerConfig({ modelId: 'm-default' });
  assert.equal(defaults.quantization, 'int8');
  assert.equal(defaults.computeType, 'int8');
  assert.equal(defaults.device, 'cpu');

  const awq = normalizeNmtWorkerConfig({ quantization: 'INT4-AWQ', device: 'cuda', modelId: 'm-awq' });
  assert.equal(awq.quantization, 'int4-awq');
  assert.equal(awq.computeType, undefined, 'AWQ compute type is handled by CTranslate2, not passed as a string');
  assert.equal(awq.device, 'cuda');
  assert.equal(awq.providerId, 'local-ctranslate2:int4-awq:auto:m-awq');

  const awqAliases = normalizeNmtWorkerConfig({ quantization: 'int4_awq', computeType: 'INT4-AWQ', device: 'cuda', modelId: 'm-awq-2' });
  assert.equal(awqAliases.quantization, 'int4-awq');
  assert.equal(awqAliases.computeType, undefined);

  const awqAuto = normalizeNmtWorkerConfig({ quantization: 'int4-awq', computeType: 'auto', device: 'cuda', modelId: 'm-awq-3' });
  assert.equal(awqAuto.computeType, undefined);

  const threads = normalizeNmtWorkerConfig({ intraThreads: 4, interThreads: 2, modelId: 'm-threads' });
  assert.equal(threads.intraThreads, 4);
  assert.equal(threads.interThreads, 2);

  assertConfigError(() => normalizeNmtWorkerConfig({ quantization: 'int4' }), /quantization must be int8 or int4-awq/);
  assertConfigError(() => normalizeNmtWorkerConfig({ quantization: 'int2' }), /quantization must be int8 or int4-awq/);
  assertConfigError(() => normalizeNmtWorkerConfig({ quantization: 'int4-awq', device: 'cpu' }), /requires device "cuda"/);
  assertConfigError(() => normalizeNmtWorkerConfig({ quantization: 'int4-awq', device: 'cuda', computeType: 'int8' }), /handled internally by CTranslate2/);
  assertConfigError(() => normalizeNmtWorkerConfig({ computeType: 'int2' }), /computeType must be one of/);
  assertConfigError(() => normalizeNmtWorkerConfig({ device: 'gpu' }), /device must be cpu, cuda or auto/);
  assertConfigError(() => normalizeNmtWorkerConfig({ intraThreads: 0 }), /intraThreads must be an integer in 1\.\.256/);
  assertConfigError(() => normalizeNmtWorkerConfig({ interThreads: 65 }), /interThreads must be an integer in 1\.\.64/);
  assertConfigError(() => normalizeNmtWorkerConfig({ timeoutMs: 0 }), /timeoutMs must be an integer/);
  assertConfigError(() => normalizeNmtWorkerConfig({ timeoutMs: 120001 }), /timeoutMs must be an integer/);
  assertConfigError(() => normalizeNmtWorkerConfig({ modelId: 'bad model id' }), /modelId must be/);
});

test('LocalNmtTransformAdapter uses transform_cache miss/hit/TTL/invalidation and keeps the local providerId namespace', async () => {
  const fx = createFixture();
  let clock = 1_000_000;
  const cache = new TransformCache({ ttlMs: 100, maxEntries: 8, now: () => clock });
  const client = makeClient(fx, { modelId: 'cache-model' });
  const adapter = createLocalNmtTransformAdapter({ client, cache });
  try {
    const input: TransformTranslationRequest = {
      text: 'Hello', sourceLocale: 'en', targetLocale: 'ja', policyId: 'cache-policy',
    };
    const first = await adapter.translate(input);
    assert.equal(first.cacheHit, false);
    assert.equal(first.providerCalled, true);
    assert.equal(first.backend, 'ctranslate2');
    assert.equal(first.translatedText, 'CT2[ja]:Hello');
    assert.equal(first.providerId, client.id);
    assert.equal(first.providerModel, 'ctranslate2:int8:int8:cache-model');
    assert.equal(first.quantization, 'int8');
    assert.equal(first.modelId, 'cache-model');
    assert.equal(cache.size, 1);

    const second = await adapter.translate(input);
    assert.equal(second.cacheHit, true);
    assert.equal(second.providerCalled, false);
    assert.equal(second.backend, 'ctranslate2');
    assert.equal(second.translatedText, first.translatedText);
    assert.equal(client.getStats().translations, 1);
    assert.equal(adapter.getStats().cacheHits, 1);
    assert.equal(adapter.getStats().cacheMisses, 1);

    // TTL belongs to the existing TransformCache: advance the injected clock.
    clock += 101;
    const third = await adapter.translate(input);
    assert.equal(third.cacheHit, false);
    assert.equal(third.providerCalled, true);
    assert.equal(client.getStats().translations, 2);

    // Selective invalidation by the same providerId namespace used in the key.
    assert.equal(adapter.invalidateCache({ providerId: client.id }), 1);
    const fourth = await adapter.translate(input);
    assert.equal(fourth.cacheHit, false);
    assert.equal(fourth.providerCalled, true);
    assert.equal(client.getStats().translations, 3);

    const localKey = createTransformCacheKey({
      text: 'Hello', sourceLocale: 'en', targetLocale: 'ja', policyId: 'cache-policy', providerId: client.id,
    });
    const remoteKey = createTransformCacheKey({
      text: 'Hello', sourceLocale: 'en', targetLocale: 'ja', policyId: 'cache-policy', providerId: 'byok:deepseek',
    });
    assert.notEqual(localKey.cacheKey, remoteKey.cacheKey, 'remote BYOK never collides with the local namespace');
    assert.match(client.id, /^local-ctranslate2:int8:int8:cache-model$/);
    assert.equal(client.getStats().spawns, 1, 'cache hits and TTL expiry reuse the one lazy worker');
  } finally {
    await adapter.dispose();
    fx.cleanup();
  }
});

test('mock fallback is explicitly flagged and evicted from transform_cache (no TTL poisoning)', async () => {
  const fx = createFixture();
  const missingModel = join(fx.dir, 'no-model-installed');
  const client = new LocalNmtWorkerClient({
    modelPath: missingModel,
    tokenizerPath: fx.tokenizerPath,
    workerScriptPath: fx.workerPath,
    pythonExe: process.execPath,
    modelId: 'mock-cache-model',
  });
  const cache = new TransformCache();
  const adapter: LocalNmtTransformAdapter = new LocalNmtTransformAdapter({ client, cache });
  try {
    const input: TransformTranslationRequest = {
      text: 'Hello', sourceLocale: 'en', targetLocale: 'ja', policyId: 'mock-policy',
    };
    const first = await adapter.translate(input);
    assert.equal(first.backend, 'mock-fallback');
    assert.equal(first.fallbackReason, 'model-not-found');
    assert.equal(first.cacheHit, false);
    assert.equal(first.providerCalled, true);
    assert.equal(first.translatedText, '[mock-fallback:model-not-found] Hello');
    assert.equal(cache.size, 0, 'mock fallback must not be left in the TTL cache');
    assert.equal(client.getStats().spawns, 0);

    const second = await adapter.translate(input);
    assert.equal(second.backend, 'mock-fallback');
    assert.equal(second.fallbackReason, 'model-not-found');
    assert.equal(second.cacheHit, false);
    assert.equal(second.providerCalled, true);
    assert.equal(second.translatedText, first.translatedText);
    assert.equal(classifyNmtProviderModel('mock-fallback:model-not-found').backend, 'mock-fallback');
    assert.equal(classifyNmtProviderModel('ctranslate2:int8:int8:cache-model').backend, 'ctranslate2');
  } finally {
    await adapter.dispose();
    fx.cleanup();
  }
});

test('stop rejects in-flight requests, clears pending state, and safely re-initialises a worker', async () => {
  const fx = createFixture();
  const client = makeClient(fx, { timeoutMs: 5000, stopGraceMs: 100 });
  try {
    const inFlight = client.translate(request('SLOW stop'));
    await waitFor(() => client.getStats().pendingRequests === 1);
    assert.equal(client.running, true);

    const stopped = client.stop();
    await assert.rejects(inFlight, isNmtError('NMT_WORKER_STOPPED'));
    await stopped;
    assert.equal(client.running, false);
    assert.equal(client.getStats().pendingRequests, 0);
    assert.equal(client.getStats().stops, 1);

    const after = await client.translate(request('After stop'));
    assert.equal(after.backend, 'ctranslate2');
    assert.equal(after.translatedText, 'CT2[ja]:After stop');
    assert.equal(client.getStats().spawns, 2, 'a fresh worker is lazily spawned after stop');

    await client.stop();
    await client.stop();
    assert.equal(client.running, false);
  } finally {
    await client.stop();
    fx.cleanup();
  }
});

test('per-request timeout kills the hung worker, rejects pending, and the next request re-inits', async () => {
  const fx = createFixture();
  const client = makeClient(fx, { timeoutMs: 2000, stopGraceMs: 100 });
  try {
    const started = Date.now();
    await assert.rejects(client.translate(request('SLOW timeout')), isNmtError('NMT_WORKER_TIMEOUT'));
    assert.ok(Date.now() - started >= 1500, 'request waited for the configured timeout');
    await waitFor(() => client.getStats().pendingRequests === 0);
    assert.equal(client.getStats().timeouts, 1);
    assert.ok(client.getStats().stops >= 1, 'timeout kills the hung worker');

    const next = await client.translate(request('Recovered'));
    assert.equal(next.backend, 'ctranslate2');
    assert.equal(next.translatedText, 'CT2[ja]:Recovered');
    assert.ok(client.getStats().spawns >= 2);
  } finally {
    await client.stop();
    fx.cleanup();
  }
});

test('AbortSignal cancels an in-flight request, kills the worker, and permits a restart', async () => {
  const fx = createFixture();
  const client = makeClient(fx, { timeoutMs: 5000, stopGraceMs: 100 });
  try {
    const controller = new AbortController();
    const pending = client.translate(request('SLOW cancel', { signal: controller.signal }));
    await waitFor(() => client.getStats().pendingRequests === 1);
    controller.abort();
    await assert.rejects(pending, isNmtError('NMT_WORKER_CANCELLED'));
    assert.equal(client.getStats().cancellations, 1);
    await waitFor(() => client.getStats().pendingRequests === 0);

    const after = await client.translate(request('After cancel'));
    assert.equal(after.backend, 'ctranslate2');
    assert.equal(after.translatedText, 'CT2[ja]:After cancel');
    assert.ok(client.getStats().spawns >= 2);
  } finally {
    await client.stop();
    fx.cleanup();
  }
});

test('invalid requests reject without spawning and invalid output never echoes source text', async () => {
  const fx = createFixture();
  const client = makeClient(fx);
  try {
    await assert.rejects(
      client.translate({ ...request('x'), text: '' }),
      isNmtError('NMT_WORKER_INVALID_REQUEST'),
    );
    await assert.rejects(
      client.translate({ ...request('x'), text: 'x'.repeat(16385) }),
      isNmtError('NMT_WORKER_INVALID_REQUEST'),
    );
    await assert.rejects(
      client.translate({ ...request('x'), targetLocale: '' } as unknown as TransformTranslationProviderRequest),
      isNmtError('NMT_WORKER_INVALID_REQUEST'),
    );
    assert.equal(client.getStats().spawns, 0);

    await assert.rejects(client.translate(request('FAIL this')), isNmtError('NMT_WORKER_FAILED'));
    assert.equal(client.getStats().spawns, 1);
  } finally {
    await client.stop();
    fx.cleanup();
  }
});

test('BYOK isolation: local module/worker have no network client and a separate cache namespace', () => {
  const ts = readFileSync(new URL('../../src/nmt-worker-client.ts', import.meta.url), 'utf8');
  const py = readFileSync(new URL('../../../workers/nmt/ctranslate2_worker.py', import.meta.url), 'utf8');
  assert.equal(/\bfetch\s*\(/.test(ts), false, 'local adapter must not call fetch');
  assert.equal(/\b(?:node:)?https?\b/.test(ts), false, 'local adapter must not import an HTTP module');
  assert.equal(/api[_-]?key|authorization|deepseek|openai/i.test(ts), false, 'local adapter must not read BYOK credentials');
  assert.equal(/\b(?:urllib|requests|httpx|socket|http\.client)\b/.test(py), false, 'worker must not import a network module');
  assert.equal(/\bhttps?:\/\//.test(ts), false, 'no remote endpoint URL in the TS adapter');
  assert.equal(/\bhttps?:\/\//.test(py), false, 'no remote endpoint URL in the worker');

  const localKey = createTransformCacheKey({
    text: 'Hello', sourceLocale: 'en', targetLocale: 'ja', providerId: 'local-ctranslate2:int8:int8:test',
  });
  const byokKey = createTransformCacheKey({
    text: 'Hello', sourceLocale: 'en', targetLocale: 'ja', providerId: 'byok:deepseek',
  });
  assert.notEqual(localKey.cacheKey, byokKey.cacheKey);
});
