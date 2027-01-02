#!/usr/bin/env node
/**
 * Real headless Edge 159 E2E: local settings -> live loopback listener -> real
 * unpacked MV3 extension service worker -> real page snapshot -> applyText ->
 * settings clear -> clean shutdown (Refs #342, #374).
 *
 * Flow: build artifacts -> startLayer1McpRuntime with a temporary settings.json
 * (webMv3BridgeUrl="" -> listening false) -> POST /api/settings with a valid
 * loopback ws:// URL -> live listener binds a free port -> launch Edge with the
 * unpacked extension -> service worker writes chrome.storage.local
 * .newtypeWebMv3BridgeUrl and reloads -> real hello -> real page snapshot ->
 * GET /api/settings and /api/status expose real listener stats ->
 * handle.webMv3Bridge.applyText updates a real DOM input and produces a delta ->
 * POST /api/settings with webMv3BridgeUrl="" stops the listener and releases
 * the port -> browser, fixture server and temp directories are cleaned up.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import net from 'node:net';
import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import { edgeVersionGateReason } from './browser-version-gate.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

function usage() {
  console.log('Usage: node runtime/scripts/web-mv3-settings-live-e2e.mjs [--browser <path>] [--extension <dir>] [--timeout-ms <n>] [--keep-temp]');
}

function parseArgs(argv) {
  const args = { timeoutMs: 45000, keepTemp: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { usage(); process.exit(0); }
    if (a === '--browser') args.browser = argv[++i] || '';
    else if (a.startsWith('--browser=')) args.browser = a.slice(10);
    else if (a === '--extension') args.extension = argv[++i] || '';
    else if (a.startsWith('--extension=')) args.extension = a.slice(12);
    else if (a === '--timeout-ms') args.timeoutMs = Number(argv[++i]);
    else if (a.startsWith('--timeout-ms=')) args.timeoutMs = Number(a.slice(13));
    else if (a === '--keep-temp') args.keepTemp = true;
    else throw new Error('unknown argument: ' + a);
  }
  if (!Number.isFinite(args.timeoutMs) || args.timeoutMs < 1000) throw new Error('invalid --timeout-ms');
  return args;
}

function firstExisting(candidates) {
  for (const candidate of candidates) if (candidate && existsSync(candidate)) return candidate;
  return '';
}

function resolveBrowser(explicit) {
  if (explicit) {
    if (!existsSync(explicit)) throw new Error('browser not found: ' + explicit);
    return explicit;
  }
  const hit = firstExisting([
    process.env.WEB_MV3_E2E_BROWSER,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  ]);
  if (!hit) throw new Error('no Edge/Chrome browser found (use --browser <path>)');
  return hit;
}

function fixtureHtml() {
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head><meta charset="utf-8"><title>Newtype MV3 E2E Fixture</title></head>',
    '<body>',
    '  <main>',
    '    <h1 id="e2e-heading">Newtype MV3 E2E Heading</h1>',
    '    <p id="e2e-paragraph">A real DOM paragraph captured through the unpacked MV3 extension.</p>',
    '    <ul><li id="e2e-item">List item one</li></ul>',
    '    <a id="e2e-link" href="/docs">Read the E2E docs</a>',
    '    <label for="e2e-note">E2E Note label</label>',
    '    <input id="e2e-note" type="text" value="initial editable value" />',
    '    <textarea id="e2e-textarea">initial textarea text</textarea>',
    '    <input id="e2e-password" type="password" value="top-secret" />',
    '    <button id="e2e-button" type="button">Submit E2E</button>',
    '  </main>',
    '</body>',
    '</html>',
  ].join('\n');
}

class CdpClient {
  constructor(wsUrl) { this.wsUrl = wsUrl; this.ws = null; this.nextId = 0; this.pending = new Map(); }
  async connect(timeoutMs = 5000) {
    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;
    await new Promise((resolveOpen, rejectOpen) => {
      const timer = setTimeout(() => rejectOpen(new Error('CDP websocket open timeout')), timeoutMs);
      ws.onopen = () => { clearTimeout(timer); resolveOpen(); };
      ws.onerror = () => { clearTimeout(timer); rejectOpen(new Error('CDP websocket error')); };
    });
    ws.onmessage = (event) => {
      let message;
      try { message = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8')); }
      catch { return; }
      if (typeof message.id !== 'number') return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error('CDP ' + pending.method + ' error: ' + JSON.stringify(message.error)));
      else pending.resolve(message.result);
    };
    ws.onclose = () => {
      for (const pending of this.pending.values()) pending.reject(new Error('CDP socket closed before ' + pending.method));
      this.pending.clear();
    };
  }
  send(method, params = {}, timeoutMs = 8000) {
    const id = ++this.nextId;
    return new Promise((resolveSend, rejectSend) => {
      const timer = setTimeout(() => { this.pending.delete(id); rejectSend(new Error('CDP ' + method + ' timed out')); }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (value) => { clearTimeout(timer); resolveSend(value); },
        reject: (error) => { clearTimeout(timer); rejectSend(error); },
      });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); rejectSend(error); }
    });
  }
  close() { try { this.ws && this.ws.close(); } catch { /* ignore */ } }
}

async function fetchTargets(debugPort) {
  try {
    const response = await fetch('http://127.0.0.1:' + debugPort + '/json/list');
    if (!response.ok) return [];
    return await response.json();
  } catch { return []; }
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  for (;;) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) { lastError = error; }
    if (Date.now() >= deadline) throw new Error('timeout waiting for ' + label + (lastError ? ' (' + lastError.message + ')' : ''));
    await sleep(100);
  }
}

async function waitForTarget(debugPort, predicate, timeoutMs, label) {
  let last = [];
  try {
    return await waitFor(async () => {
      last = await fetchTargets(debugPort);
      return last.find(predicate) || null;
    }, timeoutMs, label);
  } catch (error) {
    error.message += '; targets=' + JSON.stringify(last.map((t) => ({ type: t.type, url: t.url })));
    throw error;
  }
}

async function waitForRecord(records, fromIndex, predicate, timeoutMs, label) {
  try {
    return await waitFor(() => records.slice(fromIndex).find(predicate) || null, timeoutMs, label);
  } catch (error) {
    const seen = records.slice(fromIndex).map((r) => r.json ? (r.json.type || 'no-type') + ':' + ((r.json.message && r.json.message.kind) || (r.json.result && r.json.result.kind) || '') : 'raw');
    error.message += '; observed=' + JSON.stringify(seen);
    throw error;
  }
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error && error.code === 'EPERM'; }
}

function portReachable(host, port, timeoutMs = 800) {
  return new Promise((resolveProbe) => {
    let done = false;
    const socket = net.connect({ host, port });
    const finish = (value) => { if (done) return; done = true; clearTimeout(timer); try { socket.destroy(); } catch {} resolveProbe(value); };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
    socket.setTimeout(timeoutMs);
  });
}

function duplexPair() {
  let firstPeer = null;
  let secondPeer = null;
  const make = (getPeer) => new Duplex({
    write(chunk, _encoding, callback) { getPeer()?.push(chunk); callback(); },
    read() {},
  });
  const first = make(() => secondPeer);
  const second = make(() => firstPeer);
  firstPeer = first;
  secondPeer = second;
  return [first, second];
}

/** Minimal in-process win-layer1 RPC stand-in so the product HTTP/settings stack can start without a daemon. */
function rpcPipe(handler) {
  const [clientSide, serverSide] = duplexPair();
  let buffer = '';
  serverSide.on('data', (chunk) => {
    buffer += chunk.toString();
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const request = JSON.parse(line);
      const result = handler(request.method, request.params || {});
      serverSide.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
    }
  });
  return clientSide;
}

function minimalRpcHandler(method, params) {
  if (method === 'layer1.ai.status') return { onnxLoaded: false, asrEnabled: false, asrRunning: false, visionEnabled: false, bufferedAsrEvents: 0 };
  if (method === 'layer1.observe') return { tsMs: Date.now(), ocrWords: [], uia: [], hotkeyEvents: [], asrWordEvents: [], gazeSamples: [], visualSamples: [], inputNacks: [] };
  if (method === 'layer1.ambientTyping.setEnabled') {
    const enabled = params && params.enabled === true;
    return { enabled, armed: enabled, focusKind: null, imeComposing: false, capturing: false, bufferedChars: 0 };
  }
  if (method === 'layer1.overlayCaptureVisible.setEnabled') return { enabled: params && params.enabled === true };
  return {};
}

async function reserveFreeLoopbackPort() {
  const server = http.createServer();
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', rejectListen); resolveListen(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no ephemeral loopback port');
  const port = address.port;
  await new Promise((resolveClose) => server.close(() => resolveClose()));
  return port;
}

async function portBindable(port) {
  const server = http.createServer();
  try {
    await new Promise((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(port, '127.0.0.1', () => { server.removeListener('error', rejectListen); resolveListen(); });
    });
    return true;
  } catch {
    return false;
  } finally {
    if (server.listening) await new Promise((resolveClose) => server.close(() => resolveClose()));
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const extensionDir = resolve(args.extension || join(root, 'runtime', 'dist', 'web-mv3-extension'));
  const browserPath = resolveBrowser(args.browser);
  assert(existsSync(join(extensionDir, 'manifest.json')), 'built extension manifest missing at ' + extensionDir);
  const manifest = JSON.parse(readFileSync(join(extensionDir, 'manifest.json'), 'utf8'));
  const swFile = manifest.background && manifest.background.service_worker;
  assert(typeof swFile === 'string' && swFile.length > 0, 'manifest background.service_worker missing');
  assert(manifest.manifest_version === 3, 'manifest must be MV3');
  const runtimeMain = join(root, 'runtime', 'dist', 'src', 'index.js');
  const webRuntimeMain = join(root, 'runtime', 'dist', 'src', 'web-mv3', 'index.js');
  assert(existsSync(runtimeMain), 'runtime dist missing; run npm run build first');
  assert(existsSync(webRuntimeMain), 'web-mv3 runtime dist missing; run npm run build first');
  const coreRuntime = await import(pathToFileURL(runtimeMain).href);
  const webRuntime = await import(pathToFileURL(webRuntimeMain).href);
  const { startLayer1McpRuntime, NewtypeSettingsStore } = coreRuntime;
  const {
    validateWebMv3Manifest, listWebMv3ManifestFiles, webBlockNodeId, WEB_MV3_LOOPBACK_BRIDGE_PROTOCOL,
  } = webRuntime;
  assert(typeof startLayer1McpRuntime === 'function', 'startLayer1McpRuntime export missing from dist');
  assert(typeof NewtypeSettingsStore === 'function', 'NewtypeSettingsStore export missing from dist');
  const validated = validateWebMv3Manifest(manifest);
  for (const file of listWebMv3ManifestFiles(validated)) assert(existsSync(join(extensionDir, file)), 'extension missing referenced file: ' + file);

  const settingsDir = mkdtempSync(join(tmpdir(), 'newtype-web-mv3-settings-live-e2e-settings-'));
  const settingsFilePath = join(settingsDir, 'settings.json');
  const profileDir = mkdtempSync(join(tmpdir(), 'newtype-web-mv3-settings-live-e2e-edge-'));
  const settingsStore = new NewtypeSettingsStore({ filePath: settingsFilePath, env: {} });

  const pageHtml = fixtureHtml();
  const fixtureServer = http.createServer((req, res) => {
    const pathName = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathName === '/' || pathName === '/e2e') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(pageHtml);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });
  await new Promise((resolveListen, rejectListen) => {
    fixtureServer.once('error', rejectListen);
    fixtureServer.listen(0, '127.0.0.1', resolveListen);
  });
  const fixtureAddress = fixtureServer.address();
  if (!fixtureAddress || typeof fixtureAddress === 'string') throw new Error('fixture HTTP server has no port');
  const fixturePort = fixtureAddress.port;
  const pageUrl = 'http://127.0.0.1:' + fixturePort + '/e2e';

  const browserArgs = [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-default-apps',
    '--no-pings', '--remote-allow-origins=*', '--user-data-dir=' + profileDir,
    '--remote-debugging-port=0', '--disable-extensions-except=' + extensionDir,
    '--load-extension=' + extensionDir, '--window-size=1280,800', pageUrl,
  ];

  let handle = null;
  const transportPipes = [];
  let browser = null;
  let browserStderr = '';
  let debugPort = 0;
  const cdpClients = [];
  let summary = null;
  let failure = null;
  let cleanup = null;
  let extensionId = null;
  let swUrl = '';
  let browserProduct = 'unknown';
  let bridgePort = 0;
  let bridgeUrl = '';
  let bridgeBeforeClear = null;

  try {
    handle = await startLayer1McpRuntime({
      transport: 'http', host: '127.0.0.1', port: 0, pollMs: 60_000,
      settingsStore, gazeSidecarEnabled: false,
      webMv3BridgeLayout: { hwnd: 4242, clientWidth: 1280, clientHeight: 800 },
      client: {
        connectTransport: () => { const pipe = rpcPipe(minimalRpcHandler); transportPipes.push(pipe); return pipe; },
        timeoutMs: 500,
      },
    });
    const base = new URL(handle.url).origin;
    const getJson = async (pathName) => {
      const response = await fetch(base + pathName, { cache: 'no-store' });
      assert.equal(response.status, 200, 'GET ' + pathName + ' HTTP ' + response.status);
      return response.json();
    };
    const postSettings = async (patch) => {
      const response = await fetch(base + '/api/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: base },
        body: JSON.stringify(patch),
      });
      return { status: response.status, body: await response.json() };
    };

    // 1. Temporary settings.json defaults to an empty bridge URL and no listener.
    const initial = await getJson('/api/settings');
    assert.equal(initial.settings.webMv3BridgeUrl, '');
    assert.equal(initial.webMv3Bridge.listening, false);
    assert.equal(initial.webMv3Bridge.url, null);
    assert.equal(initial.webMv3Bridge.activeConnections, 0);
    assert.equal(initial.webMv3Bridge.snapshotCount, 0);
    assert.equal(initial.webMv3Bridge.deltaCount, 0);
    assert.equal(initial.webMv3Bridge.lastError, null);
    assert.equal(initial.status.webMv3Bridge.listening, false);
    assert.equal(handle.webMv3Bridge, null, 'no listener should exist before the URL is configured');
    const initialStatus = await getJson('/api/status');
    assert.equal(initialStatus.webMv3Bridge.listening, false);

    // 2. Save a valid loopback URL via the real settings HTTP API: live-applied and actually bound.
    bridgePort = await reserveFreeLoopbackPort();
    bridgeUrl = 'ws://127.0.0.1:' + bridgePort + '/bridge';
    const enable = await postSettings({ webMv3BridgeUrl: bridgeUrl });
    assert.equal(enable.status, 200, 'valid bridge URL must save: ' + JSON.stringify(enable.body));
    const enabled = enable.body;
    assert.equal(enabled.settings.webMv3BridgeUrl, bridgeUrl);
    assert.equal(enabled.appliedLive.includes('webMv3BridgeUrl'), true, 'webMv3BridgeUrl must be live-applied');
    assert.equal(enabled.restartRequiredFields.includes('webMv3BridgeUrl'), false);
    assert.equal(enabled.webMv3Bridge.listening, true);
    assert.equal(enabled.webMv3Bridge.url, bridgeUrl);
    assert.equal(enabled.webMv3Bridge.activeConnections, 0);
    assert.equal(enabled.webMv3Bridge.snapshotCount, 0);
    assert.equal(enabled.webMv3Bridge.deltaCount, 0);
    assert.equal(enabled.webMv3Bridge.lastError, null);
    assert.ok(handle.webMv3Bridge, 'runtime must expose the live bridge after POST');
    assert.equal(handle.webMv3Bridge.stats().listening, true);
    await waitFor(() => portReachable('127.0.0.1', bridgePort), args.timeoutMs, 'bound loopback bridge port');
    assert.equal(existsSync(settingsFilePath), true, 'settings.json must be persisted');
    console.log('settings enable: ' + JSON.stringify({ bridgeUrl, appliedLive: enabled.appliedLive, listening: enabled.webMv3Bridge.listening }));

    // 3. Launch real headless Edge with the built unpacked MV3 extension.
    browser = spawn(browserPath, browserArgs, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    browser.stderr.on('data', (chunk) => {
      browserStderr += chunk.toString();
      if (browserStderr.length > 16000) browserStderr = browserStderr.slice(-16000);
    });
    const portFile = join(profileDir, 'DevToolsActivePort');
    await waitFor(() => {
      if (browser.exitCode !== null) throw new Error('browser exited unexpectedly (code ' + browser.exitCode + '): ' + browserStderr.slice(-1000));
      if (!existsSync(portFile)) return false;
      const lines = readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
      if (lines.length < 2 || !/^[0-9]+$/.test(lines[0])) return false;
      debugPort = Number(lines[0]);
      return true;
    }, args.timeoutMs, 'DevToolsActivePort');
    await waitForTarget(debugPort, (t) => t.type === 'page' && typeof t.url === 'string' && t.url.startsWith('http://127.0.0.1:' + fixturePort), args.timeoutMs, 'fixture page target');
    const swTarget = await waitForTarget(debugPort, (t) => t.type === 'service_worker' && typeof t.url === 'string' && t.url.endsWith('/' + swFile), 15000, 'MV3 service_worker target ' + swFile);
    extensionId = /^chrome-extension:\/\/([^/]+)\//.exec(swTarget.url)?.[1] || null;
    swUrl = swTarget.url;
    assert(extensionId, 'could not parse extension id from ' + swTarget.url);
    const swCdp = new CdpClient(swTarget.webSocketDebuggerUrl);
    await swCdp.connect();
    cdpClients.push(swCdp);
    await waitFor(async () => {
      const ready = await swCdp.send('Runtime.evaluate', { expression: 'typeof chrome === "object" && !!(chrome && chrome.runtime && chrome.runtime.id)', returnByValue: true });
      return !!(ready.result && ready.result.value === true);
    }, 15000, 'chrome APIs in MV3 service-worker context');
    const setStorage = await swCdp.send('Runtime.evaluate', {
      expression: '(async () => { await new Promise((resolve, reject) => { chrome.storage.local.set({ newtypeWebMv3BridgeUrl: ' + JSON.stringify(bridgeUrl) + ' }, () => { if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message)); else resolve(); }); }); ' + 'const stored = await chrome.storage.local.get("newtypeWebMv3BridgeUrl"); ' + 'return { id: chrome.runtime.id, bridgeUrl: stored.newtypeWebMv3BridgeUrl }; })()',
      awaitPromise: true, returnByValue: true,
    });
    if (setStorage.exceptionDetails) throw new Error('chrome.storage.local.set failed: ' + JSON.stringify(setStorage.exceptionDetails));
    const stored = setStorage.result && setStorage.result.value;
    assert(stored && stored.bridgeUrl === bridgeUrl, 'storage write did not stick: ' + JSON.stringify(stored));
    await sleep(120);
    await swCdp.send('Runtime.evaluate', { expression: 'setTimeout(() => chrome.runtime.reload(), 80); "reload-scheduled"', returnByValue: true });
    swCdp.close();

    await waitFor(() => handle.webMv3Bridge && handle.webMv3Bridge.stats().helloCount >= 1, args.timeoutMs, 'real production bridge hello after extension reload');
    const helloStats = handle.webMv3Bridge.stats();
    assert.equal(helloStats.lastHello && helloStats.lastHello.protocol, 'newtype.web-mv3');
    assert.equal(helloStats.lastHello && helloStats.lastHello.version, 1);
    console.log('real Edge hello: ' + JSON.stringify(helloStats.lastHello));

    const pageAfter = await waitForTarget(debugPort, (t) => t.type === 'page' && t.url === pageUrl, 10000, 'fixture page after extension reload');
    const pageCdp = new CdpClient(pageAfter.webSocketDebuggerUrl);
    await pageCdp.connect();
    cdpClients.push(pageCdp);
    try {
      const versionInfo = await pageCdp.send('Browser.getVersion', {});
      if (versionInfo && typeof versionInfo.product === 'string') browserProduct = versionInfo.product;
    } catch { /* keep unknown */ }
    const versionGateReason = edgeVersionGateReason(browserProduct);
    if (versionGateReason) throw new Error('supported real Edge required: ' + versionGateReason);
    const evaluate = async (expression) => {
      const r = await pageCdp.send('Runtime.evaluate', { expression, returnByValue: true });
      if (r.exceptionDetails) throw new Error('page evaluation failed: ' + JSON.stringify(r.exceptionDetails));
      return r.result ? r.result.value : undefined;
    };
    await pageCdp.send('Page.reload', { ignoreCache: true });
    await waitFor(() => {
      const s = handle.webMv3Bridge && handle.webMv3Bridge.bridge.snapshot;
      return !!handle.webMv3Bridge && handle.webMv3Bridge.stats().snapshotCount >= 1 && !!s && s.url === pageUrl
        && s.blocks.some((b) => b.selector === '#e2e-note' && b.editable === true);
    }, args.timeoutMs, 'real WebPageSnapshot ingest through the settings-live bridge');
    const loopbackBridge = handle.webMv3Bridge;
    assert.ok(loopbackBridge, 'settings-live bridge missing after snapshot');
    const snapshot = loopbackBridge.bridge.snapshot;
    assert(snapshot && snapshot.protocol === 'newtype.web-mv3' && snapshot.version === 1, 'bad snapshot protocol');
    assert.equal(snapshot.url, pageUrl);
    assert.equal(snapshot.title, 'Newtype MV3 E2E Fixture');
    assert(Array.isArray(snapshot.blocks) && snapshot.blocks.length >= 6, 'expected real DOM blocks, got ' + snapshot.blocks.length);
    const editable = snapshot.blocks.find((b) => b.tagName === 'input' && b.selector === '#e2e-note');
    assert(editable && editable.editable === true && editable.text === 'initial editable value', 'editable input block not captured: ' + JSON.stringify(editable));
    console.log('real page snapshot: ' + JSON.stringify({ documentKey: snapshot.documentKey, epoch: snapshot.epoch, blocks: snapshot.blocks.length, title: snapshot.title }));

    // 4. The settings and legacy status APIs expose the real live stats.
    const statsAfterSnapshot = await waitFor(async () => {
      const current = await getJson('/api/settings');
      const b = current.webMv3Bridge;
      return b && b.listening === true && b.url === bridgeUrl && b.activeConnections === 1
        && b.snapshotCount >= 1 && b.lastError === null ? current : null;
    }, args.timeoutMs, 'settings API live snapshot stats');
    const liveStats = statsAfterSnapshot.webMv3Bridge;
    assert.equal(liveStats.listening, true);
    assert.equal(liveStats.url, bridgeUrl);
    assert.equal(liveStats.activeConnections, 1);
    assert(liveStats.snapshotCount >= 1);
    assert.equal(liveStats.lastError, null);
    assert.equal(statsAfterSnapshot.status.webMv3Bridge.activeConnections, 1);
    assert.equal(statsAfterSnapshot.status.webMv3Bridge.snapshotCount, liveStats.snapshotCount);
    const legacyStatus = await getJson('/api/status');
    assert.equal(legacyStatus.webMv3Bridge.listening, true);
    assert.equal(legacyStatus.webMv3Bridge.url, bridgeUrl);
    assert.equal(legacyStatus.webMv3Bridge.activeConnections, 1);
    assert.equal(legacyStatus.webMv3Bridge.snapshotCount, liveStats.snapshotCount);
    assert.equal(legacyStatus.webMv3Bridge.lastError, null);

    // 5. applyText through the settings-live listener updates real DOM input and yields a real delta.
    const beforeValue = await evaluate('document.getElementById("e2e-note").value');
    assert.equal(beforeValue, 'initial editable value', 'pre-apply DOM input value mismatch');
    const targetRef = { nodeId: webBlockNodeId(snapshot.documentKey, editable.ref), expectedEpoch: snapshot.epoch };
    const updatedValue = 'updated editable value from settings-live E2E';
    const applyStartedAt = performance.now();
    const result = await loopbackBridge.applyText(targetRef, updatedValue, { timeoutMs: args.timeoutMs });
    const applyMs = performance.now() - applyStartedAt;
    assert.equal(result.kind, 'applyTextResult');
    assert.equal(result.ok, true, 'applyText commandResult was not ok: ' + JSON.stringify(result));
    assert.equal(result.protocol, 'newtype.web-mv3');
    assert.equal(result.version, 1);
    assert.match(result.requestId, /^web-mv3-cmd-[0-9]+$/, 'validated requestId missing');
    const afterValue = await evaluate('document.getElementById("e2e-note").value');
    assert.equal(afterValue, updatedValue, 'real DOM input value did not update through settings-live listener');
    await waitFor(() => {
      const s = loopbackBridge.bridge.snapshot;
      return !!s && s.blocks.some((b) => b.selector === '#e2e-note' && b.text === updatedValue)
        && loopbackBridge.stats().deltaCount >= 1;
    }, args.timeoutMs, 'applyText delta ingest through the settings-live bridge');
    const afterApplyStats = loopbackBridge.stats();
    assert.equal(afterApplyStats.commandCount, 1);
    assert.equal(afterApplyStats.commandResultCount, 1);
    assert.equal(afterApplyStats.pendingCommands, 0);
    assert.equal(afterApplyStats.lastError, null, 'unexpected bridge error: ' + afterApplyStats.lastError);
    const afterApplySettings = await getJson('/api/settings');
    assert.equal(afterApplySettings.webMv3Bridge.deltaCount >= 1, true);
    assert.equal(afterApplySettings.webMv3Bridge.snapshotCount, liveStats.snapshotCount);
    assert.equal(afterApplySettings.webMv3Bridge.activeConnections, 1);
    assert.equal(afterApplySettings.webMv3Bridge.lastError, null);
    const afterApplyStatus = await getJson('/api/status');
    assert.equal(afterApplyStatus.webMv3Bridge.deltaCount, afterApplySettings.webMv3Bridge.deltaCount);

    // 6. Clear the setting: live listener stops, WS drops, port is released immediately.
    bridgeBeforeClear = loopbackBridge;
    const clear = await postSettings({ webMv3BridgeUrl: '' });
    assert.equal(clear.status, 200);
    const cleared = clear.body;
    assert.equal(cleared.settings.webMv3BridgeUrl, '');
    assert.equal(cleared.appliedLive.includes('webMv3BridgeUrl'), true, 'clear must be live-applied');
    assert.equal(cleared.restartRequiredFields.includes('webMv3BridgeUrl'), false);
    assert.equal(cleared.webMv3Bridge.listening, false);
    assert.equal(cleared.webMv3Bridge.url, null);
    assert.equal(cleared.webMv3Bridge.activeConnections, 0);
    assert.equal(cleared.webMv3Bridge.snapshotCount, 0);
    assert.equal(cleared.webMv3Bridge.deltaCount, 0);
    assert.equal(cleared.webMv3Bridge.lastError, null);
    assert.equal(handle.webMv3Bridge, null, 'runtime bridge handle must be cleared after disabling');
    assert.equal(bridgeBeforeClear.stats().listening, false, 'old listener must stop listening');
    assert.equal(bridgeBeforeClear.stats().activeConnections, 0, 'WS connections must drop after clearing');
    assert.equal(await portReachable('127.0.0.1', bridgePort), false, 'cleared listener port must not accept connections');
    assert.equal(await portBindable(bridgePort), true, 'cleared listener port must be immediately bindable');
    const afterClearSettings = await getJson('/api/settings');
    assert.equal(afterClearSettings.webMv3Bridge.listening, false);
    assert.equal(afterClearSettings.webMv3Bridge.url, null);
    const afterClearStatus = await getJson('/api/status');
    assert.equal(afterClearStatus.webMv3Bridge.listening, false);
    console.log('settings clear: ' + JSON.stringify({ listening: cleared.webMv3Bridge.listening, activeConnections: cleared.webMv3Bridge.activeConnections, portBindable: true }));

    summary = {
      ok: true,
      browser: browserPath, browserProduct, extensionDir, extensionId, serviceWorkerUrl: swUrl, bridgeUrl,
      protocol: { name: 'newtype.web-mv3', version: 1, loopbackBridge: WEB_MV3_LOOPBACK_BRIDGE_PROTOCOL },
      settings: {
        filePath: settingsFilePath,
        initialUrl: initial.settings.webMv3BridgeUrl,
        initialListening: initial.webMv3Bridge.listening,
        enabledApplyLive: enabled.appliedLive,
        enabledRestartRequired: enabled.restartRequiredFields,
        clearedApplyLive: cleared.appliedLive,
        clearedRestartRequired: cleared.restartRequiredFields,
      },
      hello: { count: helloStats.helloCount, protocol: helloStats.lastHello && helloStats.lastHello.protocol, version: helloStats.lastHello && helloStats.lastHello.version },
      snapshot: {
        tabId: snapshot.tabId, documentKey: snapshot.documentKey, epoch: snapshot.epoch, blocks: snapshot.blocks.length,
        url: snapshot.url, title: snapshot.title, viewport: snapshot.viewport, editableRef: editable.ref,
      },
      liveStats: { afterSnapshot: liveStats, afterApply: afterApplySettings.webMv3Bridge, afterClear: afterClearSettings.webMv3Bridge, legacyAfterSnapshot: legacyStatus.webMv3Bridge },
      applyText: {
        requestId: result.requestId, ok: result.ok, protocol: result.protocol, version: result.version,
        beforeValue, afterValue, applyMs: Number(applyMs.toFixed(2)), commandCount: afterApplyStats.commandCount,
        commandResultCount: afterApplyStats.commandResultCount, deltaCount: afterApplyStats.deltaCount,
      },
    };
    console.log('real DOM input after applyText: ' + afterValue);
  } catch (error) {
    failure = error;
  } finally {
    for (const client of cdpClients) client.close();
    let browserExited = !browser || !pidAlive(browser.pid);
    if (browser && !browserExited) {
      spawnSync('taskkill', ['/PID', String(browser.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      const exitDeadline = Date.now() + 6000;
      while (Date.now() < exitDeadline && pidAlive(browser.pid)) await sleep(100);
      browserExited = !pidAlive(browser.pid);
    }
    await sleep(250);
    const activeConnectionsBeforeClose = handle && handle.webMv3Bridge ? handle.webMv3Bridge.stats().activeConnections : 0;
    let runtimeCloseError = null;
    try { if (handle) await handle.close(); } catch (error) { runtimeCloseError = error; }
    for (const pipe of transportPipes) { try { pipe.destroy(); } catch { /* ignore */ } }
    await new Promise((resolveClose) => {
      const timer = setTimeout(resolveClose, 1500);
      fixtureServer.close(() => { clearTimeout(timer); resolveClose(); });
      if (typeof fixtureServer.closeAllConnections === 'function') fixtureServer.closeAllConnections();
    });
    let profileRemoved = false;
    let settingsDirRemoved = false;
    const fixtureServerClosed = !fixtureServer.listening;
    if (!args.keepTemp) {
      for (let attempt = 0; attempt < 20 && existsSync(profileDir); attempt += 1) {
        try { rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* retry */ }
        if (existsSync(profileDir)) await sleep(250);
      }
      profileRemoved = !existsSync(profileDir);
      for (let attempt = 0; attempt < 20 && existsSync(settingsDir); attempt += 1) {
        try { rmSync(settingsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* retry */ }
        if (existsSync(settingsDir)) await sleep(250);
      }
      settingsDirRemoved = !existsSync(settingsDir);
    }
    let portReleased = bridgePort > 0 ? !(await portReachable('127.0.0.1', bridgePort)) : false;
    cleanup = {
      browserExited, profileRemoved, settingsDirRemoved, tempKept: args.keepTemp, fixtureServerClosed,
      bridgePort, portReleased, listeningAfterClose: handle && handle.webMv3Bridge ? handle.webMv3Bridge.stats().listening : false,
      activeConnectionsBeforeClose, runtimeCloseError: runtimeCloseError ? String(runtimeCloseError) : null,
    };
    if (summary) summary.cleanup = cleanup;
  }

  console.log('cleanup: ' + JSON.stringify(cleanup));
  if (summary) console.log('WEB_MV3_SETTINGS_LIVE_E2E_RESULT=' + JSON.stringify(summary));
  if (failure) throw failure;
  assert.equal(cleanup.browserExited, true, 'browser must exit');
  if (!args.keepTemp) {
    assert.equal(cleanup.profileRemoved, true, 'temporary browser profile must be removed');
    assert.equal(cleanup.settingsDirRemoved, true, 'temporary settings directory must be removed');
  }
  assert.equal(cleanup.fixtureServerClosed, true, 'fixture HTTP server must be closed');
  assert.equal(cleanup.portReleased, true, 'bridge port must remain released after cleanup');
  assert.equal(cleanup.listeningAfterClose, false, 'runtime listener must be stopped after cleanup');
  if (cleanup.runtimeCloseError !== null) throw new Error('runtime close failed: ' + cleanup.runtimeCloseError);
}

main().catch((error) => {
  console.error('WEB_MV3_LOOPBACK_WS_E2E_FAILED: ' + (error && error.stack ? error.stack : String(error)));
  process.exitCode = 1;
});
