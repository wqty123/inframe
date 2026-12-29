import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  INFRAME_SETTINGS_ENV_KEYS,
  SettingsValidationError,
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
  return { ...env, [INFRAME_SETTINGS_ENV_KEYS.permissionMode]: cliPermissionMode };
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
  if (url.pathname === '/settings') {
    if (method !== 'GET') { methodNotAllowed(res, 'GET'); return; }
    writeSettingsHtml(res);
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
  if (method !== 'POST') {
    methodNotAllowed(res, 'GET, POST');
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

export const SETTINGS_PAGE_HTML = [
  "<!doctype html>",
  "<html lang=\"zh-CN\">",
  "<head>",
  "<meta charset=\"utf-8\">",
  "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
  "<title>inframe 设置 / Settings</title>",
  "<style>",
  ":root{color-scheme:light dark;--bg:#f6f7f9;--panel:#fff;--text:#1c2430;--muted:#5c6b7a;--border:#d8dee6;--accent:#2563eb;--ok:#15803d;--warn:#b45309;--err:#b91c1c}",
  "@media(prefers-color-scheme:dark){:root{--bg:#11161d;--panel:#19212b;--text:#e7edf4;--muted:#a0afbf;--border:#334155;--accent:#60a5fa;--ok:#4ade80;--warn:#fbbf24;--err:#f87171}}",
  "*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.55 system-ui,-apple-system,\"Segoe UI\",\"Microsoft YaHei\",sans-serif}",
  "main{max-width:980px;margin:0 auto;padding:24px 16px 48px}header{display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;margin-bottom:16px}",
  "h1{font-size:22px;margin:0}.pill{font-size:12px;color:var(--muted);border:1px solid var(--border);border-radius:999px;padding:4px 10px}",
  ".panel{background:var(--panel);border:1px solid var(--border);border-radius:12px;padding:16px 18px;margin:14px 0;box-shadow:0 1px 2px rgba(0,0,0,.04)}",
  "h2{font-size:15px;margin:0 0 10px}.hint{color:var(--muted);font-size:12px;margin:4px 0 12px}",
  ".row{display:flex;gap:12px;align-items:flex-start;padding:8px 0;border-top:1px solid var(--border)}.row:first-of-type{border-top:0}",
  ".row label{flex:1;cursor:pointer}.row small{display:block;color:var(--muted)}",
  "input[type=checkbox]{width:18px;height:18px;margin-top:2px;accent-color:var(--accent)}select,input[type=text],input[type=number]{background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:8px;padding:7px 9px;font:inherit;min-width:180px}",
  ".grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px}.kv{border:1px solid var(--border);border-radius:10px;padding:10px 12px;min-width:0}",
  ".kv .k{color:var(--muted);font-size:12px}.kv .v{font-weight:600;word-break:break-all}code,pre{font-family:ui-monospace,SFMono-Regular,Consolas,monospace}",
  "pre{white-space:pre-wrap;word-break:break-all;background:var(--bg);border:1px solid var(--border);border-radius:8px;padding:10px;margin:8px 0;font-size:12px}",
  "button{background:var(--accent);color:#fff;border:0;border-radius:8px;padding:8px 14px;font:inherit;cursor:pointer}button.secondary{background:transparent;color:var(--text);border:1px solid var(--border)}button:disabled{opacity:.55;cursor:default}",
  "#save-status{font-weight:600}.status.ok{color:var(--ok)}.status.warn{color:var(--warn)}.status.err{color:var(--err)}",
  "#sla-list{font-size:12px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;white-space:pre-wrap;color:var(--muted)}",
  "footer{color:var(--muted);font-size:12px;margin-top:18px}",
  "</style>",
  "</head>",
  "<body>",
  "<main>",
  "<header><div><h1>inframe 设置 / Settings</h1><div class=\"hint\">按需打开的本地设置页 · 仅绑定 127.0.0.1 · 不自动弹窗</div></div><span class=\"pill\" id=\"load-pill\">loading…</span></header>",
  "<form id=\"settings-form\">",
  "<section class=\"panel\" aria-labelledby=\"inputs-title\">",
  "<h2 id=\"inputs-title\">输入流开关 / Input streams</h2>",
  "<p class=\"hint\">改动会写入本地配置文件；支持热生效的字段会立即应用到活跃 runtime，其余字段标注为需下一次启动生效。环境变量存在时以环境变量为准（见页面底部来源提示）。</p>",
  "<div class=\"row\"><input type=\"checkbox\" id=\"gazeEnabled\"><label for=\"gazeEnabled\">眼动输入 / Gaze input<small>webcam / EyeTrax 视线焦点。环境变量：INFRAME_GAZE</small></label></div>",
  "<div class=\"row\"><input type=\"checkbox\" id=\"gazeSidecarEnabled\"><label for=\"gazeSidecarEnabled\">EyeTrax Sidecar / Gaze sidecar<small>本地 Python EyeTrax 进程。环境变量：INFRAME_GAZE_SIDECAR</small></label></div>",
  "<div class=\"row\"><input type=\"checkbox\" id=\"reflexInkEnabled\"><label for=\"reflexInkEnabled\">反射墨迹 / Reflex ink<small>L0 glints 与认知提示。环境变量：INFRAME_REFLEX_INK</small></label></div>",
  "<div class=\"row\"><input type=\"checkbox\" id=\"ambientTyping\"><label for=\"ambientTyping\">环境键盘输入 / Ambient typing<small>环境输入信号采集。环境变量：INFRAME_AMBIENT_TYPING</small></label></div>",
  "<div class=\"row\"><input type=\"checkbox\" id=\"ambientMouse\"><label for=\"ambientMouse\">环境鼠标输入 / Ambient mouse<small>环境指针信号采集。环境变量：INFRAME_AMBIENT_MOUSE</small></label></div>",
  "<div class=\"row\"><input type=\"checkbox\" id=\"ambientClick\"><label for=\"ambientClick\">环境点击输入 / Ambient click<small>环境点击信号采集。环境变量：INFRAME_AMBIENT_CLICK</small></label></div>",
  "</section>",
  "<section class=\"panel\" aria-labelledby=\"perm-title\">",
  "<h2 id=\"perm-title\">权限与 MCP / Permissions &amp; MCP</h2>",
  "<div class=\"grid\">",
  "<div class=\"kv\"><div class=\"k\">权限模式 / Permission mode</div><div style=\"margin-top:6px\"><select id=\"permissionMode\"><option value=\"read_only\">read_only · 只读</option><option value=\"confirm_writes\">confirm_writes · 写前确认</option><option value=\"full_access\">full_access · 完全访问</option></select></div><small class=\"hint\">环境变量：INFRAME_PERMISSION_MODE</small></div>",
  "<div class=\"kv\"><div class=\"k\">MCP HTTP 端口 / Port（只读）</div><div style=\"margin-top:6px\"><input type=\"number\" id=\"httpPort\" disabled></div><small class=\"hint\">由启动参数或 INFRAME_MCP_PORT 决定；修改需下一次启动生效。</small></div>",
  "</div>",
  "<div class=\"grid\" style=\"margin-top:12px\">",
  "<div class=\"kv\"><div class=\"k\">MCP HTTP 端点 / Endpoint</div><div class=\"v\"><code id=\"mcp-endpoint\">—</code></div></div>",
  "<div class=\"kv\"><div class=\"k\">鉴权状态 / Auth status</div><div class=\"v\" id=\"mcp-auth\">—</div></div>",
  "<div class=\"kv\"><div class=\"k\">MCP 原语（只读） / Primitives</div><div class=\"v\" id=\"mcp-primitives\">—</div></div>",
  "<div class=\"kv\"><div class=\"k\">Loopback 连接状态 / Loopback status</div><div class=\"v\" id=\"mcp-loopback\">—</div></div>",
  "</div>",
  "<div style=\"margin-top:12px\"><div class=\"k\" style=\"color:var(--muted);font-size:12px\">一键复制 MCP 客户端配置 / Copy config</div><pre id=\"mcp-config\">—</pre><button type=\"button\" class=\"secondary\" id=\"copy-mcp\">复制配置 / Copy</button></div>",
  "</section>",
  "<section class=\"panel\" aria-labelledby=\"health-title\">",
  "<h2 id=\"health-title\">运行状态与近期 SLA / Health &amp; recent SLA</h2>",
  "<div class=\"grid\">",
  "<div class=\"kv\"><div class=\"k\">Daemon 健康状态 / Daemon health</div><div class=\"v\" id=\"daemon-status\">—</div></div>",
  "<div class=\"kv\"><div class=\"k\">Active overlay 计数 / Overlays</div><div class=\"v\" id=\"active-overlays\">—</div></div>",
  "</div>",
  "<p class=\"hint\" style=\"margin-top:12px\">近期 SLA 指标（最多 8 条，内存快照，不触发额外 MCP 工具或 RPC）：</p>",
  "<div id=\"sla-list\">—</div>",
  "</section>",
  "<div class=\"actions\"><button type=\"submit\" id=\"save-btn\">保存设置 / Save</button><button type=\"button\" class=\"secondary\" id=\"reload-btn\">刷新 / Reload</button><span id=\"save-status\" role=\"status\" aria-live=\"polite\"></span></div>",
  "</form>",
  "<section class=\"panel\"><h2>生效状态 / Effective state</h2><div id=\"applied-live-note\" class=\"hint\">—</div><div id=\"effective-note\" class=\"hint\">—</div><div id=\"env-note\" class=\"hint\">—</div><div id=\"file-note\" class=\"hint\">—</div></section>",
  "<footer>提示：本页面不包含外部 CDN、不自动启动浏览器、不创建窗口或任务栏入口；请按需访问本机 URL。配置写入采用临时文件 + rename 原子替换。</footer>",
  "</main>",
  "<script>",
  "(function(){",
  "  'use strict';",
  "  var FIELDS=['gazeEnabled','gazeSidecarEnabled','reflexInkEnabled','ambientTyping','ambientMouse','ambientClick'];",
  "  var $=function(id){return document.getElementById(id);};",
  "  var latest=null;",
  "  var baseline={};",
  "  function formValues(){var v={}; FIELDS.forEach(function(f){var el=$(f); if(el&&el.type==='checkbox')v[f]=el.checked;}); v.permissionMode=$('permissionMode').value; return v;}",
  "  function setSaveStatus(text,kind){var el=$('save-status'); el.textContent=text||''; el.className='status '+(kind||'');}",
  "  function formatSla(list){if(!list||!list.length)return '—'; return list.map(function(s){return s.tool+'  '+Number(s.elapsedMs).toFixed(1)+'ms  local='+(s.withinLocalSla?'ok':'over')+'  hard='+(s.withinHardSla?'ok':'over');}).join('\\n');}",
  "  function renderStatus(status){status=status||{}; var d=status.daemon||{}; $('daemon-status').textContent=(d.health||'unknown')+' / '+(d.state||'unknown')+(d.detail?' · '+d.detail:''); $('active-overlays').textContent=status.activeOverlays==null?'—':String(status.activeOverlays); $('sla-list').textContent=formatSla(status.recentSla);}",
  "  function renderMcpReadOnly(mcp){var ro=mcp&&mcp.readOnlyStatus; $('mcp-primitives').textContent=(ro&&ro.primitives)?(ro.primitives.count+' · '+(ro.primitives.names||[]).join(', ')+(ro.primitives.universalOnly?' · universal only':' · nonstandard')):'—'; $('mcp-loopback').textContent=(ro&&ro.loopback)?(ro.loopback.status+' · '+ro.loopback.host+(ro.loopback.loopbackOnly?' · loopback only':'')+' · tokenExposed='+String(ro.tokenExposed)):'—';}",
  "  function render(data){",
  "    latest=data; var s=data.settings||{};",
  "    FIELDS.forEach(function(f){var el=$(f); if(el){el.checked=!!s[f]; el.title='source: '+((data.sources||{})[f]||'default');}});",
  "    $('permissionMode').value=s.permissionMode||'confirm_writes';",
  "    $('httpPort').value=s.httpPort==null?'':String(s.httpPort);",
  "    $('mcp-endpoint').textContent=(data.mcp&&data.mcp.endpoint)||'—';",
  "    $('mcp-auth').textContent=(data.mcp&&data.mcp.auth)?(data.mcp.auth.mode+(data.mcp.auth.tokenRequired?' · token':' · no token')+' · '+data.mcp.auth.detail):'—';",
  "    renderMcpReadOnly(data.mcp);",
  "    $('mcp-config').textContent=JSON.stringify((data.mcp&&data.mcp.clientConfig)||{},null,2);",
  "    renderStatus(data.status);",
  "    var live=Array.isArray(data.appliedLive)?data.appliedLive:[]; var restartFields=Array.isArray(data.restartRequiredFields)?data.restartRequiredFields:[];",
  "    $('applied-live-note').textContent='已热生效字段 / Applied live: '+(live.length?live.join(', '):'无 / none');",
  "    $('effective-note').textContent=restartFields.length?'需要下一次启动生效 / Restart required: '+restartFields.join(', '):'无需重启 / No restart required';",
  "    $('env-note').textContent='环境变量锁定 / Env locked: '+((data.envLockedFields&&data.envLockedFields.length)?data.envLockedFields.join(', '):'无 / none')+' · 覆盖 / overrides: '+((data.envOverrides&&data.envOverrides.length)?data.envOverrides.join(', '):'无 / none')+'（优先级：'+(data.envPriority||'override')+'）';",
  "    $('file-note').textContent='本地配置文件 / File: '+(data.filePath||'—')+'（'+(data.loadStatus||'missing')+'）';",
  "    $('load-pill').textContent='loopback ready';",
  "    baseline=formValues();",
  "  }",
  "  async function load(){try{var r=await fetch('/api/settings',{headers:{accept:'application/json'},cache:'no-store'}); var d=await r.json(); if(!r.ok)throw new Error(d.error||('HTTP '+r.status)); render(d); setSaveStatus('', '');}catch(e){setSaveStatus('读取失败 / Load failed: '+e.message,'err');}}",
  "  async function refreshStatus(){if(document.hidden||!latest)return; try{var r=await fetch('/api/settings',{headers:{accept:'application/json'},cache:'no-store'}); var d=await r.json(); if(r.ok){latest=d; renderStatus(d.status); $('mcp-endpoint').textContent=(d.mcp&&d.mcp.endpoint)||'—'; renderMcpReadOnly(d.mcp);}}catch(_e){}}",
  "  async function save(ev){ev.preventDefault(); var all=formValues(); var patch={}; Object.keys(all).forEach(function(k){if(all[k]!==baseline[k])patch[k]=all[k];}); if(Object.keys(patch).length===0){setSaveStatus('无更改 / No changes',''); return;} setSaveStatus('保存中…/ Saving…','warn'); try{var r=await fetch('/api/settings',{method:'POST',headers:{'content-type':'application/json',accept:'application/json'},body:JSON.stringify(patch)}); var d=await r.json(); if(!r.ok){setSaveStatus('保存失败 / Save failed: '+(d.error||('HTTP '+r.status))+(d.issues?': '+d.issues.join('; '):''),'err'); return;} render(d); var live=Array.isArray(d.appliedLive)?d.appliedLive:[]; var restartFields=Array.isArray(d.restartRequiredFields)?d.restartRequiredFields:[]; setSaveStatus('已保存 / Saved'+(live.length?' · 已热生效 / applied live: '+live.join(', '):'')+(restartFields.length?' · 需重启 / restart required: '+restartFields.join(', '):' · 无需重启 / no restart required'),restartFields.length?'warn':'ok');}catch(e){setSaveStatus('保存失败 / Save failed: '+e.message,'err');}}",
  "  async function copyConfig(){var text=$('mcp-config').textContent||''; try{if(navigator.clipboard&&navigator.clipboard.writeText){await navigator.clipboard.writeText(text);}else{var ta=document.createElement('textarea'); ta.value=text; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();} setSaveStatus('MCP 配置已复制 / Copied','ok');}catch(e){setSaveStatus('复制失败 / Copy failed: '+e.message,'err');}}",
  "  $('settings-form').addEventListener('submit',save);",
  "  $('reload-btn').addEventListener('click',load);",
  "  $('copy-mcp').addEventListener('click',copyConfig);",
  "  load(); setInterval(refreshStatus,5000);",
  "})();",
  "</script>",
  "</body>",
  "</html>",
].join('\n');
