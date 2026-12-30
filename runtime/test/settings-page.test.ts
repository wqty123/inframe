import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_SETTINGS,
  PERMISSION_MODES,
  SETTINGS_KEYS,
  SettingsStore,
  SettingsValidationError,
  defaultSettingsPath,
  validateSettings,
  validateSettingsPatch,
} from '../src/settings-store.js';
import {
  MCP_PRIMITIVES,
  SETTINGS_LOOPBACK_HOST,
  isLoopbackHostHeader,
  isLoopbackSameOrigin,
  startSettingsServer,
} from '../src/settings-server.js';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'newtype-settings-page-'));
}

interface RawResponse { status: number; body: string; headers: Record<string, string | string[] | undefined>; }

function rawHttp(url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: options.method ?? 'GET', headers: options.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        body: Buffer.concat(chunks).toString('utf8'),
        headers: res.headers,
      }));
    });
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function jsonBody(response: RawResponse): any {
  return JSON.parse(response.body) as any;
}

function putJson(base: string, body: unknown, headers: Record<string, string> = {}): Promise<RawResponse> {
  return rawHttp(`${base}/api/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', origin: base, ...headers },
    body: JSON.stringify(body),
  });
}

test('settings store validates, persists atomically, falls back on bad files, and notifies', async () => {
  const dir = tempDir();
  const filePath = join(dir, 'nested', 'newtype-settings.json');
  try {
    const store = new SettingsStore({ filePath });
    assert.equal(store.loadStatus, 'missing');
    assert.deepEqual(store.snapshot(), DEFAULT_SETTINGS);
    assert.equal(store.settings, store.snapshot());
    assert.equal(store.loadError, null);

    const changes: Array<{ gaze: boolean; mcpPort: number }> = [];
    const unsubscribe = store.onChange((next, previous) => {
      changes.push({ gaze: next.gaze, mcpPort: next.mcpPort });
      assert.equal(previous.gaze, true);
    });
    const updated = await store.update({ gaze: false, permissionMode: 'read_only', mcpPort: 39321 });
    assert.equal(updated.gaze, false);
    assert.equal(updated.permissionMode, 'read_only');
    assert.equal(updated.mcpPort, 39321);
    assert.equal(store.loadStatus, 'loaded');
    assert.deepEqual(changes, [{ gaze: false, mcpPort: 39321 }]);
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.deepEqual(raw, store.snapshot());
    assert.deepEqual(Object.keys(raw).sort(), [...SETTINGS_KEYS].sort());
    assert.deepEqual(readdirSync(join(dir, 'nested')), ['newtype-settings.json']);
    unsubscribe();
    await store.update({ gaze: true });
    assert.deepEqual(changes, [{ gaze: false, mcpPort: 39321 }]);
    const reopened = new SettingsStore({ filePath });
    assert.equal(reopened.loadStatus, 'loaded');
    assert.deepEqual(reopened.snapshot(), store.snapshot());

    const beforeInvalid = store.snapshot();
    for (const invalid of [
      {}, { gaze: 'yes' }, { permissionMode: 'admin' }, { mcpPort: 0 }, { mcpPort: 65536 },
      { mcpPort: 1.5 }, { mcpPort: Number.NaN }, { unknownField: true }, null, [],
      { gaze: false, mcpPort: 99999 },
    ]) {
      await assert.rejects(store.update(invalid), SettingsValidationError);
      assert.deepEqual(store.snapshot(), beforeInvalid);
    }
    assert.throws(() => validateSettingsPatch({}), SettingsValidationError);
    assert.throws(() => validateSettings(null), SettingsValidationError);
    assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, mcpPort: 0 }), SettingsValidationError);
    assert.deepEqual(validateSettingsPatch({ gaze: false, mcpPort: 65535 }), { gaze: false, mcpPort: 65535 });
    assert.deepEqual(validateSettings({ ...DEFAULT_SETTINGS }), DEFAULT_SETTINGS);
    assert.deepEqual([...PERMISSION_MODES], ['read_only', 'confirm_writes', 'full_access']);

    // Concurrent patches are serialized in write order and merge without loss.
    const concurrent = await Promise.all([
      store.update({ gaze: true }),
      store.update({ ambientMouse: false, mcpPort: 39322 }),
    ]);
    assert.equal(store.snapshot().gaze, true);
    assert.equal(store.snapshot().ambientMouse, false);
    assert.equal(store.snapshot().mcpPort, 39322);
    assert.equal(concurrent[1].gaze, true);

    // Corrupt JSON and structurally invalid files both fall back to defaults.
    writeFileSync(filePath, '{not valid json', 'utf8');
    const corrupt = new SettingsStore({ filePath });
    assert.equal(corrupt.loadStatus, 'invalid_fallback');
    assert.ok(corrupt.loadError);
    assert.deepEqual(corrupt.snapshot(), DEFAULT_SETTINGS);
    writeFileSync(filePath, JSON.stringify({ gaze: false }), 'utf8');
    const incomplete = new SettingsStore({ filePath });
    assert.equal(incomplete.loadStatus, 'invalid_fallback');
    assert.deepEqual(incomplete.snapshot(), DEFAULT_SETTINGS);
    await corrupt.update({ gaze: false });
    assert.deepEqual(JSON.parse(readFileSync(filePath, 'utf8')), { ...DEFAULT_SETTINGS, gaze: false });
    assert.equal(corrupt.loadStatus, 'loaded');
    assert.equal(corrupt.loadError, null);

    const winPath = defaultSettingsPath({ APPDATA: 'C:\\Users\\demo\\AppData\\Roaming' }, 'win32');
    assert.ok(winPath.endsWith(join('inframe', 'newtype-settings.json')), winPath);
    const customData = defaultSettingsPath({ INFRAME_DATA_DIR: join(dir, 'data') }, 'linux');
    assert.equal(customData, join(dir, 'data', 'newtype-settings.json'));
    const linuxDefault = defaultSettingsPath({ XDG_CONFIG_HOME: join(dir, 'config') }, 'linux');
    assert.equal(linuxDefault, join(dir, 'config', 'inframe', 'newtype-settings.json'));
    assert.ok(sep.length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settings HTTP API is loopback-only, validates PUT and returns the rendered page', async () => {
  const dir = tempDir();
  const filePath = join(dir, 'newtype-settings.json');
  const store = new SettingsStore({ filePath });
  let statusCalls = 0;
  const server = await startSettingsServer({
    store,
    port: 0,
    status: (settings) => {
      statusCalls += 1;
      assert.equal(settings.mcpPort, store.snapshot().mcpPort);
      return {
        winLayer1: { connected: true, detail: 'win-layer1 loopback ready' },
        activeOverlays: 3,
        recentSlaLatencyMs: 12.5,
        auth: { authenticated: true, status: 'loopback-only' },
        mcpEndpoint: 'http://127.0.0.1:39271/mcp',
      };
    },
  });
  try {
    assert.equal(SETTINGS_LOOPBACK_HOST, '127.0.0.1');
    assert.equal(new URL(server.url).hostname, '127.0.0.1');
    const address = server.server.address();
    assert.ok(address && typeof address === 'object');
    assert.equal(address.address, '127.0.0.1');
    assert.equal(address.port, server.port);

    const page = await rawHttp(`${server.url}/`);
    assert.equal(page.status, 200);
    assert.match(String(page.headers['content-type']), /text\/html/);
    assert.match(String(page.headers['content-security-policy']), /default-src 'none'/);
    assert.ok(page.body.includes('眼动'), 'Chinese emotion/toggle label');
    assert.ok(page.body.includes('反射墨迹'));
    assert.ok(page.body.includes('权限模式'));
    assert.ok(page.body.includes('实时运行状态'));
    assert.ok(page.body.includes('PUT') || page.body.includes("method: 'PUT'") || page.body.includes('method: \'PUT\''));
    assert.ok(page.body.includes("fetch('/api/settings'"));
    for (const forbidden of ['http://', 'https://', '<script src=', '<link ', '@import', 'url(//']) {
      assert.equal(page.body.includes(forbidden), false, `self-contained HTML must not contain ${forbidden}`);
    }

    const settingsGet = jsonBody(await rawHttp(`${server.url}/api/settings`));
    assert.equal(settingsGet.ok, true);
    assert.deepEqual(settingsGet.settings, DEFAULT_SETTINGS);
    assert.equal(settingsGet.mcp.endpoint, 'http://127.0.0.1:39271/mcp');
    assert.equal(settingsGet.mcp.clientConfig.mcpServers.inframe.url, settingsGet.mcp.endpoint);
    assert.equal(settingsGet.mcp.auth.mode, 'loopback-only');

    const changes: Array<boolean> = [];
    const off = store.onChange((next) => changes.push(next.gaze));
    const saved = jsonBody(await putJson(server.url, { gaze: false, permissionMode: 'full_access', mcpPort: 41234 }));
    assert.equal(saved.ok, true);
    assert.equal(saved.settings.gaze, false);
    assert.equal(saved.settings.permissionMode, 'full_access');
    assert.equal(saved.settings.mcpPort, 41234);
    assert.equal(saved.mcp.endpoint, 'http://127.0.0.1:41234/mcp');
    assert.deepEqual(saved.changed.sort(), ['gaze', 'mcpPort', 'permissionMode']);
    assert.deepEqual(changes, [false]);
    off();
    assert.equal(store.snapshot().gaze, false);
    assert.equal((await rawHttp(`${server.url}/api/settings`)).status, 200);

    const stable = store.snapshot();
    for (const invalid of [
      {}, { gaze: 'yes' }, { permissionMode: 'admin' }, { mcpPort: 0 }, { mcpPort: 65536 },
      { mcpPort: 1.5 }, { unknownField: true }, { gaze: false, extra: 1 },
    ]) {
      const bad = await putJson(server.url, invalid);
      assert.equal(bad.status, 400, JSON.stringify(invalid));
      assert.equal(jsonBody(bad).error, 'invalid_settings');
      assert.ok(Array.isArray(jsonBody(bad).issues));
      assert.deepEqual(store.snapshot(), stable);
    }
    const invalidJson = await rawHttp(`${server.url}/api/settings`, {
      method: 'PUT', headers: { 'content-type': 'application/json', origin: server.url }, body: '{bad',
    });
    assert.equal(invalidJson.status, 400);
    assert.equal(jsonBody(invalidJson).error, 'invalid_json');
    const wrongType = await rawHttp(`${server.url}/api/settings`, {
      method: 'PUT', headers: { origin: server.url }, body: '{}',
    });
    assert.equal(wrongType.status, 415);
    const wrongMethod = await rawHttp(`${server.url}/api/settings`, { method: 'POST', headers: { origin: server.url }, body: '{}' });
    assert.equal(wrongMethod.status, 405);

    // CSRF: mutating requests need a same-origin Origin, and Host must be loopback.
    const missingOrigin = await rawHttp(`${server.url}/api/settings`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ gaze: true }),
    });
    assert.equal(missingOrigin.status, 403);
    assert.equal(jsonBody(missingOrigin).error, 'origin_required');
    const evilOrigin = await putJson(server.url, { gaze: true }, { origin: 'http://evil.example' });
    assert.equal(evilOrigin.status, 403);
    assert.equal(jsonBody(evilOrigin).error, 'forbidden_origin');
    const wrongPortOrigin = await putJson(server.url, { gaze: true }, { origin: `http://127.0.0.1:${server.port + 1}` });
    assert.equal(wrongPortOrigin.status, 403);
    const evilHost = await rawHttp(`${server.url}/api/settings`, { headers: { host: 'evil.example' } });
    assert.equal(evilHost.status, 403);
    assert.equal(jsonBody(evilHost).error, 'forbidden_host');
    const wrongHost = await rawHttp(`${server.url}/api/settings`, { headers: { host: `127.0.0.1:${server.port + 1}` } });
    assert.equal(wrongHost.status, 403);
    const evilOriginGet = await rawHttp(`${server.url}/api/settings`, { headers: { origin: 'http://evil.example' } });
    assert.equal(evilOriginGet.status, 403);
    assert.deepEqual(store.snapshot(), stable);

    const status = jsonBody(await rawHttp(`${server.url}/api/status`));
    assert.equal(status.ok, true);
    assert.equal(statusCalls, 1);
    assert.equal(status.winLayer1.connected, true);
    assert.equal(status.winLayer1.detail, 'win-layer1 loopback ready');
    assert.equal(status.activeOverlays, 3);
    assert.equal(status.recentSlaLatencyMs, 12.5);
    assert.equal(status.auth.authenticated, true);
    assert.equal(status.auth.status, 'loopback-only');
    assert.equal(status.mcp.endpoint, 'http://127.0.0.1:39271/mcp');
    assert.equal(status.mcpEndpoint, status.mcp.endpoint);
    assert.equal(status.mcp.clientConfig.mcpServers.inframe.url, status.mcp.endpoint);
    assert.deepEqual([...status.mcp.primitives], [...MCP_PRIMITIVES]);
    assert.deepEqual([...MCP_PRIMITIVES], ['inframe.observe', 'inframe.paint', 'inframe.act', 'inframe.recall']);
    assert.equal(typeof status.sampledAt, 'number');

    assert.equal(isLoopbackHostHeader('127.0.0.1:1234', 1234), true);
    assert.equal(isLoopbackHostHeader('localhost:1234', 1234), true);
    assert.equal(isLoopbackHostHeader('127.0.0.1:9999', 1234), false);
    assert.equal(isLoopbackHostHeader('evil.example', 1234), false);
    assert.equal(isLoopbackSameOrigin('http://127.0.0.1:1234', '127.0.0.1:1234', 1234), true);
    assert.equal(isLoopbackSameOrigin('https://127.0.0.1:1234', '127.0.0.1:1234', 1234), false);
    assert.equal(isLoopbackSameOrigin('http://evil.example', '127.0.0.1:1234', 1234), false);
    assert.equal(isLoopbackSameOrigin(undefined, '127.0.0.1:1234', 1234), false);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settings server uses safe default status and reports unavailable providers', async () => {
  const dir = tempDir();
  const store = new SettingsStore({ filePath: join(dir, 'newtype-settings.json') });
  const server = await startSettingsServer({ store, port: 0 });
  try {
    const status = jsonBody(await rawHttp(`${server.url}/api/status`));
    assert.equal(status.ok, true);
    assert.equal(status.winLayer1.connected, false);
    assert.equal(status.activeOverlays, 0);
    assert.equal(status.recentSlaLatencyMs, null);
    assert.equal(status.auth.authenticated, false);
    assert.equal(status.mcp.endpoint, 'http://127.0.0.1:39271/mcp');
    assert.equal(status.mcp.primitives.length, 4);
  } finally {
    await server.close();
  }
  const failing = await startSettingsServer({
    store, port: 0, status: () => { throw new Error('unavailable'); },
  });
  try {
    const response = await rawHttp(`${failing.url}/api/status`);
    assert.equal(response.status, 503);
    assert.equal(jsonBody(response).error, 'status_unavailable');
  } finally {
    await failing.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
