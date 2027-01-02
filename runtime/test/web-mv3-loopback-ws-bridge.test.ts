import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket, type RawData } from 'ws';
import {
  createWebMv3LoopbackBridge,
  isAllowedWebMv3BridgeOrigin,
  isStrictLoopbackHostHeader,
  isStrictLoopbackPeerAddress,
  normalizeStrictLoopbackBindHost,
  WebMv3LoopbackBridgeError,
} from '../src/web-mv3/loopback-ws-bridge.js';
import { validateWebTextInjectionCommand, type WebTextInjectionCommand } from '../src/web-mv3/protocol.js';
import { TEST_LAYOUT, makeBlock, makeSnapshot } from './web-mv3-fixture.js';

const DOC = 'web:7:loopback-doc';
const nodeFor = (ref: string): string => 'dom:' + DOC + ':' + ref;

function waitFor(predicate: () => boolean, timeoutMs = 3000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise<void>((resolve, reject) => {
    const tick = (): void => {
      let ok = false;
      try { ok = predicate(); } catch { /* retry */ }
      if (ok) { resolve(); return; }
      if (Date.now() > deadline) { reject(new Error('timeout waiting for ' + label)); return; }
      setTimeout(tick, 10);
    };
    tick();
  });
}

function openClient(url: string, options?: { origin?: string }): Promise<WebSocket> {
  return new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(url, options);
    const timer = setTimeout(() => { try { ws.terminate(); } catch { /* ignore */ } reject(new Error('websocket open timeout')); }, 3000);
    ws.once('open', () => { clearTimeout(timer); resolve(ws); });
    ws.once('error', (error) => { clearTimeout(timer); reject(error); });
  });
}

function rawText(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

test('loopback WS bridge: hello -> snapshot ingest -> applyText -> commandResult roundtrip', async () => {
  const updates: string[] = [];
  const server = createWebMv3LoopbackBridge({
    layout: TEST_LAYOUT,
    host: '127.0.0.1',
    port: 0,
    onUpdate: (update) => updates.push(update.source),
  });
  let client: WebSocket | null = null;
  let url = '';
  try {
    const address = await server.start();
    url = address.url;
    assert.equal(address.host, '127.0.0.1');
    assert.ok(address.port > 0);
    assert.equal(address.url, 'ws://127.0.0.1:' + address.port + '/bridge');
    assert.equal(server.stats().listening, true);

    client = await openClient(url);
    const received: { command: WebTextInjectionCommand | null } = { command: null };
    let resolveCommand: (() => void) | null = null;
    const commandArrived = new Promise<void>((resolve) => { resolveCommand = resolve; });
    client.on('message', (data: RawData) => {
      const frame = JSON.parse(rawText(data)) as { type?: string; command?: WebTextInjectionCommand };
      if (frame.type === 'newtype-web-mv3:command' && frame.command) {
        received.command = validateWebTextInjectionCommand(frame.command);
        client?.send(JSON.stringify({
          type: 'newtype-web-mv3:commandResult',
          result: { kind: 'applyTextResult', protocol: 'newtype.web-mv3', version: 1, requestId: received.command.requestId, ok: true },
        }));
        resolveCommand?.();
      }
    });
    client.send(JSON.stringify({ type: 'newtype-web-mv3:hello', protocol: 'newtype.web-mv3', version: 1 }));
    await waitFor(() => server.stats().helloCount === 1, 3000, 'bridge hello');
    assert.equal(server.stats().lastHello?.protocol, 'newtype.web-mv3');
    assert.equal(server.stats().lastHello?.version, 1);
    assert.equal(server.stats().activeConnections, 1);

    client.send(JSON.stringify({
      type: 'newtype-web-mv3:data',
      message: makeSnapshot({
        documentKey: DOC,
        blocks: [makeBlock({ ref: 'field', selector: '#field', text: 'Old value', editable: true, tagName: 'input' })],
      }),
    }));
    await waitFor(() => server.stats().snapshotCount === 1, 3000, 'snapshot ingest');
    assert.equal(server.stats().revision, 1);
    assert.equal(server.stats().deltaCount, 0);
    assert.equal(server.bridge.snapshot?.documentKey, DOC);
    assert.equal(server.bridge.snapshot?.blocks[0]?.text, 'Old value');
    assert.deepEqual(updates, ['snapshot']);

    const resultPromise = server.applyText({ nodeId: nodeFor('field'), expectedEpoch: 1 }, 'New value');
    await commandArrived;
    const command = received.command;
    assert.ok(command);
    assert.equal(command.ref, 'field');
    assert.equal(command.selector, '#field');
    assert.equal(command.expectedText, 'Old value');
    assert.equal(command.text, 'New value');
    assert.equal(command.documentKey, DOC);
    const result = await resultPromise;
    assert.equal(result.kind, 'applyTextResult');
    assert.equal(result.ok, true);
    assert.equal(result.requestId, command.requestId);
    assert.equal(server.stats().commandCount, 1);
    assert.equal(server.stats().commandResultCount, 1);
    assert.equal(server.stats().pendingCommands, 0);

    const closed = new Promise<void>((resolve) => { client!.once('close', () => resolve()); });
    client.close();
    await closed;
    await waitFor(() => server.stats().activeConnections === 0, 3000, 'client close cleanup');
  } finally {
    try { client?.terminate(); } catch { /* ignore */ }
    await server.stop();
  }
  assert.equal(server.stats().listening, false);
  assert.equal(server.stats().activeConnections, 0);
  assert.equal(server.stats().pendingCommands, 0);
  await assert.rejects(openClient(url), /connect|ECONNREFUSED|WebSocket/i, 'stopped listener must not accept');
});

test('loopback WS bridge: rejects non-loopback bind host, host header and browser origin', async () => {
  assert.equal(isStrictLoopbackPeerAddress('127.0.0.1'), true);
  assert.equal(isStrictLoopbackPeerAddress('127.255.255.255'), true);
  assert.equal(isStrictLoopbackPeerAddress('::1'), true);
  assert.equal(isStrictLoopbackPeerAddress('0:0:0:0:0:0:0:1'), true);
  assert.equal(isStrictLoopbackPeerAddress('::ffff:127.0.0.1'), true);
  assert.equal(isStrictLoopbackPeerAddress('::ffff:127.4.5.6'), true);
  assert.equal(isStrictLoopbackPeerAddress('127.0.0.1.evil.example'), false);
  assert.equal(isStrictLoopbackPeerAddress('10.0.0.1'), false);
  assert.equal(isStrictLoopbackPeerAddress('::ffff:10.0.0.1'), false);
  assert.equal(isStrictLoopbackPeerAddress('localhost'), false);
  assert.equal(isStrictLoopbackPeerAddress(undefined), false);
  assert.equal(isStrictLoopbackHostHeader('127.0.0.1:4567'), true);
  assert.equal(isStrictLoopbackHostHeader('localhost:4567'), true);
  assert.equal(isStrictLoopbackHostHeader('[::1]:4567'), true);
  assert.equal(isStrictLoopbackHostHeader('evil.example:4567'), false);
  assert.equal(isStrictLoopbackHostHeader('127.0.0.1.evil.example'), false);
  assert.equal(isAllowedWebMv3BridgeOrigin(undefined), true);
  assert.equal(isAllowedWebMv3BridgeOrigin('http://127.0.0.1:3000'), true);
  assert.equal(isAllowedWebMv3BridgeOrigin('https://localhost:8443'), true);
  assert.equal(isAllowedWebMv3BridgeOrigin('chrome-extension://abcdefghijklmnop'), true);
  assert.equal(isAllowedWebMv3BridgeOrigin('https://evil.example'), false);
  assert.equal(isAllowedWebMv3BridgeOrigin('null'), false);
  assert.equal(normalizeStrictLoopbackBindHost('[::1]'), '::1');
  assert.equal(normalizeStrictLoopbackBindHost('127.0.0.1'), '127.0.0.1');
  assert.throws(() => normalizeStrictLoopbackBindHost('0.0.0.0'), (err: unknown) => err instanceof WebMv3LoopbackBridgeError && err.code === 'WEB_MV3_LOOPBACK_INVALID_HOST');
  assert.throws(() => normalizeStrictLoopbackBindHost('127.evil.example'), WebMv3LoopbackBridgeError);
  assert.throws(() => createWebMv3LoopbackBridge({ layout: TEST_LAYOUT, host: '0.0.0.0' }), WebMv3LoopbackBridgeError);

  const server = createWebMv3LoopbackBridge({ layout: TEST_LAYOUT, host: '127.0.0.1', port: 0 });
  try {
    const address = await server.start();
    const rejected = await new Promise<string>((resolve) => {
      const ws = new WebSocket(address.url, { origin: 'https://evil.example' });
      ws.on('open', () => { ws.close(); resolve('opened'); });
      ws.on('unexpected-response', (_req, res) => { res.resume(); resolve('status:' + res.statusCode); });
      ws.on('error', (error) => resolve('error:' + error.message));
    });
    assert.match(rejected, /^status:403$/);
    await waitFor(() => server.stats().rejectedUpgrades >= 1, 2000, 'rejected origin');
    assert.equal(server.stats().helloCount, 0);
    assert.equal(server.stats().activeConnections, 0);
  } finally {
    await server.stop();
  }
});

test('loopback WS bridge: stop closes live peers and pending applyText without residual listener', async () => {
  const server = createWebMv3LoopbackBridge({ layout: TEST_LAYOUT, host: '127.0.0.1', port: 0 });
  const address = await server.start();
  const client = await openClient(address.url);
  const closed = new Promise<void>((resolve) => { client.once('close', () => resolve()); });
  try {
    client.send(JSON.stringify({ type: 'newtype-web-mv3:hello', protocol: 'newtype.web-mv3', version: 1 }));
    await waitFor(() => server.stats().helloCount === 1, 2000, 'hello');
    client.send(JSON.stringify({
      type: 'newtype-web-mv3:data',
      message: makeSnapshot({
        documentKey: DOC,
        blocks: [makeBlock({ ref: 'field', selector: '#field', text: 'Old value', editable: true, tagName: 'input' })],
      }),
    }));
    await waitFor(() => server.stats().snapshotCount === 1, 2000, 'snapshot');
    const pending = server.applyText({ nodeId: nodeFor('field'), expectedEpoch: 1 }, 'Never acknowledged', { timeoutMs: 10000 });
    const rejected = assert.rejects(pending, (err: unknown) => err instanceof WebMv3LoopbackBridgeError && err.code === 'WEB_MV3_LOOPBACK_STOPPED');
    await server.stop();
    await rejected;
    await closed;
    assert.equal(server.stats().listening, false);
    assert.equal(server.stats().activeConnections, 0);
    assert.equal(server.stats().pendingCommands, 0);
    await assert.rejects(openClient(address.url), /connect|ECONNREFUSED|WebSocket/i);
  } finally {
    try { client.terminate(); } catch { /* ignore */ }
    await server.stop();
  }
});
