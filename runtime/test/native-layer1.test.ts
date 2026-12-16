import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import {
  InframeRuntime,
  Layer1RuntimeConnector,
  WindowsLayer1IpcClient,
  layer1SceneCandidates,
  type Layer1Rpc,
  type NativeObserveResult,
} from '../src/index.js';
import type { ActionOp, PaintOp } from '../src/index.js';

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

describe('Windows Layer 1 IPC runtime client', () => {
  it('speaks newline-delimited JSON-RPC and preserves camelCase paint fields', async () => {
    const [clientSide, serverSide] = duplexPair();
    const requests: Array<Record<string, unknown>> = [];
    let buffer = '';
    serverSide.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline < 0) break;
        const request = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown> & { id: number; method: string };
        buffer = buffer.slice(newline + 1);
        requests.push(request);
        if (request.method === 'layer1.observe') {
          serverSide.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: {
            tsMs: 1, ocrWords: [], uia: [], hotkeyEvents: [], gazeSamples: [], asrWordEvents: [],
          } })}\n`);
        } else {
          serverSide.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { ok: true } })}\n`);
        }
      }
    });

    const client = new WindowsLayer1IpcClient({ connectTransport: () => clientSide, timeoutMs: 1_000 });
    await client.paint({
      op: 'upsert', id: 'p', rect: { x: 1, y: 2, width: 3, height: 4 }, kind: 'outline', content: 'x', zIndex: 7, ttlMs: 9, createdAt: 11,
    });
    const observed = await client.observe({ includeUia: true, includeOcr: false });
    assert.equal(observed.tsMs, 1);
    assert.equal(requests.length, 2);
    assert.equal(requests[0]?.method, 'layer1.paint');
    assert.deepEqual((requests[0]?.params as Record<string, unknown>).zIndex, 7);
    assert.deepEqual((requests[0]?.params as Record<string, unknown>).ttlMs, 9);
    client.close();
  });

  it('maps UIA/OCR to zero-scenario candidates and drives reversible remote actions', async () => {
    const native: NativeObserveResult = {
      tsMs: 10,
      capture: { frameSeq: 1, timestampQpcUs: 100, width: 100, height: 100, dirtyRects: [] },
      gazeSamples: [{ tsMs: 9, xNorm: 0.15, yNorm: 0.25, confidence: 0.9, sigmaPx: 20 }],
      asrWordEvents: [{ text: 'this', startMs: 10, endMs: 12, isFinal: true }],
      ocrWords: [{ text: 'Save', rect: { x: 5, y: 6, width: 30, height: 10 } }],
      uia: [{
        name: 'Editor', automationId: 'editor', className: 'Edit', controlType: 'Edit', processId: 42,
        rect: { x: 1, y: 2, width: 100, height: 30 }, enabled: true, offscreen: false,
        children: [{
          name: 'OK', automationId: 'ok', className: 'Button', controlType: 'Button', processId: 42,
          rect: { x: 10, y: 20, width: 30, height: 12 }, enabled: true, offscreen: false, children: [],
        }],
      }],
      hotkeyEvents: [{ key: 'Alt+Space', pressed: true, tsMs: 11 }],
    };
    const candidates = layer1SceneCandidates(native);
    assert.equal(candidates.length, 3);
    assert.equal(candidates[0]?.kind, 'uia.Edit');
    assert.equal(candidates[1]?.label, 'OK');
    assert.equal(candidates[2]?.kind, 'ocr.word');

    const calls: string[] = [];
    const rpc: Layer1Rpc = {
      observe: async () => native,
      paint: async (op: PaintOp) => { calls.push(`paint:${op.op}`); },
      prepareAction: async (op: ActionOp) => { calls.push(`prepare:${op.id}`); return 'token-1'; },
      previewAction: async (token) => { calls.push(`preview:${token}`); },
      commitAction: async (token) => { calls.push(`commit:${token}`); },
      rollbackAction: async (token) => { calls.push(`rollback:${token}`); },
      aiStatus: async () => ({
        onnxLoaded: false, gazeEnabled: false, gazeRunning: false, asrEnabled: false,
        asrRunning: false, visionEnabled: false, cameraIndex: 0, bufferedGazeSamples: 0, bufferedAsrEvents: 0,
      }),
      getGazeCalibration: async () => ({ a: 1, b: 0, tx: 0, c: 0, d: 1, ty: 0 }),
      calibrateGaze: async () => ({ a: 1, b: 0, tx: 0, c: 0, d: 1, ty: 0 }),
      segmentPoint: async () => ({ width: 1, height: 1, threshold: 0, predictedIou: 0, counts: [0, 1], foregroundPixels: 1 }),
      detectElements: async () => [],
      shutdown: async () => {},
      close: () => {},
    };
    const runtime = new InframeRuntime({ permissionMode: 'confirm_writes', onConfirmWrite: () => true });
    await runtime.start();
    const connector = new Layer1RuntimeConnector(runtime, rpc);
    await connector.syncOnce();
    const focus = runtime.observe({ intent: 'press ok' }, 20);
    assert.equal(focus.focus.gaze?.x, 15);
    assert.equal(focus.focus.gaze?.y, 25);
    assert.equal(focus.focus.resolvedCandidate?.label, 'OK');
    assert.equal(focus.focus.deicticRefs.some((ref) => ref.phrase === 'this'), true);
    assert.equal(runtime.recall({ text: 'press ok' }).length, 1);

    await connector.act({
      id: 'move-pointer', kind: 'pointer.move', summary: 'move pointer', payload: { x: 100, y: 100 },
    }, true);
    assert.deepEqual(calls, ['prepare:move-pointer', 'preview:token-1', 'commit:token-1']);
    await runtime.stop();
    assert.deepEqual(calls, ['prepare:move-pointer', 'preview:token-1', 'commit:token-1', 'rollback:token-1']);
  });
});
