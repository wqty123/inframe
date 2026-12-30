import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { NativeSharedMemoryDescriptor } from '../src/native-layer1.js';
import {
  SHARED_MEMORY_MAGIC,
  SHARED_MEMORY_SEQLOCK_OFFSET,
  SHARED_MEMORY_VERSION,
  SharedMemoryStaleFrameError,
  clearSharedMemoryMappingCache,
  getSharedMemoryMappingCacheStats,
  mask8RleFromSharedPayload,
  openValidatedWindowsSharedMemory,
  parseSharedMemoryHeader,
  readSharedMemorySeqlock,
  scanSharedMemoryWithRetry,
  setSharedMemoryKernel32ApiForTests,
  type Kernel32MemoryApi,
  type SharedMemoryView,
} from '../src/shared-memory.js';

// ---------------------------------------------------------------------------
// Round 30 proposal 44: true scan retry + STALE_FRAME vs structural corruption.
// Fake kernel32 binding: the mapping/handle accounting is deterministic on any host.
// ---------------------------------------------------------------------------

const DEFAULT_PAYLOAD = [0, 1, 1, 0, 0, 0, 1, 0];

function makeSharedMemory(
  name: string,
  frameSeq: number,
  payload: number[] = DEFAULT_PAYLOAD,
  seqlock = 2,
): { memory: ArrayBuffer; descriptor: NativeSharedMemoryDescriptor; dv: DataView } {
  const memory = new ArrayBuffer(64 + payload.length);
  const dv = new DataView(memory);
  dv.setUint32(0, SHARED_MEMORY_MAGIC, true);
  dv.setUint32(4, SHARED_MEMORY_VERSION, true);
  dv.setUint32(8, 4, true);
  dv.setUint32(12, 2, true);
  dv.setInt32(16, 0, true);
  dv.setInt32(20, 0, true);
  dv.setUint32(24, payload.length, true);
  dv.setBigUint64(28, BigInt(frameSeq), true);
  dv.setUint32(SHARED_MEMORY_SEQLOCK_OFFSET, seqlock, true);
  new Uint8Array(memory, 64).set(payload);
  const descriptor: NativeSharedMemoryDescriptor = {
    name,
    sizeBytes: memory.byteLength,
    headerBytes: 64,
    width: 4,
    height: 2,
    originX: 0,
    originY: 0,
    format: 'mask8',
    frameSeq,
  };
  return { memory, descriptor, dv };
}

function viewFor(memory: ArrayBuffer, descriptor: NativeSharedMemoryDescriptor, seqlock?: number): SharedMemoryView {
  const header = parseSharedMemoryHeader(memory);
  return {
    descriptor,
    header,
    memory,
    payload: new Uint8Array(memory, descriptor.headerBytes, header.payloadBytes),
    ...(seqlock !== undefined ? { seqlock } : {}),
    close: () => {},
  };
}

function createFakeKernel32() {
  let nextHandle = 500;
  let nextAddress = 0x50000;
  const sections = new Map<string, ArrayBuffer>();
  const handles = new Map<number, string>();
  const addresses = new Map<number, string>();
  const stats = { viewCalls: 0, openCalls: 0, mapCalls: 0, unmapCalls: 0, closeCalls: 0 };
  const api: Kernel32MemoryApi = {
    view(address, size) {
      stats.viewCalls += 1;
      const name = addresses.get(address as number);
      const buffer = name === undefined ? undefined : sections.get(name);
      if (!buffer || buffer.byteLength !== size) throw new Error('fake kernel32 view: unknown address or size');
      return buffer;
    },
    OpenFileMappingW(_access, _inherit, name) {
      stats.openCalls += 1;
      if (!sections.has(name)) return 0;
      const handle = nextHandle;
      nextHandle += 1;
      handles.set(handle, name);
      return handle;
    },
    MapViewOfFile(handle, _access, _offsetHigh, _offsetLow, size) {
      stats.mapCalls += 1;
      const name = handles.get(handle as number);
      const buffer = name === undefined ? undefined : sections.get(name);
      if (!name || !buffer || buffer.byteLength !== size) return 0;
      const address = nextAddress;
      nextAddress += 1;
      addresses.set(address, name);
      return address;
    },
    UnmapViewOfFile(address) {
      stats.unmapCalls += 1;
      addresses.delete(address as number);
      return 1;
    },
    CloseHandle(handle) {
      stats.closeCalls += 1;
      handles.delete(handle as number);
      return 1;
    },
  };
  return {
    api,
    stats,
    setSection(name: string, memory: ArrayBuffer): void {
      sections.set(name, memory);
    },
  };
}

beforeEach(() => {
  clearSharedMemoryMappingCache();
  setSharedMemoryKernel32ApiForTests(null);
});

afterEach(() => {
  clearSharedMemoryMappingCache();
  setSharedMemoryKernel32ApiForTests(null);
});

test('scanSharedMemoryWithRetry re-runs scanFn after a mid-scan seqlock +2 change and recovers', () => {
  const { memory, descriptor, dv } = makeSharedMemory('Local\\inframe-r30-midscan', 7);
  const view = viewFor(memory, descriptor, 2);
  let scanCalls = 0;
  const result = scanSharedMemoryWithRetry(
    view,
    () => {
      scanCalls += 1;
      const snapshot = Uint8Array.from(view.payload);
      if (scanCalls === 1) {
        // Publisher rewrites the same frame identity while the first scan is running:
        // the seqlock advances by two (2 -> 4) and the payload is entirely replaced.
        view.payload.set([1, 1, 1, 1, 1, 1, 1, 1]);
        dv.setUint32(SHARED_MEMORY_SEQLOCK_OFFSET, 4, true);
      }
      return snapshot.reduce((sum, byte) => sum + byte, 0);
    },
    3,
  );
  assert.equal(scanCalls, 2);
  assert.equal(result, 8);
  assert.equal(readSharedMemorySeqlock(memory), 4);
});

test('scanSharedMemoryWithRetry rejects an already-superseded view without running scanFn', () => {
  const { memory, descriptor, dv } = makeSharedMemory('Local\\inframe-r30-preset', 7);
  const view = viewFor(memory, descriptor, 2);
  dv.setUint32(SHARED_MEMORY_SEQLOCK_OFFSET, 4, true);
  let scanCalls = 0;
  assert.throws(
    () =>
      scanSharedMemoryWithRetry(
        view,
        () => {
          scanCalls += 1;
          return 1;
        },
        3,
      ),
    /overwritten while reading/,
  );
  assert.equal(scanCalls, 0);
});

test('scanSharedMemoryWithRetry stops at the attempt budget instead of spinning', () => {
  const { memory, descriptor, dv } = makeSharedMemory('Local\\inframe-r30-churn', 7);
  const view = viewFor(memory, descriptor, 2);
  let scanCalls = 0;
  assert.throws(
    () =>
      scanSharedMemoryWithRetry(
        view,
        () => {
          scanCalls += 1;
          dv.setUint32(SHARED_MEMORY_SEQLOCK_OFFSET, readSharedMemorySeqlock(memory) + 2, true);
          return scanCalls;
        },
        3,
      ),
    /overwritten while reading/,
  );
  assert.equal(scanCalls, 3);
});

test('mask8RleFromSharedPayload re-runs its scan when the seqlock changes mid-scan', () => {
  const { memory, descriptor, dv } = makeSharedMemory('Local\\inframe-r30-mask-retry', 7);
  const base = viewFor(memory, descriptor, 2);
  let payloadReads = 0;
  const view: SharedMemoryView = {
    descriptor: base.descriptor,
    header: base.header,
    memory: base.memory,
    payload: base.payload,
    seqlock: base.seqlock,
    close: () => {},
  };
  Object.defineProperty(view, 'payload', {
    get() {
      payloadReads += 1;
      if (payloadReads === 1) {
        base.payload.set([1, 1, 1, 1, 1, 1, 1, 1]);
        dv.setUint32(SHARED_MEMORY_SEQLOCK_OFFSET, 4, true);
      }
      return base.payload;
    },
  });
  const rle = mask8RleFromSharedPayload(view);
  assert.equal(payloadReads, 2);
  assert.equal(rle.foregroundPixels, 8);
  assert.deepEqual(rle.counts, [0, 8]);
});

test('a stale descriptor throws STALE_FRAME without releasing the healthy cached mapping', async () => {
  const fake = createFakeKernel32();
  setSharedMemoryKernel32ApiForTests(fake.api);
  const { memory, descriptor, dv } = makeSharedMemory('Local\\inframe-r30-stale', 500);
  fake.setSection(descriptor.name, memory);
  const first = await openValidatedWindowsSharedMemory(descriptor, 'mask8');
  assert.equal(fake.stats.openCalls, 1);

  // Ring-slot reuse: the seqlock advanced by two and the frame identity moved 500 -> 501.
  dv.setUint32(SHARED_MEMORY_SEQLOCK_OFFSET, 4, true);
  dv.setBigUint64(28, 501n, true);
  await assert.rejects(
    () => openValidatedWindowsSharedMemory(descriptor, 'mask8'),
    (err: unknown) =>
      err instanceof SharedMemoryStaleFrameError &&
      err.code === 'STALE_FRAME' &&
      /does not match descriptor frameSeq 500/.test((err as Error).message),
  );
  const stats = getSharedMemoryMappingCacheStats();
  assert.equal(stats.size, 1);
  assert.equal(stats.releases, 0);
  assert.equal(fake.stats.unmapCalls, 0);
  assert.equal(fake.stats.closeCalls, 0);

  // The healthy view stayed cached and serves the new descriptor without a remap.
  const fresh = await openValidatedWindowsSharedMemory({ ...descriptor, frameSeq: 501 }, 'mask8');
  assert.equal(fresh.memory, first.memory);
  assert.equal(fresh.header.frameSeq, 501n);
  assert.equal(fresh.seqlock, 4);
  assert.equal(fake.stats.openCalls, 1);
  assert.equal(fake.stats.mapCalls, 1);
});

test('structural corruption (magic/version/bounds) unmaps, closes and clears the cache', async () => {
  const corruptions: Array<[string, (dv: DataView) => void, RegExp]> = [
    ['magic', (dv) => dv.setUint32(0, 0xdead_beef, true), /invalid shared memory magic/],
    ['version', (dv) => dv.setUint32(4, SHARED_MEMORY_VERSION + 1, true), /unsupported shared memory version/],
    ['bounds', (dv) => dv.setUint32(24, 1_000_000, true), /payload length .* exceeds mapping/],
  ];
  for (const [label, corrupt, expected] of corruptions) {
    clearSharedMemoryMappingCache();
    const fake = createFakeKernel32();
    setSharedMemoryKernel32ApiForTests(fake.api);
    const { memory, descriptor, dv } = makeSharedMemory(`Local\\inframe-r30-corrupt-${label}`, 600);
    fake.setSection(descriptor.name, memory);
    await openValidatedWindowsSharedMemory(descriptor, 'mask8');
    corrupt(dv);
    await assert.rejects(() => openValidatedWindowsSharedMemory(descriptor, 'mask8'), expected);
    assert.equal(getSharedMemoryMappingCacheStats().size, 0, `${label}: cache cleared`);
    assert.equal(getSharedMemoryMappingCacheStats().releases, 1, `${label}: pair released`);
    assert.equal(fake.stats.unmapCalls, 1, `${label}: unmap`);
    assert.equal(fake.stats.closeCalls, 1, `${label}: close`);
  }
});
