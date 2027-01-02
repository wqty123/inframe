import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  NEWTYPE_SETTINGS_MCP_PRIMITIVES,
  handleNewtypeSettingsRequest,
  type NewtypeSettingsRuntimeStatus,
  type NewtypeSettingsStatusProvider,
} from './settings-http.js';
import { createEyetraxCalibrationService, type EyetraxCalibrationService } from './eyetrax-calibration.js';
import { NewtypeSettingsStore } from './settings.js';
import { isSameOriginSettingsRequest, isStrictIPv4LoopbackAuthority } from './mcp-transport.js';
import type { SettingsStore } from './settings-store.js';

export const SETTINGS_LOOPBACK_HOST = '127.0.0.1' as const;
export const MCP_HTTP_PATH = '/mcp' as const;
export const MCP_PRIMITIVES = NEWTYPE_SETTINGS_MCP_PRIMITIVES;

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
export type SettingsStatusProvider = (
  settings: Readonly<Record<string, unknown>>,
) => SettingsStatusInput | Promise<SettingsStatusInput>;

export interface SettingsServerOptions {
  /** Either canonical store; the facade shares its underlying legacy store. */
  readonly store: NewtypeSettingsStore | SettingsStore;
  readonly port?: number;
  readonly status?: SettingsStatusProvider;
  readonly statusProvider?: SettingsStatusProvider;
  readonly getStatus?: SettingsStatusProvider;
  readonly htmlPath?: string;
  readonly eyetraxCalibration?: EyetraxCalibrationService;
}
export interface SettingsServerHandle {
  readonly url: string;
  readonly port: number;
  readonly server: Server;
  close(): Promise<void>;
}

function legacyStoreOf(store: NewtypeSettingsStore | SettingsStore): NewtypeSettingsStore {
  return store instanceof NewtypeSettingsStore ? store : store.legacy;
}

function toLegacyStatus(raw: SettingsStatusInput | undefined): NewtypeSettingsRuntimeStatus {
  if (raw === undefined) {
    return {
      daemon: { state: 'unknown', health: 'unknown', detail: 'status provider unavailable' },
      activeOverlays: null, activeOverlaysSampledAt: null, recentSla: [],
    };
  }
  const win = raw.winLayer1;
  const connected = typeof win === 'boolean' ? win : win?.connected === true;
  const detail = typeof win === 'object' && win !== null ? win.detail : undefined;
  const activeOverlays = raw.activeOverlays ?? raw.activeOverlayCount ?? null;
  const rawSla = raw.recentSlaLatencyMs ?? raw.lastSlaLatencyMs ?? null;
  const rawAuth = raw.auth;
  const authStatus = typeof rawAuth === 'string' ? rawAuth : rawAuth?.status;
  return {
    daemon: { state: connected ? 'ACTIVE' : 'INACTIVE', health: connected ? 'active' : 'inactive', detail: detail ?? (authStatus ?? '') },
    activeOverlays,
    activeOverlaysSampledAt: Date.now(),
    recentSla: typeof rawSla === 'number' ? [{
      tool: 'recent', startedAt: 0, elapsedMs: rawSla,
      withinLocalSla: true, withinHardSla: true,
    }] : [],
  };
}

function writeForbidden(res: ServerResponse): void {
  res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: 'forbidden_origin' }));
}

/** Standalone on-demand wrapper; route semantics live in the shared settings-http handler. */
export async function startSettingsServer(options: SettingsServerOptions): Promise<SettingsServerHandle> {
  const store = legacyStoreOf(options.store);
  const eyetraxCalibration = options.eyetraxCalibration ?? createEyetraxCalibrationService();
  const requestedPort = options.port ?? 39272;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new RangeError('settings server port must be an integer in 0..65535');
  }
  const provider = options.getStatus ?? options.statusProvider ?? options.status;
  const legacyStatus: NewtypeSettingsStatusProvider | undefined = provider === undefined
    ? undefined
    : async () => toLegacyStatus(await provider(store.snapshot().settings as unknown as Record<string, unknown>));
  const server = createServer((req, res) => {
    void (async () => {
      try {
        if (!isStrictIPv4LoopbackAuthority(String(req.headers.host ?? '')) || !isSameOriginSettingsRequest(req)) {
          writeForbidden(res);
          return;
        }
        await handleNewtypeSettingsRequest(req, res, {
          store,
          mcpPath: MCP_HTTP_PATH,
          mcpHost: SETTINGS_LOOPBACK_HOST,
          mcpToolNames: MCP_PRIMITIVES,
          getMcpEndpoint: () => `http://127.0.0.1:${store.snapshot().mcpPort}${MCP_HTTP_PATH}`,
          ...(legacyStatus !== undefined ? { getRuntimeStatus: legacyStatus } : {}),
          eyetraxCalibration,
        });
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'internal_error' }));
        } else if (!res.writableEnded) res.end();
      }
    })();
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(requestedPort, SETTINGS_LOOPBACK_HOST, () => { server.removeListener('error', rejectListen); resolveListen(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('settings server did not obtain a loopback address');
  }
  return {
    url: `http://${SETTINGS_LOOPBACK_HOST}:${address.port}`,
    port: address.port,
    server,
    close: () => new Promise<void>((resolveClose) => {
      eyetraxCalibration.dispose();
      if (!server.listening) { resolveClose(); return; }
      server.close(() => resolveClose());
      server.closeAllConnections?.();
    }),
  };
}
