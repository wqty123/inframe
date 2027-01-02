#!/usr/bin/env node
/**
 * Headless real-browser E2E smoke for the Newtype Web MV3 adapter (Refs #374).
 *
 * Flow: local HTTP fixture -> unpacked extension content script DOM capture ->
 * content <-> MV3 service worker hello/snapshot -> loopback WebSocket bridge ->
 * runtime WebMv3Bridge.ingest() -> generation-guarded applyText round-trip.
 *
 * It launches Edge (or a supplied Chromium-based browser) with --headless=new and
 * a fresh temporary --user-data-dir; it never uses the operator browser profile.
 * Browser process tree, temp profile and local servers are torn down in finally.
 *
 * Usage (repo root):
 *   npm run build
 *   npm run web-mv3:build
 *   node runtime/scripts/web-mv3-e2e-smoke.mjs
 *   node runtime/scripts/web-mv3-e2e-smoke.mjs --browser <msedge.exe> --extension <dir>
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

function assert(condition, message) {
  if (!condition) throw new Error('assertion failed: ' + message);
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error && error.code === 'EPERM'; }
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
  const { WebMv3Bridge, validateWebMv3Manifest, listWebMv3ManifestFiles, webBlockNodeId } = runtime;
  const validated = validateWebMv3Manifest(manifest);
  for (const file of listWebMv3ManifestFiles(validated)) assert(existsSync(join(extensionDir, file)), 'extension missing referenced file: ' + file);

  const pageRequestTimes = [];
  const pageHtml = fixtureHtml();
  const httpServer = http.createServer((req, res) => {
    const pathName = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathName === '/' || pathName === '/e2e') {
      pageRequestTimes.push(Date.now());
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(pageHtml);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });
  await new Promise((resolveListen, rejectListen) => {
    httpServer.once('error', rejectListen);
    httpServer.listen(0, '127.0.0.1', resolveListen);
  });
  const httpPort = httpServer.address().port;
  const pageUrl = 'http://127.0.0.1:' + httpPort + '/e2e';
  const wsBridge = createWsBridgeServer();
  await wsBridge.listen();
  const bridgeUrl = wsBridge.url();

  const profileDir = mkdtempSync(join(tmpdir(), 'newtype-web-mv3-e2e-'));
  const browserArgs = [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-default-apps',
    '--no-pings', '--remote-allow-origins=*', '--user-data-dir=' + profileDir, '--remote-debugging-port=0',
    '--disable-extensions-except=' + extensionDir, '--load-extension=' + extensionDir,
    '--window-size=1280,800', pageUrl,
  ];
  let browser = null;
  let browserStderr = '';
  let debugPort = 0;
  const cdpClients = [];
  let summary = null;
  let failure = null;
  let cleanup = null;

  try {
    browser = spawn(browserPath, browserArgs, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    browser.stderr.on('data', (chunk) => { browserStderr += chunk.toString(); if (browserStderr.length > 16000) browserStderr = browserStderr.slice(-16000); });
    const portFile = join(profileDir, 'DevToolsActivePort');
    await waitFor(() => {
      if (browser.exitCode !== null) throw new Error('browser exited unexpectedly (code ' + browser.exitCode + '): ' + browserStderr.slice(-1000));
      if (!existsSync(portFile)) return false;
      const lines = readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
      if (lines.length < 2 || !/^[0-9]+$/.test(lines[0])) return false;
      debugPort = Number(lines[0]);
      return true;
    }, args.timeoutMs, 'DevToolsActivePort');

    const pageTarget = await waitForTarget(debugPort, (t) => t.type === 'page' && typeof t.url === 'string'
      && t.url.startsWith('http://127.0.0.1:' + httpPort), args.timeoutMs, 'created fixture page target');
    const swTarget = await waitForTarget(debugPort, (t) => t.type === 'service_worker' && typeof t.url === 'string'
      && t.url.endsWith('/' + swFile), 15000, 'MV3 service_worker target ' + swFile + ' (Edge supports --load-extension; branded Chrome 159 did not load it in our probe)');
    const extensionId = /^chrome-extension:\/\/([^/]+)\//.exec(swTarget.url)?.[1] || null;
    assert(extensionId, 'could not parse extension id from ' + swTarget.url);
    console.log('browser path: ' + browserPath);
    console.log('extension dir: ' + extensionDir);
    console.log('extension id: ' + extensionId);
    console.log('service worker: ' + swTarget.url);

    const swCdp = new CdpClient(swTarget.webSocketDebuggerUrl);
    await swCdp.connect();
    cdpClients.push(swCdp);
    await waitFor(async () => {
      const ready = await swCdp.send('Runtime.evaluate', {
        expression: 'typeof chrome === "object" && !!(chrome && chrome.runtime && chrome.runtime.id)',
        returnByValue: true,
      });
      return !!(ready.result && ready.result.value === true);
    }, 15000, 'chrome APIs in MV3 service-worker context');
    const setStorage = await swCdp.send('Runtime.evaluate', {
      expression: '(async () => { await new Promise((resolve, reject) => { chrome.storage.local.set({ newtypeWebMv3BridgeUrl: ' + JSON.stringify(bridgeUrl) + ' }, () => { if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message)); else resolve(); }); }); '
        + 'const stored = await chrome.storage.local.get("newtypeWebMv3BridgeUrl"); '
        + 'return { id: chrome.runtime.id, bridgeUrl: stored.newtypeWebMv3BridgeUrl }; })()',
      awaitPromise: true,
      returnByValue: true,
    });
    if (setStorage.exceptionDetails) throw new Error('chrome.storage.local.set failed: ' + JSON.stringify(setStorage.exceptionDetails));
    const stored = setStorage.result && setStorage.result.value;
    assert(stored && stored.bridgeUrl === bridgeUrl, 'storage write did not stick: ' + JSON.stringify(stored));
    console.log('chrome.storage.local.newtypeWebMv3BridgeUrl = ' + stored.bridgeUrl);
    await sleep(120);
    await swCdp.send('Runtime.evaluate', {
      expression: 'setTimeout(() => chrome.runtime.reload(), 80); "reload-scheduled"', returnByValue: true,
    });
    swCdp.close();

    const hello = await waitForRecord(wsBridge.records, 0,
      (r) => r.json && r.json.type === 'newtype-web-mv3:hello', args.timeoutMs, 'bridge hello frame after extension reload');
    assert(hello.json.protocol === 'newtype.web-mv3' && hello.json.version === 1, 'unexpected bridge hello: ' + hello.text);
    console.log('bridge hello: ' + JSON.stringify(hello.json));

    const pageAfter = await waitForTarget(debugPort, (t) => t.type === 'page' && t.url === pageUrl, 10000, 'fixture page after reload');
    const pageCdp = new CdpClient(pageAfter.webSocketDebuggerUrl);
    await pageCdp.connect();
    cdpClients.push(pageCdp);
    await pageCdp.send('Page.reload', { ignoreCache: true });
    pageCdp.close();

    const snapshotIndex = wsBridge.records.length;
    const snapshotRecord = await waitForRecord(wsBridge.records, snapshotIndex,
      (r) => r.json && r.json.type === 'newtype-web-mv3:data' && r.json.message && r.json.message.kind === 'snapshot',
      args.timeoutMs, 'WebPageSnapshot frame after page reload');
    const snapshot = snapshotRecord.json.message;
    console.log('snapshots/files after reload: ' + JSON.stringify(wsBridge.records.slice(snapshotIndex).filter((r) => r.json && r.json.type === 'newtype-web-mv3:data').map((r) => ({ kind: r.json.message && r.json.message.kind, documentKey: r.json.message && r.json.message.documentKey, epoch: r.json.message && r.json.message.epoch, at: r.at }))));
    assert(snapshot.protocol === 'newtype.web-mv3' && snapshot.version === 1, 'bad snapshot protocol');
    assert(Number.isInteger(snapshot.tabId) && snapshot.tabId > 0, 'snapshot tabId must be a positive integer (content hello roundtrip)');
    assert(snapshot.url === pageUrl, 'snapshot url mismatch: ' + snapshot.url);
    assert(snapshot.title === 'Newtype MV3 E2E Fixture', 'snapshot title mismatch: ' + snapshot.title);
    assert(snapshot.documentKey.startsWith('web:' + snapshot.tabId + ':'), 'snapshot documentKey/tabId mismatch');
    assert(Array.isArray(snapshot.blocks) && snapshot.blocks.length >= 6, 'expected real DOM blocks, got ' + (snapshot.blocks && snapshot.blocks.length));

    const byText = (text) => snapshot.blocks.find((b) => typeof b.text === 'string' && b.text.includes(text));
    const heading = byText('Newtype MV3 E2E Heading');
    const paragraph = byText('A real DOM paragraph captured through the unpacked MV3 extension.');
    const editable = snapshot.blocks.find((b) => b.tagName === 'input' && b.selector === '#e2e-note');
    const password = snapshot.blocks.find((b) => b.password === true);
    assert(heading && heading.tagName === 'h1' && heading.heading === 1, 'heading block not captured');
    assert(paragraph && paragraph.tagName === 'p', 'paragraph block not captured');
    assert(editable && editable.editable === true && editable.text === 'initial editable value', 'editable input block not captured');
    assert(password && password.text === '', 'password block text must be empty at capture');
    console.log('snapshot: tabId=' + snapshot.tabId + ' documentKey=' + snapshot.documentKey
      + ' epoch=' + snapshot.epoch + ' blocks=' + snapshot.blocks.length
      + ' viewport=' + JSON.stringify(snapshot.viewport) + ' title=' + JSON.stringify(snapshot.title));

    const bridge = new WebMv3Bridge({
      layout: { hwnd: 4242, clientWidth: snapshot.viewport.width, clientHeight: snapshot.viewport.height },
    });
    const ingestStarted = performance.now();
    const update = bridge.ingest(snapshot);
    const bridgeIngestMs = performance.now() - ingestStarted;
    assert(update.documentChanged === true, 'first bridge snapshot must be a new document');
    assert(update.revision === 1, 'first bridge revision must be 1');
    assert(update.nodes.length >= snapshot.blocks.length, 'LivingNode projection dropped blocks');
    const candidateLabels = update.candidates.map((c) => c.label || '');
    assert(candidateLabels.some((label) => label.includes('Newtype MV3 E2E Heading')), 'candidate label missing heading');
    assert(update.nodes.some((n) => n.nodeId === webBlockNodeId(snapshot.documentKey, heading.ref) && n.substrate === 'dom'), 'heading LivingNode missing dom substrate');
    console.log('bridge ingest: nodes=' + update.nodes.length + ' candidates=' + update.candidates.length
      + ' revision=' + update.revision + ' documentChanged=' + update.documentChanged
      + ' ingestMs=' + bridgeIngestMs.toFixed(2));

    const targetRef = { nodeId: webBlockNodeId(snapshot.documentKey, editable.ref), expectedEpoch: snapshot.epoch };
    const command = bridge.planTextInjection(targetRef, 'updated editable value from MV3 E2E');
    const beforeCommand = wsBridge.records.length;
    const commandSentAt = Date.now();
    assert(wsBridge.sendJson(command) === 1, 'expected one live bridge socket for applyText');
    const resultRecord = await waitForRecord(wsBridge.records, beforeCommand,
      (r) => r.json && r.json.type === 'newtype-web-mv3:commandResult' && r.json.result && r.json.result.kind === 'applyTextResult',
      args.timeoutMs, 'applyTextResult upstream frame');
    assert(resultRecord.json.result.ok === true && resultRecord.json.result.requestId === command.requestId, 'applyText failed: ' + JSON.stringify(resultRecord.json));
    console.log('applyText result: ' + JSON.stringify(resultRecord.json.result));
    await sleep(400);
    console.log('records 400ms after applyText: ' + JSON.stringify(wsBridge.records.slice(beforeCommand).map((r) => r.json ? [r.json.type, r.json.message && r.json.message.kind] : ['raw'])));
    const deltaRecord = await waitForRecord(wsBridge.records, beforeCommand,
      (r) => r.json && r.json.type === 'newtype-web-mv3:data' && r.json.message && r.json.message.kind === 'delta',
      args.timeoutMs, 'content delta frame after applyText');
    console.log('delta identity: ' + JSON.stringify({ documentKey: deltaRecord.json.message.documentKey, epoch: deltaRecord.json.message.epoch, bridgeDocumentKey: bridge.documentKey, bridgeEpoch: bridge.epoch }));
    const afterApply = bridge.ingest(deltaRecord.json.message);
    assert(afterApply.snapshot.blocks.some((b) => b.selector === '#e2e-note' && b.text === 'updated editable value from MV3 E2E'), 'delta did not publish the updated DOM text');
    assert(bridge.snapshot && bridge.snapshot.blocks.some((b) => b.selector === '#e2e-note' && b.text === 'updated editable value from MV3 E2E'), 'bridge snapshot did not reflect applyText');
    const roundTripMs = deltaRecord.at - commandSentAt;

    const pageCheck = await waitForTarget(debugPort, (t) => t.type === 'page' && t.url === pageUrl, 5000, 'fixture page for DOM check');
    const pageCheckCdp = new CdpClient(pageCheck.webSocketDebuggerUrl);
    await pageCheckCdp.connect();
    cdpClients.push(pageCheckCdp);
    const domCheck = await pageCheckCdp.send('Runtime.evaluate', { expression: 'document.querySelector("#e2e-note").value', returnByValue: true });
    assert(domCheck.result && domCheck.result.value === 'updated editable value from MV3 E2E', 'page DOM value was not updated by content script');
    console.log('applyText round-trip: request=' + command.requestId + ' ok=' + resultRecord.json.result.ok
      + ' roundTripMs=' + roundTripMs + ' deltaEpoch=' + bridge.epoch);

    const firstPageRequest = pageRequestTimes[0] || Date.now();
    const lastPageRequest = pageRequestTimes[pageRequestTimes.length - 1] || Date.now();
    summary = {
      ok: true,
      browser: browserPath,
      extensionDir,
      extensionId,
      serviceWorkerUrl: swTarget.url,
      bridgeUrl,
      protocol: { name: 'newtype.web-mv3', version: 1 },
      snapshot: {
        tabId: snapshot.tabId, documentKey: snapshot.documentKey, epoch: snapshot.epoch,
        blocks: snapshot.blocks.length, url: snapshot.url, title: snapshot.title,
        viewport: snapshot.viewport, editableRef: editable.ref, headingRef: heading.ref,
        passwordTextCleared: password.text === '',
      },
      bridge: {
        nodes: update.nodes.length, candidates: update.candidates.length,
        revision: update.revision, documentChanged: update.documentChanged,
        ingestMs: Number(bridgeIngestMs.toFixed(3)),
      },
      applyText: {
        requestId: command.requestId, ok: resultRecord.json.result.ok,
        roundTripMs, deltaEpoch: bridge.epoch,
        updatedText: 'updated editable value from MV3 E2E',
      },
      timings: {
        initialPageRequestToHelloMs: hello.at - firstPageRequest,
        helloToSnapshotMs: snapshotRecord.at - hello.at,
        reloadPageRequestToSnapshotMs: snapshotRecord.at - lastPageRequest,
      },
    };
    console.log('timings: ' + JSON.stringify(summary.timings));
  } catch (error) {
    failure = error;
  } finally {
    for (const client of cdpClients) client.close();
    try { await wsBridge.close(); } catch { /* ignore */ }
    await new Promise((resolveClose) => {
      const timer = setTimeout(resolveClose, 1500);
      httpServer.close(() => { clearTimeout(timer); resolveClose(); });
      if (typeof httpServer.closeAllConnections === 'function') httpServer.closeAllConnections();
    });
    let browserExited = !browser || !pidAlive(browser.pid);
    if (browser && !browserExited) {
      spawnSync('taskkill', ['/PID', String(browser.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      const exitDeadline = Date.now() + 6000;
      while (Date.now() < exitDeadline && pidAlive(browser.pid)) await sleep(100);
      browserExited = !pidAlive(browser.pid);
    }
    await sleep(250);
    let profileRemoved = false;
    if (!args.keepTemp) {
      try { rmSync(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* recorded below */ }
      profileRemoved = !existsSync(profileDir);
    }
    cleanup = { browserExited, profileDir, profileRemoved, tempKept: args.keepTemp, bridgeSockets: wsBridge.socketCount };
    if (summary) summary.cleanup = cleanup;
  }

  console.log('cleanup: ' + JSON.stringify(cleanup));
  if (summary) console.log('WEB_MV3_E2E_RESULT=' + JSON.stringify(summary));
  if (failure) throw failure;
}

main().catch((error) => {
  console.error('WEB_MV3_E2E_FAILED: ' + (error && error.stack ? error.stack : String(error)));
  process.exitCode = 1;
});
