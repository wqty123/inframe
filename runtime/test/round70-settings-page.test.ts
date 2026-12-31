import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import test from 'node:test';
import {
  DEFAULT_NEWTYPE_HTTP_PORT,
  DEFAULT_NEWTYPE_SETTINGS,
  NEWTYPE_SETTINGS_ENV_KEYS,
  NEWTYPE_SETTINGS_KEYS,
  NewtypeRuntime,
  NewtypeSettingsStore,
  SettingsValidationError,
  parseNewtypeSettingsPatch,
  startNewtypeMcpHttpServer,
  startLayer1McpRuntime,
} from '../src/index.js';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'newtype-settings-round70-'));
}

function tempFiles(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.includes('.tmp'));
}

function rawHttp(url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: options.method ?? 'GET', headers: options.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
    });
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function parseSseJson(text: string): any {
  const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
  assert.ok(dataLine, `missing SSE data line in ${text}`);
  return JSON.parse(dataLine.slice('data: '.length));
}

async function postMcp(url: string, body: unknown) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { res, json: res.status === 200 ? parseSseJson(text) : null };
}


function duplexPair(): [Duplex, Duplex] {
  let firstPeer: Duplex | null = null;
  let secondPeer: Duplex | null = null;
  const make = (getPeer: () => Duplex | null) => new Duplex({
    write(chunk, _encoding, callback) {
      getPeer()?.push(chunk);
      callback();
    },
    read() {},
  });
  const first = make(() => secondPeer);
  const second = make(() => firstPeer);
  firstPeer = first;
  secondPeer = second;
  return [first, second];
}

function rpcPipe(handler: (method: string) => unknown): Duplex {
  const [clientSide, serverSide] = duplexPair();
  let buffer = '';
  serverSide.on('data', (chunk: Buffer | string) => {
    buffer += chunk.toString();
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const request = JSON.parse(line) as { id: number; method: string };
      serverSide.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: handler(request.method) })}\n`);
    }
  });
  return clientSide;
}

test('round70 settings schema validation, atomic persistence, bad-file fallback and subscriptions', async () => {
  const dir = tempDir();
  const filePath = join(dir, 'settings.json');
  try {
    const store = new NewtypeSettingsStore({ filePath, env: {} });
    assert.equal(store.snapshot().loadStatus, 'missing');
    assert.deepEqual(store.snapshot().settings, { ...DEFAULT_NEWTYPE_SETTINGS, httpPort: DEFAULT_NEWTYPE_HTTP_PORT });
    assert.deepEqual(store.snapshot().persisted, DEFAULT_NEWTYPE_SETTINGS);
    assert.equal(store.snapshot().sources.gazeEnabled, 'default');
    assert.equal(store.snapshot().restartRequired, false);

    // Strict schema: type, enum, unknown, read-only and empty patches fail closed.
    assert.throws(() => parseNewtypeSettingsPatch({ gazeEnabled: 'yes' }), SettingsValidationError);
    assert.throws(() => parseNewtypeSettingsPatch({ permissionMode: 'admin' }), SettingsValidationError);
    assert.throws(() => parseNewtypeSettingsPatch({ unknownField: true }), SettingsValidationError);
    assert.throws(() => parseNewtypeSettingsPatch({ httpPort: 4000 }), /read-only/);
    assert.throws(() => parseNewtypeSettingsPatch({}), SettingsValidationError);

    const changes: Array<{ gazeEnabled: boolean; permissionMode: string; restartRequired: boolean }> = [];
    const unsubscribe = store.onChange((snapshot) => {
      changes.push({ gazeEnabled: snapshot.settings.gazeEnabled, permissionMode: snapshot.settings.permissionMode, restartRequired: snapshot.restartRequired });
    });
    const updated = await store.update({ gazeEnabled: false, permissionMode: 'read_only' });
    assert.equal(updated.settings.gazeEnabled, false);
    assert.equal(updated.settings.permissionMode, 'read_only');
    assert.equal(updated.sources.gazeEnabled, 'file');
    assert.equal(updated.sources.permissionMode, 'file');
    assert.equal(updated.sources.ambientTyping, 'file');
    assert.equal(updated.loadStatus, 'loaded');
    assert.equal(updated.restartRequired, true);
    assert.deepEqual(new Set(updated.restartRequiredFields), new Set(['gazeEnabled', 'permissionMode']));
    assert.equal(changes.length, 1);
    assert.deepEqual(changes[0], { gazeEnabled: false, permissionMode: 'read_only', restartRequired: true });
    const onDisk = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.equal(onDisk.version, 1);
    assert.equal(onDisk.gazeEnabled, false);
    assert.equal(onDisk.permissionMode, 'read_only');
    assert.equal(onDisk.ambientTyping, true);
    assert.deepEqual(tempFiles(dir), [], 'atomic temp file must be renamed/cleaned up');

    // Invalid update must not touch the persisted file or notify listeners.
    const beforeInvalid = readFileSync(filePath, 'utf8');
    await assert.rejects(store.update({ gazeEnabled: 'not-a-boolean' }), SettingsValidationError);
    await assert.rejects(store.update({ httpPort: 1234 }), /read-only/);
    assert.equal(readFileSync(filePath, 'utf8'), beforeInvalid);
    assert.equal(changes.length, 1);
    assert.deepEqual(tempFiles(dir), []);

    store.acknowledgeApplied();
    assert.equal(store.snapshot().restartRequired, false);
    assert.deepEqual(store.snapshot().restartRequiredFields, []);
    unsubscribe();
    await store.update({ ambientClick: false });
    assert.equal(changes.length, 1, 'unsubscribed listener must not receive later updates');
    assert.equal(store.snapshot().settings.ambientClick, false);

    // Corrupt JSON and schema-invalid files fall back to built-in defaults without rewriting.
    const badJsonPath = join(dir, 'bad-json.json');
    writeFileSync(badJsonPath, '{not json', 'utf8');
    const badJsonStore = new NewtypeSettingsStore({ filePath: badJsonPath, env: {} });
    assert.equal(badJsonStore.snapshot().loadStatus, 'invalid_fallback');
    assert.match(badJsonStore.snapshot().loadError ?? '', /invalid JSON/);
    assert.deepEqual(badJsonStore.snapshot().settings, { ...DEFAULT_NEWTYPE_SETTINGS, httpPort: DEFAULT_NEWTYPE_HTTP_PORT });
    assert.equal(readFileSync(badJsonPath, 'utf8'), '{not json');

    const badSchemaPath = join(dir, 'bad-schema.json');
    writeFileSync(badSchemaPath, JSON.stringify({ version: 1, ...DEFAULT_NEWTYPE_SETTINGS, permissionMode: 'root', extra: true }), 'utf8');
    const badSchemaStore = new NewtypeSettingsStore({ filePath: badSchemaPath, env: {} });
    assert.equal(badSchemaStore.snapshot().loadStatus, 'invalid_fallback');
    assert.match(badSchemaStore.snapshot().loadError ?? '', /invalid settings schema/);
    assert.deepEqual(badSchemaStore.snapshot().persisted, DEFAULT_NEWTYPE_SETTINGS);

    // A subsequent valid post heals the bad file atomically.
    const healed = await badJsonStore.update({ ambientMouse: false });
    assert.equal(healed.loadStatus, 'loaded');
    assert.equal(JSON.parse(readFileSync(badJsonPath, 'utf8')).ambientMouse, false);
    assert.deepEqual(tempFiles(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('round70 environment variables act as startup defaults or explicit overrides', async () => {
  const dir = tempDir();
  const filePath = join(dir, 'settings.json');
  try {
    const seed = new NewtypeSettingsStore({ filePath, env: {} });
    await seed.update({ gazeEnabled: false, permissionMode: 'full_access', reflexInkEnabled: false });

    const env = {
      [NEWTYPE_SETTINGS_ENV_KEYS.gazeEnabled]: '1',
      [NEWTYPE_SETTINGS_ENV_KEYS.permissionMode]: 'read_only',
      [NEWTYPE_SETTINGS_ENV_KEYS.ambientTyping]: '0',
      [NEWTYPE_SETTINGS_ENV_KEYS.ambientMouse]: 'no',
      [NEWTYPE_SETTINGS_ENV_KEYS.ambientClick]: 'yes',
      [NEWTYPE_SETTINGS_ENV_KEYS.httpPort]: '41234',
    };
    const overridden = new NewtypeSettingsStore({ filePath, env });
    const snap = overridden.snapshot();
    assert.equal(snap.settings.gazeEnabled, true, 'explicit env overrides persisted file');
    assert.equal(snap.settings.permissionMode, 'read_only');
    assert.equal(snap.settings.reflexInkEnabled, false, 'unset env keeps file value');
    assert.equal(snap.settings.ambientTyping, false);
    assert.equal(snap.settings.ambientMouse, false);
    assert.equal(snap.settings.ambientClick, true);
    assert.equal(snap.settings.httpPort, 41234);
    assert.equal(snap.httpPortSource, 'env');
    assert.equal(snap.sources.gazeEnabled, 'env');
    assert.equal(snap.sources.reflexInkEnabled, 'file');
    assert.deepEqual(new Set(snap.envOverrides), new Set(['gazeEnabled', 'permissionMode', 'ambientTyping', 'ambientMouse', 'ambientClick']));
    assert.equal(snap.persisted.gazeEnabled, false, 'env override does not rewrite persisted baseline');

    const defaultsOnly = new NewtypeSettingsStore({ filePath, env, envPriority: 'default' });
    assert.equal(defaultsOnly.snapshot().settings.gazeEnabled, false, 'envPriority=default lets file win');
    assert.equal(defaultsOnly.snapshot().settings.permissionMode, 'full_access');
    assert.equal(defaultsOnly.snapshot().envOverrides.length, 0);

    const noFile = new NewtypeSettingsStore({
      filePath: join(dir, 'missing.json'),
      env: { [NEWTYPE_SETTINGS_ENV_KEYS.reflexInkEnabled]: '0', [NEWTYPE_SETTINGS_ENV_KEYS.gazeEnabled]: '1' },
    });
    assert.equal(noFile.snapshot().loadStatus, 'missing');
    assert.equal(noFile.snapshot().settings.reflexInkEnabled, false, 'env supplies initial default when no file exists');
    assert.equal(noFile.snapshot().settings.gazeEnabled, true);
    assert.equal(noFile.snapshot().sources.reflexInkEnabled, 'env');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('round70 loopback settings page/API security, persistence and MCP four-tool invariant', async () => {
  const dir = tempDir();
  const filePath = join(dir, 'settings.json');
  const store = new NewtypeSettingsStore({ filePath, env: {} });
  const rt = new NewtypeRuntime();
  const handle = await startNewtypeMcpHttpServer(rt, {
    settingsStore: store,
    getSettingsRuntimeStatus: () => ({
      daemon: { state: 'ACTIVE', health: 'active', detail: 'round70 test' },
      activeOverlays: 3,
      activeOverlaysSampledAt: 1_234,
      recentSla: [{ tool: 'newtype.observe', startedAt: 100, elapsedMs: 12.5, withinLocalSla: true, withinHardSla: true }],
    }),
  });
  const base = `http://127.0.0.1:${handle.port}`;
  try {
    assert.equal(handle.settingsUrl, `${base}/settings`);
    assert.equal(rt.getState(), 'ACTIVE');

    const page = await fetch(handle.settingsUrl);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') ?? '', /text\/html/);
    assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    const html = await page.text();
    assert.match(html, /newtype 设置/);
    assert.match(html, /gazeEnabled/);
    assert.match(html, /复制配置/);
    assert.match(html, /Active overlay/);
    assert.equal(/<script[^>]+src=/i.test(html), false, 'settings page must not use external scripts/CDN');
    assert.equal(/https?:\/\/(?!127\.0\.0\.1)/i.test(html), false, 'settings page must not embed external URLs');

    const initial = await fetch(`${base}/api/settings`);
    assert.equal(initial.status, 200);
    assert.match(initial.headers.get('content-type') ?? '', /application\/json/);
    const initialJson = await initial.json() as any;
    assert.equal(initialJson.ok, true);
    assert.deepEqual(initialJson.settings, { ...DEFAULT_NEWTYPE_SETTINGS, httpPort: handle.port });
    assert.equal(initialJson.loadStatus, 'missing');
    assert.equal(initialJson.restartRequired, false);
    assert.equal(initialJson.mcp.endpoint, handle.url);
    assert.equal(initialJson.mcp.auth.mode, 'loopback-only');
    assert.equal(initialJson.mcp.auth.tokenRequired, false);
    assert.equal(initialJson.mcp.clientConfig.mcpServers.newtype.url, handle.url);
    assert.equal(initialJson.readOnly.httpPort.value, handle.port);
    assert.equal(initialJson.status.daemon.health, 'active');
    assert.equal(initialJson.status.activeOverlays, 3);
    assert.equal(initialJson.status.recentSla.length, 1);
    assert.equal(initialJson.status.recentSla[0].elapsedMs, 12.5);
    assert.equal(typeof initialJson.status.sampledAt, 'number');

    let updates = 0;
    store.onChange(() => { updates += 1; });
    const validPost = await fetch(`${base}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ gazeEnabled: false, gazeSidecarEnabled: false, ambientTyping: false, permissionMode: 'read_only' }),
    });
    assert.equal(validPost.status, 200);
    const updatedJson = await validPost.json() as any;
    assert.equal(updatedJson.settings.gazeEnabled, false);
    assert.equal(updatedJson.settings.gazeSidecarEnabled, false);
    assert.equal(updatedJson.settings.ambientTyping, false);
    assert.equal(updatedJson.settings.permissionMode, 'read_only');
    assert.equal(updatedJson.restartRequired, true);
    assert.deepEqual(new Set(updatedJson.restartRequiredFields), new Set(['gazeEnabled', 'gazeSidecarEnabled', 'ambientTyping', 'permissionMode']));
    assert.equal(updatedJson.sources.gazeEnabled, 'file');
    assert.equal(updates, 1);
    const persistedJson = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.equal(persistedJson.gazeEnabled, false);
    assert.equal(persistedJson.permissionMode, 'read_only');
    assert.deepEqual(tempFiles(dir), []);

    const readBack = await fetch(`${base}/api/settings`);
    const readBackJson = await readBack.json() as any;
    assert.equal(readBackJson.persisted.gazeEnabled, false);
    assert.equal(readBackJson.settings.permissionMode, 'read_only');

    // Strict POST validation / content type errors.
    const readOnlyPort = await fetch(`${base}/api/settings`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ httpPort: 40000 }),
    });
    assert.equal(readOnlyPort.status, 400);
    assert.match(JSON.stringify(await readOnlyPort.json()), /read-only/);
    const badSchema = await fetch(`${base}/api/settings`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ permissionMode: 'root' }),
    });
    assert.equal(badSchema.status, 400);
    assert.equal((await badSchema.json() as any).error, 'invalid_settings');
    const unknownField = await fetch(`${base}/api/settings`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ bogus: true }),
    });
    assert.equal(unknownField.status, 400);
    const badJson = await fetch(`${base}/api/settings`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: '{oops',
    });
    assert.equal(badJson.status, 400);
    assert.equal((await badJson.json() as any).error, 'invalid_json');
    const wrongContentType = await fetch(`${base}/api/settings`, {
      method: 'POST', headers: { 'content-type': 'text/plain', origin: base }, body: '{}',
    });
    assert.equal(wrongContentType.status, 415);
    assert.equal(updates, 1, 'rejected posts must not update store/listeners');

    // CSRF / Origin: same-origin passes, any other loopback port or DNS/localhost origin fails.
    for (const origin of ['http://127.0.0.1:1', 'http://127.evil.com', `http://localhost:${handle.port}`, 'null']) {
      const rejected = await fetch(`${base}/api/settings`, {
        method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ ambientClick: false }),
      });
      assert.equal(rejected.status, 403, `origin ${origin} must be rejected`);
      assert.match(await rejected.text(), /forbidden_origin/);
    }
    const crossSite = await fetch(`${base}/api/settings`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' }, body: JSON.stringify({ ambientClick: false }),
    });
    assert.equal(crossSite.status, 403);
    const nonBrowserNoOrigin = await fetch(`${base}/api/settings`);
    assert.equal(nonBrowserNoOrigin.status, 200, 'non-browser loopback client may omit Origin');

    // DNS-rebinding / Host validation rejects non-loopback Host on both HTML and API routes.
    const badHostApi = await rawHttp(`${base}/api/settings`, { headers: { host: 'evil.example' } });
    assert.equal(badHostApi.status, 403);
    assert.match(badHostApi.body, /forbidden_host/);
    const badHostPage = await rawHttp(`${base}/settings`, { headers: { host: `localhost:${handle.port}` } });
    assert.equal(badHostPage.status, 403);
    assert.match(badHostPage.body, /forbidden_host/);

    const postPage = await rawHttp(`${base}/settings`, { method: 'POST', headers: { host: `127.0.0.1:${handle.port}`, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(postPage.status, 405);

    // Top-level MCP tool list must remain exactly the four universal primitives.
    const list = await postMcp(handle.url, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    assert.equal(list.res.status, 200);
    assert.deepEqual(list.json.result.tools.map((tool: { name: string }) => tool.name), [
      'newtype.observe', 'newtype.paint', 'newtype.act', 'newtype.recall',
    ]);
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('round70 persisted settings feed Layer1 runtime startup and settings URL', async () => {
  const dir = tempDir();
  const store = new NewtypeSettingsStore({ filePath: join(dir, 'settings.json'), env: {} });
  await store.update({ gazeEnabled: false, reflexInkEnabled: false, permissionMode: 'read_only' });
  const rpcHandler = (method: string): unknown => {
    if (method === 'layer1.ai.status') {
      return { onnxLoaded: false, asrEnabled: false, asrRunning: false, visionEnabled: false, bufferedAsrEvents: 0 };
    }
    if (method === 'layer1.observe') {
      return { tsMs: Date.now(), ocrWords: [], uia: [], hotkeyEvents: [], asrWordEvents: [], gazeSamples: [], visualSamples: [], inputNacks: [] };
    }
    return {};
  };
  const control = rpcPipe(rpcHandler);
  const background = rpcPipe(rpcHandler);
  const transports: Duplex[] = [control, background];
  const previousSidecar = process.env.NEWTYPE_GAZE_SIDECAR;
  process.env.NEWTYPE_GAZE_SIDECAR = '0';
  let handle: Awaited<ReturnType<typeof startLayer1McpRuntime>> | undefined;
  try {
    handle = await startLayer1McpRuntime({
      transport: 'http',
      host: '127.0.0.1',
      port: 0,
      pollMs: 25,
      settingsStore: store,
      client: { connectTransport: () => transports.shift()!, timeoutMs: 500 },
    });
    assert.ok(handle.url);
    assert.ok(handle.settingsUrl);
    assert.equal(handle.settingsStore, store);
    assert.equal(handle.runtime.executor.getPermissionMode(), 'read_only');
    const connectorOptions = (handle.connector as unknown as { options: { gaze?: boolean; reflexInk?: boolean } }).options;
    assert.equal(connectorOptions.gaze, false, 'persisted gazeEnabled=false must reach connector startup');
    assert.equal(connectorOptions.reflexInk, false, 'persisted reflexInkEnabled=false must reach connector startup');
    const response = await fetch(handle.settingsUrl.replace('/settings', '/api/settings'));
    assert.equal(response.status, 200);
    const payload = await response.json() as any;
    assert.equal(payload.settings.gazeEnabled, false);
    assert.equal(payload.settings.reflexInkEnabled, false);
    assert.equal(payload.settings.permissionMode, 'read_only');
    assert.equal(payload.mcp.endpoint, handle.url);
    assert.equal(Array.isArray(payload.status.recentSla), true);
  } finally {
    if (handle) await handle.close();
    if (previousSidecar === undefined) delete process.env.NEWTYPE_GAZE_SIDECAR;
    else process.env.NEWTYPE_GAZE_SIDECAR = previousSidecar;
    control.destroy();
    background.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
});
