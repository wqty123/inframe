/**
 * MCP Streamable HTTP transport (protocol revisions 2025-03-26+) for
 * `@inframe/mcp-server`.
 *
 * One HTTP endpoint (default `POST/GET/DELETE /mcp`) bound to loopback:
 * - `POST` carries one JSON-RPC 2.0 message (single object, no batches) and
 *   receives `application/json` responses (SSE streaming is not offered).
 * - `initialize` creates a server-side session and returns `Mcp-Session-Id`;
 *   every later request must present that header or is rejected (400 missing,
 *   404 unknown/expired).
 * - `DELETE` terminates the session.
 * - `GET` answers 405 (this server has no server-initiated SSE stream).
 * - `Origin` headers are validated against the loopback allowlist to blunt
 *   DNS-rebinding attacks; `MCP-Protocol-Version` is validated when sent.
 *
 * Frames are handed to the same transport-agnostic {@link InframeMcpServer}
 * used by stdio, so tool registration and permission gating are identical.
 */
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { InframeMcpServer } from './server.js';
import {
  JSON_RPC_ERROR_CODES,
  MCP_PROTOCOL_VERSIONS,
  jsonRpcError,
  parseJsonRpcLine,
  type McpProtocolVersion,
} from './protocol.js';

export const MCP_SESSION_HEADER = 'mcp-session-id';
export const MCP_PROTOCOL_VERSION_HEADER = 'mcp-protocol-version';
export const DEFAULT_MCP_HTTP_PATH = '/mcp';
export const DEFAULT_MCP_HTTP_PORT = 8765;
export const DEFAULT_MCP_MAX_BODY_BYTES = 1024 * 1024;
export const DEFAULT_MCP_SESSION_TTL_MS = 30 * 60 * 1000;

export type McpHttpServerOptions = {
  /** Loopback interface to bind. Non-loopback hosts are rejected. Default `127.0.0.1`. */
  readonly host?: string;
  /** TCP port; `0` picks an ephemeral port. Default 8765. */
  readonly port?: number;
  /** Endpoint pathname. Default `/mcp`. */
  readonly path?: string;
  /** Extra allowed `Origin` header values on top of loopback origins. */
  readonly allowedOrigins?: readonly string[];
  /** Maximum accepted request body in bytes. Default 1 MiB. */
  readonly maxBodyBytes?: number;
  /** Idle session lifetime in ms; `0` disables expiry. Default 30 minutes. */
  readonly sessionTtlMs?: number;
  /** Diagnostics sink. Defaults to a no-op. */
  readonly logger?: (line: string) => void;
  /** Injectable clock for session expiry (tests). */
  readonly now?: () => number;
};

export type McpHttpServerHandle = {
  readonly server: InframeMcpServer;
  /** Full endpoint URL, e.g. `http://127.0.0.1:41234/mcp`. */
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly path: string;
  /** Number of live (non-expired) sessions. */
  activeSessionCount(): number;
  /** Stops listening, drops sessions and closes keep-alive sockets. Idempotent. */
  close(): Promise<void>;
};

type SessionRecord = {
  readonly id: string;
  readonly protocolVersion: McpProtocolVersion;
  readonly createdAtMs: number;
  lastSeenAtMs: number;
};

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return LOOPBACK_HOSTNAMES.has(normalized) || normalized.startsWith('127.');
}

function isAllowedOrigin(origin: string, allowedOrigins: readonly string[]): boolean {
  if (allowedOrigins.includes(origin)) return true;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  return isLoopbackHost(parsed.hostname) || LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase());
}

function sendJson(res: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body)),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(body);
}

function sendEmpty(res: ServerResponse, status: number, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Cache-Control': 'no-store', ...headers });
  res.end();
}

type BodyReadResult = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: 'too_large' };

function readBody(req: IncomingMessage, maxBytes: number): Promise<BodyReadResult> {
  return new Promise<BodyReadResult>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      total += buf.byteLength;
      if (total > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(buf);
    });
    req.on('end', () => {
      resolve(tooLarge ? { ok: false, reason: 'too_large' } : { ok: true, text: Buffer.concat(chunks).toString('utf8') });
    });
    req.on('error', (err) => reject(err));
  });
}

function isJsonContentType(value: string | undefined): boolean {
  if (value === undefined) return false;
  return value.split(';')[0].trim().toLowerCase() === 'application/json';
}

/** Returns true when the Accept header (if any) admits an `application/json` response. */
function acceptsJson(value: string | string[] | undefined): boolean {
  if (value === undefined) return true;
  const joined = Array.isArray(value) ? value.join(',') : value;
  const ranges = joined
    .split(',')
    .map((part) => part.split(';')[0].trim().toLowerCase())
    .filter((part) => part.length > 0);
  if (ranges.length === 0) return true;
  return ranges.some((r) => r === 'application/json' || r === '*/*' || r === 'application/*' || r === 'text/*');
}

/**
 * Wraps an {@link InframeMcpServer} in a loopback Streamable HTTP endpoint.
 * Resolves once the socket is listening.
 */
export async function createMcpHttpServer(
  server: InframeMcpServer,
  options: McpHttpServerOptions = {},
): Promise<McpHttpServerHandle> {
  const host = options.host ?? '127.0.0.1';
  if (!isLoopbackHost(host)) {
    throw new Error(`NON_LOOPBACK_HOST_NOT_ALLOWED: refusing to bind ${host} (use 127.0.0.1, localhost or ::1)`);
  }
  const requestedPort = options.port ?? DEFAULT_MCP_HTTP_PORT;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new Error(`INVALID_PORT: ${String(requestedPort)}`);
  }
  const path = options.path ?? DEFAULT_MCP_HTTP_PATH;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MCP_MAX_BODY_BYTES;
  const sessionTtlMs = options.sessionTtlMs ?? DEFAULT_MCP_SESSION_TTL_MS;
  const allowedOrigins = options.allowedOrigins ?? [];
  const logger = options.logger ?? (() => {});
  const now = options.now ?? (() => Date.now());

  const sessions = new Map<string, SessionRecord>();

  const pruneSessions = (): void => {
    if (sessionTtlMs <= 0) return;
    const cutoff = now() - sessionTtlMs;
    for (const [id, session] of sessions) {
      if (session.lastSeenAtMs < cutoff) sessions.delete(id);
    }
  };

  const rejectProtocolVersion = (res: ServerResponse, version: string): void => {
    sendJson(
      res,
      400,
      jsonRpcError(null, JSON_RPC_ERROR_CODES.InvalidRequest, `Unsupported MCP-Protocol-Version: ${version}`, {
        supported: MCP_PROTOCOL_VERSIONS,
      }),
    );
  };

  const handlePost = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!isJsonContentType(req.headers['content-type'])) {
      sendJson(res, 415, jsonRpcError(null, JSON_RPC_ERROR_CODES.InvalidRequest, 'Unsupported Media Type: Content-Type must be application/json'));
      return;
    }
    if (!acceptsJson(req.headers.accept)) {
      sendJson(
        res,
        406,
        jsonRpcError(null, JSON_RPC_ERROR_CODES.InvalidRequest, 'Not Acceptable: this server answers application/json only (no SSE stream)'),
      );
      return;
    }

    const rawVersion = req.headers[MCP_PROTOCOL_VERSION_HEADER];
    const headerVersion = Array.isArray(rawVersion) ? rawVersion[0] : rawVersion;
    if (headerVersion !== undefined && !(MCP_PROTOCOL_VERSIONS as readonly string[]).includes(headerVersion)) {
      rejectProtocolVersion(res, headerVersion);
      return;
    }

    const body = await readBody(req, maxBodyBytes);
    if (!body.ok) {
      sendJson(res, 413, jsonRpcError(null, JSON_RPC_ERROR_CODES.InvalidRequest, `Payload Too Large (limit ${maxBodyBytes} bytes)`));
      return;
    }

    const parsed = parseJsonRpcLine(body.text);
    if (parsed.kind === 'invalid') {
      sendJson(res, 400, jsonRpcError(parsed.id, parsed.error.code, parsed.error.message));
      return;
    }
    if (parsed.kind === 'response') {
      // Client responses to server-initiated requests are not used; accept and discard.
      sendEmpty(res, 202);
      return;
    }

    const rawHeaderSession = req.headers[MCP_SESSION_HEADER];
    const headerSession = Array.isArray(rawHeaderSession) ? rawHeaderSession[0] : rawHeaderSession;

    if (parsed.kind === 'notification') {
      // Notifications after initialize are bound to the same session as requests.
      if (headerSession === undefined || headerSession.length === 0) {
        sendJson(res, 400, jsonRpcError(null, JSON_RPC_ERROR_CODES.InvalidRequest, `Bad Request: missing ${MCP_SESSION_HEADER} header`));
        return;
      }
      pruneSessions();
      const known = sessions.get(headerSession);
      if (!known) {
        sendJson(res, 404, jsonRpcError(null, JSON_RPC_ERROR_CODES.InvalidRequest, 'Session not found or expired; re-initialize'));
        return;
      }
      known.lastSeenAtMs = now();
      await server.handleLine(JSON.stringify(parsed.message));
      sendEmpty(res, 202);
      return;
    }

    const request = parsed.message;

    if (request.method === 'initialize') {
      const response = await server.handleRequest(request);
      const result = 'result' in response ? (response.result as { protocolVersion?: unknown } | undefined) : undefined;
      const negotiated = typeof result?.protocolVersion === 'string' ? result.protocolVersion : undefined;
      const protocolVersion: McpProtocolVersion = (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(negotiated ?? '')
        ? (negotiated as McpProtocolVersion)
        : MCP_PROTOCOL_VERSIONS[0];
      const sessionId = randomUUID();
      const ts = now();
      sessions.set(sessionId, { id: sessionId, protocolVersion, createdAtMs: ts, lastSeenAtMs: ts });
      logger(`[inframe-mcp] http session ${sessionId} initialized (protocol ${protocolVersion})`);
      sendJson(res, 200, response, { [MCP_SESSION_HEADER]: sessionId });
      return;
    }

    if (headerSession === undefined || headerSession.length === 0) {
      sendJson(res, 400, jsonRpcError(null, JSON_RPC_ERROR_CODES.InvalidRequest, `Bad Request: missing ${MCP_SESSION_HEADER} header`));
      return;
    }
    pruneSessions();
    const session = sessions.get(headerSession);
    if (!session) {
      sendJson(res, 404, jsonRpcError(null, JSON_RPC_ERROR_CODES.InvalidRequest, 'Session not found or expired; re-initialize'));
      return;
    }
    session.lastSeenAtMs = now();

    const response = await server.handleRequest(request);
    sendJson(res, 200, response);
  };

  const handleDelete = (req: IncomingMessage, res: ServerResponse): void => {
    const rawHeaderSession = req.headers[MCP_SESSION_HEADER];
    const sessionId = Array.isArray(rawHeaderSession) ? rawHeaderSession[0] : rawHeaderSession;
    if (sessionId === undefined || sessionId.length === 0) {
      sendJson(res, 400, jsonRpcError(null, JSON_RPC_ERROR_CODES.InvalidRequest, `Bad Request: missing ${MCP_SESSION_HEADER} header`));
      return;
    }
    pruneSessions();
    if (!sessions.delete(sessionId)) {
      sendJson(res, 404, jsonRpcError(null, JSON_RPC_ERROR_CODES.InvalidRequest, 'Session not found or expired; re-initialize'));
      return;
    }
    logger(`[inframe-mcp] http session ${sessionId} terminated by client`);
    sendJson(res, 200, { ok: true, terminated: true });
  };

  const httpServer: Server = createServer((req, res) => {
    void (async () => {
      try {
        const method = (req.method ?? 'GET').toUpperCase();
        const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
        if (pathname !== path) {
          sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `Unknown endpoint ${pathname}; MCP endpoint is ${path}` } });
          return;
        }

        const origin = req.headers.origin;
        if (typeof origin === 'string' && origin.length > 0 && !isAllowedOrigin(origin, allowedOrigins)) {
          sendJson(res, 403, { error: { code: 'INVALID_ORIGIN', message: `Origin not allowed: ${origin}` } });
          return;
        }

        if (method === 'POST') {
          await handlePost(req, res);
          return;
        }
        if (method === 'DELETE') {
          handleDelete(req, res);
          return;
        }
        if (method === 'GET') {
          sendJson(
            res,
            405,
            { error: { code: 'METHOD_NOT_ALLOWED', message: 'GET is not supported: this server offers no SSE stream (JSON response mode only)' } },
            { Allow: 'POST, DELETE' },
          );
          return;
        }
        sendJson(
          res,
          405,
          { error: { code: 'METHOD_NOT_ALLOWED', message: `Method ${method} not allowed` } },
          { Allow: 'POST, GET, DELETE' },
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger(`[inframe-mcp] http handler error: ${err instanceof Error && err.stack ? err.stack : message}`);
        if (!res.headersSent) {
          sendJson(res, 500, jsonRpcError(null, JSON_RPC_ERROR_CODES.InternalError, `Internal error: ${message}`));
        } else {
          res.end();
        }
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => reject(err);
    httpServer.once('error', onError);
    httpServer.listen(requestedPort, host, () => {
      httpServer.off('error', onError);
      resolve();
    });
  });

  const address = httpServer.address() as AddressInfo | null;
  const boundPort = address && typeof address === 'object' ? address.port : requestedPort;
  const urlHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  let closed = false;

  return {
    server,
    url: `http://${urlHost}:${boundPort}${path}`,
    host,
    port: boundPort,
    path,
    activeSessionCount(): number {
      pruneSessions();
      return sessions.size;
    },
    close(): Promise<void> {
      if (closed) return Promise.resolve();
      closed = true;
      sessions.clear();
      return new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections();
      });
    },
  };
}
