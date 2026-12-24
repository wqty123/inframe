import test from 'node:test';
import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import { InframeRuntime } from '../src/bridge.js';
import {
  Layer1RuntimeConnector,
  WindowsLayer1IpcClient,
  buildSpatialInkRoiContext,
  enrichSpatialInkPromptEvent,
  parseMaskContour,
  parseMaskContours,
  spatialInkActivationFromEvent,
  spatialInkRoiAroundAnchor,
  splitSpatialInkActivationEvents,
  type SpatialInkRoiContext,
} from '../src/layer1-client.js';
import type {
  Layer1Rpc,
  NativeObserveRequest,
  NativeObserveResult,
  NativeSegmentPointResult,
} from '../src/native-layer1.js';
import type { MaskContour, Rect, UiEvent } from '../src/types.js';

const VALID_CONTOUR: MaskContour = {
  points: [10, 20, 40, 20, 40, 50, 10, 50],
  areaPixels: 900,
};

const MASK_DESCRIPTOR = {
  name: 'Local\\test', sizeBytes: 64, headerBytes: 64,
  width: 1, height: 1, originX: 0, originY: 0, format: 'mask8', frameSeq: 0,
};

function emptyNative(overrides: Partial<NativeObserveResult> = {}): NativeObserveResult {
  return { tsMs: Date.now(), ocrWords: [], uia: [], hotkeyEvents: [], asrWordEvents: [], ...overrides };
}

function makeRpc(
  observe: (request: NativeObserveRequest) => Promise<NativeObserveResult> | NativeObserveResult,
  overrides: Partial<Layer1Rpc> = {},
): Layer1Rpc {
  return {
    observe: async (request?: NativeObserveRequest) => observe(request ?? {}),
    windowInfo: async (hwnd: number) => ({ hwnd, title: '', className: '', processId: 0 }),
    paint: async () => {},
    prepareAction: async () => 'token',
    previewAction: async () => {},
    commitAction: async () => {},
    rollbackAction: async () => {},
    aiStatus: async () => ({
      onnxLoaded: false, asrEnabled: false, asrRunning: false, visionEnabled: false, bufferedAsrEvents: 0,
    }),
    segmentPoint: async () => ({ width: 1, height: 1, threshold: 0, predictedIou: 0, counts: [0, 1], foregroundPixels: 1 }),
    segmentPointShared: async () => ({ shared: { ...MASK_DESCRIPTOR }, predictedIou: 0, foregroundPixels: 1 }),
    captureRoi: async () => ({ ...MASK_DESCRIPTOR, format: 'bgra8' }),
    detectElements: async () => [],
    shutdown: async () => {},
    close: () => {},
    ...overrides,
  };
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 4; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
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

function promptAnchors(event: UiEvent): Array<Record<string, unknown>> {
  const data = event.data as { anchors?: Array<Record<string, unknown>> } | undefined;
  return data?.anchors ?? [];
}

test('parseMaskContour validates finite even point lists and nonnegative areaPixels', () => {
  assert.deepEqual(parseMaskContour(VALID_CONTOUR), VALID_CONTOUR);
  const parsed = parseMaskContour(VALID_CONTOUR);
  assert.ok(parsed);
  assert.notEqual(parsed, VALID_CONTOUR, 'parser normalizes into a fresh object');
  assert.equal(parseMaskContour({ ...VALID_CONTOUR, points: [10, 20, 40, 20, 40] }), null);
  assert.equal(parseMaskContour({ ...VALID_CONTOUR, points: [10, 20, Number.NaN, 20, 40, 50, 10, 50] }), null);
  assert.equal(parseMaskContour({ ...VALID_CONTOUR, points: [10, 20, Number.POSITIVE_INFINITY, 20, 40, 50, 10, 50] }), null);
  assert.equal(parseMaskContour({ ...VALID_CONTOUR, points: [10, 20] }), null);
  assert.equal(parseMaskContour({ ...VALID_CONTOUR, areaPixels: -1 }), null);
  assert.equal(parseMaskContour({ ...VALID_CONTOUR, areaPixels: Number.NaN }), null);
  assert.equal(parseMaskContour({ ...VALID_CONTOUR, areaPixels: '900' }), null);
  assert.equal(parseMaskContour({ ...VALID_CONTOUR, points: undefined }), null);
  assert.equal(parseMaskContour(null), null);

  const filtered = parseMaskContours([
    VALID_CONTOUR,
    { ...VALID_CONTOUR, areaPixels: -5 },
    { ...VALID_CONTOUR, points: [1, 2, 3] },
    null,
    { points: [1, 2, 3, 4, 5, 6], areaPixels: 0 },
  ]);
  assert.equal(filtered.length, 2);
  assert.deepEqual(filtered[0], VALID_CONTOUR);
  assert.equal(filtered[1]?.areaPixels, 0);
  assert.deepEqual(parseMaskContours(undefined), []);
  assert.deepEqual(parseMaskContours({ not: 'an array' }), []);
});

test('WindowsLayer1IpcClient exposes validated contours from both segment RPCs', async () => {
  const [clientSide, serverSide] = duplexPair();
  const requests: Array<Record<string, unknown>> = [];
  let segmentCalls = 0;
  let buffer = '';
  serverSide.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) break;
      const request = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown> & { id: number; method: string };
      buffer = buffer.slice(newline + 1);
      requests.push(request);
      let result: unknown = { ok: true };
      if (request.method === 'layer1.ai.segment') {
        segmentCalls += 1;
        const mask = { width: 4, height: 3, threshold: 0.5, predictedIou: 0.8, counts: [1, 2, 3], foregroundPixels: 5 };
        result = segmentCalls === 1
          ? { mask, contours: [VALID_CONTOUR, { points: [1, 2, 3], areaPixels: 4 }, { points: [1, 2, 3, 4], areaPixels: -1 }] }
          : { mask };
      } else if (request.method === 'layer1.ai.segmentShared') {
        result = {
          shared: MASK_DESCRIPTOR, predictedIou: 0.75, foregroundPixels: 12,
          bounds: { x: 10, y: 20, width: 30, height: 40 },
          contours: [VALID_CONTOUR, { points: [1, 2, 3], areaPixels: 1 }],
        };
      }
      serverSide.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result })}\n`);
    }
  });
  const client = new WindowsLayer1IpcClient({ connectTransport: () => clientSide, timeoutMs: 1_000 });
  try {
    const first = await client.segmentPoint(100, 200, 0.5, { x: 0, y: 0, width: 64, height: 64 });
    assert.equal(first.width, 4);
    assert.equal(first.counts.length, 3);
    assert.deepEqual(first.contours, [VALID_CONTOUR], 'invalid contours are dropped individually');
    const withoutContours = await client.segmentPoint(100, 200);
    assert.deepEqual(withoutContours.contours, []);

    const shared = await client.segmentPointShared(100, 200);
    assert.equal(shared.predictedIou, 0.75);
    assert.equal(shared.foregroundPixels, 12);
    assert.deepEqual(shared.bounds, { x: 10, y: 20, width: 30, height: 40 });
    assert.deepEqual(shared.contours, [VALID_CONTOUR]);
    assert.equal(requests.filter((request) => request.method === 'layer1.ai.segment').length, 2);
    assert.equal(requests.filter((request) => request.method === 'layer1.ai.segmentShared').length, 1);
  } finally {
    client.close();
  }
});

test('spatialInkActivationFromEvent reads data and top-level fields, and split filters activations', () => {
  const fromData: UiEvent = {
    cardId: 'spatial-ink', action: 'spatialInk.activated',
    data: { event: 'spatialInk.activated', id: 'ink-1', x: 1000, y: 600, tsMs: 17 },
    tsMs: 17,
  };
  assert.deepEqual(spatialInkActivationFromEvent(fromData), { id: 'ink-1', x: 1000, y: 600, tsMs: 17 });

  const topLevel = {
    cardId: 'spatial-ink', action: 'spatialInk.activated', id: 'ink-2', x: 3, y: 4, tsMs: 18,
  } as unknown as UiEvent;
  assert.deepEqual(spatialInkActivationFromEvent(topLevel), { id: 'ink-2', x: 3, y: 4, tsMs: 18 });
  assert.equal(spatialInkActivationFromEvent({ cardId: 'x', action: 'other', tsMs: 1 }), null);
  assert.equal(spatialInkActivationFromEvent({
    cardId: 'spatial-ink', action: 'spatialInk.activated', data: { id: 'bad', x: 'nope', y: 2 }, tsMs: 1,
  }), null);

  const prompt: UiEvent = { cardId: 'spatial-ink', action: 'spatialInkPrompt', data: { anchors: [] }, tsMs: 2 };
  const split = splitSpatialInkActivationEvents([
    fromData,
    prompt,
    topLevel,
    { cardId: 'spatial-ink', action: 'spatialInk.activated', data: { id: 'bad' }, tsMs: 3 },
  ]);
  assert.equal(split.activations.length, 2);
  assert.deepEqual(split.activations.map((activation) => activation.id), ['ink-1', 'ink-2']);
  assert.deepEqual(split.remaining, [prompt]);

  // Page-space anchor -> screen-space ROI uses the virtual origin rather than clamping to 0.
  assert.deepEqual(
    spatialInkRoiAroundAnchor({ x: 920, y: 500 }, 3840, 1080, -1920, 0),
    { x: -1256, y: 244, width: 512, height: 512 },
  );
  assert.deepEqual(
    spatialInkRoiAroundAnchor({ x: 1000, y: 600 }, 1920, 1080),
    { x: 744, y: 344, width: 512, height: 512 },
  );
});

test('enrichSpatialInkPromptEvent attaches ready contexts and preserves host-provided fields', () => {
  const context: SpatialInkRoiContext = {
    roi: { x: 10, y: 20, width: 512, height: 512 },
    warmedTs: 500,
    candidates: [{ id: 'uia:1:a', kind: 'uia.Button', label: 'OK', box: { x: 1, y: 2, width: 3, height: 4 } }],
    ocrWords: [{ text: 'ok', rect: { x: 1, y: 2, width: 3, height: 4 } }],
    hostHwnd: 4242,
    hostBgRgb: [12, 34, 56],
    latencyMs: 12,
  };
  const prompt: UiEvent = {
    cardId: 'spatial-ink', action: 'spatialInkPrompt', tsMs: 600,
    data: {
      anchors: [
        { id: 'ready', text: 'hello', x: 10, y: 20, tsMs: 100 },
        { id: 'ready', text: 'prefilled', x: 10, y: 20, tsMs: 100, hostHwnd: 99, hostBgRgb: [1, 2, 3] },
        { id: 'cold', text: 'leave me', x: 30, y: 40, tsMs: 120 },
      ],
      submitTrigger: 'enter',
      submittedAtMs: 600,
    },
  };
  const enriched = enrichSpatialInkPromptEvent(prompt, (id) => (id === 'ready' ? context : undefined));
  const anchors = promptAnchors(enriched);
  assert.equal(anchors.length, 3);
  assert.equal(anchors[0]?.roiContext, context);
  assert.equal(anchors[0]?.hostHwnd, 4242);
  assert.deepEqual(anchors[0]?.hostBgRgb, [12, 34, 56]);
  assert.equal(anchors[0]?.text, 'hello');
  assert.equal(anchors[1]?.hostHwnd, 99, 'host-provided hostHwnd wins');
  assert.deepEqual(anchors[1]?.hostBgRgb, [1, 2, 3], 'host-provided hostBgRgb wins');
  assert.equal(anchors[2], promptAnchors(prompt)[2], 'cold anchor is left untouched');
  assert.equal(promptAnchors(prompt)[0]?.roiContext, undefined, 'input event is not mutated');
  assert.equal((enriched.data as { submitTrigger?: string }).submitTrigger, 'enter');
  assert.equal((enriched.data as { submittedAtMs?: number }).submittedAtMs, 600);

  const unchanged = enrichSpatialInkPromptEvent(prompt, () => undefined);
  assert.equal(unchanged, prompt, 'no ready contexts returns the original event');
});

test('buildSpatialInkRoiContext caps context lists and derives host bg from the visual sample', () => {
  const uia = Array.from({ length: 20 }, (_, index) => ({
    name: `Node ${index}`, automationId: `node-${index}`, className: 'Button', controlType: 'Button', processId: 1,
    rect: { x: index, y: 0, width: 10, height: 10 }, enabled: true, offscreen: false, children: [],
  }));
  const ocrWords = Array.from({ length: 20 }, (_, index) => ({
    text: `word ${index}`, rect: { x: index, y: 0, width: 10, height: 10 },
  }));
  const roi: Rect = { x: 1, y: 2, width: 512, height: 512 };
  const native = emptyNative({
    uia, ocrWords,
    foregroundWindow: { hwnd: 55, title: 'rim', className: 'PdfFrame', processId: 3 },
    visualSamples: [{
      rect: roi, marginPx: 32, backgroundRgb: [246, 244, 238], marginRgb: [240, 238, 231],
      contrast: 1, marginWhitespaceRatio: 0.8,
    }],
  });
  const context = buildSpatialInkRoiContext(native, roi, 1_000, 1_050);
  assert.equal(context.candidates.length, 16);
  assert.equal(context.ocrWords.length, 16);
  assert.equal(context.ocrWords[0]?.text, 'word 0');
  assert.equal(context.hostHwnd, 55);
  assert.deepEqual(context.hostBgRgb, [246, 244, 238]);
  assert.equal(context.visualSample?.rect.width, 512);
  assert.equal(context.warmedTs, 1_050);
  assert.equal(context.latencyMs, 50);
  assert.deepEqual(context.roi, roi);
  const bare = buildSpatialInkRoiContext(emptyNative(), roi, 1_000, 1_010);
  assert.equal(bare.visualSample, undefined);
  assert.equal(bare.hostBgRgb, undefined);
  assert.equal(bare.hostHwnd, undefined);
  assert.equal(bare.latencyMs, 10);
});
test('spatialInk.activated warms a 512 ROI and spatialInkPrompt anchors get the ready context', async () => {
  const runtime = new InframeRuntime();
  await runtime.start();
  const observeRequests: NativeObserveRequest[] = [];
  const activationTs = Date.now();
  const expectedRoi: Rect = { x: 744, y: 344, width: 512, height: 512 };
  const capture = { frameSeq: 1, timestampQpcUs: 0, width: 1920, height: 1080, dirtyRects: [] };
  const uiaNodes = Array.from({ length: 20 }, (_, index) => ({
    name: `Node ${index}`, automationId: `node-${index}`, className: 'Button', controlType: 'Button', processId: 1,
    rect: { x: 760 + index * 4, y: 400, width: 30, height: 20 }, enabled: true, offscreen: false, children: [],
  }));
  const ocrWords = Array.from({ length: 20 }, (_, index) => ({
    text: `word ${index}`, rect: { x: 760 + index * 4, y: 500, width: 24, height: 12 },
  }));
  const warmNative = emptyNative({
    tsMs: activationTs,
    ocrWords,
    uia: uiaNodes,
    foregroundWindow: { hwnd: 4242, title: 'paper.pdf', className: 'PdfFrame', processId: 7 },
    visualSamples: [{
      rect: expectedRoi, marginPx: 32, backgroundRgb: [246, 244, 238], marginRgb: [240, 238, 231],
      contrast: 3, marginWhitespaceRatio: 0.8,
    }],
  });
  const promptEvent: UiEvent = {
    cardId: 'spatial-ink',
    action: 'spatialInkPrompt',
    data: {
      anchors: [
        { id: 'ink-1', text: 'move this', x: 1000, y: 600, tsMs: activationTs },
        { id: 'ink-cold', text: 'keep me', x: 10, y: 20, tsMs: activationTs },
      ],
      submitTrigger: 'enter',
      submittedAtMs: activationTs + 500,
    },
    tsMs: activationTs + 500,
  };
  let phase: 'activate' | 'prompt' = 'activate';
  const rpc = makeRpc((request) => {
    observeRequests.push(request);
    if (request.roi) return warmNative;
    if (phase === 'prompt') return emptyNative({ tsMs: Date.now(), capture, uiEvents: [promptEvent] });
    return emptyNative({
      tsMs: activationTs,
      capture,
      uiEvents: [{
        cardId: 'spatial-ink',
        action: 'spatialInk.activated',
        event: 'spatialInk.activated',
        data: { event: 'spatialInk.activated', id: 'ink-1', x: 1000, y: 600, tsMs: activationTs },
        tsMs: activationTs,
      }],
    });
  });
  try {
    const connector = new Layer1RuntimeConnector(runtime, rpc);
    await connector.syncOnce(true);
    await flushAsync();
    assert.equal(observeRequests.length, 2, 'activation issues one background ROI observe');
    const warm = observeRequests[1]!;
    assert.equal(warm.includeUia, true);
    assert.equal(warm.includeOcr, true);
    assert.equal(warm.includeCaptureMeta, false);
    assert.equal(warm.uiaDepth, 0);
    assert.equal(warm.maxUiaNodes, 8);
    assert.deepEqual(warm.roi, expectedRoi);
    assert.deepEqual(warm.visualSamples, [{ rect: expectedRoi, marginPx: 32 }]);

    const afterActivation = runtime.observe({}, Date.now());
    assert.equal(afterActivation.uiEvents?.some((event) => event.action === 'spatialInk.activated') ?? false, false);
    assert.equal(afterActivation.uiEvents?.length ?? 0, 0, 'activation events never reach public uiEvents');

    phase = 'prompt';
    await connector.syncOnce(true);
    const observed = runtime.observe({}, Date.now());
    const prompts = observed.uiEvents?.filter((event) => event.action === 'spatialInkPrompt') ?? [];
    assert.equal(prompts.length, 1);
    const anchors = promptAnchors(prompts[0]!);
    assert.equal(anchors.length, 2);
    assert.equal(anchors[0]?.text, 'move this');
    assert.equal(anchors[0]?.x, 1000);
    assert.equal(anchors[0]?.hostHwnd, 4242);
    assert.deepEqual(anchors[0]?.hostBgRgb, [246, 244, 238]);
    const context = anchors[0]?.roiContext as Record<string, unknown> | undefined;
    assert.ok(context, 'ready ROI context is attached to the matching anchor');
    assert.deepEqual(context.roi, expectedRoi);
    assert.equal(typeof context.warmedTs, 'number');
    assert.equal(typeof context.latencyMs, 'number');
    assert.equal((context.candidates as unknown[]).length, 16, 'candidate list is capped at 16');
    assert.equal((context.ocrWords as unknown[]).length, 16, 'OCR list is capped at 16');
    assert.ok(context.visualSample);
    assert.equal(context.hostHwnd, 4242);
    assert.deepEqual(context.hostBgRgb, [246, 244, 238]);
    assert.equal(anchors[1]?.roiContext, undefined);
    assert.equal(anchors[1]?.text, 'keep me');
    assert.equal(promptAnchors(promptEvent)[0]?.roiContext, undefined, 'the original prompt is not mutated');
    await connector.close();
  } finally {
    await runtime.stop();
  }
});

test('spatial ink ROI converts page-space anchors with the virtual-desktop origin', async () => {
  const runtime = new InframeRuntime();
  await runtime.start();
  let round = 0;
  const requests: NativeObserveRequest[] = [];
  const rpc = makeRpc((request) => {
    requests.push(request);
    if (request.roi) return emptyNative({ tsMs: Date.now() });
    round += 1;
    const now = Date.now();
    return emptyNative({
      tsMs: now,
      capture: { frameSeq: round, timestampQpcUs: 0, width: 3840, height: 1080, dirtyRects: [] },
      uiEvents: round === 2 ? [{
        cardId: 'spatial-ink',
        action: 'spatialInk.activated',
        data: { event: 'spatialInk.activated', id: 'ink-neg', x: 920, y: 500, tsMs: now },
        tsMs: now,
      }] : [],
    });
  });
  Object.assign(rpc, {
    monitors: async () => ({
      virtualOriginX: -1920, virtualOriginY: 0, virtualWidth: 3840, virtualHeight: 1080,
      monitors: [{ x: -1920, y: 0, width: 1920, height: 1080, primary: false }],
    }),
  });
  try {
    const connector = new Layer1RuntimeConnector(runtime, rpc);
    await connector.syncOnce(true);
    await flushAsync();
    await connector.syncOnce(true);
    await flushAsync();
    const warm = requests.find((request) => request.roi !== undefined);
    assert.ok(warm, 'activation must issue the background ROI observe');
    // page x=920 + originX(-1920) => screen x=-1000; a 512 ROI centers at -1256 and
    // remains inside the negative-origin virtual desktop instead of clamping to 0.
    assert.deepEqual(warm.roi, { x: -1256, y: 244, width: 512, height: 512 });
    await connector.close();
  } finally {
    await runtime.stop();
  }
});

test('pending ROI warm never blocks submit and missing context keeps anchors intact', async () => {
  const runtime = new InframeRuntime();
  await runtime.start();
  const activationTs = Date.now();
  let resolveWarm!: (native: NativeObserveResult) => void;
  const warmPromise = new Promise<NativeObserveResult>((resolve) => { resolveWarm = resolve; });
  const capture = { frameSeq: 1, timestampQpcUs: 0, width: 1920, height: 1080, dirtyRects: [] };
  let phase: 'activate' | 'prompt' = 'activate';
  const promptEvent: UiEvent = {
    cardId: 'spatial-ink',
    action: 'spatialInkPrompt',
    data: {
      anchors: [{ id: 'ink-1', text: 'wait', x: 100, y: 100, tsMs: activationTs, hostHwnd: 777, hostBgRgb: [9, 8, 7] }],
      submitTrigger: 'enter',
      submittedAtMs: activationTs,
    },
    tsMs: activationTs,
  };
  let warmRequested = false;
  const rpc = makeRpc((request) => {
    if (request.roi) { warmRequested = true; return warmPromise; }
    if (phase === 'prompt') return emptyNative({ tsMs: Date.now(), capture, uiEvents: [promptEvent] });
    return emptyNative({
      tsMs: activationTs,
      capture,
      uiEvents: [{
        cardId: 'spatial-ink', action: 'spatialInk.activated',
        data: { event: 'spatialInk.activated', id: 'ink-1', x: 100, y: 100, tsMs: activationTs },
        tsMs: activationTs,
      }],
    });
  });
  try {
    const connector = new Layer1RuntimeConnector(runtime, rpc);
    await connector.syncOnce(true);
    assert.equal(warmRequested, true);
    phase = 'prompt';
    const timedOut = Symbol('timeout');
    const timeout = new Promise<typeof timedOut>((resolve) => {
      const timer = setTimeout(() => resolve(timedOut), 300);
      timer.unref();
    });
    const result = await Promise.race([connector.syncOnce(true), timeout]);
    assert.notEqual(result, timedOut, 'syncOnce must not await a pending ROI warm');
    const beforePrompt = runtime.observe({}, Date.now()).uiEvents
      ?.find((event) => event.action === 'spatialInkPrompt');
    assert.ok(beforePrompt);
    const beforeAnchor = promptAnchors(beforePrompt)[0]!;
    assert.equal(beforeAnchor.text, 'wait');
    assert.equal(beforeAnchor.roiContext, undefined);
    assert.equal(beforeAnchor.hostHwnd, 777);
    assert.deepEqual(beforeAnchor.hostBgRgb, [9, 8, 7]);

    resolveWarm(emptyNative({
      tsMs: Date.now(),
      foregroundWindow: { hwnd: 4242, title: '', className: '', processId: 0 },
    }));
    await flushAsync();
    await connector.syncOnce(true);
    const prompts = runtime.observe({}, Date.now()).uiEvents
      ?.filter((event) => event.action === 'spatialInkPrompt') ?? [];
    assert.equal(prompts.length, 2);
    const latestAnchor = promptAnchors(prompts.at(-1)!)[0]!;
    assert.ok(latestAnchor.roiContext, 'context attaches once the warm becomes ready');
    assert.equal(latestAnchor.hostHwnd, 777, 'host-provided hostHwnd wins over the warm context');
    assert.deepEqual(latestAnchor.hostBgRgb, [9, 8, 7]);
    const context = latestAnchor.roiContext as Record<string, unknown>;
    assert.equal(context.hostHwnd, 4242);
    await connector.close();
  } finally {
    await runtime.stop();
  }
});

test('deictic segmentation persists validated contours as a segmentation.contours history blob', async () => {
  const runtime = new InframeRuntime();
  await runtime.start();
  const now = Date.now();
  const contours: MaskContour[] = [{ points: [500, 300, 560, 300, 560, 380, 500, 380], areaPixels: 4800 }];
  const mask: NativeSegmentPointResult = {
    width: 4, height: 3, originX: 500, originY: 300, threshold: 0.5, predictedIou: 0.8,
    counts: [1, 2, 3, 2, 6], foregroundPixels: 4, contours: [...contours, { points: [1, 2, 3], areaPixels: -1 } as unknown as MaskContour],
  };
  const rpc = makeRpc(() => emptyNative({
    tsMs: now,
    capture: { frameSeq: 1, timestampQpcUs: 0, width: 1920, height: 1080, dirtyRects: [] },
    pointer: { x: 700, y: 600, tsMs: now },
    asrWordEvents: [{ text: 'this one', kind: 'deictic', startMs: now, endMs: now + 50, isFinal: true }],
  }), {
    segmentPointShared: async () => { throw new Error('shared mask unavailable in this test'); },
    segmentPoint: async () => mask,
  });
  try {
    const connector = new Layer1RuntimeConnector(runtime, rpc);
    await connector.syncOnce(true);
    await flushAsync();
    const blobRefs = runtime.spatialLayerFS.listHistoryBlobs('segmentation.contours');
    assert.equal(blobRefs.entries.length, 1, 'fallback segmentation persists one contours blob');
    const payload = runtime.spatialLayerFS.getHistoryBlob<{
      contours: MaskContour[]; predictedIou: number; foregroundPixels: number; roi: Rect;
    }>(blobRefs.entries[0]!.blobHash);
    assert.ok(payload);
    assert.deepEqual(payload.contours, contours);
    assert.equal(payload.predictedIou, 0.8);
    assert.equal(payload.foregroundPixels, 4);
    assert.deepEqual(payload.roi, { x: 444, y: 344, width: 512, height: 512 });

    const maskRefs = runtime.spatialLayerFS.listHistoryBlobs('segmentation.mask');
    assert.equal(maskRefs.entries.length, 1);
    const maskPayload = runtime.spatialLayerFS.getHistoryBlob<Record<string, unknown>>(maskRefs.entries[0]!.blobHash);
    assert.equal(maskPayload?.contours, undefined, 'mask blob stays RLE-only');
    assert.equal(maskPayload?.width, 4);
    await connector.close();
  } finally {
    await runtime.stop();
  }
});