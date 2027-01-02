import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import test from 'node:test';
import { NewtypeSettingsStore } from '../src/settings.js';
import { startSettingsServer } from '../src/settings-server.js';
import { NewtypeRuntime, startNewtypeMcpHttpServer } from '../src/index.js';
import {
  EYETRAX_CALIBRATION_API_PATH,
  EYETRAX_MODEL_ENV,
  createEyetraxCalibrationService,
  getEyetraxModelStatus,
  resolveEyetraxModelPath,
} from '../src/eyetrax-calibration.js';

type FakeChild = EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill: () => boolean };
function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => { child.emit('close', null, 'SIGTERM'); return true; };
  return child;
}

test('#374 EyeTrax model status resolves default and env override from user home with no hardcoded paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'newtype-eyetrax-model-'));
  try {
    const home = join(dir, 'home with space');
    mkdirSync(home, { recursive: true });
    const defaultPath = join(home, '.newtype', 'eyetrax-model.pkl');
    let status = getEyetraxModelStatus({}, home);
    assert.equal(status.exists, false);
    assert.equal(status.path, defaultPath);
    assert.equal(status.resolvedPath, defaultPath);
    assert.equal(status.source, 'default');
    assert.equal(status.updatedAt, null);
    assert.match(status.message, /eyetrax-model\.pkl/);
    assert.match(status.message, /NEWTYPE_EYETRAX_MODEL/);
    mkdirSync(dirname(defaultPath), { recursive: true });
    writeFileSync(defaultPath, 'model-weights');
    utimesSync(defaultPath, new Date('2027-01-02T12:34:56.000Z'), new Date('2027-01-02T12:34:56.000Z'));
    status = getEyetraxModelStatus({}, home);
    assert.equal(status.exists, true);
    assert.equal(status.sizeBytes, 13);
    assert.ok(status.updatedAt && status.updatedAt.startsWith('2027-01-02'), 'last updated timestamp must be present');
    assert.ok(typeof status.updatedAtMs === 'number' && status.updatedAtMs > 0);

    const custom = join(dir, 'custom model', 'picked.pkl');
    const env = { [EYETRAX_MODEL_ENV]: custom };
    const resolved = resolveEyetraxModelPath(env, home);
    assert.equal(resolved.path, custom);
    assert.equal(resolved.source, 'env');
    assert.equal(resolved.defaultPath, defaultPath);
    const missingCustom = getEyetraxModelStatus(env, home);
    assert.equal(missingCustom.exists, false);
    assert.equal(missingCustom.path, custom);
    assert.match(missingCustom.message, /NEWTYPE_EYETRAX_MODEL/);
    assert.match(missingCustom.message, /picked\.pkl/);
    assert.equal(getEyetraxModelStatus({ [EYETRAX_MODEL_ENV]: '~/rel/picked.pkl' }, home).path, join(home, 'rel', 'picked.pkl'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#374 EyeTrax calibration service reports python unavailable, spawn error, running and success', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'newtype-eyetrax-service-'));
  try {
    const modelPath = join(dir, 'model.pkl');
    const env = { [EYETRAX_MODEL_ENV]: modelPath };
    let spawnCalls = 0;
    const unavailable = createEyetraxCalibrationService({
      env, home: dir, probePython: async () => null,
      spawnProcess: () => { spawnCalls += 1; return fakeChild() as unknown as ChildProcess; },
    });
    const noPython = await unavailable.start();
    assert.equal(noPython.accepted, false);
    assert.equal(noPython.code, 'python_unavailable');
    assert.equal(noPython.status.run.state, 'failed');
    assert.equal(noPython.status.run.errorCode, 'python_unavailable');
    assert.equal(spawnCalls, 0, 'unavailable python must fail before spawning');

    let child: FakeChild | null = null;
    let lastArgs: string[] = [];
    let lastOptions: Record<string, unknown> = {};
    const service = createEyetraxCalibrationService({
      env, home: dir, probePython: async () => '/fake/eyetrax python interpreter',
      spawnProcess: (command, args, options) => {
        spawnCalls += 1; lastArgs = args; lastOptions = options as unknown as Record<string, unknown>;
        child = fakeChild(); void command; queueMicrotask(() => child!.emit('spawn')); return child as unknown as ChildProcess;
      },
    });
    const first = await service.start();
    assert.equal(first.accepted, true);
    assert.equal(first.code, 'started');
    assert.equal(first.status.run.state, 'running');
    assert.equal(first.status.run.running, true);
    assert.equal(spawnCalls, 1);
    assert.equal(lastArgs[0], '-c');
    assert.match(String(lastArgs[1]), /from eyetrax\.calibration import run_9_point_calibration/);
    assert.match(String(lastArgs[1]), /estimator\.save_model\(str\(tmp_path\)\)/);
    assert.equal(lastArgs[2], modelPath);
    assert.equal(lastOptions.windowsHide, true);
    assert.equal((lastOptions.env as Record<string,string>).PYTHONUNBUFFERED, '1');

    const duplicate = await service.start();
    assert.equal(duplicate.accepted, false);
    assert.equal(duplicate.code, 'already_running');
    assert.equal(spawnCalls, 1, 'already-running guard must not spawn a second child');
    writeFileSync(modelPath, 'calibrated');
    child!.stdout.end('EYETRAX_CALIBRATION_SAVED ' + modelPath + '\n');
    child!.emit('close', 0, null);
    assert.equal(service.status().run.state, 'succeeded');
    assert.equal(service.status().model.exists, true);

    let errChild: FakeChild | null = null;
    const spawnFailure = createEyetraxCalibrationService({
      env, home: dir, probePython: async () => '/fake/eyetrax python interpreter',
      spawnProcess: () => { errChild = fakeChild(); queueMicrotask(() => errChild!.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }))); return errChild as unknown as ChildProcess; },
    });
    const failed = await spawnFailure.start();
    assert.equal(failed.accepted, false);
    assert.equal(failed.code, 'spawn_failed');
    assert.equal(failed.status.run.state, 'failed');
    assert.equal(failed.status.run.errorCode, 'spawn_failed');
    assert.match(failed.status.run.error || '', /ENOENT/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#342 EyeTrax calibration settings API validates methods and reports paused/running/success model state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'newtype-eyetrax-api-'));
  const modelPath = join(dir, 'model.pkl');
  const env = { [EYETRAX_MODEL_ENV]: modelPath };
  let probeResult: string | null = null;
  let spawnCalls = 0;
  let child: FakeChild | null = null;
  const service = createEyetraxCalibrationService({
    env, home: dir, probePython: async () => probeResult,
    spawnProcess: () => { spawnCalls += 1; child = fakeChild(); queueMicrotask(() => child!.emit('spawn')); return child as unknown as ChildProcess; },
  });
  const store = new NewtypeSettingsStore({ filePath: join(dir, 'settings.json'), env: {} });
  const server = await startSettingsServer({ store, port: 0, eyetraxCalibration: service });
  try {
    const initial = await (await fetch(server.url + '/api/settings')).json() as any;
    assert.equal(initial.eyetraxCalibration.model.path, modelPath);
    assert.equal(initial.eyetraxCalibration.model.exists, false);
    assert.equal(initial.eyetraxCalibration.run.state, 'idle');

    const method = await fetch(server.url + EYETRAX_CALIBRATION_API_PATH, { method: 'GET' });
    assert.equal(method.status, 405);
    const noPython = await fetch(server.url + EYETRAX_CALIBRATION_API_PATH, { method: 'POST' });
    assert.equal(noPython.status, 503);
    const noPythonBody = await noPython.json() as any;
    assert.equal(noPythonBody.error, 'python_unavailable');
    assert.equal(noPythonBody.code, 'python_unavailable');
    assert.equal(noPythonBody.eyetraxCalibration.run.errorCode, 'python_unavailable');
    assert.equal(spawnCalls, 0);

    probeResult = '/fake/eyetrax python interpreter';
    const started = await fetch(server.url + EYETRAX_CALIBRATION_API_PATH, { method: 'POST' });
    assert.equal(started.status, 202);
    const startedBody = await started.json() as any;
    assert.equal(startedBody.accepted, true);
    assert.equal(startedBody.eyetraxCalibration.run.state, 'running');
    const duplicate = await fetch(server.url + EYETRAX_CALIBRATION_API_PATH, { method: 'POST' });
    assert.equal(duplicate.status, 409);
    const duplicateBody = await duplicate.json() as any;
    assert.equal(duplicateBody.error, 'calibration_already_running');
    assert.equal(spawnCalls, 1);

    writeFileSync(modelPath, 'weights');
    child!.emit('close', 0, null);
    const after = await (await fetch(server.url + '/api/settings')).json() as any;
    assert.equal(after.eyetraxCalibration.run.state, 'succeeded');
    assert.equal(after.eyetraxCalibration.model.exists, true);
    assert.ok(after.eyetraxCalibration.model.updatedAt);
    const status = await (await fetch(server.url + '/api/status')).json() as any;
    assert.equal(status.eyetraxCalibration.run.state, 'succeeded');
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#342 MCP settings HTTP server allows the EyeTrax calibration endpoint and exposes model status', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'newtype-eyetrax-mcp-'));
  const store = new NewtypeSettingsStore({ filePath: join(dir, 'settings.json'), env: {} });
  const rt = new NewtypeRuntime();
  const handle = await startNewtypeMcpHttpServer(rt, { settingsStore: store, port: 0 });
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const page = await fetch(handle.settingsUrl);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /EyeTrax 9 点眼动校准/);
    assert.ok(html.includes('eyetrax-calibrate'));
    assert.equal(/https?:\/\/(?!127\.0\.0\.1)/i.test(html), false, 'settings page must not embed external URLs');
    const initial = await (await fetch(base + '/api/settings')).json() as any;
    assert.equal(typeof initial.eyetraxCalibration.model.path, 'string');
    assert.equal(initial.eyetraxCalibration.run.state, 'idle');
    const calibration = await fetch(base + EYETRAX_CALIBRATION_API_PATH, { method: 'GET' });
    assert.equal(calibration.status, 405, 'MCP settings route whitelist must include the EyeTrax endpoint');
    assert.equal(calibration.headers.get('allow'), 'POST');
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
