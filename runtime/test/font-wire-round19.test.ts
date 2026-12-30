import assert from 'node:assert/strict';
import test from 'node:test';
import { InframeRuntime } from '../src/bridge.js';
import { startInframeMcpHttpServer } from '../src/mcp-transport.js';
import { OverlaySurfaceManager } from '../src/overlay.js';
import { InMemorySpatialLayerFS } from '../src/spatial-layerfs.js';
import type { PaintOp } from '../src/types.js';

const rect = { x: 10, y: 20, width: 240, height: 80 };
const styled = { fontSize: 18.5, fontWeight: 700, fontItalic: true, fontFamily: 'Consolas' } as const;
const fontKeys = ['fontSize', 'fontWeight', 'fontItalic', 'fontFamily'] as const;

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

test('Round19 inframe.paint accepts optional font fields on upsert/begin/delta/ready and forwards them unchanged', async () => {
  const rt = new InframeRuntime();
  const dispatched: PaintOp[] = [];
  const handle = await startInframeMcpHttpServer(rt, {
    paintSink: (op) => { dispatched.push(op); },
  });
  try {
    // upsert: all four optional font fields survive the zod parse, runtime state and native sink.
    const upsert = await postMcp(handle.url, mcpRequest(1, 'tools/call', {
      name: 'inframe.paint',
      arguments: { op: { op: 'upsert', id: 'font-upsert', rect, kind: 'text', content: 'styled', ...styled } },
    }));
    assert.equal(upsert.json.result.isError, undefined, JSON.stringify(upsert.json.result));
    const stored = rt.overlay.get('font-upsert');
    assert.ok(stored);
    for (const key of fontKeys) assert.equal(stored[key], styled[key], key);
    const sentUpsert = dispatched.at(-1);
    assert.ok(sentUpsert);
    assert.notEqual(sentUpsert.op, 'remove');
    if (sentUpsert.op === 'upsert') {
      for (const key of fontKeys) assert.equal(sentUpsert[key], styled[key], key);
    } else {
      assert.fail(`expected upsert dispatch, got ${sentUpsert.op}`);
    }
    assert.equal(JSON.stringify(sentUpsert).includes('font_size'), false, 'snake_case must never reach the wire');
    assert.equal(JSON.stringify(sentUpsert).includes('fontSize'), true);
    assert.deepEqual(JSON.parse(JSON.stringify(sentUpsert)), sentUpsert);

    // begin/delta/ready: font fields ride the streaming wire shape and merge like other rich fields.
    const begin = await postMcp(handle.url, mcpRequest(2, 'tools/call', {
      name: 'inframe.paint',
      arguments: { op: { op: 'begin', streamId: 'font-stream', rect, kind: 'text', content: 'a', fontSize: 16, fontFamily: 'Georgia' } },
    }));
    assert.equal(begin.json.result.isError, undefined, JSON.stringify(begin.json.result));
    assert.equal(rt.overlay.get('font-stream')?.fontSize, 16);
    assert.equal(rt.overlay.get('font-stream')?.fontFamily, 'Georgia');

    const delta = await postMcp(handle.url, mcpRequest(3, 'tools/call', {
      name: 'inframe.paint',
      arguments: { op: { op: 'delta', streamId: 'font-stream', contentDelta: 'b', fontWeight: 600, fontItalic: true } },
    }));
    assert.equal(delta.json.result.isError, undefined, JSON.stringify(delta.json.result));
    const afterDelta = rt.overlay.get('font-stream');
    assert.ok(afterDelta);
    assert.equal(afterDelta.content, 'ab');
    assert.equal(afterDelta.fontSize, 16, 'prior font size survives the delta');
    assert.equal(afterDelta.fontFamily, 'Georgia', 'prior font family survives the delta');
    assert.equal(afterDelta.fontWeight, 600);
    assert.equal(afterDelta.fontItalic, true);

    const ready = await postMcp(handle.url, mcpRequest(4, 'tools/call', {
      name: 'inframe.paint',
      arguments: { op: { op: 'ready', streamId: 'font-stream', fontSize: 21.5, fontFamily: 'Consolas' } },
    }));
    assert.equal(ready.json.result.isError, undefined, JSON.stringify(ready.json.result));
    const finalized = rt.overlay.get('font-stream');
    assert.ok(finalized);
    assert.equal(finalized.fontSize, 21.5);
    assert.equal(finalized.fontFamily, 'Consolas');
    assert.equal(finalized.fontWeight, 600);
    assert.equal(finalized.fontItalic, true);

    const streamDispatches = dispatched.slice(1);
    assert.deepEqual(streamDispatches.map((op) => op.op), ['begin', 'delta', 'ready']);
    const sentDelta = streamDispatches[1];
    assert.ok(sentDelta && sentDelta.op === 'delta');
    assert.equal(sentDelta.fontWeight, 600);
    assert.equal(sentDelta.fontItalic, true);
    assert.equal(JSON.stringify(sentDelta).includes('font_size'), false);
    const sentReady = streamDispatches[2];
    assert.ok(sentReady && sentReady.op === 'ready');
    assert.equal(sentReady.fontSize, 21.5);
    assert.equal(sentReady.fontFamily, 'Consolas');

    // Legacy no-style paints keep the exact pre-Round17 wire and runtime shape.
    const legacy = await postMcp(handle.url, mcpRequest(5, 'tools/call', {
      name: 'inframe.paint',
      arguments: { op: { op: 'upsert', id: 'font-legacy', rect, kind: 'text', content: 'plain' } },
    }));
    assert.equal(legacy.json.result.isError, undefined, JSON.stringify(legacy.json.result));
    const legacyStored = rt.overlay.get('font-legacy');
    assert.ok(legacyStored);
    for (const key of fontKeys) {
      assert.equal(Object.prototype.hasOwnProperty.call(legacyStored, key), false, `legacy patch must omit ${key}`);
    }
    const sentLegacy = dispatched.at(-1);
    assert.ok(sentLegacy);
    const legacyJson = JSON.parse(JSON.stringify(sentLegacy)) as Record<string, unknown>;
    for (const key of fontKeys) {
      assert.equal(Object.prototype.hasOwnProperty.call(legacyJson, key), false, `absent ${key} must not be serialized`);
    }
    assert.equal(JSON.stringify(sentLegacy).includes('font_size'), false);
  } finally {
    await handle.close();
  }
});

test('Round19 font fields survive streaming overlay and Spatial LayerFS merges without inventing defaults', () => {
  const overlay = new OverlaySurfaceManager();
  const begin: PaintOp = {
    op: 'begin', streamId: 's-font', rect, kind: 'text', content: 'a', fontSize: 16, fontFamily: 'Georgia',
  };
  overlay.applyFast(begin, 100);
  overlay.applyFast({ op: 'delta', streamId: 's-font', contentDelta: 'b', fontWeight: 600, fontItalic: true }, 110);
  let layer = overlay.get('s-font');
  assert.ok(layer);
  assert.equal(layer.fontSize, 16);
  assert.equal(layer.fontFamily, 'Georgia');
  assert.equal(layer.fontWeight, 600);
  assert.equal(layer.fontItalic, true);
  overlay.applyFast({ op: 'ready', streamId: 's-font', fontSize: 21.5, fontFamily: 'Consolas' }, 120);
  layer = overlay.get('s-font');
  assert.ok(layer);
  assert.equal(layer.fontSize, 21.5);
  assert.equal(layer.fontFamily, 'Consolas');
  assert.equal(layer.fontWeight, 600);
  assert.equal(layer.fontItalic, true);

  overlay.applyFast({ op: 'begin', streamId: 's-plain', rect, kind: 'text', content: 'a' }, 200);
  overlay.applyFast({ op: 'delta', streamId: 's-plain', contentDelta: 'b' }, 210);
  const plain = overlay.get('s-plain');
  assert.ok(plain);
  for (const key of fontKeys) {
    assert.equal(Object.prototype.hasOwnProperty.call(plain, key), false, `legacy stream must omit ${key}`);
  }

  const store = new InMemorySpatialLayerFS(8);
  const host = { hostKey: 'font-host' };
  store.applyFast(host, begin, 'main', 100);
  store.applyFast(host, { op: 'delta', streamId: 's-font', contentDelta: 'b', fontWeight: 600, fontItalic: true }, 'main', 110);
  store.applyFast(host, { op: 'ready', streamId: 's-font', fontSize: 21.5, fontFamily: 'Consolas' }, 'main', 120);
  const streamed = store.status('font-host', 'main')?.entries.find((entry) => entry.entryId === 's-font')?.op;
  assert.ok(streamed && streamed.op === 'upsert');
  assert.equal(streamed.fontSize, 21.5);
  assert.equal(streamed.fontWeight, 600);
  assert.equal(streamed.fontItalic, true);
  assert.equal(streamed.fontFamily, 'Consolas');
});

test('Round19 font zod fields stay strictly optional with native wire types', () => {
  const typed: PaintOp = { op: 'upsert', id: 'typed-font', rect, kind: 'text', content: 'x', fontSize: 18.5, fontWeight: 700, fontItalic: true, fontFamily: 'Segoe UI' };
  assert.equal(typed.op, 'upsert');
  const plain: PaintOp = { op: 'upsert', id: 'typed-plain', rect, kind: 'text', content: 'x' };
  assert.equal(plain.op, 'upsert');
});
