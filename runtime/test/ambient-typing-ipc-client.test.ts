import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import test from 'node:test';
import {
  AMBIENT_TYPING_IPC_METHODS,
  NewtypeRuntime,
  NewtypeSettingsStore,
  startNewtypeMcpHttpServer,
  type AmbientTypingStatus,
} from '../src/index.js';
import { WindowsLayer1IpcClient } from '../src/layer1-client.js';

interface WireRequest {
  readonly id: number;
  readonly method: string;
  readonly params: unknown;
}
type WireReply = { readonly result?: unknown; readonly error?: { readonly code: number; readonly message: string } };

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

function makeWireClient(reply: (request: WireRequest) => WireReply) {
  const [clientSide, serverSide] = duplexPair();
  const requests: WireRequest[] = [];
  let buffer = '';
  serverSide.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const request = JSON.parse(line) as WireRequest;
      requests.push(request);
      const out = reply(request);
      const message = out.error !== undefined
        ? { jsonrpc: '2.0', id: request.id, error: out.error }
        : { jsonrpc: '2.0', id: request.id, result: out.result };
      serverSide.write(JSON.stringify(message) + '\n');
    }
  });
  const client = new WindowsLayer1IpcClient({ connectTransport: () => clientSide, timeoutMs: 1_000 });
  return {
    client,
    requests,
    cleanup(): void {
      client.close();
      clientSide.destroy();
      serverSide.destroy();
    },
  };
}

test('ambient typing status/setEnabled/setFocus round-trip over the existing NDJSON pipe', async () => {
  const baseStatus: AmbientTypingStatus = {
    enabled: true, armed: true, focusKind: null, imeComposing: false, capturing: false, bufferedChars: 0,
  };
  const wire = makeWireClient((request) => {
    if (request.method === AMBIENT_TYPING_IPC_METHODS.status) return { result: baseStatus };
    if (request.method === AMBIENT_TYPING_IPC_METHODS.setEnabled) {
      const params = request.params as { enabled: boolean };
      return { result: { ...baseStatus, enabled: params.enabled, armed: params.enabled } };
    }
    if (request.method === AMBIENT_TYPING_IPC_METHODS.setFocus) {
      const params = request.params as { kind: string; focusKey?: number; imeComposing: boolean };
      return {
        result: {
          ...baseStatus,
          focusKind: params.kind,
          ...(params.focusKey !== undefined ? { focusKey: params.focusKey } : {}),
          imeComposing: params.imeComposing,
        },
      };
    }
    return { error: { code: -32601, message: 'method not found' } };
  });
  try {
    const status = await wire.client.getAmbientTypingStatus();
    assert.deepEqual(status, baseStatus);
    const disabled = await wire.client.setAmbientTypingEnabled(false);
    assert.equal(disabled?.enabled, false);
    assert.equal(disabled?.armed, false);
    const focused = await wire.client.setAmbientTypingFocus({ kind: 'editable', focusKey: 42, imeComposing: true });
    assert.equal(focused?.focusKind, 'editable');
    assert.equal(focused?.focusKey, 42);
    assert.equal(focused?.imeComposing, true);
    assert.deepEqual(wire.requests.map((request) => request.method), [
      'layer1.ambientTyping.status',
      'layer1.ambientTyping.setEnabled',
      'layer1.ambientTyping.setFocus',
    ]);
    assert.deepEqual(wire.requests[1]?.params, { enabled: false });
    assert.deepEqual(wire.requests[2]?.params, { kind: 'editable', focusKey: 42, imeComposing: true });
    // Param builders accept the documented aliases too.
    await wire.client.setAmbientTypingEnabled({ enabled: true });
    await wire.client.setAmbientTypingFocus({ kind: 'unknown' });
    assert.deepEqual(wire.requests[3]?.params, { enabled: true });
    assert.deepEqual(wire.requests[4]?.params, { kind: 'unknown', imeComposing: false });
  } finally {
    wire.cleanup();
  }
});

test('malformed RPC responses and invalid arguments fail closed to null without throwing', async () => {
  const wire = makeWireClient((request) => {
    if (request.method === AMBIENT_TYPING_IPC_METHODS.status) {
      return { result: { enabled: true, armed: true, focusKind: 'blank_desktop', imeComposing: false, bufferedChars: 3 } };
    }
    if (request.method === AMBIENT_TYPING_IPC_METHODS.setEnabled) {
      return { error: { code: -32000, message: 'daemon went away' } };
    }
    if (request.method === AMBIENT_TYPING_IPC_METHODS.setFocus) {
      return { result: { enabled: true, armed: true, focusKind: 'bogus_kind', imeComposing: false, capturing: false, bufferedChars: -1 } };
    }
    return { error: { code: -32601, message: 'method not found' } };
  });
  try {
    assert.equal(await wire.client.getAmbientTypingStatus(), null, 'missing capturing/bufferedChars is malformed');
    assert.equal(await wire.client.setAmbientTypingEnabled(false), null, 'JSON-RPC error resolves null');
    assert.equal(await wire.client.setAmbientTypingFocus({ kind: 'editable' }), null, 'invalid focusKind/bufferedChars result resolves null');
    const requestsBeforeInvalid = wire.requests.length;
    assert.equal(await wire.client.setAmbientTypingEnabled('yes'), null);
    assert.equal(await wire.client.setAmbientTypingEnabled({ enabled: 'true' }), null);
    assert.equal(await wire.client.setAmbientTypingFocus({ kind: 'not-a-kind' }), null);
    assert.equal(await wire.client.setAmbientTypingFocus({ kind: 'editable', focusKey: -1 }), null);
    assert.equal(await wire.client.setAmbientTypingFocus({ kind: 'editable', imeComposing: 'yes' }), null);
    assert.equal(await wire.client.setAmbientTypingFocus(null), null);
    assert.equal(wire.requests.length, requestsBeforeInvalid, 'invalid arguments never issue an RPC');
  } finally {
    wire.cleanup();
  }
});

test('an unreachable daemon degrades all three ambient typing calls to null without rejecting', async () => {
  const client = new WindowsLayer1IpcClient({
    connectTransport: () => { throw new Error('daemon pipe unavailable'); },
    timeoutMs: 300,
  });
  try {
    assert.equal(await client.getAmbientTypingStatus(), null);
    assert.equal(await client.setAmbientTypingEnabled(false), null);
    assert.equal(await client.setAmbientTypingFocus({ kind: 'blank_desktop' }), null);
  } finally {
    client.close();
  }
});

test('settings page ambientTyping toggle is mirrored live to the injected control client (and inert without one)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'newtype-ambient-ipc-settings-'));
  const filePath = join(dir, 'settings.json');
  const runtime = new NewtypeRuntime();
  const store = new NewtypeSettingsStore({ filePath, env: {} });
  const calls: boolean[] = [];
  let failNext = false;
  const handle = await startNewtypeMcpHttpServer(runtime, {
    settingsStore: store,
    ambientTypingClient: {
      setAmbientTypingEnabled(enabled: boolean): unknown {
        calls.push(enabled);
        if (failNext) throw new Error('native control plane unavailable');
        return Promise.resolve();
      },
    },
  });
  const base = 'http://127.0.0.1:' + handle.port;
  const post = (body: unknown) => fetch(base + '/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify(body),
  });
  try {
    const off = await post({ ambientTyping: false });
    assert.equal(off.status, 200);
    const offJson = await off.json() as { settings: { ambientTyping: boolean } };
    assert.equal(offJson.settings.ambientTyping, false);
    assert.deepEqual(calls, [false], 'switch off is mirrored to the control client');
    assert.equal(JSON.parse(readFileSync(filePath, 'utf8')).ambientTyping, false);

    const on = await post({ ambientTyping: true });
    assert.equal(on.status, 200);
    assert.deepEqual(calls, [false, true], 'switch on is mirrored too');

    // No effective change -> no extra control-plane call (including unrelated patches).
    await post({ ambientTyping: true });
    await post({ gazeEnabled: false });
    assert.deepEqual(calls, [false, true]);

    // A malformed ambientTyping value fails closed at validation and never reaches the client.
    const invalid = await post({ ambientTyping: 'on' });
    assert.equal(invalid.status, 400);
    assert.deepEqual(calls, [false, true]);

    // A throwing control client never turns a successful settings save into an error.
    failNext = true;
    const flaky = await post({ ambientTyping: false });
    assert.equal(flaky.status, 200);
    const flakyJson = await flaky.json() as { settings: { ambientTyping: boolean } };
    assert.equal(flakyJson.settings.ambientTyping, false);
    assert.deepEqual(calls, [false, true, false]);
    assert.equal(JSON.parse(readFileSync(filePath, 'utf8')).ambientTyping, false, 'persistence still succeeds');

    // Optional callback hook takes precedence over the client.
    const callbackSeen: boolean[] = [];
    const store2 = new NewtypeSettingsStore({ filePath: join(dir, 'settings-2.json'), env: {} });
    const runtime2 = new NewtypeRuntime();
    const handle2 = await startNewtypeMcpHttpServer(runtime2, {
      settingsStore: store2,
      onAmbientTypingChanged: (enabled) => { callbackSeen.push(enabled); },
      ambientTypingClient: { setAmbientTypingEnabled: () => { throw new Error('client should not be called'); } },
    });
    try {
      await fetch('http://127.0.0.1:' + handle2.port + '/api/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:' + handle2.port },
        body: JSON.stringify({ ambientTyping: false }),
      });
      assert.deepEqual(callbackSeen, [false]);
    } finally {
      await handle2.close();
    }

    // No injected client/hook: the save path stays completely inert and still persists.
    const store3 = new NewtypeSettingsStore({ filePath: join(dir, 'settings-3.json'), env: {} });
    const runtime3 = new NewtypeRuntime();
    const handle3 = await startNewtypeMcpHttpServer(runtime3, { settingsStore: store3 });
    try {
      const inert = await fetch('http://127.0.0.1:' + handle3.port + '/api/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:' + handle3.port },
        body: JSON.stringify({ ambientTyping: false }),
      });
      assert.equal(inert.status, 200);
      const inertJson = await inert.json() as { settings: { ambientTyping: boolean } };
      assert.equal(inertJson.settings.ambientTyping, false);
      assert.equal(JSON.parse(readFileSync(join(dir, 'settings-3.json'), 'utf8')).ambientTyping, false);
    } finally {
      await handle3.close();
    }
  } finally {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
