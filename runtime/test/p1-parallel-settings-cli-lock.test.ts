import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { settingsEnvWithCliPermissionMode } from '../src/settings-http.js';
import { InframeSettingsStore } from '../src/settings.js';

test('P1 settings: CLI --permission-mode is a locked override that a settings save cannot change', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'inframe-p1-settings-cli-lock-'));
  try {
    const env = { INFRAME_PERMISSION_MODE: 'full_access' } as NodeJS.ProcessEnv;
    const store = new InframeSettingsStore({
      env: settingsEnvWithCliPermissionMode(env, 'read_only'),
      filePath: path.join(dir, 'settings.json'),
    });
    assert.equal(env.INFRAME_PERMISSION_MODE, 'full_access', 'the input env is not mutated');
    const initial = store.snapshot();
    assert.equal(initial.settings.permissionMode, 'read_only', 'the CLI value wins over the env value');
    assert.equal(initial.sources.permissionMode, 'env', 'the CLI lock is surfaced like an env lock');
    assert.equal(initial.envOverrides.includes('permissionMode'), true);

    const appliedFields: string[] = [];
    store.setLiveApplier((event) => {
      appliedFields.push(...event.changedFields);
      return event.changedFields;
    });
    const updated = await store.update({ permissionMode: 'full_access' });
    assert.equal(updated.settings.permissionMode, 'read_only', 'a settings page save cannot override the CLI lock');
    assert.equal(appliedFields.includes('permissionMode'), false, 'the locked mode is never live-applied');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1 settings: no CLI value leaves the permission-mode env untouched', () => {
  const env = { INFRAME_PERMISSION_MODE: 'confirm_writes' } as NodeJS.ProcessEnv;
  assert.equal(settingsEnvWithCliPermissionMode(env, undefined), env);
  assert.equal(settingsEnvWithCliPermissionMode(env, 'read_only').INFRAME_PERMISSION_MODE, 'read_only');
});
