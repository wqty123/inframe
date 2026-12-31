import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NewtypeRuntime,
  UNIVERSAL_MCP_TOOL_NAMES,
  jsonToolResult,
  startNewtypeMcpHttpServer,
} from '../src/index.js';

interface RpcResponse {
  readonly status: number;
  readonly text: string;
  readonly json: any;
}

async function rawRpc(url: string, body: unknown): Promise<RpcResponse> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch {
    const line = text.split('\n').find((candidate) => candidate.startsWith('data: '));
    assert.ok(line, 'missing SSE data: ' + text.slice(0, 300));
    json = JSON.parse(line.slice('data: '.length));
  }
  return { status: res.status, text, json };
}

async function callTool(url: string, id: number, name: unknown, args: unknown): Promise<RpcResponse> {
  return rawRpc(url, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
}

function assertNoStackLeak(response: RpcResponse): void {
  assert.equal(/\n\s+at\s+/.test(response.text), false, 'error text must not contain a JS stack');
  assert.equal(response.text.includes('node_modules'), false, 'error text must not leak module paths');
  assert.equal(/[A-Za-z]:\\|\/runtime\/dist\//.test(response.text), false, 'error text must not leak filesystem paths');
}

test('top-level tool registry is frozen at exactly the four primitives and unknown tools fail closed', async () => {
  const expected = ['newtype.observe', 'newtype.paint', 'newtype.act', 'newtype.recall'];
  assert.deepEqual([...UNIVERSAL_MCP_TOOL_NAMES], expected);
  assert.equal(Object.isFrozen(UNIVERSAL_MCP_TOOL_NAMES), true, 'universal names are locked');
  const runtime = new NewtypeRuntime();
  const handle = await startNewtypeMcpHttpServer(runtime);
  try {
    const list = await rawRpc(handle.url, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const names = list.json.result.tools.map((tool: { name: string }) => tool.name);
    assert.deepEqual(names, expected);
    assert.equal(new Set(names).size, 4);
    assert.equal(list.json.result.tools.length, 4);

    let id = 2;
    for (const name of ['newtype.delete', 'newtype.observe ', 'INF...', 'newtype.paint.extra', '__proto__']) {
      const bad = await callTool(handle.url, id++, name, {});
      assert.equal(bad.json.error?.code, -32602, name);
      assert.match(bad.json.error.message, /not found|disabled/i, name);
      assertNoStackLeak(bad);
    }
    const badNameType = await callTool(handle.url, id++, 42, {});
    assert.ok(badNameType.json.error || badNameType.json.result?.isError === true);

    // The transport is still healthy after rejections.
    const ok = await callTool(handle.url, id++, 'newtype.observe', {});
    assert.equal(ok.json.result.isError, undefined);
    assert.ok(ok.json.result.structuredContent);
  } finally {
    await handle.close();
  }
});

test('non-object, null or malformed arguments are strictly rejected without transport poisoning', async () => {
  const runtime = new NewtypeRuntime();
  const handle = await startNewtypeMcpHttpServer(runtime);
  try {
    let id = 1;
    for (const args of [null, [], 'text', 7, true]) {
      const bad = await callTool(handle.url, id++, 'newtype.observe', args);
      assert.equal(bad.json.error?.code, -32602, String(args));
      assert.match(bad.json.error.message, /Invalid tools\/call request|expected record/i, String(args));
      assertNoStackLeak(bad);
    }
    const unknownField = await callTool(handle.url, id++, 'newtype.observe', { bogus: true });
    assert.equal(unknownField.json.result.isError, true);
    assert.match(unknownField.json.result.content[0].text, /Input validation error/);

    const ok = await callTool(handle.url, id++, 'newtype.observe', {});
    assert.equal(ok.json.result.isError, undefined);
  } finally {
    await handle.close();
  }
});

test('oversized strings, deeply nested payloads, invalid nowTs and malformed trace hints fail closed with no stack', async () => {
  const runtime = new NewtypeRuntime();
  const handle = await startNewtypeMcpHttpServer(runtime);
  try {
    let id = 1;
    const paintOp = { op: 'upsert', id: 'mcp-edge', rect: { x: 1, y: 2, width: 10, height: 10 }, kind: 'text', content: 'ok' };

    const hugeContent = await callTool(handle.url, id++, 'newtype.paint', { op: { ...paintOp, content: 'x'.repeat(40_000) } });
    assert.equal(hugeContent.json.result.isError, true);
    assert.match(hugeContent.json.result.content[0].text, /Invalid input|too_big|exceeds/i);
    assertNoStackLeak(hugeContent);

    let deep: unknown = 'leaf';
    for (let i = 0; i < 40; i += 1) deep = [deep];
    const deepAct = await callTool(handle.url, id++, 'newtype.act', {
      action: { id: 'deep-1', kind: 'desktop_op', summary: 'deep', payload: { nested: deep } },
    });
    assert.equal(deepAct.json.result.isError, true);
    assert.match(deepAct.json.result.content[0].text, /nesting|Invalid input/i);
    assertNoStackLeak(deepAct);

    for (const nowTs of [-1, 1e20, 1e300]) {
      const bad = await callTool(handle.url, id++, 'newtype.paint', { op: paintOp, nowTs });
      assert.equal(bad.json.result.isError, true, 'nowTs ' + nowTs);
      assertNoStackLeak(bad);
    }

    const malformedTraces: unknown[] = [
      { t_prefill: -1 }, { t_decode: 1e9 }, { fresh_prefill_tokens: 1.5 },
      { bogus: 1 }, [], 'trace',
    ];
    for (const trace of malformedTraces) {
      const bad = await callTool(handle.url, id++, 'newtype.act', {
        action: { id: 'trace-1', kind: 'desktop_op', summary: 'x' }, trace,
      });
      assert.equal(bad.json.result.isError, true, JSON.stringify(trace));
      assertNoStackLeak(bad);
    }

    // None of the rejected calls mutated the overlay or wedged the transport.
    assert.equal(runtime.overlay.activeCount(1000), 0);
    const ok = await callTool(handle.url, id++, 'newtype.paint', { op: paintOp });
    assert.equal(ok.json.result.isError, undefined);
    assert.equal(ok.json.result.structuredContent.ok, true);

    const recallOverlong = await callTool(handle.url, id++, 'newtype.recall', { text: 'x'.repeat(300) });
    assert.equal(recallOverlong.json.result.isError, true);
    assertNoStackLeak(recallOverlong);
  } finally {
    await handle.close();
  }
});

test('handler-thrown errors and unserializable results are reported safely without stack leakage', async () => {
  const runtime = new NewtypeRuntime();
  const handle = await startNewtypeMcpHttpServer(runtime);
  try {
    const thrown = await callTool(handle.url, 1, 'newtype.act', {
      action: { id: 'no-driver', kind: 'desktop_op', summary: 'x' },
    });
    assert.equal(thrown.json.result.isError, true);
    assert.match(thrown.json.result.content[0].text, /No RuntimeActionDriver/);
    assertNoStackLeak(thrown);
    const healthy = await callTool(handle.url, 2, 'newtype.observe', {});
    assert.equal(healthy.json.result.isError, undefined);
    const list = await rawRpc(handle.url, { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
    assert.equal(list.json.result.tools.length, 4);
  } finally {
    await handle.close();
  }

  const circular: Record<string, unknown> = { ok: true };
  circular.self = circular;
  const circularResult = jsonToolResult(circular);
  assert.equal(circularResult.isError, true);
  assert.equal((circularResult.structuredContent as { code?: string }).code, 'RESULT_SERIALIZATION_FAILED');
  assert.equal(JSON.stringify(circularResult).includes('circular'), false, 'internal error text must not leak');
  assert.doesNotThrow(() => JSON.parse(circularResult.content[0]!.text));

  const bigintResult = jsonToolResult({ n: 1n });
  assert.equal(bigintResult.isError, true);
  assert.equal((bigintResult.structuredContent as { code?: string }).code, 'RESULT_SERIALIZATION_FAILED');

  const normal = jsonToolResult({ ok: true, value: 1 });
  assert.equal(normal.isError, undefined);
  assert.deepEqual(normal.structuredContent, { ok: true, value: 1 });
});
