import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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

function repoRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(join(dir, 'runtime', 'scripts', 'native-layer1-launch-env.mjs'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error('repo root not found');
    dir = parent;
  }
}

test('#342 persisted setting is authoritative: default true injects; explicit false clears inherited focus-proxy env', () => {
  const dir = mkdtempSync(join(tmpdir(), 'newtype-launch-env-'));
  const write = (spatialInkEditFocusProxy: boolean) => writeFileSync(join(dir, 'settings.json'), JSON.stringify({
    version: NEWTYPE_SETTINGS_VERSION, ...DEFAULT_NEWTYPE_SETTINGS, spatialInkEditFocusProxy,
  }));
  try {
    const inherited: NodeJS.ProcessEnv = { NEWTYPE_DATA_DIR: dir, NEWTYPE_TSF_FOCUS_PROXY: '1', NEWTYPE_TSF_FOCUS_PROXY_BARE: '1' };
    assert.equal(readSpatialInkEditFocusProxySetting(inherited), true, 'missing file uses the default-enabled setting');
    const defaultOn = buildNativeLayer1SpawnEnvFromSettings(inherited);
    assert.equal(defaultOn.NEWTYPE_TSF_FOCUS_PROXY, '1');
    assert.equal(defaultOn.NEWTYPE_TSF_FOCUS_PROXY_BARE, '1');
    write(false);
    assert.equal(readSpatialInkEditFocusProxySetting(inherited), false);
    const off = buildNativeLayer1SpawnEnvFromSettings(inherited);
    assert.equal(off.NEWTYPE_TSF_FOCUS_PROXY, undefined);
    assert.equal(off.NEWTYPE_TSF_FOCUS_PROXY_BARE, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#342 persisted setting true injects both flags =1 even when inherited values conflict', () => {
  const dir = mkdtempSync(join(tmpdir(), 'newtype-launch-env-'));
  try {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({
      version: NEWTYPE_SETTINGS_VERSION, ...DEFAULT_NEWTYPE_SETTINGS, spatialInkEditFocusProxy: true,
    }));
    const env: NodeJS.ProcessEnv = { NEWTYPE_DATA_DIR: dir, NEWTYPE_TSF_FOCUS_PROXY: '0', NEWTYPE_TSF_FOCUS_PROXY_BARE: '0' };
    assert.equal(readSpatialInkEditFocusProxySetting(env), true);
    const on = buildNativeLayer1SpawnEnvFromSettings(env);
    assert.equal(on.NEWTYPE_TSF_FOCUS_PROXY, '1');
    assert.equal(on.NEWTYPE_TSF_FOCUS_PROXY_BARE, '1');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#342 launcher probe CLI reads the persisted setting and ignores inherited opt-in from another cwd', () => {
  const dir = mkdtempSync(join(tmpdir(), 'newtype-launch-env-cli-'));
  const probe = join(repoRoot(), 'runtime', 'scripts', 'native-layer1-launch-env.mjs');
  const clean: NodeJS.ProcessEnv = { ...process.env, NEWTYPE_DATA_DIR: dir };
  delete clean.NEWTYPE_TSF_FOCUS_PROXY;
  delete clean.NEWTYPE_TSF_FOCUS_PROXY_BARE;
  try {
    const inherited = { ...clean, NEWTYPE_TSF_FOCUS_PROXY: '1', NEWTYPE_TSF_FOCUS_PROXY_BARE: '1' };
    const defaultOn = spawnSync(process.execPath, [probe], { cwd: tmpdir(), env: inherited, encoding: 'utf8' });
    assert.equal(defaultOn.status, 0, defaultOn.stderr);
    assert.equal(defaultOn.stdout.trim(), '1', 'missing file uses the default-enabled setting');
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({
      version: NEWTYPE_SETTINGS_VERSION, ...DEFAULT_NEWTYPE_SETTINGS, spatialInkEditFocusProxy: false,
    }));
    const off = spawnSync(process.execPath, [probe], { cwd: tmpdir(), env: inherited, encoding: 'utf8' });
    assert.equal(off.status, 0, off.stderr);
    assert.equal(off.stdout.trim(), '0', 'explicit false must not be enabled by inherited env');
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({
      version: NEWTYPE_SETTINGS_VERSION, ...DEFAULT_NEWTYPE_SETTINGS, spatialInkEditFocusProxy: true,
    }));
    const onEnv = { ...clean, NEWTYPE_TSF_FOCUS_PROXY: '0', NEWTYPE_TSF_FOCUS_PROXY_BARE: '0' };
    const on = spawnSync(process.execPath, [probe], { cwd: tmpdir(), env: onEnv, encoding: 'utf8' });
    assert.equal(on.status, 0, on.stderr);
    assert.equal(on.stdout.trim(), '1', 'persisted true must enable both flags regardless of conflicting inherited values');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
