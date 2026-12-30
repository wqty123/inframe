import assert from 'node:assert/strict';
import type { ChildProcessByStdio } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import test from 'node:test';
import { GazeSidecar } from '../src/gaze-sidecar.js';
import type { NativeSharedMemoryDescriptor } from '../src/native-layer1.js';
import {
  SHARED_MEMORY_HEADER_BYTES,
  SHARED_MEMORY_MAGIC,
  SHARED_MEMORY_VERSION,
  mask8RleFromSharedPayload,
  parseSharedMemoryFrameMetadata,
  parseSharedMemoryHeader,
  readSharedMemoryFrameMetadata,
  type SharedMemoryView,
} from '../src/shared-memory.js';

type GazeChild = ChildProcessByStdio<Writable, Readable, Readable>;
interface GazeInternals {
  child: GazeChild | null;
  buffer: string;
  discardingOversizedLine: boolean;
  killTimer: ReturnType<typeof setTimeout> | null;
  killTimerChild: GazeChild | null;
  clearKillTimer(child?: GazeChild): void;
}

function internals(sidecar: GazeSidecar): GazeInternals {
  return sidecar as unknown as GazeInternals;
}

function writeSleepScript(dir: string): string {
  const scriptPath = join(dir, 'sleep-sidecar.cjs');
  writeFileSync(scriptPath, "process.stdin.resume(); process.stdin.on('end', () => process.exit(0)); setInterval(() => {}, 1000);");
  return scriptPath;
}

async function killChild(child: GazeChild | null | undefined): Promise<void> {
  if (!child) return;
  try {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  } catch { /* already gone */ }
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 1_500);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

test('gaze-sidecar ignores a stale child error after stop/start and keeps the replacement state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inframe-gaze-guard-'));
  const sidecar = new GazeSidecar({
    pythonExe: process.execPath,
    scriptPath: writeSleepScript(dir),
    onSample: () => {},
    onError: () => {},
  });
  let first: GazeChild | null = null;
  let second: GazeChild | null = null;
  try {
    sidecar.start();
    first = internals(sidecar).child;
    assert.ok(first);
    sidecar.stop();
    sidecar.start();
    second = internals(sidecar).child;
    assert.ok(second);
    assert.notEqual(second, first);
    internals(sidecar).buffer = 'pending-half-line';
    internals(sidecar).discardingOversizedLine = true;
    first.emit('error', new Error('stale child failed'));
    assert.equal(sidecar.running, true);
    assert.equal(internals(sidecar).child, second);
    assert.equal(internals(sidecar).buffer, 'pending-half-line');
    assert.equal(internals(sidecar).discardingOversizedLine, true);
  } finally {
    internals(sidecar).clearKillTimer();
    sidecar.stop();
    internals(sidecar).clearKillTimer();
    await killChild(first);
    await killChild(second);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gaze-sidecar current child error clears buffered stream state and its kill timer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inframe-gaze-guard-'));
  const errors: string[] = [];
  const sidecar = new GazeSidecar({
    pythonExe: process.execPath,
    scriptPath: writeSleepScript(dir),
    onSample: () => {},
    onError: (message) => errors.push(message),
  });
  let child: GazeChild | null = null;
  try {
    sidecar.start();
    const state = internals(sidecar);
    child = state.child;
    assert.ok(child);
    state.buffer = 'partial';
    state.discardingOversizedLine = true;
    const timer = setTimeout(() => {}, 1_000);
    timer.unref();
    state.killTimer = timer;
    state.killTimerChild = child;
    child.emit('error', new Error('current child failed'));
    assert.equal(sidecar.running, false);
    assert.equal(state.child, null);
    assert.equal(state.buffer, '');
    assert.equal(state.discardingOversizedLine, false);
    assert.equal(state.killTimer, null);
    assert.equal(state.killTimerChild, null);
    assert.ok(errors.some((message) => message.includes('current child failed')));
  } finally {
    internals(sidecar).clearKillTimer();
    sidecar.stop();
    internals(sidecar).clearKillTimer();
    await killChild(child);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gaze-sidecar stop skips stdin.end for destroyed and non-writable stdin but still arms the kill timer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inframe-gaze-guard-'));
  const scriptPath = writeSleepScript(dir);
  let child: GazeChild | null = null;
  const sidecar = new GazeSidecar({ pythonExe: process.execPath, scriptPath, onSample: () => {} });
  try {
    sidecar.start();
    child = internals(sidecar).child;
    assert.ok(child);
    child.stdin.destroy();
    let endCalls = 0;
    (child.stdin as unknown as { end: (...args: unknown[]) => unknown }).end = () => { endCalls += 1; };
    sidecar.stop();
    assert.equal(endCalls, 0, 'destroyed stdin must not receive an end() shutdown command');
    assert.notEqual(internals(sidecar).killTimer, null, 'the delayed kill fallback is still armed');
    assert.equal(sidecar.running, false);
  } finally {
    internals(sidecar).clearKillTimer();
    sidecar.stop();
    await killChild(child);
    rmSync(dir, { recursive: true, force: true });
  }

  const dir2 = mkdtempSync(join(tmpdir(), 'inframe-gaze-guard-'));
  const second = new GazeSidecar({
    pythonExe: process.execPath,
    scriptPath: writeSleepScript(dir2),
    onSample: () => {},
  });
  let nonWritableChild: GazeChild | null = null;
  try {
    second.start();
    nonWritableChild = internals(second).child;
    assert.ok(nonWritableChild);
    Object.defineProperty(nonWritableChild.stdin, 'writable', { configurable: true, value: false });
    let endCalls = 0;
    (nonWritableChild.stdin as unknown as { end: (...args: unknown[]) => unknown }).end = () => { endCalls += 1; };
    second.stop();
    assert.equal(endCalls, 0, 'non-writable stdin must not receive an end() shutdown command');
    assert.notEqual(internals(second).killTimer, null);
    assert.equal(second.running, false);
    internals(second).clearKillTimer();
    await killChild(nonWritableChild);
  } finally {
    internals(second).clearKillTimer();
    second.stop();
    await killChild(nonWritableChild);
    rmSync(dir2, { recursive: true, force: true });
  }
});

interface MaskFixtureOptions {
  readonly payloadOffset?: number;
  readonly metadata?: { readonly qpcTick: bigint; readonly sourceHwnd: bigint; readonly kindAndFlags: number };
}

function makeMaskView(width: number, height: number, payload: number[], options: MaskFixtureOptions = {}) {
  const payloadOffset = options.payloadOffset ?? SHARED_MEMORY_HEADER_BYTES;
  const memory = new ArrayBuffer(payloadOffset + payload.length);
  const dv = new DataView(memory);
  dv.setUint32(0, SHARED_MEMORY_MAGIC, true);
  dv.setUint32(4, SHARED_MEMORY_VERSION, true);
  dv.setUint32(8, width, true);
  dv.setUint32(12, height, true);
  dv.setInt32(16, 7, true);
  dv.setInt32(20, -3, true);
  dv.setUint32(24, payload.length, true);
  dv.setBigUint64(28, 0n, true);
  if (options.metadata) {
    dv.setBigUint64(40, options.metadata.qpcTick, true);
    dv.setBigUint64(48, options.metadata.sourceHwnd, true);
    dv.setUint32(56, options.metadata.kindAndFlags, true);
  }
  new Uint8Array(memory, payloadOffset).set(payload);
  const header = parseSharedMemoryHeader(memory);
  const descriptor: NativeSharedMemoryDescriptor = {
    name: 'Local\\inframe-gaze-guard-fixture',
    sizeBytes: memory.byteLength,
    headerBytes: SHARED_MEMORY_HEADER_BYTES,
    width,
    height,
    originX: 7,
    originY: -3,
    format: 'mask8',
    frameSeq: 0,
  };
  const view: SharedMemoryView = {
    descriptor,
    header,
    memory,
    payload: new Uint8Array(memory, payloadOffset, payload.length),
    seqlock: 0,
    close: () => {},
  };
  return { view, memory, dv };
}

test('mask8RleFromSharedPayload treats eight 0xFF bytes as a foreground fast-path word with bytewise-identical counts', () => {
  const bytes = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0, 0, 0, 0, 0];
  const aligned = mask8RleFromSharedPayload(makeMaskView(8, 2, bytes).view);
  assert.deepEqual(aligned.counts, [0, 8, 8]);
  assert.equal(aligned.foregroundPixels, 8);
  const unaligned = mask8RleFromSharedPayload(makeMaskView(8, 2, bytes, { payloadOffset: 65 }).view);
  assert.deepEqual(unaligned.counts, aligned.counts);
  assert.equal(unaligned.foregroundPixels, aligned.foregroundPixels);
  const mixedWord = mask8RleFromSharedPayload(makeMaskView(4, 2, [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 1]).view);
  assert.deepEqual(mixedWord.counts, [0, 8]);
  assert.equal(mixedWord.foregroundPixels, 8);
});

test('mask8RleFromSharedPayload bounds the scan to declared pixels and rejects an undersized payload', () => {
  const trailing = mask8RleFromSharedPayload(makeMaskView(4, 2, [0, 1, 1, 0, 0, 0, 1, 0, 1, 1]).view);
  assert.deepEqual(trailing.counts, [1, 2, 3, 1, 1]);
  assert.equal(trailing.foregroundPixels, 3);
  assert.throws(() => mask8RleFromSharedPayload(makeMaskView(4, 2, [0, 1, 1]).view), /incompatible/);
  assert.throws(() => mask8RleFromSharedPayload(makeMaskView(0, 2, []).view), /incompatible/);
});

test('shared-memory shared snapshot parses metadata once with unchanged header semantics', () => {
  const metadata = { qpcTick: 123_456_789n, sourceHwnd: 0x1234n, kindAndFlags: 5 };
  const withMetadata = makeMaskView(4, 2, [0, 1, 1, 0, 0, 0, 1, 0], { metadata });
  const header = parseSharedMemoryHeader(withMetadata.memory);
  assert.equal(header.qpcTick, metadata.qpcTick);
  assert.equal(header.sourceHwnd, metadata.sourceHwnd);
  assert.equal(header.kindAndFlags, metadata.kindAndFlags);
  assert.deepEqual(parseSharedMemoryFrameMetadata(withMetadata.memory), metadata);
  assert.deepEqual(readSharedMemoryFrameMetadata(withMetadata.view), metadata);
  const legacy = makeMaskView(4, 2, [0, 1, 1, 0, 0, 0, 1, 0]).memory;
  const legacyHeader = parseSharedMemoryHeader(legacy);
  assert.equal('qpcTick' in legacyHeader, false);
  assert.deepEqual(parseSharedMemoryFrameMetadata(legacy), { qpcTick: 0n, sourceHwnd: 0n, kindAndFlags: 0 });
});
