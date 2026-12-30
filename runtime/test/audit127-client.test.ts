import test from 'node:test';
import assert from 'node:assert/strict';
import { NewtypeRuntime } from '../src/bridge.js';
import { Layer1RuntimeConnector, chooseWhitespaceRect } from '../src/layer1-client.js';
import type { ActionOp, PaintOp } from '../src/types.js';
import type { Layer1Rpc } from '../src/native-layer1.js';

function makeRpc(label: string, calls: string[]): Layer1Rpc {
  const base: Layer1Rpc = {
    observe: async () => ({
      tsMs: Date.now(), ocrWords: [], uia: [], hotkeyEvents: [], gazeSamples: [], asrWordEvents: [],
    }),
    windowInfo: async (hwnd: number) => ({ hwnd, title: '', className: '', processId: 0 }),
    paint: async (_op: PaintOp) => { calls.push(`${label}:paint`); },
    prepareAction: async (_op: ActionOp) => { calls.push(`${label}:prepare`); return 'token'; },
    previewAction: async () => {},
    commitAction: async () => {},
    rollbackAction: async () => {},
    aiStatus: async () => ({
      onnxLoaded: false, asrEnabled: false, asrRunning: false, visionEnabled: false, bufferedAsrEvents: 0,
    }),
    segmentPoint: async () => {
      calls.push(`${label}:segmentPoint`);
      return { width: 1, height: 1, threshold: 0, predictedIou: 0, counts: [0, 1], foregroundPixels: 1 };
    },
    segmentPointShared: async () => {
      calls.push(`${label}:segmentPointShared`);
      return {
        shared: { name: 'Local\\test', sizeBytes: 64, headerBytes: 64, width: 1, height: 1, originX: 0, originY: 0, format: 'mask8', frameSeq: 0 },
        predictedIou: 0,
        foregroundPixels: 1,
      };
    },
    captureRoi: async () => ({ name: 'Local\\test', sizeBytes: 64, headerBytes: 64, width: 1, height: 1, originX: 0, originY: 0, format: 'bgra8', frameSeq: 0 }),
    detectElements: async () => {
      calls.push(`${label}:detectElements`);
      return [];
    },
    shutdown: async () => {},
    close: () => { calls.push(`${label}:close`); },
  };
  return base;
}

test('heavy perception RPCs ride the background connection and close() closes both (#93/#94/#106/#112)', async () => {
  const calls: string[] = [];
  const control = makeRpc('control', calls);
  const background = makeRpc('bg', calls);
  background.documentText = async () => {
    calls.push('bg:documentText');
    return { path: 'C:/doc.pdf', pageCount: 1, pages: [1], text: 'hello', textLayerEmpty: false };
  };
  control.documentText = async () => {
    calls.push('control:documentText');
    return { path: 'C:/doc.pdf', pageCount: 1, pages: [1], text: 'control', textLayerEmpty: false };
  };
  background.observe = async () => {
    calls.push('bg:observe');
    return {
      tsMs: Date.now(), ocrWords: [], uia: [], hotkeyEvents: [], gazeSamples: [], asrWordEvents: [],
      foregroundWindow: {
        hwnd: 77, title: 'paper.pdf', className: 'PdfFrame', processId: 7,
        documentUri: 'file:///C:/paper.pdf', documentHash: 'sha256:paper',
      },
    };
  };

  const runtime = new NewtypeRuntime({ permissionMode: 'full_access' });
  await runtime.start();
  const connector = new Layer1RuntimeConnector(runtime, control, {}, background);
  await connector.syncOnce();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.includes('bg:observe'), true);
  assert.equal(calls.includes('bg:documentText'), true, 'PDF text extraction must not block the control pipe');
  assert.equal(calls.includes('control:documentText'), false);

  await connector.close();
  assert.equal(calls.includes('control:close'), true);
  assert.equal(calls.includes('bg:close'), true, 'close() must release the background connection');
  await runtime.stop();
});

test('gaze mapping and placement honor a negative-origin virtual desktop (#106/#116)', async () => {
  const calls: string[] = [];
  const rpc = makeRpc('control', calls);
  const runtime = new NewtypeRuntime({ permissionMode: 'full_access' });
  await runtime.start();
  const connector = new Layer1RuntimeConnector(runtime, rpc);
  connector.setGazeScreenSize(3840, 1080, -1920, 0);
  connector.pushExternalGazeSample({ tsMs: 100, xNorm: 0.25, yNorm: 0.5, confidence: 0.9, sourceSigmaPx: 20 });
  const focused = runtime.observe({ viewMode: 'full' }, 120);
  assert.equal(focused.focus!.gaze?.x, -960);
  assert.equal(focused.focus!.gaze?.y, 540);

  const placed = await chooseWhitespaceRect(
    { x: -1000, y: 10, width: 100, height: 50 },
    { width: 100, height: 40 },
    [],
    { width: 1920, height: 1080, originX: -1920, originY: 0 },
  );
  assert.ok(placed.x >= -1920, `left clamping must respect the negative origin, got ${placed.x}`);
  assert.ok(placed.x + placed.width <= 0, `right clamping must respect origin+width, got ${placed.x + placed.width}`);
  assert.ok(placed.y >= 0 && placed.y + placed.height <= 1080);
  await connector.close();
  await runtime.stop();
});
