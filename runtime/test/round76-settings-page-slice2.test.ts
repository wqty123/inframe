import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import test from 'node:test';
import {
  NEWTYPE_SETTINGS_ENV_KEYS,
  NewtypeRuntime,
  NewtypeSettingsStore,
  SettingsValidationError,
  startNewtypeMcpHttpServer,
  startLayer1McpRuntime,
  type NewtypeSettingKey,
} from '../src/index.js';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'newtype-settings-round76-'));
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

const LIVE_KEYS: readonly NewtypeSettingKey[] = ['gazeEnabled', 'reflexInkEnabled', 'permissionMode'];

function createLiveApplier(live: Record<string, unknown>, calls: Array<{ changedFields: readonly NewtypeSettingKey[]; next: any }>): (event: any) => readonly NewtypeSettingKey[] {
  return (event: any) => {
    calls.push({ changedFields: event.changedFields, next: event.next });
    const applied: NewtypeSettingKey[] = [];
    for (const key of event.changedFields as readonly NewtypeSettingKey[]) {
      if (!LIVE_KEYS.includes(key)) continue;
      live[key] = event.next.settings[key];
      applied.push(key);
    }
    return applied;
  };
}

test('round76 store live applier runs before listeners, classifies live vs restart and honours env lock', async () => {
  const dir = tempDir();
  const filePath = join(dir, 'settings.json');
  try {
    const store = new NewtypeSettingsStore({ filePath, env: {} });
    const live: Record<string, unknown> = {};
    const calls: Array<{ changedFields: readonly NewtypeSettingKey[]; next: any }> = [];
    store.setLiveApplier(createLiveApplier(live, calls));
    const changes: Array<{ appliedLive: readonly NewtypeSettingKey[]; restartRequiredFields: readonly NewtypeSettingKey[] }> = [];
    store.onChange((snapshot) => {
      changes.push({ appliedLive: snapshot.appliedLiveFields, restartRequiredFields: snapshot.restartRequiredFields });
    });
    const updated = await store.update({
      gazeEnabled: false,
      reflexInkEnabled: false,
      permissionMode: 'read_only',
      gazeSidecarEnabled: false,
      ambientTyping: false,
    });
    assert.equal(calls.length, 1, 'one live callback per persisted update');
    assert.deepEqual(new Set(calls[0]!.changedFields), new Set(['gazeEnabled', 'gazeSidecarEnabled', 'reflexInkEnabled', 'ambientTyping', 'permissionMode']));
    assert.deepEqual(new Set(updated.appliedLiveFields), new Set(['gazeEnabled', 'reflexInkEnabled', 'permissionMode']));
    assert.deepEqual(new Set(updated.restartRequiredFields), new Set(['gazeSidecarEnabled', 'ambientTyping']));
    assert.equal(updated.restartRequired, true);
    assert.deepEqual(live, { gazeEnabled: false, reflexInkEnabled: false, permissionMode: 'read_only' });
    assert.equal(changes.length, 1, 'listeners observe the post-live-apply snapshot');
    assert.deepEqual(new Set(changes[0]!.appliedLive), new Set(['gazeEnabled', 'reflexInkEnabled', 'permissionMode']));
    assert.deepEqual(new Set(changes[0]!.restartRequiredFields), new Set(['gazeSidecarEnabled', 'ambientTyping']));
    const onDisk = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.equal(onDisk.gazeEnabled, false);
    assert.equal(onDisk.gazeSidecarEnabled, false);
    assert.equal(onDisk.ambientTyping, false);
    assert.equal(onDisk.permissionMode, 'read_only');

    // Unsupported fields remain restartRequired and never become appliedLive.
    const second = await store.update({ ambientMouse: false });
    assert.equal(calls.length, 2);
    assert.deepEqual(new Set(second.restartRequiredFields), new Set(['gazeSidecarEnabled', 'ambientTyping', 'ambientMouse']));
    assert.deepEqual(new Set(second.appliedLiveFields), new Set(['gazeEnabled', 'reflexInkEnabled', 'permissionMode']));

    // A throwing live hook fails closed: persistence succeeds, but the field needs restart.
    store.setLiveApplier(() => { throw new Error('simulated live failure'); });
    const failedLive = await store.update({ permissionMode: 'full_access' });
    assert.deepEqual(new Set(failedLive.restartRequiredFields), new Set(['gazeSidecarEnabled', 'ambientTyping', 'ambientMouse', 'permissionMode']));
    assert.equal(failedLive.appliedLiveFields.includes('permissionMode'), false);
    assert.equal(JSON.parse(readFileSync(filePath, 'utf8')).permissionMode, 'full_access');

    // Schema-invalid updates must fail closed before persistence or live callbacks.
    const callCountBeforeInvalid = calls.length;
    const bytesBeforeInvalid = readFileSync(filePath, 'utf8');
    await assert.rejects(store.update({ gazeEnabled: 'not-a-boolean' }), SettingsValidationError);
    await assert.rejects(store.update({ httpPort: 40000 }), /read-only/);
    assert.equal(calls.length, callCountBeforeInvalid);
    assert.equal(readFileSync(filePath, 'utf8'), bytesBeforeInvalid);

    // Env-locked fields are excluded from candidate fields and never hot-modified.
    const envPath = join(dir, 'env-settings.json');
    const envStore = new NewtypeSettingsStore({
      filePath: envPath,
      env: { [NEWTYPE_SETTINGS_ENV_KEYS.gazeEnabled]: '1', [NEWTYPE_SETTINGS_ENV_KEYS.permissionMode]: 'read_only' },
    });
    const envLive: Record<string, unknown> = {};
    const envCalls: Array<{ changedFields: readonly NewtypeSettingKey[]; next: any }> = [];
    envStore.setLiveApplier(createLiveApplier(envLive, envCalls));
    const envUpdated = await envStore.update({ gazeEnabled: false, permissionMode: 'full_access' });
    assert.equal(envCalls.length, 0, 'env-locked fields must not invoke the live callback');
    assert.equal(envUpdated.settings.gazeEnabled, true);
    assert.equal(envUpdated.settings.permissionMode, 'read_only');
    assert.equal(envUpdated.persisted.gazeEnabled, false);
    assert.equal(envUpdated.persisted.permissionMode, 'full_access');
    assert.deepEqual(envUpdated.envOverrides, ['gazeEnabled', 'permissionMode']);
    assert.deepEqual(envUpdated.appliedLiveFields, []);
    assert.deepEqual(envUpdated.restartRequiredFields, []);
    assert.equal(envUpdated.sources.gazeEnabled, 'env');
    assert.equal(envUpdated.sources.permissionMode, 'env');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('round76 HTTP settings API/page expose appliedLive, restartRequired and read-only four-primitive loopback status', async () => {
  const dir = tempDir();
  const store = new NewtypeSettingsStore({ filePath: join(dir, 'settings.json'), env: {} });
  const live: Record<string, unknown> = {};
  const calls: Array<{ changedFields: readonly NewtypeSettingKey[]; next: any }> = [];
  store.setLiveApplier(createLiveApplier(live, calls));
  const rt = new NewtypeRuntime();
  const handle = await startNewtypeMcpHttpServer(rt, { settingsStore: store });
  const base = `http://127.0.0.1:${handle.port}`;
  try {
    const page = await fetch(handle.settingsUrl);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    const html = await page.text();
    for (const token of ['appliedLive', 'restartRequiredFields', 'applied-live-note', 'effective-note', 'mcp-primitives', 'mcp-loopback', '已热生效', '需重启', 'MCP 原语']) {
      assert.equal(html.includes(token), true, `settings page missing ${token}`);
    }
    assert.equal(/<script[^>]+src=/i.test(html), false);
    assert.equal(/window\.open\s*\(|window\.focus\s*\(/.test(html), false, 'settings page must not auto-open or steal focus');
    assert.equal(/https?:\/\/(?!127\.0\.0\.1)/i.test(html), false);

    const initial = await fetch(`${base}/api/settings`);
    const initialJson = await initial.json() as any;
    assert.deepEqual(initialJson.appliedLive, []);
    assert.deepEqual(initialJson.restartRequiredFields, []);
    assert.deepEqual(initialJson.envLockedFields, []);
    assert.equal(initialJson.mcp.readOnlyStatus.primitives.count, 4);
    assert.deepEqual(initialJson.mcp.readOnlyStatus.primitives.names, ['newtype.observe', 'newtype.paint', 'newtype.act', 'newtype.recall']);
    assert.equal(initialJson.mcp.readOnlyStatus.primitives.universalOnly, true);
    assert.equal(initialJson.mcp.readOnlyStatus.loopback.status, 'loopback-ready');
    assert.equal(initialJson.mcp.readOnlyStatus.loopback.loopbackOnly, true);
    assert.equal(initialJson.mcp.readOnlyStatus.loopback.host, '127.0.0.1');
    assert.equal(initialJson.mcp.readOnlyStatus.loopback.endpoint, handle.url);
    assert.equal(initialJson.mcp.readOnlyStatus.tokenExposed, false);
    assert.equal(Object.prototype.hasOwnProperty.call(initialJson.mcp.auth, 'token'), false);
    assert.equal(/Bearer\s+[A-Za-z0-9._-]+/.test(JSON.stringify(initialJson)), false);

    const hotAndRestart = await fetch(`${base}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ gazeEnabled: false, reflexInkEnabled: false, permissionMode: 'read_only', gazeSidecarEnabled: false, ambientTyping: false }),
    });
    assert.equal(hotAndRestart.status, 200);
    const updated = await hotAndRestart.json() as any;
    assert.equal(calls.length, 1);
    assert.deepEqual(updated.appliedLive, ['gazeEnabled', 'reflexInkEnabled', 'permissionMode']);
    assert.deepEqual(updated.restartRequiredFields, ['gazeSidecarEnabled', 'ambientTyping']);
    assert.equal(updated.restartRequired, true);
    assert.deepEqual(live, { gazeEnabled: false, reflexInkEnabled: false, permissionMode: 'read_only' });
    assert.equal(updated.settings.gazeEnabled, false);
    assert.equal(updated.mcp.readOnlyStatus.primitives.count, 4);

    // The read-back page/API remains clear about both lists after reload.
    const readBack = await fetch(`${base}/api/settings`);
    const readBackJson = await readBack.json() as any;
    assert.deepEqual(readBackJson.appliedLive, ['gazeEnabled', 'reflexInkEnabled', 'permissionMode']);
    assert.deepEqual(readBackJson.restartRequiredFields, ['gazeSidecarEnabled', 'ambientTyping']);

    // Invalid payloads/content type and same-origin/Host guards fail closed before live callbacks.
    const callsBeforeBad = calls.length;
    const badSchema = await fetch(`${base}/api/settings`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ permissionMode: 'root' }),
    });
    assert.equal(badSchema.status, 400);
    assert.equal((await badSchema.json() as any).error, 'invalid_settings');
    const badJson = await fetch(`${base}/api/settings`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: '{oops',
    });
    assert.equal(badJson.status, 400);
    const wrongMedia = await fetch(`${base}/api/settings`, {
      method: 'POST', headers: { 'content-type': 'text/plain', origin: base }, body: '{}',
    });
    assert.equal(wrongMedia.status, 415);
    assert.equal(calls.length, callsBeforeBad, 'rejected payloads must not invoke live callbacks');

    for (const origin of ['http://127.0.0.1:1', 'http://localhost:' + handle.port, 'null']) {
      const rejected = await fetch(`${base}/api/settings`, {
        method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ gazeEnabled: true }),
      });
      assert.equal(rejected.status, 403);
    }
    const crossSite = await fetch(`${base}/api/settings`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' }, body: JSON.stringify({ gazeEnabled: true }),
    });
    assert.equal(crossSite.status, 403);
    const badHost = await rawHttp(`${base}/api/settings`, { headers: { host: 'evil.example' } });
    assert.equal(badHost.status, 403);
    assert.match(badHost.body, /forbidden_host/);
    assert.equal(calls.length, callsBeforeBad);

    // Top-level MCP tool list stays exactly the four universal primitives.
    const list = await postMcp(handle.url, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    assert.equal(list.res.status, 200);
    assert.deepEqual(list.json.result.tools.map((tool: { name: string }) => tool.name), [
      'newtype.observe', 'newtype.paint', 'newtype.act', 'newtype.recall',
    ]);

    // Traceability without exposing any token: summary has no token value field.
    const text = JSON.stringify(initialJson);
    assert.equal(/sessionToken|accessToken|authorization/i.test(text), false);
    assert.equal(JSON.stringify(updated).includes('tokenRequired":false'), true);
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('round76 env-locked settings cannot be hot-applied through the HTTP control plane', async () => {
  const dir = tempDir();
  const store = new NewtypeSettingsStore({
    filePath: join(dir, 'settings.json'),
    env: { [NEWTYPE_SETTINGS_ENV_KEYS.gazeEnabled]: '1', [NEWTYPE_SETTINGS_ENV_KEYS.permissionMode]: 'read_only' },
  });
  const live: Record<string, unknown> = {};
  const calls: Array<{ changedFields: readonly NewtypeSettingKey[]; next: any }> = [];
  store.setLiveApplier(createLiveApplier(live, calls));
  const handle = await startNewtypeMcpHttpServer(new NewtypeRuntime(), { settingsStore: store });
  const base = `http://127.0.0.1:${handle.port}`;
  try {
    const response = await fetch(`${base}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ gazeEnabled: false, permissionMode: 'full_access' }),
    });
    assert.equal(response.status, 200);
    const json = await response.json() as any;
    assert.equal(calls.length, 0);
    assert.equal(json.settings.gazeEnabled, true, 'env override wins over file');
    assert.equal(json.settings.permissionMode, 'read_only');
    assert.equal(json.persisted.gazeEnabled, false);
    assert.equal(json.persisted.permissionMode, 'full_access');
    assert.deepEqual(json.appliedLive, []);
    assert.deepEqual(json.restartRequiredFields, []);
    assert.deepEqual(json.envLockedFields, ['gazeEnabled', 'permissionMode']);
    assert.deepEqual(new Set(json.envOverrides), new Set(['gazeEnabled', 'permissionMode']));
    assert.equal(json.sources.gazeEnabled, 'env');
    assert.equal(json.sources.permissionMode, 'env');
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('round76 Layer1 runtime hot-applies gaze/reflex/permission without restart or shell exec', async () => {
  const dir = tempDir();
  const store = new NewtypeSettingsStore({ filePath: join(dir, 'settings.json'), env: {} });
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
    assert.ok(handle.settingsUrl);
    const base = new URL(handle.url!).origin;
    assert.equal(handle.connector.gazeEnabled, true);
    assert.equal(handle.connector.reflexInkEnabled, true);
    assert.equal(handle.runtime.executor.getPermissionMode(), 'confirm_writes');

    const response = await fetch(`${base}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({
        gazeEnabled: false, reflexInkEnabled: false, permissionMode: 'read_only', gazeSidecarEnabled: false, ambientTyping: false,
      }),
    });
    assert.equal(response.status, 200);
    const json = await response.json() as any;
    assert.deepEqual(json.appliedLive, ['gazeEnabled', 'reflexInkEnabled', 'permissionMode']);
    assert.deepEqual(json.restartRequiredFields, ['gazeSidecarEnabled', 'ambientTyping']);
    assert.equal(json.restartRequired, true);
    assert.equal(handle.connector.gazeEnabled, false, 'gaze hot-applied to live connector');
    assert.equal(handle.connector.reflexInkEnabled, false, 'reflex ink hot-applied to live connector');
    assert.equal(handle.runtime.executor.getPermissionMode(), 'read_only', 'permission mode hot-applied to executor');
    assert.equal(json.mcp.readOnlyStatus.primitives.count, 4);
    assert.equal(json.mcp.readOnlyStatus.loopback.loopbackOnly, true);

    const reenable = await fetch(`${base}/api/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ gazeEnabled: true, reflexInkEnabled: true, permissionMode: 'confirm_writes' }),
    });
    assert.equal(reenable.status, 200);
    const reenabled = await reenable.json() as any;
    assert.deepEqual(reenabled.appliedLive, ['gazeEnabled', 'reflexInkEnabled', 'permissionMode']);
    assert.equal(handle.connector.gazeEnabled, true);
    assert.equal(handle.connector.reflexInkEnabled, true);
    assert.equal(handle.runtime.executor.getPermissionMode(), 'confirm_writes');
    assert.deepEqual(reenabled.restartRequiredFields, ['gazeSidecarEnabled', 'ambientTyping']);

    // The hot-applier implementation must not invoke any shell/PowerShell exec.
    const source = readFileSync(new URL('../../src/layer1-mcp.ts', import.meta.url), 'utf8');
    const applier = source.slice(source.indexOf('const liveSettingsApplier'), source.indexOf('settingsStore.setLiveApplier(liveSettingsApplier)'));
    assert.ok(applier.length > 0);
    assert.equal(/\bspawn(Sync)?\s*\(|\bexec(Sync)?\s*\(|PowerShell|cmd\.exe|child_process/i.test(applier), false);
    for (const name of ['settings.ts', 'settings-http.ts']) {
      const text = readFileSync(new URL('../../src/' + name, import.meta.url), 'utf8');
      assert.equal(/child_process|PowerShell|\bexec(Sync)?\s*\(|\bspawn(Sync)?\s*\(/i.test(text), false, name + ' must stay shell-free');
    }
  } finally {
    if (handle) await handle.close();
    if (previousSidecar === undefined) delete process.env.NEWTYPE_GAZE_SIDECAR;
    else process.env.NEWTYPE_GAZE_SIDECAR = previousSidecar;
    control.destroy();
    background.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
});
