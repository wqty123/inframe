import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  CORE_MCP_TOOL_SPECS,
  InframeMcpServer,
  JSON_RPC_ERROR_CODES,
  LATEST_MCP_PROTOCOL_VERSION,
  McpToolError,
  createConnectionState,
  isToolAllowedUnderMode,
  parseJsonRpcLine,
  parsePermissionMode,
  registerCoreToolStubs,
  requiresWriteConfirmation,
  serializeJsonRpcMessage,
  serveStdio,
  validateSchemaValue,
  type InframeMcpToolSpec,
  type McpConnectionState,
  type McpPermissionMode,
  type McpToolContext,
  type McpWriteConfirmationRequest,
} from '../src/index.js';
import { parseCliArgs } from '../src/bin.js';

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function makeServer(permissionMode: McpPermissionMode = 'read_only') {
  const logs: string[] = [];
  const server = new InframeMcpServer({
    permissionMode,
    serverInfo: { name: 'inframe-test', version: '9.9.9' },
    logger: (line) => logs.push(line),
  });
  return { server, logs };
}

function callLine(id: number | string, method: string, params?: Record<string, unknown>): string {
  return JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
}

function notificationLine(method: string, params?: Record<string, unknown>): string {
  return JSON.stringify({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) });
}

/** Initializes the server's default (stdio) connection state. */
async function initDefault(server: InframeMcpServer, id: number | string = 0): Promise<void> {
  const frame = await server.handleLine(
    callLine(id, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'init-helper', version: '0.0.1' },
    }),
  );
  assert.notEqual(frame, null);
}

function signalDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = () => res();
  });
  return { promise, resolve };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function registerReadWrite(server: InframeMcpServer, calls: Array<{ args: Record<string, unknown>; ctx: McpToolContext }> = []) {
  server.registerTool({
    spec: { name: 'read_focus', description: 'Read current focus', readOnly: true },
    inputSchema: { type: 'object', properties: { verbose: { type: 'boolean' } } },
    handler: (args, ctx) => {
      calls.push({ args, ctx });
      return args.verbose ? { focus: 'price_row', weight: 0.92 } : 'focus=price_row';
    },
  });
  server.registerTool({
    spec: { name: 'write_overlay', description: 'Render overlay', readOnly: false },
    inputSchema: { type: 'object', properties: { svg: { type: 'string' } }, required: ['svg'] },
    handler: (args) => ({ rendered: true, len: String(args.svg ?? '').length }),
  });
  return calls;
}

// ------------------------------------------------------------------ protocol.ts

test('parseJsonRpcLine maps malformed JSON to a ParseError with null id', () => {
  const parsed = parseJsonRpcLine('{not json');
  assert.equal(parsed.kind, 'invalid');
  if (parsed.kind !== 'invalid') return;
  assert.equal(parsed.id, null);
  assert.equal(parsed.error.code, JSON_RPC_ERROR_CODES.ParseError);
});

test('parseJsonRpcLine rejects non-objects, wrong jsonrpc version, bad params and missing method', () => {
  for (const line of ['[]', '"x"', '42', 'null', '{"jsonrpc":"1.0","id":1,"method":"ping"}', '{"jsonrpc":"2.0","id":1}', '{"jsonrpc":"2.0","id":1,"method":"ping","params":[1,2]}', '{"jsonrpc":"2.0","id":null,"method":"ping"}']) {
    const parsed = parseJsonRpcLine(line);
    assert.equal(parsed.kind, 'invalid', line);
    if (parsed.kind === 'invalid') assert.equal(parsed.error.code, JSON_RPC_ERROR_CODES.InvalidRequest, line);
  }
});

test('parseJsonRpcLine classifies requests, notifications and client responses', () => {
  const req = parseJsonRpcLine('{"jsonrpc":"2.0","id":"a-1","method":"tools/list"}');
  assert.equal(req.kind, 'request');

  const notif = parseJsonRpcLine('{"jsonrpc":"2.0","method":"notifications/initialized"}');
  assert.equal(notif.kind, 'notification');

  const resp = parseJsonRpcLine('{"jsonrpc":"2.0","id":7,"result":{"ok":true}}');
  assert.equal(resp.kind, 'response');
});

test('serializeJsonRpcMessage keeps every frame on a single newline-terminated line', () => {
  const frame = serializeJsonRpcMessage({
    jsonrpc: '2.0',
    id: 1,
    result: { text: 'line1\nline2\r\nline3' },
  });
  assert.ok(frame.endsWith('\n'));
  assert.equal(frame.slice(0, -1).includes('\n'), false);
  assert.equal(frame.slice(0, -1).includes('\r'), false);
  assert.equal(frame.split('\n').length, 2);
});

test('JSON_RPC_ERROR_CODES reserves RequestCancelled -32800', () => {
  assert.equal(JSON_RPC_ERROR_CODES.RequestCancelled, -32800);
});

// ------------------------------------------------------------------ server core

test('initialize echoes a supported protocol version and falls back to latest for unknown clients', async () => {
  const { server } = makeServer();
  const out = await server.handleLine(
    callLine(1, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'claude-code', version: '1.2.3' },
    }),
  );
  const msg = JSON.parse(out!.trim());
  assert.equal(msg.id, 1);
  assert.equal(msg.result.protocolVersion, '2025-03-26');
  assert.deepEqual(msg.result.capabilities, { tools: { listChanged: false } });
  assert.deepEqual(msg.result.serverInfo, { name: 'inframe-test', version: '9.9.9' });
  assert.equal(server.isInitialized, true);
  assert.deepEqual(server.client, { name: 'claude-code', version: '1.2.3' });

  const fallback = JSON.parse(
    (await server.handleLine(callLine(2, 'initialize', { protocolVersion: '1999-01-01' })))!.trim(),
  );
  assert.equal(fallback.result.protocolVersion, LATEST_MCP_PROTOCOL_VERSION);

  const noParams = JSON.parse((await server.handleLine(callLine(3, 'initialize')))!.trim());
  assert.equal(noParams.result.protocolVersion, LATEST_MCP_PROTOCOL_VERSION);
});

test('notifications produce no frame; unknown methods return MethodNotFound; ping returns {}', async () => {
  const { server, logs } = makeServer();
  await initDefault(server);
  assert.equal(await server.handleLine('{"jsonrpc":"2.0","method":"notifications/initialized"}'), null);
  assert.equal(await server.handleLine('{"jsonrpc":"2.0","method":"foo/bar"}'), null);
  assert.ok(logs.some((l) => l.includes('foo/bar')));

  const ping = JSON.parse((await server.handleLine(callLine(5, 'ping')))!.trim());
  assert.deepEqual(ping, { jsonrpc: '2.0', id: 5, result: {} });

  const unknown = JSON.parse((await server.handleLine(callLine(6, 'resources/list')))!.trim());
  assert.equal(unknown.error.code, JSON_RPC_ERROR_CODES.MethodNotFound);
  assert.equal(unknown.id, 6);

  // A malformed line still yields a serialized parse-error frame.
  const bad = JSON.parse((await server.handleLine('{oops'))!.trim());
  assert.equal(bad.id, null);
  assert.equal(bad.error.code, JSON_RPC_ERROR_CODES.ParseError);
});

test('requests before initialize are rejected with InvalidRequest (-32600) except initialize and ping', async () => {
  const { server } = makeServer('full_access');
  registerReadWrite(server);

  for (const [method, params] of [
    ['tools/list', undefined],
    ['tools/call', { name: 'read_focus' }],
    ['tools/call', { name: 'write_overlay', arguments: { svg: '<svg/>' } }],
    ['resources/list', undefined],
    ['prompts/list', undefined],
  ] as const) {
    const res = JSON.parse(
      (await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params === undefined ? {} : { params }) })))!.trim(),
    );
    assert.equal(res.id, 1, method);
    assert.equal(res.error.code, JSON_RPC_ERROR_CODES.InvalidRequest, method);
    assert.equal(res.error.code, -32600, method);
    assert.match(res.error.message, /Not initialized/, method);
    assert.equal('result' in res, false, method);
  }

  // ping and notifications/initialized are accepted before initialize.
  const pingBefore = JSON.parse((await server.handleLine(callLine(2, 'ping')))!.trim());
  assert.deepEqual(pingBefore.result, {});
  assert.equal(await server.handleLine('{"jsonrpc":"2.0","method":"notifications/initialized"}'), null);

  // A notification alone does not mark the connection initialized.
  const stillRejected = JSON.parse((await server.handleLine(callLine(3, 'tools/list')))!.trim());
  assert.equal(stillRejected.error.code, JSON_RPC_ERROR_CODES.InvalidRequest);
  assert.match(stillRejected.error.message, /Not initialized/);

  // initialize unlocks the same calls on the same state.
  await initDefault(server);
  const list = JSON.parse((await server.handleLine(callLine(4, 'tools/list')))!.trim());
  assert.equal(list.result.tools.length, 2);
  const call = JSON.parse((await server.handleLine(callLine(5, 'tools/call', { name: 'read_focus' })))!.trim());
  assert.equal(call.result.content[0].text, 'focus=price_row');
  const write = JSON.parse(
    (await server.handleLine(callLine(6, 'tools/call', { name: 'write_overlay', arguments: { svg: '<svg/>' } })))!.trim(),
  );
  assert.deepEqual(JSON.parse(write.result.content[0].text), { rendered: true, len: 6 });
});

test('connection state is per-connection: initialize only mutates the supplied state', async () => {
  const { server } = makeServer('read_only');
  registerReadWrite(server);
  const a: McpConnectionState = createConnectionState();
  const b: McpConnectionState = createConnectionState();
  assert.equal(a.initialized, false);
  assert.equal(a.clientInfo, null);
  assert.equal(a.inFlight.size, 0);
  assert.notEqual(a, b);

  // Before initialize: tools/list is rejected on an uninitialized state.
  const notReady = JSON.parse((await server.handleLine(callLine(1, 'tools/list'), a))!.trim());
  assert.equal(notReady.error.code, JSON_RPC_ERROR_CODES.InvalidRequest);
  assert.match(notReady.error.message, /Not initialized/);

  const initA = JSON.parse(
    (await server.handleLine(
      callLine(1, 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'client-a', version: '1.0.0' } }),
      a,
    ))!.trim(),
  );
  assert.equal(initA.result.protocolVersion, '2025-06-18');
  assert.equal(a.initialized, true);
  assert.deepEqual(a.clientInfo, { name: 'client-a', version: '1.0.0' });
  assert.equal(b.initialized, false);
  assert.equal(b.clientInfo, null);

  // The default (stdio) state is untouched by an initialize bound to state `a`.
  assert.equal(server.isInitialized, false);
  assert.equal(server.client, null);
  const defaultRejected = JSON.parse((await server.handleLine(callLine(1, 'tools/list')))!.trim());
  assert.equal(defaultRejected.error.code, JSON_RPC_ERROR_CODES.InvalidRequest);
  assert.match(defaultRejected.error.message, /Not initialized/);

  // State `b` is isolated: it still requires initialize and keeps its own client info.
  const bRejected = JSON.parse((await server.handleLine(callLine(1, 'tools/list'), b))!.trim());
  assert.match(bRejected.error.message, /Not initialized/);
  const initB = await server.handleRequest(
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', clientInfo: { name: 'client-b', version: '2.0.0' } },
    },
    b,
  );
  assert.equal('result' in initB, true);
  if ('result' in initB) assert.equal((initB.result as { protocolVersion: string }).protocolVersion, '2025-03-26');
  assert.deepEqual(a.clientInfo, { name: 'client-a', version: '1.0.0' });
  assert.deepEqual(b.clientInfo, { name: 'client-b', version: '2.0.0' });

  // Both states can now use the shared tools independently; the default state still cannot.
  const listA = JSON.parse((await server.handleLine(callLine(3, 'tools/list'), a))!.trim());
  const listB = JSON.parse((await server.handleLine(callLine(3, 'tools/list'), b))!.trim());
  assert.equal(listA.result.tools.length, 2);
  assert.equal(listB.result.tools.length, 2);
  const callA = JSON.parse((await server.handleLine(callLine(4, 'tools/call', { name: 'read_focus' }), a))!.trim());
  const callB = JSON.parse((await server.handleLine(callLine(4, 'tools/call', { name: 'read_focus' }), b))!.trim());
  assert.equal(callA.result.content[0].text, 'focus=price_row');
  assert.equal(callB.result.content[0].text, 'focus=price_row');
  assert.equal(server.isInitialized, false);
  assert.equal(a.inFlight.size, 0);
  assert.equal(b.inFlight.size, 0);

  // The default state initializes independently through handleLine without a state argument.
  await initDefault(server);
  assert.equal(server.isInitialized, true);
  assert.deepEqual(server.client, { name: 'init-helper', version: '0.0.1' });
  assert.deepEqual(a.clientInfo, { name: 'client-a', version: '1.0.0' });
});

test('tools/list exposes name, description, inputSchema and readOnlyHint without leaking handlers', async () => {
  const { server } = makeServer();
  await initDefault(server);
  registerReadWrite(server);
  const res = JSON.parse((await server.handleLine(callLine(1, 'tools/list')))!.trim());
  assert.deepEqual(res.result.tools.map((t: { name: string }) => t.name), ['read_focus', 'write_overlay']);
  assert.equal(res.result.tools[0].annotations.readOnlyHint, true);
  assert.equal(res.result.tools[1].annotations.readOnlyHint, false);
  assert.deepEqual(res.result.tools[1].inputSchema.required, ['svg']);
  assert.equal(JSON.stringify(res).includes('handler'), false);
});

test('registerTool rejects duplicates unless replace is set; stubs report unwired until replaced', async () => {
  const { server } = makeServer();
  await initDefault(server);
  const reg = {
    spec: { name: 't', description: 'd', readOnly: true },
    inputSchema: { type: 'object' as const },
    handler: () => 'v1',
  };
  server.registerTool(reg);
  assert.throws(() => server.registerTool(reg), /MCP_TOOL_ALREADY_REGISTERED/);
  server.registerTool({ ...reg, handler: () => 'v2' }, { replace: true });
  const res = JSON.parse((await server.handleLine(callLine(1, 'tools/call', { name: 't' })))!.trim());
  assert.equal(res.result.content[0].text, 'v2');

  registerCoreToolStubs(server);
  assert.equal(server.listToolSpecs().length, 1 + CORE_MCP_TOOL_SPECS.length);
  assert.equal(server.isToolWired('inframe_get_attention_context'), false);
  const stubRes = JSON.parse(
    (await server.handleLine(callLine(2, 'tools/call', { name: 'inframe_get_attention_context' })))!.trim(),
  );
  assert.equal(stubRes.result.isError, true);
  assert.equal(JSON.parse(stubRes.result.content[0].text).error.code, 'HOST_BRIDGE_NOT_ATTACHED');

  // Host runtime can take over a stub slot.
  server.registerTool(
    {
      spec: CORE_MCP_TOOL_SPECS[0],
      inputSchema: { type: 'object' },
      handler: () => ({ focus: 'focused_node' }),
    },
    { replace: true },
  );
  assert.equal(server.isToolWired('inframe_get_attention_context'), true);
  const live = JSON.parse(
    (await server.handleLine(callLine(3, 'tools/call', { name: 'inframe_get_attention_context' })))!.trim(),
  );
  assert.deepEqual(JSON.parse(live.result.content[0].text), { focus: 'focused_node' });
});

test('tools/call runs read-only tools and serializes string vs object outputs', async () => {
  const { server } = makeServer('read_only');
  await initDefault(server);
  const calls = registerReadWrite(server);

  const text = JSON.parse((await server.handleLine(callLine('r1', 'tools/call', { name: 'read_focus' })))!.trim());
  assert.deepEqual(text.result, { content: [{ type: 'text', text: 'focus=price_row' }] });
  assert.equal(calls[0].ctx.requestId, 'r1');
  assert.equal(calls[0].ctx.permissionMode, 'read_only');
  assert.equal(calls[0].ctx.signal instanceof AbortSignal, true);
  assert.equal(calls[0].ctx.signal.aborted, false);

  const obj = JSON.parse(
    (await server.handleLine(callLine('r2', 'tools/call', { name: 'read_focus', arguments: { verbose: true } })))!.trim(),
  );
  assert.deepEqual(JSON.parse(obj.result.content[0].text), { focus: 'price_row', weight: 0.92 });
});

test('tools/call blocks write tools under read_only and allows them under confirm_writes / full_access', async () => {
  for (const mode of ['read_only', 'confirm_writes', 'full_access'] as const) {
    let writeCalls = 0;
    const confirmations: McpWriteConfirmationRequest[] = [];
    const logs: string[] = [];
    const server = new InframeMcpServer({
      permissionMode: mode,
      serverInfo: { name: 'inframe-test', version: '9.9.9' },
      logger: (line) => logs.push(line),
      confirmWrite: (request) => {
        confirmations.push(request);
        return true;
      },
    });
    await initDefault(server);
    server.registerTool({
      spec: { name: 'write_overlay', description: 'Render overlay', readOnly: false },
      inputSchema: { type: 'object', properties: { svg: { type: 'string' } } },
      handler: () => {
        writeCalls += 1;
        return { rendered: true };
      },
    });
    const res = JSON.parse(
      (await server.handleLine(callLine(1, 'tools/call', { name: 'write_overlay', arguments: { svg: '<svg/>' } })))!.trim(),
    );
    if (mode === 'read_only') {
      assert.equal(writeCalls, 0);
      assert.equal(confirmations.length, 0);
      assert.equal(res.result.isError, true);
      const err = JSON.parse(res.result.content[0].text).error;
      assert.equal(err.code, 'INFRAME_PERMISSION_DENIED');
      assert.equal(err.permissionMode, 'read_only');
      assert.equal(err.tool, 'write_overlay');
      assert.ok(logs.some((l) => l.includes('denied write tool')));
    } else if (mode === 'confirm_writes') {
      assert.equal(writeCalls, 1);
      assert.equal(confirmations.length, 1);
      assert.deepEqual(confirmations[0], {
        tool: 'write_overlay',
        args: { svg: '<svg/>' },
        requestId: 1,
        permissionMode: 'confirm_writes',
      });
      assert.equal(res.result.isError, undefined);
      assert.deepEqual(JSON.parse(res.result.content[0].text), { rendered: true });
    } else {
      assert.equal(writeCalls, 1);
      assert.equal(confirmations.length, 0, 'full_access must not consult the confirmation gate');
      assert.equal(res.result.isError, undefined);
      assert.deepEqual(JSON.parse(res.result.content[0].text), { rendered: true });
    }
  }
});

test('requiresWriteConfirmation is true only for non-read-only tools under confirm_writes', () => {
  const read: InframeMcpToolSpec = { name: 'r', description: 'd', readOnly: true };
  const write: InframeMcpToolSpec = { name: 'w', description: 'd', readOnly: false };
  for (const mode of ['read_only', 'confirm_writes', 'full_access'] as const) {
    assert.equal(requiresWriteConfirmation(read, mode), false, `read/${mode}`);
    assert.equal(requiresWriteConfirmation(write, mode), mode === 'confirm_writes', `write/${mode}`);
    assert.equal(isToolAllowedUnderMode(read, mode), true, `read allowed/${mode}`);
    assert.equal(isToolAllowedUnderMode(write, mode), mode !== 'read_only', `write allowed/${mode}`);
  }
});

test('confirm_writes without a confirmWrite handler denies writes and never runs them', async () => {
  const { server, logs } = makeServer('confirm_writes');
  await initDefault(server);
  let runs = 0;
  server.registerTool({
    spec: { name: 'write_overlay', description: 'Render overlay', readOnly: false },
    inputSchema: { type: 'object' },
    handler: () => {
      runs += 1;
      return { rendered: true };
    },
  });
  const res = JSON.parse((await server.handleLine(callLine(1, 'tools/call', { name: 'write_overlay', arguments: {} })))!.trim());
  assert.equal(runs, 0);
  assert.equal(res.result.isError, true);
  const err = JSON.parse(res.result.content[0].text).error;
  assert.equal(err.code, 'INFRAME_CONFIRMATION_UNAVAILABLE');
  assert.equal(err.tool, 'write_overlay');
  assert.equal(err.permissionMode, 'confirm_writes');
  assert.match(err.message, /confirmWrite/);
  assert.ok(logs.some((l) => l.includes('INFRAME_CONFIRMATION_UNAVAILABLE')));

  // Read-only tools remain usable without any confirmation handler.
  server.registerTool({
    spec: { name: 'read_focus', description: 'Read current focus', readOnly: true },
    inputSchema: { type: 'object' },
    handler: () => 'focus=price_row',
  });
  const read = JSON.parse((await server.handleLine(callLine(2, 'tools/call', { name: 'read_focus' })))!.trim());
  assert.equal(read.result.content[0].text, 'focus=price_row');
});

test('confirm_writes confirmation gate honours only a strict true from the host', async () => {
  const cases: Array<{ label: string; decision: () => unknown; expectRun: boolean; expectCode?: string }> = [
    { label: 'sync true', decision: () => true, expectRun: true },
    { label: 'async true', decision: async () => true, expectRun: true },
    { label: 'false', decision: () => false, expectRun: false, expectCode: 'INFRAME_CONFIRMATION_DENIED' },
    { label: 'truthy string', decision: () => 'yes', expectRun: false, expectCode: 'INFRAME_CONFIRMATION_DENIED' },
    { label: 'truthy number', decision: () => 1, expectRun: false, expectCode: 'INFRAME_CONFIRMATION_DENIED' },
    { label: 'undefined', decision: () => undefined, expectRun: false, expectCode: 'INFRAME_CONFIRMATION_DENIED' },
    {
      label: 'sync throw',
      decision: () => {
        throw new Error('host gate exploded');
      },
      expectRun: false,
      expectCode: 'INFRAME_CONFIRMATION_FAILED',
    },
    {
      label: 'async reject',
      decision: async () => {
        throw new Error('async host failure');
      },
      expectRun: false,
      expectCode: 'INFRAME_CONFIRMATION_FAILED',
    },
  ];

  for (const testCase of cases) {
    let runs = 0;
    const confirmations: McpWriteConfirmationRequest[] = [];
    const logs: string[] = [];
    const server = new InframeMcpServer({
      permissionMode: 'confirm_writes',
      serverInfo: { name: 'inframe-test', version: '9.9.9' },
      logger: (line) => logs.push(line),
      confirmWrite: (request) => {
        confirmations.push(request);
        return testCase.decision() as boolean | Promise<boolean>;
      },
    });
    await initDefault(server);
    server.registerTool({
      spec: { name: 'write_overlay', description: 'Render overlay', readOnly: false },
      inputSchema: { type: 'object', properties: { svg: { type: 'string' } } },
      handler: () => {
        runs += 1;
        return { rendered: true };
      },
    });

    const res = JSON.parse(
      (await server.handleLine(callLine('c1', 'tools/call', { name: 'write_overlay', arguments: { svg: '<svg/>' } })))!.trim(),
    );
    assert.equal(confirmations.length, 1, testCase.label);
    assert.deepEqual(
      confirmations[0],
      { tool: 'write_overlay', args: { svg: '<svg/>' }, requestId: 'c1', permissionMode: 'confirm_writes' },
      testCase.label,
    );
    if (testCase.expectRun) {
      assert.equal(runs, 1, testCase.label);
      assert.equal(res.result.isError, undefined, testCase.label);
      assert.deepEqual(JSON.parse(res.result.content[0].text), { rendered: true }, testCase.label);
    } else {
      assert.equal(runs, 0, testCase.label);
      assert.equal(res.result.isError, true, testCase.label);
      const err = JSON.parse(res.result.content[0].text).error;
      assert.equal(err.code, testCase.expectCode, testCase.label);
      assert.equal(err.tool, 'write_overlay', testCase.label);
      assert.equal(err.permissionMode, 'confirm_writes', testCase.label);
      assert.ok(logs.some((l) => l.includes(testCase.expectCode!)), testCase.label);
      if (testCase.expectCode === 'INFRAME_CONFIRMATION_FAILED') {
        assert.match(err.message, testCase.label.startsWith('async') ? /async host failure/ : /host gate exploded/);
      }
    }
  }
});

test('confirmWrite is not consulted for read-only tools, read_only mode or full_access', async () => {
  for (const mode of ['read_only', 'confirm_writes', 'full_access'] as const) {
    for (const readOnly of [true, false]) {
      let confirmations = 0;
      let runs = 0;
      const server = new InframeMcpServer({
        permissionMode: mode,
        confirmWrite: () => {
          confirmations += 1;
          return true;
        },
      });
      await initDefault(server);
      server.registerTool({
        spec: { name: 'probe', description: 'd', readOnly },
        inputSchema: { type: 'object' },
        handler: () => {
          runs += 1;
          return 'ok';
        },
      });
      const res = JSON.parse((await server.handleLine(callLine(1, 'tools/call', { name: 'probe', arguments: {} })))!.trim());
      const label = `${mode}/readOnly=${String(readOnly)}`;
      const shouldConfirm = mode === 'confirm_writes' && !readOnly;
      const shouldRun = readOnly || mode !== 'read_only';
      assert.equal(confirmations, shouldConfirm ? 1 : 0, label);
      assert.equal(runs, shouldRun ? 1 : 0, label);
      if (!shouldRun) {
        assert.equal(JSON.parse(res.result.content[0].text).error.code, 'INFRAME_PERMISSION_DENIED', label);
      } else {
        assert.equal(res.result.isError, undefined, label);
        assert.equal(res.result.content[0].text, 'ok', label);
      }
    }
  }
});

test('cancellation while awaiting confirmWrite skips the write handler', async () => {
  const state = createConnectionState();
  const confirmStarted = signalDeferred();
  const gate = deferred<boolean>();
  let confirmations = 0;
  let runs = 0;
  const logs: string[] = [];
  const server = new InframeMcpServer({
    permissionMode: 'confirm_writes',
    logger: (line) => logs.push(line),
    confirmWrite: () => {
      confirmations += 1;
      confirmStarted.resolve();
      return gate.promise;
    },
  });
  await server.handleLine(callLine(1, 'initialize'), state);
  server.registerTool({
    spec: { name: 'write_overlay', description: 'Render overlay', readOnly: false },
    inputSchema: { type: 'object' },
    handler: () => {
      runs += 1;
      return 'wrote';
    },
  });

  const pending = server.handleRequest(
    { jsonrpc: '2.0', id: 'w1', method: 'tools/call', params: { name: 'write_overlay', arguments: {} } },
    state,
  );
  await confirmStarted.promise;
  assert.equal(confirmations, 1);
  assert.equal(
    await server.handleLine(notificationLine('notifications/cancelled', { requestId: 'w1' }), state),
    null,
  );
  gate.resolve(true);

  const response = await pending;
  assert.equal('error' in response, true);
  if ('error' in response) {
    assert.equal(response.id, 'w1');
    assert.equal(response.error.code, JSON_RPC_ERROR_CODES.RequestCancelled);
  }
  assert.equal(runs, 0, 'a cancelled write must not reach its handler even if the host later approves');
  assert.equal(state.inFlight.size, 0);
  assert.ok(logs.some((l) => l.includes('cancelled in-flight request w1')));
});

// ------------------------------------------------------------------ cancellation

test('notifications/cancelled aborts an in-flight tools/call and answers RequestCancelled (-32800)', async () => {
  const { server, logs } = makeServer('read_only');
  const state = createConnectionState();
  await server.handleLine(callLine(1, 'initialize'), state);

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

  const pending = server.handleRequest(
    { jsonrpc: '2.0', id: 'call-1', method: 'tools/call', params: { name: 'slow_abort', arguments: {} } },
    state,
  );
  await started.promise;
  assert.equal(handlerSignal?.aborted, false);
  assert.equal(state.inFlight.has('call-1'), true);

  const frame = await server.handleLine(
    notificationLine('notifications/cancelled', { requestId: 'call-1' }),
    state,
  );
  assert.equal(frame, null);
  assert.equal(handlerSignal?.aborted, true);

  const response = await pending;
  assert.equal(state.inFlight.size, 0);
  assert.equal('error' in response, true);
  if ('error' in response) {
    assert.equal(response.id, 'call-1');
    assert.equal(response.error.code, JSON_RPC_ERROR_CODES.RequestCancelled);
    assert.equal(response.error.code, -32800);
    assert.equal(response.error.message, 'Request cancelled');
  }
  assert.ok(logs.some((l) => l.includes('cancelled in-flight request call-1')));
});

test('notifications/cancelled wins over a handler that rejects after abort', async () => {
  const { server } = makeServer('read_only');
  const state = createConnectionState();
  await server.handleLine(callLine(1, 'initialize'), state);

  const started = signalDeferred();
  server.registerTool({
    spec: { name: 'abort_then_throw', description: 'rejects on abort', readOnly: true },
    inputSchema: { type: 'object' },
    handler: (_args, ctx) => {
      started.resolve();
      return new Promise<never>((_resolve, reject) => {
        ctx.signal.addEventListener('abort', () => reject(new Error('aborted work')), { once: true });
      });
    },
  });

  const pending = server.handleRequest(
    { jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'abort_then_throw', arguments: {} } },
    state,
  );
  await started.promise;
  assert.equal(
    await server.handleLine(notificationLine('notifications/cancelled', { requestId: 21 }), state),
    null,
  );

  const response = await pending;
  assert.equal('error' in response, true);
  if ('error' in response) {
    assert.equal(response.id, 21);
    assert.equal(response.error.code, JSON_RPC_ERROR_CODES.RequestCancelled);
    assert.equal(response.error.message, 'Request cancelled');
  }
  assert.equal(state.inFlight.size, 0);
});

test('notifications/cancelled for an unknown or malformed requestId is ignored safely', async () => {
  const { server, logs } = makeServer('read_only');
  const state = createConnectionState();
  await server.handleLine(callLine(1, 'initialize'), state);

  const started = signalDeferred();
  const release = signalDeferred();
  server.registerTool({
    spec: { name: 'gated', description: 'waits for release', readOnly: true },
    inputSchema: { type: 'object' },
    handler: async () => {
      started.resolve();
      await release.promise;
      return 'completed';
    },
  });

  const pending = server.handleRequest(
    { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'gated', arguments: {} } },
    state,
  );
  await started.promise;
  for (const params of [{ requestId: 999 }, { requestId: 'nope' }, {}, { requestId: { nested: true } }, { requestId: null }]) {
    assert.equal(await server.handleLine(notificationLine('notifications/cancelled', params), state), null);
  }
  assert.equal(state.inFlight.has(7), true);
  release.resolve();

  const response = await pending;
  assert.equal('result' in response, true);
  if ('result' in response) {
    assert.equal((response.result as { content: Array<{ text: string }> }).content[0].text, 'completed');
  }
  assert.equal(state.inFlight.size, 0);
  assert.ok(logs.some((l) => l.includes('ignored notifications/cancelled for unknown request 999')));
  assert.ok(logs.some((l) => l.includes('ignored notifications/cancelled: missing or invalid requestId')));
});

test('a late notifications/cancelled after completion does not affect the next request with the same id', async () => {
  const { server } = makeServer('read_only');
  const state = createConnectionState();
  await server.handleLine(callLine(1, 'initialize'), state);
  server.registerTool({
    spec: { name: 'echo', description: 'echo', readOnly: true },
    inputSchema: { type: 'object' },
    handler: () => 'first',
  });

  const first = await server.handleRequest(
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'echo', arguments: {} } },
    state,
  );
  assert.equal('result' in first, true);
  assert.equal(state.inFlight.size, 0);
  // Unknown id now -> ignored, and a fresh request with the same id still succeeds.
  assert.equal(await server.handleLine(notificationLine('notifications/cancelled', { requestId: 5 }), state), null);
  const second = await server.handleRequest(
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'echo', arguments: {} } },
    state,
  );
  assert.equal('result' in second, true);
});

// ------------------------------------------------------------------ argument validation

test('validateSchemaValue accepts unconstrained schemas and ignores unknown keywords', () => {
  assert.equal(validateSchemaValue({}, { any: 1 }, 'arguments'), null);
  assert.equal(validateSchemaValue({ type: 'object', properties: { a: { type: 'weird' } } }, { a: 123 }, 'arguments'), null);
  assert.equal(
    validateSchemaValue({ type: 'object', properties: { a: { type: 'string' } } }, { a: 1 }, 'arguments'),
    'arguments.a must be of type string',
  );
  assert.equal(validateSchemaValue({ type: ['string', 'null'] }, null, 'arguments.label'), null);
  assert.equal(validateSchemaValue({ type: ['string', 'null'] }, 'x', 'arguments.label'), null);
  assert.equal(validateSchemaValue({ type: 'integer' }, 3, 'arguments.n'), null);
  assert.equal(validateSchemaValue({ type: 'integer' }, 3.5, 'arguments.n'), 'arguments.n must be of type integer');
  assert.equal(validateSchemaValue({ type: 'number' }, 3.5, 'arguments.n'), null);
  assert.equal(validateSchemaValue({ type: 'number' }, 3, 'arguments.n'), null);
  assert.equal(validateSchemaValue({ enum: ['a', 'b'] }, 'a', 'arguments.m'), null);
  assert.equal(validateSchemaValue({ enum: ['a', 'b'] }, 'c', 'arguments.m'), 'arguments.m must be one of the allowed enum values');
});

test('tools/call validates arguments against inputSchema before confirmation and handler', async () => {
  const logs: string[] = [];
  let confirmations = 0;
  let runs = 0;
  const server = new InframeMcpServer({
    permissionMode: 'confirm_writes',
    logger: (line) => logs.push(line),
    confirmWrite: () => {
      confirmations += 1;
      return true;
    },
  });
  await initDefault(server);
  server.registerTool({
    spec: { name: 'write_overlay', description: 'Render overlay', readOnly: false },
    inputSchema: {
      type: 'object',
      properties: {
        svg: { type: 'string' },
        opacity: { type: 'number', minimum: 0, maximum: 1 },
        zIndex: { type: 'integer' },
        mode: { type: 'string', enum: ['replace', 'overlay'] },
        label: { type: ['string', 'null'] },
        tags: { type: 'array', items: { type: 'string' } },
        anchor: {
          type: 'object',
          properties: { x: { type: 'integer' }, y: { type: 'integer' }, note: { type: ['string', 'null'] } },
          required: ['x', 'y'],
          additionalProperties: false,
        },
        frames: {
          type: 'array',
          items: {
            type: 'object',
            properties: { name: { type: 'string' } },
            required: ['name'],
            additionalProperties: false,
          },
        },
      },
      required: ['svg'],
      additionalProperties: false,
    },
    handler: () => {
      runs += 1;
      return { rendered: true };
    },
  });

  const call = async (args: Record<string, unknown>): Promise<{ error?: { code: number; message: string }; result?: Record<string, unknown> }> =>
    JSON.parse((await server.handleLine(callLine(1, 'tools/call', { name: 'write_overlay', arguments: args })))!.trim());

  const failures: Array<[Record<string, unknown>, string]> = [
    [{}, 'Invalid params: arguments.svg is required'],
    [{ svg: 42 }, 'Invalid params: arguments.svg must be of type string'],
    [{ svg: '<svg/>', opacity: '1' }, 'Invalid params: arguments.opacity must be of type number'],
    [{ svg: '<svg/>', opacity: 1.5 }, 'Invalid params: arguments.opacity must be <= 1'],
    [{ svg: '<svg/>', opacity: -0.1 }, 'Invalid params: arguments.opacity must be >= 0'],
    [{ svg: '<svg/>', zIndex: 1.5 }, 'Invalid params: arguments.zIndex must be of type integer'],
    [{ svg: '<svg/>', mode: 'append' }, 'Invalid params: arguments.mode must be one of the allowed enum values'],
    [{ svg: '<svg/>', label: 5 }, 'Invalid params: arguments.label must be of type string or null'],
    [{ svg: '<svg/>', tags: ['a', 2] }, 'Invalid params: arguments.tags[1] must be of type string'],
    [{ svg: '<svg/>', extra: true }, 'Invalid params: arguments.extra is not an allowed property'],
    [{ svg: '<svg/>', anchor: { x: 1 } }, 'Invalid params: arguments.anchor.y is required'],
    [{ svg: '<svg/>', anchor: { x: 1.5, y: 2 } }, 'Invalid params: arguments.anchor.x must be of type integer'],
    [{ svg: '<svg/>', anchor: { x: 1, y: 2, z: 3 } }, 'Invalid params: arguments.anchor.z is not an allowed property'],
    [{ svg: '<svg/>', frames: [{}] }, 'Invalid params: arguments.frames[0].name is required'],
    [{ svg: '<svg/>', frames: [{ name: 'ok' }, { name: 7 }] }, 'Invalid params: arguments.frames[1].name must be of type string'],
  ];
  for (const [args, expected] of failures) {
    const res = await call(args);
    assert.equal(res.result, undefined, JSON.stringify(args));
    assert.equal(res.error?.code, JSON_RPC_ERROR_CODES.InvalidParams, JSON.stringify(args));
    assert.equal(res.error?.message, expected, JSON.stringify(args));
  }
  assert.equal(confirmations, 0, 'invalid arguments must be rejected before the confirmation gate');
  assert.equal(runs, 0, 'invalid arguments must never reach the handler');
  assert.ok(logs.some((l) => l.includes('rejected arguments for tool "write_overlay"')));

  // Valid nested arguments pass validation and reach confirmation + handler.
  const valid = await call({
    svg: '<svg/>',
    opacity: 0.5,
    zIndex: 2,
    mode: 'overlay',
    label: null,
    tags: ['a', 'b'],
    anchor: { x: 0, y: 10, note: null },
    frames: [{ name: 'f0' }, { name: 'f1' }],
  });
  assert.equal(valid.error, undefined);
  assert.equal(valid.result?.isError, undefined);
  assert.deepEqual(JSON.parse((valid.result?.content as Array<{ text: string }>)[0].text), { rendered: true });
  assert.equal(confirmations, 1);
  assert.equal(runs, 1);

  // A second valid shape: number accepts integers, enum alternative, nullable string value.
  const validTwo = await call({ svg: '', opacity: 1, mode: 'replace', label: 'caption', anchor: { x: 1, y: 2 }, frames: [] });
  assert.equal(validTwo.error, undefined);
  assert.equal(confirmations, 2);
  assert.equal(runs, 2);
});

test('argument validation ignores additional properties unless additionalProperties is explicitly false', async () => {
  const { server } = makeServer('read_only');
  await initDefault(server);
  registerReadWrite(server);

  // read_focus declares properties but no additionalProperties -> extras are allowed.
  const res = JSON.parse(
    (await server.handleLine(
      callLine(1, 'tools/call', { name: 'read_focus', arguments: { verbose: false, anything: { nested: [1, 2] } } }),
    ))!.trim(),
  );
  assert.equal(res.result.content[0].text, 'focus=price_row');

  // Core tool stubs use additionalProperties: true and accept arbitrary arguments.
  // (Pick a read-only stub so the write-permission gate is not what answers.)
  registerCoreToolStubs(server);
  const readOnlyStub = CORE_MCP_TOOL_SPECS.find((spec) => spec.readOnly)!;
  const stub = JSON.parse(
    (await server.handleLine(
      callLine(2, 'tools/call', { name: readOnlyStub.name, arguments: { anything: 'goes', nested: { a: 1 } } }),
    ))!.trim(),
  );
  assert.equal(stub.result.isError, true);
  assert.equal(JSON.parse(stub.result.content[0].text).error.code, 'HOST_BRIDGE_NOT_ATTACHED');
});

test('tools/call validates params and maps unknown tools to InvalidParams', async () => {
  const { server } = makeServer();
  await initDefault(server);
  registerReadWrite(server);

  for (const [params, label] of [
    [{}, 'missing name'],
    [{ name: '' }, 'empty name'],
    [{ name: 42 }, 'non-string name'],
  ] as const) {
    const res = JSON.parse((await server.handleLine(callLine(1, 'tools/call', params as Record<string, unknown>)))!.trim());
    assert.equal(res.error.code, JSON_RPC_ERROR_CODES.InvalidParams, label);
  }

  const badArgs = JSON.parse(
    (await server.handleLine(callLine(2, 'tools/call', { name: 'read_focus', arguments: ['x'] as unknown as Record<string, unknown> })))!.trim(),
  );
  assert.equal(badArgs.error.code, JSON_RPC_ERROR_CODES.InvalidParams);

  const unknown = JSON.parse((await server.handleLine(callLine(3, 'tools/call', { name: 'nope' })))!.trim());
  assert.equal(unknown.error.code, JSON_RPC_ERROR_CODES.InvalidParams);
  assert.match(unknown.error.message, /Unknown tool: nope/);
});

test('tools/call converts handler failures into isError results and logs them', async () => {
  const { server, logs } = makeServer('full_access');
  await initDefault(server);
  server.registerTool({
    spec: { name: 'domained', description: 'd', readOnly: true },
    inputSchema: { type: 'object' },
    handler: () => {
      throw new McpToolError('LEDGER_UNAVAILABLE', 'ledger is locked', { retryable: true });
    },
  });
  server.registerTool({
    spec: { name: 'crasher', description: 'd', readOnly: true },
    inputSchema: { type: 'object' },
    handler: () => {
      throw new Error('boom');
    },
  });
  server.registerTool({
    spec: { name: 'asyncFault', description: 'd', readOnly: true },
    inputSchema: { type: 'object' },
    handler: async () => {
      throw new McpToolError('ASYNC_FAULT', 'async boom');
    },
  });

  const a = JSON.parse((await server.handleLine(callLine(1, 'tools/call', { name: 'domained' })))!.trim());
  assert.equal(a.result.isError, true);
  const aErr = JSON.parse(a.result.content[0].text).error;
  assert.equal(aErr.code, 'LEDGER_UNAVAILABLE');
  assert.equal(aErr.message, 'ledger is locked');
  assert.deepEqual(aErr.data, { retryable: true });

  const b = JSON.parse((await server.handleLine(callLine(2, 'tools/call', { name: 'crasher' })))!.trim());
  assert.equal(b.result.isError, true);
  const bErr = JSON.parse(b.result.content[0].text).error;
  assert.equal(bErr.code, 'TOOL_EXECUTION_FAILED');
  assert.equal(bErr.message, 'boom');

  const c = JSON.parse((await server.handleLine(callLine(3, 'tools/call', { name: 'asyncFault' })))!.trim());
  assert.equal(JSON.parse(c.result.content[0].text).error.code, 'ASYNC_FAULT');

  assert.equal(logs.length, 3);
  assert.ok(logs.every((l) => l.includes('[inframe-mcp]')));
});

// ------------------------------------------------------------------ stdio transport

test('serveStdio handles chunked CRLF frames, ignores notifications/blank lines and survives malformed lines', async () => {
  const { server } = makeServer('read_only');
  registerReadWrite(server);

  const input = new PassThrough();
  const output = new PassThrough();
  const errorOut = new PassThrough();
  const outChunks: Buffer[] = [];
  const errChunks: Buffer[] = [];
  output.on('data', (c: Buffer) => outChunks.push(c));
  errorOut.on('data', (c: Buffer) => errChunks.push(c));

  const done = serveStdio(server, { input, output, error: errorOut });

  const init = callLine(1, 'initialize', { protocolVersion: '2025-06-18' });
  input.write(init.slice(0, 17));
  await tick();
  input.write(`${init.slice(17)}\r\n`);
  input.write('\r\n'); // blank line ignored
  input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  input.write('{broken\n');
  const call = callLine('c-1', 'tools/call', { name: 'read_focus' });
  input.write(call.slice(0, 10));
  await tick();
  input.write(`${call.slice(10)}\n`);
  input.write(`${callLine(2, 'ping')}\n`);
  input.end();

  await done;
  await tick();

  const text = Buffer.concat(outChunks).toString('utf8');
  assert.ok(text.endsWith('\n'));
  const lines = text.trimEnd().split('\n');
  assert.equal(lines.length, 4);
  const frames = lines.map((l) => JSON.parse(l));

  const byId = new Map(frames.map((f) => [String(f.id), f]));
  assert.equal(byId.get('1').result.protocolVersion, '2025-06-18');
  assert.equal(byId.get('c-1').result.content[0].text, 'focus=price_row');
  assert.deepEqual(byId.get('2').result, {});
  assert.equal(byId.get('null').error.code, JSON_RPC_ERROR_CODES.ParseError);
  assert.equal(Buffer.concat(errChunks).toString('utf8'), '');
});

test('serveStdio rejects a tools/call sent before initialize and serves it after initialize', async () => {
  const { server } = makeServer('read_only');
  registerReadWrite(server);

  const input = new PassThrough();
  const output = new PassThrough();
  const chunks: Buffer[] = [];
  output.on('data', (c: Buffer) => chunks.push(c));
  const done = serveStdio(server, { input, output });

  input.write(`${callLine(1, 'tools/call', { name: 'read_focus' })}\n`);
  await tick();
  input.write(`${callLine(2, 'initialize', { protocolVersion: '2025-06-18' })}\n`);
  input.write(`${callLine(3, 'tools/call', { name: 'read_focus' })}\n`);
  input.write(`${callLine(4, 'tools/list')}\n`);
  input.end();
  await done;

  const frames = Buffer.concat(chunks)
    .toString('utf8')
    .trimEnd()
    .split('\n')
    .map((l) => JSON.parse(l));
  const byId = new Map(frames.map((f) => [String(f.id), f]));
  assert.equal(byId.get('1').error.code, JSON_RPC_ERROR_CODES.InvalidRequest);
  assert.match(byId.get('1').error.message, /Not initialized/);
  assert.equal(byId.get('2').result.protocolVersion, '2025-06-18');
  assert.equal(byId.get('3').result.content[0].text, 'focus=price_row');
  assert.equal(byId.get('4').result.tools.length, 2);
});

test('serveStdio waits for in-flight async handlers before resolving on input close', async () => {
  const { server } = makeServer('read_only');
  await initDefault(server);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  server.registerTool({
    spec: { name: 'slow', description: 'slow tool', readOnly: true },
    inputSchema: { type: 'object' },
    handler: async () => {
      await gate;
      return 'finished';
    },
  });

  const input = new PassThrough();
  const output = new PassThrough();
  const chunks: Buffer[] = [];
  output.on('data', (c: Buffer) => chunks.push(c));

  const done = serveStdio(server, { input, output });
  let settled = false;
  void done.then(() => {
    settled = true;
  });

  input.write(`${callLine(1, 'tools/call', { name: 'slow' })}\n`);
  input.end();
  await tick();
  assert.equal(settled, false, 'must not resolve while a tool call is still running');

  release();
  await done;
  const text = Buffer.concat(chunks).toString('utf8');
  assert.equal(JSON.parse(text.trim()).result.content[0].text, 'finished');
});

// ------------------------------------------------------------------ CLI / bin

test('parsePermissionMode fails safe to read_only and rejects unknown modes', () => {
  assert.equal(parsePermissionMode(undefined), 'read_only');
  assert.equal(parsePermissionMode('  '), 'read_only');
  assert.equal(parsePermissionMode('FULL_ACCESS'), 'full_access');
  assert.equal(parsePermissionMode('confirm_writes'), 'confirm_writes');
  assert.throws(() => parsePermissionMode('yolo'), /INVALID_PERMISSION_MODE/);
});

test('CLI arg parsing honours flags over INFRAME_MCP_PERMISSION_MODE', () => {
  const binParse = parseCliArgs;
  const defaults = { help: false, transport: 'stdio', host: '127.0.0.1', port: 8765 } as const;
  assert.deepEqual(binParse([], {}), { ...defaults, permissionMode: 'read_only' });
  assert.deepEqual(binParse([], { INFRAME_MCP_PERMISSION_MODE: 'full_access' }), { ...defaults, permissionMode: 'full_access' });
  assert.deepEqual(binParse(['--permission-mode', 'confirm_writes'], { INFRAME_MCP_PERMISSION_MODE: 'full_access' }), {
    ...defaults,
    permissionMode: 'confirm_writes',
  });
  assert.deepEqual(binParse(['--permission-mode=read_only']), { ...defaults, permissionMode: 'read_only' });
  assert.equal(binParse(['--help']).help, true);
  assert.throws(() => binParse(['--permission-mode']), /MISSING_PERMISSION_MODE_VALUE/);
  assert.throws(() => binParse(['--bogus']), /UNKNOWN_ARGUMENT/);
  assert.throws(() => binParse(['--permission-mode', 'yolo']), /INVALID_PERMISSION_MODE/);
});

test('CLI arg parsing accepts http transport flags and rejects unsafe values', () => {
  const http = parseCliArgs(['--transport', 'http', '--host', 'localhost', '--port', '0'], {});
  assert.deepEqual(http, { help: false, permissionMode: 'read_only', transport: 'http', host: 'localhost', port: 0 });
  const eq = parseCliArgs(['--transport=http', '--host=::1', '--port=9123'], {});
  assert.equal(eq.transport, 'http');
  assert.equal(eq.host, '::1');
  assert.equal(eq.port, 9123);
  assert.throws(() => parseCliArgs(['--transport', 'ws'], {}), /INVALID_TRANSPORT/);
  assert.throws(() => parseCliArgs(['--transport'], {}), /MISSING_TRANSPORT_VALUE/);
  assert.throws(() => parseCliArgs(['--host'], {}), /MISSING_HOST_VALUE/);
  assert.throws(() => parseCliArgs(['--port'], {}), /MISSING_PORT_VALUE/);
  assert.throws(() => parseCliArgs(['--port', '70000'], {}), /INVALID_PORT/);
  assert.throws(() => parseCliArgs(['--port=abc'], {}), /INVALID_PORT/);
  // Non-loopback binds are refused: the HTTP endpoint is a local bridge.
  assert.throws(() => parseCliArgs(['--transport', 'http', '--host', '0.0.0.0'], {}), /NON_LOOPBACK_HOST_NOT_ALLOWED/);
  assert.throws(() => parseCliArgs(['--host', '192.168.1.20'], {}), /NON_LOOPBACK_HOST_NOT_ALLOWED/);
  // Prefix tricks are not loopback.
  assert.throws(() => parseCliArgs(['--host', '127.evil.com'], {}), /NON_LOOPBACK_HOST_NOT_ALLOWED/);
  assert.throws(() => parseCliArgs(['--host', '127.0.0.1.evil.com'], {}), /NON_LOOPBACK_HOST_NOT_ALLOWED/);
});

const BIN_PATH = fileURLToPath(new URL('../src/bin.js', import.meta.url));

type CliResult = { code: number | null; stdout: string; stderr: string };

function runCli(args: readonly string[], stdin: string): Promise<CliResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN_PATH, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

test('inframe-mcp --help prints usage and exits 0', async () => {
  const res = await runCli(['--help'], '');
  assert.equal(res.code, 0);
  assert.match(res.stdout, /^Usage: inframe-mcp \[options\]/);
  assert.match(res.stdout, /--permission-mode/);
  assert.match(res.stdout, /--transport/);
  assert.match(res.stdout, /--port/);
});

test('inframe-mcp rejects an unknown permission mode on stderr with exit code 2', async () => {
  const res = await runCli(['--permission-mode', 'yolo'], '');
  assert.equal(res.code, 2);
  assert.equal(res.stdout, '');
  assert.match(res.stderr, /INVALID_PERMISSION_MODE/);
});

test('inframe-mcp serves initialize, tools/list, tools/call and ping over stdio with clean stdout', async () => {
  const script = [
    callLine(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '0.0.1' } }),
    '{"jsonrpc":"2.0","method":"notifications/initialized"}',
    callLine(2, 'tools/list'),
    callLine(3, 'tools/call', { name: 'inframe_render_overlay', arguments: {} }),
    callLine(4, 'tools/call', { name: 'inframe_get_attention_context' }),
    callLine(5, 'ping'),
  ].join('\n') + '\n';

  const res = await runCli(['--permission-mode', 'read_only'], script);
  assert.equal(res.code, 0, res.stderr);

  // stdout must contain protocol frames only — no log lines.
  const lines = res.stdout.trimEnd().split('\n');
  assert.equal(lines.length, 5);
  const frames = lines.map((l) => JSON.parse(l));

  const init = frames.find((f) => f.id === 1);
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.deepEqual(init.result.serverInfo, { name: 'inframe', version: '0.2.0-draft' });

  const list = frames.find((f) => f.id === 2);
  assert.deepEqual(
    list.result.tools.map((t: { name: string }) => t.name),
    CORE_MCP_TOOL_SPECS.map((s) => s.name),
  );

  // write tool blocked by read_only gate
  const denied = frames.find((f) => f.id === 3);
  assert.equal(denied.result.isError, true);
  assert.equal(JSON.parse(denied.result.content[0].text).error.code, 'INFRAME_PERMISSION_DENIED');

  // read-only tool reaches the placeholder stub and fails explicitly
  const stub = frames.find((f) => f.id === 4);
  assert.equal(stub.result.isError, true);
  assert.equal(JSON.parse(stub.result.content[0].text).error.code, 'HOST_BRIDGE_NOT_ATTACHED');

  assert.deepEqual(frames.find((f) => f.id === 5).result, {});

  // diagnostics (startup banner + clean exit) go to stderr only
  assert.match(res.stderr, /\[inframe-mcp\] serving MCP over stdio \(permissionMode=read_only\)/);
  assert.match(res.stderr, /\[inframe-mcp\] stdin closed, exiting cleanly/);
});

test('inframe-mcp lets write tools through under full_access', async () => {
  const script =
    [
      callLine(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cli', version: '0.0.1' } }),
      callLine(2, 'tools/call', { name: 'inframe_render_overlay', arguments: { svg: '<svg/>' } }),
    ].join('\n') + '\n';
  const res = await runCli(['--permission-mode=full_access'], script);
  assert.equal(res.code, 0, res.stderr);
  const frames = res.stdout.trimEnd().split('\n').map((l) => JSON.parse(l));
  assert.equal(frames.length, 2);
  const frame = frames.find((f) => f.id === 2);
  // Permission gate passed, so the failure is the stub itself — not a denial.
  assert.equal(JSON.parse(frame.result.content[0].text).error.code, 'HOST_BRIDGE_NOT_ATTACHED');
});

test('inframe-mcp stays fail-closed under confirm_writes and warns on stderr', async () => {
  const script =
    [
      callLine(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cli', version: '0.0.1' } }),
      callLine(2, 'tools/call', { name: 'inframe_render_overlay', arguments: { svg: '<svg/>' } }),
    ].join('\n') + '\n';
  const res = await runCli(['--permission-mode', 'confirm_writes'], script);
  assert.equal(res.code, 0, res.stderr);

  // Warning goes to stderr only; stdout stays pure protocol frames.
  const lines = res.stdout.trimEnd().split('\n');
  assert.equal(lines.length, 2);
  const call = lines.map((l) => JSON.parse(l)).find((f) => f.id === 2);
  assert.equal(call.result.isError, true);
  const err = JSON.parse(call.result.content[0].text).error;
  assert.equal(err.code, 'INFRAME_CONFIRMATION_UNAVAILABLE');
  assert.equal(err.tool, 'inframe_render_overlay');
  assert.equal(err.permissionMode, 'confirm_writes');

  assert.match(res.stderr, /confirm_writes requires a host confirmWrite handler/);
  assert.match(res.stderr, /write tool calls will be denied/);
  assert.match(res.stderr, /INFRAME_CONFIRMATION_UNAVAILABLE/);
  assert.equal(res.stdout.includes('warning'), false);
});
