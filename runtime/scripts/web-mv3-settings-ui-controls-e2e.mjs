#!/usr/bin/env node
/**
 * Real headless Edge 159 /settings UI controls and inline-validation E2E (Refs #342, #374).
 *
 * Uses startLayer1McpRuntime with a temporary settings.json, loads the real /settings
 * page via HTTP, fills webMv3BridgeUrl through the UI, checks the inline false-URL
 * error and fail-closed state, saves a valid loopback ws:// URL, attaches the real
 * unpacked MV3 service worker to obtain live activeConnections/snapshotCount status,
 * verifies the default-enabled focus proxy, opts out through /settings and checks the
 * persisted false survives reload plus a fresh launch-env probe with inherited env=1,
 * then re-enables through /settings, persists true and reloads again.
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
  console.log('Usage: node runtime/scripts/web-mv3-settings-ui-controls-e2e.mjs [--browser <path>] [--extension <dir>] [--timeout-ms <n>] [--keep-temp]');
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

function focusProxyLaunchProbe(settingsDir, focusEnv, bareEnv) {
  const env = { ...process.env, NEWTYPE_DATA_DIR: settingsDir };
  if (focusEnv === undefined) delete env.NEWTYPE_TSF_FOCUS_PROXY; else env.NEWTYPE_TSF_FOCUS_PROXY = focusEnv;
  if (bareEnv === undefined) delete env.NEWTYPE_TSF_FOCUS_PROXY_BARE; else env.NEWTYPE_TSF_FOCUS_PROXY_BARE = bareEnv;
  const probe = spawnSync(process.execPath, [join(root, 'runtime', 'scripts', 'native-layer1-launch-env.mjs')], { encoding: 'utf8', env, windowsHide: true });
  if (probe.status !== 0) throw new Error('native-layer1-launch-env probe failed: ' + (probe.stderr || ''));
  return probe.stdout.trim();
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
  constructor(wsUrl) { this.wsUrl = wsUrl; this.ws = null; this.nextId = 0; this.pending = new Map(); this.onEvent = null; }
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
      if (typeof message.id !== 'number') { if (typeof this.onEvent === 'function') this.onEvent(message); return; }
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

function settingsUiAudit() {
  const urlEl = document.getElementById('webMv3BridgeUrl');
  const focusEl = document.getElementById('spatialInkEditFocusProxy');
  const saveEl = document.getElementById('save-state');
  const statusEl = document.getElementById('web-mv3-bridge-status');
  const labelUrl = document.querySelector('label[for="webMv3BridgeUrl"]');
  const labelFocus = document.querySelector('label[for="spatialInkEditFocusProxy"]');
  const rectOf = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; };
  const visible = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0; };
  return {
    title: document.title,
    url: { exists: !!urlEl, visible: visible(urlEl), tag: urlEl ? urlEl.tagName : null, type: urlEl ? urlEl.type : null, dataSetting: urlEl ? urlEl.getAttribute('data-setting') : null, value: urlEl ? urlEl.value : null, disabled: !!(urlEl && urlEl.disabled), rect: rectOf(urlEl), label: labelUrl ? labelUrl.textContent.trim() : '' },
    focus: { exists: !!focusEl, visible: visible(focusEl), tag: focusEl ? focusEl.tagName : null, type: focusEl ? focusEl.type : null, dataSetting: focusEl ? focusEl.getAttribute('data-setting') : null, checked: !!(focusEl && focusEl.checked), disabled: !!(focusEl && focusEl.disabled), rect: rectOf(focusEl), label: labelFocus ? labelFocus.textContent.trim() : '' },
    saveText: saveEl ? saveEl.textContent : null, saveClass: saveEl ? saveEl.className : null,
    statusText: statusEl ? statusEl.textContent : null, statusRole: statusEl ? statusEl.getAttribute('role') : null,
    dialogCount: document.querySelectorAll('dialog, [role="dialog"], [role="alertdialog"]').length,
    openDialogCount: document.querySelectorAll('dialog[open]').length,
    ariaModalCount: document.querySelectorAll('[aria-modal="true"]').length,
    iframeCount: document.querySelectorAll('iframe').length,
  };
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
  assert(existsSync(runtimeMain), 'runtime dist missing; run npm --prefix runtime run build first');
  const coreRuntime = await import(pathToFileURL(runtimeMain).href);
  const { startLayer1McpRuntime, NewtypeSettingsStore } = coreRuntime;
  assert(typeof startLayer1McpRuntime === 'function', 'startLayer1McpRuntime export missing from dist');
  assert(typeof NewtypeSettingsStore === 'function', 'NewtypeSettingsStore export missing from dist');
  const webRuntime = await import(pathToFileURL(join(root, 'runtime', 'dist', 'src', 'web-mv3', 'index.js')).href);
  const validated = webRuntime.validateWebMv3Manifest(manifest);
  for (const file of webRuntime.listWebMv3ManifestFiles(validated)) assert(existsSync(join(extensionDir, file)), 'extension missing referenced file: ' + file);

  const settingsDir = mkdtempSync(join(tmpdir(), 'newtype-settings-ui-e2e-settings-'));
  const settingsFilePath = join(settingsDir, 'settings.json');
  const profileDir = mkdtempSync(join(tmpdir(), 'newtype-settings-ui-e2e-edge-'));
  const settingsStore = new NewtypeSettingsStore({ filePath: settingsFilePath, env: {} });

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
  let initialApi = null;
  let savedApi = null;
  let afterSnapshotApi = null;
  let initialUi = null;
  let invalidUi = null;
  let savedUi = null;
  let afterSnapshotUi = null;
  let afterFocusUi = null;
  let afterReenableUi = null;
  let initialLaunchProbe = '';
  let optOutLaunchProbe = '';
  let reenableLaunchProbe = '';
  let dialogEvents = [];
  let invalidFailClosed = false;
  let snapshotAfterUi = null;
  let helloStats = null;
  let snapshot = null;

  try {
    handle = await startLayer1McpRuntime({
      transport: 'http', host: '127.0.0.1', port: 0, pollMs: 60_000,
      settingsStore, gazeSidecarEnabled: false,
      webMv3BridgeLayout: { hwnd: 4242, clientWidth: 1280, clientHeight: 900 },
      client: {
        connectTransport: () => { const pipe = rpcPipe(minimalRpcHandler); transportPipes.push(pipe); return pipe; },
        timeoutMs: 500,
      },
    });
    const base = new URL(handle.url).origin;
    const settingsUrl = handle.settingsUrl || (base + '/settings');
    assert(typeof settingsUrl === 'string' && settingsUrl.startsWith(base) && settingsUrl.endsWith('/settings'), 'startLayer1McpRuntime did not expose a loopback /settings URL: ' + settingsUrl);
    const getJson = async (pathName) => {
      const response = await fetch(base + pathName, { cache: 'no-store' });
      assert.equal(response.status, 200, 'GET ' + pathName + ' HTTP ' + response.status);
      return response.json();
    };
    initialApi = await getJson('/api/settings');
    assert.equal(initialApi.settings.webMv3BridgeUrl, '');
    assert.equal(initialApi.settings.spatialInkEditFocusProxy, true);
    initialLaunchProbe = focusProxyLaunchProbe(settingsDir);
    assert.equal(initialLaunchProbe, '1', 'missing settings.json must default-enable the focus-proxy launch probe');
    assert.equal(initialApi.webMv3Bridge.listening, false);
    assert.equal(initialApi.webMv3Bridge.activeConnections, 0);
    assert.equal(initialApi.webMv3Bridge.snapshotCount, 0);
    assert.equal(handle.webMv3Bridge, null, 'initially disabled bridge must not have a listener handle');

    const browserArgs = [
      '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
      '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-default-apps',
      '--no-pings', '--remote-allow-origins=*', '--user-data-dir=' + profileDir,
      '--remote-debugging-port=0', '--disable-extensions-except=' + extensionDir,
      '--load-extension=' + extensionDir, '--window-size=1280,900', settingsUrl,
    ];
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

    const settingsOrigin = new URL(settingsUrl).origin;
    const pageTarget = await waitForTarget(debugPort, (t) => t.type === 'page' && typeof t.url === 'string' && t.url.startsWith(settingsOrigin + '/settings'), args.timeoutMs, 'actual /settings page target');
    const pageCdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await pageCdp.connect();
    cdpClients.push(pageCdp);
    pageCdp.onEvent = (message) => {
      if (message && message.method === 'Page.javascriptDialogOpening') {
        dialogEvents.push(message.params || {});
        pageCdp.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
      }
    };
    await pageCdp.send('Page.enable');
    try {
      const versionInfo = await pageCdp.send('Browser.getVersion', {});
      if (versionInfo && typeof versionInfo.product === 'string') browserProduct = versionInfo.product;
    } catch { /* keep unknown */ }
    const versionGateReason = edgeVersionGateReason(browserProduct);
    assert.equal(versionGateReason, '', versionGateReason || 'supported Edge major gate passed');
    const evaluate = async (expression) => {
      const r = await pageCdp.send('Runtime.evaluate', { expression, returnByValue: true });
      if (r.exceptionDetails) throw new Error('page evaluation failed: ' + JSON.stringify(r.exceptionDetails));
      return r.result ? r.result.value : undefined;
    };
    const readUi = async () => JSON.parse(await evaluate('JSON.stringify((' + settingsUiAudit.toString() + ')())'));
    await waitFor(async () => {
      const s = await evaluate('document.getElementById("save-state") ? document.getElementById("save-state").textContent : ""');
      return typeof s === 'string' && s.includes('设置已读取');
    }, args.timeoutMs, 'real /settings page initial settings load');

    initialUi = await readUi();
    assert.equal(initialUi.url.exists, true, 'webMv3BridgeUrl control missing');
    assert.equal(initialUi.url.visible, true, 'webMv3BridgeUrl control must be visible');
    assert.equal(initialUi.url.tag, 'INPUT');
    assert.equal(initialUi.url.type, 'url');
    assert.equal(initialUi.url.dataSetting, 'webMv3BridgeUrl');
    assert.equal(initialUi.url.value, '');
    assert.equal(initialUi.url.disabled, false);
    assert.match(initialUi.url.label, /Web MV3/);
    assert.equal(initialUi.focus.exists, true, 'spatialInkEditFocusProxy control missing');
    assert.equal(initialUi.focus.visible, true, 'spatialInkEditFocusProxy must be visible');
    assert.equal(initialUi.focus.tag, 'INPUT');
    assert.equal(initialUi.focus.type, 'checkbox');
    assert.equal(initialUi.focus.dataSetting, 'spatialInkEditFocusProxy');
    assert.equal(initialUi.focus.checked, true);
    assert.equal(initialUi.focus.disabled, false);
    assert.match(initialUi.focus.label, /Spatial Ink/);
    assert(initialUi.statusText && (initialUi.statusText.includes('未启用') || initialUi.statusText.includes('未监听')), 'initial bridge status must be honestly non-listening: ' + initialUi.statusText);
    assert.equal(initialUi.dialogCount, 0, 'settings page must have no dialog/alertdialog elements');
    assert.equal(initialUi.openDialogCount, 0);
    assert.equal(initialUi.ariaModalCount, 0);
    assert.equal(initialUi.iframeCount, 0);
    assert.equal(dialogEvents.length, 0, 'settings page must not open system JS dialogs');
    console.log('settings UI initial: ' + JSON.stringify(initialUi));

    // Invalid non-loopback URL: inline error, value reverts, no listener created.
    await evaluate('(() => { const el = document.getElementById("webMv3BridgeUrl"); el.value = "ws://0.0.0.0:9999"; el.dispatchEvent(new Event("change", { bubbles: true })); return el.value; })()');
    await waitFor(async () => {
      const s = await evaluate('document.getElementById("save-state") ? document.getElementById("save-state").textContent : ""');
      return typeof s === 'string' && s.includes('Web MV3 bridge URL 必须是 loopback ws:// 地址');
    }, 3000, 'inline non-loopback URL validation error');
    invalidUi = await readUi();
    assert.equal(invalidUi.url.value, '', 'invalid URL must revert to the saved value');
    assert(invalidUi.saveText.includes('Web MV3 bridge URL 必须是 loopback ws:// 地址'));
    assert(invalidUi.saveClass.includes('save-err'), 'inline error class must be visible: ' + invalidUi.saveClass);
    assert.equal(handle.webMv3Bridge, null, 'invalid URL must fail closed: no listener handle');
    const afterInvalid = await getJson('/api/settings');
    assert.equal(afterInvalid.settings.webMv3BridgeUrl, '');
    assert.equal(afterInvalid.webMv3Bridge.listening, false);
    invalidFailClosed = handle.webMv3Bridge === null && afterInvalid.settings.webMv3BridgeUrl === '' && afterInvalid.webMv3Bridge.listening === false;
    await sleep(200);
    assert.equal(handle.webMv3Bridge, null, 'invalid URL must remain fail-closed after the UI turn');
    assert.equal(dialogEvents.length, 0, 'invalid URL must be a visible inline error, not a system dialog');
    console.log('settings UI invalid URL: ' + JSON.stringify({ text: invalidUi.saveText, revertedValue: invalidUi.url.value, handleNull: handle.webMv3Bridge === null }));

    // Valid loopback URL via the real UI change handler: live listener binds an ephemeral loopback port.
    bridgePort = await reserveFreeLoopbackPort();
    bridgeUrl = 'ws://127.0.0.1:' + bridgePort + '/bridge';
    await evaluate('(() => { const el = document.getElementById("webMv3BridgeUrl"); el.value = ' + JSON.stringify(bridgeUrl) + '; el.dispatchEvent(new Event("change", { bubbles: true })); return el.value; })()');
    await waitFor(async () => {
      const current = await getJson('/api/settings');
      return current.settings.webMv3BridgeUrl === bridgeUrl && current.webMv3Bridge.listening === true && current.webMv3Bridge.url === bridgeUrl;
    }, args.timeoutMs, 'UI saved valid loopback URL and live listener');
    await waitFor(async () => {
      const s = await evaluate('document.getElementById("save-state") ? document.getElementById("save-state").textContent : ""');
      return typeof s === 'string' && s.includes('已保存');
    }, 3000, 'UI save success message');
    savedApi = await getJson('/api/settings');
    assert.equal(savedApi.settings.webMv3BridgeUrl, bridgeUrl);
    assert.equal(savedApi.webMv3Bridge.listening, true);
    assert.equal(savedApi.webMv3Bridge.url, bridgeUrl);
    assert.equal(savedApi.webMv3Bridge.activeConnections, 0);
    assert.equal(savedApi.webMv3Bridge.snapshotCount, 0);
    assert.equal(savedApi.webMv3Bridge.lastError, null);
    assert.equal(savedApi.appliedLive.includes('webMv3BridgeUrl'), true);
    assert.ok(handle.webMv3Bridge && handle.webMv3Bridge.stats().listening === true);
    await waitFor(() => portReachable('127.0.0.1', bridgePort), args.timeoutMs, 'bound UI-configured loopback bridge port');
    savedUi = await readUi();
    assert.equal(savedUi.url.value, bridgeUrl);
    assert(savedUi.saveText.includes('已保存'), 'UI must show saved state: ' + savedUi.saveText);
    assert(savedUi.statusText.includes('监听中'), 'UI must display listening state: ' + savedUi.statusText);
    assert(savedUi.statusText.includes('activeConnections=0'));
    assert(savedUi.statusText.includes('snapshotCount=0'));
    const persistedAfterSave = JSON.parse(readFileSync(settingsFilePath, 'utf8'));
    assert.equal(persistedAfterSave.webMv3BridgeUrl, bridgeUrl);
    console.log('settings UI valid URL: ' + JSON.stringify({ bridgeUrl, statusText: savedUi.statusText }));

    // Attach the real unpacked MV3 service worker to the UI-configured loopback listener.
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
    await waitFor(() => handle.webMv3Bridge && handle.webMv3Bridge.stats().helloCount >= 1, args.timeoutMs, 'real MV3 hello after settings UI save');
    helloStats = handle.webMv3Bridge.stats();
    assert.equal(helloStats.lastHello && helloStats.lastHello.protocol, 'newtype.web-mv3');
    assert.equal(helloStats.lastHello && helloStats.lastHello.version, 1);

    await pageCdp.send('Page.reload', { ignoreCache: true });
    await waitFor(() => {
      const bridge = handle.webMv3Bridge;
      const s = bridge && bridge.bridge ? bridge.bridge.snapshot : null;
      return !!bridge && bridge.stats().snapshotCount >= 1 && !!s && s.url === settingsUrl && s.blocks.length > 0;
    }, args.timeoutMs, 'real /settings page snapshot via MV3 service worker');
    snapshot = handle.webMv3Bridge.bridge.snapshot;
    assert(snapshot && snapshot.protocol === 'newtype.web-mv3' && snapshot.version === 1, 'bad snapshot protocol');
    assert.equal(snapshot.url, settingsUrl);
    assert(Array.isArray(snapshot.blocks) && snapshot.blocks.length > 0);
    afterSnapshotApi = await getJson('/api/settings');
    assert.equal(afterSnapshotApi.webMv3Bridge.listening, true);
    assert.equal(afterSnapshotApi.webMv3Bridge.activeConnections, 1);
    assert(afterSnapshotApi.webMv3Bridge.snapshotCount >= 1);
    assert.equal(afterSnapshotApi.webMv3Bridge.lastError, null);
    await waitFor(async () => {
      const t = await evaluate('document.getElementById("web-mv3-bridge-status") ? document.getElementById("web-mv3-bridge-status").textContent : ""');
      if (typeof t !== 'string' || !t.includes('监听中') || !t.includes('activeConnections=1')) return false;
      const match = /snapshotCount=(\d+)/.exec(t);
      return !!match && Number(match[1]) >= 1;
    }, args.timeoutMs, 'status UI shows listening, activeConnections=1, snapshotCount>=1');
    await waitFor(async () => {
      const s = await evaluate('document.getElementById("save-state") ? document.getElementById("save-state").textContent : ""');
      return typeof s === 'string' && s.includes('设置已读取');
    }, args.timeoutMs, 'settings page UI loaded after reload');
    afterSnapshotUi = await readUi();
    assert.equal(afterSnapshotUi.url.value, bridgeUrl);
    assert(afterSnapshotUi.statusText.includes('监听中'));
    assert(afterSnapshotUi.statusText.includes('activeConnections=1'));
    const snapMatch = /snapshotCount=(\d+)/.exec(afterSnapshotUi.statusText);
    assert(snapMatch && Number(snapMatch[1]) >= 1, 'snapshotCount must be displayed: ' + afterSnapshotUi.statusText);
    assert.equal(afterSnapshotUi.statusRole, 'status');
    assert.equal(afterSnapshotUi.dialogCount, 0);
    assert.equal(dialogEvents.length, 0, 'settings page must not open system JS dialogs during live status');
    console.log('settings UI live status: ' + afterSnapshotUi.statusText);

    // Explicitly opt out of the now-default focus proxy, reload, and confirm the persistent echo.
    assert.equal(afterSnapshotUi.focus.checked, true);
    await evaluate('(() => { const el = document.getElementById("spatialInkEditFocusProxy"); el.checked = false; el.dispatchEvent(new Event("change", { bubbles: true })); return el.checked; })()');
    await waitFor(async () => {
      const current = await getJson('/api/settings');
      return current.settings.spatialInkEditFocusProxy === false;
    }, args.timeoutMs, 'spatialInkEditFocusProxy opt-out saved');
    const persistedAfterToggle = JSON.parse(readFileSync(settingsFilePath, 'utf8'));
    assert.equal(persistedAfterToggle.spatialInkEditFocusProxy, false, 'focus proxy opt-out must be persisted');
    assert.equal(persistedAfterToggle.webMv3BridgeUrl, bridgeUrl);
    optOutLaunchProbe = focusProxyLaunchProbe(settingsDir, '1', '1');
    assert.equal(optOutLaunchProbe, '0', 'persisted false must win over inherited NEWTYPE_TSF_FOCUS_PROXY=1 at a fresh launch probe');
    await pageCdp.send('Page.reload', { ignoreCache: true });
    await waitFor(async () => {
      try {
        const chk = await evaluate('document.getElementById("spatialInkEditFocusProxy") ? document.getElementById("spatialInkEditFocusProxy").checked : null');
        const urlValue = await evaluate('document.getElementById("webMv3BridgeUrl") ? document.getElementById("webMv3BridgeUrl").value : null');
        const saveText = await evaluate('document.getElementById("save-state") ? document.getElementById("save-state").textContent : ""');
        return chk === false && urlValue === bridgeUrl && typeof saveText === 'string' && saveText.includes('设置已读取');
      } catch { return false; }
    }, args.timeoutMs, 'focus-proxy persisted UI echo after reload');
    afterFocusUi = await readUi();
    assert.equal(afterFocusUi.focus.checked, false, 'spatialInkEditFocusProxy must reload unchecked after opt-out');
    assert.equal(afterFocusUi.url.value, bridgeUrl);
    assert(afterFocusUi.saveText.includes('设置已读取'));
    assert.equal(afterFocusUi.dialogCount, 0);
    assert.equal(dialogEvents.length, 0, 'settings page must not open system JS dialogs through focus-proxy toggle');
    const persistedAfterReload = JSON.parse(readFileSync(settingsFilePath, 'utf8'));
    assert.equal(persistedAfterReload.spatialInkEditFocusProxy, false, 'persisted false must remain on disk after reload');
    console.log('settings UI focus-proxy after reload: ' + JSON.stringify({ checked: afterFocusUi.focus.checked, url: afterFocusUi.url.value, saveText: afterFocusUi.saveText, launchProbeWithInheritedEnv1: optOutLaunchProbe }));

    // Re-enable from the reloaded /settings UI, persist true, then reload again.
    await evaluate('(() => { const el = document.getElementById("spatialInkEditFocusProxy"); el.checked = true; el.dispatchEvent(new Event("change", { bubbles: true })); return el.checked; })()');
    await waitFor(async () => {
      const current = await getJson('/api/settings');
      return current.settings.spatialInkEditFocusProxy === true;
    }, args.timeoutMs, 'spatialInkEditFocusProxy re-enable saved');
    const persistedAfterReenable = JSON.parse(readFileSync(settingsFilePath, 'utf8'));
    assert.equal(persistedAfterReenable.spatialInkEditFocusProxy, true, 're-enabled focus proxy must be persisted');
    assert.equal(persistedAfterReenable.webMv3BridgeUrl, bridgeUrl);
    reenableLaunchProbe = focusProxyLaunchProbe(settingsDir, '0', '0');
    assert.equal(reenableLaunchProbe, '1', 'persisted true must still inject the launch flag with inherited NEWTYPE_TSF_FOCUS_PROXY=0');
    await pageCdp.send('Page.reload', { ignoreCache: true });
    await waitFor(async () => {
      try {
        const chk = await evaluate('document.getElementById("spatialInkEditFocusProxy") ? document.getElementById("spatialInkEditFocusProxy").checked : null');
        const urlValue = await evaluate('document.getElementById("webMv3BridgeUrl") ? document.getElementById("webMv3BridgeUrl").value : null');
        const saveText = await evaluate('document.getElementById("save-state") ? document.getElementById("save-state").textContent : ""');
        return chk === true && urlValue === bridgeUrl && typeof saveText === 'string' && saveText.includes('设置已读取');
      } catch { return false; }
    }, args.timeoutMs, 'focus-proxy re-enabled UI echo after reload');
    afterReenableUi = await readUi();
    assert.equal(afterReenableUi.focus.checked, true, 'spatialInkEditFocusProxy must reload checked after re-enable');
    assert.equal(afterReenableUi.url.value, bridgeUrl);
    assert.equal(afterReenableUi.dialogCount, 0);
    console.log('settings UI focus-proxy re-enabled and reloaded: ' + JSON.stringify({ checked: afterReenableUi.focus.checked, persisted: persistedAfterReenable.spatialInkEditFocusProxy, launchProbeWithInheritedEnv0: reenableLaunchProbe }));

    summary = {
      ok: true,
      browser: browserPath,
      browserProduct,
      extensionDir,
      extensionId,
      serviceWorkerUrl: swUrl,
      settingsUrl,
      settingsFilePath,
      bridgeUrl,
      ui: { initial: initialUi, invalid: invalidUi, saved: savedUi, afterSnapshot: afterSnapshotUi, afterFocusReload: afterFocusUi, dialogEventCount: dialogEvents.length },
      invalidUrl: { value: 'ws://0.0.0.0:9999', inlineError: invalidUi.saveText, revertedTo: invalidUi.url.value, handleNullAfterAttempt: invalidFailClosed },
      save: { appliedLive: savedApi.appliedLive, restartRequiredFields: savedApi.restartRequiredFields, webMv3BridgeUrl: savedApi.settings.webMv3BridgeUrl },
      live: { listening: afterSnapshotApi.webMv3Bridge.listening, activeConnections: afterSnapshotApi.webMv3Bridge.activeConnections, snapshotCount: afterSnapshotApi.webMv3Bridge.snapshotCount, statusText: afterSnapshotUi.statusText, helloCount: helloStats.helloCount },
      snapshot: { protocol: snapshot.protocol, version: snapshot.version, url: snapshot.url, blocks: snapshot.blocks.length, documentKey: snapshot.documentKey, epoch: snapshot.epoch },
      focusProxy: { before: true, initialLaunchProbe, saved: false, reloadedChecked: afterFocusUi.focus.checked, persisted: persistedAfterToggle.spatialInkEditFocusProxy, persistedAfterReload: persistedAfterReload.spatialInkEditFocusProxy, optOutLaunchProbe, reenabledChecked: afterReenableUi.focus.checked, reenabledPersisted: persistedAfterReenable.spatialInkEditFocusProxy, reenableLaunchProbe },
      reenabledUi: afterReenableUi,
    };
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
    const bridgeBeforeClose = handle ? handle.webMv3Bridge : null;
    const activeConnectionsBeforeClose = bridgeBeforeClose ? bridgeBeforeClose.stats().activeConnections : 0;
    let runtimeCloseError = null;
    try { if (handle) await handle.close(); } catch (error) { runtimeCloseError = error; }
    for (const pipe of transportPipes) { try { pipe.destroy(); } catch { /* ignore */ } }
    let profileRemoved = false;
    let settingsDirRemoved = false;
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
    const portReleased = bridgePort > 0 ? !(await portReachable('127.0.0.1', bridgePort)) : false;
    cleanup = {
      browserExited, profileRemoved, settingsDirRemoved, tempKept: args.keepTemp,
      bridgePort, portReleased,
      listeningAfterClose: bridgeBeforeClose ? bridgeBeforeClose.stats().listening : false,
      activeConnectionsAfterClose: bridgeBeforeClose ? bridgeBeforeClose.stats().activeConnections : 0,
      activeConnectionsBeforeClose, runtimeCloseError: runtimeCloseError ? String(runtimeCloseError) : null,
    };
    if (summary) summary.cleanup = cleanup;
  }

  console.log('cleanup: ' + JSON.stringify(cleanup));
  if (summary) console.log('WEB_MV3_SETTINGS_UI_E2E_RESULT=' + JSON.stringify(summary));
  if (failure) throw failure;
  assert.equal(cleanup.browserExited, true, 'browser must exit');
  if (!args.keepTemp) {
    assert.equal(cleanup.profileRemoved, true, 'temporary browser profile must be removed');
    assert.equal(cleanup.settingsDirRemoved, true, 'temporary settings directory must be removed');
  }
  assert.equal(cleanup.portReleased, true, 'settings bridge port must be released after cleanup');
  assert.equal(cleanup.listeningAfterClose, false, 'runtime loopback listener must be stopped after cleanup');
  assert.equal(cleanup.activeConnectionsAfterClose, 0, 'runtime loopback bridge must have zero active connections after cleanup');
  if (cleanup.runtimeCloseError !== null) throw new Error('runtime close failed: ' + cleanup.runtimeCloseError);
}

main().catch((error) => {
  console.error('WEB_MV3_SETTINGS_UI_E2E_FAILED: ' + (error && error.stack ? error.stack : String(error)));
  process.exitCode = 1;
});
