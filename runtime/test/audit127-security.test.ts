import assert from 'node:assert/strict';
import test from 'node:test';
import { PassThrough } from 'node:stream';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AcpClient,
  AcpStreamTransport,
  parseAcpAgentArgs,
  readCliOptionValue,
} from '../src/acp.js';
import { InframeRuntime } from '../src/bridge.js';
import { ExecutorError } from '../src/executor.js';
import {
  assertSpatialActionPermitted,
  startInframeMcpHttpServer,
} from '../src/mcp-transport.js';
import {
  SHARED_MEMORY_MAGIC,
  SHARED_MEMORY_SEQLOCK_OFFSET,
  SHARED_MEMORY_VERSION,
  assertSharedMemoryFrameStable,
  mask8BoundsFromSharedPayload,
  mask8RleFromSharedPayload,
  parseSharedMemoryHeader,
  type SharedMemoryView,
} from '../src/shared-memory.js';
import type { NativeSharedMemoryDescriptor } from '../src/native-layer1.js';

function parseSseJson(text: string): any {
  const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
  assert.ok(dataLine, `missing SSE data line in ${text}`);
  return JSON.parse(dataLine.slice('data: '.length));
}

async function postMcp(url: string, body: unknown) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { res, text, json: res.status === 200 ? parseSseJson(text) : null };
}

function mcpRequest(id: number, method: string, params: unknown = {}) {
  return { jsonrpc: '2.0', id, method, params };
}

// ---------------------------------------------------------------------------
// Issue #102/#117: MCP schema must pass through the new rich interaction events
// and component payloads instead of rejecting them in strict mode.
// ---------------------------------------------------------------------------

test('observe output schema accepts spatialInkPrompt, liveSurface state/dissolved, table_edit and chart_interact uiEvents', async () => {
  const rt = new InframeRuntime();
  const handle = await startInframeMcpHttpServer(rt);
  try {
    const now = Date.now();
    rt.ingestUiEvents([
      {
        cardId: 'spatial-ink',
        action: 'spatialInkPrompt',
        data: { anchors: [{ id: 'a1', text: 'hello', x: 10, y: 20, tsMs: now }], submitTrigger: 'enter', submittedAtMs: now },
        tsMs: now,
      },
      { cardId: 'ls-1', action: 'liveSurface.state', event: 'liveSurface.state', id: 'ls-1', params: { a: 0.5 }, nodes: [{ id: 'n1', x: 0.2, y: 0.4 }], tsMs: now },
      { cardId: 'ls-1', action: 'liveSurface.dissolved', event: 'liveSurface.dissolved', id: 'ls-1', dissolved: true, tsMs: now },
      { cardId: 'tbl-1', action: 'table_edit', data: { rowIndex: 0, columnIndex: 1, value: '42' }, tsMs: now },
      { cardId: 'chart-1', action: 'chart_interact', data: { pointIndex: 2, value: 7 }, tsMs: now },
    ]);
    const res = await postMcp(handle.url, mcpRequest(1, 'tools/call', { name: 'inframe.observe', arguments: {} }));
    assert.equal(res.res.status, 200);
    assert.equal(res.json.result.isError, undefined, JSON.stringify(res.json.result));
    const actions = res.json.result.structuredContent.uiEvents.map((event: { action: string }) => event.action);
    assert.deepEqual(actions, ['spatialInkPrompt', 'liveSurface.state', 'liveSurface.dissolved', 'table_edit', 'chart_interact']);
    assert.equal(res.json.result.structuredContent.uiEvents[0].data.anchors[0].text, 'hello');
    assert.equal(res.json.result.structuredContent.uiEvents[1].params.a, 0.5);
    assert.equal(res.json.result.structuredContent.uiEvents[2].dissolved, true);
  } finally {
    await handle.close();
  }
});

test('paint schema accepts liveSurface, surfaceMode, opacity and quiz answer fields across upsert/begin/delta/ready', async () => {
  const rt = new InframeRuntime();
  const handle = await startInframeMcpHttpServer(rt);
  try {
    const liveSurface = {
      expression: 'a*x+b',
      xRange: [0, 10],
      sliders: [{ id: 'a', label: 'slope', min: -1, max: 1, step: 0.1, value: 0.5 }],
      nodes: [{ id: 'n1', x: 0.5, y: 0.5, label: 'N' }],
    };
    const quiz = {
      question: '2+2?',
      options: [{ id: 'a', label: '4' }, { id: 'b', label: '5' }],
      correctIds: ['a'],
      hint: 'count on fingers',
      explanation: 'arithmetic',
    };
    const geometry = { x: 1, y: 2, width: 100, height: 80 };
    const upsert = await postMcp(handle.url, mcpRequest(1, 'tools/call', {
      name: 'inframe.paint',
      arguments: {
        op: {
          op: 'upsert', id: 'ls-1', rect: geometry, kind: 'callout', content: 'live',
          liveSurface, surfaceMode: 'replace_in_place', style: { opacity: 0.4 }, opacity: 0.5, quiz,
        },
      },
    }));
    assert.equal(upsert.json.result.isError, undefined, JSON.stringify(upsert.json.result));
    const stored = rt.overlay.get('ls-1');
    assert.ok(stored);
    assert.equal(stored.liveSurface?.expression, 'a*x+b');
    assert.deepEqual(stored.liveSurface?.xRange, [0, 10]);
    assert.equal(stored.liveSurface?.sliders?.[0]?.value, 0.5);
    assert.equal(stored.surfaceMode, 'replace_in_place');
    assert.equal(stored.style?.opacity, 0.4);
    assert.equal(stored.opacity, 0.5);
    assert.deepEqual(stored.quiz?.correctIds, ['a']);
    assert.equal(stored.quiz?.hint, 'count on fingers');
    assert.equal(stored.quiz?.explanation, 'arithmetic');

    const begin = await postMcp(handle.url, mcpRequest(2, 'tools/call', {
      name: 'inframe.paint',
      arguments: { op: { op: 'begin', streamId: 's-ls', rect: geometry, kind: 'callout', content: 'x', liveSurface, surfaceMode: 'margin' } },
    }));
    assert.equal(begin.json.result.isError, undefined, JSON.stringify(begin.json.result));
    const delta = await postMcp(handle.url, mcpRequest(3, 'tools/call', {
      name: 'inframe.paint',
      arguments: { op: { op: 'delta', streamId: 's-ls', liveSurface: { expression: 'x^2' }, surfaceMode: 'replace_in_place', ttlMs: 5000, quiz } },
    }));
    assert.equal(delta.json.result.isError, undefined, JSON.stringify(delta.json.result));
    const afterDelta = rt.overlay.get('s-ls');
    assert.equal(afterDelta?.liveSurface?.expression, 'x^2');
    assert.equal(afterDelta?.surfaceMode, 'replace_in_place');
    assert.deepEqual(afterDelta?.quiz?.correctIds, ['a']);
    const ready = await postMcp(handle.url, mcpRequest(4, 'tools/call', {
      name: 'inframe.paint',
      arguments: { op: { op: 'ready', streamId: 's-ls', liveSurface, surfaceMode: 'replace_in_place', quiz } },
    }));
    assert.equal(ready.json.result.isError, undefined, JSON.stringify(ready.json.result));
    const finalized = rt.overlay.get('s-ls');
    assert.equal(finalized?.liveSurface?.expression, 'a*x+b');
    assert.equal(finalized?.surfaceMode, 'replace_in_place');
    assert.equal(finalized?.quiz?.hint, 'count on fingers');
  } finally {
    await handle.close();
  }
});

test('inframe.paint returns a slim ack without waiting for native dispatch while keeping FIFO order (issue #115)', async () => {
  const rt = new InframeRuntime();
  const dispatched: string[] = [];
  let releaseFirst: (() => void) | undefined;
  const handle = await startInframeMcpHttpServer(rt, {
    preparePaint: (op) => {
      if (op.op !== 'upsert') return op;
      return { ...op, content: `${op.content}:prepared` };
    },
    paintSink: async (op) => {
      const id = 'id' in op ? op.id : op.op === 'clear_all' ? 'clear_all' : op.streamId;
      if (id === 'first') {
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
      }
      dispatched.push(id);
    },
  });
  try {
    const started = Date.now();
    const first = await postMcp(handle.url, mcpRequest(1, 'tools/call', {
      name: 'inframe.paint',
      arguments: { op: { op: 'upsert', id: 'first', rect: { x: 1, y: 2, width: 30, height: 20 }, kind: 'callout', content: 'one' } },
    }));
    assert.equal(first.json.result.isError, undefined, JSON.stringify(first.json.result));
    assert.equal(first.json.result.structuredContent.ok, true);
    assert.equal(first.json.result.structuredContent.id, 'first');
    assert.equal(first.json.result.structuredContent.activeCount, 1);
    assert.equal(typeof first.json.result.structuredContent.rev, 'number');
    assert.equal(rt.overlay.get('first')?.content, 'one:prepared');
    assert.ok(Date.now() - started < 1000, 'paint ack must not wait for a blocked native sink');

    // Second paint is answered immediately too; its sink queues behind the blocked first one.
    const second = await postMcp(handle.url, mcpRequest(2, 'tools/call', {
      name: 'inframe.paint',
      arguments: { op: { op: 'upsert', id: 'second', rect: { x: 1, y: 2, width: 30, height: 20 }, kind: 'callout', content: 'two' } },
    }));
    assert.equal(second.json.result.isError, undefined, JSON.stringify(second.json.result));
    assert.equal(second.json.result.structuredContent.ok, true);
    assert.equal(rt.overlay.get('second')?.content, 'two:prepared');
    assert.deepEqual(dispatched, [], 'sink dispatch is asynchronous');
    releaseFirst?.();
    for (let attempt = 0; attempt < 50 && dispatched.length < 2; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual(dispatched, ['first', 'second'], 'native dispatch must preserve arrival order');
  } finally {
    await handle.close();
  }
});

test('combined paintSink without preparePaint still applies the adapted op before acknowledging', async () => {
  const rt = new InframeRuntime();
  const handle = await startInframeMcpHttpServer(rt, {
    paintSink: (op) => (op.op === 'upsert' ? { ...op, content: `${op.content}:adapted` } : op),
  });
  try {
    const res = await postMcp(handle.url, mcpRequest(1, 'tools/call', {
      name: 'inframe.paint',
      arguments: { op: { op: 'upsert', id: 'legacy', rect: { x: 0, y: 0, width: 10, height: 10 }, kind: 'text', content: 'raw' } },
    }));
    assert.equal(res.json.result.isError, undefined, JSON.stringify(res.json.result));
    assert.equal(res.json.result.structuredContent.id, 'legacy');
    assert.equal(rt.overlay.get('legacy')?.content, 'raw:adapted');
  } finally {
    await handle.close();
  }
});

test('spatial.* paint dispatch shares the inframe.paint FIFO queue and never blocks concurrent paint acks (issue #127)', async () => {
  const rt = new InframeRuntime({ permissionMode: 'confirm_writes' });
  const dispatched: string[] = [];
  let releaseFirst: (() => void) | undefined;
  const handle = await startInframeMcpHttpServer(rt, {
    preparePaint: (op) => op,
    paintSink: async (op) => {
      const id = 'id' in op ? op.id : op.op === 'clear_all' ? 'clear_all' : op.streamId;
      if (id === 'first') {
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
      }
      dispatched.push(String(id));
    },
  });
  try {
    if (rt.getState() !== 'ACTIVE') {
      rt.pause();
      rt.resume();
    }
    assert.equal(rt.getState(), 'ACTIVE');
    // 'first' occupies the FIFO queue's head with a blocked native sink.
    const first = await postMcp(handle.url, mcpRequest(1, 'tools/call', {
      name: 'inframe.paint',
      arguments: { op: { op: 'upsert', id: 'first', rect: { x: 1, y: 2, width: 30, height: 20 }, kind: 'callout', content: 'one' } },
    }));
    assert.equal(first.json.result.isError, undefined, JSON.stringify(first.json.result));
    assert.equal(first.json.result.structuredContent.id, 'first');

    // spatial.live_surface arrives while 'first' is still blocked. Its paint must
    // queue behind 'first' through dispatchPaintToSink instead of calling the sink
    // directly (which used to bypass FIFO and overtake queued paints).
    const spatialPromise = postMcp(handle.url, mcpRequest(2, 'tools/call', {
      name: 'inframe.act',
      arguments: {
        action: {
          id: 'spatial-live-1', kind: 'spatial.live_surface', summary: 'mount live surface',
          payload: { id: 'spatial-live', rect: { x: 10, y: 20, width: 100, height: 80 }, content: 'wave' },
        },
      },
    }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(dispatched, [], 'spatial.* sink must wait behind the blocked first paint');

    // A concurrent inframe.paint must still acknowledge immediately (slim ack) even
    // though both earlier sink jobs are blocked/queued ahead of it.
    const started = Date.now();
    const second = await postMcp(handle.url, mcpRequest(3, 'tools/call', {
      name: 'inframe.paint',
      arguments: { op: { op: 'upsert', id: 'second', rect: { x: 1, y: 2, width: 30, height: 20 }, kind: 'callout', content: 'two' } },
    }));
    assert.ok(Date.now() - started < 1000, 'concurrent paint ack must not wait for blocked/spatial native dispatch');
    assert.equal(second.json.result.isError, undefined, JSON.stringify(second.json.result));
    assert.equal(second.json.result.structuredContent.ok, true);
    assert.equal(second.json.result.structuredContent.id, 'second');
    assert.deepEqual(dispatched, [], 'second paint is queued behind first and spatial.*');

    releaseFirst?.();
    const spatial = await spatialPromise;
    assert.equal(spatial.json.result.isError, undefined, JSON.stringify(spatial.json.result));
    for (let attempt = 0; attempt < 100 && dispatched.length < 3; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual(dispatched, ['first', 'spatial-live', 'second'], 'spatial.* and paint must share one FIFO order');
    assert.ok(rt.overlay.get('spatial-live'), 'spatial.live_surface must be applied to the overlay after its sink dispatch');
  } finally {
    releaseFirst?.();
    await handle.close();
  }
});

test('mcp paint pins an explicit interaction id and carries it through the FIFO sink (#105/#121)', async () => {
  const rt = new InframeRuntime();
  rt.traces.beginCapture(1, 12, 3, Date.now());
  const seen: Array<string | undefined> = [];
  const handle = await startInframeMcpHttpServer(rt, {
    preparePaint: (op) => op,
    paintSink: async () => {
      seen.push(rt.traces.currentInteractionId());
    },
  });
  try {
    const res = await postMcp(handle.url, mcpRequest(1, 'tools/call', {
      name: 'inframe.paint',
      arguments: {
        op: { op: 'upsert', id: 'traced', rect: { x: 1, y: 2, width: 30, height: 20 }, kind: 'callout', content: 'x' },
        trace: { t_prefill: 5, t_decode: 6, fresh_prefill_tokens: 7, cached_prefill_tokens: 8 },
      },
    }));
    assert.equal(res.json.result.isError, undefined, JSON.stringify(res.json.result));
    for (let attempt = 0; attempt < 50 && seen.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(seen.length, 1, 'native sink must run exactly once');
    assert.match(seen[0] ?? '', /^paint:/, 'sink must re-enter the originating interaction context');
    const trace = rt.traces.listRecent(1)[0];
    assert.equal(trace?.t_prefill, 5);
    assert.equal(trace?.t_decode, 6);
    assert.equal(trace?.fresh_prefill_tokens, 7);
    assert.equal(trace?.cached_prefill_tokens, 8);
  } finally {
    await handle.close();
  }
});

test('spatial actions are denied under read_only before any captureRoi or mutation', async () => {
  const rt = new InframeRuntime({ permissionMode: 'read_only' });
  let captureCalls = 0;
  const handle = await startInframeMcpHttpServer(rt, {
    captureRoi: () => {
      captureCalls += 1;
      return { name: 'Local\\roi', sizeBytes: 68, headerBytes: 64, width: 1, height: 1, originX: 0, originY: 0, format: 'bgra8', frameSeq: 1 };
    },
  });
  try {
    const portal = await postMcp(handle.url, mcpRequest(1, 'tools/call', {
      name: 'inframe.act',
      arguments: {
        action: {
          id: 'ro-portal', kind: 'spatial.portal', summary: 'should be denied',
          payload: { id: 'p-ro', rect: { x: 1, y: 2, width: 20, height: 20 }, sourceRect: { x: 1, y: 2, width: 20, height: 20 } },
        },
      },
    }));
    assert.equal(portal.json.result.isError, true);
    assert.match(portal.json.result.content[0].text, /read_only/i);
    assert.equal(captureCalls, 0, 'captureRoi must not run in read_only mode');
    assert.equal(rt.overlay.get('p-ro'), undefined);

    const hide = await postMcp(handle.url, mcpRequest(2, 'tools/call', {
      name: 'inframe.act',
      arguments: { action: { id: 'ro-hide', kind: 'spatial.hide', summary: 'deny hide', payload: { id: 'x' } } },
    }));
    assert.equal(hide.json.result.isError, true);
    assert.match(hide.json.result.content[0].text, /read_only/i);
  } finally {
    await handle.close();
  }
});

test('spatial actions are denied while PAUSED and remain allowed under ACTIVE confirm_writes', async () => {
  const rt = new InframeRuntime({ permissionMode: 'confirm_writes' });
  let captureCalls = 0;
  const handle = await startInframeMcpHttpServer(rt, {
    captureRoi: () => {
      captureCalls += 1;
      return { name: 'Local\\roi', sizeBytes: 68, headerBytes: 64, width: 1, height: 1, originX: 0, originY: 0, format: 'bgra8', frameSeq: 1 };
    },
  });
  try {
    rt.pause();
    assert.equal(rt.getState(), 'PAUSED');
    const paused = await postMcp(handle.url, mcpRequest(1, 'tools/call', {
      name: 'inframe.act',
      arguments: {
        action: {
          id: 'paused-portal', kind: 'spatial.portal', summary: 'should be denied while paused',
          payload: { id: 'p-paused', rect: { x: 1, y: 2, width: 20, height: 20 }, sourceRect: { x: 1, y: 2, width: 20, height: 20 } },
        },
      },
    }));
    assert.equal(paused.json.result.isError, true);
    assert.match(paused.json.result.content[0].text, /not ACTIVE/i);
    assert.equal(captureCalls, 0, 'captureRoi must not run while paused');
    assert.equal(rt.overlay.get('p-paused'), undefined);

    const pausedWrite = await postMcp(handle.url, mcpRequest(2, 'tools/call', {
      name: 'inframe.act',
      arguments: { action: { id: 'paused-state', kind: 'spatial.state_update', summary: 'deny state write', payload: { hostKey: 'h', expectedVersion: 0, state: { a: 1 } } } },
    }));
    assert.equal(pausedWrite.json.result.isError, true);
    assert.match(pausedWrite.json.result.content[0].text, /not ACTIVE/i);

    rt.resume();
    assert.equal(rt.getState(), 'ACTIVE');
    const portal = await postMcp(handle.url, mcpRequest(3, 'tools/call', {
      name: 'inframe.act',
      arguments: {
        action: {
          id: 'active-portal', kind: 'spatial.portal', summary: 'allowed under confirm_writes',
          payload: { id: 'p-active', rect: { x: 1, y: 2, width: 20, height: 20 }, sourceRect: { x: 1, y: 2, width: 20, height: 20 } },
        },
      },
    }));
    assert.equal(portal.json.result.isError, undefined, JSON.stringify(portal.json.result));
    assert.equal(portal.json.result.structuredContent.ok, true);
    assert.equal(captureCalls, 1);
    assert.ok(rt.overlay.get('p-active'));
  } finally {
    await handle.close();
  }
});

test('assertSpatialActionPermitted rejects STOPPED runtime and read_only with ExecutorError', async () => {
  const stopped = new InframeRuntime({ permissionMode: 'full_access' });
  const op = { id: 'a', kind: 'spatial.move', summary: 'move' };
  assert.throws(() => assertSpatialActionPermitted(stopped, op), /not ACTIVE/);
  await stopped.start();
  assert.doesNotThrow(() => assertSpatialActionPermitted(stopped, op));
  const readOnly = new InframeRuntime({ permissionMode: 'read_only' });
  await readOnly.start();
  assert.throws(
    () => assertSpatialActionPermitted(readOnly, op),
    (error: unknown) => error instanceof ExecutorError && error.code === 'PERMISSION_DENIED',
  );
});

// ---------------------------------------------------------------------------
// Issue #117: argument parsing.
// ---------------------------------------------------------------------------

test('parseAcpAgentArgs handles JSON arrays and quoted arguments instead of splitting on spaces', () => {
  assert.deepEqual(parseAcpAgentArgs('["--model", "claude sonnet", "C:\\\\Program Files\\\\agent.exe"]'), ['--model', 'claude sonnet', 'C:\\Program Files\\agent.exe']);
  assert.deepEqual(parseAcpAgentArgs(''), []);
  assert.deepEqual(parseAcpAgentArgs('   '), []);
  assert.deepEqual(parseAcpAgentArgs('--flag "C:\\Program Files\\agent.exe" --name \'a b\''), ['--flag', 'C:\\Program Files\\agent.exe', '--name', 'a b']);
  assert.deepEqual(parseAcpAgentArgs('--a=1 plain'), ['--a=1', 'plain']);
  assert.throws(() => parseAcpAgentArgs('"unterminated'), /unterminated quote/);
  assert.throws(() => parseAcpAgentArgs('[1, 2]'), /JSON must be an array of strings/);
});

test('readCliOptionValue never swallows the next --flag as a value', () => {
  assert.equal(readCliOptionValue(['--port', '--stdio'], 'port'), undefined);
  assert.equal(readCliOptionValue(['--port', '4000', '--stdio'], 'port'), '4000');
  assert.equal(readCliOptionValue(['--port=4000'], 'port'), '4000');
  assert.equal(readCliOptionValue(['--permission-mode', '--port', '1'], 'permission-mode'), undefined);
  assert.equal(readCliOptionValue([], 'port'), undefined);
});

// ---------------------------------------------------------------------------
// Issue #106: ACP fs path confinement + per-session heartbeat renewal.
// ---------------------------------------------------------------------------

class FakeAgentChannel {
  private buffer = '';
  readonly received: any[] = [];
  private readonly waiters: Array<{ predicate: (msg: any) => boolean; resolve: (msg: any) => void }> = [];

  constructor(private readonly inbound: PassThrough, outbound: PassThrough) {
    outbound.setEncoding('utf8');
    outbound.on('data', (chunk: string) => {
      this.buffer += chunk;
      for (;;) {
        const index = this.buffer.indexOf('\n');
        if (index < 0) break;
        const line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        this.received.push(message);
        for (const waiter of [...this.waiters]) {
          if (waiter.predicate(message)) {
            this.waiters.splice(this.waiters.indexOf(waiter), 1);
            waiter.resolve(message);
          }
        }
      }
    });
  }

  send(message: unknown): void {
    this.inbound.write(`${JSON.stringify(message)}\n`);
  }

  waitFor(predicate: (msg: any) => boolean, timeoutMs = 3000): Promise<any> {
    const found = this.received.find(predicate);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for agent frame')), timeoutMs);
      this.waiters.push({
        predicate,
        resolve: (message) => {
          clearTimeout(timer);
          resolve(message);
        },
      });
    });
  }
}

async function startAcpHarness(clientOptions: ConstructorParameters<typeof AcpClient>[0]) {
  const inbound = new PassThrough();
  const outbound = new PassThrough();
  const channel = new FakeAgentChannel(inbound, outbound);
  const transport = new AcpStreamTransport({ input: inbound, output: outbound });
  const client = new AcpClient(clientOptions);
  await client.connect(transport);
  return { client, channel };
}

test('ACP fs/read_text_file and fs/write_text_file confine real paths to session roots', async () => {
  const base = mkdtempSync(join(tmpdir(), 'inframe-acp-path-'));
  const root = join(base, 'project');
  const outside = join(base, 'outside');
  mkdirSync(root);
  mkdirSync(outside);
  writeFileSync(join(root, 'inside.txt'), 'inside');
  writeFileSync(join(outside, 'secret.txt'), 'secret');
  const readPaths: string[] = [];
  const writePaths: string[] = [];
  const { client, channel } = await startAcpHarness({
    readTextFile: async (request) => {
      readPaths.push(request.path);
      return readFileSync(request.path, 'utf8');
    },
    writeTextFile: async (request) => {
      writePaths.push(request.path);
      writeFileSync(request.path, request.content);
    },
  });
  try {
    const initPromise = client.initialize();
    const initReq = await channel.waitFor((m) => m.method === 'initialize');
    channel.send({ jsonrpc: '2.0', id: initReq.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    await initPromise;
    const sessionPromise = client.newSession({ cwd: root, mcpServers: [] });
    const sessionReq = await channel.waitFor((m) => m.method === 'session/new');
    channel.send({ jsonrpc: '2.0', id: sessionReq.id, result: { sessionId: 'sess-a' } });
    await sessionPromise;

    const callAgentRequest = async (id: number, method: string, params: Record<string, unknown>) => {
      channel.send({ jsonrpc: '2.0', id, method, params });
      return channel.waitFor((m) => m.id === id);
    };

    const inside = await callAgentRequest(100, 'fs/read_text_file', { sessionId: 'sess-a', path: join(root, 'inside.txt') });
    assert.equal(inside.result.content, 'inside');
    assert.equal(readPaths.length, 1);

    const traversal = await callAgentRequest(101, 'fs/read_text_file', { sessionId: 'sess-a', path: join(root, '..', 'outside', 'secret.txt') });
    assert.ok(traversal.error, 'traversal path must be rejected');
    assert.match(traversal.error.message, /escapes the session-authorized directories/);
    assert.equal(readPaths.length, 1, 'readTextFile callback must not run for rejected paths');

    const absoluteOutside = await callAgentRequest(102, 'fs/read_text_file', { sessionId: 'sess-a', path: join(outside, 'secret.txt') });
    assert.ok(absoluteOutside.error);
    assert.equal(readPaths.length, 1);

    const unknownSession = await callAgentRequest(103, 'fs/read_text_file', { sessionId: 'nope', path: join(root, 'inside.txt') });
    assert.ok(unknownSession.error);
    assert.match(unknownSession.error.message, /no authorized filesystem roots/);

    mkdirSync(join(root, 'nested'));
    const writeInside = await callAgentRequest(104, 'fs/write_text_file', { sessionId: 'sess-a', path: join(root, 'nested', 'new.txt'), content: 'written' });
    assert.equal(writeInside.result && Object.keys(writeInside.result).length, 0);
    assert.equal(readFileSync(join(root, 'nested', 'new.txt'), 'utf8'), 'written');

    const writeTraversal = await callAgentRequest(105, 'fs/write_text_file', { sessionId: 'sess-a', path: join(root, '..', 'outside', 'pwn.txt'), content: 'x' });
    assert.ok(writeTraversal.error);
    assert.equal(existsSync(join(outside, 'pwn.txt')), false);

    // Symlink/junction escape: a link inside the root pointing outside must not be followed.
    const linkPath = join(root, 'escape-link');
    let linkReady = false;
    try {
      symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
      linkReady = true;
    } catch {
      linkReady = false;
    }
    if (linkReady) {
      const viaLink = await callAgentRequest(106, 'fs/read_text_file', { sessionId: 'sess-a', path: join(linkPath, 'secret.txt') });
      assert.ok(viaLink.error, 'symlink escape must be rejected');
      assert.match(viaLink.error.message, /escapes the session-authorized directories/);
      const writeViaLink = await callAgentRequest(107, 'fs/write_text_file', { sessionId: 'sess-a', path: join(linkPath, 'pwn2.txt'), content: 'x' });
      assert.ok(writeViaLink.error);
      assert.equal(existsSync(join(outside, 'pwn2.txt')), false);
    }
  } finally {
    await client.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('session/update only renews the pending prompt of its own sessionId', async () => {
  const { client, channel } = await startAcpHarness({ requestTimeoutMs: 250 });
  try {
    const initPromise = client.initialize();
    const initReq = await channel.waitFor((m) => m.method === 'initialize');
    channel.send({ jsonrpc: '2.0', id: initReq.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    await initPromise;

    const handledSessionRequests = new Set<number>();
    for (const sessionId of ['sess-a', 'sess-b'] as const) {
      const pendingSession = client.newSession({ cwd: process.cwd(), mcpServers: [] });
      const sessionReq = await channel.waitFor((m) => m.method === 'session/new' && !handledSessionRequests.has(m.id));
      handledSessionRequests.add(sessionReq.id);
      channel.send({ jsonrpc: '2.0', id: sessionReq.id, result: { sessionId } });
      await pendingSession;
    }

    const promptA = client.prompt('sess-a', 'long a').then(() => 'resolved' as const, (error: Error) => `rejected:${error.message}`);
    const promptB = client.prompt('sess-b', 'long b').then(() => 'resolved' as const, (error: Error) => `rejected:${error.message}`);
    await channel.waitFor((m) => m.method === 'session/prompt' && m.params?.sessionId === 'sess-a');
    const reqB = await channel.waitFor((m) => m.method === 'session/prompt' && m.params?.sessionId === 'sess-b');
    const reqA = channel.received.find((m) => m.method === 'session/prompt' && m.params?.sessionId === 'sess-a');

    const ticker = setInterval(() => {
      channel.send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-a', update: { sessionUpdate: 'agent_message_chunk' } } });
    }, 80);
    try {
      const outcomeB = await promptB;
      assert.match(outcomeB, /^rejected:.*timed out/i, 'session B must time out without its own updates');
      // Session A is still pending because its own heartbeats kept it alive.
      channel.send({ jsonrpc: '2.0', id: reqA.id, result: { stopReason: 'end_turn' } });
      const outcomeA = await promptA;
      assert.equal(outcomeA, 'resolved');
      void reqB;
    } finally {
      clearInterval(ticker);
    }
  } finally {
    await client.close();
  }
});

// ---------------------------------------------------------------------------
// Issue #103/#116: shared memory frame verification, width guard, BigUint64 scan.
// ---------------------------------------------------------------------------

function makeSharedMemoryView(options: {
  width: number;
  height: number;
  frameSeq?: bigint;
  descriptorFrameSeq?: number;
  seqlock?: number;
  payload?: number[];
  originX?: number;
  originY?: number;
}): SharedMemoryView {
  const payloadBytes = options.payload?.length ?? 0;
  const memory = new ArrayBuffer(64 + payloadBytes);
  const view = new DataView(memory);
  view.setUint32(0, SHARED_MEMORY_MAGIC, true);
  view.setUint32(4, SHARED_MEMORY_VERSION, true);
  view.setUint32(8, options.width, true);
  view.setUint32(12, options.height, true);
  view.setInt32(16, options.originX ?? 0, true);
  view.setInt32(20, options.originY ?? 0, true);
  view.setUint32(24, payloadBytes, true);
  if (options.frameSeq !== undefined) view.setBigUint64(28, options.frameSeq, true);
  if (options.seqlock !== undefined) view.setUint32(SHARED_MEMORY_SEQLOCK_OFFSET, options.seqlock, true);
  const payload = new Uint8Array(memory, 64, payloadBytes);
  if (options.payload) payload.set(options.payload);
  const descriptor: NativeSharedMemoryDescriptor = {
    name: 'Local\\inframe-test',
    sizeBytes: memory.byteLength,
    headerBytes: 64,
    width: options.width,
    height: options.height,
    originX: options.originX ?? 0,
    originY: options.originY ?? 0,
    format: 'mask8',
    frameSeq: options.descriptorFrameSeq ?? Number(options.frameSeq ?? 0n),
  };
  return {
    descriptor,
    header: parseSharedMemoryHeader(memory),
    memory,
    payload,
    ...(options.seqlock !== undefined ? { seqlock: options.seqlock } : {}),
    close: () => {},
  };
}

test('mask8BoundsFromSharedPayload returns undefined for width===0 instead of NaN', () => {
  const view = makeSharedMemoryView({ width: 0, height: 2, payload: [] });
  const bounds = mask8BoundsFromSharedPayload(view);
  assert.equal(bounds, undefined);
});

test('mask8BoundsFromSharedPayload scans aligned payloads via BigUint64Array and returns exact bounds', () => {
  const payload = new Array<number>(30).fill(0);
  payload[3] = 1;
  payload[25] = 1; // width 10 => x=5, y=2
  const view = makeSharedMemoryView({ width: 10, height: 3, payload, originX: 100, originY: 200, frameSeq: 7n, seqlock: 2 });
  assert.deepEqual(mask8BoundsFromSharedPayload(view), { x: 103, y: 200, width: 3, height: 3 });
  const rle = mask8RleFromSharedPayload(view);
  assert.equal(rle.foregroundPixels, 2);
  assert.equal(mask8BoundsFromSharedPayload(makeSharedMemoryView({ width: 3, height: 1, payload: [0, 0, 0] })), undefined);
});

test('shared memory torn-read guards detect frameSeq mismatch, republish and odd seqlock', () => {
  const stale = makeSharedMemoryView({ width: 4, height: 1, payload: [1, 0, 0, 0], frameSeq: 7n, seqlock: 2 });
  assert.doesNotThrow(() => assertSharedMemoryFrameStable(stale));

  const mismatched = makeSharedMemoryView({ width: 4, height: 1, payload: [1, 0, 0, 0], frameSeq: 7n, descriptorFrameSeq: 8, seqlock: 2 });
  assert.throws(() => assertSharedMemoryFrameStable(mismatched), /does not match|frame changed/);
  assert.throws(() => mask8BoundsFromSharedPayload(mismatched), /frame changed while reading/);

  const odd = makeSharedMemoryView({ width: 4, height: 1, payload: [1, 0, 0, 0], frameSeq: 7n, seqlock: 3 });
  assert.throws(() => assertSharedMemoryFrameStable(odd), /publish in flight/);

  const republished = makeSharedMemoryView({ width: 4, height: 1, payload: [1, 0, 0, 0], frameSeq: 7n, seqlock: 2 });
  new DataView(republished.memory).setUint32(SHARED_MEMORY_SEQLOCK_OFFSET, 4, true);
  assert.throws(() => mask8RleFromSharedPayload(republished), /overwritten while reading/);

  // Frame overwritten after the view header was captured: frameSeq in memory moved on.
  const mutated = makeSharedMemoryView({ width: 4, height: 1, payload: [1, 0, 0, 0], frameSeq: 7n, seqlock: 2 });
  new DataView(mutated.memory).setBigUint64(28, 9n, true);
  assert.throws(() => mask8RleFromSharedPayload(mutated), /frame changed while reading/);
});
