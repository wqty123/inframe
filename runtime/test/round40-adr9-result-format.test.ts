import test from 'node:test';
import assert from 'node:assert/strict';
import { InframeRuntime, startInframeMcpHttpServer } from '../src/index.js';
import { jsonToolResult, resolveMcpResultFormat } from '../src/mcp-transport.js';

const ENV_KEY = 'INFRAME_MCP_RESULT_FORMAT';

function restoreEnv(previous: string | undefined): void {
  if (previous === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = previous;
}

function parseSseJson(text: string): any {
  const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
  assert.ok(dataLine, `missing SSE data line in ${text.slice(0, 200)}`);
  return JSON.parse(dataLine.slice('data: '.length));
}

async function callToolResult(url: string, id: number, name: string, args: unknown): Promise<any> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await res.text();
  assert.equal(res.status, 200, text.slice(0, 300));
  const json = parseSseJson(text);
  assert.equal(json.error, undefined, JSON.stringify(json.error));
  assert.equal(json.result?.isError, undefined, JSON.stringify(json.result).slice(0, 500));
  return json.result;
}

function assertDualResult(result: any, expected: Record<string, unknown>): void {
  assert.deepEqual(result, {
    content: [{ type: 'text', text: JSON.stringify(expected) }],
    structuredContent: expected,
  });
}

test('round40 ADR-9 jsonToolResult defaults to dual and reads INFRAME_MCP_RESULT_FORMAT per call', () => {
  const previous = process.env[ENV_KEY];
  const value = { ok: true, rev: 7, nested: { list: [1, 'two', null], flags: [true, false] } };
  try {
    delete process.env[ENV_KEY];
    assert.equal(resolveMcpResultFormat(), 'dual');
    const defaultDual = jsonToolResult(value);
    assert.equal(defaultDual.structuredContent, value);
    assert.deepEqual(defaultDual, {
      content: [{ type: 'text', text: JSON.stringify(value) }],
      structuredContent: value,
    });
    assert.deepEqual(Object.keys(defaultDual), ['content', 'structuredContent']);

    process.env[ENV_KEY] = 'dual';
    assert.equal(resolveMcpResultFormat(), 'dual');
    assertDualResult(jsonToolResult(value), value);
    assert.equal(jsonToolResult(value).content[0]?.type, 'text');
    assert.deepEqual(JSON.parse(jsonToolResult(value).content[0]!.text), value);

    process.env[ENV_KEY] = 'structured';
    assert.equal(resolveMcpResultFormat(), 'structured');
    const structured = jsonToolResult(value);
    assert.equal(structured.structuredContent, value);
    assert.deepEqual(structured, { content: [], structuredContent: value });
    assert.equal(structured.content.length, 0);
    assert.equal(JSON.stringify(structured), JSON.stringify({ content: [], structuredContent: value }));
    assert.equal(JSON.stringify(structured).length < JSON.stringify(defaultDual).length, true);

    // Unknown, empty, whitespace-padded and differently cased values all fall back to dual.
    for (const invalid of ['json', '', 'structured ', ' Structured ', 'STRUCTURED', 'text', '1']) {
      process.env[ENV_KEY] = invalid;
      assert.equal(resolveMcpResultFormat(), 'dual', `format for ${JSON.stringify(invalid)}`);
      assertDualResult(jsonToolResult(value), value);
    }
  } finally {
    restoreEnv(previous);
  }
});

test('round40 ADR-9 real inframe.recall tools/call path honors dual, structured, and fallback per call', async () => {
  const previous = process.env[ENV_KEY];
  delete process.env[ENV_KEY];
  const rt = new InframeRuntime({ permissionMode: 'full_access' });
  const handle = await startInframeMcpHttpServer(rt);
  try {
    rt.ledger.append({
      ts: 1_000,
      kind: 'note',
      text: 'round40 dual default',
      metadata: { round: 40, nested: { flags: [true, null, 3], label: 'ADR-9' } },
    });
    rt.ledger.append({
      ts: 2_000,
      kind: 'note',
      text: 'round40 structured result',
      metadata: { round: 40, tags: ['mcp', 'serialization'], count: 2 },
    });
    const expected = { entries: [...rt.recall({ limit: 5 })] };
    assert.equal(expected.entries.length, 2);

    // Unset: backward-compatible dual text block plus structuredContent.
    const defaultResult = await callToolResult(handle.url, 1, 'inframe.recall', { limit: 5 });
    assertDualResult(defaultResult, expected);

    // Structured: content is an empty array and structuredContent is complete/deep equal.
    process.env[ENV_KEY] = 'structured';
    const structuredResult = await callToolResult(handle.url, 2, 'inframe.recall', { limit: 5 });
    assert.deepEqual(structuredResult, { content: [], structuredContent: expected });
    assert.equal(structuredResult.content.length, 0);
    assert.deepEqual(structuredResult.structuredContent, expected);

    // Explicit dual and invalid values must restore the exact legacy result shape.
    process.env[ENV_KEY] = 'dual';
    assertDualResult(await callToolResult(handle.url, 3, 'inframe.recall', { limit: 5 }), expected);
    process.env[ENV_KEY] = 'invalid-format';
    assertDualResult(await callToolResult(handle.url, 4, 'inframe.recall', { limit: 5 }), expected);

    // The env is sampled per call on the same live server, not cached at registration.
    process.env[ENV_KEY] = 'structured';
    assert.deepEqual(await callToolResult(handle.url, 5, 'inframe.recall', { limit: 5 }), {
      content: [],
      structuredContent: expected,
    });
    delete process.env[ENV_KEY];
    assertDualResult(await callToolResult(handle.url, 6, 'inframe.recall', { limit: 5 }), expected);
  } finally {
    restoreEnv(previous);
    await handle.close();
  }
});
