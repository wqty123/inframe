import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import {
  InframeMcpConfigError,
  InframeRuntime,
  InMemoryRecallLedger,
  MCP_HTTP_PATH,
  UNIVERSAL_MCP_TOOL_NAMES,
  createInframeMcpServer,
  isStrictIpv4LoopbackBindHost,
  isStrictLoopbackHostHeader,
  serveInframeMcpStdio,
  startInframeMcpHttpServer,
  type ActionOp,
  type ActionResolver,
  type ConfirmWriteHandler,
  type ReversibleAction,
} from '../src/index.js';

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/mcp-stdio.js');

function processEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

interface ToolEnvelope {
  readonly ok: boolean;
  readonly result?: any;
  readonly error?: { readonly code: string; readonly message: string };
}

interface ToolResultLike {
  readonly isError?: boolean;
  readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
  readonly structuredContent?: unknown;
}

function envelopeOf(result: ToolResultLike): ToolEnvelope {
  const block = result.content?.[0];
  assert.ok(block && block.type === 'text' && typeof block.text === 'string', 'expected a text content block');
  const parsed = JSON.parse(block.text) as ToolEnvelope;
  assert.deepEqual(result.structuredContent, parsed, 'structuredContent must mirror the text envelope');
  return parsed;
}

function expectOk(result: ToolResultLike): any {
  assert.notEqual(result.isError, true, `unexpected tool error: ${result.content?.[0]?.text ?? ''}`);
  const env = envelopeOf(result);
  assert.equal(env.ok, true);
  return env.result;
}

function expectErr(result: ToolResultLike, code: string): ToolEnvelope {
  assert.equal(result.isError, true, `expected tool error ${code} but call succeeded`);
  const env = envelopeOf(result);
  assert.equal(env.ok, false);
  assert.equal(env.error?.code, code, `unexpected error payload: ${JSON.stringify(env)}`);
  return env;
}

function makeActionOp(overrides: Partial<ActionOp> = {}): ActionOp {
  return {
    id: 'act-1',
    kind: 'desktop_op',
    summary: 'Move desktop icon',
    ...overrides,
  };
}

function makeRecordingAction(calls: string[], op: ActionOp): ReversibleAction {
  return {
    op,
    prepare: () => {
      calls.push('prepare');
    },
    preview: () => {
      calls.push('preview');
    },
    commit: () => {
      calls.push('commit');
    },
    rollback: () => {
      calls.push('rollback');
    },
  };
}

function recordingResolver(calls: string[], mode: 'ok' | 'mismatch' | 'throw' = 'ok') {
  const seen: ActionOp[] = [];
  const resolver: ActionResolver = async (op) => {
    seen.push(op);
    if (mode === 'throw') throw new Error('resolver failed to build action');
    if (mode === 'mismatch') return makeRecordingAction(calls, { ...op, id: `${op.id}-other`, kind: 'other_kind' });
    return makeRecordingAction(calls, op);
  };
  return { resolver, seen };
}

async function startRuntime(
  options: {
    permissionMode?: 'read_only' | 'confirm_writes' | 'full_access';
    onConfirmWrite?: ConfirmWriteHandler;
    actionResolver?: ActionResolver;
  } = {},
): Promise<InframeRuntime> {
  const runtime = new InframeRuntime(options);
  await runtime.start();
  return runtime;
}

async function connectInMemory(runtime: InframeRuntime) {
  const server = createInframeMcpServer(runtime);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'inframe-test-client', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

async function connectHttp(runtime: InframeRuntime) {
  const server = await startInframeMcpHttpServer(runtime, { port: 0 });
  const client = new Client({ name: 'inframe-http-test-client', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(server.url));
  await client.connect(transport);
  return {
    client,
    server,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

function rawHttp(
  port: number,
  options: { method?: string; path?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'POST',
        path: options.path ?? MCP_HTTP_PATH,
        headers: options.headers ?? {},
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          data += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function rawSocket(port: number, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      socket.write(payload);
    });
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      data += chunk;
    });
    socket.on('error', reject);
    socket.on('end', () => resolve(data));
  });
}

describe('MCP tool mounting — official SDK in-process server', () => {
  it('lists exactly the 4 universal primitives with JSON Schema inputs and annotations', async () => {
    const runtime = await startRuntime({ permissionMode: 'read_only' });
    const conn = await connectInMemory(runtime);
    try {
      const { tools } = await conn.client.listTools();
      assert.deepEqual(
        tools.map((tool) => tool.name),
        [...UNIVERSAL_MCP_TOOL_NAMES],
      );
      for (const tool of tools) {
        assert.equal(typeof tool.description, 'string');
        assert.ok(tool.description && tool.description.length > 20);
        assert.equal((tool.inputSchema as { type?: string }).type, 'object', `${tool.name} input schema must be an object`);
      }
      const byName = new Map(tools.map((tool) => [tool.name, tool]));
      assert.equal(byName.get('inframe.observe')?.annotations?.readOnlyHint, true);
      assert.equal(byName.get('inframe.recall')?.annotations?.readOnlyHint, true);
      assert.equal(byName.get('inframe.act')?.annotations?.readOnlyHint, false);
      assert.equal(byName.get('inframe.act')?.annotations?.destructiveHint, true);

      const paintSchema = byName.get('inframe.paint')?.inputSchema as { oneOf?: unknown[] };
      assert.equal(Array.isArray(paintSchema.oneOf), true);
      assert.equal(paintSchema.oneOf?.length, 3);
    } finally {
      await conn.close();
      await runtime.stop();
    }
  });

  it('round-trips observe, paint and recall through the official client', async () => {
    const runtime = await startRuntime({ permissionMode: 'read_only' });
    const conn = await connectInMemory(runtime);
    try {
      const observed = expectOk(
        await conn.client.callTool({
          name: 'inframe.observe',
          arguments: {
            intent: 'click the blue button',
            candidates: [
              {
                id: 'btn-blue',
                kind: 'button',
                label: 'Submit',
                box: { x: 100, y: 200, width: 80, height: 32 },
              },
            ],
          },
        }),
      );
      assert.equal(observed.intent, 'click the blue button');
      assert.equal(Array.isArray(observed.activeOverlays), true);
      assert.equal(observed.activeOverlays.length, 0);

      const active = expectOk(
        await conn.client.callTool({
          name: 'inframe.paint',
          arguments: {
            op: 'upsert',
            id: 'hint-1',
            rect: { x: 90, y: 190, width: 100, height: 50 },
            kind: 'outline',
            content: 'Click here',
            zIndex: 5,
          },
        }),
      );
      assert.equal(active.length, 1);
      assert.equal(active[0].id, 'hint-1');
      assert.equal(active[0].content, 'Click here');

      // observe surfaces active overlays
      const observedAgain = expectOk(await conn.client.callTool({ name: 'inframe.observe', arguments: {} }));
      assert.equal(observedAgain.activeOverlays.length, 1);
      assert.equal(observedAgain.activeOverlays[0].id, 'hint-1');

      // remove then clear_all
      const afterRemove = expectOk(
        await conn.client.callTool({ name: 'inframe.paint', arguments: { op: 'remove', id: 'hint-1' } }),
      );
      assert.equal(afterRemove.length, 0);
      expectOk(
        await conn.client.callTool({
          name: 'inframe.paint',
          arguments: { op: 'upsert', id: 'hint-2', rect: { x: 0, y: 0, width: 10, height: 10 }, kind: 'text', content: 'x' },
        }),
      );
      const afterClear = expectOk(await conn.client.callTool({ name: 'inframe.paint', arguments: { op: 'clear_all' } }));
      assert.equal(afterClear.length, 0);

      const recalled = expectOk(
        await conn.client.callTool({ name: 'inframe.recall', arguments: { text: 'blue button', kind: 'observe' } }),
      );
      assert.equal(recalled.length, 1);
      assert.equal(recalled[0].kind, 'observe');
      assert.equal(recalled[0].text, 'click the blue button');

      const emptyRecall = expectOk(
        await conn.client.callTool({ name: 'inframe.recall', arguments: { kind: 'act' } }),
      );
      assert.deepEqual(emptyRecall, []);
    } finally {
      await conn.close();
      await runtime.stop();
    }
  });

  it('rejects schema-invalid tool arguments before touching the runtime', async () => {
    const runtime = await startRuntime({ permissionMode: 'read_only' });
    const conn = await connectInMemory(runtime);
    try {
      const badPaint = await conn.client.callTool({
        name: 'inframe.paint',
        arguments: { op: 'upsert', id: 'x', rect: { x: 0, y: 0, width: -5, height: 10 }, kind: 'text', content: '' },
      });
      assert.equal(badPaint.isError, true);
      const text = (badPaint.content?.[0] as { text?: string } | undefined)?.text ?? '';
      assert.match(text, /validation error/i);

      const badObserve = await conn.client.callTool({
        name: 'inframe.observe',
        arguments: { candidates: [{ id: 'c1', kind: 'button', label: 'ok' }] },
      });
      assert.equal(badObserve.isError, true);

      const badAct = await conn.client.callTool({
        name: 'inframe.act',
        arguments: { op: { id: 'a1', summary: 'missing kind' } },
      });
      assert.equal(badAct.isError, true);
    } finally {
      await conn.close();
      await runtime.stop();
    }
  });

  it('fails closed when no actionResolver is configured (no side effects in any permission mode)', async () => {
    for (const mode of ['read_only', 'confirm_writes', 'full_access'] as const) {
      const runtime = await startRuntime({ permissionMode: mode });
      const conn = await connectInMemory(runtime);
      try {
        const result = await conn.client.callTool({
          name: 'inframe.act',
          arguments: { op: makeActionOp() },
        });
        expectErr(result, 'ACTION_RESOLVER_MISSING');
        const ledger = expectOk(await conn.client.callTool({ name: 'inframe.recall', arguments: { kind: 'act' } }));
        assert.deepEqual(ledger, [], `no act entry should be recorded in ${mode} mode`);
        assert.equal(runtime.executor.committedCount, 0);
      } finally {
        await conn.close();
        await runtime.stop();
      }
    }
  });

  it('preserves confirm_writes fail-closed gate: missing callback, rejected callback, preview rollback', async () => {
    // 1) confirm_writes + resolver + NO onConfirmWrite -> CONFIRMATION_REQUIRED
    {
      const calls: string[] = [];
      const { resolver, seen } = recordingResolver(calls);
      const runtime = await startRuntime({ permissionMode: 'confirm_writes', actionResolver: resolver });
      const conn = await connectInMemory(runtime);
      try {
        const result = await conn.client.callTool({ name: 'inframe.act', arguments: { op: makeActionOp() } });
        expectErr(result, 'CONFIRMATION_REQUIRED');
        assert.equal(seen.length, 1);
        assert.deepEqual(calls, ['prepare'], 'must never commit without host confirmation');
        assert.equal(runtime.executor.committedCount, 0);
        assert.deepEqual(
          expectOk(await conn.client.callTool({ name: 'inframe.recall', arguments: { kind: 'act' } })),
          [],
        );
      } finally {
        await conn.close();
        await runtime.stop();
      }
    }

    // 2) rejected callback with preview -> prepare, preview, rollback (no commit)
    {
      const calls: string[] = [];
      const { resolver } = recordingResolver(calls);
      const runtime = await startRuntime({
        permissionMode: 'confirm_writes',
        actionResolver: resolver,
        onConfirmWrite: () => false,
      });
      const conn = await connectInMemory(runtime);
      try {
        const result = await conn.client.callTool({
          name: 'inframe.act',
          arguments: { op: makeActionOp(), preview: true },
        });
        expectErr(result, 'CONFIRMATION_REJECTED');
        assert.deepEqual(calls, ['prepare', 'preview', 'rollback']);
        assert.equal(runtime.executor.committedCount, 0);
        const ledger = expectOk(await conn.client.callTool({ name: 'inframe.recall', arguments: { kind: 'act' } }));
        assert.deepEqual(ledger, []);
      } finally {
        await conn.close();
        await runtime.stop();
      }
    }

    // 3) rejected callback without preview -> prepare only, no commit
    {
      const calls: string[] = [];
      const { resolver } = recordingResolver(calls);
      const runtime = await startRuntime({
        permissionMode: 'confirm_writes',
        actionResolver: resolver,
        onConfirmWrite: () => false,
      });
      const conn = await connectInMemory(runtime);
      try {
        expectErr(
          await conn.client.callTool({ name: 'inframe.act', arguments: { op: makeActionOp() } }),
          'CONFIRMATION_REJECTED',
        );
        assert.deepEqual(calls, ['prepare']);
        assert.equal(runtime.executor.committedCount, 0);
      } finally {
        await conn.close();
        await runtime.stop();
      }
    }
  });

  it('approves writes only via host onConfirmWrite and records the act in the recall ledger', async () => {
    const calls: string[] = [];
    const { resolver, seen } = recordingResolver(calls);
    const confirmations: Array<{ id: string; reason: string }> = [];
    const runtime = await startRuntime({
      permissionMode: 'confirm_writes',
      actionResolver: resolver,
      onConfirmWrite: (ctx) => {
        confirmations.push({ id: ctx.op.id, reason: ctx.reason });
        return true;
      },
    });
    const conn = await connectInMemory(runtime);
    try {
      const op = makeActionOp({ id: 'act-approved', summary: 'Move icon "Docs"' });
      const ok = expectOk(
        await conn.client.callTool({ name: 'inframe.act', arguments: { op, preview: true } }),
      );
      assert.equal(ok.committed, true);
      assert.equal(ok.preview, true);
      assert.equal(ok.op.id, 'act-approved');
      assert.equal(seen.length, 1);
      assert.deepEqual(calls, ['prepare', 'preview', 'commit']);
      assert.deepEqual(confirmations, [{ id: 'act-approved', reason: 'confirm_writes' }]);
      assert.equal(runtime.executor.committedCount, 1);

      const ledger = expectOk(await conn.client.callTool({ name: 'inframe.recall', arguments: { kind: 'act' } }));
      assert.equal(ledger.length, 1);
      assert.equal(ledger[0].text, 'desktop_op: Move icon "Docs"');
    } finally {
      await conn.close();
      await runtime.stop();
    }
  });

  it('requires confirmation for irreversible actions even in full_access mode', async () => {
    const calls: string[] = [];
    const { resolver } = recordingResolver(calls);
    const runtime = await startRuntime({ permissionMode: 'full_access', actionResolver: resolver });
    const conn = await connectInMemory(runtime);
    try {
      const op = makeActionOp({ id: 'act-irrev', irreversible: true, summary: 'Delete file permanently' });
      expectErr(await conn.client.callTool({ name: 'inframe.act', arguments: { op } }), 'CONFIRMATION_REQUIRED');
      assert.deepEqual(calls, ['prepare']);
      assert.equal(runtime.executor.committedCount, 0);
    } finally {
      await conn.close();
      await runtime.stop();
    }
  });

  it('always blocks hard-protected target kinds before invoking the resolver', async () => {
    for (const targetKind of ['password_field', 'secure_input'] as const) {
      const calls: string[] = [];
      const { resolver, seen } = recordingResolver(calls);
      const runtime = await startRuntime({
        permissionMode: 'full_access',
        actionResolver: resolver,
        onConfirmWrite: () => true,
      });
      const conn = await connectInMemory(runtime);
      try {
        const result = await conn.client.callTool({
          name: 'inframe.act',
          arguments: { op: makeActionOp({ id: `act-${targetKind}`, targetKind, kind: 'type_text' }) },
        });
        expectErr(result, 'PROTECTED_TARGET_BLOCKED');
        assert.equal(seen.length, 0, 'resolver must not even be called for hard-protected targets');
        assert.deepEqual(calls, []);
        assert.equal(runtime.executor.committedCount, 0);
      } finally {
        await conn.close();
        await runtime.stop();
      }
    }
  });

  it('maps resolver failures and invalid resolver output to fail-closed ACTION_RESOLVER_FAILED', async () => {
    for (const mode of ['throw', 'mismatch'] as const) {
      const calls: string[] = [];
      const { resolver } = recordingResolver(calls, mode);
      const runtime = await startRuntime({
        permissionMode: 'full_access',
        actionResolver: resolver,
        onConfirmWrite: () => true,
      });
      const conn = await connectInMemory(runtime);
      try {
        const result = await conn.client.callTool({ name: 'inframe.act', arguments: { op: makeActionOp() } });
        expectErr(result, 'ACTION_RESOLVER_FAILED');
        assert.deepEqual(calls, []);
        assert.equal(runtime.executor.committedCount, 0);
      } finally {
        await conn.close();
        await runtime.stop();
      }
    }
  });

  it('blocks writes in read_only mode and reports RUNTIME_NOT_ACTIVE when paused', async () => {
    // read_only -> PERMISSION_DENIED after resolution, before prepare
    {
      const calls: string[] = [];
      const { resolver, seen } = recordingResolver(calls);
      const runtime = await startRuntime({ permissionMode: 'read_only', actionResolver: resolver });
      const conn = await connectInMemory(runtime);
      try {
        expectErr(await conn.client.callTool({ name: 'inframe.act', arguments: { op: makeActionOp() } }), 'PERMISSION_DENIED');
        assert.equal(seen.length, 1);
        assert.deepEqual(calls, []);
      } finally {
        await conn.close();
        await runtime.stop();
      }
    }

    // paused -> RUNTIME_NOT_ACTIVE for all 4 tools; resolver not invoked
    {
      const calls: string[] = [];
      const { resolver, seen } = recordingResolver(calls);
      const runtime = await startRuntime({ permissionMode: 'full_access', actionResolver: resolver });
      const conn = await connectInMemory(runtime);
      try {
        runtime.pause();
        expectErr(await conn.client.callTool({ name: 'inframe.observe', arguments: {} }), 'RUNTIME_NOT_ACTIVE');
        expectErr(
          await conn.client.callTool({ name: 'inframe.paint', arguments: { op: 'clear_all' } }),
          'RUNTIME_NOT_ACTIVE',
        );
        expectErr(
          await conn.client.callTool({ name: 'inframe.act', arguments: { op: makeActionOp() } }),
          'RUNTIME_NOT_ACTIVE',
        );
        expectErr(await conn.client.callTool({ name: 'inframe.recall', arguments: {} }), 'RUNTIME_NOT_ACTIVE');
        assert.equal(seen.length, 0);
        assert.deepEqual(calls, []);
      } finally {
        await conn.close();
        await runtime.stop();
      }
    }
  });
});

describe('MCP Streamable HTTP bridge — strict IPv4 loopback', () => {
  it('validates Host headers and bind hosts strictly', () => {
    assert.equal(isStrictLoopbackHostHeader('127.0.0.1:4312'), true);
    assert.equal(isStrictLoopbackHostHeader('127.10.20.30'), true);
    assert.equal(isStrictLoopbackHostHeader('localhost:8080'), true);
    assert.equal(isStrictLoopbackHostHeader('[::1]:9000'), true);
    assert.equal(isStrictLoopbackHostHeader('127.0.0.1'), true);

    for (const bad of [
      undefined,
      '',
      '127.evil.com',
      '127.evil.com:80',
      'evil.com',
      '127.0.0.1.evil.com',
      '127.0.0.999',
      '127.0.0.1:99999',
      '127.0.0.1:abc',
      'user@127.0.0.1',
      '127.0.0.1/mcp',
      '127.0.0.1\\evil',
      '::1',
    ]) {
      assert.equal(isStrictLoopbackHostHeader(bad), false, `Host header ${JSON.stringify(bad)} must be rejected`);
    }

    assert.equal(isStrictIpv4LoopbackBindHost('127.0.0.1'), true);
    assert.equal(isStrictIpv4LoopbackBindHost('127.1.2.3'), true);
    for (const bad of ['0.0.0.0', '::', '::1', '[::1]', 'localhost', '127.evil.com', '192.168.1.10', '']) {
      assert.equal(isStrictIpv4LoopbackBindHost(bad), false, `bind host ${JSON.stringify(bad)} must be rejected`);
    }
  });

  it('refuses non-loopback bind hosts and invalid ports before listening', async () => {
    const runtime = await startRuntime({ permissionMode: 'read_only' });
    try {
      for (const host of ['0.0.0.0', '::', 'localhost', '::1', '127.evil.com', '192.168.1.5']) {
        await assert.rejects(
          () => startInframeMcpHttpServer(runtime, { host, port: 0 }),
          (err: unknown) => err instanceof InframeMcpConfigError && err.code === 'NON_LOOPBACK_BIND',
          `host ${host} must be rejected`,
        );
      }
      for (const port of [-1, 65536, 1.5, Number.NaN]) {
        await assert.rejects(
          () => startInframeMcpHttpServer(runtime, { host: '127.0.0.1', port }),
          (err: unknown) => err instanceof InframeMcpConfigError && err.code === 'INVALID_PORT',
          `port ${String(port)} must be rejected`,
        );
      }
    } finally {
      await runtime.stop();
    }
  });

  it('serves all 4 tools over Streamable HTTP to the official client', async () => {
    const calls: string[] = [];
    const { resolver } = recordingResolver(calls);
    const runtime = await startRuntime({
      permissionMode: 'confirm_writes',
      actionResolver: resolver,
      onConfirmWrite: () => true,
    });
    const conn = await connectHttp(runtime);
    try {
      assert.equal(conn.server.host, '127.0.0.1');
      assert.ok(conn.server.port > 0);
      assert.equal(conn.server.path, '/mcp');
      assert.equal(conn.server.url, `http://127.0.0.1:${conn.server.port}/mcp`);

      const { tools } = await conn.client.listTools();
      assert.deepEqual(
        tools.map((tool) => tool.name),
        [...UNIVERSAL_MCP_TOOL_NAMES],
      );

      expectOk(await conn.client.callTool({ name: 'inframe.observe', arguments: { intent: 'find settings' } }));
      const painted = expectOk(
        await conn.client.callTool({
          name: 'inframe.paint',
          arguments: { op: 'upsert', id: 'http-hint', rect: { x: 1, y: 1, width: 20, height: 20 }, kind: 'callout', content: '这里' },
        }),
      );
      assert.equal(painted.length, 1);

      const acted = expectOk(
        await conn.client.callTool({ name: 'inframe.act', arguments: { op: makeActionOp({ id: 'http-act' }) } }),
      );
      assert.equal(acted.committed, true);
      assert.deepEqual(calls, ['prepare', 'commit']);

      const recalled = expectOk(await conn.client.callTool({ name: 'inframe.recall', arguments: { text: 'settings' } }));
      assert.equal(recalled.length, 1);
      assert.equal(recalled[0].kind, 'observe');
    } finally {
      await conn.close();
      await runtime.stop();
    }
  });

  it('enforces confirm_writes fail-closed over HTTP', async () => {
    const calls: string[] = [];
    const { resolver } = recordingResolver(calls);
    const runtime = await startRuntime({ permissionMode: 'confirm_writes', actionResolver: resolver });
    const conn = await connectHttp(runtime);
    try {
      expectErr(
        await conn.client.callTool({ name: 'inframe.act', arguments: { op: makeActionOp({ id: 'http-no-confirm' }) } }),
        'CONFIRMATION_REQUIRED',
      );
      assert.deepEqual(calls, ['prepare']);
      assert.equal(runtime.executor.committedCount, 0);
    } finally {
      await conn.close();
      await runtime.stop();
    }
  });

  it('rejects spoofed Host and non-loopback Origin headers with HTTP 403', async () => {
    const runtime = await startRuntime({ permissionMode: 'read_only' });
    const server = await startInframeMcpHttpServer(runtime, { port: 0 });
    try {
      const validHost = `127.0.0.1:${server.port}`;
      const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });

      const spoofedHosts = ['127.evil.com', `127.evil.com:${server.port}`, 'evil.com', `localhost.evil.com:${server.port}`];
      for (const host of spoofedHosts) {
        const res = await rawHttp(server.port, { headers: { ...headers, host }, body });
        assert.equal(res.status, 403, `Host ${host} must be rejected`);
        const parsed = JSON.parse(res.body) as { error?: { code?: number; message?: string } };
        assert.equal(parsed.error?.code, -32600);
        assert.match(parsed.error?.message ?? '', /Host/i);
      }

      for (const origin of ['http://evil.com', 'http://127.evil.com', 'https://127.evil.com:443', 'file://']) {
        const res = await rawHttp(server.port, { headers: { ...headers, host: validHost, origin }, body });
        assert.equal(res.status, 403, `Origin ${origin} must be rejected`);
        const parsed = JSON.parse(res.body) as { error?: { message?: string } };
        assert.match(parsed.error?.message ?? '', /Origin/i);
      }

      // Missing Host header: HTTP/1.1 is rejected by Node's HTTP parser itself (400),
      // while HTTP/1.0 reaches our guard and is rejected with 403.
      const http11NoHost = await rawSocket(
        server.port,
        'POST /mcp HTTP/1.1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
      );
      assert.match(http11NoHost, /^HTTP\/1\.1 400 /);
      const http10NoHost = await rawSocket(
        server.port,
        'POST /mcp HTTP/1.0\r\nContent-Length: 0\r\n\r\n',
      );
      assert.match(http10NoHost, /^HTTP\/1\.[01] 403 /);

      // Valid loopback Host + loopback Origin passes the guard and reaches the MCP handler
      const ok = await rawHttp(server.port, {
        headers: { ...headers, host: validHost, origin: `http://127.0.0.1:${server.port}` },
        body,
      });
      assert.equal(ok.status, 200);
      assert.match(ok.body, /inframe\.observe/);

      // Query strings on /mcp are accepted; other paths are rejected with 404
      const withQuery = await rawHttp(server.port, {
        path: '/mcp?session=abc',
        headers: { ...headers, host: validHost },
        body,
      });
      assert.equal(withQuery.status, 200);
      for (const otherPath of ['/', '/other', '/mcp/extra', '/mcp//']) {
        const notFound = await rawHttp(server.port, {
          path: otherPath,
          headers: { ...headers, host: validHost },
          body,
        });
        assert.equal(notFound.status, 404, `path ${otherPath} must not be served`);
        const parsed = JSON.parse(notFound.body) as { error?: { message?: string } };
        assert.match(parsed.error?.message ?? '', /Not Found/);
      }
    } finally {
      await server.close();
      await runtime.stop();
    }
  });

  it('closes idempotently and stops accepting connections', async () => {
    const runtime = await startRuntime({ permissionMode: 'read_only' });
    const server = await startInframeMcpHttpServer(runtime, { port: 0 });
    try {
      await server.close();
      await server.close();
      const res = await rawHttp(server.port, {
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }).then(
        (value) => ({ kind: 'response' as const, value }),
        (err: unknown) => ({ kind: 'error' as const, value: err }),
      );
      assert.equal(res.kind, 'error', 'closed server must refuse new connections');
    } finally {
      await runtime.stop();
    }
  });
});

describe('MCP stdio bridge', () => {
  it('serves in-process stdio transport through serveStdio', async () => {
    const runtime = await startRuntime({ permissionMode: 'full_access' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const handle = serveInframeMcpStdio(runtime, { transport: serverTransport });
    const client = new Client({ name: 'inframe-stdio-inproc-client', version: '1.0.0' });
    await client.connect(clientTransport);
    try {
      const { tools } = await client.listTools();
      assert.deepEqual(
        tools.map((tool) => tool.name),
        [...UNIVERSAL_MCP_TOOL_NAMES],
      );
      const recall = expectOk(await client.callTool({ name: 'inframe.recall', arguments: {} }));
      assert.deepEqual(recall, []);
    } finally {
      await client.close();
      await handle.close();
      await runtime.stop();
    }
  });

  it('spawns the inframe-mcp CLI over stdio and fails writes closed by default', async () => {
    const client = new Client({ name: 'inframe-stdio-cli-client', version: '1.0.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI_PATH],
      env: processEnv(),
      stderr: 'pipe',
    });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      assert.deepEqual(
        tools.map((tool) => tool.name),
        [...UNIVERSAL_MCP_TOOL_NAMES],
      );

      expectOk(await client.callTool({ name: 'inframe.observe', arguments: { intent: 'hello cli' } }));
      const painted = expectOk(
        await client.callTool({
          name: 'inframe.paint',
          arguments: { op: 'upsert', id: 'cli-1', rect: { x: 5, y: 5, width: 50, height: 20 }, kind: 'text', content: 'hi' },
        }),
      );
      assert.equal(painted.length, 1);

      // CLI has no actionResolver and no interactive confirmation callback: writes fail closed.
      expectErr(
        await client.callTool({ name: 'inframe.act', arguments: { op: makeActionOp({ id: 'cli-act' }) } }),
        'ACTION_RESOLVER_MISSING',
      );

      const recalled = expectOk(await client.callTool({ name: 'inframe.recall', arguments: { text: 'hello cli' } }));
      assert.equal(recalled.length, 1);
      assert.equal(recalled[0].kind, 'observe');
    } finally {
      await client.close();
    }
  });

  it('exits non-zero with a diagnostic on stderr for invalid INFRAME_PERMISSION_MODE', async () => {
    const { code, stderr } = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [CLI_PATH], {
        env: { ...processEnv(), INFRAME_PERMISSION_MODE: 'super_admin' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.on('error', reject);
      child.on('exit', (exitCode) => resolve({ code: exitCode, stderr }));
    });
    assert.equal(code, 2);
    assert.match(stderr, /Invalid INFRAME_PERMISSION_MODE/);
  });

  it('keeps recall ledger isolated per stdio connection/runtime', async () => {
    const runtimeA = await startRuntime({ permissionMode: 'read_only' });
    const runtimeB = new InframeRuntime({ permissionMode: 'read_only', ledger: new InMemoryRecallLedger() });
    await runtimeB.start();
    const [clientTransportA, serverTransportA] = InMemoryTransport.createLinkedPair();
    const [clientTransportB, serverTransportB] = InMemoryTransport.createLinkedPair();
    const handleA = serveInframeMcpStdio(runtimeA, { transport: serverTransportA });
    const handleB = serveInframeMcpStdio(runtimeB, { transport: serverTransportB });
    const clientA = new Client({ name: 'client-a', version: '1.0.0' });
    const clientB = new Client({ name: 'client-b', version: '1.0.0' });
    await Promise.all([clientA.connect(clientTransportA), clientB.connect(clientTransportB)]);
    try {
      expectOk(await clientA.callTool({ name: 'inframe.observe', arguments: { intent: 'session A only' } }));
      const recalledA = expectOk(await clientA.callTool({ name: 'inframe.recall', arguments: { text: 'session A' } }));
      const recalledB = expectOk(await clientB.callTool({ name: 'inframe.recall', arguments: { text: 'session A' } }));
      assert.equal(recalledA.length, 1);
      assert.deepEqual(recalledB, []);
    } finally {
      await Promise.all([clientA.close(), clientB.close()]);
      await Promise.all([handleA.close(), handleB.close()]);
      await Promise.all([runtimeA.stop(), runtimeB.stop()]);
    }
  });
});
