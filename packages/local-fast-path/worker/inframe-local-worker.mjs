#!/usr/bin/env node
/**
 * inframe reference local translation worker (M1-3).
 *
 * Speaks the newline-delimited JSON stdio protocol of
 * `ProcessWorkerTranslationEngine` (packages/local-fast-path/src/engine.ts) and
 * proxies each batch item to a locally running OpenAI- / Ollama- / llama.cpp-
 * compatible HTTP server. No npm dependencies, no build step, Node >= 22.
 *
 * Security posture: the base URL must be loopback (127.0.0.1, localhost, ::1)
 * unless `--allow-remote` / `INFRAME_LOCAL_WORKER_ALLOW_REMOTE=1` is passed
 * explicitly, and redirects are never followed (`redirect: 'error'`).
 *
 * stdout is reserved for protocol frames. Logs go to stderr.
 */

import { createInterface } from 'node:readline';

const SUPPORTED_PAIRS = Object.freeze(['ja->zh-CN', 'en->zh-CN']);
const SUPPORTED_PAIR_SET = new Set(SUPPORTED_PAIRS);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const PROVIDER_ALIASES = new Map([
  ['ollama', 'ollama'],
  ['llama-cpp', 'openai'],
  ['llama_cpp', 'openai'],
  ['llamacpp', 'openai'],
  ['openai', 'openai'],
]);
const DEFAULT_PROVIDER = 'ollama';
const DEFAULT_BASE_URL = Object.freeze({
  ollama: 'http://127.0.0.1:11434',
  openai: 'http://127.0.0.1:8080',
});
const DEFAULT_TIMEOUT_MS = 8000;
const MAX_TIMEOUT_MS = 600000;

const USAGE = `inframe local translation worker — reference LLM proxy (M1-3)

Usage:
  node worker/inframe-local-worker.mjs [options]

Options:
  --provider <ollama|llama-cpp|openai>  Provider protocol (default: ollama; "openai" is an alias of llama-cpp)
  --model <name>                        Provider model name (required; e.g. qwen2.5:7b-instruct or a .gguf name)
  --base-url <url>                      Provider server root (default: http://127.0.0.1:11434 for ollama,
                                        http://127.0.0.1:8080 for llama-cpp/openai)
  --timeout-ms <n>                      Per-item provider request timeout in ms (default: ${DEFAULT_TIMEOUT_MS})
  --allow-remote                        Explicitly allow a non-loopback base URL (sends text off-machine)
  --help, -h                            Show this help

Environment fallbacks (CLI flags win):
  INFRAME_LOCAL_WORKER_PROVIDER         ollama | llama-cpp | openai
  INFRAME_LOCAL_WORKER_MODEL            model name
  INFRAME_LOCAL_WORKER_BASE_URL         provider server root
  INFRAME_LOCAL_WORKER_TIMEOUT_MS       per-item timeout in ms
  INFRAME_LOCAL_WORKER_ALLOW_REMOTE     "1" / "true" to allow a non-loopback base URL

Supported language pairs (fail closed): ${SUPPORTED_PAIRS.join(', ')}
Protocol: one JSON request per stdin line, one JSON response per stdout line:
  request:  {"id":"req-1","type":"translate_batch","modelId":"...","items":[{"id":"a","text":"...","sourceLang":"ja","targetLang":"zh-CN","domainHint":"ui"}]}
  result:   {"id":"req-1","type":"result","translations":{"a":"..."}}
  error:    {"id":"req-1","type":"error","code":"HTTP_ERROR","message":"..."}
`;

class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

class WorkerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'WorkerError';
    this.code = code;
  }
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readEnv(env, name) {
  const raw = env[name];
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseCli(argv, env) {
  const raw = {
    provider: readEnv(env, 'INFRAME_LOCAL_WORKER_PROVIDER') ?? DEFAULT_PROVIDER,
    model: readEnv(env, 'INFRAME_LOCAL_WORKER_MODEL'),
    baseUrl: readEnv(env, 'INFRAME_LOCAL_WORKER_BASE_URL'),
    timeoutMs: readEnv(env, 'INFRAME_LOCAL_WORKER_TIMEOUT_MS'),
  };
  const allowRemoteEnvRaw = (readEnv(env, 'INFRAME_LOCAL_WORKER_ALLOW_REMOTE') ?? '').toLowerCase();
  const allowRemoteEnv = allowRemoteEnvRaw === '1' || allowRemoteEnvRaw === 'true';
  let allowRemoteFlag = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== 'string' || !arg.startsWith('-')) {
      throw new ConfigError(`Unexpected positional argument "${String(arg)}"`);
    }
    let flag = arg;
    let inlineValue;
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      flag = arg.slice(0, eq);
      inlineValue = arg.slice(eq + 1);
    }
    const takeValue = () => {
      if (inlineValue !== undefined) return inlineValue;
      const next = argv[i + 1];
      if (next === undefined) throw new ConfigError(`Missing value for ${flag}`);
      i += 1;
      return next;
    };
    switch (flag) {
      case '--provider':
        raw.provider = takeValue();
        break;
      case '--model':
        raw.model = takeValue();
        break;
      case '--base-url':
        raw.baseUrl = takeValue();
        break;
      case '--timeout-ms':
        raw.timeoutMs = takeValue();
        break;
      case '--allow-remote': {
        if (inlineValue === undefined) {
          allowRemoteFlag = true;
        } else {
          const normalized = inlineValue.toLowerCase();
          if (normalized === '1' || normalized === 'true') allowRemoteFlag = true;
          else if (normalized === '0' || normalized === 'false') allowRemoteFlag = false;
          else throw new ConfigError(`--allow-remote expects 1/0/true/false, got "${inlineValue}"`);
        }
        break;
      }
      case '--help':
      case '-h':
        help = true;
        break;
      default:
        throw new ConfigError(`Unknown option "${flag}" (try --help)`);
    }
  }

  if (help) return { help: true };

  const providerKey = String(raw.provider ?? '').trim().toLowerCase();
  const provider = PROVIDER_ALIASES.get(providerKey);
  if (provider === undefined) {
    throw new ConfigError(`Unsupported provider "${String(raw.provider)}" (expected ollama, llama-cpp or openai)`);
  }

  const model = String(raw.model ?? '').trim();
  if (model.length === 0) {
    throw new ConfigError('Missing model: pass --model <name> or set INFRAME_LOCAL_WORKER_MODEL');
  }

  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (raw.timeoutMs !== undefined) {
    const timeoutText = String(raw.timeoutMs).trim();
    if (!/^\d+$/.test(timeoutText)) {
      throw new ConfigError(`Invalid timeout "${timeoutText}": expected a positive integer number of milliseconds`);
    }
    const parsed = Number(timeoutText);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_TIMEOUT_MS) {
      throw new ConfigError(`Timeout ${timeoutText}ms is out of range (1..${MAX_TIMEOUT_MS})`);
    }
    timeoutMs = parsed;
  }

  const baseUrlInput = raw.baseUrl ?? DEFAULT_BASE_URL[provider];
  let url;
  try {
    url = new URL(baseUrlInput);
  } catch {
    throw new ConfigError(`Invalid base URL "${baseUrlInput}"`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError(`Unsupported base URL protocol "${url.protocol}" (expected http: or https:)`);
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new ConfigError('Refusing base URL with embedded credentials');
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    throw new ConfigError('Refusing base URL with a query string or fragment');
  }
  const hostname = url.hostname.toLowerCase();
  const isLoopback = LOOPBACK_HOSTS.has(hostname);
  const allowRemote = allowRemoteFlag || allowRemoteEnv;
  if (!isLoopback && !allowRemote) {
    throw new ConfigError(
      `Refusing non-loopback base URL "${url.origin}" (host "${hostname}"): the local fast path must not send text off-machine by default. ` +
        'Pass --allow-remote or set INFRAME_LOCAL_WORKER_ALLOW_REMOTE=1 only if you explicitly trust that endpoint.',
    );
  }
  const pathname = url.pathname.replace(/\/+$/, '');
  const baseUrl = `${url.origin}${pathname}`;

  return {
    help: false,
    provider,
    providerLabel: providerKey,
    model,
    baseUrl,
    hostname,
    isLoopback,
    allowRemote,
    timeoutMs,
  };
}

function endpointFor(config) {
  if (config.provider === 'ollama') return `${config.baseUrl}/api/chat`;
  if (config.baseUrl.endsWith('/v1')) return `${config.baseUrl}/chat/completions`;
  return `${config.baseUrl}/v1/chat/completions`;
}

const PAIR_INSTRUCTIONS = Object.freeze({
  'ja->zh-CN': 'Translate the following Japanese text into Simplified Chinese (zh-CN).',
  'en->zh-CN': 'Translate the following English text into Simplified Chinese (zh-CN).',
});

const DOMAIN_INSTRUCTIONS = Object.freeze({
  ui: 'This is a short UI label; keep the translation concise and natural.',
  game_dialogue: 'This is game dialogue; preserve the speaker intent and tone.',
  paper: 'This is an academic paper excerpt; keep terminology precise and formal.',
  general: 'This is general text; keep the translation natural and faithful.',
});

/**
 * Deterministic system prompt: fixed instruction order, fixed wording, no
 * timestamps or random sampling, so identical input yields identical prompts.
 */
function buildSystemPrompt(pair, domainHint) {
  const lines = [
    PAIR_INSTRUCTIONS[pair] ?? 'Translate the following text into Simplified Chinese (zh-CN).',
    'Output ONLY the translation, with no explanations, notes, quotes or extra formatting.',
    'Preserve every line break exactly as in the source, and keep the same number of lines.',
    'Do not translate placeholder tokens or markup such as {name}, {0}, %s, %1$s, ${var}, <tag>, [[TOKEN]] or URLs; keep them in place inside the translated sentence.',
  ];
  const domainLine = domainHint === undefined ? undefined : DOMAIN_INSTRUCTIONS[domainHint];
  if (domainLine !== undefined) lines.push(domainLine);
  return lines.join('\n');
}

/** Undici reports `redirect: 'error'` rejections as `fetch failed` with a redirect cause. */
function isRedirectRejection(err) {
  const messages = [];
  let current = err;
  for (let depth = 0; depth < 5; depth += 1) {
    if (!(current instanceof Error)) break;
    messages.push(current.message);
    const cause = current.cause;
    if (cause instanceof Error) messages.push(cause.message);
    current = cause;
  }
  return messages.some((message) => /redirect/i.test(message));
}

async function postProviderJson(endpoint, body, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();

  try {
    let response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
        // A loopback service must never be able to bounce the request (and the
        // translated text) to another host.
        redirect: 'error',
      });
    } catch (err) {
      if (timedOut) {
        throw new WorkerError('TIMEOUT', `Provider did not respond within ${timeoutMs}ms`);
      }
      if (isRedirectRejection(err)) {
        throw new WorkerError('REDIRECT_FORBIDDEN', 'Provider attempted an HTTP redirect; refusing to follow');
      }
      const detail = err instanceof Error ? err.message : String(err);
      throw new WorkerError('PROVIDER_UNAVAILABLE', `Provider unreachable: ${detail}`);
    }

    if (response.redirected || response.type === 'opaqueredirect') {
      throw new WorkerError('REDIRECT_FORBIDDEN', 'Provider attempted an HTTP redirect; refusing to follow');
    }

    let rawText;
    try {
      rawText = await response.text();
    } catch (err) {
      if (timedOut) {
        throw new WorkerError('TIMEOUT', `Provider did not finish responding within ${timeoutMs}ms`);
      }
      const detail = err instanceof Error ? err.message : String(err);
      throw new WorkerError('PROVIDER_UNAVAILABLE', `Failed to read provider response: ${detail}`);
    }

    if (!response.ok) {
      const snippet = rawText.slice(0, 200).replace(/\s+/g, ' ').trim();
      throw new WorkerError(
        'HTTP_ERROR',
        `Provider returned HTTP ${response.status}${snippet.length > 0 ? `: ${snippet}` : ''}`,
      );
    }

    try {
      return JSON.parse(rawText);
    } catch {
      throw new WorkerError('INVALID_RESPONSE', 'Provider returned a non-JSON response body');
    }
  } finally {
    clearTimeout(timer);
  }
}

function extractProviderContent(provider, json) {
  if (!isRecord(json)) {
    throw new WorkerError('INVALID_RESPONSE', 'Provider returned a non-object JSON payload');
  }
  let content;
  if (provider === 'ollama') {
    const message = json.message;
    content = isRecord(message) ? message.content : undefined;
  } else {
    const choices = json.choices;
    const first = Array.isArray(choices) ? choices[0] : undefined;
    const message = isRecord(first) ? first.message : undefined;
    content = isRecord(message) ? message.content : undefined;
  }
  if (typeof content !== 'string') {
    const field = provider === 'ollama' ? '"message.content"' : '"choices[0].message.content"';
    throw new WorkerError('INVALID_RESPONSE', `Provider response is missing ${field}`);
  }
  return content;
}

function cleanOutput(content) {
  let out = content.trim();
  // Some chat models wrap the answer in a single markdown code fence.
  const fenced = /^```[A-Za-z0-9_-]*\r?\n([\s\S]*?)\r?\n```$/.exec(out);
  if (fenced !== null && typeof fenced[1] === 'string') {
    out = fenced[1].trim();
  }
  return out;
}

async function translateItem(config, endpoint, item) {
  const messages = [
    { role: 'system', content: buildSystemPrompt(item.pair, item.domainHint) },
    { role: 'user', content: item.text },
  ];
  const body =
    config.provider === 'ollama'
      ? { model: config.model, messages, stream: false, options: { temperature: 0 } }
      : { model: config.model, messages, temperature: 0, stream: false };

  const json = await postProviderJson(endpoint, body, config.timeoutMs);
  const cleaned = cleanOutput(extractProviderContent(config.provider, json));
  if (cleaned.length === 0 && item.text.trim().length > 0) {
    throw new WorkerError('INVALID_RESPONSE', `Provider returned an empty translation for item ${item.id}`);
  }
  return cleaned;
}

async function handleRequest(config, endpoint, requestId, request) {
  if (request.type !== 'translate_batch') {
    throw new WorkerError('INVALID_REQUEST', `Unsupported request type "${String(request.type)}" in ${requestId}`);
  }
  if (!Array.isArray(request.items)) {
    throw new WorkerError('INVALID_REQUEST', `Request ${requestId} is missing an "items" array`);
  }

  const items = [];
  for (const raw of request.items) {
    if (!isRecord(raw)) {
      throw new WorkerError('INVALID_REQUEST', `Request ${requestId} contains a non-object item`);
    }
    if (typeof raw.id !== 'string' || raw.id.length === 0) {
      throw new WorkerError('INVALID_REQUEST', `Request ${requestId} contains an item without a non-empty string "id"`);
    }
    if (typeof raw.text !== 'string') {
      throw new WorkerError('INVALID_REQUEST', `Item ${raw.id} in ${requestId} is missing a string "text"`);
    }
    if (typeof raw.targetLang !== 'string' || raw.targetLang.length === 0) {
      throw new WorkerError('INVALID_REQUEST', `Item ${raw.id} in ${requestId} is missing a non-empty string "targetLang"`);
    }
    const sourceLang = typeof raw.sourceLang === 'string' && raw.sourceLang.length > 0 ? raw.sourceLang : undefined;
    const pair = `${sourceLang ?? 'auto'}->${raw.targetLang}`;
    if (!SUPPORTED_PAIR_SET.has(pair)) {
      throw new WorkerError(
        'UNSUPPORTED_PAIR',
        `Unsupported translation pair "${pair}" (item ${raw.id}); supported pairs: ${SUPPORTED_PAIRS.join(', ')}`,
      );
    }
    items.push({
      id: raw.id,
      text: raw.text,
      pair,
      domainHint: typeof raw.domainHint === 'string' ? raw.domainHint : undefined,
    });
  }

  // Sequential per item: deterministic order, friendly to single-slot local servers.
  const translations = {};
  for (const item of items) {
    translations[item.id] = await translateItem(config, endpoint, item);
  }
  return translations;
}

function main() {
  let config;
  try {
    config = parseCli(process.argv.slice(2), process.env);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    process.stderr.write(`[inframe-local-worker] configuration error: ${err.message}\n`);
    process.exit(2);
  }

  if (config.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }

  const endpoint = endpointFor(config);

  process.stdout.on('error', (err) => {
    if (err instanceof Error && err.code === 'EPIPE') process.exit(0);
  });

  process.stderr.write(
    `[inframe-local-worker] ready provider=${config.provider} (${config.providerLabel}) endpoint=${endpoint} model=${config.model} ` +
      `network=${config.isLoopback ? 'loopback' : 'REMOTE(allow-remote)'} timeoutMs=${config.timeoutMs}\n`,
  );

  let inflight = 0;
  let inputClosed = false;
  let exiting = false;
  let nextSeq = 0;
  let nextEmitSeq = 0;
  const emitBuffer = new Map();

  const exitCleanly = () => {
    if (exiting) return;
    exiting = true;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      process.exit(0);
    };
    // Flush queued stdout writes before leaving. A ref'ed fallback timer keeps the
    // process alive only until the flush completes; provider keep-alive sockets
    // (undici) can otherwise delay the natural exit.
    try {
      process.stdout.write('', finish);
    } catch {
      finish();
      return;
    }
    const guard = setTimeout(finish, 1000);
    guard.unref?.();
  };

  const maybeExit = () => {
    if (inputClosed && inflight === 0) exitCleanly();
  };

  /** Writes frames strictly in request-arrival order while requests run concurrently. */
  const emitFrame = (seq, frame) => {
    emitBuffer.set(seq, `${JSON.stringify(frame)}\n`);
    while (emitBuffer.has(nextEmitSeq)) {
      const line = emitBuffer.get(nextEmitSeq);
      emitBuffer.delete(nextEmitSeq);
      nextEmitSeq += 1;
      if (line === undefined) continue;
      try {
        process.stdout.write(line);
      } catch (err) {
        if (err instanceof Error && err.code === 'EPIPE') process.exit(0);
        process.stderr.write(`[inframe-local-worker] failed to write response frame: ${String(err)}\n`);
      }
    }
  };

  const handleLine = (line) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;

    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      process.stderr.write('[inframe-local-worker] ignoring non-JSON input line\n');
      return;
    }
    if (!isRecord(parsed) || typeof parsed.id !== 'string' || parsed.id.length === 0) {
      process.stderr.write('[inframe-local-worker] ignoring input frame without a non-empty string "id"\n');
      return;
    }

    const requestId = parsed.id;
    const seq = nextSeq;
    nextSeq += 1;
    inflight += 1;

    handleRequest(config, endpoint, requestId, parsed)
      .then((translations) => {
        emitFrame(seq, { id: requestId, type: 'result', translations });
      })
      .catch((err) => {
        if (err instanceof WorkerError) {
          emitFrame(seq, { id: requestId, type: 'error', code: err.code, message: err.message });
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[inframe-local-worker] internal error on ${requestId}: ${message}\n`);
        emitFrame(seq, { id: requestId, type: 'error', code: 'INTERNAL_ERROR', message });
      })
      .finally(() => {
        inflight -= 1;
        maybeExit();
      });
  };

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', handleLine);
  rl.on('close', () => {
    inputClosed = true;
    maybeExit();
  });
  process.stdin.on('error', () => {
    inputClosed = true;
    maybeExit();
  });

  const onSignal = () => {
    process.exit(0);
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  process.on('unhandledRejection', (reason) => {
    const message = reason instanceof Error ? reason.message : String(reason);
    process.stderr.write(`[inframe-local-worker] unhandled rejection: ${message}\n`);
  });
}

main();
