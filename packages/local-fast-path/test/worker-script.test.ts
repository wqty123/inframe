import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { LocalEngineError, ProcessWorkerTranslationEngine, type FastPathItem } from '../src/index.js';

/** Compiled tests live in `dist/test/`; the worker stays at `worker/` in the package root. */
const WORKER_PATH = fileURLToPath(new URL('../../worker/inframe-local-worker.mjs', import.meta.url));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface TestServer {
  readonly port: number;
  readonly baseUrl: string;
  close(): Promise<void>;
}

async function startServer(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void): Promise<TestServer> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface FakeProviderRequest {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly body: Record<string, unknown>;
}

type ProviderKind = 'ollama' | 'openai';

interface FakeProviderOptions {
  readonly provider: ProviderKind;
  readonly delayMs?: number;
  readonly onRequest?: (request: FakeProviderRequest) => void;
}

function classifyBehavior(text: string): 'ok' | 'http500' | 'badjson' | 'missing-content' | 'slow' {
  if (text.includes('__http500__')) return 'http500';
  if (text.includes('__badjson__')) return 'badjson';
  if (text.includes('__empty__')) return 'missing-content';
  if (text.includes('__slow__')) return 'slow';
  return 'ok';
}

/** Deterministic fake Ollama / OpenAI-compatible chat server bound to 127.0.0.1. */
function fakeProviderHandler(options: FakeProviderOptions): (req: IncomingMessage, res: ServerResponse, body: string) => void {
  return (req, res, body) => {
    let parsed: Record<string, unknown> = {};
    try {
      const value: unknown = JSON.parse(body);
      if (isRecord(value)) parsed = value;
    } catch {
      // keep {}
    }
    options.onRequest?.({ method: req.method, url: req.url, body: parsed });

    const expectedPath = options.provider === 'ollama' ? '/api/chat' : '/v1/chat/completions';
    if (req.url !== expectedPath) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }

    const messages: unknown[] = Array.isArray(parsed.messages) ? (parsed.messages as unknown[]) : [];
    const userMessage = messages.find(
      (message): message is { role: string; content: string } =>
        isRecord(message) && message.role === 'user' && typeof message.content === 'string',
    );
    const text = userMessage?.content ?? '';
    const behavior = classifyBehavior(text);

    if (behavior === 'http500') {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('model crashed');
      return;
    }
    if (behavior === 'badjson') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{not json');
      return;
    }

    const respond = (): void => {
      if (res.destroyed || res.writableEnded) return;
      if (behavior === 'missing-content') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(options.provider === 'ollama' ? { message: {} } : { choices: [] }));
        return;
      }
      const content = `[zh-CN] ${text}`;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          options.provider === 'ollama'
            ? { message: { role: 'assistant', content } }
            : { choices: [{ message: { role: 'assistant', content } }] },
        ),
      );
    };

    if (behavior === 'slow') {
      setTimeout(respond, options.delayMs ?? 1000);
      return;
    }
    respond();
  };
}

function makeEngine(
  workerArgs: readonly string[],
  overrides: Partial<ConstructorParameters<typeof ProcessWorkerTranslationEngine>[0]> = {},
): ProcessWorkerTranslationEngine {
  return new ProcessWorkerTranslationEngine({
    command: process.execPath,
    args: [WORKER_PATH, ...workerArgs],
    modelId: 'local-llm-ja-zh',
    defaultSourceLang: 'ja',
    requestTimeoutMs: 4000,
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

/** Environment for direct worker spawns without ambient INFRAME_LOCAL_WORKER_* overrides. */
function cleanEnv(extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith('INFRAME_LOCAL_WORKER_')) env[key] = value;
  }
  return { ...env, ...extra };
}

interface WorkerRunResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runWorker(args: readonly string[], input = '', extraEnv: Readonly<Record<string, string>> = {}): Promise<WorkerRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER_PATH, ...args], {
      env: cleanEnv(extraEnv),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`worker did not exit within 8000ms; stdout=${stdout} stderr=${stderr}`));
    }, 8000);
    timer.unref?.();
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    child.stdin.on('error', () => {
      // EPIPE when the worker refuses its configuration and exits before reading stdin.
    });
    try {
      if (input.length > 0) child.stdin.write(input);
      child.stdin.end();
    } catch {
      // stdin already gone (early exit)
    }
  });
}

function parseFrames(stdout: string): Array<Record<string, unknown>> {
  const frames: Array<Record<string, unknown>> = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      assert.fail(`worker wrote a non-JSON line to stdout: ${trimmed}`);
    }
    assert.ok(isRecord(parsed), `expected JSON object frame, got ${trimmed}`);
    frames.push(parsed);
  }
  return frames;
}

function batchLine(id: string, items: readonly FastPathItem[]): string {
  return `${JSON.stringify({ id, type: 'translate_batch', modelId: 'local-llm-ja-zh', items })}\n`;
}

describe('@inframe/local-fast-path — bundled reference worker script', () => {
  it('ships the worker script as plain ESM next to the package sources', () => {
    assert.equal(existsSync(WORKER_PATH), true, `missing worker script at ${WORKER_PATH}`);
  });

  it('translates ja→zh-CN and en→zh-CN batches through ProcessWorkerTranslationEngine (ollama provider)', async () => {
    const seen: FakeProviderRequest[] = [];
    const server = await startServer(fakeProviderHandler({ provider: 'ollama', onRequest: (request) => seen.push(request) }));
    const diagnostics: string[] = [];
    const engine = makeEngine(['--provider', 'ollama', '--base-url', server.baseUrl, '--model', 'test-model'], {
      onDiagnostic: (line) => diagnostics.push(line),
    });
    try {
      const out = await engine.translateBatch([
        { id: 'a', text: 'おはよう', sourceLang: 'ja', targetLang: 'zh-CN', domainHint: 'game_dialogue' },
        { id: 'b', text: 'Start game', sourceLang: 'en', targetLang: 'zh-CN', domainHint: 'ui' },
        { id: 'c', text: 'おやすみ', targetLang: 'zh-CN' },
        { id: 'd', text: 'こんにちは {name}\nさようなら', sourceLang: 'ja', targetLang: 'zh-CN' },
      ]);
      assert.deepEqual([...out.entries()], [
        ['a', '[zh-CN] おはよう'],
        ['b', '[zh-CN] Start game'],
        ['c', '[zh-CN] おやすみ'],
        ['d', '[zh-CN] こんにちは {name}\nさようなら'],
      ]);
      assert.equal(typeof engine.pid, 'number');
      // Only a stderr diagnostic (ready line); no hello/ready frame on stdout.
      assert.equal(diagnostics.some((line) => line.includes('[stderr]') && line.includes('ready')), true);
      assert.equal(diagnostics.some((line) => line.includes('[stdout]')), false);

      assert.equal(seen.length, 4);
      for (const request of seen) {
        assert.equal(request.method, 'POST');
        assert.equal(request.url, '/api/chat');
        assert.equal(request.body.model, 'test-model');
        assert.equal(request.body.stream, false);
        assert.deepEqual(request.body.options, { temperature: 0 });
        const messages = request.body.messages as Array<{ role: string; content: string }>;
        assert.equal(messages.length, 2);
        assert.equal(messages[0]?.role, 'system');
        assert.equal(messages[1]?.role, 'user');
      }
      const first = seen[0]?.body.messages as Array<{ content: string }>;
      const second = seen[1]?.body.messages as Array<{ content: string }>;
      assert.equal(first[1]?.content, 'おはよう');
      assert.match(first[0]?.content ?? '', /Japanese/);
      assert.match(first[0]?.content ?? '', /Simplified Chinese/);
      assert.match(first[0]?.content ?? '', /placeholder/i);
      assert.match(first[0]?.content ?? '', /line break/i);
      assert.match(second[0]?.content ?? '', /English/);
      assert.equal(second[1]?.content, 'Start game');
    } finally {
      await engine.close();
      await server.close();
    }
  });

  it('translates over the llama-cpp / OpenAI-compatible /v1/chat/completions route', async () => {
    const seen: FakeProviderRequest[] = [];
    const server = await startServer(fakeProviderHandler({ provider: 'openai', onRequest: (request) => seen.push(request) }));
    // Also exercises the `--flag=value` spelling.
    const engine = makeEngine([`--provider=llama-cpp`, '--base-url', server.baseUrl, '--model', 'cli-model']);
    try {
      const out = await engine.translateBatch([
        { id: 'e1', text: 'Settings', sourceLang: 'en', targetLang: 'zh-CN', domainHint: 'ui' },
        { id: 'e2', text: '終了', sourceLang: 'ja', targetLang: 'zh-CN' },
      ]);
      assert.deepEqual([...out.entries()], [
        ['e1', '[zh-CN] Settings'],
        ['e2', '[zh-CN] 終了'],
      ]);
      assert.equal(seen.length, 2);
      for (const request of seen) {
        assert.equal(request.method, 'POST');
        assert.equal(request.url, '/v1/chat/completions');
        assert.equal(request.body.model, 'cli-model');
        assert.equal(request.body.temperature, 0);
        assert.equal(request.body.stream, false);
        const messages = request.body.messages as Array<{ role: string; content: string }>;
        assert.equal(messages.length, 2);
        assert.equal(messages[0]?.role, 'system');
        assert.equal(messages[1]?.role, 'user');
      }
      assert.equal((seen[0]?.body.messages as Array<{ content: string }>)[1]?.content, 'Settings');
    } finally {
      await engine.close();
      await server.close();
    }
  });

  it('rejects unsupported pairs with a typed worker error without killing the worker or calling the provider', async () => {
    const seen: FakeProviderRequest[] = [];
    const server = await startServer(fakeProviderHandler({ provider: 'ollama', onRequest: (request) => seen.push(request) }));
    const engine = makeEngine(['--provider', 'ollama', '--base-url', server.baseUrl, '--model', 'test-model'], {
      allowUnsupportedPairs: true,
    });
    try {
      const koErr = await expectLocalEngineError(
        engine.translateBatch([{ id: 'k', text: '안녕', sourceLang: 'ko', targetLang: 'zh-CN' }]),
        'LOCAL_ENGINE_WORKER_ERROR',
      );
      assert.equal(koErr.details.workerCode, 'UNSUPPORTED_PAIR');
      assert.match(koErr.message, /ko->zh-CN/);
      const wrongTarget = await expectLocalEngineError(
        engine.translateBatch([{ id: 't', text: 'おはよう', sourceLang: 'ja', targetLang: 'en' }]),
        'LOCAL_ENGINE_WORKER_ERROR',
      );
      assert.equal(wrongTarget.details.workerCode, 'UNSUPPORTED_PAIR');
      assert.match(wrongTarget.message, /ja->en/);
      assert.equal(seen.length, 0, 'unsupported pairs must not reach the provider');

      const ok = await engine.translateBatch([{ id: 'j', text: 'ありがとう', sourceLang: 'ja', targetLang: 'zh-CN' }]);
      assert.equal(ok.get('j'), '[zh-CN] ありがとう');
      assert.equal(seen.length, 1);
      assert.equal(typeof engine.pid, 'number');
    } finally {
      await engine.close();
      await server.close();
    }
  });

  it('maps provider HTTP 500, malformed payloads and timeouts to typed worker errors while surviving', async () => {
    const server = await startServer(fakeProviderHandler({ provider: 'ollama', delayMs: 1000 }));
    const engine = makeEngine(
      ['--provider', 'ollama', '--base-url', server.baseUrl, '--model', 'test-model', '--timeout-ms', '250'],
      { requestTimeoutMs: 4000 },
    );
    try {
      const httpErr = await expectLocalEngineError(
        engine.translateBatch([{ id: 'h', text: 'おはよう __http500__', sourceLang: 'ja', targetLang: 'zh-CN' }]),
        'LOCAL_ENGINE_WORKER_ERROR',
      );
      assert.equal(httpErr.details.workerCode, 'HTTP_ERROR');
      assert.match(httpErr.message, /HTTP 500/);
      assert.match(httpErr.message, /model crashed/);

      const badJsonErr = await expectLocalEngineError(
        engine.translateBatch([{ id: 'b', text: '__badjson__', sourceLang: 'en', targetLang: 'zh-CN' }]),
        'LOCAL_ENGINE_WORKER_ERROR',
      );
      assert.equal(badJsonErr.details.workerCode, 'INVALID_RESPONSE');
      assert.match(badJsonErr.message, /non-JSON/);

      const missingErr = await expectLocalEngineError(
        engine.translateBatch([{ id: 'm', text: '__empty__', sourceLang: 'en', targetLang: 'zh-CN' }]),
        'LOCAL_ENGINE_WORKER_ERROR',
      );
      assert.equal(missingErr.details.workerCode, 'INVALID_RESPONSE');
      assert.match(missingErr.message, /message\.content/);

      const timeoutErr = await expectLocalEngineError(
        engine.translateBatch([{ id: 's', text: '__slow__', sourceLang: 'ja', targetLang: 'zh-CN' }]),
        'LOCAL_ENGINE_WORKER_ERROR',
      );
      assert.equal(timeoutErr.details.workerCode, 'TIMEOUT');
      assert.match(timeoutErr.message, /250ms/);

      // The worker process is still the same and still serves valid work.
      const ok = await engine.translateBatch([
        { id: 'after1', text: 'こんにちは', sourceLang: 'ja', targetLang: 'zh-CN' },
        { id: 'after2', text: 'Continue', sourceLang: 'en', targetLang: 'zh-CN' },
      ]);
      assert.deepEqual([...ok.entries()], [
        ['after1', '[zh-CN] こんにちは'],
        ['after2', '[zh-CN] Continue'],
      ]);
      assert.equal(typeof engine.pid, 'number');
    } finally {
      await engine.close();
      await server.close();
    }
  });

  it('refuses provider redirects without contacting the redirect target and keeps serving', async () => {
    let targetRequests = 0;
    const target = await startServer((_req, res) => {
      targetRequests += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: { role: 'assistant', content: 'leaked' } }));
    });
    const redirector = await startServer((_req, res) => {
      res.writeHead(302, { Location: `${target.baseUrl}/api/chat` });
      res.end();
    });
    const engine = makeEngine(['--provider', 'ollama', '--base-url', redirector.baseUrl, '--model', 'test-model']);
    try {
      const err = await expectLocalEngineError(
        engine.translateBatch([{ id: 'r', text: 'おはよう', sourceLang: 'ja', targetLang: 'zh-CN' }]),
        'LOCAL_ENGINE_WORKER_ERROR',
      );
      assert.equal(err.details.workerCode, 'REDIRECT_FORBIDDEN');
      assert.match(err.message, /redirect/i);
      // Worker survives: a second request fails the same way instead of exiting.
      const again = await expectLocalEngineError(
        engine.translateBatch([{ id: 'r2', text: 'ありがとう', sourceLang: 'ja', targetLang: 'zh-CN' }]),
        'LOCAL_ENGINE_WORKER_ERROR',
      );
      assert.equal(again.details.workerCode, 'REDIRECT_FORBIDDEN');
      assert.equal(typeof engine.pid, 'number');
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(targetRequests, 0, 'redirect target must receive zero requests');
    } finally {
      await engine.close();
      await redirector.close();
      await target.close();
    }
  });

  it('refuses non-loopback base URLs at startup unless --allow-remote or the env override is set', async () => {
    for (const baseUrl of ['http://192.168.1.10:11434']) {
      const refused = await runWorker(['--provider', 'ollama', '--base-url', baseUrl, '--model', 'test-model']);
      assert.equal(refused.code, 2, `expected exit 2 for ${baseUrl}, stderr=${refused.stderr}`);
      assert.equal(refused.stdout, '');
      assert.match(refused.stderr, /non-loopback base URL/i);
      assert.match(refused.stderr, /--allow-remote/);
      assert.match(refused.stderr, /INFRAME_LOCAL_WORKER_ALLOW_REMOTE=1/);
    }

    // Missing model is rejected at startup too.
    const noModel = await runWorker(['--provider', 'ollama']);
    assert.equal(noModel.code, 2);
    assert.match(noModel.stderr, /Missing model/i);

    const request = batchLine('remote-1', [{ id: 'a', text: 'おはよう', sourceLang: 'ja', targetLang: 'zh-CN' }]);
    // 192.0.2.1 is TEST-NET-1 (unroutable); the worker must be allowed to try, fail per request, and stay alive.
    const flagAllowed = await runWorker(
      ['--provider', 'ollama', '--base-url', 'http://192.0.2.1:9', '--model', 'test-model', '--timeout-ms', '200', '--allow-remote'],
      request,
    );
    assert.equal(flagAllowed.code, 0, flagAllowed.stderr);
    const flagFrames = parseFrames(flagAllowed.stdout);
    assert.equal(flagFrames.length, 1);
    assert.equal(flagFrames[0]?.id, 'remote-1');
    assert.equal(flagFrames[0]?.type, 'error');
    assert.equal(['TIMEOUT', 'PROVIDER_UNAVAILABLE'].includes(String(flagFrames[0]?.code)), true, `unexpected code ${String(flagFrames[0]?.code)}`);
    assert.match(flagAllowed.stderr, /REMOTE\(allow-remote\)/);

    // Same opt-in through the environment (also exercises env-only provider configuration).
    const envAllowed = await runWorker(
      ['--provider', 'ollama', '--model', 'test-model', '--timeout-ms', '200'],
      request,
      { INFRAME_LOCAL_WORKER_ALLOW_REMOTE: '1', INFRAME_LOCAL_WORKER_BASE_URL: 'http://192.0.2.1:9' },
    );
    assert.equal(envAllowed.code, 0, envAllowed.stderr);
    const envFrames = parseFrames(envAllowed.stdout);
    assert.equal(envFrames.length, 1);
    assert.equal(envFrames[0]?.type, 'error');
  });

  it('handles pipelined requests in order over stdio, ignores blank/non-JSON lines and exits 0 on EOF', async () => {
    const seen: FakeProviderRequest[] = [];
    const server = await startServer(fakeProviderHandler({ provider: 'openai', onRequest: (request) => seen.push(request) }));
    try {
      const input = [
        '',
        batchLine('req-1', [
          { id: 'a', text: 'おはよう', sourceLang: 'ja', targetLang: 'zh-CN' },
          { id: 'b', text: 'ありがとう', sourceLang: 'ja', targetLang: 'zh-CN' },
        ]).trimEnd(),
        '   ',
        batchLine('req-2', [{ id: 'e', text: 'Start game', sourceLang: 'en', targetLang: 'zh-CN', domainHint: 'ui' }]).trimEnd(),
        batchLine('req-3', [{ id: 'k', text: '안녕', sourceLang: 'ko', targetLang: 'zh-CN' }]).trimEnd(),
        JSON.stringify({ id: 'req-4', type: 'something_else', items: [] }),
        // No sourceLang and no engine default => `auto->zh-CN`, which the worker must reject.
        batchLine('req-5', [{ id: 'auto', text: 'おやすみ', targetLang: 'zh-CN' }]).trimEnd(),
        'not json at all',
        '',
      ].join('\n');

      // Env-only configuration using the `openai` alias (same protocol as `llama-cpp`).
      const result = await runWorker([], input, {
        INFRAME_LOCAL_WORKER_PROVIDER: 'openai',
        INFRAME_LOCAL_WORKER_MODEL: 'env-model',
        INFRAME_LOCAL_WORKER_BASE_URL: server.baseUrl,
      });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.signal, null);
      assert.match(result.stderr, /ignoring non-JSON input line/);

      const frames = parseFrames(result.stdout);
      assert.deepEqual(
        frames.map((frame) => frame.id),
        ['req-1', 'req-2', 'req-3', 'req-4', 'req-5'],
        'responses must follow request ids in arrival order',
      );
      assert.deepEqual(frames[0], {
        id: 'req-1',
        type: 'result',
        translations: { a: '[zh-CN] おはよう', b: '[zh-CN] ありがとう' },
      });
      assert.deepEqual(frames[1], {
        id: 'req-2',
        type: 'result',
        translations: { e: '[zh-CN] Start game' },
      });
      assert.equal(frames[2]?.type, 'error');
      assert.equal(frames[2]?.code, 'UNSUPPORTED_PAIR');
      assert.match(String(frames[2]?.message), /ko->zh-CN/);
      assert.equal(frames[3]?.type, 'error');
      assert.equal(frames[3]?.code, 'INVALID_REQUEST');
      assert.match(String(frames[3]?.message), /something_else/);
      assert.equal(frames[4]?.type, 'error');
      assert.equal(frames[4]?.code, 'UNSUPPORTED_PAIR');
      assert.match(String(frames[4]?.message), /auto->zh-CN/);

      assert.equal(seen.length, 3);
      for (const request of seen) {
        assert.equal(request.url, '/v1/chat/completions');
        assert.equal(request.body.model, 'env-model');
      }
    } finally {
      await server.close();
    }
  });

  it('exits cleanly with code 0 when stdin closes while idle', async () => {
    const idle = await runWorker(['--provider', 'ollama', '--model', 'test-model']);
    assert.equal(idle.code, 0, idle.stderr);
    assert.equal(idle.signal, null);
    assert.equal(idle.stdout, '');
    assert.match(idle.stderr, /\[inframe-local-worker\] ready/);
  });
});
