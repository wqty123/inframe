import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NewtypeRuntime, startNewtypeMcpHttpServer, createNewtypeMcpServer } from '../src/index.js';
import type { ActionOp, RuntimeActionDriver, ChildSessionStatus, ChildSessionControlResult, ChildSessionLaunchOptIn } from '../src/index.js';
import { buildActInputSchema, childSessionLaneTarget, type ChildSessionBridge } from '../src/mcp-transport.js';
import { Layer1ChildSessionBridge, Layer1RpcError } from '../src/native-layer1.js';
import type { Layer1Rpc } from '../src/native-layer1.js';

class RecordingDriver implements RuntimeActionDriver {
  readonly prepared: string[] = [];
  readonly committed: string[] = [];
  async prepare(op: ActionOp): Promise<{ token: string }> {
    this.prepared.push(op.id);
    return { token: op.id };
  }
  async commit(op: ActionOp): Promise<void> { this.committed.push(op.id); }
  async rollback(_op: ActionOp): Promise<void> {}
}

function makeStatus(overrides: Partial<ChildSessionStatus> = {}): ChildSessionStatus {
  return {
    phase: 'ready', childSessionsEnabled: true, unverifiedSku: false, transportReachable: false,
    sessionId: null, launchAttempts: 0, sessionAttached: false, route: 'main_session_uia', reason: null,
    ...overrides,
  };
}

function activeStatus(sessionId = 7): ChildSessionStatus {
  return makeStatus({
    phase: 'active', transportReachable: true, sessionId, launchAttempts: 1,
    sessionAttached: true, route: 'child_session',
  });
}

function action(id: string, kind = 'keyboard.press', payload?: Record<string, unknown>): ActionOp {
  return { id, kind, summary: `round61 ${id}`, ...(payload ? { payload } : {}) };
}

function parseSseJson(text: string): any {
  const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
  return JSON.parse(dataLine ? dataLine.slice('data: '.length) : text);
}

async function callTool(url: string, id: number, name: string, args: unknown): Promise<any> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await res.text();
  const parsed = parseSseJson(text);
  assert.equal(res.status, 200, text.slice(0, 200));
  return parsed.result?.structuredContent ?? parsed;
}

test('round61 act schema adds childSession branches but preserves the original action/pipeline XOR', () => {
  const schema = buildActInputSchema();
  assert.equal(schema.safeParse({ action: action('cs-action', 'childSession.launch'), childSession: true }).success, true);
  assert.equal(schema.safeParse({ childSession: { op: 'launch', optIn: { childSession: true, acceptUnverifiedSku: true } } }).success, true);
  assert.equal(schema.safeParse({ childSession: { op: 'stop', reason: 'done' } }).success, true);
  assert.equal(schema.safeParse({ action: action('a'), childSession: { op: 'stop' } }).success, false);
  assert.equal(schema.safeParse({}).success, false);
  assert.equal(schema.safeParse({ action: action('a'), pipeline: [{ action: action('b') }] }).success, false);
  assert.equal(schema.safeParse({ action: action('a'), childSession: true }).success, true);
});

test('round61 launch/stop without a bridge returns child_session_not_wired and never invokes actionDriver', async () => {
  const rt = new NewtypeRuntime({ permissionMode: 'full_access' });
  const driver = new RecordingDriver();
  const handle = await startNewtypeMcpHttpServer(rt, { actionDriver: driver });
  try {
    const launch = await callTool(handle.url, 1, 'newtype.act', {
      action: action('cs-wire-launch', 'childSession.launch'), childSession: true,
    });
    assert.equal(launch.ok, false);
    assert.equal(launch.code, 'child_session_not_wired');
    assert.equal(launch.route, 'main_session_uia');
    const stop = await callTool(handle.url, 2, 'newtype.act', {
      action: action('cs-wire-stop', 'childSession.stop'), childSession: true,
    });
    assert.equal(stop.ok, false);
    assert.equal(stop.code, 'child_session_not_wired');
    assert.equal(stop.route, 'main_session_uia');
    const noOptIn = await callTool(handle.url, 3, 'newtype.act', {
      action: action('cs-no-optin', 'childSession.launch'),
    });
    assert.equal(noOptIn.ok, false);
    assert.equal(noOptIn.code, 'child_session_opt_in_required');
    const notWiredLane = await callTool(handle.url, 4, 'newtype.act', {
      action: action('cs-wire-lane'), childSessionId: 7,
    });
    assert.equal(notWiredLane.ok, false);
    assert.equal(notWiredLane.code, 'child_session_not_wired');
    assert.equal(driver.prepared.length, 0);
    assert.equal(driver.committed.length, 0);
  } finally { await handle.close(); }
});

test('round61 launch/stop go only through the bridge with explicit opt-in flags', async () => {
  const rt = new NewtypeRuntime({ permissionMode: 'full_access' });
  const driver = new RecordingDriver();
  const calls: Array<{ kind: string; value: unknown }> = [];
  let current = makeStatus();
  const bridge: ChildSessionBridge = {
    getStatus: async () => current,
    launch: async (optIn) => {
      calls.push({ kind: 'launch', value: optIn });
      current = activeStatus(7);
      return { ok: true, status: current };
    },
    stop: async (request) => {
      calls.push({ kind: 'stop', value: request });
      current = makeStatus({ phase: 'stopped', transportReachable: false, launchAttempts: 1 });
      return { ok: true, changed: true, status: current };
    },
    observeState: () => undefined,
  };
  const handle = await startNewtypeMcpHttpServer(rt, { actionDriver: driver, childSessionBridge: bridge });
  try {
    const launched = await callTool(handle.url, 1, 'newtype.act', {
      action: action('cs-launch', 'childSession.launch'), childSession: true,
    });
    assert.equal(launched.ok, true);
    assert.equal(launched.childSession?.phase, 'active');
    assert.equal(launched.childSession?.sessionId, 7);
    assert.deepEqual(calls[0], { kind: 'launch', value: { childSession: true, acceptUnverifiedSku: false } });
    assert.equal(driver.prepared.length, 0);

    const accepted = await callTool(handle.url, 2, 'newtype.act', {
      action: action('cs-launch-sku', 'childSession.launch'), childSession: true, acceptUnverifiedSku: true,
    });
    assert.equal(accepted.ok, true);
    assert.deepEqual(calls[1], { kind: 'launch', value: { childSession: true, acceptUnverifiedSku: true } });
    assert.equal(driver.prepared.length, 0);

    const nested = await callTool(handle.url, 3, 'newtype.act', {
      childSession: { op: 'launch', optIn: { childSession: true } },
    });
    assert.equal(nested.ok, true);
    assert.deepEqual(calls[2], { kind: 'launch', value: { childSession: true, acceptUnverifiedSku: false } });

    const stopped = await callTool(handle.url, 4, 'newtype.act', {
      action: action('cs-stop', 'childSession.stop', { reason: 'done' }), childSession: true,
    });
    assert.equal(stopped.ok, true);
    assert.deepEqual(calls[3], { kind: 'stop', value: { reason: 'done' } });
    assert.equal(stopped.details?.changed, true);
    assert.equal(stopped.childSession?.phase, 'stopped');
    assert.equal(driver.prepared.length, 0);
    assert.equal(driver.committed.length, 0);
  } finally { await handle.close(); }
});

test('round61 childSessionId lanes require Active phase with a matching session and pre-scan pipelines', async () => {
  const rt = new NewtypeRuntime({ permissionMode: 'full_access' });
  const driver = new RecordingDriver();
  let current = activeStatus(7);
  let statusCalls = 0;
  const bridge: ChildSessionBridge = {
    getStatus: async () => { statusCalls += 1; return current; },
    observeState: () => undefined,
  };
  const handle = await startNewtypeMcpHttpServer(rt, { actionDriver: driver, childSessionBridge: bridge });
  try {
    // Plain lanes never call the bridge.
    const plain = await callTool(handle.url, 1, 'newtype.act', { action: action('plain') });
    assert.equal(plain.ok, true);
    assert.equal(statusCalls, 0);

    const allowed = await callTool(handle.url, 2, 'newtype.act', { action: action('cs-ok'), childSessionId: 7 });
    assert.equal(allowed.ok, true);
    assert.equal(statusCalls, 1);
    assert.equal(driver.prepared.length, 2);
    assert.equal(rt.executor.committedCountFor('childSession:7'), 1);

    const before = driver.prepared.length;
    current = makeStatus({ phase: 'launching', transportReachable: true, sessionId: null, launchAttempts: 1, reason: 'waiting for attach' });
    const notActive = await callTool(handle.url, 3, 'newtype.act', { action: action('cs-launching'), childSessionId: 7 });
    assert.equal(notActive.ok, false);
    assert.equal(notActive.code, 'child_session_lane_not_active');
    assert.equal(notActive.route, 'main_session_uia');
    assert.equal(driver.prepared.length, before);

    current = activeStatus(8);
    const mismatch = await callTool(handle.url, 4, 'newtype.act', { action: action('cs-mismatch'), childSessionId: 7 });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.code, 'child_session_lane_mismatch');
    assert.equal(driver.prepared.length, before);

    current = activeStatus(7);
    const explicitLane = await callTool(handle.url, 5, 'newtype.act', { action: action('cs-explicit'), laneId: 'childSession:7' });
    assert.equal(explicitLane.ok, true);
    assert.equal(rt.executor.committedCountFor('childSession:7'), 2);

    const payloadLane = await callTool(handle.url, 6, 'newtype.act', {
      action: action('cs-payload', 'keyboard.press', { childSessionId: 7 }),
    });
    assert.equal(payloadLane.ok, true);
    assert.equal(rt.executor.committedCountFor('childSession:7'), 3);

    const beforePipeline = driver.prepared.length;
    const defaultBefore = rt.executor.committedCountFor('default');
    const deniedPipeline = await callTool(handle.url, 7, 'newtype.act', {
      pipeline: [
        { action: action('p0') },
        { action: action('p1', 'keyboard.press', { childSessionId: 8 }) },
      ],
    });
    assert.equal(deniedPipeline.ok, false);
    assert.equal(deniedPipeline.code, 'child_session_lane_mismatch');
    assert.equal(driver.prepared.length, beforePipeline);
    assert.equal(rt.executor.committedCountFor('default'), defaultBefore);

    const spatialDenied = await callTool(handle.url, 8, 'newtype.act', {
      action: action('cs-spatial', 'spatial.commit'), childSessionId: 7,
    });
    assert.equal(spatialDenied.ok, false);
    assert.equal(spatialDenied.code, 'child_session_lane_unsupported_action');
    assert.equal(driver.prepared.length, beforePipeline);
  } finally { await handle.close(); }
});

test('round61 observe childSession field is optional, revision tracked, and zero-cost when absent', async () => {
  let state: ChildSessionStatus | undefined;
  const rt = new NewtypeRuntime({ permissionMode: 'full_access', childSessionStatus: () => state });
  await rt.start();
  try {
    const base = rt.observe({ viewMode: 'full' }, 1);
    assert.equal(Object.hasOwn(base, 'childSession'), false, 'no provider value => no childSession field/token');
    state = activeStatus(7);
    const attached = rt.observe({ viewMode: 'full' }, 2);
    assert.ok(attached.rev > base.rev);
    assert.deepEqual(attached.childSession, state);
    const quiet = rt.observe({ viewMode: 'full', sinceRev: attached.rev }, 3);
    assert.deepEqual(Object.keys(quiet).sort(), ['rev', 'ts', 'viewMode']);
    state = makeStatus({ phase: 'stopped', launchAttempts: 1 });
    const stopped = rt.observe({ viewMode: 'full', sinceRev: attached.rev }, 4);
    assert.ok(stopped.rev > attached.rev);
    // Runtime provider is raw truth; the MCP layer filters idle/terminal statuses from its bridge read.
    assert.deepEqual(stopped.childSession, state);
  } finally { await rt.stop(); }

  // MCP bridge observeState path: idle undefined omits the field without calling getStatus.
  const rt2 = new NewtypeRuntime({ permissionMode: 'full_access' });
  let statusCalls = 0;
  let observed: ChildSessionStatus | undefined;
  const bridge: ChildSessionBridge = {
    observeState: () => observed,
    getStatus: async () => { statusCalls += 1; return activeStatus(7); },
  };
  const handle = await startNewtypeMcpHttpServer(rt2, { childSessionBridge: bridge });
  try {
    const idle = await callTool(handle.url, 1, 'newtype.observe', { viewMode: 'spotlight' });
    assert.equal(Object.hasOwn(idle, 'childSession'), false);
    assert.equal(statusCalls, 0, 'idle observe must not probe the child-session bridge');
    observed = activeStatus(7);
    const live = await callTool(handle.url, 2, 'newtype.observe', { viewMode: 'spotlight' });
    assert.equal(live.childSession?.phase, 'active');
    assert.equal(live.childSession?.sessionId, 7);
    assert.equal(statusCalls, 0);
  } finally { await handle.close(); }
});

test('round61 Layer1ChildSessionBridge passes bool defaults and maps JSON-RPC gate codes', async () => {
  const calls: unknown[] = [];
  let throwGate = false;
  const client = {
    childSessionBackendStatus: async () => { calls.push('status'); return activeStatus(7); },
    childSessionRequestLaunch: async (optIn: ChildSessionLaunchOptIn): Promise<ChildSessionControlResult> => {
      calls.push({ launch: optIn });
      if (throwGate) throw new Layer1RpcError(-32080, 'unverified_sku_opt_in_required: sku', { code: 'unverified_sku_opt_in_required', message: 'sku requires opt-in' });
      return { ok: true, status: activeStatus(7) };
    },
    childSessionStop: async (params?: { readonly reason?: string }): Promise<ChildSessionControlResult> => {
      calls.push({ stop: params });
      return { ok: true, changed: true, status: makeStatus({ phase: 'stopped', launchAttempts: 1 }) };
    },
  } as unknown as Layer1Rpc;
  const bridge = new Layer1ChildSessionBridge(client);
  assert.equal(await bridge.observeState(), undefined, 'no cached snapshot => no observe field/RPC');
  assert.deepEqual(calls, []);
  const ok = await bridge.launch({ childSession: true });
  assert.equal(ok.ok, true);
  assert.deepEqual(calls[0], { launch: { childSession: true, acceptUnverifiedSku: false } });
  const stop = await bridge.stop({ reason: 'done' });
  assert.equal(stop.changed, true);
  assert.deepEqual(calls[1], { stop: { reason: 'done' } });
  throwGate = true;
  const denied = await bridge.launch({ childSession: true, acceptUnverifiedSku: true });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'unverified_sku_opt_in_required');
  assert.deepEqual(calls[2], { launch: { childSession: true, acceptUnverifiedSku: true } });
  const notWiredBridge = new Layer1ChildSessionBridge({} as Layer1Rpc);
  const canton = await notWiredBridge.launch({ childSession: true });
  assert.equal(canton.ok, false);
  assert.equal(canton.code, 'child_session_not_wired');
  assert.equal(childSessionLaneTarget('childSession:7'), '7');
  assert.equal(childSessionLaneTarget('hwnd:1'), undefined);
});

test('round61 keeps exactly four tools and child-session source uses no focus/cursor APIs', () => {
  const rt = new NewtypeRuntime();
  for (const options of [{}, { childSessionBridge: { getStatus: async () => activeStatus(7) } }]) {
    const server = createNewtypeMcpServer(rt, options);
    assert.deepEqual(Object.keys((server as any)._registeredTools).sort(),
      ['newtype.act', 'newtype.observe', 'newtype.paint', 'newtype.recall']);
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const src = resolve(here, '..', '..', 'src');
  const rust = readFileSync(resolve(here, '..', '..', '..', 'native', 'win-layer1', 'src', 'child_session_runtime.rs'), 'utf8');
  const forbidden = /SetForegroundWindow|SetCursorPos|SendInput|SwitchDesktop|SetThreadDesktop/;
  assert.equal(forbidden.test(rust), false, 'child_session_runtime.rs must stay focus/cursor/desktop neutral');
  for (const file of ['mcp-transport.ts', 'layer1-client.ts', 'layer1-mcp.ts']) {
    const lines = readFileSync(join(src, file), 'utf8').split(/\r?\n/);
    for (const line of lines) {
      if (/childSession|child_session/.test(line)) {
        assert.equal(forbidden.test(line), false, file + ': ' + line);
      }
    }
  }
});
