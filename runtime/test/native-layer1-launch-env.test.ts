import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DEFAULT_NEWTYPE_SETTINGS, NEWTYPE_SETTINGS_VERSION } from '../src/settings.js';
import {
  buildNativeLayer1SpawnEnv,
  buildNativeLayer1SpawnEnvFromSettings,
  readSpatialInkEditFocusProxySetting,
} from '../src/native-layer1-launch-env.js';

test('#342 buildNativeLayer1SpawnEnv false strips both focus-proxy flags from inherited env (fail closed)', () => {
  const base: NodeJS.ProcessEnv = {
    PATH: 'C:\\Windows\\System32',
    KEEP_ME: 'yes',
    NEWTYPE_TSF_FOCUS_PROXY: '1',
    NEWTYPE_TSF_FOCUS_PROXY_BARE: '1',
  };
  const env = buildNativeLayer1SpawnEnv(false, base);
  assert.equal(env.NEWTYPE_TSF_FOCUS_PROXY, undefined);
  assert.equal(env.NEWTYPE_TSF_FOCUS_PROXY_BARE, undefined);
  assert.equal(Object.hasOwn(env, 'NEWTYPE_TSF_FOCUS_PROXY'), false);
  assert.equal(Object.hasOwn(env, 'NEWTYPE_TSF_FOCUS_PROXY_BARE'), false);
  assert.equal(env.KEEP_ME, 'yes');
  assert.equal(base.NEWTYPE_TSF_FOCUS_PROXY, '1', 'caller environment is not mutated');
});

test('#342 buildNativeLayer1SpawnEnv true injects both flags as 1 and overrides conflicting inherited values', () => {
  const base: NodeJS.ProcessEnv = {
    PATH: 'C:\\Windows\\System32',
    KEEP_ME: 'yes',
    NEWTYPE_TSF_FOCUS_PROXY: '0',
    NEWTYPE_TSF_FOCUS_PROXY_BARE: '',
  };
  const env = buildNativeLayer1SpawnEnv(true, base);
  assert.equal(env.NEWTYPE_TSF_FOCUS_PROXY, '1');
  assert.equal(env.NEWTYPE_TSF_FOCUS_PROXY_BARE, '1');
  assert.equal(env.KEEP_ME, 'yes');
  assert.equal(base.NEWTYPE_TSF_FOCUS_PROXY, '0', 'caller environment is not mutated');
});

test('#342 persisted setting reading defaults false and honors existing env override semantics', () => {
  const dir = mkdtempSync(join(tmpdir(), 'newtype-launch-env-'));
  const write = (spatialInkEditFocusProxy: boolean) => writeFileSync(join(dir, 'settings.json'), JSON.stringify({
    version: NEWTYPE_SETTINGS_VERSION, ...DEFAULT_NEWTYPE_SETTINGS, spatialInkEditFocusProxy,
  }));
  try {
    const env: NodeJS.ProcessEnv = { NEWTYPE_DATA_DIR: dir };
    assert.equal(readSpatialInkEditFocusProxySetting(env), false, 'missing file defaults to false');
    write(true);
    assert.equal(readSpatialInkEditFocusProxySetting(env), true);
    assert.equal(buildNativeLayer1SpawnEnvFromSettings(env).NEWTYPE_TSF_FOCUS_PROXY, '1');
    assert.equal(buildNativeLayer1SpawnEnvFromSettings(env).NEWTYPE_TSF_FOCUS_PROXY_BARE, '1');
    assert.equal(readSpatialInkEditFocusProxySetting({ ...env, NEWTYPE_TSF_FOCUS_PROXY: '0' }), false, 'explicit env override wins over persisted true');
    write(false);
    assert.equal(readSpatialInkEditFocusProxySetting(env), false);
    assert.equal(readSpatialInkEditFocusProxySetting({ ...env, NEWTYPE_TSF_FOCUS_PROXY: '1' }), true, 'explicit env override wins over persisted false');
    const off = buildNativeLayer1SpawnEnvFromSettings({ ...env, NEWTYPE_TSF_FOCUS_PROXY: '0', NEWTYPE_TSF_FOCUS_PROXY_BARE: '1' });
    assert.equal(off.NEWTYPE_TSF_FOCUS_PROXY, undefined);
    assert.equal(off.NEWTYPE_TSF_FOCUS_PROXY_BARE, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
