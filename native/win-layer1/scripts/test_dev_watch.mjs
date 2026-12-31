import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_CARGO_TARGET_DIR,
  PROTECTED_PIDS,
  PROTECTED_PORTS,
  REPO_ROOT,
  buildDevBuildArgs,
  buildDevBuildEnv,
  buildPipeRpcRequest,
  cargoConflictProcesses,
  createDebouncer,
  defaultCargoTargetDir,
  defaultGnuLinkerPath,
  getEnvValue,
  parsePositiveIntegerList,
  isIgnoredHostAssetPath,
  parseDevWatchArgs,
  parseRuntimeSnapshot,
  pickCdpPageTarget,
  pipeRpc,
  reloadHostAssets,
  reloadViaCdp,
  selectDevInstance,
  stopDevProcess,
  syncHostAssets,
  waitForPipeReady,
  watchHostAssets,
  withWebView2DebugPort,
} from './dev_watch.mjs';

const TEST_TARGET_DIR = path.join(os.tmpdir(), 'newtype-dev-watch-test-target');
const DEV_EXE = path.join(TEST_TARGET_DIR, 'debug', 'win-layer1.exe');
const RELEASE_EXE = path.join(TEST_TARGET_DIR, 'release', 'win-layer1.exe');

test('dev_watch CLI parses commands/options and configures portable target/protection defaults', () => {
  assert.deepEqual(PROTECTED_PIDS, [], 'no machine-specific PIDs are hardcoded');
  assert.deepEqual(PROTECTED_PORTS, [39272]);
  assert.equal(DEFAULT_CARGO_TARGET_DIR, defaultCargoTargetDir(process.env));
  assert.equal(defaultCargoTargetDir({ CARGO_TARGET_DIR: 'C:\\custom-cache' }), 'C:\\custom-cache');
  assert.equal(defaultCargoTargetDir({}), path.join(REPO_ROOT, 'native', 'win-layer1', 'target'));
  assert.deepEqual(parsePositiveIntegerList('11, 22,11 33', 'id'), [11, 22, 33]);
  assert.throws(() => parsePositiveIntegerList('bad', 'protected PID'), /protected PID/);
  const defaults = parseDevWatchArgs([], {});
  assert.equal(defaults.command, 'watch');
  assert.equal(defaults.targetDir, defaultCargoTargetDir({}));
  assert.equal(defaults.devExe, path.join(defaultCargoTargetDir({}), 'debug', 'win-layer1.exe'));
  assert.deepEqual(defaults.protectedPids, []);
  assert.deepEqual(defaults.protectedPorts, [39272]);
  assert.equal(parseDevWatchArgs(['--once'], {}).command, 'signal');
  const altTarget = path.join(os.tmpdir(), 'newtype-alt-target');
  const dev = parseDevWatchArgs(['dev', '--debounce-ms=80', '--no-build', '--transport', 'cdp', '--target-dir', altTarget, '--wait-cargo-ms', '500'], {});
  assert.equal(dev.command, 'dev');
  assert.equal(dev.debounceMs, 80);
  assert.equal(dev.build, false);
  assert.equal(dev.transport, 'cdp');
  assert.equal(dev.targetDir, altTarget);
  assert.equal(dev.devExe, path.join(altTarget, 'debug', 'win-layer1.exe'));
  assert.equal(dev.targetAssetsDir, path.join(altTarget, 'debug', 'assets', 'l1-host'));
  assert.equal(dev.waitCargoMs, 500);
  const envTarget = path.join(os.tmpdir(), 'newtype-env-target');
  const envConfigured = parseDevWatchArgs([], {
    CARGO_TARGET_DIR: envTarget, NEWTYPE_DEV_PROTECT_PIDS: '811, 822', NEWTYPE_DEV_PROTECT_PORTS: '3901,3902',
  });
  assert.equal(envConfigured.targetDir, envTarget);
  assert.deepEqual(envConfigured.protectedPids, [811, 822]);
  assert.deepEqual(envConfigured.protectedPorts, [3901, 3902]);
  const cliProtection = parseDevWatchArgs(['watch', '--protect-pid', '333', '--protect-pid=444,555', '--protect-port', '39272', '--protect-port=39300,39301'], {});
  assert.deepEqual(cliProtection.protectedPids, [333, 444, 555]);
  assert.deepEqual(cliProtection.protectedPorts, [39272, 39300, 39301]);
  assert.throws(() => parseDevWatchArgs(['watch', '--transport', 'magic'], {}), /transport/);
  assert.throws(() => parseDevWatchArgs(['watch', '--unknown-flag'], {}), /unknown option/);
  assert.throws(() => parseDevWatchArgs(['watch', '--debounce-ms', '0'], {}), /positive/);
  assert.throws(() => parseDevWatchArgs(['watch', '--protect-pid', 'not-a-pid'], {}), /protected PID/);
});

test('debouncer coalesces a burst into one trailing callback and flush/cancel behave deterministically', () => {
  let nextId = 0;
  const timers = new Map();
  const timerApi = {
    setTimeout(fn, ms) { nextId += 1; timers.set(nextId, { fn, ms }); return nextId; },
    clearTimeout(id) { timers.delete(id); },
  };
  const fired = [];
  const debouncer = createDebouncer(100, (reason, count) => fired.push({ reason, count }), timerApi);
  debouncer.trigger('a.js');
  debouncer.trigger('b.js');
  debouncer.trigger('host.css');
  assert.equal(debouncer.pending, true);
  assert.equal(debouncer.pendingCount, 3);
  assert.equal(timers.size, 1, 'earlier timers must be cancelled');
  const only = [...timers.values()][0];
  assert.equal(only.ms, 100);
  only.fn();
  assert.deepEqual(fired, [{ reason: 'host.css', count: 3 }]);
  assert.equal(debouncer.pending, false);
  debouncer.trigger('flush-me');
  assert.equal(debouncer.flush(), true);
  assert.deepEqual(fired[1], { reason: 'flush-me', count: 1 });
  debouncer.trigger('cancel-me');
  debouncer.cancel();
  debouncer.trigger('a');
  debouncer.cancel();
  assert.equal(debouncer.flush(), false);
  assert.equal(fired.length, 2);
});

test('host asset sync copies only changed/new files, mirrors nested vendor files and ignores editor junk', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'newtype-dev-watch-sync-'));
  try {
    const source = path.join(root, 'assets');
    const target = path.join(root, 'target-assets');
    fs.mkdirSync(path.join(source, 'vendor'), { recursive: true });
    fs.writeFileSync(path.join(source, 'host.js'), 'v1');
    fs.writeFileSync(path.join(source, 'host.css'), 'css1');
    fs.writeFileSync(path.join(source, 'vendor', 'mermaid.min.js'), 'vendor1');
    fs.writeFileSync(path.join(source, 'ignored.tmp'), 'temp');
    assert.equal(isIgnoredHostAssetPath('host.js'), false);
    assert.equal(isIgnoredHostAssetPath('host.tmp'), true);
    assert.equal(isIgnoredHostAssetPath('vendor\\x.swp'), true);
    const first = syncHostAssets(source, target);
    assert.deepEqual(first.copied.sort(), ['host.css', 'host.js', 'vendor/mermaid.min.js']);
    assert.equal(first.copied.includes('ignored.tmp'), false);
    assert.equal(fs.readFileSync(path.join(target, 'host.js'), 'utf8'), 'v1');
    const second = syncHostAssets(source, target);
    assert.deepEqual(second.copied, []);
    assert.equal(second.unchanged, 3);
    fs.writeFileSync(path.join(source, 'host.js'), 'v2');
    fs.writeFileSync(path.join(source, 'new.txt'), 'new');
    const third = syncHostAssets(source, target);
    assert.deepEqual(third.copied.sort(), ['host.js', 'new.txt']);
    assert.equal(fs.readFileSync(path.join(target, 'host.js'), 'utf8'), 'v2');
    assert.throws(() => syncHostAssets(path.join(root, 'missing'), target), /source directory missing/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('watchHostAssets using a mocked watcher debounces, ignores junk and stops cleanly', async () => {
  let watcherListener = null;
  let watcherClosed = false;
  const watcher = { close() { watcherClosed = true; }, on() {} };
  const watchImpl = (_dir, _opts, listener) => { watcherListener = listener; return watcher; };
  const fired = [];
  const handle = watchHostAssets({
    sourceDir: 'D:\\source', debounceMs: 5, watchImpl,
    onFire: (info) => { fired.push(info); },
  });
  watcherListener('change', 'host.js');
  watcherListener('change', 'host.css');
  watcherListener('change', 'host.tmp');
  watcherListener('change', 'notes.swp');
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(fired.length, 1);
  assert.equal(fired[0].count, 2);
  assert.match(fired[0].reason, /host\.css$/);
  handle.close();
  assert.equal(watcherClosed, true);
  assert.equal(handle.closed, true);
  watcherListener('change', 'late.js');
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(fired.length, 1);
});

test('process filtering selects only the debug dev executable and never a protected PID/port owner or release instance', () => {
  const snapshot = parseRuntimeSnapshot(JSON.stringify({
    processes: [
      { Id: 26088, ProcessName: 'win-layer1', Path: RELEASE_EXE },
      { Id: 7777, ProcessName: 'win-layer1', Path: DEV_EXE },
      { Id: 8888, ProcessName: 'cargo', Path: 'C:\\cargo.exe' },
      { Id: 9999, ProcessName: 'rustc', Path: 'C:\\rustc.exe' },
    ],
    protectedPortOwners: [901],
  }));
  assert.deepEqual(cargoConflictProcesses(snapshot).map((p) => p.pid), [8888, 9999]);
  const selected = selectDevInstance({ processes: snapshot.processes, devExe: DEV_EXE, protectedPortOwners: snapshot.protectedPortOwners });
  assert.equal(selected.ok, true);
  assert.equal(selected.pid, 7777);
  assert.equal(selectDevInstance({ processes: [{ pid: 1, name: 'win-layer1', executablePath: RELEASE_EXE }], devExe: DEV_EXE }).pid, null, 'release path is never a dev candidate');
  const protectedResult = selectDevInstance({
    processes: [{ pid: 811, name: 'win-layer1', executablePath: DEV_EXE }], devExe: DEV_EXE, protectedPids: [811],
  });
  assert.equal(protectedResult.ok, false);
  assert.equal(protectedResult.code, 'protected-process');
  const portProtected = selectDevInstance({ processes: [{ pid: 555, name: 'win-layer1', executablePath: DEV_EXE }], devExe: DEV_EXE, protectedPortOwners: [555] });
  assert.equal(portProtected.ok, false);
  assert.equal(portProtected.code, 'protected-process');
  assert.deepEqual(PROTECTED_PIDS, [], 'protections are configuration, never machine-specific defaults');
  const ambiguous = selectDevInstance({ processes: [{ pid: 1, name: 'win-layer1', executablePath: DEV_EXE }, { pid: 2, name: 'win-layer1', executablePath: DEV_EXE }], devExe: DEV_EXE });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.code, 'ambiguous-dev-instance');
  const preferred = selectDevInstance({ processes: [{ pid: 1, name: 'win-layer1', executablePath: DEV_EXE }, { pid: 2, name: 'win-layer1', executablePath: DEV_EXE }], devExe: DEV_EXE, preferredPid: 2 });
  assert.equal(preferred.pid, 2);
  assert.equal(selectDevInstance({ processes: [], devExe: DEV_EXE }).pid, null);
  const invalid = selectDevInstance({ processes: [{ pid: 1, name: 'win-layer1', executablePath: RELEASE_EXE }], devExe: RELEASE_EXE });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, 'invalid-dev-exe');
});

test('dev build env keeps mingw64 ahead, disables dev debuginfo and uses the pinned GNU linker flags', () => {
  const oldTarget = path.join(os.tmpdir(), 'newtype-old-target');
  const customTarget = path.join(os.tmpdir(), 'newtype-custom-target');
  const base = { Path: 'C:\\Windows;C:\\tools\\mingw64\\bin;C:\\other;bin', CARGO_TARGET_DIR: oldTarget, RUSTFLAGS: '-C target-cpu=native' };
  const env = buildDevBuildEnv(base, { mingwBin: 'C:\\tools\\mingw64\\bin', linkerPath: 'C:\\rustup\\x86_64-w64-mingw32-gcc.exe', targetDir: customTarget });
  assert.equal(getEnvValue(env, 'PATH').split(';')[0], 'C:\\tools\\mingw64\\bin');
  assert.equal(getEnvValue(env, 'PATH').split(';').filter((entry) => /mingw64\\bin$/i.test(entry)).length, 1);
  assert.equal(env.CARGO_TARGET_DIR, customTarget);
  assert.equal(env.CARGO_BUILD_JOBS, '1');
  assert.equal(env.CARGO_PROFILE_DEV_DEBUG, '0');
  assert.equal(env.CARGO_INCREMENTAL, '1');
  assert.equal(env.RUSTFLAGS, '-C linker=C:\\rustup\\x86_64-w64-mingw32-gcc.exe');
  assert.equal(defaultGnuLinkerPath().includes('self-contained'), true);
  assert.match(defaultGnuLinkerPath(), /x86_64-w64-mingw32-gcc\.exe$/i);
  const args = buildDevBuildArgs(path.join(os.tmpdir(), 'repo', 'native', 'win-layer1', 'Cargo.toml'));
  assert.deepEqual(args.slice(0, 2), ['build', '--manifest-path']);
  assert.ok(args.includes('--profile') && args.includes('dev'));
  assert.ok(args.includes('--bin') && args.includes('win-layer1'));
  const env2 = withWebView2DebugPort({ WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--disable-gpu --remote-debugging-port=9999' }, 9333);
  assert.equal(env2.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS, '--disable-gpu --remote-debugging-port=9333');
});

test('pipe readiness and JSON-RPC logic work against a local named-pipe mock and mocked clocks', async () => {
  let clock = 0;
  const sleep = async (ms) => { clock += ms; };
  let attempts = 0;
  const ready = await waitForPipeReady('\\\\.\\pipe\\mock', {
    timeoutMs: 100, pollMs: 10, now: () => clock, sleep,
    probe: async () => { attempts += 1; return attempts >= 3; },
  });
  assert.deepEqual({ ready: ready.ready, attempts: ready.attempts, elapsedMs: ready.elapsedMs }, { ready: true, attempts: 3, elapsedMs: 20 });
  let failClock = 0;
  let failAttempts = 0;
  const timedOut = await waitForPipeReady('\\\\.\\pipe\\mock', {
    timeoutMs: 25, pollMs: 10, now: () => failClock, sleep: async (ms) => { failClock += ms; },
    probe: async () => { failAttempts += 1; return false; },
  });
  assert.equal(timedOut.ready, false);
  assert.ok(timedOut.attempts >= 3);
  assert.match(timedOut.error, /timeout|not ready/);
  const request = buildPipeRpcRequest(7, 'layer1.debugHostMessage', { message: { kind: 'newtype.dev.reload' } });
  const decoded = JSON.parse(request.trim());
  assert.equal(decoded.id, 7);
  assert.equal(decoded.method, 'layer1.debugHostMessage');
  assert.equal(decoded.params.message.kind, 'newtype.dev.reload');

  const pipeName = '\\\\.\\pipe\\newtype-dev-watch-test-' + process.pid + '-' + Date.now() + '-' + Math.floor(Math.random() * 1e6);
  let received = null;
  const server = net.createServer((socket) => {
    let text = '';
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      text += String(chunk);
      for (;;) {
        const newline = text.indexOf('\n');
        if (newline < 0) break;
        const line = text.slice(0, newline).trim(); text = text.slice(newline + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        received = message;
        socket.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { ok: true } }) + '\n');
      }
    });
    socket.on('close', () => {});
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(pipeName, resolve); });
  try {
    const probeReady = await waitForPipeReady(pipeName, { timeoutMs: 1000, pollMs: 10 });
    assert.equal(probeReady.ready, true);
    const rpc = await pipeRpc(pipeName, 'layer1.debugHostMessage', { message: { kind: 'newtype.dev.reload' } }, { timeoutMs: 1000 });
    assert.equal(rpc.ok, true);
    assert.equal(rpc.dispatched, true);
    assert.equal(received.method, 'layer1.debugHostMessage');
    assert.equal(received.params.message.kind, 'newtype.dev.reload');
    const missing = await pipeRpc('\\\\.\\pipe\\newtype-dev-watch-missing-' + process.pid, 'x', {}, { timeoutMs: 100 });
    assert.equal(missing.ok, false);
    assert.equal(missing.dispatched, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('CDP target selection/reload sequence and auto transport fallback behave safely', async () => {
  const targets = [
    { type: 'page', url: 'about:blank', webSocketDebuggerUrl: 'ws://blank' },
    { type: 'page', url: 'https://newtype.local/index.html', webSocketDebuggerUrl: 'ws://newtype' },
    { type: 'iframe', url: 'https://newtype.local/frame', webSocketDebuggerUrl: 'ws://frame' },
  ];
  assert.equal(pickCdpPageTarget(targets).webSocketDebuggerUrl, 'ws://newtype');
  assert.equal(pickCdpPageTarget([{ type: 'page', url: 'about:blank', webSocketDebuggerUrl: 'ws://1' }]).webSocketDebuggerUrl, 'ws://1');
  assert.equal(pickCdpPageTarget([{ type: 'page', url: 'https://a', webSocketDebuggerUrl: 'ws://1' }, { type: 'page', url: 'https://b', webSocketDebuggerUrl: 'ws://2' }]), null);

  const sent = [];
  class FakeWebSocket {
    constructor(url) { this.url = url; this.listeners = new Map(); queueMicrotask(() => this.emit('open', {})); }
    addEventListener(name, fn) { if (!this.listeners.has(name)) this.listeners.set(name, []); this.listeners.get(name).push(fn); }
    emit(name, event) { for (const fn of this.listeners.get(name) ?? []) fn(event); }
    send(payload) {
      const msg = JSON.parse(payload); sent.push(msg);
      if (msg.id === 1) queueMicrotask(() => this.emit('message', { data: JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }) }));
      if (msg.id === 2) queueMicrotask(() => this.emit('message', { data: JSON.stringify({ method: 'Page.loadEventFired', params: {} }) }));
    }
    close() { this.closed = true; }
  }
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => targets });
  const cdp = await reloadViaCdp({ port: 9333, fetchImpl, WebSocketImpl: FakeWebSocket, timeoutMs: 200 });
  assert.equal(cdp.ok, true);
  assert.equal(cdp.transport, 'cdp');
  assert.equal(cdp.dispatched, true);
  assert.deepEqual(sent.map((message) => message.method), ['Page.enable', 'Page.reload']);
  assert.deepEqual(sent[1].params, { ignoreCache: true });

  let pipeCalled = false;
  const fallback = await reloadHostAssets({
    transport: 'auto', devtoolsPort: 9333, timeoutMs: 100,
    reloadCdp: async () => ({ ok: false, transport: 'cdp', dispatched: false, elapsedMs: 1, error: 'CDP unreachable' }),
    reloadPipe: async () => { pipeCalled = true; return { ok: true, transport: 'pipe', dispatched: true, elapsedMs: 2 }; },
  });
  assert.equal(fallback.ok, true);
  assert.equal(fallback.transport, 'pipe');
  assert.equal(pipeCalled, true);
  assert.match(fallback.cdpError, /CDP unreachable/);

  pipeCalled = false;
  const dispatchedOnly = await reloadHostAssets({
    transport: 'auto', devtoolsPort: 9333, timeoutMs: 100,
    reloadCdp: async () => ({ ok: false, transport: 'cdp', dispatched: true, elapsedMs: 50, error: 'timed out' }),
    reloadPipe: async () => { pipeCalled = true; return { ok: true, transport: 'pipe', dispatched: true, elapsedMs: 2 }; },
  });
  assert.equal(dispatchedOnly.transport, 'cdp');
  assert.equal(pipeCalled, false, 'must not double-reload via pipe after a dispatched CDP reload');
});

test('stopDevProcess uses the verified PID and waits for exit; dev_watch spawns stay windowless', async () => {
  let alive = true;
  const killed = [];
  const result = await stopDevProcess(7777, {
    timeoutMs: 100, killImpl: (pid) => { killed.push(pid); alive = false; },
    isAlive: () => alive, sleep: async () => {},
  });
  assert.equal(result.ok, true);
  assert.deepEqual(killed, [7777]);
  let stillAlive = true;
  const failed = await stopDevProcess(5555, { timeoutMs: 0, killImpl: () => {}, isAlive: () => stillAlive, sleep: async () => {} });
  assert.equal(failed.ok, false);
  const source = fs.readFileSync(new URL('./dev_watch.mjs', import.meta.url), 'utf8');
  assert.ok(source.includes('windowsHide: true'));
  assert.ok(source.includes('-WindowStyle'));
  assert.equal(source.includes('shell: true'), false);
  assert.ok(source.includes("'--profile', 'dev'"));
  assert.ok(source.includes('layer1.debugHostMessage'));
  const hostSource = fs.readFileSync(new URL('../assets/l1-host/host.js', import.meta.url), 'utf8');
  assert.ok(hostSource.includes("case 'newtype.dev.reload'"));
});
