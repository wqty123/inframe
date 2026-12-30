import test from 'node:test';
import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import {
  BoundedLocalSlaObservationRing,
  InframeRuntime,
  LOCAL_OP_SLA_MS,
  LOCAL_SLA_OBSERVATION_RING_CAPACITY,
  UNIVERSAL_MCP_TOOL_NAMES,
  startInframeMcpHttpServer,
  startLayer1McpRuntime,
  withDeadline,
} from '../src/index.js';
import type { LocalSlaObservation, SlaClock } from '../src/index.js';

/** Deterministic clock whose timers fire only when advance() reaches them. */
class AdvancingClock implements SlaClock {
  time = 10_000;
  nowCalls = 0;
  private nextId = 1;
  readonly timers = new Map<number, { at: number; fn: () => void }>();
  readonly clearedTimers: number[] = [];

  now(): number {
    this.nowCalls += 1;
    return this.time;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.set(id, { at: this.time + Math.max(0, ms), fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    const id = Number(handle);
    this.clearedTimers.push(id);
    this.timers.delete(id);
  }

  advance(ms: number): void {
    const target = this.time + ms;
    for (;;) {
      let next: { id: number; at: number; fn: () => void } | undefined;
      for (const [id, timer] of this.timers) {
        if (timer.at <= target && (next === undefined || timer.at < next.at)) {
          next = { id, at: timer.at, fn: timer.fn };
        }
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
  assert.ok(dataLine, `missing SSE data line in ${text.slice(0, 200)}`);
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
  const json = await postMcp(url, {
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  assert.equal(json.error, undefined, JSON.stringify(json.error));
  assert.equal(json.result?.isError, undefined, JSON.stringify(json.result).slice(0, 500));
  assert.ok(json.result?.structuredContent, `missing structuredContent: ${JSON.stringify(json).slice(0, 300)}`);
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

type RpcHandler = (method: string, params: Record<string, unknown>) => unknown;

/** Minimal newline-delimited JSON-RPC daemon on one end of a Duplex pair. */
function rpcPipe(handler: RpcHandler): { clientSide: Duplex; methods: string[] } {
  const [clientSide, serverSide] = duplexPair();
  const methods: string[] = [];
  let buffer = '';
  serverSide.on('data', (chunk: Buffer | string) => {
    buffer += chunk.toString();
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const request = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> };
      methods.push(request.method);
      const result = handler(request.method, request.params ?? {});
      serverSide.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result })}\n`);
    }
  });
  return { clientSide, methods };
}

test('round39 bounded local SLA observation ring evicts oldest in chronological wrap order', () => {
  assert.equal(LOCAL_SLA_OBSERVATION_RING_CAPACITY, 32);
  const ring = new BoundedLocalSlaObservationRing<number>();
  assert.equal(ring.capacity, 32);

  for (let i = 0; i < 39; i += 1) ring.push(i);
  assert.equal(ring.length, 32);
  assert.deepEqual(ring.snapshot(), Array.from({ length: 32 }, (_value, index) => index + 7));

  const copied = ring.snapshot();
  copied.push(999);
  copied[0] = -1;
  assert.equal(ring.snapshot()[0], 7);
  assert.equal(ring.snapshot().length, 32);

  const small = new BoundedLocalSlaObservationRing<string>(3);
  small.push('a');
  small.push('b');
  small.push('c');
  assert.deepEqual(small.snapshot(), ['a', 'b', 'c']);
  small.push('d');
  assert.deepEqual(small.snapshot(), ['b', 'c', 'd']);
  small.push('e');
  small.push('f');
  assert.deepEqual(small.snapshot(), ['d', 'e', 'f']);
  assert.equal(small.length, 3);
  small.clear();
  assert.equal(small.length, 0);
  assert.deepEqual(small.snapshot(), []);
  small.push('g');
  assert.deepEqual(small.snapshot(), ['g']);

  for (const bad of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => new BoundedLocalSlaObservationRing<number>(bad), /positive integer/);
  }
});

test('round39 withDeadline completes normally and clears its timer', async () => {
  const clock = new AdvancingClock();
  const outcome = await withDeadline(Promise.resolve('done'), 250, { clock });
  assert.deepEqual(outcome, { status: 'completed', value: 'done' });
  assert.equal(clock.timers.size, 0);
  assert.equal(clock.clearedTimers.length, 1);

  let started = 0;
  const thunkOutcome = await withDeadline(() => { started += 1; return 7; }, 250, { clock });
  assert.deepEqual(thunkOutcome, { status: 'completed', value: 7 });
  assert.equal(started, 1);
  assert.equal(clock.timers.size, 0);
});

test('round39 withDeadline resolves timed_out at the deadline and swallows late rejections', async () => {
  const clock = new AdvancingClock();
  let rejectPending!: (error: Error) => void;
  const pending = new Promise<number>((_resolve, reject) => { rejectPending = reject; });
  const outcome = withDeadline(pending, 75, { clock });
  assert.equal(clock.timers.size, 1);
  clock.advance(74);
  let settled = false;
  void outcome.then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false);
  clock.advance(1);
  assert.deepEqual(await outcome, { status: 'timed_out' });
  assert.equal(clock.timers.size, 0);

  let unhandled: unknown;
  const onUnhandled = (reason: unknown) => { unhandled = reason; };
  process.on('unhandledRejection', onUnhandled);
  try {
    rejectPending(new Error('late preparePaint rejection'));
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.equal(unhandled, undefined);
});

test('round39 withDeadline times out immediately for non-positive budgets and propagates early rejection', async () => {
  const clock = new AdvancingClock();
  let called = 0;
  assert.deepEqual(
    await withDeadline(() => { called += 1; return Promise.resolve('never'); }, 0, { clock }),
    { status: 'timed_out' },
  );
  assert.equal(called, 0, 'a zero budget must not start a thunk operation');
  assert.equal(clock.timers.size, 0);
  assert.equal(clock.clearedTimers.length, 0);

  let rejectStarted!: (error: Error) => void;
  const alreadyStarted = new Promise<number>((_resolve, reject) => { rejectStarted = reject; });
  assert.deepEqual(await withDeadline(alreadyStarted, -10, { clock }), { status: 'timed_out' });
  assert.equal(clock.timers.size, 0);
  let unhandled: unknown;
  const onUnhandled = (reason: unknown) => { unhandled = reason; };
  process.on('unhandledRejection', onUnhandled);
  try {
    rejectStarted(new Error('late rejection after immediate timeout'));
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.equal(unhandled, undefined);

  await assert.rejects(withDeadline(Promise.reject(new Error('early rejection')), 1000, { clock }), /early rejection/);
  assert.equal(clock.timers.size, 0);
  assert.equal(clock.clearedTimers.length, 1);
  await assert.rejects(
    withDeadline(() => { throw new Error('synchronous failure'); }, 1000, { clock }),
    /synchronous failure/,
  );
  assert.equal(clock.timers.size, 0);
});

test('round39 observe waits clamp to the remaining hard SLA unless longPoll or env escape', async () => {
  const clock = new AdvancingClock();
  const rt = new InframeRuntime({ permissionMode: 'full_access', slaBudget: { clock, hardSlaMs: 500 } });
  await rt.start();
  const observations: LocalSlaObservation[] = [];
  const voiceWaits: number[] = [];
  const uiWaits: number[] = [];
  let nowCallsAtFirstWait = -1;
  let sawLongPollInRequest = false;
  rt.waitForVoiceEvent = (_afterSeq, timeoutMs) => {
    if (nowCallsAtFirstWait < 0) nowCallsAtFirstWait = clock.nowCalls;
    voiceWaits.push(timeoutMs);
    return Promise.resolve(false);
  };
  rt.waitForUiEvent = (_afterSeq, timeoutMs) => {
    uiWaits.push(timeoutMs);
    return Promise.resolve(false);
  };
  const originalObserve = rt.observe.bind(rt);
  rt.observe = (request, nowTs) => {
    sawLongPollInRequest = request !== undefined && 'longPoll' in (request as object);
    return originalObserve(request, nowTs);
  };
  const handle = await startInframeMcpHttpServer(rt, {
    onLocalSlaObservation: (observation) => observations.push(observation),
  });
  try {
    const list = await postMcp(handle.url, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const names = list.result.tools.map((tool: { name: string }) => tool.name);
    assert.deepEqual(names, [...UNIVERSAL_MCP_TOOL_NAMES]);
    assert.equal(names.length, 4);
    const observeTool = list.result.tools.find((tool: { name: string }) => tool.name === 'inframe.observe');
    assert.equal(observeTool.inputSchema.properties.longPoll.type, 'boolean');
    assert.equal(observeTool.inputSchema.properties.waitForVoiceMs.maximum, 30_000);

    await callTool(handle.url, 2, 'inframe.observe', { waitForVoiceMs: 5000 });
    assert.deepEqual(voiceWaits, [250]);
    assert.equal(uiWaits.length, 0);
    assert.equal(observations.length, 0);
    assert.ok(nowCallsAtFirstWait > 0, 'startedAt must be sampled before the wait begins');
    assert.equal(sawLongPollInRequest, false);

    await callTool(handle.url, 3, 'inframe.observe', { waitForUiEventMs: 4000 });
    assert.deepEqual(uiWaits, [250]);
    assert.equal(observations.length, 0);

    await callTool(handle.url, 4, 'inframe.observe', { waitForVoiceMs: 5000, waitForUiEventMs: 4000 });
    assert.deepEqual(voiceWaits, [250, 250]);
    assert.deepEqual(uiWaits, [250, 250]);

    // The clamp uses elapsed since startedAt, not the full hard SLA.
    const originalElapsedSince = rt.slaGuard.elapsedSince.bind(rt.slaGuard);
    rt.slaGuard.elapsedSince = () => 300;
    try {
      await callTool(handle.url, 5, 'inframe.observe', { waitForUiEventMs: 5000 });
    } finally {
      rt.slaGuard.elapsedSince = originalElapsedSince;
    }
    assert.deepEqual(uiWaits, [250, 250], '300ms elapsed leaves 200ms minus the 250ms reserve: a zero wait is not started');
    assert.equal(observations.length, 1, 'a wait clamped to zero by the reserve is a local path');

    await callTool(handle.url, 6, 'inframe.observe', { waitForVoiceMs: 5000, longPoll: true });
    assert.equal(voiceWaits[2], 5000);
    assert.equal(sawLongPollInRequest, false, 'longPoll must be stripped before runtime.observe');

    await callTool(handle.url, 7, 'inframe.observe', { waitForUiEventMs: 4000, longPoll: true });
    assert.equal(uiWaits[2], 4000);

    const previousAllow = process.env.INFRAME_ALLOW_LONG_POLL;
    process.env.INFRAME_ALLOW_LONG_POLL = '1';
    try {
      await callTool(handle.url, 8, 'inframe.observe', { waitForVoiceMs: 5000 });
      assert.equal(voiceWaits[3], 5000);
    } finally {
      if (previousAllow === undefined) delete process.env.INFRAME_ALLOW_LONG_POLL;
      else process.env.INFRAME_ALLOW_LONG_POLL = previousAllow;
    }

    await callTool(handle.url, 9, 'inframe.observe', { waitForVoiceMs: 5000 });
    assert.equal(voiceWaits[4], 250);
    assert.equal(observations[1], undefined, 'long-poll wait paths remain excluded from local SLA samples');

    const startedAt = clock.now();
    await callTool(handle.url, 10, 'inframe.observe', {});
    assert.equal(observations.length, 2);
    assert.equal(observations[1]!.tool, 'inframe.observe');
    assert.equal(observations[1]!.startedAt, startedAt);
    assert.equal(observations[1]!.elapsedMs, 0);
    assert.equal(observations[1]!.localSlaMs, LOCAL_OP_SLA_MS);
    assert.equal(observations[1]!.withinLocalSla, true);
    assert.equal(observations[1]!.hardSlaMs, 500);
    assert.equal(observations[1]!.withinHardSla, true);
  } finally {
    await handle.close();
    await rt.stop();
  }
});

test('round39 inframe.recall emits its local SLA observation', async () => {
  const clock = new AdvancingClock();
  const rt = new InframeRuntime({ permissionMode: 'full_access', slaBudget: { clock, hardSlaMs: 500 } });
  await rt.start();
  const observations: LocalSlaObservation[] = [];
  const handle = await startInframeMcpHttpServer(rt, {
    onLocalSlaObservation: (observation) => observations.push(observation),
  });
  try {
    const recall = await callTool(handle.url, 1, 'inframe.recall', { limit: 5 });
    assert.deepEqual(Object.keys(recall), ['entries']);
    assert.equal(observations.length, 1);
    assert.equal(observations[0]!.tool, 'inframe.recall');
    assert.equal(observations[0]!.startedAt, clock.now());
    assert.equal(observations[0]!.elapsedMs, 0);
    assert.equal(observations[0]!.withinLocalSla, true);
    assert.equal(observations[0]!.hardSlaMs, 500);
    assert.equal(observations[0]!.preparePaintTimedOut, undefined);
  } finally {
    await handle.close();
    await rt.stop();
  }
});

test('round39 paint preparePaint timeout applies and dispatches the raw op with a diagnostic', async () => {
  const clock = new AdvancingClock();
  const rt = new InframeRuntime({ permissionMode: 'full_access', slaBudget: { clock, hardSlaMs: 100 } });
  await rt.start();
  const observations: LocalSlaObservation[] = [];
  const sinkContents: string[] = [];
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map((part) => String(part)).join(' ')); };
  let prepareCalls = 0;
  let prepareStarted = false;
  let resolvePrepare: (op: any) => void = () => {};
  const pendingPrepare = new Promise<any>((resolve) => { resolvePrepare = resolve; });
  const handle = await startInframeMcpHttpServer(rt, {
    onLocalSlaObservation: (observation) => observations.push(observation),
    preparePaint: (op) => {
      prepareCalls += 1;
      if (prepareCalls === 1) {
        prepareStarted = true;
        return pendingPrepare;
      }
      if (prepareCalls === 2) {
        return Promise.resolve({ ...op, content: 'fast-adapted' });
      }
      return Promise.reject(new Error('preparePaint failed early'));
    },
    paintSink: (op) => { sinkContents.push(String((op as { content?: unknown }).content)); },
  });
  try {
    const rawOp = {
      op: 'upsert', id: 'round39-timeout', kind: 'text',
      rect: { x: 0, y: 0, width: 10, height: 10 }, content: 'raw',
    };
    const pendingResponse = callTool(handle.url, 1, 'inframe.paint', { op: rawOp });
    await waitFor(() => prepareStarted);
    assert.ok(clock.timers.size >= 1, 'the preparePaint deadline timer must be armed');
    clock.advance(100);

    const ack = await Promise.race([
      pendingResponse,
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('paint ack hung after preparePaint timeout')), 1000)),
    ]);
    assert.equal(ack.ok, true);
    assert.equal(ack.id, 'round39-timeout');
    assert.equal(ack.activeCount, 1);
    assert.equal(rt.overlay.get('round39-timeout')?.content, 'raw');
    await waitFor(() => sinkContents.length === 1);
    assert.deepEqual(sinkContents, ['raw']);
    await waitFor(() => observations.length === 1);
    assert.equal(observations[0]!.tool, 'inframe.paint');
    assert.equal(observations[0]!.preparePaintTimedOut, true);
    assert.equal(observations[0]!.elapsedMs, 100);
    assert.equal(observations[0]!.withinHardSla, false);
    assert.ok(warnings.some((line) => line.includes('preparePaint')), JSON.stringify(warnings));
    assert.equal(prepareCalls, 1);

    // A late resolution of the abandoned preparePaint must be ignored.
    resolvePrepare({ ...rawOp, content: 'late-adapted' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(rt.overlay.get('round39-timeout')?.content, 'raw');
    assert.equal(observations.length, 1);
    assert.equal(clock.timers.size, 0);

    // Normal completion clears the deadline timer and applies the adapted op.
    const fastOp = { ...rawOp, id: 'round39-fast', content: 'fast-raw' };
    const fastAck = await callTool(handle.url, 2, 'inframe.paint', { op: fastOp });
    assert.equal(fastAck.ok, true);
    assert.equal(fastAck.id, 'round39-fast');
    assert.equal(rt.overlay.get('round39-fast')?.content, 'fast-adapted');
    assert.equal(clock.timers.size, 0);
    await waitFor(() => observations.length === 2);
    assert.equal(observations[1]!.preparePaintTimedOut, undefined);
    await waitFor(() => sinkContents.length === 2);
    assert.equal(sinkContents[1], 'fast-adapted');

    // An early preparePaint rejection still propagates as an MCP tool error.
    const rejectedRaw = { ...rawOp, id: 'round39-rejected' };
    const rejected = await postMcp(handle.url, {
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'inframe.paint', arguments: { op: rejectedRaw } },
    });
    assert.equal(rejected.result.isError, true);
    assert.match(rejected.result.content[0].text, /preparePaint failed early/);
    assert.equal(clock.timers.size, 0);
    assert.equal(rt.overlay.get('round39-rejected'), undefined);
  } finally {
    console.warn = originalWarn;
    resolvePrepare({ op: 'remove', id: 'round39-timeout' });
    await handle.close();
    await rt.stop();
  }
});

test('round39 startLayer1McpRuntime records local SLA observations in the 32-entry ring and forwards caller observers', async () => {
  const handler: RpcHandler = (method) => {
    if (method === 'layer1.ai.status') {
      return { onnxLoaded: false, asrEnabled: false, asrRunning: false, visionEnabled: false, bufferedAsrEvents: 0 };
    }
    if (method === 'layer1.observe') {
      return { tsMs: Date.now(), ocrWords: [], uia: [], hotkeyEvents: [], asrWordEvents: [], gazeSamples: [], visualSamples: [], inputNacks: [] };
    }
    return {};
  };
  const control = rpcPipe(handler);
  const background = rpcPipe(handler);
  const transports: Duplex[] = [control.clientSide, background.clientSide];
  const forwarded: LocalSlaObservation[] = [];
  let callerCalls = 0;
  const handle = await startLayer1McpRuntime({
    transport: 'http',
    host: '127.0.0.1',
    port: 0,
    pollMs: 25,
    gaze: false,
    runtime: { permissionMode: 'full_access' },
    client: { connectTransport: () => transports.shift()!, timeoutMs: 500 },
    server: {
      onLocalSlaObservation: (observation) => {
        forwarded.push(observation);
        callerCalls += 1;
        if (callerCalls === 1) throw new Error('caller observer failed');
      },
    },
  });
  try {
    assert.ok(handle.url);
    for (let i = 0; i < 35; i += 1) {
      const observed = await callTool(handle.url, i + 1, 'inframe.observe', {});
      assert.equal(typeof observed.ts, 'number');
    }
    assert.equal(callerCalls, 35);
    assert.equal(forwarded.length, 35);
    assert.equal(handle.localSlaObservations.capacity, 32);
    assert.equal(handle.localSlaObservations.length, 32);
    const snapshot = handle.localSlaObservations.snapshot();
    assert.equal(snapshot.length, 32);
    assert.deepEqual(snapshot.map((observation) => observation.tool), Array(32).fill('inframe.observe'));
    assert.equal(snapshot[0], forwarded[3], 'oldest entries are evicted first');
    assert.equal(snapshot[31], forwarded[34], 'the newest observation is retained last');
    assert.equal(snapshot.includes(forwarded[0]!), false);
  } finally {
    await handle.close();
    control.clientSide.destroy();
    background.clientSide.destroy();
  }
});
