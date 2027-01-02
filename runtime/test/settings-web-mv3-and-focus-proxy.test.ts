import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_NEWTYPE_SETTINGS,
  NEWTYPE_SETTINGS_ENV_KEYS,
  NewtypeSettingsStore,
  SettingsValidationError,
  isLoopbackWebMv3BridgeUrl,
  isValidWebMv3BridgeUrlSetting,
} from '../src/settings.js';
import { startSettingsServer } from '../src/settings-server.js';

const VALID_BRIDGE_URLS = [
  'ws://127.0.0.1:39273',
  'ws://127.0.0.1:39273/bridge',
  'ws://localhost:39274/bridge',
  'ws://[::1]:39275/bridge',
] as const;

const INVALID_BRIDGE_URLS = [
  'ws://example.com:39273',
  'ws://10.0.0.5:39273',
  'ws://127.0.0.2:39273',
  'ws://127.0.0.1.evil.example:39273',
  'wss://127.0.0.1:39273',
  'http://127.0.0.1:39273',
  'https://localhost:39273',
  'ws://127.0.0.1',
  'ws://127.0.0.1:0',
  'ws://127.0.0.1:70000',
  'ws://user:pass@127.0.0.1:39273',
  'not a url',
];

function tempDir(): string { return mkdtempSync(join(tmpdir(), 'newtype-settings-bridge-')); }
function legacySettingsFileWithoutNewFields() {
  const { webMv3BridgeUrl: _url, spatialInkEditFocusProxy: _proxy, ...legacy } = DEFAULT_NEWTYPE_SETTINGS;
  return { version: 1, ...legacy };
}

test('settings: bridge URL validator is strict and focus-proxy is default-enabled', () => {
  assert.equal(DEFAULT_NEWTYPE_SETTINGS.webMv3BridgeUrl, '');
  assert.equal(DEFAULT_NEWTYPE_SETTINGS.spatialInkEditFocusProxy, true);
  assert.equal(isValidWebMv3BridgeUrlSetting(''), true, 'empty disables the bridge');
  assert.equal(isValidWebMv3BridgeUrlSetting('   '), true);
  for (const url of VALID_BRIDGE_URLS) {
    assert.equal(isLoopbackWebMv3BridgeUrl(url), true, url);
    assert.equal(isValidWebMv3BridgeUrlSetting('  ' + url + '  '), true, url);
    assert.equal(isValidWebMv3BridgeUrlSetting(url), true, url);
  }
  for (const url of INVALID_BRIDGE_URLS) {
    assert.equal(isLoopbackWebMv3BridgeUrl(url), false, 'non-loopback / malformed URL must fail closed: ' + url);
    assert.equal(isValidWebMv3BridgeUrlSetting(url), false, url);
  }
});

test('settings: old files without the new fields load with default-enabled focus proxy and empty bridge URL', () => {
  const dir = tempDir(); const filePath = join(dir, 'settings.json');
  try {
    writeFileSync(filePath, JSON.stringify(legacySettingsFileWithoutNewFields()), 'utf8');
    const store = new NewtypeSettingsStore({ filePath, env: {} });
    assert.equal(store.snapshot().loadStatus, 'loaded');
    assert.equal(store.snapshot().settings.webMv3BridgeUrl, '');
    assert.equal(store.snapshot().settings.spatialInkEditFocusProxy, true);
    assert.equal(store.snapshot().persisted.webMv3BridgeUrl, '');
    assert.equal(store.snapshot().persisted.spatialInkEditFocusProxy, true);

    writeFileSync(filePath, JSON.stringify({ ...legacySettingsFileWithoutNewFields(), webMv3BridgeUrl: 'ws://192.168.1.5:39273' }), 'utf8');
    const rejected = new NewtypeSettingsStore({ filePath, env: {} });
    assert.equal(rejected.snapshot().loadStatus, 'invalid_fallback', 'persisted non-loopback URL must fail closed');
    assert.equal(rejected.snapshot().settings.webMv3BridgeUrl, '');
    assert.equal(rejected.snapshot().settings.spatialInkEditFocusProxy, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('settings: loopback URL and opt-in focus-proxy persist across reload and can be cleared', async () => {
  const dir = tempDir(); const filePath = join(dir, 'nested', 'settings.json');
  try {
    const store = new NewtypeSettingsStore({ filePath, env: {} });
    const updated = await store.update({ webMv3BridgeUrl: '  ws://localhost:39274/bridge  ', spatialInkEditFocusProxy: true });
    assert.equal(updated.settings.webMv3BridgeUrl, 'ws://localhost:39274/bridge');
    assert.equal(updated.persisted.webMv3BridgeUrl, 'ws://localhost:39274/bridge');
    assert.equal(updated.settings.spatialInkEditFocusProxy, true);
    assert.equal(updated.sources.webMv3BridgeUrl, 'file');
    assert.equal(updated.sources.spatialInkEditFocusProxy, 'file');
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.equal(raw.webMv3BridgeUrl, 'ws://localhost:39274/bridge');
    assert.equal(raw.spatialInkEditFocusProxy, true);

    const reopened = new NewtypeSettingsStore({ filePath, env: {} });
    assert.equal(reopened.snapshot().settings.webMv3BridgeUrl, 'ws://localhost:39274/bridge');
    assert.equal(reopened.snapshot().settings.spatialInkEditFocusProxy, true);
    assert.equal(reopened.snapshot().loadStatus, 'loaded');

    const cleared = await reopened.update({ webMv3BridgeUrl: '', spatialInkEditFocusProxy: false });
    assert.equal(cleared.settings.webMv3BridgeUrl, '');
    assert.equal(cleared.settings.spatialInkEditFocusProxy, false);
    const reloadedAgain = new NewtypeSettingsStore({ filePath, env: {} });
    assert.equal(reloadedAgain.snapshot().settings.webMv3BridgeUrl, '');
    assert.equal(reloadedAgain.snapshot().settings.spatialInkEditFocusProxy, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('settings: non-loopback bridge URLs are rejected without mutating in-memory or persisted state', async () => {
  const dir = tempDir(); const filePath = join(dir, 'settings.json');
  try {
    const store = new NewtypeSettingsStore({ filePath, env: {} });
    await store.update({ webMv3BridgeUrl: 'ws://127.0.0.1:39273/bridge' });
    const before = store.snapshot();
    const beforeFile = readFileSync(filePath, 'utf8');
    for (const url of INVALID_BRIDGE_URLS) {
      await assert.rejects(
        () => store.update({ webMv3BridgeUrl: url }),
        (error: unknown) => error instanceof SettingsValidationError
          && error.issues.some((issue) => issue.startsWith('webMv3BridgeUrl:')),
        'must reject: ' + url,
      );
      assert.deepEqual(store.snapshot(), before, 'rejected value must not mutate snapshot: ' + url);
      assert.equal(readFileSync(filePath, 'utf8'), beforeFile, 'rejected value must not rewrite file: ' + url);
    }
    await assert.rejects(
      () => store.update({ spatialInkEditFocusProxy: 'true' as never }),
      SettingsValidationError,
    );
    await assert.rejects(() => store.update({ webMv3BridgeUrl: 42 as never }), SettingsValidationError);
    assert.deepEqual(store.snapshot(), before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('settings HTTP integration: visible controls + invalid URL 400 fail-closed + persisted reload', async () => {
  const dir = tempDir(); const filePath = join(dir, 'settings.json');
  const store = new NewtypeSettingsStore({ filePath, env: {} });
  const server = await startSettingsServer({ store, port: 0 });
  try {
    const html = await (await fetch(server.url + '/settings')).text();
    assert.ok(html.includes('id="webMv3BridgeUrl"'), 'bridge URL control must be user-visible in the settings page');
    assert.ok(html.includes('id="spatialInkEditFocusProxy"'), 'focus-proxy switch must be user-visible in the settings page');
    assert.match(html, /loopback ws:\/\//i);
    assert.ok(html.includes('spatialInkEditFocusProxy') && html.includes('webMv3BridgeUrl'));
    const initial = await (await fetch(server.url + '/api/settings')).json();
    assert.equal(initial.settings.webMv3BridgeUrl, '');
    assert.equal(initial.settings.spatialInkEditFocusProxy, true);
    const invalidRes = await fetch(server.url + '/api/settings', {
      method: 'POST', headers: { 'content-type': 'application/json', origin: server.url },
      body: JSON.stringify({ webMv3BridgeUrl: 'ws://evil.example:39273/bridge' }),
    });
    assert.equal(invalidRes.status, 400);
    const invalidJson = await invalidRes.json();
    assert.equal(invalidJson.error, 'invalid_settings');
    assert.ok(invalidJson.issues.some((issue: string) => issue.startsWith('webMv3BridgeUrl:')));
    assert.equal(store.snapshot().settings.webMv3BridgeUrl, '', 'invalid URL must remain rejected / disabled');

    const enabled = await fetch(server.url + '/api/settings', {
      method: 'POST', headers: { 'content-type': 'application/json', origin: server.url },
      body: JSON.stringify({ webMv3BridgeUrl: 'ws://[::1]:39273/bridge', spatialInkEditFocusProxy: true }),
    });
    assert.equal(enabled.status, 200);
    const saved = await enabled.json();
    assert.equal(saved.settings.webMv3BridgeUrl, 'ws://[::1]:39273/bridge');
    assert.equal(saved.settings.spatialInkEditFocusProxy, true);
    const reopened = new NewtypeSettingsStore({ filePath, env: {} });
    assert.equal(reopened.snapshot().settings.webMv3BridgeUrl, 'ws://[::1]:39273/bridge');
    assert.equal(reopened.snapshot().settings.spatialInkEditFocusProxy, true);
  } finally {
    await server.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('settings env aliases: env loopback URL is visible, invalid env URL fails closed, focus env reflects opt-in', () => {
  const dir = tempDir();
  try {
    const env = {
      [NEWTYPE_SETTINGS_ENV_KEYS.webMv3BridgeUrl]: 'ws://localhost:39278/bridge',
      [NEWTYPE_SETTINGS_ENV_KEYS.spatialInkEditFocusProxy]: '1',
    };
    const store = new NewtypeSettingsStore({ filePath: join(dir, 'env.json'), env });
    assert.equal(store.snapshot().settings.webMv3BridgeUrl, 'ws://localhost:39278/bridge');
    assert.equal(store.snapshot().settings.spatialInkEditFocusProxy, true);
    assert.equal(store.snapshot().sources.webMv3BridgeUrl, 'env');
    assert.equal(store.snapshot().sources.spatialInkEditFocusProxy, 'env');
    assert.deepEqual(new Set(store.snapshot().envOverrides), new Set(['webMv3BridgeUrl', 'spatialInkEditFocusProxy']));

    const bad = new NewtypeSettingsStore({
      filePath: join(dir, 'bad-env.json'),
      env: { [NEWTYPE_SETTINGS_ENV_KEYS.webMv3BridgeUrl]: 'ws://not-loopback.example:39278/bridge' },
    });
    assert.equal(bad.snapshot().settings.webMv3BridgeUrl, '', 'invalid env URL disables instead of leaking non-loopback');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
