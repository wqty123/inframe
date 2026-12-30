import assert from 'node:assert/strict';
import test from 'node:test';
import { Duplex } from 'node:stream';
import {
  NewtypeRuntime,
  Layer1RuntimeConnector,
  WindowsLayer1IpcClient,
} from '../src/index.js';
import type {
  Layer1Rpc,
  NativeObserveResult,
  NativeSharedMemoryDescriptor,
  Rect,
} from '../src/index.js';

const ROI: Rect = { x: 10, y: 20, width: 30, height: 40 };
const ROI_DESCRIPTOR: NativeSharedMemoryDescriptor = {
  name: 'Local\\newtype-round36-roi', sizeBytes: 128, headerBytes: 64, width: 30, height: 40,
  originX: 10, originY: 20, format: 'bgra8', frameSeq: 1,
};
const MASK_DESCRIPTOR: NativeSharedMemoryDescriptor = {
  name: 'Local\\newtype-round36-mask', sizeBytes: 128, headerBytes: 64, width: 8, height: 8,
  originX: 0, originY: 0, format: 'mask8', frameSeq: 1,
};
const MASK_RLE = {
  width: 8, height: 8, threshold: 0.5, predictedIou: 0, counts: [0, 1], foregroundPixels: 1,
};

interface RecordedRequest {
  id: number;
  method: string;
  params: Record<string, unknown>;
}

function duplexPair(): [Duplex, Duplex] {
  let firstPeer: Duplex | null = null;
  let secondPeer: Duplex | null = null;
  const make = (getPeer: () => Duplex | null) => new Duplex({
    write(chunk, _encoding, callback) {
      getPeer()?.push(chunk);
      callback();
    },
    read() {},
  });
  const first = make(() => secondPeer);
  const second = make(() => firstPeer);
  firstPeer = first;
  secondPeer = second;
  return [first, second];
}

function createRecordingIpcClient() {
  const [clientSide, serverSide] = duplexPair();
  const requests: RecordedRequest[] = [];
  let buffer = '';
  serverSide.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) break;
      const request = JSON.parse(buffer.slice(0, newline)) as RecordedRequest;
      buffer = buffer.slice(newline + 1);
      requests.push(request);
      let result: unknown;
      switch (request.method) {
        case 'layer1.capture.roi':
          result = { shared: ROI_DESCRIPTOR };
          break;
        case 'layer1.ai.segmentShared':
          result = { shared: MASK_DESCRIPTOR, predictedIou: 0, foregroundPixels: 1, contours: [] };
          break;
        case 'layer1.ai.segment':
          result = request.params.contoursOnly === true
            ? {
              contours: [], predictedIou: 0, foregroundPixels: 1, threshold: 0.5,
              lowResWidth: 4, lowResHeight: 4, originalWidth: 8, originalHeight: 8, originX: 0, originY: 0,
            }
            : { mask: MASK_RLE, contours: [] };
          break;
        default:
          result = { ok: true };
      }
      serverSide.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result })}\n`);
    }
  });
  const client = new WindowsLayer1IpcClient({ connectTransport: () => clientSide, timeoutMs: 1_000 });
  return {
    client,
    requests,
    close: () => {
      client.close();
      clientSide.destroy();
      serverSide.destroy();
    },
  };
}

test('round36 TS wrappers forward a valid explicit sourceHwnd on every capture/segmentation request', async () => {
  const recording = createRecordingIpcClient();
  try {
    const hwnd = 0x1a2b3;
    await recording.client.captureRoi(ROI, hwnd);
    await recording.client.segmentPointShared(4, 5, 0.5, ROI, hwnd);
    await recording.client.segmentPointSharedLowRes(4, 5, 0.5, ROI, hwnd);
    await recording.client.segmentPoint(4, 5, 0.5, ROI, hwnd);
    await recording.client.segmentPointLowRes(4, 5, 0.5, ROI, hwnd);
    assert.deepEqual(recording.requests.map((request) => request.method), [
      'layer1.capture.roi',
      'layer1.ai.segmentShared',
      'layer1.ai.segmentShared',
      'layer1.ai.segment',
      'layer1.ai.segment',
    ]);
    for (const request of recording.requests) {
      assert.equal(request.params.sourceHwnd, hwnd);
    }
    assert.deepEqual(recording.requests[0]!.params.roi, ROI);
    assert.equal(recording.requests[1]!.params.threshold, 0.5);
    assert.equal(recording.requests[2]!.params.contoursOnly, true);
    assert.equal(recording.requests[3]!.params.contoursOnly, undefined);
    assert.equal(recording.requests[4]!.params.contoursOnly, true);
  } finally {
    recording.close();
  }
});

test('round36 TS wrappers omit sourceHwnd when absent or invalid', async () => {
  const recording = createRecordingIpcClient();
  try {
    const invalidSourceHwnds: unknown[] = [
      undefined, null, 0, -7, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '123', true,
    ];
    for (const value of invalidSourceHwnds) {
      const sourceHwnd = value as number | undefined;
      await recording.client.captureRoi(ROI, sourceHwnd);
      await recording.client.segmentPointShared(4, 5, undefined, ROI, sourceHwnd);
      await recording.client.segmentPointSharedLowRes(4, 5, undefined, ROI, sourceHwnd);
      await recording.client.segmentPoint(4, 5, undefined, ROI, sourceHwnd);
      await recording.client.segmentPointLowRes(4, 5, undefined, ROI, sourceHwnd);
    }
    assert.equal(recording.requests.length, invalidSourceHwnds.length * 5);
    for (const request of recording.requests) {
      assert.equal('sourceHwnd' in request.params, false, `${request.method} must omit invalid sourceHwnd`);
    }
    // The optional fifth argument can also be omitted entirely.
    await recording.client.captureRoi(ROI);
    await recording.client.segmentPointShared(4, 5, undefined, ROI);
    await recording.client.segmentPointSharedLowRes(4, 5, undefined, ROI);
    await recording.client.segmentPoint(4, 5, undefined, ROI);
    await recording.client.segmentPointLowRes(4, 5, undefined, ROI);
    for (const request of recording.requests.slice(-5)) {
      assert.equal('sourceHwnd' in request.params, false, `${request.method} must omit absent sourceHwnd`);
    }
  } finally {
    recording.close();
  }
});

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

test('round36 portal ROI refresh forwards the source spatial object hwnd', async () => {
  const runtime = new NewtypeRuntime({ permissionMode: 'full_access' });
  await runtime.start();
  try {
    const captured: Array<{ roi: Rect; sourceHwnd?: number }> = [];
    const connector = new Layer1RuntimeConnector(runtime, makeRpc(async (roi, sourceHwnd) => {
      captured.push({ roi, ...(sourceHwnd !== undefined ? { sourceHwnd } : {}) });
      return ROI_DESCRIPTOR;
    }));
    const sourceBox: Rect = { x: 40, y: 50, width: 120, height: 80 };
    runtime.spatialObjects.updateFromCandidates([
      { id: 'round36:portal-source', kind: 'uia.Button', label: 'portal source', box: sourceBox },
    ], Date.now(), 0x2468);
    await connector.paint({
      op: 'upsert', id: 'round36:portal-object', rect: { x: 300, y: 310, width: 120, height: 80 },
      kind: 'image_patch', content: '',
      semantics: {
        role: 'portal', sourceObjectId: 'round36:portal-source', parameters: { refreshMs: 100 },
      },
    });
    await connector.syncOnce(false);
    await flushAsync();
    await flushAsync();
    assert.equal(captured.length, 1);
    assert.deepEqual(captured[0]!.roi, sourceBox);
    assert.equal(captured[0]!.sourceHwnd, 0x2468);
  } finally {
    await runtime.stop();
  }
});

test('round36 portal ROI refresh falls back to the patch anchor hwnd', async () => {
  const runtime = new NewtypeRuntime({ permissionMode: 'full_access' });
  await runtime.start();
  try {
    const captured: Array<{ roi: Rect; sourceHwnd?: number }> = [];
    const connector = new Layer1RuntimeConnector(runtime, makeRpc(async (roi, sourceHwnd) => {
      captured.push({ roi, ...(sourceHwnd !== undefined ? { sourceHwnd } : {}) });
      return ROI_DESCRIPTOR;
    }));
    const sourceRect: Rect = { x: 12, y: 14, width: 30, height: 40 };
    await connector.paint({
      op: 'upsert', id: 'round36:portal-anchor', rect: { x: 320, y: 330, width: 120, height: 80 },
      kind: 'image_patch', content: '',
      anchor: { hwnd: 0x3579, rect: { x: 100, y: 100, width: 300, height: 200 } },
      semantics: { role: 'portal', sourceRect, parameters: { refreshMs: 100 } },
    });
    await connector.syncOnce(false);
    await flushAsync();
    await flushAsync();
    assert.equal(captured.length, 1);
    assert.deepEqual(captured[0]!.roi, sourceRect);
    assert.equal(captured[0]!.sourceHwnd, 0x3579);
  } finally {
    await runtime.stop();
  }
});

test('round36 portal ROI refresh omits sourceHwnd when no source host is known', async () => {
  const runtime = new NewtypeRuntime({ permissionMode: 'full_access' });
  await runtime.start();
  try {
    const captured: Array<{ roi: Rect; sourceHwnd?: number }> = [];
    const connector = new Layer1RuntimeConnector(runtime, makeRpc(async (roi, sourceHwnd) => {
      captured.push({ roi, ...(sourceHwnd !== undefined ? { sourceHwnd } : {}) });
      return ROI_DESCRIPTOR;
    }));
    const sourceRect: Rect = { x: 13, y: 15, width: 31, height: 41 };
    await connector.paint({
      op: 'upsert', id: 'round36:portal-hostless', rect: { x: 340, y: 350, width: 120, height: 80 },
      kind: 'image_patch', content: '',
      semantics: { role: 'portal', sourceRect, parameters: { refreshMs: 100 } },
    });
    await connector.syncOnce(false);
    await flushAsync();
    await flushAsync();
    assert.equal(captured.length, 1);
    assert.deepEqual(captured[0]!.roi, sourceRect);
    assert.equal('sourceHwnd' in captured[0]!, false);
  } finally {
    await runtime.stop();
  }
});
