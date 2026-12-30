
describe('whitespace-aware annotation placement', () => {
  it('prefers blank margins over covering text content', async () => {
    const anchor = { x: 400, y: 300, width: 100, height: 60 };
    const size = { width: 160, height: 44 };
    const screen = { width: 1920, height: 1080 };
    // Dense content below the anchor; blank space to the right.
    const content = [
      { x: 340, y: 370, width: 220, height: 80 },
      { x: 340, y: 230, width: 220, height: 60 },
      { x: 200, y: 280, width: 190, height: 100 },
    ];
    const rect = await chooseWhitespaceRect(anchor, size, content, screen);
    // Right side (x >= 508) has no overlapping content.
    assert.equal(rect.x >= anchor.x + anchor.width, true);
    for (const box of content) {
      const overlapW = Math.min(rect.x + rect.width, box.x + box.width) - Math.max(rect.x, box.x);
      const overlapH = Math.min(rect.y + rect.height, box.y + box.height) - Math.max(rect.y, box.y);
      assert.equal(overlapW > 0 && overlapH > 0, false);
    }
  });

  it('clamps placements inside the physical screen', async () => {
    const rect = await chooseWhitespaceRect(
      { x: 1800, y: 1000, width: 100, height: 60 },
      { width: 160, height: 44 }, [],
      { width: 1920, height: 1080 },
    );
    assert.equal(rect.x + rect.width <= 1920, true);
    assert.equal(rect.y + rect.height <= 1080, true);
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import {
  NewtypeRuntime,
  Layer1RuntimeConnector,
  WindowsLayer1IpcClient,
  adaptiveOverlayStyle,
  chooseWhitespaceRect,
  inferStableHostKey,
  layer1SceneCandidates,
  SHARED_MEMORY_KIND_AND_FLAGS_OFFSET,
  SHARED_MEMORY_MAGIC,
  SHARED_MEMORY_SEQLOCK_OFFSET,
  SHARED_MEMORY_VERSION,
  clearSharedMemoryMappingCache,
  setSharedMemoryKernel32ApiForTests,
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

  it('rejects degenerate trackProcess registrations before touching IPC', async () => {
    const client = new WindowsLayer1IpcClient({
      connectTransport: () => {
        throw new Error('transport must not be used for invalid registrations');
      },
    });
    await assert.rejects(client.trackProcess(process.pid), /runtime process itself/);
    for (const pid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 0x1_0000_0000]) {
      await assert.rejects(client.trackProcess(pid), /positive uint32 pid/);
    }
  });

  it('maps UIA/OCR to zero-scenario candidates and drives reversible remote actions', async () => {
    const native: NativeObserveResult = {
      tsMs: 10,
      capture: { frameSeq: 1, timestampQpcUs: 100, width: 100, height: 100, dirtyRects: [] },
      gazeSamples: [{ tsMs: 9, xNorm: 0.15, yNorm: 0.25, confidence: 0.9, sigmaPx: 20 }],
      asrWordEvents: [
        { text: 'this', kind: 'deictic', startMs: 10, endMs: 12, isFinal: true },
        { text: 'I do not understand this', kind: 'transcript', startMs: 2, endMs: 18, isFinal: true, emittedTsMs: 19, endToEmitMs: 1 },
      ],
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
      windowInfo: async (hwnd: number) => ({ hwnd, title: '', className: '', processId: 0 }),
      paint: async (op: PaintOp) => { calls.push(`paint:${op.op}`); },
      prepareAction: async (op: ActionOp) => { calls.push(`prepare:${op.id}`); return 'token-1'; },
      previewAction: async (token) => { calls.push(`preview:${token}`); },
      commitAction: async (token) => { calls.push(`commit:${token}`); },
      rollbackAction: async (token) => { calls.push(`rollback:${token}`); },
      aiStatus: async () => ({
        onnxLoaded: false, asrEnabled: false,
        asrRunning: false, visionEnabled: false, bufferedAsrEvents: 0,
      }),
      segmentPoint: async () => ({ width: 1, height: 1, threshold: 0, predictedIou: 0, counts: [0, 1], foregroundPixels: 1 }),
      segmentPointShared: async () => ({
        shared: { name: 'Local\\test', sizeBytes: 64, headerBytes: 64, width: 1, height: 1, originX: 0, originY: 0, format: 'mask8', frameSeq: 0 },
        predictedIou: 0,
        foregroundPixels: 1,
      }),
      captureRoi: async () => ({ name: 'Local\\test', sizeBytes: 64, headerBytes: 64, width: 1, height: 1, originX: 0, originY: 0, format: 'bgra8', frameSeq: 0 }),
      detectElements: async () => [],
      shutdown: async () => {},
      close: () => {},
    };
    const runtime = new NewtypeRuntime({ permissionMode: 'confirm_writes', onConfirmWrite: () => true });
    await runtime.start();
    const connector = new Layer1RuntimeConnector(runtime, rpc);
    // Gaze enters through the EyeTrax sidecar path (daemon gaze removed per issue #65);
    // the sidecar reports the screen size independently of any capture.
    connector.setGazeScreenSize(100, 100);
    connector.pushExternalGazeSample({ tsMs: 9, xNorm: 0.15, yNorm: 0.25, confidence: 0.9, sourceSigmaPx: 20 });
    await connector.syncOnce();
    const focus = runtime.observe({ intent: 'press ok', viewMode: 'full' }, 20);
    const frame = focus.focus!;
    assert.equal(frame.gaze?.x, 15);
    assert.equal(frame.gaze?.y, 25);
    assert.equal(frame.resolvedCandidate?.label, 'OK');
    assert.equal(frame.deicticRefs.some((ref) => ref.phrase === 'this'), true);
    assert.equal(frame.deicticRefs.find((ref) => ref.phrase === 'this')?.spokenTs, 10);
    assert.equal(frame.deicticRefs.some((ref) => ref.phrase === 'I do not understand this'), false);
    assert.equal(focus.latestUtterance?.text, 'I do not understand this');
    assert.equal(focus.voiceEvents?.length, 2);
    assert.equal(runtime.recall({ text: 'press ok' }).length, 1);

    await connector.act({
      id: 'move-pointer', kind: 'pointer.move', summary: 'move pointer', payload: { x: 100, y: 100 },
    }, true);
    // Voice events paint transient L0 glints before any model work; assert the executor
    // lifecycle independently of how many local glint frames were emitted.
    assert.deepEqual(calls.filter((call) => !call.startsWith('paint:')), ['prepare:move-pointer', 'preview:token-1', 'commit:token-1']);
    assert.equal(calls.some((call) => call === 'paint:upsert'), true);
    await runtime.stop();
    assert.deepEqual(calls.filter((call) => !call.startsWith('paint:')), ['prepare:move-pointer', 'preview:token-1', 'commit:token-1', 'rollback:token-1']);
  });


  it('directly manipulates a live slider ephemerally and commits once on release', async () => {
    let pointer: { x: number; y: number; tsMs: number; leftDown: boolean } | undefined;
    const paintOps: PaintOp[] = [];
    const captureRois: unknown[] = [];
    const rpc: Layer1Rpc = {
      observe: async () => ({
        tsMs: pointer?.tsMs ?? 1,
        ocrWords: [], uia: [], hotkeyEvents: [], gazeSamples: [], asrWordEvents: [],
        ...(pointer ? { pointer } : {}),
      }),
      windowInfo: async (hwnd: number) => ({ hwnd, title: '', className: '', processId: 0 }),
      paint: async (op: PaintOp) => { paintOps.push(op); },
      prepareAction: async () => 'token',
      previewAction: async () => {},
      commitAction: async () => {},
      rollbackAction: async () => {},
      aiStatus: async () => ({
        onnxLoaded: false, asrEnabled: false,
        asrRunning: false, visionEnabled: false, bufferedAsrEvents: 0,
      }),
      segmentPoint: async () => ({ width: 1, height: 1, threshold: 0, predictedIou: 0, counts: [0, 1], foregroundPixels: 1 }),
      segmentPointShared: async () => ({
        shared: { name: 'Local\test', sizeBytes: 64, headerBytes: 64, width: 1, height: 1, originX: 0, originY: 0, format: 'mask8', frameSeq: 0 },
        predictedIou: 0,
        foregroundPixels: 1,
      }),
      captureRoi: async (roi) => { captureRois.push(roi); return { name: 'Local\test', sizeBytes: 64, headerBytes: 64, width: 1, height: 1, originX: 0, originY: 0, format: 'bgra8', frameSeq: 1 }; },
      detectElements: async () => [],
      shutdown: async () => {},
      close: () => {},
    };
    const runtime = new NewtypeRuntime({ permissionMode: 'full_access' });
    await runtime.start();
    const connector = new Layer1RuntimeConnector(runtime, rpc);
    await connector.paint({
      op: 'upsert', id: 'volume', rect: { x: 100, y: 100, width: 100, height: 40 }, kind: 'callout', content: 'volume',
      semantics: { role: 'live_surface', interaction: 'slider', parameters: { min: 0, max: 1, value: 0 } },
    });
    pointer = { x: 120, y: 120, tsMs: 100, leftDown: true };
    await connector.syncOnce();
    pointer = { x: 160, y: 120, tsMs: 180, leftDown: true };
    await connector.syncOnce();
    const transient = runtime.overlay.get('volume');
    assert.equal(transient?.semantics?.parameters?.value, 0.6);
    const durableDuringDrag = runtime.spatialLayerFS.status('screen')?.entries.find((entry) => entry.entryId === 'volume');
    assert.equal(durableDuringDrag?.op.op === 'upsert' && durableDuringDrag.op.semantics?.parameters?.value, 0);

    pointer = { x: 160, y: 120, tsMs: 240, leftDown: false };
    await connector.syncOnce();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(runtime.overlay.get('volume')?.semantics?.parameters?.value, 0.6);
    const durableAfterRelease = runtime.spatialLayerFS.status('screen')?.entries.find((entry) => entry.entryId === 'volume');
    assert.equal(durableAfterRelease?.op.op === 'upsert' && durableAfterRelease.op.semantics?.parameters?.value, 0.6);

    const portalMemory = new ArrayBuffer(64);
    const portalDv = new DataView(portalMemory);
    portalDv.setUint32(0, SHARED_MEMORY_MAGIC, true);
    portalDv.setUint32(4, SHARED_MEMORY_VERSION, true);
    portalDv.setUint32(8, 1, true);
    portalDv.setUint32(12, 1, true);
    portalDv.setUint32(24, 0, true);
    portalDv.setBigUint64(28, 1n, true);
    portalDv.setUint32(SHARED_MEMORY_SEQLOCK_OFFSET, 2, true);
    portalDv.setUint32(SHARED_MEMORY_KIND_AND_FLAGS_OFFSET, 4, true);
    clearSharedMemoryMappingCache();
    setSharedMemoryKernel32ApiForTests({
      view: (_address, size) => { assert.equal(size, portalMemory.byteLength); return portalMemory; },
      OpenFileMappingW: () => 1,
      MapViewOfFile: () => 0x3900,
      UnmapViewOfFile: () => 1,
      CloseHandle: () => 1,
    });
    try {
      await connector.paint({
        op: 'upsert', id: 'portal', rect: { x: 300, y: 100, width: 20, height: 20 }, kind: 'image_patch', content: 'portal',
        semantics: { role: 'portal', sourceRect: { x: 10, y: 10, width: 20, height: 20 } },
      });
      const entriesBeforeRefresh = runtime.spatialLayerFS.status('screen')?.entries.length ?? 0;
      pointer = undefined;
      await connector.syncOnce();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(captureRois.at(-1), { x: 10, y: 10, width: 20, height: 20 });
      assert.equal(runtime.overlay.get('portal')?.image?.format, 'bgra8');
      assert.equal(runtime.spatialLayerFS.status('screen')?.entries.length, entriesBeforeRefresh);
    } finally {
      clearSharedMemoryMappingCache();
      setSharedMemoryKernel32ApiForTests(null);
    }
    await runtime.stop();
  });

});


describe('stable spatial host identity', () => {
  it('derives reopen-stable host keys from UIA window metadata and enriches anchors', async () => {
    const hwnd = 4242;
    const native: NativeObserveResult = {
      tsMs: 1,
      gazeSamples: [], asrWordEvents: [], ocrWords: [], hotkeyEvents: [],
      uia: [{
        name: '* paper.pdf - PDF Reader', automationId: '', className: 'PdfFrame', controlType: 'Window', processId: 7,
        nativeWindowHandle: hwnd,
        rect: { x: 10, y: 10, width: 800, height: 600 }, enabled: true, offscreen: false, children: [],
      }],
    };
    assert.equal(
      inferStableHostKey(native.uia[0]!),
      'uia-host:PdfFrame:paper.pdf - PDF Reader',
    );
    let painted: PaintOp | undefined;
    const rpc: Layer1Rpc = {
      observe: async () => native,
      windowInfo: async (hwnd: number) => ({ hwnd, title: '* paper.pdf - PDF Reader', className: 'PdfFrame', processId: 7, clientWidth: 1000, clientHeight: 500, documentHash: 'sha256:paper', scrollYRatio: 0.42 }),
      paint: async (op: PaintOp) => { painted = op; },
      prepareAction: async () => 'token', previewAction: async () => {}, commitAction: async () => {}, rollbackAction: async () => {},
      aiStatus: async () => ({
        onnxLoaded: false, asrEnabled: false,
        asrRunning: false, visionEnabled: false, bufferedAsrEvents: 0,
      }),
      segmentPoint: async () => ({ width: 1, height: 1, threshold: 0, predictedIou: 0, counts: [0, 1], foregroundPixels: 1 }),
      segmentPointShared: async () => ({
        shared: { name: 'Local\test', sizeBytes: 64, headerBytes: 64, width: 1, height: 1, originX: 0, originY: 0, format: 'mask8', frameSeq: 0 },
        predictedIou: 0, foregroundPixels: 1,
      }),
      captureRoi: async () => ({ name: 'Local\test', sizeBytes: 64, headerBytes: 64, width: 1, height: 1, originX: 0, originY: 0, format: 'bgra8', frameSeq: 0 }),
      detectElements: async () => [], shutdown: async () => {}, close: () => {},
    };
    const runtime = new NewtypeRuntime();
    await runtime.start();
    try {
      const connector = new Layer1RuntimeConnector(runtime, rpc);
      await connector.syncOnce(false);
      await connector.paint({
        op: 'upsert', id: 'note', rect: { x: 0, y: 0, width: 10, height: 10 }, kind: 'callout', content: 'note',
        anchor: { hwnd, rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 }, coordinateSpace: 'clientNormalized' },
      });
      assert.equal(painted?.op === 'upsert' && painted.anchor?.documentHash, 'sha256:paper');
      assert.equal(painted?.op === 'upsert' && painted.anchor?.hostKey, undefined);
      assert.equal(painted?.op === 'upsert' && painted.anchor?.scrollYRatio, 0.42);

      const current = runtime.overlay.get('note');
      assert.equal(current?.op, 'upsert');
      if (current?.op === 'upsert') {
        await connector.paint({
          ...current,
          rect: { x: current.rect.x + 20, y: current.rect.y + 15, width: current.rect.width + 10, height: current.rect.height + 5 },
        });
      }
      const movedAnchor = painted?.op === 'upsert' ? painted.anchor?.rect : undefined;
      assert.ok(movedAnchor);
      assert.ok(Math.abs(movedAnchor.x - 0.12) < 1e-9);
      assert.ok(Math.abs(movedAnchor.y - 0.13) < 1e-9);
      assert.ok(Math.abs(movedAnchor.width - 0.21) < 1e-9);
      assert.ok(Math.abs(movedAnchor.height - 0.11) < 1e-9);
    } finally {
      await runtime.stop();
    }
  });

  it('auto-mounts a committed semantic host and rebinds reopened window handles', async () => {
    const hostKey = 'hash:sha256:reopen';
    const oldHwnd = 111;
    const newHwnd = 222;
    const native: NativeObserveResult = {
      tsMs: 1,
      gazeSamples: [], asrWordEvents: [], ocrWords: [], hotkeyEvents: [], uia: [],
      foregroundWindow: { hwnd: newHwnd, title: 'reopen.pdf - PDF Reader', className: 'PdfFrame', processId: 7, documentHash: 'sha256:reopen' },
    };
    const rpc: Layer1Rpc = {
      observe: async () => native,
      windowInfo: async (hwnd: number) => ({ hwnd, title: '', className: '', processId: 0 }),
      paint: async () => {},
      prepareAction: async () => 'token', previewAction: async () => {}, commitAction: async () => {}, rollbackAction: async () => {},
      aiStatus: async () => ({
        onnxLoaded: false, asrEnabled: false,
        asrRunning: false, visionEnabled: false, bufferedAsrEvents: 0,
      }),
      segmentPoint: async () => ({ width: 1, height: 1, threshold: 0, predictedIou: 0, counts: [0, 1], foregroundPixels: 1 }),
      segmentPointShared: async () => ({
        shared: { name: 'Local\test', sizeBytes: 64, headerBytes: 64, width: 1, height: 1, originX: 0, originY: 0, format: 'mask8', frameSeq: 0 },
        predictedIou: 0, foregroundPixels: 1,
      }),
      captureRoi: async () => ({ name: 'Local\test', sizeBytes: 64, headerBytes: 64, width: 1, height: 1, originX: 0, originY: 0, format: 'bgra8', frameSeq: 0 }),
      detectElements: async () => [], shutdown: async () => {}, close: () => {},
    };
    const runtime = new NewtypeRuntime();
    await runtime.start();
    try {
      const op: PaintOp = {
        op: 'upsert', id: 'reopen-note', rect: { x: 0, y: 0, width: 10, height: 10 }, kind: 'callout', content: 'persisted',
        anchor: { hwnd: oldHwnd, rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 }, coordinateSpace: 'clientNormalized', hostKey },
      };
      runtime.spatialLayerFS.apply({ hostKey, hwnd: oldHwnd }, op, 'main', 100);
      runtime.spatialLayerFS.commit(hostKey, 'main', 'base', 110);
      const connector = new Layer1RuntimeConnector(runtime, rpc);
      await connector.syncOnce(false);
      const restored = runtime.overlay.listActive().find((entry) => entry.id === 'reopen-note');
      assert.equal(restored?.anchor?.hwnd, newHwnd);
      assert.equal(restored?.anchor?.hostKey, hostKey);
    } finally {
      await runtime.stop();
    }
  });
});

describe('issue #37 local fast-path behavior', () => {
  it('warms a 512px local ROI after gaze dwell and exposes gaze pronouns', async () => {
    const observeRequests: Array<Record<string, unknown>> = [];
    const now = Date.now();
    const native: NativeObserveResult = {
      tsMs: now,
      capture: { frameSeq: 1, timestampQpcUs: 100, width: 1920, height: 1080, dirtyRects: [] },
      asrWordEvents: [],
      ocrWords: [{ text: 'Figure', rect: { x: 450, y: 240, width: 60, height: 20 } }],
      uia: [{
        name: 'Chart', automationId: 'chart', className: 'Image', controlType: 'Image', processId: 1,
        rect: { x: 430, y: 220, width: 100, height: 80 }, enabled: true, offscreen: false, children: [],
      }],
      hotkeyEvents: [],
    };
    const rpc: Layer1Rpc = {
      observe: async (request = {}) => {
        observeRequests.push(request as Record<string, unknown>);
        return native;
      },
      windowInfo: async (hwnd: number) => ({ hwnd, title: '', className: '', processId: 0 }),
      paint: async () => {},
      prepareAction: async () => 'token',
      previewAction: async () => {},
      commitAction: async () => {},
      rollbackAction: async () => {},
      aiStatus: async () => ({
        onnxLoaded: false, asrEnabled: false,
        asrRunning: false, visionEnabled: false, bufferedAsrEvents: 0,
      }),
      segmentPoint: async () => ({ width: 1, height: 1, threshold: 0, predictedIou: 0, counts: [0, 1], foregroundPixels: 1 }),
      segmentPointShared: async () => ({
        shared: { name: 'Local\\test', sizeBytes: 64, headerBytes: 64, width: 1, height: 1, originX: 0, originY: 0, format: 'mask8', frameSeq: 0 },
        predictedIou: 0,
        foregroundPixels: 1,
        bounds: { x: 430, y: 220, width: 100, height: 80 },
      }),
      captureRoi: async () => ({ name: 'Local\\test', sizeBytes: 64, headerBytes: 64, width: 1, height: 1, originX: 0, originY: 0, format: 'bgra8', frameSeq: 0 }),
      detectElements: async () => [],
      shutdown: async () => {},
      close: () => {},
    };
    const runtime = new NewtypeRuntime();
    await runtime.start();
    try {
      const connector = new Layer1RuntimeConnector(runtime, rpc);
      await connector.syncOnce(true);
      // Gaze now enters through the EyeTrax sidecar path (daemon gaze was removed per issue #65).
      for (let i = 0; i < 8; i++) {
        connector.pushExternalGazeSample({
          tsMs: now - 200 + i * 30, xNorm: 0.25, yNorm: 0.25, confidence: 0.9, sourceSigmaPx: 20,
        });
      }
      await connector.syncOnce(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(observeRequests.length >= 2, true);
      const warm = observeRequests.at(-1)!;
      assert.equal(warm.includeCaptureMeta, false);
      assert.deepEqual(warm.roi, { x: 224, y: 14, width: 512, height: 512 });
      const observed = runtime.observe({ viewMode: 'full' }, now + 100);
      assert.equal(observed.speculativeContext?.source, 'local_zero_token');
      assert.equal(observed.speculativeContext?.candidates.some((candidate) => candidate.label === 'Chart'), true);
      assert.equal(observed.gazePronouns?.[0]?.pronoun, '$1');
      assert.equal(observed.gazePronouns?.[0]?.label, 'Chart');
    } finally {
      await runtime.stop();
    }
  });

  it('keeps L0 glints out of durable Spatial LayerFS workspaces', async () => {
    const runtime = new NewtypeRuntime();
    await runtime.start();
    try {
      runtime.paint({
        op: 'upsert', id: 'l0:focus', rect: { x: 1, y: 1, width: 10, height: 10 }, kind: 'glint', content: '', ttlMs: 100,
      }, 1000);
      assert.equal(runtime.spatialLayerFS.status('screen'), undefined);
    } finally {
      await runtime.stop();
    }
  });
});


describe('adaptiveOverlayStyle', () => {
  it('preserves paper hue while choosing contrasting ink', () => {
    const sepia = adaptiveOverlayStyle([240, 220, 180]);
    assert.equal(sepia.backgroundRgb[0] > sepia.backgroundRgb[1] && sepia.backgroundRgb[1] > sepia.backgroundRgb[2], true);
    assert.equal(Math.max(...sepia.textRgb) < 100, true);

    const navy = adaptiveOverlayStyle([10, 20, 40]);
    assert.equal(navy.backgroundRgb[2] > navy.backgroundRgb[0], true);
    assert.equal(Math.min(...navy.textRgb) > 200, true);
  });
});
