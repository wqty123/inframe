import assert from 'node:assert/strict';
import test from 'node:test';
import { NewtypeRuntime } from '../src/bridge.js';
import { startNewtypeMcpHttpServer } from '../src/mcp-transport.js';
import { OverlaySurfaceManager } from '../src/overlay.js';
import { InMemorySpatialLayerFS } from '../src/spatial-layerfs.js';
import {
  LOCAL_DO_PROTOCOL_VERSION,
  applyLocalDoProtocol,
  assertLocalDoProtocol,
  emptyLocalDoReplayState,
  localDoProtocolSchema,
  mergeLocalDoProtocol,
  replayLocalDoProtocols,
  validateLocalDoProtocol,
  type LocalDoProtocol,
} from '../src/index.js';
import type { PaintOp } from '../src/types.js';

const rect = { x: 10, y: 20, width: 240, height: 80 };

const stepA = { stepId: 'a', type: 'annotation' as const, text: 'local note', targetObjectId: 'obj-1', rect, interactive: true };
const stepB = { stepId: 'b', type: 'formula' as const, latex: 'x^2', display: true, point: { x: 20, y: 30 } };
const stepC = { stepId: 'c', type: 'curve' as const, points: [{ x: 0, y: 0 }, { x: 30, y: 10 }, { x: 80, y: 20 }], closed: false, smooth: true };
const stepD = { stepId: 'd', type: 'callout' as const, text: 'see here', from: { x: 0, y: 0 }, to: { x: 40, y: 50 }, arrow: true };
const stepE = { stepId: 'e', type: 'label' as const, text: 'side note', point: { x: 50, y: 60 } };

function protocol(
  steps: unknown,
  extra: { readonly mode?: 'replace' | 'append'; readonly playback?: 'immediate' | 'manual' } = {},
): LocalDoProtocol {
  return { protocol: LOCAL_DO_PROTOCOL_VERSION, steps: steps as LocalDoProtocol['steps'], ...extra };
}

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

test('localDo validator accepts all five step types and preserves the structured payload', () => {
  const input = protocol([stepA, stepB, stepC, stepD, stepE], { mode: 'append', playback: 'manual' });
  const checked = validateLocalDoProtocol(input);
  assert.equal(checked.ok, true);
  if (!checked.ok) return;
  assert.equal(checked.value.protocol, LOCAL_DO_PROTOCOL_VERSION);
  assert.deepEqual(checked.value.steps, [stepA, stepB, stepC, stepD, stepE]);
  assert.equal(checked.value.mode, 'append');
  assert.equal(checked.value.playback, 'manual');
  assert.equal(localDoProtocolSchema.safeParse(input).success, true);
  assert.deepEqual(assertLocalDoProtocol(input), input);
  assert.deepEqual(validateLocalDoProtocol(protocol([])).ok, true, 'an empty replace snapshot can clear local steps');
});

test('localDo validator rejects malformed, duplicate, unbounded and extra-field payloads fail closed', () => {
  const cases: Array<{ name: string; value: unknown; path?: string }> = [
    { name: 'missing protocol', value: { steps: [] }, path: 'protocol' },
    { name: 'wrong protocol', value: { protocol: 'newtype.local-do.v0', steps: [] }, path: 'protocol' },
    { name: 'unknown step type', value: protocol([{ stepId: 'x', type: 'video', text: 'x' }]) },
    { name: 'blank stepId', value: protocol([{ stepId: '  ', type: 'label', text: 'x' }]), path: 'steps.0.stepId' },
    { name: 'blank label text', value: protocol([{ stepId: 'x', type: 'label', text: '   ' }]) },
    { name: 'blank formula', value: protocol([{ stepId: 'x', type: 'formula', latex: '' }]) },
    { name: 'one point curve', value: protocol([{ stepId: 'x', type: 'curve', points: [{ x: 0, y: 0 }] }]) },
    { name: 'non-finite curve point', value: protocol([{ stepId: 'x', type: 'curve', points: [{ x: 0, y: 0 }, { x: Number.NaN, y: 1 }] }]) },
    { name: 'callout missing target point', value: protocol([{ stepId: 'x', type: 'callout', text: 'x', from: { x: 0, y: 0 } }]) },
    { name: 'zero-size rect', value: protocol([{ stepId: 'x', type: 'label', text: 'x', rect: { x: 0, y: 0, width: 0, height: 10 } }]) },
    { name: 'duplicate stepId', value: protocol([stepA, stepA]), path: 'steps.1.stepId' },
    { name: 'unknown field', value: protocol([{ ...stepA, unexpected: true }]) },
    { name: 'unknown mode', value: { ...protocol([]), mode: 'merge' } },
    { name: 'unknown playback', value: { ...protocol([]), playback: 'fast' } },
    { name: 'too many steps', value: protocol(Array.from({ length: 129 }, (_, i) => ({ stepId: 's' + i, type: 'label', text: 'x' }))) },
  ];
  for (const entry of cases) {
    const checked = validateLocalDoProtocol(entry.value);
    assert.equal(checked.ok, false, entry.name);
    if (checked.ok) continue;
    assert.ok(checked.issues.length > 0, entry.name + ' should expose at least one issue');
    if (entry.path) {
      assert.ok(checked.issues.some((issue) => issue.path === entry.path), entry.name + ' path: ' + JSON.stringify(checked.issues));
    }
    assert.equal(localDoProtocolSchema.safeParse(entry.value).success, false, entry.name + ' schema');
  }
  assert.throws(() => assertLocalDoProtocol({ protocol: LOCAL_DO_PROTOCOL_VERSION, steps: [stepA, stepA] }), /invalid localDo: .*duplicate stepId/);
});

test('localDo replay is deterministic, supports append-by-stepId and replace snapshots', () => {
  const first = applyLocalDoProtocol(undefined, protocol([stepA, stepB], { playback: 'manual' }));
  assert.deepEqual(first.steps.map((step) => step.stepId), ['a', 'b']);
  assert.equal(first.playback, 'manual');

  const updatedA = { ...stepA, text: 'updated note' };
  const second = applyLocalDoProtocol(first, protocol([updatedA, stepC], { mode: 'append' }));
  assert.deepEqual(second.steps.map((step) => step.stepId), ['a', 'b', 'c']);
  assert.equal(second.steps[0]!.stepId, 'a');
  assert.equal((second.steps[0] as typeof stepA).text, 'updated note');
  assert.equal(second.playback, 'manual', 'append without playback keeps the previous playback mode');
  assert.deepEqual(second.steps[2], stepC);

  const merged = mergeLocalDoProtocol(protocol([stepA, stepB]), protocol([updatedA, stepC], { mode: 'append' }));
  assert.equal(merged.mode, 'replace', 'a materialized snapshot is always replace-shaped');
  assert.deepEqual(merged.steps.map((step) => step.stepId), ['a', 'b', 'c']);
  assert.equal((merged.steps[0] as typeof stepA).text, 'updated note');
  assert.deepEqual(mergeLocalDoProtocol(undefined, protocol([stepD])), protocol([stepD]));

  const replaced = applyLocalDoProtocol(second, protocol([stepD, stepE], { playback: 'immediate' }));
  assert.deepEqual(replaced.steps.map((step) => step.stepId), ['d', 'e']);
  assert.equal(replaced.playback, 'immediate');

  const again = replayLocalDoProtocols([
    protocol([stepA, stepB], { playback: 'manual' }),
    protocol([updatedA, stepC], { mode: 'append' }),
    protocol([stepD], { mode: 'append' }),
  ]);
  assert.ok(again);
  assert.deepEqual(again.steps.map((step) => step.stepId), ['a', 'b', 'c', 'd']);
  assert.deepEqual(again, replayLocalDoProtocols([
    protocol([stepA, stepB], { playback: 'manual' }),
    protocol([updatedA, stepC], { mode: 'append' }),
    protocol([stepD], { mode: 'append' }),
  ]), 'replay is deterministic');
  assert.equal(replayLocalDoProtocols([protocol([stepA]), { protocol: 'bad', steps: [] }]), null);
  assert.deepEqual(replayLocalDoProtocols([]), emptyLocalDoReplayState());
});

test('OverlaySurfaceManager carries localDo on begin/delta/ready and merges append streams', () => {
  const overlay = new OverlaySurfaceManager();
  const begin: PaintOp = { op: 'begin', streamId: 'ld-direct', rect, kind: 'text', content: 'a', localDo: protocol([stepA]) };
  overlay.applyFast(begin, 100);
  assert.deepEqual(overlay.get('ld-direct')?.localDo?.steps, [stepA]);
  overlay.applyFast({ op: 'delta', streamId: 'ld-direct', contentDelta: 'b', localDo: protocol([{ ...stepA, text: 'changed' }, stepC], { mode: 'append' }) }, 110);
  let layer = overlay.get('ld-direct');
  assert.ok(layer);
  assert.deepEqual(layer.localDo?.steps.map((step) => step.stepId), ['a', 'c']);
  assert.equal((layer.localDo?.steps[0] as typeof stepA).text, 'changed');
  overlay.applyFast({ op: 'delta', streamId: 'ld-direct', contentDelta: 'c' }, 120);
  layer = overlay.get('ld-direct');
  assert.deepEqual(layer?.localDo?.steps.map((step) => step.stepId), ['a', 'c'], 'a delta without localDo preserves prior local steps');
  overlay.applyFast({ op: 'ready', streamId: 'ld-direct', localDo: protocol([stepE], { mode: 'append' }) }, 130);
  layer = overlay.get('ld-direct');
  assert.equal(layer?.content, 'abc');
  assert.deepEqual(layer?.localDo?.steps.map((step) => step.stepId), ['a', 'c', 'e']);
  assert.equal(layer?.localDo?.mode, 'replace');
});

test('InMemorySpatialLayerFS persists appended localDo steps on the committed stream', () => {
  const store = new InMemorySpatialLayerFS(8);
  const host = { hostKey: 'ld-host' };
  store.applyFast(host, { op: 'begin', streamId: 'ld-store', rect, kind: 'text', content: 'a', localDo: protocol([stepA]) }, 'main', 100);
  store.applyFast(host, { op: 'delta', streamId: 'ld-store', contentDelta: 'b', localDo: protocol([stepC], { mode: 'append' }) }, 'main', 110);
  store.applyFast(host, { op: 'ready', streamId: 'ld-store', localDo: protocol([stepE], { mode: 'append' }) }, 'main', 120);
  const streamed = store.status('ld-host', 'main')?.entries.find((entry) => entry.entryId === 'ld-store')?.op;
  assert.ok(streamed && streamed.op === 'upsert');
  assert.equal(streamed.content, 'ab');
  assert.deepEqual(streamed.localDo?.steps.map((step) => step.stepId), ['a', 'c', 'e']);
  assert.equal(streamed.localDo?.mode, 'replace');
});

test('newtype.paint accepts localDo on upsert/begin/delta/ready, keeps 4 primitives and legacy wire unchanged', async () => {
  const runtime = new NewtypeRuntime();
  const dispatched: PaintOp[] = [];
  const handle = await startNewtypeMcpHttpServer(runtime, { paintSink: (op) => { dispatched.push(op); } });
  try {
    const listed = await postMcp(handle.url, mcpRequest(1, 'tools/list', {}));
    const tools = listed.json.result.tools as Array<{ name: string; inputSchema?: unknown }>;
    assert.deepEqual(tools.map((tool) => tool.name), ['newtype.observe', 'newtype.paint', 'newtype.act', 'newtype.recall']);
    const paintTool = tools.find((tool) => tool.name === 'newtype.paint');
    assert.ok(paintTool);
    assert.ok(JSON.stringify(paintTool.inputSchema).includes('localDo'), 'paint input schema advertises localDo');

    const upsert = await postMcp(handle.url, mcpRequest(2, 'tools/call', {
      name: 'newtype.paint',
      arguments: { op: { op: 'upsert', id: 'ld-upsert', rect, kind: 'text', content: 'base', localDo: protocol([stepA, stepB]) } },
    }));
    assert.equal(upsert.json.result.isError, undefined, JSON.stringify(upsert.json.result));
    assert.deepEqual(runtime.overlay.get('ld-upsert')?.localDo, protocol([stepA, stepB]));
    const sentUpsert = dispatched.at(-1);
    assert.ok(sentUpsert && sentUpsert.op === 'upsert');
    assert.deepEqual(sentUpsert.localDo, protocol([stepA, stepB]));

    const begin = await postMcp(handle.url, mcpRequest(3, 'tools/call', {
      name: 'newtype.paint',
      arguments: { op: { op: 'begin', streamId: 'ld-stream', rect, kind: 'text', content: 'a', localDo: protocol([stepA], { playback: 'manual' }) } },
    }));
    assert.equal(begin.json.result.isError, undefined, JSON.stringify(begin.json.result));
    assert.deepEqual(runtime.overlay.get('ld-stream')?.localDo?.steps, [stepA]);
    assert.equal(runtime.overlay.get('ld-stream')?.localDo?.playback, 'manual');

    const delta = await postMcp(handle.url, mcpRequest(4, 'tools/call', {
      name: 'newtype.paint',
      arguments: { op: { op: 'delta', streamId: 'ld-stream', contentDelta: 'b', localDo: protocol([{ ...stepA, text: 'changed' }, stepC], { mode: 'append' }) } },
    }));
    assert.equal(delta.json.result.isError, undefined, JSON.stringify(delta.json.result));
    let layer = runtime.overlay.get('ld-stream');
    assert.deepEqual(layer?.localDo?.steps.map((step) => step.stepId), ['a', 'c']);
    assert.equal((layer?.localDo?.steps[0] as typeof stepA).text, 'changed');
    assert.equal(layer?.localDo?.playback, 'manual');

    const deltaWithout = await postMcp(handle.url, mcpRequest(5, 'tools/call', {
      name: 'newtype.paint',
      arguments: { op: { op: 'delta', streamId: 'ld-stream', contentDelta: 'c' } },
    }));
    assert.equal(deltaWithout.json.result.isError, undefined, JSON.stringify(deltaWithout.json.result));
    layer = runtime.overlay.get('ld-stream');
    assert.deepEqual(layer?.localDo?.steps.map((step) => step.stepId), ['a', 'c']);

    const ready = await postMcp(handle.url, mcpRequest(6, 'tools/call', {
      name: 'newtype.paint',
      arguments: { op: { op: 'ready', streamId: 'ld-stream', localDo: protocol([stepE], { mode: 'append', playback: 'immediate' }) } },
    }));
    layer = runtime.overlay.get('ld-stream');
    assert.equal(ready.json.result.isError, undefined, JSON.stringify(ready.json.result));
    assert.equal(layer?.content, 'abc');
    assert.deepEqual(layer?.localDo?.steps.map((step) => step.stepId), ['a', 'c', 'e']);
    assert.equal(layer?.localDo?.mode, 'replace');

    const legacy = await postMcp(handle.url, mcpRequest(7, 'tools/call', {
      name: 'newtype.paint',
      arguments: { op: { op: 'upsert', id: 'ld-legacy', rect, kind: 'text', content: 'plain' } },
    }));
    assert.equal(legacy.json.result.isError, undefined, JSON.stringify(legacy.json.result));
    assert.equal(Object.prototype.hasOwnProperty.call(runtime.overlay.get('ld-legacy'), 'localDo'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(dispatched.at(-1), 'localDo'), false);

    const invalid = await postMcp(handle.url, mcpRequest(8, 'tools/call', {
      name: 'newtype.paint',
      arguments: { op: { op: 'upsert', id: 'ld-invalid', rect, kind: 'text', content: 'bad', localDo: protocol([stepA, stepA]) } },
    }));
    assert.equal(invalid.json.result.isError, true, JSON.stringify(invalid.json.result));
    assert.equal(runtime.overlay.get('ld-invalid'), undefined);
  } finally {
    await handle.close();
  }
});
