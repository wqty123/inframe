import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import test from 'node:test';
import { WebSocket } from 'ws';
import {
  NewtypeRuntime,
  NewtypeSettingsStore,
  startLayer1McpRuntime,
} from '../src/index.js';
import { makeBlock, makeSnapshot, TEST_LAYOUT } from './web-mv3-fixture.js';

function listen(server: ReturnType<typeof createServer>, port: number): Promise<void> {
  return new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, '127.0.0.1', () => { server.removeListener('error', rejectListen); resolveListen(); });
  });
}

function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise((resolveClose) => {
    if (!server.listening) { resolveClose(); return; }
    server.close(() => resolveClose());
    server.closeAllConnections?.();
  });
}

async function reserveFreePort(): Promise<number> {
  const server = createServer();
  await listen(server, 0);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no ephemeral loopback port');
  const port = address.port;
  await closeServer(server);
  return port;
}

async function reserveTwoFreePorts(): Promise<[number, number]> {
  const first = createServer();
  const second = createServer();
  try {
    await listen(first, 0);
    await listen(second, 0);
    const a = first.address();
    const b = second.address();
    if (!a || typeof a === 'string' || !b || typeof b === 'string') throw new Error('no ephemeral loopback ports');
    return [a.port, b.port];
  } finally {
    await closeServer(first);
    await closeServer(second);
  }
}

function waitUntil(predicate: () => boolean, timeoutMs = 3000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise<void>((resolveWait, rejectWait) => {
    const tick = (): void => {
      let ok = false;
      try { ok = predicate(); } catch { /* retry */ }
      if (ok) { resolveWait(); return; }
      if (Date.now() > deadline) { rejectWait(new Error('timeout waiting for ' + label)); return; }
      setTimeout(tick, 10);
    };
    tick();
  });
}

function openWs(url: string): Promise<WebSocket> {
  return new Promise<WebSocket>((resolveOpen, rejectOpen) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => { try { ws.terminate(); } catch { /* ignore */ } rejectOpen(new Error('websocket open timeout')); }, 3000);
    ws.once('open', () => { clearTimeout(timer); resolveOpen(ws); });
    ws.once('error', (error) => { clearTimeout(timer); rejectOpen(error); });
  });
}

async function canBind(port: number): Promise<boolean> {
  const server = createServer();
  try {
    await listen(server, port);
    return true;
  } catch {
    return false;
  } finally {
    await closeServer(server);
  }
}

function bridgeUrl(port: number, path = '/bridge'): string {
  return 'ws://127.0.0.1:' + port + path;
}

test('runtime loopback lifecycle: empty and invalid webMv3BridgeUrl stays fail-closed (no listener)', async () => {
  const port = await reserveFreePort();
  for (const url of ['', 'not a url', 'ws://example.com:' + port + '/bridge', 'ws://192.0.2.10:' + port + '/bridge', 'wss://127.0.0.1:' + port + '/bridge']) {
    const runtime = new NewtypeRuntime({ webMv3BridgeUrl: url, webMv3BridgeLayout: TEST_LAYOUT });
    try {
      await runtime.start();
      assert.equal(runtime.getState(), 'ACTIVE');
      assert.equal(runtime.webMv3Bridge, null, 'invalid/empty URL must not create a listener: ' + url);
      assert.equal(await canBind(port), true, 'invalid/empty URL must not occupy the loopback port: ' + url);
      await runtime.stop();
      assert.equal(runtime.getState(), 'STOPPED');
    } finally {
      await runtime.stop().catch(() => {});
    }
  }
});

test('runtime loopback lifecycle: valid loopback ws URL starts on its host/port/path and stop releases the port', async () => {
  const port = await reserveFreePort();
  const url = bridgeUrl(port, '/bridge');
  const runtime = new NewtypeRuntime({ webMv3BridgeUrl: url, webMv3BridgeLayout: TEST_LAYOUT });
  let bridge: NonNullable<NewtypeRuntime['webMv3Bridge']> | null = null;
  try {
    await runtime.start();
    assert.equal(runtime.getState(), 'ACTIVE');
    bridge = runtime.webMv3Bridge;
    assert.ok(bridge, 'valid loopback URL must start the listener');
    assert.equal(bridge.stats().listening, true);
    assert.equal(bridge.stats().port, port);
    assert.equal(bridge.stats().host, '127.0.0.1');
    assert.equal(bridge.stats().url, url);
    assert.equal(await canBind(port), false, 'the configured port must actually be occupied while running');
    assert.equal(runtime.observe({ viewMode: 'full' }).viewMode, 'full', 'runtime remains usable with the listener started');

    await runtime.stop();
    assert.equal(runtime.getState(), 'STOPPED');
    assert.equal(runtime.webMv3Bridge, null);
    assert.equal(bridge.stats().listening, false, 'stop() must close the loopback listener');
    assert.equal(await canBind(port), true, 'stop() must release the loopback port');

    // Restart uses the configured URL again; the same port is reusable.
    await runtime.start();
    const restarted = runtime.webMv3Bridge as NonNullable<NewtypeRuntime['webMv3Bridge']> | null;
    if (restarted === null) throw new Error('restarted loopback listener missing');
    assert.equal(restarted.stats().listening, true);
    assert.equal(restarted.stats().port, port);
    await runtime.stop();
    assert.equal(await canBind(port), true);
  } finally {
    await runtime.stop().catch(() => {});
  }
});

test('runtime loopback lifecycle: occupied port rejects explicitly, resets state, and can restart after free', async () => {
  const port = await reserveFreePort();
  const blocker = createServer();
  await listen(blocker, port);
  const runtime = new NewtypeRuntime({ webMv3BridgeUrl: bridgeUrl(port), webMv3BridgeLayout: TEST_LAYOUT });
  try {
    await assert.rejects(
      () => runtime.start(),
      (error: unknown) => {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        const message = error instanceof Error ? error.message : String(error);
        return code === 'EADDRINUSE' || /EADDRINUSE|address already in use/i.test(message);
      },
      'a port conflict must be an explicit start error, not swallowed',
    );
    assert.equal(runtime.getState(), 'STOPPED', 'failed listener start must not leave runtime ACTIVE');
    assert.equal(runtime.webMv3Bridge, null, 'failed listener start must leave no bridge handle');
  } finally {
    await runtime.stop().catch(() => {});
    await closeServer(blocker);
  }
  assert.equal(await canBind(port), true, 'port is free after the blocker closes');
  try {
    await runtime.start();
    const restarted = runtime.webMv3Bridge as NonNullable<NewtypeRuntime['webMv3Bridge']> | null;
    if (restarted === null) throw new Error('restarted loopback listener missing after port conflict');
    assert.equal(restarted.stats().listening, true);
    assert.equal(restarted.stats().port, port);
    await runtime.stop();
    assert.equal(await canBind(port), true);
  } finally {
    await runtime.stop().catch(() => {});
  }
});

interface RpcRequest { readonly id: number; readonly method: string; readonly params?: any }
function duplexPair(): [Duplex, Duplex] {
  let firstPeer: Duplex | null = null;
  let secondPeer: Duplex | null = null;
  const make = (getPeer: () => Duplex | null) => new Duplex({
    write(chunk, _encoding, callback) { getPeer()?.push(chunk); callback(); },
    read() {},
  });
  const first = make(() => secondPeer);
  const second = make(() => firstPeer);
  firstPeer = first; secondPeer = second;
  return [first, second];
}
function rpcPipe(handler: (method: string, params: any) => unknown): Duplex {
  const [clientSide, serverSide] = duplexPair();
  let buffer = '';
  serverSide.on('data', (chunk: Buffer | string) => {
    buffer += chunk.toString();
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const request = JSON.parse(line) as RpcRequest;
      const result = handler(request.method, request.params);
      serverSide.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
    }
  });
  return clientSide;
}
function minimalRpcHandler(method: string, params: any): unknown {
  if (method === 'layer1.ai.status') return { onnxLoaded: false, asrEnabled: false, asrRunning: false, visionEnabled: false, bufferedAsrEvents: 0 };
  if (method === 'layer1.observe') return { tsMs: Date.now(), ocrWords: [], uia: [], hotkeyEvents: [], asrWordEvents: [], gazeSamples: [], visualSamples: [], inputNacks: [] };
  if (method === 'layer1.ambientTyping.setEnabled') {
    const enabled = params && params.enabled === true;
    return { enabled, armed: enabled, focusKind: null, imeComposing: false, capturing: false, bufferedChars: 0 };
  }
  if (method === 'layer1.overlayCaptureVisible.setEnabled') return { enabled: params && params.enabled === true };
  return {};
}

test('runtime loopback lifecycle: settings.webMv3BridgeUrl is forwarded through startLayer1McpRuntime and close releases it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'newtype-web-mv3-lifecycle-'));
  const port = await reserveFreePort();
  const store = new NewtypeSettingsStore({ filePath: join(dir, 'settings.json'), env: {} });
  await store.update({ webMv3BridgeUrl: bridgeUrl(port, '/bridge'), spatialInkEditFocusProxy: false });
  const transports = [rpcPipe(minimalRpcHandler), rpcPipe(minimalRpcHandler)];
  let handle: Awaited<ReturnType<typeof startLayer1McpRuntime>> | null = null;
  try {
    handle = await startLayer1McpRuntime({
      transport: 'http', host: '127.0.0.1', port: 0, pollMs: 60_000,
      settingsStore: store, gazeSidecarEnabled: false, webMv3BridgeLayout: TEST_LAYOUT,
      client: { connectTransport: () => transports.shift()!, timeoutMs: 400 },
    });
    assert.ok(handle.webMv3Bridge, 'startLayer1McpRuntime must expose the settings-driven bridge');
    assert.equal(handle.webMv3Bridge.stats().listening, true);
    assert.equal(handle.webMv3Bridge.stats().port, port);
    assert.equal(handle.webMv3Bridge.stats().url, bridgeUrl(port, '/bridge'));
    const bridge = handle.webMv3Bridge;
    await handle.close();
    handle = null;
    assert.equal(bridge.stats().listening, false, 'handle.close() must stop the listener');
    assert.equal(await canBind(port), true, 'handle.close() must release the listener port');
  } finally {
    if (handle) await handle.close().catch(() => {});
    for (const transport of transports) transport.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settings live webMv3BridgeUrl lifecycle: enable -> connect -> invalid rejected -> occupied port -> restart -> clear', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'newtype-web-mv3-live-lifecycle-'));
  const [port1, port2] = await reserveTwoFreePorts();
  const url1 = bridgeUrl(port1, '/bridge');
  const url2 = bridgeUrl(port2, '/bridge');
  const store = new NewtypeSettingsStore({ filePath: join(dir, 'settings.json'), env: {} });
  const transports = [rpcPipe(minimalRpcHandler), rpcPipe(minimalRpcHandler)];
  let handle: Awaited<ReturnType<typeof startLayer1McpRuntime>> | null = null;
  let ws1: WebSocket | null = null;
  let ws2: WebSocket | null = null;
  let blocker: ReturnType<typeof createServer> | null = null;
  try {
    const h = await startLayer1McpRuntime({
      transport: 'http', host: '127.0.0.1', port: 0, pollMs: 60_000,
      settingsStore: store, gazeSidecarEnabled: false, webMv3BridgeLayout: TEST_LAYOUT,
      client: { connectTransport: () => transports.shift()!, timeoutMs: 400 },
    });
    handle = h;
    const base = new URL(h.url!).origin;
    const readSettings = async (): Promise<any> => {
      const response = await fetch(base + '/api/settings', { cache: 'no-store' });
      assert.equal(response.status, 200);
      return response.json();
    };
    const postSettings = async (patch: unknown): Promise<{ status: number; json: any }> => {
      const response = await fetch(base + '/api/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: base },
        body: JSON.stringify(patch),
      });
      return { status: response.status, json: await response.json() };
    };

    const initial = await readSettings();
    assert.equal(initial.settings.webMv3BridgeUrl, '');
    assert.equal(initial.webMv3Bridge.listening, false);
    assert.equal(initial.webMv3Bridge.url, null);
    assert.equal(initial.webMv3Bridge.activeConnections, 0);
    assert.equal(initial.webMv3Bridge.snapshotCount, 0);
    assert.equal(initial.webMv3Bridge.deltaCount, 0);
    assert.equal(initial.webMv3Bridge.lastError, null);
    assert.equal(initial.status.webMv3Bridge.listening, false);
    const page = await (await fetch(base + '/settings')).text();
    assert.ok(page.includes('id="web-mv3-bridge-status"'), 'settings page must expose the live bridge status line');
    assert.ok(page.includes('activeConnections=') && page.includes('snapshotCount=') && page.includes('deltaCount='));
    assert.ok(page.includes('lastError='));

    // Enable via the settings update path: live applier starts the listener.
    let result = await postSettings({ webMv3BridgeUrl: url1 });
    assert.equal(result.status, 200);
    assert.equal(result.json.settings.webMv3BridgeUrl, url1);
    assert.ok(result.json.appliedLive.includes('webMv3BridgeUrl'), 'live enable must be acknowledged');
    assert.equal(result.json.restartRequiredFields.includes('webMv3BridgeUrl'), false);
    assert.equal(result.json.webMv3Bridge.listening, true);
    assert.equal(result.json.webMv3Bridge.url, url1);
    assert.equal(result.json.webMv3Bridge.activeConnections, 0);
    assert.equal(result.json.webMv3Bridge.snapshotCount, 0);
    assert.equal(result.json.webMv3Bridge.deltaCount, 0);
    assert.equal(result.json.webMv3Bridge.lastError, null);
    assert.equal(result.json.status.webMv3Bridge.url, url1);
    assert.equal(await canBind(port1), false, 'live enable must bind the configured port');

    // Connect a real WS client, send hello + snapshot, and read the live stats through the API.
    ws1 = await openWs(url1);
    ws1.send(JSON.stringify({ type: 'newtype-web-mv3:hello', protocol: 'newtype.web-mv3', version: 1 }));
    await waitUntil(() => h.runtime.webMv3Bridge?.stats().helloCount === 1, 3000, 'live bridge hello');
    ws1.send(JSON.stringify({
      type: 'newtype-web-mv3:data',
      message: makeSnapshot({
        documentKey: 'web:7:live-bridge-1',
        blocks: [makeBlock({ ref: 'field1', selector: '#field1', text: 'Live bridge field', editable: true, tagName: 'input' })],
      }),
    }));
    await waitUntil(() => h.runtime.webMv3Bridge?.stats().snapshotCount === 1, 3000, 'live bridge snapshot');
    ws1.send(JSON.stringify({
      type: 'newtype-web-mv3:data',
      message: { kind: 'delta', protocol: 'newtype.web-mv3', version: 1, tabId: 7, documentKey: 'web:7:live-bridge-1', epoch: 2, title: 'Live bridge title update' },
    }));
    await waitUntil(() => h.runtime.webMv3Bridge?.stats().deltaCount === 1, 3000, 'live bridge delta');
    let live = await readSettings();
    assert.equal(live.webMv3Bridge.listening, true);
    assert.equal(live.webMv3Bridge.url, url1);
    assert.equal(live.webMv3Bridge.activeConnections, 1);
    assert.equal(live.webMv3Bridge.snapshotCount, 1);
    assert.equal(live.webMv3Bridge.deltaCount, 1);
    assert.equal(live.webMv3Bridge.lastError, null);

    // Invalid URL is rejected and leaves the current healthy listener untouched.
    result = await postSettings({ webMv3BridgeUrl: 'ws://evil.example:' + port2 + '/bridge' });
    assert.equal(result.status, 400);
    assert.equal(result.json.error, 'invalid_settings');
    assert.ok(result.json.issues.some((issue: string) => issue.startsWith('webMv3BridgeUrl:')));
    live = await readSettings();
    assert.equal(live.settings.webMv3BridgeUrl, url1);
    assert.equal(live.webMv3Bridge.listening, true);
    assert.equal(live.webMv3Bridge.activeConnections, 1);
    assert.equal(live.webMv3Bridge.snapshotCount, 1);
    assert.equal(live.webMv3Bridge.deltaCount, 1);

    // A new port that is currently occupied: old listener is stopped, start fails
    // explicitly, lastError is surfaced, and the store keeps restartRequired honest.
    blocker = createServer();
    await listen(blocker, port2);
    result = await postSettings({ webMv3BridgeUrl: url2 });
    assert.equal(result.status, 200);
    assert.equal(result.json.settings.webMv3BridgeUrl, url2);
    assert.equal(result.json.appliedLive.includes('webMv3BridgeUrl'), false);
    assert.equal(result.json.restartRequiredFields.includes('webMv3BridgeUrl'), true);
    assert.equal(result.json.webMv3Bridge.listening, false);
    assert.equal(result.json.webMv3Bridge.url, null);
    assert.equal(result.json.webMv3Bridge.activeConnections, 0);
    assert.ok(typeof result.json.webMv3Bridge.lastError === 'string'
      && /EADDRINUSE|address already in use/i.test(result.json.webMv3Bridge.lastError), 'bind error must be surfaced in lastError');
    assert.equal(await canBind(port1), true, 'old listener must release the old port when switching');
    await waitUntil(() => ws1?.readyState === WebSocket.CLOSED, 3000, 'old listener client closed');

    // Free the new port and retry the same configured URL: live restart succeeds.
    await closeServer(blocker);
    blocker = null;
    result = await postSettings({ webMv3BridgeUrl: url2 });
    assert.equal(result.status, 200);
    assert.equal(result.json.appliedLive.includes('webMv3BridgeUrl'), true);
    assert.equal(result.json.restartRequiredFields.includes('webMv3BridgeUrl'), false);
    assert.equal(result.json.webMv3Bridge.listening, true);
    assert.equal(result.json.webMv3Bridge.url, url2);
    assert.equal(result.json.webMv3Bridge.activeConnections, 0);
    assert.equal(result.json.webMv3Bridge.snapshotCount, 0);
    assert.equal(result.json.webMv3Bridge.lastError, null);
    assert.equal(await canBind(port2), false, 'restarted listener must bind the new port');
    assert.equal(await canBind(port1), true, 'old port must remain free after restart');

    ws2 = await openWs(url2);
    ws2.send(JSON.stringify({ type: 'newtype-web-mv3:hello', protocol: 'newtype.web-mv3', version: 1 }));
    await waitUntil(() => h.runtime.webMv3Bridge?.stats().helloCount === 1, 3000, 'restarted bridge hello');
    ws2.send(JSON.stringify({
      type: 'newtype-web-mv3:data',
      message: makeSnapshot({
        documentKey: 'web:7:live-bridge-2',
        blocks: [makeBlock({ ref: 'field2', selector: '#field2', text: 'Restarted bridge field', editable: true, tagName: 'input' })],
      }),
    }));
    await waitUntil(() => h.runtime.webMv3Bridge?.stats().snapshotCount === 1, 3000, 'restarted bridge snapshot');
    live = await readSettings();
    assert.equal(live.webMv3Bridge.url, url2);
    assert.equal(live.webMv3Bridge.activeConnections, 1);
    assert.equal(live.webMv3Bridge.snapshotCount, 1);
    assert.equal(live.status.webMv3Bridge.url, url2);

    // Clearing the setting cleanly stops the listener and releases the port.
    result = await postSettings({ webMv3BridgeUrl: '' });
    assert.equal(result.status, 200);
    assert.equal(result.json.settings.webMv3BridgeUrl, '');
    assert.equal(result.json.appliedLive.includes('webMv3BridgeUrl'), true, 'live disable must be acknowledged');
    assert.equal(result.json.restartRequiredFields.includes('webMv3BridgeUrl'), false);
    assert.equal(result.json.webMv3Bridge.listening, false);
    assert.equal(result.json.webMv3Bridge.url, null);
    assert.equal(result.json.webMv3Bridge.activeConnections, 0);
    assert.equal(result.json.webMv3Bridge.snapshotCount, 0);
    assert.equal(result.json.webMv3Bridge.deltaCount, 0);
    assert.equal(result.json.webMv3Bridge.lastError, null);
    await waitUntil(() => ws2?.readyState === WebSocket.CLOSED, 3000, 'cleared listener client closed');
    assert.equal(await canBind(port2), true, 'clearing the setting must release the listener port');
    const statusAfterClear = await (await fetch(base + '/api/status')).json();
    assert.equal(statusAfterClear.webMv3Bridge.listening, false);
    assert.equal(statusAfterClear.webMv3Bridge.url, null);
  } finally {
    try { ws1?.terminate(); } catch { /* ignore */ }
    try { ws2?.terminate(); } catch { /* ignore */ }
    if (blocker) await closeServer(blocker).catch(() => {});
    if (handle) await handle.close().catch(() => {});
    for (const transport of transports) transport.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
});
