import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import {
  NewtypeRuntime,
  InteractionTraceRecorder,
  LOCAL_OP_SLA_MS,
  UNIVERSAL_MCP_TOOL_NAMES,
  qpcTicksToStageSpansMs,
  startNewtypeMcpHttpServer,
} from '../src/index.js';
import type { LocalSlaObservation, SlaClock } from '../src/index.js';

/** Deterministic SLA clock: only manual advance() moves time. */
class ManualClock implements SlaClock {
  time = 10_000;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();
  now(): number {
    return this.time;
  }
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.set(id, { at: this.time + Math.max(0, ms), fn });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.timers.delete(Number(handle));
  }
  advance(ms: number): void {
    this.time += ms;
  }
}

/**
 * Resolve the checkout root from this test file (never from process.cwd() or a
 * hardcoded absolute path): source runs live in runtime/test while compiled runs
 * live in runtime/dist/test, so walk upward to the shared protocol schema.
 */
function repoRootFromTestFile(): string {
  const testDir = dirname(fileURLToPath(import.meta.url));
  let dir = testDir;
  for (;;) {
    if (existsSync(resolve(dir, 'native', 'protocol', 'ipc-v1.schema.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(`ipc-v1.schema.json not found above ${testDir}`);
    }
    dir = parent;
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
  assert.ok(json.result?.structuredContent, `missing structuredContent: ${JSON.stringify(json).slice(0, 300)}`);
  return json.result.structuredContent;
}

test('round29 qpcTicksToStageSpansMs converts five monotonic QPC stage ticks to ms', () => {
  const spans = qpcTicksToStageSpansMs([1000, 1500, 1750, 2750, 2875], 1_000_000);
  assert.deepEqual(spans, { grabCopy: 0.5, copyEncode: 0.25, encodeDiff: 1, diffPublish: 0.125, total: 1.875 });
  // A real 10 MHz QPC (100ns ticks): grab->publish is 25_000 ticks = 2.5ms.
  const tenMhz = qpcTicksToStageSpansMs([100_000, 110_000, 115_000, 125_000, 125_000], 10_000_000);
  assert.deepEqual(tenMhz, { grabCopy: 1, copyEncode: 0.5, encodeDiff: 1, diffPublish: 0, total: 2.5 });
  const zero = qpcTicksToStageSpansMs([7, 7, 7, 7, 7], 1_000_000);
  assert.deepEqual(zero, { grabCopy: 0, copyEncode: 0, encodeDiff: 0, diffPublish: 0, total: 0 });
});

test('round29 qpcTicksToStageSpansMs returns undefined for missing/zero/negative frequency and insufficient ticks', () => {
  const ticks = [1000, 1500, 1750, 2750, 2875] as const;
  for (const freq of [undefined, null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(qpcTicksToStageSpansMs(ticks, freq), undefined, `freq=${String(freq)}`);
  }
  assert.equal(qpcTicksToStageSpansMs(ticks), undefined);
  assert.equal(qpcTicksToStageSpansMs(), undefined);
  assert.equal(qpcTicksToStageSpansMs([1000, 1500, 1750, 2750], 1_000_000), undefined);
  assert.equal(qpcTicksToStageSpansMs(null, 1_000_000), undefined);
  assert.equal(qpcTicksToStageSpansMs(undefined, 1_000_000), undefined);
  assert.equal(qpcTicksToStageSpansMs([1000, 1500, Number.NaN, 2750, 2875], 1_000_000), undefined);
  assert.equal(qpcTicksToStageSpansMs([1000, 1500, 1750, 2750, Number.POSITIVE_INFINITY], 1_000_000), undefined);
  assert.equal(qpcTicksToStageSpansMs([-1, 0, 1, 2, 3], 1_000_000), undefined);
});

test('round29 qpcTicksToStageSpansMs defends against non-monotonic/backwards ticks without negative spans', () => {
  assert.equal(qpcTicksToStageSpansMs([1000, 900, 1750, 2750, 2875], 1_000_000), undefined);
  assert.equal(qpcTicksToStageSpansMs([1000, 1500, 1400, 2750, 2875], 1_000_000), undefined);
  assert.equal(qpcTicksToStageSpansMs([1000, 1500, 1750, 2750, 2000], 1_000_000), undefined);
  assert.equal(qpcTicksToStageSpansMs([1000, 1500, 1750, 2750, 2875], -10_000), undefined);
});

test('round29 LatencyTrace keeps capture_qpc_ms and omits qpcStageSpansMs unless spans are supplied', () => {
  const recorder = new InteractionTraceRecorder();
  const legacy = recorder.beginCapture(1, 555.25, 2, 100);
  assert.equal(legacy.capture_qpc_ms, 555.25);
  assert.equal('qpcStageSpansMs' in legacy, false);
  assert.equal(recorder.latest(), legacy);
  // Existing four-argument callers keep working; same-frame updates retain the old shape.
  const legacyAgain = recorder.beginCapture(1, 555.25, 3, 101);
  assert.equal(legacyAgain, legacy);
  assert.equal(legacyAgain.t_capture, 3);
  assert.equal('qpcStageSpansMs' in legacyAgain, false);

  const spans = qpcTicksToStageSpansMs([1000, 1500, 1750, 2750, 2875], 1_000_000);
  assert.ok(spans);
  const withSpans = recorder.beginCapture(2, 556.5, 4, 102, spans);
  assert.equal(withSpans.capture_qpc_ms, 556.5);
  assert.deepEqual(withSpans.qpcStageSpansMs, spans);
  const listed = recorder.listRecent(2).find((trace) => trace.frameSeq === 2);
  assert.deepEqual(listed?.qpcStageSpansMs, spans);
  // A later plain capture again omits the optional field entirely.
  const plain = recorder.beginCapture(3, 557.5, 1, 103);
  assert.equal('qpcStageSpansMs' in plain, false);
});

test('round29 local observe/paint/recall SLA observation is non-blocking diagnostics and keeps the 4-tool contract', async () => {
  const clock = new ManualClock();
  const observations: LocalSlaObservation[] = [];
  const rt = new NewtypeRuntime({
    permissionMode: 'full_access',
    slaBudget: { clock, softDegradeMs: 8000, hardSlaMs: 10_000 },
  });
  await rt.start();
  let paintAdvanceMs = 60;
  const handle = await startNewtypeMcpHttpServer(rt, {
    onLocalSlaObservation: (observation) => observations.push(observation),
    preparePaint: async (op) => {
      clock.advance(paintAdvanceMs);
      return op;
    },
  });
  try {
    const list = await postMcp(handle.url, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const names = list.result.tools.map((tool: { name: string }) => tool.name);
    assert.deepEqual(names, [...UNIVERSAL_MCP_TOOL_NAMES]);
    assert.equal(names.length, 4);

    const observeTool = list.result.tools.find((tool: { name: string }) => tool.name === 'newtype.observe');
    const inputProps = observeTool.inputSchema.properties;
    assert.match(inputProps.waitForVoiceMs.description, /long-poll/i);
    assert.match(inputProps.waitForVoiceMs.description, /10_000/);
    assert.match(inputProps.waitForUiEventMs.description, /long-poll/i);
    assert.match(inputProps.waitForUiEventMs.description, /10_000/);
    assert.equal(inputProps.waitForVoiceMs.maximum, 30_000);
    assert.equal(inputProps.waitForUiEventMs.maximum, 30_000);

    // 1. Observe: a local (no long-poll args) request records a timing sample.
    const observed = await callTool(handle.url, 2, 'newtype.observe', {});
    assert.equal(typeof observed.ts, 'number');
    assert.equal(typeof observed.rev, 'number');
    assert.equal(observed.viewMode, 'spotlight');
    assert.deepEqual(observations.map((o) => o.tool), ['newtype.observe']);
    assert.equal(observations[0]!.elapsedMs, 0);
    assert.equal(observations[0]!.localSlaMs, LOCAL_OP_SLA_MS);
    assert.equal(observations[0]!.withinLocalSla, true);
    assert.equal(observations[0]!.hardSlaMs, 10_000);
    assert.equal(observations[0]!.withinHardSla, true);

    // 2. Paint: the observer sees the simulated 60ms elapse (over the 50ms local budget).
    const paintResult = await callTool(handle.url, 3, 'newtype.paint', {
      op: { op: 'upsert', id: 'round29-sla', kind: 'text', rect: { x: 0, y: 0, width: 10, height: 10 }, content: 'sla' },
    });
    assert.deepEqual(Object.keys(paintResult).sort(), ['activeCount', 'id', 'ok', 'rev']);
    assert.equal(paintResult.ok, true);
    assert.equal(paintResult.id, 'round29-sla');
    assert.equal(paintResult.activeCount, 1);
    assert.deepEqual(observations.map((o) => o.tool), ['newtype.observe', 'newtype.paint']);
    assert.equal(observations[1]!.elapsedMs, 60);
    assert.equal(observations[1]!.withinLocalSla, false);
    assert.equal(observations[1]!.withinHardSla, true);
    clock.advance(50);
    paintAdvanceMs = 50;
    await callTool(handle.url, 4, 'newtype.paint', {
      op: { op: 'upsert', id: 'round29-sla-2', kind: 'text', rect: { x: 0, y: 0, width: 10, height: 10 }, content: 'sla2' },
    });
    assert.equal(observations[2]!.elapsedMs, 50);
    assert.equal(observations[2]!.withinLocalSla, true);

    // 3. Recall: response stays exactly {entries}; the observation is out-of-band.
    const recall = await callTool(handle.url, 5, 'newtype.recall', { limit: 5 });
    assert.deepEqual(Object.keys(recall), ['entries']);
    assert.ok(Array.isArray(recall.entries));
    assert.equal(observations[3]!.tool, 'newtype.recall');
    assert.equal(observations[3]!.elapsedMs, 0);

    // The diagnostics never leak into the model-visible structured response.
    for (const key of ['sla', 'localSla', 'slaObservation', 'onLocalSlaObservation']) {
      assert.equal(key in observed, false);
      assert.equal(key in paintResult, false);
      assert.equal(key in recall, false);
    }
  } finally {
    await handle.close();
    await rt.stop();
  }
});

test('round29 observe long-poll waits are excluded from local SLA observation', async () => {
  const clock = new ManualClock();
  const observations: LocalSlaObservation[] = [];
  const rt = new NewtypeRuntime({
    permissionMode: 'full_access',
    slaBudget: { clock, softDegradeMs: 8000, hardSlaMs: 10_000 },
  });
  await rt.start();
  const handle = await startNewtypeMcpHttpServer(rt, {
    onLocalSlaObservation: (observation) => observations.push(observation),
  });
  try {
    const longPolled = await callTool(handle.url, 1, 'newtype.observe', { waitForVoiceMs: 5 });
    assert.equal(typeof longPolled.ts, 'number');
    assert.equal(typeof longPolled.rev, 'number');
    assert.equal(observations.length, 0);
    await callTool(handle.url, 2, 'newtype.observe', {});
    assert.deepEqual(observations.map((o) => o.tool), ['newtype.observe']);
  } finally {
    await handle.close();
    await rt.stop();
  }
});

test('round29 a throwing local SLA observer never breaks the tool response', async () => {
  const rt = new NewtypeRuntime({ permissionMode: 'full_access' });
  await rt.start();
  let calls = 0;
  const handle = await startNewtypeMcpHttpServer(rt, {
    onLocalSlaObservation: () => {
      calls += 1;
      throw new Error('observer failed');
    },
  });
  try {
    const observed = await callTool(handle.url, 1, 'newtype.observe', {});
    assert.equal(typeof observed.ts, 'number');
    assert.equal(typeof observed.rev, 'number');
    assert.equal(observed.viewMode, 'spotlight');
    const recall = await callTool(handle.url, 2, 'newtype.recall', { limit: 1 });
    assert.deepEqual(Object.keys(recall), ['entries']);
    assert.equal(calls, 2);
  } finally {
    await handle.close();
    await rt.stop();
  }
});

test('round29 ipc-v1.schema.json parses and describes the production NDJSON pipe', () => {
  const schemaPath = resolve(repoRootFromTestFile(), 'native', 'protocol', 'ipc-v1.schema.json');
  const raw = readFileSync(schemaPath, 'utf8');
  const schema = JSON.parse(raw) as {
    $schema: string;
    title: string;
    description: string;
    $comment: string;
    type: string;
    required: string[];
    properties: { jsonrpc: { const: string }; method: { enum: string[] }; params: { type: string } };
  };
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(schema.type, 'object');
  assert.deepEqual(schema.required, ['jsonrpc', 'method', 'params']);
  assert.equal(schema.properties.jsonrpc.const, '2.0');
  assert.equal(schema.properties.params.type, 'object');
  const pipe = String.raw`\\.\pipe\newtype-layer1-v2`;
  assert.ok(schema.description.includes(pipe), 'description names the production pipe');
  assert.ok(schema.$comment.includes(pipe), 'comment names the production pipe');
  assert.match(schema.description.toLowerCase(), /newline-delimited json-rpc 2\.0/);
  assert.match(schema.$comment.toLowerCase(), /newline-delimited json-rpc 2\.0/);
  // The old framing/length-prefix naming must not survive anywhere in the schema text.
  assert.equal(raw.toLowerCase().includes('newtype-v1'), false);
  assert.equal(raw.toLowerCase().includes('length prefix'), false);
  assert.equal(raw.toLowerCase().includes('4-byte'), false);
  // The method enum tracks actual production Layer 1 RPC names, not the pre-v2 draft.
  assert.ok(schema.properties.method.enum.includes('layer1.observe'));
  assert.ok(schema.properties.method.enum.includes('layer1.captureStream.poll'));
  assert.ok(schema.properties.method.enum.includes('layer1.inputGap'));
});
