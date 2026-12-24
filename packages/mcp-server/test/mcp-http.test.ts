import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  CORE_MCP_TOOL_SPECS,
  InframeMcpServer,
  MCP_SESSION_HEADER,
  McpToolError,
  createMcpHttpServer,
  isLoopbackHost,
  registerCoreToolStubs,
  type McpHttpServerHandle,
  type McpPermissionMode,
} from '../src/index.js';
import { parseCliArgs } from '../src/bin.js';

const BIN_PATH = fileURLToPath(new URL('../src/bin.js', import.meta.url));

function makeServer(permissionMode: McpPermissionMode = 'read_only') {
  const logs: string[] = [];
  const server = new InframeMcpServer({
    permissionMode,
    serverInfo: { name: 'inframe-http-test', version: '1.2.3' },
    logger: (line) => logs.push(line),
  });
  server.registerTool({
    spec: { name: 'read_focus', description: 'Read current focus', readOnly: true },
    inputSchema: { type: 'object', properties: { verbose: { type: 'boolean' } } },
    handler: (args) => (args.verbose ? { focus: 'price_row', weight: 0.92 } : 'focus=price_row'),
  });
  server.registerTool({
    spec: { name: 'apply_change', description: 'Write tool', readOnly: false },
    inputSchema: { type: 'object' },
    handler: () => ({ applied: true }),
  });
  server.registerTool({
    spec: { name: 'boom', description: 'Always fails', readOnly: true },
    inputSchema: { type: 'object' },
    handler: () => {
      throw new McpToolError('BOOM_CODE', 'kaboom', { phase: 'test' });
    },
  });
  return { server, logs };
}

function signalDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = () => res();
  });
  return { promise, resolve };
}

type JsonHeaders = Record<string, string>;

async function postJson(
  url: string,
  payload: unknown,
  headers: JsonHeaders = {},
): Promise<{ status: number; headers: Headers; text: string; json: () => any }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    text,
    json: () => JSON.parse(text),
  };
}

const req = (id: number | string, method: string, params?: Record<string, unknown>) => ({
  jsonrpc: '2.0',
  id,
  method,
  ...(params === undefined ? {} : { params }),
});

const INIT_PARAMS = {
  protocolVersion: '2025-03-26',
  capabilities: {},
  clientInfo: { name: 'http-test', version: '0.1.0' },
};

async function withHttp(
  opts: Parameters<typeof createMcpHttpServer>[1],
  fn: (handle: McpHttpServerHandle) => Promise<void>,
  permissionMode: McpPermissionMode = 'read_only',
): Promise<void> {
  const { server } = makeServer(permissionMode);
  const handle = await createMcpHttpServer(server, { port: 0, ...opts });
  try {
    await fn(handle);
  } finally {
    await handle.close();
  }
}

async function initializeSession(handle: { readonly url: string }, id: number | string = 1) {
  const init = await postJson(handle.url, req(id, 'initialize', INIT_PARAMS));
  assert.equal(init.status, 200);
  const sessionId = init.headers.get(MCP_SESSION_HEADER);
  assert.ok(sessionId, 'initialize must return Mcp-Session-Id');
  return { sessionId, init };
}

test('isLoopbackHost recognises strict loopback literals only', () => {
  // Accepted loopback forms.
  for (const host of [
    'localhost',
    'LOCALHOST',
    '  localhost  ',
    '127.0.0.1',
    '127.8.9.10',
    '127.255.255.255',
    '127.0.0.0',
    '::1',
    '[::1]',
    '  [::1] ',
  ]) {
    assert.equal(isLoopbackHost(host), true, JSON.stringify(host));
  }
  // Rejected: prefixes, suffixes, shorthand, out-of-range, ports, leading zeros, trailing dots.
  for (const host of [
    '127.evil.com',
    '127.0.0.1.evil.com',
    '127.1',
    '127.0.1',
    '127.0.0.256',
    '127.0.0.1:8080',
    '127.0.0.01',
    '127.00.0.1',
    '127.0.0.1.',
    '127.0.0',
    '127.0.0.1.0',
    '127.0.0.-1',
    '0177.0.0.1',
    'localhost.evil.com',
    'localhost:3000',
    '::1:8080',
    '',
    '0.0.0.0',
    '128.0.0.1',
    '192.168.1.4',
    'example.com',
  ]) {
    assert.equal(isLoopbackHost(host), false, JSON.stringify(host));
  }
});

test('Streamable HTTP: initialize, session-gated tool round-trip, DELETE termination', async () => {
  await withHttp({}, async (handle) => {
    assert.match(handle.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);

    const { sessionId, init } = await initializeSession(handle);
    assert.equal(init.headers.get('content-type')?.split(';')[0], 'application/json');
    const initBody = init.json();
    assert.equal(initBody.id, 1);
    assert.equal(initBody.result.protocolVersion, '2025-03-26');
    assert.deepEqual(initBody.result.serverInfo, { name: 'inframe-http-test', version: '1.2.3' });
    assert.equal(handle.activeSessionCount(), 1);

    // initialized notification: accepted without a body
    const note = await postJson(handle.url, { jsonrpc: '2.0', method: 'notifications/initialized' }, { [MCP_SESSION_HEADER]: sessionId });
    assert.equal(note.status, 202);
    assert.equal(note.text, '');

    const list = await postJson(handle.url, req(2, 'tools/list'), { [MCP_SESSION_HEADER]: sessionId });
    assert.equal(list.status, 200);
    assert.deepEqual(
      list.json().result.tools.map((t: { name: string }) => t.name),
      ['read_focus', 'apply_change', 'boom'],
    );

    const read = await postJson(handle.url, req(3, 'tools/call', { name: 'read_focus', arguments: { verbose: true } }), {
      [MCP_SESSION_HEADER]: sessionId,
    });
    assert.equal(read.status, 200);
    const readPayload = JSON.parse(read.json().result.content[0].text);
    assert.deepEqual(readPayload, { focus: 'price_row', weight: 0.92 });

    // read_only blocks write tools without executing them
    const denied = await postJson(handle.url, req(4, 'tools/call', { name: 'apply_change', arguments: {} }), {
      [MCP_SESSION_HEADER]: sessionId,
    });
    assert.equal(denied.status, 200);
    assert.equal(denied.json().result.isError, true);
    assert.equal(JSON.parse(denied.json().result.content[0].text).error.code, 'INFRAME_PERMISSION_DENIED');

    // handler errors stay tool results, not HTTP failures
    const boom = await postJson(handle.url, req(5, 'tools/call', { name: 'boom', arguments: {} }), {
      [MCP_SESSION_HEADER]: sessionId,
    });
    assert.equal(boom.status, 200);
    assert.equal(JSON.parse(boom.json().result.content[0].text).error.code, 'BOOM_CODE');

    // unknown method is a JSON-RPC error with HTTP 200
    const unknown = await postJson(handle.url, req(6, 'nope/not-a-method'), { [MCP_SESSION_HEADER]: sessionId });
    assert.equal(unknown.status, 200);
    assert.equal(unknown.json().error.code, -32601);

    const ping = await postJson(handle.url, req(7, 'ping'), { [MCP_SESSION_HEADER]: sessionId });
    assert.deepEqual(ping.json().result, {});

    const del = await fetch(handle.url, { method: 'DELETE', headers: { [MCP_SESSION_HEADER]: sessionId } });
    assert.equal(del.status, 200);
    assert.deepEqual(await del.json(), { ok: true, terminated: true });
    assert.equal(handle.activeSessionCount(), 0);

    // terminated session is gone
    const after = await postJson(handle.url, req(8, 'tools/list'), { [MCP_SESSION_HEADER]: sessionId });
    assert.equal(after.status, 404);
    // HTTP sessions never initialized the server's default state.
    assert.equal(handle.server.isInitialized, false);
  });
});

test('Streamable HTTP: non-initialize requests are rejected until a session is initialized', async () => {
  await withHttp({}, async (handle) => {
    for (const [method, params] of [
      ['tools/list', undefined],
      ['tools/call', { name: 'read_focus' }],
      ['resources/list', undefined],
    ] as const) {
      const noSession = await postJson(handle.url, req(1, method, params));
      assert.equal(noSession.status, 400, method);
      assert.match(noSession.json().error.message, /missing mcp-session-id/i, method);

      const bogus = await postJson(handle.url, req(1, method, params), { [MCP_SESSION_HEADER]: 'uninitialized-session' });
      assert.equal(bogus.status, 404, method);
      assert.match(bogus.json().error.message, /Session not found or expired/, method);
    }
    assert.equal(handle.activeSessionCount(), 0);

    // initialize opens the session; the same calls succeed with its header.
    const { sessionId } = await initializeSession(handle, 1);
    const list = await postJson(handle.url, req(2, 'tools/list'), { [MCP_SESSION_HEADER]: sessionId });
    assert.equal(list.status, 200);
    assert.ok(list.json().result.tools.length > 0);
    const call = await postJson(handle.url, req(3, 'tools/call', { name: 'read_focus' }), { [MCP_SESSION_HEADER]: sessionId });
    assert.equal(call.status, 200);
    assert.equal(call.json().result.content[0].text, 'focus=price_row');
  });
});

test('Streamable HTTP: each session owns its connection state; shared default state stays untouched', async () => {
  await withHttp({}, async (handle) => {
    const initA = await postJson(handle.url, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'session-a', version: '1.0.0' } },
    });
    assert.equal(initA.status, 200);
    const sessionA = initA.headers.get(MCP_SESSION_HEADER)!;
    const initB = await postJson(handle.url, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'session-b', version: '2.0.0' } },
    });
    assert.equal(initB.status, 200);
    const sessionB = initB.headers.get(MCP_SESSION_HEADER)!;
    assert.notEqual(sessionA, sessionB);
    assert.equal(initA.json().result.protocolVersion, '2025-03-26');
    assert.equal(initB.json().result.protocolVersion, '2025-06-18');
    assert.equal(handle.activeSessionCount(), 2);

    // The default (stdio) state is untouched by HTTP session initializes.
    assert.equal(handle.server.isInitialized, false);
    assert.equal(handle.server.client, null);
    const defaultList = JSON.parse((await handle.server.handleLine(JSON.stringify(req(1, 'tools/list'))))!.trim());
    assert.equal(defaultList.error.code, -32600);
    assert.match(defaultList.error.message, /Not initialized/);

    // Both sessions continue to work after the other initialized.
    for (const sessionId of [sessionA, sessionB]) {
      const list = await postJson(handle.url, req(2, 'tools/list'), { [MCP_SESSION_HEADER]: sessionId });
      assert.equal(list.status, 200);
      assert.deepEqual(
        list.json().result.tools.map((t: { name: string }) => t.name),
        ['read_focus', 'apply_change', 'boom'],
      );
      const call = await postJson(handle.url, req(3, 'tools/call', { name: 'read_focus' }), { [MCP_SESSION_HEADER]: sessionId });
      assert.equal(call.status, 200);
      assert.equal(call.json().result.content[0].text, 'focus=price_row');
    }
    assert.equal(handle.server.isInitialized, false);
    assert.equal(handle.server.client, null);
  });
});

test('Streamable HTTP: write tools run under full_access', async () => {
  await withHttp(
    {},
    async (handle) => {
      const { sessionId } = await initializeSession(handle);
      const res = await postJson(handle.url, req(2, 'tools/call', { name: 'apply_change', arguments: {} }), {
        [MCP_SESSION_HEADER]: sessionId,
      });
      assert.equal(res.status, 200);
      assert.equal(res.json().result.isError, undefined);
      assert.deepEqual(JSON.parse(res.json().result.content[0].text), { applied: true });
    },
    'full_access',
  );
});

test('Streamable HTTP: confirm_writes without a confirmation handler denies writes and never runs them', async () => {
  const { server, logs } = makeServer('confirm_writes');
  const handle = await createMcpHttpServer(server, { port: 0 });
  try {
    const { sessionId } = await initializeSession(handle);
    const res = await postJson(handle.url, req(2, 'tools/call', { name: 'apply_change', arguments: {} }), {
      [MCP_SESSION_HEADER]: sessionId,
    });
    assert.equal(res.status, 200);
    assert.equal(res.json().result.isError, true);
    const err = JSON.parse(res.json().result.content[0].text).error;
    assert.equal(err.code, 'INFRAME_CONFIRMATION_UNAVAILABLE');
    assert.equal(err.tool, 'apply_change');
    assert.ok(logs.some((l) => l.includes('INFRAME_CONFIRMATION_UNAVAILABLE')));
  } finally {
    await handle.close();
  }
});

test('Streamable HTTP: session header is required and validated', async () => {
  await withHttp({}, async (handle) => {
    const missing = await postJson(handle.url, req(1, 'tools/list'));
    assert.equal(missing.status, 400);
    assert.match(missing.json().error.message, /missing mcp-session-id/i);

    const bogus = await postJson(handle.url, req(1, 'tools/list'), { [MCP_SESSION_HEADER]: 'not-a-session' });
    assert.equal(bogus.status, 404);
    assert.match(bogus.json().error.message, /Session not found or expired/);

    const badDelete = await fetch(handle.url, { method: 'DELETE', headers: { [MCP_SESSION_HEADER]: 'not-a-session' } });
    assert.equal(badDelete.status, 404);
    const deleteNoHeader = await fetch(handle.url, { method: 'DELETE' });
    assert.equal(deleteNoHeader.status, 400);

    // Missing session header on a notification is rejected as well.
    const notif = await postJson(handle.url, { jsonrpc: '2.0', method: 'notifications/cancelled' });
    assert.equal(notif.status, 400);

    // A notification bound to an unknown session is rejected too.
    const notifBogus = await postJson(
      handle.url,
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { [MCP_SESSION_HEADER]: 'not-a-session' },
    );
    assert.equal(notifBogus.status, 404);
    void CORE_MCP_TOOL_SPECS;
  });
});

test('Streamable HTTP: each initialize opens an independent session', async () => {
  await withHttp({}, async (handle) => {
    const a = await initializeSession(handle, 1);
    const b = await initializeSession(handle, 1);
    assert.notEqual(a.sessionId, b.sessionId);
    assert.equal(handle.activeSessionCount(), 2);
    const resA = await postJson(handle.url, req(2, 'ping'), { [MCP_SESSION_HEADER]: a.sessionId });
    const resB = await postJson(handle.url, req(2, 'ping'), { [MCP_SESSION_HEADER]: b.sessionId });
    assert.equal(resA.status, 200);
    assert.equal(resB.status, 200);
  });
});

test('Streamable HTTP: sessions expire after the idle TTL', async () => {
  let clock = 1_000;
  await withHttp({ sessionTtlMs: 1_000, now: () => clock }, async (handle) => {
    const { sessionId } = await initializeSession(handle);
    clock += 500;
    assert.equal((await postJson(handle.url, req(2, 'ping'), { [MCP_SESSION_HEADER]: sessionId })).status, 200);
    clock += 600; // 600ms since last use of the session -> within TTL
    assert.equal((await postJson(handle.url, req(3, 'ping'), { [MCP_SESSION_HEADER]: sessionId })).status, 200);
    clock += 1_001;
    const expired = await postJson(handle.url, req(4, 'ping'), { [MCP_SESSION_HEADER]: sessionId });
    assert.equal(expired.status, 404);
    assert.equal(handle.activeSessionCount(), 0);
  });
});

test('Streamable HTTP: maxSessions caps concurrent sessions with 503 until sessions expire', async () => {
  let clock = 10_000;
  await withHttp({ maxSessions: 2, sessionTtlMs: 1_000, now: () => clock }, async (handle) => {
    const a = await initializeSession(handle, 1);
    const b = await initializeSession(handle, 1);
    assert.equal(handle.activeSessionCount(), 2);
    assert.notEqual(a.sessionId, b.sessionId);

    const third = await postJson(handle.url, req(1, 'initialize', INIT_PARAMS));
    assert.equal(third.status, 503);
    assert.equal(third.headers.get(MCP_SESSION_HEADER), null, 'a rejected initialize must not mint a session');
    const body = third.json();
    assert.equal(body.id, null);
    assert.equal(body.error.code, -32600);
    assert.match(body.error.message, /SESSION_LIMIT_REACHED/);
    assert.equal(handle.activeSessionCount(), 2);
    assert.equal(handle.server.isInitialized, false);

    // Existing sessions keep working while at the limit.
    assert.equal((await postJson(handle.url, req(2, 'ping'), { [MCP_SESSION_HEADER]: a.sessionId })).status, 200);

    // Once the idle TTL expires the old sessions, initialize is accepted again.
    clock += 1_001;
    const afterExpiry = await postJson(handle.url, req(1, 'initialize', INIT_PARAMS));
    assert.equal(afterExpiry.status, 200);
    assert.ok(afterExpiry.headers.get(MCP_SESSION_HEADER));
    assert.equal(afterExpiry.json().result.protocolVersion, '2025-03-26');
    assert.equal(handle.activeSessionCount(), 1);
  });
});

test('createMcpHttpServer validates maxSessions', async () => {
  const { server } = makeServer();
  await assert.rejects(() => createMcpHttpServer(server, { port: 0, maxSessions: 0 }), /INVALID_MAX_SESSIONS/);
  await assert.rejects(() => createMcpHttpServer(server, { port: 0, maxSessions: -3 }), /INVALID_MAX_SESSIONS/);
  await assert.rejects(() => createMcpHttpServer(server, { port: 0, maxSessions: 1.5 }), /INVALID_MAX_SESSIONS/);
  await assert.rejects(() => createMcpHttpServer(server, { port: 0, maxSessions: Number.NaN }), /INVALID_MAX_SESSIONS/);
});

test('Streamable HTTP: notifications/cancelled aborts the session in-flight request', async () => {
  const { server } = makeServer('read_only');
  const started = signalDeferred();
  let handlerSignal: AbortSignal | undefined;
  server.registerTool({
    spec: { name: 'slow_abort', description: 'waits for abort', readOnly: true },
    inputSchema: { type: 'object' },
    handler: (_args, ctx) => {
      handlerSignal = ctx.signal;
      started.resolve();
      return new Promise<string>((resolve) => {
        ctx.signal.addEventListener('abort', () => resolve('late result'), { once: true });
      });
    },
  });
  const handle = await createMcpHttpServer(server, { port: 0 });
  try {
    const { sessionId } = await initializeSession(handle);
    const pendingCall = postJson(
      handle.url,
      req(2, 'tools/call', { name: 'slow_abort', arguments: {} }),
      { [MCP_SESSION_HEADER]: sessionId },
    );
    await started.promise;
    assert.equal(handlerSignal?.aborted, false);

    const cancel = await postJson(
      handle.url,
      { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } },
      { [MCP_SESSION_HEADER]: sessionId },
    );
    assert.equal(cancel.status, 202);
    assert.equal(cancel.text, '');
    assert.equal(handlerSignal?.aborted, true);

    const res = await pendingCall;
    assert.equal(res.status, 200);
    const body = res.json();
    assert.equal(body.id, 2);
    assert.equal(body.error.code, -32800);
    assert.equal(body.error.message, 'Request cancelled');
    assert.equal('result' in body, false);

    // The session remains usable after cancelling.
    const ping = await postJson(handle.url, req(3, 'ping'), { [MCP_SESSION_HEADER]: sessionId });
    assert.equal(ping.status, 200);
    assert.deepEqual(ping.json().result, {});
  } finally {
    await handle.close();
  }
});

test('Streamable HTTP: cancellation is scoped to its own session', async () => {
  const { server } = makeServer('read_only');
  const startedA = signalDeferred();
  const releaseB = signalDeferred();
  let signalA: AbortSignal | undefined;
  let signalB: AbortSignal | undefined;
  server.registerTool({
    spec: { name: 'slow_a', description: 'waits for abort', readOnly: true },
    inputSchema: { type: 'object' },
    handler: (_args, ctx) => {
      signalA = ctx.signal;
      startedA.resolve();
      return new Promise<string>((resolve) => {
        ctx.signal.addEventListener('abort', () => resolve('late result'), { once: true });
      });
    },
  });
  server.registerTool({
    spec: { name: 'slow_b', description: 'waits for release', readOnly: true },
    inputSchema: { type: 'object' },
    handler: async (_args, ctx) => {
      signalB = ctx.signal;
      await releaseB.promise;
      return ctx.signal.aborted ? 'aborted' : 'done-b';
    },
  });
  const handle = await createMcpHttpServer(server, { port: 0 });
  try {
    const a = await initializeSession(handle);
    const b = await initializeSession(handle);

    // Same JSON-RPC id (2) in two different sessions: only A's session is cancelled.
    const pendingA = postJson(handle.url, req(2, 'tools/call', { name: 'slow_a', arguments: {} }), {
      [MCP_SESSION_HEADER]: a.sessionId,
    });
    const pendingB = postJson(handle.url, req(2, 'tools/call', { name: 'slow_b', arguments: {} }), {
      [MCP_SESSION_HEADER]: b.sessionId,
    });
    await startedA.promise;
    // Wait until B's handler has started too.
    while (signalB === undefined) await new Promise((resolve) => setImmediate(resolve));

    const cancel = await postJson(
      handle.url,
      { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } },
      { [MCP_SESSION_HEADER]: a.sessionId },
    );
    assert.equal(cancel.status, 202);
    assert.equal(signalA?.aborted, true);
    assert.equal(signalB?.aborted, false);

    releaseB.resolve();
    const resA = await pendingA;
    assert.equal(resA.json().error.code, -32800);
    const resB = await pendingB;
    assert.equal(resB.json().result.content[0].text, 'done-b');
  } finally {
    await handle.close();
  }
});

test('Streamable HTTP: DELETE while a tool is in flight cancels the request', async () => {
  const { server } = makeServer('read_only');
  const started = signalDeferred();
  let handlerSignal: AbortSignal | undefined;
  server.registerTool({
    spec: { name: 'slow_delete', description: 'waits for abort', readOnly: true },
    inputSchema: { type: 'object' },
    handler: (_args, ctx) => {
      handlerSignal = ctx.signal;
      started.resolve();
      return new Promise<string>((resolve) => {
        ctx.signal.addEventListener('abort', () => resolve('late result'), { once: true });
      });
    },
  });
  const handle = await createMcpHttpServer(server, { port: 0 });
  try {
    const { sessionId } = await initializeSession(handle);
    const pendingCall = postJson(handle.url, req(2, 'tools/call', { name: 'slow_delete', arguments: {} }), {
      [MCP_SESSION_HEADER]: sessionId,
    });
    await started.promise;

    const del = await fetch(handle.url, { method: 'DELETE', headers: { [MCP_SESSION_HEADER]: sessionId } });
    assert.equal(del.status, 200);
    const res = await pendingCall;
    assert.equal(res.status, 200);
    assert.equal(res.json().error.code, -32800);
    assert.equal(handlerSignal?.aborted, true);
    assert.equal(handle.activeSessionCount(), 0);
  } finally {
    await handle.close();
  }
});

test('Streamable HTTP: MCP-Protocol-Version header is validated when present', async () => {
  await withHttp({}, async (handle) => {
    const { sessionId } = await initializeSession(handle);
    const ok = await postJson(handle.url, req(2, 'ping'), {
      [MCP_SESSION_HEADER]: sessionId,
      'MCP-Protocol-Version': '2025-06-18',
    });
    assert.equal(ok.status, 200);

    const bad = await postJson(handle.url, req(3, 'ping'), {
      [MCP_SESSION_HEADER]: sessionId,
      'MCP-Protocol-Version': '1999-01-01',
    });
    assert.equal(bad.status, 400);
    const body = bad.json();
    assert.equal(body.error.code, -32600);
    assert.match(body.error.message, /Unsupported MCP-Protocol-Version/);

    // Rejected even before body parsing / session checks.
    const early = await postJson(handle.url, req(1, 'initialize', INIT_PARAMS), { 'MCP-Protocol-Version': '1999-01-01' });
    assert.equal(early.status, 400);
  });
});

test('Streamable HTTP: Origin validation blocks DNS-rebinding style origins', async () => {
  await withHttp({ allowedOrigins: ['https://trusted.example'] }, async (handle) => {
    const evil = await postJson(handle.url, req(1, 'initialize', INIT_PARAMS), { Origin: 'https://evil.example' });
    assert.equal(evil.status, 403);
    assert.equal(evil.json().error.code, 'INVALID_ORIGIN');

    // Prefix/suffix tricks around 127. and localhost are rejected.
    for (const origin of [
      'http://127.evil.com',
      'https://127.evil.com:8443',
      'http://127.0.0.1.evil.com',
      'http://localhost.evil.com',
      'http://127.0.0.1.evil.com:3000',
    ]) {
      const spoofed = await postJson(handle.url, req(1, 'initialize', INIT_PARAMS), { Origin: origin });
      assert.equal(spoofed.status, 403, origin);
      assert.equal(spoofed.json().error.code, 'INVALID_ORIGIN', origin);
    }

    const local = await postJson(handle.url, req(1, 'initialize', INIT_PARAMS), { Origin: 'http://localhost:5173' });
    assert.equal(local.status, 200);
    const loop = await postJson(handle.url, req(1, 'initialize', INIT_PARAMS), { Origin: 'http://127.0.0.1:3000' });
    assert.equal(loop.status, 200);
    const loopAny = await postJson(handle.url, req(1, 'initialize', INIT_PARAMS), { Origin: 'http://127.4.5.6:3000' });
    assert.equal(loopAny.status, 200);
    const ipv6 = await postJson(handle.url, req(1, 'initialize', INIT_PARAMS), { Origin: 'http://[::1]:3000' });
    assert.equal(ipv6.status, 200);
    const allowed = await postJson(handle.url, req(1, 'initialize', INIT_PARAMS), { Origin: 'https://trusted.example' });
    assert.equal(allowed.status, 200);
    const opaque = await postJson(handle.url, req(1, 'initialize', INIT_PARAMS), { Origin: 'null' });
    assert.equal(opaque.status, 403);
  });
});

test('Streamable HTTP: method, path, media type, Accept, framing and size guards', async () => {
  await withHttp({ maxBodyBytes: 512 }, async (handle) => {
    const get = await fetch(handle.url);
    assert.equal(get.status, 405);
    assert.equal(get.headers.get('allow'), 'POST, DELETE');
    assert.equal((await get.json()).error.code, 'METHOD_NOT_ALLOWED');

    const put = await fetch(handle.url, { method: 'PUT' });
    assert.equal(put.status, 405);

    const wrongPath = await fetch(handle.url.replace('/mcp', '/other'), { method: 'POST', body: '{}' });
    assert.equal(wrongPath.status, 404);

    const wrongType = await postJson(handle.url, req(1, 'initialize', INIT_PARAMS), { 'Content-Type': 'text/plain' });
    assert.equal(wrongType.status, 415);

    const sseOnly = await postJson(handle.url, req(1, 'initialize', INIT_PARAMS), { Accept: 'text/event-stream' });
    assert.equal(sseOnly.status, 406);
    assert.match(sseOnly.json().error.message, /Not Acceptable/);

    // text/* is not acceptable either: this server only ever answers application/json.
    const textWildcard = await postJson(handle.url, req(1, 'initialize', INIT_PARAMS), { Accept: 'text/*' });
    assert.equal(textWildcard.status, 406);

    // A client that accepts JSON alongside SSE is served JSON.
    const jsonAndSse = await postJson(handle.url, req(1, 'initialize', INIT_PARAMS), {
      Accept: 'application/json, text/event-stream',
    });
    assert.equal(jsonAndSse.status, 200);
    assert.ok(jsonAndSse.headers.get(MCP_SESSION_HEADER));
    for (const accept of ['application/json', 'application/*', '*/*', 'application/json;q=0.9, text/event-stream;q=0.1']) {
      const ok = await postJson(handle.url, req(1, 'initialize', INIT_PARAMS), { Accept: accept });
      assert.equal(ok.status, 200, accept);
    }
    for (const accept of ['text/plain', 'text/html', 'image/png']) {
      const notOk = await postJson(handle.url, req(1, 'initialize', INIT_PARAMS), { Accept: accept });
      assert.equal(notOk.status, 406, accept);
    }

    const badJson = await postJson(handle.url, '{not json');
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json().error.code, -32700);

    const batch = await postJson(handle.url, JSON.stringify([req(1, 'ping')]));
    assert.equal(batch.status, 400);
    assert.equal(batch.json().error.code, -32600);

    const tooBig = await postJson(handle.url, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(600) } }));
    assert.equal(tooBig.status, 413);
    assert.match(tooBig.json().error.message, /Payload Too Large/);

    // The server keeps serving after all those rejections.
    const { sessionId } = await initializeSession(handle, 9);
    assert.equal((await postJson(handle.url, req(10, 'ping'), { [MCP_SESSION_HEADER]: sessionId })).status, 200);
  });
});

test('createMcpHttpServer refuses non-loopback hosts and closes idempotently', async () => {
  const { server } = makeServer();
  await assert.rejects(() => createMcpHttpServer(server, { host: '0.0.0.0', port: 0 }), /NON_LOOPBACK_HOST_NOT_ALLOWED/);
  await assert.rejects(() => createMcpHttpServer(server, { host: '127.evil.com', port: 0 }), /NON_LOOPBACK_HOST_NOT_ALLOWED/);
  await assert.rejects(() => createMcpHttpServer(server, { port: 70000 }), /INVALID_PORT/);

  const handle = await createMcpHttpServer(server, { port: 0 });
  const { sessionId } = await initializeSession(handle);
  await handle.close();
  await handle.close();
  assert.equal(handle.activeSessionCount(), 0);
  await assert.rejects(() => fetch(handle.url, { method: 'POST', body: '{}' }));
  void sessionId;
});

test('standalone core tool stubs are discoverable over HTTP and fail explicitly', async () => {
  const { server } = makeServer();
  registerCoreToolStubs(server);
  const handle = await createMcpHttpServer(server, { port: 0 });
  try {
    const { sessionId } = await initializeSession(handle);
    const list = await postJson(handle.url, req(2, 'tools/list'), { [MCP_SESSION_HEADER]: sessionId });
    const names = list.json().result.tools.map((t: { name: string }) => t.name);
    for (const spec of CORE_MCP_TOOL_SPECS) assert.ok(names.includes(spec.name));

    const writeTool = CORE_MCP_TOOL_SPECS.find((s) => !s.readOnly)!;
    const denied = await postJson(handle.url, req(3, 'tools/call', { name: writeTool.name, arguments: {} }), {
      [MCP_SESSION_HEADER]: sessionId,
    });
    assert.equal(JSON.parse(denied.json().result.content[0].text).error.code, 'INFRAME_PERMISSION_DENIED');

    const readTool = CORE_MCP_TOOL_SPECS.find((s) => s.readOnly)!;
    const stub = await postJson(handle.url, req(4, 'tools/call', { name: readTool.name, arguments: { arbitrary: true } }), {
      [MCP_SESSION_HEADER]: sessionId,
    });
    assert.equal(JSON.parse(stub.json().result.content[0].text).error.code, 'HOST_BRIDGE_NOT_ATTACHED');
  } finally {
    await handle.close();
  }
});

test('inframe-mcp --transport http serves the endpoint and logs to stderr', async () => {
  const child = spawn(process.execPath, [BIN_PATH, '--transport', 'http', '--port', '0', '--permission-mode', 'read_only'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
  child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));

  try {
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`server did not start in time; stderr=${stderr}`)), 10_000);
      child.stderr.on('data', () => {
        const match = /serving MCP over Streamable HTTP at (http:\/\/\S+)/.exec(stderr);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`CLI exited early with ${String(code)}; stderr=${stderr}`));
      });
    });

    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const { sessionId } = await initializeSession({ url });
    const ping = await postJson(url, req(2, 'ping'), { [MCP_SESSION_HEADER]: sessionId });
    assert.deepEqual(ping.json().result, {});
    assert.equal(stdout, '', 'stdout must stay empty for the http transport');
  } finally {
    child.kill();
  }
});

test('CLI parser accepts the http flags used by the spawned server', () => {
  const parsed = parseCliArgs(['--transport', 'http', '--port', '0']);
  assert.equal(parsed.transport, 'http');
  assert.equal(parsed.port, 0);
  assert.equal(parsed.host, '127.0.0.1');
});
