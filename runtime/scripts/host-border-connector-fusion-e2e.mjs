#!/usr/bin/env node
/**
 * Real Edge 159 headless E2E for #374 host-border → connector visual fusion.
 * Samples a bordered input/button, a borderless text line, a semi-transparent
 * alpha chain and a gradient background through the actual DOM helper, renders
 * the solved OKLCH connectors + zero-chrome content slots, and verifies six
 * hard gates (system border, focus, latency, host style, content chrome, contrast).
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url)); const root = resolve(here, '..', '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function parseArgs(argv) { const a = { timeoutMs: 45000, keepTemp: false }; for (let i = 0; i < argv.length; i++) { const x = argv[i]; if (x === '--browser') a.browser = argv[++i] || ''; else if (x.startsWith('--browser=')) a.browser = x.slice(10); else if (x === '--timeout-ms') a.timeoutMs = Number(argv[++i]); else if (x === '--keep-temp') a.keepTemp = true; else throw new Error('unknown argument: ' + x); } return a; }
function resolveBrowser(explicit) { if (explicit) { if (!existsSync(explicit)) throw new Error('browser not found: ' + explicit); return explicit; } for (const c of [process.env.WEB_MV3_E2E_BROWSER, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe']) if (c && existsSync(c)) return c; throw new Error('no Edge browser found'); }
class CdpClient { constructor(url) { this.url = url; this.ws = null; this.nextId = 0; this.pending = new Map(); } connect() { return new Promise((ok, bad) => { const ws = new WebSocket(this.url); this.ws = ws; ws.onopen = () => ok(); ws.onerror = () => bad(new Error('CDP open error')); ws.onmessage = (e) => { const m = JSON.parse(String(e.data)); if (typeof m.id !== 'number') return; const p = this.pending.get(m.id); if (!p) return; this.pending.delete(m.id); if (m.error) p.reject(new Error('CDP ' + p.method + ': ' + JSON.stringify(m.error))); else p.resolve(m.result); }; ws.onclose = () => { for (const p of this.pending.values()) p.reject(new Error('CDP closed')); this.pending.clear(); }; }); } send(method, params = {}) { const id = ++this.nextId; return new Promise((ok, bad) => { this.pending.set(id, { method, resolve: ok, reject: bad }); this.ws.send(JSON.stringify({ id, method, params })); }); } close() { try { this.ws && this.ws.close(); } catch { /* ignore */ } } }
async function waitFor(fn, ms, label) { const end = Date.now() + ms; let err = null; for (;;) { try { const v = await fn(); if (v) return v; } catch (e) { err = e; } if (Date.now() > end) throw new Error('timeout waiting for ' + label + (err ? ': ' + err.message : '')); await sleep(100); } }
async function targets(port) { try { const r = await fetch('http://127.0.0.1:' + port + '/json/list'); return r.ok ? await r.json() : []; } catch { return []; } }
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; } }
function fixtureHtml() { return [
'<!doctype html><html><head><meta charset="utf-8"><title>Host Connector Fusion E2E</title>',
'<style>',
'html,body{margin:0;padding:0;background-color:transparent;color:rgb(17,24,39);font-family:Arial,sans-serif}',
'#stage{position:relative;width:1200px;height:820px;background-color:transparent}',
'#bordered-input{position:absolute;left:40px;top:20px;width:260px;height:48px;box-sizing:border-box;border-style:solid;border-width:2px 4px 6px 12px;border-color:rgb(37,99,235) rgba(16,185,129,0.5) rgb(220,38,38) rgba(0,0,0,0);border-radius:12px 25px 5px 16px;background-color:rgb(248,250,252);font:16px/24px Arial;padding:4px 11px}',
'#bordered-button{position:absolute;left:40px;top:86px;width:180px;height:44px;box-sizing:border-box;border-style:solid;border-width:2px 10px 2px 2px;border-color:rgb(15,23,42);border-radius:22px;background-color:rgb(225,235,255);font:16px/24px Arial;padding:8px 14px}',
'#alpha-grand{position:absolute;left:420px;top:20px;width:500px;height:180px;background-color:rgb(0,128,255)}',
'#alpha-parent{position:absolute;left:20px;top:20px;width:360px;height:130px;background-color:rgba(255,255,255,0.5)}',
'#alpha-target{position:absolute;left:40px;top:30px;width:300px;height:70px;background-color:rgba(0,0,0,0)}',
'#gradient-parent{position:absolute;left:420px;top:210px;width:400px;height:120px;background-color:rgba(0,0,0,0);background-image:linear-gradient(90deg, rgb(15,23,42) 0%, rgb(30,41,59) 100%)}',
'#gradient-child{position:absolute;left:20px;top:10px;width:300px;height:70px;background-color:rgba(0,0,0,0);color:rgb(20,20,20);font:16px/24px Arial}',
'#plain{position:absolute;left:40px;top:520px;width:330px;margin:0;padding:0;border:0;background-color:transparent;color:rgb(17,24,39);font:16px/24px Arial}',
'#focus-probe{position:fixed;left:1000px;top:700px;width:180px;height:28px;box-sizing:border-box}',
'#connector-layer,#connector-content-layer{position:absolute;left:0;top:0;width:1200px;height:820px;margin:0;padding:0;border:0;border-radius:0;box-shadow:none;background-color:transparent;background-image:none;outline:none;pointer-events:none}',
'</style><script type="importmap">{"imports":{"perfect-freehand":"/vendor/perfect-freehand.mjs"}}<\/script></head><body>',
'<div id="stage">',
'<input id="bordered-input" value="Ship it">',
'<button id="bordered-button" type="button">Save</button>',
'<div id="alpha-grand"><div id="alpha-parent"><div id="alpha-target">alpha target</div></div></div>',
'<div id="gradient-parent"><div id="gradient-child">gradient child</div></div>',
'<p id="plain">Plain text line one that is long enough to wrap into another physical line for the baseline sampled anchor.</p>',
'<input id="focus-probe" value="focus stays here">',
'</div>',
'<div id="connector-layer"></div><div id="connector-content-layer"></div>',
'<script type="module">import("/src/host-border-connector-fusion.js").then(async (fusion) => { const connector = await import("/src/web-mv3/connector-primitive.js"); window.__ntFusion = fusion; window.__ntConnectorSvgMarkup = connector.connectorSvgMarkup; window.__ntFusionReady = true; }).catch((error) => { window.__ntFusionError = String(error && error.stack || error); }); <\/script>',
'</body></html>',
].join('\n'); }

async function main() {
  const args = parseArgs(process.argv.slice(2)); const browserPath = resolveBrowser(args.browser);
  const distRoot = join(root, 'runtime', 'dist', 'src');
  for (const name of ['host-border-connector-fusion.js', 'host-border-style-sampler.js', 'web-mv3/connector-primitive.js']) assert(existsSync(join(distRoot, name)), 'missing compiled module ' + name);
  const server = http.createServer((req, res) => {
    const p = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (p === '/' || p === '/index.html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(fixtureHtml()); return; }
    if (p === '/vendor/perfect-freehand.mjs') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' }); res.end(readFileSync(join(root, 'node_modules', 'perfect-freehand', 'dist', 'esm', 'index.mjs'))); return; }
    if (p.startsWith('/src/')) { const rel = decodeURIComponent(p.slice(5)); if (rel.includes('..')) { res.writeHead(404); res.end(); return; } const file = join(distRoot, rel); if (existsSync(file)) { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' }); res.end(readFileSync(file)); return; } }
    res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found');
  });
  await new Promise((ok, bad) => { server.once('error', bad); server.listen(0, '127.0.0.1', ok); });
  const pageUrl = 'http://127.0.0.1:' + server.address().port + '/';
  const profileDir = mkdtempSync(join(tmpdir(), 'newtype-host-connector-fusion-e2e-'));
  const bArgs = ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--user-data-dir=' + profileDir, '--remote-debugging-port=0', '--disable-extensions', '--window-size=1280,900', pageUrl];
  let browser = null; let stderr = ''; let port = 0; const clients = []; let summary = null; let failure = null; let cleanup = null; let product = 'unknown';
  try {
    browser = spawn(browserPath, bArgs, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }); browser.stderr.on('data', (c) => { stderr += c.toString(); if (stderr.length > 16000) stderr = stderr.slice(-16000); });
    const portFile = join(profileDir, 'DevToolsActivePort');
    await waitFor(() => { if (browser.exitCode !== null) throw new Error('browser exited: ' + stderr.slice(-1000)); if (!existsSync(portFile)) return false; const lines = readFileSync(portFile, 'utf8').trim().split(/\r?\n/); if (lines.length < 2 || !/^[0-9]+$/.test(lines[0])) return false; port = Number(lines[0]); return true; }, args.timeoutMs, 'DevToolsActivePort');
    const pageT = await waitFor(async () => (await targets(port)).find((t) => t.type === 'page' && t.url.startsWith('http://127.0.0.1:')) || null, args.timeoutMs, 'page target');
    const page = new CdpClient(pageT.webSocketDebuggerUrl); await page.connect(); clients.push(page);
    try { const v = await page.send('Browser.getVersion', {}); if (v && typeof v.product === 'string') product = v.product; } catch { /* ignore */ }
    assert(product.includes('Edg/159.'), 'real Edge 159 required: ' + product);
    const evaluate = async (expression) => { const r = await page.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error('page eval failed: ' + JSON.stringify(r.exceptionDetails)); return r.result ? r.result.value : undefined; };
    try { await waitFor(async () => (await evaluate('window.__ntFusionReady === true')) === true, args.timeoutMs, 'fusion module load'); } catch (e) { const importError = await evaluate('window.__ntFusionError || "(no captured import error)"'); throw new Error(e.message + ' :: ' + importError); }
    try { await page.send('Page.bringToFront', {}); } catch { /* all targets are headless page */ }
    const setup = await evaluate('JSON.stringify((() => { const f = document.getElementById("focus-probe"); f.focus(); f.setSelectionRange(2, 5); const b = document.getElementById("stage"); window.__ntMutationRecords = []; window.__ntObserver = new MutationObserver((records) => { window.__ntMutationRecords.push(...records.map((r) => ({ type: r.type, attribute: r.attributeName || null, target: r.target && r.target.id || null }))); }); window.__ntObserver.observe(b, { subtree: true, childList: true, attributes: true, characterData: true }); return JSON.stringify({ activeId: document.activeElement && document.activeElement.id, start: f.selectionStart, end: f.selectionEnd }); })())');
    const setupValue = JSON.parse(JSON.parse(setup)); if (setupValue.activeId !== 'focus-probe') console.log('focus setup diagnostic: ' + setup);
    assert.equal(setupValue.activeId, 'focus-probe');
    const resultRaw = await evaluate('JSON.stringify((() => { const p = window.__ntFusion.planHostConnectorFusion; const out = {}; const specs = [ ["borderedInput", "bordered-input", { target: { kind: "rect", rect: { x: 420, y: 24, width: 220, height: 40 } }, anchorEdge: "right", path: "elbow", stroke: { style: "dashed", width: 2.5, opacity: 0.9 }, marker: { start: "dot", end: "arrow" }, content: "Bordered input note" }], ["borderedButton", "bordered-button", { target: { kind: "rect", rect: { x: 420, y: 88, width: 220, height: 40 } }, anchorEdge: "right", path: "elbow", stroke: { style: "solid", width: 2 }, marker: { end: "arrow" }, content: "Bordered button note" }], ["plainText", "plain", { target: { kind: "point", x: 600, y: 600 }, path: "bezier", stroke: { style: "dotted", width: 2 }, marker: { start: "dot", end: "open-arrow" }, content: "Text line note" }], ["alphaTarget", "alpha-target", { target: { kind: "rect", rect: { x: 790, y: 50, width: 200, height: 50 } }, anchorEdge: "right", path: "elbow", stroke: { style: "dashed", width: 2 }, marker: { end: "arrow" }, content: "Alpha composite note" }], ["gradientChild", "gradient-child", { target: { kind: "rect", rect: { x: 790, y: 220, width: 200, height: 50 } }, anchorEdge: "right", path: "elbow", stroke: { style: "dotted", width: 2 }, marker: { end: "arrow" }, content: "Gradient note" }] ]; const layer = document.getElementById("connector-layer"); const contentLayer = document.getElementById("connector-content-layer"); layer.textContent = ""; contentLayer.textContent = ""; for (const [name, id, opts] of specs) { let r; try { r = p(document.getElementById(id), opts); } catch (error) { out[name] = { error: String(error && error.message || error) }; continue; } if (!r) { out[name] = null; continue; } const holder = document.createElement("div"); holder.innerHTML = window.__ntConnectorSvgMarkup(r.connector); const svg = holder.firstElementChild; if (svg) layer.appendChild(svg); const content = r.connector.content; const c = document.createElement("div"); for (const [k, v] of Object.entries(content.attributes)) c.setAttribute(k, v); c.textContent = content.text; c.style.cssText = content.styleText; contentLayer.appendChild(c); out[name] = r; } const obs = window.__ntObserver; obs.disconnect(); return JSON.stringify({ ok: true, out, mutationRecords: window.__ntMutationRecords, chrome: (() => { const all = [layer, contentLayer, ...layer.querySelectorAll("*"), ...contentLayer.querySelectorAll("*")]; const offenders = []; for (const el of all) { const cs = getComputedStyle(el); const widths = [cs.borderTopWidth, cs.borderRightWidth, cs.borderBottomWidth, cs.borderLeftWidth].map(parseFloat); if (widths.some((w) => w !== 0) || cs.boxShadow !== "none" || cs.backgroundImage !== "none" || (cs.backgroundColor !== "rgba(0, 0, 0, 0)" && cs.backgroundColor !== "transparent") || cs.outlineStyle !== "none" || cs.borderRadius !== "0px" || cs.filter !== "none") offenders.push({ tag: el.tagName, id: el.id || null, border: widths, shadow: cs.boxShadow, bg: cs.backgroundColor, bgImage: cs.backgroundImage, radius: cs.borderRadius }); } return { offenders: offenders.length, examples: offenders.slice(0, 4), interactiveInContent: contentLayer.querySelectorAll("button,a[href],input,textarea,select,[role=button],[role=link]").length, dialogCount: document.querySelectorAll("dialog,[role=dialog],[role=alertdialog]").length }; })(), focusAfter: (() => { const f = document.getElementById("focus-probe"); return { activeId: document.activeElement && document.activeElement.id, start: f.selectionStart, end: f.selectionEnd }; })() }); })())');
    const data = JSON.parse(JSON.parse(resultRaw)); assert.equal(data.ok, true);
    const caseErrors = Object.fromEntries(Object.entries(data.out || {}).filter(([, v]) => v && v.error).map(([k, v]) => [k, v.error])); if (Object.keys(caseErrors).length) console.log('case errors: ' + JSON.stringify(caseErrors));
    const res = data.out; assert.ok(res.borderedInput && res.borderedButton && res.plainText && res.alphaTarget && res.gradientChild);
    assert.equal(data.mutationRecords.length, 0); assert.equal(data.chrome.offenders, 0); assert.equal(data.chrome.interactiveInContent, 0); assert.equal(data.chrome.dialogCount, 0);
    assert.deepEqual(data.focusAfter, { activeId: 'focus-probe', start: 2, end: 5 });
    for (const name of Object.keys(res)) { const r = res[name]; assert.equal(r.gates.allPassed, true, name); for (const g of windowGateNames) assert.equal(r.gates[g], true, name + ':' + g); assert.equal(r.connector.chrome.border, 0); assert.equal(r.connector.content.style.border, 0); assert.equal(r.connector.stroke.colorSource, 'oklch-auto'); assert.equal(r.connector.marker.color, r.connector.stroke.color); assert.ok(r.latency.totalMs <= 50, name + ' latency ' + r.latency.totalMs); assert.ok(r.connector.content.styleText.includes('color:' + r.connector.stroke.color)); }
    assert.equal(res.borderedInput.anchorInput.kind, 'rect-edge'); assert.equal(res.borderedInput.anchorInput.edge, 'right');
    assert.equal(res.borderedInput.connector.anchor.point.x, 300); assert.equal(res.borderedInput.connector.anchor.point.y, 44);
    assert.equal(res.borderedButton.anchorInput.kind, 'rect-edge'); assert.equal(res.borderedButton.connector.anchor.point.x, 220);
    assert.equal(res.plainText.anchorInput.kind, 'text-baseline'); assert.equal(res.plainText.connector.anchor.kind, 'text-baseline');
    assert.ok(res.plainText.connector.anchor.point.y > 520 && res.plainText.connector.anchor.point.y < 600);
    assert.equal(res.alphaTarget.sample.background.kind, 'composited'); assert.equal(res.gradientChild.sample.background.kind, 'gradient-fallback');
    assert.notEqual(res.alphaTarget.connector.stroke.color, res.gradientChild.connector.stroke.color);
    const times = Object.fromEntries(Object.entries(res).map(([k, v]) => [k, v.latency.totalMs]));
    const maxTotal = Math.max(...Object.values(times));
    console.log('host-connector-fusion E2E: all cases PASS');
    console.log('cases: ' + JSON.stringify(Object.fromEntries(Object.entries(res).map(([k, v]) => [k, { anchor: v.connector.anchor.kind, stroke: v.connector.stroke.color, colorSource: v.connector.stroke.colorSource, contrast: v.contrast.ok, contrastSampleCount: v.contrast.sampleCount, marker: v.connector.marker.color, latencyMs: v.latency.totalMs, gates: v.gates }]))));
    console.log('chrome: ' + JSON.stringify(data.chrome) + ' mutationRecords=' + data.mutationRecords.length + ' maxLatencyMs=' + maxTotal);
    summary = { ok: true, browser: browserPath, browserProduct: product, pageUrl, cases: res, chrome: data.chrome, mutationRecords: data.mutationRecords, focusAfter: data.focusAfter, timing: { totalByCase: times, maxTotalMs: maxTotal, budgetMs: 50 } };
  } catch (e) { failure = e; } finally {
    for (const c of clients) c.close();
    let browserExited = !browser || !pidAlive(browser.pid); if (browser && !browserExited) { spawnSync('taskkill', ['/PID', String(browser.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); const end = Date.now() + 6000; while (Date.now() < end && pidAlive(browser.pid)) await sleep(100); browserExited = !pidAlive(browser.pid); }
    await sleep(250); await new Promise((r) => { const t = setTimeout(r, 1500); server.close(() => { clearTimeout(t); r(); }); if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); });
    let profileRemoved = false; if (!args.keepTemp) { for (let i = 0; i < 20 && existsSync(profileDir); i++) { try { rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {} if (existsSync(profileDir)) await sleep(250); } profileRemoved = !existsSync(profileDir); }
    cleanup = { browserExited, profileRemoved, tempKept: args.keepTemp, serverClosed: !server.listening }; if (summary) summary.cleanup = cleanup;
  }
  console.log('cleanup: ' + JSON.stringify(cleanup));
  if (summary) console.log('HOST_CONNECTOR_FUSION_E2E_RESULT=' + JSON.stringify(summary));
  if (failure) throw failure; assert.equal(cleanup.browserExited, true); if (!args.keepTemp) assert.equal(cleanup.profileRemoved, true); assert.equal(cleanup.serverClosed, true);
}
const windowGateNames = ['noSystemBorder', 'zeroFocusHijack', 'zeroExtraLatency', 'noHostDomStylePollution', 'zeroChromeContent', 'highContrastAuto'];
main().catch((e) => { console.error('HOST_CONNECTOR_FUSION_E2E_FAILED: ' + (e && e.stack ? e.stack : String(e))); process.exitCode = 1; });
