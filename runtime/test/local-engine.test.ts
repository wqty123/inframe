import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HttpTranslationEngine,
  LocalEngineError,
  LocalTranslationPipeline,
  ProcessWorkerTranslationEngine,
  SUPPORTED_LOCAL_PAIRS,
  assertSupportedLanguagePair,
  languagePairKey,
  type FastPathItem,
  type LocalTranslationEngine,
} from '../src/index.js';

const FAKE_WORKER_SOURCE = `
import { createInterface } from 'node:readline';
console.log('fake-nmt-worker ready');
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  for (const item of req.items) {
    if (item.text === '__crash__') {
      process.exit(3);
    }
  }
  if (req.items.some((i) => i.text === '__hang__')) return;
  const fail = req.items.find((i) => i.text === '__fail__');
  if (fail) {
    process.stdout.write(JSON.stringify({ id: req.id, type: 'error', code: 'MODEL_OOM', message: 'out of memory' }) + '\\n');
    return;
  }
  if (req.items.some((i) => i.text === '__badmsg__')) {
    process.stdout.write(JSON.stringify({ id: req.id, type: 'result' }) + '\\n');
    return;
  }
  const translations = {};
  for (const item of req.items) {
    if (item.text === '__drop__') continue;
    translations[item.id] = '[' + (item.sourceLang || 'auto') + '>' + item.targetLang + '] ' + item.text;
  }
  process.stdout.write(JSON.stringify({ id: req.id, type: 'result', translations }) + '\\n');
});
`;

const HANGING_WORKER_SOURCE = `
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const pidFile = process.argv[2];
if (pidFile) writeFileSync(pidFile, String(process.pid), 'utf8');
const rl = createInterface({ input: process.stdin });
rl.on('line', () => {
  // Deliberately never reply: simulates a wedged / still-starting worker.
});
setInterval(() => {}, 1000);
`;

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForCondition(condition: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  if (!condition()) assert.fail(`timed out after ${timeoutMs}ms waiting for ${label}`);
}

function readPidFile(pidFile: string): number | undefined {
  if (!existsSync(pidFile)) return undefined;
  const raw = readFileSync(pidFile, 'utf8').trim();
  if (!/^\d+$/.test(raw)) return undefined;
  return Number(raw);
}

function withFakeWorker<T>(fn: (scriptPath: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'inframe-fastpath-'));
  const scriptPath = join(dir, 'fake-worker.mjs');
  writeFileSync(scriptPath, FAKE_WORKER_SOURCE, 'utf8');
  return fn(scriptPath).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

function makeWorker(
  scriptPath: string,
  overrides: Partial<ConstructorParameters<typeof ProcessWorkerTranslationEngine>[0]> = {},
): ProcessWorkerTranslationEngine {
  return new ProcessWorkerTranslationEngine({
    command: process.execPath,
    args: [scriptPath],
    modelId: 'local-nmt-ja-zh-q4',
    defaultSourceLang: 'ja',
    requestTimeoutMs: 3000,
    ...overrides,
  });
}

async function expectLocalEngineError(promise: Promise<unknown>, code: string): Promise<LocalEngineError> {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof LocalEngineError, `expected LocalEngineError, got ${String(err)}`);
    assert.equal(err.code, code);
    return err;
  }
  assert.fail(`expected rejection with ${code}`);
}

describe('local fast-path — language pairs', () => {
  it('accepts ja/en -> zh-CN and rejects everything else fail-closed', () => {
    assert.deepEqual([...SUPPORTED_LOCAL_PAIRS], ['ja->zh-CN', 'en->zh-CN']);
    assert.equal(assertSupportedLanguagePair('ja', 'zh-CN'), 'ja->zh-CN');
    assert.equal(assertSupportedLanguagePair('en', 'zh-CN'), 'en->zh-CN');
    assert.equal(languagePairKey(undefined, 'zh-CN'), 'auto->zh-CN');
    assert.throws(
      () => assertSupportedLanguagePair('ko', 'zh-CN'),
      (err: unknown) =>
        err instanceof LocalEngineError && err.code === 'LOCAL_ENGINE_UNSUPPORTED_PAIR' && err.details.pair === 'ko->zh-CN',
    );
    assert.throws(
      () => assertSupportedLanguagePair('ja', 'en'),
      (err: unknown) => err instanceof LocalEngineError && err.code === 'LOCAL_ENGINE_UNSUPPORTED_PAIR',
    );
  });
});

describe('local fast-path — ProcessWorkerTranslationEngine', () => {
  it('rejects invalid options at construction', () => {
    assert.throws(
      () => new ProcessWorkerTranslationEngine({ command: '', modelId: 'm' }),
      (err: unknown) => err instanceof LocalEngineError && err.code === 'LOCAL_ENGINE_INVALID_OPTIONS',
    );
    assert.throws(
      () => new ProcessWorkerTranslationEngine({ command: 'node', modelId: '' }),
      (err: unknown) => err instanceof LocalEngineError && err.code === 'LOCAL_ENGINE_INVALID_OPTIONS',
    );
  });

  it('translates supported pairs over a real spawned worker and reports diagnostics', async () => {
    await withFakeWorker(async (scriptPath) => {
      const diagnostics: string[] = [];
      const engine = makeWorker(scriptPath, { onDiagnostic: (line) => diagnostics.push(line) });
      try {
        const out = await engine.translateBatch([
          { id: 'a', text: 'おはよう', targetLang: 'zh-CN' },
          { id: 'b', text: 'Start game', sourceLang: 'en', targetLang: 'zh-CN', domainHint: 'ui' },
        ]);
        assert.equal(out.get('a'), '[ja>zh-CN] おはよう');
        assert.equal(out.get('b'), '[en>zh-CN] Start game');
        assert.equal(diagnostics.some((line) => line.includes('fake-nmt-worker ready')), true);
        assert.equal(typeof engine.pid, 'number');
      } finally {
        await engine.close();
      }
      assert.equal(engine.isClosed, true);
      await expectLocalEngineError(
        engine.translateBatch([{ id: 'x', text: 'x', targetLang: 'zh-CN' }]),
        'LOCAL_ENGINE_CLOSED',
      );
      await engine.close(); // idempotent
    });
  });

  it('returns an empty map for an empty batch without spawning the worker', async () => {
    await withFakeWorker(async (scriptPath) => {
      const engine = makeWorker(scriptPath);
      assert.equal((await engine.translateBatch([])).size, 0);
      assert.equal(engine.pid, undefined);
      await engine.close();
    });
  });

  it('fails closed on unsupported pairs unless explicitly allowed', async () => {
    await withFakeWorker(async (scriptPath) => {
      const engine = makeWorker(scriptPath);
      try {
        await expectLocalEngineError(
          engine.translateBatch([{ id: 'k', text: '안녕', sourceLang: 'ko', targetLang: 'zh-CN' }]),
          'LOCAL_ENGINE_UNSUPPORTED_PAIR',
        );
        assert.equal(engine.pid, undefined, 'unsupported pair must be rejected before spawning');
      } finally {
        await engine.close();
      }

      const permissive = makeWorker(scriptPath, { allowUnsupportedPairs: true });
      try {
        const out = await permissive.translateBatch([{ id: 'k', text: '안녕', sourceLang: 'ko', targetLang: 'zh-CN' }]);
        assert.equal(out.get('k'), '[ko>zh-CN] 안녕');
      } finally {
        await permissive.close();
      }
    });
  });

  it('surfaces worker errors and protocol violations per request while keeping the worker alive', async () => {
    await withFakeWorker(async (scriptPath) => {
      const engine = makeWorker(scriptPath);
      try {
        const workerErr = await expectLocalEngineError(
          engine.translateBatch([{ id: 'f', text: '__fail__', targetLang: 'zh-CN' }]),
          'LOCAL_ENGINE_WORKER_ERROR',
        );
        assert.equal(workerErr.message, 'out of memory');
        assert.equal(workerErr.details.workerCode, 'MODEL_OOM');

        const protoErr = await expectLocalEngineError(
          engine.translateBatch([{ id: 'm', text: '__badmsg__', targetLang: 'zh-CN' }]),
          'LOCAL_ENGINE_PROTOCOL_ERROR',
        );
        assert.equal(protoErr.details.requestId, 'req-2');

        const ok = await engine.translateBatch([{ id: 'g', text: '次へ', targetLang: 'zh-CN' }]);
        assert.equal(ok.get('g'), '[ja>zh-CN] 次へ');
      } finally {
        await engine.close();
      }
    });
  });

  it('omits items the worker did not translate', async () => {
    await withFakeWorker(async (scriptPath) => {
      const engine = makeWorker(scriptPath);
      try {
        const out = await engine.translateBatch([
          { id: 'd', text: '__drop__', targetLang: 'zh-CN' },
          { id: 'ok', text: 'セーブ', targetLang: 'zh-CN' },
        ]);
        assert.equal(out.has('d'), false);
        assert.equal(out.get('ok'), '[ja>zh-CN] セーブ');
      } finally {
        await engine.close();
      }
    });
  });

  it('times out hung requests and still serves later requests', async () => {
    await withFakeWorker(async (scriptPath) => {
      // 1000ms (not 300ms): spawning the Node worker itself takes ~300-600ms on Windows,
      // so a tighter budget races worker startup when test files run in parallel.
      const engine = makeWorker(scriptPath, { requestTimeoutMs: 1000 });
      try {
        const err = await expectLocalEngineError(
          engine.translateBatch([{ id: 'h', text: '__hang__', targetLang: 'zh-CN' }]),
          'LOCAL_ENGINE_TIMEOUT',
        );
        assert.equal(err.details.timeoutMs, 1000);
        assert.equal(err.details.requestId, 'req-1');

        const ok = await engine.translateBatch([{ id: 'after', text: 'ありがとう', targetLang: 'zh-CN' }]);
        assert.equal(ok.get('after'), '[ja>zh-CN] ありがとう');
      } finally {
        await engine.close();
      }
    });
  });

  it('rejects in-flight requests with PROCESS_EXITED on crash and respawns on the next call', async () => {
    await withFakeWorker(async (scriptPath) => {
      const engine = makeWorker(scriptPath);
      try {
        const err = await expectLocalEngineError(
          engine.translateBatch([{ id: 'c', text: '__crash__', targetLang: 'zh-CN' }]),
          'LOCAL_ENGINE_PROCESS_EXITED',
        );
        assert.equal(err.details.code, 3);
        const out = await engine.translateBatch([{ id: 'next', text: 'こんにちは', targetLang: 'zh-CN' }]);
        assert.equal(out.get('next'), '[ja>zh-CN] こんにちは');
      } finally {
        await engine.close();
      }
    });
  });

  it('reports spawn failures explicitly', async () => {
    await withFakeWorker(async (scriptPath) => {
      const engine = makeWorker(scriptPath, { command: 'inframe-definitely-missing-binary-xyz' });
      const err = await expectLocalEngineError(
        engine.translateBatch([{ id: 's', text: 'x', targetLang: 'zh-CN' }]),
        'LOCAL_ENGINE_SPAWN_FAILED',
      );
      assert.equal(err.details.command, 'inframe-definitely-missing-binary-xyz');
      await engine.close();
    });
  });

  it('close() rejects in-flight requests with CLOSED and kills an unresponsive worker', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'inframe-fastpath-close-'));
    const scriptPath = join(dir, 'hang-worker.mjs');
    const pidFile = join(dir, 'worker.pid');
    writeFileSync(scriptPath, HANGING_WORKER_SOURCE, 'utf8');
    const engine = new ProcessWorkerTranslationEngine({
      command: process.execPath,
      args: [scriptPath, pidFile],
      modelId: 'local-nmt-ja-zh-q4',
      defaultSourceLang: 'ja',
      requestTimeoutMs: 30_000,
    });
    try {
      const pending = engine.translateBatch([{ id: 'a', text: 'おはよう', targetLang: 'zh-CN' }]);
      const observed = pending.then(
        () => ({ ok: true as const }),
        (err: unknown) => ({ ok: false as const, err }),
      );
      await waitForCondition(() => readPidFile(pidFile) !== undefined, 5_000, 'worker pid file');
      const pid = readPidFile(pidFile);
      assert.ok(pid !== undefined);
      assert.equal(isProcessAlive(pid), true, 'worker is alive before close()');

      await engine.close(200);
      const outcome = await observed;
      assert.equal(outcome.ok, false);
      if (!outcome.ok) {
        assert.ok(outcome.err instanceof LocalEngineError, `expected LocalEngineError, got ${String(outcome.err)}`);
        assert.equal(outcome.err.code, 'LOCAL_ENGINE_CLOSED');
      }
      await waitForCondition(() => !isProcessAlive(pid), 2_000, 'worker process to die after close()');
      assert.equal(isProcessAlive(pid), false);

      await expectLocalEngineError(
        engine.translateBatch([{ id: 'b', text: 'x', targetLang: 'zh-CN' }]),
        'LOCAL_ENGINE_CLOSED',
      );
      assert.equal(engine.pid, undefined);
      await engine.close();
    } finally {
      await engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('close() during startup rejects the pending start with CLOSED and does not orphan the child', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'inframe-fastpath-close-start-'));
    const scriptPath = join(dir, 'hang-worker.mjs');
    const pidFile = join(dir, 'worker.pid');
    writeFileSync(scriptPath, HANGING_WORKER_SOURCE, 'utf8');
    const engine = new ProcessWorkerTranslationEngine({
      command: process.execPath,
      args: [scriptPath, pidFile],
      modelId: 'local-nmt-ja-zh-q4',
      defaultSourceLang: 'ja',
      requestTimeoutMs: 30_000,
    });
    try {
      const pending = engine.translateBatch([{ id: 'a', text: 'おはよう', targetLang: 'zh-CN' }]);
      const observed = pending.then(
        () => ({ ok: true as const }),
        (err: unknown) => ({ ok: false as const, err }),
      );
      // close() immediately, while the spawn/start handshake is still pending
      const closePromise = engine.close(200);
      const outcome = await observed;
      await closePromise;
      assert.equal(outcome.ok, false);
      if (!outcome.ok) {
        assert.ok(outcome.err instanceof LocalEngineError, `expected LocalEngineError, got ${String(outcome.err)}`);
        assert.equal(outcome.err.code, 'LOCAL_ENGINE_CLOSED');
      }
      assert.equal(engine.isClosed, true);
      assert.equal(engine.pid, undefined);
      const pid = readPidFile(pidFile);
      if (pid !== undefined) {
        await waitForCondition(() => !isProcessAlive(pid), 2_000, 'startup worker process to die');
      }
      await expectLocalEngineError(
        engine.translateBatch([{ id: 'b', text: 'x', targetLang: 'zh-CN' }]),
        'LOCAL_ENGINE_CLOSED',
      );
      await engine.close(); // idempotent
    } finally {
      await engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('feeds LocalTranslationPipeline end-to-end and caches worker output', async () => {
    await withFakeWorker(async (scriptPath) => {
      const engine = makeWorker(scriptPath);
      const pipeline = new LocalTranslationPipeline({ localEngine: engine, maxBatchSize: 8, flushWindowMs: 5 });
      try {
        const [r1, r2] = await Promise.all([
          pipeline.enqueue({ id: '1', text: 'おはよう', sourceLang: 'ja', targetLang: 'zh-CN', domainHint: 'game_dialogue' }),
          pipeline.enqueue({ id: '2', text: 'Start game', sourceLang: 'en', targetLang: 'zh-CN', domainHint: 'ui' }),
        ]);
        assert.equal(r1.translatedText, '[ja>zh-CN] おはよう');
        assert.equal(r2.translatedText, '[en>zh-CN] Start game');
        assert.equal(r1.source, 'local_model');

        const cached = await pipeline.enqueue({
          id: '3',
          text: 'おはよう',
          sourceLang: 'ja',
          targetLang: 'zh-CN',
          domainHint: 'game_dialogue',
        });
        assert.equal(cached.source, 'cache');
        assert.equal(cached.translatedText, '[ja>zh-CN] おはよう');
        assert.equal(pipeline.getStats().cacheHits, 1);
        assert.equal(pipeline.getStats().localRuns, 2);
      } finally {
        pipeline.dispose();
        await engine.close();
      }
    });
  });
});

describe('local fast-path — LocalTranslationPipeline', () => {
  it('collapses duplicate in-flight items into one engine pass and honours domainHint in the key', async () => {
    let calls = 0;
    const seen: FastPathItem[][] = [];
    const engine: LocalTranslationEngine = {
      modelId: 'fake-nmt',
      async translateBatch(items) {
        calls += 1;
        seen.push([...items]);
        await new Promise((resolve) => setTimeout(resolve, 5));
        return new Map(items.map((item) => [item.id, `译:${item.text}`]));
      },
    };
    const pipeline = new LocalTranslationPipeline({ localEngine: engine, maxBatchSize: 8, flushWindowMs: 5 });
    try {
      const [a, b] = await Promise.all([
        pipeline.enqueue({ id: 'a', text: 'Open  settings', sourceLang: 'en', targetLang: 'zh-CN', domainHint: 'ui' }),
        pipeline.enqueue({ id: 'b', text: 'Open settings', sourceLang: 'en', targetLang: 'zh-CN', domainHint: 'ui' }),
      ]);
      assert.equal(calls, 1);
      assert.equal(seen[0]?.length, 1, 'identical items are sent to the engine once');
      assert.equal(a.translatedText, '译:Open settings');
      assert.equal(b.translatedText, '译:Open settings');
      assert.equal(a.cacheKey, b.cacheKey);

      const differentDomain = await pipeline.enqueue({
        id: 'c',
        text: 'Open settings',
        sourceLang: 'en',
        targetLang: 'zh-CN',
        domainHint: 'paper',
      });
      assert.equal(calls, 2, 'different domainHint must not reuse the UI translation');
      assert.equal(differentDomain.source, 'local_model');
      assert.notEqual(differentDomain.cacheKey, a.cacheKey);

      // Cache hit on a repeated enqueue is synchronous and skips the engine.
      const hit = await pipeline.enqueue({
        id: 'd',
        text: 'Open settings',
        sourceLang: 'en',
        targetLang: 'zh-CN',
        domainHint: 'ui',
      });
      assert.equal(calls, 2);
      assert.equal(hit.source, 'cache');
      assert.equal(pipeline.getStats().savedExternalApiCalls, 3);
    } finally {
      pipeline.dispose();
    }
  });

  it('uses the cloud fallback only for items the local engine dropped and rejects when both drop', async () => {
    const local: LocalTranslationEngine = {
      modelId: 'fake-local',
      async translateBatch(items) {
        const out = new Map<string, string>();
        for (const item of items) {
          if (item.id === 'local-ok') out.set(item.id, `local:${item.text}`);
        }
        return out;
      },
    };
    const cloud: LocalTranslationEngine = {
      modelId: 'fake-cloud',
      async translateBatch(items) {
        const out = new Map<string, string>();
        for (const item of items) {
          if (item.id === 'cloud-ok') out.set(item.id, `cloud:${item.text}`);
        }
        return out;
      },
    };
    const pipeline = new LocalTranslationPipeline({ localEngine: local, cloudFallback: cloud, maxBatchSize: 8, flushWindowMs: 2 });
    try {
      const [ok, fallback, both] = await Promise.allSettled([
        pipeline.enqueue({ id: 'local-ok', text: 'hello', sourceLang: 'en', targetLang: 'zh-CN' }),
        pipeline.enqueue({ id: 'cloud-ok', text: 'world', sourceLang: 'en', targetLang: 'zh-CN' }),
        pipeline.enqueue({ id: 'missing', text: 'lost', sourceLang: 'en', targetLang: 'zh-CN' }),
      ]);
      assert.equal(ok.status, 'fulfilled');
      assert.equal(ok.status === 'fulfilled' && ok.value.source, 'local_model');
      assert.equal(fallback.status, 'fulfilled');
      assert.equal(fallback.status === 'fulfilled' && fallback.value.source, 'cloud_fallback');
      assert.equal(fallback.status === 'fulfilled' && fallback.value.translatedText, 'cloud:world');
      assert.equal(both.status, 'rejected');
      assert.equal(pipeline.getStats().cloudFallbacks, 1);
      assert.equal(pipeline.getStats().cacheSize, 2);
    } finally {
      pipeline.dispose();
    }
  });

  it('rejects queued items when disposed before the flush window fires', async () => {
    const engine: LocalTranslationEngine = {
      modelId: 'fake-dispose',
      async translateBatch() {
        return new Map();
      },
    };
    const pipeline = new LocalTranslationPipeline({ localEngine: engine, maxBatchSize: 8, flushWindowMs: 5_000 });
    const pending = pipeline.enqueue({ id: 'q', text: 'hello', sourceLang: 'en', targetLang: 'zh-CN' });
    pipeline.dispose();
    await assert.rejects(pending, /disposed/i);
    assert.equal(pipeline.getStats().batchesFlushed, 0);
  });
});

async function withHttpServer<T>(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
  fn: (endpoint: string) => Promise<T>,
): Promise<T> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    return await fn(`http://127.0.0.1:${port}/v1/translate/batch`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('local fast-path — HttpTranslationEngine', () => {
  it('rejects invalid and non-loopback endpoints at construction', () => {
    assert.throws(
      () => new HttpTranslationEngine({ endpoint: 'not a url', modelId: 'm' }),
      (err: unknown) => err instanceof LocalEngineError && err.code === 'LOCAL_ENGINE_INVALID_OPTIONS',
    );
    assert.throws(
      () => new HttpTranslationEngine({ endpoint: 'ftp://127.0.0.1/x', modelId: 'm' }),
      (err: unknown) => err instanceof LocalEngineError && err.code === 'LOCAL_ENGINE_INVALID_OPTIONS',
    );
    assert.throws(
      () => new HttpTranslationEngine({ endpoint: 'http://192.168.1.10:8080/v1/translate/batch', modelId: 'm' }),
      (err: unknown) =>
        err instanceof LocalEngineError &&
        err.code === 'NON_LOOPBACK_ENGINE_ENDPOINT' &&
        err.details.hostname === '192.168.1.10',
    );
    assert.throws(
      () => new HttpTranslationEngine({ endpoint: 'https://translate.example.com/batch', modelId: 'm' }),
      (err: unknown) => err instanceof LocalEngineError && err.code === 'NON_LOOPBACK_ENGINE_ENDPOINT',
    );
    assert.throws(
      () => new HttpTranslationEngine({ endpoint: 'http://127.0.0.1:1/x', modelId: '' }),
      (err: unknown) => err instanceof LocalEngineError && err.code === 'LOCAL_ENGINE_INVALID_OPTIONS',
    );
    // valid loopback spellings construct fine
    new HttpTranslationEngine({ endpoint: 'http://localhost:8080/batch', modelId: 'm' });
    new HttpTranslationEngine({ endpoint: 'http://[::1]:8080/batch', modelId: 'm' });
  });

  it('posts a batch to a loopback service and maps translations', async () => {
    let seenUrl: string | undefined;
    let seenBody: Record<string, unknown> | undefined;
    let seenHeader: string | undefined;
    await withHttpServer(
      (req, res, body) => {
        seenUrl = req.url;
        const headerValue = req.headers['x-inframe-test'];
        seenHeader = Array.isArray(headerValue) ? headerValue.join(',') : headerValue;
        seenBody = JSON.parse(body) as Record<string, unknown>;
        const items = seenBody.items as Array<{ id: string; text: string; sourceLang: string; targetLang: string; domainHint?: string }>;
        const translations: Record<string, string> = {};
        for (const item of items) {
          if (item.text === 'skip') continue;
          translations[item.id] = `[${item.sourceLang}>${item.targetLang}] ${item.text}`;
        }
        translations.unknown = 'ignored';
        translations.badNumber = 42 as unknown as string;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ translations }));
      },
      async (endpoint) => {
        const engine = new HttpTranslationEngine({
          endpoint,
          modelId: 'local-nmt-ja-zh-q4',
          defaultSourceLang: 'ja',
          headers: { 'x-inframe-test': 'yes' },
        });
        const out = await engine.translateBatch([
          { id: 'a', text: 'おはよう', targetLang: 'zh-CN', domainHint: 'game_dialogue' },
          { id: 'b', text: 'skip', targetLang: 'zh-CN' },
          { id: 'c', text: 'Continue', sourceLang: 'en', targetLang: 'zh-CN' },
        ]);
        assert.equal(seenUrl, '/v1/translate/batch');
        assert.equal(seenHeader, 'yes');
        assert.equal(seenBody?.modelId, 'local-nmt-ja-zh-q4');
        assert.deepEqual(seenBody?.items, [
          { id: 'a', text: 'おはよう', sourceLang: 'ja', targetLang: 'zh-CN', domainHint: 'game_dialogue' },
          { id: 'b', text: 'skip', sourceLang: 'ja', targetLang: 'zh-CN' },
          { id: 'c', text: 'Continue', sourceLang: 'en', targetLang: 'zh-CN' },
        ]);
        assert.deepEqual([...out.entries()], [
          ['a', '[ja>zh-CN] おはよう'],
          ['c', '[en>zh-CN] Continue'],
        ]);
      },
    );
  });

  it('returns empty map for empty batch and rejects unsupported pairs before any network call', async () => {
    let called = 0;
    const engine = new HttpTranslationEngine({
      endpoint: 'http://127.0.0.1:1/batch',
      modelId: 'm',
      fetchImpl: (async () => {
        called += 1;
        throw new Error('network should not be reached');
      }) as unknown as typeof fetch,
    });
    assert.equal((await engine.translateBatch([])).size, 0);
    await expectLocalEngineError(
      engine.translateBatch([{ id: 'k', text: '안녕', sourceLang: 'ko', targetLang: 'zh-CN' }]),
      'LOCAL_ENGINE_UNSUPPORTED_PAIR',
    );
    assert.equal(called, 0);
  });

  it('refuses loopback HTTP redirects without ever contacting the redirect target', async () => {
    let targetRequests = 0;
    const target = createServer((_req, res) => {
      targetRequests += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ translations: { a: 'leaked' } }));
    });
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const targetPort = (target.address() as AddressInfo).port;
    try {
      for (const status of [302, 307]) {
        const redirector = createServer((_req, res) => {
          res.writeHead(status, { Location: `http://127.0.0.1:${targetPort}/v1/translate/batch` });
          res.end();
        });
        await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', resolve));
        const redirectorPort = (redirector.address() as AddressInfo).port;
        const endpoint = `http://127.0.0.1:${redirectorPort}/v1/translate/batch`;
        try {
          const engine = new HttpTranslationEngine({ endpoint, modelId: 'm' });
          const err = await expectLocalEngineError(
            engine.translateBatch([{ id: 'a', text: 'おはよう', sourceLang: 'ja', targetLang: 'zh-CN' }]),
            'LOCAL_ENGINE_REDIRECT_FORBIDDEN',
          );
          assert.equal(err.details.endpoint, endpoint);
        } finally {
          redirector.closeAllConnections();
          await new Promise<void>((resolve) => redirector.close(() => resolve()));
        }
      }
      // Give any (incorrectly) followed redirect a moment to arrive.
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(targetRequests, 0, 'redirect target must receive zero requests');
    } finally {
      target.closeAllConnections();
      await new Promise<void>((resolve) => target.close(() => resolve()));
    }
  });

  it('maps HTTP errors, malformed payloads, timeouts and network failures to typed codes', async () => {
    await withHttpServer(
      (req, res, body) => {
        const items = (JSON.parse(body) as { items: Array<{ id: string; text: string }> }).items;
        const mode = items[0]?.text;
        if (mode === 'http500') {
          res.writeHead(500, { 'content-type': 'text/plain' });
          res.end('model crashed');
          return;
        }
        if (mode === 'badjson') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{not json');
          return;
        }
        if (mode === 'missing') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ results: [] }));
          return;
        }
        if (mode === 'slow') {
          setTimeout(() => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ translations: { slow: 'late' } }));
          }, 500);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ translations: {} }));
      },
      async (endpoint) => {
        const engine = new HttpTranslationEngine({ endpoint, modelId: 'm', requestTimeoutMs: 250 });
        const httpErr = await expectLocalEngineError(
          engine.translateBatch([{ id: 'h', text: 'http500', sourceLang: 'en', targetLang: 'zh-CN' }]),
          'LOCAL_ENGINE_HTTP_ERROR',
        );
        assert.equal(httpErr.details.status, 500);
        assert.match(String(httpErr.details.body), /model crashed/);
        await expectLocalEngineError(
          engine.translateBatch([{ id: 'b', text: 'badjson', sourceLang: 'en', targetLang: 'zh-CN' }]),
          'LOCAL_ENGINE_PROTOCOL_ERROR',
        );
        await expectLocalEngineError(
          engine.translateBatch([{ id: 'm', text: 'missing', sourceLang: 'en', targetLang: 'zh-CN' }]),
          'LOCAL_ENGINE_PROTOCOL_ERROR',
        );
        const timeoutErr = await expectLocalEngineError(
          engine.translateBatch([{ id: 'slow', text: 'slow', sourceLang: 'en', targetLang: 'zh-CN' }]),
          'LOCAL_ENGINE_TIMEOUT',
        );
        assert.equal(timeoutErr.details.timeoutMs, 250);
      },
    );

    const unreachable = new HttpTranslationEngine({
      endpoint: 'http://127.0.0.1:1/batch',
      modelId: 'm',
      fetchImpl: (async () => {
        throw new TypeError('fetch failed');
      }) as unknown as typeof fetch,
    });
    await expectLocalEngineError(
      unreachable.translateBatch([{ id: 'u', text: 'x', sourceLang: 'en', targetLang: 'zh-CN' }]),
      'LOCAL_ENGINE_UNAVAILABLE',
    );
  });
});
