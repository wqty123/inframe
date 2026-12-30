import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BoundedLocalSlaObservationRing,
  NewtypeRuntime,
  Layer1RuntimeConnector,
  OBSERVE_RESPONSE_RESERVE_MS,
  SharedMemoryStaleFrameError,
  SHARED_MEMORY_MAGIC,
  SHARED_MEMORY_VERSION,
  SHARED_MEMORY_SEQLOCK_OFFSET,
  SHARED_MEMORY_QPC_TICK_OFFSET,
  SHARED_MEMORY_SOURCE_HWND_OFFSET,
  SHARED_MEMORY_KIND_AND_FLAGS_OFFSET,
  SHARED_MEMORY_METADATA_RESERVED_OFFSET,
  clearSharedMemoryMappingCache,
  openValidatedWindowsSharedMemory,
  setSharedMemoryKernel32ApiForTests,
  startNewtypeMcpHttpServer,
} from '../src/index.js';
import type {
  Kernel32MemoryApi,
  Layer1Rpc,
  LocalSlaObservation,
  NativeCaptureStreamEvent,
  NativeObserveResult,
  NativeSharedMemoryDescriptor,
  PaintOp,
  SlaClock,
} from '../src/index.js';

class AdvancingClock implements SlaClock {
  time = 10_000;
  private nextId = 1;
  readonly timers = new Map<number, { at: number; fn: () => void }>();
  now(): number { return this.time; }
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.set(id, { at: this.time + Math.max(0, ms), fn });
    return id;
  }
  clearTimeout(handle: unknown): void { this.timers.delete(Number(handle)); }
  advance(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      let next: { id: number; at: number; fn: () => void } | undefined;
      for (const [id, timer] of this.timers) {
        if (timer.at <= target && (next === undefined || timer.at < next.at)) next = { id, ...timer };
      }
      if (next === undefined) break;
      this.timers.delete(next.id);
      this.time = Math.max(this.time, next.at);
      next.fn();
    }
    this.time = target;
  }
}

function parseSseJson(text: string): any {
  const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
  assert.ok(dataLine, 'missing SSE data line in ' + text.slice(0, 200));
  return JSON.parse(dataLine.slice('data: '.length));
}

async function postMcp(url: string, body: unknown): Promise<any> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  assert.equal(res.status, 200, text.slice(0, 300));
  return parseSseJson(text);
}

async function callTool(url: string, id: number, name: string, args: unknown): Promise<any> {
  const json = await postMcp(url, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  assert.equal(json.error, undefined, JSON.stringify(json.error));
  assert.equal(json.result?.isError, undefined, JSON.stringify(json.result).slice(0, 500));
  assert.ok(json.result?.structuredContent, 'missing structuredContent: ' + JSON.stringify(json).slice(0, 300));
  return json.result.structuredContent;
}

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(condition(), true, 'condition was not met before the deadline');
}

function emptyNative(extra: Partial<NativeObserveResult> = {}): NativeObserveResult {
  return {
    tsMs: 1,
    ocrWords: [],
    uia: [],
    hotkeyEvents: [],
    gazeSamples: [],
    asrWordEvents: [],
    ...extra,
  } as NativeObserveResult;
}

function makeStubRpc(observe: () => NativeObserveResult, captureRoi?: Layer1Rpc['captureRoi']): Layer1Rpc {
  return {
    observe: async () => observe(),
    windowInfo: async (hwnd: number) => ({ hwnd, title: '', className: '', processId: 0 }),
    paint: async () => {},
    prepareAction: async () => 'token',
    previewAction: async () => {},
    commitAction: async () => {},
    rollbackAction: async () => {},
    aiStatus: async () => ({ onnxLoaded: false, asrEnabled: false, asrRunning: false, visionEnabled: false, bufferedAsrEvents: 0 }),
    segmentPoint: async () => ({ width: 1, height: 1, threshold: 0, predictedIou: 0, counts: [0, 1], foregroundPixels: 1 }),
    segmentPointShared: async () => ({ shared: { name: 'round46-unused-mask', sizeBytes: 64, headerBytes: 64, width: 1, height: 1, originX: 0, originY: 0, format: 'mask8', frameSeq: 0 }, predictedIou: 0, foregroundPixels: 1 }),
    ...(captureRoi ? { captureRoi } : {}),
    detectElements: async () => [],
    shutdown: async () => {},
    close: () => {},
  } as Layer1Rpc;
}

type SharedFixture = { readonly memory: ArrayBuffer; readonly descriptor: NativeSharedMemoryDescriptor };

function buildSharedFixture(options: {
  name: string;
  kindAndFlags: number;
  sourceHwnd?: bigint;
  format?: 'mask8' | 'bgra8';
  width?: number;
  height?: number;
}): SharedFixture {
  const width = options.width ?? 4;
  const height = options.height ?? 2;
  const payloadBytes = width * height;
  const memory = new ArrayBuffer(64 + payloadBytes);
  const dv = new DataView(memory);
  dv.setUint32(0, SHARED_MEMORY_MAGIC, true);
  dv.setUint32(4, SHARED_MEMORY_VERSION, true);
  dv.setUint32(8, width, true);
  dv.setUint32(12, height, true);
  dv.setInt32(16, 0, true);
  dv.setInt32(20, 0, true);
  dv.setUint32(24, payloadBytes, true);
  dv.setBigUint64(28, 1n, true);
  dv.setUint32(SHARED_MEMORY_SEQLOCK_OFFSET, 2, true);
  dv.setBigUint64(SHARED_MEMORY_QPC_TICK_OFFSET, 123n, true);
  dv.setBigUint64(SHARED_MEMORY_SOURCE_HWND_OFFSET, options.sourceHwnd ?? 0n, true);
  dv.setUint32(SHARED_MEMORY_KIND_AND_FLAGS_OFFSET, options.kindAndFlags, true);
  dv.setUint32(SHARED_MEMORY_METADATA_RESERVED_OFFSET, 0, true);
  return {
    memory,
    descriptor: {
      name: options.name,
      sizeBytes: memory.byteLength,
      headerBytes: 64,
      width,
      height,
      originX: 0,
      originY: 0,
      format: options.format ?? 'bgra8',
      frameSeq: 1,
    },
  };
}

function installFakeKernel32(memory: ArrayBuffer): void {
  const api: Kernel32MemoryApi = {
    view: (_address, size) => {
      assert.equal(size, memory.byteLength);
      return memory;
    },
    OpenFileMappingW: () => 1,
    MapViewOfFile: () => 0x4600,
    UnmapViewOfFile: () => 1,
    CloseHandle: () => 1,
  };
  setSharedMemoryKernel32ApiForTests(api);
}

test('round46 ADR-15d expectedKind validates mask8/capture-roi/window-capture metadata bits', async () => {
  clearSharedMemoryMappingCache();
  try {
    const cases = [
      ['window-capture', 1, 'bgra8'],
      ['mask8', 2, 'mask8'],
      ['capture-roi', 4, 'bgra8'],
    ] as const;
    for (const [kind, bit, format] of cases) {
      const fixture = buildSharedFixture({ name: 'round46-kind-' + kind, kindAndFlags: bit, format });
      installFakeKernel32(fixture.memory);
      const view = await openValidatedWindowsSharedMemory(fixture.descriptor, format, kind);
      assert.equal(view.metadata?.kindAndFlags, bit);
      view.close();
      clearSharedMemoryMappingCache();
    }

    const wrong = buildSharedFixture({ name: 'round46-kind-wrong', kindAndFlags: 2, format: 'bgra8' });
    installFakeKernel32(wrong.memory);
    await assert.rejects(
      () => openValidatedWindowsSharedMemory(wrong.descriptor, 'bgra8', 'capture-roi'),
      (error: unknown) => error instanceof SharedMemoryStaleFrameError && error.code === 'STALE_FRAME',
    );

    const zero = buildSharedFixture({ name: 'round46-kind-zero', kindAndFlags: 0, format: 'mask8' });
    installFakeKernel32(zero.memory);
    await assert.rejects(
      () => openValidatedWindowsSharedMemory(zero.descriptor, 'mask8', 'mask8'),
      (error: unknown) => error instanceof SharedMemoryStaleFrameError,
    );

    // The optional contract stays backwards compatible; cached views re-check the bit too.
    const cached = buildSharedFixture({ name: 'round46-kind-cached', kindAndFlags: 2, format: 'mask8' });
    installFakeKernel32(cached.memory);
    const first = await openValidatedWindowsSharedMemory(cached.descriptor, 'mask8');
    first.close();
    await assert.rejects(
      () => openValidatedWindowsSharedMemory(cached.descriptor, 'mask8', 'capture-roi'),
      (error: unknown) => error instanceof SharedMemoryStaleFrameError,
    );
    const second = await openValidatedWindowsSharedMemory(cached.descriptor, 'mask8', 'mask8');
    second.close();
  } finally {
    clearSharedMemoryMappingCache();
    setSharedMemoryKernel32ApiForTests(null);
  }
});

test('round46 ADR-15d captureStreamSummary keeps lastSeq and cumulative kindCounts', async () => {
  let events: NativeCaptureStreamEvent[] = [];
  const rpc = makeStubRpc(() => emptyNative({ streamEvents: events }));
  const runtime = new NewtypeRuntime({ permissionMode: 'full_access' });
  await runtime.start();
  const connector = new Layer1RuntimeConnector(runtime, rpc);
  try {
    assert.deepEqual(connector.captureStreamSummary, { lastSeq: 0, kindCounts: { frame: 0, diff: 0, padding: 0 } });
    const source = { hwnd: 0, kind: 'screen' };
    events = [
      { frame: { frameSeq: 4, source, qpcTicks: [0, 0, 0, 0, 0], bytes: 0 } } as unknown as NativeCaptureStreamEvent,
      { diff: { frameSeq: 6, source, diffRefs: [], bytes: 0 } } as unknown as NativeCaptureStreamEvent,
      { padding: { afterSeq: 6, nextSeq: 9 } } as unknown as NativeCaptureStreamEvent,
    ];
    await connector.syncOnce(false);
    assert.deepEqual(connector.captureStreamSummary, { lastSeq: 9, kindCounts: { frame: 1, diff: 1, padding: 1 } });

    events = [
      { frame: { frameSeq: 11, source, qpcTicks: [0, 0, 0, 0, 0], bytes: 0, priority: 'viewport' } } as unknown as NativeCaptureStreamEvent,
      { frame: { frameSeq: 12, source, qpcTicks: [0, 0, 0, 0, 0], bytes: 0, priority: 'offscreen' } } as unknown as NativeCaptureStreamEvent,
    ];
    await connector.syncOnce(false);
    assert.deepEqual(connector.captureStreamSummary, { lastSeq: 12, kindCounts: { frame: 3, diff: 1, padding: 1 } });

    events = [];
    await connector.syncOnce(false);
    assert.deepEqual(connector.captureStreamSummary, { lastSeq: 12, kindCounts: { frame: 3, diff: 1, padding: 1 } });
  } finally {
    await connector.close();
    await runtime.stop();
  }
});

test('round46 ADR-15d capture-roi metadata.sourceHwnd feeds portal host attribution', async () => {
  clearSharedMemoryMappingCache();
  const sourceHwnd = 0x2222;
  const fixture = buildSharedFixture({ name: 'round46-portal-roi', kindAndFlags: 4, sourceHwnd: BigInt(sourceHwnd), format: 'bgra8' });
  installFakeKernel32(fixture.memory);
  const rpc = makeStubRpc(() => emptyNative(), async () => fixture.descriptor);
  const runtime = new NewtypeRuntime({ permissionMode: 'full_access' });
  await runtime.start();
  const connector = new Layer1RuntimeConnector(runtime, rpc);
  try {
    await connector.paint({
      op: 'upsert',
      id: 'round46:portal-metadata',
      rect: { x: 100, y: 120, width: 40, height: 20 },
      kind: 'image_patch',
      content: '',
      semantics: { role: 'portal', sourceRect: { x: 10, y: 20, width: 4, height: 2 }, parameters: { refreshMs: 100 } },
    });
    await connector.syncOnce(false);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    const portal = runtime.overlay.get('round46:portal-metadata');
    assert.equal(portal?.image?.format, 'bgra8');
    assert.equal(portal?.semantics?.sourceHostKey, 'hwnd:' + sourceHwnd);
    assert.equal((runtime as any).spatialHwndByHostKey.get('hwnd:' + sourceHwnd), sourceHwnd);
  } finally {
    await connector.close();
    await runtime.stop();
    clearSharedMemoryMappingCache();
    setSharedMemoryKernel32ApiForTests(null);
  }
});

test('round46 ADR-15a legacy paint sink deadline falls back to raw paintFast and leaves the sink in background', async () => {
  const clock = new AdvancingClock();
  const runtime = new NewtypeRuntime({ permissionMode: 'full_access', slaBudget: { clock, hardSlaMs: 100 } });
  await runtime.start();
  const observations: LocalSlaObservation[] = [];
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map((part) => String(part)).join(' ')); };
  let sinkCalls = 0;
  let resolveSink: (value: PaintOp | void) => void = () => {};
  const pendingSink = new Promise<PaintOp | void>((resolve) => { resolveSink = resolve; });
  const handle = await startNewtypeMcpHttpServer(runtime, {
    onLocalSlaObservation: (observation) => observations.push(observation),
    paintSink: () => { sinkCalls += 1; return pendingSink; },
  });
  const rawOp = {
    op: 'upsert',
    id: 'round46-legacy-timeout',
    kind: 'text',
    rect: { x: 0, y: 0, width: 10, height: 10 },
    content: 'raw',
  };
  try {
    const pendingResponse = callTool(handle.url, 1, 'newtype.paint', { op: rawOp });
    await waitFor(() => sinkCalls === 1);
    assert.ok(clock.timers.size >= 1, 'the legacy sink deadline timer must be armed');
    clock.advance(100);
    const ack = await Promise.race([
      pendingResponse,
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('paint ack hung after legacy sink timeout')), 1000)),
    ]);
    assert.equal(ack.ok, true);
    assert.equal(ack.id, 'round46-legacy-timeout');
    assert.equal(ack.activeCount, 1);
    assert.equal(runtime.overlay.get('round46-legacy-timeout')?.content, 'raw');
    assert.equal(sinkCalls, 1);
    await waitFor(() => observations.length === 1);
    assert.equal(observations[0]!.tool, 'newtype.paint');
    assert.equal(observations[0]!.legacyPaintSinkTimedOut, true);
    assert.equal(observations[0]!.elapsedMs, 100);
    assert.equal(observations[0]!.withinHardSla, false);
    assert.ok(warnings.some((line) => line.includes('legacy paint sink')), JSON.stringify(warnings));

    // A late sink result must not overwrite or reapply the raw fallback ack.
    resolveSink({ ...rawOp, content: 'late-adapted' } as PaintOp);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(runtime.overlay.get('round46-legacy-timeout')?.content, 'raw');
    assert.equal(sinkCalls, 1);
    assert.equal(clock.timers.size, 0);
  } finally {
    console.warn = originalWarn;
    resolveSink(undefined);
    await handle.close();
    await runtime.stop();
  }
});

test('round46 ADR-15b observe wait clamps to remaining hard SLA minus OBSERVE_RESPONSE_RESERVE_MS', async () => {
  assert.equal(OBSERVE_RESPONSE_RESERVE_MS, 250);
  const clock = new AdvancingClock();
  const runtime = new NewtypeRuntime({ permissionMode: 'full_access', slaBudget: { clock, hardSlaMs: 1000 } });
  await runtime.start();
  const waits: number[] = [];
  runtime.waitForVoiceEvent = async (_afterSeq, timeoutMs) => { waits.push(timeoutMs); return false; };
  const handle = await startNewtypeMcpHttpServer(runtime, {});
  try {
    await callTool(handle.url, 1, 'newtype.observe', { waitForVoiceMs: 5000 });
    assert.deepEqual(waits, [1000 - OBSERVE_RESPONSE_RESERVE_MS]);
  } finally {
    await handle.close();
    await runtime.stop();
  }
});

test('round46 ADR-15c recall is non-preemptible and a timeout still lands in the Round39 ring', async () => {
  const clock = new AdvancingClock();
  const runtime = new NewtypeRuntime({ permissionMode: 'full_access', slaBudget: { clock, hardSlaMs: 5 } });
  await runtime.start();
  const ring = new BoundedLocalSlaObservationRing<LocalSlaObservation>(32);
  const handle = await startNewtypeMcpHttpServer(runtime, {
    onLocalSlaObservation: (observation) => ring.push(observation),
  });
  const originalRecall = runtime.recall;
  let timersDuringRecall = -1;
  try {
    runtime.recall = ((query?: unknown) => {
      // The callback runs in the synchronous stack: an event-loop timer cannot fire
      // here, so the only honest contract is measure + record rather than race.
      timersDuringRecall = clock.timers.size;
      const entries = originalRecall.call(runtime, query as never);
      clock.advance(100);
      return entries;
    }) as typeof runtime.recall;
    const recalled = await callTool(handle.url, 1, 'newtype.recall', { limit: 5 });
    assert.deepEqual(Object.keys(recalled), ['entries']);
    assert.equal(timersDuringRecall, 0, 'recall must not install a fake withDeadline/race timer');
    assert.equal(ring.length, 1);
    const observation = ring.snapshot()[0]!;
    assert.equal(observation.tool, 'newtype.recall');
    assert.equal(observation.elapsedMs, 100);
    assert.equal(observation.hardSlaMs, 5);
    assert.equal(observation.withinHardSla, false);
  } finally {
    runtime.recall = originalRecall;
    await handle.close();
    await runtime.stop();
  }
});

test('round46 ADR-15 observe digest gate: no-sinceRev skips full field hashing while sinceRev baseline stays exact', async () => {
  const runtime = new NewtypeRuntime({ permissionMode: 'full_access' });
  await runtime.start();
  try {
    const base = runtime.observe({ viewMode: 'full' }, 1000);
    let digestCalls = 0;
    const internals = runtime as any;
    const originalDigest = internals.observeFieldDigest.bind(runtime);
    internals.observeFieldDigest = (name: string, value: unknown) => { digestCalls += 1; return originalDigest(name, value); };
    const repeated = runtime.observe({ viewMode: 'full' }, 1001);
    assert.equal(digestCalls, 0, 'no-sinceRev repeated observe must not recompute all field digests');
    assert.equal(repeated.rev, base.rev);

    runtime.ingestUiEvents([{ cardId: 'round46-card', action: 'quiz_submit', selectedIds: ['a'], tsMs: 1002 }]);
    const skipped = runtime.observe({ viewMode: 'full' }, 1003);
    assert.equal(digestCalls, 0, 'changed no-sinceRev observe still avoids field digest hashing');
    assert.ok(skipped.rev > base.rev, 'stateRev still advances on the skipped no-sinceRev observe');
    assert.equal(skipped.uiEvents?.length, 1);

    const delta = runtime.observe({ viewMode: 'full', sinceRev: base.rev }, 1004);
    assert.ok(delta.rev > base.rev);
    assert.equal(delta.uiEvents?.length, 1);
    assert.equal('activeOverlays' in delta, false);
    assert.ok(digestCalls > 0, 'the first sinceRev subscriber reconciles digests');
    const quiet = runtime.observe({ viewMode: 'full', sinceRev: delta.rev }, 1005);
    assert.deepEqual(Object.keys(quiet).sort(), ['rev', 'ts', 'viewMode']);
    assert.equal(quiet.rev, delta.rev);

    // Once a sinceRev subscriber exists, even a full no-sinceRev observe keeps
    // the original every-observe stateRev semantics.
    runtime.ingestUiEvents([{ cardId: 'round46-card', action: 'quiz_submit', selectedIds: ['b'], tsMs: 1006 }]);
    const fullAfterSubscriber = runtime.observe({ viewMode: 'full' }, 1007);
    assert.ok(fullAfterSubscriber.rev > delta.rev);
    assert.equal(fullAfterSubscriber.uiEvents?.length, 2);
  } finally {
    await runtime.stop();
  }
});
