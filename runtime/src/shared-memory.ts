import type { NativeSharedMemoryDescriptor } from './native-layer1.js';

export const SHARED_MEMORY_MAGIC = 0x494e_4652; // "INFR"
export const SHARED_MEMORY_VERSION = 1;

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
  kernel32Promise ??= import('koffi').then(({ default: koffi }) => {
    const kernel32 = koffi.load('kernel32.dll');
    return {
      view: (address: unknown, size: number) => koffi.view(address, size),
      OpenFileMappingW: kernel32.func('__stdcall', 'OpenFileMappingW', 'void *', ['uint32', 'int', 'str16']),
      MapViewOfFile: kernel32.func('__stdcall', 'MapViewOfFile', 'void *', ['void *', 'uint32', 'uint32', 'uint32', 'size_t']),
      UnmapViewOfFile: kernel32.func('__stdcall', 'UnmapViewOfFile', 'int', ['void *']),
      CloseHandle: kernel32.func('__stdcall', 'CloseHandle', 'int', ['void *']),
    } as Kernel32MemoryApi;
  });
  return kernel32Promise;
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
  const view = await openWindowsSharedMemory(descriptor);
  if (expectedFormat && descriptor.format !== expectedFormat) {
    view.close();
    throw new Error(`unexpected shared memory format "${descriptor.format}", expected "${expectedFormat}"`);
  }
  if (
    view.header.width !== descriptor.width ||
    view.header.height !== descriptor.height ||
    view.header.originX !== descriptor.originX ||
    view.header.originY !== descriptor.originY
  ) {
    view.close();
    throw new Error('shared memory header does not match its control-plane descriptor');
  }
  return view;
}

/** Compute foreground bounds by scanning the mapped mask view in place; no payload copy is made. */
export function mask8BoundsFromSharedPayload(view: SharedMemoryView): {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
} | undefined {
  const { width, height, originX, originY } = view.header;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let index = 0; index < view.payload.length; index += 1) {
    if (view.payload[index] === 0) continue;
    const x = index % width;
    const y = Math.floor(index / width);
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return undefined;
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
  for (const value of view.payload) {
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
  return {
    width: view.header.width,
    height: view.header.height,
    originX: view.header.originX,
    originY: view.header.originY,
    counts,
    foregroundPixels,
  };
}

