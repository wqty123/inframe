import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import {
  ACP_PROTOCOL_VERSION,
  AcpClient,
  AcpError,
  AcpStreamTransport,
  InframeRuntime,
  buildInframeAcpMcpHttpConfig,
  buildInframeAcpMcpStdioConfig,
  defaultInframeMcpCliPath,
  startAcpHandoff,
  startInframeMcpHttpServer,
  type AcpAgentCapabilities,
  type AcpHandoff,
  type AcpInitializeResult,
  type AcpJsonRpcId,
  type AcpJsonRpcRequest,
  type AcpMcpServer,
  type AcpNewSessionResult,
  type AcpRequestPermissionOutcome,
  type AcpSessionUpdateNotification,
  type AcpTransport,
} from '../src/index.js';

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface RecordedRequest {
  readonly id: AcpJsonRpcId;
  readonly method: string;
  readonly params: any;
}

interface RecordedNotification {
  readonly method: string;
  readonly params: any;
}

interface RecordedClientResponse {
  readonly id: AcpJsonRpcId;
  readonly result?: any;
  readonly error?: { code: number; message: string; data?: unknown };
}

type AgentHandler = (message: AcpJsonRpcRequest, agent: FakeAgent) => void | Promise<void>;

class FakeAgent {
  readonly requests: RecordedRequest[] = [];
  readonly notifications: RecordedNotification[] = [];
  readonly clientResponses: RecordedClientResponse[] = [];
  readonly outgoingRequests: Array<{ readonly method: string; readonly params: unknown }> = [];
  private nextId = 10_000;
  private readonly pending = new Map<AcpJsonRpcId, (response: RecordedClientResponse) => void>();

  constructor(
    private readonly transport: AcpTransport,
    private readonly options: {
      readonly protocolVersion?: number;
      readonly capabilities?: AcpAgentCapabilities;
      readonly sessionId?: string;
      readonly initializeResultOverride?: unknown;
      readonly handlers?: Readonly<Record<string, AgentHandler>>;
    } = {},
  ) {
    transport.onMessage((raw) => this.handleIncoming(raw));
  }

  private send(message: any): void {
    this.transport.send(message);
  }

  private handleIncoming(raw: unknown): void {
    const msg = raw as Record<string, any>;
    if (typeof msg.method === 'string') {
      if (msg.id !== undefined && msg.id !== null) {
        const req: RecordedRequest = { id: msg.id, method: msg.method, params: msg.params };
        this.requests.push(req);
        const custom = this.options.handlers?.[req.method];
        if (custom) {
          void Promise.resolve(custom(req as unknown as AcpJsonRpcRequest, this)).catch((err: unknown) => {
            this.respondError(req.id, -32603, err instanceof Error ? err.message : String(err));
          });
          return;
        }
        this.defaultRespond(req);
      } else {
        this.notifications.push({ method: msg.method, params: msg.params });
      }
      return;
    }
    if (msg.id !== undefined) {
      const response: RecordedClientResponse = { id: msg.id, ...(msg.result !== undefined ? { result: msg.result } : {}), ...(msg.error !== undefined ? { error: msg.error } : {}) };
      this.clientResponses.push(response);
      const waiter = this.pending.get(msg.id);
      if (waiter) {
        this.pending.delete(msg.id);
        waiter(response);
      }
    }
  }

  private defaultRespond(req: RecordedRequest): void {
    if (req.method === 'initialize') {
      const result =
        this.options.initializeResultOverride ?? {
          protocolVersion: this.options.protocolVersion ?? ACP_PROTOCOL_VERSION,
          agentCapabilities: this.options.capabilities ?? { mcpCapabilities: { http: true, sse: false } },
          agentInfo: { name: 'fake-agent', version: '1.0.0' },
        };
      this.respondResult(req.id, result);
      return;
    }
    if (req.method === 'session/new') {
      this.respondResult(req.id, { sessionId: this.options.sessionId ?? 'sess-1' });
      return;
    }
    if (req.method === 'session/prompt') {
      this.respondResult(req.id, { stopReason: 'end_turn' });
      return;
    }
    this.respondError(req.id, -32601, `Unknown method ${req.method}`);
  }

  respondResult(id: AcpJsonRpcId, result: unknown): void {
    this.send({ jsonrpc: '2.0', id, result });
  }

  respondError(id: AcpJsonRpcId, code: number, message: string): void {
    this.send({ jsonrpc: '2.0', id, error: { code, message } });
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: '2.0', method, params });
  }

  /** Agent→client JSON-RPC request; resolves with the client's raw response message. */
  request(method: string, params: unknown): Promise<RecordedClientResponse> {
    const id = this.nextId;
    this.nextId += 1;
    this.outgoingRequests.push({ method, params });
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  requestCount(method: string): number {
    return this.requests.filter((req) => req.method === method).length;
  }
}

function createLinkedStreams() {
  const clientToAgent = new PassThrough();
  const agentToClient = new PassThrough();
  const diagnostics: string[] = [];
  const clientTransport = new AcpStreamTransport({
    input: agentToClient,
    output: clientToAgent,
    onDiagnostic: (line) => diagnostics.push(line),
  });
  const agentTransport = new AcpStreamTransport({
    input: clientToAgent,
    output: agentToClient,
    onDiagnostic: (line) => diagnostics.push(line),
  });
  return { clientTransport, agentTransport, clientToAgent, agentToClient, diagnostics };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting for condition');
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

describe('ACP v1 client handoff — MCP server config builders', () => {
  it('builds ACP-compliant stdio McpServer config pointing at inframe-mcp with fail-closed env', () => {
    const cliPath = defaultInframeMcpCliPath();
    assert.equal(isAbsolute(cliPath), true);
    assert.equal(existsSync(cliPath), true, 'compiled inframe-mcp CLI must exist');

    const config = buildInframeAcpMcpStdioConfig();
    assert.deepEqual(config, {
      name: 'inframe',
      command: process.execPath,
      args: [cliPath],
      env: [{ name: 'INFRAME_PERMISSION_MODE', value: 'confirm_writes' }],
    });

    const readOnly = buildInframeAcpMcpStdioConfig({ permissionMode: 'read_only', env: { EXTRA: '1' }, name: 'inframe-ro' });
    assert.equal(readOnly.name, 'inframe-ro');
    assert.deepEqual(readOnly.env, [
      { name: 'EXTRA', value: '1' },
      { name: 'INFRAME_PERMISSION_MODE', value: 'read_only' },
    ]);

    // Explicit env value wins over permissionMode convenience option
    const explicit = buildInframeAcpMcpStdioConfig({
      permissionMode: 'read_only',
      env: { INFRAME_PERMISSION_MODE: 'full_access' },
    });
    assert.deepEqual(explicit.env, [{ name: 'INFRAME_PERMISSION_MODE', value: 'full_access' }]);

    assert.throws(
      () => buildInframeAcpMcpStdioConfig({ cliPath: 'relative/mcp-stdio.js' }),
      (err: unknown) => err instanceof AcpError && err.code === 'ACP_INVALID_PARAMS',
    );
    assert.throws(
      () => buildInframeAcpMcpStdioConfig({ command: 'node' }),
      (err: unknown) => err instanceof AcpError && err.code === 'ACP_INVALID_PARAMS',
    );
  });

  it('builds an ACP HTTP McpServer config only for loopback endpoints', async () => {
    const runtime = new InframeRuntime({ permissionMode: 'read_only' });
    await runtime.start();
    const server = await startInframeMcpHttpServer(runtime, { port: 0 });
    try {
      assert.deepEqual(buildInframeAcpMcpHttpConfig(server), {
        type: 'http',
        name: 'inframe',
        url: server.url,
        headers: [],
      });
      assert.deepEqual(buildInframeAcpMcpHttpConfig(server, { name: 'inframe-http', headers: { 'X-Test': 'ok' } }), {
        type: 'http',
        name: 'inframe-http',
        url: server.url,
        headers: [{ name: 'X-Test', value: 'ok' }],
      });
    } finally {
      await server.close();
      await runtime.stop();
    }

    assert.throws(
      () => buildInframeAcpMcpHttpConfig({ url: 'http://0.0.0.0:4312/mcp', host: '0.0.0.0', port: 4312, path: '/mcp', close: async () => {} }),
      (err: unknown) => err instanceof AcpError && err.code === 'ACP_INVALID_PARAMS',
    );
    assert.throws(
      () => buildInframeAcpMcpHttpConfig({ url: 'http://127.evil.com:4312/mcp', host: '127.0.0.1', port: 4312, path: '/mcp', close: async () => {} }),
      (err: unknown) => err instanceof AcpError && err.code === 'ACP_INVALID_PARAMS',
    );
    assert.throws(
      () => buildInframeAcpMcpHttpConfig({ url: 'not a url', host: '127.0.0.1', port: 4312, path: '/mcp', close: async () => {} }),
      (err: unknown) => err instanceof AcpError && err.code === 'ACP_INVALID_PARAMS',
    );
  });
});

describe('ACP v1 client — in-process fake agent', () => {
  it('completes initialize + session/new (with Inframe MCP servers injected) + streamed prompt with fail-closed permission deny', async () => {
    const { clientTransport, agentTransport, diagnostics } = createLinkedStreams();
    let permissionResponse: RecordedClientResponse | undefined;
    const agent = new FakeAgent(agentTransport, {
      handlers: {
        'session/prompt': async (msg, a) => {
          a.notify('session/update', {
            sessionId: 'sess-1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello from agent' } },
          });
          const perm = await a.request('session/request_permission', {
            sessionId: 'sess-1',
            toolCall: { toolCallId: 'call-1', title: 'Run shell command' },
            options: [
              { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
            ],
          });
          permissionResponse = perm;
          a.respondResult(msg.id, { stopReason: 'end_turn' });
        },
      },
    });

    const updates: AcpSessionUpdateNotification[] = [];
    const client = new AcpClient({
      onSessionUpdate: (n) => updates.push(n),
      onDiagnostic: (line) => diagnostics.push(`client:${line}`),
    });
    await client.connect(clientTransport);
    try {
      const init = await client.initialize();
      assert.equal(init.protocolVersion, 1);
      assert.equal(init.agentCapabilities?.mcpCapabilities?.http, true);
      assert.equal(client.getInitializeResult()?.protocolVersion, 1);
      assert.equal(client.getAgentCapabilities()?.mcpCapabilities?.http, true);

      const initReq = agent.requests.find((r) => r.method === 'initialize');
      assert.ok(initReq);
      assert.equal(initReq.params.protocolVersion, ACP_PROTOCOL_VERSION);
      assert.deepEqual(initReq.params.clientCapabilities, {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      });
      assert.deepEqual(initReq.params.clientInfo, { name: 'inframe', version: '2.0.0' });

      const stdioConfig = buildInframeAcpMcpStdioConfig();
      const httpConfig: AcpMcpServer = {
        type: 'http',
        name: 'inframe-http',
        url: 'http://127.0.0.1:4312/mcp',
        headers: [{ name: 'X-Auth', value: 'token' }],
      };
      const newSession = await client.newSession({
        cwd: process.cwd(),
        mcpServers: [stdioConfig, httpConfig],
        additionalDirectories: [process.cwd()],
      });
      assert.equal(newSession.sessionId, 'sess-1');

      const newSessionReq = agent.requests.find((r) => r.method === 'session/new');
      assert.ok(newSessionReq);
      assert.equal(newSessionReq.params.cwd, process.cwd());
      assert.deepEqual(newSessionReq.params.mcpServers, [stdioConfig, httpConfig]);
      assert.deepEqual(newSessionReq.params.additionalDirectories, [process.cwd()]);

      const promptResult = await client.prompt('sess-1', 'please summarize the screen');
      assert.equal(promptResult.stopReason, 'end_turn');

      const promptReq = agent.requests.find((r) => r.method === 'session/prompt');
      assert.ok(promptReq);
      assert.deepEqual(promptReq.params, {
        sessionId: 'sess-1',
        prompt: [{ type: 'text', text: 'please summarize the screen' }],
      });

      assert.equal(updates.length, 1);
      assert.equal(updates[0]?.sessionId, 'sess-1');
      assert.equal(updates[0]?.update.sessionUpdate, 'agent_message_chunk');

      // No requestPermission handler configured: client must select the reject option (fail-closed)
      assert.ok(permissionResponse);
      assert.deepEqual(permissionResponse.result, { outcome: { outcome: 'selected', optionId: 'reject-once' } });
      assert.equal(diagnostics.length, 0);
    } finally {
      await client.close();
      await agentTransport.close();
    }
  });

  it('uses a custom requestPermission handler, and fails closed on invalid/unlisted outcomes', async () => {
    // 1) approval path
    {
      const { clientTransport, agentTransport } = createLinkedStreams();
      const seen: any[] = [];
      const agent = new FakeAgent(agentTransport, {
        handlers: {
          'session/prompt': async (msg, a) => {
            const perm = await a.request('session/request_permission', {
              sessionId: 'sess-1',
              toolCall: { toolCallId: 'call-2', title: 'Click button' },
              options: [
                { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
                { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
              ],
            });
            const selected = perm.result?.outcome?.optionId === 'allow-once' ? 'approved' : 'denied';
            a.respondResult(msg.id, { stopReason: selected });
          },
        },
      });
      const client = new AcpClient({
        requestPermission: (req) => {
          seen.push(req);
          return { outcome: 'selected' as const, optionId: 'allow-once' };
        },
      });
      await client.connect(clientTransport);
      try {
        await client.initialize();
        await client.newSession({ cwd: process.cwd(), mcpServers: [] });
        const res = await client.prompt('sess-1', 'go');
        assert.equal(res.stopReason, 'approved');
        assert.equal(seen.length, 1);
        assert.equal(seen[0].toolCall.toolCallId, 'call-2');
      } finally {
        await client.close();
        await agentTransport.close();
      }
    }

    // 2) invalid unlisted optionId -> fail closed to reject option
    {
      const { clientTransport, agentTransport, diagnostics } = createLinkedStreams();
      let permissionResponse: RecordedClientResponse | undefined;
      const agent = new FakeAgent(agentTransport, {
        handlers: {
          'session/prompt': async (msg, a) => {
            permissionResponse = await a.request('session/request_permission', {
              sessionId: 'sess-1',
              toolCall: { toolCallId: 'call-3' },
              options: [
                { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
                { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
              ],
            });
            a.respondResult(msg.id, { stopReason: 'end_turn' });
          },
        },
      });
      const client = new AcpClient({
        requestPermission: () => ({ outcome: 'selected', optionId: 'forged-allow' }),
        onDiagnostic: (line) => diagnostics.push(line),
      });
      await client.connect(clientTransport);
      try {
        await client.initialize();
        await client.newSession({ cwd: process.cwd(), mcpServers: [] });
        await client.prompt('sess-1', 'go');
        assert.ok(permissionResponse);
        assert.deepEqual(permissionResponse.result, { outcome: { outcome: 'selected', optionId: 'reject-once' } });
        assert.ok(diagnostics.some((line) => line.includes('invalid/unlisted outcome')));
      } finally {
        await client.close();
        await agentTransport.close();
      }
    }

    // 3) no reject option at all -> cancelled
    {
      const { clientTransport, agentTransport } = createLinkedStreams();
      let permissionResponse: RecordedClientResponse | undefined;
      const agent = new FakeAgent(agentTransport, {
        handlers: {
          'session/prompt': async (msg, a) => {
            permissionResponse = await a.request('session/request_permission', {
              sessionId: 'sess-1',
              toolCall: { toolCallId: 'call-4' },
              options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }],
            });
            a.respondResult(msg.id, { stopReason: 'end_turn' });
          },
        },
      });
      const client = new AcpClient();
      await client.connect(clientTransport);
      try {
        await client.initialize();
        await client.newSession({ cwd: process.cwd(), mcpServers: [] });
        await client.prompt('sess-1', 'go');
        assert.ok(permissionResponse);
        assert.deepEqual(permissionResponse.result, { outcome: { outcome: 'cancelled' } });
      } finally {
        await client.close();
        await agentTransport.close();
      }
    }
  });

  it('cancel() sends session/cancel and forces pending permission requests to outcome cancelled', async () => {
    const { clientTransport, agentTransport } = createLinkedStreams();
    const permissionRequested = deferred<void>();
    let permissionResponse: RecordedClientResponse | undefined;
    const agent = new FakeAgent(agentTransport, {
      handlers: {
        'session/prompt': async (msg, a) => {
          permissionRequested.resolve();
          permissionResponse = await a.request('session/request_permission', {
            sessionId: 'sess-1',
            toolCall: { toolCallId: 'call-cancel' },
            options: [
              { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
            ],
          });
          a.respondResult(msg.id, { stopReason: 'cancelled' });
        },
      },
    });
    const neverSettling = new Promise<AcpRequestPermissionOutcome>(() => {});
    const client = new AcpClient({ requestPermission: () => neverSettling });
    await client.connect(clientTransport);
    try {
      await client.initialize();
      await client.newSession({ cwd: process.cwd(), mcpServers: [] });
      const promptPromise = client.prompt('sess-1', 'long running');
      await permissionRequested.promise;
      await waitFor(() => agent.outgoingRequests.some((r) => r.method === 'session/request_permission'));
      client.cancel('sess-1');
      const promptResult = await promptPromise;
      assert.equal(promptResult.stopReason, 'cancelled');
      assert.ok(permissionResponse);
      assert.deepEqual(permissionResponse.result, { outcome: { outcome: 'cancelled' } });
      const cancelNote = agent.notifications.find((n) => n.method === 'session/cancel');
      assert.ok(cancelNote);
      assert.deepEqual(cancelNote.params, { sessionId: 'sess-1' });
    } finally {
      await client.close();
      await agentTransport.close();
    }
  });

  it('rejects unsupported protocol versions and transport/params violations without sending session/new', async () => {
    // 1) protocolVersion 2 -> reject + close connection
    {
      const { clientTransport, agentTransport } = createLinkedStreams();
      new FakeAgent(agentTransport, { protocolVersion: 2 });
      const client = new AcpClient();
      await client.connect(clientTransport);
      try {
        await assert.rejects(
          () => client.initialize(),
          (err: unknown) => err instanceof AcpError && err.code === 'ACP_UNSUPPORTED_PROTOCOL_VERSION',
        );
        await assert.rejects(
          () => client.prompt('sess-1', 'x'),
          (err: unknown) => err instanceof AcpError && err.code === 'ACP_NOT_CONNECTED',
        );
      } finally {
        await client.close();
        await agentTransport.close();
      }
    }

    // 2) HTTP/SSE MCP servers require the advertised mcpCapabilities
    {
      const { clientTransport, agentTransport } = createLinkedStreams();
      const agent = new FakeAgent(agentTransport, {
        capabilities: { mcpCapabilities: { http: false, sse: false } },
      });
      const client = new AcpClient();
      await client.connect(clientTransport);
      try {
        await client.initialize();
        const httpServer: AcpMcpServer = { type: 'http', name: 'inframe', url: 'http://127.0.0.1:4312/mcp', headers: [] };
        await assert.rejects(
          () => client.newSession({ cwd: process.cwd(), mcpServers: [httpServer] }),
          (err: unknown) => err instanceof AcpError && err.code === 'ACP_MCP_TRANSPORT_UNSUPPORTED',
        );
        const sseServer: AcpMcpServer = { type: 'sse', name: 'inframe', url: 'http://127.0.0.1:4312/sse', headers: [] };
        await assert.rejects(
          () => client.newSession({ cwd: process.cwd(), mcpServers: [sseServer] }),
          (err: unknown) => err instanceof AcpError && err.code === 'ACP_MCP_TRANSPORT_UNSUPPORTED',
        );
        assert.equal(agent.requestCount('session/new'), 0);

        // stdio remains allowed
        const ok = await client.newSession({
          cwd: process.cwd(),
          mcpServers: [buildInframeAcpMcpStdioConfig()],
        });
        assert.equal(ok.sessionId, 'sess-1');
        assert.equal(agent.requestCount('session/new'), 1);
      } finally {
        await client.close();
        await agentTransport.close();
      }
    }

    // 3) param validation before any wire traffic
    {
      const { clientTransport, agentTransport } = createLinkedStreams();
      const agent = new FakeAgent(agentTransport);
      const client = new AcpClient();
      await client.connect(clientTransport);
      try {
        await assert.rejects(
          () => client.newSession({ cwd: 'relative/path', mcpServers: [] }),
          (err: unknown) => err instanceof AcpError && err.code === 'ACP_NOT_INITIALIZED',
        );
        await client.initialize();
        await assert.rejects(
          () => client.newSession({ cwd: 'relative/path', mcpServers: [] }),
          (err: unknown) => err instanceof AcpError && err.code === 'ACP_INVALID_PARAMS',
        );
        await assert.rejects(
          () => client.newSession({ cwd: process.cwd(), mcpServers: [], additionalDirectories: ['relative'] }),
          (err: unknown) => err instanceof AcpError && err.code === 'ACP_INVALID_PARAMS',
        );
        await assert.rejects(
          () => client.prompt('sess-1', ''),
          (err: unknown) => err instanceof AcpError && err.code === 'ACP_INVALID_PARAMS',
        );
        assert.equal(agent.requestCount('session/new'), 0);
        assert.equal(agent.requestCount('session/prompt'), 0);
      } finally {
        await client.close();
        await agentTransport.close();
      }
    }
  });

  it('handles agent→client fs requests only when handlers are advertised, and errors unknown methods', async () => {
    // 1) unconfigured: capabilities false, fs requests answered -32601
    {
      const { clientTransport, agentTransport } = createLinkedStreams();
      const agent = new FakeAgent(agentTransport);
      const client = new AcpClient();
      await client.connect(clientTransport);
      try {
        await client.initialize();
        const initReq = agent.requests.find((r) => r.method === 'initialize');
        assert.deepEqual(initReq?.params.clientCapabilities.fs, { readTextFile: false, writeTextFile: false });

        const readResp = await agent.request('fs/read_text_file', { sessionId: 'sess-1', path: 'C:/a.txt' });
        assert.equal(readResp.error?.code, -32601);
        const writeResp = await agent.request('fs/write_text_file', { sessionId: 'sess-1', path: 'C:/a.txt', content: 'x' });
        assert.equal(writeResp.error?.code, -32601);
      } finally {
        await client.close();
        await agentTransport.close();
      }
    }

    // 2) configured: capabilities true, handlers invoked, unknown method -32601, bad params -32602
    {
      const { clientTransport, agentTransport } = createLinkedStreams();
      const agent = new FakeAgent(agentTransport);
      const readCalls: any[] = [];
      const writeCalls: any[] = [];
      const client = new AcpClient({
        readTextFile: (req) => {
          readCalls.push(req);
          return 'file-content';
        },
        writeTextFile: (req) => {
          writeCalls.push(req);
        },
      });
      await client.connect(clientTransport);
      try {
        await client.initialize();
        const initReq = agent.requests.find((r) => r.method === 'initialize');
        assert.deepEqual(initReq?.params.clientCapabilities.fs, { readTextFile: true, writeTextFile: true });

        const readResp = await agent.request('fs/read_text_file', { sessionId: 'sess-1', path: 'C:/a.txt', line: 2, limit: 5 });
        assert.deepEqual(readResp.result, { content: 'file-content' });
        assert.equal(readCalls.length, 1);
        assert.equal(readCalls[0].path, 'C:/a.txt');
        assert.equal(readCalls[0].line, 2);
        assert.equal(readCalls[0].limit, 5);

        const writeResp = await agent.request('fs/write_text_file', { sessionId: 'sess-1', path: 'C:/b.txt', content: 'written' });
        assert.deepEqual(writeResp.result, {});
        assert.equal(writeCalls.length, 1);
        assert.equal(writeCalls[0].content, 'written');

        const badParams = await agent.request('fs/read_text_file', { sessionId: 'sess-1' });
        assert.equal(badParams.error?.code, -32602);

        const unknown = await agent.request('terminal/create', { sessionId: 'sess-1', command: 'cmd' });
        assert.equal(unknown.error?.code, -32601);
      } finally {
        await client.close();
        await agentTransport.close();
      }
    }
  });

  it('times out pending requests, rejects on transport close, and reports malformed frames as diagnostics', async () => {
    // timeout
    {
      const { clientTransport, agentTransport } = createLinkedStreams();
      new FakeAgent(agentTransport, { handlers: { initialize: () => {} } });
      const client = new AcpClient({ requestTimeoutMs: 40 });
      await client.connect(clientTransport);
      try {
        await assert.rejects(
          () => client.initialize(),
          (err: unknown) => err instanceof AcpError && err.code === 'ACP_REQUEST_TIMEOUT',
        );
      } finally {
        await client.close();
        await agentTransport.close();
      }
    }

    // transport close while request pending
    {
      const { clientTransport, agentTransport } = createLinkedStreams();
      new FakeAgent(agentTransport, { handlers: { initialize: () => {} } });
      const client = new AcpClient({ requestTimeoutMs: 5000 });
      await client.connect(clientTransport);
      try {
        const pending = client.initialize();
        await agentTransport.close();
        await assert.rejects(
          pending,
          (err: unknown) => err instanceof AcpError && err.code === 'ACP_TRANSPORT_CLOSED',
        );
      } finally {
        await client.close();
      }
    }

    // malformed + unknown frames from agent -> diagnostics, connection stays usable
    {
      const { clientTransport, agentTransport, agentToClient, diagnostics } = createLinkedStreams();
      new FakeAgent(agentTransport);
      const client = new AcpClient({ onDiagnostic: (line) => diagnostics.push(line) });
      await client.connect(clientTransport);
      try {
        // Raw malformed frame written by the agent side must be ignored with a diagnostic.
        agentToClient.write('{not-json\n');
        agentTransport.send({ jsonrpc: '2.0', method: 'unknown/notification', params: {} });
        const init = await client.initialize();
        assert.equal(init.protocolVersion, 1);
        assert.ok(diagnostics.some((line) => line.includes('ignored malformed JSON frame')));
        assert.ok(diagnostics.some((line) => line.includes('ignored notification method "unknown/notification"')));
      } finally {
        await client.close();
        await agentTransport.close();
      }
    }
  });
});

describe('ACP v1 handoff — real subprocess agent over stdio', () => {
  const FAKE_ACP_AGENT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
process.stderr.write('fake-agent boot\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true, sse: false } }, agentInfo: { name: 'fake-agent', version: '1.0.0' } } });
  } else if (msg.method === 'session/new') {
    const servers = msg.params.mcpServers;
    const names = servers.map((s) => s.name).join(',');
    const stdio = servers[0];
    const envArrayOk = Array.isArray(stdio.env) && stdio.env.some((e) => e.name === 'INFRAME_PERMISSION_MODE' && e.value === 'confirm_writes');
    const httpOk = servers[1] && servers[1].type === 'http' && Array.isArray(servers[1].headers);
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-proc', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'servers=' + names + ';envArray=' + envArrayOk + ';httpOk=' + Boolean(httpOk) } } } });
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-proc' } });
  } else if (msg.method === 'session/prompt') {
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`;

  it('spawns a real ACP agent, injects Inframe MCP server config, streams session/update, and closes cleanly', async () => {
    const updates: AcpSessionUpdateNotification[] = [];
    const diagnostics: string[] = [];
    let handoff: AcpHandoff | undefined;
    try {
      handoff = await startAcpHandoff({
        agent: {
          command: process.execPath,
          args: ['-e', FAKE_ACP_AGENT],
          onDiagnostic: (line) => diagnostics.push(line),
        },
        client: {
          onSessionUpdate: (n) => updates.push(n),
          onDiagnostic: (line) => diagnostics.push(`client:${line}`),
        },
        session: {
          cwd: process.cwd(),
          mcpServers: [
            buildInframeAcpMcpStdioConfig(),
            { type: 'http', name: 'inframe-http', url: 'http://127.0.0.1:4321/mcp', headers: [] },
          ],
        },
      });

      const init: AcpInitializeResult = handoff.initializeResult;
      assert.equal(init.protocolVersion, 1);
      const session: AcpNewSessionResult = handoff.newSessionResult;
      assert.equal(handoff.sessionId, 'sess-proc');
      assert.equal(session.sessionId, 'sess-proc');

      const promptResult = await handoff.client.prompt(handoff.sessionId, 'sync desktop');
      assert.equal(promptResult.stopReason, 'end_turn');

      assert.equal(updates.length, 1);
      const content = updates[0]?.update.content as { text?: string } | undefined;
      assert.equal(content?.text, 'servers=inframe,inframe-http;envArray=true;httpOk=true');

      assert.ok(
        diagnostics.some((line) => line.includes('fake-agent boot')),
        `agent stderr should be forwarded as diagnostics, got: ${JSON.stringify(diagnostics)}`,
      );
    } finally {
      await handoff?.close();
      await handoff?.close();
    }
  });
});
