#!/usr/bin/env node
/**
 * #374 Spatial Ink pure-line real-Edge check.
 *
 * Renders the real l1-host host.css on solid dark and light backgrounds, focuses
 * the feedback/micro inputs (to catch :focus-visible leaks), saves screenshots,
 * and verifies the rendered PNG pixels directly: pure foreground text plus ONE
 * 1px bottom hairline, white on dark and #0a0a0a on light, no top/side border,
 * no outline/box-shadow halo or background fill.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

function firstExisting(paths) {
  for (const path of paths) if (typeof path === 'string' && path.length > 0 && existsSync(path)) return path;
  return null;
}
function resolveBrowser(explicit) {
  if (explicit) { if (!existsSync(explicit)) throw new Error('browser not found: ' + explicit); return explicit; }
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

async function fetchTargets(port) {
  try { const r = await fetch('http://127.0.0.1:' + port + '/json/list'); return r.ok ? await r.json() : []; } catch { return []; }
}
async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs; let lastError = null;
  for (;;) {
    try { const value = await predicate(); if (value) return value; } catch (error) { lastError = error; }
    if (Date.now() >= deadline) throw new Error('timeout waiting for ' + label + (lastError ? ' (' + lastError.message + ')' : ''));
    await sleep(100);
  }
}
async function waitForTarget(port, predicate, timeoutMs, label) {
  return waitFor(async () => (await fetchTargets(port)).find(predicate) || null, timeoutMs, label);
}
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (error) { return error && error.code === 'EPERM'; } }

function parseArgs(argv) {
  const args = { timeoutMs: 45000, browser: null, screenshotDir: null, keepTemp: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--browser') args.browser = argv[++i];
    else if (a === '--screenshot-dir') args.screenshotDir = argv[++i];
    else if (a === '--timeout-ms') args.timeoutMs = Number(argv[++i]);
    else if (a === '--keep-temp') args.keepTemp = true;
    else if (a === '--help') { console.log('Usage: node runtime/scripts/spatial-ink-pure-line-edge-e2e.mjs [--browser <path>] [--screenshot-dir <dir>] [--timeout-ms <n>] [--keep-temp]'); process.exit(0); }
    else throw new Error('unknown argument: ' + a);
  }
  if (!Number.isFinite(args.timeoutMs) || args.timeoutMs < 1000) throw new Error('invalid --timeout-ms');
  return args;
}

function fixtureHtml() {
  return [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
    '<title>Spatial Ink Pure Line Edge 159 E2E</title>',
    '<link rel="stylesheet" href="/host.css">',
    '<style>',
    'html,body{overflow:hidden}',
    'body{background-color:rgb(11,18,32);margin:0}',
    '#ink-field{left:510px;top:120px;line-height:24px}',
    '#feedback-wrap{left:510px;top:210px;padding:0;gap:0}',
    '#feedback-field{width:260px;height:26px;line-height:18px}',
    '#micro-wrap{left:510px;top:290px;width:260px}',
    '#micro-field{height:30px;line-height:20px}',
    '</style></head><body>',
    '<div id="l1-root" data-ink-active="1">',
    '  <div id="ink-field" class="l1-ink-block" data-e2e-field="spatial-ink">输入文字</div>',
    '  <div id="feedback-wrap" class="l1-spatial-feedback">',
    '    <input id="feedback-field" class="l1-spatial-feedback-input" data-e2e-field="feedback-input" type="text" value="输入文字" aria-label="Feedback input">',
    '  </div>',
    '  <div id="micro-wrap" class="l1-micro-input-bar" data-e2e-field="micro-wrap">',
    '    <input id="micro-field" data-e2e-field="micro-input" type="text" placeholder="输入文字" aria-label="Micro input">',
    '  </div>',
    '</div>',
    '</body></html>',
  ].join('\n');
}

function decodePng(buffer) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(buffer.subarray(0, 8).equals(sig), 'invalid PNG signature');
  let pos = 8; let width = 0; let height = 0; let bitDepth = 0; let colorType = 0; let interlace = 0; const idat = [];
  while (pos < buffer.length) {
    const length = buffer.readUInt32BE(pos); const type = buffer.toString('ascii', pos + 4, pos + 8); const data = buffer.subarray(pos + 8, pos + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4); bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'IDAT') idat.push(data);
    pos += 12 + length;
    if (type === 'IEND') break;
  }
  assert.equal(bitDepth, 8, 'expected 8-bit PNG');
  assert.equal(interlace, 0, 'expected non-interlaced PNG');
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (!channels) throw new Error('unsupported PNG color type ' + colorType);
  const inflated = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(height * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c; const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  let src = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = inflated[src++];
    for (let i = 0; i < stride; i += 1) {
      const value = inflated[src + i];
      const left = i >= channels ? out[y * stride + i - channels] : 0;
      const up = y > 0 ? out[(y - 1) * stride + i] : 0;
      const upLeft = y > 0 && i >= channels ? out[(y - 1) * stride + i - channels] : 0;
      let reconstructed = value;
      if (filter === 1) reconstructed = (value + left) & 255;
      else if (filter === 2) reconstructed = (value + up) & 255;
      else if (filter === 3) reconstructed = (value + Math.floor((left + up) / 2)) & 255;
      else if (filter === 4) reconstructed = (value + paeth(left, up, upLeft)) & 255;
      else if (filter !== 0) throw new Error('unsupported PNG filter ' + filter);
      out[y * stride + i] = reconstructed;
    }
    src += stride;
  }
  return { width, height, channels, data: out };
}

function parseCssColor(value) {
  const match = /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/.exec(String(value));
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}
function channelDelta(a, b) { return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2])); }
function pixelAt(png, x, y) {
  const index = (y * png.width + x) * png.channels;
  return [png.data[index], png.data[index + 1], png.data[index + 2]];
}

function analyzePixels(png, field, bgRgb, inkRgb) {
  const x0 = Math.floor(field.rect.x);
  const y0 = Math.floor(field.rect.y);
  const x1 = Math.ceil(field.rect.x + field.rect.width);
  const y1 = Math.ceil(field.rect.y + field.rect.height);
  const w = x1 - x0;
  const h = y1 - y0;
  assert.ok(x0 >= 0 && y0 >= 0 && x1 <= png.width && y1 <= png.height, 'field outside screenshot: ' + field.id);
  const rowInk = new Array(h).fill(0);
  const rowNonBg = new Array(h).fill(0);
  const colInk = new Array(w).fill(0);
  let exactInk = 0;
  let nonBg = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const p = pixelAt(png, x, y);
      const eq = p[0] === inkRgb[0] && p[1] === inkRgb[1] && p[2] === inkRgb[2];
      const differs = channelDelta(p, bgRgb) > 1;
      if (eq) { exactInk += 1; rowInk[y - y0] += 1; colInk[x - x0] += 1; }
      if (differs) { nonBg += 1; rowNonBg[y - y0] += 1; }
    }
  }
  const underlineRows = [];
  for (let i = 0; i < h; i += 1) if (rowInk[i] >= Math.max(4, Math.ceil(w * 0.80))) underlineRows.push(i);
  const underlineInk = underlineRows.reduce((sum, i) => sum + rowInk[i], 0);
  const ringMargin = 8;
  let ringNonBg = 0;
  for (let y = y0 - ringMargin; y < y1 + ringMargin; y += 1) {
    for (let x = x0 - ringMargin; x < x1 + ringMargin; x += 1) {
      if (x >= x0 && x < x1 && y >= y0 && y < y1) continue;
      if (x < 0 || y < 0 || x >= png.width || y >= png.height) continue;
      if (channelDelta(pixelAt(png, x, y), bgRgb) > 1) ringNonBg += 1;
    }
  }
  const stats = {
    id: field.id, field: field.name, theme: field.theme,
    rect: { x: x0, y: y0, width: w, height: h },
    exactInkPixels: exactInk, textInkPixels: exactInk - underlineInk, nonBgPixels: nonBg,
    nonBgRatio: Number((nonBg / (w * h)).toFixed(4)),
    underlineRows, underlineInk, underlineCoverage: underlineRows.length ? Number((rowInk[underlineRows[0]] / w).toFixed(3)) : 0,
    topRowInk: rowInk[0], bottomRowInk: rowInk[h - 1], leftColInk: colInk[0], rightColInk: colInk[w - 1],
    ringMargin, ringNonBg,
  };
  assert.ok(stats.exactInkPixels >= 30, 'foreground pure ink text pixels missing: ' + JSON.stringify(stats));
  assert.equal(stats.underlineRows.length, 1, 'must have exactly one horizontal underline row: ' + JSON.stringify(stats));
  assert.ok(stats.underlineCoverage >= 0.8, 'underline must span the field width: ' + JSON.stringify(stats));
  assert.ok(stats.topRowInk < Math.ceil(w * 0.5), 'top border must be absent: ' + JSON.stringify(stats));
  assert.ok(stats.leftColInk < Math.ceil(h * 0.5), 'left border must be absent: ' + JSON.stringify(stats));
  assert.ok(stats.rightColInk < Math.ceil(h * 0.5), 'right border must be absent: ' + JSON.stringify(stats));
  assert.equal(stats.ringNonBg, 0, 'halo/focus outline pixels found outside the field box: ' + JSON.stringify(stats));
  assert.ok(stats.nonBgRatio < 0.5, 'background fill/chrome suspected: ' + JSON.stringify(stats));
  assert.ok(stats.textInkPixels >= 30, 'pure foreground text required: ' + JSON.stringify(stats));
  return stats;
}

const FIELD_PROBE_EXPRESSION = [
  '(() => {',
  '  const root = document.documentElement;',
  '  const els = [document.getElementById("ink-field"), document.getElementById("feedback-field"), document.getElementById("micro-field")];',
  '  const fields = els.map((el) => {',
  '    const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);',
  '    const ph = el.tagName === "INPUT" ? getComputedStyle(el, "::placeholder") : null;',
  '    return { name: el.getAttribute("data-e2e-field"), id: el.id, tag: el.tagName, rect: { x: r.x, y: r.y, width: r.width, height: r.height },',
  '      color: cs.color, borderTopWidth: cs.borderTopWidth, borderTopStyle: cs.borderTopStyle, borderRightWidth: cs.borderRightWidth,',
  '      borderLeftWidth: cs.borderLeftWidth, borderBottomWidth: cs.borderBottomWidth, borderBottomStyle: cs.borderBottomStyle, borderBottomColor: cs.borderBottomColor,',
  '      borderRadius: cs.borderRadius, boxShadow: cs.boxShadow, backgroundColor: cs.backgroundColor, backgroundImage: cs.backgroundImage,',
  '      outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth, outlineOffset: cs.outlineOffset, textShadow: cs.textShadow,',
  '      appearance: cs.appearance, caretColor: cs.caretColor, placeholderColor: ph ? ph.color : null,',
  '      focusVisible: el.matches(":focus-visible"), };',
  '  });',
  '  const activeField = document.activeElement ? document.activeElement.id : null;',
  '  return { theme: root.dataset.polarity, rootToken: getComputedStyle(root).getPropertyValue("--l1-spatial-ink-rgb").trim(),',
  '    bodyBg: getComputedStyle(document.body).backgroundColor, activeField, fields };',
  '})()',
].join('\n');

async function evaluate(pageCdp, expression, awaitPromise = false) {
  const result = await pageCdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
  if (result.exceptionDetails) throw new Error('page evaluation failed: ' + JSON.stringify(result.exceptionDetails));
  return result.result ? result.result.value : undefined;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const browserPath = resolveBrowser(args.browser);
  const runtimeIndex = join(root, 'runtime', 'dist', 'src', 'index.js');
  assert(existsSync(runtimeIndex), 'runtime dist missing; run npm --prefix runtime run build first');
  const runtime = await import(pathToFileURL(runtimeIndex).href);
  const { spatialInkPaletteForBackground, relativeLuminance, SPATIAL_INK_LUMINANCE_SWITCH } = runtime;
  assert.equal(typeof spatialInkPaletteForBackground, 'function');
  const themes = {
    dark: { bg: [11, 18, 32], palette: spatialInkPaletteForBackground([11, 18, 32]) },
    light: { bg: [246, 249, 253], palette: spatialInkPaletteForBackground([246, 249, 253]) },
  };
  assert.ok(themes.dark.palette && themes.light.palette);
  assert.equal(themes.dark.palette.inkHex, '#ffffff');
  assert.equal(themes.light.palette.inkHex, '#0a0a0a');

  const hostCssPath = join(root, 'native', 'win-layer1', 'assets', 'l1-host', 'host.css');
  assert(existsSync(hostCssPath), 'host.css missing: ' + hostCssPath);
  const html = fixtureHtml();
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (pathname === '/' || pathname === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(html); return;
    }
    if (pathname === '/host.css') {
      res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-store' });
      res.end(readFileSync(hostCssPath)); return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found');
  });
  await new Promise((resolveListen, rejectListen) => { server.once('error', rejectListen); server.listen(0, '127.0.0.1', resolveListen); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const pageUrl = 'http://127.0.0.1:' + address.port + '/';
  const profileDir = mkdtempSync(join(tmpdir(), 'newtype-spatial-ink-pure-line-e2e-'));
  if (args.screenshotDir) mkdirSync(args.screenshotDir, { recursive: true });
  const browserArgs = [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-default-apps',
    '--no-pings', '--remote-allow-origins=*', '--user-data-dir=' + profileDir,
    '--remote-debugging-port=0', '--window-size=1320,900', '--force-device-scale-factor=1', pageUrl,
  ];
  let browser = null;
  let browserStderr = '';
  let debugPort = 0;
  let pageCdp = null;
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
      debugPort = Number(lines[0]); return true;
    }, args.timeoutMs, 'DevToolsActivePort');
    const target = await waitForTarget(debugPort, (t) => t.type === 'page' && typeof t.url === 'string' && t.url === pageUrl, args.timeoutMs, 'spatial ink fixture page');
    pageCdp = new CdpClient(target.webSocketDebuggerUrl);
    await pageCdp.connect();
    await pageCdp.send('Page.enable');
    await pageCdp.send('Runtime.enable');
    await pageCdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await pageCdp.send('Page.reload', { ignoreCache: true });
    await waitFor(async () => (await evaluate(pageCdp, 'document.readyState')) === 'complete'
      && (await evaluate(pageCdp, 'document.querySelectorAll("[data-e2e-field]").length >= 3')), args.timeoutMs, 'spatial ink fixture loaded');
    const versionInfo = await pageCdp.send('Browser.getVersion', {});
    const browserProduct = versionInfo && typeof versionInfo.product === 'string' ? versionInfo.product : 'unknown';
    if (!browserProduct.includes('Edg/159.')) throw new Error('real Edge 159 required, got browser product: ' + browserProduct);
    await evaluate(pageCdp, 'document.fonts && document.fonts.ready ? document.fonts.ready.then(() => "fonts-ready") : "no-fonts"', true);

    const pixelRecords = [];
    const screenshots = [];
    const themeRecords = {};
    for (const theme of ['dark', 'light']) {
      const pair = themes[theme];
      assert.ok(pair.palette);
      const setThemeExpression = '(() => {'
        + ' const root = document.documentElement;'
        + ' if (document.activeElement && document.activeElement.blur) document.activeElement.blur();'
        + ' root.dataset.polarity = ' + JSON.stringify(theme) + ';'
        + ' root.style.setProperty("--host-bg-rgb", ' + JSON.stringify(pair.bg.join(', ')) + ');'
        + ' root.style.setProperty("--l1-ink-rgb", ' + JSON.stringify(theme === 'dark' ? '242, 247, 255' : '22, 28, 38') + ');'
        + ' root.style.setProperty("--l1-apca-ink-rgb", ' + JSON.stringify(theme === 'dark' ? '245, 245, 245' : '20, 20, 20') + ');'
        + ' document.body.style.backgroundColor = ' + JSON.stringify('rgb(' + pair.bg.join(', ') + ')') + ';'
        + ' return { rootToken: getComputedStyle(root).getPropertyValue("--l1-spatial-ink-rgb").trim(), bodyBg: getComputedStyle(document.body).backgroundColor, theme: root.dataset.polarity };'
        + '})()';
      const themeSet = await evaluate(pageCdp, setThemeExpression);
      assert.equal(themeSet.theme, theme);
      assert.equal(themeSet.rootToken.replace(/\s+/g, ' '), pair.palette.inkRgb.join(', '));
      assert.equal(channelDelta(parseCssColor(themeSet.bodyBg), pair.bg), 0);
      themeRecords[theme] = { backgroundRgb: pair.bg, expectedInkRgb: pair.palette.inkRgb, expectedInkHex: pair.palette.inkHex, rootToken: themeSet.rootToken,
        backgroundLuminance: pair.palette.backgroundLuminance, threshold: SPATIAL_INK_LUMINANCE_SWITCH, contrastRatio: pair.palette.contrastRatio,
        oklchOk: pair.palette.contrast && pair.palette.contrast.ok };

      for (const focus of [
        { id: 'feedback-field', name: 'feedback-input' },
        { id: 'micro-field', name: 'micro-input' },
      ]) {
        const focusExpr = '(async () => {'
          + ' const el = document.getElementById(' + JSON.stringify(focus.id) + ');'
          + ' if (document.activeElement && document.activeElement.blur) document.activeElement.blur();'
          + ' el.focus({ preventScroll: true });'
          + ' await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));'
          + ' return { activeId: document.activeElement ? document.activeElement.id : null, focusVisible: el.matches(":focus-visible") };'
          + '})()';
        const focused = await evaluate(pageCdp, focusExpr, true);
        assert.equal(focused.activeId, focus.id);
        assert.equal(focused.focusVisible, true, 'text input focus must match :focus-visible to make this a real focus-chrome check');
        const probe = await evaluate(pageCdp, FIELD_PROBE_EXPRESSION);
        assert.equal(probe.theme, theme);
        assert.equal(probe.activeField, focus.id);
        assert.equal(probe.fields.length, 3);
        for (const field of probe.fields) {
          field.theme = theme;
          assert.equal(field.borderTopWidth, '0px', field.id + ' border-top present');
          assert.equal(field.borderRightWidth, '0px', field.id + ' border-right present');
          assert.equal(field.borderLeftWidth, '0px', field.id + ' border-left present');
          assert.equal(field.borderBottomWidth, '1px', field.id + ' must have single bottom hairline');
          assert.equal(field.borderBottomStyle, 'solid', field.id + ' hairline style');
          assert.equal(field.borderRadius, '0px', field.id + ' border radius');
          assert.equal(field.boxShadow, 'none', field.id + ' box shadow');
          assert.equal(field.backgroundColor, 'rgba(0, 0, 0, 0)', field.id + ' background must be transparent');
          assert.equal(field.backgroundImage, 'none', field.id + ' background image');
          assert.equal(field.outlineStyle, 'none', field.id + ' outline style');
          assert.equal(field.outlineWidth, '0px', field.id + ' outline width');
          assert.equal(field.textShadow, 'none', field.id + ' text shadow halo');
          const fg = parseCssColor(field.color);
          const underline = parseCssColor(field.borderBottomColor);
          assert.deepEqual(fg, pair.palette.inkRgb, field.id + ' fg polarity');
          assert.deepEqual(underline, pair.palette.inkRgb, field.id + ' underline polarity');
          if (field.tag === 'INPUT') assert.equal(field.appearance, 'none', field.id + ' native input appearance remains');
          assert.equal(field.focusVisible, field.id === focus.id, field.id + ' :focus-visible state');
        }
        const shot = await pageCdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
        const png = decodePng(Buffer.from(shot.data, 'base64'));
        assert.equal(png.width, 1280);
        assert.equal(png.height, 800);
        const perField = [];
        for (const field of probe.fields) {
          const stats = analyzePixels(png, field, pair.bg, pair.palette.inkRgb);
          perField.push(stats);
        }
        let screenshotPath = null;
        if (args.screenshotDir) {
          const suffix = focus.name === 'micro-input' ? theme : theme + '-feedback-focus';
          screenshotPath = join(args.screenshotDir, 'spatial-ink-pure-' + suffix + '.png');
          writeFileSync(screenshotPath, Buffer.from(shot.data, 'base64'));
          screenshots.push(screenshotPath);
        }
        pixelRecords.push({ theme, focus: focus.name, activeField: focused.activeId, focusVisible: focused.focusVisible, screenshot: screenshotPath, fields: perField });
      }
    }

    // Audit correction: emulate forced-colors and verify the second @media block's
    // explicit outline/box-shadow suppression beats the first block's 2px Highlight ring.
    await pageCdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: 'active' }] });
    const forcedFocus = await evaluate(pageCdp, '(async () => {'
      + ' const el = document.getElementById("feedback-field"); if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); el.focus({ preventScroll: true });'
      + ' await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));'
      + ' return el.matches(":focus-visible"); })()', true);
    assert.equal(forcedFocus, true, 'forced-colors focus-visible must be active');
    const forcedProbe = await evaluate(pageCdp, FIELD_PROBE_EXPRESSION);
    for (const field of forcedProbe.fields) {
      assert.equal(field.outlineStyle, 'none', 'forced-colors outlineStyle for ' + field.id);
      assert.equal(field.outlineWidth, '0px', 'forced-colors outlineWidth for ' + field.id);
      assert.equal(field.outlineOffset, '0px', 'forced-colors outlineOffset for ' + field.id);
      assert.equal(field.boxShadow, 'none', 'forced-colors boxShadow for ' + field.id);
    }
    const forcedColorsCheck = {
      focusVisible: forcedFocus,
      fields: forcedProbe.fields.map((field) => ({ id: field.id, outlineStyle: field.outlineStyle, outlineWidth: field.outlineWidth, outlineOffset: field.outlineOffset, boxShadow: field.boxShadow })),
    };
    await pageCdp.send('Emulation.setEmulatedMedia', { features: [] });

    summary = {
      ok: true, mode: 'headless-edge', browser: browserPath, browserProduct,
      threshold: SPATIAL_INK_LUMINANCE_SWITCH,
      themes: themeRecords,
      fields: ['spatial-ink', 'feedback-input', 'micro-input'],
      pixelRecords,
      screenshots: screenshots.map((path) => ({ path, bytes: readFileSync(path).length })),
      forcedColorsCheck,
      checks: {
        darkPureWhite: themes.dark.palette.inkHex === '#ffffff', lightPureNearBlack: themes.light.palette.inkHex === '#0a0a0a',
        foregroundContrastDark: themes.dark.palette.contrastRatio, foregroundContrastLight: themes.light.palette.contrastRatio,
        screenshotsDecoded: pixelRecords.length,
        fieldsPixelVerified: pixelRecords.reduce((sum, record) => sum + record.fields.length, 0),
        everyFieldOneUnderline: pixelRecords.every((record) => record.fields.every((field) => field.underlineRows.length === 1)),
        everyFieldNoRingPixels: pixelRecords.every((record) => record.fields.every((field) => field.ringNonBg === 0)),
      },
    };
  } catch (error) {
    failure = error;
  } finally {
    if (pageCdp) pageCdp.close();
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
      for (let attempt = 0; attempt < 80 && existsSync(profileDir); attempt += 1) {
        try { rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* retried */ }
        if (existsSync(profileDir)) await sleep(250);
      }
      profileRemoved = !existsSync(profileDir);
    }
    cleanup = { browserExited, profileRemoved, tempKept: args.keepTemp, serverClosed };
    if (summary) summary.cleanup = cleanup;
  }

  console.log('cleanup: ' + JSON.stringify(cleanup));
  if (summary) console.log('SPATIAL_INK_PURE_LINE_E2E_RESULT=' + JSON.stringify(summary));
  if (failure) throw failure;
  assert.equal(cleanup.browserExited, true, 'browser must exit');
  assert.equal(cleanup.serverClosed, true, 'fixture HTTP server must close');
  if (!args.keepTemp) assert.equal(cleanup.profileRemoved, true, 'temporary Edge profile must be removed');
}

main().catch((error) => {
  console.error('SPATIAL_INK_PURE_LINE_E2E_FAILED: ' + (error && error.stack ? error.stack : error));
  process.exitCode = 1;
});
