import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import test from 'node:test';
import {
  NewtypeRuntime,
  NewtypeSettingsStore,
  startLayer1McpRuntime,
} from '../src/index.js';
import { TEST_LAYOUT } from './web-mv3-fixture.js';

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
