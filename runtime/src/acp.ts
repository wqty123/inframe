import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Readable, Writable } from 'node:stream';
import type { PermissionMode } from './types.js';
import type { InframeMcpHttpServerHandle } from './mcp.js';
import { isStrictLoopbackHost } from './bridge.js';

/** ACP protocol version implemented by this client (Agent Client Protocol v1). */
export const ACP_PROTOCOL_VERSION = 1;

export const ACP_ERROR_CODES = {
  authRequired: -32000,
  sessionNotFound: -32002,
  invalidParams: -32602,
  methodNotFound: -32601,
  internalError: -32603,
  parseError: -32700,
  invalidRequest: -32600,
  requestCancelled: -32800,
} as const;

//#region Error model

export type AcpErrorCode =
  | 'ACP_NOT_CONNECTED'
  | 'ACP_NOT_INITIALIZED'
  | 'ACP_ALREADY_CONNECTED'
  | 'ACP_UNSUPPORTED_PROTOCOL_VERSION'
  | 'ACP_MCP_TRANSPORT_UNSUPPORTED'
  | 'ACP_REQUEST_TIMEOUT'
  | 'ACP_TRANSPORT_CLOSED'
  | 'ACP_INVALID_PARAMS'
  | 'ACP_PROTOCOL_ERROR'
  | 'ACP_RPC_ERROR';

export class AcpError extends Error {
  constructor(
    readonly code: AcpErrorCode,
    message: string,
    readonly rpcCode?: number,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'AcpError';
  }
}

//#endregion

//#region ACP v1 wire types

export type AcpJsonRpcId = string | number;

export interface AcpJsonRpcRequest {
  readonly jsonrpc: '2.0';
  readonly id: AcpJsonRpcId;
  readonly method: string;
  readonly params?: unknown;
}

export interface AcpJsonRpcNotification {
  readonly jsonrpc: '2.0';
  readonly method: string;
  readonly params?: unknown;
}

export interface AcpJsonRpcSuccess {
  readonly jsonrpc: '2.0';
  readonly id: AcpJsonRpcId;
  readonly result: unknown;
}

export interface AcpJsonRpcError {
  readonly jsonrpc: '2.0';
  readonly id: AcpJsonRpcId | null;
  readonly error: { readonly code: number; readonly message: string; readonly data?: unknown };
}

export type AcpJsonRpcMessage = AcpJsonRpcRequest | AcpJsonRpcNotification | AcpJsonRpcSuccess | AcpJsonRpcError;

export interface AcpImplementation {
  readonly name: string;
  readonly version: string;
}

/** ACP `EnvVariable` / `HttpHeader` entry: `{ name, value }`. */
export interface AcpEnvVariable {
  readonly name: string;
  readonly value: string;
}

/** ACP `McpServer` stdio variant (all agents MUST support stdio). */
export interface AcpMcpStdioServer {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: readonly AcpEnvVariable[];
}

/** ACP `McpServer` HTTP/SSE variant (optional capability negotiated in `initialize`). */
export interface AcpMcpHttpServer {
  readonly type: 'http' | 'sse';
  readonly name: string;
  readonly url: string;
  readonly headers: readonly AcpEnvVariable[];
}

export type AcpMcpServer = AcpMcpStdioServer | AcpMcpHttpServer;

export interface AcpClientCapabilities {
  readonly fs?: { readonly readTextFile: boolean; readonly writeTextFile: boolean };
  readonly terminal?: boolean;
}

export interface AcpAgentCapabilities {
  readonly loadSession?: boolean;
  readonly mcpCapabilities?: { readonly http?: boolean; readonly sse?: boolean };
  readonly promptCapabilities?: { readonly image?: boolean; readonly audio?: boolean; readonly embeddedContext?: boolean };
  readonly [key: string]: unknown;
}

export interface AcpInitializeRequest {
  readonly protocolVersion: number;
  readonly clientCapabilities: AcpClientCapabilities;
  readonly clientInfo?: AcpImplementation | null;
}

export interface AcpInitializeResult {
  readonly protocolVersion: number;
  readonly agentCapabilities?: AcpAgentCapabilities;
  readonly agentInfo?: AcpImplementation | null;
  readonly authMethods?: readonly unknown[];
  readonly [key: string]: unknown;
}

export interface AcpNewSessionRequest {
  readonly cwd: string;
  readonly mcpServers: readonly AcpMcpServer[];
  readonly additionalDirectories?: readonly string[];
}

export interface AcpNewSessionResult {
  readonly sessionId: string;
  readonly modes?: unknown;
  readonly configOptions?: unknown;
  readonly [key: string]: unknown;
}

export interface AcpTextContentBlock {
  readonly type: 'text';
  readonly text: string;
}

export interface AcpPromptRequest {
  readonly sessionId: string;
  readonly prompt: readonly AcpTextContentBlock[];
}

export interface AcpPromptResult {
  readonly stopReason: string;
}

export interface AcpSessionUpdateNotification {
  readonly sessionId: string;
  readonly update: { readonly sessionUpdate: string; readonly [key: string]: unknown };
}

export interface AcpReadTextFileRequest {
  readonly sessionId: string;
  readonly path: string;
  readonly line?: number | null;
  readonly limit?: number | null;
}

export interface AcpReadTextFileResponse {
  readonly content: string;
}

export interface AcpWriteTextFileRequest {
  readonly sessionId: string;
  readonly path: string;
  readonly content: string;
}

export type AcpPermissionOptionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | (string & {});

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly name: string;
  readonly kind: AcpPermissionOptionKind;
}

export interface AcpToolCallUpdate {
  readonly toolCallId: string;
  readonly [key: string]: unknown;
}

export interface AcpRequestPermissionRequest {
  readonly sessionId: string;
  readonly toolCall: AcpToolCallUpdate;
  readonly options: readonly AcpPermissionOption[];
}

export type AcpRequestPermissionOutcome =
  | { readonly outcome: 'selected'; readonly optionId: string }
  | { readonly outcome: 'cancelled' };

export interface AcpRequestPermissionResponse {
  readonly outcome: AcpRequestPermissionOutcome;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

//#endregion

//#region Transport abstraction

/**
 * Newline-delimited JSON-RPC transport as required by ACP v1 stdio:
 * UTF-8 JSON-RPC 2.0 frames separated by a single `\n`, with no embedded newlines.
 */
export interface AcpTransport {
  send(message: AcpJsonRpcMessage): void;
  onMessage(handler: (message: unknown) => void): void;
  onClose(handler: (error?: Error) => void): void;
  onDiagnostic(handler: (line: string) => void): void;
  close(): Promise<void>;
}

class LineFramer {
  private buffer = '';

  constructor(private readonly onLine: (line: string) => void) {}

  push(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const idx = this.buffer.indexOf('\n');
      if (idx === -1) break;
      let line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line.length > 0) this.onLine(line);
    }
  }
}

export interface AcpStreamTransportOptions {
  readonly input: Readable;
  readonly output: Writable;
  /** Invoked once when `close()` is called (e.g. to terminate a child process). */
  readonly close?: () => void | Promise<void>;
  readonly onDiagnostic?: (line: string) => void;
}

/** In-process / generic stream transport (used by tests and custom bindings). */
export class AcpStreamTransport implements AcpTransport {
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly framer: LineFramer;
  private readonly closeCallbacks: Array<() => void | Promise<void>> = [];
  private readonly diagnosticHandlers: Array<(line: string) => void> = [];
  private messageHandler: ((message: unknown) => void) | undefined;
  private closeHandler: ((error?: Error) => void) | undefined;
  private closed = false;
  private closeNotified = false;
  private closeCallbackRan = false;

  constructor(options: AcpStreamTransportOptions) {
    this.input = options.input;
    this.output = options.output;
    if (options.close) this.closeCallbacks.push(options.close);
    if (options.onDiagnostic) this.diagnosticHandlers.push(options.onDiagnostic);
    this.framer = new LineFramer((line) => this.handleLine(line));

    this.input.setEncoding('utf8');
    this.input.on('data', (chunk: string) => {
      this.framer.push(chunk);
    });
    this.input.on('end', () => this.handleUnderlyingClose());
    this.input.on('close', () => this.handleUnderlyingClose());
    this.input.on('error', (err: Error) => this.handleUnderlyingClose(err));
    this.output.on('error', (err: Error) => this.handleUnderlyingClose(err));
  }

  private emitDiagnostic(line: string): void {
    for (const handler of this.diagnosticHandlers) {
      try {
        handler(line);
      } catch {
        // diagnostics must never break transport framing
      }
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.emitDiagnostic(`[acp] ignored malformed JSON frame: ${line.slice(0, 200)}`);
      return;
    }
    this.messageHandler?.(parsed);
  }

  /**
   * Marks the transport closed because the underlying stream/process ended.
   * Safe to call multiple times; the close handler fires once.
   */
  handleUnderlyingClose(error?: Error): void {
    this.closed = true;
    if (this.closeNotified) return;
    this.closeNotified = true;
    this.closeHandler?.(error);
  }

  send(message: AcpJsonRpcMessage): void {
    if (this.closed || this.output.destroyed || this.output.writableEnded) {
      throw new AcpError('ACP_TRANSPORT_CLOSED', 'ACP transport is closed');
    }
    const frame = JSON.stringify(message);
    if (frame.includes('\n')) {
      throw new AcpError('ACP_PROTOCOL_ERROR', 'ACP frame must not contain embedded newlines');
    }
    this.output.write(`${frame}\n`);
  }

  onMessage(handler: (message: unknown) => void): void {
    this.messageHandler = handler;
  }

  onClose(handler: (error?: Error) => void): void {
    this.closeHandler = handler;
  }

  onDiagnostic(handler: (line: string) => void): void {
    this.diagnosticHandlers.push(handler);
  }

  async close(): Promise<void> {
    this.closed = true;
    if (!this.closeCallbackRan) {
      this.closeCallbackRan = true;
      try {
        this.output.end();
      } catch {
        // stream may already be ended/destroyed
      }
      for (const callback of this.closeCallbacks) {
        try {
          await callback();
        } catch {
          // best-effort teardown
        }
      }
    }
    this.handleUnderlyingClose();
  }
}

export interface AcpStdioTransportOptions {
  /** Executable to launch (absolute path recommended). Launched without a shell. */
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  /** How to treat the agent's stderr: `'pipe'` (default) forwards lines to diagnostics, `'ignore'` discards. */
  readonly stderr?: 'pipe' | 'ignore';
  readonly onDiagnostic?: (line: string) => void;
}

/**
 * Launches an ACP agent as a subprocess and speaks newline-delimited JSON-RPC over its
 * stdin/stdout. Agent stderr is forwarded line-by-line to diagnostics (never mixed with stdout).
 */
export class AcpProcessTransport implements AcpTransport {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly framer: LineFramer;
  private readonly diagnosticHandlers: Array<(line: string) => void> = [];
  private messageHandler: ((message: unknown) => void) | undefined;
  private closeHandler: ((error?: Error) => void) | undefined;
  private closed = false;
  private closeNotified = false;
  private closePromise: Promise<void> | null = null;
  private stderrBuffer = '';

  constructor(options: AcpStdioTransportOptions) {
    if (options.onDiagnostic) this.diagnosticHandlers.push(options.onDiagnostic);
    this.framer = new LineFramer((line) => this.handleLine(line));
    this.child = spawn(options.command, [...(options.args ?? [])], {
      cwd: options.cwd,
      env: { ...process.env, ...(options.env ?? {}) },
      stdio: ['pipe', 'pipe', options.stderr === 'ignore' ? 'ignore' : 'pipe'],
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;

    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => this.framer.push(chunk));
    this.child.stdout.on('end', () => this.closed = true);
    this.child.stdin.on('error', (err: Error) => this.emitDiagnostic(`[acp] stdin error: ${err.message}`));
    if (options.stderr !== 'ignore') {
      this.child.stderr.setEncoding('utf8');
      this.child.stderr.on('data', (chunk: string) => {
        this.stderrBuffer += chunk;
        for (;;) {
          const idx = this.stderrBuffer.indexOf('\n');
          if (idx === -1) break;
          let line = this.stderrBuffer.slice(0, idx);
          this.stderrBuffer = this.stderrBuffer.slice(idx + 1);
          if (line.endsWith('\r')) line = line.slice(0, -1);
          if (line.length > 0) this.emitDiagnostic(line);
        }
      });
    }
    this.child.once('error', (err: Error) => {
      this.handleUnderlyingClose(new AcpError('ACP_TRANSPORT_CLOSED', `Failed to launch ACP agent "${options.command}": ${err.message}`));
    });
    this.child.once('close', (code, signal) => {
      const suffix = signal ? ` signal ${signal}` : '';
      this.handleUnderlyingClose(
        code === 0 && !signal ? undefined : new AcpError('ACP_TRANSPORT_CLOSED', `ACP agent exited with code ${String(code)}${suffix}`),
      );
    });
  }

  private emitDiagnostic(line: string): void {
    for (const handler of this.diagnosticHandlers) {
      try {
        handler(line);
      } catch {
        // ignore diagnostic handler failures
      }
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.emitDiagnostic(`[acp] ignored malformed JSON frame from agent stdout: ${line.slice(0, 200)}`);
      return;
    }
    this.messageHandler?.(parsed);
  }

  private handleUnderlyingClose(error?: Error): void {
    this.closed = true;
    if (this.closeNotified) return;
    this.closeNotified = true;
    this.closeHandler?.(error);
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  send(message: AcpJsonRpcMessage): void {
    if (this.closed || this.child.stdin.destroyed || this.child.stdin.writableEnded) {
      throw new AcpError('ACP_TRANSPORT_CLOSED', 'ACP transport is closed');
    }
    const frame = JSON.stringify(message);
    if (frame.includes('\n')) {
      throw new AcpError('ACP_PROTOCOL_ERROR', 'ACP frame must not contain embedded newlines');
    }
    this.child.stdin.write(`${frame}\n`);
  }

  onMessage(handler: (message: unknown) => void): void {
    this.messageHandler = handler;
  }

  onClose(handler: (error?: Error) => void): void {
    this.closeHandler = handler;
  }

  onDiagnostic(handler: (line: string) => void): void {
    this.diagnosticHandlers.push(handler);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = (async () => {
      try {
        this.child.stdin.end();
      } catch {
        // ignore
      }
      if (this.child.exitCode === null && this.child.signalCode === null) {
        try {
          this.child.kill();
        } catch {
          // ignore
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            try {
              this.child.kill('SIGKILL');
            } catch {
              // ignore
            }
            resolve();
          }, 2000);
          this.child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      this.handleUnderlyingClose();
    })();
    return this.closePromise;
  }
}

export function createAcpStdioTransport(options: AcpStdioTransportOptions): AcpTransport {
  return new AcpProcessTransport(options);
}

//#endregion

//#region Inframe MCP config builders for ACP `session/new.mcpServers`

/** Absolute path to the compiled `inframe-mcp` stdio CLI shipped with `@inframe/runtime`. */
export function defaultInframeMcpCliPath(): string {
  return fileURLToPath(new URL('./mcp-stdio.js', import.meta.url));
}

export interface InframeAcpMcpStdioConfigOptions {
  /** Executable used to launch the CLI; defaults to the current Node binary (`process.execPath`). */
  readonly command?: string;
  /** Path to the compiled `mcp-stdio.js`; defaults to {@linkcode defaultInframeMcpCliPath}. */
  readonly cliPath?: string;
  readonly name?: string;
  /** Extra environment variables (passed as ACP `EnvVariable[]` entries). */
  readonly env?: Readonly<Record<string, string>>;
  /** Permission mode injected via `INFRAME_PERMISSION_MODE`; defaults to fail-closed `confirm_writes`. */
  readonly permissionMode?: PermissionMode;
}

/**
 * Builds the ACP stdio `McpServer` entry that lets a spawned ACP agent call back into
 * Inframe's own `inframe-mcp` server (`observe` / `paint` / `act` / `recall`).
 * ACP requires `env` to be an array of `{ name, value }` objects (not a map).
 */
export function buildInframeAcpMcpStdioConfig(options: InframeAcpMcpStdioConfigOptions = {}): AcpMcpStdioServer {
  const command = options.command ?? process.execPath;
  const cliPath = options.cliPath ?? defaultInframeMcpCliPath();
  if (typeof command !== 'string' || command.length === 0 || !isAbsolute(command)) {
    throw new AcpError('ACP_INVALID_PARAMS', 'Inframe MCP stdio command must be an absolute executable path');
  }
  if (typeof cliPath !== 'string' || cliPath.length === 0 || !isAbsolute(cliPath)) {
    throw new AcpError('ACP_INVALID_PARAMS', 'Inframe MCP CLI path must be absolute');
  }
  const merged: Record<string, string> = { ...(options.env ?? {}) };
  if (merged.INFRAME_PERMISSION_MODE === undefined) {
    merged.INFRAME_PERMISSION_MODE = options.permissionMode ?? 'confirm_writes';
  }
  const env: AcpEnvVariable[] = [];
  for (const [name, value] of Object.entries(merged)) env.push({ name, value });
  return {
    name: options.name ?? 'inframe',
    command,
    args: [cliPath],
    env,
  };
}

export interface InframeAcpMcpHttpConfigOptions {
  readonly name?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/**
 * Builds the ACP HTTP `McpServer` entry pointing at a running local
 * {@linkcode startInframeMcpHttpServer} endpoint. Only loopback URLs are accepted.
 */
export function buildInframeAcpMcpHttpConfig(
  server: InframeMcpHttpServerHandle,
  options: InframeAcpMcpHttpConfigOptions = {},
): AcpMcpHttpServer {
  let parsed: URL;
  try {
    parsed = new URL(server.url);
  } catch {
    throw new AcpError('ACP_INVALID_PARAMS', `Invalid MCP HTTP endpoint URL "${server.url}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AcpError('ACP_INVALID_PARAMS', `Unsupported MCP HTTP URL protocol "${parsed.protocol}"`);
  }
  if (!isStrictLoopbackHost(parsed.hostname) || !isStrictLoopbackHost(server.host)) {
    throw new AcpError('ACP_INVALID_PARAMS', `Refusing to advertise non-loopback MCP HTTP endpoint "${server.url}"`);
  }
  const headers: AcpEnvVariable[] = [];
  for (const [name, value] of Object.entries(options.headers ?? {})) headers.push({ name, value });
  return {
    type: 'http',
    name: options.name ?? 'inframe',
    url: server.url,
    headers,
  };
}

//#endregion

//#region ACP v1 client

export interface AcpClientOptions {
  readonly clientInfo?: AcpImplementation;
  /** Called for every `session/update` notification from the agent. */
  readonly onSessionUpdate?: (notification: AcpSessionUpdateNotification) => void;
  /** Optional client FS handler for agent `fs/read_text_file`; advertised only when provided. */
  readonly readTextFile?: (request: AcpReadTextFileRequest & { readonly line?: number | null; readonly limit?: number | null }) => Promise<string> | string;
  /** Optional client FS handler for agent `fs/write_text_file`; advertised only when provided. */
  readonly writeTextFile?: (request: AcpWriteTextFileRequest) => Promise<void> | void;
  /**
   * Optional handler for agent `session/request_permission`. When omitted, Inframe denies by
   * selecting the agent's reject option (fail-closed), falling back to `cancelled`.
   */
  readonly requestPermission?: (request: AcpRequestPermissionRequest) => Promise<AcpRequestPermissionOutcome> | AcpRequestPermissionOutcome;
  /** Receives diagnostics: agent stderr lines, malformed frames, handler failures. */
  readonly onDiagnostic?: (line: string) => void;
  /** Per-request timeout in milliseconds; defaults to 60_000. */
  readonly requestTimeoutMs?: number;
}

interface PendingRequest {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

class AcpRpcMethodError extends Error {
  constructor(
    readonly rpcCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'AcpRpcMethodError';
  }
}

function defaultDenyOutcome(options: readonly AcpPermissionOption[]): AcpRequestPermissionOutcome {
  const reject =
    options.find((option) => option.kind === 'reject_once') ??
    options.find((option) => option.kind === 'reject_always') ??
    options.find((option) => typeof option.kind === 'string' && option.kind.startsWith('reject'));
  if (reject) return { outcome: 'selected', optionId: reject.optionId };
  return { outcome: 'cancelled' };
}

function isValidOutcome(outcome: unknown, options: readonly AcpPermissionOption[]): outcome is AcpRequestPermissionOutcome {
  if (!isRecord(outcome)) return false;
  if (outcome.outcome === 'cancelled') return true;
  if (outcome.outcome === 'selected' && typeof outcome.optionId === 'string') {
    return options.some((option) => option.optionId === outcome.optionId);
  }
  return false;
}

/**
 * Minimal, spec-conformant ACP v1 **client** for the Inframe handoff:
 *
 * - `initialize` (protocolVersion 1, fs capabilities advertised only when handlers are provided)
 * - `session/new` injecting Inframe's own MCP server into `mcpServers`
 * - `session/prompt` with streaming `session/update` callbacks
 * - `session/cancel` (pending permission requests are answered `cancelled`)
 * - Agent→client requests: `fs/read_text_file`, `fs/write_text_file`, `session/request_permission`
 *   (fail-closed deny by default), unknown methods answered `-32601`.
 */
export class AcpClient {
  private readonly options: AcpClientOptions;
  private transport: AcpTransport | null = null;
  private state: 'idle' | 'ready' | 'closing' | 'closed' = 'idle';
  private nextId = 1;
  private readonly pending = new Map<AcpJsonRpcId, PendingRequest>();
  private initializeResult: AcpInitializeResult | null = null;
  private readonly cancelling = new Set<string>();
  private readonly cancelWaiters = new Map<string, Set<() => void>>();
  private closePromise: Promise<void> | null = null;

  constructor(options: AcpClientOptions = {}) {
    this.options = options;
  }

  getAgentCapabilities(): AcpAgentCapabilities | undefined {
    return this.initializeResult?.agentCapabilities;
  }

  getInitializeResult(): AcpInitializeResult | null {
    return this.initializeResult;
  }

  async connect(transport: AcpTransport): Promise<void> {
    if (this.transport || this.state !== 'idle') {
      throw new AcpError('ACP_ALREADY_CONNECTED', 'AcpClient is already connected');
    }
    this.transport = transport;
    this.state = 'ready';
    transport.onMessage((message) => this.handleIncoming(message));
    transport.onClose((error) => this.handleTransportClosed(error));
    if (this.options.onDiagnostic) {
      const handler = this.options.onDiagnostic;
      transport.onDiagnostic((line) => handler(line));
    }
  }

  private diagnostic(line: string): void {
    try {
      this.options.onDiagnostic?.(line);
    } catch {
      // diagnostic callbacks must never destabilize the protocol loop
    }
  }

  private requireTransport(): AcpTransport {
    if (!this.transport || this.state !== 'ready') {
      throw new AcpError('ACP_NOT_CONNECTED', 'AcpClient is not connected');
    }
    return this.transport;
  }

  private requireInitialized(): AcpInitializeResult {
    this.requireTransport();
    if (!this.initializeResult) {
      throw new AcpError('ACP_NOT_INITIALIZED', 'ACP client has not completed initialize()');
    }
    return this.initializeResult;
  }

  private request<T>(method: string, params: unknown): Promise<T> {
    let transport: AcpTransport;
    try {
      transport = this.requireTransport();
    } catch (err) {
      return Promise.reject(err);
    }
    const id = this.nextId;
    this.nextId += 1;
    const timeoutMs = this.options.requestTimeoutMs ?? 60_000;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new AcpError('ACP_REQUEST_TIMEOUT', `ACP request "${method}" timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      try {
        transport.send({ jsonrpc: '2.0', id, method, params: params ?? {} });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(
          err instanceof AcpError
            ? err
            : new AcpError('ACP_TRANSPORT_CLOSED', `Failed to send ACP request "${method}": ${err instanceof Error ? err.message : String(err)}`),
        );
      }
    });
  }

  private notify(method: string, params: unknown): void {
    const transport = this.requireTransport();
    transport.send({ jsonrpc: '2.0', method, params: params ?? {} });
  }

  private sendResult(id: AcpJsonRpcId, result: unknown): void {
    if (!this.transport || this.state !== 'ready') return;
    try {
      this.transport.send({ jsonrpc: '2.0', id, result });
    } catch (err) {
      this.diagnostic(`[acp] failed to send response for request ${String(id)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private sendErrorResponse(id: AcpJsonRpcId, code: number, message: string, data?: unknown): void {
    if (!this.transport || this.state !== 'ready') return;
    try {
      this.transport.send({
        jsonrpc: '2.0',
        id,
        error: { code, message, ...(data !== undefined ? { data } : {}) },
      });
    } catch (err) {
      this.diagnostic(`[acp] failed to send error for request ${String(id)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private handleIncoming(raw: unknown): void {
    if (!isRecord(raw) || raw.jsonrpc !== '2.0') {
      this.diagnostic('[acp] ignored non-JSON-RPC frame from agent');
      return;
    }
    const method = raw.method;
    const hasId = 'id' in raw && raw.id !== undefined && raw.id !== null;
    if (typeof method === 'string') {
      if (hasId) {
        const id = raw.id as AcpJsonRpcId;
        void this.handleAgentRequest(id, method, raw.params);
      } else {
        this.handleNotification(method, raw.params);
      }
      return;
    }
    if (!hasId) return;
    const id = raw.id as AcpJsonRpcId;
    const entry = this.pending.get(id);
    if (!entry) return; // response for an already timed-out/cancelled request
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (isRecord(raw.error)) {
      const code = typeof raw.error.code === 'number' ? raw.error.code : ACP_ERROR_CODES.internalError;
      const message = typeof raw.error.message === 'string' ? raw.error.message : 'Unknown ACP error';
      entry.reject(new AcpError('ACP_RPC_ERROR', `ACP request "${entry.method}" failed (${code}): ${message}`, code, raw.error.data));
    } else if ('result' in raw) {
      entry.resolve(raw.result);
    } else {
      entry.reject(new AcpError('ACP_PROTOCOL_ERROR', `Malformed ACP response for "${entry.method}"`));
    }
  }

  private handleNotification(method: string, params: unknown): void {
    if (method === 'session/update') {
      if (!isRecord(params) || typeof params.sessionId !== 'string' || !isRecord(params.update)) {
        this.diagnostic('[acp] ignored malformed session/update notification');
        return;
      }
      try {
        this.options.onSessionUpdate?.(params as unknown as AcpSessionUpdateNotification);
      } catch (err) {
        this.diagnostic(`[acp] onSessionUpdate handler threw: ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }
    if (method === '$/cancel_request') return;
    this.diagnostic(`[acp] ignored notification method "${method}"`);
  }

  private async handleAgentRequest(id: AcpJsonRpcId, method: string, params: unknown): Promise<void> {
    try {
      let result: unknown;
      switch (method) {
        case 'fs/read_text_file': {
          if (typeof this.options.readTextFile !== 'function') {
            throw new AcpRpcMethodError(ACP_ERROR_CODES.methodNotFound, `Method not supported: ${method}`);
          }
          if (!isRecord(params) || typeof params.sessionId !== 'string' || typeof params.path !== 'string') {
            throw new AcpRpcMethodError(ACP_ERROR_CODES.invalidParams, 'fs/read_text_file requires sessionId and path');
          }
          const content = await this.options.readTextFile(params as unknown as AcpReadTextFileRequest);
          result = { content } satisfies AcpReadTextFileResponse;
          break;
        }
        case 'fs/write_text_file': {
          if (typeof this.options.writeTextFile !== 'function') {
            throw new AcpRpcMethodError(ACP_ERROR_CODES.methodNotFound, `Method not supported: ${method}`);
          }
          if (
            !isRecord(params) ||
            typeof params.sessionId !== 'string' ||
            typeof params.path !== 'string' ||
            typeof params.content !== 'string'
          ) {
            throw new AcpRpcMethodError(ACP_ERROR_CODES.invalidParams, 'fs/write_text_file requires sessionId, path and content');
          }
          await this.options.writeTextFile(params as unknown as AcpWriteTextFileRequest);
          result = {};
          break;
        }
        case 'session/request_permission': {
          if (!isRecord(params) || typeof params.sessionId !== 'string' || !Array.isArray(params.options)) {
            throw new AcpRpcMethodError(ACP_ERROR_CODES.invalidParams, 'session/request_permission requires sessionId and options');
          }
          const req = params as unknown as AcpRequestPermissionRequest;
          const outcome = await this.resolvePermission(req);
          result = { outcome } satisfies AcpRequestPermissionResponse;
          break;
        }
        default:
          throw new AcpRpcMethodError(ACP_ERROR_CODES.methodNotFound, `Method not found: ${method}`);
      }
      this.sendResult(id, result);
    } catch (err) {
      if (err instanceof AcpRpcMethodError) {
        this.sendErrorResponse(id, err.rpcCode, err.message);
      } else {
        this.sendErrorResponse(id, ACP_ERROR_CODES.internalError, `Client handler failed for "${method}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private async resolvePermission(req: AcpRequestPermissionRequest): Promise<AcpRequestPermissionOutcome> {
    if (this.cancelling.has(req.sessionId)) return { outcome: 'cancelled' };
    if (typeof this.options.requestPermission !== 'function') {
      return defaultDenyOutcome(req.options);
    }
    const handler = this.options.requestPermission;
    const raced = await this.raceWithCancel(req.sessionId, Promise.resolve().then(() => handler(req)));
    if (raced.cancelled) return { outcome: 'cancelled' };
    if (!isValidOutcome(raced.value, req.options)) {
      this.diagnostic('[acp] requestPermission handler returned an invalid/unlisted outcome; denying');
      return defaultDenyOutcome(req.options);
    }
    return raced.value;
  }

  private addCancelWaiter(sessionId: string, waiter: () => void): void {
    let set = this.cancelWaiters.get(sessionId);
    if (!set) {
      set = new Set();
      this.cancelWaiters.set(sessionId, set);
    }
    set.add(waiter);
  }

  private removeCancelWaiter(sessionId: string, waiter: () => void): void {
    const set = this.cancelWaiters.get(sessionId);
    if (!set) return;
    set.delete(waiter);
    if (set.size === 0) this.cancelWaiters.delete(sessionId);
  }

  private raceWithCancel<T>(
    sessionId: string,
    work: Promise<T>,
  ): Promise<{ cancelled: true } | { cancelled: false; value: T }> {
    if (this.cancelling.has(sessionId)) return Promise.resolve({ cancelled: true });
    return new Promise((resolve, reject) => {
      let settled = false;
      const waiter = () => {
        if (settled) return;
        settled = true;
        resolve({ cancelled: true });
      };
      this.addCancelWaiter(sessionId, waiter);
      work.then(
        (value) => {
          if (settled) return;
          settled = true;
          this.removeCancelWaiter(sessionId, waiter);
          if (this.cancelling.has(sessionId)) resolve({ cancelled: true });
          else resolve({ cancelled: false, value });
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          this.removeCancelWaiter(sessionId, waiter);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }

  private handleTransportClosed(error?: Error): void {
    if (this.state === 'ready') this.state = 'closed';
    else if (this.state === 'idle' || this.state === 'closing') this.state = 'closed';
    const reason = error?.message ? `: ${error.message}` : '';
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new AcpError('ACP_TRANSPORT_CLOSED', `ACP transport closed before "${entry.method}" completed${reason}`));
    }
    this.pending.clear();
    for (const [sessionId, waiters] of this.cancelWaiters.entries()) {
      for (const waiter of [...waiters]) waiter();
      this.cancelWaiters.delete(sessionId);
    }
  }

  /** Performs the ACP v1 `initialize` handshake and negotiates protocolVersion 1. */
  async initialize(): Promise<AcpInitializeResult> {
    this.requireTransport();
    if (this.initializeResult) {
      throw new AcpError('ACP_PROTOCOL_ERROR', 'ACP client is already initialized');
    }
    const clientCapabilities: AcpClientCapabilities = {
      fs: {
        readTextFile: typeof this.options.readTextFile === 'function',
        writeTextFile: typeof this.options.writeTextFile === 'function',
      },
      terminal: false,
    };
    const request: AcpInitializeRequest = {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities,
      clientInfo: this.options.clientInfo ?? { name: 'inframe', version: '2.0.0' },
    };
    const result = await this.request<unknown>('initialize', request);
    if (!isRecord(result) || typeof result.protocolVersion !== 'number') {
      await this.close();
      throw new AcpError('ACP_PROTOCOL_ERROR', 'Agent returned a malformed initialize response');
    }
    if (result.protocolVersion !== ACP_PROTOCOL_VERSION) {
      await this.close();
      throw new AcpError(
        'ACP_UNSUPPORTED_PROTOCOL_VERSION',
        `Agent negotiated unsupported ACP protocolVersion ${result.protocolVersion}; only v${ACP_PROTOCOL_VERSION} is supported`,
      );
    }
    this.initializeResult = result as unknown as AcpInitializeResult;
    return this.initializeResult;
  }

  /**
   * Calls `session/new`, passing Inframe's MCP server configuration in `mcpServers`.
   * HTTP/SSE entries are only sent when the agent advertised the matching capability.
   */
  async newSession(request: AcpNewSessionRequest): Promise<AcpNewSessionResult> {
    const init = this.requireInitialized();
    if (!isRecord(request) || typeof request.cwd !== 'string' || request.cwd.length === 0 || !isAbsolute(request.cwd)) {
      throw new AcpError('ACP_INVALID_PARAMS', 'session/new requires an absolute cwd');
    }
    if (!Array.isArray(request.mcpServers)) {
      throw new AcpError('ACP_INVALID_PARAMS', 'session/new requires an mcpServers array');
    }
    const mcpCaps = init.agentCapabilities?.mcpCapabilities;
    const normalized: AcpMcpServer[] = [];
    const rawServers: readonly unknown[] = request.mcpServers;
    for (const rawServer of rawServers) {
      if (!isRecord(rawServer) || typeof rawServer.name !== 'string' || rawServer.name.length === 0) {
        throw new AcpError('ACP_INVALID_PARAMS', 'Each ACP mcpServers entry requires a non-empty name');
      }
      const name = rawServer.name;
      if (rawServer.type === 'http' || rawServer.type === 'sse') {
        const transportType = rawServer.type;
        if (typeof rawServer.url !== 'string' || rawServer.url.length === 0) {
          throw new AcpError('ACP_INVALID_PARAMS', `MCP ${transportType} server "${name}" requires a url`);
        }
        if (mcpCaps?.[transportType] !== true) {
          throw new AcpError(
            'ACP_MCP_TRANSPORT_UNSUPPORTED',
            `Agent does not advertise mcpCapabilities.${transportType}; refusing to pass MCP server "${name}"`,
          );
        }
        const headers: AcpEnvVariable[] = [];
        if (Array.isArray(rawServer.headers)) {
          for (const rawHeader of rawServer.headers as readonly unknown[]) {
            if (!isRecord(rawHeader) || typeof rawHeader.name !== 'string' || typeof rawHeader.value !== 'string') {
              throw new AcpError('ACP_INVALID_PARAMS', `MCP ${transportType} server "${name}" headers must be { name, value } entries`);
            }
            headers.push({ name: rawHeader.name, value: rawHeader.value });
          }
        }
        normalized.push({ type: transportType, name, url: rawServer.url, headers });
      } else {
        if (typeof rawServer.command !== 'string' || rawServer.command.length === 0) {
          throw new AcpError('ACP_INVALID_PARAMS', `MCP stdio server "${name}" requires a command`);
        }
        const args: string[] = [];
        if (rawServer.args !== undefined) {
          if (!Array.isArray(rawServer.args) || !(rawServer.args as readonly unknown[]).every((arg) => typeof arg === 'string')) {
            throw new AcpError('ACP_INVALID_PARAMS', `MCP stdio server "${name}" args must be a string array`);
          }
          args.push(...(rawServer.args as readonly string[]));
        }
        const env: AcpEnvVariable[] = [];
        if (rawServer.env !== undefined) {
          if (!Array.isArray(rawServer.env)) {
            throw new AcpError('ACP_INVALID_PARAMS', `MCP stdio server "${name}" env must be a { name, value } array`);
          }
          for (const rawEntry of rawServer.env as readonly unknown[]) {
            if (!isRecord(rawEntry) || typeof rawEntry.name !== 'string' || typeof rawEntry.value !== 'string') {
              throw new AcpError('ACP_INVALID_PARAMS', `MCP stdio server "${name}" env must be { name, value } entries`);
            }
            env.push({ name: rawEntry.name, value: rawEntry.value });
          }
        }
        normalized.push({ name, command: rawServer.command, args, env });
      }
    }
    const params: Record<string, unknown> = { cwd: request.cwd, mcpServers: normalized };
    if (request.additionalDirectories !== undefined) {
      for (const dir of request.additionalDirectories) {
        if (typeof dir !== 'string' || !isAbsolute(dir)) {
          throw new AcpError('ACP_INVALID_PARAMS', 'additionalDirectories entries must be absolute paths');
        }
      }
      params.additionalDirectories = [...request.additionalDirectories];
    }
    const result = await this.request<unknown>('session/new', params);
    if (!isRecord(result) || typeof result.sessionId !== 'string' || result.sessionId.length === 0) {
      throw new AcpError('ACP_PROTOCOL_ERROR', 'Agent returned a malformed session/new response (missing sessionId)');
    }
    return result as unknown as AcpNewSessionResult;
  }

  /** Sends a single text prompt turn and resolves when the agent reports its `stopReason`. */
  async prompt(sessionId: string, text: string): Promise<AcpPromptResult> {
    this.requireInitialized();
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new AcpError('ACP_INVALID_PARAMS', 'session/prompt requires a sessionId');
    }
    if (typeof text !== 'string' || text.length === 0) {
      throw new AcpError('ACP_INVALID_PARAMS', 'session/prompt requires non-empty prompt text');
    }
    this.cancelling.delete(sessionId);
    const request: AcpPromptRequest = { sessionId, prompt: [{ type: 'text', text }] };
    try {
      const result = await this.request<unknown>('session/prompt', request);
      if (!isRecord(result) || typeof result.stopReason !== 'string') {
        throw new AcpError('ACP_PROTOCOL_ERROR', 'Agent returned a malformed session/prompt response (missing stopReason)');
      }
      return { stopReason: result.stopReason };
    } finally {
      this.cancelling.delete(sessionId);
      const waiters = this.cancelWaiters.get(sessionId);
      if (waiters) {
        this.cancelWaiters.delete(sessionId);
        for (const waiter of [...waiters]) waiter();
      }
    }
  }

  /** Sends `session/cancel` notification; any pending permission request answers `cancelled`. */
  cancel(sessionId: string): void {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new AcpError('ACP_INVALID_PARAMS', 'session/cancel requires a sessionId');
    }
    this.cancelling.add(sessionId);
    this.notify('session/cancel', { sessionId });
    const waiters = this.cancelWaiters.get(sessionId);
    if (waiters) {
      for (const waiter of [...waiters]) waiter();
    }
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.state = 'closing';
    this.closePromise = (async () => {
      const transport = this.transport;
      this.transport = null;
      this.handleTransportClosed();
      if (transport) {
        try {
          await transport.close();
        } catch (err) {
          this.diagnostic(`[acp] transport close failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      this.state = 'closed';
    })();
    return this.closePromise;
  }
}

//#endregion

//#region High-level handoff helper

export interface AcpHandoffOptions {
  readonly agent: AcpStdioTransportOptions;
  readonly session: {
    readonly cwd: string;
    readonly mcpServers: readonly AcpMcpServer[];
    readonly additionalDirectories?: readonly string[];
  };
  readonly client?: AcpClientOptions;
}

export interface AcpHandoff {
  readonly client: AcpClient;
  readonly transport: AcpTransport;
  readonly initializeResult: AcpInitializeResult;
  readonly newSessionResult: AcpNewSessionResult;
  readonly sessionId: string;
  close(): Promise<void>;
}

/**
 * One-call ACP v1 client handoff: spawns the agent over stdio, completes `initialize`,
 * opens a session with Inframe's MCP server injected into `mcpServers`, and returns a
 * ready client (use `client.prompt(sessionId, text)` to drive the agent; `session/update`
 * notifications stream through `onSessionUpdate`).
 */
export async function startAcpHandoff(options: AcpHandoffOptions): Promise<AcpHandoff> {
  const transport = createAcpStdioTransport(options.agent);
  const client = new AcpClient(options.client);
  try {
    await client.connect(transport);
    const initializeResult = await client.initialize();
    const newSessionResult = await client.newSession(options.session);
    let closed = false;
    return {
      client,
      transport,
      initializeResult,
      newSessionResult,
      sessionId: newSessionResult.sessionId,
      async close(): Promise<void> {
        if (closed) return;
        closed = true;
        await client.close();
      },
    };
  } catch (err) {
    await client.close();
    throw err;
  }
}

//#endregion
