/**
 * P3-1 local translation engines (roadmap).
 *
 * Two adapters around the same `LocalTranslationEngine` contract:
 * - `ProcessWorkerTranslationEngine`: NDJSON over stdio to any local worker
 *   (llama.cpp runner, ONNX Runtime, Python NMT).
 * - `HttpTranslationEngine`: batch endpoint that must bind to loopback, never
 *   follows redirects, so UI text never leaves the machine on the fast path.
 *
 * Both fail closed on unsupported language pairs instead of silently routing
 * text to a model that was never evaluated for that pair.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

export type FastPathDomainHint = 'ui' | 'game_dialogue' | 'paper' | 'general';

export interface FastPathItem {
  readonly id: string;
  readonly text: string;
  readonly sourceLang?: string;
  readonly targetLang: string;
  readonly domainHint?: FastPathDomainHint;
}

export interface LocalTranslationEngine {
  readonly modelId: string;
  translateBatch(items: readonly FastPathItem[]): Promise<Map<string, string>>;
}

/** Language pairs the bundled local fast-path is calibrated for (M1-3). */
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
  | 'LOCAL_ENGINE_REDIRECT_FORBIDDEN'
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
  readonly domainHint?: FastPathDomainHint;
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
 * runtime (llama.cpp batch runner, ONNX Runtime, Python NMT) without linking
 * native libraries into the Node process.
 */
export class ProcessWorkerTranslationEngine implements LocalTranslationEngine {
  readonly modelId: string;

  private child: ChildProcessWithoutNullStreams | undefined;
  private startingChild: ChildProcessWithoutNullStreams | undefined;
  private startPromise: Promise<ChildProcessWithoutNullStreams> | undefined;
  private cancelStart: ((err: LocalEngineError) => void) | undefined;
  private detachChild: (() => void) | undefined;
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

  /**
   * Idempotent shutdown: rejects in-flight requests and a pending startup with
   * `LOCAL_ENGINE_CLOSED`, closes stdin, sends SIGTERM and escalates to SIGKILL
   * after `graceMs`, awaits the child's exit and clears timers/listeners.
   */
  close(graceMs = 1000): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    const proc = this.child ?? this.startingChild;
    const cancelStart = this.cancelStart;
    const detach = this.detachChild;
    this.child = undefined;
    this.startingChild = undefined;
    this.startPromise = undefined;
    this.cancelStart = undefined;
    this.detachChild = undefined;
    detach?.();
    const closedErr = new LocalEngineError('LOCAL_ENGINE_CLOSED', 'ProcessWorkerTranslationEngine closed');
    cancelStart?.(closedErr);
    this.rejectAllPending(closedErr);
    this.closePromise = this.terminate(proc, graceMs);
    return this.closePromise;
  }

  private terminate(proc: ChildProcessWithoutNullStreams | undefined, graceMs: number): Promise<void> {
    if (!proc) return Promise.resolve();
    if (proc.exitCode !== null || proc.signalCode !== null) {
      try {
        proc.stdin.destroy();
        proc.stdout.destroy();
        proc.stderr.destroy();
      } catch {
        // streams already closed
      }
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let finished = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
      const onExit = (): void => done();
      const done = (): void => {
        if (finished) return;
        finished = true;
        if (killTimer !== undefined) clearTimeout(killTimer);
        if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
        proc.removeListener('exit', onExit);
        proc.removeListener('close', onExit);
        try {
          proc.stdin.destroy();
          proc.stdout.destroy();
          proc.stderr.destroy();
        } catch {
          // streams already closed
        }
        resolve();
      };
      proc.once('exit', onExit);
      proc.once('close', onExit);
      try {
        proc.stdin.end();
      } catch {
        // stdin already destroyed
      }
      try {
        proc.kill('SIGTERM');
      } catch {
        // already gone
      }
      killTimer = setTimeout(() => {
        killTimer = undefined;
        if (finished) return;
        if (proc.exitCode === null && proc.signalCode === null) {
          try {
            proc.kill('SIGKILL');
          } catch {
            // already gone
          }
          // Never hang close() if the platform fails to report an exit event.
          fallbackTimer = setTimeout(() => {
            fallbackTimer = undefined;
            done();
          }, 1000);
          fallbackTimer.unref?.();
        } else {
          done();
        }
      }, Math.max(0, graceMs));
      killTimer.unref?.();
    });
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
    if (this.closed) {
      return Promise.reject(new LocalEngineError('LOCAL_ENGINE_CLOSED', 'ProcessWorkerTranslationEngine has been closed'));
    }
    if (this.child) return Promise.resolve(this.child);
    if (this.startPromise) return this.startPromise;

    const { command, args = [], cwd, env } = this.options;
    const promise = new Promise<ChildProcessWithoutNullStreams>((resolve, reject) => {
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
        reject(
          new LocalEngineError('LOCAL_ENGINE_SPAWN_FAILED', `Failed to spawn worker "${command}": ${err instanceof Error ? err.message : String(err)}`, {
            command,
          }),
        );
        return;
      }

      this.startingChild = proc;
      // close() during startup settles the pending start deterministically.
      this.cancelStart = (err: LocalEngineError) => {
        if (settled) return;
        settled = true;
        this.cancelStart = undefined;
        if (this.startingChild === proc) this.startingChild = undefined;
        proc.removeListener('spawn', onSpawn);
        proc.removeListener('error', onSpawnError);
        reject(err);
      };

      const onSpawn = (): void => {
        if (settled) return;
        settled = true;
        this.cancelStart = undefined;
        if (this.startingChild === proc) this.startingChild = undefined;
        proc.removeListener('error', onSpawnError);
        if (this.closed) {
          reject(new LocalEngineError('LOCAL_ENGINE_CLOSED', 'ProcessWorkerTranslationEngine was closed while starting'));
          return;
        }
        this.child = proc;
        this.detachChild = this.attach(proc);
        resolve(proc);
      };

      const onSpawnError = (err: Error): void => {
        if (settled) return;
        settled = true;
        this.cancelStart = undefined;
        if (this.startingChild === proc) this.startingChild = undefined;
        proc.removeListener('spawn', onSpawn);
        reject(new LocalEngineError('LOCAL_ENGINE_SPAWN_FAILED', `Failed to spawn worker "${command}": ${err.message}`, { command }));
      };

      proc.once('spawn', onSpawn);
      proc.once('error', onSpawnError);
    });
    this.startPromise = promise;
    // Startup failures are not cached: clear the memoised promise on rejection.
    void promise.catch(() => {
      if (this.startPromise === promise) this.startPromise = undefined;
    });
    return promise;
  }

  private attach(proc: ChildProcessWithoutNullStreams): () => void {
    const onStdinError = (): void => {
      // EPIPE after worker exit is reported through the exit handler instead.
    };
    proc.stdin.on('error', onStdinError);

    const lines = createInterface({ input: proc.stdout });
    const stderr = createInterface({ input: proc.stderr });
    const onStdoutLine = (line: string): void => this.handleStdoutLine(proc, line);
    const onStderrLine = (line: string): void => this.emitDiagnostic(`[stderr] ${line}`);
    lines.on('line', onStdoutLine);
    stderr.on('line', onStderrLine);

    let detached = false;
    let detach: () => void = () => {};
    const onGone = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (this.child !== proc) return;
      this.child = undefined;
      this.startPromise = undefined;
      if (this.detachChild === detach) this.detachChild = undefined;
      detach();
      this.rejectAllPending(
        new LocalEngineError('LOCAL_ENGINE_PROCESS_EXITED', `Worker exited (code=${String(code)}, signal=${String(signal)})`, {
          code,
          signal,
        }),
      );
    };
    const onProcError = (): void => onGone(null, null);
    detach = (): void => {
      if (detached) return;
      detached = true;
      proc.removeListener('exit', onGone);
      proc.removeListener('error', onProcError);
      proc.stdin.removeListener('error', onStdinError);
      lines.removeListener('line', onStdoutLine);
      lines.close();
      stderr.removeListener('line', onStderrLine);
      stderr.close();
    };
    proc.once('exit', onGone);
    proc.once('error', onProcError);
    return detach;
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

/** Undici reports `redirect: 'error'` rejections as `TypeError: fetch failed` with a "redirect" cause. */
function isRedirectRejection(err: unknown): boolean {
  const messages: string[] = [];
  let current: unknown = err;
  for (let depth = 0; depth < 5; depth += 1) {
    if (!(current instanceof Error)) break;
    messages.push(current.message);
    const cause: unknown = (current as Error & { cause?: unknown }).cause;
    if (cause instanceof Error) {
      messages.push(cause.message);
    }
    current = cause;
  }
  return messages.some((message) => /redirect/i.test(message));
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
        // Never follow redirects: a loopback service must not be able to bounce the
        // request (and the translated text) to a remote host.
        redirect: 'error',
      }).catch((err: unknown) => {
        if (timedOut) {
          throw new LocalEngineError('LOCAL_ENGINE_TIMEOUT', `Translation endpoint did not answer within ${this.requestTimeoutMs}ms`, {
            endpoint: this.endpoint,
            timeoutMs: this.requestTimeoutMs,
          });
        }
        if (isRedirectRejection(err)) {
          throw new LocalEngineError('LOCAL_ENGINE_REDIRECT_FORBIDDEN', 'Translation endpoint attempted an HTTP redirect; refusing to follow', {
            endpoint: this.endpoint,
          });
        }
        throw new LocalEngineError('LOCAL_ENGINE_UNAVAILABLE', `Translation endpoint unreachable: ${err instanceof Error ? err.message : String(err)}`, {
          endpoint: this.endpoint,
        });
      });

      if (response.redirected || response.type === 'opaqueredirect') {
        throw new LocalEngineError('LOCAL_ENGINE_REDIRECT_FORBIDDEN', 'Translation endpoint attempted an HTTP redirect; refusing to follow', {
          endpoint: this.endpoint,
        });
      }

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
