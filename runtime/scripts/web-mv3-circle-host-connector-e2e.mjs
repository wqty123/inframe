#!/usr/bin/env node
/**
 * Real Edge 159 headless E2E: host border/background sample -> declarative
 * frameless circle-to-ask overlay style + optional sampled connector -> zero
 * focus/null residual cleanup. Runs the real circle-to-ask result, the #459
 * sampler and the #462 connector primitive against the built web-mv3 modules.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

function firstExisting(paths) {
  for (const path of paths) {
    if (typeof path === 'string' && path.length > 0 && existsSync(path)) return path;
  }
  return null;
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
  if (!hit) throw new Error('no Edge/Chrome found (use --browser <path>)');
  return hit;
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
    try { const value = await predicate(); if (value) return value; }
    catch (error) { lastError = error; }
    if (Date.now() >= deadline) throw new Error('timeout waiting for ' + label + (lastError ? ' (' + lastError.message + ')' : ''));
    await sleep(100);
  }
}

async function waitForTarget(debugPort, predicate, timeoutMs, label) {
  return await waitFor(async () => (await fetchTargets(debugPort)).find(predicate) || null, timeoutMs, label);
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error && error.code === 'EPERM'; }
}

function svgRgb(p) { return p ? [p.r, p.g, p.b] : null; }
function srgbByteToLinear(v) { const c = v / 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
function pixelLuminance(p) { return 0.2126 * srgbByteToLinear(p.r) + 0.7152 * srgbByteToLinear(p.g) + 0.0722 * srgbByteToLinear(p.b); }
function pixelContrast(a, b) { const la = pixelLuminance(a); const lb = pixelLuminance(b); return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05); }
function pixelClose(p, rgb, tolerance = 2) { return Math.abs(p.r - rgb[0]) <= tolerance && Math.abs(p.g - rgb[1]) <= tolerance && Math.abs(p.b - rgb[2]) <= tolerance; }

/** Minimal PNG codec for actual Chrome/Edge screenshot pixels (8-bit RGB/RGBA, non-interlaced). */
function decodeScreenshotPng(buffer) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) throw new Error('screenshot is not a PNG buffer');
  for (let i = 0; i < sig.length; i += 1) if (buffer[i] !== sig[i]) throw new Error('screenshot PNG signature mismatch');
  let offset = 8; let width = 0; let height = 0; let bitDepth = 0; let colorType = 0; let interlace = 0; const idats = [];
  while (offset + 12 <= buffer.length) {
    const len = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + len);
    offset += 12 + len;
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); bitDepth = data[8]; colorType = data[9]; interlace = data[12]; }
    else if (type === 'IDAT') idats.push(data);
    else if (type === 'IEND') break;
  }
  if (!width || !height) throw new Error('PNG IHDR missing');
  if (bitDepth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6)) throw new Error('unsupported PNG format: bitDepth=' + bitDepth + ' colorType=' + colorType + ' interlace=' + interlace);
  const channels = colorType === 6 ? 4 : 3;
  const rowBytes = width * channels; const raw = inflateSync(Buffer.concat(idats));
  if (raw.length !== (rowBytes + 1) * height) throw new Error('PNG inflated size mismatch');
  const out = Buffer.alloc(rowBytes * height);
  const paeth = (a, b, c) => { const p = a + b - c; const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c); return pa <= pb && pa <= pc ? a : pb <= pc ? b : c; };
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (rowBytes + 1)]; const src = y * (rowBytes + 1) + 1; const dst = y * rowBytes;
    for (let x = 0; x < rowBytes; x += 1) {
      const a = x >= channels ? out[dst + x - channels] : 0; const b = y > 0 ? out[dst - rowBytes + x] : 0; const c = x >= channels && y > 0 ? out[dst - rowBytes + x - channels] : 0;
      let value = 0;
      if (filter === 0) value = raw[src + x];
      else if (filter === 1) value = raw[src + x] + a;
      else if (filter === 2) value = raw[src + x] + b;
      else if (filter === 3) value = raw[src + x] + Math.floor((a + b) / 2);
      else if (filter === 4) value = raw[src + x] + paeth(a, b, c);
      else throw new Error('unsupported PNG filter ' + filter);
      out[dst + x] = value & 255;
    }
  }
  return { width, height, colorType, bitDepth, channels, getPixel(x, y) {
    if (x < 0 || y < 0 || x >= width || y >= height) throw new Error('pixel outside screenshot: ' + x + ',' + y);
    const i = (y * width + x) * channels; return { r: out[i], g: out[i + 1], b: out[i + 2], a: channels === 4 ? out[i + 3] : 255 };
  } };
}

/** Inspect real screenshot pixels inside/around the commentary: no fill/box/border/shadow, ink hairline present. */
function inspectZeroPlatePixels(png, state, theme) {
  const rect = state.overlayRect; const x0 = Math.round(rect.x); const y0 = Math.round(rect.y); const w = Math.round(rect.width); const h = Math.round(rect.height);
  const bg = png.getPixel(2, 2);
  const bgRgb = svgRgb(bg);
  if (!bgRgb || bgRgb.some((v, i) => Math.abs(v - theme.backgroundRgb[i]) > 1)) throw new Error(theme.name + ' screenshot background probe mismatch: ' + JSON.stringify(bgRgb));
  let interiorN = 0; let interiorBg = 0; let darkHigh = 0; let lightHigh = 0; let maxContrast = 1;
  for (let y = y0 + 2; y < y0 + h - 2; y += 1) {
    for (let x = x0 + 2; x < x0 + w - 2; x += 1) {
      const p = png.getPixel(x, y); interiorN += 1; if (pixelClose(p, theme.backgroundRgb)) interiorBg += 1;
      const c = pixelContrast(p, bg); if (c > maxContrast) maxContrast = c;
      if (c >= 4.5) { if (pixelLuminance(p) < pixelLuminance(bg)) darkHigh += 1; else lightHigh += 1; }
    }
  }
  let topOutsideN = 0; let topOutsideNonBg = 0;
  for (let y = y0 - 2; y < y0; y += 1) for (let x = x0 + 3; x < x0 + w - 3; x += 1) { topOutsideN += 1; if (!pixelClose(png.getPixel(x, y), theme.backgroundRgb)) topOutsideNonBg += 1; }
  let rightOutsideN = 0; let rightOutsideNonBg = 0;
  for (let y = y0 + 4; y < y0 + h - 5; y += 1) for (let x = x0 + w; x < x0 + w + 2; x += 1) { rightOutsideN += 1; if (!pixelClose(png.getPixel(x, y), theme.backgroundRgb)) rightOutsideNonBg += 1; }
  let rightInnerN = 0; let rightInnerBg = 0;
  for (let y = y0 + 2; y < y0 + h - 2; y += 1) for (let x = x0 + w - 2; x < x0 + w; x += 1) { rightInnerN += 1; if (pixelClose(png.getPixel(x, y), theme.backgroundRgb)) rightInnerBg += 1; }
  let bottomOutsideN = 0; let bottomOutsideNonBg = 0;
  for (let y = y0 + h; y < y0 + h + 2; y += 1) for (let x = x0 + 4; x < x0 + w - 4; x += 1) { bottomOutsideN += 1; if (!pixelClose(png.getPixel(x, y), theme.backgroundRgb)) bottomOutsideNonBg += 1; }
  let topRowN = 0; let topRowBg = 0;
  for (let x = x0 + 2; x < x0 + w - 2; x += 1) { topRowN += 1; if (pixelClose(png.getPixel(x, y0), theme.backgroundRgb)) topRowBg += 1; }
  let hairMatches = 0; let hairN = 0; let hairHigh = 0; let hairContrastMin = Infinity;
  for (let x = x0 + 4; x < x0 + w - 4; x += 1) {
    const p = png.getPixel(x, y0 + h - 1); hairN += 1; const c = pixelContrast(p, bg);
    if (c < hairContrastMin) hairContrastMin = c; if (c >= 4.5) hairHigh += 1; if (pixelClose(p, theme.strokeRgb, 16)) hairMatches += 1;
  }
  return { name: theme.name, image: { width: png.width, height: png.height, colorType: png.colorType }, overlayRect: { x: x0, y: y0, width: w, height: h },
    background: bgRgb, interiorN, interiorBg, interiorBgRatio: interiorBg / interiorN, maxInteriorContrast: maxContrast, darkHigh, lightHigh,
    topOutsideN, topOutsideNonBg, rightOutsideN, rightOutsideNonBg, rightInnerN, rightInnerBg, rightInnerBgRatio: rightInnerBg / rightInnerN, bottomOutsideN, bottomOutsideNonBg, topRowN, topRowBg, topRowBgRatio: topRowBg / topRowN,
    hairN, hairMatches, hairMatchRatio: hairMatches / hairN, hairHigh, hairHighRatio: hairHigh / hairN, hairContrastMin };
}

function parseArgs(argv) {
  const args = { timeoutMs: 45000, browser: null, screenshot: null, keepTemp: false };
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i];
    if (value === '--browser') args.browser = argv[++i];
    else if (value === '--screenshot') args.screenshot = argv[++i];
    else if (value === '--timeout-ms') args.timeoutMs = Number(argv[++i]);
    else if (value === '--keep-temp') args.keepTemp = true;
    else if (value === '--help') { console.log('Usage: node runtime/scripts/web-mv3-circle-host-connector-e2e.mjs [--browser <path>] [--screenshot <png>] [--timeout-ms <n>] [--keep-temp]'); process.exit(0); }
    else throw new Error('unknown argument: ' + value);
  }
  if (!Number.isFinite(args.timeoutMs) || args.timeoutMs < 1000) throw new Error('invalid --timeout-ms');
  return args;
}

function fixtureHtml() {
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    '<title>Host Sampled Connector Overlay E2E</title>',
    '<style>',
    'html,body{margin:0;padding:0;background:#eef2ff;color:#0f172a;font-family:Arial,sans-serif}',
    '#e2e-content{padding:24px 160px 0;height:2600px;box-sizing:border-box}',
    '#e2e-heading{margin:0;font-size:22px;line-height:30px}',
    '#nt-circle-target{display:block;width:320px;height:48px;box-sizing:border-box;margin-top:220px;padding:8px 12px;font-size:18px;line-height:26px;border:2px dashed rgb(30,58,138);border-radius:12px;background-color:rgb(238,242,255);color:rgb(15,23,42)}',
    '#e2e-focus{display:block;width:260px;margin-top:48px;font-size:16px}',
    '</style></head><body>',
    '<div id="e2e-content">',
    '  <h1 id="e2e-heading">Host Sampled Connector Overlay E2E</h1>',
    '  <p id="nt-circle-target">Circle target DOM text block for host sampled connector overlay.</p>',
    '  <input id="e2e-focus" autocomplete="off" value="focus probe value">',
    '</div>',
    '<script>',
    '  window.__ntFirstScrollAt = null;',
    "  window.addEventListener('scroll', () => { if (window.__ntFirstScrollAt === null) window.__ntFirstScrollAt = performance.now(); }, { capture: true, passive: true });",
    '</script>',
    '<script type="importmap">{"imports":{"perfect-freehand":"/__vendor__/perfect-freehand.esm.js"}}</script>',
    '<script type="module">',
    "import { sampleHostBorderStyle } from '/__runtime__/host-border-style-sampler.js';",
    "import { planWebMv3CircleToAskOverlay, createWebMv3CircleToAskOverlayLifecycle } from '/__runtime__/web-mv3/circle-to-ask-overlay.js';",
    'window.__ntHostSample = sampleHostBorderStyle;',
    'window.__ntHostOverlayApi = { planWebMv3CircleToAskOverlay, createWebMv3CircleToAskOverlayLifecycle };',
    'window.__ntHostReady = true;',
    '</script>',
    '</body></html>',
  ].join('\n');
}

function pageFactsExpression() {
  return [
    '(() => {',
    '  const info = (id, ref, tagName) => {',
    '    const el = document.getElementById(id);',
    '    const rect = el.getBoundingClientRect();',
    '    const cs = getComputedStyle(el);',
    '    const text = tagName === "input" ? el.value : el.textContent.replace(/\\s+/g, " ").trim();',
    '    return { ref, selector: "#" + id, tagName, text, rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, visible: true,',
    '      fontPx: parseFloat(cs.fontSize), ...(tagName === "input" ? { editable: true } : {}) };',
    '  };',
    '  return { url: location.href, title: document.title, viewport: { width: innerWidth, height: innerHeight }, scrollX: window.scrollX, scrollY: window.scrollY,',
    '    blocks: [info("e2e-heading", "w1", "h1"), info("nt-circle-target", "w2", "p"), info("e2e-focus", "w3", "input")] };',
    '})()',
  ].join('\n');
}

function overlayProbeExpression() {
  return [
    '(() => {',
    '  const l = window.__ntHostLifecycle;',
    '  if (!l) return { exists: false };',
    '  const el = l.element; const ce = l.connectorElement; const cs = getComputedStyle(el);',
    '  const svg = ce ? ce.querySelector("svg") : null;',
    '  const path = svg ? svg.querySelector("path[data-connector-path]") : null;',
    '  const pcs = path ? getComputedStyle(path) : null;',
    '  const markers = svg ? [...svg.querySelectorAll("path[data-connector-marker]")] : [];',
    '  const cr = el.getBoundingClientRect();',
    '  const crs = ce ? getComputedStyle(ce) : null;',
    '  const probe = document.getElementById("e2e-focus");',
    '  return {',
    '    exists: true, domId: el.id, connectorId: ce ? ce.id : null, visible: l.visible,',
    '    overlayRect: { x: cr.x, y: cr.y, width: cr.width, height: cr.height }, text: el.textContent,',
    '    overlayStyle: { borderTopWidth: cs.borderTopWidth, borderRightWidth: cs.borderRightWidth, borderBottomWidth: cs.borderBottomWidth, borderLeftWidth: cs.borderLeftWidth,',
    '      borderBottomColor: cs.borderBottomColor, borderRadius: cs.borderRadius, boxShadow: cs.boxShadow, backgroundColor: cs.backgroundColor,',
    '      backgroundImage: cs.backgroundImage, outlineStyle: cs.outlineStyle, pointerEvents: cs.pointerEvents, position: cs.position, color: cs.color },',
    '    connectorStyle: crs ? { borderTopWidth: crs.borderTopWidth, borderRightWidth: crs.borderRightWidth, borderBottomWidth: crs.borderBottomWidth, borderLeftWidth: crs.borderLeftWidth,',
    '      borderRadius: crs.borderRadius, boxShadow: crs.boxShadow, backgroundColor: crs.backgroundColor, backgroundImage: crs.backgroundImage, outlineStyle: crs.outlineStyle, pointerEvents: crs.pointerEvents, position: crs.position } : null,',
    '    path: path ? { kind: path.getAttribute("data-connector-path"), d: path.getAttribute("d"), length: path.getTotalLength(), stroke: pcs.stroke, fill: pcs.fill, dash: pcs.strokeDasharray, width: pcs.strokeWidth, lineCap: pcs.strokeLinecap } : null,',
    '    markerCount: markers.length, markerReasons: markers.map((m) => m.getAttribute("data-connector-marker")),',
    '    markerGeometry: markers.map((m) => { const b = m.getBBox(); return { bbox: [b.x, b.y, b.width, b.height], length: m.getTotalLength(), parent: m.parentNode ? m.parentNode.tagName : null }; }),',
    '    svgViewBox: svg ? svg.getAttribute("viewBox") : null,',
    '    svgRect: svg ? (() => { const b = svg.getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height }; })() : null,',
    '    markedCount: document.querySelectorAll("[data-newtype-web-mv3-overlay]").length,',
    '    dialogs: document.querySelectorAll("dialog,[role=dialog],[aria-modal=true]").length,',
    '    activeId: document.activeElement ? document.activeElement.id : null,',
    '    selection: { start: probe.selectionStart, end: probe.selectionEnd },',
    '    scrollY: window.scrollY,',
    '  };',
    '})()',
  ].join('\n');
}

async function evaluate(pageCdp, expression, awaitPromise = false) {
  const result = await pageCdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
  if (result.exceptionDetails) throw new Error('page evaluation failed: ' + JSON.stringify(result.exceptionDetails));
  return result.result ? result.result.value : undefined;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const browserPath = resolveBrowser(args.browser);
  const webIndex = join(root, 'runtime', 'dist', 'src', 'web-mv3', 'index.js');
  const bridgeFile = join(root, 'runtime', 'dist', 'src', 'bridge.js');
  assert(existsSync(webIndex), 'runtime dist missing; run npm --prefix runtime run build first');
  const web = await import(pathToFileURL(webIndex).href);
  const bridge = await import(pathToFileURL(bridgeFile).href);
  const { NewtypeRuntime } = bridge;
  const {
    validateWebPageSnapshot, runWebMv3CircleToAsk, planWebMv3CircleToAskOverlay,
    webBlockNodeId, occlusionOverlapArea,
  } = web;
  assert.equal(typeof runWebMv3CircleToAsk, 'function');
  assert.equal(typeof planWebMv3CircleToAskOverlay, 'function');

  const html = fixtureHtml();
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (pathname === '/' || pathname === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(html);
      return;
    }
    let file = null;
    if (pathname === '/__vendor__/perfect-freehand.esm.js') {
      file = join(root, 'node_modules', 'perfect-freehand', 'dist', 'esm', 'index.mjs');
    } else if (pathname.startsWith('/__runtime__/')) {
      const rel = decodeURIComponent(pathname.slice('/__runtime__/'.length));
      if (rel.includes('..') || rel.startsWith('/')) { res.writeHead(404); res.end('bad path'); return; }
      file = join(root, 'runtime', 'dist', 'src', rel);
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
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const pageUrl = 'http://127.0.0.1:' + address.port + '/';
  const profileDir = mkdtempSync(join(tmpdir(), 'newtype-web-mv3-host-connector-e2e-'));
  const browserArgs = [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-default-apps',
    '--no-pings', '--remote-allow-origins=*', '--user-data-dir=' + profileDir,
    '--remote-debugging-port=0', '--window-size=1320,1100', '--force-device-scale-factor=1', pageUrl,
  ];
  let browser = null;
  let browserStderr = '';
  let debugPort = 0;
  let pageCdp = null;
  let ntRuntime = null;
  let summary = null;
  let pixelAudits = [];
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

    const target = await waitForTarget(debugPort, (t) => t.type === 'page' && typeof t.url === 'string' && t.url === pageUrl, args.timeoutMs, 'host-connector fixture page');
    pageCdp = new CdpClient(target.webSocketDebuggerUrl);
    await pageCdp.connect();
    await pageCdp.send('Page.enable');
    await pageCdp.send('Runtime.enable');
    await pageCdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
    await pageCdp.send('Page.reload', { ignoreCache: true });
    await waitFor(async () => (await evaluate(pageCdp, 'document.readyState')) === 'complete'
      && (await evaluate(pageCdp, 'window.__ntHostReady === true')), args.timeoutMs, 'host overlay module ready');
    const versionInfo = await pageCdp.send('Browser.getVersion', {});
    const browserProduct = versionInfo && typeof versionInfo.product === 'string' ? versionInfo.product : 'unknown';
    if (!browserProduct.includes('Edg/159.')) throw new Error('real Edge 159 required, got browser product: ' + browserProduct);

    const facts = await evaluate(pageCdp, pageFactsExpression());
    const snapshot = validateWebPageSnapshot({
      kind: 'snapshot', protocol: 'newtype.web-mv3', version: 1, tabId: 73,
      documentKey: 'web:73:host-connector-e2e', url: facts.url, title: facts.title, epoch: 1,
      viewport: facts.viewport, scrollX: facts.scrollX, scrollY: facts.scrollY, blocks: facts.blocks,
    });
    const targetBlock = snapshot.blocks.find((b) => b.selector === '#nt-circle-target');
    assert.ok(targetBlock, 'real target block must be in snapshot');
    assert.equal(targetBlock.visible, true);
    const targetId = webBlockNodeId(snapshot.documentKey, targetBlock.ref);
    const hostJson = await evaluate(pageCdp, 'JSON.stringify(window.__ntHostSample(document.getElementById("nt-circle-target")))');
    const host = JSON.parse(hostJson);
    assert.equal(host.protocol, 'newtype.host-border-style-sampler.v1');
    assert.equal(host.anchor.kind, 'bordered-box');
    assert.equal(host.border.visible, true);
    assert.deepEqual(host.border.visibleSides, ['top', 'right', 'bottom', 'left']);
    assert.deepEqual(host.border.visibleColor.rgb, [30, 58, 138]);
    assert.equal(host.background.opaque, true);
    assert.deepEqual(host.background.opaqueRgb, [238, 242, 255]);
    assert.ok(Math.abs(host.anchor.rect.x - targetBlock.rect.x) < 0.6
      && Math.abs(host.anchor.rect.y - targetBlock.rect.y) < 0.6
      && Math.abs(host.anchor.rect.width - targetBlock.rect.width) < 0.6
      && Math.abs(host.anchor.rect.height - targetBlock.rect.height) < 0.6, 'sampled host anchor must match snapshot target rect');

    const box = targetBlock.rect;
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    const stroke = [];
    for (let i = 0; i < 28; i += 1) {
      const angle = -Math.PI / 2 + (i * 2 * Math.PI) / 28;
      const wobble = 1 + 0.035 * Math.sin(i * 2.7);
      stroke.push({ x: cx + Math.cos(angle) * (box.width / 2 + 24) * wobble, y: cy + Math.sin(angle) * (box.height / 2 + 22) * wobble });
    }
    stroke.push({ ...stroke[0] });
    const question = 'What is this circled DOM text block?';
    ntRuntime = new NewtypeRuntime();
    await ntRuntime.start();
    const ask = runWebMv3CircleToAsk(ntRuntime, snapshot, stroke, {
      question, hwnd: 4242, stepId: 'circle-host-answer-1', nowTs: 50000, interactive: false,
    });
    assert.equal(ask.status, 'needs_model');
    assert.equal(ask.selected ? ask.selected.reference.id : null, targetId);
    assert.equal(ask.focusResolved, true);
    assert.equal(ask.questionStep && ask.questionStep.targetObjectId, targetId);

    const connectorOptions = { path: { kind: 'bezier', bend: -14 } };
    const overlayOptions = {
      width: 260, height: 30, gap: 28,
      preferredEdges: ['right', 'left', 'bottom', 'top'],
      hostStyleSample: host, connector: connectorOptions,
    };
    const plan = planWebMv3CircleToAskOverlay(snapshot, ask, overlayOptions);
    assert.ok(plan, 'host-sampled circle overlay plan must exist');
    assert.equal(plan.placementOk, true);
    assert.equal(plan.placement.overlapArea, 0);
    assert.equal(plan.placement.overlaps.length, 0);
    for (const block of snapshot.blocks) assert.equal(occlusionOverlapArea(plan.rect, block.rect), 0, 'overlay overlaps ' + block.selector);
    assert.equal(plan.placement.fitsViewport, true);
    assert.equal(plan.placement.edge, 'right');
    assert.ok(plan.hostStyle, 'plan must carry host-derived frameless style');
    assert.equal(plan.hostStyle.textColor, 'rgb(20, 20, 20)');
    assert.equal(plan.hostStyle.fillColor, 'transparent');
    assert.equal(plan.hostStyle.strokeColor, 'rgb(30, 58, 138)');
    assert.equal(plan.hostStyle.strokeColorSource, 'sampled-border');
    assert.equal(plan.hostStyle.strokeStyle, 'dashed');
    assert.equal(plan.hostStyle.strokeWidth, 2);
    assert.ok(plan.connector, 'optional connector missing from plan');
    const connector = plan.connector;
    assert.equal(connector.protocol, 'newtype.connector-primitive.v1');
    assert.equal(connector.anchor.kind, 'rect-edge');
    assert.equal(connector.anchor.edge, 'right');
    const sampleMid = host.anchor.edgeMidpoints.right;
    assert.ok(Math.abs(connector.anchor.point.x - sampleMid.x) < 0.01 && Math.abs(connector.anchor.point.y - sampleMid.y) < 0.01,
      'connector anchor must use the sampled host rect edge midpoint');
    assert.equal(connector.target.kind, 'placement');
    assert.equal(connector.target.placement, plan.placement);
    assert.equal(connector.target.edge, 'left');
    assert.equal(connector.path.kind, 'bezier');
    assert.ok(connector.path.d.includes(' C'));
    assert.equal(connector.stroke.style, 'dashed');
    assert.equal(connector.stroke.width, 2);
    assert.equal(connector.stroke.color, 'rgb(30, 58, 138)');
    assert.deepEqual(connector.marker.items.map((m) => m.role + ':' + m.kind), ['start:arrow']);
    assert.ok(plan.connectorSvg && plan.connectorSvg.includes('data-connector-path="bezier"'));
    assert.ok(plan.styleText.includes('color:rgb(20, 20, 20)'));
    assert.ok(plan.styleText.includes('border-bottom:1px solid rgb(30, 58, 138)'));
    assert.ok(plan.styleText.includes('background:transparent'));
    assert.equal(plan.attributes['data-host-sampled-style'], '1');
    assert.equal(plan.attributes['data-circle-to-ask-connector'], '1');
    assert.equal(plan.attributes['data-newtype-web-mv3-overlay'], plan.staleMarker);

    const pageResult = {
      status: ask.status, selected: ask.selected, questionStep: ask.questionStep,
      hitTest: ask.hitTest, focusResolved: ask.focusResolved, protocol: ask.protocol,
    };
    const mountInputs = {
      snapshot, result: pageResult, width: 260, height: 30, gap: 28,
      preferredEdges: ['right', 'left', 'bottom', 'top'], hostStyleSample: host, connector: connectorOptions,
    };
    const mountExpression = '(async () => {'
      + ' const inputs = ' + JSON.stringify(mountInputs) + ';'
      + ' window.__ntHostInputs = inputs;'
      + ' window.scrollTo(0, 0);'
      + ' const probe = document.getElementById("e2e-focus");'
      + ' probe.focus({ preventScroll: true }); probe.setSelectionRange(2, 5);'
      + ' const before = { activeId: document.activeElement ? document.activeElement.id : null, start: probe.selectionStart, end: probe.selectionEnd };'
      + ' const lifecycle = window.__ntHostOverlayApi.createWebMv3CircleToAskOverlayLifecycle(Object.assign({ window, document }, inputs));'
      + ' window.__ntHostLifecycle = lifecycle;'
      + ' await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));'
      + ' const after = { activeId: document.activeElement ? document.activeElement.id : null, start: probe.selectionStart, end: probe.selectionEnd };'
      + ' return { mounted: !!lifecycle, before, after };'
      + '})()';
    const mounted = await evaluate(pageCdp, mountExpression, true);
    assert.equal(mounted.mounted, true, 'createWebMv3CircleToAskOverlayLifecycle returned null');
    assert.deepEqual(mounted.before, { activeId: 'e2e-focus', start: 2, end: 5 });
    assert.deepEqual(mounted.after, mounted.before, 'host-sampled overlay must not steal focus or selection');

    const state = await evaluate(pageCdp, overlayProbeExpression());
    assert.equal(state.exists, true);
    assert.equal(state.visible, true);
    assert.equal(state.text, question);
    assert.equal(state.markedCount, 2, 'overlay commentary + connector wrapper should be exactly two marked nodes');
    assert.equal(state.dialogs, 0, 'no dialog chrome');
    assert.equal(state.activeId, 'e2e-focus');
    assert.deepEqual(state.selection, { start: 2, end: 5 });
    assert.ok(Math.abs(state.overlayRect.x - plan.rect.x) < 0.51 && Math.abs(state.overlayRect.y - plan.rect.y) < 0.51
      && Math.abs(state.overlayRect.width - plan.rect.width) < 0.51 && Math.abs(state.overlayRect.height - plan.rect.height) < 0.51);
    assert.equal(state.overlayStyle.borderTopWidth, '0px');
    assert.equal(state.overlayStyle.borderRightWidth, '0px');
    assert.equal(state.overlayStyle.borderBottomWidth, '1px');
    assert.equal(state.overlayStyle.borderLeftWidth, '0px');
    assert.equal(state.overlayStyle.borderBottomColor, 'rgb(30, 58, 138)');
    assert.equal(state.overlayStyle.borderRadius, '0px');
    assert.equal(state.overlayStyle.boxShadow, 'none');
    assert.equal(state.overlayStyle.backgroundColor, 'rgba(0, 0, 0, 0)');
    assert.equal(state.overlayStyle.backgroundImage, 'none');
    assert.equal(state.overlayStyle.outlineStyle, 'none');
    assert.equal(state.overlayStyle.pointerEvents, 'none');
    assert.equal(state.overlayStyle.position, 'fixed');
    assert.ok(state.connectorStyle && state.connectorStyle.borderTopWidth === '0px' && state.connectorStyle.borderRightWidth === '0px'
      && state.connectorStyle.borderBottomWidth === '0px' && state.connectorStyle.borderLeftWidth === '0px');
    assert.equal(state.connectorStyle.borderRadius, '0px');
    assert.equal(state.connectorStyle.boxShadow, 'none');
    assert.equal(state.connectorStyle.backgroundColor, 'rgba(0, 0, 0, 0)');
    assert.equal(state.connectorStyle.backgroundImage, 'none');
    assert.equal(state.connectorStyle.outlineStyle, 'none');
    assert.equal(state.connectorStyle.pointerEvents, 'none');
    assert.ok(state.path, 'connector path missing from DOM');
    assert.equal(state.path.kind, 'bezier');
    assert.equal(state.path.d, connector.path.d);
    assert.equal(state.path.fill, 'none');
    assert.equal(state.path.stroke, 'rgb(30, 58, 138)');
    assert.notEqual(state.path.dash, 'none');
    assert.equal(state.path.width, '2px');
    assert.ok(state.path.length > 10, 'connector path should have visible length');
    assert.equal(state.markerCount, 1);
    assert.deepEqual(state.markerReasons, ['start:arrow']);
    assert.ok(state.markerGeometry[0] && (state.markerGeometry[0].parent === 'svg' || state.markerGeometry[0].parent === 'g'), 'marker must be a direct svg/g child');
    assert.ok(state.markerGeometry[0].length > 0 && state.markerGeometry[0].bbox[2] + state.markerGeometry[0].bbox[3] > 0, 'marker must render with a non-empty bbox');
    assert.ok(state.svgRect && state.svgViewBox, 'connector SVG must carry a viewBox and a viewport rect');
    const vb = state.svgViewBox.trim().split(' ').map(Number);
    assert.ok(Math.abs(state.svgRect.x - vb[0]) < 0.51 && Math.abs(state.svgRect.y - vb[1]) < 0.51, 'fixed connector SVG must be placed at its viewBox origin: ' + JSON.stringify({ rect: state.svgRect, viewBox: state.svgViewBox }));
    assert.ok(state.svgRect.x <= connector.anchor.point.x && state.svgRect.x + state.svgRect.width >= connector.target.point.x, 'connector SVG must span anchor -> target horizontally');
    assert.ok(state.svgRect.y <= connector.anchor.point.y && state.svgRect.y + state.svgRect.height >= connector.anchor.point.y, 'connector SVG must cover the sampled anchor point vertically');

    if (args.screenshot) {
      const shot = await pageCdp.send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(resolve(args.screenshot), Buffer.from(shot.data, 'base64'));
    }

    const scrollProbeExpression = '(() => { const l = window.__ntHostLifecycle;'
      + ' const probe = document.getElementById("e2e-focus");'
      + ' return { visible: l.visible, lastClear: l.lastClear, markedCount: document.querySelectorAll("[data-newtype-web-mv3-overlay]").length,'
      + ' overlayExists: !!document.getElementById("' + plan.domId + '"), connectorExists: !!document.getElementById("' + plan.domId + '-connector"),'
      + ' activeId: document.activeElement ? document.activeElement.id : null,'
      + ' selection: { start: probe.selectionStart, end: probe.selectionEnd }, scrollY: window.scrollY, firstScrollAt: window.__ntFirstScrollAt }; })()';
    await evaluate(pageCdp, 'window.__ntFirstScrollAt = null; window.scrollTo(0, 620); "scroll-requested"');
    const scrollState = await waitFor(async () => {
      const current = await evaluate(pageCdp, scrollProbeExpression);
      return current.lastClear && current.lastClear.reason === 'scroll' ? current : null;
    }, args.timeoutMs, 'scroll cleanup of host-sampled overlay');
    assert.equal(scrollState.visible, false);
    assert.equal(scrollState.markedCount, 0, 'scroll must leave no marked overlay/connector nodes');
    assert.equal(scrollState.overlayExists, false);
    assert.equal(scrollState.connectorExists, false);
    assert.equal(scrollState.lastClear.cleared, 2, 'scroll must clear both the commentary and connector wrapper');
    assert.equal(scrollState.activeId, 'e2e-focus');
    assert.deepEqual(scrollState.selection, { start: 2, end: 5 });
    assert.ok(scrollState.scrollY > 0);
    assert.ok(scrollState.firstScrollAt !== null, 'early scroll timestamp missing');
    const scrollClearMs = scrollState.lastClear.finishedAt - scrollState.firstScrollAt;
    assert.ok(scrollClearMs >= 0 && scrollClearMs <= 16.7, 'scroll cleanup must stay inside one 60Hz frame, measured ' + scrollClearMs + 'ms');

    await evaluate(pageCdp, 'window.__ntHostLifecycle.stop(); "stopped-after-scroll"');
    await evaluate(pageCdp, 'window.scrollTo(0, 0); "scrolled-back"');
    await waitFor(async () => (await evaluate(pageCdp, 'window.scrollY')) === 0, args.timeoutMs, 'scroll back top');
    const manualExpression = '(() => {'
      + ' const probe = document.getElementById("e2e-focus"); probe.focus({ preventScroll: true }); probe.setSelectionRange(2, 5);'
      + ' const l2 = window.__ntHostOverlayApi.createWebMv3CircleToAskOverlayLifecycle(Object.assign({ window, document }, window.__ntHostInputs));'
      + ' window.__ntHostLifecycle2 = l2;'
      + ' if (!l2) return { mounted: false };'
      + ' const evidence = l2.clear("manual");'
      + ' return { mounted: true, evidence, visible: l2.visible, markedCount: document.querySelectorAll("[data-newtype-web-mv3-overlay]").length,'
      + '  overlayExists: !!document.getElementById("' + plan.domId + '"), connectorExists: !!document.getElementById("' + plan.domId + '-connector"),'
      + '  activeId: document.activeElement ? document.activeElement.id : null, selection: { start: probe.selectionStart, end: probe.selectionEnd } };'
      + '})()';
    const manualState = await evaluate(pageCdp, manualExpression);
    assert.equal(manualState.mounted, true);
    assert.equal(manualState.evidence.reason, 'manual');
    assert.equal(manualState.evidence.cleared, 2);
    assert.equal(manualState.visible, false);
    assert.equal(manualState.markedCount, 0, 'manual clear must leave no marked overlay/connector nodes');
    assert.equal(manualState.overlayExists, false);
    assert.equal(manualState.connectorExists, false);
    assert.equal(manualState.activeId, 'e2e-focus');
    assert.deepEqual(manualState.selection, { start: 2, end: 5 });
    assert.ok(manualState.evidence.elapsedMs >= 0 && manualState.evidence.elapsedMs <= 16.7, 'manual clear must be synchronous');
    const themeCases = [
      { name: 'light', backgroundRgb: [238, 242, 255], backgroundCss: 'rgb(238, 242, 255)', textCss: 'rgb(20, 20, 20)', strokeCss: 'rgb(30, 58, 138)', strokeRgb: [30, 58, 138], borderCss: 'rgb(30, 58, 138)', borderRgb: [30, 58, 138], polarity: 'dark' },
      { name: 'dark', backgroundRgb: [16, 21, 31], backgroundCss: 'rgb(16, 21, 31)', textCss: 'rgb(245, 245, 245)', strokeCss: 'rgb(191, 219, 254)', strokeRgb: [191, 219, 254], borderCss: 'rgb(191, 219, 254)', borderRgb: [191, 219, 254], polarity: 'light' },
      { name: 'mid-tone', backgroundRgb: [122, 122, 122], backgroundCss: 'rgb(122, 122, 122)', textCss: 'rgb(0, 0, 0)', strokeCss: 'rgb(0, 0, 0)', strokeRgb: [0, 0, 0], borderCss: 'rgb(0, 0, 0)', borderRgb: [0, 0, 0], polarity: 'dark' },
    ];
    for (const theme of themeCases) {
      const themeSetup = '(async () => {'
        + ' const bg = ' + JSON.stringify(theme.backgroundCss) + ';'
        + ' document.documentElement.style.background = bg;'
        + ' document.body.style.background = bg;'
        + ' const t = document.getElementById("nt-circle-target");'
        + ' t.style.backgroundColor = bg;'
        + ' t.style.color = ' + JSON.stringify(theme.textCss) + ';'
        + ' t.style.borderColor = ' + JSON.stringify(theme.borderCss) + ';'
        + ' window.scrollTo(0, 0);'
        + ' await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));'
        + ' return true;'
        + '})()';
      await evaluate(pageCdp, themeSetup, true);
      const themeFacts = await evaluate(pageCdp, pageFactsExpression());
      const themeSnapshot = validateWebPageSnapshot({
        kind: 'snapshot', protocol: 'newtype.web-mv3', version: 1, tabId: 73,
        documentKey: 'web:73:host-connector-e2e', url: themeFacts.url, title: themeFacts.title, epoch: 2,
        viewport: themeFacts.viewport, scrollX: themeFacts.scrollX, scrollY: themeFacts.scrollY, blocks: themeFacts.blocks,
      });
      const themeHost = JSON.parse(await evaluate(pageCdp, 'JSON.stringify(window.__ntHostSample(document.getElementById("nt-circle-target")))'));
      assert.deepEqual(themeHost.background.opaqueRgb, theme.backgroundRgb, theme.name + ' host sample background');
      assert.deepEqual(themeHost.border.visibleColor.rgb, theme.borderRgb, theme.name + ' host sample border');
      const themeBlock = themeSnapshot.blocks.find((b) => b.selector === '#nt-circle-target');
      assert.ok(themeBlock && webBlockNodeId(themeSnapshot.documentKey, themeBlock.ref) === targetId, theme.name + ' target block');
      const themeAsk = runWebMv3CircleToAsk(ntRuntime, themeSnapshot, stroke, {
        question, hwnd: 4242, stepId: 'circle-host-theme-' + theme.name, nowTs: 50000, interactive: false,
      });
      assert.equal(themeAsk.status, 'needs_model');
      assert.equal(themeAsk.selected ? themeAsk.selected.reference.id : null, targetId);
      const themeOverlayOptions = { width: 260, height: 30, gap: 28, preferredEdges: ['right', 'left', 'bottom', 'top'], hostStyleSample: themeHost, connector: connectorOptions };
      const themePlan = planWebMv3CircleToAskOverlay(themeSnapshot, themeAsk, themeOverlayOptions);
      assert.ok(themePlan, theme.name + ' overlay plan missing');
      assert.equal(themePlan.placementOk, true);
      assert.ok(themePlan.hostStyle, theme.name + ' host style missing');
      assert.equal(themePlan.hostStyle.fillColor, 'transparent', theme.name + ' derived fillColor');
      assert.equal(themePlan.hostStyle.contrast.plate, null, theme.name + ' must not propose a plate');
      assert.equal(themePlan.hostStyle.contrast.strategy, 'foreground_only', theme.name + ' contrast strategy');
      assert.equal(themePlan.hostStyle.contrast.ok, true, theme.name + ' contrast ok without a plate');
      assert.equal(themePlan.hostStyle.textColor, theme.textCss, theme.name + ' ink polarity');
      assert.equal(themePlan.hostStyle.strokeColor, theme.strokeCss, theme.name + ' hairline colour');
      assert.ok(themePlan.hostStyle.contrast.minWcagContrastRatio >= 4.5, theme.name + ' contrast ratio');
      assert.ok(themePlan.styleText.includes('background:transparent'), theme.name + ' style background');
      assert.equal(themePlan.styleText.includes('rgba('), false, theme.name + ' style must not contain a plate rgba fill');
      const themePageResult = {
        status: themeAsk.status, selected: themeAsk.selected, questionStep: themeAsk.questionStep,
        hitTest: themeAsk.hitTest, focusResolved: themeAsk.focusResolved, protocol: themeAsk.protocol,
      };
      const themeInputs = Object.assign({}, themeOverlayOptions, { snapshot: themeSnapshot, result: themePageResult });
      const themeMounted = await evaluate(pageCdp, '(async () => {'
        + ' const inputs = ' + JSON.stringify(themeInputs) + ';'
        + ' window.__ntHostLifecycle = window.__ntHostOverlayApi.createWebMv3CircleToAskOverlayLifecycle(Object.assign({ window, document }, inputs));'
        + ' await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));'
        + ' return !!window.__ntHostLifecycle;'
        + '})()', true);
      assert.equal(themeMounted, true, theme.name + ' theme lifecycle must mount');
      const themeState = await evaluate(pageCdp, overlayProbeExpression());
      assert.equal(themeState.visible, true, theme.name + ' overlay visible');
      assert.equal(themeState.text, question);
      assert.equal(themeState.overlayStyle.backgroundColor, 'rgba(0, 0, 0, 0)', theme.name + ' computed backgroundColor');
      assert.equal(themeState.overlayStyle.backgroundImage, 'none', theme.name + ' computed backgroundImage');
      assert.equal(themeState.overlayStyle.borderTopWidth, '0px', theme.name + ' top border');
      assert.equal(themeState.overlayStyle.borderRightWidth, '0px', theme.name + ' right border');
      assert.equal(themeState.overlayStyle.borderBottomWidth, '1px', theme.name + ' bottom hairline');
      assert.equal(themeState.overlayStyle.borderLeftWidth, '0px', theme.name + ' left border');
      assert.equal(themeState.overlayStyle.borderBottomColor, theme.strokeCss, theme.name + ' hairline colour');
      assert.equal(themeState.overlayStyle.borderRadius, '0px');
      assert.equal(themeState.overlayStyle.boxShadow, 'none');
      assert.equal(themeState.overlayStyle.outlineStyle, 'none');
      assert.equal(themeState.connectorStyle.backgroundColor, 'rgba(0, 0, 0, 0)');
      assert.equal(themeState.connectorStyle.boxShadow, 'none');
      assert.equal(themeState.connectorStyle.backgroundImage, 'none');
      const themeShot = await pageCdp.send('Page.captureScreenshot', { format: 'png' });
      const themePng = decodeScreenshotPng(Buffer.from(themeShot.data, 'base64'));
      assert.equal(themePng.width, 1280);
      assert.equal(themePng.height, 1000);
      const pixels = inspectZeroPlatePixels(themePng, themeState, theme);
      console.log('circle host theme pixel audit: ' + JSON.stringify(pixels));
      assert.ok(pixels.interiorBgRatio >= 0.5, theme.name + ' interior must show background, no filled plate: ' + pixels.interiorBgRatio);
      assert.equal(pixels.topOutsideNonBg, 0, theme.name + ' top edge/shadow/outline pixels');
      assert.equal(pixels.rightOutsideNonBg, 0, theme.name + ' right edge/shadow/outline pixels');
      assert.ok(pixels.rightInnerBgRatio >= 0.8, theme.name + ' right inner edge has no border: ' + pixels.rightInnerBgRatio);
      assert.equal(pixels.bottomOutsideNonBg, 0, theme.name + ' bottom edge/shadow pixels');
      assert.ok(pixels.topRowBgRatio >= 0.5, theme.name + ' top row has no border: ' + pixels.topRowBgRatio);
      assert.ok(pixels.hairMatchRatio >= 0.7, theme.name + ' bottom hairline pixels: ' + pixels.hairMatchRatio);
      assert.ok(pixels.hairHighRatio >= 0.7, theme.name + ' bottom hairline contrast: ' + pixels.hairHighRatio + ' min=' + pixels.hairContrastMin);
      assert.ok(pixels.maxInteriorContrast >= 4.5, theme.name + ' max ink contrast: ' + pixels.maxInteriorContrast);
      if (theme.polarity === 'dark') assert.ok(pixels.darkHigh > pixels.lightHigh, theme.name + ' needs dark ink pixels: ' + pixels.darkHigh + '/' + pixels.lightHigh);
      else assert.ok(pixels.lightHigh > pixels.darkHigh, theme.name + ' needs light ink pixels: ' + pixels.lightHigh + '/' + pixels.darkHigh);
      pixelAudits.push(pixels);
      const themeCleared = await evaluate(pageCdp, '(() => { const l = window.__ntHostLifecycle; const evidence = l.clear("manual"); l.stop(); return evidence; })()');
      assert.equal(themeCleared.cleared, 2, theme.name + ' lifecycle clear');
    }

    summary = {
      ok: true, mode: 'headless-edge', browser: browserPath, browserProduct,
      target: { id: targetId, rect: targetBlock.rect, hostAnchorKind: host.anchor.kind, hostBorderVisibleSides: host.border.visibleSides,
        hostBackgroundKind: host.background.kind, hostBackgroundRgb: host.background.opaqueRgb },
      question, best: { status: ask.status, focusResolved: ask.focusResolved, candidateCount: ask.candidateCount },
      plan: { placementOk: plan.placementOk, placementEdge: plan.placement.edge, rect: plan.rect, overlapArea: plan.placement.overlapArea,
        hostStyle: { textColor: plan.hostStyle.textColor, fillColor: plan.hostStyle.fillColor, strokeColor: plan.hostStyle.strokeColor,
          strokeColorSource: plan.hostStyle.strokeColorSource, strokeStyle: plan.hostStyle.strokeStyle, strokeWidth: plan.hostStyle.strokeWidth,
          contrastStrategy: plan.hostStyle.contrast.strategy, contrastOk: plan.hostStyle.contrast.ok },
        connector: { protocol: connector.protocol, anchorKind: connector.anchor.kind, anchorEdge: connector.anchor.edge, targetKind: connector.target.kind,
          targetEdge: connector.target.edge, pathKind: connector.path.kind, strokeStyle: connector.stroke.style, strokeWidth: connector.stroke.width,
          strokeColor: connector.stroke.color, markerKinds: connector.marker.items.map((m) => m.role + ':' + m.kind) } },
      focus: { before: mounted.before, after: mounted.after, afterScroll: { activeId: scrollState.activeId, selection: scrollState.selection },
        afterManualClear: { activeId: manualState.activeId, selection: manualState.selection } },
      chrome: { overlayBorderTopWidth: state.overlayStyle.borderTopWidth, overlayBorderBottomWidth: state.overlayStyle.borderBottomWidth,
        boxShadow: state.overlayStyle.boxShadow, backgroundColor: state.overlayStyle.backgroundColor, dialogs: state.dialogs,
        connectorBoxShadow: state.connectorStyle.boxShadow, connectorBackground: state.connectorStyle.backgroundColor },
      scroll: { clearMs: scrollClearMs, cleared: scrollState.lastClear.cleared, markedCount: scrollState.markedCount, scrollY: scrollState.scrollY,
        elapsedMs: scrollState.lastClear.elapsedMs },
      manualClear: { cleared: manualState.evidence.cleared, elapsedMs: manualState.evidence.elapsedMs, markedCount: manualState.markedCount },
      pixelAudits,
    };
    if (args.screenshot) summary.screenshot = resolve(args.screenshot);
  } catch (error) {
    failure = error;
  } finally {
    if (pageCdp) pageCdp.close();
    let runtimeStopError = null;
    if (ntRuntime) { try { await ntRuntime.stop(); } catch (error) { runtimeStopError = error instanceof Error ? error.message : String(error); } }
    let browserExited = !browser || !pidAlive(browser.pid);
    if (browser && !browserExited) {
      spawnSync('taskkill', ['/PID', String(browser.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      const exitDeadline = Date.now() + 6000;
      while (Date.now() < exitDeadline && pidAlive(browser.pid)) await sleep(100);
      browserExited = !pidAlive(browser.pid);
    }
    await sleep(250);
    await new Promise((resolveClose) => {
      const timer = setTimeout(resolveClose, 1500);
      server.close(() => { clearTimeout(timer); resolveClose(); });
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
    const serverClosed = !server.listening;
    let profileRemoved = false;
    if (!args.keepTemp) {
      for (let attempt = 0; attempt < 20 && existsSync(profileDir); attempt += 1) {
        try { rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* retried */ }
        if (existsSync(profileDir)) await sleep(250);
      }
      profileRemoved = !existsSync(profileDir);
    }
    cleanup = { browserExited, profileRemoved, tempKept: args.keepTemp, serverClosed, runtimeStopError };
    if (summary) summary.cleanup = cleanup;
  }

  console.log('cleanup: ' + JSON.stringify(cleanup));
  if (summary) console.log('WEB_MV3_CIRCLE_HOST_CONNECTOR_E2E_RESULT=' + JSON.stringify(summary));
  if (failure) throw failure;
  assert.equal(cleanup.browserExited, true, 'browser must exit');
  assert.equal(cleanup.serverClosed, true, 'fixture HTTP server must close');
  assert.equal(cleanup.runtimeStopError, null, 'NewtypeRuntime.stop must not error');
  if (!args.keepTemp) assert.equal(cleanup.profileRemoved, true, 'temporary Edge profile must be removed');
}

main().catch((error) => {
  console.error('WEB_MV3_CIRCLE_HOST_CONNECTOR_E2E_FAILED: ' + (error && error.stack ? error.stack : error));
  process.exitCode = 1;
});
