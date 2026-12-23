import type { NativeSharedMemoryDescriptor } from './native-layer1.js';

export const SHARED_MEMORY_MAGIC = 0x494e_4652; // "INFR"
export const SHARED_MEMORY_VERSION = 1;
/** Byte offset of the native publish seqlock counter (issue #103, shared_memory.rs). */
export const SHARED_MEMORY_SEQLOCK_OFFSET = 36;

export interface SharedMemoryHeader {
  readonly width: number;
  readonly height: number;
  readonly originX: number;
  readonly originY: number;
  readonly payloadBytes: number;
  readonly frameSeq: bigint;
}

export interface SharedMemoryView {
  readonly descriptor: NativeSharedMemoryDescriptor;
  readonly header: SharedMemoryHeader;
  /** Zero-copy view over the full mapped memory, including the 64-byte header. */
  readonly memory: ArrayBuffer;
  /** Zero-copy payload view after the fixed header. */
  readonly payload: Uint8Array;
  /** Seqlock generation sampled when this view was validated (issue #103). */
  readonly seqlock?: number;
  close(): void;
}

interface Kernel32MemoryApi {
  view(address: unknown, size: number): ArrayBuffer;
  OpenFileMappingW(access: number, inherit: number, name: string): unknown;
  MapViewOfFile(handle: unknown, access: number, offsetHigh: number, offsetLow: number, size: number): unknown;
  UnmapViewOfFile(address: unknown): number;
  CloseHandle(handle: unknown): number;
}

// Consumers map read-only (issue #65 P1): FILE_MAP_ALL_ACCESS would let any runtime-side
// memory bug scribble over the daemon's published frames, and write access is never needed
// on the consumer side.
const FILE_MAP_READ = 0x0004;
let kernel32Promise: Promise<Kernel32MemoryApi> | null = null;

async function loadKernel32MemoryApi(): Promise<Kernel32MemoryApi> {
  if (process.platform !== 'win32') {
    throw new Error('Windows CreateFileMapping shared memory can only be opened on win32');
  }
  if (!kernel32Promise) {
    kernel32Promise = import('koffi').then(({ default: koffi }) => {
      const kernel32 = koffi.load('kernel32.dll');
      return {
        view: (address: unknown, size: number) => koffi.view(address, size),
        OpenFileMappingW: kernel32.func('__stdcall', 'OpenFileMappingW', 'void *', ['uint32', 'int', 'str16']),
        MapViewOfFile: kernel32.func('__stdcall', 'MapViewOfFile', 'void *', ['void *', 'uint32', 'uint32', 'uint32', 'size_t']),
        UnmapViewOfFile: kernel32.func('__stdcall', 'UnmapViewOfFile', 'int', ['void *']),
        CloseHandle: kernel32.func('__stdcall', 'CloseHandle', 'int', ['void *']),
      } as Kernel32MemoryApi;
    });
  }
  const pending = kernel32Promise;
  try {
    return await pending;
  } catch (err) {
    // Issue #103: a transient koffi load failure must not poison the cache forever.
    if (kernel32Promise === pending) kernel32Promise = null;
    throw err;
  }
}

/** Reads the native seqlock counter from the reserved header bytes (32-bit LE). */
export function readSharedMemorySeqlock(memory: ArrayBuffer): number {
  if (memory.byteLength < SHARED_MEMORY_SEQLOCK_OFFSET + 4) return 0;
  return new DataView(memory).getUint32(SHARED_MEMORY_SEQLOCK_OFFSET, true);
}

function descriptorFrameSeq(descriptor: NativeSharedMemoryDescriptor): bigint {
  const value = descriptor.frameSeq;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new Error(`invalid shared memory descriptor frameSeq: ${String(value)}`);
  }
  return BigInt(value);
}

/**
 * Re-verifies the header after a payload scan (issue #103/#116 torn-read guard): the
 * native publisher may overwrite the ring slot while Node is reading it. A stable read
 * requires an even seqlock before and after, plus frameSeq/geometry matching the
 * control-plane descriptor.
 */
export function assertSharedMemoryFrameStable(view: SharedMemoryView): void {
  const current = parseSharedMemoryHeader(view.memory);
  const expectedSeq = descriptorFrameSeq(view.descriptor);
  if (current.frameSeq !== view.header.frameSeq || current.frameSeq !== expectedSeq) {
    throw new Error(
      `shared memory frame changed while reading (descriptor=${expectedSeq}, header=${current.frameSeq})`,
    );
  }
  if (
    current.width !== view.header.width ||
    current.height !== view.header.height ||
    current.originX !== view.header.originX ||
    current.originY !== view.header.originY ||
    current.payloadBytes !== view.header.payloadBytes
  ) {
    throw new Error('shared memory header changed while reading (torn read)');
  }
  const seqlock = readSharedMemorySeqlock(view.memory);
  if ((seqlock & 1) !== 0) {
    throw new Error('shared memory publish in flight while reading (torn read)');
  }
  if (view.seqlock !== undefined && seqlock !== view.seqlock) {
    throw new Error('shared memory frame overwritten while reading (torn read)');
  }
}

export function parseSharedMemoryHeader(memory: ArrayBuffer): SharedMemoryHeader {
  if (memory.byteLength < 64) throw new Error(`shared memory view is too small: ${memory.byteLength}`);
  const view = new DataView(memory);
  const magic = view.getUint32(0, true);
  const version = view.getUint32(4, true);
  if (magic !== SHARED_MEMORY_MAGIC) throw new Error(`invalid shared memory magic 0x${magic.toString(16)}`);
  if (version !== SHARED_MEMORY_VERSION) throw new Error(`unsupported shared memory version ${version}`);
  return {
    width: view.getUint32(8, true),
    height: view.getUint32(12, true),
    originX: view.getInt32(16, true),
    originY: view.getInt32(20, true),
    payloadBytes: view.getUint32(24, true),
    frameSeq: view.getBigUint64(28, true),
  };
}

/**
 * Opens a daemon-published Windows named file mapping without copying payload bytes.
 * The returned ArrayBuffer is a direct view onto the mapped pages; close it before
 * process exit and do not retain it after `close()`.
 */
export async function openWindowsSharedMemory(
  descriptor: NativeSharedMemoryDescriptor,
): Promise<SharedMemoryView> {
  const kernel32 = await loadKernel32MemoryApi();
  const handle = kernel32.OpenFileMappingW(FILE_MAP_READ, 0, descriptor.name);
  if (!handle) throw new Error(`OpenFileMappingW failed for ${descriptor.name}`);
  const address = kernel32.MapViewOfFile(handle, FILE_MAP_READ, 0, 0, descriptor.sizeBytes);
  if (!address) {
    kernel32.CloseHandle(handle);
    throw new Error(`MapViewOfFile failed for ${descriptor.name}`);
  }
  const memory = kernel32.view(address, descriptor.sizeBytes);
  // Handle-leak fix (issue #89 P0): a corrupt/foreign mapping throws out of the
  // header parse — without the try/catch both the OS handle and the mapping
  // leaked per failure. Everything after MapViewOfFile is guarded.
  let header: SharedMemoryHeader;
  try {
    header = parseSharedMemoryHeader(memory);
  } catch (err) {
    kernel32.UnmapViewOfFile(address);
    kernel32.CloseHandle(handle);
    throw err;
  }
  if (header.payloadBytes + descriptor.headerBytes > memory.byteLength) {
    kernel32.UnmapViewOfFile(address);
    kernel32.CloseHandle(handle);
    throw new Error(`shared memory payload length ${header.payloadBytes} exceeds mapping ${memory.byteLength}`);
  }
  let closed = false;
  return {
    descriptor,
    header,
    memory,
    payload: new Uint8Array(memory, descriptor.headerBytes, header.payloadBytes),
    close: () => {
      if (closed) return;
      closed = true;
      kernel32.UnmapViewOfFile(address);
      kernel32.CloseHandle(handle);
    },
  };
}


/** Validate and open a shared mask/image descriptor, returning direct mapped bytes. */
export async function openValidatedWindowsSharedMemory(
  descriptor: NativeSharedMemoryDescriptor,
  expectedFormat?: string,
): Promise<SharedMemoryView> {
  if (expectedFormat && descriptor.format !== expectedFormat) {
    throw new Error(`unexpected shared memory format "${descriptor.format}", expected "${expectedFormat}"`);
  }
  const expectedSeq = descriptorFrameSeq(descriptor);
  const view = await openWindowsSharedMemory(descriptor);
  try {
    const seqlock = readSharedMemorySeqlock(view.memory);
    // header.frameSeq must equal the descriptor's frameSeq: a reused ring slot can hold
    // a newer (or older) frame with different geometry, which must be rejected, not read.
    if ((seqlock & 1) !== 0 || view.header.frameSeq !== expectedSeq) {
      throw new Error(
        `shared memory header frameSeq ${view.header.frameSeq} does not match descriptor frameSeq ${expectedSeq}`,
      );
    }
    if (
      view.header.width !== descriptor.width ||
      view.header.height !== descriptor.height ||
      view.header.originX !== descriptor.originX ||
      view.header.originY !== descriptor.originY
    ) {
      throw new Error('shared memory header does not match its control-plane descriptor');
    }
    if (readSharedMemorySeqlock(view.memory) !== seqlock) {
      throw new Error('shared memory frame was republished while opening (torn read)');
    }
    return {
      descriptor,
      header: view.header,
      memory: view.memory,
      payload: view.payload,
      seqlock,
      close: view.close,
    };
  } catch (err) {
    view.close();
    throw err;
  }
}

/** Compute foreground bounds by scanning the mapped mask view in place; no payload copy is made. */
export function mask8BoundsFromSharedPayload(view: SharedMemoryView): {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
} | undefined {
  const { width, height, originX, originY } = view.header;
  // width === 0 would make index % width / index / width produce NaN forever.
  if (width <= 0 || height <= 0) return undefined;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const payload = view.payload;
  const length = payload.length;
  const consider = (index: number): void => {
    const x = index % width;
    const y = Math.floor(index / width);
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };
  let index = 0;
  // BigUint64Array scan (issue #103/#116): all-zero 8-byte words are skipped in one
  // comparison instead of eight byte loads, which matters for full-screen masks.
  if (payload.byteOffset % 8 === 0 && length >= 8) {
    const words = new BigUint64Array(payload.buffer, payload.byteOffset, Math.floor(length / 8));
    for (let wordIndex = 0; wordIndex < words.length; wordIndex += 1) {
      if (words[wordIndex] === 0n) continue;
      const base = wordIndex * 8;
      for (let byte = 0; byte < 8; byte += 1) {
        if (payload[base + byte] !== 0) consider(base + byte);
      }
    }
    index = words.length * 8;
  }
  for (; index < length; index += 1) {
    if (payload[index] !== 0) consider(index);
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return undefined;
  assertSharedMemoryFrameStable(view);
  return {
    x: minX + originX,
    y: minY + originY,
    width: maxX - minX + 1,
    height: maxY - minY + 1,
  };
}
/** Compress a mapped binary mask into the same alternating background/foreground RLE
 * shape used by the native control-plane fallback. Only the compact counts are copied;
 * the source payload scan reads the shared mapping in place.
 */
export function mask8RleFromSharedPayload(view: SharedMemoryView): {
  readonly width: number;
  readonly height: number;
  readonly originX: number;
  readonly originY: number;
  readonly counts: readonly number[];
  readonly foregroundPixels: number;
} {
  const counts: number[] = [];
  let current = false;
  let run = 0;
  let foregroundPixels = 0;
  const payload = view.payload;
  const length = payload.length;
  const ALL_ONES_8 = 0x0101_0101_0101_0101n;
  let words: BigUint64Array | null = null;
  if (payload.byteOffset % 8 === 0 && length >= 8) {
    words = new BigUint64Array(payload.buffer, payload.byteOffset, Math.floor(length / 8));
  }
  for (let index = 0; index < length; index += 1) {
    if (words && index % 8 === 0 && index + 8 <= length) {
      const word = words[index / 8]!;
      if (word === 0n || word === ALL_ONES_8) {
        const bit = word === ALL_ONES_8;
        if (bit !== current) {
          counts.push(run);
          run = 0;
          current = bit;
        }
        run += 8;
        if (bit) foregroundPixels += 8;
        index += 7;
        continue;
      }
    }
    const value = payload[index]!;
    const bit = value !== 0;
    if (bit) foregroundPixels += 1;
    if (bit === current) {
      run += 1;
    } else {
      counts.push(run);
      run = 1;
      current = bit;
    }
  }
  counts.push(run);
  assertSharedMemoryFrameStable(view);
  return {
    width: view.header.width,
    height: view.header.height,
    originX: view.header.originX,
    originY: view.header.originY,
    counts,
    foregroundPixels,
  };
}
