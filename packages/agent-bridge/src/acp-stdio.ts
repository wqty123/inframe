/**
 * ACP v1 stdio client for `@inframe/agent-bridge`.
 *
 * Launches any Agent Client Protocol compliant agent as a child process and
 * drives it over newline-delimited JSON-RPC 2.0 on stdin/stdout (agent
 * diagnostics on stderr are forwarded to `onDiagnostic`, never parsed).
 *
 * Handshake: `initialize` → `session/new` (injects inframe's own MCP tool
 * server into `mcpServers` so the agent can call back into the host) →
 * `session/prompt` with streaming `session/update` notifications and
 * `session/request_permission` requests routed to a handler that fails closed
 * (cancels) when none is supplied.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { AcpMcpServerRegistration } from './acp.js';

export const ACP_PROTOCOL_VERSION = 1;

export type AcpEnvVariable = { readonly name: string; readonly value: string };

/** Wire shape of an MCP stdio server entry in ACP `session/new.mcpServers`. */
export type AcpMcpServerStdioParam = {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: readonly AcpEnvVariable[];
};

export type AcpInitializeResult = {
  readonly protocolVersion: number;
  readonly agentCapabilities?: Record<string, unknown>;
  readonly authMethods?: readonly unknown[];
  readonly agentInfo?: { readonly name: string; readonly version: string };
};

export type AcpNewSessionResult = { readonly sessionId: string };

export type AcpStopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled' | (string & {});

export type AcpSessionUpdateNotification = {
  readonly sessionId: string;
  readonly update: {
    readonly sessionUpdate: string;
    readonly content?: { readonly type?: string; readonly text?: string };
    readonly [key: string]: unknown;
  };
};

export type AcpPermissionOption = {
  readonly optionId: string;
  readonly name: string;
  readonly kind?: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | (string & {});
};

export type AcpPermissionRequest = {
  readonly sessionId: string;
  readonly toolCall?: unknown;
  readonly options: readonly AcpPermissionOption[];
};

/**
 * Returns the `optionId` to approve, or `null`/`undefined` to cancel.
 * When no handler is configured every permission request is cancelled.
 */
export type AcpPermissionHandler = (
  request: AcpPermissionRequest,
) => Promise<string | null | undefined> | string | null | undefined;

export type AcpStdioClientOptions = {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly clientInfo?: { readonly name: string; readonly version: string };
  readonly permissionHandler?: AcpPermissionHandler;
  readonly onSessionUpdate?: (notification: AcpSessionUpdateNotification) => void;
  readonly onDiagnostic?: (line: string) => void;
  /** Per-request timeout in ms; `0` disables. Default 60 000. */
  readonly requestTimeoutMs?: number;
};

export type AcpPromptResult = {
  readonly stopReason: AcpStopReason;
  /** Concatenated `agent_message_chunk` text for this prompt. */
  readonly text: string;
  readonly updates: readonly AcpSessionUpdateNotification[];
};

export type AcpPromptOptions = {
  readonly onText?: (delta: string) => void;
};

type PendingRequest = {
  readonly method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

export class AcpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'AcpRpcError';
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

/** Protocol/lifecycle error codes raised by {@link AcpStdioClient}. */
export type AcpErrorCode =
  | 'ACP_ALREADY_INITIALIZED'
  | 'ACP_NOT_INITIALIZED'
  | 'ACP_INVALID_RESPONSE'
  | 'ACP_CONNECTION_CLOSED'
  | 'ACP_PROCESS_EXITED'
  | 'ACP_REQUEST_TIMEOUT'
  | 'ACP_SPAWN_FAILED'
  | 'ACP_WRITE_FAILED';

/**
 * Error with a stable machine-readable `code` (message is prefixed with the
 * code, e.g. `ACP_NOT_INITIALIZED: ...`).
 */
export class AcpError extends Error {
  readonly code: AcpErrorCode;

  constructor(code: AcpErrorCode, detail?: string) {
    super(detail === undefined ? code : `${code}: ${detail}`);
    this.name = 'AcpError';
    this.code = code;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Converts inframe MCP registrations (env as a record) into the ACP wire shape
 * (`env` as an ordered list of `{ name, value }`).
 */
export function toAcpMcpServersParam(servers: readonly AcpMcpServerRegistration[]): AcpMcpServerStdioParam[] {
  return servers.map((server) => ({
    name: server.name,
    command: server.command,
    args: [...server.args],
    env: Object.entries(server.env ?? {})
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, value]) => ({ name, value })),
  }));
}

/** Builds the registration that makes an ACP agent launch inframe's MCP server. */
export function buildInframeMcpRegistration(
  mcpBinPath: string,
  options: { name?: string; nodePath?: string; permissionMode?: 'read_only' | 'confirm_writes' | 'full_access'; extraArgs?: readonly string[] } = {},
): AcpMcpServerRegistration {
  const args = [mcpBinPath, '--permission-mode', options.permissionMode ?? 'read_only', ...(options.extraArgs ?? [])];
  return {
    name: options.name ?? 'inframe',
    command: options.nodePath ?? 'node',
    args,
  };
}

const pickDefaultPermission: AcpPermissionHandler = () => {
  // Fail closed: without an explicit handler, never auto-approve anything.
  return null;
};

/**
 * Drives one ACP agent subprocess. Create with {@link AcpStdioClient.spawn},
 * which resolves once the process is running, then call {@link initialize}.
 */
export class AcpStdioClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly updateListeners = new Set<(n: AcpSessionUpdateNotification) => void>();
  private readonly permissionHandler: AcpPermissionHandler;
  private readonly requestTimeoutMs: number;
  private readonly clientInfo: { name: string; version: string };
  private nextId = 1;
  private initialized = false;
  private closed = false;
  private exited = false;
  private exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private readonly exitPromise: Promise<void>;
  private readonly flushStderrBuffer: () => void;
  private readonly rl: ReturnType<typeof createInterface>;

  private constructor(
    child: ChildProcessWithoutNullStreams,
    options: AcpStdioClientOptions,
  ) {
    this.child = child;
    this.permissionHandler = options.permissionHandler ?? pickDefaultPermission;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
    this.clientInfo = options.clientInfo ?? { name: 'inframe', version: '0.2.0-draft' };
    if (options.onSessionUpdate) this.updateListeners.add(options.onSessionUpdate);

    const onDiagnostic = options.onDiagnostic ?? (() => {});

    // Stateful stderr line buffering: chunks may split a line anywhere and may
    // contain several lines; only complete lines are forwarded immediately and
    // any trailing partial is flushed as a final line on stream end/exit/close.
    child.stderr.setEncoding('utf8');
    let stderrBuffer = '';
    const emitDiagnosticLine = (line: string): void => {
      if (line.trim().length > 0) onDiagnostic(line);
    };
    const flushStderrBuffer = (): void => {
      if (stderrBuffer.length === 0) return;
      const partial = stderrBuffer.replace(/\r$/, '');
      stderrBuffer = '';
      emitDiagnosticLine(partial);
    };
    this.flushStderrBuffer = flushStderrBuffer;
    child.stderr.on('data', (chunk: string) => {
      stderrBuffer += chunk;
      const lines = stderrBuffer.split(/\r?\n/);
      stderrBuffer = lines.pop() ?? '';
      for (const line of lines) emitDiagnosticLine(line);
    });
    child.stderr.on('end', flushStderrBuffer);

    this.exitPromise = new Promise<void>((resolve) => {
      const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (this.exited) return;
        this.exited = true;
        this.exitInfo = { code, signal };
        flushStderrBuffer();
        this.failAllPending(
          new AcpError('ACP_PROCESS_EXITED', `agent exited (code=${String(code)}, signal=${String(signal)})`),
        );
        resolve();
      };
      child.once('exit', finish);
      child.once('error', (err) => {
        onDiagnostic(`[acp] child error: ${err.message}`);
        finish(null, null);
      });
    });

    this.rl = createInterface({ input: child.stdout, crlfDelay: Infinity, terminal: false });
    this.rl.on('line', (line) => {
      this.onLine(line, onDiagnostic);
    });
    this.rl.on('close', () => {
      // Stream ended; wait for the exit event to settle pending requests.
    });
  }

  static spawn(options: AcpStdioClientOptions): Promise<AcpStdioClient> {
    return new Promise<AcpStdioClient>((resolve, reject) => {
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(options.command, [...(options.args ?? [])], {
          cwd: options.cwd,
          env: { ...process.env, ...(options.env ?? {}) },
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (err) {
        reject(new AcpError('ACP_SPAWN_FAILED', err instanceof Error ? err.message : String(err)));
        return;
      }

      const onError = (err: Error): void => {
        reject(new AcpError('ACP_SPAWN_FAILED', err.message));
      };
      child.once('error', onError);
      child.once('spawn', () => {
        child.off('error', onError);
        resolve(new AcpStdioClient(child, options));
      });
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get isClosed(): boolean {
    return this.closed || this.exited;
  }

  /** Adds a listener for `session/update` notifications; returns an unsubscribe fn. */
  onSessionUpdate(listener: (notification: AcpSessionUpdateNotification) => void): () => void {
    this.updateListeners.add(listener);
    return () => this.updateListeners.delete(listener);
  }

  /** ACP handshake. Resolves with the agent's initialize result. */
  async initialize(): Promise<AcpInitializeResult> {
    if (this.initialized) throw new AcpError('ACP_ALREADY_INITIALIZED');
    const result = await this.request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: this.clientInfo,
    });
    if (!isPlainObject(result) || typeof result.protocolVersion !== 'number') {
      throw new AcpError('ACP_INVALID_RESPONSE', 'initialize result is missing protocolVersion');
    }
    this.initialized = true;
    return result as AcpInitializeResult;
  }

  /**
   * Opens a session and passes inframe's MCP server registration (plus any
   * extra servers) so the agent can call back into the host.
   * Requires a successful {@link initialize} first; otherwise rejects with
   * `ACP_NOT_INITIALIZED` without writing anything to the agent.
   */
  async newSession(params: {
    readonly cwd: string;
    readonly mcpServers?: readonly AcpMcpServerRegistration[];
  }): Promise<AcpNewSessionResult> {
    if (!this.initialized) {
      throw new AcpError('ACP_NOT_INITIALIZED', 'session/new requires a successful initialize() first');
    }
    const result = await this.request('session/new', {
      cwd: params.cwd,
      mcpServers: toAcpMcpServersParam(params.mcpServers ?? []),
    });
    if (!isPlainObject(result) || typeof result.sessionId !== 'string' || result.sessionId.length === 0) {
      throw new AcpError('ACP_INVALID_RESPONSE', 'session/new result is missing sessionId');
    }
    return { sessionId: result.sessionId };
  }

  /** Sends one text prompt and resolves when the agent reports a stop reason. */
  async prompt(sessionId: string, text: string, opts: AcpPromptOptions = {}): Promise<AcpPromptResult> {
    const updates: AcpSessionUpdateNotification[] = [];
    let collected = '';
    const unsubscribe = this.onSessionUpdate((notification) => {
      if (notification.sessionId !== sessionId) return;
      updates.push(notification);
      const update = notification.update;
      if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string') {
        collected += update.content.text;
        opts.onText?.(update.content.text);
      }
    });
    try {
      const result = await this.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text }],
      });
      const stopReason =
        isPlainObject(result) && typeof result.stopReason === 'string' ? (result.stopReason as AcpStopReason) : 'end_turn';
      return { stopReason, text: collected, updates };
    } finally {
      unsubscribe();
    }
  }

  /** Asks the agent to cancel the in-flight prompt (notification, no response). */
  cancel(sessionId: string): void {
    this.sendNotification('session/cancel', { sessionId });
  }

  /** Sends an arbitrary JSON-RPC request to the agent. */
  request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (this.closed) return Promise.reject(new AcpError('ACP_CONNECTION_CLOSED'));
    if (this.exited) return Promise.reject(new AcpError('ACP_PROCESS_EXITED'));
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<unknown>((resolve, reject) => {
      const entry: PendingRequest = { method, resolve, reject };
      if (this.requestTimeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (this.pending.delete(id)) {
            reject(new AcpError('ACP_REQUEST_TIMEOUT', `${method} timed out after ${this.requestTimeoutMs}ms`));
          }
        }, this.requestTimeoutMs);
        entry.timer.unref?.();
      }
      this.pending.set(id, entry);
      this.writeFrame({ jsonrpc: '2.0', id, method, params });
    });
  }

  /**
   * Closes stdin, waits briefly for a clean exit, then terminates the child.
   * Idempotent; pending requests reject with `ACP_CONNECTION_CLOSED`.
   */
  async close(graceMs = 2_000): Promise<void> {
    if (this.closed) {
      await this.exitPromise;
      return;
    }
    this.closed = true;
    this.failAllPending(new AcpError('ACP_CONNECTION_CLOSED'));
    try {
      this.child.stdin.end();
    } catch {
      // already closed
    }
    if (!this.exited) {
      const timer = setTimeout(() => {
        if (!this.exited) this.child.kill();
      }, graceMs);
      timer.unref?.();
      await this.exitPromise;
      clearTimeout(timer);
    }
    this.flushStderrBuffer();
    this.rl.close();
  }

  // ------------------------------------------------------------- internals

  private writeFrame(message: Record<string, unknown>): void {
    if (this.closed) return;
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch (err) {
      this.failAllPending(new AcpError('ACP_WRITE_FAILED', err instanceof Error ? err.message : String(err)));
    }
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    if (this.closed || this.exited) return;
    this.writeFrame({ jsonrpc: '2.0', method, params });
  }

  private failAllPending(err: Error): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
  }

  private onLine(rawLine: string, onDiagnostic: (line: string) => void): void {
    const line = rawLine.trim();
    if (line.length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      onDiagnostic(`[acp] non-JSON line on stdout ignored: ${line.slice(0, 200)}`);
      return;
    }
    if (!isPlainObject(parsed)) {
      onDiagnostic('[acp] non-object frame on stdout ignored');
      return;
    }

    const hasMethod = typeof parsed.method === 'string';
    const hasId = parsed.id !== undefined && parsed.id !== null;

    // Response to one of our requests.
    if (!hasMethod && hasId && ('result' in parsed || 'error' in parsed)) {
      const entry = this.pending.get(parsed.id as number);
      if (!entry) return;
      this.pending.delete(parsed.id as number);
      if (entry.timer) clearTimeout(entry.timer);
      if ('error' in parsed && isPlainObject(parsed.error)) {
        const err = parsed.error;
        entry.reject(
          new AcpRpcError(
            typeof err.code === 'number' ? err.code : -32603,
            typeof err.message === 'string' ? err.message : 'ACP_RPC_ERROR',
            err.data,
          ),
        );
      } else {
        entry.resolve(parsed.result);
      }
      return;
    }

    if (hasMethod && !hasId) {
      const method = parsed.method as string;
      const params = isPlainObject(parsed.params) ? parsed.params : {};
      if (method === 'session/update') {
        const notification = params as unknown as AcpSessionUpdateNotification;
        if (typeof notification.sessionId === 'string' && isPlainObject(notification.update)) {
          for (const listener of [...this.updateListeners]) listener(notification);
        } else {
          onDiagnostic('[acp] malformed session/update ignored');
        }
      } else {
        onDiagnostic(`[acp] notification ${method}`);
      }
      return;
    }

    if (hasMethod && hasId) {
      // Agent → client request: must always be answered.
      const id = parsed.id as number | string;
      const method = parsed.method as string;
      const params = isPlainObject(parsed.params) ? parsed.params : {};
      void this.handleAgentRequest(id, method, params, onDiagnostic);
      return;
    }

    onDiagnostic('[acp] unrecognised frame ignored');
  }

  private async handleAgentRequest(
    id: number | string,
    method: string,
    params: Record<string, unknown>,
    onDiagnostic: (line: string) => void,
  ): Promise<void> {
    if (method !== 'session/request_permission') {
      this.writeFrame({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
      return;
    }

    const rawOptions = Array.isArray(params.options) ? params.options : [];
    const options: AcpPermissionOption[] = rawOptions
      .filter(isPlainObject)
      .filter((o) => typeof o.optionId === 'string')
      .map((o) => ({
        optionId: o.optionId as string,
        name: typeof o.name === 'string' ? o.name : String(o.optionId),
        ...(typeof o.kind === 'string' ? { kind: o.kind } : {}),
      }));
    const request: AcpPermissionRequest = {
      sessionId: typeof params.sessionId === 'string' ? params.sessionId : '',
      ...(params.toolCall === undefined ? {} : { toolCall: params.toolCall }),
      options,
    };

    let selected: string | null | undefined = null;
    try {
      selected = await this.permissionHandler(request);
    } catch (err) {
      onDiagnostic(`[acp] permission handler threw: ${err instanceof Error ? err.message : String(err)}`);
      selected = null;
    }

    if (typeof selected === 'string' && options.some((o) => o.optionId === selected)) {
      this.writeFrame({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'selected', optionId: selected } } });
    } else {
      // Unknown option ids and null/undefined are both treated as cancellation.
      this.writeFrame({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'cancelled' } } });
    }
  }
}
