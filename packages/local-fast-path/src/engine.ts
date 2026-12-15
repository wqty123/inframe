import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { FastPathItem, LocalTranslationEngine } from './index.js';

/**
 * Language pairs the bundled local fast-path is calibrated for (M1-3).
 * Anything else is rejected fail-closed instead of being silently routed to a
 * model that was never evaluated on that pair.
 */
export const SUPPORTED_LOCAL_PAIRS: readonly string[] = ['ja->zh-CN', 'en->zh-CN'];

export type LocalEngineErrorCode =
  | 'LOCAL_ENGINE_INVALID_OPTIONS'
  | 'LOCAL_ENGINE_UNSUPPORTED_PAIR'
  | 'LOCAL_ENGINE_SPAWN_FAILED'
  | 'LOCAL_ENGINE_TIMEOUT'
  | 'LOCAL_ENGINE_PROTOCOL_ERROR'
  | 'LOCAL_ENGINE_WORKER_ERROR'
  | 'LOCAL_ENGINE_PROCESS_EXITED'
  | 'LOCAL_ENGINE_CLOSED'
  | 'LOCAL_ENGINE_UNAVAILABLE'
  | 'LOCAL_ENGINE_HTTP_ERROR'
  | 'NON_LOOPBACK_ENGINE_ENDPOINT';

export class LocalEngineError extends Error {
  readonly code: LocalEngineErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: LocalEngineErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'LocalEngineError';
    this.code = code;
    this.details = details;
  }
}

export function languagePairKey(sourceLang: string | undefined, targetLang: string): string {
  return `${sourceLang ?? 'auto'}->${targetLang}`;
}

export function assertSupportedLanguagePair(sourceLang: string | undefined, targetLang: string): string {
  const pair = languagePairKey(sourceLang, targetLang);
  if (!SUPPORTED_LOCAL_PAIRS.includes(pair)) {
    throw new LocalEngineError(
      'LOCAL_ENGINE_UNSUPPORTED_PAIR',
      `Unsupported local translation pair "${pair}"; supported pairs: ${SUPPORTED_LOCAL_PAIRS.join(', ')}`,
      { pair, supportedPairs: [...SUPPORTED_LOCAL_PAIRS] },
    );
  }
  return pair;
}

/** Wire item sent to a local worker or local HTTP translation service. */
export interface LocalWorkerItem {
  readonly id: string;
  readonly text: string;
  readonly sourceLang: string | undefined;
  readonly targetLang: string;
  readonly domainHint?: FastPathItem['domainHint'];
}

/** Request frame written as a single JSON line to a local worker's stdin. */
export interface LocalWorkerBatchRequest {
  readonly id: string;
  readonly type: 'translate_batch';
  readonly modelId: string;
  readonly items: readonly LocalWorkerItem[];
}

interface PendingWorkerRequest {
  readonly itemIds: ReadonlySet<string>;
  readonly resolve: (translations: Map<string, string>) => void;
  readonly reject: (err: unknown) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface ProcessWorkerEngineOptions {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  /** Model identifier baked into the cache key; must change whenever the weights change. */
  readonly modelId: string;
  /** Applied to items that omit `sourceLang`. */
  readonly defaultSourceLang?: string;
  readonly requestTimeoutMs?: number;
  readonly allowUnsupportedPairs?: boolean;
  /** Non-JSON stdout lines, stderr lines and late/unknown responses are reported here. */
  readonly onDiagnostic?: (line: string) => void;
}

/**
 * Local NMT worker speaking newline-delimited JSON over stdio (one `translate_batch`
 * request per line, one `{ id, type: 'result', translations }` or
 * `{ id, type: 'error', code, message }` response per line). Wraps any local
 * runtime (llama.cpp server-style batch runner, ONNX Runtime, Python NMT) without
 * linking native libraries into the Node process.
 */
export class ProcessWorkerTranslationEngine implements LocalTranslationEngine {
  readonly modelId: string;

  private child: ChildProcessWithoutNullStreams | undefined;
  private startPromise: Promise<ChildProcessWithoutNullStreams> | undefined;
  private closePromise: Promise<void> | undefined;
  private closed = false;
  private nextRequestId = 0;
  private readonly pending = new Map<string, PendingWorkerRequest>();
  private readonly requestTimeoutMs: number;
  private readonly onDiagnostic: ((line: string) => void) | undefined;

  constructor(private readonly options: ProcessWorkerEngineOptions) {
    if (!options.command || !options.modelId) {
      throw new LocalEngineError('LOCAL_ENGINE_INVALID_OPTIONS', 'ProcessWorkerTranslationEngine requires non-empty command and modelId');
    }
    this.modelId = options.modelId;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.onDiagnostic = options.onDiagnostic;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  async translateBatch(items: readonly FastPathItem[]): Promise<Map<string, string>> {
    if (this.closed) {
      throw new LocalEngineError('LOCAL_ENGINE_CLOSED', 'ProcessWorkerTranslationEngine has been closed');
    }
    if (items.length === 0) return new Map();

    const prepared = this.prepareItems(items);
    const proc = await this.start();
    if (this.closed) {
      throw new LocalEngineError('LOCAL_ENGINE_CLOSED', 'ProcessWorkerTranslationEngine was closed while starting');
    }

    const requestId = `req-${(this.nextRequestId += 1)}`;
    const payload: LocalWorkerBatchRequest = {
      id: requestId,
      type: 'translate_batch',
      modelId: this.modelId,
      items: prepared.items,
    };

    return new Promise<Map<string, string>>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(requestId)) {
          reject(
            new LocalEngineError('LOCAL_ENGINE_TIMEOUT', `Worker did not answer request ${requestId} within ${this.requestTimeoutMs}ms`, {
              requestId,
              timeoutMs: this.requestTimeoutMs,
            }),
          );
        }
      }, this.requestTimeoutMs);
      timer.unref?.();
      this.pending.set(requestId, { itemIds: prepared.itemIds, resolve, reject, timer });

      try {
        proc.stdin.write(`${JSON.stringify(payload)}\n`);
      } catch (err) {
        this.rejectRequest(requestId, new LocalEngineError('LOCAL_ENGINE_PROCESS_EXITED', `Failed to write to worker stdin: ${String(err)}`));
      }
    });
  }

  /** Idempotent shutdown: closes stdin, escalates to SIGKILL after `graceMs`, rejects in-flight requests. */
  close(graceMs = 1000): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    const proc = this.child;
    this.child = undefined;
    this.startPromise = undefined;
    this.rejectAllPending(new LocalEngineError('LOCAL_ENGINE_CLOSED', 'ProcessWorkerTranslationEngine closed'));
    this.closePromise = new Promise<void>((resolve) => {
      if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
        resolve();
        return;
      }
      const killTimer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // already gone
        }
      }, graceMs);
      killTimer.unref?.();
      proc.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });
      try {
        proc.stdin.end();
      } catch {
        // stdin already destroyed
      }
    });
    return this.closePromise;
  }

  private prepareItems(items: readonly FastPathItem[]): { items: LocalWorkerItem[]; itemIds: Set<string> } {
    const defaultSourceLang = this.options.defaultSourceLang;
    const itemIds = new Set<string>();
    const out: LocalWorkerItem[] = [];
    for (const item of items) {
      const sourceLang = item.sourceLang ?? defaultSourceLang;
      if (!this.options.allowUnsupportedPairs) {
        assertSupportedLanguagePair(sourceLang, item.targetLang);
      }
      itemIds.add(item.id);
      out.push({
        id: item.id,
        text: item.text,
        sourceLang,
        targetLang: item.targetLang,
        ...(item.domainHint === undefined ? {} : { domainHint: item.domainHint }),
      });
    }
    return { items: out, itemIds };
  }

  private start(): Promise<ChildProcessWithoutNullStreams> {
    if (this.child) return Promise.resolve(this.child);
    if (this.startPromise) return this.startPromise;

    const { command, args = [], cwd, env } = this.options;
    this.startPromise = new Promise<ChildProcessWithoutNullStreams>((resolve, reject) => {
      let settled = false;
      let proc: ChildProcessWithoutNullStreams;
      try {
        proc = spawn(command, [...args], {
          cwd,
          env: { ...process.env, ...(env ?? {}) },
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (err) {
        this.startPromise = undefined;
        reject(
          new LocalEngineError('LOCAL_ENGINE_SPAWN_FAILED', `Failed to spawn worker "${command}": ${err instanceof Error ? err.message : String(err)}`, {
            command,
          }),
        );
        return;
      }

      proc.once('spawn', () => {
        settled = true;
        if (this.closed) {
          try {
            proc.kill();
          } catch {
            // ignore
          }
          resolve(proc);
          return;
        }
        this.child = proc;
        this.attach(proc);
        resolve(proc);
      });

      proc.once('error', (err) => {
        if (!settled) {
          settled = true;
          this.startPromise = undefined;
          reject(new LocalEngineError('LOCAL_ENGINE_SPAWN_FAILED', `Failed to spawn worker "${command}": ${err.message}`, { command }));
        }
      });
    });
    return this.startPromise;
  }

  private attach(proc: ChildProcessWithoutNullStreams): void {
    proc.stdin.on('error', () => {
      // EPIPE after worker exit is reported through the exit handler instead.
    });

    const stdout = createInterface({ input: proc.stdout });
    stdout.on('line', (line) => this.handleStdoutLine(proc, line));
    const stderr = createInterface({ input: proc.stderr });
    stderr.on('line', (line) => this.emitDiagnostic(`[stderr] ${line}`));

    const onGone = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (this.child !== proc) return;
      this.child = undefined;
      this.startPromise = undefined;
      this.rejectAllPending(
        new LocalEngineError('LOCAL_ENGINE_PROCESS_EXITED', `Worker exited (code=${String(code)}, signal=${String(signal)})`, {
          code,
          signal,
        }),
      );
    };
    proc.once('exit', onGone);
    proc.once('error', () => onGone(null, null));
  }

  private handleStdoutLine(proc: ChildProcessWithoutNullStreams, rawLine: string): void {
    if (this.child !== proc) return;
    const line = rawLine.trim();
    if (line.length === 0) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.emitDiagnostic(`[stdout] ${line}`);
      return;
    }
    if (typeof parsed !== 'object' || parsed === null) {
      this.emitDiagnostic(`[stdout] ${line}`);
      return;
    }
    const msg = parsed as Record<string, unknown>;
    const id = typeof msg.id === 'string' ? msg.id : undefined;
    if (id === undefined) {
      this.emitDiagnostic(`[stdout] ${line}`);
      return;
    }
    const pending = this.pending.get(id);
    if (!pending) {
      this.emitDiagnostic(`[stdout] response for unknown or timed-out request ${id}`);
      return;
    }
    clearTimeout(pending.timer);
    this.pending.delete(id);

    if (msg.type === 'error') {
      const workerCode = typeof msg.code === 'string' ? msg.code : 'UNKNOWN';
      const message = typeof msg.message === 'string' ? msg.message : 'worker reported an unspecified error';
      pending.reject(new LocalEngineError('LOCAL_ENGINE_WORKER_ERROR', message, { requestId: id, workerCode }));
      return;
    }
    const translations = msg.translations;
    if (typeof translations !== 'object' || translations === null || Array.isArray(translations)) {
      pending.reject(
        new LocalEngineError('LOCAL_ENGINE_PROTOCOL_ERROR', `Response ${id} is missing a "translations" object`, { requestId: id }),
      );
      return;
    }
    const out = new Map<string, string>();
    for (const [itemId, value] of Object.entries(translations as Record<string, unknown>)) {
      if (pending.itemIds.has(itemId) && typeof value === 'string') {
        out.set(itemId, value);
      }
    }
    pending.resolve(out);
  }

  private rejectRequest(requestId: string, err: LocalEngineError): void {
    const pending = this.pending.get(requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(requestId);
    pending.reject(err);
  }

  private rejectAllPending(err: LocalEngineError): void {
    const entries = [...this.pending.entries()];
    this.pending.clear();
    for (const [, pending] of entries) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
  }

  private emitDiagnostic(line: string): void {
    this.onDiagnostic?.(line);
  }
}

export interface HttpTranslationEngineOptions {
  /** Loopback-only batch endpoint, e.g. `http://127.0.0.1:8080/v1/translate/batch`. */
  readonly endpoint: string;
  readonly modelId: string;
  readonly defaultSourceLang?: string;
  readonly requestTimeoutMs?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly allowUnsupportedPairs?: boolean;
  readonly fetchImpl?: typeof fetch;
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}

/**
 * Talks to a local batch translation HTTP service (llama.cpp server, ONNX Runtime
 * serving wrapper, local NMT daemon). Only loopback endpoints are accepted so
 * translated text never leaves the machine on the fast path.
 */
export class HttpTranslationEngine implements LocalTranslationEngine {
  readonly modelId: string;
  readonly endpoint: string;

  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: HttpTranslationEngineOptions) {
    if (!options.modelId) {
      throw new LocalEngineError('LOCAL_ENGINE_INVALID_OPTIONS', 'HttpTranslationEngine requires a non-empty modelId');
    }
    let url: URL;
    try {
      url = new URL(options.endpoint);
    } catch {
      throw new LocalEngineError('LOCAL_ENGINE_INVALID_OPTIONS', `Invalid translation endpoint URL: ${options.endpoint}`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new LocalEngineError('LOCAL_ENGINE_INVALID_OPTIONS', `Unsupported endpoint protocol: ${url.protocol}`);
    }
    if (!isLoopbackHostname(url.hostname)) {
      throw new LocalEngineError('NON_LOOPBACK_ENGINE_ENDPOINT', `Refusing non-loopback translation endpoint host "${url.hostname}"`, {
        endpoint: options.endpoint,
        hostname: url.hostname,
      });
    }
    this.modelId = options.modelId;
    this.endpoint = options.endpoint;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async translateBatch(items: readonly FastPathItem[]): Promise<Map<string, string>> {
    if (items.length === 0) return new Map();
    const defaultSourceLang = this.options.defaultSourceLang;
    const wireItems: LocalWorkerItem[] = [];
    for (const item of items) {
      const sourceLang = item.sourceLang ?? defaultSourceLang;
      if (!this.options.allowUnsupportedPairs) {
        assertSupportedLanguagePair(sourceLang, item.targetLang);
      }
      wireItems.push({
        id: item.id,
        text: item.text,
        sourceLang,
        targetLang: item.targetLang,
        ...(item.domainHint === undefined ? {} : { domainHint: item.domainHint }),
      });
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.requestTimeoutMs);
    timer.unref?.();

    try {
      const response = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(this.options.headers ?? {}) },
        body: JSON.stringify({ modelId: this.modelId, items: wireItems }),
        signal: controller.signal,
      }).catch((err: unknown) => {
        if (timedOut) {
          throw new LocalEngineError('LOCAL_ENGINE_TIMEOUT', `Translation endpoint did not answer within ${this.requestTimeoutMs}ms`, {
            endpoint: this.endpoint,
            timeoutMs: this.requestTimeoutMs,
          });
        }
        throw new LocalEngineError('LOCAL_ENGINE_UNAVAILABLE', `Translation endpoint unreachable: ${err instanceof Error ? err.message : String(err)}`, {
          endpoint: this.endpoint,
        });
      });

      if (!response.ok) {
        const body = await response.text().catch(() => '');
        throw new LocalEngineError('LOCAL_ENGINE_HTTP_ERROR', `Translation endpoint returned HTTP ${response.status}`, {
          status: response.status,
          body: body.slice(0, 200),
        });
      }

      let json: unknown;
      try {
        json = await response.json();
      } catch {
        throw new LocalEngineError('LOCAL_ENGINE_PROTOCOL_ERROR', 'Translation endpoint returned invalid JSON', {
          endpoint: this.endpoint,
        });
      }
      const translations = typeof json === 'object' && json !== null ? (json as Record<string, unknown>).translations : undefined;
      if (typeof translations !== 'object' || translations === null || Array.isArray(translations)) {
        throw new LocalEngineError('LOCAL_ENGINE_PROTOCOL_ERROR', 'Translation endpoint response is missing a "translations" object', {
          endpoint: this.endpoint,
        });
      }

      const requestedIds = new Set(items.map((item) => item.id));
      const out = new Map<string, string>();
      for (const [itemId, value] of Object.entries(translations as Record<string, unknown>)) {
        if (requestedIds.has(itemId) && typeof value === 'string') {
          out.set(itemId, value);
        }
      }
      return out;
    } finally {
      clearTimeout(timer);
    }
  }
}
