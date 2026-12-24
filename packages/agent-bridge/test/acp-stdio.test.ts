import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AcpError,
  AcpRpcError,
  AcpStdioClient,
  buildInframeMcpRegistration,
  toAcpMcpServersParam,
  type AcpStdioClientOptions,
} from '../src/index.js';

const FAKE_AGENT_SOURCE = String.raw`
// Fake ACP v1 agent used only by the agent-bridge tests.
import { createInterface } from 'node:readline';

process.stderr.write('fake-acp-agent started\n');

let sessionCounter = 0;
let nextServerId = 1000;
const sessions = new Map();
const pendingServer = new Map();

function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }
function result(id, res) { send({ jsonrpc: '2.0', id, result: res }); }
function error(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }
function update(sessionId, upd) { send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: upd } }); }
function chunk(sessionId, text) { update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }); }
function request(method, params) {
  const id = nextServerId++;
  return new Promise((resolve) => { pendingServer.set(id, resolve); send({ jsonrpc: '2.0', id, method, params }); });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }

  if (msg.method === undefined) {
    const resolve = pendingServer.get(msg.id);
    if (resolve) { pendingServer.delete(msg.id); resolve(msg.result !== undefined ? msg.result : { error: msg.error }); }
    return;
  }

  const { id, method, params = {} } = msg;
  if (method === 'initialize') {
    result(id, {
      protocolVersion: params.protocolVersion ?? 1,
      agentCapabilities: { loadSession: false, promptCapabilities: { image: false } },
      authMethods: [],
      agentInfo: { name: 'fake-acp-agent', version: '0.0.1' },
    });
    return;
  }
  if (method === 'session/new') {
    sessionCounter += 1;
    const servers = Array.isArray(params.mcpServers) ? params.mcpServers : [];
    const sessionId = 'sess_' + sessionCounter + '_' + (servers[0] ? servers[0].name : 'none');
    sessions.set(sessionId, { mcpServers: servers, cwd: params.cwd });
    result(id, { sessionId });
    return;
  }
  if (method === 'session/prompt') {
    const session = sessions.get(params.sessionId);
    const text = (params.prompt ?? []).map((p) => p.text ?? '').join('');
    const mcp = session && session.mcpServers[0];
    if (text.includes('crash')) { process.exit(3); }
    if (text.includes('hang')) { return; }
    chunk(params.sessionId, 'hello ');
    update(params.sessionId, { sessionUpdate: 'plan', entries: [{ content: 'step 1', priority: 'high', status: 'in_progress' }] });
    chunk(params.sessionId, 'world');
    const envInfo = mcp ? (Array.isArray(mcp.env) ? 'array' : 'not-array') + ':' + mcp.env.map((e) => e.name + '=' + e.value).join(',') : 'none';
    chunk(params.sessionId, ' env=' + envInfo + ' cwd=' + ((session && session.cwd) || ''));
    if (text.includes('ask-unknown')) {
      const r = await request('fs/read_text_file', { sessionId: params.sessionId, path: '/etc/hosts' });
      chunk(params.sessionId, ' unknown=' + (r && r.error ? r.error.code : 'no-error'));
    }
    if (text.includes('ask-permission')) {
      const outcome = await request('session/request_permission', {
        sessionId: params.sessionId,
        toolCall: { toolCallId: 'tc1', title: 'Run ls' },
        options: [
          { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      });
      const o = (outcome && outcome.outcome) || {};
      chunk(params.sessionId, ' perm=' + o.outcome + ':' + (o.optionId || ''));
    }
    if (text.includes('cancel-me')) {
      chunk(params.sessionId, ' partial');
      await new Promise((resolve) => { session.pendingCancel = resolve; });
      result(id, { stopReason: 'cancelled' });
      return;
    }
    result(id, { stopReason: 'end_turn' });
    return;
  }
  if (method === 'session/cancel') {
    const session = sessions.get(params.sessionId);
    if (session && session.pendingCancel) session.pendingCancel();
    return;
  }
  if (method === 'test/ping') { result(id, { pong: true }); return; }
  if (method === 'test/stderr-pattern') {
    process.stderr.write('split-');
    setTimeout(() => {
      process.stderr.write('line\nmulti-1\nmulti-2\n');
      setTimeout(() => {
        process.stderr.write('trailing-partial');
        result(id, { ok: true });
      }, 40);
    }, 40);
    return;
  }
  if (method === 'test/bad-shape') { result(id, 'not-an-object'); return; }
  if (id !== undefined) error(id, -32601, 'Method not found: ' + method);
});
`;

const tempDir = mkdtempSync(join(tmpdir(), 'inframe-acp-'));
const fakeAgentPath = join(tempDir, 'fake-acp-agent.mjs');
writeFileSync(fakeAgentPath, FAKE_AGENT_SOURCE, 'utf8');

test.after(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

async function spawnFake(extra: Partial<AcpStdioClientOptions> = {}): Promise<AcpStdioClient> {
  return AcpStdioClient.spawn({
    command: process.execPath,
    args: [fakeAgentPath],
    requestTimeoutMs: 5_000,
    ...extra,
  });
}

const INFRAME_REGISTRATION = {
  name: 'inframe',
  command: 'node',
  args: ['/repo/packages/mcp-server/dist/src/bin.js', '--permission-mode', 'read_only'],
  env: { B: '2', A: '1' },
};

test('toAcpMcpServersParam converts env records into ordered ACP env arrays', () => {
  const wire = toAcpMcpServersParam([INFRAME_REGISTRATION, { name: 'plain', command: 'codex', args: [] }]);
  assert.deepEqual(wire, [
    {
      name: 'inframe',
      command: 'node',
      args: ['/repo/packages/mcp-server/dist/src/bin.js', '--permission-mode', 'read_only'],
      env: [
        { name: 'A', value: '1' },
        { name: 'B', value: '2' },
      ],
    },
    { name: 'plain', command: 'codex', args: [], env: [] },
  ]);
});

test('buildInframeMcpRegistration targets the inframe-mcp bin with a fail-safe permission mode', () => {
  const reg = buildInframeMcpRegistration('/opt/inframe/bin.js');
  assert.deepEqual(reg, {
    name: 'inframe',
    command: 'node',
    args: ['/opt/inframe/bin.js', '--permission-mode', 'read_only'],
  });
  const custom = buildInframeMcpRegistration('/opt/inframe/bin.js', {
    permissionMode: 'confirm_writes',
    nodePath: '/usr/bin/node',
    extraArgs: ['--transport', 'stdio'],
  });
  assert.deepEqual(custom.args, [
    '/opt/inframe/bin.js',
    '--permission-mode',
    'confirm_writes',
    '--transport',
    'stdio',
  ]);
  assert.equal(custom.command, '/usr/bin/node');
});

test('ACP handshake, session/new MCP injection and streaming prompt over real stdio', async () => {
  const diagnostics: string[] = [];
  const client = await spawnFake({ onDiagnostic: (line) => diagnostics.push(line) });
  try {
    assert.ok(client.pid !== undefined);
    const init = await client.initialize();
    assert.equal(init.protocolVersion, 1);
    assert.deepEqual(init.agentInfo, { name: 'fake-acp-agent', version: '0.0.1' });
    await assert.rejects(() => client.initialize(), /ACP_ALREADY_INITIALIZED/);

    const session = await client.newSession({ cwd: tempDir, mcpServers: [INFRAME_REGISTRATION] });
    assert.equal(session.sessionId, 'sess_1_inframe');

    const deltas: string[] = [];
    const updates: string[] = [];
    const result = await client.prompt(session.sessionId, 'explain this', {
      onText: (d) => deltas.push(d),
    });
    assert.equal(result.stopReason, 'end_turn');
    assert.equal(result.text, result.updates.filter((u) => u.update.sessionUpdate === 'agent_message_chunk').map((u) => u.update.content?.text).join(''));
    assert.match(result.text, /^hello world env=array:A=1,B=2 cwd=/);
    assert.ok(result.text.includes(tempDir));
    // env arrived as [{name,value}] in sorted order, not as a plain object
    assert.ok(result.text.includes('env=array:A=1,B=2'));
    assert.deepEqual(deltas, result.updates.filter((u) => u.update.sessionUpdate === 'agent_message_chunk').map((u) => u.update.content?.text));
    assert.ok(result.updates.some((u) => u.update.sessionUpdate === 'plan'));
    assert.equal(updates.length, 0);
    void updates;
  } finally {
    await client.close();
  }
  assert.ok(diagnostics.some((line) => line.includes('fake-acp-agent started')), 'stderr diagnostics forwarded');
});

test('ACP agent to client unknown requests are answered with method-not-found', async () => {
  const client = await spawnFake();
  try {
    await client.initialize();
    const { sessionId } = await client.newSession({ cwd: tempDir, mcpServers: [INFRAME_REGISTRATION] });
    const result = await client.prompt(sessionId, 'please ask-unknown');
    assert.match(result.text, /unknown=-32601/);
  } finally {
    await client.close();
  }
});

test('session/request_permission routes through the handler; no handler fails closed', async () => {
  const seen: string[] = [];
  const approving = await spawnFake({
    permissionHandler: (req) => {
      seen.push(req.toolCall ? 'with-toolcall' : 'no-toolcall');
      assert.deepEqual(req.options.map((o) => o.optionId), ['allow', 'deny']);
      return 'allow';
    },
  });
  try {
    await approving.initialize();
    const { sessionId } = await approving.newSession({ cwd: tempDir, mcpServers: [INFRAME_REGISTRATION] });
    const res = await approving.prompt(sessionId, 'ask-permission');
    assert.match(res.text, /perm=selected:allow/);
    assert.deepEqual(seen, ['with-toolcall']);
  } finally {
    await approving.close();
  }

  const rejecting = await spawnFake({ permissionHandler: () => null });
  try {
    await rejecting.initialize();
    const { sessionId } = await rejecting.newSession({ cwd: tempDir, mcpServers: [INFRAME_REGISTRATION] });
    assert.match((await rejecting.prompt(sessionId, 'ask-permission')).text, /perm=cancelled:/);
  } finally {
    await rejecting.close();
  }

  // Handler returning an option id that was never offered must not be honoured.
  const bogusOption = await spawnFake({ permissionHandler: () => 'allow-everything-forever' });
  try {
    await bogusOption.initialize();
    const { sessionId } = await bogusOption.newSession({ cwd: tempDir, mcpServers: [INFRAME_REGISTRATION] });
    assert.match((await bogusOption.prompt(sessionId, 'ask-permission')).text, /perm=cancelled:/);
  } finally {
    await bogusOption.close();
  }

  // Handler throwing also cancels instead of crashing the client.
  const throwing = await spawnFake({
    permissionHandler: () => {
      throw new Error('boom');
    },
  });
  try {
    await throwing.initialize();
    const { sessionId } = await throwing.newSession({ cwd: tempDir, mcpServers: [INFRAME_REGISTRATION] });
    assert.match((await throwing.prompt(sessionId, 'ask-permission')).text, /perm=cancelled:/);
  } finally {
    await throwing.close();
  }

  // Default (no handler) fails closed.
  const noHandler = await spawnFake();
  try {
    await noHandler.initialize();
    const { sessionId } = await noHandler.newSession({ cwd: tempDir, mcpServers: [INFRAME_REGISTRATION] });
    assert.match((await noHandler.prompt(sessionId, 'ask-permission')).text, /perm=cancelled:/);
  } finally {
    await noHandler.close();
  }
});

test('AcpStdioClient.cancel sends session/cancel notification for an in-flight prompt', async () => {
  const client = await spawnFake();
  try {
    await client.initialize();
    const { sessionId } = await client.newSession({ cwd: tempDir, mcpServers: [INFRAME_REGISTRATION] });
    let sawPartial: (() => void) | undefined;
    const partialSeen = new Promise<void>((resolve) => {
      sawPartial = resolve;
    });
    const pending = client.prompt(sessionId, 'cancel-me', {
      onText: (delta) => {
        if (delta.includes('partial')) sawPartial?.();
      },
    });
    await partialSeen;
    client.cancel(sessionId);
    const res = await pending;
    assert.equal(res.stopReason, 'cancelled');
    assert.match(res.text, /partial/);
  } finally {
    await client.close();
  }
});

test('newSession before initialize rejects with ACP_NOT_INITIALIZED and writes nothing to the agent', async () => {
  const client = await spawnFake();
  try {
    await assert.rejects(
      () => client.newSession({ cwd: tempDir, mcpServers: [INFRAME_REGISTRATION] }),
      (err: unknown) => err instanceof AcpError && err.code === 'ACP_NOT_INITIALIZED',
    );
    // The agent never saw a session/new before initialize: the first real session is sess_1.
    await client.initialize();
    const session = await client.newSession({ cwd: tempDir, mcpServers: [INFRAME_REGISTRATION] });
    assert.equal(session.sessionId, 'sess_1_inframe');
  } finally {
    await client.close();
  }
});

test('stderr diagnostics buffer partial lines, keep multi-line chunks in order and flush the trailing partial on exit', async () => {
  const diagnostics: string[] = [];
  const client = await spawnFake({ onDiagnostic: (line) => diagnostics.push(line) });
  try {
    await client.initialize();
    const waitForDiag = async (predicate: (line: string) => boolean, label: string): Promise<void> => {
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        if (diagnostics.some(predicate)) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.fail(`timed out waiting for diagnostic: ${label}; got ${JSON.stringify(diagnostics)}`);
    };

    await client.request('test/stderr-pattern', {});
    await waitForDiag((line) => line === 'split-line', 'complete split line');
    assert.deepEqual(
      diagnostics.filter((line) => line.startsWith('split-')),
      ['split-line'],
      'split chunks are delivered once as one complete line, without fragments',
    );
    const m1 = diagnostics.indexOf('multi-1');
    const m2 = diagnostics.indexOf('multi-2');
    assert.ok(m1 >= 0 && m2 >= 0, `both lines from the multi-line chunk are delivered: ${JSON.stringify(diagnostics)}`);
    assert.ok(m1 < m2, 'lines from one chunk keep their order');
    assert.equal(
      diagnostics.some((line) => line.includes('trailing-partial')),
      false,
      'a trailing partial line is not forwarded before the stream ends',
    );

    await client.close();
    await waitForDiag((line) => line === 'trailing-partial', 'trailing partial flush on exit/close');
    assert.equal(diagnostics.filter((line) => line === 'trailing-partial').length, 1);
  } finally {
    await client.close();
  }
});

test('AcpStdioClient surfaces RPC errors, timeouts, crashes and closed connections', async () => {
  const client = await spawnFake({ requestTimeoutMs: 1_500 });
  try {
    await client.initialize();
    assert.deepEqual(await client.request('test/ping', {}), { pong: true });
    assert.equal(await client.request('test/bad-shape', {}), 'not-an-object');
    await assert.rejects(
      () => client.request('test/does-not-exist', {}),
      (err: unknown) => err instanceof AcpRpcError && err.code === -32601 && /Method not found/.test(err.message),
    );

    const { sessionId } = await client.newSession({ cwd: tempDir, mcpServers: [INFRAME_REGISTRATION] });
    await assert.rejects(() => client.prompt(sessionId, 'hang'), /ACP_REQUEST_TIMEOUT/);

    await assert.rejects(() => client.prompt(sessionId, 'crash'), /ACP_PROCESS_EXITED/);
    await assert.rejects(() => client.request('test/ping', {}), /ACP_PROCESS_EXITED|ACP_CONNECTION_CLOSED/);
  } finally {
    await client.close();
    await client.close(); // idempotent
  }
  await assert.rejects(() => client.request('test/ping', {}), /ACP_CONNECTION_CLOSED/);
});

test('AcpStdioClient.spawn rejects for a missing executable', async () => {
  await assert.rejects(
    () =>
      AcpStdioClient.spawn({
        command: process.platform === 'win32' ? 'definitely-not-a-real-binary-infarme.exe' : 'definitely-not-a-real-binary-inframe',
        args: [],
      }),
    /ACP_SPAWN_FAILED/,
  );
});
