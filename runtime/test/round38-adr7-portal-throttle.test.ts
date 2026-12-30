import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NewtypeRuntime,
  Layer1RuntimeConnector,
  SHARED_MEMORY_KIND_AND_FLAGS_OFFSET,
  SHARED_MEMORY_MAGIC,
  SHARED_MEMORY_SEQLOCK_OFFSET,
  SHARED_MEMORY_VERSION,
  clearSharedMemoryMappingCache,
  setSharedMemoryKernel32ApiForTests,
} from '../src/index.js';
import { PORTAL_CAPTURE_FAILURE_WARN_INTERVAL_MS } from '../src/layer1-client.js';
import type {
  Layer1Rpc,
  NativeObserveResult,
  NativeSharedMemoryDescriptor,
  PaintOp,
  Rect,
} from '../src/index.js';

const ROI_DESCRIPTOR: NativeSharedMemoryDescriptor = {
  name: 'Local\\newtype-round38-roi', sizeBytes: 128, headerBytes: 64, width: 30, height: 40,
  originX: 10, originY: 20, format: 'bgra8', frameSeq: 1,
};
const MASK_DESCRIPTOR: NativeSharedMemoryDescriptor = {
  name: 'Local\\newtype-round38-mask', sizeBytes: 128, headerBytes: 64, width: 8, height: 8,
  originX: 0, originY: 0, format: 'mask8', frameSeq: 1,
};

function installRoiSharedMemory(): void {
  const memory = new ArrayBuffer(ROI_DESCRIPTOR.sizeBytes);
  const dv = new DataView(memory);
  dv.setUint32(0, SHARED_MEMORY_MAGIC, true);
  dv.setUint32(4, SHARED_MEMORY_VERSION, true);
  dv.setUint32(8, ROI_DESCRIPTOR.width, true);
  dv.setUint32(12, ROI_DESCRIPTOR.height, true);
  dv.setInt32(16, ROI_DESCRIPTOR.originX, true);
  dv.setInt32(20, ROI_DESCRIPTOR.originY, true);
  dv.setUint32(24, 64, true);
  dv.setBigUint64(28, BigInt(ROI_DESCRIPTOR.frameSeq), true);
  dv.setUint32(SHARED_MEMORY_SEQLOCK_OFFSET, 2, true);
  dv.setUint32(SHARED_MEMORY_KIND_AND_FLAGS_OFFSET, 4, true);
  clearSharedMemoryMappingCache();
  setSharedMemoryKernel32ApiForTests({
    view: (_address, size) => { assert.equal(size, memory.byteLength); return memory; },
    OpenFileMappingW: () => 1,
    MapViewOfFile: () => 0x3800,
    UnmapViewOfFile: () => 1,
    CloseHandle: () => 1,
  });
}

function emptyObserve(): NativeObserveResult {
  return {
    tsMs: 1,
    ocrWords: [],
    uia: [],
    hotkeyEvents: [],
    gazeSamples: [],
    asrWordEvents: [],
  };
}

function makeRpc(
  captureRoi: (roi: Rect, sourceHwnd?: number) => Promise<NativeSharedMemoryDescriptor>,
): Layer1Rpc {
  return {
    observe: async () => emptyObserve(),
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
      width: 8, height: 8, threshold: 0, predictedIou: 0, counts: [0, 1], foregroundPixels: 1,
    }),
    segmentPointShared: async () => ({ shared: MASK_DESCRIPTOR, predictedIou: 0, foregroundPixels: 1 }),
    captureRoi,
    detectElements: async () => [],
    shutdown: async () => {},
    close: () => {},
  };
}

function flushAsync(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

function portalOp(id: string): PaintOp {
  return {
    op: 'upsert',
    id,
    rect: { x: 100, y: 120, width: 80, height: 60 },
    kind: 'image_patch',
    content: '',
    semantics: {
      role: 'portal',
      sourceRect: { x: 10, y: 20, width: 30, height: 40 },
      parameters: { refreshMs: 100 },
    },
  };
}

test('round38 ADR-7 portal capture failures warn once per portal per throttle window', async () => {
  assert.equal(PORTAL_CAPTURE_FAILURE_WARN_INTERVAL_MS, 30_000);
  const runtime = new NewtypeRuntime({ permissionMode: 'full_access' });
  await runtime.start();
  const realNow = Date.now;
  const realWarn = console.warn;
  const startedAt = realNow();
  let now = startedAt;
  const warnings: unknown[][] = [];
  Date.now = () => now;
  console.warn = (...args: unknown[]) => {
    warnings.push(args);
  };
  try {
    installRoiSharedMemory();
    let fail = true;
    let captures = 0;
    const connector = new Layer1RuntimeConnector(runtime, makeRpc(async () => {
      captures += 1;
      if (fail) throw new Error('E_OCCLUDED: source ROI unavailable');
      return ROI_DESCRIPTOR;
    }));
    const syncAndFlush = async (): Promise<void> => {
      await connector.syncOnce(false);
      await flushAsync();
      await flushAsync();
    };

    await connector.paint(portalOp('round38:portal-throttle'));
    await syncAndFlush();
    assert.equal(captures, 1);
    assert.equal(warnings.length, 1, 'first capture failure must warn');
    const firstWarning = String(warnings[0]?.[0]);
    assert.match(firstWarning, /round38:portal-throttle/);
    assert.match(firstWarning, /E_OCCLUDED: source ROI unavailable/);

    // Rapid retries inside the window still attempt captures but stay quiet.
    now += 100;
    await syncAndFlush();
    now += 100;
    await syncAndFlush();
    now += 500;
    await syncAndFlush();
    assert.equal(captures, 4);
    assert.equal(warnings.length, 1, 'repeated failures inside 30s are throttled');

    // At the window boundary the same portal warns again.
    now = startedAt + PORTAL_CAPTURE_FAILURE_WARN_INTERVAL_MS;
    await syncAndFlush();
    assert.equal(captures, 5);
    assert.equal(warnings.length, 2);
    assert.match(String(warnings[1]?.[0]), /round38:portal-throttle/);
    assert.match(String(warnings[1]?.[0]), /E_OCCLUDED/);

    // A different portal has its own throttle budget.
    await connector.paint(portalOp('round38:portal-other'));
    await syncAndFlush();
    assert.equal(warnings.length, 3);
    assert.match(String(warnings[2]?.[0]), /round38:portal-other/);
    assert.match(String(warnings[2]?.[0]), /E_OCCLUDED/);

    // A successful capture refreshes the image and never warns.
    fail = false;
    await connector.paint(portalOp('round38:portal-success'));
    await syncAndFlush();
    assert.equal(warnings.length, 3, 'successful portal captures must not warn');
    assert.equal(runtime.overlay.get('round38:portal-success')?.image?.name, ROI_DESCRIPTOR.name);
  } finally {
    clearSharedMemoryMappingCache();
    setSharedMemoryKernel32ApiForTests(null);
    console.warn = realWarn;
    Date.now = realNow;
    await runtime.stop();
  }
});
