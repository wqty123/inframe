#!/usr/bin/env node
/**
 * Real headless Edge 159 live E2E: unpacked MV3 extension service worker <->
 * the production runtime `createWebMv3LoopbackBridge` listener (Refs #374).
 *
 * Flow: npm run build + npm run web-mv3:build artifacts -> start strict loopback
 * bridge on an ephemeral port -> launch Edge with the unpacked extension ->
 * service worker writes chrome.storage.local.newtypeWebMv3BridgeUrl and reloads
 * -> real hello -> real page snapshot -> runtime bridge.applyText -> real DOM
 * <input> value update -> validated applyTextResult commandResult -> delta.
 * Flow ends by exiting the browser, stopping the listener, proving active
 * connections are zero and the ephemeral port is released.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import net from 'node:net';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

function usage() {
  console.log('Usage: node runtime/scripts/web-mv3-e2e-smoke.mjs [--browser <path>] [--extension <dir>] [--timeout-ms <n>] [--keep-temp]');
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

function encodeWsFrame(opcode, payload) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

/** Minimal loopback WebSocket server (text frames, ping/pong, close). */
function createWsBridgeServer() {
  const records = [];
  const sockets = new Set();
  const server = http.createServer((_req, res) => {
    res.writeHead(426, { 'content-type': 'text/plain' });
    res.end('WebSocket upgrade required');
  });

  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/bridge' || !req.headers['sec-websocket-key']) { socket.destroy(); return; }
    const accept = createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    sockets.add(socket);
    const state = { buffer: Buffer.alloc(0), fragments: [], fragOpcode: null };
    const consume = () => {
      for (;;) {
        const buf = state.buffer;
        if (buf.length < 2) return;
        const b1 = buf[0];
        const b2 = buf[1];
        let length = b2 & 0x7f;
        let pos = 2;
        if (length === 126) {
          if (buf.length < 4) return;
          length = buf.readUInt16BE(2);
          pos = 4;
        } else if (length === 127) {
          if (buf.length < 10) return;
          const big = buf.readBigUInt64BE(2);
          if (big > 16n * 1024n * 1024n) { socket.destroy(); return; }
          length = Number(big);
          pos = 10;
        }
        const masked = (b2 & 0x80) !== 0;
        let mask = null;
        if (masked) {
          if (buf.length < pos + 4) return;
          mask = buf.subarray(pos, pos + 4);
          pos += 4;
        }
        if (buf.length < pos + length) return;
        const payload = Buffer.from(buf.subarray(pos, pos + length));
        state.buffer = buf.subarray(pos + length);
        if (masked) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
        const opcode = b1 & 0x0f;
        const fin = (b1 & 0x80) !== 0;
        if (opcode === 0x8) { try { socket.end(); } catch { /* ignore */ } return; }
        if (opcode === 0x9) { try { socket.write(encodeWsFrame(0xa, payload)); } catch { /* ignore */ } continue; }
        if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
          if (opcode !== 0x0) { state.fragments = []; state.fragOpcode = opcode; }
          state.fragments.push(payload);
          if (fin) {
            const whole = Buffer.concat(state.fragments);
            const kind = state.fragOpcode;
            state.fragments = [];
            state.fragOpcode = null;
            if (kind === 0x1) {
              const text = whole.toString('utf8');
              let parsed = null;
              try { parsed = JSON.parse(text); } catch { /* keep raw */ }
              records.push({ at: Date.now(), text, json: parsed });
            }
          }
        }
      }
    };
    socket.on('data', (chunk) => {
      state.buffer = Buffer.concat([state.buffer, chunk]);
      try { consume(); } catch { try { socket.destroy(); } catch { /* ignore */ } }
    });
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));
    if (head && head.length) { state.buffer = Buffer.concat([state.buffer, head]); consume(); }
  });

  return {
    records,
    get socketCount() { return sockets.size; },
    async listen() {
      await new Promise((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(0, '127.0.0.1', resolveListen);
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('WS server did not bind');
      this.port = address.port;
      return this.port;
    },
    url() { return 'ws://127.0.0.1:' + this.port + '/bridge'; },
    sendJson(value) {
      const frame = encodeWsFrame(0x1, Buffer.from(JSON.stringify(value), 'utf8'));
      let sent = 0;
      for (const socket of sockets) { try { socket.write(frame); sent += 1; } catch { /* ignore */ } }
      return sent;
    },
    async close() {
      for (const socket of sockets) { try { socket.destroy(); } catch { /* ignore */ } }
      await new Promise((resolveClose) => {
        const timer = setTimeout(resolveClose, 1500);
        server.close(() => { clearTimeout(timer); resolveClose(); });
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      });
    },
  };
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

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const extensionDir = resolve(args.extension || join(root, 'runtime', 'dist', 'web-mv3-extension'));
  const browserPath = resolveBrowser(args.browser);
  assert(existsSync(join(extensionDir, 'manifest.json')), 'built extension manifest missing at ' + extensionDir);
  const manifest = JSON.parse(readFileSync(join(extensionDir, 'manifest.json'), 'utf8'));
  const swFile = manifest.background && manifest.background.service_worker;
  assert(typeof swFile === 'string' && swFile.length > 0, 'manifest background.service_worker missing');
  assert(manifest.manifest_version === 3, 'manifest must be MV3');
  const runtimeIndex = join(root, 'runtime', 'dist', 'src', 'web-mv3', 'index.js');
  assert(existsSync(runtimeIndex), 'runtime dist missing; run npm run build first');
  const runtime = await import(pathToFileURL(runtimeIndex).href);
  const { createWebMv3LoopbackBridge, validateWebMv3Manifest, listWebMv3ManifestFiles, webBlockNodeId, WEB_MV3_LOOPBACK_BRIDGE_PROTOCOL } = runtime;
  assert(typeof createWebMv3LoopbackBridge === 'function', 'createWebMv3LoopbackBridge export missing from built web-mv3 index');
  const validated = validateWebMv3Manifest(manifest);
  for (const file of listWebMv3ManifestFiles(validated)) assert(existsSync(join(extensionDir, file)), 'extension missing referenced file: ' + file);

  const pageHtml = fixtureHtml();
  const httpServer = http.createServer((req, res) => {
    const pathName = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathName === '/' || pathName === '/e2e') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(pageHtml);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });
  await new Promise((resolveListen, rejectListen) => { httpServer.once('error', rejectListen); httpServer.listen(0, '127.0.0.1', resolveListen); });
  const httpPort = httpServer.address().port;
  const pageUrl = 'http://127.0.0.1:' + httpPort + '/e2e';
  const loopback = createWebMv3LoopbackBridge({ layout: { hwnd: 4242, clientWidth: 1280, clientHeight: 800 }, host: '127.0.0.1', port: 0, commandTimeoutMs: args.timeoutMs });
  let bridgeAddress = null; let bridgeUrl = '';
  const profileDir = mkdtempSync(join(tmpdir(), 'newtype-web-mv3-loopback-live-e2e-'));
  const browserArgs = ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-default-apps', '--no-pings', '--remote-allow-origins=*', '--user-data-dir=' + profileDir, '--remote-debugging-port=0', '--disable-extensions-except=' + extensionDir, '--load-extension=' + extensionDir, '--window-size=1280,800', pageUrl];
  let browser = null; let browserStderr = ''; let debugPort = 0; const cdpClients = [];
  let summary = null; let failure = null; let cleanup = null; let extensionId = null; let swUrl = ''; let browserProduct = 'unknown';

  try {
    bridgeAddress = await loopback.start(); bridgeUrl = bridgeAddress.url;
    console.log('bridge url: ' + bridgeUrl);
    assert.equal(loopback.stats().listening, true, 'loopback bridge must be listening');
    browser = spawn(browserPath, browserArgs, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    browser.stderr.on('data', (chunk) => { browserStderr += chunk.toString(); if (browserStderr.length > 16000) browserStderr = browserStderr.slice(-16000); });
    const portFile = join(profileDir, 'DevToolsActivePort');
    await waitFor(() => {
      if (browser.exitCode !== null) throw new Error('browser exited unexpectedly (code ' + browser.exitCode + '): ' + browserStderr.slice(-1000));
      if (!existsSync(portFile)) return false;
      const lines = readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
      if (lines.length < 2 || !/^[0-9]+$/.test(lines[0])) return false;
      debugPort = Number(lines[0]); return true;
    }, args.timeoutMs, 'DevToolsActivePort');
    await waitForTarget(debugPort, (t) => t.type === 'page' && typeof t.url === 'string' && t.url.startsWith('http://127.0.0.1:' + httpPort), args.timeoutMs, 'fixture page target');
    const swTarget = await waitForTarget(debugPort, (t) => t.type === 'service_worker' && typeof t.url === 'string' && t.url.endsWith('/' + swFile), 15000, 'MV3 service_worker target ' + swFile);
    extensionId = /^chrome-extension:\/\/([^/]+)\//.exec(swTarget.url)?.[1] || null; swUrl = swTarget.url;
    assert(extensionId, 'could not parse extension id from ' + swTarget.url);
    const swCdp = new CdpClient(swTarget.webSocketDebuggerUrl); await swCdp.connect(); cdpClients.push(swCdp);
    await waitFor(async () => {
      const ready = await swCdp.send('Runtime.evaluate', { expression: 'typeof chrome === "object" && !!(chrome && chrome.runtime && chrome.runtime.id)', returnByValue: true });
      return !!(ready.result && ready.result.value === true);
    }, 15000, 'chrome APIs in MV3 service-worker context');
    const setStorage = await swCdp.send('Runtime.evaluate', {
      expression: '(async () => { await new Promise((resolve, reject) => { chrome.storage.local.set({ newtypeWebMv3BridgeUrl: ' + JSON.stringify(bridgeUrl) + ' }, () => { if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message)); else resolve(); }); }); ' + 'const stored = await chrome.storage.local.get("newtypeWebMv3BridgeUrl"); ' + 'return { id: chrome.runtime.id, bridgeUrl: stored.newtypeWebMv3BridgeUrl }; })()',
      awaitPromise: true, returnByValue: true,
    });
    if (setStorage.exceptionDetails) throw new Error('chrome.storage.local.set failed: ' + JSON.stringify(setStorage.exceptionDetails));
    const stored = setStorage.result && setStorage.result.value; assert(stored && stored.bridgeUrl === bridgeUrl, 'storage write did not stick: ' + JSON.stringify(stored));
    await sleep(120);
    await swCdp.send('Runtime.evaluate', { expression: 'setTimeout(() => chrome.runtime.reload(), 80); "reload-scheduled"', returnByValue: true });
    swCdp.close();
    await waitFor(() => loopback.stats().helloCount >= 1, args.timeoutMs, 'production bridge hello after extension reload');
    const helloStats = loopback.stats();
    assert.equal(helloStats.lastHello && helloStats.lastHello.protocol, 'newtype.web-mv3');
    assert.equal(helloStats.lastHello && helloStats.lastHello.version, 1);
    console.log('bridge hello: ' + JSON.stringify(helloStats.lastHello));
    const pageAfter = await waitForTarget(debugPort, (t) => t.type === 'page' && t.url === pageUrl, 10000, 'fixture page after reload');
    const pageCdp = new CdpClient(pageAfter.webSocketDebuggerUrl); await pageCdp.connect(); cdpClients.push(pageCdp);
    try { const versionInfo = await pageCdp.send('Browser.getVersion', {}); if (versionInfo && typeof versionInfo.product === 'string') browserProduct = versionInfo.product; } catch {}
    const evaluate = async (expression) => { const r = await pageCdp.send('Runtime.evaluate', { expression, returnByValue: true }); if (r.exceptionDetails) throw new Error('page evaluation failed: ' + JSON.stringify(r.exceptionDetails)); return r.result ? r.result.value : undefined; };
    await pageCdp.send('Page.reload', { ignoreCache: true });
    await waitFor(() => {
      const s = loopback.bridge.snapshot;
      return loopback.stats().snapshotCount >= 1 && !!s && s.url === pageUrl && s.blocks.some((b) => b.selector === '#e2e-note' && b.editable === true);
    }, args.timeoutMs, 'real WebPageSnapshot ingest through production bridge');
    const snapshot = loopback.bridge.snapshot;
    assert(snapshot && snapshot.protocol === 'newtype.web-mv3' && snapshot.version === 1, 'bad snapshot protocol');
    assert.equal(snapshot.url, pageUrl);
    assert.equal(snapshot.title, 'Newtype MV3 E2E Fixture');
    assert(Array.isArray(snapshot.blocks) && snapshot.blocks.length >= 6, 'expected real DOM blocks, got ' + snapshot.blocks.length);
    const editable = snapshot.blocks.find((b) => b.tagName === 'input' && b.selector === '#e2e-note');
    assert(editable && editable.editable === true && editable.text === 'initial editable value', 'editable input block not captured: ' + JSON.stringify(editable));
    console.log('snapshot ingest: ' + JSON.stringify({ documentKey: snapshot.documentKey, epoch: snapshot.epoch, blocks: snapshot.blocks.length, title: snapshot.title, viewport: snapshot.viewport }));
    const beforeValue = await evaluate('document.getElementById("e2e-note").value');
    assert.equal(beforeValue, 'initial editable value', 'pre-apply DOM input value mismatch');
    const targetRef = { nodeId: webBlockNodeId(snapshot.documentKey, editable.ref), expectedEpoch: snapshot.epoch };
    const applyStartedAt = performance.now();
    const result = await loopback.applyText(targetRef, 'updated editable value from loopback live E2E', { timeoutMs: args.timeoutMs });
    const applyMs = performance.now() - applyStartedAt;
    assert.equal(result.kind, 'applyTextResult');
    assert.equal(result.ok, true, 'applyText commandResult was not ok: ' + JSON.stringify(result));
    assert.equal(result.protocol, 'newtype.web-mv3'); assert.equal(result.version, 1);
    assert.match(result.requestId, /^web-mv3-cmd-[0-9]+$/, 'validated requestId missing');
    const afterValue = await evaluate('document.getElementById("e2e-note").value');
    assert.equal(afterValue, 'updated editable value from loopback live E2E', 'real DOM input value did not update');
    await waitFor(() => {
      const s = loopback.bridge.snapshot;
      return !!s && s.blocks.some((b) => b.selector === '#e2e-note' && b.text === 'updated editable value from loopback live E2E') && loopback.stats().deltaCount >= 1;
    }, args.timeoutMs, 'applyText delta ingest through production bridge');
    const afterStats = loopback.stats();
    assert.equal(afterStats.commandCount, 1); assert.equal(afterStats.commandResultCount, 1); assert.equal(afterStats.pendingCommands, 0);
    assert.equal(afterStats.lastError, null, 'unexpected bridge error: ' + afterStats.lastError);
    assert.equal(loopback.bridge.snapshot.blocks.some((b) => b.selector === '#e2e-note' && b.text === 'updated editable value from loopback live E2E'), true);
    console.log('applyText roundtrip: ' + JSON.stringify({ requestId: result.requestId, ok: result.ok, commandResultCount: afterStats.commandResultCount, deltaEpoch: loopback.bridge.snapshot.epoch, deltaCount: afterStats.deltaCount, applyMs: Number(applyMs.toFixed(2)) }));
    summary = {
      ok: true, browser: browserPath, browserProduct, extensionDir, extensionId, serviceWorkerUrl: swUrl, bridgeUrl,
      protocol: { name: 'newtype.web-mv3', version: 1, loopbackBridge: WEB_MV3_LOOPBACK_BRIDGE_PROTOCOL },
      hello: { count: helloStats.helloCount, protocol: helloStats.lastHello && helloStats.lastHello.protocol, version: helloStats.lastHello && helloStats.lastHello.version },
      snapshot: { tabId: snapshot.tabId, documentKey: snapshot.documentKey, epoch: snapshot.epoch, blocks: snapshot.blocks.length, url: snapshot.url, title: snapshot.title, viewport: snapshot.viewport, editableRef: editable.ref, editableText: editable.text, editableEditable: editable.editable },
      applyText: { requestId: result.requestId, ok: result.ok, protocol: result.protocol, version: result.version, beforeValue, afterValue, applyMs: Number(applyMs.toFixed(2)), commandCount: afterStats.commandCount, commandResultCount: afterStats.commandResultCount, deltaCount: afterStats.deltaCount, pendingCommands: afterStats.pendingCommands, deltaEpoch: loopback.bridge.snapshot.epoch },
      bridge: { stats: afterStats, snapshotRevision: loopback.bridge.revision, nodes: loopback.bridge.nodes().length, candidates: loopback.bridge.candidates().length },
    };
    console.log('real DOM input after applyText: ' + afterValue);
  } catch (error) { failure = error; } finally {
    for (const client of cdpClients) client.close();
    let browserExited = !browser || !pidAlive(browser.pid);
    if (browser && !browserExited) {
      spawnSync('taskkill', ['/PID', String(browser.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      const exitDeadline = Date.now() + 6000;
      while (Date.now() < exitDeadline && pidAlive(browser.pid)) await sleep(100);
      browserExited = !pidAlive(browser.pid);
    }
    await sleep(250);
    const activeConnectionsBeforeStop = loopback.stats().activeConnections;
    let stopError = null; try { await loopback.stop(); } catch (error) { stopError = error; }
    const afterStopStats = loopback.stats();
    let portReleased = false; if (bridgeAddress) { try { portReleased = !(await portReachable(bridgeAddress.host, bridgeAddress.port)); } catch { portReleased = false; } }
    await new Promise((resolveClose) => { const timer = setTimeout(resolveClose, 1500); httpServer.close(() => { clearTimeout(timer); resolveClose(); }); if (typeof httpServer.closeAllConnections === 'function') httpServer.closeAllConnections(); });
    let profileRemoved = false;
    if (!args.keepTemp) {
      for (let attempt = 0; attempt < 20 && existsSync(profileDir); attempt += 1) {
        try { rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
        if (existsSync(profileDir)) await sleep(250);
      }
      profileRemoved = !existsSync(profileDir);
    }
    cleanup = { browserExited, activeConnections: afterStopStats.activeConnections, activeConnectionsBeforeStop, listening: afterStopStats.listening, portReleased, pendingCommands: afterStopStats.pendingCommands, profileRemoved, tempKept: args.keepTemp, stopError: stopError ? (stopError instanceof Error ? stopError.message : String(stopError)) : null };
    if (summary) summary.cleanup = cleanup;
  }

  console.log('cleanup: ' + JSON.stringify(cleanup));
  if (summary) console.log('WEB_MV3_LOOPBACK_LIVE_RESULT=' + JSON.stringify(summary));
  if (failure) throw failure;
  assert.equal(cleanup.browserExited, true, 'browser must exit');
  assert.equal(cleanup.activeConnections, 0, 'activeConnections must be 0 after cleanup');
  assert.equal(cleanup.listening, false, 'loopback bridge must stop listening');
  assert.equal(cleanup.portReleased, true, 'ephemeral loopback port must be released');
  if (!args.keepTemp) assert.equal(cleanup.profileRemoved, true, 'temporary browser profile must be removed');
}

main().catch((error) => {
  console.error('WEB_MV3_LOOPBACK_LIVE_FAILED: ' + (error && error.stack ? error.stack : String(error)));
  process.exitCode = 1;
});
