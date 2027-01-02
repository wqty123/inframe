#!/usr/bin/env node
/**
 * Edge 159 headless E2E for the #374 hard UX rule: typing/composing in l1-host
 * must show ONLY one thin bottom hairline underline on the canvas.
 *
 * Runs the real host.js + host.css (served over loopback) in headless Edge 159,
 * stubs only chrome.webview for message transport, activates two Spatial Ink
 * blocks, types text and enters composition. It then asserts:
 *   - all top/right/left borders are 0/none; borderBottom is the only 1px solid line
 *   - box-shadow is none, background is transparent, no radius/outline/caret
 *   - exactly one active block carries the underline (pending block is transparent)
 *   - a focused page input keeps focus + selection through activation/typing/composition
 *   - the l1-host feedback input is transparent with only a bottom hairline too.
 *
 * Usage: node native/win-layer1/scripts/test-l1-host-zero-chrome-underline.mjs
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const hostDir = resolve(here, '..', 'assets', 'l1-host');
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

function parseArgs(argv) {
  const args = { timeoutMs: 45000, keepTemp: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--browser') args.browser = argv[++i] || '';
    else if (a === '--timeout-ms') args.timeoutMs = Number(argv[++i]);
    else if (a === '--keep-temp') args.keepTemp = true;
    else throw new Error('unknown argument: ' + a);
  }
  if (!Number.isFinite(args.timeoutMs) || args.timeoutMs < 1000) throw new Error('invalid --timeout-ms');
  return args;
}

function findBrowser(explicit) {
  const candidates = [
    explicit,
    process.env.NEWTYPE_EDGE_BROWSER,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ];
  for (const candidate of candidates) if (candidate && existsSync(candidate)) return candidate;
  throw new Error('no Edge browser found (pass --browser <path>)');
}

function pageHtml() {
  return [
    '<!doctype html>',
    '<html lang="en" data-polarity="dark">',
    '<head>',
    '<meta charset="utf-8">',
    '<title>Newtype L1 Host Zero-Chrome Underline E2E</title>',
    '<link rel="stylesheet" href="./vendor/katex/katex.min.css">',
    '<link rel="stylesheet" href="./host.css">',
    '<link rel="stylesheet" href="./components/components.css">',
    '<style>#focus-probe{position:fixed;left:16px;top:16px;width:240px;height:28px;z-index:2147483646}</style>',
    '</head>',
    '<body>',
    '<main id="l1-root" aria-live="polite"></main>',
    '<input id="focus-probe" value="focus probe value" autocomplete="off">',
    '<script>',
    'window.__l1Messages = [];',
    'window.__l1MessageListeners = [];',
    'window.__l1Errors = [];',
    'window.addEventListener("error", (event) => window.__l1Errors.push(String(event.message || event.error)));',
    'window.addEventListener("unhandledrejection", (event) => window.__l1Errors.push(String(event.reason)));',
    'const webview = {',
    '  postMessage(message) { window.__l1Messages.push(JSON.parse(JSON.stringify(message))); },',
    '  addEventListener(type, callback) { if (type === "message" && typeof callback === "function") window.__l1MessageListeners.push(callback); },',
    '};',
    'if (window.chrome && typeof window.chrome === "object") {',
    '  try { window.chrome.webview = webview; } catch { try { Object.defineProperty(window.chrome, "webview", { value: webview, configurable: true }); } catch {} }',
    '} else { window.chrome = { webview }; }',
    'window.__l1Send = (message) => { for (const listener of window.__l1MessageListeners.slice()) listener({ data: message }); return window.__l1MessageListeners.length; };',
    '</script>',
    '<script src="./vendor/dompurify/purify.min.js" defer></script>',
    '<script src="./vendor/idiomorph.min.js" defer></script>',
    '<script src="./host.js" defer></script>',
    '</body>',
    '</html>',
  ].join('\n');
}

function contentType(path) {
  if (path.endsWith('.css')) return 'text/css; charset=utf-8';
  if (path.endsWith('.html')) return 'text/html; charset=utf-8';
  if (path.endsWith('.json')) return 'application/json; charset=utf-8';
  return 'text/javascript; charset=utf-8';
}

function startServer() {
  const html = pageHtml();
  const server = http.createServer((req, res) => {
    const pathName = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathName === '/__l1-host__/' || pathName === '/__l1-host__/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(html);
      return;
    }
    if (!pathName.startsWith('/__l1-host__/')) { res.writeHead(404); res.end('not found'); return; }
    const relative = decodeURIComponent(pathName.slice('/__l1-host__/'.length));
    if (relative.includes('..') || relative.startsWith('/')) { res.writeHead(404); res.end('bad path'); return; }
    const file = resolve(hostDir, relative);
    if (!file.startsWith(resolve(hostDir) + sep) || !existsSync(file)) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': contentType(file), 'cache-control': 'no-store' });
    res.end(readFileSync(file));
  });
  return new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen(server));
  });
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
      if (message.error) pending.reject(new Error('CDP error: ' + JSON.stringify(message.error)));
      else pending.resolve(message.result);
    };
    ws.onclose = () => {
      for (const pending of this.pending.values()) pending.reject(new Error('CDP socket closed'));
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
  close() { try { this.ws && this.ws.close(); } catch {} }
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

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error && error.code === 'EPERM'; }
}

function pageInkProbe() {
  const alpha = (css) => {
    if (!css || css === 'transparent') return 0;
    const match = /^rgba?\(([^)]+)\)$/.exec(css.trim());
    if (!match) return 1;
    const parts = match[1].split(',').map((part) => Number(part.trim()));
    return parts.length >= 4 ? parts[3] : 1;
  };
  const blocks = Array.from(document.querySelectorAll('.l1-ink-block')).map((block) => {
    const cs = getComputedStyle(block);
    const rect = block.getBoundingClientRect();
    return {
      text: block.textContent, classes: block.className, childElementCount: block.children.length,
      borderTopWidth: cs.borderTopWidth, borderRightWidth: cs.borderRightWidth,
      borderLeftWidth: cs.borderLeftWidth, borderBottomWidth: cs.borderBottomWidth,
      borderTopStyle: cs.borderTopStyle, borderRightStyle: cs.borderRightStyle,
      borderLeftStyle: cs.borderLeftStyle, borderBottomStyle: cs.borderBottomStyle,
      borderBottomColor: cs.borderBottomColor, borderBottomAlpha: alpha(cs.borderBottomColor),
      boxShadow: cs.boxShadow, backgroundColor: cs.backgroundColor, backgroundImage: cs.backgroundImage,
      borderRadius: cs.borderRadius, outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth,
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      visibleUnderline: parseFloat(cs.borderBottomWidth) >= 0.9 && cs.borderBottomStyle === 'solid' && alpha(cs.borderBottomColor) > 0.05,
    };
  });
  const active = document.activeElement;
  return JSON.stringify({
    count: blocks.length,
    blocks,
    caretExists: !!document.querySelector('.l1-ink-caret'),
    visibleUnderlineCount: blocks.filter((block) => block.visibleUnderline).length,
    activeElementId: active && active.id ? active.id : null,
    activeElementTag: active ? active.tagName : null,
    selectionStart: active && active.selectionStart !== undefined ? active.selectionStart : null,
    selectionEnd: active && active.selectionEnd !== undefined ? active.selectionEnd : null,
    hostReady: window.__l1Messages.some((message) => message.kind === 'host_ready'),
    hostErrors: window.__l1Errors.slice(0, 8),
  });
}

function pageFeedbackProbe() {
  const wrap = document.createElement('div');
  wrap.className = 'l1-spatial-feedback';
  wrap.style.position = 'fixed'; wrap.style.left = '20px'; wrap.style.top = '70px'; wrap.style.zIndex = '2147483647';
  const input = document.createElement('input');
  input.className = 'l1-spatial-feedback-input';
  input.type = 'text'; input.value = 'underline only';
  wrap.appendChild(input); document.body.appendChild(wrap);
  input.focus();
  const cs = getComputedStyle(input);
  return JSON.stringify({
    borderTopWidth: cs.borderTopWidth, borderRightWidth: cs.borderRightWidth, borderLeftWidth: cs.borderLeftWidth,
    borderBottomWidth: cs.borderBottomWidth, borderBottomStyle: cs.borderBottomStyle, borderTopStyle: cs.borderTopStyle,
    boxShadow: cs.boxShadow, backgroundColor: cs.backgroundColor, backgroundImage: cs.backgroundImage,
    outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth, borderRadius: cs.borderRadius,
  });
}

function pageChromeStateProbe() {
  const root = document.getElementById('l1-root');
  const after = getComputedStyle(root, '::after');
  const pick = (selector) => {
    const el = document.querySelector(selector);
    if (!el) return null;
    const cs = getComputedStyle(el);
    return { display: cs.display, rects: el.getClientRects().length, opacity: cs.opacity };
  };
  const active = document.activeElement;
  return JSON.stringify({
    inkActive: root.dataset.inkActive ?? null,
    presence: root.dataset.presence ?? null,
    after: { display: after.display, opacity: after.opacity },
    areas: {
      layer: pick('.l1-spatial-layer'),
      selection: pick('.l1-spatial-selection'),
      toolbar: pick('.l1-spatial-toolbar'),
      frame: pick('.l1-spatial-frame'),
      handle: pick('.l1-spatial-handle'),
      dragHandle: pick('.l1-drag-handle'),
    },
    activeElementId: active && active.id ? active.id : null,
    selectionStart: active && active.selectionStart !== undefined ? active.selectionStart : null,
    selectionEnd: active && active.selectionEnd !== undefined ? active.selectionEnd : null,
  });
}

function pageTableChromeProbe() {
  const cell = document.querySelector('.l1-table [contenteditable="true"]');
  const search = document.querySelector('.l1-table-search');
  const pick = (el) => {
    if (!el) return null;
    const cs = getComputedStyle(el);
    return {
      borderTopWidth: cs.borderTopWidth, borderRightWidth: cs.borderRightWidth, borderLeftWidth: cs.borderLeftWidth,
      borderBottomWidth: cs.borderBottomWidth, borderBottomStyle: cs.borderBottomStyle,
      borderTopStyle: cs.borderTopStyle, borderBottomColor: cs.borderBottomColor,
      boxShadow: cs.boxShadow, backgroundColor: cs.backgroundColor, backgroundImage: cs.backgroundImage,
      borderRadius: cs.borderRadius, outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth,
      editState: el.dataset.editState ?? null,
    };
  };
  return JSON.stringify({ cell: pick(cell), search: pick(search) });
}

function assertZeroChromeBlock(block) {
  for (const side of ['Top', 'Right', 'Left']) {
    assert.equal(block['border' + side + 'Width'], '0px', side + ' border width must be zero: ' + JSON.stringify(block));
    assert.equal(block['border' + side + 'Style'], 'none', side + ' border style must be none: ' + JSON.stringify(block));
  }
  assert.equal(block.borderBottomWidth, '1px', 'the only visible line is a 1px bottom hairline: ' + JSON.stringify(block));
  assert.equal(block.borderBottomStyle, 'solid');
  assert.ok(block.borderBottomAlpha > 0.05, 'bottom hairline must be visible');
  assert.equal(block.boxShadow, 'none', 'box-shadow must be absent');
  assert.equal(block.backgroundColor, 'rgba(0, 0, 0, 0)', 'background must be transparent');
  assert.equal(block.backgroundImage, 'none');
  assert.equal(block.borderRadius, '0px');
  assert.equal(block.outlineStyle, 'none', 'no focus/outline chrome');
  assert.equal(block.outlineWidth, '0px', 'outline width must be zero');
  assert.equal(block.childElementCount, 0, 'no caret/box child elements are allowed');
  assert.ok(block.rect.width > 0 && block.rect.height > 0);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const browserPath = findBrowser(args.browser);
  const server = await startServer();
  const httpPort = server.address().port;
  const pageUrl = 'http://127.0.0.1:' + httpPort + '/__l1-host__/index.html';
  const profileDir = mkdtempSync(join(tmpdir(), 'newtype-l1-underline-e2e-'));
  const browserArgs = [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-default-apps',
    '--no-pings', '--remote-allow-origins=*', '--user-data-dir=' + profileDir,
    '--remote-debugging-port=0', '--window-size=1280,800', pageUrl,
  ];
  let browser = null;
  let browserStderr = '';
  let debugPort = 0;
  let cdp = null;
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

    const target = await waitFor(async () => {
      const list = await fetchTargets(debugPort);
      return list.find((entry) => entry.type === 'page' && typeof entry.url === 'string' && entry.url.startsWith('http://127.0.0.1:' + httpPort)) || null;
    }, args.timeoutMs, 'l1-host page target');
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send('Runtime.enable');

    const evaluate = async (expression, awaitPromise = false) => {
      const result = await cdp.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
      if (result.exceptionDetails) throw new Error('page evaluation failed: ' + JSON.stringify(result.exceptionDetails));
      return result.result ? result.result.value : undefined;
    };

    await waitFor(async () => (await evaluate(
      'window.__l1Messages.some((message) => message.kind === "host_ready") && typeof window.__l1Send === "function"'
    )) === true, args.timeoutMs, 'host_ready');
    const earlyErrors = await evaluate('JSON.stringify(window.__l1Errors.slice(0, 8))');
    assert.equal(earlyErrors, '[]', 'host page threw before checks: ' + earlyErrors);

    const focusInit = await evaluate('(() => { const probe = document.getElementById("focus-probe"); probe.focus(); probe.setSelectionRange(2, 5); return JSON.stringify({ activeId: document.activeElement && document.activeElement.id, start: probe.selectionStart, end: probe.selectionEnd }); })()');
    assert.equal(JSON.parse(focusInit).activeId, 'focus-probe');

    // Put persistent host chrome into its visible states before starting ink typing:
    // a presence micro-dot, a selected component (layer/frame/handles/toolbar) and
    // the hover drag-handle. Typing must suppress all of it.
    await evaluate('window.__l1Send({ kind: "render", component: { op: "upsert", id: "chrome-probe", x: 60, y: 420, w: 240, h: 48, kind: "text", content: "chrome probe component" } }); "rendered"');
    await waitFor(async () => (await evaluate('!!document.querySelector(".l1-component[data-component-id=\\"chrome-probe\\"]")')) === true,
      5000, 'chrome probe component rendered');
    await evaluate('window.__newtypeL1Host.spatial.activate(); window.__newtypeL1Host.spatial.select(["chrome-probe"], "replace"); window.__newtypeL1Host.presence.set("active"); "chrome-setup"');
    await sleep(400);
    const chromeBefore = JSON.parse(await evaluate('(' + pageChromeStateProbe.toString() + ')()'));
    assert.equal(chromeBefore.inkActive, null);
    assert.ok(chromeBefore.areas.layer && chromeBefore.areas.layer.rects > 0, 'precondition: spatial layer visible');
    assert.ok(chromeBefore.areas.selection && chromeBefore.areas.selection.rects > 0, 'precondition: selection visible');
    assert.ok(chromeBefore.areas.toolbar && chromeBefore.areas.toolbar.rects > 0, 'precondition: selection toolbar visible');
    assert.notEqual(chromeBefore.after.display, 'none', 'precondition: presence micro-dot is displayable');
    assert.ok(Number(chromeBefore.after.opacity) > 0.05, 'precondition: presence micro-dot visible');

    await evaluate('window.__l1Send({ kind: "ink_activate", x: 300, y: 200, submitKey: "enter", hostHwnd: 131082 }); "activated"');
    await evaluate('window.__l1Send({ kind: "ink_text", text: "zero-chrome underline probe" }); "typed"');
    await sleep(80);

    const first = JSON.parse(await evaluate('(' + pageInkProbe.toString() + ')()'));
    assert.equal(first.count, 1, 'one active ink block expected: ' + JSON.stringify(first));
    assert.equal(first.visibleUnderlineCount, 1, 'exactly one underline expected: ' + JSON.stringify(first));
    assert.equal(first.caretExists, false, 'old caret column must not exist');
    assert.equal(first.blocks[0].text, 'zero-chrome underline probe');
    assertZeroChromeBlock(first.blocks[0]);
    assert.equal(first.activeElementId, 'focus-probe', 'activation/typing must not steal focus: ' + JSON.stringify(first));
    assert.equal(first.selectionStart, 2);
    assert.equal(first.selectionEnd, 5);
    assert.equal(first.hostErrors.length, 0, 'host errors: ' + JSON.stringify(first.hostErrors));

    // While an ink block is active, all persistent transient host chrome is suppressed.
    const chromeDuring = JSON.parse(await evaluate('(' + pageChromeStateProbe.toString() + ')()'));
    assert.equal(chromeDuring.inkActive, '1');
    assert.equal(chromeDuring.areas.layer && chromeDuring.areas.layer.display, 'none', 'typing must hide the spatial layer: ' + JSON.stringify(chromeDuring));
    assert.equal(chromeDuring.areas.selection && chromeDuring.areas.selection.rects, 0);
    assert.equal(chromeDuring.areas.toolbar && chromeDuring.areas.toolbar.rects, 0);
    assert.equal(chromeDuring.areas.dragHandle && chromeDuring.areas.dragHandle.display, 'none', 'typing must hide drag-handle chrome');
    assert.equal(chromeDuring.after.display, 'none', 'typing must hide the presence micro-dot');
    assert.equal(chromeDuring.activeElementId, 'focus-probe');

    // Composition state uses the same underline-only block; no chrome may appear.
    await evaluate('window.dispatchEvent(new CompositionEvent("compositionstart")); "composing"');
    await evaluate('window.__l1Send({ kind: "ink_text", text: " 中文组词" }); "composed"');
    await sleep(60);
    const composing = JSON.parse(await evaluate('(' + pageInkProbe.toString() + ')()'));
    assert.equal(composing.count, 1);
    assert.equal(composing.visibleUnderlineCount, 1);
    assert.equal(composing.caretExists, false);
    assertZeroChromeBlock(composing.blocks[0]);
    assert.equal(composing.activeElementId, 'focus-probe', 'composition must not steal focus: ' + JSON.stringify(composing));
    assert.equal(composing.selectionStart, 2);
    assert.equal(composing.selectionEnd, 5);
    assert.ok(composing.blocks[0].text.includes('中文组词'));

    // A second block makes the first pending: exactly ONE visible underline remains.
    await evaluate('window.__l1Send({ kind: "ink_activate", x: 560, y: 300, submitKey: "enter", hostHwnd: 131082 }); "activated-2"');
    await evaluate('window.__l1Send({ kind: "ink_text", text: "second block" }); "typed-2"');
    await sleep(80);
    const two = JSON.parse(await evaluate('(' + pageInkProbe.toString() + ')()'));
    assert.equal(two.count, 2, 'two ink blocks expected: ' + JSON.stringify(two));
    assert.equal(two.visibleUnderlineCount, 1, 'only the active block may show the single underline: ' + JSON.stringify(two));
    assert.ok(two.blocks[0].classes.includes('is-pending'));
    assert.equal(two.blocks[0].visibleUnderline, false);
    assert.equal(two.blocks[0].borderBottomAlpha, 0, 'pending block underline is transparent');
    assertZeroChromeBlock(two.blocks[1]);
    assert.equal(two.blocks[1].text, 'second block');
    assert.equal(two.activeElementId, 'focus-probe', 'second activation must not steal focus: ' + JSON.stringify(two));
    assert.equal(two.selectionStart, 2);
    assert.equal(two.selectionEnd, 5);
    assert.equal(two.hostErrors.length, 0, 'host errors: ' + JSON.stringify(two.hostErrors));

    // l1-host's feedback input uses the same zero-chrome bottom-hairline rule.
    const feedback = JSON.parse(await evaluate('(' + pageFeedbackProbe.toString() + ')()'));
    assert.equal(feedback.borderTopWidth, '0px');
    assert.equal(feedback.borderRightWidth, '0px');
    assert.equal(feedback.borderLeftWidth, '0px');
    assert.equal(feedback.borderBottomWidth, '1px');
    assert.equal(feedback.borderBottomStyle, 'solid');
    assert.equal(feedback.borderTopStyle, 'none');
    assert.equal(feedback.boxShadow, 'none', 'feedback input must not use a box-shadow underline');
    assert.equal(feedback.backgroundColor, 'rgba(0, 0, 0, 0)');
    assert.equal(feedback.backgroundImage, 'none');
    assert.equal(feedback.outlineStyle, 'none', 'feedback input has no focus ring');
    assert.equal(feedback.outlineWidth, '0px');
    assert.equal(feedback.borderRadius, '0px');

    await evaluate('window.__l1Send({ kind: "ink_deactivate" }); "deactivated"');
    await sleep(80);
    const residue = JSON.parse(await evaluate('(' + pageInkProbe.toString() + ')()'));
    assert.equal(residue.count, 0, 'ink_deactivate must remove all underline blocks');
    assert.equal(residue.caretExists, false);
    const chromeRestored = JSON.parse(await evaluate('(' + pageChromeStateProbe.toString() + ')()'));
    assert.equal(chromeRestored.inkActive, null);
    assert.notEqual(chromeRestored.areas.layer && chromeRestored.areas.layer.display, 'none', 'spatial chrome returns after ink ends');
    assert.ok(chromeRestored.areas.selection && chromeRestored.areas.selection.rects > 0, 'selection chrome returns after ink ends');
    assert.notEqual(chromeRestored.after.display, 'none', 'presence micro-dot returns after ink ends');

    // Inline table editing and its filter/search typing fields must also comply:
    // transparent, no box-shadow, no border box, no radius and no focus outline.
    await evaluate('window.__l1Send({ kind: "render", component: { op: "upsert", id: "chrome-table", x: 680, y: 420, w: 320, h: 160, table: { columns: ["Text"], rows: [["editable cell"]], editable: true } } }); "table-rendered"');
    await waitFor(async () => (await evaluate('!!document.querySelector(".l1-table [contenteditable=\\"true\\"]")')) === true,
      5000, 'editable table cell rendered');
    await evaluate('window.__newtypeL1Host.spatial.deactivate(); window.__newtypeL1Host.presence.set("idle"); (() => { const cell = document.querySelector(".l1-table [contenteditable=\\"true\\"]"); cell.focus(); cell.dataset.editState = "editing"; return "cell-focused"; })()');
    await sleep(80);
    const tableEditing = JSON.parse(await evaluate('(' + pageTableChromeProbe.toString() + ')()'));
    assert.ok(tableEditing.cell, 'editable table cell probe missing');
    assert.equal(tableEditing.cell.borderTopWidth, '0px');
    assert.equal(tableEditing.cell.borderRightWidth, '0px');
    assert.equal(tableEditing.cell.borderLeftWidth, '0px');
    assert.equal(tableEditing.cell.borderBottomWidth, '1px');
    assert.equal(tableEditing.cell.borderBottomStyle, 'solid');
    assert.equal(tableEditing.cell.borderTopStyle, 'none');
    assert.equal(tableEditing.cell.boxShadow, 'none', 'table editing must not show a box-shadow border');
    assert.equal(tableEditing.cell.backgroundColor, 'rgba(0, 0, 0, 0)');
    assert.equal(tableEditing.cell.backgroundImage, 'none');
    assert.equal(tableEditing.cell.borderRadius, '0px');
    assert.equal(tableEditing.cell.outlineStyle, 'none');
    assert.equal(tableEditing.cell.outlineWidth, '0px');
    assert.equal(tableEditing.cell.editState, 'editing');
    await evaluate('document.querySelector(".l1-table-search").focus(); "search-focused"');
    await sleep(50);
    const tableSearch = JSON.parse(await evaluate('(' + pageTableChromeProbe.toString() + ')()'));
    assert.ok(tableSearch.search, 'table search probe missing');
    assert.equal(tableSearch.search.borderTopWidth, '0px');
    assert.equal(tableSearch.search.borderBottomWidth, '1px');
    assert.equal(tableSearch.search.borderBottomStyle, 'solid');
    assert.equal(tableSearch.search.boxShadow, 'none');
    assert.equal(tableSearch.search.backgroundColor, 'rgba(0, 0, 0, 0)');
    assert.equal(tableSearch.search.outlineStyle, 'none');
    assert.equal(tableSearch.search.outlineWidth, '0px');

    console.log(JSON.stringify({
      ok: true, browser: browserPath, url: pageUrl, pageTarget: target.url,
      firstUnderline: first.blocks[0], composingUnderline: composing.blocks[0],
      twoBlocks: two.blocks.map((block) => ({ pending: block.classes.includes('is-pending'), text: block.text, visibleUnderline: block.visibleUnderline, borderBottomColor: block.borderBottomColor, borderBottomAlpha: block.borderBottomAlpha, borderTopWidth: block.borderTopWidth, borderRightWidth: block.borderRightWidth, borderLeftWidth: block.borderLeftWidth, borderBottomWidth: block.borderBottomWidth, boxShadow: block.boxShadow, backgroundColor: block.backgroundColor, outlineStyle: block.outlineStyle })),
      focus: { activeElementId: two.activeElementId, selectionStart: two.selectionStart, selectionEnd: two.selectionEnd },
      feedbackInput: feedback, residueCount: residue.count,
      chromeLeakCheck: { chromeBefore, chromeDuring, chromeRestored, tableEditing, tableSearch },
    }, null, 2));
  } catch (error) {
    failure = error;
  } finally {
    if (cdp) cdp.close();
    await new Promise((resolveClose) => {
      const timer = setTimeout(resolveClose, 1500);
      server.close(() => { clearTimeout(timer); resolveClose(); });
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
    let browserExited = !browser || !pidAlive(browser.pid);
    if (browser && !browserExited) {
      spawnSync('taskkill', ['/PID', String(browser.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline && pidAlive(browser.pid)) await sleep(100);
      browserExited = !pidAlive(browser.pid);
    }
    let profileRemoved = false;
    if (!args.keepTemp) {
      // Edge helper processes can release the profile a tick after the root process.
      for (let attempt = 0; attempt < 20 && existsSync(profileDir); attempt += 1) {
        try { rmSync(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
        if (!existsSync(profileDir)) break;
        await sleep(250);
      }
      profileRemoved = !existsSync(profileDir);
    }
    cleanup = { browserExited, profileRemoved, tempKept: args.keepTemp };
    console.log('cleanup: ' + JSON.stringify(cleanup));
  }
  if (failure) throw failure;
}

main().catch((error) => {
  console.error('L1_HOST_ZERO_CHROME_UNDERLINE_FAILED: ' + (error && error.stack ? error.stack : String(error)));
  process.exitCode = 1;
});
