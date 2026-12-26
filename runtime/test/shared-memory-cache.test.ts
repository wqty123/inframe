import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { NativeSharedMemoryDescriptor } from '../src/native-layer1.js';
import {
  SHARED_MEMORY_MAGIC,
  SHARED_MEMORY_MAPPING_CACHE_LIMIT,
  SHARED_MEMORY_SEQLOCK_OFFSET,
  SHARED_MEMORY_VERSION,
  SharedMemoryStaleFrameError,
  assertSharedMemoryFrameStable,
  clearSharedMemoryMappingCache,
  getSharedMemoryMappingCacheStats,
  mask8RleFromSharedPayload,
  openValidatedWindowsSharedMemory,
  parseSharedMemoryHeader,
  setSharedMemoryKernel32ApiForTests,
  type Kernel32MemoryApi,
  type SharedMemoryView,
} from '../src/shared-memory.js';

// ---------------------------------------------------------------------------
// Issue #129 / round38 ADR-7: 14-slot LRU mapping cache (Frame 2 + Roi 2 + Mask8 2
// + Default 8 native lane slots) + 3x seqlock stability retry.
// These tests use a fake kernel32 binding (setSharedMemoryKernel32ApiForTests) so
// handle-pair release and reopen counts are deterministic on any host.
// ---------------------------------------------------------------------------

const DEFAULT_PAYLOAD = [0, 1, 1, 0, 0, 0, 1, 0];
const FILE_MAP_READ = 0x0004;

interface PublishOptions {
  width?: number;
  height?: number;
  originX?: number;
  originY?: number;
  seqlock?: number;
  payload?: number[];
  format?: string;
  headerBytes?: number;
}

function makeSharedMemory(name: string, frameSeq: number, options: PublishOptions = {}): {
  memory: ArrayBuffer;
  descriptor: NativeSharedMemoryDescriptor;
} {
  const payload = options.payload ?? DEFAULT_PAYLOAD;
  const width = options.width ?? 4;
  const height = options.height ?? 2;
  const originX = options.originX ?? 0;
  const originY = options.originY ?? 0;
  const headerBytes = options.headerBytes ?? 64;
  const memory = new ArrayBuffer(headerBytes + payload.length);
  const view = new DataView(memory);
  view.setUint32(0, SHARED_MEMORY_MAGIC, true);
  view.setUint32(4, SHARED_MEMORY_VERSION, true);
  view.setUint32(8, width, true);
  view.setUint32(12, height, true);
  view.setInt32(16, originX, true);
  view.setInt32(20, originY, true);
  view.setUint32(24, payload.length, true);
  view.setBigUint64(28, BigInt(frameSeq), true);
  view.setUint32(SHARED_MEMORY_SEQLOCK_OFFSET, options.seqlock ?? 2, true);
  new Uint8Array(memory, headerBytes).set(payload);
  return {
    memory,
    descriptor: {
      name,
      sizeBytes: memory.byteLength,
      headerBytes,
      width,
      height,
      originX,
      originY,
      format: options.format ?? 'mask8',
      frameSeq,
    },
  };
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

interface OpenRecord {
  access: number;
  name: string;
  handle: number;
}
interface MapRecord {
  access: number;
  name: string;
  handle: number;
  address: number;
  size: number;
}

function createFakeKernel32() {
  let nextHandle = 100;
  let nextAddress = 0x10000;
  const sections = new Map<string, ArrayBuffer>();
  const handles = new Map<number, { name: string }>();
  const addresses = new Map<number, { name: string; handle: number; buffer: ArrayBuffer }>();
  const openRecords: OpenRecord[] = [];
  const mapRecords: MapRecord[] = [];
  const unmapRecords: Array<{ address: number; name: string | undefined }> = [];
  const closeRecords: Array<{ handle: number; name: string | undefined }> = [];
  const stats = { viewCalls: 0, openCalls: 0, mapCalls: 0, unmapCalls: 0, closeCalls: 0 };

  const api: Kernel32MemoryApi = {
    view(address, size) {
      stats.viewCalls += 1;
      const mapped = addresses.get(address as number);
      if (!mapped) throw new Error('fake kernel32 view: unknown address');
      if (mapped.buffer.byteLength !== size) throw new Error('fake kernel32 view: size mismatch');
      return mapped.buffer;
    },
    OpenFileMappingW(access, _inherit, name) {
      stats.openCalls += 1;
      const buffer = sections.get(name);
      if (!buffer) return 0;
      const handle = nextHandle;
      nextHandle += 1;
      handles.set(handle, { name });
      openRecords.push({ access, name, handle });
      return handle;
    },
    MapViewOfFile(handle, access, _offsetHigh, _offsetLow, size) {
      stats.mapCalls += 1;
      const owned = handles.get(handle as number);
      const buffer = owned ? sections.get(owned.name) : undefined;
      if (!owned || !buffer || buffer.byteLength !== size) return 0;
      const address = nextAddress;
      nextAddress += 1;
      addresses.set(address, { name: owned.name, handle: handle as number, buffer });
      mapRecords.push({ access, name: owned.name, handle: handle as number, address, size });
      return address;
    },
    UnmapViewOfFile(address) {
      stats.unmapCalls += 1;
      const mapped = addresses.get(address as number);
      unmapRecords.push({ address: address as number, name: mapped?.name });
      addresses.delete(address as number);
      return 1;
    },
    CloseHandle(handle) {
      stats.closeCalls += 1;
      const owned = handles.get(handle as number);
      closeRecords.push({ handle: handle as number, name: owned?.name });
      handles.delete(handle as number);
      return 1;
    },
  };

  return {
    api,
    stats,
    openRecords,
    mapRecords,
    unmapRecords,
    closeRecords,
    setSection(name: string, memory: ArrayBuffer): void {
      sections.set(name, memory);
    },
    isHandleOpen(handle: number): boolean {
      return handles.has(handle);
    },
    isAddressMapped(address: number): boolean {
      return addresses.has(address);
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

test('validated reads reuse one cached mapping per descriptor name without reopening', async () => {
  const fake = createFakeKernel32();
  setSharedMemoryKernel32ApiForTests(fake.api);
  const { memory, descriptor } = makeSharedMemory('Local\\inframe-cache-hit', 41);
  fake.setSection(descriptor.name, memory);

  const first = await openValidatedWindowsSharedMemory(descriptor, 'mask8');
  const second = await openValidatedWindowsSharedMemory(descriptor, 'mask8');

  assert.equal(second.memory, first.memory);
  assert.equal(second.payload.buffer, first.payload.buffer);
  assert.equal(second.seqlock, 2);
  assert.equal(first.header.frameSeq, 41n);
  assert.equal(fake.stats.openCalls, 1);
  assert.equal(fake.stats.mapCalls, 1);
  assert.equal(fake.stats.viewCalls, 1);
  assert.equal(fake.openRecords[0]!.access, FILE_MAP_READ);
  assert.equal(fake.mapRecords[0]!.access, FILE_MAP_READ);
  assert.equal(mask8RleFromSharedPayload(second).foregroundPixels, 3);

  // close() is idempotent and does not evict the shared cache entry.
  first.close();
  first.close();
  second.close();
  assert.equal(fake.stats.unmapCalls, 0);
  assert.equal(fake.stats.closeCalls, 0);
  assert.equal(getSharedMemoryMappingCacheStats().size, 1);
});

test('repeated reads across all fourteen cache slots do not leak handles', async () => {
  const fake = createFakeKernel32();
  setSharedMemoryKernel32ApiForTests(fake.api);
  assert.equal(SHARED_MEMORY_MAPPING_CACHE_LIMIT, 14);
  const slots = Array.from({ length: SHARED_MEMORY_MAPPING_CACHE_LIMIT }, (_, i) => {
    const slot = makeSharedMemory(`Local\\inframe-slot-${i}`, 100 + i);
    fake.setSection(slot.descriptor.name, slot.memory);
    return slot;
  });
  for (const slot of slots) await openValidatedWindowsSharedMemory(slot.descriptor, 'mask8');
  const baseline = getSharedMemoryMappingCacheStats();

  for (let i = 0; i < 80; i += 1) {
    const slot = slots[i % slots.length]!;
    const view = await openValidatedWindowsSharedMemory(slot.descriptor, 'mask8');
    assert.equal(view.memory, slot.memory);
    view.close();
  }

  const after = getSharedMemoryMappingCacheStats();
  assert.equal(after.size, 14);
  assert.equal(after.hits - baseline.hits, 80);
  assert.equal(after.misses - baseline.misses, 0);
  assert.equal(fake.stats.openCalls, 14);
  assert.equal(fake.stats.mapCalls, 14);
  assert.equal(fake.stats.viewCalls, 14);
  assert.equal(fake.stats.unmapCalls, 0);
  assert.equal(fake.stats.closeCalls, 0);

  clearSharedMemoryMappingCache();
  assert.equal(fake.stats.unmapCalls, 14);
  assert.equal(fake.stats.closeCalls, 14);
  assert.equal(getSharedMemoryMappingCacheStats().size, 0);
  for (const record of fake.mapRecords) {
    assert.equal(fake.isAddressMapped(record.address), false);
    assert.equal(fake.isHandleOpen(record.handle), false);
  }
});

test('round38 ADR-7: 14 distinct mappings cache without eviction and the 15th LRU-evicts a paired UnmapViewOfFile + CloseHandle', async () => {
  const fake = createFakeKernel32();
  setSharedMemoryKernel32ApiForTests(fake.api);
  const slots = Array.from({ length: SHARED_MEMORY_MAPPING_CACHE_LIMIT }, (_, i) => {
    const slot = makeSharedMemory(`Local\\inframe-lru-${i}`, 200 + i);
    fake.setSection(slot.descriptor.name, slot.memory);
    return slot;
  });
  for (const slot of slots) await openValidatedWindowsSharedMemory(slot.descriptor, 'mask8');
  assert.equal(getSharedMemoryMappingCacheStats().size, SHARED_MEMORY_MAPPING_CACHE_LIMIT);
  assert.equal(getSharedMemoryMappingCacheStats().evictions, 0);

  // Touch slot 0 so slot 1 becomes the least-recently-used entry.
  await openValidatedWindowsSharedMemory(slots[0]!.descriptor, 'mask8');
  const evictedRecord = fake.mapRecords.find((record) => record.name === slots[1]!.descriptor.name);
  assert.ok(evictedRecord);
  // The 15th distinct mapping must LRU-evict exactly one entry (slot 1).
  const fifteenth = makeSharedMemory('Local\\inframe-lru-14', 214);
  fake.setSection(fifteenth.descriptor.name, fifteenth.memory);
  await openValidatedWindowsSharedMemory(fifteenth.descriptor, 'mask8');

  assert.equal(fake.stats.unmapCalls, 1);
  assert.equal(fake.stats.closeCalls, 1);
  assert.equal(fake.unmapRecords[0]!.address, evictedRecord.address);
  assert.equal(fake.closeRecords[0]!.handle, evictedRecord.handle);
  assert.equal(fake.isAddressMapped(evictedRecord.address), false);
  assert.equal(fake.isHandleOpen(evictedRecord.handle), false);
  assert.equal(getSharedMemoryMappingCacheStats().size, 14);
  assert.equal(getSharedMemoryMappingCacheStats().evictions, 1);

  // The recently used slot 0 is still cached: reopening it opens no new section.
  const opensBefore = fake.stats.openCalls;
  await openValidatedWindowsSharedMemory(slots[0]!.descriptor, 'mask8');
  assert.equal(fake.stats.openCalls, opensBefore);
  // The evicted slot 1 is a miss again and allocates a fresh handle pair.
  await openValidatedWindowsSharedMemory(slots[1]!.descriptor, 'mask8');
  assert.equal(fake.stats.openCalls, opensBefore + 1);
  assert.equal(fake.stats.unmapCalls, fake.stats.closeCalls);
});

test('clear releases every cached handle pair once and a reconnect opens a fresh mapping', async () => {
  const fake = createFakeKernel32();
  setSharedMemoryKernel32ApiForTests(fake.api);
  const names = ['Local\\inframe-reconnect-a', 'Local\\inframe-reconnect-b'];
  const initial = names.map((name, i) => {
    const slot = makeSharedMemory(name, 300 + i);
    fake.setSection(name, slot.memory);
    return slot;
  });
  const views: SharedMemoryView[] = [];
  for (const slot of initial) views.push(await openValidatedWindowsSharedMemory(slot.descriptor, 'mask8'));
  assert.equal(fake.stats.unmapCalls, 0);

  clearSharedMemoryMappingCache();
  assert.equal(fake.stats.unmapCalls, 2);
  assert.equal(fake.stats.closeCalls, 2);
  assert.equal(getSharedMemoryMappingCacheStats().size, 0);
  // Idempotent second clear and a late view.close() must not double-release.
  clearSharedMemoryMappingCache();
  for (const view of views) view.close();
  assert.equal(fake.stats.unmapCalls, 2);
  assert.equal(fake.stats.closeCalls, 2);
  for (const record of fake.mapRecords) {
    assert.equal(fake.isAddressMapped(record.address), false);
    assert.equal(fake.isHandleOpen(record.handle), false);
  }

  // After a daemon restart the same name backs a new section; the cleared cache must
  // map the new bytes, never the stale previous mapping.
  const restarted = makeSharedMemory(names[0]!, 999, { payload: [1, 1, 1, 1, 1, 1, 1, 1] });
  fake.setSection(names[0]!, restarted.memory);
  const reopened = await openValidatedWindowsSharedMemory(restarted.descriptor, 'mask8');
  assert.equal(reopened.memory, restarted.memory);
  assert.notEqual(reopened.memory, initial[0]!.memory);
  assert.equal(reopened.header.frameSeq, 999n);
  assert.equal(mask8RleFromSharedPayload(reopened).foregroundPixels, 8);
  assert.equal(fake.stats.openCalls, 3);
});

test('a stale cached descriptor raises STALE_FRAME while the healthy mapping stays cached', async () => {
  const fake = createFakeKernel32();
  setSharedMemoryKernel32ApiForTests(fake.api);
  const { memory, descriptor } = makeSharedMemory('Local\\inframe-revalidate', 500);
  fake.setSection(descriptor.name, memory);
  const initial = await openValidatedWindowsSharedMemory(descriptor, 'mask8');

  // Simulate the ring slot being republished with another frame.
  new DataView(memory).setBigUint64(28, 501n, true);
  await assert.rejects(
    () => openValidatedWindowsSharedMemory(descriptor, 'mask8'),
    (err: unknown) =>
      err instanceof SharedMemoryStaleFrameError &&
      err.code === 'STALE_FRAME' &&
      /does not match descriptor frameSeq 500/.test(err.message),
  );
  assert.equal(getSharedMemoryMappingCacheStats().size, 1);
  assert.equal(getSharedMemoryMappingCacheStats().releases, 0);
  assert.equal(fake.stats.unmapCalls, 0);
  assert.equal(fake.stats.closeCalls, 0);

  // The healthy mapping was preserved: the new descriptor reuses it without a remap.
  const fresher = { ...descriptor, frameSeq: 501 };
  const reopened = await openValidatedWindowsSharedMemory(fresher, 'mask8');
  assert.equal(reopened.memory, initial.memory);
  assert.equal(reopened.header.frameSeq, 501n);
  assert.equal(fake.stats.openCalls, 1);
});

test('assertSharedMemoryFrameStable retries a transient in-flight seqlock and succeeds', () => {
  const { memory, descriptor } = makeSharedMemory('Local\\inframe-retry', 7, { seqlock: 2 });
  const view = viewFor(memory, descriptor, 2);
  new DataView(memory).setUint32(SHARED_MEMORY_SEQLOCK_OFFSET, 3, true);
  let retries = 0;
  assert.doesNotThrow(() =>
    assertSharedMemoryFrameStable(view, {
      onRetry(attempt, error) {
        retries += 1;
        assert.equal(attempt, 1);
        assert.match(error.message, /publish in flight/);
        new DataView(memory).setUint32(SHARED_MEMORY_SEQLOCK_OFFSET, 2, true);
      },
    }),
  );
  assert.equal(retries, 1);
  assert.equal(view.seqlock, 2);
});

test('assertSharedMemoryFrameStable fails after three attempts when the seqlock never settles', () => {
  const { memory, descriptor } = makeSharedMemory('Local\\inframe-retry-fail', 7, { seqlock: 2 });
  const view = viewFor(memory, descriptor, 2);
  new DataView(memory).setUint32(SHARED_MEMORY_SEQLOCK_OFFSET, 3, true);
  const seen: number[] = [];
  assert.throws(
    () =>
      assertSharedMemoryFrameStable(view, {
        onRetry: (attempt) => {
          seen.push(attempt);
        },
      }),
    /publish in flight while reading/,
  );
  assert.deepEqual(seen, [1, 2]);
  // With no options the default attempt budget is still three.
  assert.throws(() => assertSharedMemoryFrameStable(view), /publish in flight/);
});

test('a republished even generation is rejected after retries instead of accepted as stable', () => {
  const { memory, descriptor } = makeSharedMemory('Local\\inframe-retry-republished', 7, { seqlock: 2 });
  const view = viewFor(memory, descriptor, 2);
  new DataView(memory).setUint32(SHARED_MEMORY_SEQLOCK_OFFSET, 3, true);
  let retries = 0;
  assert.throws(
    () =>
      assertSharedMemoryFrameStable(view, {
        onRetry: () => {
          retries += 1;
          new DataView(memory).setUint32(SHARED_MEMORY_SEQLOCK_OFFSET, 4, true);
        },
      }),
    /overwritten while reading/,
  );
  assert.equal(retries, 2);
});

test('ring slot reuse with a smaller payload reuses the cached view while growth remaps', async () => {
  const fake = createFakeKernel32();
  setSharedMemoryKernel32ApiForTests(fake.api);
  const name = 'Local\\inframe-slot-reuse';
  const initialPayload = new Array<number>(32).fill(0);
  initialPayload[0] = 1;
  const initial = makeSharedMemory(name, 700, { width: 16, height: 2, payload: initialPayload });
  fake.setSection(name, initial.memory);
  const first = await openValidatedWindowsSharedMemory(initial.descriptor, 'mask8');
  assert.equal(first.memory.byteLength, 96);

  // Reuse the same ring-slot mapping for a smaller frame: payload 8, seqlock 2 -> 4,
  // frameSeq 700 -> 701, and a descriptor.sizeBytes smaller than the cached view.
  const dv = new DataView(initial.memory);
  dv.setUint32(8, 4, true);
  dv.setUint32(12, 2, true);
  dv.setUint32(24, 8, true);
  dv.setBigUint64(28, 701n, true);
  dv.setUint32(SHARED_MEMORY_SEQLOCK_OFFSET, 4, true);
  new Uint8Array(initial.memory, 64).set([0, 0, 1, 1, 0, 0, 0, 1]);
  const smallDescriptor = { ...initial.descriptor, width: 4, height: 2, frameSeq: 701, sizeBytes: 72 };
  const opensBefore = fake.stats.openCalls;
  const smaller = await openValidatedWindowsSharedMemory(smallDescriptor, 'mask8');
  assert.equal(fake.stats.openCalls, opensBefore);
  assert.equal(smaller.memory, first.memory);
  assert.equal(smaller.payload.length, 8);
  assert.equal(smaller.header.frameSeq, 701n);
  assert.equal(mask8RleFromSharedPayload(smaller).foregroundPixels, 3);

  // A larger request cannot reuse the 96-byte view: release it and map the new section.
  const bigger = makeSharedMemory(name, 702, { width: 8, height: 8, payload: new Array<number>(64).fill(1) });
  assert.equal(bigger.memory.byteLength, 128);
  fake.setSection(name, bigger.memory);
  const grown = await openValidatedWindowsSharedMemory(bigger.descriptor, 'mask8');
  assert.equal(grown.memory, bigger.memory);
  assert.equal(fake.stats.openCalls, opensBefore + 1);
  assert.equal(fake.stats.unmapCalls, 1);
  assert.equal(fake.stats.closeCalls, 1);
  assert.equal(mask8RleFromSharedPayload(grown).foregroundPixels, 64);
});
