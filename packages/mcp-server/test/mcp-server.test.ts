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
  parseJsonRpcLine,
  parsePermissionMode,
  registerCoreToolStubs,
  serializeJsonRpcMessage,
  serveStdio,
  type McpPermissionMode,
  type McpToolContext,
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

test('tools/list exposes name, description, inputSchema and readOnlyHint without leaking handlers', async () => {
  const { server } = makeServer();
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
  const calls = registerReadWrite(server);

  const text = JSON.parse((await server.handleLine(callLine('r1', 'tools/call', { name: 'read_focus' })))!.trim());
  assert.deepEqual(text.result, { content: [{ type: 'text', text: 'focus=price_row' }] });
  assert.equal(calls[0].ctx.requestId, 'r1');
  assert.equal(calls[0].ctx.permissionMode, 'read_only');

  const obj = JSON.parse(
    (await server.handleLine(callLine('r2', 'tools/call', { name: 'read_focus', arguments: { verbose: true } })))!.trim(),
  );
  assert.deepEqual(JSON.parse(obj.result.content[0].text), { focus: 'price_row', weight: 0.92 });
});

test('tools/call blocks write tools under read_only and allows them under confirm_writes / full_access', async () => {
  let writeCalls = 0;
  for (const mode of ['read_only', 'confirm_writes', 'full_access'] as const) {
    writeCalls = 0;
    const { server, logs } = makeServer(mode);
    server.registerTool({
      spec: { name: 'write_overlay', description: 'Render overlay', readOnly: false },
      inputSchema: { type: 'object' },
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
      assert.equal(res.result.isError, true);
      const err = JSON.parse(res.result.content[0].text).error;
      assert.equal(err.code, 'INFRAME_PERMISSION_DENIED');
      assert.equal(err.permissionMode, 'read_only');
      assert.equal(err.tool, 'write_overlay');
      assert.ok(logs.some((l) => l.includes('denied write tool')));
    } else {
      assert.equal(writeCalls, 1);
      assert.equal(res.result.isError, undefined);
      assert.deepEqual(JSON.parse(res.result.content[0].text), { rendered: true });
    }
  }
});

test('tools/call validates params and maps unknown tools to InvalidParams', async () => {
  const { server } = makeServer();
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

test('serveStdio waits for in-flight async handlers before resolving on input close', async () => {
  const { server } = makeServer('read_only');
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
    callLine(1, 'tools/call', { name: 'inframe_render_overlay', arguments: { svg: '<svg/>' } }) + '\n';
  const res = await runCli(['--permission-mode=full_access'], script);
  assert.equal(res.code, 0, res.stderr);
  const frame = JSON.parse(res.stdout.trim());
  // Permission gate passed, so the failure is the stub itself — not a denial.
  assert.equal(JSON.parse(frame.result.content[0].text).error.code, 'HOST_BRIDGE_NOT_ATTACHED');
});
