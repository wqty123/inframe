import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Readable, Writable } from 'node:stream';
import type { PermissionMode } from './types.js';
import type { NewtypeMcpHttpServerHandle } from './bridge.js';
import { isStrictLoopbackHost } from './bridge.js';

/** ACP protocol version implemented by this client (Agent Client Protocol v1). */
export const ACP_PROTOCOL_VERSION = 1;

/** Hard cap for the per-session filesystem-root authorization table. Old sessions fail closed once evicted. */
export const MAX_ACP_SESSION_ROOTS = 128;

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

/**
 * Parses NEWTYPE_ACP_AGENT_ARGS. A JSON string array is the canonical, lossless form
 * (issue #117); otherwise a quote-aware shell-like split is used so quoted paths with
 * spaces survive instead of the old `.split(' ')` tearing them apart. Backslashes in
 * unquoted Windows paths stay literal unless they escape whitespace, a quote, or
 * another backslash.
 */
export function parseAcpAgentArgs(raw: string | undefined): string[] {
  const text = (raw ?? '').trim();
  if (!text) return [];
  if (text.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === 'string')) {
        throw new Error('NEWTYPE_ACP_AGENT_ARGS JSON must be an array of strings');
      }
      return [...(parsed as string[])];
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('NEWTYPE_ACP_AGENT_ARGS JSON')) throw err;
      // Not valid JSON: fall through to quote-aware splitting.
    }
  }
  const args: string[] = [];
  let current = '';
  let started = false;
  let quote: '"' | "'" | null = null;
  let index = 0;
  while (index < text.length) {
    const ch = text[index]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
        index += 1;
        continue;
      }
      if (ch === '\\' && quote === '"' && index + 1 < text.length) {
        const next = text[index + 1]!;
        if (next === '"' || next === '\\') {
          current += next;
          index += 2;
          continue;
        }
      }
      current += ch;
      index += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      index += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) {
        args.push(current);
        current = '';
        started = false;
      }
      index += 1;
      continue;
    }
    if (ch === '\\' && index + 1 < text.length) {
      const next = text[index + 1]!;
      if (/\s/.test(next) || next === '"' || next === "'" || next === '\\') {
        current += next;
        started = true;
        index += 2;
        continue;
      }
    }
    current += ch;
    started = true;
    index += 1;
  }
  if (quote) throw new Error('NEWTYPE_ACP_AGENT_ARGS has an unterminated quote');
  if (started) args.push(current);
  return args;
}

/**
 * Reads `--name=value` or `--name value` from an argv slice. `argValue()` in the CLI
 * entry used to return the following `--flag` when a value was omitted (issue #117).
 */
export function readCliOptionValue(argv: readonly string[], name: string): string | undefined {
  const flag = `--${name}`;
  const prefix = `${flag}=`;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
    if (arg === flag) {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) return undefined;
      return next;
    }
  }
  return undefined;
}

const CASE_INSENSITIVE_PATHS = process.platform === 'win32';

function canonicalForCompare(value: string): string {
  const normalized = resolve(value);
  return CASE_INSENSITIVE_PATHS ? normalized.toLowerCase() : normalized;
}

function isPathInsideRoot(root: string, target: string): boolean {
  const rel = relative(canonicalForCompare(root), canonicalForCompare(target));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Resolves symlinks for the longest existing prefix of `target` and re-appends any
 * missing trailing components. Existing symlinks/junctions pointing outside a session
 * root therefore cannot be used to escape it, while a not-yet-created file path can
 * still be checked against the real directory it would be written into.
 */
async function resolveRealPathThroughMissingTail(target: string): Promise<string | null> {
  let current = resolve(target);
  const missingTail: string[] = [];
  for (;;) {
    try {
      const real = await realpath(current);
      return missingTail.length === 0 ? real : join(real, ...missingTail.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
      const parent = dirname(current);
      if (parent === current) return null;
      missingTail.push(basename(current));
      current = parent;
    }
  }
}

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

export interface AcpEnvVariable {
  readonly name: string;
  readonly value: string;
}

export interface AcpMcpStdioServer {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: readonly AcpEnvVariable[];
}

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

export interface AcpTransport {
  /** OS process id when the transport owns a child process (stdio transports). */
  readonly pid?: number | undefined;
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
    // Hard cap (issue #86): a misbehaving agent streaming newline-less output
    // would otherwise grow this buffer without bound until the process OOMs.
    // Keep the tail so post-truncation framing still resynchronizes.
    if (this.buffer.length > 16 * 1024 * 1024) {
      this.buffer = this.buffer.slice(-1024 * 1024);
    }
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
  readonly close?: () => void | Promise<void>;
  readonly onDiagnostic?: (line: string) => void;
}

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
  private closeCallbacksPromise: Promise<void> | null = null;
  private outputEnded = false;
  /** Detachers for every listener installed on caller-owned streams (closed on exit/close). */
  private readonly detachListeners: Array<() => void> = [];

  constructor(options: AcpStreamTransportOptions) {
    this.input = options.input;
    this.output = options.output;
    if (options.close) this.closeCallbacks.push(options.close);
    if (options.onDiagnostic) this.diagnosticHandlers.push(options.onDiagnostic);
    this.framer = new LineFramer((line) => this.handleLine(line));

    this.input.setEncoding('utf8');
    const onData = (chunk: string): void => {
      this.framer.push(chunk);
    };
    const onEnd = (): void => this.handleUnderlyingClose();
    const onClose = (): void => this.handleUnderlyingClose();
    const onInputError = (err: Error): void => this.handleUnderlyingClose(err);
    const onOutputError = (err: Error): void => this.handleUnderlyingClose(err);
    this.input.on('data', onData);
    this.input.on('end', onEnd);
    this.input.on('close', onClose);
    this.input.on('error', onInputError);
    this.output.on('error', onOutputError);
    this.detachListeners.push(
      () => this.input.off('data', onData),
      () => this.input.off('end', onEnd),
      () => this.input.off('close', onClose),
      () => this.input.off('error', onInputError),
      () => this.output.off('error', onOutputError),
    );
  }

  private emitDiagnostic(line: string): void {
    for (const handler of this.diagnosticHandlers) {
      try {
        handler(line);
      } catch {
        // ignore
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

  handleUnderlyingClose(error?: Error): void {
    this.closed = true;
    if (!this.closeNotified) {
      this.closeNotified = true;
      this.closeHandler?.(error);
    }
    // A closed transport must not keep the caller's Readable/Writable alive via
    // closures. Also release the client callbacks/diagnostic handlers after the
    // final close notification has been delivered (Round43 hygiene).
    for (const detach of this.detachListeners.splice(0)) detach();
    this.messageHandler = undefined;
    this.closeHandler = undefined;
    this.diagnosticHandlers.length = 0;
    // A transport may die without an explicit close(); still run its cleanup
    // callback exactly once so caller-owned resources are not stranded.
    if (!this.closeCallbackRan) void this.runCloseCallbacksOnce();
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
    if (!this.outputEnded) {
      this.outputEnded = true;
      try {
        this.output.end();
      } catch {
        // ignore
      }
    }
    await this.runCloseCallbacksOnce();
    this.handleUnderlyingClose();
  }

  private runCloseCallbacksOnce(): Promise<void> {
    if (this.closeCallbacksPromise) return this.closeCallbacksPromise;
    this.closeCallbackRan = true;
    this.closeCallbacksPromise = (async () => {
      await Promise.resolve();
      for (const callback of this.closeCallbacks.splice(0)) {
        try {
          await callback();
        } catch {
          // ignore
        }
      }
    })();
    return this.closeCallbacksPromise;
  }
}

export interface AcpStdioTransportOptions {
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly stderr?: 'pipe' | 'ignore';
  readonly onDiagnostic?: (line: string) => void;
}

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
  /** Detachers for child/stdout/stderr/stdin listeners installed by this transport. */
  private readonly detachListeners: Array<() => void> = [];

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
    const onStdoutData = (chunk: string): void => this.framer.push(chunk);
    const onStdoutEnd = (): void => {
      this.closed = true;
    };
    const onStdinError = (err: Error): void => this.emitDiagnostic(`[acp] stdin error: ${err.message}`);
    this.child.stdout.on('data', onStdoutData);
    this.child.stdout.on('end', onStdoutEnd);
    this.child.stdin.on('error', onStdinError);
    this.detachListeners.push(
      () => this.child.stdout.off('data', onStdoutData),
      () => this.child.stdout.off('end', onStdoutEnd),
      () => this.child.stdin.off('error', onStdinError),
    );
    if (options.stderr !== 'ignore') {
      this.child.stderr.setEncoding('utf8');
      const onStderrData = (chunk: string): void => {
        this.stderrBuffer += chunk;
        // Rolling 64KB cap (issue #86): stderr spam must not OOM the bridge.
        if (this.stderrBuffer.length > 64 * 1024) {
          this.stderrBuffer = this.stderrBuffer.slice(-32 * 1024);
        }
        for (;;) {
          const idx = this.stderrBuffer.indexOf('\n');
          if (idx === -1) break;
          let line = this.stderrBuffer.slice(0, idx);
          this.stderrBuffer = this.stderrBuffer.slice(idx + 1);
          if (line.endsWith('\r')) line = line.slice(0, -1);
          if (line.length > 0) this.emitDiagnostic(line);
        }
      };
      this.child.stderr.on('data', onStderrData);
      this.detachListeners.push(() => this.child.stderr.off('data', onStderrData));
    }
    const onChildError = (err: Error): void => {
      this.handleUnderlyingClose(new AcpError('ACP_TRANSPORT_CLOSED', `Failed to launch ACP agent "${options.command}": ${err.message}`));
    };
    const onChildClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      const suffix = signal ? ` signal ${signal}` : '';
      this.handleUnderlyingClose(
        code === 0 && !signal ? undefined : new AcpError('ACP_TRANSPORT_CLOSED', `ACP agent exited with code ${String(code)}${suffix}`),
      );
    };
    this.child.once('error', onChildError);
    this.child.once('close', onChildClose);
    this.detachListeners.push(
      () => this.child.off('error', onChildError),
      () => this.child.off('close', onChildClose),
    );
  }

  private emitDiagnostic(line: string): void {
    for (const handler of this.diagnosticHandlers) {
      try {
        handler(line);
      } catch {
        // ignore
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
    if (!this.closeNotified) {
      this.closeNotified = true;
      this.closeHandler?.(error);
    }
    // Drop every listener/reference this transport installed on the child process. The
    // child itself is already gone or being torn down by close(); no callbacks or
    // diagnostic closures may outlive the transport (Round43 hygiene).
    for (const detach of this.detachListeners.splice(0)) detach();
    this.messageHandler = undefined;
    this.closeHandler = undefined;
    this.diagnosticHandlers.length = 0;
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
          let settled = false;
          const finish = (): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            this.child.off('exit', onExit);
            resolve();
          };
          const onExit = (): void => finish();
          const timer = setTimeout(() => {
            try {
              this.child.kill('SIGKILL');
            } catch {
              // ignore
            }
            finish();
          }, 2000);
          this.child.once('exit', onExit);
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

export function defaultNewtypeMcpCliPath(): string {
  return fileURLToPath(new URL('./layer1-mcp-main.js', import.meta.url));
}

export interface NewtypeAcpMcpStdioConfigOptions {
  readonly command?: string;
  readonly cliPath?: string;
  readonly name?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly permissionMode?: PermissionMode;
}

export function buildNewtypeAcpMcpStdioConfig(options: NewtypeAcpMcpStdioConfigOptions = {}): AcpMcpStdioServer {
  const command = options.command ?? process.execPath;
  const cliPath = options.cliPath ?? defaultNewtypeMcpCliPath();
  if (typeof command !== 'string' || command.length === 0 || !isAbsolute(command)) {
    throw new AcpError('ACP_INVALID_PARAMS', 'Newtype MCP stdio command must be an absolute executable path');
  }
  if (typeof cliPath !== 'string' || cliPath.length === 0 || !isAbsolute(cliPath)) {
    throw new AcpError('ACP_INVALID_PARAMS', 'Newtype MCP CLI path must be absolute');
  }
  const merged: Record<string, string> = { ...(options.env ?? {}) };
  if (merged.NEWTYPE_PERMISSION_MODE === undefined) {
    merged.NEWTYPE_PERMISSION_MODE = options.permissionMode ?? 'confirm_writes';
  }
  const env: AcpEnvVariable[] = [];
  for (const [name, value] of Object.entries(merged)) env.push({ name, value });
  return {
    name: options.name ?? 'newtype',
    command,
    args: [cliPath, '--stdio'],
    env,
  };
}

export interface NewtypeAcpMcpHttpConfigOptions {
  readonly name?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export function buildNewtypeAcpMcpHttpConfig(
  server: NewtypeMcpHttpServerHandle,
  options: NewtypeAcpMcpHttpConfigOptions = {},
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
    name: options.name ?? 'newtype',
    url: server.url,
    headers,
  };
}

export interface AcpClientOptions {
  readonly clientInfo?: AcpImplementation;
  readonly onSessionUpdate?: (notification: AcpSessionUpdateNotification) => void;
  readonly readTextFile?: (request: AcpReadTextFileRequest & { readonly line?: number | null; readonly limit?: number | null }) => Promise<string> | string;
  readonly writeTextFile?: (request: AcpWriteTextFileRequest) => Promise<void> | void;
  readonly requestPermission?: (request: AcpRequestPermissionRequest) => Promise<AcpRequestPermissionOutcome> | AcpRequestPermissionOutcome;
  readonly onDiagnostic?: (line: string) => void;
  readonly requestTimeoutMs?: number;
}

interface PendingRequest {
  readonly method: string;
  /** Session this request belongs to (session/prompt); used to scope heartbeat renewals. */
  readonly sessionId?: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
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

export class AcpClient {
  private readonly options: AcpClientOptions;
  private transport: AcpTransport | null = null;
  private state: 'idle' | 'ready' | 'closing' | 'closed' = 'idle';
  private nextId = 1;
  private readonly pending = new Map<AcpJsonRpcId, PendingRequest>();
  private initializeResult: AcpInitializeResult | null = null;
  /** Session-authorized filesystem roots, captured from session/new (issue #106). */
  private readonly sessionRoots = new Map<string, readonly string[]>();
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
      // ignore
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

  private request<T>(method: string, params: unknown, sessionId?: string): Promise<T> {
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
        ...(sessionId !== undefined ? { sessionId } : {}),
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
    if (!entry) return;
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
      // Active-streaming heartbeat renewal (issue #86): a static 60s timeout
      // kills long streaming prompts mid-flight even though the agent is
      // healthy and producing output. Every session/update proves liveness, so
      // pending prompt timers restart — the timeout now measures SILENCE, not
      // total duration.
      const timeoutMs = this.options.requestTimeoutMs ?? 60_000;
      const sessionId = isRecord(params) && typeof params.sessionId === 'string' ? params.sessionId : undefined;
      // Heartbeat renewal is scoped to the session that produced the update (issue #106):
      // a streaming update from one session must never keep another session's prompt alive.
      for (const [pendingId, entry] of this.pending) {
        if (entry.method !== 'session/prompt') continue;
        if (sessionId !== undefined && entry.sessionId !== sessionId) continue;
        clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          if (this.pending.delete(pendingId)) {
            entry.reject(new AcpError('ACP_REQUEST_TIMEOUT', `ACP request "session/prompt" timed out after ${timeoutMs}ms of inactivity`));
          }
        }, timeoutMs);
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

  /** Rejects paths outside the requesting session's cwd/additionalDirectories (issue #106). */
  private async assertSessionPathAllowed(method: string, sessionId: string, rawPath: string): Promise<string> {
    const roots = this.sessionRoots.get(sessionId);
    if (!roots || roots.length === 0) {
      throw new AcpRpcMethodError(
        ACP_ERROR_CODES.invalidParams,
        `${method} session "${sessionId}" has no authorized filesystem roots`,
      );
    }
    if (rawPath.includes('\0')) {
      throw new AcpRpcMethodError(ACP_ERROR_CODES.invalidParams, `${method} path contains a NUL byte`);
    }
    if (!isAbsolute(rawPath)) {
      throw new AcpRpcMethodError(ACP_ERROR_CODES.invalidParams, `${method} path must be absolute`);
    }
    const realTarget = await resolveRealPathThroughMissingTail(rawPath);
    if (!realTarget) {
      throw new AcpRpcMethodError(ACP_ERROR_CODES.invalidParams, `${method} path could not be resolved`);
    }
    for (const root of roots) {
      let realRoot: string;
      try {
        realRoot = await realpath(root);
      } catch {
        continue;
      }
      if (isPathInsideRoot(realRoot, realTarget)) return realTarget;
    }
    throw new AcpRpcMethodError(
      ACP_ERROR_CODES.invalidParams,
      `${method} path escapes the session-authorized directories`,
    );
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
          // Real-path enforcement (issue #106): absolute paths alone are not enough —
          // `..` traversal and symlink/junction escapes can still leave the authorized
          // session directories, so resolve the real target and confine it to the roots.
          const realPath = await this.assertSessionPathAllowed(method, params.sessionId, params.path);
          const content = await this.options.readTextFile({
            ...(params as unknown as AcpReadTextFileRequest),
            path: realPath,
          });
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
          const realPath = await this.assertSessionPathAllowed(method, params.sessionId, params.path);
          await this.options.writeTextFile({
            ...(params as unknown as AcpWriteTextFileRequest),
            path: realPath,
          });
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
    // Fail-closed even when the human approval handler itself explodes: any throw or
    // rejection must collapse to denial, never propagate as a transport error that an
    // agent could mistake for approval or wedge the permission prompt.
    let handlerResult: Promise<AcpRequestPermissionOutcome>;
    try {
      handlerResult = Promise.resolve().then(() => handler(req));
    } catch {
      return defaultDenyOutcome(req.options);
    }
    handlerResult = handlerResult.catch(() => defaultDenyOutcome(req.options));
    const raced = await this.raceWithCancel(req.sessionId, handlerResult);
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
    // Transport loss invalidates every session-scoped root and cancellation flag.
    // Without this a long-lived closed client retained both Maps forever.
    this.cancelWaiters.clear();
    this.cancelling.clear();
    this.sessionRoots.clear();
  }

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
      clientInfo: this.options.clientInfo ?? { name: 'newtype', version: '2.0.0' },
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
    // Bound the session-root authorization table (least-recently-created evicted).
    // An evicted old session fails closed in assertSessionPathAllowed rather than
    // letting an unbounded Map grow for the lifetime of a long-running agent.
    this.sessionRoots.delete(result.sessionId);
    this.sessionRoots.set(result.sessionId, [request.cwd, ...(request.additionalDirectories ?? [])]);
    while (this.sessionRoots.size > MAX_ACP_SESSION_ROOTS) {
      const oldest = this.sessionRoots.keys().next().value;
      if (oldest === undefined) break;
      this.sessionRoots.delete(oldest);
    }
    return result as unknown as AcpNewSessionResult;
  }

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
      const result = await this.request<unknown>('session/prompt', request, sessionId);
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

  cancel(sessionId: string): void {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new AcpError('ACP_INVALID_PARAMS', 'session/cancel requires a sessionId');
    }
    // Only an actually in-flight prompt needs a cancellation marker. Previously a
    // cancel for an unknown/idle session inserted into `cancelling` forever (prompt's
    // finally and transport close didn't remove every such ghost id).
    const promptInFlight = [...this.pending.values()].some(
      (entry) => entry.method === 'session/prompt' && entry.sessionId === sessionId,
    );
    if (promptInFlight) this.cancelling.add(sessionId);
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

export interface AcpHandoffOptions {
  readonly agent: AcpStdioTransportOptions;
  readonly session: {
    readonly cwd: string;
    readonly mcpServers: readonly AcpMcpServer[];
    readonly additionalDirectories?: readonly string[];
  };
  readonly client?: AcpClientOptions;
  /** Optional process-tree adoption hook (issue #86): callers that have a
   * Windows Job Object (the win-layer1 daemon) pass their trackProcess here so
   * the agent child is kernel-collected when the host dies instead of leaking
   * as an orphan. */
  readonly trackProcess?: (pid: number) => void | Promise<void>;
}

export interface AcpHandoff {
  readonly client: AcpClient;
  readonly transport: AcpTransport;
  readonly initializeResult: AcpInitializeResult;
  readonly newSessionResult: AcpNewSessionResult;
  readonly sessionId: string;
  close(): Promise<void>;
}

export async function startAcpHandoff(options: AcpHandoffOptions): Promise<AcpHandoff> {
  const transport = createAcpStdioTransport(options.agent);
  const client = new AcpClient(options.client);
  try {
    await client.connect(transport);
    const initializeResult = await client.initialize();
    const newSessionResult = await client.newSession(options.session);
    const pid = transport.pid;
    if (typeof pid === 'number' && pid > 0 && options.trackProcess) {
      try {
        await options.trackProcess(pid);
      } catch {
        // Best-effort adoption: job membership is a hardening layer, not a
        // session requirement.
      }
    }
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
