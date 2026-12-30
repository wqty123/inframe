import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import * as vm from 'node:vm';
import { InframeRuntime, parseTableEditEvent, startInframeMcpHttpServer, type Rect, type UiEvent } from '../src/index.js';

const HOST_URL = new URL('../../../native/win-layer1/assets/l1-host/host.js', import.meta.url);
const hostJs = readFileSync(HOST_URL, 'utf8');
const pureStart = hostJs.indexOf('// <l1-table-edit-pure>');
const pureEnd = hostJs.indexOf('// </l1-table-edit-pure>', pureStart);
assert.ok(pureStart >= 0 && pureEnd > pureStart, 'table edit pure block exists');
const pureSource = hostJs.slice(pureStart, pureEnd);

function loadProducer() {
  const ctx: any = {};
  vm.createContext(ctx);
  vm.runInContext(pureSource + '\n;globalThis.__producer={evaluateTableEditCommit,buildTableEditEventDetails,buildTableEditPayload};', ctx);
  return ctx.__producer as {
    evaluateTableEditCommit(input: unknown, last: unknown, nowMs: number): { kind: string; payload: any; next: any; reason: string };
    buildTableEditEventDetails(payload: unknown, atMs: number): any;
    buildTableEditPayload(input: unknown): any;
  };
}

function producerWire(nowMs: number) {
  const p = loadProducer();
  const outcome = p.evaluateTableEditCommit({
    overlayId: 'tbl-323', rev: 0, row: 1, col: 1, rowCount: 2, columnCount: 2,
    value: '42', previousValue: '88', editSeq: 1,
  }, null, nowMs);
  assert.equal(outcome.kind, 'commit');
  const details = p.buildTableEditEventDetails(outcome.payload, nowMs);
  assert.ok(details);
  assert.deepEqual(JSON.parse(JSON.stringify(details.data)), JSON.parse(JSON.stringify({ ...outcome.payload, tsMs: nowMs })));
  // This is exactly sendUiEvent -> post with its protocolVersion/kind envelope.
  return { protocolVersion: 1, kind: 'interaction', cardId: 'tbl-323', action: 'table_edit', tsMs: nowMs, ...details };
}

test('#323 Slice 2: actual host producer payload round-trips through runtime table edit with exact mirror', async () => {
  const nowMs = 1_760_000_001_000;
  // JSON clone crosses the vm realm boundary just as the browser postMessage does.
  const wire = JSON.parse(JSON.stringify(producerWire(nowMs)));
  assert.deepEqual(Object.keys(wire.data).sort(), ['cell','editId','overlayId','previousValue','rev','source','tsMs']);
  assert.equal('rowIndex' in wire, false); assert.equal('columnIndex' in wire, false);
  const parsed = parseTableEditEvent(wire); assert.equal(parsed.ok, true);
  const rt = new InframeRuntime(); await rt.start(); const callbacks: any[] = []; rt.onTableEdit((event) => callbacks.push(event));
  try {
    rt.paint({ op: 'upsert', id: 'tbl-323', rect: { x: 0, y: 0, width: 400, height: 120 } as Rect, kind: 'text', content: 'table',
      table: { columns: ['Name', 'Score'], rows: [['Ada', '95'], ['Bob', '88']], sortable: true, editable: true } });
    rt.ingestUiEvents([wire as unknown as UiEvent]);
    assert.equal(callbacks.length, 1); assert.equal(callbacks[0].nextRev, 1);
    assert.deepEqual(callbacks[0].cell, { row: 1, col: 1, value: '42' });
    assert.equal(callbacks[0].previousValue, '88'); assert.equal(callbacks[0].source, 'contenteditable');
    assert.equal(callbacks[0].escapedValue, '42');
    assert.deepEqual(rt.overlay.get('tbl-323')?.table?.rows, [['Ada', '95'], ['Bob', '42']]);
    const before = JSON.stringify(rt.overlay.get('tbl-323')?.table);
    const legacy = { protocolVersion: 1, kind: 'interaction', cardId: 'tbl-323', action: 'table_edit', event: 'table_edit', tsMs: nowMs, rowIndex: 0, columnIndex: 0, value: 'BAD' } as unknown as UiEvent;
    rt.ingestUiEvents([legacy]);
    assert.equal(callbacks.length, 1, 'legacy rowIndex/columnIndex producer shape is rejected, not silently accepted');
    assert.equal(JSON.stringify(rt.overlay.get('tbl-323')?.table), before);
  } finally { await rt.stop(); }
});

function parseRpcText(text: string): any {
  try { return JSON.parse(text); } catch { const line = text.split('\n').find((l) => l.startsWith('data: ')); assert.ok(line, text.slice(0, 200)); return JSON.parse(line.slice(6)); }
}
async function callMcp(url: string, id: number, name: string, args: unknown): Promise<any> {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) });
  const text = await res.text(); assert.equal(res.status, 200, text.slice(0, 300));
  const msg = parseRpcText(text); assert.ifError(msg.error); assert.notEqual(msg.result?.isError, true, JSON.stringify(msg.result));
  return msg.result?.structuredContent ?? JSON.parse(msg.result?.content?.[0]?.text ?? '{}');
}

test('#323 streaming KaTeX: inframe.paint begin/delta/ready accepts deltas without repeated format and accumulates exact source', async () => {
  const rt = new InframeRuntime(); const server = await startInframeMcpHttpServer(rt);
  try {
    const rect = { x: 20, y: 30, width: 480, height: 180 };
    const begin = await callMcp(server.url, 1, 'inframe.paint', { op: { op: 'begin', streamId: 'math-323', rect, kind: 'diagram', content: '', diagram: { format: 'katex', content: '' } } });
    assert.equal(begin.ok, true);
    assert.equal(rt.overlay.get('math-323')?.diagram?.format, 'katex');
    const first = await callMcp(server.url, 2, 'inframe.paint', { op: { op: 'delta', streamId: 'math-323', diagram: { contentDelta: '\\frac{' } } });
    assert.equal(first.ok, true);
    assert.equal(rt.overlay.get('math-323')?.diagram?.content, '\\frac{');
    await callMcp(server.url, 3, 'inframe.paint', { op: { op: 'delta', streamId: 'math-323', diagram: { contentDelta: 'a}{b}' } } });
    assert.equal(rt.overlay.get('math-323')?.diagram?.content, '\\frac{a}{b}');
    const ready = await callMcp(server.url, 4, 'inframe.paint', { op: { op: 'ready', streamId: 'math-323', diagram: { contentDelta: '}' } } });
    assert.equal(ready.ok, true);
    const final = rt.overlay.get('math-323');
    assert.equal(final?.diagram?.format, 'katex'); assert.equal(final?.diagram?.content, '\\frac{a}{b}}');
  } finally { await server.close(); }
});
