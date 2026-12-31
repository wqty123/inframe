import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { NewtypeRuntime, startNewtypeMcpHttpServer } from '../src/index.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_SETTINGS, PERMISSION_MODES, SETTINGS_KEYS, SettingsStore, SettingsValidationError,
  defaultSettingsPath, validateSettings, validateSettingsPatch,
} from '../src/settings-store.js';
import { NewtypeSettingsStore } from '../src/settings.js';
import { settingsEnvWithCliPermissionMode } from '../src/settings-http.js';
import { MCP_PRIMITIVES, SETTINGS_LOOPBACK_HOST, startSettingsServer } from '../src/settings-server.js';

function tempDir(): string { return mkdtempSync(join(tmpdir(), 'newtype-settings-page-')); }
interface RawResponse { status: number; body: string; headers: Record<string, string | string[] | undefined>; }
function rawHttp(url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: options.method ?? 'GET', headers: options.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
    });
    req.on('error', reject); if (options.body !== undefined) req.write(options.body); req.end();
  });
}
function jsonBody(r: RawResponse): any { return JSON.parse(r.body); }

test('settings store facade shares the canonical JSON source, validation, atomic writes and notifications', async () => {
  const dir = tempDir(); const filePath = join(dir, 'nested', 'settings.json');
  try {
    const store = new SettingsStore({ filePath, env: {} });
    assert.equal(store.loadStatus, 'missing');
    assert.deepEqual(store.snapshot(), DEFAULT_SETTINGS);
    assert.deepEqual(Object.keys(store.snapshot()).sort(), [...SETTINGS_KEYS].sort());
    const changes: Array<{ gaze: boolean; mcpPort: number }> = [];
    const off = store.onChange((next, previous) => { changes.push({ gaze: next.gaze, mcpPort: next.mcpPort }); assert.equal(previous.gaze, true); });
    const updated = await store.update({ gaze: false, permissionMode: 'read_only', mcpPort: 39321 });
    assert.equal(updated.gaze, false); assert.equal(updated.permissionMode, 'read_only'); assert.equal(updated.mcpPort, 39321);
    assert.equal(store.loadStatus, 'loaded'); assert.deepEqual(changes, [{ gaze: false, mcpPort: 39321 }]);
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.equal(raw.version, 1); assert.equal(raw.gazeEnabled, false); assert.equal(raw.permissionMode, 'read_only'); assert.equal(raw.mcpPort, 39321);
    assert.equal('gaze' in raw, false, 'canonical legacy schema remains the one on-disk shape');
    assert.deepEqual(readdirSync(join(dir, 'nested')), ['settings.json']);
    const canonical = new NewtypeSettingsStore({ filePath, env: {} });
    assert.equal(canonical.snapshot().settings.gazeEnabled, false); assert.equal(canonical.snapshot().mcpPort, 39321);
    assert.deepEqual(new SettingsStore({ legacyStore: canonical }).snapshot(), store.snapshot());
    off(); await store.update({ gaze: true }); assert.deepEqual(changes, [{ gaze: false, mcpPort: 39321 }]);

    const stable = store.snapshot();
    for (const invalid of [{}, { gaze: 'yes' }, { permissionMode: 'admin' }, { mcpPort: 0 }, { mcpPort: 65536 }, { mcpPort: 1.5 }, { unknownField: true }, null, []]) {
      await assert.rejects(store.update(invalid), SettingsValidationError);
      assert.deepEqual(store.snapshot(), stable);
    }
    assert.throws(() => validateSettingsPatch({}), SettingsValidationError);
    assert.throws(() => validateSettings({ ...DEFAULT_SETTINGS, mcpPort: 0 }), SettingsValidationError);
    assert.deepEqual(validateSettingsPatch({ gaze: false, mcpPort: 65535 }), { gaze: false, mcpPort: 65535 });
    assert.deepEqual(validateSettings({ ...DEFAULT_SETTINGS }), DEFAULT_SETTINGS);
    assert.deepEqual([...PERMISSION_MODES], ['read_only', 'confirm_writes', 'full_access']);
    await Promise.all([store.update({ gaze: true }), store.update({ ambientMouse: false, mcpPort: 39322 })]);
    assert.equal(store.snapshot().gaze, true); assert.equal(store.snapshot().ambientMouse, false); assert.equal(store.snapshot().mcpPort, 39322);
    writeFileSync(filePath, '{not valid json', 'utf8');
    const corrupt = new SettingsStore({ filePath, env: {} });
    assert.equal(corrupt.loadStatus, 'invalid_fallback'); assert.ok(corrupt.loadError); assert.deepEqual(corrupt.snapshot(), DEFAULT_SETTINGS);
    await corrupt.update({ gaze: false });
    assert.equal(JSON.parse(readFileSync(filePath, 'utf8')).gazeEnabled, false);
    assert.equal(corrupt.loadStatus, 'loaded');
    const customData = defaultSettingsPath({ NEWTYPE_DATA_DIR: join(dir, 'data') });
    assert.equal(customData, join(dir, 'data', 'settings.json'));
    assert.ok(defaultSettingsPath({}).endsWith(join('.newtype', 'settings.json')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI --permission-mode lock wins even with envPriority=default and is exposed honestly', async () => {
  const dir = tempDir(); const filePath = join(dir, 'settings.json');
  try {
    const base = new NewtypeSettingsStore({ filePath, env: {} });
    await base.update({ permissionMode: 'full_access' });
    const env = settingsEnvWithCliPermissionMode({ NEWTYPE_PERMISSION_MODE: 'full_access' }, 'read_only');
    assert.equal(env.NEWTYPE_PERMISSION_MODE, 'read_only');
    const locked = new NewtypeSettingsStore({ filePath, env, envPriority: 'default' });
    const snap = locked.snapshot();
    assert.equal(snap.settings.permissionMode, 'read_only', 'explicit CLI lock outranks persisted full_access');
    assert.equal(snap.sources.permissionMode, 'env');
    assert.deepEqual(snap.cliLockedFields, ['permissionMode']);
    assert.equal(snap.envOverrides.includes('permissionMode'), true);
    let called = 0; locked.setLiveApplier((event) => { called += event.changedFields.length; return event.changedFields; });
    const updated = await locked.update({ permissionMode: 'confirm_writes', gazeEnabled: false });
    assert.equal(updated.settings.permissionMode, 'read_only');
    assert.equal(updated.settings.gazeEnabled, false);
    assert.equal(called, 1, 'only unlocked gazeEnabled may be live-applied');
    assert.deepEqual(updated.cliLockedFields, ['permissionMode']);
    const directLock = new NewtypeSettingsStore({ filePath, env: {}, cliPermissionMode: 'confirm_writes' });
    assert.equal(directLock.snapshot().settings.permissionMode, 'confirm_writes');
    assert.deepEqual(directLock.snapshot().cliLockedFields, ['permissionMode']);
    assert.throws(() => settingsEnvWithCliPermissionMode({}, 'root'), /invalid permission mode/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('on-demand loopback server uses the shared handler, unified page and legacy API fields', async () => {
  const dir = tempDir(); const filePath = join(dir, 'settings.json');
  const store = new SettingsStore({ filePath, env: {} });
  let statusCalls = 0;
  const server = await startSettingsServer({ store, port: 0, status: () => { statusCalls += 1; return { winLayer1: { connected: true, detail: 'win-layer1 ok' }, activeOverlays: 3, recentSlaLatencyMs: 12.5, auth: { authenticated: true, status: 'loopback-only' } }; } });
  try {
    assert.equal(SETTINGS_LOOPBACK_HOST, '127.0.0.1');
    assert.equal(new URL(server.url).hostname, '127.0.0.1');
    const address = server.server.address(); assert.ok(address && typeof address === 'object'); assert.equal(address.address, '127.0.0.1');
    const page = await rawHttp(`${server.url}/settings`); assert.equal(page.status, 200); assert.match(String(page.headers['content-type']), /text\/html/);
    for (const token of ['newtype 设置', 'gazeEnabled', '复制配置', 'Active overlay', 'appliedLive', 'restartRequiredFields', 'applied-live-note', 'effective-note', 'mcp-primitives', 'mcp-loopback', '已热生效', '需重启', 'MCP 原语', 'CLI locked']) assert.ok(page.body.includes(token), `missing ${token}`);
    for (const forbidden of ['http://', 'https://', '<script src=', '@import']) assert.equal(page.body.includes(forbidden), false, forbidden);
    const root = await rawHttp(`${server.url}/`); assert.equal(root.status, 200); assert.equal(root.body, page.body);
    const initial = jsonBody(await rawHttp(`${server.url}/api/settings`));
    assert.equal(initial.ok, true); assert.equal(initial.settings.gazeEnabled, true);
    assert.equal(initial.settings.permissionMode, 'confirm_writes'); assert.equal(initial.settings.httpPort, 39271);
    assert.equal(initial.cliLockedFields.length, 0); assert.equal(initial.mcpPort, 39271);
    assert.equal(initial.mcp.endpoint, 'http://127.0.0.1:39271/mcp');
    const saved = jsonBody(await rawHttp(`${server.url}/api/settings`, { method: 'PUT', headers: { 'content-type': 'application/json', origin: server.url }, body: JSON.stringify({ gazeEnabled: false, mcpPort: 41234, permissionMode: 'full_access' }) }));
    assert.equal(saved.settings.gazeEnabled, false); assert.equal(saved.settings.permissionMode, 'full_access'); assert.equal(saved.mcpPort, 41234);
    assert.equal(store.snapshot().gaze, false); assert.equal(store.snapshot().mcpPort, 41234);
    const post = await rawHttp(`${server.url}/api/settings`, { method: 'POST', headers: { 'content-type': 'application/json', origin: server.url }, body: JSON.stringify({ ambientMouse: false }) });
    assert.equal(post.status, 200);
    const bad = await rawHttp(`${server.url}/api/settings`, { method: 'PUT', headers: { 'content-type': 'application/json', origin: server.url }, body: JSON.stringify({ gazeEnabled: 'yes' }) });
    assert.equal(bad.status, 400); assert.equal(jsonBody(bad).error, 'invalid_settings');
    assert.equal((await rawHttp(`${server.url}/api/settings`, { headers: { origin: 'http://evil.example' } })).status, 403);
    assert.equal((await rawHttp(`${server.url}/api/settings`, { headers: { host: 'evil.example' } })).status, 403);
    const status = jsonBody(await rawHttp(`${server.url}/api/status`)); assert.ok(statusCalls >= 1);
    assert.equal(status.winLayer1.connected, true); assert.equal(status.winLayer1.detail, 'win-layer1 ok'); assert.equal(status.activeOverlays, 3);
    assert.equal(status.recentSlaLatencyMs, 12.5); assert.equal(status.auth.status, 'loopback-only');
    assert.equal(status.mcp.endpoint, 'http://127.0.0.1:41234/mcp');
    assert.deepEqual([...status.mcp.primitives], [...MCP_PRIMITIVES]);
    assert.deepEqual([...MCP_PRIMITIVES], ['newtype.observe', 'newtype.paint', 'newtype.act', 'newtype.recall']);
  } finally { await server.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('settings server reports provider failures and has no duplicate standalone store', async () => {
  const dir = tempDir(); const store = new SettingsStore({ filePath: join(dir, 'settings.json'), env: {} });
  const failing = await startSettingsServer({ store, port: 0, status: () => { throw new Error('unavailable'); } });
  try {
    const status = jsonBody(await rawHttp(`${failing.url}/api/status`));
    assert.equal(status.winLayer1.connected, false);
  } finally { await failing.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('live MCP HTTP server serves the unified page plus /api/status and accepts PUT', async () => {
  const dir = tempDir();
  const store = new NewtypeSettingsStore({ filePath: join(dir, 'settings.json'), env: {} });
  const rt = new NewtypeRuntime();
  const handle = await startNewtypeMcpHttpServer(rt, { settingsStore: store });
  const base = `http://127.0.0.1:${handle.port}`;
  try {
    const page = await fetch(handle.settingsUrl);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.ok(html.includes('newtype 设置')); assert.ok(html.includes('CLI locked'));
    const root = await fetch(base + '/'); assert.equal(root.status, 200);
    const status = jsonBody(await rawHttp(base + '/api/status'));
    assert.equal(status.ok, true); assert.equal(typeof status.winLayer1.connected, 'boolean');
    assert.ok(Array.isArray(status.mcp.primitives)); assert.equal(status.mcp.primitives.length, 4);
    const put = await rawHttp(base + '/api/settings', { method: 'PUT', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ gazeEnabled: false, mcpPort: 41235 }) });
    assert.equal(put.status, 200);
    assert.equal(store.snapshot().settings.gazeEnabled, false); assert.equal(store.snapshot().mcpPort, 41235);
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runtime CLI --settings launches the on-demand loopback page without daemon or env configuration', async () => {
  const dir = tempDir();
  const mainPath = fileURLToPath(new URL('../src/layer1-mcp-main.js', import.meta.url));
  const child = spawn(process.execPath, [mainPath, '--settings', '--settings-port', '0', '--permission-mode', 'read_only'], {
    env: { ...process.env, NEWTYPE_DATA_DIR: dir, NEWTYPE_GAZE_SIDECAR: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  try {
    const pageUrl = await new Promise<string>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error('CLI settings page did not start: ' + stderr)), 15000);
      timer.unref();
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
        const match = /newtype settings page \(on-demand loopback\): (\S+)/.exec(stderr);
        const url = match?.[1];
        if (url) { clearTimeout(timer); resolveReady(url); }
      });
      child.once('exit', (code) => { clearTimeout(timer); rejectReady(new Error('CLI exited ' + code + ': ' + stderr)); });
    });
    const response = await fetch(pageUrl);
    assert.equal(response.status, 200);
    const api = jsonBody(await rawHttp(pageUrl.replace('/settings', '/api/settings')));
    assert.equal(api.settings.permissionMode, 'read_only');
    assert.deepEqual(api.cliLockedFields, ['permissionMode']);
    assert.equal(api.settings.gazeEnabled, true);
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([once(child, 'exit'), new Promise((r) => setTimeout(r, 3000))]);
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
