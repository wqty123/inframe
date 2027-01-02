#!/usr/bin/env node
/**
 * Real headless Edge E2E for the #374 unified circle-to-ask loop.
 *
 * Flow: freehand pointer circle on an L1-style overlay canvas in a real page ->
 * unpacked web-mv3 extension DOM snapshot -> zero-LLM circle hit over the
 * clipped DOM boxes -> runtime.observe intent/focus resolution -> localDo
 * question step -> adaptive typesetting + perceptual contrast replacement ->
 * Idiomorph in-place overlay update while a focused input keeps its exact
 * focus and selection. The captured circle also becomes a localDo curve
 * rendered by perfect-freehand as a closed, filled, quadratic SVG <path>
 * (never a raw <polyline>); the test then clears the overlay and verifies
 * zero residual nodes plus intact focus.
 * Final phase: real DOM scroll clears marked stale overlays in <16 ms; blur,
 * visibilitychange, resize and popstate clear their overlays too, leaving zero
 * residual overlay DOM nodes.
 *
 * It launches Edge with --headless=new and a fresh temporary --user-data-dir; the
 * browser process tree, temp profile and local servers are torn down in finally.
 *
 * Usage (repo root): npm run build && npm run web-mv3:build && npm run web-mv3:circle-e2e
 * (also alias: npm run web-mv3:circle-to-ask-e2e)
 */
import assert from 'node:assert/strict';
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
  console.log('Usage: node runtime/scripts/web-mv3-circle-localdo-e2e.mjs [--browser <path>] [--extension <dir>] [--timeout-ms <n>] [--keep-temp]');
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
    '<head><meta charset="utf-8"><title>Newtype MV3 Circle-to-Ask E2E</title>',
    '<style>',
    '  html,body{margin:0;padding:0;font-family:Arial,sans-serif;color:#0f172a}',
    '  #e2e-content{padding:24px 160px}',
    '  #e2e-heading{display:inline-block;margin:0;font-size:22px;line-height:30px}',
    '  #nt-circle-target{display:inline-block;width:320px;margin-top:240px;padding:8px 12px;font-size:18px;line-height:26px;border:1px solid #c7d2fe;background:#7a7a7a;color:#111}',
    '  #e2e-focus{display:block;width:260px;margin-top:48px;font-size:16px}',
    '  #nt-typeset-light{position:absolute;left:160px;top:480px;width:346px;height:70px;box-sizing:border-box;margin:0;padding:8px 12px;border:1px solid #c7d2fe;background:#eef2ff;color:#0f172a;font-size:18px;line-height:26px}',
    '  #nt-typeset-dark{position:absolute;left:540px;top:480px;width:346px;height:70px;box-sizing:border-box;margin:0;padding:8px 12px;border:1px solid #334155;background:#0f172a;color:#e2e8f0;font-size:18px;line-height:26px}',
    '  #newtype-l1-overlay{position:fixed;inset:0;pointer-events:none;z-index:2147483640}',
    '  #newtype-circle-canvas{position:fixed;inset:0;width:100vw;height:100vh;pointer-events:auto;cursor:crosshair;z-index:2147483641}',
    '  #newtype-l1-local-do-root{position:fixed;inset:0;z-index:2147483642}',
    '  .newtype-local-do-step{font:400 14px/1.4 Arial,sans-serif;color:#0f172a;background:#fff;border:2px solid #2563eb;border-radius:6px;padding:5px 8px;box-shadow:0 2px 8px rgba(15,23,42,.2)}',
    '</style></head>',
    '<body>',
    '<div id="e2e-content">',
    '  <h1 id="e2e-heading">Newtype Circle Hit E2E</h1>',
    '  <p id="nt-circle-target">Circle target DOM text block for hit testing.</p>',
    '  <input id="e2e-focus" value="focus probe value">',
    '  <p id="nt-typeset-light">Original light-background text</p>',
    '  <p id="nt-typeset-dark">Original dark-background text</p>',
    '</div>',
    '<div id="newtype-l1-overlay" aria-hidden="true">',
    '  <canvas id="newtype-circle-canvas"></canvas>',
    '  <div id="newtype-l1-local-do-root"></div>',
    '</div>',
    '<script type="importmap">{"imports":{"idiomorph":"/__vendor__/idiomorph.esm.js","perfect-freehand":"/__vendor__/perfect-freehand.esm.js"}}</script>',
    '<script type="module">',
    "import { morphLocalDoOverlay } from '/__runtime__/web-mv3/local-do-overlay.js';",
    "import { planWebMv3CircleToAskOverlay, createWebMv3CircleToAskOverlayLifecycle } from '/__runtime__/web-mv3/circle-to-ask-overlay.js';",
    'window.__ntLocalDoMorph = morphLocalDoOverlay;',
    'window.__ntCircleAskOverlayApi = { planWebMv3CircleToAskOverlay, createWebMv3CircleToAskOverlayLifecycle };',
    'window.__ntLocalDoReady = true;',
    '</script>',
    '<script type="module">',
    "import { createDynamicReflowController } from '/__runtime__/web-mv3/dynamic-reflow.js';",
    'window.__ntCreateDynamicReflowController = createDynamicReflowController;',
    'window.__ntDynamicReflowReady = true;',
    '</script>',
    '<script type="module">',
    "import defaultCatalog from '/__l1-host__/components/index.mjs';",
    'window.__ntL1Catalog = defaultCatalog;',
    'window.__ntL1CatalogReady = true;',
    '</script>',
    '<script>',
    '(() => {',
    "  const canvas = document.getElementById('newtype-circle-canvas');",
    "  const ctx = canvas.getContext('2d');",
    '  function resize() { canvas.width = window.innerWidth; canvas.height = window.innerHeight; }',
    '  resize(); window.addEventListener(\'resize\', resize);',
    '  let drawing = false; let points = []; let eventCount = 0; let trusted = true;',
    "  const mark = (event) => { if (event.isTrusted !== true) trusted = false; eventCount += 1; };",
    "  const pointOf = (event) => ({ x: event.clientX, y: event.clientY });",
    '  const draw = () => { ctx.clearRect(0,0,canvas.width,canvas.height); if (points.length < 2) return;',
    "    ctx.beginPath(); ctx.moveTo(points[0].x, points[0].y); for (const p of points) ctx.lineTo(p.x, p.y);",
    "    ctx.strokeStyle = '#2563eb'; ctx.lineWidth = 2.5; ctx.stroke(); };",
    "  canvas.addEventListener('pointerdown', (event) => { mark(event); if (event.button !== 0) return;",
    "    drawing = true; points = [pointOf(event)]; canvas.setPointerCapture(event.pointerId); event.preventDefault(); draw(); });",
    "  canvas.addEventListener('pointermove', (event) => { mark(event); if (!drawing) return; points.push(pointOf(event)); draw(); });",
    "  const finish = (event) => { mark(event); if (!drawing) return; drawing = false;",
    "    points.push(pointOf(event)); window.__ntCircleStroke = points.map((p) => ({ x: p.x, y: p.y }));",
    "    window.__ntCirclePointerInfo = { isTrusted: trusted, eventCount, pointerType: event.pointerType || null }; draw(); };",
    "  canvas.addEventListener('pointerup', finish); canvas.addEventListener('pointercancel', finish);",
    '  window.__ntEarliestScrollAt = null;',
    "  window.addEventListener('scroll', () => { if (window.__ntEarliestScrollAt === null) window.__ntEarliestScrollAt = performance.now(); }, { capture: true, passive: true });",
    '  window.__ntCircleReady = true;',
    '})();',
    '</script>',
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
  send(method, params = {}, timeoutMs = 20000) {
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

function check(condition, message) {
  if (!condition) throw new Error('assertion failed: ' + message);
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error && error.code === 'EPERM'; }
}


function pageProbeBefore() {
  const root = document.getElementById('newtype-l1-local-do-root');
  const step = root.querySelector('[data-local-do-step-id=circle-answer-1]');
  const textEl = step ? step.querySelector('.newtype-local-do-text') : null;
  const focus = document.getElementById('e2e-focus');
  focus.focus({ preventScroll: true });
  focus.setSelectionRange(2, 5);
  const rect = step ? step.getBoundingClientRect() : null;
  const computed = step ? getComputedStyle(step) : null;
  window.__ntOverlayProbe = {
    root, step, textNode: textEl ? textEl.firstChild : null,
    rect: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
  };
  window.__ntMutations = [];
  if (window.__ntObserver) window.__ntObserver.disconnect();
  window.__ntObserver = new MutationObserver((records) => {
    for (const m of records) {
      window.__ntMutations.push({
        type: m.type, added: m.addedNodes.length, removed: m.removedNodes.length,
        attribute: m.attributeName || null,
      });
    }
  });
  window.__ntObserver.observe(root, { subtree: true, childList: true, characterData: true, attributes: true });
  return JSON.stringify({
    stepFound: !!step, textNodeFound: !!(textEl && textEl.firstChild),
    text: textEl ? textEl.textContent : null,
    activeId: document.activeElement && document.activeElement.id,
    selectionStart: focus.selectionStart, selectionEnd: focus.selectionEnd,
    stepRect: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
    clientWidth: step ? step.clientWidth : null,
    clientHeight: step ? step.clientHeight : null,
    scrollWidth: step ? step.scrollWidth : null,
    scrollHeight: step ? step.scrollHeight : null,
    overflowX: step ? step.scrollWidth > step.clientWidth + 0.5 : null,
    overflowY: step ? step.scrollHeight > step.clientHeight + 0.5 : null,
    targetObjectId: step ? step.getAttribute('data-local-do-target-object-id') : null,
    fontSizePx: computed ? computed.fontSize : null,
    lineHeightPx: computed ? computed.lineHeight : null,
    color: computed ? computed.color : null,
    backgroundColor: computed ? computed.backgroundColor : null,
  });
}

function pageProbeAfter() {
  const root = document.getElementById('newtype-l1-local-do-root');
  const step = root.querySelector('[data-local-do-step-id=circle-answer-1]');
  const textEl = step ? step.querySelector('.newtype-local-do-text') : null;
  const focus = document.getElementById('e2e-focus');
  const rect = step ? step.getBoundingClientRect() : null;
  const computed = step ? getComputedStyle(step) : null;
  return JSON.stringify({
    activeId: document.activeElement && document.activeElement.id,
    selectionStart: focus.selectionStart, selectionEnd: focus.selectionEnd,
    sameRoot: root === window.__ntOverlayProbe.root,
    sameStep: step === window.__ntOverlayProbe.step,
    sameTextNode: !!(textEl && textEl.firstChild === window.__ntOverlayProbe.textNode),
    text: textEl ? textEl.textContent : null,
    stepConnected: !!(step && step.isConnected),
    stepRect: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
    clientWidth: step ? step.clientWidth : null,
    clientHeight: step ? step.clientHeight : null,
    scrollWidth: step ? step.scrollWidth : null,
    scrollHeight: step ? step.scrollHeight : null,
    overflowX: step ? step.scrollWidth > step.clientWidth + 0.5 : null,
    overflowY: step ? step.scrollHeight > step.clientHeight + 0.5 : null,
    fontSizePx: computed ? computed.fontSize : null,
    lineHeightPx: computed ? computed.lineHeight : null,
    color: computed ? computed.color : null,
    backgroundColor: computed ? computed.backgroundColor : null,
    mutations: window.__ntMutations,
  });
}

function pageProbeCurve() {
  const root = document.getElementById('newtype-l1-local-do-root');
  const step = root ? root.querySelector('[data-local-do-step-id=circle-ink-1]') : null;
  const svg = step ? step.querySelector('svg.newtype-local-do-curve') : null;
  const path = svg ? svg.querySelector('path.newtype-local-do-ink') : null;
  const d = path ? (path.getAttribute('d') || '') : '';
  const focus = document.getElementById('e2e-focus');
  const rect = svg ? svg.getBoundingClientRect() : null;
  const bbox = path && typeof path.getBBox === 'function' ? path.getBBox() : null;
  const style = svg ? getComputedStyle(svg) : null;
  return JSON.stringify({
    rootFound: !!root, stepFound: !!step, stepConnected: !!(step && step.isConnected),
    svgFound: !!svg, pathFound: !!path,
    pathCount: root ? root.querySelectorAll('path.newtype-local-do-ink').length : -1,
    polylineCount: root ? root.querySelectorAll('polyline').length : -1,
    dLength: d.length, dStartsM: d.startsWith('M'), dEndsZ: d.endsWith('Z'),
    quadraticSegments: (d.match(/Q/g) || []).length,
    lineSegments: (d.match(/L/g) || []).length,
    fill: path ? path.getAttribute('fill') : null,
    fillRule: path ? path.getAttribute('fill-rule') : null,
    stroke: path ? path.getAttribute('stroke') : null,
    renderer: path ? path.getAttribute('data-ink-renderer') : null,
    viewBox: svg ? svg.getAttribute('viewBox') : null,
    svgWidth: rect ? rect.width : null, svgHeight: rect ? rect.height : null,
    bbox: bbox ? { x: bbox.x, y: bbox.y, width: bbox.width, height: bbox.height } : null,
    pathLength: path && typeof path.getTotalLength === 'function' ? path.getTotalLength() : null,
    pointerEvents: style ? style.pointerEvents : null,
    activeId: document.activeElement && document.activeElement.id,
    selectionStart: focus.selectionStart, selectionEnd: focus.selectionEnd,
    documentHasFocus: document.hasFocus(),
    stepTargetObjectId: step ? step.getAttribute('data-local-do-target-object-id') : null,
  });
}

function pageProbeCleared() {
  const root = document.getElementById('newtype-l1-local-do-root');
  const focus = document.getElementById('e2e-focus');
  return JSON.stringify({
    rootFound: !!root,
    childCount: root ? root.childElementCount : -1,
    stepCount: root ? root.querySelectorAll('[data-local-do-step-id]').length : -1,
    svgCount: root ? root.querySelectorAll('svg').length : -1,
    pathCount: root ? root.querySelectorAll('path').length : -1,
    polylineCount: root ? root.querySelectorAll('polyline').length : -1,
    activeId: document.activeElement && document.activeElement.id,
    selectionStart: focus.selectionStart, selectionEnd: focus.selectionEnd,
    documentHasFocus: document.hasFocus(),
  });
}

function pageTypesetProbe(stepId) {
  const root = document.getElementById('newtype-l1-local-do-root');
  const step = root.querySelector('[data-local-do-step-id="' + stepId + '"]');
  if (!step) return JSON.stringify({ found: false, stepId });
  const textEl = step.querySelector('.newtype-local-do-text');
  const rect = step.getBoundingClientRect();
  const cs = getComputedStyle(step);
  let textRect = null;
  let textInside = false;
  if (textEl) {
    const range = document.createRange();
    range.selectNodeContents(textEl);
    const rects = Array.from(range.getClientRects()).map((r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }));
    if (rects.length > 0) {
      textRect = {
        left: Math.min(...rects.map((r) => r.left)), top: Math.min(...rects.map((r) => r.top)),
        right: Math.max(...rects.map((r) => r.right)), bottom: Math.max(...rects.map((r) => r.bottom)),
      };
      textInside = rects.every((r) => r.left >= rect.left - 0.5 && r.top >= rect.top - 0.5 && r.right <= rect.right + 0.5 && r.bottom <= rect.bottom + 0.5);
    }
  }
  return JSON.stringify({
    found: true, stepId, rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    clientWidth: step.clientWidth, clientHeight: step.clientHeight, scrollWidth: step.scrollWidth, scrollHeight: step.scrollHeight,
    overflowX: step.scrollWidth > step.clientWidth + 0.5, overflowY: step.scrollHeight > step.clientHeight + 0.5,
    color: cs.color, backgroundColor: cs.backgroundColor, fontSize: cs.fontSize, lineHeight: cs.lineHeight,
    text: textEl ? textEl.textContent : null, textRect, textInside,
  });
}

function pageInlineMaskProbe(wrapperId) {
  const wrapper = document.getElementById(wrapperId);
  const el = wrapper && wrapper.firstElementChild;
  if (!el) return JSON.stringify({ found: false, wrapperId });
  const rect = el.getBoundingClientRect();
  const cs = getComputedStyle(el);
  const range = document.createRange();
  range.selectNodeContents(el);
  const rects = Array.from(range.getClientRects()).map((r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom }));
  let textRect = null;
  let textInside = false;
  if (rects.length > 0) {
    textRect = {
      left: Math.min(...rects.map((r) => r.left)), top: Math.min(...rects.map((r) => r.top)),
      right: Math.max(...rects.map((r) => r.right)), bottom: Math.max(...rects.map((r) => r.bottom)),
    };
    textInside = rects.every((r) => r.left >= rect.left - 0.5 && r.top >= rect.top - 0.5 && r.right <= rect.right + 0.5 && r.bottom <= rect.bottom + 0.5);
  }
  return JSON.stringify({
    found: true, wrapperId, rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    clientWidth: el.clientWidth, clientHeight: el.clientHeight, scrollWidth: el.scrollWidth, scrollHeight: el.scrollHeight,
    overflowX: el.scrollWidth > el.clientWidth + 0.5, overflowY: el.scrollHeight > el.clientHeight + 0.5,
    color: cs.color, backgroundColor: cs.backgroundColor, fontSize: cs.fontSize, lineHeight: cs.lineHeight,
    text: el.textContent, textRect, textInside, dataWidget: el.getAttribute('data-ui-widget'),
  });
}

function pageAddStaleOverlays(ids) {
  const root = document.getElementById('newtype-l1-local-do-root');
  for (const id of ids) {
    const el = document.createElement('div');
    el.id = id;
    el.setAttribute('data-newtype-web-mv3-overlay', id);
    el.setAttribute('aria-hidden', 'true');
    el.style.cssText = 'position:absolute;left:0;top:0;width:1px;height:1px;pointer-events:none;';
    root.appendChild(el);
  }
  return JSON.stringify({ present: Array.from(root.querySelectorAll('[data-newtype-web-mv3-overlay]')).map((el) => el.id) });
}

function pageArmScrollCleanupProbe() {
  window.__ntStaleCleanupProbe = { scrollEvents: 0, scrollEventAt: null, removedAt: null, beforeCount: 0, afterCount: null };
  const state = window.__ntStaleCleanupProbe;
  state.beforeCount = document.querySelectorAll('[data-newtype-web-mv3-overlay]').length;
  window.__ntStaleScrollListener = () => {
    state.scrollEvents += 1;
    if (state.scrollEventAt === null) state.scrollEventAt = performance.now();
  };
  window.addEventListener('scroll', window.__ntStaleScrollListener, { capture: true, passive: true });
  if (window.__ntStaleObserver) window.__ntStaleObserver.disconnect();
  window.__ntStaleObserver = new MutationObserver(() => {
    if (state.removedAt !== null) return;
    if (document.querySelectorAll('[data-newtype-web-mv3-overlay]').length === 0) {
      state.removedAt = performance.now();
      state.afterCount = 0;
    }
  });
  window.__ntStaleObserver.observe(document.documentElement, { subtree: true, childList: true });
  return JSON.stringify({ armed: true, beforeCount: state.beforeCount, scrollY: window.scrollY });
}

function pageDispatchStaleEvent(kind, id) {
  const root = document.getElementById('newtype-l1-local-do-root');
  const el = document.createElement('div');
  el.id = id;
  el.setAttribute('data-newtype-web-mv3-overlay', id);
  el.setAttribute('aria-hidden', 'true');
  el.style.cssText = 'position:absolute;left:0;top:0;width:1px;height:1px;pointer-events:none;';
  root.appendChild(el);
  const before = document.querySelectorAll('[data-newtype-web-mv3-overlay]').length;
  const startedAt = performance.now();
  if (kind === 'visibilitychange') document.dispatchEvent(new Event('visibilitychange'));
  else window.dispatchEvent(new Event(kind));
  const finishedAt = performance.now();
  return JSON.stringify({
    kind, before, after: document.querySelectorAll('[data-newtype-web-mv3-overlay]').length,
    elapsedMs: finishedAt - startedAt,
    activeId: document.activeElement && document.activeElement.id,
    selectionStart: document.getElementById('e2e-focus').selectionStart,
    selectionEnd: document.getElementById('e2e-focus').selectionEnd,
    scrollY: window.scrollY,
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const extensionDir = resolve(args.extension || join(root, 'runtime', 'dist', 'web-mv3-extension'));
  const browserPath = resolveBrowser(args.browser);
  check(existsSync(join(extensionDir, 'manifest.json')), 'built extension manifest missing at ' + extensionDir);
  const manifest = JSON.parse(readFileSync(join(extensionDir, 'manifest.json'), 'utf8'));
  const swFile = manifest.background && manifest.background.service_worker;
  check(typeof swFile === 'string' && swFile.length > 0, 'manifest background.service_worker missing');
  check(manifest.manifest_version === 3, 'manifest must be MV3');

  const runtime = await import(pathToFileURL(join(root, 'runtime', 'dist', 'src', 'web-mv3', 'index.js')).href);
  const { NewtypeRuntime } = await import(pathToFileURL(join(root, 'runtime', 'dist', 'src', 'bridge.js')).href);
  const localDo = await import(pathToFileURL(join(root, 'runtime', 'dist', 'src', 'local-do-steps.js')).href);
  const {
    WebMv3Bridge, validateWebMv3Manifest, listWebMv3ManifestFiles, webBlockNodeId,
    webMv3CircleHitCandidates, hitTestWebMv3Circle, circleHitToLocalDoAnnotationStep,
    webMv3CircleLocalDoProtocol, WEB_MV3_CIRCLE_HIT_SOURCE, circleStrokeToLocalDoCurveStep, planWebMv3LiveTextReplacement,
    runWebMv3CircleToAsk, adaptLocalDoAnnotationStep,
    planWebMv3OcclusionPlacement, occlusionOverlapArea, ZERO_OCCLUSION_CHROME,
    planWebMv3CircleToAskOverlay,
  } = runtime;
  const { validateLocalDoProtocol, applyLocalDoProtocol } = localDo;
  const coreRuntime = await import(pathToFileURL(join(root, 'runtime', 'dist', 'src', 'index.js')).href);
  const { planInlineMaskTextProps, measurePerceptualPair } = coreRuntime;
  const feedbackGate = await import(pathToFileURL(join(root, 'runtime', 'dist', 'src', 'web-mv3', 'local-first-feedback-gate.js')).href);
  const { LOCAL_FIRST_FEEDBACK_ONE_FRAME_BUDGET_MS: frameBudgetMs } = feedbackGate;
  const validatedManifest = validateWebMv3Manifest(manifest);
  for (const file of listWebMv3ManifestFiles(validatedManifest)) check(existsSync(join(extensionDir, file)), 'extension missing referenced file: ' + file);

  const pageHtml = fixtureHtml();
  const pageRequestTimes = [];
  const httpServer = http.createServer((req, res) => {
    const pathName = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathName === '/' || pathName === '/e2e') {
      pageRequestTimes.push(Date.now());
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(pageHtml);
      return;
    }
    let file = null;
    if (pathName === '/__vendor__/idiomorph.esm.js') {
      file = join(root, 'node_modules', 'idiomorph', 'dist', 'idiomorph.esm.js');
    } else if (pathName === '/__vendor__/perfect-freehand.esm.js') {
      file = join(root, 'node_modules', 'perfect-freehand', 'dist', 'esm', 'index.mjs');
    } else if (pathName.startsWith('/__runtime__/')) {
      const rel = decodeURIComponent(pathName.slice('/__runtime__/'.length));
      if (rel.includes('..') || rel.startsWith('/')) { res.writeHead(404); res.end('bad path'); return; }
      file = join(root, 'runtime', 'dist', 'src', rel);
    } else if (pathName.startsWith('/__l1-host__/')) {
      const rel = decodeURIComponent(pathName.slice('/__l1-host__/'.length));
      if (rel.includes('..') || rel.startsWith('/')) { res.writeHead(404); res.end('bad path'); return; }
      file = join(root, 'native', 'win-layer1', 'assets', 'l1-host', rel);
    }
    if (file !== null && existsSync(file)) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
      res.end(readFileSync(file));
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

  const profileDir = mkdtempSync(join(tmpdir(), 'newtype-web-mv3-circle-e2e-'));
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
  let ntRuntime = null;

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

    await waitForTarget(debugPort, (t) => t.type === 'page' && typeof t.url === 'string'
      && t.url.startsWith('http://127.0.0.1:' + httpPort), args.timeoutMs, 'created fixture page target');
    const swTarget = await waitForTarget(debugPort, (t) => t.type === 'service_worker' && typeof t.url === 'string'
      && t.url.endsWith('/' + swFile), 15000, 'MV3 service_worker target ' + swFile);
    const extensionId = /^chrome-extension:\/\/([^/]+)\//.exec(swTarget.url)?.[1] || null;
    check(extensionId, 'could not parse extension id from ' + swTarget.url);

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
    check(stored && stored.bridgeUrl === bridgeUrl, 'storage write did not stick: ' + JSON.stringify(stored));
    await sleep(120);
    await swCdp.send('Runtime.evaluate', {
      expression: 'setTimeout(() => chrome.runtime.reload(), 80); "reload-scheduled"', returnByValue: true,
    });
    swCdp.close();

    const hello = await waitForRecord(wsBridge.records, 0,
      (r) => r.json && r.json.type === 'newtype-web-mv3:hello', args.timeoutMs, 'bridge hello frame after extension reload');
    check(hello.json.protocol === 'newtype.web-mv3' && hello.json.version === 1, 'unexpected bridge hello: ' + hello.text);

    const pageAfter = await waitForTarget(debugPort, (t) => t.type === 'page' && t.url === pageUrl, 10000, 'fixture page after reload');
    const pageCdp = new CdpClient(pageAfter.webSocketDebuggerUrl);
    await pageCdp.connect();
    cdpClients.push(pageCdp);
    let browserProduct = 'unknown';
    try {
      const versionInfo = await pageCdp.send('Browser.getVersion', {});
      if (versionInfo && typeof versionInfo.product === 'string') browserProduct = versionInfo.product;
    } catch { /* recorded as unknown if this browser does not expose Browser.getVersion */ }

    const evaluate = async (expression, awaitPromise = false) => {
      const result = await pageCdp.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
      if (result.exceptionDetails) throw new Error('page evaluation failed: ' + JSON.stringify(result.exceptionDetails));
      return result.result ? result.result.value : undefined;
    };

    await pageCdp.send('Page.reload', { ignoreCache: true });

    const snapshotIndex = wsBridge.records.length;
    const snapshotRecord = await waitForRecord(wsBridge.records, snapshotIndex,
      (r) => r.json && r.json.type === 'newtype-web-mv3:data' && r.json.message && r.json.message.kind === 'snapshot',
      args.timeoutMs, 'WebPageSnapshot frame after page reload');
    const snapshot = snapshotRecord.json.message;
    check(snapshot.protocol === 'newtype.web-mv3' && snapshot.version === 1, 'bad snapshot protocol');
    check(snapshot.url === pageUrl, 'snapshot url mismatch: ' + snapshot.url);
    check(snapshot.title === 'Newtype MV3 Circle-to-Ask E2E', 'snapshot title mismatch: ' + snapshot.title);

    await waitFor(async () => (await evaluate('typeof window.__ntLocalDoMorph === "function" && typeof window.__ntCircleAskOverlayApi === "object" && window.__ntCircleReady === true && window.__ntDynamicReflowReady === true')) === true,
      args.timeoutMs, 'page localDo / circle-to-ask overlay / dynamic reflow modules and circle canvas ready');

    const targetBlock = snapshot.blocks.find((b) => b.selector === '#nt-circle-target');
    check(targetBlock && targetBlock.text === 'Circle target DOM text block for hit testing.', 'real DOM circle target block missing: '
      + JSON.stringify(snapshot.blocks.map((b) => ({ selector: b.selector, text: b.text }))));
    check(targetBlock.visible === true, 'circle target must be visible');
    const targetId = webBlockNodeId(snapshot.documentKey, targetBlock.ref);
    const candidates = webMv3CircleHitCandidates(snapshot);
    const targetCandidate = candidates.find((c) => c.id === targetId);
    check(targetCandidate, 'target block did not become a circle candidate');
    assert.equal(targetCandidate.source, WEB_MV3_CIRCLE_HIT_SOURCE);
    assert.equal(targetCandidate.label, 'Circle target DOM text block for hit testing.');

    const layout = { hwnd: 4242, clientWidth: snapshot.viewport.width, clientHeight: snapshot.viewport.height };
    const bridge = new WebMv3Bridge({ layout });
    const ingestStarted = performance.now();
    const update = bridge.ingest(snapshot);
    const bridgeIngestMs = performance.now() - ingestStarted;
    check(update.nodes.length >= snapshot.blocks.length, 'LivingNode projection dropped blocks');

    const box = targetCandidate.box;
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    const rx = box.width / 2 + 24;
    const ry = box.height / 2 + 22;
    const strokePoints = [];
    for (let i = 0; i < 28; i += 1) {
      const angle = -Math.PI / 2 + (i * 2 * Math.PI) / 28;
      const wobble = 1 + 0.035 * Math.sin(i * 2.7);
      strokePoints.push({ x: cx + Math.cos(angle) * rx * wobble, y: cy + Math.sin(angle) * ry * wobble });
    }
    strokePoints.push({ ...strokePoints[0] });

    const first = strokePoints[0];
    await pageCdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: first.x, y: first.y, button: 'none', buttons: 0 });
    await pageCdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: first.x, y: first.y, button: 'left', buttons: 1, clickCount: 1 });
    for (const point of strokePoints.slice(1, -1)) {
      await pageCdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, button: 'left', buttons: 1 });
    }
    const last = strokePoints[strokePoints.length - 1];
    await pageCdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: last.x, y: last.y, button: 'left', buttons: 0, clickCount: 1 });
    const pointerUpAt = Date.now();

    const rawStroke = await evaluate('JSON.stringify({ stroke: window.__ntCircleStroke || null, info: window.__ntCirclePointerInfo || null })');
    const parsedStroke = JSON.parse(rawStroke);
    const stroke = parsedStroke.stroke;
    const pointerInfo = parsedStroke.info;
    check(Array.isArray(stroke) && stroke.length >= 8, 'freehand pointer stroke was not recorded: ' + JSON.stringify(parsedStroke));
    check(pointerInfo && pointerInfo.isTrusted === true, 'circle stroke must come from trusted pointer events: ' + JSON.stringify(pointerInfo));
    check(pointerInfo.eventCount >= 10, 'pointer event count too small: ' + JSON.stringify(pointerInfo));

    const backgroundString = await evaluate('getComputedStyle(document.getElementById("nt-circle-target")).backgroundColor');
    const backgroundMatch = /^rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(String(backgroundString));
    check(backgroundMatch, 'target background is not an opaque CSS RGB colour: ' + backgroundString);
    const background = [Number(backgroundMatch[1]), Number(backgroundMatch[2]), Number(backgroundMatch[3])];
    assert.deepEqual(background, [122, 122, 122]);

    const question = 'What is this circled DOM text block?';
    ntRuntime = new NewtypeRuntime();
    await ntRuntime.start();
    const ask = runWebMv3CircleToAsk(ntRuntime, snapshot, stroke, {
      question,
      hwnd: 4242,
      stepId: 'circle-answer-1',
      style: { strokeColor: '#2563eb', fillColor: '#eff6ff', strokeWidth: 2, fontSize: 18, lineHeight: 1.45, boxFit: true },
      interactive: false,
    });
    const pointerUpToAskMs = Date.now() - pointerUpAt;
    const observed = ask.observe;
    check(observed && ask.observeRequest && ask.questionStep && ask.questionProtocol, 'circle-to-ask did not produce the observe/localDo output');
    if (!observed || !ask.observeRequest || !ask.questionStep || !ask.questionProtocol) throw new Error('circle-to-ask output missing');
    const hitResult = ask.hitTest;
    const theHit = ask.selected;
    check(theHit, 'circle-to-ask found no structured DOM hit: ' + JSON.stringify(hitResult));
    if (!theHit) throw new Error('circle-to-ask found no hit');
    assert.equal(ask.status, 'needs_model');
    assert.equal(ask.protocol, 'newtype.circle-to-ask.v1');
    assert.equal(theHit.reference.id, targetId, 'hit selected the wrong DOM node: ' + JSON.stringify(theHit.reference));
    assert.equal(theHit.reference.source, WEB_MV3_CIRCLE_HIT_SOURCE);
    check(theHit.contextSlice.label.includes('Circle target DOM text block'), 'hit label must be the real DOM text block');
    assert.equal(hitResult.fallback, null);
    check(hitResult.hits.length >= 1);
    check(ask.timings.hitTestMs < 100, 'zero-LLM hit test exceeded 100ms sanity bound (load spike): ' + ask.timings.hitTestMs.toFixed(2) + 'ms');
    check(theHit.score > 0.75, 'circle must fully contain the DOM box: score=' + theHit.score);
    assert.equal(ask.focusResolved, true, 'selection attention cue must resolve the circle target in observe.focus');
    assert.equal(observed.focus?.resolvedCandidate?.id, targetId);
    assert.equal(observed.intent, question);
    assert.equal(observed.viewMode, 'full');
    assert.equal(ask.observeRequest.intent, question);
    assert.equal(ask.observeRequest.viewMode, 'full');
    assert.equal(ask.observeRequest.candidates?.length, snapshot.blocks.length);
    assert.equal(ask.candidateCount, snapshot.blocks.length);
    assert.ok(observed.spatialObjects?.some((o) => o.objectId === targetId), 'observe.spatialObjects must include the selected DOM node');
    assert.deepEqual(ask.selectionPoint, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
    assert.equal(ask.questionStep.stepId, 'circle-answer-1');
    assert.equal(ask.questionStep.text, question);
    assert.equal(ask.questionStep.targetObjectId, targetId);

    const questionProtocol = validateLocalDoProtocol(ask.questionProtocol);
    assert.equal(questionProtocol.ok, true);
    if (!questionProtocol.ok) throw new Error('circle-to-ask localDo protocol invalid: ' + JSON.stringify(questionProtocol.issues));
    assert.equal(questionProtocol.value.mode, 'replace');
    const state1 = applyLocalDoProtocol(undefined, questionProtocol.value);

    const morph1Started = performance.now();
    const stats1 = await evaluate('window.__ntLocalDoMorph(document.getElementById("newtype-l1-local-do-root"), ' + JSON.stringify(state1.steps) + ')');
    const morph1Ms = performance.now() - morph1Started;
    check(stats1 && stats1.added > 0, 'first localDo overlay update should add nodes: ' + JSON.stringify(stats1));

    const probeBeforeRaw = await evaluate('(' + pageProbeBefore.toString() + ')()');
    const probeBefore = JSON.parse(probeBeforeRaw);
    check(probeBefore.stepFound && probeBefore.textNodeFound, 'first localDo overlay step missing: ' + probeBeforeRaw);
    assert.equal(probeBefore.text, question);
    assert.equal(probeBefore.activeId, 'e2e-focus');
    assert.equal(probeBefore.selectionStart, 2);
    assert.equal(probeBefore.selectionEnd, 5);
    assert.equal(probeBefore.targetObjectId, targetId);
    assert.equal(probeBefore.fontSizePx, '18px');
    assert.equal(ask.questionStep.style?.boxFit, true, 'circle question localDo must use the PR415 exact box');
    assert.equal(probeBefore.overflowX, false, 'adaptive initial annotation overflowed X: ' + JSON.stringify(probeBefore));
    assert.equal(probeBefore.overflowY, false, 'adaptive initial annotation overflowed Y: ' + JSON.stringify(probeBefore));
    for (const key of ['x', 'y', 'width', 'height']) {
      check(Math.abs(probeBefore.stepRect[key] - targetBlock.rect[key]) <= 0.6, 'adaptive initial annotation moved off its DOM bounds: ' + key + ' ' + JSON.stringify(probeBefore.stepRect) + ' vs ' + JSON.stringify(targetBlock.rect));
    }

    const answerText = 'This circled DOM text block is a real page element captured through the MV3 snapshot.';
    const replacement = adaptLocalDoAnnotationStep(ask.questionStep, answerText, { background });
    assert.equal(replacement.typeset.ok, true);
    check(replacement.typeset.strategy === 'font_shrink' || replacement.typeset.strategy === 'line_height_adjust',
      'expected adaptive shrink for the long answer, got ' + replacement.typeset.strategy);
    check(replacement.typeset.fontSize < replacement.previousFontSize, 'adaptive replacement must shrink the font');
    assert.equal(replacement.typeset.truncated, false);
    assert.equal(replacement.step.stepId, 'circle-answer-1');
    assert.equal(replacement.step.targetObjectId, targetId);
    assert.equal(replacement.step.text, answerText);
    assert.equal(replacement.step.style?.boxFit, true, 'adaptive replacement must use the PR415 exact box');
    assert.equal(replacement.step.style?.fontSize, replacement.typeset.fontSize);
    assert.equal(replacement.step.style?.lineHeight, replacement.typeset.lineHeight);
    assert.equal(replacement.contrast?.ok, true);
    assert.equal(replacement.contrast?.strategy, 'plate');
    assert.ok(replacement.contrast?.plate);
    assert.ok(String(replacement.step.style?.textColor).startsWith('rgb('));
    assert.ok(String(replacement.step.style?.fillColor).startsWith('rgba('));
    const replacementProtocol = validateLocalDoProtocol(replacement.protocol);
    assert.equal(replacementProtocol.ok, true);
    if (!replacementProtocol.ok) throw new Error('adaptive replace localDo protocol invalid');
    assert.equal(replacementProtocol.value.mode, 'append');
    const state2 = applyLocalDoProtocol(state1, replacementProtocol.value);
    check(state2.steps.length === 1 && state2.steps[0].text === answerText, 'append localDo must replace the same stepId in place');

    const morph2Started = performance.now();
    const stats2 = await evaluate('window.__ntLocalDoMorph(document.getElementById("newtype-l1-local-do-root"), ' + JSON.stringify(state2.steps) + ')');
    const morph2Ms = performance.now() - morph2Started;
    await sleep(80);

    const afterRaw = await evaluate('(' + pageProbeAfter.toString() + ')()');
    const after = JSON.parse(afterRaw);
    assert.equal(after.activeId, 'e2e-focus', 'page input focus must survive the localDo overlay update');
    assert.equal(after.selectionStart, 2, 'selection start must survive the localDo overlay update');
    assert.equal(after.selectionEnd, 5, 'selection end must survive the localDo overlay update');
    assert.equal(after.sameRoot, true);
    assert.equal(after.sameStep, true, 'Idiomorph must reuse the existing overlay step element');
    assert.equal(after.sameTextNode, true, 'Idiomorph must mutate the existing text node instead of replacing it');
    assert.equal(after.stepConnected, true);
    assert.equal(after.text, answerText);
    assert.equal(after.overflowX, false, 'adaptive appended annotation overflowed X: ' + JSON.stringify(after));
    assert.equal(after.overflowY, false, 'adaptive appended annotation overflowed Y: ' + JSON.stringify(after));
    for (const key of ['x', 'y', 'width', 'height']) {
      check(Math.abs(after.stepRect[key] - targetBlock.rect[key]) <= 0.6, 'adaptive appended annotation moved off its DOM bounds: ' + key + ' ' + JSON.stringify(after.stepRect) + ' vs ' + JSON.stringify(targetBlock.rect));
    }
    assert.equal(stats2.removed, 0, 'in-place text update must remove no overlay nodes: ' + JSON.stringify(stats2));
    assert.equal(stats2.added, 0, 'in-place text update must add no overlay nodes: ' + JSON.stringify(stats2));
    assert.equal(stats2.morphed > 0, true);
    assert.ok(after.mutations.some((m) => m.type === 'characterData'), 'expected a characterData mutation: ' + JSON.stringify(after.mutations));
    assert.ok(after.mutations.every((m) => m.removed === 0), 'no overlay nodes should be removed: ' + JSON.stringify(after.mutations));
    assert.deepEqual(after.stepRect, probeBefore.stepRect, 'overlay position/size must not jump on the incremental update');
    check(Math.abs(parseFloat(after.fontSizePx) - replacement.typeset.fontSize) < 0.01,
      'computed font-size must match the adaptive solver: ' + after.fontSizePx + ' vs ' + replacement.typeset.fontSize);
    check(parseFloat(after.fontSizePx) < parseFloat(probeBefore.fontSizePx), 'computed font size must shrink from the question style');
    check(after.color.replace(/\s/g, '') === 'rgb(20,20,20)', 'perceptual foreground must reach computed CSS: ' + after.color);
    check(String(after.backgroundColor).startsWith('rgba('), 'contrast plate must reach computed CSS: ' + after.backgroundColor);

    // #374: real DOM (light/dark) -> adaptive typesetting + OKLab/OKLCH contrast -> localDo overlay.
    const typesetTargets = [
      {
        stepId: 'typeset-light', selector: '#nt-typeset-light', background: [238, 242, 255],
        ink: 'rgb(20, 20, 20)',
        text: 'Adaptive live replacement for the light paper tile: complete bounds, complete story, zero clipped glyphs.',
      },
      {
        stepId: 'typeset-dark', selector: '#nt-typeset-dark', background: [15, 23, 42],
        ink: 'rgb(245, 245, 245)',
        text: 'Dark canvas, OKLab contrast ink; the entire replacement stays inside this card without overflow or clipping.',
      },
    ];
    const typesetPlans = [];
    for (const request of typesetTargets) {
      const block = snapshot.blocks.find((entry) => entry.selector === request.selector);
      check(block && block.visible === true, 'typeset target block missing: ' + request.selector + ' blocks=' + JSON.stringify(snapshot.blocks.map((b) => b.selector)));
      assert.deepEqual(block.backgroundRgb, request.background, request.selector + ' backgroundRgb must come from the real DOM sample');
      const node = webBlockNodeId(snapshot.documentKey, block.ref);
      const plan = planWebMv3LiveTextReplacement(snapshot, node, request.text, { stepId: request.stepId });
      check(plan && plan.ok, request.stepId + ' adaptive plan failed: ' + JSON.stringify(plan && { strategy: plan.typeset.strategy, font: plan.typeset.fontSize, contrast: plan.contrast.strategy }));
      assert.equal(plan.typeset.overflowX, false);
      assert.equal(plan.typeset.overflowY, false);
      assert.equal(plan.typeset.truncated, false);
      assert.equal(plan.typeset.droppedAnchors, 0);
      assert.ok(plan.typeset.fontSize >= 10, 'hard min font-size');
      assert.ok(plan.contrast.minDeltaE >= 0.5 - 1e-9);
      assert.ok(plan.contrast.minDeltaL >= 0.25 - 1e-9);
      assert.equal(plan.step.style && plan.step.style.textColor, request.ink, request.stepId + ' ink');
      assert.equal(plan.step.style && plan.step.style.fillColor, 'transparent');
      assert.equal(plan.step.style && plan.step.style.boxFit, true);
      assert.equal(plan.step.targetObjectId, node);
      typesetPlans.push({ ...request, block, node, plan });
    }

    const typesetProtocol = validateLocalDoProtocol({
      protocol: 'newtype.local-do.v1', mode: 'append', playback: 'immediate', steps: typesetPlans.map((entry) => entry.plan.step),
    });
    check(typesetProtocol.ok, 'typeset localDo protocol invalid: ' + JSON.stringify(typesetProtocol.issues));
    const state3 = applyLocalDoProtocol(state2, typesetProtocol.value);
    assert.equal(state3.steps.length, 3);
    const morph3Started = performance.now();
    const stats3 = await evaluate('window.__ntLocalDoMorph(document.getElementById("newtype-l1-local-do-root"), ' + JSON.stringify(state3.steps) + ')');
    const morph3Ms = performance.now() - morph3Started;
    await sleep(80);

    const typesetProbes = {};
    for (const entry of typesetPlans) {
      const probe = JSON.parse(await evaluate('(' + pageTypesetProbe.toString() + ')(' + JSON.stringify(entry.stepId) + ')'));
      typesetProbes[entry.stepId] = probe;
      check(probe.found, entry.stepId + ' probe missing');
      assert.equal(probe.overflowX, false, entry.stepId + ' overflowed horizontally: ' + JSON.stringify(probe));
      assert.equal(probe.overflowY, false, entry.stepId + ' overflowed vertically: ' + JSON.stringify(probe));
      assert.equal(probe.textInside, true, entry.stepId + ' glyph rects escaped the bounded box: ' + JSON.stringify(probe));
      assert.equal(probe.text, entry.text);
      assert.equal(probe.color, entry.ink, entry.stepId + ' rendered ink');
      for (const key of ['x', 'y', 'width', 'height']) {
        check(Math.abs(probe.rect[key] - entry.block.rect[key]) <= 0.6, entry.stepId + ' did not preserve layout bounds: ' + key + ' ' + JSON.stringify(probe.rect) + ' vs ' + JSON.stringify(entry.block.rect));
      }
      assert.ok(Math.abs(Number.parseFloat(probe.fontSize) - entry.plan.typeset.fontSize) <= 0.06,
        entry.stepId + ' rendered font does not match solver: ' + probe.fontSize + ' vs ' + entry.plan.typeset.fontSize);
      const rgb = (probe.color.match(/[0-9.]+/g) || []).slice(0, 3).map(Number);
      const metrics = measurePerceptualPair(rgb, entry.block.backgroundRgb);
      assert.ok(metrics && metrics.deltaE >= 0.5 - 1e-9 && metrics.deltaL >= 0.25 - 1e-9,
        entry.stepId + ' rendered OKLab/OKLCH contrast below target: ' + JSON.stringify(metrics));
    }
    assert.deepEqual(stats3.added, 2, 'two adaptive light/dark steps should be added: ' + JSON.stringify(stats3));
    assert.equal(stats3.removed, 0);

    await waitFor(async () => (await evaluate('window.__ntL1CatalogReady === true && !!window.__ntL1Catalog')) === true,
      args.timeoutMs, 'l1-host component catalog module ready');
    await evaluate('document.getElementById("newtype-l1-local-do-root").replaceChildren(); "cleared-for-l1-host"');

    const inlineTargets = [];
    for (const entry of typesetPlans) {
      const props = { text: entry.text, fontSize: 18, autoFit: true, padding: 0 };
      const inlinePlan = planInlineMaskTextProps(props, entry.block.rect.width, entry.block.rect.height, entry.block.backgroundRgb);
      check(inlinePlan && inlinePlan.props.textColor === entry.ink,
        entry.stepId + ' l1-host inline_mask_text plan missing/wrong ink: ' + JSON.stringify(inlinePlan && inlinePlan.props));
      check(inlinePlan.props.autoFit === true && inlinePlan.props.backgroundColor === 'transparent',
        entry.stepId + ' l1-host props must keep autoFit and transparent plate');
      const wrapperId = 'nt-l1-imt-' + entry.stepId;
      const wrapperCss = 'position:absolute;left:' + entry.block.rect.x + 'px;top:' + entry.block.rect.y
        + 'px;width:' + entry.block.rect.width + 'px;height:' + entry.block.rect.height + 'px;';
      const renderExpr = '(() => { const wrapper = document.createElement("div"); wrapper.id = ' + JSON.stringify(wrapperId)
        + '; wrapper.style.cssText = ' + JSON.stringify(wrapperCss)
        + '; const spec = ' + JSON.stringify({ type: 'inline_mask_text', id: 'e2e-' + entry.stepId, props: inlinePlan.props })
        + '; const root = window.__ntL1Catalog.render(spec, { document }); wrapper.appendChild(root);'
        + ' document.getElementById("newtype-l1-local-do-root").appendChild(wrapper);'
        + ' const fit = window.__ntL1Catalog.afterMount(root, spec, { document });'
        + ' return JSON.stringify({ wrapperId: wrapper.id, rootConnected: root.isConnected, dataWidget: root.getAttribute("data-ui-widget"), afterMount: typeof fit === "number" ? fit : null }); })()';
      const rendered = JSON.parse(await evaluate(renderExpr));
      assert.equal(rendered.rootConnected, true);
      assert.equal(rendered.dataWidget, 'inline_mask_text');
      assert.ok(rendered.afterMount !== null, entry.stepId + ' l1-host afterMount/autoFit must run');
      inlineTargets.push({ ...entry, wrapperId, inlinePlan, rendered });
    }
    await sleep(60);

    const inlineProbes = {};
    for (const entry of inlineTargets) {
      const probe = JSON.parse(await evaluate('(' + pageInlineMaskProbe.toString() + ')(' + JSON.stringify(entry.wrapperId) + ')'));
      inlineProbes[entry.stepId] = probe;
      check(probe.found, entry.stepId + ' l1-host inline_mask_text probe missing');
      assert.equal(probe.dataWidget, 'inline_mask_text');
      assert.equal(probe.overflowX, false, entry.stepId + ' l1-host inline_mask_text overflowed X: ' + JSON.stringify(probe));
      assert.equal(probe.overflowY, false, entry.stepId + ' l1-host inline_mask_text overflowed Y: ' + JSON.stringify(probe));
      assert.equal(probe.textInside, true, entry.stepId + ' l1-host glyph rects escaped bounds');
      assert.equal(probe.text, entry.text);
      assert.equal(probe.color, entry.ink);
      assert.equal(probe.backgroundColor, 'rgba(0, 0, 0, 0)');
      for (const key of ['x', 'y', 'width', 'height']) {
        check(Math.abs(probe.rect[key] - entry.block.rect[key]) <= 0.6,
          entry.stepId + ' l1-host did not preserve layout bounds: ' + key + ' ' + JSON.stringify(probe.rect) + ' vs ' + JSON.stringify(entry.block.rect));
      }
      assert.ok(Number.parseFloat(probe.fontSize) >= 10, entry.stepId + ' l1-host ant-size text');
      assert.ok(Math.abs(Number.parseFloat(probe.fontSize) - Number(entry.inlinePlan.props.fontSize)) <= 0.06,
        entry.stepId + ' l1-host rendered font drifted from plan: ' + probe.fontSize + ' vs ' + entry.inlinePlan.props.fontSize);
      const rgb = (probe.color.match(/[0-9.]+/g) || []).slice(0, 3).map(Number);
      const metrics = measurePerceptualPair(rgb, entry.block.backgroundRgb);
      assert.ok(metrics && metrics.deltaE >= 0.5 - 1e-9 && metrics.deltaL >= 0.25 - 1e-9,
        entry.stepId + ' l1-host rendered OKLab/OKLCH contrast below target: ' + JSON.stringify(metrics));
    }

    assert.deepEqual(bridge.snapshot && bridge.snapshot.blocks.some((b) => b.selector === '#nt-circle-target'), true);

    const curveStep = circleStrokeToLocalDoCurveStep(stroke, {
      stepId: 'circle-ink-1', targetObjectId: targetId, style: { strokeColor: '#2563eb', strokeWidth: 3 },
    });
    const curveProtocol = validateLocalDoProtocol(webMv3CircleLocalDoProtocol(curveStep));
    check(curveProtocol.ok, 'circle ink localDo protocol invalid: ' + JSON.stringify(curveProtocol.issues));
    const curveIncoming = validateLocalDoProtocol({
      protocol: 'newtype.local-do.v1', mode: 'append', playback: 'immediate', steps: [curveStep],
    });
    check(curveIncoming.ok, 'circle ink append protocol invalid: ' + JSON.stringify(curveIncoming.issues));
    const curveState = applyLocalDoProtocol(state2, curveIncoming.value);
    check(curveState.steps.length === 2 && curveState.steps.some((s) => s.type === 'curve'),
      'circle ink append must add the curve step beside the annotation');

    const curveMorphStarted = performance.now();
    const curveStats = await evaluate('window.__ntLocalDoMorph(document.getElementById("newtype-l1-local-do-root"), ' + JSON.stringify(curveState.steps) + ')');
    const curveMorphMs = performance.now() - curveMorphStarted;
    await sleep(80);

    const curveProbeRaw = await evaluate('(' + pageProbeCurve.toString() + ')()');
    const curveProbe = JSON.parse(curveProbeRaw);
    check(curveProbe.stepFound && curveProbe.svgFound && curveProbe.pathFound, 'perfect-freehand path missing: ' + curveProbeRaw);
    assert.equal(curveProbe.pathCount, 1, 'one SVG path is rendered for the circle curve');
    assert.equal(curveProbe.polylineCount, 0, 'no raw <polyline> may remain in the overlay');
    assert.equal(curveProbe.dStartsM, true);
    assert.equal(curveProbe.dEndsZ, true);
    assert.ok(curveProbe.dLength > 200, 'contour path should be a real outlined polygon: ' + curveProbe.dLength);
    assert.ok(curveProbe.quadraticSegments >= 8, 'smooth quadratic segments missing: ' + curveProbe.quadraticSegments);
    assert.equal(curveProbe.lineSegments, 0, 'smooth path must not fall back to raw L segments');
    assert.equal(curveProbe.fill, '#2563eb');
    assert.equal(curveProbe.fillRule, 'nonzero');
    assert.equal(curveProbe.stroke, 'none');
    assert.equal(curveProbe.renderer, 'perfect-freehand');
    assert.equal(curveProbe.pointerEvents, 'none');
    assert.ok(curveProbe.bbox && curveProbe.bbox.width > 0 && curveProbe.bbox.height > 0, 'path bbox missing: ' + JSON.stringify(curveProbe.bbox));
    assert.ok(curveProbe.svgWidth > 0 && curveProbe.svgHeight > 0);
    assert.ok(curveProbe.pathLength > 100, 'SVG pathTotalLength should reflect the outlined contour');
    assert.equal(curveProbe.stepTargetObjectId, targetId);
    assert.equal(curveProbe.activeId, 'e2e-focus', 'focus must survive adding the curve overlay');
    assert.equal(curveProbe.selectionStart, 2);
    assert.equal(curveProbe.selectionEnd, 5);
    check(curveStats && curveStats.added > 0, 'adding the curve step should inject SVG nodes: ' + JSON.stringify(curveStats));

    const clearStats = await evaluate('window.__ntLocalDoMorph(document.getElementById("newtype-l1-local-do-root"), [])');
    await sleep(80);
    const clearedRaw = await evaluate('(' + pageProbeCleared.toString() + ')()');
    const cleared = JSON.parse(clearedRaw);
    check(cleared.rootFound && cleared.childCount === 0, 'cleared overlay must have no children: ' + clearedRaw);
    assert.equal(cleared.stepCount, 0);
    assert.equal(cleared.svgCount, 0);
    assert.equal(cleared.pathCount, 0);
    assert.equal(cleared.polylineCount, 0);
    assert.equal(cleared.activeId, 'e2e-focus', 'focus must survive clearing the ink overlay');
    assert.equal(cleared.selectionStart, 2);
    assert.equal(cleared.selectionEnd, 5);
    check(clearStats && clearStats.removed > 0, 'clear should remove the overlay nodes: ' + JSON.stringify(clearStats));

    // #374: circle-to-ask floating commentary lifecycle -- #422 placement + #424 stale cleanup.
    const placementText = 'Floating commentary: zero occluded content.';
    const circleOverlayInput = {
      protocol: ask.protocol, status: ask.status, question: ask.question,
      questionStep: ask.questionStep, questionProtocol: ask.questionProtocol,
      selected: ask.selected, selectionPoint: ask.selectionPoint,
    };
    const overlayPlan = planWebMv3CircleToAskOverlay(snapshot, circleOverlayInput, {
      width: 260, height: 30, preferredEdges: ['right', 'left', 'bottom', 'top'], gap: 8, text: placementText,
    });
    check(overlayPlan, 'circle-to-ask overlay plan returned null');
    if (!overlayPlan) throw new Error('circle-to-ask overlay plan missing');
    const placement = overlayPlan.placement;
    assert.equal(overlayPlan.placementOk, true, 'circle-to-ask commentary must be zero-occlusion: ' + JSON.stringify(placement));
    assert.equal(placement.ok, true);
    assert.equal(placement.overlapArea, 0);
    assert.deepEqual(placement.overlaps, []);
    assert.equal(occlusionOverlapArea(placement.rect, targetBlock.rect), 0, 'placement must not cover the target content rect');
    for (const block of snapshot.blocks) {
      if (block.visible) assert.equal(occlusionOverlapArea(placement.rect, block.rect), 0, 'placement overlaps ' + block.selector);
    }
    assert.ok(placement.rect.x >= 0 && placement.rect.y >= 0
      && placement.rect.x + placement.rect.width <= snapshot.viewport.width
      && placement.rect.y + placement.rect.height <= snapshot.viewport.height,
      'placement must stay inside the viewport');
    assert.notEqual(placement.strategy, 'fallback');
    assert.equal(overlayPlan.chrome, ZERO_OCCLUSION_CHROME);
    assert.equal(overlayPlan.chrome.border, 0);
    assert.equal(overlayPlan.chrome.borderRadius, 0);
    assert.equal(overlayPlan.chrome.boxShadow, 'none');
    assert.equal(overlayPlan.chrome.background, 'transparent');
    assert.equal(overlayPlan.chrome.underline.widthPx, 1);
    assert.equal(overlayPlan.stepId, 'circle-answer-1');
    assert.equal(overlayPlan.targetObjectId, targetId);
    assert.equal(overlayPlan.staleMarker, 'circle-ask:circle-answer-1');
    assert.equal(overlayPlan.attributes['data-newtype-web-mv3-overlay'], 'circle-ask:circle-answer-1');
    assert.equal(overlayPlan.attributes['data-newtype-zero-occlusion'], '1');
    assert.equal(overlayPlan.attributes['data-circle-to-ask-step-id'], 'circle-answer-1');
    assert.equal(overlayPlan.attributes['data-circle-to-ask-target-object-id'], targetId);
    for (const token of ['position:fixed', 'border:0px', 'border-bottom:1px solid currentColor', 'border-radius:0px', 'box-shadow:none', 'background:transparent', 'outline:0', 'outline-width:0', 'pointer-events:none']) {
      assert.ok(overlayPlan.styleText.includes(token), 'missing zero-chrome overlay token: ' + token);
    }

    const mountExpression = '(() => {' +
      ' const api = window.__ntCircleAskOverlayApi;' +
      ' if (!api || typeof api.createWebMv3CircleToAskOverlayLifecycle !== "function") return JSON.stringify({ mounted: false, reason: "missing-api" });' +
      ' const snapshot = ' + JSON.stringify(snapshot) + ';' +
      ' const result = ' + JSON.stringify(circleOverlayInput) + ';' +
      ' try {' +
      ' const lifecycle = api.createWebMv3CircleToAskOverlayLifecycle({ window, document, snapshot, result, width: 260, height: 30, preferredEdges: ["right", "left", "bottom", "top"], gap: 8, text: ' + JSON.stringify(placementText) + ' });' +
      ' if (!lifecycle) return JSON.stringify({ mounted: false, reason: "lifecycle-null" });' +
      ' window.__ntCircleAskOverlayLifecycle = lifecycle;' +
      ' window.__ntCircleAskOverlayInputs = { snapshot, result };' +
      ' const el = lifecycle.element; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); const focus = document.getElementById("e2e-focus");' +
      ' return JSON.stringify({ mounted: true, id: el.id, text: el.textContent, rect: { x: r.x, y: r.y, width: r.width, height: r.height },' +
      '  marker: el.getAttribute("data-newtype-web-mv3-overlay"), zeroOcclusion: el.getAttribute("data-newtype-zero-occlusion"),' +
      '  stepAttr: el.getAttribute("data-circle-to-ask-step-id"), targetAttr: el.getAttribute("data-circle-to-ask-target-object-id"),' +
      '  borderTopWidth: cs.borderTopWidth, borderRightWidth: cs.borderRightWidth, borderBottomWidth: cs.borderBottomWidth, borderLeftWidth: cs.borderLeftWidth,' +
      '  borderBottomStyle: cs.borderBottomStyle, borderTopStyle: cs.borderTopStyle, borderRadius: cs.borderRadius,' +
      '  boxShadow: cs.boxShadow, backgroundColor: cs.backgroundColor, backgroundImage: cs.backgroundImage,' +
      '  outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth, pointerEvents: cs.pointerEvents,' +
      '  activeId: document.activeElement && document.activeElement.id, selectionStart: focus.selectionStart, selectionEnd: focus.selectionEnd,' +
      '  lifecycleVisible: lifecycle.visible, clearCount: lifecycle.clearCount });' +
      ' } catch (error) { return JSON.stringify({ mounted: false, reason: String(error && error.stack || error) }); }' +
      '})()';
    const placementProbe = JSON.parse(await evaluate(mountExpression));
    assert.equal(placementProbe.mounted, true, 'circle-to-ask overlay lifecycle did not mount: ' + JSON.stringify(placementProbe));
    assert.equal(placementProbe.id, overlayPlan.domId);
    assert.equal(placementProbe.text, placementText);
    assert.equal(placementProbe.marker, overlayPlan.attributes['data-newtype-web-mv3-overlay']);
    assert.equal(placementProbe.zeroOcclusion, '1');
    assert.equal(placementProbe.stepAttr, 'circle-answer-1');
    assert.equal(placementProbe.targetAttr, targetId);
    assert.equal(placementProbe.lifecycleVisible, true);
    assert.equal(placementProbe.clearCount, 0);
    for (const key of ['x', 'y', 'width', 'height']) {
      assert.ok(Math.abs(placementProbe.rect[key] - placement.rect[key]) < 0.01, 'rendered placement rect differs: ' + key + ' ' + JSON.stringify(placementProbe.rect));
    }
    for (const block of snapshot.blocks) {
      if (block.visible) assert.equal(occlusionOverlapArea(placementProbe.rect, block.rect), 0, 'rendered overlay overlaps ' + block.selector);
    }
    assert.equal(occlusionOverlapArea(placementProbe.rect, targetBlock.rect), 0);
    assert.equal(placementProbe.borderTopWidth, '0px');
    assert.equal(placementProbe.borderRightWidth, '0px');
    assert.equal(placementProbe.borderLeftWidth, '0px');
    assert.equal(placementProbe.borderBottomWidth, '1px');
    assert.equal(placementProbe.borderBottomStyle, 'solid');
    assert.equal(placementProbe.borderTopStyle, 'none');
    assert.equal(placementProbe.borderRadius, '0px');
    assert.equal(placementProbe.boxShadow, 'none');
    assert.equal(placementProbe.backgroundColor, 'rgba(0, 0, 0, 0)');
    assert.equal(placementProbe.backgroundImage, 'none');
    assert.equal(placementProbe.outlineStyle, 'none');
    assert.equal(placementProbe.outlineWidth, '0px');
    assert.equal(placementProbe.pointerEvents, 'none');
    assert.equal(placementProbe.activeId, 'e2e-focus', 'placement overlay must not steal focus');
    assert.equal(placementProbe.selectionStart, 2);
    assert.equal(placementProbe.selectionEnd, 5);
    assert.equal(ZERO_OCCLUSION_CHROME.underline.widthPx, 1);
    // #374: instant stale-overlay cleanup on real events. Three marked overlays
    // must vanish in the same scroll event turn and leave zero residual nodes.
    const staleScrollSpace = JSON.parse(await evaluate('JSON.stringify((() => { const s = document.createElement("div"); s.id = "newtype-stale-cleanup-scroll-spacer"; s.style.height = "2400px"; s.style.pointerEvents = "none"; document.body.appendChild(s); return { scrollHeight: document.documentElement.scrollHeight, innerHeight }; })())'));
    check(staleScrollSpace.scrollHeight > staleScrollSpace.innerHeight, 'page must be scrollable for real scroll cleanup test: ' + JSON.stringify(staleScrollSpace));
    const staleExtras = JSON.parse(await evaluate('(' + pageAddStaleOverlays.toString() + ')(' + JSON.stringify(['stale-scroll-1', 'stale-scroll-2', 'stale-scroll-3']) + ')'));
    assert.equal(staleExtras.present.length, 3, 'three stale scroll overlays must exist: ' + JSON.stringify(staleExtras));
    const staleArmed = JSON.parse(await evaluate('(' + pageArmScrollCleanupProbe.toString() + ')()'));
    assert.equal(staleArmed.beforeCount, staleExtras.present.length + 1, 'three synthetic stale overlays plus the mounted circle-to-ask commentary');
    await evaluate('window.scrollTo(0, 520); "scroll-requested"');
    const staleScrollProbe = await waitFor(async () => {
      const probe = JSON.parse(await evaluate('JSON.stringify(window.__ntStaleCleanupProbe)'));
      return probe.removedAt !== null ? probe : null;
    }, 5000, 'scroll stale overlay clear');
    check(staleScrollProbe.scrollEvents >= 1, 'real scroll event was not observed: ' + JSON.stringify(staleScrollProbe));
    const staleEarliestScrollAt = await evaluate('window.__ntEarliestScrollAt');
    check(staleEarliestScrollAt !== null && staleScrollProbe.removedAt !== null, 'scroll cleanup timestamps missing: ' + JSON.stringify({ staleEarliestScrollAt, staleScrollProbe }));
    const staleScrollClearMs = staleScrollProbe.removedAt - staleEarliestScrollAt;
    check(staleScrollClearMs >= 0 && staleScrollClearMs <= frameBudgetMs, 'scroll must clear stale overlays within the 60Hz one-frame budget (' + frameBudgetMs + 'ms), measured ' + staleScrollClearMs + 'ms');
    assert.equal(await evaluate('document.querySelectorAll("[data-newtype-web-mv3-overlay]").length'), 0, 'scroll must leave zero residual overlay nodes');
    assert.equal(await evaluate('document.getElementById("newtype-l1-local-do-root").childElementCount'), 0, 'scroll must leave the overlay root empty');
    check((await evaluate('window.scrollY')) > 0, 'real page scroll did not move');

    // The mounted circle-to-ask commentary is itself stale-marked and must be
    // cleared by the lifecycle controller on the same scroll event turn.
    const overlayAfterScroll = JSON.parse(await evaluate('JSON.stringify({ exists: !!document.getElementById(' + JSON.stringify(overlayPlan.domId) + '), visible: window.__ntCircleAskOverlayLifecycle.visible, lastClear: window.__ntCircleAskOverlayLifecycle.lastClear, clearCount: window.__ntCircleAskOverlayLifecycle.clearCount })'));
    assert.equal(overlayAfterScroll.exists, false, 'scroll must remove the circle-to-ask commentary node: ' + JSON.stringify(overlayAfterScroll));
    assert.equal(overlayAfterScroll.visible, false);
    assert.equal(overlayAfterScroll.lastClear && overlayAfterScroll.lastClear.reason, 'scroll');
    assert.ok(overlayAfterScroll.lastClear && overlayAfterScroll.lastClear.elapsedMs <= frameBudgetMs, 'lifecycle cleanup exceeded the 60Hz frame budget: ' + JSON.stringify(overlayAfterScroll.lastClear));
    assert.ok(overlayAfterScroll.clearCount >= 1);

    const dispatchStaleEvent = async (kind, id) => JSON.parse(
      await evaluate('(' + pageDispatchStaleEvent.toString() + ')(' + JSON.stringify(kind) + ', ' + JSON.stringify(id) + ')'),
    );
    const staleBlur = await dispatchStaleEvent('blur', 'stale-blur-1');
    assert.equal(staleBlur.before, 1); assert.equal(staleBlur.after, 0);
    check(staleBlur.elapsedMs >= 0 && staleBlur.elapsedMs <= frameBudgetMs, 'blur cleanup exceeds one-frame budget: ' + staleBlur.elapsedMs);
    assert.equal(staleBlur.activeId, 'e2e-focus');
    const staleVisibility = await dispatchStaleEvent('visibilitychange', 'stale-visibility-1');
    assert.equal(staleVisibility.before, 1); assert.equal(staleVisibility.after, 0);
    check(staleVisibility.elapsedMs >= 0 && staleVisibility.elapsedMs <= frameBudgetMs, 'visibility cleanup exceeds one-frame budget: ' + staleVisibility.elapsedMs);
    const staleResize = await dispatchStaleEvent('resize', 'stale-resize-1');
    assert.equal(staleResize.before, 1); assert.equal(staleResize.after, 0);
    check(staleResize.elapsedMs >= 0 && staleResize.elapsedMs <= frameBudgetMs, 'resize cleanup exceeds one-frame budget: ' + staleResize.elapsedMs);
    const staleContext = await dispatchStaleEvent('popstate', 'stale-context-1');
    assert.equal(staleContext.before, 1); assert.equal(staleContext.after, 0);
    check(staleContext.elapsedMs >= 0 && staleContext.elapsedMs <= frameBudgetMs, 'context-switch cleanup exceeds one-frame budget: ' + staleContext.elapsedMs);
    assert.equal(staleContext.activeId, 'e2e-focus');
    assert.equal(staleContext.selectionStart, 2); assert.equal(staleContext.selectionEnd, 5);
    assert.equal(await evaluate('document.querySelectorAll("[data-newtype-web-mv3-overlay]").length'), 0, 'all cleanup paths must leave zero residual nodes');

    // Re-mount the real circle-to-ask lifecycle for each sync event path and
    // assert the node is gone in the same event turn with focus untouched.
    const lifecycleEvents = [];
    for (const kind of ['blur', 'visibilitychange', 'resize', 'popstate']) {
      const dispatchCode = kind === 'visibilitychange'
        ? ' document.dispatchEvent(new Event("visibilitychange"));'
        : ' window.dispatchEvent(new Event(' + JSON.stringify(kind) + '));';
      const raw = await evaluate('(() => {' +
        ' const api = window.__ntCircleAskOverlayApi; const inputs = window.__ntCircleAskOverlayInputs;' +
        ' const lifecycle = api.createWebMv3CircleToAskOverlayLifecycle({ window, document, snapshot: inputs.snapshot, result: inputs.result, width: 260, height: 30, preferredEdges: ["right", "left", "bottom", "top"], gap: 8, text: ' + JSON.stringify(placementText) + ' });' +
        ' if (!lifecycle) return JSON.stringify({ mounted: false });' +
        ' const before = document.querySelectorAll("[data-newtype-web-mv3-overlay]").length;' +
        ' const startedAt = performance.now();' + dispatchCode +
        ' const finishedAt = performance.now();' +
        ' const focus = document.getElementById("e2e-focus");' +
        ' const payload = JSON.stringify({ mounted: true, kind: ' + JSON.stringify(kind) + ', before, after: document.querySelectorAll("[data-newtype-web-mv3-overlay]").length, elapsedMs: finishedAt - startedAt, visible: lifecycle.visible, lastClear: lifecycle.lastClear, clearCount: lifecycle.clearCount, activeId: document.activeElement && document.activeElement.id, selectionStart: focus.selectionStart, selectionEnd: focus.selectionEnd });' +
        ' lifecycle.stop();' +
        ' return payload;' +
        '})()');
      const eventClear = JSON.parse(raw);
      const expectedReason = kind === 'popstate' ? 'context-switch' : kind;
      assert.equal(eventClear.mounted, true, 'lifecycle did not mount for ' + kind + ': ' + raw);
      assert.equal(eventClear.before, 1, 'lifecycle overlay must be the only marker for ' + kind);
      assert.equal(eventClear.after, 0, kind + ' must clear the circle-to-ask lifecycle overlay');
      assert.equal(eventClear.visible, false);
      assert.equal(eventClear.lastClear && eventClear.lastClear.reason, expectedReason, kind + ' cleanup reason');
      assert.equal(eventClear.clearCount, 1);
      check(eventClear.elapsedMs >= 0 && eventClear.elapsedMs <= frameBudgetMs, kind + ' lifecycle clear exceeded the 60Hz one-frame budget: ' + eventClear.elapsedMs);
      assert.equal(eventClear.activeId, 'e2e-focus');
      assert.equal(eventClear.selectionStart, 2);
      assert.equal(eventClear.selectionEnd, 5);
      lifecycleEvents.push(eventClear);
    }

    const staleCleanup = {
      scroll: { ...staleScrollProbe, scrollStartAt: staleEarliestScrollAt, latencyMs: staleScrollClearMs, afterCount: 0, scrollY: await evaluate('window.scrollY') },
      blur: staleBlur, visibility: staleVisibility, resize: staleResize, contextSwitch: staleContext,
      residualNodes: await evaluate('document.querySelectorAll("[data-newtype-web-mv3-overlay]").length'),
    };

    // #374: Scenario E/F dynamic reflow with paragraphs, image, sidebar and real resize/mutation.
    const reflowSceneSetup = JSON.parse(await evaluate("(() => {\n  document.body.innerHTML = \"<style id=\\\"reflow-scene-style\\\">\\n  #reflow-scene{position:absolute;left:0;top:0;width:100vw;height:100vh;margin:0;}\\n  #reflow-scene .rf-block{position:absolute;box-sizing:border-box;margin:0;padding:4px;border:0;overflow:hidden;font:14px/20px Arial,sans-serif;color:#111;background:#f1f5f9;}\\n  #rf-lead{left:40px;top:30px;width:300px;height:70px;}\\n  #rf-anchor{left:160px;top:160px;width:340px;height:80px;background:#e0f2fe;}\\n  #rf-p2{left:40px;top:260px;width:100px;height:50px;}\\n  #rf-p3{left:40px;top:330px;width:100px;height:40px;}\\n  #rf-image{position:absolute;left:560px;top:160px;width:240px;height:150px;display:block;margin:0;padding:0;border:0;background:#dbeafe;}\\n  #rf-sidebar{left:560px;top:330px;width:240px;height:180px;background:#f8fafc;}\\n  #rf-focus{position:absolute;left:40px;top:430px;width:250px;height:28px;box-sizing:border-box;margin:0;}\\n  #rf-commentary{position:absolute;left:0;top:0;width:260px;height:30px;box-sizing:border-box;margin:0;padding:0;border:0;border-bottom:1px solid currentColor;border-radius:0;box-shadow:none;background:transparent;outline:0;outline-width:0;font:13px/18px Arial,sans-serif;color:#111;white-space:nowrap;overflow:hidden;pointer-events:none;z-index:2147483645;}\\n  @media (max-width: 1000px) { #rf-lead {left:50px;top:112px;width:400px;height:36px;} }\\n</style>\\n<section id=\\\"reflow-scene\\\" aria-label=\\\"Dynamic reflow mixed layout\\\">\\n  <p id=\\\"rf-lead\\\" data-reflow-obstacle class=\\\"rf-block\\\">Lead paragraph in the mixed editorial layout.</p>\\n  <p id=\\\"rf-anchor\\\" class=\\\"rf-block\\\">Anchor paragraph selected for floating commentary. It must never be covered after resize or content mutation.</p>\\n  <p id=\\\"rf-p2\\\" data-reflow-obstacle class=\\\"rf-block\\\">Secondary paragraph text.</p>\\n  <p id=\\\"rf-p3\\\" data-reflow-obstacle class=\\\"rf-block\\\">Third paragraph text.</p>\\n  <img id=\\\"rf-image\\\" data-reflow-obstacle alt=\\\"Layout diagram\\\" width=\\\"240\\\" height=\\\"150\\\">\\n  <aside id=\\\"rf-sidebar\\\" data-reflow-obstacle class=\\\"rf-block\\\">Sidebar text and related links.</aside>\\n  <input id=\\\"rf-focus\\\" data-reflow-obstacle value=\\\"reflow focus probe\\\">\\n  <div id=\\\"rf-commentary\\\">Reflow commentary stays clear of content.</div>\\n</section>\";\n  window.scrollTo(0, 0);\n  const rectOf = (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; };\n  window.__ntReflowReadLayout = () => ({\n    viewport: { width: window.innerWidth, height: window.innerHeight },\n    anchor: rectOf(document.getElementById('rf-anchor')),\n    obstacles: Array.from(document.querySelectorAll('#reflow-scene [data-reflow-obstacle]')).map((el, i) => ({ id: el.id || ('reflow-obstacle-' + i), kind: el.tagName.toLowerCase(), rect: rectOf(el) })),\n  });\n  const note = document.getElementById('rf-commentary'); if (note.parentElement && note.parentElement.id === 'reflow-scene') document.body.appendChild(note);\n  const focus = document.getElementById('rf-focus');\n  focus.focus({ preventScroll: true });\n  focus.setSelectionRange(2, 5);\n  const controller = window.__ntCreateDynamicReflowController({\n    config: { size: { width: 260, height: 30 }, preferredEdges: ['top', 'right', 'left', 'bottom'], gap: 8 },\n    readLayout: window.__ntReflowReadLayout,\n    apply: (update) => {\n      note.style.left = update.rect.x + 'px';\n      note.style.top = update.rect.y + 'px';\n      note.style.width = update.rect.width + 'px';\n      note.style.height = update.rect.height + 'px';\n    },\n    window, document,\n    mutationObserver: MutationObserver,\n    mutationRoot: document.getElementById('reflow-scene'),\n  });\n  window.__ntReflowController = controller;\n  window.__ntReflowNote = note;\n  const initial = controller.start();\n  return JSON.stringify({ initial, stats: controller.stats(), layout: window.__ntReflowReadLayout() });\n})()"));
    check(reflowSceneSetup && reflowSceneSetup.initial, 'dynamic reflow scene did not initialise');
    const reflowInitial = reflowSceneSetup.initial;
    assert.equal(reflowInitial.protocol, 'newtype.web-mv3.dynamic-reflow.v1');
    assert.equal(reflowInitial.reason, 'initial');
    assert.equal(reflowInitial.eventToReflowMs, null);
    assert.equal(reflowInitial.placement.ok, true);
    assert.equal(reflowInitial.placement.overlapArea, 0);
    assert.deepEqual(reflowInitial.rect, { x: 200, y: 122, width: 260, height: 30 });
    assert.equal(reflowInitial.placement.edge, 'top');
    assert.equal(reflowSceneSetup.stats.updateCount, 1);
    assert.equal(reflowSceneSetup.layout.obstacles.length, 6);
    assert.equal(reflowSceneSetup.layout.viewport.width, 1254);
    assert.equal(reflowSceneSetup.layout.viewport.height, 707);
    for (const obstacle of reflowSceneSetup.layout.obstacles) assert.equal(occlusionOverlapArea(reflowInitial.rect, obstacle.rect), 0, 'initial reflow overlaps ' + obstacle.id);
    assert.equal(occlusionOverlapArea(reflowInitial.rect, reflowSceneSetup.layout.anchor), 0);
    let reflowFocus = JSON.parse(await evaluate('JSON.stringify({ activeId: document.activeElement && document.activeElement.id, start: document.getElementById("rf-focus").selectionStart, end: document.getElementById("rf-focus").selectionEnd })'));
    assert.equal(reflowFocus.activeId, 'rf-focus');
    assert.equal(reflowFocus.start, 2);
    assert.equal(reflowFocus.end, 5);
    const reflowFocusInitial = { activeId: reflowFocus.activeId, selectionStart: reflowFocus.start, selectionEnd: reflowFocus.end };

    // Real viewport resize: the media query moves the lead paragraph to block the old top slot.
    await pageCdp.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 600, deviceScaleFactor: 1, mobile: false });
    await waitFor(async () => (await evaluate('window.__ntReflowController ? window.__ntReflowController.stats().updateCount : -1')) >= 2, 5000, 'resize dynamic reflow');
    const reflowAfterResize = JSON.parse(await evaluate('JSON.stringify({ stats: window.__ntReflowController.stats(), layout: window.__ntReflowReadLayout(), note: (() => { const r = window.__ntReflowNote.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })() })'));
    assert.equal(reflowAfterResize.layout.viewport.width, 900);
    assert.equal(reflowAfterResize.layout.viewport.height, 600);
    assert.equal(reflowAfterResize.stats.updateCount, 2);
    assert.equal(reflowAfterResize.stats.lastReason, 'resize');
    assert.equal(reflowAfterResize.stats.lastUpdate.placement.ok, true);
    assert.equal(reflowAfterResize.stats.lastUpdate.placement.overlapArea, 0);
    assert.equal(reflowAfterResize.stats.lastUpdate.moved, true);
    assert.deepEqual(reflowAfterResize.stats.lastUpdate.rect, { x: 200, y: 248, width: 260, height: 30 });
    assert.equal(reflowAfterResize.stats.lastUpdate.placement.edge, 'bottom');
    assert.ok(reflowAfterResize.stats.lastUpdate.eventToReflowMs >= 0 && reflowAfterResize.stats.lastUpdate.eventToReflowMs <= 16.7, 'resize reflow latency: ' + JSON.stringify(reflowAfterResize.stats.lastUpdate));
    assert.equal(reflowAfterResize.stats.lastUpdate.withinFrame, true);
    for (const obstacle of reflowAfterResize.layout.obstacles) assert.equal(occlusionOverlapArea(reflowAfterResize.stats.lastUpdate.rect, obstacle.rect), 0, 'resize reflow overlaps ' + obstacle.id);
    assert.equal(occlusionOverlapArea(reflowAfterResize.stats.lastUpdate.rect, reflowAfterResize.layout.anchor), 0);
    assert.ok(Math.abs(reflowAfterResize.note.width - 260) < 0.01 && Math.abs(reflowAfterResize.note.height - 30) < 0.01);
    assert.ok(Math.abs(reflowAfterResize.note.x - reflowAfterResize.stats.lastUpdate.rect.x) < 0.01 && Math.abs(reflowAfterResize.note.y - reflowAfterResize.stats.lastUpdate.rect.y) < 0.01);
    reflowFocus = JSON.parse(await evaluate('JSON.stringify({ activeId: document.activeElement && document.activeElement.id, start: document.getElementById("rf-focus").selectionStart, end: document.getElementById("rf-focus").selectionEnd })'));
    assert.equal(reflowFocus.activeId, 'rf-focus');
    assert.equal(reflowFocus.start, 2);
    assert.equal(reflowFocus.end, 5);
    const reflowFocusAfterResize = { activeId: reflowFocus.activeId, selectionStart: reflowFocus.start, selectionEnd: reflowFocus.end };

    // Real DOM mutation: a dynamically loaded paragraph fills the previous bottom slot.
    const loadedRaw = await evaluate('JSON.stringify((() => { const p = document.createElement("p"); p.id = "rf-loaded"; p.setAttribute("data-reflow-obstacle", "1"); p.className = "rf-block"; p.textContent = "Dynamically loaded paragraph fills the previous slot."; p.style.cssText = "position:absolute;left:180px;top:248px;width:300px;height:50px;box-sizing:border-box;margin:0;padding:4px;border:0;overflow:hidden;font:14px/20px Arial,sans-serif;color:#111;background:#fef3c7;"; document.getElementById("reflow-scene").appendChild(p); const r = p.getBoundingClientRect(); return { id: p.id, rect: { x: r.x, y: r.y, width: r.width, height: r.height } }; })())');
    const loaded = JSON.parse(loadedRaw);
    assert.equal(loaded.id, 'rf-loaded');
    await waitFor(async () => (await evaluate('window.__ntReflowController ? window.__ntReflowController.stats().updateCount : -1')) >= 3, 5000, 'mutation dynamic reflow');
    const reflowAfterMutation = JSON.parse(await evaluate('JSON.stringify({ stats: window.__ntReflowController.stats(), layout: window.__ntReflowReadLayout(), note: (() => { const r = window.__ntReflowNote.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })() })'));
    assert.equal(reflowAfterMutation.layout.obstacles.length, 7);
    assert.equal(reflowAfterMutation.stats.updateCount, 3);
    assert.equal(reflowAfterMutation.stats.lastReason, 'mutation');
    assert.equal(reflowAfterMutation.stats.lastUpdate.placement.ok, true);
    assert.equal(reflowAfterMutation.stats.lastUpdate.placement.overlapArea, 0);
    assert.equal(reflowAfterMutation.stats.lastUpdate.moved, true);
    assert.ok(reflowAfterMutation.stats.lastUpdate.eventToReflowMs >= 0 && reflowAfterMutation.stats.lastUpdate.eventToReflowMs <= 16.7, 'mutation reflow latency: ' + JSON.stringify(reflowAfterMutation.stats.lastUpdate));
    assert.equal(reflowAfterMutation.stats.lastUpdate.withinFrame, true);
    assert.ok(reflowAfterMutation.stats.lastUpdate.rect.x >= 0 && reflowAfterMutation.stats.lastUpdate.rect.y >= 0 && reflowAfterMutation.stats.lastUpdate.rect.x + reflowAfterMutation.stats.lastUpdate.rect.width <= 900 && reflowAfterMutation.stats.lastUpdate.rect.y + reflowAfterMutation.stats.lastUpdate.rect.height <= 600, 'mutation reflow overflowed viewport');
    for (const obstacle of reflowAfterMutation.layout.obstacles) assert.equal(occlusionOverlapArea(reflowAfterMutation.stats.lastUpdate.rect, obstacle.rect), 0, 'mutation reflow overlaps ' + obstacle.id);
    assert.equal(occlusionOverlapArea(reflowAfterMutation.stats.lastUpdate.rect, reflowAfterMutation.layout.anchor), 0);
    assert.ok(Math.abs(reflowAfterMutation.note.x - reflowAfterMutation.stats.lastUpdate.rect.x) < 0.01 && Math.abs(reflowAfterMutation.note.y - reflowAfterMutation.stats.lastUpdate.rect.y) < 0.01);
    assert.notDeepEqual(reflowAfterMutation.stats.lastUpdate.rect, reflowAfterResize.stats.lastUpdate.rect);
    reflowFocus = JSON.parse(await evaluate('JSON.stringify({ activeId: document.activeElement && document.activeElement.id, start: document.getElementById("rf-focus").selectionStart, end: document.getElementById("rf-focus").selectionEnd })'));
    assert.equal(reflowFocus.activeId, 'rf-focus');
    assert.equal(reflowFocus.start, 2);
    assert.equal(reflowFocus.end, 5);
    const reflowFocusAfterMutation = { activeId: reflowFocus.activeId, selectionStart: reflowFocus.start, selectionEnd: reflowFocus.end };
    assert.equal(reflowAfterMutation.stats.lastUpdate.reason, 'mutation');
    await evaluate('window.__ntReflowController.stop(); "stopped"');

    const dynamicReflowSummary = {
      protocol: reflowInitial.protocol,
      focus: { initial: reflowFocusInitial, afterResize: reflowFocusAfterResize, afterMutation: reflowFocusAfterMutation },
      initial: { reason: reflowInitial.reason, rect: reflowInitial.rect, placement: { ok: reflowInitial.placement.ok, strategy: reflowInitial.placement.strategy, edge: reflowInitial.placement.edge, overlapArea: reflowInitial.placement.overlapArea, candidatesEvaluated: reflowInitial.placement.candidatesEvaluated }, updateCount: reflowSceneSetup.stats.updateCount, obstacles: reflowSceneSetup.layout.obstacles.length, viewport: reflowSceneSetup.layout.viewport },
      resize: { viewport: reflowAfterResize.layout.viewport, reason: reflowAfterResize.stats.lastReason, updateCount: reflowAfterResize.stats.updateCount, rect: reflowAfterResize.stats.lastUpdate.rect, previousRect: reflowAfterResize.stats.lastUpdate.previousRect, moved: reflowAfterResize.stats.lastUpdate.moved, edge: reflowAfterResize.stats.lastUpdate.placement.edge, overlapArea: reflowAfterResize.stats.lastUpdate.placement.overlapArea, eventToReflowMs: reflowAfterResize.stats.lastUpdate.eventToReflowMs, reflowMs: reflowAfterResize.stats.lastUpdate.reflowMs, withinFrame: reflowAfterResize.stats.lastUpdate.withinFrame, obstacles: reflowAfterResize.layout.obstacles.length, noteRect: reflowAfterResize.note },
      mutation: { reason: reflowAfterMutation.stats.lastReason, updateCount: reflowAfterMutation.stats.updateCount, rect: reflowAfterMutation.stats.lastUpdate.rect, previousRect: reflowAfterMutation.stats.lastUpdate.previousRect, moved: reflowAfterMutation.stats.lastUpdate.moved, edge: reflowAfterMutation.stats.lastUpdate.placement.edge, strategy: reflowAfterMutation.stats.lastUpdate.placement.strategy, overlapArea: reflowAfterMutation.stats.lastUpdate.placement.overlapArea, eventToReflowMs: reflowAfterMutation.stats.lastUpdate.eventToReflowMs, reflowMs: reflowAfterMutation.stats.lastUpdate.reflowMs, withinFrame: reflowAfterMutation.stats.lastUpdate.withinFrame, obstacles: reflowAfterMutation.layout.obstacles.length, loaded, noteRect: reflowAfterMutation.note },
    };

    summary = {
      ok: true,
      browser: browserPath,
      browserVersion: browserProduct,
      extensionDir,
      extensionId,
      serviceWorkerUrl: swTarget.url,
      protocol: { name: 'newtype.web-mv3', version: 1, circleToAsk: ask.protocol, circleHit: hitResult.protocol, localDo: questionProtocol.value.protocol },
      snapshot: { tabId: snapshot.tabId, documentKey: snapshot.documentKey, epoch: snapshot.epoch, blocks: snapshot.blocks.length, url: snapshot.url, title: snapshot.title, viewport: snapshot.viewport, bridgeNodes: update.nodes.length, bridgeCandidates: update.candidates.length, bridgeIngestMs: Number(bridgeIngestMs.toFixed(3)) },
      target: { ref: targetBlock.ref, nodeId: targetId, label: theHit.contextSlice.label, box },
      circle: { points: stroke.length, pointerEventCount: pointerInfo.eventCount, pointerIsTrusted: pointerInfo.isTrusted, strokeSource: 'CDP Input.dispatchMouseEvent freehand ellipse' },
      observe: { status: ask.status, candidateCount: ask.candidateCount, request: { viewMode: ask.observeRequest.viewMode, intent: ask.observeRequest.intent, candidates: ask.observeRequest.candidates?.length }, response: { viewMode: observed.viewMode, rev: observed.rev, intent: observed.intent, focusResolvedId: observed.focus?.resolvedCandidate?.id ?? null, focusResolved: ask.focusResolved, spatialObjects: observed.spatialObjects?.length ?? 0 } },
      hit: { zeroLlm: true, selectedId: theHit.reference.id, selectedLabel: theHit.contextSlice.label, score: theHit.score, overlapArea: theHit.overlapArea, overlapRatio: theHit.overlapRatio, hitCount: hitResult.hits.length, evaluated: hitResult.evaluated, hitTestMs: ask.timings.hitTestMs, pointerUpToAskMs, focusResolved: ask.focusResolved },
      adaptive: { background, previousFontSize: replacement.previousFontSize, typeset: { ok: replacement.typeset.ok, strategy: replacement.typeset.strategy, fontSize: replacement.typeset.fontSize, lineHeight: replacement.typeset.lineHeight, lines: replacement.typeset.lines.length, truncated: replacement.typeset.truncated, searchProbes: replacement.typeset.searchProbes }, contrast: replacement.contrast ? { ok: replacement.contrast.ok, strategy: replacement.contrast.strategy, foreground: replacement.contrast.foreground, plate: replacement.contrast.plate, minDeltaE: replacement.contrast.minDeltaE, minDeltaL: replacement.contrast.minDeltaL, minWcagContrastRatio: replacement.contrast.minWcagContrastRatio } : null },
      localDo: { stepId: replacement.step.stepId, targetObjectId: replacement.step.targetObjectId, questionText: question, answerText, state1Steps: state1.steps.length, appendedSteps: state2.steps.length, morph1Stats: stats1, morph2Stats: stats2, probeBefore, after, focusPreserved: after.activeId === 'e2e-focus' && after.selectionStart === 2 && after.selectionEnd === 5, sameStep: after.sameStep, sameTextNode: after.sameTextNode, mutationTypes: [...new Set(after.mutations.map((m) => m.type))] },
      timings: { hitTestMs: ask.timings.hitTestMs, observeMs: ask.timings.observeMs, glueTotalMs: ask.timings.totalMs, pointerUpToAskMs, morph1Ms: Number(morph1Ms.toFixed(2)), morph2Ms: Number(morph2Ms.toFixed(2)), morph3Ms: Number(morph3Ms.toFixed(2)), curveMorphMs: Number(curveMorphMs.toFixed(2)), snapshotRequestToSnapshotMs: snapshotRecord.at - pageRequestTimes[pageRequestTimes.length - 1] },
      curve: { stepId: curveStep.stepId, targetObjectId: curveStep.targetObjectId, stepsAfterAppend: curveState.steps.length, morphStats: curveStats, probe: curveProbe, focusPreserved: curveProbe.activeId === 'e2e-focus' && curveProbe.selectionStart === 2 && curveProbe.selectionEnd === 5 },
      clear: { stats: clearStats, probe: cleared, focusPreserved: cleared.activeId === 'e2e-focus' && cleared.selectionStart === 2 && cleared.selectionEnd === 5 },
      zeroOcclusion: { protocol: placement.protocol, ok: placement.ok, strategy: placement.strategy, edge: placement.edge, preferredEdge: placement.preferredEdge, clamped: placement.clamped, fitsViewport: placement.fitsViewport, rect: placement.rect, overlapArea: placement.overlapArea, overlaps: placement.overlaps, candidatesEvaluated: placement.candidatesEvaluated, fallbackReason: placement.fallbackReason, chrome: placement.chrome, rendered: placementProbe, targetOverlapArea: occlusionOverlapArea(placementProbe.rect, targetBlock.rect), obstacleCount: snapshot.blocks.filter((b) => b.visible).length },
      dynamicReflow: dynamicReflowSummary,
    };
    summary.staleCleanup = staleCleanup;
    summary.staleCleanup.lifecycleWired = true;
    summary.staleCleanup.lifecycleAfterScroll = overlayAfterScroll;
    summary.staleCleanup.lifecycleEvents = lifecycleEvents;
    summary.staleCleanup.frameBudgetMs = frameBudgetMs;
    summary.zeroOcclusion.lifecycle = {
      protocol: overlayPlan.protocol,
      stepId: overlayPlan.stepId,
      targetObjectId: overlayPlan.targetObjectId,
      staleMarker: overlayPlan.staleMarker,
      attributes: overlayPlan.attributes,
      rect: overlayPlan.rect,
      placementOk: overlayPlan.placementOk,
      styleText: overlayPlan.styleText,
      probe: placementProbe,
      afterScroll: overlayAfterScroll,
      events: lifecycleEvents,
    };
    summary.typeset = {
      plans: typesetPlans.map((entry) => ({
        stepId: entry.stepId, nodeId: entry.node, backgroundRgb: entry.block.backgroundRgb, rect: entry.block.rect,
        fontSize: entry.plan.typeset.fontSize, lineHeight: entry.plan.typeset.lineHeight,
        strategy: entry.plan.typeset.strategy, lines: entry.plan.typeset.lines.length,
        contrast: {
          strategy: entry.plan.contrast.strategy, minDeltaE: entry.plan.contrast.minDeltaE,
          minDeltaL: entry.plan.contrast.minDeltaL, minWcagContrastRatio: entry.plan.contrast.minWcagContrastRatio,
          foreground: entry.plan.contrast.foreground, plate: entry.plan.contrast.plate,
        },
        style: entry.plan.step.style,
      })),
      probes: typesetProbes,
      morph3Stats: stats3,
      morph3Ms: Number(morph3Ms.toFixed(2)),
    };
    summary.localDo.adaptive = {
      initialStepId: ask.questionStep.stepId,
      updatedStepId: replacement.step.stepId,
      initialFontSize: ask.questionStep.style && ask.questionStep.style.fontSize,
      updatedFontSize: replacement.step.style && replacement.step.style.fontSize,
      initialTextColor: ask.questionStep.style && ask.questionStep.style.textColor,
      updatedTextColor: replacement.step.style && replacement.step.style.textColor,
      updatedContrastStrategy: replacement.contrast && replacement.contrast.strategy,
      updatedMinDeltaE: replacement.contrast && replacement.contrast.minDeltaE,
      updatedMinDeltaL: replacement.contrast && replacement.contrast.minDeltaL,
    };
    summary.inlineMaskText = {
      targets: inlineTargets.map((entry) => ({
        stepId: entry.stepId, wrapperId: entry.wrapperId, rect: entry.block.rect,
        backgroundRgb: entry.block.backgroundRgb, props: entry.inlinePlan.props,
        typeset: { fontSize: entry.inlinePlan.typeset.fontSize, lineHeight: entry.inlinePlan.typeset.lineHeight, strategy: entry.inlinePlan.typeset.strategy, lines: entry.inlinePlan.typeset.lines.length },
        contrast: { strategy: entry.inlinePlan.contrast.strategy, minDeltaE: entry.inlinePlan.contrast.minDeltaE, minDeltaL: entry.inlinePlan.contrast.minDeltaL },
        afterMount: entry.rendered.afterMount,
      })),
      probes: inlineProbes,
    };
    console.log('browser path: ' + browserPath);
    console.log('browser product: ' + browserProduct);
    console.log('localDo curve: ' + JSON.stringify(curveProbe));
    console.log('localDo curve morph: ' + JSON.stringify(curveStats));
    console.log('localDo clear: ' + JSON.stringify({ stats: clearStats, probe: cleared }));
    console.log('zero-occlusion placement: ' + JSON.stringify(summary.zeroOcclusion));
    console.log('dynamic reflow: ' + JSON.stringify(summary.dynamicReflow));
    console.log('circle-to-ask overlay lifecycle: ' + JSON.stringify({ protocol: overlayPlan.protocol, stepId: overlayPlan.stepId, staleMarker: overlayPlan.staleMarker, placement: { ok: placement.ok, strategy: placement.strategy, edge: placement.edge, rect: placement.rect }, probe: placementProbe, afterScroll: overlayAfterScroll, events: lifecycleEvents, frameBudgetMs }));
    console.log('stale cleanup: ' + JSON.stringify(summary.staleCleanup));
    console.log('extension id: ' + extensionId);
    console.log('bridge hello: ' + JSON.stringify(hello.json));
    console.log('snapshot: ' + JSON.stringify(summary.snapshot));
    console.log('circle: ' + JSON.stringify(summary.circle));
    console.log('observe: ' + JSON.stringify(summary.observe));
    console.log('hit: ' + JSON.stringify(summary.hit));
    console.log('adaptive: ' + JSON.stringify(summary.adaptive));
    console.log('localDo question step: ' + JSON.stringify(ask.questionStep));
    console.log('localDo morph1: ' + JSON.stringify(stats1));
    console.log('localDo probe before: ' + JSON.stringify(probeBefore));
    console.log('localDo adaptive replace: ' + JSON.stringify(replacement.step));
    console.log('localDo appended state: ' + JSON.stringify({ state2Steps: state2.steps, morph2: stats2 }));
    console.log('localDo after: ' + JSON.stringify(after));
    console.log('live typeset: ' + JSON.stringify(summary.typeset));
    console.log('l1-host inline_mask_text: ' + JSON.stringify(summary.inlineMaskText));
    console.log('timings: ' + JSON.stringify(summary.timings));

  } catch (error) {
    failure = error;
  } finally {
    let runtimeStopped = true;
    if (ntRuntime) { try { await ntRuntime.stop(); } catch { runtimeStopped = false; } }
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
      for (let attempt = 0; attempt < 20 && existsSync(profileDir); attempt += 1) {
        try { rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* retried below */ }
        if (existsSync(profileDir)) await sleep(250);
      }
      profileRemoved = !existsSync(profileDir);
    }
    cleanup = { browserExited, profileDir, profileRemoved, tempKept: args.keepTemp, bridgeSockets: wsBridge.socketCount, runtimeStopped };
    if (summary) summary.cleanup = cleanup;
  }

  console.log('cleanup: ' + JSON.stringify(cleanup));
  if (summary) console.log('WEB_MV3_CIRCLE_LOCALDO_RESULT=' + JSON.stringify(summary));
  if (failure) throw failure;
}

main().catch((error) => {
  console.error('WEB_MV3_CIRCLE_LOCALDO_FAILED: ' + (error && error.stack ? error.stack : String(error)));
  process.exitCode = 1;
});
