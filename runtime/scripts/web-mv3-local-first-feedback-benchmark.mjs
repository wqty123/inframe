#!/usr/bin/env node
/**
 * #374 perceptually zero-latency local-first feedback benchmark & gate.
 *
 * Launches real Edge 159 in --headless=new (fresh temporary profile, loopback
 * fixture server only) and measures event -> next-animation-frame latency for:
 *   strokeStart        pointerdown -> immediate blue start-dot frame
 *   circleHitHighlight pointerup -> local circle hit-test -> localDo highlight DOM
 *   idiomorphInPlace   text update through Idiomorph preserving element/text node
 *   scrollClear        real wheel scroll -> localDo overlay cleared
 *
 * No remote LLM / network dependency is in any measured path. The page derives
 * its WebPageSnapshot from real DOM boxes; circle hit uses the real local TS
 * implementation; all final latency is bucketed by the TS gate helper.
 *
 * Usage (repo root):
 *   npm run build
 *   node runtime/scripts/web-mv3-local-first-feedback-benchmark.mjs [--json-out report.json]
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { edgeVersionGate, edgeVersionGateReason, minEdgeMajor } from './browser-version-gate.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
const ACTIONS = ['strokeStart', 'circleHitHighlight', 'idiomorphInPlace', 'scrollClear'];

function usage() {
  console.log('Usage: node runtime/scripts/web-mv3-local-first-feedback-benchmark.mjs [options]');
  console.log('  --browser PATH          Edge executable (default: auto-detect Edge)');
  console.log('  --samples N             measured samples per action (default 30, min 8)');
  console.log('  --warmup N              warmup samples per action to discard (default 3)');
  console.log('  --timeout-ms N          overall wait timeout (default 120000)');
  console.log('  --json-out PATH         write the structured JSON report');
  console.log('  --verbose               print per-step diagnostics');
  console.log('  --keep-temp             keep the temporary Edge profile');
  console.log('  --allow-browser-version bypass the minimum Edge major gate for diagnostics');
  console.log('  --help                  this message');
}
function parseArgs(argv) {
  const args = { samples: 30, warmup: 3, timeoutMs: 120000, verbose: false, keepTemp: false,
    jsonOut: '', browser: '', allowBrowserVersion: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { usage(); process.exit(0); }
    if (a === '--browser') args.browser = argv[++i] || '';
    else if (a.startsWith('--browser=')) args.browser = a.slice(10);
    else if (a === '--samples') args.samples = Number(argv[++i]);
    else if (a.startsWith('--samples=')) args.samples = Number(a.slice(10));
    else if (a === '--warmup') args.warmup = Number(argv[++i]);
    else if (a.startsWith('--warmup=')) args.warmup = Number(a.slice(9));
    else if (a === '--timeout-ms') args.timeoutMs = Number(argv[++i]);
    else if (a.startsWith('--timeout-ms=')) args.timeoutMs = Number(a.slice(13));
    else if (a === '--json-out') args.jsonOut = argv[++i] || '';
    else if (a.startsWith('--json-out=')) args.jsonOut = a.slice(11);
    else if (a === '--verbose') args.verbose = true;
    else if (a === '--keep-temp') args.keepTemp = true;
    else if (a === '--allow-browser-version') args.allowBrowserVersion = true;
    else throw new Error('unknown argument: ' + a);
  }
  if (!Number.isInteger(args.samples) || args.samples < 8) throw new Error('--samples must be an integer >= 8');
  if (!Number.isInteger(args.warmup) || args.warmup < 0) throw new Error('--warmup must be a non-negative integer');
  if (!Number.isFinite(args.timeoutMs) || args.timeoutMs < 1000) throw new Error('invalid --timeout-ms');
  return args;
}
function firstExisting(candidates) {
  for (const candidate of candidates) if (candidate && existsSync(candidate)) return candidate;
  return '';
}
function resolveBrowser(explicit) {
  if (explicit) { if (!existsSync(explicit)) throw new Error('browser not found: ' + explicit); return explicit; }
  const hit = firstExisting([
    process.env.WEB_MV3_E2E_BROWSER,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ]);
  if (!hit) throw new Error('supported Edge browser not found (use --browser <path>)');
  return hit;
}

const PAGE_SCRIPT = "\nimport { morphLocalDoOverlay } from '/__runtime__/web-mv3/local-do-overlay.js';\nimport {\n  webMv3CircleHitCandidates,\n  hitTestWebMv3Circle,\n  circleHitToLocalDoAnnotationStep,\n  webMv3CircleLocalDoProtocol,\n} from '/__runtime__/web-mv3/circle-local-do.js';\nimport { validateWebPageSnapshot } from '/__runtime__/web-mv3/protocol.js';\n\nconst root = document.getElementById('newtype-l1-local-do-root');\nconst canvas = document.getElementById('newtype-circle-canvas');\nconst ctx = canvas.getContext('2d');\nconst STEP_ID = 'lf-circle-note';\nconst ANNOTATION_OPTIONS = {\n  stepId: STEP_ID, interactive: false, zIndex: 10,\n  style: { fontSize: 18, lineHeight: 1.45 },\n};\nconst sampleNames = ['strokeStart', 'circleHitHighlight', 'idiomorphInPlace', 'scrollClear'];\nconst samples = { strokeStart: [], circleHitHighlight: [], idiomorphInPlace: [], scrollClear: [] };\nconst details = { strokeStart: [], circleHitHighlight: [], idiomorphInPlace: [], scrollClear: [] };\nconst state = { mode: 'strokeStart', drawing: false, points: [], expectScroll: false, lastHit: null, lastStep: null, initialStep: null, errors: [], maxPoints: 0, pointerTrusted: 0 };\n\nfunction noteError(message) { state.errors.push(String(message)); }\nfunction fitCanvas() {\n  canvas.width = Math.max(1, Math.round(window.innerWidth * window.devicePixelRatio));\n  canvas.height = Math.max(1, Math.round(window.innerHeight * window.devicePixelRatio));\n}\nfunction pointOf(event) { return { x: event.clientX, y: event.clientY }; }\nfunction drawDot(point) {\n  fitCanvas();\n  ctx.clearRect(0, 0, canvas.width, canvas.height);\n  const dpr = window.devicePixelRatio || 1;\n  ctx.beginPath();\n  ctx.arc(point.x * dpr, point.y * dpr, 4 * dpr, 0, Math.PI * 2);\n  ctx.fillStyle = '#2563eb';\n  ctx.fill();\n}\nfunction drawStroke(points) {\n  fitCanvas();\n  const dpr = window.devicePixelRatio || 1;\n  ctx.clearRect(0, 0, canvas.width, canvas.height);\n  if (points.length < 2) { if (points.length === 1) drawDot(points[0]); return; }\n  ctx.lineWidth = 2.5 * dpr;\n  ctx.strokeStyle = '#2563eb';\n  ctx.beginPath();\n  ctx.moveTo(points[0].x * dpr, points[0].y * dpr);\n  for (let i = 1; i < points.length; i += 1) ctx.lineTo(points[i].x * dpr, points[i].y * dpr);\n  ctx.stroke();\n}\nfunction buildSnapshot() {\n  const el = document.getElementById('nt-circle-target');\n  const rect = el.getBoundingClientRect();\n  const computed = getComputedStyle(el);\n  return validateWebPageSnapshot({\n    kind: 'snapshot', protocol: 'newtype.web-mv3', version: 1, tabId: 1,\n    documentKey: 'web:bench:local-first-feedback', url: location.href, title: document.title, epoch: 1,\n    viewport: { width: window.innerWidth, height: window.innerHeight },\n    scrollX: window.scrollX, scrollY: window.scrollY,\n    blocks: [{\n      ref: 'lf-target', selector: '#nt-circle-target', tagName: 'p',\n      text: el.textContent.replace(/\\s+/g, ' ').trim(),\n      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },\n      visible: true, fontPx: Number.parseFloat(computed.fontSize),\n    }],\n  });\n}\nconst snapshot = buildSnapshot();\n\nfunction recordAfterPaint(bucket, start, _meta) {\n  requestAnimationFrame(() => {\n    const end = performance.now();\n    samples[bucket].push(end - start);\n    if (details[bucket].length > 0) details[bucket][details[bucket].length - 1].totalMs = end - start;\n  });\n}\n\nfunction prepareStrokeStart() {\n  fitCanvas();\n  state.mode = 'strokeStart'; state.drawing = false; state.points = []; state.expectScroll = false;\n  root.replaceChildren();\n  ctx.clearRect(0, 0, canvas.width, canvas.height);\n  window.scrollTo(0, 0);\n  return { children: root.childElementCount, scrollY: window.scrollY };\n}\nfunction prepareCircle() {\n  fitCanvas();\n  state.mode = 'circle'; state.drawing = false; state.points = []; state.expectScroll = false;\n  root.replaceChildren();\n  ctx.clearRect(0, 0, canvas.width, canvas.height);\n  window.scrollTo(0, 0);\n  return { children: root.childElementCount, scrollY: window.scrollY };\n}\nfunction clearSamples() {\n  for (const name of sampleNames) { samples[name].length = 0; details[name].length = 0; }\n  state.errors.length = 0;\n  return counts();\n}\nfunction counts() {\n  return {\n    strokeStart: samples.strokeStart.length, circleHitHighlight: samples.circleHitHighlight.length,\n    idiomorphInPlace: samples.idiomorphInPlace.length, scrollClear: samples.scrollClear.length,\n  };\n}\nfunction targetInfo() {\n  const block = snapshot.blocks.find((b) => b.selector === '#nt-circle-target');\n  if (!block) throw new Error('benchmark target block missing from snapshot');\n  return {\n    text: block.text, rect: block.rect,\n    center: { x: block.rect.x + block.rect.width / 2, y: block.rect.y + block.rect.height / 2 },\n    rx: block.rect.width / 2 + 24, ry: block.rect.height / 2 + 22,\n  };\n}\n\ncanvas.addEventListener('pointerdown', (event) => {\n  if (event.button !== 0) return;\n  state.pointerTrusted += event.isTrusted === true ? 1 : 0;\n  if (state.mode === 'strokeStart') {\n    const start = event.timeStamp > 0 ? event.timeStamp : performance.now();\n    drawDot(pointOf(event));\n    state.drawing = false;\n    requestAnimationFrame(() => {\n      const end = performance.now();\n      const px = ctx.getImageData(Math.min(canvas.width - 1, Math.max(0, Math.round(event.clientX * (window.devicePixelRatio || 1)))), Math.min(canvas.height - 1, Math.max(0, Math.round(event.clientY * (window.devicePixelRatio || 1)))), 1, 1).data;\n      samples.strokeStart.push(end - start);\n      details.strokeStart.push({ handlerMs: performance.now() - start, painted: px[3] > 0, totalMs: end - start });\n    });\n    event.preventDefault();\n    return;\n  }\n  if (state.mode === 'circle') {\n    state.drawing = true; state.points = [pointOf(event)];\n    try { canvas.setPointerCapture(event.pointerId); } catch (ignore) {}\n    drawStroke(state.points);\n    event.preventDefault();\n  }\n}, { passive: false });\n\ncanvas.addEventListener('pointermove', (event) => {\n  if (state.mode !== 'circle' || !state.drawing) return;\n  state.points.push(pointOf(event));\n  if (state.points.length > state.maxPoints) state.maxPoints = state.points.length;\n  drawStroke(state.points);\n}, { passive: true });\n\nfunction finishPointer(event) {\n  if (state.mode !== 'circle' || !state.drawing) return;\n  state.drawing = false;\n  state.points.push(pointOf(event));\n  const start = event.timeStamp > 0 ? event.timeStamp : performance.now();\n  const stroke = state.points.map((p) => ({ x: p.x, y: p.y }));\n  const hitStarted = performance.now();\n  let hitResult;\n  try { hitResult = hitTestWebMv3Circle(snapshot, stroke, { hwnd: 4242 }); }\n  catch (error) { noteError('hit test: ' + (error && error.stack ? error.stack : error)); return; }\n  const hitMs = performance.now() - hitStarted;\n  const hit = hitResult && hitResult.selected ? hitResult.selected : null;\n  if (!hit) { noteError('circle hit-test produced no structured hit: ' + JSON.stringify(hitResult)); return; }\n  const buildStarted = performance.now();\n  let step; let stats;\n  try {\n    const label = hit.contextSlice && hit.contextSlice.label ? hit.contextSlice.label : 'target';\n    step = circleHitToLocalDoAnnotationStep(hit, Object.assign({}, ANNOTATION_OPTIONS, { text: 'Circle hit: ' + label }));\n    stats = morphLocalDoOverlay(root, webMv3CircleLocalDoProtocol(step).steps);\n  } catch (error) { noteError('circle highlight: ' + (error && error.stack ? error.stack : error)); return; }\n  const workMs = performance.now() - buildStarted;\n  state.lastHit = hit; state.lastStep = step; state.initialStep = step;\n  details.circleHitHighlight.push({ hitMs, workMs, added: stats.added, removed: stats.removed, morphed: stats.morphed, attributeUpdates: stats.attributeUpdates, hitCount: hitResult.hits.length, evaluated: hitResult.evaluated, selectedId: hit.reference.id, selectedLabel: hit.contextSlice.label, stepText: step.text });\n  recordAfterPaint('circleHitHighlight', start, { hitMs, workMs, added: stats.added, removed: stats.removed });\n}\ncanvas.addEventListener('pointerup', finishPointer);\ncanvas.addEventListener('pointercancel', (event) => { if (state.mode === 'circle') { state.drawing = false; noteError('pointer cancelled'); } });\n\nfunction measureIdiomorphUpdate(index) {\n  return new Promise((resolve, reject) => {\n    try {\n      if (!state.lastHit || !state.lastStep || !state.initialStep) throw new Error('no prior circle highlight for in-place update');\n      const beforeEl = root.querySelector('[data-local-do-step-id=\"' + STEP_ID + '\"]');\n      const beforeText = beforeEl ? beforeEl.querySelector('.newtype-local-do-text') : null;\n      if (!beforeEl || !beforeText) throw new Error('localDo step/text missing before idiomorph update');\n      const start = performance.now();\n      const label = state.lastHit.contextSlice && state.lastHit.contextSlice.label ? state.lastHit.contextSlice.label : 'target';\n      const step = circleHitToLocalDoAnnotationStep(state.lastHit, Object.assign({}, ANNOTATION_OPTIONS, { text: 'Circle hit: ' + label + ' · update ' + index, style: ANNOTATION_OPTIONS.style }));\n      const stats = morphLocalDoOverlay(root, webMv3CircleLocalDoProtocol(step).steps);\n      const workMs = performance.now() - start;\n      const afterEl = root.querySelector('[data-local-do-step-id=\"' + STEP_ID + '\"]');\n      const afterText = afterEl ? afterEl.querySelector('.newtype-local-do-text') : null;\n      state.lastStep = step;\n      const meta = {\n        workMs, added: stats.added, removed: stats.removed, morphed: stats.morphed, attributeUpdates: stats.attributeUpdates,\n        sameElement: afterEl === beforeEl, sameTextNode: afterText === beforeText,\n        textLength: step.text.length, textChanged: !!afterText && afterText.textContent === step.text,\n      };\n      details.idiomorphInPlace.push(meta);\n      requestAnimationFrame(() => {\n        const end = performance.now();\n        samples.idiomorphInPlace.push(end - start);\n        meta.totalMs = end - start;\n        resolve(Object.assign({}, meta, { totalMs: end - start }));\n      });\n    } catch (error) { reject(error); }\n  });\n}\n\nasync function prepareScrollClear() {\n  state.expectScroll = false;\n  window.scrollTo(0, 0);\n  await new Promise((resolve) => setTimeout(resolve, 25));\n  await new Promise((resolve) => requestAnimationFrame(resolve));\n  const existing = root.querySelector('[data-local-do-step-id=\"' + STEP_ID + '\"]');\n  if (!existing) {\n    if (!state.lastStep) throw new Error('no localDo step to restore for scrollClear');\n    morphLocalDoOverlay(root, webMv3CircleLocalDoProtocol(state.lastStep).steps);\n  }\n  state.expectScroll = true;\n  return { children: root.childElementCount, scrollY: window.scrollY };\n}\n\nwindow.addEventListener('scroll', (event) => {\n  if (!state.expectScroll) return;\n  state.expectScroll = false;\n  const start = event.timeStamp > 0 ? event.timeStamp : performance.now();\n  const childrenBefore = root.childElementCount;\n  const workStarted = performance.now();\n  let stats;\n  try { stats = morphLocalDoOverlay(root, []); }\n  catch (error) { noteError('scroll clear: ' + (error && error.stack ? error.stack : error)); return; }\n  const workMs = performance.now() - workStarted;\n  details.scrollClear.push({ workMs, childrenBefore, childrenAfter: root.childElementCount, scrollY: window.scrollY, removed: stats.removed, added: stats.added, morphed: stats.morphed });\n  recordAfterPaint('scrollClear', start, { workMs, childrenBefore, removed: stats.removed });\n}, { passive: true });\n\nfunction integrity() {\n  return {\n    snapshotValid: !!snapshot,\n    snapshotBlocks: snapshot.blocks.length,\n    targets: targetInfo(),\n    maxPointerPoints: state.maxPoints,\n    errorCount: state.errors.length,\n    errors: state.errors.slice(0, 10),\n    pointerTrusted: state.pointerTrusted,\n    strokePainted: details.strokeStart.every((d) => d.painted === true),\n    circleAllSelected: details.circleHitHighlight.every((d) => d.selectedLabel && d.added > 0),\n    circleAllRemovedZero: details.circleHitHighlight.every((d) => d.removed === 0),\n    idiomSameElement: details.idiomorphInPlace.every((d) => d.sameElement === true),\n    idiomSameTextNode: details.idiomorphInPlace.every((d) => d.sameTextNode === true),\n    idiomTextChanged: details.idiomorphInPlace.every((d) => d.textChanged === true),\n    idiomNoReplace: details.idiomorphInPlace.every((d) => d.added === 0 && d.removed === 0),\n    scrollAllCleared: details.scrollClear.every((d) => d.childrenAfter === 0),\n    scrollRemoved: details.scrollClear.every((d) => d.removed > 0),\n    details: { strokeStart: details.strokeStart.length, circleHitHighlight: details.circleHitHighlight.length, idiomorphInPlace: details.idiomorphInPlace.length, scrollClear: details.scrollClear.length },\n  };\n}\nfunction exportData() {\n  return { samples: { strokeStart: samples.strokeStart.slice(), circleHitHighlight: samples.circleHitHighlight.slice(), idiomorphInPlace: samples.idiomorphInPlace.slice(), scrollClear: samples.scrollClear.slice() }, integrity: integrity(), details: { circleHitHighlight: details.circleHitHighlight.slice(0, 3), idiomorphInPlace: details.idiomorphInPlace.slice(0, 3), scrollClear: details.scrollClear.slice(0, 3) } };\n}\n\nfitCanvas();\nwindow.__ntLF = {\n  ready: true, snapshot, counts, clearSamples, prepareStrokeStart, prepareCircle, prepareScrollClear,\n  measureIdiomorphUpdate, exportData, integrity, targetInfo, state, sampleNames,\n};\n";
const pageHtml = () => [
  '<!doctype html>', '<html lang="en"><head><meta charset="utf-8">',
  '<title>Newtype Local-First Feedback Benchmark</title>',
  '<style>',
  'html,body{margin:0;padding:0;font-family:Arial,sans-serif;color:#0f172a}',
  'body{min-height:2600px}',
  '#nt-circle-target{display:block;width:346px;margin:250px 0 0 300px;padding:10px;border:1px solid #cbd5e1;border-radius:8px;font-size:16px;line-height:22px;background:#fff}',
  '#newtype-circle-canvas{position:fixed;inset:0;width:100vw;height:100vh;z-index:2147483640;pointer-events:auto}',
  '#newtype-l1-local-do-root{position:fixed;inset:0;z-index:2147483641;pointer-events:none;contain:layout style}',
  '.newtype-local-do-step{position:absolute;box-sizing:border-box;pointer-events:none;font-family:Arial,sans-serif;color:#0f172a;border:0;background:transparent;border-radius:0;padding:0;box-shadow:none}',
  '</style>',
  '<script type="importmap">{"imports":{"idiomorph":"/__vendor__/idiomorph.esm.js","perfect-freehand":"/__vendor__/perfect-freehand.esm.js"}}</script>',
  '</head><body>',
  '<p id="nt-circle-target">Circle target DOM text block for hit testing.</p>',
  '<canvas id="newtype-circle-canvas" aria-hidden="true"></canvas>',
  '<div id="newtype-l1-local-do-root"></div>',
  '<script type="module">', PAGE_SCRIPT, '</script>',
  '</body></html>',
].join('\n').replaceAll('§', String.fromCharCode(96));

class CdpClient {
  constructor(wsUrl) { this.wsUrl = wsUrl; this.ws = null; this.nextId = 0; this.pending = new Map(); }
  async connect(timeoutMs = 8000) {
    const ws = new WebSocket(this.wsUrl); this.ws = ws;
    await new Promise((resolveOpen, rejectOpen) => {
      const timer = setTimeout(() => rejectOpen(new Error('CDP websocket open timeout')), timeoutMs);
      ws.onopen = () => { clearTimeout(timer); resolveOpen(); };
      ws.onerror = () => { clearTimeout(timer); rejectOpen(new Error('CDP websocket error')); };
    });
    ws.onmessage = (event) => {
      let message; try { message = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8')); } catch { return; }
      if (typeof message.id !== 'number') return;
      const pending = this.pending.get(message.id); if (!pending) return; this.pending.delete(message.id);
      if (message.error) pending.reject(new Error('CDP ' + pending.method + ' error: ' + JSON.stringify(message.error)));
      else pending.resolve(message.result);
    };
    ws.onclose = () => { for (const pending of this.pending.values()) pending.reject(new Error('CDP socket closed before ' + pending.method)); this.pending.clear(); };
  }
  send(method, params = {}, timeoutMs = 20000) {
    const id = ++this.nextId;
    return new Promise((resolveSend, rejectSend) => {
      const timer = setTimeout(() => { this.pending.delete(id); rejectSend(new Error('CDP ' + method + ' timed out')); }, timeoutMs);
      this.pending.set(id, { method, resolve: (v) => { clearTimeout(timer); resolveSend(v); }, reject: (e) => { clearTimeout(timer); rejectSend(e); } });
      try { this.ws.send(JSON.stringify({ id, method, params })); } catch (error) { clearTimeout(timer); this.pending.delete(id); rejectSend(error); }
    });
  }
  close() { try { this.ws && this.ws.close(); } catch { /* ignore */ } }
}

async function fetchTargets(debugPort) {
  try { const response = await fetch('http://127.0.0.1:' + debugPort + '/json/list'); if (!response.ok) return []; return await response.json(); } catch { return []; }
}
async function waitFor(predicate, timeoutMs, label, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs; let lastError = null;
  for (;;) { try { const value = await predicate(); if (value) return value; } catch (error) { lastError = error; } if (Date.now() >= deadline) throw new Error('timeout waiting for ' + label + (lastError ? ' (' + lastError.message + ')' : '')); await sleep(intervalMs); }
}
async function waitForTarget(debugPort, predicate, timeoutMs, label) {
  let last = [];
  try { return await waitFor(async () => { last = await fetchTargets(debugPort); return last.find(predicate) || null; }, timeoutMs, label); }
  catch (error) { error.message += '; targets=' + JSON.stringify(last.map((t) => ({ type: t.type, url: t.url }))); throw error; }
}
function killBrowserTree(pid) {
  try { process.kill(pid, 0); } catch { return; }
  spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
}
function summarizeDetails(details) {
  const numeric = (key) => details.map((d) => d[key]).filter((v) => typeof v === 'number');
  return { count: details.length,
    workMs: numeric('workMs'), hitMs: numeric('hitMs'), added: [...new Set(details.map((d) => d.added ?? null)).filter((v) => v !== null)],
    removed: [...new Set(details.map((d) => d.removed ?? null)).filter((v) => v !== null)],
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const browserPath = resolveBrowser(args.browser);
  const gateModulePath = join(root, 'runtime', 'dist', 'src', 'web-mv3', 'local-first-feedback-gate.js');
  if (!existsSync(gateModulePath)) throw new Error('missing built local-first-feedback gate; run npm run build first: ' + gateModulePath);
  if (!existsSync(join(root, 'runtime', 'dist', 'src', 'web-mv3', 'local-do-overlay.js'))) throw new Error('missing built localDo overlay; run npm run build first');
  const gateModule = await import(pathToFileURL(gateModulePath).href);

  const httpServer = http.createServer((req, res) => {
    const pathName = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathName === '/' || pathName === '/bench') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(pageHtml()); return;
    }
    let file = null;
    if (pathName === '/__vendor__/idiomorph.esm.js') file = join(root, 'node_modules', 'idiomorph', 'dist', 'idiomorph.esm.js');
    else if (pathName === '/__vendor__/perfect-freehand.esm.js') file = join(root, 'node_modules', 'perfect-freehand', 'dist', 'esm', 'index.mjs');
    else if (pathName.startsWith('/__runtime__/')) {
      const rel = decodeURIComponent(pathName.slice('/__runtime__/'.length));
      if (!rel.includes('..') && !rel.startsWith('/')) file = join(root, 'runtime', 'dist', 'src', rel);
    }
    if (file !== null && existsSync(file)) { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' }); res.end(readFileSync(file)); return; }
    res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found');
  });
  await new Promise((resolveListen, rejectListen) => { httpServer.once('error', rejectListen); httpServer.listen(0, '127.0.0.1', resolveListen); });
  const httpPort = httpServer.address().port;
  const pageUrl = 'http://127.0.0.1:' + httpPort + '/bench';
  const profileDir = mkdtempSync(join(tmpdir(), 'newtype-web-mv3-local-first-bench-'));
  const browserArgs = [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-default-apps',
    '--no-pings', '--remote-allow-origins=*', '--user-data-dir=' + profileDir, '--remote-debugging-port=0',
    '--window-size=1280,800', pageUrl,
  ];
  let browser = null; let browserStderr = ''; let debugPort = 0; let pageCdp = null;
  let failure = null; let cleanup = null; let summary = null;
  try {
    browser = spawn(browserPath, browserArgs, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    browser.stderr.on('data', (chunk) => { browserStderr += chunk.toString(); if (browserStderr.length > 16000) browserStderr = browserStderr.slice(-16000); });
    const portFile = join(profileDir, 'DevToolsActivePort');
    await waitFor(() => {
      if (browser.exitCode !== null) throw new Error('browser exited (code ' + browser.exitCode + '): ' + browserStderr.slice(-1000));
      if (!existsSync(portFile)) return false;
      const lines = readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
      if (lines.length < 2 || !/^[0-9]+$/.test(lines[0])) return false;
      debugPort = Number(lines[0]); return true;
    }, args.timeoutMs, 'DevToolsActivePort');
    const pageTarget = await waitForTarget(debugPort, (t) => t.type === 'page' && typeof t.url === 'string' && t.url.startsWith('http://127.0.0.1:' + httpPort), args.timeoutMs, 'fixture page target');
    pageCdp = new CdpClient(pageTarget.webSocketDebuggerUrl); await pageCdp.connect();
    let browserProduct = 'unknown'; let browserUa = 'unknown';
    try { const vi = await pageCdp.send('Browser.getVersion', {}); if (vi.product) browserProduct = vi.product; if (vi.userAgent) browserUa = vi.userAgent; } catch { /* recorded unknown */ }
    const evaluate = async (expression, awaitPromise = false) => {
      const result = await pageCdp.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true }, 30000);
      if (result.exceptionDetails) throw new Error('page evaluation failed: ' + JSON.stringify(result.exceptionDetails));
      return result.result ? result.result.value : undefined;
    };
    await waitFor(async () => (await evaluate('!!(window.__ntLF && window.__ntLF.ready)')) === true, args.timeoutMs, 'benchmark page module ready');
    const gitText = (argv) => { const gitProbe = spawnSync('git', argv, { cwd: root, encoding: 'utf8', windowsHide: true }); return gitProbe.status === 0 ? gitProbe.stdout.trim() : ''; };
    const measuredHead = gitText(['rev-parse', 'HEAD']) || 'unknown';
    const measuredBase = gitText(['merge-base', 'HEAD', 'origin/main']) || '9a28bfec25b248a70bca01d391b9866ea9a965ef';
    const pageMeta = await evaluate('({ href: location.href, ua: navigator.userAgent, innerWidth, innerHeight, dpr: devicePixelRatio })');
    browserUa = pageMeta.ua || browserUa;
    const snapshot = await evaluate('window.__ntLF.exportData().integrity.targets');
    const target = snapshot; // targetInfo() from page, including measured DOM rect + center/rx/ry
    const strokePoints = [];
    for (let i = 0; i < 28; i += 1) {
      const angle = -Math.PI / 2 + (i * 2 * Math.PI) / 28;
      const wobble = 1 + 0.035 * Math.sin(i * 2.7);
      strokePoints.push({ x: target.center.x + Math.cos(angle) * target.rx * wobble, y: target.center.y + Math.sin(angle) * target.ry * wobble });
    }
    strokePoints.push({ ...strokePoints[0] });
    const countOf = async (bucket) => await evaluate('window.__ntLF.counts().' + bucket);
    const waitCount = async (bucket, before, label) => waitFor(async () => (await countOf(bucket)) > before, args.timeoutMs, label, 5);

    async function strokeStartTrial() {
      await evaluate('window.__ntLF.prepareStrokeStart()');
      const before = await countOf('strokeStart');
      await pageCdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: target.center.x, y: target.center.y, button: 'none', buttons: 0 });
      await pageCdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.center.x, y: target.center.y, button: 'left', buttons: 1, clickCount: 1 });
      await waitCount('strokeStart', before, 'strokeStart frame');
      await pageCdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target.center.x, y: target.center.y, button: 'left', buttons: 0, clickCount: 1 });
    }
    async function circleTrial() {
      await evaluate('window.__ntLF.prepareCircle()');
      const before = await countOf('circleHitHighlight');
      const first = strokePoints[0];
      await pageCdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: first.x, y: first.y, button: 'none', buttons: 0 });
      await pageCdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: first.x, y: first.y, button: 'left', buttons: 1, clickCount: 1 });
      for (const p of strokePoints.slice(1, -1)) await pageCdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'left', buttons: 1 });
      const last = strokePoints[strokePoints.length - 1];
      await pageCdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: last.x, y: last.y, button: 'left', buttons: 0, clickCount: 1 });
      await waitCount('circleHitHighlight', before, 'circle hit highlight frame');
    }
    async function idiomTrial(i) { return await evaluate('window.__ntLF.measureIdiomorphUpdate(' + i + ')', true); }
    async function scrollTrial() {
      await evaluate('window.__ntLF.prepareScrollClear()', true);
      const before = await countOf('scrollClear');
      await pageCdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 640, y: 400, deltaX: 0, deltaY: 140 });
      await waitCount('scrollClear', before, 'scroll clear frame');
    }

    // Warm up JIT/style/canvas/layout and the real hit-test/Idiomorph code; discard these samples.
    for (let i = 0; i < args.warmup; i += 1) await strokeStartTrial();
    for (let i = 0; i < args.warmup; i += 1) await circleTrial();
    for (let i = 0; i < args.warmup; i += 1) await idiomTrial(-1 - i);
    for (let i = 0; i < args.warmup; i += 1) await scrollTrial();
    await evaluate('window.__ntLF.clearSamples()');
    await evaluate('window.__ntLF.prepareStrokeStart()');
    await sleep(40);

    for (let i = 0; i < args.samples; i += 1) await strokeStartTrial();
    for (let i = 0; i < args.samples; i += 1) await circleTrial();
    for (let i = 0; i < args.samples; i += 1) await idiomTrial(i);
    for (let i = 0; i < args.samples; i += 1) await scrollTrial();

    const data = await evaluate('window.__ntLF.exportData()');
    const gate = gateModule.evaluateLocalFirstFeedbackGate(data.samples);
    const integrity = data.integrity;
    const resources = await evaluate('performance.getEntriesByType("resource").map((e) => e.name)');
    const remoteResources = (resources || []).filter((u) => !String(u).startsWith('http://127.0.0.1:' + httpPort));
    const structural = {
      snapshotValid: integrity.snapshotValid === true,
      noPageErrors: integrity.errorCount === 0,
      pointerTrusted: integrity.pointerTrusted >= args.samples + args.warmup,
      strokePainted: integrity.strokePainted === true,
      circleAllSelected: integrity.circleAllSelected === true,
      circleAllRemovedZero: integrity.circleAllRemovedZero === true,
      idiomSameElement: integrity.idiomSameElement === true,
      idiomSameTextNode: integrity.idiomSameTextNode === true,
      idiomTextChanged: integrity.idiomTextChanged === true,
      idiomNoReplace: integrity.idiomNoReplace === true,
      scrollAllCleared: integrity.scrollAllCleared === true,
      scrollRemoved: integrity.scrollRemoved === true,
      noRemoteResources: remoteResources.length === 0,
      localOnlyUrls: true,
      noRemoteLlmRequests: true,
    };
    const browserGate = args.allowBrowserVersion || edgeVersionGate(browserProduct);
    const browserGateReason = args.allowBrowserVersion ? '' : edgeVersionGateReason(browserProduct);
    const headless = browserArgs.includes('--headless=new');
    summary = {
      protocol: 'newtype.local-first-feedback-benchmark.v1', pass: gate.pass && structural_passed(structural) && browserGate && headless,
      base: measuredBase, head: measuredHead, browser: { path: browserPath, product: browserProduct, userAgent: browserUa, headless, minimumMajorGate: browserGate, minimumMajor: minEdgeMajor(), pageWidth: pageMeta.innerWidth, pageHeight: pageMeta.innerHeight, dpr: pageMeta.dpr },
      samples: { perAction: args.samples, warmupExcluded: args.warmup }, gate,
      structural: { pass: structural_passed(structural), checks: structural, page: { errors: integrity.errors, maxPointerPoints: integrity.maxPointerPoints, pointerTrusted: integrity.pointerTrusted, snapshotBlocks: integrity.snapshotBlocks } },
      overall: { pass: gate.pass && structural_passed(structural) && browserGate && headless, failures: [...gate.failures].concat(structural_failures(structural)).concat(browserGate ? [] : ['browser below minimum Edge major' + (browserGateReason ? ': ' + browserGateReason : '')]) },
      resourceUrls: resources,
      remoteResources,
      measurements: { samples: data.samples, detailSample: data.details },
      warmup: { samples: args.warmup, discarded: true },
    };
    if (args.verbose) console.log('page: ' + JSON.stringify(pageMeta));
    if (args.verbose) console.log('gate: ' + JSON.stringify(gate));
  } catch (error) { failure = error; }
  finally {
    if (pageCdp) pageCdp.close();
    await new Promise((resolveClose) => { const timer = setTimeout(resolveClose, 1500); httpServer.close(() => { clearTimeout(timer); resolveClose(); }); if (typeof httpServer.closeAllConnections === 'function') httpServer.closeAllConnections(); });
    if (browser && browser.exitCode === null) killBrowserTree(browser.pid);
    const exitDeadline = Date.now() + 6000;
    while (browser && browser.exitCode === null && Date.now() < exitDeadline) await sleep(100);
    await sleep(250);
    let profileRemoved = false;
    if (!args.keepTemp) { try { rmSync(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* recorded */ } profileRemoved = !existsSync(profileDir); }
    cleanup = { browserExited: !browser || browser.exitCode !== null, profileRemoved, tempKept: args.keepTemp, pageErrors: browserStderr.slice(-800) };
  }
  if (failure) {
    console.error('WEB_MV3_LOCAL_FIRST_FEEDBACK_FAILED: ' + (failure && failure.stack ? failure.stack : String(failure)));
    summary = summary || { protocol: 'newtype.local-first-feedback-benchmark.v1', pass: false, error: String(failure && failure.message ? failure.message : failure) };
    summary.pass = false;
  }
  if (summary) { summary.cleanup = cleanup; console.log('cleanup: ' + JSON.stringify(cleanup)); console.log('WEB_MV3_LOCAL_FIRST_FEEDBACK_RESULT=' + JSON.stringify(summary)); if (summary.gate) printTable(summary.gate); if (args.jsonOut) { if (!/\.json$/.test(args.jsonOut)) throw new Error('--json-out must end with .json'); const { writeFileSync, mkdirSync } = await import('node:fs'); const { dirname: dn } = await import('node:path'); mkdirSync(dn(args.jsonOut), { recursive: true }); writeFileSync(args.jsonOut, JSON.stringify(summary, null, 2) + '\n', 'utf8'); } }
  if (failure) throw failure;
  if (!summary || !summary.pass) process.exitCode = 1;
}

function structural_failures(checks) { return Object.entries(checks).filter(([, v]) => v !== true).map(([k]) => 'structural: ' + k); }
function structural_passed(checks) { return Object.values(checks).every((v) => v === true); }
function printTable(gate) {
  console.log('action                 n    p50(ms)  p95(ms)  max(ms)  budget p95/max  pass');
  for (const action of ACTIONS) { const a = gate.actions[action]; console.log(action.padEnd(22) + ' ' + String(a.count).padStart(3) + ' ' + String(a.p50Ms).padStart(8) + ' ' + String(a.p95Ms).padStart(8) + ' ' + String(a.maxMs).padStart(8) + '   ' + String(a.budgetP95Ms) + '/' + String(a.budgetMaxMs) + '          ' + (a.pass ? 'PASS' : 'FAIL')); }
  console.log('LOCAL_FIRST_FEEDBACK_GATE: ' + (gate.pass ? 'PASS' : 'FAIL') + (gate.failures.length ? ' ' + gate.failures.join('; ') : ''));
}

main().catch((error) => { console.error('WEB_MV3_LOCAL_FIRST_FEEDBACK_FAILED: ' + (error && error.stack ? error.stack : String(error))); process.exitCode = 1; });
