/**
 * Loopback-only MCP Streamable HTTP endpoint for `@inframe/mcp-server`.
 *
 * Transport, JSON-RPC framing, session-less per-request serving (2025 legacy
 * clients and 2026-07-28 modern clients), schema validation, cancellation and
 * `Mcp-Protocol-Version` / media-type / body-size checks are all provided by
 * the official SDK:
 *   - `createMcpHandler` from `@modelcontextprotocol/server` builds a fresh
 *     `McpServer` from {@link InframeMcpServer.createSdkServer} per request.
 *   - `toNodeHandler`, `hostHeaderValidation` and `originValidation` from
 *     `@modelcontextprotocol/node` adapt it to `node:http` and guard against
 *     DNS-rebinding Host / Origin headers.
 *
 * Thin Inframe glue: loopback-only bind validation (`isLoopbackHost`),
 * endpoint path check, a strict loopback predicate layered in front of the
 * SDK guards so any four-octet `127.0.0.0/8` literal is accepted while
 * look-alikes such as `127.evil.com` are rejected, and an idempotent `close()`.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createMcpHandler, type McpHttpHandler } from '@modelcontextprotocol/server';
import { hostHeaderValidation, originValidation, toNodeHandler } from '@modelcontextprotocol/node';
import type { InframeMcpServer } from './server.js';

export const DEFAULT_MCP_HTTP_PORT = 8765;
export const DEFAULT_MCP_HTTP_PATH = '/mcp';
export const DEFAULT_MCP_MAX_BODY_BYTES = 1024 * 1024;

export type McpHttpServerOptions = {
  /** Loopback interface to bind. Non-loopback hosts are rejected. Default `127.0.0.1`. */
  readonly host?: string;
  /** TCP port; `0` picks an ephemeral port. Default 8765. */
  readonly port?: number;
  /** Endpoint pathname. Default `/mcp`. */
  readonly path?: string;
  /** Extra allowed `Origin` origins (or bare hostnames) on top of loopback origins. */
  readonly allowedOrigins?: readonly string[];
  /** Maximum accepted request body in bytes. Default 1 MiB. */
  readonly maxBodyBytes?: number;
  /** Diagnostics sink. Defaults to a no-op. */
  readonly logger?: (line: string) => void;
};

export type McpHttpServerHandle = {
  readonly server: InframeMcpServer;
  /** Full endpoint URL, e.g. `http://127.0.0.1:41234/mcp`. */
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly path: string;
  /** Stops listening, aborts in-flight exchanges and closes keep-alive sockets. Idempotent. */
  close(): Promise<void>;
};

const LOOPBACK_HOSTNAMES = new Set(['localhost', '::1', '[::1]']);

function isLoopbackIPv4Literal(value: string): boolean {
  const octets = value.split('.');
  if (octets.length !== 4) return false;
  if (octets[0] !== '127') return false;
  for (const octet of octets) {
    // Decimal 0-255 with no sign, no leading zeros and no extra characters.
    if (!/^(?:0|[1-9][0-9]{0,2})$/.test(octet)) return false;
    if (Number(octet) > 255) return false;
  }
  return true;
}

/**
 * Strict loopback host check used for bind addresses, `Host` and `Origin`
 * validation. Accepts `localhost`, `::1`, `[::1]` and dotted-quad IPv4
 * literals inside `127.0.0.0/8` only — never prefixes like `127.evil.com`,
 * ports, trailing dots, shorthand (`127.1`) or leading-zero octets.
 */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (LOOPBACK_HOSTNAMES.has(normalized)) return true;
  return isLoopbackIPv4Literal(normalized);
}

/** Extracts the hostname (without port) from a `Host` header value, or `null` when malformed. */
function hostnameFromHostHeader(value: string): string | null {
  const trimmed = value.trim().toLowerCase();
  if (trimmed.length === 0) return null;
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end < 0) return null;
    const rest = trimmed.slice(end + 1);
    if (rest !== '' && !/^:\d+$/.test(rest)) return null;
    return trimmed.slice(0, end + 1);
  }
  const firstColon = trimmed.indexOf(':');
  if (firstColon >= 0) {
    if (trimmed.indexOf(':', firstColon + 1) >= 0) return null;
    const port = trimmed.slice(firstColon + 1);
    if (!/^\d+$/.test(port)) return null;
    return trimmed.slice(0, firstColon);
  }
  return trimmed;
}

/** Normalizes a bind host into the hostname form expected by the SDK allowlists. */
function toAllowlistHostname(host: string): string {
  const normalized = host.trim().toLowerCase();
  if (normalized === '::1') return '[::1]';
  return normalized;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body)),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function formatLogArgs(args: readonly unknown[]): string {
  return args
    .map((arg) => {
      if (typeof arg === 'string') return arg;
      if (arg instanceof Error) return arg.stack ?? arg.message;
      try {
        return JSON.stringify(arg);
      } catch {
        return String(arg);
      }
    })
    .join(' ');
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
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new Error(`INVALID_MAX_BODY_BYTES: ${String(maxBodyBytes)}`);
  }
  const logger = options.logger ?? (() => {});

  // Host allowlist for the SDK guard: standard loopback names plus the bind
  // address. Any strict 127.0.0.0/8 literal is accepted by the loopback
  // pre-check below before this guard runs.
  const hostAllowlist = [...new Set(['localhost', '127.0.0.1', '[::1]', toAllowlistHostname(host)])];
  const originAllowlist = [...hostAllowlist];
  for (const entry of options.allowedOrigins ?? []) {
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    try {
      const parsed = new URL(trimmed.includes('://') ? trimmed : `http://${trimmed}`);
      if (parsed.hostname.length > 0) originAllowlist.push(parsed.hostname);
    } catch {
      // Ignore unparseable allowlist entries: they can never match a valid Origin.
    }
  }

  const sdkHostGuard = hostHeaderValidation([...new Set(hostAllowlist)]);
  const sdkOriginGuard = originValidation([...new Set(originAllowlist)]);

  const hostGuard = (req: IncomingMessage, res: ServerResponse): boolean => {
    const rawHost = req.headers.host;
    if (typeof rawHost === 'string') {
      const hostname = hostnameFromHostHeader(rawHost);
      if (hostname !== null && isLoopbackHost(hostname)) return true;
    }
    return sdkHostGuard(req, res);
  };

  const originGuard = (req: IncomingMessage, res: ServerResponse): boolean => {
    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin.length > 0) {
      try {
        const parsed = new URL(origin);
        if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && isLoopbackHost(parsed.hostname)) {
          return true;
        }
      } catch {
        // Fall through to the SDK guard, which rejects unparseable origins.
      }
    }
    return sdkOriginGuard(req, res);
  };

  const sdkLogger = {
    debug: (...args: unknown[]) => logger(`[inframe-mcp] ${formatLogArgs(args)}`),
    warn: (...args: unknown[]) => logger(`[inframe-mcp] ${formatLogArgs(args)}`),
  };

  const mcpHandler: McpHttpHandler = createMcpHandler(() => server.createSdkServer(), {
    maxRequestBodySize: maxBodyBytes,
    logger: sdkLogger,
    onerror: (error: Error) => logger(`[inframe-mcp] http transport error: ${error.message}`),
  });
  const nodeHandler = toNodeHandler(mcpHandler, {
    maxRequestBodySize: maxBodyBytes,
    onerror: (error: Error) => logger(`[inframe-mcp] http adapter error: ${error.message}`),
  });

  const httpServer: Server = createServer((req, res) => {
    void (async () => {
      try {
        const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
        if (pathname !== path) {
          sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `Unknown endpoint ${pathname}; MCP endpoint is ${path}` } });
          return;
        }
        if (!hostGuard(req, res)) return;
        if (!originGuard(req, res)) return;
        await nodeHandler(req, res);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger(`[inframe-mcp] http handler error: ${err instanceof Error && err.stack ? err.stack : message}`);
        if (!res.headersSent) {
          sendJson(res, 500, { jsonrpc: '2.0', error: { code: -32603, message: `Internal error: ${message}` }, id: null });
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
    close(): Promise<void> {
      if (closed) return Promise.resolve();
      closed = true;
      const httpClosed = new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections();
      });
      return Promise.all([mcpHandler.close().catch(() => {}), httpClosed]).then(() => undefined);
    },
  };
}
