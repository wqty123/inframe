import { existsSync, readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  INFRAME_SETTINGS_ENV_KEYS,
  SettingsValidationError,
  markCliPermissionModeEnv,
  type InframeSettingKey,
  type InframeSettingsSnapshot,
  type InframeSettingsStore,
} from './settings.js';

export interface InframeSettingsSlaSample {
  readonly tool: string;
  readonly startedAt: number;
  readonly elapsedMs: number;
  readonly withinLocalSla: boolean;
  readonly withinHardSla: boolean;
}

export interface InframeSettingsRuntimeStatus {
  readonly daemon: {
    readonly state: string;
    readonly health: 'active' | 'inactive' | 'unknown';
    readonly detail?: string;
  };
  readonly activeOverlays: number | null;
  readonly activeOverlaysSampledAt: number | null;
  readonly recentSla: readonly InframeSettingsSlaSample[];
}

export type InframeSettingsStatusProvider = () => InframeSettingsRuntimeStatus | Promise<InframeSettingsRuntimeStatus>;

/** #237: minimal structural control-plane client needed to mirror ambientTyping toggles. */
export interface InframeAmbientTypingControlClient {
  setAmbientTypingEnabled(enabled: boolean): unknown;
}

export interface InframeSettingsHttpContext {
  readonly store: InframeSettingsStore;
  readonly mcpPath: string;
  readonly getMcpEndpoint: () => string;
  readonly getRuntimeStatus?: InframeSettingsStatusProvider;
  /** Round76: read-only loopback bind host used in the MCP status summary. */
  readonly mcpHost?: string;
  /** Round76: actual registered MCP primitive names (defaults to the four universal names). */
  readonly mcpToolNames?: readonly string[];
  /**
   * #237: optional native ambient typing client; when supplied, an effective
   * ambientTyping toggle saved from the page is mirrored via
   * setAmbientTypingEnabled(enabled). Absent = fully inert (zero work).
   */
  readonly ambientTypingClient?: InframeAmbientTypingControlClient;
  /** #237: optional callback alternative to ambientTypingClient (takes precedence). */
  readonly onAmbientTypingChanged?: (enabled: boolean) => void | Promise<void>;
}

/** Read-only summary contract: the top-level MCP surface stays exactly four primitives. */
export const INFRAME_SETTINGS_MCP_PRIMITIVES = Object.freeze([
  'inframe.observe',
  'inframe.paint',
  'inframe.act',
  'inframe.recall',
] as const);

/** #237: the four runtime input switches managed through the local settings page. */
export const INFRAME_RUNTIME_TOGGLE_KEYS = Object.freeze([
  'gazeEnabled',
  'gazeSidecarEnabled',
  'reflexInkEnabled',
  'ambientTyping',
 ] as const);
export type InframeRuntimeToggleKey = (typeof INFRAME_RUNTIME_TOGGLE_KEYS)[number];

export interface InframeRuntimeToggleSnapshot {
  readonly settings: Readonly<Record<InframeRuntimeToggleKey, boolean>>;
  readonly appliedLive: readonly InframeRuntimeToggleKey[];
  readonly restartRequired: readonly InframeRuntimeToggleKey[];
}

/**
 * #237: fail-closed normalization for the four runtime input toggles. Only a strict
 * boolean true is enabled (anything else normalizes to false); the live/restart
 * lists are restricted to these keys in canonical order and are never overlapping
 * (a field in restartRequired is removed from appliedLive).
 */
export function normalizeRuntimeToggleSnapshot(snapshot: InframeSettingsSnapshot): InframeRuntimeToggleSnapshot {
  const settings = {} as Record<InframeRuntimeToggleKey, boolean>;
  for (const key of INFRAME_RUNTIME_TOGGLE_KEYS) settings[key] = snapshot.settings[key] === true;
  const appliedLive = new Set<InframeRuntimeToggleKey>();
  for (const key of snapshot.appliedLiveFields) {
    if ((INFRAME_RUNTIME_TOGGLE_KEYS as readonly string[]).includes(key)) appliedLive.add(key as InframeRuntimeToggleKey);
  }
  for (const key of snapshot.restartRequiredFields) {
    if ((INFRAME_RUNTIME_TOGGLE_KEYS as readonly string[]).includes(key)) {
      appliedLive.delete(key as InframeRuntimeToggleKey);
    }
  }
  return {
    settings: Object.freeze(settings),
    appliedLive: Object.freeze(INFRAME_RUNTIME_TOGGLE_KEYS.filter((key) => appliedLive.has(key))),
    restartRequired: Object.freeze(INFRAME_RUNTIME_TOGGLE_KEYS.filter((key) =>
      snapshot.restartRequiredFields.includes(key) && !appliedLive.has(key))),
  };
}

/**
 * #237 consistency guard for the API live/restart lists: dedupe, guarantee
 * disjointness and derive restartRequired from the guarded list (never both).
 */
export function consistentSettingsLiveFields(snapshot: InframeSettingsSnapshot): {
  readonly appliedLive: readonly InframeSettingKey[];
  readonly restartRequiredFields: readonly InframeSettingKey[];
  readonly restartRequired: boolean;
} {
  const restartSet = new Set<InframeSettingKey>(snapshot.restartRequiredFields);
  const appliedLive = [...new Set(snapshot.appliedLiveFields)].filter((key) => !restartSet.has(key));
  const appliedSet = new Set(appliedLive);
  const restartRequiredFields = [...new Set(snapshot.restartRequiredFields)].filter((key) => !appliedSet.has(key));
  return {
    appliedLive: Object.freeze(appliedLive),
    restartRequiredFields: Object.freeze(restartRequiredFields),
    restartRequired: restartRequiredFields.length > 0,
  };
}

/**
 * Fold a CLI `--permission-mode` into the environment snapshot handed to
 * InframeSettingsStore, making it a startup-locked override (CLI wins over env).
 * Without this the settings page could hot-apply a file-sourced permissionMode
 * over the value the operator explicitly passed on the command line.
 */
export function settingsEnvWithCliPermissionMode(
  env: NodeJS.ProcessEnv,
  cliPermissionMode: string | undefined,
): NodeJS.ProcessEnv {
  if (cliPermissionMode === undefined) return env;
  return markCliPermissionModeEnv(env, cliPermissionMode);
}

const SETTINGS_BODY_LIMIT_BYTES = 16 * 1024;

function writeSettingsJson(res: ServerResponse, status: number, payload: unknown, extraHeaders: Record<string, string> = {}): void {
  if (res.headersSent) { res.end(); return; }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function methodNotAllowed(res: ServerResponse, allow: string): void {
  writeSettingsJson(res, 405, { error: 'method_not_allowed' }, { allow });
}

function normalizeStatus(raw: InframeSettingsRuntimeStatus | undefined): InframeSettingsRuntimeStatus {
  if (!raw) {
    return {
      daemon: { state: 'unknown', health: 'unknown', detail: 'status provider unavailable' },
      activeOverlays: null,
      activeOverlaysSampledAt: null,
      recentSla: [],
    };
  }
  const daemon = raw.daemon ?? { state: 'unknown', health: 'unknown' as const };
  return {
    daemon: {
      state: typeof daemon.state === 'string' ? daemon.state : 'unknown',
      health: daemon.health === 'active' || daemon.health === 'inactive' ? daemon.health : 'unknown',
      ...(daemon.detail ? { detail: daemon.detail } : {}),
    },
    activeOverlays: typeof raw.activeOverlays === 'number' ? raw.activeOverlays : null,
    activeOverlaysSampledAt: typeof raw.activeOverlaysSampledAt === 'number' ? raw.activeOverlaysSampledAt : null,
    recentSla: Array.isArray(raw.recentSla) ? raw.recentSla.slice(-8) : [],
  };
}

async function collectStatus(context: InframeSettingsHttpContext): Promise<InframeSettingsRuntimeStatus> {
  if (!context.getRuntimeStatus) return normalizeStatus(undefined);
  try {
    return normalizeStatus(await context.getRuntimeStatus());
  } catch {
    return {
      daemon: { state: 'unknown', health: 'unknown', detail: 'status provider failed' },
      activeOverlays: null,
      activeOverlaysSampledAt: null,
      recentSla: [],
    };
  }
}

export interface InframeSettingsApiResponse {
  readonly ok: true;
  readonly settings: InframeSettingsSnapshot['settings'];
  readonly persisted: InframeSettingsSnapshot['persisted'];
  readonly sources: InframeSettingsSnapshot['sources'];
  readonly envOverrides: InframeSettingsSnapshot['envOverrides'];
  readonly cliLockedFields: InframeSettingsSnapshot['cliLockedFields'];
  readonly mcpPort: InframeSettingsSnapshot['mcpPort'];
  readonly httpPortSource: InframeSettingsSnapshot['httpPortSource'];
  readonly envPriority: InframeSettingsSnapshot['envPriority'];
  readonly loadStatus: InframeSettingsSnapshot['loadStatus'];
  readonly loadError: string | null;
  readonly filePath: string;
  readonly restartRequired: boolean;
  readonly restartRequiredFields: readonly InframeSettingKey[];
  /** Fields persisted by this page and applied to the active runtime without restart. */
  readonly appliedLive: readonly InframeSettingKey[];
  /** Env-sourced fields that cannot be hot-changed by this page. */
  readonly envLockedFields: readonly InframeSettingKey[];
  readonly readOnly: { readonly httpPort: { readonly value: number; readonly reason: string } };
  readonly mcp: {
    readonly transport: 'streamable-http';
    readonly path: string;
    readonly endpoint: string;
    readonly httpPort: number;
    readonly httpPortReadOnly: true;
    readonly httpPortRestartNote: string;
    readonly auth: { readonly mode: 'loopback-only'; readonly tokenRequired: false; readonly detail: string };
    readonly readOnlyStatus: {
      readonly primitives: {
        readonly count: number;
        readonly names: readonly string[];
        readonly universalOnly: boolean;
      };
      readonly loopback: {
        readonly status: 'loopback-ready';
        readonly loopbackOnly: true;
        readonly host: string;
        readonly endpoint: string;
      };
      readonly tokenExposed: false;
    };
    readonly clientConfig: { readonly mcpServers: { readonly inframe: { readonly type: 'http'; readonly url: string } } };
  };
  readonly status: InframeSettingsRuntimeStatus & { readonly sampledAt: number };
}

async function buildSettingsApiResponse(
  context: InframeSettingsHttpContext,
  snapshotOverride?: InframeSettingsSnapshot,
): Promise<InframeSettingsApiResponse> {
  const snapshot = snapshotOverride ?? context.store.snapshot();
  const endpoint = context.getMcpEndpoint();
  let port = snapshot.settings.httpPort;
  try {
    const parsed = Number(new URL(endpoint).port);
    if (Number.isInteger(parsed) && parsed > 0) port = parsed;
  } catch { /* keep configured port fallback */ }
  const status = await collectStatus(context);
  const primitiveNames = context.mcpToolNames !== undefined
    ? [...new Set(context.mcpToolNames)]
    : [...INFRAME_SETTINGS_MCP_PRIMITIVES];
  const universalOnly = primitiveNames.length === INFRAME_SETTINGS_MCP_PRIMITIVES.length
    && INFRAME_SETTINGS_MCP_PRIMITIVES.every((name, index) => primitiveNames[index] === name);
  const liveFields = consistentSettingsLiveFields(snapshot);
  return {
    ok: true,
    settings: { ...snapshot.settings, httpPort: port },
    persisted: snapshot.persisted,
    sources: snapshot.sources,
    envOverrides: snapshot.envOverrides,
    cliLockedFields: snapshot.cliLockedFields,
    mcpPort: snapshot.mcpPort,
    httpPortSource: snapshot.httpPortSource,
    envPriority: snapshot.envPriority,
    loadStatus: snapshot.loadStatus,
    loadError: snapshot.loadError,
    filePath: snapshot.filePath,
    restartRequired: liveFields.restartRequired,
    restartRequiredFields: liveFields.restartRequiredFields,
    appliedLive: liveFields.appliedLive,
    envLockedFields: snapshot.envOverrides,
    readOnly: {
      httpPort: {
        value: port,
        reason: '只读展示；由 --port / INFRAME_MCP_PORT 决定，修改需下一次启动生效。',
      },
    },
    mcp: {
      transport: 'streamable-http',
      path: context.mcpPath,
      endpoint,
      httpPort: port,
      httpPortReadOnly: true,
      httpPortRestartNote: '只读；修改启动端口请使用 --port 或 INFRAME_MCP_PORT，并在下一次启动生效。',
      auth: {
        mode: 'loopback-only',
        tokenRequired: false,
        detail: '仅绑定 127.0.0.1，并校验 Host/Origin 同源；不暴露到局域网。',
      },
      readOnlyStatus: {
        primitives: {
          count: primitiveNames.length,
          names: primitiveNames,
          universalOnly,
        },
        loopback: {
          status: 'loopback-ready',
          loopbackOnly: true,
          host: context.mcpHost ?? '127.0.0.1',
          endpoint,
        },
        tokenExposed: false,
      },
      clientConfig: { mcpServers: { inframe: { type: 'http', url: endpoint } } },
    },
    status: { ...status, sampledAt: Date.now() },
  };
}

async function readRequestBody(req: IncomingMessage, limitBytes: number): Promise<string> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limitBytes) {
    throw Object.assign(new Error('request body too large'), { code: 'payload_too_large' });
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > limitBytes) {
      throw Object.assign(new Error('request body too large'), { code: 'payload_too_large' });
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function writeSettingsHtml(res: ServerResponse): void {
  const html = SETTINGS_PAGE_HTML;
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

/**
 * #237: best-effort mirror of an effective ambientTyping change to the native control
 * plane. Callback takes precedence; otherwise the optional client is used. Missing
 * hooks are completely inert and any failure is swallowed (persistence succeeded).
 */
async function syncAmbientTypingControl(context: InframeSettingsHttpContext, enabled: boolean): Promise<void> {
  try {
    if (typeof context.onAmbientTypingChanged === 'function') {
      await context.onAmbientTypingChanged(enabled);
      return;
    }
    if (context.ambientTypingClient !== undefined
      && typeof context.ambientTypingClient.setAmbientTypingEnabled === 'function') {
      await context.ambientTypingClient.setAmbientTypingEnabled(enabled);
    }
  } catch {
    // Persistence already succeeded; a missing/misbehaving native control client must
    // never turn a successful settings save into an HTTP error.
  }
}

/**
 * Handles GET /settings, GET /api/settings and POST /api/settings. The caller (MCP HTTP
 * server) enforces strict IPv4 loopback bind/Host and same-origin Origin checks before
 * dispatching here. The hot MCP tool path never imports or reads the settings file.
 */
export async function handleInframeSettingsRequest(
  req: IncomingMessage,
  res: ServerResponse,
  context: InframeSettingsHttpContext,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const method = (req.method ?? 'GET').toUpperCase();
  if (url.pathname === '/settings' || url.pathname === '/') {
    if (method !== 'GET' && method !== 'HEAD') { methodNotAllowed(res, 'GET'); return; }
    if (method === 'HEAD') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end();
    } else writeSettingsHtml(res);
    return;
  }
  if (url.pathname === '/api/status') {
    if (method !== 'GET') { methodNotAllowed(res, 'GET'); return; }
    const response = await buildSettingsApiResponse(context);
    const lastSla = response.status.recentSla.at(-1)?.elapsedMs ?? null;
    const connected = response.status.daemon.health === 'active';
    writeSettingsJson(res, 200, {
      ok: true,
      winLayer1: { connected, detail: response.status.daemon.detail ?? response.status.daemon.state },
      activeOverlays: response.status.activeOverlays ?? 0,
      recentSlaLatencyMs: lastSla,
      auth: { authenticated: true, status: response.mcp.auth.mode },
      mcp: {
        endpoint: response.mcp.endpoint,
        transport: response.mcp.transport,
        primitives: response.mcp.readOnlyStatus.primitives.names,
        auth: { mode: response.mcp.auth.mode, tokenRequired: response.mcp.auth.tokenRequired },
        clientConfig: response.mcp.clientConfig,
      },
      mcpEndpoint: response.mcp.endpoint,
      sampledAt: response.status.sampledAt,
    });
    return;
  }
  if (url.pathname !== '/api/settings') {
    writeSettingsJson(res, 404, { error: 'not_found' });
    return;
  }
  if (method === 'GET') {
    writeSettingsJson(res, 200, await buildSettingsApiResponse(context));
    return;
  }
  if (method !== 'POST' && method !== 'PUT') {
    methodNotAllowed(res, 'GET, POST, PUT');
    return;
  }
  const contentTypeHeader = req.headers['content-type'];
  const contentTypeValue = Array.isArray(contentTypeHeader) ? contentTypeHeader[0] : contentTypeHeader;
  const contentType = (contentTypeValue ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (contentType !== 'application/json') {
    writeSettingsJson(res, 415, { error: 'unsupported_media_type', expected: 'application/json' });
    return;
  }
  let raw: string;
  try {
    raw = await readRequestBody(req, SETTINGS_BODY_LIMIT_BYTES);
  } catch (error) {
    if ((error as { code?: string }).code === 'payload_too_large') {
      writeSettingsJson(res, 413, { error: 'payload_too_large', maxBytes: SETTINGS_BODY_LIMIT_BYTES });
      return;
    }
    writeSettingsJson(res, 400, { error: 'invalid_body', message: error instanceof Error ? error.message : String(error) });
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    writeSettingsJson(res, 400, { error: 'invalid_json' });
    return;
  }
  let updatedSnapshot: InframeSettingsSnapshot;
  const ambientTypingBefore = context.store.snapshot().settings.ambientTyping;
  try {
    updatedSnapshot = await context.store.update(parsed);
  } catch (error) {
    if (error instanceof SettingsValidationError) {
      writeSettingsJson(res, 400, { error: 'invalid_settings', issues: error.issues });
      return;
    }
    writeSettingsJson(res, 500, { error: 'settings_write_failed', message: error instanceof Error ? error.message : String(error) });
    return;
  }
  // #237: mirror an effective ambientTyping change to the native control plane.
  // Absent client/hook: no call and no allocation. Sync failure stays best-effort.
  // #237: when the store live applier already acknowledged ambientTyping (the
  // layer1-mcp path), do not issue a second control-plane call from this fallback.
  if (updatedSnapshot.settings.ambientTyping !== ambientTypingBefore
    && !updatedSnapshot.appliedLiveFields.includes('ambientTyping')) {
    await syncAmbientTypingControl(context, updatedSnapshot.settings.ambientTyping);
  }
  writeSettingsJson(res, 200, await buildSettingsApiResponse(context, updatedSnapshot));
}

export function loadSettingsPageHtml(htmlPath?: string): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    ...(htmlPath !== undefined ? [htmlPath] : []),
    resolve(here, '../assets/settings-page.html'),
    resolve(here, '../../assets/settings-page.html'),
  ]) {
    if (existsSync(candidate)) return readFileSync(candidate, 'utf8');
  }
  throw new Error('settings-page.html asset not found');
}

/** Slice 1 asset is the one settings UI served by the live runtime. */
export const SETTINGS_PAGE_HTML = loadSettingsPageHtml();
