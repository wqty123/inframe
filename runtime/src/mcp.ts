import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import {
  McpServer,
  createMcpHandler,
  fromJsonSchema,
  type CallToolResult,
  type JsonSchemaType,
  type McpHttpHandler,
  type Transport,
} from '@modelcontextprotocol/server';
import { serveStdio, type StdioServerHandle } from '@modelcontextprotocol/server/stdio';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { ExecutorError, type ExecutorErrorCode } from './executor.js';
import { InframeRuntime, UNIVERSAL_MCP_TOOL_NAMES, isAllowedLoopbackOrigin, isStrictLoopbackHost } from './bridge.js';
import {
  HARD_PROTECTED_TARGETS,
  type ActionOp,
  type ActionResolver,
  type ObserveRequest,
  type PaintOp,
  type RecallQuery,
  type ReversibleAction,
} from './types.js';

export const MCP_HTTP_PATH = '/mcp';

//#region Error model

export type InframeMcpToolErrorCode =
  | ExecutorErrorCode
  | 'ACTION_RESOLVER_MISSING'
  | 'ACTION_RESOLVER_FAILED'
  | 'ACTION_EXECUTION_FAILED'
  | 'RUNTIME_NOT_ACTIVE'
  | 'RUNTIME_ERROR';

export class InframeMcpToolError extends Error {
  constructor(
    readonly code: InframeMcpToolErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'InframeMcpToolError';
  }
}

export type InframeMcpConfigErrorCode = 'NON_LOOPBACK_BIND' | 'INVALID_PORT';

export class InframeMcpConfigError extends Error {
  constructor(
    readonly code: InframeMcpConfigErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'InframeMcpConfigError';
  }
}

export interface InframeToolErrorEnvelope {
  readonly ok: false;
  readonly error: { readonly code: string; readonly message: string };
}

export interface InframeToolOkEnvelope<T = unknown> {
  readonly ok: true;
  readonly result: T;
}

export function parseToolEnvelope<T = unknown>(result: CallToolResult): InframeToolOkEnvelope<T> | InframeToolErrorEnvelope {
  const text = result.content?.find((block) => block.type === 'text');
  if (!text || text.type !== 'text') {
    throw new Error('MCP tool result carries no text content block');
  }
  return JSON.parse(text.text) as InframeToolOkEnvelope<T> | InframeToolErrorEnvelope;
}

function okResult<T>(result: T): CallToolResult {
  const envelope: InframeToolOkEnvelope<T> = { ok: true, result };
  return {
    content: [{ type: 'text', text: JSON.stringify(envelope) }],
    structuredContent: envelope,
  };
}

function errorResult(code: string, message: string): CallToolResult {
  const envelope: InframeToolErrorEnvelope = { ok: false, error: { code, message } };
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(envelope) }],
    structuredContent: envelope,
  };
}

function mapToolError(err: unknown, fallbackCode: InframeMcpToolErrorCode): { code: string; message: string } {
  if (err instanceof InframeMcpToolError) return { code: err.code, message: err.message };
  if (err instanceof ExecutorError) return { code: err.code, message: err.message };
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes('InframeRuntime is not ACTIVE')) {
    return { code: 'RUNTIME_NOT_ACTIVE', message };
  }
  return { code: fallbackCode, message };
}

async function runTool(fallbackCode: InframeMcpToolErrorCode, fn: () => unknown): Promise<CallToolResult> {
  try {
    return okResult(await fn());
  } catch (err) {
    const mapped = mapToolError(err, fallbackCode);
    return errorResult(mapped.code, mapped.message);
  }
}

//#endregion

//#region JSON Schemas for the 4 universal tools

const RECT_SCHEMA: JsonSchemaType = {
  type: 'object',
  additionalProperties: false,
  required: ['x', 'y', 'width', 'height'],
  properties: {
    x: { type: 'number' },
    y: { type: 'number' },
    width: { type: 'number', minimum: 0 },
    height: { type: 'number', minimum: 0 },
  },
};

const OBSERVE_INPUT_SCHEMA: JsonSchemaType = {
  type: 'object',
  additionalProperties: false,
  properties: {
    intent: { type: 'string', minLength: 1, maxLength: 4096 },
    spokenTs: { type: 'number', minimum: 0 },
    includeRecentMs: { type: 'number', minimum: 0 },
    candidates: {
      type: 'array',
      maxItems: 64,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'kind', 'label', 'box'],
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 256 },
          kind: { type: 'string', minLength: 1, maxLength: 128 },
          label: { type: 'string', maxLength: 512 },
          box: RECT_SCHEMA,
          text: { type: 'string', maxLength: 4096 },
          prior: { type: 'number', minimum: 0, maximum: 1 },
        },
      },
    },
  },
};

const PAINT_INPUT_SCHEMA: JsonSchemaType = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      required: ['op', 'id', 'rect', 'kind', 'content'],
      properties: {
        op: { const: 'upsert' },
        id: { type: 'string', minLength: 1, maxLength: 256 },
        rect: RECT_SCHEMA,
        kind: { enum: ['text', 'callout', 'outline', 'image_patch'] },
        content: { type: 'string', maxLength: 65536 },
        zIndex: { type: 'number' },
        ttlMs: { type: 'number', exclusiveMinimum: 0 },
        createdAt: { type: 'number' },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['op', 'id'],
      properties: {
        op: { const: 'remove' },
        id: { type: 'string', minLength: 1, maxLength: 256 },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['op'],
      properties: {
        op: { const: 'clear_all' },
      },
    },
  ],
};

const ACTION_OP_SCHEMA: JsonSchemaType = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'kind', 'summary'],
  properties: {
    id: { type: 'string', minLength: 1, maxLength: 256 },
    kind: { type: 'string', minLength: 1, maxLength: 128 },
    summary: { type: 'string', maxLength: 1024 },
    targetKind: { type: 'string', minLength: 1, maxLength: 128 },
    irreversible: { type: 'boolean' },
    payload: { type: 'object' },
  },
};

const ACT_INPUT_SCHEMA: JsonSchemaType = {
  type: 'object',
  additionalProperties: false,
  required: ['op'],
  properties: {
    op: ACTION_OP_SCHEMA,
    preview: { type: 'boolean' },
  },
};

export interface ActToolInput {
  readonly op: ActionOp;
  readonly preview?: boolean;
}

const RECALL_INPUT_SCHEMA: JsonSchemaType = {
  type: 'object',
  additionalProperties: false,
  properties: {
    text: { type: 'string', maxLength: 4096 },
    kind: { type: 'string', minLength: 1, maxLength: 128 },
    sinceTs: { type: 'number', minimum: 0 },
    untilTs: { type: 'number', minimum: 0 },
    limit: { type: 'integer', minimum: 1, maximum: 1000 },
  },
};

//#endregion

//#region Server factory

export interface InframeMcpServerOptions {
  /** MCP server implementation name advertised during `initialize`. Defaults to `inframe`. */
  readonly name?: string;
  /** MCP server implementation version. Defaults to `2.0.0`. */
  readonly version?: string;
}

async function resolveAction(resolver: ActionResolver | undefined, op: ActionOp): Promise<ReversibleAction> {
  if (op.targetKind && HARD_PROTECTED_TARGETS.has(op.targetKind)) {
    throw new InframeMcpToolError(
      'PROTECTED_TARGET_BLOCKED',
      `Refusing to mutate hard-protected target kind "${op.targetKind}"`,
    );
  }
  if (!resolver) {
    throw new InframeMcpToolError(
      'ACTION_RESOLVER_MISSING',
      `No actionResolver is configured on the InframeRuntime; refusing to execute "${op.kind}" (${op.id}) via MCP`,
    );
  }
  let action: ReversibleAction;
  try {
    action = await resolver(op);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new InframeMcpToolError('ACTION_RESOLVER_FAILED', `Action resolver failed for "${op.kind}" (${op.id}): ${message}`);
  }
  if (
    !action ||
    typeof action.prepare !== 'function' ||
    typeof action.commit !== 'function' ||
    typeof action.rollback !== 'function'
  ) {
    throw new InframeMcpToolError(
      'ACTION_RESOLVER_FAILED',
      `Action resolver returned an invalid ReversibleAction for "${op.kind}" (${op.id})`,
    );
  }
  if (action.op.id !== op.id || action.op.kind !== op.kind) {
    throw new InframeMcpToolError(
      'ACTION_RESOLVER_FAILED',
      `Action resolver returned an action for "${action.op.kind}" (${action.op.id}) instead of "${op.kind}" (${op.id})`,
    );
  }
  return action;
}

/**
 * Builds an official `@modelcontextprotocol/server` {@linkcode McpServer} exposing the 4 universal
 * Inframe primitives as MCP tools: `inframe.observe`, `inframe.paint`, `inframe.act`, `inframe.recall`.
 *
 * Every tool returns the same envelope:
 * - success: `{ ok: true, result }` (also mirrored in `structuredContent`, `isError` absent)
 * - failure: `{ ok: false, error: { code, message } }` with `isError: true`
 *
 * `inframe.act` preserves the runtime's `confirm_writes` fail-closed gate: a wire action cannot
 * self-approve; the host must supply `onConfirmWrite` on the {@linkcode InframeRuntime}.
 */
export function createInframeMcpServer(runtime: InframeRuntime, options: InframeMcpServerOptions = {}): McpServer {
  const server = new McpServer({
    name: options.name ?? 'inframe',
    version: options.version ?? '2.0.0',
  });
  const [observeTool, paintTool, actTool, recallTool] = UNIVERSAL_MCP_TOOL_NAMES;

  server.registerTool(
    observeTool,
    {
      title: 'Inframe observe',
      description:
        'Observe fused attention state (pointer, gaze, voice) and resolve the focused scene candidate. ' +
        'Read-only. Returns { ok, result | error } envelope.',
      inputSchema: fromJsonSchema<ObserveRequest>(OBSERVE_INPUT_SCHEMA),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => runTool('RUNTIME_ERROR', () => runtime.observe(args)),
  );

  server.registerTool(
    paintTool,
    {
      title: 'Inframe paint',
      description:
        'Apply an overlay paint op (upsert / remove / clear_all) to the zero-interference transparent overlay. ' +
        'Returns the list of active overlays in { ok, result | error } envelope.',
      inputSchema: fromJsonSchema<PaintOp>(PAINT_INPUT_SCHEMA),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) => runTool('RUNTIME_ERROR', () => runtime.paint(args)),
  );

  server.registerTool(
    actTool,
    {
      title: 'Inframe act',
      description:
        'Execute a reversible desktop action described by an ActionOp. The runtime resolves the action through ' +
        'its host-configured actionResolver, then runs prepare -> (preview) -> confirm -> commit with rollback on failure. ' +
        'Under confirm_writes the call fails closed unless the host confirmation callback approves; ' +
        'hard-protected targets (password_field, secure_input) are always rejected.',
      inputSchema: fromJsonSchema<ActToolInput>(ACT_INPUT_SCHEMA),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (args) =>
      runTool('ACTION_EXECUTION_FAILED', async () => {
        if (runtime.getState() !== 'ACTIVE') {
          throw new InframeMcpToolError(
            'RUNTIME_NOT_ACTIVE',
            `InframeRuntime is not ACTIVE (current state: ${runtime.getState()})`,
          );
        }
        const action = await resolveAction(runtime.actionResolver, args.op);
        const preview = args.preview === true;
        await runtime.act(action, preview);
        return { op: action.op, preview, committed: true };
      }),
  );

  server.registerTool(
    recallTool,
    {
      title: 'Inframe recall',
      description: 'Query the append-only RecallLedger (observe intents and executed actions). Read-only.',
      inputSchema: fromJsonSchema<RecallQuery>(RECALL_INPUT_SCHEMA),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (args) => runTool('RUNTIME_ERROR', () => runtime.recall(args)),
  );

  return server;
}

//#endregion

//#region stdio transport

export interface InframeMcpStdioOptions extends InframeMcpServerOptions {
  readonly legacy?: 'serve' | 'reject';
  /** Custom transport for tests or non-process stdio bindings; defaults to process stdio. */
  readonly transport?: Transport;
  readonly onerror?: (error: Error) => void;
}

/**
 * Serves the Inframe tools over stdio via the official `serveStdio` entry
 * (`@modelcontextprotocol/server/stdio`), which handles protocol-era negotiation and pins one
 * server instance per connection. Logs are never written to stdout by this module.
 */
export function serveInframeMcpStdio(
  runtime: InframeRuntime,
  options: InframeMcpStdioOptions = {},
): StdioServerHandle {
  return serveStdio(() => createInframeMcpServer(runtime, options), {
    ...(options.legacy !== undefined ? { legacy: options.legacy } : {}),
    ...(options.transport !== undefined ? { transport: options.transport } : {}),
    ...(options.onerror !== undefined ? { onerror: options.onerror } : {}),
  });
}

//#endregion

//#region Streamable HTTP transport (strict IPv4 loopback)

export interface InframeMcpHandlerOptions extends InframeMcpServerOptions {
  readonly legacy?: 'stateless' | 'reject';
  readonly onerror?: (error: Error) => void;
}

/**
 * Creates the official web-standard MCP HTTP handler (`createMcpHandler`) backed by per-request
 * Inframe tool servers. The returned handler performs **no** Host/Origin validation by itself —
 * mount it behind {@linkcode startInframeMcpHttpServer} or apply the same strict loopback guards.
 */
export function createInframeMcpHandler(
  runtime: InframeRuntime,
  options: InframeMcpHandlerOptions = {},
): McpHttpHandler {
  return createMcpHandler(() => createInframeMcpServer(runtime, options), {
    legacy: options.legacy ?? 'stateless',
    ...(options.onerror !== undefined ? { onerror: options.onerror } : {}),
  });
}

/** Exact 4-octet `127.x.x.x` IPv4 loopback check for the socket bind address. */
export function isStrictIpv4LoopbackBindHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (!normalized.startsWith('127.')) return false;
  return isStrictLoopbackHost(normalized);
}

/**
 * Validates an HTTP `Host` header (hostname + optional port) against strict loopback hosts.
 * Rejects missing headers, credentials/path tricks, malformed ports, and domains like `127.evil.com`.
 */
export function isStrictLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const raw = hostHeader.trim();
  if (raw.length === 0 || /[\s/@\\]/.test(raw)) return false;

  let hostname: string;
  let portPart: string | undefined;
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end === -1) return false;
    hostname = raw.slice(0, end + 1);
    const rest = raw.slice(end + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(':')) return false;
      portPart = rest.slice(1);
    }
  } else {
    const colon = raw.indexOf(':');
    if (colon !== -1) {
      hostname = raw.slice(0, colon);
      portPart = raw.slice(colon + 1);
    } else {
      hostname = raw;
    }
  }

  if (portPart !== undefined) {
    if (!/^\d{1,5}$/.test(portPart)) return false;
    const port = Number(portPart);
    if (port < 0 || port > 65535) return false;
  }
  return isStrictLoopbackHost(hostname);
}

export interface InframeMcpHttpOptions extends InframeMcpServerOptions {
  /** Socket bind host. Must be a strict IPv4 loopback literal (`127.x.x.x`); defaults to `127.0.0.1`. */
  readonly host?: string;
  /** Socket bind port (0 = ephemeral); defaults to 0. */
  readonly port?: number;
  readonly legacy?: 'stateless' | 'reject';
  readonly onerror?: (error: Error) => void;
  readonly maxRequestBodySize?: number;
}

export interface InframeMcpHttpServerHandle {
  /** Full Streamable HTTP endpoint URL, e.g. `http://127.0.0.1:4312/mcp`. */
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly path: string;
  /** Stops accepting connections, aborts in-flight exchanges, and closes the MCP handler. */
  close(): Promise<void>;
}

function sendJsonRpcHttpError(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(
    JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      error: { code: status === 403 ? -32600 : -32603, message },
    }),
  );
}

async function handleNodeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  nodeHandler: ReturnType<typeof toNodeHandler>,
  onerror?: (error: Error) => void,
): Promise<void> {
  try {
    if (!isStrictLoopbackHostHeader(req.headers.host)) {
      sendJsonRpcHttpError(res, 403, 'Forbidden: Host header must be a strict loopback host');
      return;
    }
    const originHeader = req.headers.origin;
    const origin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
    if (!isAllowedLoopbackOrigin(origin)) {
      sendJsonRpcHttpError(res, 403, 'Forbidden: Origin header must be a loopback origin');
      return;
    }
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    } catch {
      pathname = '';
    }
    if (pathname !== MCP_HTTP_PATH) {
      sendJsonRpcHttpError(res, 404, `Not Found: MCP endpoint is ${MCP_HTTP_PATH}`);
      return;
    }
    await nodeHandler(req, res);
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    onerror?.(error);
    if (!res.headersSent && !res.destroyed) {
      sendJsonRpcHttpError(res, 500, 'Internal Server Error');
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}

/**
 * Starts the local MCP Streamable HTTP bridge on a strict IPv4 loopback address using
 * `@modelcontextprotocol/node`'s `toNodeHandler` + `node:http`.
 *
 * Security invariants:
 * - Bind host must be a strict `127.x.x.x` literal (no `0.0.0.0`, `::`, `localhost`, or DNS names).
 * - Every request must carry a loopback `Host` header (4-octet `127.x.x.x`, `localhost`, or `::1`);
 *   spoofed hosts like `127.evil.com` are rejected with HTTP 403.
 * - A present `Origin` header must be an `http(s)` loopback origin, otherwise HTTP 403.
 */
export async function startInframeMcpHttpServer(
  runtime: InframeRuntime,
  options: InframeMcpHttpOptions = {},
): Promise<InframeMcpHttpServerHandle> {
  const host = options.host ?? '127.0.0.1';
  if (!isStrictIpv4LoopbackBindHost(host)) {
    throw new InframeMcpConfigError(
      'NON_LOOPBACK_BIND',
      `Inframe MCP HTTP bridge only binds to strict IPv4 loopback (127.0.0.0/8); refusing host "${host}"`,
    );
  }
  const requestedPort = options.port ?? 0;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new InframeMcpConfigError(
      'INVALID_PORT',
      `Invalid MCP HTTP port ${String(requestedPort)}; expected an integer in 0..65535`,
    );
  }

  const handler = createInframeMcpHandler(runtime, {
    ...(options.name !== undefined ? { name: options.name } : {}),
    ...(options.version !== undefined ? { version: options.version } : {}),
    ...(options.legacy !== undefined ? { legacy: options.legacy } : {}),
    ...(options.onerror !== undefined ? { onerror: options.onerror } : {}),
  });
  const nodeHandler = toNodeHandler(handler, {
    ...(options.onerror !== undefined ? { onerror: options.onerror } : {}),
    ...(options.maxRequestBodySize !== undefined ? { maxRequestBodySize: options.maxRequestBodySize } : {}),
  });
  const server = createServer((req, res) => {
    void handleNodeRequest(req, res, nodeHandler, options.onerror);
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(requestedPort, host);
    });
  } catch (err) {
    try {
      await handler.close();
    } catch {
      // ignore handler close failure while surfacing the listen error
    }
    throw err;
  }

  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : requestedPort;
  const url = `http://${host}:${port}${MCP_HTTP_PATH}`;
  let closed = false;

  return {
    url,
    host,
    port,
    path: MCP_HTTP_PATH,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      try {
        await handler.close();
      } finally {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
      }
    },
  };
}

//#endregion
