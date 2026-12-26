import assert from 'node:assert/strict';
import test from 'node:test';
import {
  InframeRuntime,
  Layer1RuntimeConnector,
  SHARED_MEMORY_KIND_AND_FLAGS_OFFSET,
  SHARED_MEMORY_MAGIC,
  SHARED_MEMORY_METADATA_OFFSET,
  SHARED_MEMORY_METADATA_RESERVED_OFFSET,
  SHARED_MEMORY_QPC_TICK_OFFSET,
  SHARED_MEMORY_SEQLOCK_OFFSET,
  SHARED_MEMORY_SOURCE_HWND_OFFSET,
  SHARED_MEMORY_VERSION,
  clearSharedMemoryMappingCache,
  openValidatedWindowsSharedMemory,
  parseSharedMemoryFrameMetadata,
  parseSharedMemoryHeader,
  qpcStageSpansFromObserveResult,
  readSharedMemoryFrameMetadata,
  scanSharedMemoryWithRetry,
  setSharedMemoryKernel32ApiForTests,
} from '../src/index.js';
import type {
  Kernel32MemoryApi,
  Layer1Rpc,
  NativeCaptureFrameMeta,
  NativeObserveResult,
  NativeSharedMemoryDescriptor,
  SharedMemoryView,
} from '../src/index.js';

// 1 MHz QPC: 1_875 ticks for grab -> publish = 1.875 ms total.
const VALID_TICKS = [1_000, 1_500, 1_750, 2_750, 2_875] as const;
const VALID_FREQ_HZ = 1_000_000;
const VALID_SPANS = {
  grabCopy: 0.5,
  copyEncode: 0.25,
  encodeDiff: 1,
  diffPublish: 0.125,
  total: 1.875,
};

function makeRpc(observe: () => NativeObserveResult): Layer1Rpc {
  return {
    observe: async () => observe(),
    windowInfo: async (hwnd: number) => ({ hwnd, title: '', className: '', processId: 0 }),
    paint: async () => {},
    prepareAction: async () => 'token',
    previewAction: async () => {},
    commitAction: async () => {},
    rollbackAction: async () => {},
    aiStatus: async () => ({
      onnxLoaded: false, asrEnabled: false, asrRunning: false, visionEnabled: false, bufferedAsrEvents: 0,
    }),
    segmentPoint: async () => ({
      width: 1, height: 1, threshold: 0, predictedIou: 0, counts: [0, 1], foregroundPixels: 1,
    }),
    segmentPointShared: async () => ({
      shared: {
        name: 'Local\\inframe-round33-mask', sizeBytes: 128, headerBytes: 64, width: 1, height: 1,
        originX: 0, originY: 0, format: 'mask8', frameSeq: 0,
      },
      predictedIou: 0,
      foregroundPixels: 1,
    }),
    captureRoi: async () => ({
      name: 'Local\\inframe-round33-roi', sizeBytes: 128, headerBytes: 64, width: 1, height: 1,
      originX: 0, originY: 0, format: 'bgra8', frameSeq: 0,
    }),
    detectElements: async () => [],
    shutdown: async () => {},
    close: () => {},
  };
}

function observeFrame(
  frameSeq: number,
  captureQpc: Partial<NativeCaptureFrameMeta>,
  topQpc: Pick<NativeObserveResult, 'qpcTicks' | 'qpcFreqHz'> = {},
): NativeObserveResult {
  return {
    tsMs: 10_000 + frameSeq,
    capture: {
      frameSeq,
      timestampQpcUs: 250_000,
      width: 320,
      height: 200,
      dirtyRects: [],
      ...captureQpc,
    },
    ...topQpc,
    ocrWords: [],
    uia: [],
    hotkeyEvents: [],
    asrWordEvents: [],
  };
}

test('round33 syncOnce feeds capture/top-level QPC ticks into LatencyTrace.qpcStageSpansMs', async () => {
  const runtime = new InframeRuntime({ permissionMode: 'full_access' });
  await runtime.start();
  try {
    let next: NativeObserveResult = observeFrame(0, {});
    const connector = new Layer1RuntimeConnector(runtime, makeRpc(() => next));

    // Frame 1: capture-frame mirror only (the Rust CaptureFrameMeta contract).
    next = observeFrame(1, { qpcTicks: VALID_TICKS, qpcFreqHz: VALID_FREQ_HZ });
    await connector.syncOnce(false);
    let trace = runtime.traces.latest();
    assert.ok(trace);
    assert.equal(trace.frameSeq, 1);
    assert.equal(trace.capture_qpc_ms, 250);
    assert.deepEqual(trace.qpcStageSpansMs, VALID_SPANS);

    // Frame 2: top-level ObserveResult fields only.
    next = observeFrame(2, {}, { qpcTicks: VALID_TICKS, qpcFreqHz: VALID_FREQ_HZ });
    await connector.syncOnce(false);
    trace = runtime.traces.latest();
    assert.ok(trace);
    assert.equal(trace.frameSeq, 2);
    assert.equal(trace.capture_qpc_ms, 250);
    assert.deepEqual(trace.qpcStageSpansMs, VALID_SPANS);

    // Frame 3: per-field fallback (ticks top-level, frequency capture mirror).
    next = observeFrame(3, { qpcFreqHz: VALID_FREQ_HZ }, { qpcTicks: VALID_TICKS });
    await connector.syncOnce(false);
    trace = runtime.traces.latest();
    assert.ok(trace);
    assert.equal(trace.frameSeq, 3);
    assert.equal(trace.capture_qpc_ms, 250);
    assert.deepEqual(trace.qpcStageSpansMs, VALID_SPANS);
  } finally {
    await runtime.stop();
  }
});

test('round33 missing or invalid QPC fields omit qpcStageSpansMs without changing capture_qpc_ms', async () => {
  const runtime = new InframeRuntime({ permissionMode: 'full_access' });
  await runtime.start();
  try {
    let next: NativeObserveResult = observeFrame(0, {});
    const connector = new Layer1RuntimeConnector(runtime, makeRpc(() => next));
    const cases: Array<[string, Partial<NativeCaptureFrameMeta>, Pick<NativeObserveResult, 'qpcTicks' | 'qpcFreqHz'>]> = [
      ['absent', {}, {}],
      ['ticks without frequency', { qpcTicks: VALID_TICKS }, {}],
      ['zero frequency', { qpcTicks: VALID_TICKS, qpcFreqHz: 0 }, {}],
      ['negative frequency', { qpcTicks: VALID_TICKS, qpcFreqHz: -1 }, {}],
      ['short ticks', { qpcTicks: VALID_TICKS.slice(0, 4), qpcFreqHz: VALID_FREQ_HZ }, {}],
      ['backwards ticks', { qpcTicks: [1000, 900, 1750, 2750, 2875], qpcFreqHz: VALID_FREQ_HZ }, {}],
      ['NaN tick', { qpcTicks: [1000, 1500, Number.NaN, 2750, 2875], qpcFreqHz: VALID_FREQ_HZ }, {}],
      ['top-level ticks without frequency', {}, { qpcTicks: VALID_TICKS }],
    ];
    let frameSeq = 0;
    for (const [label, captureQpc, topQpc] of cases) {
      frameSeq += 1;
      next = observeFrame(frameSeq, captureQpc, topQpc);
      await connector.syncOnce(false);
      const trace = runtime.traces.latest();
      assert.ok(trace, label);
      assert.equal(trace.frameSeq, frameSeq, label);
      assert.equal('qpcStageSpansMs' in trace, false, label);
      assert.equal(trace.capture_qpc_ms, 250, label);
      assert.equal(qpcStageSpansFromObserveResult(next), undefined, label);
    }
  } finally {
    await runtime.stop();
  }
});

// ---------------------------------------------------------------------------
// SharedMemory [40..64) metadata tail (mirrors native shared_memory.rs).
// ---------------------------------------------------------------------------

interface HeaderFixture {
  readonly memory: ArrayBuffer;
  readonly descriptor: NativeSharedMemoryDescriptor;
  readonly dv: DataView;
}

function buildHeader(options: {
  name?: string;
  frameSeq?: bigint;
  seqlock?: number;
  payload?: readonly number[];
  qpcTick?: bigint;
  sourceHwnd?: bigint;
  kindAndFlags?: number;
  reserved?: number;
} = {}): HeaderFixture {
  const payload = options.payload ?? [0, 1, 1, 0];
  const frameSeq = options.frameSeq ?? 1n;
  const memory = new ArrayBuffer(64 + payload.length);
  const dv = new DataView(memory);
  dv.setUint32(0, SHARED_MEMORY_MAGIC, true);
  dv.setUint32(4, SHARED_MEMORY_VERSION, true);
  dv.setUint32(8, 4, true);
  dv.setUint32(12, 2, true);
  dv.setInt32(16, 0, true);
  dv.setInt32(20, 0, true);
  dv.setUint32(24, payload.length, true);
  dv.setBigUint64(28, frameSeq, true);
  dv.setUint32(SHARED_MEMORY_SEQLOCK_OFFSET, options.seqlock ?? 2, true);
  dv.setBigUint64(SHARED_MEMORY_QPC_TICK_OFFSET, options.qpcTick ?? 0n, true);
  dv.setBigUint64(SHARED_MEMORY_SOURCE_HWND_OFFSET, options.sourceHwnd ?? 0n, true);
  dv.setUint32(SHARED_MEMORY_KIND_AND_FLAGS_OFFSET, options.kindAndFlags ?? 0, true);
  dv.setUint32(SHARED_MEMORY_METADATA_RESERVED_OFFSET, options.reserved ?? 0, true);
  new Uint8Array(memory, 64).set(payload);
  const descriptor: NativeSharedMemoryDescriptor = {
    name: options.name ?? 'Local\\inframe-round33-shm',
    sizeBytes: memory.byteLength,
    headerBytes: 64,
    width: 4,
    height: 2,
    originX: 0,
    originY: 0,
    format: 'mask8',
    frameSeq: Number(frameSeq),
  };
  return { memory, descriptor, dv };
}

function viewFor(
  memory: ArrayBuffer,
  descriptor: NativeSharedMemoryDescriptor,
  seqlock = 2,
): SharedMemoryView {
  const header = parseSharedMemoryHeader(memory);
  return {
    descriptor,
    header,
    metadata: parseSharedMemoryFrameMetadata(memory),
    memory,
    payload: new Uint8Array(memory, descriptor.headerBytes, header.payloadBytes),
    seqlock,
    close: () => {},
  };
}

test('round33 parseSharedMemoryFrameMetadata matches the Rust little-endian [40..64) layout', () => {
  assert.deepEqual(
    [
      SHARED_MEMORY_METADATA_OFFSET,
      SHARED_MEMORY_QPC_TICK_OFFSET,
      SHARED_MEMORY_SOURCE_HWND_OFFSET,
      SHARED_MEMORY_KIND_AND_FLAGS_OFFSET,
      SHARED_MEMORY_METADATA_RESERVED_OFFSET,
    ],
    [40, 40, 48, 56, 60],
  );
  const { memory, descriptor } = buildHeader({ frameSeq: 42n, seqlock: 2 });
  const dv = new DataView(memory);
  // Golden tail bytes: qpcTick=0x1122334455667788, sourceHwnd=0x99aabbccddeeff00,
  // kindAndFlags=0xa1b2c3d4, reserved=0xdeadbeef (must be ignored).
  new Uint8Array(memory, 40).set(Buffer.from('887766554433221100ffeeddccbbaa99d4c3b2a1efbeadde', 'hex'));
  assert.deepEqual(parseSharedMemoryFrameMetadata(memory), {
    qpcTick: 0x1122_3344_5566_7788n,
    sourceHwnd: 0x99aa_bbcc_ddee_ff00n,
    kindAndFlags: 0xa1b2_c3d4,
  });
  // `[0..40)` header parsing is byte-for-byte unchanged by the tail.
  assert.deepEqual(parseSharedMemoryHeader(memory), {
    width: 4,
    height: 2,
    originX: 0,
    originY: 0,
    payloadBytes: 4,
    frameSeq: 42n,
    qpcTick: 0x1122_3344_5566_7788n,
    sourceHwnd: 0x99aa_bbcc_ddee_ff00n,
    kindAndFlags: 0xa1b2_c3d4,
  });
  assert.equal(descriptor.frameSeq, 42);
  assert.equal(dv.getUint32(36, true), 2);

  // Old zero-tail frames (pre-round-30 publishers) yield zeros and still parse.
  const zero = buildHeader({ frameSeq: 7n, seqlock: 0 });
  assert.deepEqual(parseSharedMemoryFrameMetadata(zero.memory), {
    qpcTick: 0n,
    sourceHwnd: 0n,
    kindAndFlags: 0,
  });
  const zeroHeader = parseSharedMemoryHeader(zero.memory);
  assert.equal(zeroHeader.frameSeq, 7n);
  assert.equal(zeroHeader.payloadBytes, 4);
  assert.equal('qpcTick' in zeroHeader, false);
  assert.equal('sourceHwnd' in zeroHeader, false);
  assert.equal('kindAndFlags' in zeroHeader, false);

  assert.throws(
    () => parseSharedMemoryFrameMetadata(new ArrayBuffer(63)),
    /shared memory view is too small: 63/,
  );
});

test('round33 metadata parse is inside the seqlock retry loop and torn tails are re-read', () => {
  const { memory, descriptor, dv } = buildHeader({
    frameSeq: 9n,
    seqlock: 2,
    qpcTick: 111n,
    sourceHwnd: 222n,
    kindAndFlags: 3,
  });
  const view = viewFor(memory, descriptor, 2);
  let parseCalls = 0;
  const result = scanSharedMemoryWithRetry(view, () => {
    const snapshot = parseSharedMemoryFrameMetadata(view.memory);
    parseCalls += 1;
    if (parseCalls === 1) {
      // Publisher rewrites the frame with the same identity: odd -> tail -> even.
      dv.setUint32(SHARED_MEMORY_SEQLOCK_OFFSET, 3, true);
      dv.setBigUint64(SHARED_MEMORY_QPC_TICK_OFFSET, 333n, true);
      dv.setBigUint64(SHARED_MEMORY_SOURCE_HWND_OFFSET, 444n, true);
      dv.setUint32(SHARED_MEMORY_KIND_AND_FLAGS_OFFSET, 5, true);
      dv.setUint32(SHARED_MEMORY_SEQLOCK_OFFSET, 4, true);
    }
    return snapshot;
  }, 3);
  assert.equal(parseCalls, 2);
  assert.deepEqual(result, { qpcTick: 333n, sourceHwnd: 444n, kindAndFlags: 5 });
  // The original view was superseded by the publish (seqlock 2 -> 4); a fresh
  // view of the same generation reads the post-publish metadata.
  assert.deepEqual(readSharedMemoryFrameMetadata(viewFor(memory, descriptor, 4)), result);
});

test('round33 validated opens expose metadata sampled in their seqlock-stable window', async () => {
  clearSharedMemoryMappingCache();
  const { memory, descriptor } = buildHeader({
    name: 'Local\\inframe-round33-open',
    frameSeq: 5n,
    seqlock: 2,
    qpcTick: 0x1234_5678_9abcn,
    sourceHwnd: 0x4000n,
    kindAndFlags: 0x11,
  });
  let unmaps = 0;
  let closes = 0;
  const api: Kernel32MemoryApi = {
    view: (_address, size) => {
      assert.equal(size, memory.byteLength);
      return memory;
    },
    OpenFileMappingW: () => 41,
    MapViewOfFile: () => 0x50000,
    UnmapViewOfFile: () => {
      unmaps += 1;
      return 1;
    },
    CloseHandle: () => {
      closes += 1;
      return 1;
    },
  };
  setSharedMemoryKernel32ApiForTests(api);
  try {
    const view = await openValidatedWindowsSharedMemory(descriptor, 'mask8');
    assert.equal(view.seqlock, 2);
    assert.deepEqual(view.metadata, {
      qpcTick: 0x1234_5678_9abcn,
      sourceHwnd: 0x4000n,
      kindAndFlags: 0x11,
    });
    assert.deepEqual(readSharedMemoryFrameMetadata(view), view.metadata);
  } finally {
    clearSharedMemoryMappingCache();
    setSharedMemoryKernel32ApiForTests(null);
  }
  assert.equal(unmaps, 1);
  assert.equal(closes, 1);
});
