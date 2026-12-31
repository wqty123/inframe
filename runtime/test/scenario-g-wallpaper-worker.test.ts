import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inflateSync } from 'node:zlib';
import {
  ScenarioGDesktopWallpaperLocator,
  ScenarioGLocalInpaintWorker,
  ScenarioGWallpaperLocatorAdapter,
  ScenarioGWallpaperSession,
  type ScenarioGStoppableInpaintEngine,
} from '../src/scenario-g-wallpaper-worker.js';
import {
  WallpaperInpaintCoordinator,
  WallpaperInpaintError,
  type DesktopWallpaperAdapter,
  type DesktopWallpaperSetOptions,
  type DesktopWallpaperSnapshot,
  type WallpaperInpaintRequest,
  type WallpaperInpaintWorkerJob,
} from '../src/wallpaper-inpaint-worker.js';

const PNG_BYTES = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

function editedPng(variant: number): Buffer {
  const copy = Buffer.from(PNG_BYTES);
  copy[copy.length - 1] = copy[copy.length - 1]! ^ variant;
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

const RECT_MASK = { kind: 'rect' as const, rect: { x: 0.2, y: 0.2, width: 0.2, height: 0.2 } };
const REGION = { x: 0.1, y: 0.1, width: 0.5, height: 0.5 };

class FakeDesktopWallpaperAdapter implements DesktopWallpaperAdapter {
  snapshot: DesktopWallpaperSnapshot;
  readonly getCalls: Array<string | undefined> = [];
  readonly setCalls: Array<{ readonly path: string; readonly options: DesktopWallpaperSetOptions }> = [];
  getError: unknown = null;
  failNextSet = false;

  constructor(snapshot: DesktopWallpaperSnapshot) {
    this.snapshot = { ...snapshot };
  }

  async getSnapshot(monitorId?: string, signal?: AbortSignal): Promise<DesktopWallpaperSnapshot> {
    if (signal?.aborted) throw new Error('getSnapshot aborted');
    this.getCalls.push(monitorId);
    if (this.getError !== null) throw this.getError;
    return { ...this.snapshot, monitorId: monitorId ?? this.snapshot.monitorId };
  }

  async setWallpaper(path: string, options: DesktopWallpaperSetOptions, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new Error('setWallpaper aborted');
    this.setCalls.push({ path, options });
    if (this.failNextSet) {
      this.failNextSet = false;
      throw new Error('simulated SetWallpaper failure');
    }
    this.snapshot = { ...this.snapshot, wallpaperPath: path, monitorId: options.monitorId, position: options.position };
  }
}

async function makeFixture(): Promise<{ readonly root: string; readonly originalPath: string; readonly assetDir: string }> {
  const root = await mkdtemp(join(tmpdir(), 'inframe-scenario-g-worker-'));
  const originalPath = join(root, 'original.png');
  await writeFile(originalPath, PNG_BYTES);
  return { root, originalPath, assetDir: join(root, 'assets') };
}

function fakeAdapter(originalPath: string): FakeDesktopWallpaperAdapter {
  return new FakeDesktopWallpaperAdapter({ monitorId: 'monitor-1', wallpaperPath: originalPath, position: 'fill' });
}

function directJob(imagePath: string, outputPath: string, seed?: number): WallpaperInpaintWorkerJob {
  return {
    imagePath,
    outputPath,
    mask: RECT_MASK,
    region: REGION,
    instruction: 'change the shirt to purple while preserving folds',
    timeoutMs: 10_000,
    signal: new AbortController().signal,
    ...(seed !== undefined ? { seed } : {}),
  };
}

async function expectWallpaperError(promise: Promise<unknown>, code: string, pattern?: RegExp): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof WallpaperInpaintError, 'expected WallpaperInpaintError, got ' + String(error));
    assert.equal(error.code, code);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

function assertPngSignature(bytes: Buffer): { width: number; height: number } {
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  let offset = 8;
  let width = 0;
  let height = 0;
  let sawIhdr = false;
  let sawIend = false;
  const idat: Buffer[] = [];
  while (offset < bytes.length) {
    assert.ok(offset + 12 <= bytes.length, 'truncated PNG chunk header');
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    assert.ok(offset + 12 + length <= bytes.length, 'truncated PNG chunk data');
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    const crc = bytes.readUInt32BE(offset + 8 + length);
    if (type === 'IHDR') {
      sawIhdr = true;
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      sawIend = true;
      assert.equal(crc, 0xae426082, 'IEND CRC must be the standard PNG CRC');
    }
    offset += 12 + length;
  }
  assert.equal(offset, bytes.length, 'PNG chunk framing must be exact');
  assert.ok(sawIhdr && sawIend, 'PNG must contain IHDR and IEND');
  assert.ok(width > 0 && height > 0);
  const raw = inflateSync(Buffer.concat(idat));
  assert.equal(raw.length, (width * 3 + 1) * height, 'IDAT inflates to a filter byte + RGB rows');
  return { width, height };
}

test('Scenario G locator prefers IDesktopWallpaper and the locator adapter delegates writes', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const adapter = fakeAdapter(fixture.originalPath);
  const locator = new ScenarioGDesktopWallpaperLocator({
    wallpaper: adapter,
    registryWallpaperPath: async () => { throw new Error('registry must not be consulted'); },
    transcodedWallpaperPath: async () => { throw new Error('transcoded must not be consulted'); },
    fileExists: async (path) => path === fixture.originalPath,
  });
  const located = await locator.locate('monitor-1');
  assert.equal(located.source, 'idesktopwallpaper');
  assert.equal(located.wallpaperPath, fixture.originalPath);
  assert.equal(located.monitorId, 'monitor-1');
  assert.equal(located.position, 'fill');
  assert.equal(located.fallbackReason, undefined);
  assert.deepEqual(adapter.getCalls, ['monitor-1']);

  const view = locator.adapter(adapter);
  assert.ok(view instanceof ScenarioGWallpaperLocatorAdapter);
  const snapshot = await view.getSnapshot('monitor-1');
  assert.deepEqual(snapshot, { monitorId: 'monitor-1', wallpaperPath: fixture.originalPath, position: 'fill' });
  await view.setWallpaper(fixture.originalPath, { monitorId: 'monitor-1', position: 'fill' });
  assert.equal(adapter.setCalls.length, 1);
  assert.equal(adapter.setCalls[0]!.path, fixture.originalPath);
});

test('Scenario G locator falls back to registry then TranscodedWallpaper and fails closed when all are unavailable', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const registryPath = join(fixture.root, 'registry.png');
  const transcodedPath = join(fixture.root, 'TranscodedWallpaper');
  await writeFile(registryPath, editedPng(1));
  await writeFile(transcodedPath, editedPng(2));

  const primaryFailure = new WallpaperInpaintError('WALLPAPER_DESKTOP_FAILED', 'IDesktopWallpaper COM denied');
  const failingPrimary = fakeAdapter(fixture.originalPath);
  failingPrimary.getError = primaryFailure;
  const registryLocator = new ScenarioGDesktopWallpaperLocator({
    wallpaper: failingPrimary,
    registryWallpaperPath: async () => registryPath,
    transcodedWallpaperPath: async () => transcodedPath,
    fileExists: async (path) => path === registryPath || path === transcodedPath,
  });
  const viaRegistry = await registryLocator.locate();
  assert.equal(viaRegistry.source, 'registry');
  assert.equal(viaRegistry.wallpaperPath, registryPath);
  assert.equal(viaRegistry.monitorId, null);
  assert.equal(viaRegistry.position, null);
  assert.match(viaRegistry.fallbackReason ?? '', /COM denied/);

  const missingPrimary = fakeAdapter(join(fixture.root, 'no-such-wallpaper.png'));
  const transcodedLocator = new ScenarioGDesktopWallpaperLocator({
    wallpaper: missingPrimary,
    registryWallpaperPath: async () => null,
    transcodedWallpaperPath: async () => transcodedPath,
    fileExists: async (path) => path === transcodedPath,
  });
  const viaTranscoded = await transcodedLocator.locate();
  assert.equal(viaTranscoded.source, 'transcoded');
  assert.equal(viaTranscoded.wallpaperPath, transcodedPath);
  assert.match(viaTranscoded.fallbackReason ?? '', /registry WallPaper value is empty/);

  const noneLocator = new ScenarioGDesktopWallpaperLocator({
    wallpaper: failingPrimary,
    registryWallpaperPath: async () => join(fixture.root, 'missing-registry.png'),
    transcodedWallpaperPath: async () => join(fixture.root, 'missing-transcoded'),
    fileExists: async () => false,
  });
  await expectWallpaperError(noneLocator.locate(), 'WALLPAPER_SOURCE_MISSING', /no usable wallpaper source found/);
});

test('Scenario G locator propagates monitor-specific errors and cancellation without falling back', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const adapter = fakeAdapter(fixture.originalPath);
  adapter.getError = new WallpaperInpaintError('WALLPAPER_MONITOR_NOT_FOUND', 'monitor 99 does not exist');
  let registryCalls = 0;
  const locator = new ScenarioGDesktopWallpaperLocator({
    wallpaper: adapter,
    registryWallpaperPath: async () => { registryCalls += 1; return fixture.originalPath; },
    transcodedWallpaperPath: async () => fixture.originalPath,
    fileExists: async () => true,
  });
  await expectWallpaperError(locator.locate('99'), 'WALLPAPER_MONITOR_NOT_FOUND', /does not exist/);
  assert.equal(registryCalls, 0, 'specific monitor errors must not silently become a global fallback');

  const controller = new AbortController();
  controller.abort();
  await expectWallpaperError(locator.locate(undefined, controller.signal), 'WALLPAPER_CANCELLED');
  assert.equal(registryCalls, 0);
});

test('Scenario G local worker deterministic mock fallback is byte-stable, mask-aware and flagged', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const before = await readFile(fixture.originalPath);
  const missingModel = join(fixture.root, 'weights-missing.safetensors');
  const worker = new ScenarioGLocalInpaintWorker({ modelPath: missingModel, mockSeed: 7 });
  await worker.preflight();
  const firstOut = join(fixture.root, 'first.png');
  const secondOut = join(fixture.root, 'second.png');
  await worker.inpaint(directJob(fixture.originalPath, firstOut));
  const firstBytes = await readFile(firstOut);
  assert.deepEqual(assertPngSignature(firstBytes), { width: 1, height: 1 });
  const firstOutcome = worker.lastOutcome;
  assert.equal(firstOutcome?.backend, 'mock-fallback');
  assert.equal(firstOutcome?.fallbackReason, 'model-not-found');
  assert.equal(firstOutcome?.deterministicMock, true);
  assert.equal(firstOutcome?.mockSeed, 7);
  assert.equal(firstOutcome?.outputHash, sha256(firstBytes));

  await worker.inpaint(directJob(fixture.originalPath, secondOut));
  const secondBytes = await readFile(secondOut);
  assert.deepEqual(secondBytes, firstBytes, 'same source/mask/instruction/seed must yield identical mock pixels');

  const variedOut = join(fixture.root, 'varied.png');
  await worker.inpaint(directJob(fixture.originalPath, variedOut, 8));
  const variedBytes = await readFile(variedOut);
  assert.notDeepEqual(variedBytes, firstBytes, 'a different seed must change the deterministic mock output');
  assert.equal(worker.lastOutcome?.mockSeed, 8);
  assert.deepEqual(await readFile(fixture.originalPath), before, 'mock worker must never write the source image');

  const noPathWorker = new ScenarioGLocalInpaintWorker();
  await noPathWorker.preflight();
  const noPathOut = join(fixture.root, 'no-path.png');
  await noPathWorker.inpaint(directJob(fixture.originalPath, noPathOut));
  assert.equal(noPathWorker.lastOutcome?.fallbackReason, 'model-path-missing');
  assertPngSignature(await readFile(noPathOut));
});

test('Scenario G local worker reports unconfigured engine / empty weights and fails loud when mock fallback is disabled', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const modelPath = join(fixture.root, 'weights.bin');
  await writeFile(modelPath, Buffer.from('not-empty-weights'));
  const unconfigured = new ScenarioGLocalInpaintWorker({ modelPath });
  await unconfigured.preflight();
  const output = join(fixture.root, 'engine-unconfigured.png');
  await unconfigured.inpaint(directJob(fixture.originalPath, output));
  assert.equal(unconfigured.lastOutcome?.backend, 'mock-fallback');
  assert.equal(unconfigured.lastOutcome?.fallbackReason, 'local-engine-unconfigured');

  const emptyPath = join(fixture.root, 'empty-weights.bin');
  await writeFile(emptyPath, Buffer.alloc(0));
  const emptyWorker = new ScenarioGLocalInpaintWorker({ modelPath: emptyPath });
  await emptyWorker.preflight();
  await emptyWorker.inpaint(directJob(fixture.originalPath, join(fixture.root, 'empty.png')));
  assert.equal(emptyWorker.lastOutcome?.fallbackReason, 'model-empty');

  const strict = new ScenarioGLocalInpaintWorker({
    modelPath: join(fixture.root, 'missing-strict.safetensors'),
    allowMockFallback: false,
  });
  await expectWallpaperError(strict.preflight(), 'WALLPAPER_MODEL_MISSING', /model-not-found/);
  const strictUnconfigured = new ScenarioGLocalInpaintWorker({ modelPath, allowMockFallback: false });
  await expectWallpaperError(strictUnconfigured.preflight(), 'WALLPAPER_INPAINT_BACKEND_UNCONFIGURED');
});

test('Scenario G local worker delegates to an injected local engine when weights exist and stop disposes it', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const modelPath = join(fixture.root, 'weights.bin');
  await writeFile(modelPath, Buffer.from('local-weights'));
  const calls: string[] = [];
  const engine: ScenarioGStoppableInpaintEngine = {
    name: 'fake-local-engine',
    async preflight() { calls.push('preflight'); },
    async inpaint(job) {
      calls.push('inpaint');
      await writeFile(job.outputPath, editedPng(3), { flag: 'wx' });
    },
    async dispose() { calls.push('dispose'); },
  };
  const worker = new ScenarioGLocalInpaintWorker({ modelPath, localEngine: engine });
  await worker.preflight();
  const output = join(fixture.root, 'engine.png');
  await worker.inpaint(directJob(fixture.originalPath, output));
  assert.deepEqual(calls, ['preflight', 'inpaint']);
  assert.equal(worker.lastOutcome?.backend, 'local-model');
  assert.equal(worker.lastOutcome?.deterministicMock, false);
  assert.equal(worker.lastOutcome?.fallbackReason, undefined);
  assert.deepEqual(await readFile(output), editedPng(3));
  await worker.stop();
  await worker.stop();
  assert.deepEqual(calls, ['preflight', 'inpaint', 'dispose']);
  assert.equal(worker.isStopped, true);
  await expectWallpaperError(worker.preflight(), 'WALLPAPER_BACKEND_CANCELLED');
});

test('Scenario G session staging backs up, never mutates the original file, and stop restores the wallpaper', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const originalBytes = await readFile(fixture.originalPath);
  const originalHash = sha256(originalBytes);
  const adapter = fakeAdapter(fixture.originalPath);
  const worker = new ScenarioGLocalInpaintWorker({ mockSeed: 5 });
  let id = 0;
  const coordinator = new WallpaperInpaintCoordinator({
    wallpaper: adapter,
    inpainting: worker,
    assetDirectory: fixture.assetDir,
    randomId: () => 'wp-session-' + (++id),
  });
  const session = new ScenarioGWallpaperSession({ coordinator, worker });
  assert.deepEqual(session.activeTransactionIds, []);
  const result = await session.run(validRequest());
  assert.equal(result.backend, 'mock-fallback');
  assert.equal(result.fallbackReason, 'model-path-missing');
  assert.notEqual(result.editedWallpaperPath, fixture.originalPath);
  assert.equal(sha256(await readFile(fixture.originalPath)), originalHash, 'original wallpaper file stayed byte-identical');
  assert.deepEqual(await readFile(result.backupWallpaperPath), originalBytes, 'backup is an immutable copy of the original');
  assert.notEqual(result.editedWallpaperHash, result.originalWallpaperHash);
  assert.equal(adapter.snapshot.wallpaperPath, result.editedWallpaperPath);
  const manifest = JSON.parse(await readFile(result.manifestPath, 'utf8')) as { state: string; originalWallpaperPath: string };
  assert.equal(manifest.state, 'applied');
  assert.equal(manifest.originalWallpaperPath, fixture.originalPath);
  assert.deepEqual(session.activeTransactionIds, [result.transactionId]);
  assert.equal(adapter.setCalls.length, 1);
  assert.equal(adapter.setCalls[0]!.path, result.editedWallpaperPath);

  const restored = await session.stop();
  assert.equal(restored.length, 1);
  assert.equal(restored[0]!.transactionId, result.transactionId);
  assert.equal(restored[0]!.restoredWallpaperPath, fixture.originalPath);
  assert.equal(restored[0]!.alreadyRestored, false);
  assert.equal(adapter.snapshot.wallpaperPath, fixture.originalPath, 'stop restored the original wallpaper');
  assert.equal(adapter.setCalls.length, 2);
  assert.equal(adapter.setCalls[1]!.path, fixture.originalPath);
  assert.equal(sha256(await readFile(fixture.originalPath)), originalHash);
  assert.equal(worker.isStopped, true);
  assert.equal(session.isStopped, true);
  assert.deepEqual(session.activeTransactionIds, []);
  assert.deepEqual(await session.stop(), [], 'stop is idempotent');
  assert.equal(adapter.setCalls.length, 2);
  await expectWallpaperError(session.run(validRequest()), 'WALLPAPER_CANCELLED', /stopped/);
});

test('Scenario G session stop restores each applied edit in reverse order and stops the local engine', async (t) => {
  const fixture = await makeFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const modelPath = join(fixture.root, 'weights.bin');
  await writeFile(modelPath, Buffer.from('weights'));
  let variant = 0;
  const calls: string[] = [];
  const engine: ScenarioGStoppableInpaintEngine = {
    async preflight() { calls.push('preflight'); },
    async inpaint(job) {
      variant += 1;
      calls.push('inpaint-' + variant);
      await writeFile(job.outputPath, editedPng(variant), { flag: 'wx' });
    },
    async dispose() { calls.push('dispose'); },
  };
  const adapter = fakeAdapter(fixture.originalPath);
  const worker = new ScenarioGLocalInpaintWorker({ modelPath, localEngine: engine });
  let id = 0;
  const coordinator = new WallpaperInpaintCoordinator({
    wallpaper: adapter,
    inpainting: worker,
    assetDirectory: fixture.assetDir,
    randomId: () => 'wp-multi-' + (++id),
  });
  const session = new ScenarioGWallpaperSession({ coordinator, worker });
  const first = await session.run(validRequest({ seed: 1 }));
  const second = await session.run(validRequest({ seed: 2 }));
  assert.equal(first.backend, 'local-model');
  assert.equal(second.backend, 'local-model');
  assert.deepEqual(session.activeTransactionIds, [first.transactionId, second.transactionId]);
  assert.equal(adapter.snapshot.wallpaperPath, second.editedWallpaperPath);
  assert.equal(await readFile(fixture.originalPath).then(sha256), sha256(PNG_BYTES), 'original file is still untouched after two edits');

  const restored = await session.stop();
  assert.equal(restored.length, 2);
  assert.equal(restored[0]!.transactionId, second.transactionId);
  assert.equal(restored[1]!.transactionId, first.transactionId);
  assert.equal(restored[0]!.restoredWallpaperPath, first.editedWallpaperPath);
  assert.equal(restored[1]!.restoredWallpaperPath, fixture.originalPath);
  assert.equal(adapter.snapshot.wallpaperPath, fixture.originalPath);
  assert.equal(await readFile(fixture.originalPath).then(sha256), sha256(PNG_BYTES));
  assert.equal(calls.filter((call) => call === 'dispose').length, 1);
  assert.equal(calls.filter((call) => call.startsWith('inpaint-')).length, 2);
  assert.deepEqual(session.activeTransactionIds, []);
});