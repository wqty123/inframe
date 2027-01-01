import type { NativeSharedMemoryDescriptor } from './native-layer1.js';

export const SHARED_MEMORY_MAGIC = 0x494e_4652; // "INFR"
export const SHARED_MEMORY_VERSION = 1;
/** Byte offset of the native publish seqlock counter (issue #103, shared_memory.rs). */
export const SHARED_MEMORY_SEQLOCK_OFFSET = 36;
/** Fixed native header size. `[0..40)` is the legacy header, `[40..64)` the metadata tail. */
export const SHARED_MEMORY_HEADER_BYTES = 64;
/** Byte offset of the optional generic frame metadata tail (round 30 / round 33). */
export const SHARED_MEMORY_METADATA_OFFSET = 40;
/** `qpc_tick: u64` at `[40..48)` — producer QPC sample, 0 = unknown. */
export const SHARED_MEMORY_QPC_TICK_OFFSET = 40;
/** `source_hwnd: u64` at `[48..56)` — source window handle bit pattern, 0 = none. */
export const SHARED_MEMORY_SOURCE_HWND_OFFSET = 48;
/** `kind_and_flags: u32` at `[56..60)` — producer capture kind/flags bitfield. */
export const SHARED_MEMORY_KIND_AND_FLAGS_OFFSET = 56;
/** Reserved tail word at `[60..64)` — always published as zero; ignored by the parser. */
export const SHARED_MEMORY_METADATA_RESERVED_OFFSET = 60;

/** Machine-readable code carried by a stale shared-memory frame error. */
export const SHARED_MEMORY_STALE_FRAME_CODE = 'STALE_FRAME' as const;

/// Production producer kinds encoded in the low bits of `kindAndFlags` (native
/// `ipc.rs` SHM_KIND_* constants). Higher bits remain available for flags.
export type SharedMemoryKind = 'mask8' | 'capture-roi' | 'window-capture' | 'backdrop-patch';
export const SHARED_MEMORY_KIND_BITS: Readonly<Record<SharedMemoryKind, number>> = {
  'window-capture': 1 << 0,
  mask8: 1 << 1,
  'capture-roi': 1 << 2,
  'backdrop-patch': 1 << 3,
};

/**
 * The control-plane descriptor no longer matches the mapped frame (its frameSeq moved on).
 * The mapping itself is healthy and stays cached; the caller should refresh its descriptor.
 */
export class SharedMemoryStaleFrameError extends Error {
  readonly code = SHARED_MEMORY_STALE_FRAME_CODE;
  constructor(message: string) {
    super(message);
    this.name = 'SharedMemoryStaleFrameError';
  }
}

/** A publish was in flight or raced validation: healthy mapping, simply not stable yet. */
class SharedMemoryInFlightError extends Error {}

export interface SharedMemoryHeader {
  readonly width: number;
  readonly height: number;
  readonly originX: number;
  readonly originY: number;
  readonly payloadBytes: number;
  readonly frameSeq: bigint;
  /**
   * Optional `[40..64)` metadata tail fields, present only when at least one
   * tail field is non-zero (legacy zero-tail headers omit them, so their
   * previous header shape is byte-for-byte compatible).
   */
  readonly qpcTick?: bigint;
  readonly sourceHwnd?: bigint;
  readonly kindAndFlags?: number;
}

/** Optional generic frame metadata mirrored from the native `[40..64)` tail. */
export interface SharedMemoryFrameMetadata {
  /** Producer performance-counter tick at publication (0n = unknown). */
  readonly qpcTick: bigint;
  /** Originating top-level window handle bit pattern (0n = none). */
  readonly sourceHwnd: bigint;
  /** Producer-defined capture kind/flags bitfield (0 = unspecified). */
  readonly kindAndFlags: number;
}

export interface SharedMemoryView {
  readonly descriptor: NativeSharedMemoryDescriptor;
  readonly header: SharedMemoryHeader;
  /** Metadata tail sampled together with the header inside its seqlock-stable window. */
  readonly metadata?: SharedMemoryFrameMetadata;
  /** Zero-copy view over the full mapped memory, including the 64-byte header. */
  readonly memory: ArrayBuffer;
  /** Zero-copy payload view after the fixed header. */
  readonly payload: Uint8Array;
  /** Seqlock generation sampled when this view was validated (issue #103). */
  readonly seqlock?: number;
  close(): void;
}

export interface Kernel32MemoryApi {
  view(address: unknown, size: number): ArrayBuffer;
  OpenFileMappingW(access: number, inherit: number, name: string): unknown;
  MapViewOfFile(handle: unknown, access: number, offsetHigh: number, offsetLow: number, size: number): unknown;
  UnmapViewOfFile(address: unknown): number;
  CloseHandle(handle: unknown): number;
}

/**
 * Issue #129: read-only views are reused across reads. The capacity matches the native
 * shared-memory lane slot limits (Frame 2 + Roi 2 + Mask8 2 + Default 8 = 14): one cached
 * mapping per distinct descriptor name, LRU-evicted beyond fourteen live names. Matching
 * the summed lane slots avoids needless eviction/re-map churn when all lanes are live.
 */
export const SHARED_MEMORY_MAPPING_CACHE_LIMIT = 14;

interface CachedSharedMemoryMapping {
  readonly name: string;
  readonly api: Kernel32MemoryApi;
  readonly handle: unknown;
  readonly address: unknown;
  readonly memory: ArrayBuffer;
  released: boolean;
}

const sharedMemoryMappingCache = new Map<string, CachedSharedMemoryMapping>();
let sharedMemoryCacheHits = 0;
let sharedMemoryCacheMisses = 0;
let sharedMemoryCacheEvictions = 0;
let sharedMemoryCacheReleases = 0;
let sharedMemoryKernel32ForTests: Kernel32MemoryApi | null = null;
let sharedMemoryExitHookRegistered = false;

export interface SharedMemoryMappingCacheStats {
  readonly size: number;
  readonly limit: number;
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
  readonly releases: number;
}

export function getSharedMemoryMappingCacheStats(): SharedMemoryMappingCacheStats {
  return {
    size: sharedMemoryMappingCache.size,
    limit: SHARED_MEMORY_MAPPING_CACHE_LIMIT,
    hits: sharedMemoryCacheHits,
    misses: sharedMemoryCacheMisses,
    evictions: sharedMemoryCacheEvictions,
    releases: sharedMemoryCacheReleases,
  };
}

/**
 * Test-only seam: substitutes the kernel32 binding so cache/LRU/handle-release behavior
 * can be exercised without opening real Windows sections. Pass null to restore the loader.
 */
export function setSharedMemoryKernel32ApiForTests(api: Kernel32MemoryApi | null): void {
  sharedMemoryKernel32ForTests = api;
}

// Consumers map read-only (issue #65 P1): FILE_MAP_ALL_ACCESS would let any runtime-side
// memory bug scribble over the daemon's published frames, and write access is never needed
// on the consumer side.
const FILE_MAP_READ = 0x0004;
let kernel32Promise: Promise<Kernel32MemoryApi> | null = null;

async function loadKernel32MemoryApi(): Promise<Kernel32MemoryApi> {
  if (sharedMemoryKernel32ForTests) return sharedMemoryKernel32ForTests;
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

/**
 * Releases one cached mapping. UnmapViewOfFile and CloseHandle are attempted exactly once
 * each, in a pair, even if the first call throws (a failed unmap must not leak the handle).
 */
function releaseCachedSharedMemoryMapping(entry: CachedSharedMemoryMapping): void {
  if (entry.released) return;
  entry.released = true;
  sharedMemoryCacheReleases += 1;
  let firstError: unknown;
  try {
    entry.api.UnmapViewOfFile(entry.address);
  } catch (err) {
    firstError = err;
  }
  try {
    entry.api.CloseHandle(entry.handle);
  } catch (err) {
    if (firstError === undefined) firstError = err;
  }
  if (firstError !== undefined) throw firstError;
}

function evictOldestSharedMemoryMapping(): void {
  const oldest = sharedMemoryMappingCache.keys().next();
  if (oldest.done) return;
  const entry = sharedMemoryMappingCache.get(oldest.value);
  sharedMemoryMappingCache.delete(oldest.value);
  sharedMemoryCacheEvictions += 1;
  if (!entry) return;
  try {
    releaseCachedSharedMemoryMapping(entry);
  } catch {
    // Both the unmap and the close were still attempted by the helper.
  }
}

/**
 * Issue #129: drop every cached read-only mapping, releasing each address/handle pair.
 * Call this on daemon close/reconnect (a restarted daemon publishes new section names)
 * and on process teardown. Idempotent: repeated calls release nothing further.
 */
export function clearSharedMemoryMappingCache(): void {
  const entries = [...sharedMemoryMappingCache.values()];
  sharedMemoryMappingCache.clear();
  for (const entry of entries) {
    try {
      releaseCachedSharedMemoryMapping(entry);
    } catch {
      // Keep releasing the remaining entries; every pair was already attempted.
    }
  }
  sharedMemoryCacheHits = 0;
  sharedMemoryCacheMisses = 0;
  sharedMemoryCacheEvictions = 0;
  sharedMemoryCacheReleases = 0;
}

function registerSharedMemoryExitHook(): void {
  if (sharedMemoryExitHookRegistered) return;
  sharedMemoryExitHookRegistered = true;
  process.once('exit', () => clearSharedMemoryMappingCache());
}

/**
 * Reads the native seqlock counter from the reserved header bytes (32-bit LE).
 * Uses `Atomics.load` over the 4-byte-aligned header word for acquire ordering
 * parity across x86_64 and ARM64 Windows (Refs #373).
 */
export function readSharedMemorySeqlock(memory: ArrayBuffer): number {
  if (memory.byteLength < SHARED_MEMORY_SEQLOCK_OFFSET + 4) return 0;
  // Note: ECMAScript Atomics.load only guarantees cross-thread hardware acquire ordering on
  // SharedArrayBuffer; on a non-shared ArrayBuffer it is not guaranteed to emit an acquire
  // instruction on ARM64.
  return Atomics.load(new Uint32Array(memory, SHARED_MEMORY_SEQLOCK_OFFSET, 1), 0);
}

/**
 * Parses the optional frame metadata tail from a 64-byte header snapshot:
 * qpcTick `[40..48)` and sourceHwnd `[48..56)` are little-endian u64, and
 * kindAndFlags `[56..60)` is a little-endian u32. The reserved word at
 * `[60..64)` is ignored. Legacy zero-tail headers yield 0n / 0n / 0.
 *
 * This is a pure snapshot parser: callers that read memory shared with a live
 * publisher should use `readSharedMemoryFrameMetadata(view)` so the tail is
 * sampled inside the seqlock-stable window.
 */
function parseSharedMemoryFrameMetadataFromView(view: DataView): SharedMemoryFrameMetadata {
  if (view.byteLength < SHARED_MEMORY_HEADER_BYTES) {
    throw new Error(`shared memory view is too small: ${view.byteLength}`);
  }
  return {
    qpcTick: view.getBigUint64(SHARED_MEMORY_QPC_TICK_OFFSET, true),
    sourceHwnd: view.getBigUint64(SHARED_MEMORY_SOURCE_HWND_OFFSET, true),
    kindAndFlags: view.getUint32(SHARED_MEMORY_KIND_AND_FLAGS_OFFSET, true),
  };
}

export function parseSharedMemoryFrameMetadata(memory: ArrayBuffer): SharedMemoryFrameMetadata {
  return parseSharedMemoryFrameMetadataFromView(new DataView(memory));
}

function descriptorFrameSeq(descriptor: NativeSharedMemoryDescriptor): bigint {
  const value = descriptor.frameSeq;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new Error(`invalid shared memory descriptor frameSeq: ${String(value)}`);
  }
  return BigInt(value);
}

/**
 * Runs a payload scan against a validated mapping with the issue #103/#116 torn-read
 * guard, RE-RUNNING the scan when the publisher's seqlock changes underneath it. The
 * previous draft retried only the stability check after a single scan, which could still
 * return bytes from a torn read. `attempts` bounds the retries so a busy publisher never
 * spins the reader forever.
 *
 * A view whose generation was already superseded before the scan is rejected; only a
 * change actually observed mid-scan lets the next attempt anchor on the new even
 * generation (the header must still match this view and its descriptor).
 */
export function scanSharedMemoryWithRetry<T>(
  view: SharedMemoryView,
  scanFn: () => T,
  attemptsOrOptions?: number | SharedMemoryStabilityOptions,
  onRetry?: (failedAttempt: number, error: Error) => void,
): T {
  const options: SharedMemoryStabilityOptions | undefined =
    typeof attemptsOrOptions === 'number'
      ? { attempts: attemptsOrOptions, onRetry }
      : attemptsOrOptions ?? (onRetry ? { onRetry } : undefined);
  const attempts = Math.max(1, Math.floor(options?.attempts ?? SHARED_MEMORY_STABILITY_ATTEMPTS));
  const expectedSeq = descriptorFrameSeq(view.descriptor);
  let anchor = view.seqlock;
  let mayReanchor = false;
  let lastError: Error | undefined;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const before = readSharedMemorySeqlock(view.memory);
      const current = parseSharedMemoryHeader(view.memory);
      assertSharedMemoryHeaderMatches(view, expectedSeq, current);
      if ((before & 1) !== 0) {
        throw new Error('shared memory publish in flight while reading (torn read)');
      }
      if (anchor !== undefined && before !== anchor) {
        if (!mayReanchor) {
          throw new Error('shared memory frame overwritten while reading (torn read)');
        }
        anchor = before;
      }
      const result = scanFn();
      const after = readSharedMemorySeqlock(view.memory);
      const settled = parseSharedMemoryHeader(view.memory);
      assertSharedMemoryHeaderMatches(view, expectedSeq, settled);
      if (after !== before) mayReanchor = true;
      if ((after & 1) !== 0) {
        throw new Error('shared memory publish in flight while reading (torn read)');
      }
      if (after !== before) {
        throw new Error('shared memory frame overwritten while reading (torn read)');
      }
      return result;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt < attempts) options?.onRetry?.(attempt, lastError);
    }
  }
  throw lastError ?? new Error('shared memory frame stability check failed');
}

/** Backward-compatible stability check: runs the guarded retry loop with a no-op scan. */
export function assertSharedMemoryFrameStable(
  view: SharedMemoryView,
  options?: SharedMemoryStabilityOptions,
): void {
  scanSharedMemoryWithRetry(view, () => undefined, options);
}

/**
 * Reads the `[40..64)` frame metadata tail inside the issue #103 seqlock retry
 * loop: the parse is re-run when a publish changes the sequence underneath it,
 * so a torn tail is never returned. Works for legacy zero-tail mappings.
 */
export function readSharedMemoryFrameMetadata(
  view: SharedMemoryView,
  options?: SharedMemoryStabilityOptions,
): SharedMemoryFrameMetadata {
  return scanSharedMemoryWithRetry(view, () => parseSharedMemoryFrameMetadata(view.memory), options);
}

/** Number of seqlock validation attempts (issue #129) before a torn read is reported. */
export const SHARED_MEMORY_STABILITY_ATTEMPTS = 3;

export interface SharedMemoryStabilityOptions {
  /** Validation attempts to make (default SHARED_MEMORY_STABILITY_ATTEMPTS). */
  readonly attempts?: number;
  /** Invoked between attempts; lets tests simulate a publish settling mid-check. */
  readonly onRetry?: (failedAttempt: number, error: Error) => void;
}

function assertSharedMemoryHeaderMatches(
  view: SharedMemoryView,
  expectedSeq: bigint,
  current: SharedMemoryHeader,
): void {
  // Seqlock read: the sequence sampled before/after the header read must be even and
  // unchanged. `view.seqlock` is the generation sampled before the payload scan; a
  // changed even value means the frame was republished underneath us.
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
}

interface SharedMemoryHeaderSnapshot {
  readonly header: SharedMemoryHeader;
  readonly metadata: SharedMemoryFrameMetadata;
}

function parseSharedMemoryHeaderSnapshot(memory: ArrayBuffer): SharedMemoryHeaderSnapshot {
  if (memory.byteLength < SHARED_MEMORY_HEADER_BYTES) {
    throw new Error(`shared memory view is too small: ${memory.byteLength}`);
  }
  const view = new DataView(memory);
  const magic = view.getUint32(0, true);
  const version = view.getUint32(4, true);
  if (magic !== SHARED_MEMORY_MAGIC) throw new Error(`invalid shared memory magic 0x${magic.toString(16)}`);
  if (version !== SHARED_MEMORY_VERSION) throw new Error(`unsupported shared memory version ${version}`);
  // Parse geometry and the metadata tail from this one DataView exactly once.
  const metadata = parseSharedMemoryFrameMetadataFromView(view);
  const hasMetadata =
    metadata.qpcTick !== 0n || metadata.sourceHwnd !== 0n || metadata.kindAndFlags !== 0;
  const header: SharedMemoryHeader = {
    width: view.getUint32(8, true),
    height: view.getUint32(12, true),
    originX: view.getInt32(16, true),
    originY: view.getInt32(20, true),
    payloadBytes: view.getUint32(24, true),
    frameSeq: view.getBigUint64(28, true),
    ...(hasMetadata ? metadata : {}),
  };
  return { header, metadata };
}

export function parseSharedMemoryHeader(memory: ArrayBuffer): SharedMemoryHeader {
  return parseSharedMemoryHeaderSnapshot(memory).header;
}

/**
 * Opens a daemon-published Windows named file mapping without copying payload bytes.
 * The returned ArrayBuffer is a direct view onto the mapped pages; close it before
 * process exit and do not retain it after `close()`.
 *
 * This low-level opener is deliberately uncached: its views own the handle pair and
 * `close()` unmaps them. The repeated mask-read path goes through
 * openValidatedWindowsSharedMemory, which reuses an LRU cache of read-only mappings.
 */
export async function openWindowsSharedMemory(
  descriptor: NativeSharedMemoryDescriptor,
): Promise<SharedMemoryView> {
  const kernel32 = await loadKernel32MemoryApi();
  const section = mapSharedMemorySection(kernel32, descriptor);
  let header: SharedMemoryHeader;
  let metadata: SharedMemoryFrameMetadata;
  let seqlock: number;
  try {
    ({ header, metadata, seqlock } = readStableSharedMemoryHeader(section.memory));
    if (header.payloadBytes + descriptor.headerBytes > section.memory.byteLength) {
      throw new Error(`shared memory payload length ${header.payloadBytes} exceeds mapping ${section.memory.byteLength}`);
    }
  } catch (err) {
    // Handle-leak fix (issue #89 P0): a corrupt/foreign mapping must release both the
    // mapping and the handle before rethrowing.
    unmapSharedMemorySection(section);
    throw err;
  }
  let closed = false;
  return {
    descriptor,
    header,
    metadata,
    seqlock,
    memory: section.memory,
    payload: new Uint8Array(section.memory, descriptor.headerBytes, header.payloadBytes),
    close: () => {
      if (closed) return;
      closed = true;
      unmapSharedMemorySection(section);
    },
  };
}

interface MappedSharedMemorySection {
  readonly api: Kernel32MemoryApi;
  readonly handle: unknown;
  readonly address: unknown;
  readonly memory: ArrayBuffer;
}

/**
 * Reads the legacy header and the `[40..64)` metadata tail as one snapshot only
 * when the seqlock is even before and after the parse (bounded retries).
 */
function readStableSharedMemoryHeader(memory: ArrayBuffer): {
  readonly header: SharedMemoryHeader;
  readonly metadata: SharedMemoryFrameMetadata;
  readonly seqlock: number;
} {
  let lastError: Error | undefined;
  for (let attempt = 1; attempt <= SHARED_MEMORY_STABILITY_ATTEMPTS; attempt += 1) {
    const before = readSharedMemorySeqlock(memory);
    if ((before & 1) !== 0) {
      lastError = new Error('shared memory publish in flight while opening (torn read)');
      continue;
    }
    const { header, metadata } = parseSharedMemoryHeaderSnapshot(memory);
    if (readSharedMemorySeqlock(memory) === before) return { header, metadata, seqlock: before };
    lastError = new Error('shared memory frame was republished while opening (torn read)');
  }
  throw lastError ?? new Error('shared memory frame stability check failed');
}

function mapSharedMemorySection(
  kernel32: Kernel32MemoryApi,
  descriptor: NativeSharedMemoryDescriptor,
): MappedSharedMemorySection {
  const handle = kernel32.OpenFileMappingW(FILE_MAP_READ, 0, descriptor.name);
  if (!handle) throw new Error(`OpenFileMappingW failed for ${descriptor.name}`);
  const address = kernel32.MapViewOfFile(handle, FILE_MAP_READ, 0, 0, descriptor.sizeBytes);
  if (!address) {
    kernel32.CloseHandle(handle);
    throw new Error(`MapViewOfFile failed for ${descriptor.name}`);
  }
  try {
    const memory = kernel32.view(address, descriptor.sizeBytes);
    return { api: kernel32, handle, address, memory };
  } catch (err) {
    kernel32.UnmapViewOfFile(address);
    kernel32.CloseHandle(handle);
    throw err;
  }
}

function unmapSharedMemorySection(section: MappedSharedMemorySection): void {
  try {
    section.api.UnmapViewOfFile(section.address);
  } finally {
    section.api.CloseHandle(section.handle);
  }
}

function validateSharedMemorySection(
  memory: ArrayBuffer,
  descriptor: NativeSharedMemoryDescriptor,
  expectedSeq: bigint,
): {
  readonly header: SharedMemoryHeader;
  readonly seqlock: number;
  readonly metadata: SharedMemoryFrameMetadata;
} {
  const seqlock = readSharedMemorySeqlock(memory);
  if ((seqlock & 1) !== 0) {
    throw new SharedMemoryInFlightError('shared memory publish in flight while opening (torn read)');
  }
  try {
    // Geometry and the [40..64) metadata tail come from one snapshot inside
    // this seqlock-even window; the final sequence compare below covers both.
    const { header, metadata } = parseSharedMemoryHeaderSnapshot(memory);
    // header.frameSeq must equal the descriptor's frameSeq: a reused ring slot can hold
    // a newer (or older) frame. That is a stale descriptor, not a corrupt mapping.
    if (header.frameSeq !== expectedSeq) {
      throw new SharedMemoryStaleFrameError(
        `shared memory header frameSeq ${header.frameSeq} does not match descriptor frameSeq ${expectedSeq} (STALE_FRAME)`,
      );
    }
    // Bind the payload length to the size the caller would have mapped explicitly (a
    // cached view may be larger when a ring slot was reused for a smaller publication).
    if (header.payloadBytes + descriptor.headerBytes > descriptor.sizeBytes) {
      throw new Error(`shared memory payload length ${header.payloadBytes} exceeds mapping ${descriptor.sizeBytes}`);
    }
    if (
      header.width !== descriptor.width ||
      header.height !== descriptor.height ||
      header.originX !== descriptor.originX ||
      header.originY !== descriptor.originY
    ) {
      throw new Error('shared memory header does not match its control-plane descriptor');
    }
    if (readSharedMemorySeqlock(memory) !== seqlock) {
      throw new SharedMemoryInFlightError('shared memory frame was republished while opening (torn read)');
    }
    return { header, seqlock, metadata };
  } catch (err) {
    // A concurrent publish can poison magic/geometry mid-validation; only a failure seen
    // under a stable seqlock is structural corruption of the mapping itself.
    if (!(err instanceof SharedMemoryStaleFrameError) && readSharedMemorySeqlock(memory) !== seqlock) {
      throw new SharedMemoryInFlightError('shared memory frame was republished while opening (torn read)');
    }
    throw err;
  }
}

function sharedMemoryViewForCachedMapping(
  entry: CachedSharedMemoryMapping,
  descriptor: NativeSharedMemoryDescriptor,
  header: SharedMemoryHeader,
  seqlock: number,
  metadata: SharedMemoryFrameMetadata,
): SharedMemoryView {
  return {
    descriptor,
    header,
    metadata,
    memory: entry.memory,
    payload: new Uint8Array(entry.memory, descriptor.headerBytes, header.payloadBytes),
    seqlock,
    // The cache owns one handle pair per descriptor.name, so closing an individual view
    // must not unmap it. Reuse/eviction/clearSharedMemoryMappingCache() release the pair.
    // Like the previous explicit-close contract this is idempotent; consumers still call
    // it in a finally after their synchronous payload scan.
    close: () => {},
  };
}

/**
 * Validate and open a shared mask/image descriptor, returning direct mapped bytes.
 * Issue #129: validated views are reused from a 14-entry LRU cache keyed by
 * descriptor.name, so steady-state mask reads do not reopen the named section or
 * re-map it. Eviction clears both the view and its kernel handle in a pair.
 */
export async function openValidatedWindowsSharedMemory(
  descriptor: NativeSharedMemoryDescriptor,
  expectedFormat?: string,
  expectedKind?: SharedMemoryKind,
): Promise<SharedMemoryView> {
  if (expectedFormat && descriptor.format !== expectedFormat) {
    throw new Error(`unexpected shared memory format "${descriptor.format}", expected "${expectedFormat}"`);
  }
  const expectedSeq = descriptorFrameSeq(descriptor);
  const kernel32 = await loadKernel32MemoryApi();

  const cached = sharedMemoryMappingCache.get(descriptor.name);
  // The native broker may reuse a ring slot for a smaller payload: descriptor.sizeBytes
  // (published payload + header) can shrink while the section name stays the same. A
  // cached view at least as large as the descriptor is reusable; a larger request must
  // remap. (Issue #103 slot reuse.)
  if (cached && cached.memory.byteLength >= descriptor.sizeBytes) {
    try {
      const { header, seqlock, metadata } = validateSharedMemorySection(cached.memory, descriptor, expectedSeq);
      assertExpectedSharedMemoryKind(metadata, expectedKind);
      // LRU touch: deleting and re-inserting moves the entry to the most-recently-used end.
      sharedMemoryMappingCache.delete(descriptor.name);
      sharedMemoryMappingCache.set(descriptor.name, cached);
      sharedMemoryCacheHits += 1;
      return sharedMemoryViewForCachedMapping(cached, descriptor, header, seqlock, metadata);
    } catch (err) {
      if (err instanceof SharedMemoryStaleFrameError || err instanceof SharedMemoryInFlightError) {
        // A stale descriptor (frameSeq moved on) or a publish racing validation says
        // nothing about the mapped view's health: keep the cached handle pair so the
        // next descriptor can reuse it without unmap/close/remap.
        throw err;
      }
      // Real structural corruption (magic/version/bounds): release the cached pair and
      // drop it before surfacing the error, as on the fresh-map path.
      sharedMemoryMappingCache.delete(descriptor.name);
      try {
        releaseCachedSharedMemoryMapping(cached);
      } catch {
        // Both the unmap and the close were still attempted by the helper.
      }
      throw err;
    }
  }
  if (cached) {
    // Same name but the cached view is too small for the requested mapping size: drop it.
    sharedMemoryMappingCache.delete(descriptor.name);
    try {
      releaseCachedSharedMemoryMapping(cached);
    } catch {
      // Both the unmap and the close were still attempted by the helper.
    }
  }

  sharedMemoryCacheMisses += 1;
  const section = mapSharedMemorySection(kernel32, descriptor);
  try {
    const { header, seqlock, metadata } = validateSharedMemorySection(section.memory, descriptor, expectedSeq);
    assertExpectedSharedMemoryKind(metadata, expectedKind);
    const entry: CachedSharedMemoryMapping = {
      name: descriptor.name,
      api: kernel32,
      handle: section.handle,
      address: section.address,
      memory: section.memory,
      released: false,
    };
    if (sharedMemoryMappingCache.size >= SHARED_MEMORY_MAPPING_CACHE_LIMIT) {
      evictOldestSharedMemoryMapping();
    }
    sharedMemoryMappingCache.set(descriptor.name, entry);
    registerSharedMemoryExitHook();
    return sharedMemoryViewForCachedMapping(entry, descriptor, header, seqlock, metadata);
  } catch (err) {
    unmapSharedMemorySection(section);
    throw err;
  }
}

function assertExpectedSharedMemoryKind(
  metadata: SharedMemoryFrameMetadata | undefined,
  expectedKind: SharedMemoryKind | undefined,
): void {
  if (expectedKind === undefined) return;
  const expectedBit = SHARED_MEMORY_KIND_BITS[expectedKind];
  const actual = metadata?.kindAndFlags ?? 0;
  if ((actual & expectedBit) === 0) {
    throw new SharedMemoryStaleFrameError(
      `shared memory kindAndFlags 0x${actual.toString(16)} does not include the ${expectedKind} bit (0x${expectedBit.toString(16)})`,
    );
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
  return scanSharedMemoryWithRetry(view, () => {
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
    return {
      x: minX + originX,
      y: minY + originY,
      width: maxX - minX + 1,
      height: maxY - minY + 1,
    };
  });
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
  return scanSharedMemoryWithRetry(view, () => {
    const counts: number[] = [];
    let current = false;
    let run = 0;
    let foregroundPixels = 0;
    const payload = view.payload;
    const width = view.header.width;
    const height = view.header.height;
    const pixelCount = width * height;
    if (width <= 0 || height <= 0 || !Number.isSafeInteger(pixelCount) || payload.length < pixelCount) {
      throw new Error(`mask8 payload length ${payload.length} is incompatible with ${width}x${height}`);
    }
    // Only the declared width*height pixels belong to the mask; ignore trailing bytes.
    const length = Math.min(payload.length, pixelCount);
    const ALL_ONES_8 = 0x0101_0101_0101_0101n;
    // Native mask producers may use 0xFF as the foreground byte value.
    const ALL_0XFF_8 = 0xffff_ffff_ffff_ffffn;
    let words: BigUint64Array | null = null;
    if (payload.byteOffset % 8 === 0 && length >= 8) {
      words = new BigUint64Array(payload.buffer, payload.byteOffset, Math.floor(length / 8));
    }
    for (let index = 0; index < length; index += 1) {
      if (words !== null && index % 8 === 0 && index + 8 <= length) {
        const wordIndex = index / 8;
        if (wordIndex < words.length) {
          const word = words[wordIndex]!;
          const allForeground = word === ALL_ONES_8 || word === ALL_0XFF_8;
          if (word === 0n || allForeground) {
            const bit = allForeground;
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
    return {
      width: view.header.width,
      height: view.header.height,
      originX: view.header.originX,
      originY: view.header.originY,
      counts,
      foregroundPixels,
    };
  });
}
