import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  INFRAME_RUNTIME_TOGGLE_KEYS,
  InframeRuntime,
  InframeSettingsStore,
  SETTINGS_PAGE_HTML,
  SettingsValidationError,
  consistentSettingsLiveFields,
  normalizePaintBackgroundMetadata,
  normalizePaintBackgroundStatus,
  normalizeRuntimeToggleSnapshot,
  type InframeSettingKey,
  type InframeSettingsSnapshot,
  type PaintOp,
  type Rect,
} from '../src/index.js';
import { Layer1RuntimeConnector } from '../src/layer1-client.js';

const BOUNDS: Rect = { x: 100, y: 100, width: 200, height: 80 };
type BackgroundPaint = PaintOp & { degraded?: unknown; backgroundJob?: unknown; background_job?: unknown };

function plainPaint(id = 'sla-card'): PaintOp {
  return { op: 'upsert', id, rect: BOUNDS, kind: 'text', content: 'x' };
}

function makeClock() {
  let now = 1000;
  return {
    clock: {
      now: () => now,
      setTimeout: () => 0,
      clearTimeout: () => {},
    },
    advance(ms: number): void { now += ms; },
  };
}

test('normalizePaintBackgroundStatus mirrors host.js degraded/backgroundJob shapes and fails closed', () => {
  assert.deepEqual(normalizePaintBackgroundStatus({ degraded: true }), { state: 'degraded' });
  assert.deepEqual(normalizePaintBackgroundStatus({
    backgroundJob: { state: 'background', label: 'Deep analysis', etaMs: 12000 },
  }), { state: 'background', label: 'Deep analysis', etaMs: 12000 });
  assert.deepEqual(normalizePaintBackgroundStatus({ backgroundJob: { label: 'Long task', etaMs: 5000 } }), {
    state: 'background', label: 'Long task', etaMs: 5000,
  });
  assert.deepEqual(normalizePaintBackgroundStatus({
    degraded: true, backgroundJob: { label: 'Long task', etaMs: 5000 },
  }), { state: 'degraded', label: 'Long task', etaMs: 5000 });
  assert.deepEqual(normalizePaintBackgroundStatus({ background_job: 'background' }), { state: 'background' });
  assert.deepEqual(normalizePaintBackgroundStatus({
    degraded: { state: 'degraded', label: 'Reduced\u0000 fidelity', etaMs: 7000 },
  }), { state: 'degraded', label: 'Reduced fidelity', etaMs: 7000 });
  assert.equal(normalizePaintBackgroundStatus({ backgroundJob: { state: 'bogus' } }), null);
  assert.equal(normalizePaintBackgroundStatus({ degraded: '' }), null);
  assert.equal(normalizePaintBackgroundStatus({ backgroundJob: [] }), null);
  assert.equal(normalizePaintBackgroundStatus({ backgroundJob: 42 }), null);
  assert.equal(normalizePaintBackgroundStatus(null), null);
  const long = normalizePaintBackgroundStatus({ backgroundJob: { label: 'x'.repeat(120), etaMs: Number.NaN } });
  assert.equal(long?.state, 'background');
  assert.equal(long?.label?.length, 80);
  assert.equal(long?.label?.endsWith('…'), true);
  assert.equal('etaMs' in (long ?? {}), false, 'invalid eTA is omitted fail-closed');
});

test('background metadata normalization keeps the exact reference for default and <8s fast paths', () => {
  const plain = plainPaint();
  assert.equal(normalizePaintBackgroundMetadata(plain), plain);
  assert.equal(normalizePaintBackgroundMetadata(plain, {}), plain);
  assert.equal(normalizePaintBackgroundMetadata(plain, { elapsedMs: 7999, softDegradeMs: 8000 }), plain);
  assert.equal(normalizePaintBackgroundMetadata(plain, { backgroundJob: false, elapsedMs: 1 }), plain);
  const falseMetadata: PaintOp = { ...plain, degraded: false } as PaintOp;
  assert.equal(normalizePaintBackgroundMetadata(falseMetadata), falseMetadata);
  const hot = normalizePaintBackgroundMetadata(plain, { elapsedMs: 8000, softDegradeMs: 8000 }) as BackgroundPaint;
  assert.notEqual(hot, plain);
  assert.deepEqual(hot.degraded, { state: 'degraded' });
});

test('explicit degraded/backgroundJob metadata is normalized, alias-folded and invalid states stripped', () => {
  const base = plainPaint();
  const degradedInput: PaintOp = { ...base, degraded: true } as PaintOp;
  const degraded = normalizePaintBackgroundMetadata(degradedInput) as BackgroundPaint;
  assert.notEqual(degraded, degradedInput);
  assert.deepEqual(degraded.degraded, { state: 'degraded' });
  assert.equal('backgroundJob' in degraded, false);
  assert.equal((degradedInput as BackgroundPaint).degraded, true, 'input metadata is not mutated');

  const background = normalizePaintBackgroundMetadata({ ...base, backgroundJob: { label: 'Deep analysis', etaMs: 12000 } } as PaintOp) as BackgroundPaint;
  assert.deepEqual(background.backgroundJob, { state: 'background', label: 'Deep analysis', etaMs: 12000 });

  const alias = normalizePaintBackgroundMetadata({ ...base, background_job: 'background' } as PaintOp) as BackgroundPaint;
  assert.deepEqual(alias.backgroundJob, { state: 'background' });
  assert.equal('background_job' in alias, false, 'snake alias is normalized away');

  const precedence = normalizePaintBackgroundMetadata({
    ...base, degraded: true, backgroundJob: { label: 'Long task', etaMs: 5000 },
  } as PaintOp) as BackgroundPaint;
  assert.deepEqual(precedence.degraded, { state: 'degraded', label: 'Long task', etaMs: 5000 });
  assert.equal('backgroundJob' in precedence, false);

  const invalidInput: PaintOp = { ...base, degraded: { state: 'bogus' } } as PaintOp;
  assert.doesNotThrow(() => normalizePaintBackgroundMetadata(invalidInput));
  const invalid = normalizePaintBackgroundMetadata(invalidInput) as BackgroundPaint;
  assert.equal('degraded' in invalid, false, 'invalid state is stripped');
  assert.equal('backgroundJob' in invalid, false);
  assert.equal((invalid as { id?: string }).id, 'sla-card');
  assert.equal(invalid.op, 'upsert');

  const contextWithLabel = normalizePaintBackgroundMetadata(base, {
    elapsedMs: 8000, softDegradeMs: 8000, label: 'Deep  analysis\n', etaMs: 12000,
  }) as BackgroundPaint;
  assert.deepEqual(contextWithLabel.degraded, { state: 'degraded', label: 'Deep analysis', etaMs: 12000 });
});

test('connector derive degraded/backgroundJob metadata from running background jobs and slaGuard threshold', async () => {
  const { clock, advance } = makeClock();
  const runtime = new InframeRuntime({ slaBudget: { clock, softDegradeMs: 8000, hardSlaMs: 10000 } });
  await runtime.start();
  const connector = new Layer1RuntimeConnector(runtime, { paint: async () => {} } as never);
  const op = plainPaint('sla-connector-card');
  try {
    assert.equal(await connector.preparePaintOp(op), op, 'default path keeps the exact reference');
    runtime.backgroundJobs.adopt(new Promise(() => {}), {
      label: 'Deep analysis', startedAt: 0, progress: { etaMs: 12000 }, timeoutMs: null,
    });
    const early = await connector.preparePaintOp(op) as BackgroundPaint;
    assert.notEqual(early, op);
    assert.deepEqual(early.backgroundJob, { state: 'background', label: 'Deep analysis', etaMs: 12000 });
    assert.equal('degraded' in early, false);

    advance(8000);
    const late = await connector.preparePaintOp(op) as BackgroundPaint;
    assert.deepEqual(late.degraded, { state: 'degraded', label: 'Deep analysis', etaMs: 12000 });
    assert.equal('backgroundJob' in late, false);
  } finally {
    await runtime.stop();
  }
});

test('runtime toggles persist in the local settings file without env and survive a reopen', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inframe-sla-settings-'));
  const filePath = join(dir, 'settings.json');
  try {
    const store = new InframeSettingsStore({ filePath, env: {} });
    assert.equal(store.snapshot().settings.gazeEnabled, true);
    const updated = await store.update({
      gazeEnabled: false,
      gazeSidecarEnabled: false,
      reflexInkEnabled: false,
      ambientTyping: false,
    });
    for (const key of INFRAME_RUNTIME_TOGGLE_KEYS) {
      assert.equal(updated.settings[key], false, key);
      assert.equal(updated.persisted[key], false, key);
      assert.equal(updated.sources[key], 'file', key);
    }
    assert.equal(updated.restartRequired, true);
    const guardView = normalizeRuntimeToggleSnapshot(updated);
    assert.deepEqual(guardView.settings, {
      gazeEnabled: false, gazeSidecarEnabled: false, reflexInkEnabled: false, ambientTyping: false,
    });
    assert.deepEqual(guardView.appliedLive, []);
    assert.deepEqual([...guardView.restartRequired], [...INFRAME_RUNTIME_TOGGLE_KEYS]);

    const onDisk = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    assert.equal(onDisk.version, 1);
    assert.equal(onDisk.gazeEnabled, false);
    assert.equal(onDisk.gazeSidecarEnabled, false);
    assert.equal(onDisk.reflexInkEnabled, false);
    assert.equal(onDisk.ambientTyping, false);

    const reopened = new InframeSettingsStore({ filePath, env: {} });
    for (const key of INFRAME_RUNTIME_TOGGLE_KEYS) {
      assert.equal(reopened.snapshot().settings[key], false, key);
      assert.equal(reopened.snapshot().sources[key], 'file', key);
    }

    // Next startup live applier accepts the four runtime toggles: appliedLive and
    // restartRequired stay disjoint and the guard reflects the canonical values.
    const appliedSeen: InframeSettingKey[] = [];
    reopened.setLiveApplier((event) => {
      const accepted: InframeSettingKey[] = [];
      for (const key of event.changedFields) {
        if ((INFRAME_RUNTIME_TOGGLE_KEYS as readonly string[]).includes(key)) {
          accepted.push(key);
          appliedSeen.push(key);
        }
      }
      return accepted;
    });
    const reenabled = await reopened.update({
      gazeEnabled: true, gazeSidecarEnabled: true, reflexInkEnabled: true, ambientTyping: true,
    });
    assert.deepEqual(new Set(appliedSeen), new Set([...INFRAME_RUNTIME_TOGGLE_KEYS]));
    assert.deepEqual(new Set(reenabled.appliedLiveFields), new Set([...INFRAME_RUNTIME_TOGGLE_KEYS]));
    assert.deepEqual(reenabled.restartRequiredFields, []);
    const toggleView = normalizeRuntimeToggleSnapshot(reenabled);
    assert.deepEqual([...toggleView.appliedLive], [...INFRAME_RUNTIME_TOGGLE_KEYS]);
    assert.deepEqual(toggleView.restartRequired, []);
    for (const key of INFRAME_RUNTIME_TOGGLE_KEYS) assert.equal(toggleView.settings[key], true, key);

    // Strict boolean validation fails closed before any persistence.
    const bytesBefore = readFileSync(filePath, 'utf8');
    await assert.rejects(store.update({ ambientTyping: 'off' }), SettingsValidationError);
    await assert.rejects(store.update({ gazeEnabled: 1 as never }), SettingsValidationError);
    await assert.rejects(store.update({ gazeSidecarEnabled: null as never }), SettingsValidationError);
    await assert.rejects(store.update({ reflexInkEnabled: 'true' as never }), SettingsValidationError);
    assert.equal(readFileSync(filePath, 'utf8'), bytesBefore);

    // The page exposes all four runtime toggles.
    const page = SETTINGS_PAGE_HTML;
    for (const key of INFRAME_RUNTIME_TOGGLE_KEYS) assert.equal(page.includes('id="' + key + '"'), true, key);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('live/restart consistency guard removes overlaps and keeps only masked fields', () => {
  const snapshot = {
    appliedLiveFields: ['gazeEnabled', 'ambientTyping', 'ambientTyping'],
    restartRequiredFields: ['ambientTyping', 'gazeSidecarEnabled', 'ambientMouse'],
  } as unknown as InframeSettingsSnapshot;
  const guarded = consistentSettingsLiveFields(snapshot);
  assert.deepEqual(guarded.appliedLive, ['gazeEnabled']);
  assert.deepEqual(guarded.restartRequiredFields, ['ambientTyping', 'gazeSidecarEnabled', 'ambientMouse']);
  assert.equal(guarded.restartRequired, true);
  for (const key of guarded.appliedLive) assert.equal(guarded.restartRequiredFields.includes(key), false, key);
  const clean = consistentSettingsLiveFields({ appliedLiveFields: [], restartRequiredFields: [] } as unknown as InframeSettingsSnapshot);
  assert.equal(clean.restartRequired, false);
  assert.deepEqual(clean.appliedLive, []);
});
