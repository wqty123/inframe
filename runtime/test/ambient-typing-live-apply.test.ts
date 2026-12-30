import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import test from 'node:test';
import {
  InframeSettingsStore,
  startLayer1McpRuntime,
} from '../src/index.js';

interface RpcRequest { readonly id: number; readonly method: string; readonly params?: any }
type RpcHandler = (method: string, params: any) => unknown;

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'inframe-ambient-live-apply-'));
}

function duplexPair(): [Duplex, Duplex] {
  let firstPeer: Duplex | null = null;
  let secondPeer: Duplex | null = null;
  const make = (getPeer: () => Duplex | null) => new Duplex({
    write(chunk, _encoding, callback) {
      getPeer()?.push(chunk);
      callback();
    },
    read() {},
  });
  const first = make(() => secondPeer);
  const second = make(() => firstPeer);
  firstPeer = first;
  secondPeer = second;
  return [first, second];
}

/** Like round76's rpcPipe, but accepts params and can reply with a JSON-RPC error. */
function rpcPipe(handler: RpcHandler): Duplex {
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
      let out: unknown;
      try {
        out = handler(request.method, request.params);
      } catch (error) {
        serverSide.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } }) + '\n');
        continue;
      }
      if (out !== null && typeof out === 'object' && (out as { __rpcError?: unknown }).__rpcError === true) {
        serverSide.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: String((out as { message?: unknown }).message ?? 'rpc error') } }) + '\n');
      } else {
        serverSide.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: out }) + '\n');
      }
    }
  });
  return clientSide;
}

function layer1Handler(
  ambientCalls: boolean[],
  ambientReply?: (enabled: boolean) => unknown,
): RpcHandler {
  return (method, params) => {
    if (method === 'layer1.ai.status') {
      return { onnxLoaded: false, asrEnabled: false, asrRunning: false, visionEnabled: false, bufferedAsrEvents: 0 };
    }
    if (method === 'layer1.observe') {
      return { tsMs: Date.now(), ocrWords: [], uia: [], hotkeyEvents: [], asrWordEvents: [], gazeSamples: [], visualSamples: [], inputNacks: [] };
    }
    if (method === 'layer1.ambientTyping.setEnabled') {
      const enabled = (params as { enabled?: unknown } | undefined)?.enabled === true;
      ambientCalls.push(enabled);
      if (ambientReply !== undefined) return ambientReply(enabled);
      return { enabled, armed: enabled, focusKind: null, imeComposing: false, capturing: false, bufferedChars: 0 };
    }
    return {};
  };
}

async function startWithRpc(store: InframeSettingsStore, handler: RpcHandler) {
  const control = rpcPipe(handler);
  const background = rpcPipe(handler);
  const transports: Duplex[] = [control, background];
  const handle = await startLayer1McpRuntime({
    transport: 'http',
    host: '127.0.0.1',
    port: 0,
    pollMs: 60_000,
    settingsStore: store,
    gazeSidecarEnabled: false,
    client: { connectTransport: () => transports.shift()!, timeoutMs: 400 },
  });
  return { handle, control, background, base: new URL(handle.url!).origin };
}

async function postSettings(base: string, body: unknown) {
  const response = await fetch(base + '/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify(body),
  });
  const json = await response.json() as any;
  return { response, json };
}

test('layer1-mcp live applier hot-enables and hot-disables ambientTyping through the control plane', async () => {
  const dir = tempDir();
  const store = new InframeSettingsStore({ filePath: join(dir, 'settings.json'), env: {} });
  const ambientCalls: boolean[] = [];
  const started = await startWithRpc(store, layer1Handler(ambientCalls));
  try {
    assert.deepEqual(ambientCalls, [true], 'startup sync applies the persisted ambientTyping setting');

    const off = await postSettings(started.base, { ambientTyping: false });
    assert.equal(off.response.status, 200);
    assert.equal(off.json.settings.ambientTyping, false);
    assert.equal(off.json.appliedLive.includes('ambientTyping'), true, 'hot disable is acknowledged live');
    assert.equal(off.json.restartRequiredFields.includes('ambientTyping'), false);
    assert.deepEqual(ambientCalls, [true, false]);
    assert.equal(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')).ambientTyping, false);

    const on = await postSettings(started.base, { ambientTyping: true });
    assert.equal(on.response.status, 200);
    assert.equal(on.json.settings.ambientTyping, true);
    assert.equal(on.json.appliedLive.includes('ambientTyping'), true, 'hot enable is acknowledged live');
    assert.equal(on.json.restartRequiredFields.includes('ambientTyping'), false);
    assert.deepEqual(ambientCalls, [true, false, true]);
    assert.equal(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')).ambientTyping, true);
    assert.equal(store.snapshot().appliedLiveFields.includes('ambientTyping'), true);
    assert.equal(store.snapshot().restartRequiredFields.includes('ambientTyping'), false);
  } finally {
    await started.handle.close();
    started.control.destroy();
    started.background.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('layer1-mcp ambientTyping hot-apply fails open when Layer 1 is offline and keeps restartRequired honest', async () => {
  const dir = tempDir();
  const store = new InframeSettingsStore({ filePath: join(dir, 'settings.json'), env: {} });
  const ambientCalls: boolean[] = [];
  const started = await startWithRpc(store, layer1Handler(ambientCalls));
  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => { warnings.push(args.map((arg) => String(arg)).join(' ')); };
  try {
    // Sever the existing NDJSON transports and give connectTransport no replacement:
    // the next ambient control call cannot connect and must fail open.
    started.control.destroy();
    started.background.destroy();
    const offline = await postSettings(started.base, { ambientTyping: false });
    assert.equal(offline.response.status, 200, 'persistence still succeeds when the control plane is offline');
    assert.equal(offline.json.settings.ambientTyping, false);
    assert.equal(offline.json.appliedLive.includes('ambientTyping'), false);
    assert.equal(offline.json.restartRequiredFields.includes('ambientTyping'), true, 'restartRequired must stay honest');
    assert.equal(offline.json.restartRequired, true);
    assert.equal(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')).ambientTyping, false);
    assert.deepEqual(ambientCalls, [true], 'startup sync occurred before the offline toggle; the offline pipe got no later setEnabled request');
    assert.equal(warnings.some((line) => line.includes('ambientTyping hot-apply failed') && line.includes('enabled=false')), true);
    assert.equal(store.snapshot().appliedLiveFields.includes('ambientTyping'), false);
  } finally {
    console.warn = originalWarn;
    await started.handle.close();
    started.control.destroy();
    started.background.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('layer1-mcp ambientTyping hot-apply fails open on a malformed/error response without acknowledging it', async () => {
  const dir = tempDir();
  const store = new InframeSettingsStore({ filePath: join(dir, 'settings.json'), env: {} });
  const ambientCalls: boolean[] = [];
  // Malformed setEnabled result: missing required booleans -> client normalizer returns null.
  const started = await startWithRpc(store, layer1Handler(ambientCalls, () => ({ enabled: 'not-a-boolean' })));
  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => { warnings.push(args.map((arg) => String(arg)).join(' ')); };
  try {
    const result = await postSettings(started.base, { ambientTyping: false });
    assert.equal(result.response.status, 200);
    assert.equal(result.json.appliedLive.includes('ambientTyping'), false);
    assert.equal(result.json.restartRequiredFields.includes('ambientTyping'), true);
    assert.deepEqual(ambientCalls, [true, false], 'startup sync + toggle; the bad answer is not trusted');
    assert.equal(warnings.some((line) => line.includes('ambientTyping hot-apply failed')), true);
    assert.equal(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')).ambientTyping, false);
  } finally {
    console.warn = originalWarn;
    await started.handle.close();
    started.control.destroy();
    started.background.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('default and unrelated settings updates never call the ambient control plane (zero idle overhead)', async () => {
  const dir = tempDir();
  const store = new InframeSettingsStore({ filePath: join(dir, 'settings.json'), env: {} });
  const ambientCalls: boolean[] = [];
  const started = await startWithRpc(store, layer1Handler(ambientCalls));
  try {
    assert.deepEqual(ambientCalls, [true], 'startup only; no later ambient control calls');
    // Unrelated switch: applied live but must not touch ambientTyping.
    const unrelated = await postSettings(started.base, { reflexInkEnabled: false });
    assert.equal(unrelated.response.status, 200);
    assert.equal(unrelated.json.appliedLive.includes('reflexInkEnabled'), true);
    assert.deepEqual(ambientCalls, [true], 'no extra ambient call for unrelated switches');
    // Same-as-default ambientTyping value is a no-op (no changed field, no RPC).
    const noop = await postSettings(started.base, { ambientTyping: true });
    assert.equal(noop.response.status, 200);
    assert.deepEqual(ambientCalls, [true], 'unchanged ambientTyping never calls the control plane again');
    assert.equal(store.snapshot().restartRequiredFields.includes('ambientTyping'), false);
  } finally {
    await started.handle.close();
    started.control.destroy();
    started.background.destroy();
    rmSync(dir, { recursive: true, force: true });
  }
});
