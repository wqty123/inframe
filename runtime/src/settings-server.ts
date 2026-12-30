import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SETTINGS_SERVER_DEFAULT_PORT,
  SettingsStore,
  SettingsValidationError,
  type SettingKey,
  type Settings,
} from './settings-store.js';

export const SETTINGS_LOOPBACK_HOST = '127.0.0.1' as const;
export const SETTINGS_API_BODY_LIMIT_BYTES = 16 * 1024;
export const MCP_HTTP_PATH = '/mcp' as const;
export const MCP_PRIMITIVES = Object.freeze([
  'inframe.observe',
  'inframe.paint',
  'inframe.act',
  'inframe.recall',
] as const);

export interface SettingsMcpConfig {
  readonly endpoint: string;
  readonly transport: 'streamable-http';
  readonly primitives: readonly string[];
  readonly auth: { readonly mode: 'loopback-only'; readonly tokenRequired: false };
  readonly clientConfig: {
    readonly mcpServers: { readonly inframe: { readonly type: 'http'; readonly url: string } };
  };
}

/** MCP endpoint shown/copied by the settings page. No top-level MCP primitives are added. */
export function mcpConfigFor(settings: Readonly<Settings>, endpointOverride?: string): SettingsMcpConfig {
  let endpoint = `http://127.0.0.1:${settings.mcpPort}${MCP_HTTP_PATH}`;
  if (endpointOverride !== undefined) {
    try {
      const candidate = new URL(endpointOverride);
      if (candidate.protocol === 'http:' || candidate.protocol === 'https:') endpoint = candidate.toString();
    } catch { /* keep the port-derived loopback endpoint */ }
  }
  return {
    endpoint,
    transport: 'streamable-http',
    primitives: [...MCP_PRIMITIVES],
    auth: { mode: 'loopback-only', tokenRequired: false },
    clientConfig: { mcpServers: { inframe: { type: 'http', url: endpoint } } },
  };
}

export interface SettingsLayer1Status {
  readonly connected: boolean;
  readonly detail: string;
}

export interface SettingsAuthStatus {
  readonly authenticated: boolean;
  readonly status: string;
}

export interface SettingsStatusInput {
  readonly winLayer1?: boolean | { readonly connected?: boolean; readonly detail?: string };
  readonly activeOverlays?: number;
  readonly activeOverlayCount?: number;
  readonly recentSlaLatencyMs?: number | null;
  readonly lastSlaLatencyMs?: number | null;
  readonly auth?: string | { readonly authenticated?: boolean; readonly status?: string };
  readonly authStatus?: string;
  readonly mcpEndpoint?: string;
  readonly mcp?: { readonly endpoint?: string };
}

export interface SettingsStatusResponse {
  readonly ok: true;
  readonly winLayer1: SettingsLayer1Status;
  readonly activeOverlays: number;
  readonly recentSlaLatencyMs: number | null;
  readonly auth: SettingsAuthStatus;
  readonly mcp: SettingsMcpConfig;
  readonly mcpEndpoint: string;
  readonly sampledAt: number;
}

export type SettingsStatusProvider = (
  settings: Readonly<Settings>,
) => SettingsStatusInput | Promise<SettingsStatusInput>;

export interface SettingsServerOptions {
  readonly store: SettingsStore;
  /** Tests may pass 0 for an ephemeral port; production default is loopback-only. */
  readonly port?: number;
  readonly status?: SettingsStatusProvider;
  readonly statusProvider?: SettingsStatusProvider;
  readonly getStatus?: SettingsStatusProvider;
  readonly htmlPath?: string;
}

export interface SettingsServerHandle {
  readonly url: string;
  readonly port: number;
  readonly server: Server;
  close(): Promise<void>;
}

interface HandlerContext {
  readonly store: SettingsStore;
  readonly getStatus: SettingsStatusProvider | undefined;
  readonly html: string;
  readonly getPort: () => number;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]';
}

function parseLoopbackAuthority(raw: string | undefined): { hostname: string; port: number | null } | null {
  if (raw === undefined || raw.length === 0 || raw.length > 255) return null;
  let url: URL;
  try {
    url = new URL(`http://${raw}`);
  } catch {
    return null;
  }
  if (url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    return null;
  }
  if (!isLoopbackHostname(url.hostname)) return null;
  return { hostname: url.hostname.toLowerCase(), port: url.port === '' ? null : Number(url.port) };
}

/** Host must be a loopback authority; an explicitly supplied port must match this server. */
export function isLoopbackHostHeader(host: string | undefined, listeningPort: number): boolean {
  const parsed = parseLoopbackAuthority(host);
  if (parsed === null) return false;
  return parsed.port === null || parsed.port === listeningPort;
}

/** PUT requires an Origin matching the loopback Host (same-origin CSRF guard). */
export function isLoopbackSameOrigin(origin: string | undefined, host: string | undefined, listeningPort: number): boolean {
  if (origin === undefined) return false;
  const hostParsed = parseLoopbackAuthority(host);
  if (hostParsed === null) return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' || parsed.username !== '' || parsed.password !== ''
      || parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return false;
  if (!isLoopbackHostname(parsed.hostname)) return false;
  if (parsed.hostname.toLowerCase() !== hostParsed.hostname) return false;
  return Number(parsed.port || '80') === (hostParsed.port ?? listeningPort);
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extra: Record<string, string> = {},
): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    ...extra,
  });
  res.end(body);
}

function methodNotAllowed(res: ServerResponse, allow: string): void {
  sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, { allow });
}

function sendHtml(res: ServerResponse, html: string): void {
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  });
  res.end(html);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const declared = Number(headerValue(req.headers['content-length']));
  if (Number.isFinite(declared) && declared > SETTINGS_API_BODY_LIMIT_BYTES) {
    throw Object.assign(new Error('request body too large'), { code: 'payload_too_large' });
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > SETTINGS_API_BODY_LIMIT_BYTES) {
      throw Object.assign(new Error('request body too large'), { code: 'payload_too_large' });
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function settingsPayload(store: SettingsStore, settings: Readonly<Settings>) {
  return {
    ok: true as const,
    settings,
    loadStatus: store.loadStatus,
    loadError: store.loadError,
    filePath: store.filePath,
    mcp: mcpConfigFor(settings),
  };
}

function normalizeStatus(
  raw: SettingsStatusInput | undefined,
  settings: Readonly<Settings>,
): SettingsStatusResponse {
  const winLayer1 = raw?.winLayer1;
  const activeOverlays = raw?.activeOverlays ?? raw?.activeOverlayCount ?? 0;
  const rawSla = raw?.recentSlaLatencyMs ?? raw?.lastSlaLatencyMs;
  const rawAuth = raw?.auth;
  const authStatus = raw?.authStatus;
  const auth = typeof rawAuth === 'string'
    ? { authenticated: rawAuth !== 'none' && rawAuth !== 'unauthenticated', status: rawAuth }
    : rawAuth !== undefined
      ? { authenticated: rawAuth.authenticated === true, status: rawAuth.status ?? 'unknown' }
      : authStatus !== undefined
        ? { authenticated: authStatus !== 'none' && authStatus !== 'unauthenticated', status: authStatus }
        : { authenticated: false, status: 'unknown' };
  const endpoint = raw?.mcpEndpoint ?? raw?.mcp?.endpoint;
  const mcp = mcpConfigFor(settings, endpoint);
  return {
    ok: true,
    winLayer1: typeof winLayer1 === 'boolean'
      ? { connected: winLayer1, detail: '' }
      : { connected: winLayer1?.connected === true, detail: winLayer1?.detail ?? '' },
    activeOverlays: Number.isFinite(activeOverlays) ? Math.max(0, Math.trunc(activeOverlays)) : 0,
    recentSlaLatencyMs: typeof rawSla === 'number' && Number.isFinite(rawSla) && rawSla >= 0 ? rawSla : null,
    auth,
    mcp,
    mcpEndpoint: mcp.endpoint,
    sampledAt: Date.now(),
  };
}

function resolvePageHtmlPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    resolve(here, '../assets/settings-page.html'),
    resolve(here, '../../assets/settings-page.html'),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('settings-page.html asset not found');
}

export function loadSettingsPageHtml(htmlPath?: string): string {
  return readFileSync(htmlPath ?? resolvePageHtmlPath(), 'utf8');
}

async function handleSettingsRequest(
  req: IncomingMessage,
  res: ServerResponse,
  context: HandlerContext,
): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();
  const port = context.getPort();
  const host = headerValue(req.headers.host);
  const origin = headerValue(req.headers.origin);
  if (!isLoopbackHostHeader(host, port)) {
    sendJson(res, 403, { ok: false, error: 'forbidden_host' });
    return;
  }
  const safeMethod = method === 'GET' || method === 'HEAD';
  if (origin !== undefined && !isLoopbackSameOrigin(origin, host, port)) {
    sendJson(res, 403, { ok: false, error: 'forbidden_origin' });
    return;
  }
  if (!safeMethod && origin === undefined) {
    sendJson(res, 403, { ok: false, error: 'origin_required' });
    return;
  }

  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (url.pathname === '/') {
    if (method !== 'GET' && method !== 'HEAD') { methodNotAllowed(res, 'GET'); return; }
    if (method === 'HEAD') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(); return; }
    sendHtml(res, context.html);
    return;
  }
  if (url.pathname === '/api/settings') {
    if (method === 'GET') {
      sendJson(res, 200, settingsPayload(context.store, context.store.snapshot()));
      return;
    }
    if (method !== 'PUT') { methodNotAllowed(res, 'GET, PUT'); return; }
    const contentType = (headerValue(req.headers['content-type']) ?? '').split(';')[0]?.trim().toLowerCase();
    if (contentType !== 'application/json') {
      sendJson(res, 415, { ok: false, error: 'unsupported_media_type', expected: 'application/json' });
      return;
    }
    let raw: string;
    try {
      raw = await readBody(req);
    } catch (error) {
      if ((error as { code?: string }).code === 'payload_too_large') {
        sendJson(res, 413, { ok: false, error: 'payload_too_large', maxBytes: SETTINGS_API_BODY_LIMIT_BYTES });
      } else {
        sendJson(res, 400, { ok: false, error: 'invalid_body' });
      }
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid_json' });
      return;
    }
    const before = context.store.snapshot();
    let updated: Readonly<Settings>;
    try {
      updated = await context.store.update(parsed);
    } catch (error) {
      if (error instanceof SettingsValidationError) {
        sendJson(res, 400, { ok: false, error: 'invalid_settings', issues: error.issues });
      } else {
        sendJson(res, 500, { ok: false, error: 'settings_write_failed' });
      }
      return;
    }
    const changed = (Object.keys(parsed as Record<string, unknown>) as SettingKey[])
      .filter((key) => before[key] !== updated[key]);
    sendJson(res, 200, { ...settingsPayload(context.store, updated), changed });
    return;
  }
  if (url.pathname === '/api/status') {
    if (method !== 'GET') { methodNotAllowed(res, 'GET'); return; }
    let rawStatus: SettingsStatusInput | undefined;
    if (context.getStatus !== undefined) {
      try {
        rawStatus = await context.getStatus(context.store.snapshot());
      } catch {
        sendJson(res, 503, { ok: false, error: 'status_unavailable' });
        return;
      }
    }
    sendJson(res, 200, normalizeStatus(rawStatus, context.store.snapshot()));
    return;
  }
  sendJson(res, 404, { ok: false, error: 'not_found' });
}

/** Create (but do not start) the loopback-only settings HTTP server. */
export function createSettingsServer(options: SettingsServerOptions): Server {
  const provider = options.getStatus ?? options.statusProvider ?? options.status;
  const html = loadSettingsPageHtml(options.htmlPath);
  let server: Server;
  const context: HandlerContext = {
    store: options.store,
    getStatus: provider,
    html,
    getPort: () => {
      const address = server.address();
      return typeof address === 'object' && address !== null ? address.port : (options.port ?? 0);
    },
  };
  server = createServer((req, res) => {
    void handleSettingsRequest(req, res, context).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal_error' });
      else if (!res.writableEnded) res.end();
    });
  });
  return server;
}

/** Start on demand. Binds only 127.0.0.1; never opens a window or browser. */
export async function startSettingsServer(options: SettingsServerOptions): Promise<SettingsServerHandle> {
  const requestedPort = options.port ?? SETTINGS_SERVER_DEFAULT_PORT;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new RangeError('settings server port must be an integer in 0..65535');
  }
  const server = createSettingsServer({ ...options, port: requestedPort });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(requestedPort, SETTINGS_LOOPBACK_HOST, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  const address = server.address();
  if (typeof address !== 'object' || address === null) {
    server.close();
    throw new Error('settings server did not obtain a loopback address');
  }
  const port = address.port;
  return {
    url: `http://${SETTINGS_LOOPBACK_HOST}:${port}`,
    port,
    server,
    close: () => new Promise<void>((resolveClose) => {
      if (!server.listening) { resolveClose(); return; }
      server.close(() => resolveClose());
      server.closeAllConnections?.();
    }),
  };
}
