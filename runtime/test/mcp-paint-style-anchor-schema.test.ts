import assert from 'node:assert/strict';
import test from 'node:test';
import { NewtypeRuntime, startNewtypeMcpHttpServer, type PaintOp } from '../src/index.js';

const RECT = { x: 640, y: 360, width: 220, height: 72 };

function parseSseJson(text: string): any {
  const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
  assert.ok(dataLine, 'missing SSE data line in ' + text);
  return JSON.parse(dataLine.slice('data: '.length));
}
function mcpRequest(id: number, method: string, params: unknown = {}) {
  return { jsonrpc: '2.0', id, method, params };
}
async function postMcp(url: string, body: unknown) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(body) });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  return parseSseJson(text);
}
async function callTool(url: string, id: number, name: string, args: unknown): Promise<any> {
  const response = await postMcp(url, mcpRequest(id, 'tools/call', { name, arguments: args }));
  assert.ok(response.result, JSON.stringify(response));
  return response.result;
}
function upsertLayer(runtime: NewtypeRuntime, id: string): Extract<PaintOp, { op: 'upsert' }> {
  const layer = runtime.overlay.get(id);
  if (layer === undefined) assert.fail('missing overlay ' + id);
  if (layer.op !== 'upsert') assert.fail('overlay ' + id + ' is not an upsert');
  return layer;
}
async function withPaintServer(run: (runtime: NewtypeRuntime, url: string) => Promise<void>): Promise<void> {
  const runtime = new NewtypeRuntime({ permissionMode: 'full_access' });
  const handle = await startNewtypeMcpHttpServer(runtime);
  try { await run(runtime, handle.url); } finally { await handle.close(); }
}

test('MCP paint accepts documentKey and all six A3 optional style fields and preserves the exact payload', async () => {
  await withPaintServer(async (runtime, url) => {
    const listed = await postMcp(url, mcpRequest(1, 'tools/list'));
    const tools = listed.result.tools as Array<{ name: string }>;
    assert.deepEqual(tools.map((tool) => tool.name), ['newtype.observe', 'newtype.paint', 'newtype.act', 'newtype.recall']);
    assert.equal(tools.length, 4, 'newtype.paint schema extensions must not add top-level tools');
    const style = {
      backgroundRgb: [10, 20, 30], textRgb: [250, 250, 250], accentRgb: [255, 170, 0], opacity: 0.75,
      borderRadius: 0, padding: 12, lineHeight: 1.4, letterSpacing: -0.25, borderWidth: 2, textAlign: 'justify',
    };
    const anchor = {
      hwnd: 4242, rect: { x: 0.25, y: 0.5, width: 0.5, height: 0.2 },
      coordinateSpace: 'clientNormalized', scrollXRatio: 0.1, scrollYRatio: 0.2,
      hostKey: 'doc:test', documentHash: 'hash:abc', documentKey: 'doc:test:3',
    };
    const result = await callTool(url, 2, 'newtype.paint', {
      op: { op: 'upsert', id: 'mcp-a1-a3-full', kind: 'text', content: 'A1/A3 MCP passthrough', rect: RECT, style, anchor },
    });
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.equal(result.structuredContent.ok, true);
    const stored = upsertLayer(runtime, 'mcp-a1-a3-full');
    assert.deepEqual(stored.style, style);
    assert.deepEqual(stored.anchor, anchor);
    assert.equal(stored.anchor?.documentKey, 'doc:test:3');
  });
});

test('MCP paint accepts each new optional style field independently and documentKey on a legacy anchor', async () => {
  await withPaintServer(async (runtime, url) => {
    const cases: ReadonlyArray<readonly [string, unknown]> = [
      ['borderRadius', 0], ['padding', 8], ['lineHeight', 1.2],
      ['letterSpacing', 0.5], ['borderWidth', 1], ['textAlign', 'justify'],
    ];
    let requestId = 1;
    for (const [key, value] of cases) {
      const id = 'mcp-style-' + key;
      const style = { [key]: value };
      const result = await callTool(url, requestId++, 'newtype.paint', {
        op: { op: 'upsert', id, kind: 'text', content: 'partial style', rect: RECT, style },
      });
      assert.equal(result.isError, undefined, key + ': ' + JSON.stringify(result));
      assert.equal(result.structuredContent.ok, true);
      assert.deepEqual(upsertLayer(runtime, id).style, style, key + ' must survive MCP validation');
    }
    const anchor = { hwnd: 77, rect: { x: 1, y: 2, width: 30, height: 20 }, documentKey: 'doc:only-key' };
    const result = await callTool(url, requestId++, 'newtype.paint', {
      op: { op: 'upsert', id: 'mcp-anchor-document-key', kind: 'text', content: 'document scoped', rect: RECT, anchor },
    });
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.deepEqual(upsertLayer(runtime, 'mcp-anchor-document-key').anchor, anchor);
  });
});

test('MCP paint still rejects unknown style fields and an empty documentKey', async () => {
  await withPaintServer(async (runtime, url) => {
    const unknownStyle = await callTool(url, 1, 'newtype.paint', {
      op: { op: 'upsert', id: 'mcp-style-unknown', kind: 'text', content: 'nope', rect: RECT, style: { borderRadius: 0, unknownKey: 1 } },
    });
    assert.equal(unknownStyle.isError, true);
    assert.match(String(unknownStyle.content?.[0]?.text), /Unrecognized key/);
    const emptyDocumentKey = await callTool(url, 2, 'newtype.paint', {
      op: { op: 'upsert', id: 'mcp-anchor-empty-key', kind: 'text', content: 'nope', rect: RECT, anchor: { hwnd: 77, rect: { x: 1, y: 2, width: 30, height: 20 }, documentKey: '' } },
    });
    assert.equal(emptyDocumentKey.isError, true);
    assert.equal(runtime.overlay.get('mcp-style-unknown') as PaintOp | undefined, undefined);
    assert.equal(runtime.overlay.get('mcp-anchor-empty-key') as PaintOp | undefined, undefined);
  });
});
