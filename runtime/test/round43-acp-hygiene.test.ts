import assert from 'node:assert/strict';
import test from 'node:test';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  AcpClient,
  AcpStreamTransport,
  MAX_ACP_SESSION_ROOTS,
  createAcpStdioTransport,
} from '../src/acp.js';
import type { AcpTransport, AcpJsonRpcMessage } from '../src/acp.js';

const fakeAgentPath = fileURLToPath(new URL('../../test/fake-acp-agent.mjs', import.meta.url));

function listenerCounts(emitter: { listenerCount(event: string): number }, events: readonly string[]): number[] {
  return events.map((event) => emitter.listenerCount(event));
}

interface StreamInternals {
  messageHandler?: unknown;
  closeHandler?: unknown;
  diagnosticHandlers: unknown[];
  detachListeners: unknown[];
  closeCallbacks: unknown[];
}

const INPUT_EVENTS = ['data', 'end', 'close', 'error'] as const;
const OUTPUT_EVENTS = ['error'] as const;

test('round43 AcpStreamTransport close detaches all stream listeners and clears handlers', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const beforeInput = listenerCounts(input, INPUT_EVENTS);
  const beforeOutput = listenerCounts(output, OUTPUT_EVENTS);
  const transport = new AcpStreamTransport({ input, output });
  assert.deepEqual(listenerCounts(input, INPUT_EVENTS), beforeInput.map((n) => n + 1));
  assert.equal(output.listenerCount('error'), beforeOutput[0]! + 1);
  let closeCalls = 0;
  transport.onClose(() => { closeCalls += 1; });
  transport.onMessage(() => {});
  transport.onDiagnostic(() => {});
  await transport.close();
  assert.equal(closeCalls, 1);
  assert.deepEqual(listenerCounts(input, INPUT_EVENTS), beforeInput);
  assert.deepEqual(listenerCounts(output, OUTPUT_EVENTS), beforeOutput);
  const internals = transport as unknown as StreamInternals;
  assert.equal(internals.messageHandler, undefined);
  assert.equal(internals.closeHandler, undefined);
  assert.equal(internals.diagnosticHandlers.length, 0);
  assert.equal(internals.detachListeners.length, 0);
});

test('round43 AcpStreamTransport abnormal input close detaches listeners and notifies once', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const beforeInput = listenerCounts(input, INPUT_EVENTS);
  let cleanupCalls = 0;
  const transport = new AcpStreamTransport({ input, output, close: () => { cleanupCalls += 1; } });
  let closeCalls = 0;
  transport.onClose(() => { closeCalls += 1; });
  transport.onDiagnostic(() => {});
  input.destroy();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(closeCalls, 1);
  assert.equal(cleanupCalls, 1);
  assert.deepEqual(listenerCounts(input, INPUT_EVENTS), beforeInput);
  const internals = transport as unknown as StreamInternals;
  assert.equal(internals.messageHandler, undefined);
  assert.equal(internals.closeHandler, undefined);
  assert.equal(internals.diagnosticHandlers.length, 0);
  assert.equal(internals.closeCallbacks.length, 0);
  await transport.close();
  assert.equal(closeCalls, 1);
  assert.equal(cleanupCalls, 1);
  assert.equal(output.writableEnded, true);
});

test('round43 AcpProcessTransport close detaches child stdout/stdin/stderr/process listeners', async () => {
  const transport = createAcpStdioTransport({
    command: process.execPath,
    args: [fakeAgentPath],
    cwd: process.cwd(),
  });
  const child = (transport as unknown as { child: ChildProcessWithoutNullStreams }).child;
  assert.ok(child.stdout.listenerCount('data') > 0);
  assert.ok(child.stdout.listenerCount('end') > 0);
  assert.ok(child.stdin.listenerCount('error') > 0);
  assert.ok(child.stderr.listenerCount('data') > 0);
  assert.ok(child.listenerCount('error') > 0);
  assert.ok(child.listenerCount('close') > 0);
  const internals = transport as unknown as StreamInternals;
  transport.onMessage(() => {});
  transport.onDiagnostic(() => {});
  await transport.close();
  assert.equal(child.stdout.listenerCount('data'), 0);
  assert.equal(child.stdout.listeners('end').some((listener) => listener.name === 'onStdoutEnd'), false);
  assert.equal(child.stdin.listenerCount('error'), 0);
  assert.equal(child.stderr.listenerCount('data'), 0);
  assert.equal(child.listenerCount('error'), 0);
  assert.equal(child.listenerCount('close'), 0);
  assert.equal(internals.messageHandler, undefined);
  assert.equal(internals.closeHandler, undefined);
  assert.equal(internals.diagnosticHandlers.length, 0);
  assert.equal(internals.detachListeners.length, 0);
});

class FakeAcpTransport implements AcpTransport {
  private messageHandler: ((message: unknown) => void) | undefined;
  private closeHandler: ((error?: Error) => void) | undefined;
  private sessionSerial = 0;
  readonly sent: AcpJsonRpcMessage[] = [];

  send(message: AcpJsonRpcMessage): void {
    this.sent.push(message);
    const request = message as { id?: unknown; method?: unknown };
    if (typeof request.id !== 'number') return;
    if (request.method === 'initialize') {
      queueMicrotask(() => this.messageHandler?.({
        jsonrpc: '2.0',
        id: request.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: false, promptCapabilities: { image: false, audio: false, embeddedContext: false } },
        },
      }));
      return;
    }
    if (request.method === 'session/new') {
      const sessionId = `sess-${this.sessionSerial++}`;
      queueMicrotask(() => this.messageHandler?.({
        jsonrpc: '2.0',
        id: request.id,
        result: { sessionId },
      }));
    }
    // session/prompt intentionally stays pending until the test closes the transport.
  }

  onMessage(handler: (message: unknown) => void): void { this.messageHandler = handler; }
  onClose(handler: (error?: Error) => void): void { this.closeHandler = handler; }
  onDiagnostic(_handler: (line: string) => void): void {}
  async close(): Promise<void> { this.closeHandler?.(new Error('test transport closed')); }
  emitClose(error = new Error('test transport lost')): void { this.closeHandler?.(error); }
}

interface ClientInternals {
  pending: Map<unknown, unknown>;
  sessionRoots: Map<string, readonly string[]>;
  cancelling: Set<string>;
  cancelWaiters: Map<string, Set<() => void>>;
}

async function connectedFakeClient(): Promise<{ client: AcpClient; transport: FakeAcpTransport }> {
  const transport = new FakeAcpTransport();
  const client = new AcpClient();
  await client.connect(transport);
  await client.initialize();
  return { client, transport };
}

test('round43 AcpClient sessionRoots is bounded and evicts the oldest sessions', async () => {
  const { client } = await connectedFakeClient();
  try {
    const first = await client.newSession({ cwd: process.cwd(), mcpServers: [] });
    for (let i = 1; i < MAX_ACP_SESSION_ROOTS + 2; i += 1) {
      await client.newSession({ cwd: process.cwd(), mcpServers: [] });
    }
    const internals = client as unknown as ClientInternals;
    assert.equal(internals.sessionRoots.size, MAX_ACP_SESSION_ROOTS);
    assert.equal(internals.sessionRoots.has(first.sessionId), false);
    assert.equal(internals.sessionRoots.has('sess-1'), false);
    assert.equal(internals.sessionRoots.has('sess-2'), true);
    assert.equal(internals.sessionRoots.has(`sess-${MAX_ACP_SESSION_ROOTS + 1}`), true);
    assert.deepEqual(internals.sessionRoots.get(`sess-${MAX_ACP_SESSION_ROOTS + 1}`), [process.cwd()]);
    await client.close();
    assert.equal(internals.sessionRoots.size, 0);
  } finally {
    await client.close();
  }
});

test('round43 AcpClient cancel ignores idle ghost sessions and disconnect clears cancel/pending state', async () => {
  const { client, transport } = await connectedFakeClient();
  try {
    const session = await client.newSession({ cwd: process.cwd(), mcpServers: [] });
    const internals = client as unknown as ClientInternals;
    client.cancel('ghost-session');
    assert.equal(internals.cancelling.has('ghost-session'), false);
    const pending = client.prompt(session.sessionId, 'hold');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(internals.pending.size, 1);
    client.cancel(session.sessionId);
    assert.equal(internals.cancelling.has(session.sessionId), true);
    let waiterCalls = 0;
    internals.cancelWaiters.set(session.sessionId, new Set([() => { waiterCalls += 1; }]));
    transport.emitClose(new Error('pipe lost'));
    await assert.rejects(pending, /ACP transport closed before "session\/prompt" completed: pipe lost/);
    assert.equal(waiterCalls, 1);
    assert.equal(internals.pending.size, 0);
    assert.equal(internals.cancelling.size, 0);
    assert.equal(internals.cancelWaiters.size, 0);
    assert.equal(internals.sessionRoots.size, 0);
  } finally {
    await client.close();
  }
});

test('round43 AcpClient close rejects pending prompt and clears cancelling/cancelWaiters/sessionRoots', async () => {
  const { client } = await connectedFakeClient();
  const session = await client.newSession({ cwd: process.cwd(), mcpServers: [] });
  const internals = client as unknown as ClientInternals;
  const pending = client.prompt(session.sessionId, 'hold');
  await new Promise<void>((resolve) => setImmediate(resolve));
  client.cancel(session.sessionId);
  const waiterCalls: number[] = [];
  internals.cancelWaiters.set(session.sessionId, new Set([() => { waiterCalls.push(1); }]));
  const rejection = assert.rejects(pending, /ACP transport closed/);
  await client.close();
  await rejection;
  assert.equal(waiterCalls.length, 1);
  assert.equal(internals.pending.size, 0);
  assert.equal(internals.cancelling.size, 0);
  assert.equal(internals.cancelWaiters.size, 0);
  assert.equal(internals.sessionRoots.size, 0);
});
