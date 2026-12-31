import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { NewtypeRuntime } from '../src/bridge.js';
import { startNewtypeMcpHttpServer } from '../src/mcp-transport.js';
import {
  WallpaperInpaintCommandBackend,
  WallpaperInpaintCoordinator,
  WallpaperInpaintError,
  WindowsDesktopWallpaperAdapter,
  defaultWindowsDesktopWallpaperHelperPath,
  wallpaperInpaintDirectoryForHome,
  type DesktopWallpaperAdapter,
  type DesktopWallpaperSetOptions,
  type DesktopWallpaperSnapshot,
  type WallpaperInpaintBackend,
  type WallpaperInpaintRequest,
  type WallpaperInpaintWorkerJob,
  type WallpaperSegmentationBackend,
  type WallpaperSegmentationJob,
} from '../src/wallpaper-inpaint-worker.js';

const PNG_BYTES = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

function editedPng(): Buffer {
  const copy = Buffer.from(PNG_BYTES);
  copy[copy.length - 1] = copy[copy.length - 1]! ^ 0xff;
  return copy;
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function validRequest(overrides: Partial<WallpaperInpaintRequest> = {}): WallpaperInpaintRequest {
  return {
    instruction: 'change the shirt to purple while preserving folds',
    region: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 },
    mask: { kind: 'rect', rect: { x: 0.2, y: 0.2, width: 0.2, height: 0.2 } },
    ...overrides,
  };
}

class FakeDesktopWallpaperAdapter implements DesktopWallpaperAdapter {
  snapshot: DesktopWallpaperSnapshot;
  readonly getCalls: Array<string | undefined> = [];
  readonly setCalls: Array<{ readonly path: string; readonly options: DesktopWallpaperSetOptions }> = [];
  failNextSet = false;
  failEverySet = false;

  constructor(snapshot: DesktopWallpaperSnapshot) {
    this.snapshot = { ...snapshot };
  }

  async getSnapshot(monitorId?: string, signal?: AbortSignal): Promise<DesktopWallpaperSnapshot> {
    if (signal?.aborted) throw new Error('getSnapshot aborted');
    this.getCalls.push(monitorId);
    return { ...this.snapshot, monitorId: monitorId ?? this.snapshot.monitorId };
  }

  async setWallpaper(path: string, options: DesktopWallpaperSetOptions, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new Error('setWallpaper aborted');
    this.setCalls.push({ path, options });
    if (this.failEverySet) throw new Error('simulated SetWallpaper failure');
    if (this.failNextSet) {
      this.failNextSet = false;
      throw new Error('simulated SetWallpaper failure');
    }
    this.snapshot = { ...this.snapshot, wallpaperPath: path, monitorId: options.monitorId, position: options.position };
  }
}

interface BackendRecorder extends WallpaperInpaintBackend {
  readonly jobs: WallpaperInpaintWorkerJob[];
  preflightCalls: number;
}

function recordingBackend(
  write: (job: WallpaperInpaintWorkerJob) => Promise<void> | void = (job) => writeFile(job.outputPath, editedPng()),
): BackendRecorder {
  const recorder: BackendRecorder = {
    jobs: [],
    preflightCalls: 0,
    async preflight() { this.preflightCalls += 1; },
    async inpaint(job) {
      this.jobs.push(job);
      await write(job);
    },
  };
  return recorder;
}

interface Fixture {
  readonly root: string;
  readonly originalPath: string;
  readonly assetDir: string;
}

async function makeFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'inframe-wallpaper-g-'));
  const originalPath = join(root, 'original.png');
  await writeFile(originalPath, PNG_BYTES);
  return { root, originalPath, assetDir: join(root, 'assets') };
}

function fakeAdapter(originalPath: string): FakeDesktopWallpaperAdapter {
  return new FakeDesktopWallpaperAdapter({
    monitorId: 'monitor-1',
    wallpaperPath: originalPath,
    position: 'fill',
  });
}

async function expectWallpaperError(
  promise: Promise<unknown>,
  code: string,
  pattern?: RegExp,
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof WallpaperInpaintError, 'expected WallpaperInpaintError, got ' + String(error));
    assert.equal(error.code, code);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

function parseSseJson(text: string): any {
  const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
  assert.ok(dataLine, 'missing SSE data line in ' + text);
  return JSON.parse(dataLine.slice('data: '.length));
}

async function postMcp(url: string, body: unknown): Promise<{ status: number; text: string; json: any }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, json: res.status === 200 ? parseSseJson(text) : null };
}

function actRequest(action: unknown): unknown {
  return {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'newtype.act', arguments: { action },
    },
  };
}

test('Scenario G validates region/mask/request inputs and fails loudly on missing backend, segmentation and source', async () => {
  const fixture = await makeFixture();
  try {
    const adapter = fakeAdapter(fixture.originalPath);
    let backendCalls = 0;
    const inpainting: WallpaperInpaintBackend = {
      async inpaint() { backendCalls += 1; },
    };
    const coordinator = new WallpaperInpaintCoordinator({
      wallpaper: adapter,
      inpainting,
      assetDirectory: fixture.assetDir,
    });
    const valid = validRequest();
    await expectWallpaperError(coordinator.run({ ...valid, instruction: '   ' }), 'WALLPAPER_INVALID_REQUEST');
    await expectWallpaperError(
      coordinator.run({ ...valid, region: { x: 0.8, y: 0.1, width: 0.4, height: 0.2 } }),
      'WALLPAPER_INVALID_REGION',
    );
    await expectWallpaperError(
      coordinator.run({ ...valid, mask: { kind: 'rect', rect: { x: 0.05, y: 0.1, width: 0.1, height: 0.1 } } }),
      'WALLPAPER_INVALID_MASK',
    );
    await expectWallpaperError(
      coordinator.run({ ...valid, mask: { kind: 'polygon', points: [
        { x: 0.7, y: 0.2 }, { x: 0.8, y: 0.2 }, { x: 0.8, y: 0.3 },
      ] } }),
      'WALLPAPER_INVALID_MASK',
    );
    await expectWallpaperError(
      coordinator.run({ ...valid, mask: { kind: 'polygon', points: [
        { x: 0.2, y: 0.2 }, { x: 0.3, y: 0.2 }, { x: 0.3, y: 0.2 },
      ] } }),
      'WALLPAPER_INVALID_MASK',
    );
    await expectWallpaperError(coordinator.run({ ...valid, timeoutMs: 0 }), 'WALLPAPER_INVALID_REQUEST');
    assert.equal(adapter.getCalls.length, 0, 'invalid requests must not touch IDesktopWallpaper');
    assert.equal(backendCalls, 0, 'invalid requests must not invoke the backend');

    const noSegmentation = new WallpaperInpaintCoordinator({
      wallpaper: adapter, inpainting, assetDirectory: fixture.assetDir,
    });
    await expectWallpaperError(noSegmentation.run({ ...valid, mask: undefined }), 'WALLPAPER_SEGMENTATION_UNCONFIGURED');
    assert.equal(adapter.getCalls.length, 0);

    const noBackend = new WallpaperInpaintCoordinator({ wallpaper: adapter, assetDirectory: fixture.assetDir });
    await expectWallpaperError(noBackend.run(valid), 'WALLPAPER_INPAINT_BACKEND_UNCONFIGURED');
    assert.equal(adapter.getCalls.length, 0);

    const missingSourceAdapter = new FakeDesktopWallpaperAdapter({
      monitorId: 'monitor-1', wallpaperPath: join(fixture.root, 'does-not-exist.png'), position: 'fill',
    });
    const missingSource = new WallpaperInpaintCoordinator({
      wallpaper: missingSourceAdapter, inpainting, assetDirectory: fixture.assetDir,
    });
    await expectWallpaperError(missingSource.run(valid), 'WALLPAPER_SOURCE_MISSING');
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('Scenario G happy path: backup copy, staged PNG validation, atomic apply, original untouched and manifest applied', async () => {
  const fixture = await makeFixture();
  try {
    const originalStatBefore = await stat(fixture.originalPath);
    const adapter = fakeAdapter(fixture.originalPath);
    const backend = recordingBackend();
    const coordinator = new WallpaperInpaintCoordinator({
      wallpaper: adapter,
      inpainting: backend,
      assetDirectory: fixture.assetDir,
    });
    const result = await coordinator.run(validRequest());

    assert.equal(result.monitorId, 'monitor-1');
    assert.equal(result.position, 'fill');
    assert.equal(result.originalWallpaperPath, fixture.originalPath);
    assert.equal(result.originalWallpaperHash, sha256(PNG_BYTES));
    assert.equal(result.backupWallpaperPath, join(fixture.assetDir, result.transactionId, 'original.png'));
    assert.equal(result.editedWallpaperPath, join(fixture.assetDir, result.transactionId, 'edited.png'));
    assert.equal(result.editedWallpaperHash, sha256(editedPng()));
    assert.equal(result.maskSource, 'request');
    assert.equal(result.manifestPath, join(fixture.assetDir, result.transactionId, 'manifest.json'));

    assert.equal(adapter.setCalls.length, 1);
    assert.deepEqual(adapter.setCalls[0], {
      path: result.editedWallpaperPath,
      options: { monitorId: 'monitor-1', position: 'fill' },
    });
    assert.equal(adapter.snapshot.wallpaperPath, result.editedWallpaperPath);
    assert.equal(backend.jobs.length, 1);
    assert.equal(backend.jobs[0]!.imagePath, result.backupWallpaperPath);
    assert.notEqual(backend.jobs[0]!.imagePath, fixture.originalPath, 'worker gets the backup copy, not the original');
    assert.equal(backend.jobs[0]!.outputPath.endsWith('edited.partial.png'), true);

    assert.deepEqual(await readFile(fixture.originalPath), PNG_BYTES, 'original wallpaper bytes must stay untouched');
    assert.deepEqual(await readFile(result.backupWallpaperPath), PNG_BYTES);
    assert.deepEqual(await readFile(result.editedWallpaperPath), editedPng());
    const originalStatAfter = await stat(fixture.originalPath);
    assert.equal(originalStatAfter.size, originalStatBefore.size);
    assert.equal(originalStatAfter.mtimeMs, originalStatBefore.mtimeMs);

    const manifest = JSON.parse(await readFile(result.manifestPath, 'utf8'));
    assert.equal(manifest.state, 'applied');
    assert.equal(manifest.originalWallpaperHash, sha256(PNG_BYTES));
    assert.equal(manifest.editedWallpaperHash, sha256(editedPng()));
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('Scenario G segmentation path feeds a validated mask (inside region) to the inpainting worker', async () => {
  const fixture = await makeFixture();
  try {
    const adapter = fakeAdapter(fixture.originalPath);
    const backend = recordingBackend();
    let segmentationInput: WallpaperSegmentationJob | undefined;
    let segmentationPreflightCalls = 0;
    const polygon = [
      { x: 0.2, y: 0.2 }, { x: 0.4, y: 0.2 }, { x: 0.4, y: 0.4 }, { x: 0.2, y: 0.4 },
    ];
    const segmentation: WallpaperSegmentationBackend = {
      async preflight() { segmentationPreflightCalls += 1; },
      async segment(job) {
        segmentationInput = job;
        return { kind: 'polygon', points: polygon };
      },
    };
    const coordinator = new WallpaperInpaintCoordinator({
      wallpaper: adapter,
      inpainting: backend,
      segmentation,
      assetDirectory: fixture.assetDir,
    });
    const result = await coordinator.run(validRequest({ mask: undefined }));
    assert.equal(segmentationPreflightCalls, 1);
    assert.ok(segmentationInput);
    assert.equal(segmentationInput!.imagePath, result.backupWallpaperPath);
    assert.notEqual(segmentationInput!.imagePath, fixture.originalPath);
    assert.equal(segmentationInput!.signal instanceof AbortSignal, true);
    assert.equal(result.maskSource, 'segmentation');
    assert.deepEqual(result.mask, { kind: 'polygon', points: polygon });
    assert.deepEqual(backend.jobs[0]!.mask, result.mask);
    assert.equal(adapter.setCalls.length, 1);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('Scenario G apply failure restores the original wallpaper and copies no fake success', async () => {
  const fixture = await makeFixture();
  try {
    const adapter = fakeAdapter(fixture.originalPath);
    adapter.failNextSet = true;
    const backend = recordingBackend();
    const coordinator = new WallpaperInpaintCoordinator({
      wallpaper: adapter, inpainting: backend, assetDirectory: fixture.assetDir,
    });
    await expectWallpaperError(coordinator.run(validRequest()), 'WALLPAPER_APPLY_FAILED');
    assert.equal(adapter.setCalls.length, 2, 'apply attempt plus restore call');
    assert.equal(adapter.setCalls[1]!.path, fixture.originalPath);
    assert.equal(adapter.snapshot.wallpaperPath, fixture.originalPath);
    assert.deepEqual(await readFile(fixture.originalPath), PNG_BYTES);
    const transactionIds = await readdir(fixture.assetDir);
    assert.equal(transactionIds.length, 1);
    const manifestPath = join(fixture.assetDir, transactionIds[0]!, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    assert.equal(manifest.state, 'failed');
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('Scenario G explicit restore restores original path/hash, is idempotent, and falls back to backup when original path disappeared', async () => {
  const fixture = await makeFixture();
  try {
    const adapter = fakeAdapter(fixture.originalPath);
    const backend = recordingBackend();
    const coordinator = new WallpaperInpaintCoordinator({
      wallpaper: adapter, inpainting: backend, assetDirectory: fixture.assetDir, now: () => 1234,
    });
    const result = await coordinator.run(validRequest());
    assert.equal(adapter.snapshot.wallpaperPath, result.editedWallpaperPath);
    const restored = await coordinator.restore(result.transactionId);
    assert.equal(restored.alreadyRestored, false);
    assert.equal(restored.usedBackup, false);
    assert.equal(restored.restoredWallpaperPath, fixture.originalPath);
    assert.equal(restored.restoredWallpaperHash, sha256(PNG_BYTES));
    assert.equal(adapter.snapshot.wallpaperPath, fixture.originalPath);
    assert.equal(await readdir(fixture.assetDir).then((names) => names.length), 1);
    const manifestAfterRestore = JSON.parse(await readFile(result.manifestPath, 'utf8'));
    assert.equal(manifestAfterRestore.state, 'restored');
    const setCallsAfterFirstRestore = adapter.setCalls.length;
    const second = await coordinator.restore(result.transactionId);
    assert.equal(second.alreadyRestored, true);
    assert.equal(second.restoredWallpaperPath, fixture.originalPath);
    assert.equal(adapter.setCalls.length, setCallsAfterFirstRestore, 'alreadyRestored is a no-op');

    const result2 = await coordinator.run(validRequest());
    await rm(fixture.originalPath);
    const restored2 = await coordinator.restore(result2.transactionId);
    assert.equal(restored2.usedBackup, true);
    assert.equal(restored2.restoredWallpaperPath, result2.backupWallpaperPath);
    assert.deepEqual(await readFile(result2.backupWallpaperPath), PNG_BYTES);
    assert.equal(adapter.snapshot.wallpaperPath, result2.backupWallpaperPath);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('Scenario G rejects missing, invalid, unchanged and oversized worker outputs without applying anything', async () => {
  const fixture = await makeFixture();
  try {
    const adapter = fakeAdapter(fixture.originalPath);
    const cases: Array<{ readonly name: string; readonly write: (job: WallpaperInpaintWorkerJob) => Promise<void> | void; readonly code: string }> = [
      { name: 'missing', write: async () => {}, code: 'WALLPAPER_WORKER_OUTPUT_MISSING' },
      { name: 'non-png', write: async (job) => { await writeFile(job.outputPath, 'not a png'); }, code: 'WALLPAPER_WORKER_OUTPUT_INVALID' },
      { name: 'unchanged', write: async (job) => { await writeFile(job.outputPath, PNG_BYTES); }, code: 'WALLPAPER_OUTPUT_UNCHANGED' },
    ];
    for (const testCase of cases) {
      const coordinator = new WallpaperInpaintCoordinator({
        wallpaper: adapter, inpainting: recordingBackend(testCase.write), assetDirectory: fixture.assetDir,
      });
      await expectWallpaperError(coordinator.run(validRequest()), testCase.code, new RegExp(testCase.name === 'missing' ? 'did not create' : ''));
    }
    const oversized = new WallpaperInpaintCoordinator({
      wallpaper: adapter,
      inpainting: recordingBackend(),
      assetDirectory: fixture.assetDir,
      maxOutputBytes: 32,
    });
    await expectWallpaperError(oversized.run(validRequest()), 'WALLPAPER_WORKER_OUTPUT_TOO_LARGE');
    assert.equal(adapter.setCalls.length, 0, 'failed staged outputs must never touch the desktop');
    assert.deepEqual(await readFile(fixture.originalPath), PNG_BYTES);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('Scenario G bounds worker time and propagates cancellation through the backend AbortSignal', async () => {
  const fixture = await makeFixture();
  try {
    const adapter = fakeAdapter(fixture.originalPath);
    let observedSignal: AbortSignal | undefined;
    const blockingBackend: WallpaperInpaintBackend = {
      async inpaint(job) {
        observedSignal = job.signal;
        await new Promise((_resolve, reject) => {
          if (job.signal.aborted) { reject(new Error('aborted')); return; }
          job.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      },
    };
    const timedOut = new WallpaperInpaintCoordinator({
      wallpaper: adapter,
      inpainting: blockingBackend,
      assetDirectory: fixture.assetDir,
      timeoutMs: 50,
    });
    await expectWallpaperError(timedOut.run(validRequest()), 'WALLPAPER_BACKEND_TIMEOUT');
    assert.equal(observedSignal?.aborted, true);
    assert.equal(adapter.setCalls.length, 0);
    assert.deepEqual(await readFile(fixture.originalPath), PNG_BYTES);

    const controller = new AbortController();
    let cancelledSignal: AbortSignal | undefined;
    let signalInpaintStarted: (() => void) | undefined;
    const inpaintStarted = new Promise<void>((resolve) => { signalInpaintStarted = resolve; });
    const cancellableBackend: WallpaperInpaintBackend = {
      async inpaint(job) {
        cancelledSignal = job.signal;
        signalInpaintStarted?.();
        await new Promise((_resolve, reject) => {
          if (job.signal.aborted) { reject(new Error('aborted')); return; }
          job.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      },
    };
    const cancellable = new WallpaperInpaintCoordinator({
      wallpaper: adapter,
      inpainting: cancellableBackend,
      assetDirectory: fixture.assetDir,
      timeoutMs: 2000,
    });
    const pending = cancellable.run(validRequest(), { signal: controller.signal });
    await inpaintStarted;
    controller.abort();
    await expectWallpaperError(pending, 'WALLPAPER_BACKEND_CANCELLED');
    assert.equal(cancelledSignal?.aborted, true);
    assert.equal(adapter.setCalls.length, 0);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('Scenario G command backend runs a real local worker with a model path and fails loud on missing model/dependency', async () => {
  const fixture = await makeFixture();
  try {
    const workerPath = join(fixture.root, 'worker.mjs');
    const weightsPath = join(fixture.root, 'weights.bin');
    await writeFile(weightsPath, 'model weights placeholder for integration harness');
    await writeFile(workerPath, [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "const request = JSON.parse(readFileSync(process.argv[2], 'utf8'));",
      "if (request.task !== 'wallpaper.inpaint' || request.protocolVersion !== 1) process.exit(7);",
      "const source = readFileSync(request.imagePath);",
      "const output = Buffer.from(source);",
      "output[output.length - 1] ^= 0xff;",
      "writeFileSync(request.outputPath, output);",
      "",
    ].join('\n'));

    const adapter = fakeAdapter(fixture.originalPath);
    const commandBackend = new WallpaperInpaintCommandBackend({
      command: process.execPath,
      args: [workerPath],
      modelPath: weightsPath,
    });
    const coordinator = new WallpaperInpaintCoordinator({
      wallpaper: adapter, inpainting: commandBackend, assetDirectory: fixture.assetDir,
    });
    const result = await coordinator.run(validRequest({ seed: 7 }));
    assert.equal(result.editedWallpaperHash, sha256(editedPng()));
    assert.equal(adapter.setCalls.length, 1);

    const missingModelAdapter = fakeAdapter(fixture.originalPath);
    await expectWallpaperError(
      new WallpaperInpaintCoordinator({
        wallpaper: missingModelAdapter,
        inpainting: new WallpaperInpaintCommandBackend({
          command: process.execPath, args: [workerPath], modelPath: join(fixture.root, 'missing.weights'),
        }),
        assetDirectory: fixture.assetDir,
      }).run(validRequest()),
      'WALLPAPER_MODEL_MISSING',
    );
    assert.equal(missingModelAdapter.getCalls.length, 0, 'missing model fails before wallpaper lookup/backup');

    const missingDependencyAdapter = fakeAdapter(fixture.originalPath);
    await expectWallpaperError(
      new WallpaperInpaintCoordinator({
        wallpaper: missingDependencyAdapter,
        inpainting: new WallpaperInpaintCommandBackend({
          command: join(fixture.root, 'missing-worker-runtime.exe'), args: [], modelPath: weightsPath,
        }),
        assetDirectory: fixture.assetDir,
      }).run(validRequest()),
      'WALLPAPER_RUNTIME_DEPENDENCY_MISSING',
    );
    assert.equal(missingDependencyAdapter.getCalls.length, 0);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('Scenario G command worker timeout/cancel kills the child and writes no late output', async () => {
  const fixture = await makeFixture();
  try {
    const workerPath = join(fixture.root, 'slow-worker.mjs');
    const weightsPath = join(fixture.root, 'weights.bin');
    await writeFile(weightsPath, 'model weights placeholder for timeout harness');
    await writeFile(workerPath, [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "const request = JSON.parse(readFileSync(process.argv[2], 'utf8'));",
      "await new Promise((resolve) => setTimeout(resolve, 1500));",
      "const source = readFileSync(request.imagePath);",
      "const output = Buffer.from(source);",
      "output[output.length - 1] ^= 0xff;",
      "writeFileSync(request.outputPath + '.late', 'late');",
      "writeFileSync(request.outputPath, output);",
      "",
    ].join('\n'));
    const adapter = fakeAdapter(fixture.originalPath);
    const coordinator = new WallpaperInpaintCoordinator({
      wallpaper: adapter,
      inpainting: new WallpaperInpaintCommandBackend({
        command: process.execPath, args: [workerPath], modelPath: weightsPath,
      }),
      assetDirectory: fixture.assetDir,
      timeoutMs: 180,
    });
    await expectWallpaperError(coordinator.run(validRequest()), 'WALLPAPER_BACKEND_TIMEOUT');
    await new Promise((resolve) => setTimeout(resolve, 350));
    const transactionIds = await readdir(fixture.assetDir);
    assert.equal(transactionIds.length, 1);
    const latePath = join(fixture.assetDir, transactionIds[0]!, 'edited.partial.png.late');
    assert.equal(existsSync(latePath), false, 'timed-out child must not write a late output');
    assert.equal(adapter.setCalls.length, 0);

    const controller = new AbortController();
    const cancellableAdapter = fakeAdapter(fixture.originalPath);
    const cancellable = new WallpaperInpaintCoordinator({
      wallpaper: cancellableAdapter,
      inpainting: new WallpaperInpaintCommandBackend({
        command: process.execPath, args: [workerPath], modelPath: weightsPath,
      }),
      assetDirectory: fixture.assetDir,
      timeoutMs: 3000,
    });
    const pending = cancellable.run(validRequest(), { signal: controller.signal });
    setTimeout(() => controller.abort(), 40);
    await expectWallpaperError(pending, 'WALLPAPER_BACKEND_CANCELLED');
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(cancellableAdapter.setCalls.length, 0);
    const allTransactionIds = await readdir(fixture.assetDir);
    for (const id of allTransactionIds) {
      assert.equal(existsSync(join(fixture.assetDir, id, 'edited.partial.png.late')), false, 'cancelled child must not write a late output');
    }
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('Scenario G newtype.act wallpaper.inpaint uses the existing act primitive, records recall metadata and restores via runtime API', async () => {
  const fixture = await makeFixture();
  const runtime = new NewtypeRuntime({
    permissionMode: 'full_access',
    wallpaperInpainting: {
      wallpaper: fakeAdapter(fixture.originalPath),
      inpainting: recordingBackend(),
      assetDirectory: fixture.assetDir,
    },
  });
  const handle = await startNewtypeMcpHttpServer(runtime);
  try {
    const result = await postMcp(handle.url, actRequest({
      id: 'wallpaper-act-1',
      kind: 'wallpaper.inpaint',
      summary: 'replace the shirt colour in the wallpaper',
      payload: validRequest(),
    }));
    assert.equal(result.status, 200);
    assert.equal(result.json.result.isError, undefined, JSON.stringify(result.json.result));
    assert.equal(result.json.result.structuredContent.ok, true);
    assert.equal(result.json.result.structuredContent.actionId, 'wallpaper-act-1');

    const entries = runtime.recall({ text: 'wallpaper.inpaint', limit: 10 });
    const txEntry = entries.find((entry) => entry.metadata?.transactionId !== undefined);
    assert.ok(txEntry, 'act must append a recall ledger entry with wallpaper transaction metadata');
    assert.equal(typeof txEntry!.metadata?.previousWallpaperPath, 'string');
    assert.equal(typeof txEntry!.metadata?.previousHash, 'string');
    assert.equal(typeof txEntry!.metadata?.newWallpaperPath, 'string');
    assert.equal(txEntry!.metadata?.monitorId, 'monitor-1');
    const transactionId = String(txEntry!.metadata?.transactionId);
    const manifestPath = String(txEntry!.metadata?.manifestPath);
    assert.ok(existsSync(manifestPath));
    assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).state, 'applied');

    const restored = await runtime.restoreWallpaperInpaint(transactionId);
    assert.equal(restored.alreadyRestored, false);
    assert.equal(restored.restoredWallpaperPath, fixture.originalPath);
    assert.equal(restored.usedBackup, false);
    assert.equal(runtime.recall({ text: 'wallpaper.inpaint.restore', limit: 10 }).length, 1);

    const direct = await runtime.inpaintWallpaper(validRequest({ instruction: 'repaint jacket blue' }), { id: 'wallpaper-direct-1' });
    assert.equal(typeof direct.transactionId, 'string');
    assert.equal(direct.monitorId, 'monitor-1');
    const directManifest = JSON.parse(await readFile(direct.manifestPath, 'utf8'));
    assert.equal(directManifest.state, 'applied');
    const restoredDirect = await runtime.restoreWallpaperInpaint(direct.transactionId);
    assert.equal(restoredDirect.restoredWallpaperPath, fixture.originalPath);
  } finally {
    await handle.close();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('Scenario G newtype.act wallpaper.inpaint fails loud through MCP when no backend is configured', async () => {
  const runtime = new NewtypeRuntime({ permissionMode: 'full_access' });
  const handle = await startNewtypeMcpHttpServer(runtime);
  try {
    const result = await postMcp(handle.url, actRequest({
      id: 'wallpaper-act-unconfigured',
      kind: 'wallpaper.inpaint',
      summary: 'should fail because no backend is configured',
      payload: validRequest(),
    }));
    assert.equal(result.status, 200);
    assert.equal(result.json.result.isError, true);
    assert.match(result.json.result.content[0].text, /WALLPAPER_INPAINT_BACKEND_UNCONFIGURED/);
    assert.equal(runtime.recall({ text: 'wallpaper.inpaint', limit: 10 }).length, 0);
  } finally {
    await handle.close();
  }
});

test('Scenario G restore fails loud for unknown or non-applied transactions and Windows helper dependency is explicit', async () => {
  const fixture = await makeFixture();
  try {
    const coordinator = new WallpaperInpaintCoordinator({
      wallpaper: fakeAdapter(fixture.originalPath),
      inpainting: recordingBackend(),
      assetDirectory: fixture.assetDir,
    });
    await expectWallpaperError(coordinator.restore('missing-transaction-id'), 'WALLPAPER_TRANSACTION_NOT_FOUND');

    const failedCoordinator = new WallpaperInpaintCoordinator({
      wallpaper: fakeAdapter(fixture.originalPath),
      inpainting: recordingBackend(async () => {}),
      assetDirectory: fixture.assetDir,
    });
    await expectWallpaperError(failedCoordinator.run(validRequest()), 'WALLPAPER_WORKER_OUTPUT_MISSING');
    const failedIds = await readdir(fixture.assetDir);
    assert.equal(failedIds.length, 1);
    await expectWallpaperError(failedCoordinator.restore(failedIds[0]!), 'WALLPAPER_TRANSACTION_NOT_APPLIED');

    assert.equal(existsSync(defaultWindowsDesktopWallpaperHelperPath()), true, 'bundled IDesktopWallpaper helper must exist');
    const missingHelper = new WindowsDesktopWallpaperAdapter({
      helperPath: join(fixture.root, 'missing-desktop-wallpaper.ps1'),
    });
    if (process.platform === 'win32') {
      await expectWallpaperError(missingHelper.getSnapshot(), 'WALLPAPER_RUNTIME_DEPENDENCY_MISSING');
    } else {
      await expectWallpaperError(missingHelper.getSnapshot(), 'WALLPAPER_DESKTOP_UNAVAILABLE');
    }
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('wallpaper inpaint directory defaults to ~/.newtype with an existing legacy ~/.inframe fallback', () => {
  const home = mkdtempSync(join(tmpdir(), 'newtype-wallpaper-home-'));
  try {
    const next = join(home, '.newtype', 'wallpaper-inpaint');
    const legacy = join(home, '.inframe', 'wallpaper-inpaint');
    assert.equal(wallpaperInpaintDirectoryForHome(home), next);
    mkdirSync(legacy, { recursive: true });
    assert.equal(wallpaperInpaintDirectoryForHome(home), legacy);
    mkdirSync(next, { recursive: true });
    assert.equal(wallpaperInpaintDirectoryForHome(home), next);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
