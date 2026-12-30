import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NewtypeRuntime,
  createNewtypeMcpServer,
  startNewtypeMcpHttpServer,
  buildActInputSchema,
} from '../src/index.js';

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
  return { res, text, json: parseSseJson(text) };
}

/** Round44: stateless HTTP constructs a new McpServer per request, so the shared
 * zod schemas must not be re-derived to JSON Schema on every request. */
test('round44: repeated stateless server construction reuses memoized tool schemas', () => {
  const runtime = new NewtypeRuntime();
  const first = createNewtypeMcpServer(runtime, {});
  const second = createNewtypeMcpServer(runtime, {});
  const tools1 = (first as any)._registeredTools;
  const tools2 = (second as any)._registeredTools;
  assert.deepEqual(Object.keys(tools1), ['newtype.observe', 'newtype.paint', 'newtype.act', 'newtype.recall']);
  for (const name of Object.keys(tools1)) {
    assert.strictEqual(tools1[name].inputSchema, tools2[name].inputSchema);
    assert.strictEqual(tools1[name].outputSchema, tools2[name].outputSchema);
  }
  const out1 = tools1['newtype.observe'].outputSchema['~standard'].jsonSchema.output({ target: 'draft-2020-12' });
  const out2 = tools2['newtype.observe'].outputSchema['~standard'].jsonSchema.output({ target: 'draft-2020-12' });
  assert.strictEqual(out1, out2, 'same schema+direction+target must return the memoized JSON Schema object');
  const actIn1 = tools1['newtype.act'].inputSchema['~standard'].jsonSchema.input({ target: 'draft-2020-12' });
  const actIn2 = tools2['newtype.act'].inputSchema['~standard'].jsonSchema.input({ target: 'draft-2020-12' });
  assert.strictEqual(actIn1, actIn2);
});

test('round44: act schema cache stays policy-correct and validation is not weakened', () => {
  const runtime = new NewtypeRuntime();
  const permissive = createNewtypeMcpServer(runtime, {});
  const restricted = createNewtypeMcpServer(runtime, { actPolicy: { allowForeground: false, allowSystemInput: false } });
  const pt = (permissive as any)._registeredTools['newtype.act'];
  const rt = (restricted as any)._registeredTools['newtype.act'];
  assert.notStrictEqual(pt.inputSchema, rt.inputSchema, 'different resolved policy must not share the schema');
  const permissiveJson = pt.inputSchema['~standard'].jsonSchema.input({ target: 'draft-2020-12' });
  const restrictedJson = rt.inputSchema['~standard'].jsonSchema.input({ target: 'draft-2020-12' });
  assert.ok('foreground' in permissiveJson.properties);
  assert.equal('foreground' in restrictedJson.properties, false);
  assert.equal('systemInput' in restrictedJson.properties, false);
  // Same-policy construction reuses the cached schema instance.
  const restricted2 = createNewtypeMcpServer(runtime, { actPolicy: { allowForeground: false, allowSystemInput: false } });
  assert.strictEqual((restricted2 as any)._registeredTools['newtype.act'].inputSchema, rt.inputSchema);
  // Zod validation still rejects bad input after memoization.
  assert.equal(pt.inputSchema.safeParse({}).success, false);
  assert.equal(pt.inputSchema.safeParse({ action: { id: 'a', kind: 'k', summary: 's' }, foreground: true, systemInput: true }).success, true);
  assert.equal(rt.inputSchema.safeParse({ foreground: true }).success, false);
});

test('round44: HTTP observe still validates input, keeps four tools, and dual text/structured contract', async () => {
  const runtime = new NewtypeRuntime();
  const handle = await startNewtypeMcpHttpServer(runtime, {});
  try {
    const listed = await postMcp(handle.url, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    assert.deepEqual(listed.json.result.tools.map((tool: any) => tool.name), ['newtype.observe', 'newtype.paint', 'newtype.act', 'newtype.recall']);
    const observed = await postMcp(handle.url, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'newtype.observe', arguments: {} } });
    const result = observed.json.result;
    assert.equal(result.isError, undefined);
    assert.ok(result.structuredContent && typeof result.structuredContent === 'object');
    assert.equal(result.content[0].type, 'text');
    assert.equal(result.content[0].text, JSON.stringify(result.structuredContent));
    const invalid = await postMcp(handle.url, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'newtype.observe', arguments: { nope: true } } });
    assert.equal(invalid.json.result.isError, true);
    assert.match(invalid.json.result.content[0].text, /Input validation error/);
  } finally {
    await handle.close();
  }
});

test('round44: buildActInputSchema remains a fresh pure builder', () => {
  const a = buildActInputSchema();
  const b = buildActInputSchema();
  assert.notStrictEqual(a, b);
  assert.equal(a.safeParse({}).success, false);
});