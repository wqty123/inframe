#!/usr/bin/env node
/**
 * Real Edge 159 Scenario E soak: MV3 unpacked extension across two real HTTP
 * fixture pages (A/B), 10 A -> B -> A -> history.back() -> history.forward()
 * -> Page.reload() cycles. Verifies documentKey isolation, per-document epoch
 * monotonicity, one WS connection, no stale blocks, applyText on a switched
 * page, stale documentKey/epoch rejection and clean teardown.
 *
 * Reuses the createWebMv3LoopbackBridge + unpacked MV3 service-worker flow
 * from runtime/scripts/web-mv3-loopback-ws-e2e.mjs (#441).
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import net from 'node:net';
import assert from 'node:assert/strict';
import { edgeVersionGateReason } from './browser-version-gate.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

function usage() {
  console.log('Usage: node runtime/scripts/web-mv3-continuity-soak-e2e.mjs [--browser <path>] [--extension <dir>] [--timeout-ms <n>] [--cycles <n>] [--keep-temp]');
}

function parseArgs(argv) {
  const args = { timeoutMs: 45000, keepTemp: false, cycles: 10 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { usage(); process.exit(0); }
    if (a === '--browser') args.browser = argv[++i] || '';
    else if (a.startsWith('--browser=')) args.browser = a.slice(10);
    else if (a === '--extension') args.extension = argv[++i] || '';
    else if (a.startsWith('--extension=')) args.extension = a.slice(12);
    else if (a === '--timeout-ms') args.timeoutMs = Number(argv[++i]);
    else if (a.startsWith('--timeout-ms=')) args.timeoutMs = Number(a.slice(13));
    else if (a === '--cycles') args.cycles = Number(argv[++i]);
    else if (a.startsWith('--cycles=')) args.cycles = Number(a.slice(9));
    else if (a === '--keep-temp') args.keepTemp = true;
    else throw new Error('unknown argument: ' + a);
  }
  if (!Number.isFinite(args.timeoutMs) || args.timeoutMs < 1000) throw new Error('invalid --timeout-ms');
  if (!Number.isInteger(args.cycles) || args.cycles < 1) throw new Error('invalid --cycles');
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

const CONTINUITY_PAGES = {
  a: {
    path: '/continuity-a',
    title: 'Newtype MV3 Continuity Page A',
    headingSelector: '#continuity-a-heading',
    headingText: 'Continuity Page A heading',
    uniqueSelector: '#continuity-a-only',
    uniqueText: 'Page A only paragraph — alpha continuity marker.',
    commonSelector: '#continuity-common',
    commonText: 'Shared continuity paragraph rendered by Page A.',
    inputSelector: '#continuity-a-note',
    inputId: 'continuity-a-note',
    initialValue: 'initial value from page A',
  },
  b: {
    path: '/continuity-b',
    title: 'Newtype MV3 Continuity Page B',
    headingSelector: '#continuity-b-heading',
    headingText: 'Continuity Page B heading',
    uniqueSelector: '#continuity-b-only',
    uniqueText: 'Page B only paragraph — beta continuity marker.',
    commonSelector: '#continuity-common',
    commonText: 'Shared continuity paragraph rendered by Page B.',
    inputSelector: '#continuity-b-note',
    inputId: 'continuity-b-note',
    initialValue: 'initial value from page B',
  },
};

function fixtureHtml(pageKey) {
  const page = CONTINUITY_PAGES[pageKey];
  if (!page) throw new Error('unknown continuity fixture page: ' + pageKey);
  const other = pageKey === 'a' ? 'b' : 'a';
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head><meta charset="utf-8"><title>' + page.title + '</title></head>',
    '<body>',
    '  <main>',
    '    <h1 id="' + page.headingSelector.slice(1) + '">' + page.headingText + '</h1>',
    '    <p id="' + page.uniqueSelector.slice(1) + '">' + page.uniqueText + '</p>',
    '    <p id="' + page.commonSelector.slice(1) + '">' + page.commonText + '</p>',
    '    <label for="' + page.inputId + '">Continuity input ' + pageKey.toUpperCase() + '</label>',
    '    <input id="' + page.inputId + '" type="text" value="' + page.initialValue + '" />',
    '    <textarea id="continuity-' + pageKey + '-area">textarea value from page ' + pageKey.toUpperCase() + '</textarea>',
    '    <p id="continuity-' + pageKey + '-tail">Tail marker unique to page ' + pageKey.toUpperCase() + '.</p>',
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
  send(method, params = {}, timeoutMs = 30000) {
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

  const fixtureServer = http.createServer((req, res) => {
    const pathName = new URL(req.url, 'http://127.0.0.1').pathname;
    const entries = Object.entries(CONTINUITY_PAGES);
    const hit = entries.find(([, page]) => page.path === pathName);
    if (hit) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(fixtureHtml(hit[0]));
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
  const pageUrls = {
    a: 'http://127.0.0.1:' + fixturePort + CONTINUITY_PAGES.a.path,
    b: 'http://127.0.0.1:' + fixturePort + CONTINUITY_PAGES.b.path,
  };

  const updates = [];
  const loopback = createWebMv3LoopbackBridge({
    layout: { hwnd: 4242, clientWidth: 1280, clientHeight: 800 },
    host: '127.0.0.1', port: 0, commandTimeoutMs: args.timeoutMs,
    onUpdate: (update) => {
      updates.push({
        source: update.source, revision: update.revision, documentChanged: update.documentChanged,
        url: update.snapshot.url, title: update.snapshot.title,
        documentKey: update.snapshot.documentKey, epoch: update.snapshot.epoch,
      });
    },
  });
  let bridgeAddress = null;
  let bridgeUrl = '';
  const profileDir = mkdtempSync(join(tmpdir(), 'newtype-web-mv3-continuity-soak-e2e-'));
  const browserArgs = [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-default-apps',
    '--no-pings', '--remote-allow-origins=*', '--user-data-dir=' + profileDir,
    '--remote-debugging-port=0', '--disable-extensions-except=' + extensionDir,
    '--load-extension=' + extensionDir, '--window-size=1280,800', pageUrls.a,
  ];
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

  const pageSnapshotAssert = (snapshot, pageKey) => {
    const page = CONTINUITY_PAGES[pageKey];
    const other = pageKey === 'a' ? 'b' : 'a';
    assert.equal(snapshot.url, pageUrls[pageKey], 'snapshot URL must match current page');
    assert.equal(snapshot.title, page.title, 'snapshot title must match current page');
    for (const selector of [page.headingSelector, page.uniqueSelector, page.commonSelector, page.inputSelector]) {
      assert.ok(snapshot.blocks.some((b) => b.selector === selector), 'current-page block missing: ' + selector);
    }
    for (const selector of [CONTINUITY_PAGES[other].headingSelector, CONTINUITY_PAGES[other].uniqueSelector, CONTINUITY_PAGES[other].inputSelector]) {
      assert.equal(snapshot.blocks.some((b) => b.selector === selector), false, 'previous-page block leaked: ' + selector);
    }
    assert.equal(snapshot.blocks.some((b) => b.text === CONTINUITY_PAGES[other].uniqueText), false, 'previous-page paragraph leaked');
    assert.equal(snapshot.blocks.some((b) => b.selector === page.commonSelector && b.text === CONTINUITY_PAGES[other].commonText), false, 'previous-page shared paragraph leaked');
    const inputBlock = snapshot.blocks.find((b) => b.selector === page.inputSelector);
    assert.ok(inputBlock && inputBlock.editable === true, 'current-page editable input must be captured');
    assert.equal(inputBlock.text, page.initialValue, 'input snapshot text should still be the initial value during soak');
  };

  try {
    bridgeAddress = await loopback.start();
    bridgeUrl = bridgeAddress.url;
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
      debugPort = Number(lines[0]);
      return true;
    }, args.timeoutMs, 'DevToolsActivePort');
    await waitForTarget(debugPort, (t) => t.type === 'page' && typeof t.url === 'string' && t.url === pageUrls.a, args.timeoutMs, 'continuity Page A target');
    const swTarget = await waitForTarget(debugPort, (t) => t.type === 'service_worker' && typeof t.url === 'string' && t.url.endsWith('/' + swFile), args.timeoutMs, 'MV3 service_worker target ' + swFile);
    extensionId = /^chrome-extension:\/\/([^/]+)\//.exec(swTarget.url)?.[1] || null;
    swUrl = swTarget.url;
    assert(extensionId, 'could not parse extension id from ' + swTarget.url);
    const swCdp = new CdpClient(swTarget.webSocketDebuggerUrl);
    await swCdp.connect();
    cdpClients.push(swCdp);
    await waitFor(async () => {
      const ready = await swCdp.send('Runtime.evaluate', { expression: 'typeof chrome === "object" && !!(chrome && chrome.runtime && chrome.runtime.id)', returnByValue: true });
      return !!(ready.result && ready.result.value === true);
    }, args.timeoutMs, 'chrome APIs in MV3 service-worker context');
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
    await waitFor(() => loopback.stats().helloCount >= 1, args.timeoutMs, 'production bridge hello after extension reload');
    const helloStats = loopback.stats();
    assert.equal(helloStats.lastHello && helloStats.lastHello.protocol, 'newtype.web-mv3');
    assert.equal(helloStats.lastHello && helloStats.lastHello.version, 1);
    const pageAfter = await waitForTarget(debugPort, (t) => t.type === 'page' && t.url === pageUrls.a, args.timeoutMs, 'fixture page after extension reload');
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
      const s = loopback.bridge.snapshot;
      return loopback.stats().snapshotCount >= 1 && !!s && s.url === pageUrls.a && s.blocks.some((b) => b.selector === CONTINUITY_PAGES.a.inputSelector);
    }, args.timeoutMs, 'initial continuity Page A snapshot');
    const initial = loopback.bridge.snapshot;
    pageSnapshotAssert(initial, 'a');
    assert.equal(loopback.stats().listening, true);
    assert.equal(loopback.stats().activeConnections, 1, 'exactly one WS connection after initial snapshot');
    assert.equal(loopback.stats().lastError, null);

    const transitions = [];
    const epochByDocumentKey = new Map();
    const documentKeysByUrl = new Map([[pageUrls.a, new Set()], [pageUrls.b, new Set()]]);
    for (const u of updates) {
      const prior = epochByDocumentKey.get(u.documentKey);
      if (prior !== undefined) assert.ok(u.epoch > prior, 'epoch must increase for same documentKey');
      epochByDocumentKey.set(u.documentKey, u.epoch);
      if (documentKeysByUrl.has(u.url)) documentKeysByUrl.get(u.url).add(u.documentKey);
    }
    let firstBSnapshot = null;

    async function transition(label, expectedKey, action) {
      const expectedUrl = pageUrls[expectedKey];
      const beforeRevision = loopback.bridge.revision;
      const beforeSnapshot = loopback.bridge.snapshot;
      await action();
      let snapshot = null;
      try {
        snapshot = await waitFor(() => {
          const hasNewSnapshot = updates.some((u) => u.revision > beforeRevision && u.source === 'snapshot' && u.url === expectedUrl);
          const current = loopback.bridge.snapshot;
          return hasNewSnapshot && current && current.url === expectedUrl ? current : null;
        }, args.timeoutMs, 'snapshot for ' + label);
      } catch (error) {
        const now = loopback.bridge.snapshot;
        if (error instanceof Error) {
          error.message += '; before=' + JSON.stringify({ url: beforeSnapshot && beforeSnapshot.url, documentKey: beforeSnapshot && beforeSnapshot.documentKey, epoch: beforeSnapshot && beforeSnapshot.epoch, revision: beforeRevision })
            + '; now=' + JSON.stringify(now ? { url: now.url, documentKey: now.documentKey, epoch: now.epoch, revision: loopback.bridge.revision } : null)
            + '; newUpdates=' + JSON.stringify(updates.filter((u) => u.revision > beforeRevision).map((u) => ({ source: u.source, url: u.url, epoch: u.epoch, revision: u.revision, documentChanged: u.documentChanged })));
        }
        throw error;
      }
      pageSnapshotAssert(snapshot, expectedKey);
      const observed = updates.filter((u) => u.revision > beforeRevision);
      for (const u of observed) {
        assert.ok(Number.isInteger(u.epoch) && u.epoch >= 1, 'valid positive epoch required');
        const prior = epochByDocumentKey.get(u.documentKey);
        if (prior !== undefined) assert.ok(u.epoch > prior, 'epoch must strictly increase for same documentKey at ' + label + ': ' + JSON.stringify({ documentKey: u.documentKey, prior, epoch: u.epoch, url: u.url }));
        epochByDocumentKey.set(u.documentKey, u.epoch);
        if (documentKeysByUrl.has(u.url)) documentKeysByUrl.get(u.url).add(u.documentKey);
      }
      const otherKey = expectedKey === 'a' ? 'b' : 'a';
      for (const key of documentKeysByUrl.get(expectedUrl)) {
        assert.equal(documentKeysByUrl.get(pageUrls[otherKey]).has(key), false, 'documentKey leaked across pages: ' + key);
      }
      assert.notEqual(snapshot.documentKey, beforeSnapshot.documentKey, 'documentKey must switch on ' + label);
      assert.ok(snapshot.documentKey.startsWith('web:' + snapshot.tabId + ':'), 'documentKey must carry the real tab identity');
      assert.equal(snapshot.tabId, initial.tabId, 'tabId must stay constant during the soak');
      const stats = loopback.stats();
      assert.equal(stats.listening, true, 'listener must stay active at ' + label);
      assert.equal(stats.activeConnections, 1, 'activeConnections must remain exactly 1 at ' + label + ': ' + JSON.stringify(stats));
      assert.equal(stats.lastError, null, 'lastError must remain null at ' + label + ': ' + stats.lastError);
      const record = {
        n: transitions.length + 1, label, page: expectedKey, url: snapshot.url,
        documentKey: snapshot.documentKey, epoch: snapshot.epoch, revision: stats.revision,
        activeConnections: stats.activeConnections, acceptedConnections: stats.acceptedConnections, lastError: stats.lastError,
        blocks: snapshot.blocks.length,
      };
      transitions.push(record);
      if (expectedKey === 'b' && firstBSnapshot === null) firstBSnapshot = snapshot;
      if (record.n <= 5 || record.n % 10 === 0) console.log('continuity transition ' + record.n + ': ' + label + ' ' + JSON.stringify({ documentKey: record.documentKey, epoch: record.epoch, activeConnections: record.activeConnections, blocks: record.blocks }));
      return snapshot;
    }

    for (let cycle = 0; cycle < args.cycles; cycle += 1) {
      const c = cycle + 1;
      await transition('c' + c + ': A -> B (Page.navigate)', 'b', () => pageCdp.send('Page.navigate', { url: pageUrls.b }));
      await transition('c' + c + ': B -> A (Page.navigate)', 'a', () => pageCdp.send('Page.navigate', { url: pageUrls.a }));
      await transition('c' + c + ': A -> B (history.back)', 'b', () => pageCdp.send('Runtime.evaluate', { expression: 'history.back(); "history-back"', returnByValue: true }));
      await transition('c' + c + ': B -> A (history.forward)', 'a', () => pageCdp.send('Runtime.evaluate', { expression: 'history.forward(); "history-forward"', returnByValue: true }));
      await transition('c' + c + ': A reload (Page.reload)', 'a', () => pageCdp.send('Page.reload', { ignoreCache: true }));
    }
    assert.equal(transitions.length, args.cycles * 5, 'expected five cross-page transitions per cycle');
    for (let i = 1; i < updates.length; i += 1) assert.ok(updates[i].revision > updates[i - 1].revision, 'bridge revision must be strictly monotonic');
    assert.equal(loopback.stats().activeConnections, 1, 'soak must end with exactly one WS connection');

    // Post-soak, the current document is the reloaded Page A. Apply text to its new target.
    const finalSnapshot = loopback.bridge.snapshot;
    pageSnapshotAssert(finalSnapshot, 'a');
    const beforeApplyValue = await evaluate('document.getElementById("continuity-a-note").value');
    assert.equal(beforeApplyValue, CONTINUITY_PAGES.a.initialValue, 'pre-apply Page A input value mismatch');
    const finalInput = finalSnapshot.blocks.find((b) => b.selector === CONTINUITY_PAGES.a.inputSelector);
    assert.ok(finalInput && finalInput.editable === true, 'final Page A input block missing for applyText');
    const finalTarget = { nodeId: webBlockNodeId(finalSnapshot.documentKey, finalInput.ref), expectedEpoch: finalSnapshot.epoch };
    const updatedValue = 'updated continuity value after 10-cycle soak';
    const applyStartedAt = performance.now();
    const commandCountBeforeApply = loopback.stats().commandCount;
    const result = await loopback.applyText(finalTarget, updatedValue, { timeoutMs: args.timeoutMs });
    const applyMs = performance.now() - applyStartedAt;
    assert.equal(result.kind, 'applyTextResult');
    assert.equal(result.ok, true, 'applyText commandResult was not ok: ' + JSON.stringify(result));
    assert.equal(result.protocol, 'newtype.web-mv3');
    assert.equal(result.version, 1);
    assert.match(result.requestId, /^web-mv3-cmd-[0-9]+$/, 'validated requestId missing');
    const afterApplyValue = await evaluate('document.getElementById("continuity-a-note").value');
    assert.equal(afterApplyValue, updatedValue, 'post-switch applyText did not update the real DOM input');
    await waitFor(() => {
      const s = loopback.bridge.snapshot;
      return !!s && s.documentKey === finalSnapshot.documentKey && s.blocks.some((b) => b.selector === CONTINUITY_PAGES.a.inputSelector && b.text === updatedValue)
        && loopback.stats().deltaCount >= 1;
    }, args.timeoutMs, 'post-switch applyText delta');
    const afterApplyStats = loopback.stats();
    assert.equal(afterApplyStats.commandCount, commandCountBeforeApply + 1);
    assert.equal(afterApplyStats.commandResultCount, 1);
    assert.equal(afterApplyStats.pendingCommands, 0);
    assert.equal(afterApplyStats.activeConnections, 1);
    assert.equal(afterApplyStats.lastError, null, 'unexpected bridge error after applyText: ' + afterApplyStats.lastError);
    const afterApplySnapshot = loopback.bridge.snapshot;
    assert.ok(afterApplySnapshot.epoch > finalSnapshot.epoch, 'epoch must increase after accepted applyText delta');
    assert.equal(afterApplySnapshot.documentKey, finalSnapshot.documentKey, 'applyText delta must stay in the current document');

    // Stale documentKey / stale epoch targets must be rejected without emitting a command.
    assert.ok(firstBSnapshot, 'first Page B snapshot must have been captured');
    const oldInput = firstBSnapshot.blocks.find((b) => b.selector === CONTINUITY_PAGES.b.inputSelector);
    assert.ok(oldInput && oldInput.editable === true, 'old Page B editable input missing');
    const oldNodeId = webBlockNodeId(firstBSnapshot.documentKey, oldInput.ref);
    assert.notEqual(firstBSnapshot.documentKey, afterApplySnapshot.documentKey);
    const commandCountBeforeStale = loopback.stats().commandCount;
    let oldDocumentError = null;
    await assert.rejects(
      () => loopback.applyText({ nodeId: oldNodeId, expectedEpoch: afterApplySnapshot.epoch }, 'this must never be written'),
      (error) => {
        oldDocumentError = { name: error.name, code: error.code, message: error.message };
        return error.name === 'WebMv3BridgeError' && error.code === 'WEB_MV3_TARGET_NOT_FOUND';
      },
      'old page documentKey target must be rejected even when its expectedEpoch matches the current one',
    );
    let oldEpochError = null;
    await assert.rejects(
      () => loopback.applyText({ nodeId: oldNodeId, expectedEpoch: firstBSnapshot.epoch }, 'this must never be written'),
      (error) => {
        oldEpochError = { name: error.name, code: error.code, message: error.message };
        return error.name === 'StaleNodeError' || (error.name === 'WebMv3BridgeError' && error.code === 'WEB_MV3_TARGET_NOT_FOUND');
      },
      'old page documentKey target must be rejected with its original epoch',
    );
    let staleEpochError = null;
    if (afterApplySnapshot.epoch > 1) {
      await assert.rejects(
        () => loopback.applyText({ nodeId: finalTarget.nodeId, expectedEpoch: afterApplySnapshot.epoch - 1 }, 'stale epoch must not write'),
        (error) => {
          staleEpochError = { name: error.name, code: error.code, message: error.message };
          return error.name === 'StaleNodeError' && error.code === 'E_STALE_NODE';
        },
        'current nodeId with a stale epoch must be rejected',
      );
    }
    assert.equal(loopback.stats().commandCount, commandCountBeforeStale, 'stale targets must not emit any command');
    assert.equal(loopback.stats().activeConnections, 1);
    assert.equal(loopback.stats().lastError, null);
    assert.equal(await evaluate('document.getElementById("continuity-a-note").value'), updatedValue, 'rejected stale targets must not mutate the DOM');

    const pagesSummary = {};
    for (const key of ['a', 'b']) {
      const records = transitions.filter((t) => t.page === key);
      const keys = [...documentKeysByUrl.get(pageUrls[key])];
      pagesSummary[key] = {
        transitions: records.length,
        distinctDocumentKeys: keys.length,
        epochs: [...new Set(records.map((t) => t.epoch))].sort((x, y) => x - y),
        allSwitchesChangedDocumentKey: true,
      };
    }
    summary = {
      ok: true, browser: browserPath, browserProduct, extensionDir, extensionId, serviceWorkerUrl: swUrl, bridgeUrl,
      cycles: args.cycles, transitions: transitions.length, transitionsPerCycle: 5,
      protocol: { name: 'newtype.web-mv3', version: 1, loopbackBridge: WEB_MV3_LOOPBACK_BRIDGE_PROTOCOL },
      hello: { count: helloStats.helloCount, protocol: helloStats.lastHello && helloStats.lastHello.protocol, version: helloStats.lastHello && helloStats.lastHello.version },
      initial: { url: initial.url, title: initial.title, documentKey: initial.documentKey, epoch: initial.epoch, blocks: initial.blocks.length },
      pages: pagesSummary,
      transitionRecords: transitions,
      switching: { everyTransitionChangedDocumentKey: true, everyTransitionActiveConnections1: true, everyTransitionLastErrorNull: true, firstDistinctDocumentKey: transitions[0].documentKey !== initial.documentKey },
      epoch: { monotonicPerDocumentKey: true, distinctDocumentKeys: epochByDocumentKey.size },
      applyText: {
        requestId: result.requestId, ok: result.ok, protocol: result.protocol, version: result.version,
        beforeValue: beforeApplyValue, afterValue: afterApplyValue, applyMs: Number(applyMs.toFixed(2)),
        commandCount: afterApplyStats.commandCount, commandResultCount: afterApplyStats.commandResultCount,
        deltaCount: afterApplyStats.deltaCount,
      },
      staleRejections: { oldDocumentWithCurrentEpoch: oldDocumentError, oldDocumentOriginalEpoch: oldEpochError, currentNodeWithStaleEpoch: staleEpochError },
      finalStats: { ...afterApplyStats, bridgeSnapshotEpoch: afterApplySnapshot.epoch, bridgeRevision: loopback.bridge.revision },
    };
    console.log('continuity soak complete: cycles=' + args.cycles + ' transitions=' + transitions.length);
  } catch (error) {
    failure = error;
  } finally {
    const activeConnectionsBeforeStop = loopback.stats().activeConnections;
    for (const client of cdpClients) client.close();
    let browserExited = !browser || !pidAlive(browser.pid);
    if (browser && !browserExited) {
      spawnSync('taskkill', ['/PID', String(browser.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      const exitDeadline = Date.now() + 6000;
      while (Date.now() < exitDeadline && pidAlive(browser.pid)) await sleep(100);
      browserExited = !pidAlive(browser.pid);
    }
    await sleep(250);
    let stopError = null;
    try { await loopback.stop(); } catch (error) { stopError = error; }
    const afterStopStats = loopback.stats();
    let portReleased = false;
    if (bridgeAddress) { try { portReleased = !(await portReachable(bridgeAddress.host, bridgeAddress.port)); } catch { portReleased = false; } }
    await new Promise((resolveClose) => {
      const timer = setTimeout(resolveClose, 1500);
      fixtureServer.close(() => { clearTimeout(timer); resolveClose(); });
      if (typeof fixtureServer.closeAllConnections === 'function') fixtureServer.closeAllConnections();
    });
    const fixtureServerClosed = !fixtureServer.listening;
    let profileRemoved = false;
    if (!args.keepTemp) {
      for (let attempt = 0; attempt < 20 && existsSync(profileDir); attempt += 1) {
        try { rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* retried below */ }
        if (existsSync(profileDir)) await sleep(250);
      }
      profileRemoved = !existsSync(profileDir);
    }
    cleanup = {
      browserExited, activeConnections: afterStopStats.activeConnections, activeConnectionsBeforeStop,
      listening: afterStopStats.listening, portReleased, pendingCommands: afterStopStats.pendingCommands,
      profileRemoved, tempKept: args.keepTemp, stopError: stopError ? (stopError instanceof Error ? stopError.message : String(stopError)) : null,
      fixtureServerClosed,
    };
    if (summary) summary.cleanup = cleanup;
  }

  console.log('cleanup: ' + JSON.stringify(cleanup));
  if (summary) console.log('WEB_MV3_CONTINUITY_SOAK_E2E_RESULT=' + JSON.stringify(summary));
  if (failure) throw failure;
  assert.equal(cleanup.browserExited, true, 'browser must exit');
  assert.equal(cleanup.activeConnectionsBeforeStop, 1, 'one live connection should enter teardown');
  assert.equal(cleanup.activeConnections, 0, 'activeConnections must be 0 after cleanup');
  assert.equal(cleanup.listening, false, 'loopback bridge must stop listening');
  assert.equal(cleanup.portReleased, true, 'ephemeral loopback port must be released');
  assert.equal(cleanup.stopError, null, 'loopback stop must not error');
  assert.equal(cleanup.fixtureServerClosed, true, 'fixture HTTP server must be closed');
  if (!args.keepTemp) assert.equal(cleanup.profileRemoved, true, 'temporary browser profile must be removed');
}

main().catch((error) => {
  console.error('WEB_MV3_CONTINUITY_SOAK_E2E_FAILED: ' + (error && error.stack ? error.stack : String(error)));
  process.exitCode = 1;
});
