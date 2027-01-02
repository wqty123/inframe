#!/usr/bin/env node
/**
 * Real Edge 159 headless E2E for the #374 host border/background-style sampler.
 * Serves a self-contained HTML fixture + the compiled sampler module, reads the
 * actual computed style from real DOM elements, and asserts border geometry,
 * visible border colors, border-radius corners, line-box anchors, opaque
 * alpha-composited backgrounds and transparent/gradient fallbacks.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
function parseArgs(argv) {
  const args = { timeoutMs: 45000, keepTemp: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--browser') args.browser = argv[++i] || '';
    else if (a.startsWith('--browser=')) args.browser = a.slice(10);
    else if (a === '--timeout-ms') args.timeoutMs = Number(argv[++i]);
    else if (a.startsWith('--timeout-ms=')) args.timeoutMs = Number(a.slice(13));
    else if (a === '--keep-temp') args.keepTemp = true;
    else if (a === '--help' || a === '-h') { console.log('Usage: node runtime/scripts/host-border-style-sampler-e2e.mjs [--browser PATH] [--timeout-ms N] [--keep-temp]'); process.exit(0); }
    else throw new Error('unknown argument: ' + a);
  }
  if (!Number.isFinite(args.timeoutMs) || args.timeoutMs < 1000) throw new Error('invalid --timeout-ms');
  return args;
}
function resolveBrowser(explicit) {
  if (explicit) { if (!existsSync(explicit)) throw new Error('browser not found: ' + explicit); return explicit; }
  const candidates = [process.env.WEB_MV3_E2E_BROWSER, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe'];
  for (const c of candidates) if (c && existsSync(c)) return c;
  throw new Error('no Edge/Chrome browser found (use --browser <path>)');
}
class CdpClient {
  constructor(url) { this.url = url; this.ws = null; this.nextId = 0; this.pending = new Map(); }
  connect(timeoutMs = 5000) {
    return new Promise((resolveOpen, rejectOpen) => {
      const ws = new WebSocket(this.url); this.ws = ws;
      const timer = setTimeout(() => rejectOpen(new Error('CDP websocket open timeout')), timeoutMs);
      ws.onopen = () => { clearTimeout(timer); resolveOpen(); };
      ws.onerror = () => { clearTimeout(timer); rejectOpen(new Error('CDP websocket error')); };
      ws.onmessage = (event) => {
        let message; try { message = JSON.parse(String(event.data)); } catch { return; }
        if (typeof message.id !== 'number') return;
        const pending = this.pending.get(message.id); if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error('CDP ' + pending.method + ': ' + JSON.stringify(message.error))); else pending.resolve(message.result);
      };
      ws.onclose = () => { for (const p of this.pending.values()) p.reject(new Error('CDP socket closed')); this.pending.clear(); };
    });
  }
  send(method, params = {}, timeoutMs = 15000) {
    const id = ++this.nextId; return new Promise((resolveSend, rejectSend) => {
      const timer = setTimeout(() => { this.pending.delete(id); rejectSend(new Error('CDP ' + method + ' timeout')); }, timeoutMs);
      this.pending.set(id, { method, resolve: (v) => { clearTimeout(timer); resolveSend(v); }, reject: (e) => { clearTimeout(timer); rejectSend(e); } });
      try { this.ws.send(JSON.stringify({ id, method, params })); } catch (e) { clearTimeout(timer); this.pending.delete(id); rejectSend(e); }
    });
  }
  close() { try { this.ws && this.ws.close(); } catch { /* ignore */ } }
}
async function fetchTargets(port) { try { const r = await fetch('http://127.0.0.1:' + port + '/json/list'); return r.ok ? await r.json() : []; } catch { return []; } }
async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs; let last = null;
  for (;;) { try { const v = await predicate(); if (v) return v; } catch (e) { last = e; } if (Date.now() >= deadline) throw new Error('timeout waiting for ' + label + (last ? ' (' + last.message + ')' : '')); await sleep(100); }
}
async function waitForTarget(port, predicate, timeoutMs, label) {
  return waitFor(async () => (await fetchTargets(port)).find(predicate) || null, timeoutMs, label);
}
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; } }
function closeRect(a, b, tol = 0.05) { return Math.abs(a.x - b.x) <= tol && Math.abs(a.y - b.y) <= tol && Math.abs(a.width - b.width) <= tol && Math.abs(a.height - b.height) <= tol; }
function closeRgb(actual, expected, tol = 0.05) { return Array.isArray(actual) && actual.length >= 3 && expected.every((v, i) => Math.abs(actual[i] - v) <= tol); }

function fixtureHtml() {
  return [
    '<!doctype html><html><head><meta charset="utf-8"><title>Host Border Style Sampler E2E</title>',
    '<style>',
        'html{font-size:20px}',
'html,body{margin:0;padding:0;background-color:transparent;color:rgb(10,20,30);font-family:Arial,sans-serif}',
    '#image-bg{position:absolute;left:560px;top:350px;width:240px;height:48px;background-color:rgba(0,0,0,0);background-image:url("/sampler-pixel.png");border:0;padding:0}',
    '#hsl-bg{position:absolute;left:560px;top:410px;width:240px;height:36px;background-color:hsl(120 100% 25%);border:0;padding:0}',
    '#oklch-bg{position:absolute;left:560px;top:456px;width:240px;height:36px;background-color:oklch(0.7 0.1 200);border:0;padding:0}',
    '#mix-bg{position:absolute;left:560px;top:502px;width:240px;height:36px;background-color:color-mix(in srgb, rgb(255, 0, 0) 25%, rgb(0, 0, 255) 75%);border:0;padding:0}',
    '#length-field{position:absolute;left:560px;top:570px;width:280px;height:80px;box-sizing:border-box;font-size:24px;background-color:rgb(33,33,33);border-top-style:solid;border-top-width:0.5rem;border-top-color:rgb(0,0,0);border-left-style:solid;border-left-width:1em;border-left-color:rgb(0,0,0);border-right-width:0;border-bottom-width:0;padding-top:1rem;padding-right:2em;padding-bottom:1rem;padding-left:2em;border-top-left-radius:1rem;border-top-right-radius:0;border-bottom-right-radius:0.5em;border-bottom-left-radius:0}',
    '#stage{position:relative;width:1200px;height:820px;background-color:transparent}',
    '#bordered-input{position:absolute;left:40px;top:20px;width:260px;height:48px;box-sizing:border-box;border-style:solid;border-width:2px 4px 6px 12px;border-color:rgb(37,99,235) rgba(16,185,129,0.5) rgb(220,38,38) rgba(0,0,0,0);border-radius:12px 25px 5px 16px;background-color:rgb(248,250,252);font:16px/24px Arial;padding:4px 11px}',
    '#bordered-button{position:absolute;left:40px;top:86px;width:180px;height:44px;box-sizing:border-box;border-style:solid;border-width:2px 10px 2px 2px;border-color:rgb(15,23,42);border-radius:22px;background-color:rgb(225,235,255);font:16px/24px Arial;padding:8px 14px}',
    '#border-card{position:absolute;left:40px;top:160px;width:300px;height:120px;box-sizing:border-box;border-top:4px solid rgb(180,83,9);border-right:0 solid rgb(180,83,9);border-bottom:4px solid rgb(180,83,9);border-left:8px solid rgb(180,83,9);border-radius:18px 0 24px 6px;background-color:rgb(255,247,237);padding:12px}',
    '#alpha-grand{position:absolute;left:0;top:330px;width:500px;height:200px;background-color:rgb(0,128,255)}',
    '#alpha-parent{position:absolute;left:20px;top:20px;width:360px;height:130px;background-color:rgba(255,255,255,0.5)}',
    '#alpha-target{position:absolute;left:40px;top:30px;width:300px;height:70px;background-color:rgba(0,0,0,0.25)}',
    '#grad-parent{position:absolute;left:560px;top:20px;width:400px;height:120px;background-image:linear-gradient(90deg, rgb(255,0,0) 0%, rgb(0,0,255) 100%);background-color:rgba(0,0,0,0);border:0;padding:0}',
    '#grad-child{position:absolute;left:20px;top:10px;width:300px;height:70px;background-color:rgba(0,0,0,0);color:rgb(20,20,20);font:16px/24px Arial}',
    '#transparent-child{position:absolute;left:560px;top:190px;width:300px;height:60px;background-color:transparent}',
    '#plain{position:absolute;left:40px;top:580px;width:330px;margin:0;padding:0;border:0;background-color:transparent;color:rgb(17,24,39);font:16px/24px Arial}',
    '#fallback-empty{position:absolute;left:560px;top:290px;width:120px;height:28px;border:0;background-color:transparent}',
    '</style></head><body><div id="stage">',
    '<input id="bordered-input" value="Ship it">',
    '<button id="bordered-button" type="button">Save</button>',
    '<div id="border-card">Card content</div>',
    '<div id="alpha-grand"><div id="alpha-parent"><div id="alpha-target">alpha target</div></div></div>',
    '<div id="grad-parent"><div id="grad-child">gradient child</div></div>',
    '<div id="transparent-child"></div>',
    '<p id="plain">Plain text line one that is long enough to wrap into another physical line for the sampled line box.</p>',
    '<div id="fallback-empty"></div>',
    '<div id="image-bg"></div>', '<div id="hsl-bg"></div>', '<div id="oklch-bg"></div>', '<div id="mix-bg"></div>', '<div id="length-field" style="font-size:24px;border-top-style:solid;border-top-width:0.5rem;border-top-color:rgb(0,0,0);border-left-style:solid;border-left-width:1em;border-left-color:rgb(0,0,0);padding-top:1rem;padding-right:2em;padding-bottom:1rem;padding-left:2em;border-top-left-radius:1rem;border-top-right-radius:0;border-bottom-right-radius:0.5em;border-bottom-left-radius:0;background-color:rgb(33,33,33)"></div>',
    '</div>',
    '<script type="module">import { sampleHostBorderStyle, sampleHostBorderStyleFromComputed } from "/sampler.js"; window.__ntSampleHostBorderStyle = sampleHostBorderStyle; window.__ntSampleHostBorderStyleFromComputed = sampleHostBorderStyleFromComputed; window.__ntSamplerReady = true; <\/script>',
    '</body></html>',
  ].join('\n');
}
async function main() {
  const args = parseArgs(process.argv.slice(2));
  const browserPath = resolveBrowser(args.browser);
  const samplerPath = join(root, 'runtime', 'dist', 'src', 'host-border-style-sampler.js');
  assert(existsSync(samplerPath), 'compiled sampler missing; run npm --prefix runtime run build first: ' + samplerPath);
  const samplerModule = await import(pathToFileURL(samplerPath).href);
  const contrastModule = await import(pathToFileURL(join(root, 'runtime', 'dist', 'src', 'perceptual-contrast.js')).href);
  assert.equal(typeof samplerModule.sampleHostBorderStyle, 'function');
  const html = fixtureHtml();
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (pathname === '/' || pathname === '/index.html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(html); return; }
    if (pathname === '/sampler.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' }); res.end(readFileSync(samplerPath)); return; }
    if (pathname === '/perceptual-contrast.js' || pathname === '/optical-blend-policy.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' }); res.end(readFileSync(join(root, 'runtime', 'dist', 'src', pathname.slice(1)))); return; }
    if (pathname === '/sampler-pixel.png') { res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' }); res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')); return; }
    res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found');
  });
  await new Promise((resolveListen, rejectListen) => { server.once('error', rejectListen); server.listen(0, '127.0.0.1', resolveListen); });
  const pageUrl = 'http://127.0.0.1:' + server.address().port + '/';
  const profileDir = mkdtempSync(join(tmpdir(), 'newtype-host-border-sampler-e2e-'));
  const browserArgs = ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-default-apps', '--no-pings', '--remote-allow-origins=*', '--user-data-dir=' + profileDir, '--remote-debugging-port=0', '--window-size=1280,900', pageUrl];
  let browser = null; let browserStderr = ''; let debugPort = 0; const cdpClients = [];
  let summary = null; let failure = null; let cleanup = null; let browserProduct = 'unknown';
  try {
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
    const pageTarget = await waitForTarget(debugPort, (t) => t.type === 'page' && typeof t.url === 'string' && t.url.startsWith('http://127.0.0.1:'), args.timeoutMs, 'sampler fixture page');
    const page = new CdpClient(pageTarget.webSocketDebuggerUrl); await page.connect(); cdpClients.push(page);
    try { const versionInfo = await page.send('Browser.getVersion', {}); if (versionInfo && typeof versionInfo.product === 'string') browserProduct = versionInfo.product; } catch { /* keep unknown */ }
    assert(browserProduct.includes('Edg/159.'), 'real Edge 159 required, got browser product: ' + browserProduct);
    const evaluate = async (expression) => {
      const r = await page.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error('page evaluation failed: ' + JSON.stringify(r.exceptionDetails));
      return r.result ? r.result.value : undefined;
    };
    await waitFor(async () => (await evaluate('window.__ntSamplerReady === true')) === true, args.timeoutMs, 'sampler module in page');
    const samples = JSON.parse(await evaluate('JSON.stringify((() => { const ids = ["bordered-input", "bordered-button", "border-card", "alpha-target", "grad-child", "transparent-child", "plain", "fallback-empty", "image-bg", "hsl-bg", "oklch-bg", "mix-bg", "length-field"]; const out = {}; for (const id of ids) out[id] = window.__ntSampleHostBorderStyle(document.getElementById(id)); return out; })())'));
    const facts = JSON.parse(await evaluate('JSON.stringify((() => { const ids = ["bordered-input", "bordered-button", "border-card", "alpha-target", "grad-child", "transparent-child", "plain", "fallback-empty"]; const out = {}; for (const id of ids) { const el = document.getElementById(id); const r = el.getBoundingClientRect(); out[id] = { x: r.x, y: r.y, width: r.width, height: r.height }; } return out; })())'));
    assert.ok(samples['bordered-input'] && samples['bordered-button'] && samples['border-card']);
    const input = samples['bordered-input'];
    assert.equal(input.protocol, 'newtype.host-border-style-sampler.v1');
    assert.equal(input.anchor.kind, 'bordered-box');
    assert.ok(closeRect(input.borderBox, facts['bordered-input']));
    assert.equal(input.border.widths.top, 2); assert.equal(input.border.widths.right, 4); assert.equal(input.border.widths.bottom, 6); assert.equal(input.border.widths.left, 12);
    assert.deepEqual(input.border.visibleSides, ['top', 'right', 'bottom']);
    assert.equal(input.border.visible, true); assert.equal(input.border.visibleColors.length, 3);
    assert.ok(closeRgb(input.border.visibleColor.rgb, [37, 99, 235]));
    assert.ok(closeRgb(input.border.sides.find((s) => s.side === 'right').color.rgb, [16, 185, 129]));
    assert.equal(input.border.sides.find((s) => s.side === 'right').color.alpha, 0.5);
    assert.equal(input.border.sides.find((s) => s.side === 'left').visible, false);
    assert.deepEqual(input.border.radius.topLeft, { x: 12, y: 12 }); assert.deepEqual(input.border.radius.topRight, { x: 25, y: 25 }); assert.deepEqual(input.border.radius.bottomRight, { x: 5, y: 5 }); assert.deepEqual(input.border.radius.bottomLeft, { x: 16, y: 16 });
    assert.equal(input.border.contour.length, 20); assert.deepEqual(input.anchor.cornerRadii, input.border.radius);
    assert.equal(input.anchor.cornerRadii.topLeft.x, 12);
    assert.equal(input.border.paddingBox.x, facts['bordered-input'].x + 12); assert.equal(input.border.paddingBox.y, facts['bordered-input'].y + 2);
    assert.equal(input.background.kind, 'solid'); assert.equal(input.background.fallback, 'none');
    assert.ok(closeRgb(input.background.opaqueRgb, [248, 250, 252]));
    const button = samples['bordered-button'];
    assert.equal(button.anchor.kind, 'bordered-box'); assert.ok(closeRect(button.borderBox, facts['bordered-button']));
    assert.equal(button.border.widths.right, 10); assert.deepEqual(button.border.visibleSides, ['top', 'right', 'bottom', 'left']);
    assert.equal(button.border.mixed, true); assert.equal(button.border.radius.topLeft.x, 22); assert.equal(button.anchor.rect.width, button.borderBox.width);
    const card = samples['border-card'];
    assert.equal(card.anchor.kind, 'bordered-box'); assert.deepEqual(card.border.visibleSides, ['top', 'bottom', 'left']);
    assert.equal(card.border.widths.left, 8); assert.equal(card.border.widths.top, 4); assert.equal(card.border.widths.right, 0);
    assert.equal(card.border.radius.topLeft.x, 18); assert.equal(card.border.radius.topRight.x, 0); assert.equal(card.border.radius.bottomRight.x, 24); assert.equal(card.border.radius.bottomLeft.x, 6);
    const plain = samples['plain'];
    assert.equal(plain.border.visible, false);
    assert.ok(plain.textLine && plain.anchor.kind === 'text-line');
    assert.ok(closeRect(plain.anchor.rect, plain.textLine.rect));
    assert.ok(plain.anchor.baselineY > plain.anchor.rect.y && plain.anchor.baselineY < plain.anchor.rect.y + plain.anchor.rect.height);
    assert.ok(plain.anchor.lineBox && plain.anchor.lineBox.width > 0 && plain.anchor.lineBox.height > 0);
    assert.ok(closeRect(plain.anchor.fallbackRect, plain.borderBox));
    assert.equal(plain.textLine.text, 'Plain text line one that is long enough to wrap into another physical line for the sampled line box.');
    assert.ok(plain.anchor.lineBox.y >= plain.borderBox.y && plain.anchor.lineBox.y + plain.anchor.lineBox.height <= plain.borderBox.y + plain.borderBox.height + 1);
    const fallback = samples['fallback-empty'];
    assert.equal(fallback.textLine, null); assert.equal(fallback.anchor.kind, 'fallback-rect');
    assert.ok(closeRect(fallback.anchor.rect, facts['fallback-empty']));
    assert.equal(fallback.anchor.fallbackUsed, true);
    const alpha = samples['alpha-target'];
    assert.equal(alpha.background.kind, 'composited'); assert.equal(alpha.background.fallback, 'none');
    assert.ok(closeRgb(alpha.background.opaqueRgb, [95.625, 143.625, 191.25], 0.1));
    assert.equal(alpha.background.layers.length, 3);
    assert.equal(alpha.background.opaque, true);
    const gradient = samples['grad-child'];
    assert.equal(gradient.background.kind, 'gradient-fallback'); assert.equal(gradient.background.fallback, 'gradient');
    assert.equal(gradient.background.opaqueRgb, null); assert.equal(gradient.background.gradientStops.length, 2);
    assert.ok(closeRgb(gradient.background.gradientStops[0].rgb, [255, 0, 0]));
    assert.ok(closeRgb(gradient.background.gradientStops[1].rgb, [0, 0, 255]));
    assert.equal(gradient.background.contrastBackground.kind, 'gradient');
    assert.equal(gradient.background.contrastBackground.stops.length, 2);
    const transparent = samples['transparent-child'];
    assert.equal(transparent.background.kind, 'transparent-fallback'); assert.equal(transparent.background.fallback, 'canvas-default');
    assert.ok(closeRgb(transparent.background.opaqueRgb, [255, 255, 255]));
    assert.deepEqual(transparent.background.contrastBackground, [255, 255, 255]);
    const rawComputed = JSON.parse(await evaluate('JSON.stringify((() => { const ids = ["image-bg", "hsl-bg", "oklch-bg", "mix-bg", "length-field"]; const out = {}; for (const id of ids) { const el = document.getElementById(id); const cs = getComputedStyle(el); out[id] = { backgroundColor: cs.backgroundColor, backgroundImage: cs.backgroundImage, fontSize: cs.fontSize, rootFontSize: getComputedStyle(document.documentElement).fontSize, borderTopWidth: cs.borderTopWidth, borderLeftWidth: cs.borderLeftWidth, paddingTop: cs.paddingTop, paddingLeft: cs.paddingLeft, borderTopLeftRadius: cs.borderTopLeftRadius, borderBottomRightRadius: cs.borderBottomRightRadius }; } return out; })())'));
    console.log('new computed CSS: ' + JSON.stringify(rawComputed));
    console.log('new sampler backgrounds: ' + JSON.stringify({ image: samples['image-bg'].background, hsl: samples['hsl-bg'].background, oklch: samples['oklch-bg'].background, mix: samples['mix-bg'].background, length: { widths: samples['length-field'].border.widths, padding: samples['length-field'].border.padding, radius: samples['length-field'].border.radius } }));
    const imageBg = samples['image-bg'];
    assert.equal(imageBg.background.kind, 'image-fallback'); assert.equal(imageBg.background.fallback, 'image');
    assert.equal(imageBg.background.opaque, false); assert.equal(imageBg.background.opaqueRgb, null);
    assert.equal(imageBg.background.gradientStops, null); assert.equal(imageBg.background.layers[0].contribution, 'image');
    assert.notDeepEqual(imageBg.background.contrastBackground, [255, 255, 255]);
    assert.equal(imageBg.background.contrastBackground.kind, 'texture');
    const imageUnknownSolve = contrastModule.solvePerceptualContrast(imageBg.background.contrastBackground, { allowPlate: false });
    assert.ok(imageUnknownSolve); assert.equal(imageUnknownSolve.ok, false);
    const hslBg = samples['hsl-bg'];
    assert.equal(hslBg.background.kind, 'solid'); assert.ok(closeRgb(hslBg.background.opaqueRgb, [0, 128, 0]));
    assert.equal(hslBg.background.fallback, 'none');
    const oklchBg = samples['oklch-bg'];
    assert.equal(oklchBg.background.kind, 'solid'); assert.ok(closeRgb(oklchBg.background.opaqueRgb, [64, 177, 183], 0.1));
    assert.equal(oklchBg.background.fallback, 'none');
    const mixBg = samples['mix-bg'];
    assert.equal(mixBg.background.kind, 'solid'); assert.ok(closeRgb(mixBg.background.opaqueRgb, [63.75, 0, 191.25], 0.1));
    assert.match(String(rawComputed['mix-bg'].backgroundColor), /^color\(srgb /);
    const lengthField = samples['length-field'];
    assert.equal(rawComputed['length-field'].rootFontSize, '20px');
    assert.equal(rawComputed['length-field'].fontSize, '24px');
    assert.equal(lengthField.border.widths.top, 10); assert.equal(lengthField.border.widths.left, 24);
    assert.equal(lengthField.border.padding.top, 20); assert.equal(lengthField.border.padding.right, 48);
    assert.deepEqual(lengthField.border.radius.topLeft, { x: 20, y: 20 });
    assert.deepEqual(lengthField.border.radius.bottomRight, { x: 12, y: 12 });
    const inlineLengthSample = JSON.parse(await evaluate('JSON.stringify(window.__ntSampleHostBorderStyleFromComputed({ style: document.getElementById("length-field").style, rect: (() => { const r = document.getElementById("length-field").getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })(), rootFontSizePx: parseFloat(getComputedStyle(document.documentElement).fontSize) }))'));
    assert.equal(inlineLengthSample.border.widths.top, 10, 'rem uses actual html root 20px, not 16');
    assert.equal(inlineLengthSample.border.widths.left, 24, 'em uses actual element 24px, not 16');
    assert.equal(inlineLengthSample.border.padding.top, 20); assert.equal(inlineLengthSample.border.padding.right, 48);
    assert.deepEqual(inlineLengthSample.border.radius.topLeft, { x: 20, y: 20 });
    assert.deepEqual(inlineLengthSample.border.radius.bottomRight, { x: 12, y: 12 });
    const gradientSolve = contrastModule.solvePerceptualContrast(gradient.background.contrastBackground, { foregroundCandidates: [[20, 20, 20], [245, 245, 245]] });
    assert.ok(gradientSolve); assert.ok(gradientSolve.sampleCount >= 2);
    const solidSolve = contrastModule.solvePerceptualContrast(input.background.contrastBackground, { foregroundCandidates: [[20, 20, 20], [245, 245, 245]] });
    assert.ok(solidSolve);
    for (const key of Object.keys(samples)) { assert.ok(samples[key].anchor, 'anchor descriptor missing for ' + key); assert.equal(samples[key].anchor.protocol, 'newtype.host-border-style-sampler.v1'); assert.ok(samples[key].anchor.center && samples[key].anchor.edgeMidpoints && samples[key].anchor.fallbackRect); assert.doesNotThrow(() => JSON.parse(JSON.stringify(samples[key]))); }
    summary = { ok: true, browser: browserPath, browserProduct, pageUrl, cases: { borderedInput: input, borderedButton: button, borderCard: card, plainText: plain, alphaTarget: alpha, gradientChild: gradient, transparentChild: transparent, fallbackEmpty: fallback, imageBg, hslBg, oklchBg, mixBg, lengthField, inlineLengthSample }, computedCss: rawComputed, solver: { gradientSampleCount: gradientSolve.sampleCount, solidOk: solidSolve.ok, imageUnknownOk: imageUnknownSolve.ok }, facts };
    console.log('host-border sampler E2E: all cases PASS');
    console.log('bordered input: ' + JSON.stringify({ box: input.borderBox, widths: input.border.widths, visibleSides: input.border.visibleSides, radius: input.border.radius, anchor: input.anchor.kind }));
    console.log('plain text: ' + JSON.stringify({ textLine: plain.textLine, anchor: plain.anchor.kind, baselineY: plain.anchor.baselineY, fallbackRect: plain.anchor.fallbackRect }));
    console.log('backgrounds: ' + JSON.stringify({ alpha: alpha.background.opaqueRgb, gradient: { kind: gradient.background.kind, stops: gradient.background.gradientStops }, transparent: transparent.background.kind }));
  } catch (error) { failure = error; } finally {
    for (const client of cdpClients) client.close();
    let browserExited = !browser || !pidAlive(browser.pid);
    if (browser && !browserExited) { spawnSync('taskkill', ['/PID', String(browser.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); const deadline = Date.now() + 6000; while (Date.now() < deadline && pidAlive(browser.pid)) await sleep(100); browserExited = !pidAlive(browser.pid); }
    await sleep(250);
    await new Promise((resolveClose) => { const timer = setTimeout(resolveClose, 1500); server.close(() => { clearTimeout(timer); resolveClose(); }); if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); });
    let profileRemoved = false;
    if (!args.keepTemp) { for (let attempt = 0; attempt < 20 && existsSync(profileDir); attempt += 1) { try { rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* retry */ } if (existsSync(profileDir)) await sleep(250); } profileRemoved = !existsSync(profileDir); }
    cleanup = { browserExited, profileRemoved, tempKept: args.keepTemp, serverClosed: !server.listening };
    if (summary) summary.cleanup = cleanup;
  }
  console.log('cleanup: ' + JSON.stringify(cleanup));
  if (summary) console.log('HOST_BORDER_STYLE_SAMPLER_E2E_RESULT=' + JSON.stringify(summary));
  if (failure) throw failure;
  assert.equal(cleanup.browserExited, true, 'browser must exit');
  if (!args.keepTemp) assert.equal(cleanup.profileRemoved, true, 'temp profile removed');
  assert.equal(cleanup.serverClosed, true, 'fixture server closed');
}
main().catch((error) => { console.error('HOST_BORDER_STYLE_SAMPLER_E2E_FAILED: ' + (error && error.stack ? error.stack : String(error))); process.exitCode = 1; });
