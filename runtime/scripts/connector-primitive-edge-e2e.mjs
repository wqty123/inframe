#!/usr/bin/env node
/**
 * Lightweight real Edge 159 headless verification for the declarative
 * connector/annotation primitive (#374).
 *
 * Plans five independent parameter combinations: straight edge extension,
 * dashed OKLCH-adaptive bezier, dotted orthogonal elbow, bracket via elbow and
 * perfect-freehand brush. The fixture focuses an input before mounting; after
 * mounting it verifies zero border / box-shadow / background chrome on every
 * connector element and that focus/selection did not move.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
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
    process.env.CONNECTOR_E2E_BROWSER,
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
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) { lastError = error; }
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

function parseArgs(argv) {
  const args = { timeoutMs: 45000, browser: null, screenshot: null, keepTemp: false };
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i];
    if (value === '--browser') args.browser = argv[++i];
    else if (value === '--screenshot') args.screenshot = argv[++i];
    else if (value === '--timeout-ms') args.timeoutMs = Number(argv[++i]);
    else if (value === '--keep-temp') args.keepTemp = true;
    else if (value === '--help') { console.log('Usage: node runtime/scripts/connector-primitive-edge-e2e.mjs [--browser <path>] [--screenshot <png>] [--timeout-ms <n>] [--keep-temp]'); process.exit(0); }
    else throw new Error('unknown argument: ' + value);
  }
  if (!Number.isFinite(args.timeoutMs) || args.timeoutMs < 1000) throw new Error('invalid --timeout-ms');
  return args;
}

function makeBlock(ref, rect, text) {
  return { ref, selector: '#' + ref, tagName: 'p', text, rect, visible: true };
}

function makeSnapshot(block) {
  return {
    kind: 'snapshot', protocol: 'newtype.web-mv3', version: 1,
    tabId: 7, documentKey: 'web:7:connector-primitive-edge-e2e',
    url: 'https://example.test/connector-primitive-edge-e2e',
    title: 'Connector primitive Edge E2E', epoch: 1,
    viewport: { width: 1200, height: 1000 }, scrollX: 0, scrollY: 0,
    blocks: [block],
  };
}

function buildCases(api) {
  const b1 = makeBlock('w1', { x: 70, y: 60, width: 230, height: 70 }, 'Straight edge extension');
  const b2 = makeBlock('w2', { x: 70, y: 230, width: 300, height: 52 }, 'Dashed curve');
  const b3 = makeBlock('w3', { x: 70, y: 420, width: 240, height: 70 }, 'Elbow');
  const b4 = makeBlock('w4', { x: 100, y: 580, width: 300, height: 70 }, 'Bracket');
  const b5 = makeBlock('w5', { x: 70, y: 820, width: 240, height: 60 }, 'Brush');

  const place = (block, size, preferredEdges) => {
    const placement = api.planWebMv3OcclusionPlacement(makeSnapshot(block), block.ref, size, { preferredEdges });
    assert.ok(placement, 'placement missing for ' + block.ref);
    assert.equal(placement.ok, true, 'placement must be zero-occlusion for ' + block.ref);
    assert.equal(placement.overlapArea, 0);
    return placement;
  };
  const p1 = place(b1, { width: 250, height: 44 }, ['right']);
  const p2 = place(b2, { width: 250, height: 44 }, ['right']);
  const p3 = place(b3, { width: 240, height: 44 }, ['bottom']);
  const p5 = place(b5, { width: 260, height: 44 }, ['right']);
  for (const [index, placement] of [p1, p2, p3, p5].entries()) {
    assert.equal(api.occlusionOverlapArea(placement.rect, [b1, b2, b3, b5][index].rect), 0, 'no placement overlap');
  }

  const cases = [
    {
      name: 'straight-edge',
      purpose: 'anchor rect-edge + straight edge extension + solid stroke + arrow marker + content slot',
      plan: api.planConnector({
        anchor: { kind: 'rect-edge', rect: b1.rect, edge: 'top', align: 'center' },
        target: { kind: 'placement', placement: p1, edge: 'left', align: 'center' },
        path: 'straight',
        stroke: { style: 'solid', width: 2.5, color: '#7c3aed' },
        marker: { end: 'arrow', size: 10 },
        content: 'Straight edge extension',
      }),
    },
    {
      name: 'dashed-bezier',
      purpose: 'text-baseline + bezier bend + dashed stroke + OKLCH adaptive colour + dot/open-arrow',
      plan: api.planConnector({
        anchor: { kind: 'text-baseline', rect: b2.rect, align: 'start', baselineRatio: 0.8 },
        target: { kind: 'placement', placement: p2, edge: 'left', align: 'center' },
        path: { kind: 'bezier', bend: -32 },
        stroke: { style: 'dashed', width: 2.5, background: [15, 23, 42] },
        marker: { start: 'dot', end: 'open-arrow', size: 9 },
        content: { text: 'Dashed curve - OKLCH auto', textColor: '#f8fafc' },
      }),
    },
    {
      name: 'dotted-elbow',
      purpose: 'rect-edge right + vertical-first rounded elbow + dotted stroke + diamond/bar markers',
      plan: api.planConnector({
        anchor: { kind: 'rect-edge', rect: b3.rect, edge: 'right', align: 'center' },
        target: { kind: 'placement', placement: p3, edge: 'top', align: 'center' },
        path: { kind: 'elbow', orientation: 'vertical-first', cornerRadius: 12 },
        stroke: { style: 'dotted', width: 3, color: '#0ea5e9' },
        marker: { start: 'diamond', end: 'bar', size: 9 },
        content: 'Dotted elbow',
      }),
    },
    {
      name: 'bracket-elbow',
      purpose: 'edge extension + multiple padding-row via waypoints (bracket) + rounded elbow + solid stroke + bar',
      plan: api.planConnector({
        anchor: { kind: 'rect-edge', rect: b4.rect, edge: 'right', align: 'center', offset: 12 },
        target: { kind: 'rect', rect: { x: 880, y: 640, width: 220, height: 44 }, edge: 'left', align: 'center' },
        path: {
          kind: 'elbow', cornerRadius: 5,
          via: [
            { from: 'anchor', dx: 0, dy: -48 },
            { from: 'anchor', dx: 16, dy: -48 },
            { from: 'anchor', dx: 16, dy: 54 },
            { from: 'anchor', dx: 0, dy: 54 },
          ],
        },
        stroke: { style: 'solid', width: 2.5, color: '#be123c' },
        marker: { end: 'bar', size: 9 },
        content: 'Bracket callout via elbow via[]',
      }),
    },
    {
      name: 'brush-bezier',
      purpose: 'text-baseline + bezier bend + solid perfect-freehand brush + gradient OKLCH adaptive colour',
      plan: api.planConnector({
        anchor: { kind: 'text-baseline', rect: b5.rect, align: 'start', baselineRatio: 0.8 },
        target: { kind: 'placement', placement: p5, edge: 'left', align: 'center' },
        path: { kind: 'bezier', bend: -30 },
        stroke: {
          style: 'solid', width: 7,
          brush: { thinning: 0, smoothing: 0.4, streamline: 0.4 },
          background: { kind: 'gradient', stops: [{ rgb: [10, 18, 32] }, { rgb: [30, 20, 48] }] },
        },
        content: { text: 'perfect-freehand brush', textColor: '#f8fafc' },
      }),
    },
  ];

  for (const item of cases) {
    assert.equal(item.plan.protocol, api.CONNECTOR_PRIMITIVE_PROTOCOL);
    assert.equal(item.plan.chrome.border, 0);
    assert.equal(item.plan.chrome.background, 'transparent');
    assert.equal(item.plan.chrome.boxShadow, 'none');
    assert.equal(item.plan.content.style.border, 0);
    assert.equal(item.plan.content.style.background, 'transparent');
  }
  assert.deepEqual([...new Set(cases.map((c) => c.plan.path.kind))].sort(), ['bezier', 'elbow', 'straight']);
  assert.deepEqual([...new Set(cases.map((c) => c.plan.stroke.style))].sort(), ['dashed', 'dotted', 'solid']);
  assert.ok(cases.some((c) => c.plan.stroke.colorSource === 'oklch-auto'));
  assert.ok(cases.some((c) => c.plan.stroke.render === 'perfect-freehand'));
  assert.ok(cases.some((c) => c.plan.marker.items.some((m) => m.role === 'start')));
  assert.ok(cases.some((c) => c.plan.marker.items.some((m) => m.role === 'end')));
  return cases;
}

function escapeHtml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function escapeAttr(value) {
  return escapeHtml(value).replace(/"/g, '&quot;');
}

function paintCaseMarkup(item) {
  const plan = item.plan;
  const pathKind = escapeAttr(plan.path.kind);
  if (plan.stroke.render === 'perfect-freehand') {
    return '<path data-connector-path="' + pathKind + '" data-connector-render="perfect-freehand" '
      + 'data-ink-renderer="perfect-freehand" d="' + escapeAttr(plan.stroke.d) + '" fill="' + escapeAttr(plan.stroke.color)
      + '" stroke="none" opacity="' + plan.stroke.opacity + '"></path>';
  }
  const dash = plan.stroke.dashArray
    ? ' stroke-dasharray="' + plan.stroke.dashArray.map((v) => Math.round(v * 100) / 100).join(' ') + '"'
    : '';
  return '<path data-connector-path="' + pathKind + '" data-connector-render="vector" d="'
    + escapeAttr(plan.stroke.centerlineD) + '" fill="none" stroke="' + escapeAttr(plan.stroke.color)
    + '" stroke-width="' + plan.stroke.width + '" stroke-linecap="' + plan.stroke.lineCap + '"'
    + dash + ' opacity="' + plan.stroke.opacity + '"></path>';
}

function buildPageHtml(cases) {
  const groups = cases.map((item) => {
    const markers = item.plan.marker.items.map((m) => '<path data-connector-marker="' + m.role + ':' + m.kind
      + '" d="' + escapeAttr(m.d) + '" fill="' + escapeAttr(m.fill) + '" stroke="' + escapeAttr(m.stroke)
      + '" stroke-width="' + m.strokeWidth + '" stroke-linecap="' + m.strokeLineCap + '"></path>').join('');
    return '<g data-connector-case="' + escapeAttr(item.name) + '">' + paintCaseMarkup(item) + markers + '</g>';
  }).join('\n');
  const contents = cases.map((item) => {
    const attrs = Object.entries(item.plan.content.attributes)
      .map(([key, value]) => key + '="' + escapeAttr(value) + '"').join(' ');
    return '<div data-connector-case="' + escapeAttr(item.name) + '" ' + attrs
      + ' style="' + escapeAttr(item.plan.content.styleText) + '">' + escapeHtml(item.plan.content.text) + '</div>';
  }).join('\n');
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    '<title>Connector primitive - Edge 159 check</title>',
    '<style>',
    'html,body{margin:0;padding:0;overflow:hidden;background:#f1f5f9;color:#111827;font:14px/1.4 Arial,sans-serif;width:1200px;height:1000px}',
    '.dark-backdrop{position:absolute;left:0;width:1200px;background:#0f172a;border:0;box-shadow:none}',
    '#connector-layer{position:absolute;left:0;top:0;width:1200px;height:1000px;border:0;background:transparent;box-shadow:none;outline:none;pointer-events:none}',
    '#connector-content-layer{position:absolute;left:0;top:0;width:1200px;height:1000px;border:0;background:transparent;box-shadow:none;outline:none;pointer-events:none}',
    '#focus-probe{position:fixed;left:1010px;top:8px;width:160px;height:26px;z-index:999;border:1px solid #64748b;background:#ffffff;color:#111827;font:14px Arial,sans-serif}',
    '</style></head><body>',
    '<div class="dark-backdrop" data-fixture-backdrop="dashed-bezier" style="top:200px;height:175px"></div>',
    '<div class="dark-backdrop" data-fixture-backdrop="brush-bezier" style="top:810px;height:135px"></div>',
    '<input id="focus-probe" autocomplete="off" value="focus-stays-here" />',
    '<svg id="connector-layer" width="1200" height="1000" viewBox="0 0 1200 1000" aria-hidden="true"></svg>',
    '<div id="connector-content-layer"></div>',
    '<script>window.__connectorPathMarkup = ' + JSON.stringify(groups) + '; window.__connectorContentMarkup = ' + JSON.stringify(contents) + ';</script>',
    '</body></html>',
  ].join('\n');
}

function buildPlanSummary(cases, browserProduct, mode) {
  return {
    ok: true, mode, browserProduct, caseCount: cases.length,
    cases: cases.map((item) => ({
      name: item.name, purpose: item.purpose, pathKind: item.plan.path.kind,
      strokeStyle: item.plan.stroke.style, strokeWidth: item.plan.stroke.width,
      color: item.plan.stroke.color, colorSource: item.plan.stroke.colorSource,
      contrastOk: item.plan.stroke.contrast ? item.plan.stroke.contrast.ok : null,
      render: item.plan.stroke.render, paint: item.plan.stroke.paint,
      pathD: item.plan.stroke.centerlineD, markerKinds: item.plan.marker.items.map((m) => m.role + ':' + m.kind),
      contentZeroChrome: item.plan.content.style.border === 0 && item.plan.content.style.background === 'transparent'
        && item.plan.content.style.boxShadow === 'none',
      contentText: item.plan.content.text,
      targetKind: item.plan.target.kind, targetPlacementOk: item.plan.target.placementOk,
    })),
  };
}

async function evaluate(pageCdp, expression, awaitPromise = false) {
  const result = await pageCdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
  if (result.exceptionDetails) throw new Error('page evaluation failed: ' + JSON.stringify(result.exceptionDetails));
  return result.result ? result.result.value : undefined;
}

function stateExpression() {
  return [
    '(() => {',
    '  const layer = document.getElementById("connector-layer");',
    '  const contentLayer = document.getElementById("connector-content-layer");',
    '  const all = [...layer.querySelectorAll("*"), ...contentLayer.querySelectorAll("*")];',
    '  const offenders = [];',
    '  for (const el of all) {',
    '    const cs = getComputedStyle(el);',
    '    const widths = [cs.borderTopWidth, cs.borderRightWidth, cs.borderBottomWidth, cs.borderLeftWidth].map(parseFloat);',
    '    if (widths.some((w) => w !== 0) || cs.boxShadow !== "none" || cs.backgroundImage !== "none"',
    '      || (cs.backgroundColor !== "rgba(0, 0, 0, 0)" && cs.backgroundColor !== "transparent")',
    '      || cs.outlineStyle !== "none" || cs.borderRadius !== "0px" || cs.filter !== "none") {',
    '      const owner = el.closest ? el.closest("[data-connector-case]") : null;',
    '      offenders.push({ tag: el.tagName, owner: owner ? owner.getAttribute("data-connector-case") : null, border: widths,',
    '        boxShadow: cs.boxShadow, backgroundColor: cs.backgroundColor, backgroundImage: cs.backgroundImage,',
    '        outlineStyle: cs.outlineStyle, borderRadius: cs.borderRadius, filter: cs.filter });',
    '    }',
    '  }',
    '  const caseStates = [...layer.querySelectorAll("g[data-connector-case]")].map((g) => {',
    '    const path = g.querySelector("path[data-connector-path]");',
    '    const markers = [...g.querySelectorAll("path[data-connector-marker]")];',
    '    const pcs = path ? getComputedStyle(path) : null;',
    '    return { name: g.getAttribute("data-connector-case"), pathKind: path ? path.getAttribute("data-connector-path") : null,',
    '      d: path ? path.getAttribute("d") : null, length: path ? path.getTotalLength() : 0,',
    '      mainBBox: path ? (() => { const b = path.getBBox(); return [b.x, b.y, b.width, b.height]; })() : null,',
    '      pathFill: pcs ? pcs.fill : null, pathStroke: pcs ? pcs.stroke : null, dash: pcs ? pcs.strokeDasharray : null,',
    '      render: path ? path.getAttribute("data-connector-render") : null, markerCount: markers.length,',
    '      markerKinds: markers.map((m) => m.getAttribute("data-connector-marker")),',
    '      markerInfo: markers.map((m) => { const mcs = getComputedStyle(m); const bb = m.getBBox(); const mr = m.getBoundingClientRect(); return { kind: m.getAttribute("data-connector-marker"), tag: m.tagName, ns: m.namespaceURI, d: m.getAttribute("d"), display: mcs.display, visibility: mcs.visibility, opacity: mcs.opacity, fillOpacity: mcs.fillOpacity, strokeOpacity: mcs.strokeOpacity, fill: mcs.fill, stroke: mcs.stroke, bbox: [bb.x, bb.y, bb.width, bb.height], clientRect: [mr.x, mr.y, mr.width, mr.height], length: m.getTotalLength(), outer: m.outerHTML, parent: m.parentNode ? m.parentNode.tagName : null }; }),',
    '      groupBorder: getComputedStyle(g).borderTopWidth };',
    '  });',
    '  const contentStates = [...contentLayer.querySelectorAll("[data-newtype-connector-content]")].map((el) => {',
    '    const cs = getComputedStyle(el); const rect = el.getClientRects()[0] || null;',
    '    return { caseName: el.getAttribute("data-connector-case"), text: el.textContent,',
    '      attribute: el.getAttribute("data-newtype-connector-content"), ariaHidden: el.getAttribute("aria-hidden"),',
    '      border: cs.borderTopWidth, borderRight: cs.borderRightWidth, borderBottom: cs.borderBottomWidth, borderLeft: cs.borderLeftWidth,',
    '      boxShadow: cs.boxShadow, backgroundColor: cs.backgroundColor, backgroundImage: cs.backgroundImage,',
    '      outlineStyle: cs.outlineStyle, borderRadius: cs.borderRadius, pointerEvents: cs.pointerEvents,',
    '      rect: rect ? { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) } : null };',
    '  });',
    '  const ls = getComputedStyle(layer); const cls = getComputedStyle(contentLayer);',
    '  const probe = document.getElementById("focus-probe");',
    '  return {',
    '    caseStates, contentStates, chromeOffenders: offenders,',
    '    layer: { border: ls.borderWidth, boxShadow: ls.boxShadow, backgroundColor: ls.backgroundColor, backgroundImage: ls.backgroundImage, outlineStyle: ls.outlineStyle, filter: ls.filter },',
    '    contentLayer: { border: cls.borderWidth, boxShadow: cls.boxShadow, backgroundColor: cls.backgroundColor, backgroundImage: cls.backgroundImage, outlineStyle: cls.outlineStyle, filter: cls.filter },',
    '    forbiddenEls: layer.querySelectorAll("rect,filter,foreignObject,image").length + contentLayer.querySelectorAll("rect,filter,foreignObject,image").length,',
    '    interactiveInContent: contentLayer.querySelectorAll("input,button,textarea,select,a[href],[tabindex]").length,',
    '    dialogs: document.querySelectorAll("dialog,[role=dialog],[aria-modal=true]").length,',
    '    activeId: document.activeElement ? document.activeElement.id : null,',
    '    selection: { start: probe.selectionStart, end: probe.selectionEnd },',
    '    probeStillFocused: document.activeElement === probe,',
    '    scroll: { x: window.scrollX, y: window.scrollY },',
    '  };',
    '})()',
  ].join('\n');
}

const FOCUS_MOUNT_EXPRESSION = [
  '(async () => {',
  '  const probe = document.getElementById("focus-probe");',
  '  probe.focus();',
  '  probe.setSelectionRange(2, 5);',
  '  const before = { activeId: document.activeElement ? document.activeElement.id : null, start: probe.selectionStart, end: probe.selectionEnd };',
  '  document.getElementById("connector-layer").innerHTML = window.__connectorPathMarkup;',
  '  document.getElementById("connector-content-layer").innerHTML = window.__connectorContentMarkup;',
  '  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));',
  '  await new Promise((resolve) => setTimeout(resolve, 40));',
  '  const after = { activeId: document.activeElement ? document.activeElement.id : null, start: probe.selectionStart, end: probe.selectionEnd };',
  '  return { before, after };',
  '})()',
].join('\n');

function isTransparent(color) { return color === 'rgba(0, 0, 0, 0)' || color === 'transparent'; }

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const browserPath = resolveBrowser(args.browser);
  const modulePath = join(root, 'dist', 'src', 'web-mv3', 'index.js');
  assert(existsSync(modulePath), 'runtime dist missing; run npm --prefix runtime run build first');
  const api = await import(pathToFileURL(modulePath).href);
  const { planConnector, planWebMv3OcclusionPlacement, occlusionOverlapArea, CONNECTOR_PRIMITIVE_PROTOCOL, connectorSvgMarkup } = api;
  assert(typeof planConnector === 'function' && typeof planWebMv3OcclusionPlacement === 'function');
  assert(typeof connectorSvgMarkup === 'function');
  const cases = buildCases({ planConnector, planWebMv3OcclusionPlacement, occlusionOverlapArea, CONNECTOR_PRIMITIVE_PROTOCOL });
  for (const item of cases) {
    const markup = connectorSvgMarkup(item.plan);
    assert.ok(markup.startsWith('<svg ') && markup.includes('data-connector-path='));
    assert.ok(!markup.includes('<rect') && !markup.includes('<filter'));
  }
  const pageHtml = buildPageHtml(cases);

  const fixtureServer = http.createServer((req, res) => {
    if (req.url === '/' || req.url.startsWith('/?')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(pageHtml);
    } else {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    }
  });
  await new Promise((resolveListen, rejectListen) => {
    fixtureServer.once('error', rejectListen);
    fixtureServer.listen(0, '127.0.0.1', resolveListen);
  });
  const fixtureAddress = fixtureServer.address();
  assert.ok(fixtureAddress && typeof fixtureAddress !== 'string');
  const pageUrl = 'http://127.0.0.1:' + fixtureAddress.port + '/';
  const profileDir = mkdtempSync(join(tmpdir(), 'newtype-connector-primitive-edge-e2e-'));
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

    const target = await waitForTarget(debugPort, (t) => t.type === 'page' && typeof t.url === 'string' && t.url === pageUrl, args.timeoutMs, 'connector Edge page target');
    pageCdp = new CdpClient(target.webSocketDebuggerUrl);
    await pageCdp.connect();
    await pageCdp.send('Page.enable');
    await pageCdp.send('Runtime.enable');
    await pageCdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
    await pageCdp.send('Page.reload', { ignoreCache: true });
    await waitFor(async () => (await evaluate(pageCdp, 'document.readyState')) === 'complete', args.timeoutMs, 'connector fixture page load');
    const versionInfo = await pageCdp.send('Browser.getVersion', {});
    const browserProduct = versionInfo && typeof versionInfo.product === 'string' ? versionInfo.product : 'unknown';
    if (!browserProduct.includes('Edg/159.')) throw new Error('real Edge 159 required, got browser product: ' + browserProduct);

    const focusMount = await evaluate(pageCdp, FOCUS_MOUNT_EXPRESSION, true);
    assert.deepEqual(focusMount.before, { activeId: 'focus-probe', start: 2, end: 5 });
    assert.deepEqual(focusMount.after, focusMount.before, 'mounting connector DOM must not steal focus or selection');

    const state = await evaluate(pageCdp, stateExpression(), false);
    assert.equal(state.dialogs, 0, 'connector primitive must not create dialog chrome');
    assert.equal(state.forbiddenEls, 0, 'connector layer must contain only paths (no rect/filter/image)');
    assert.equal(state.interactiveInContent, 0, 'content slot must contain no focusable elements');
    assert.equal(state.chromeOffenders.length, 0, 'zero border/box-shadow/background chrome violated: ' + JSON.stringify(state.chromeOffenders.slice(0, 3)));
    assert.equal(state.probeStillFocused, true, 'focus probe lost focus after connector render');
    assert.equal(state.activeId, 'focus-probe');
    assert.deepEqual(state.selection, { start: 2, end: 5 });
    assert.ok(isTransparent(state.layer.backgroundColor));
    assert.equal(state.layer.boxShadow, 'none');
    assert.equal(state.layer.outlineStyle, 'none');
    assert.equal(state.layer.border, '0px');
    assert.equal(state.layer.backgroundImage, 'none');
    assert.ok(isTransparent(state.contentLayer.backgroundColor));
    assert.equal(state.contentLayer.boxShadow, 'none');
    assert.equal(state.contentLayer.border, '0px');

    assert.equal(state.caseStates.length, cases.length);
    assert.equal(state.contentStates.length, cases.length);
    const byName = new Map(state.caseStates.map((s) => [s.name, s]));
    const contentByName = new Map(state.contentStates.map((s) => [s.caseName, s]));
    for (const item of cases) {
      const got = byName.get(item.name);
      assert.ok(got, 'missing rendered case ' + item.name);
      assert.equal(got.pathKind, item.plan.path.kind);
      assert.equal(got.d, item.plan.stroke.render === 'perfect-freehand' ? item.plan.stroke.d : item.plan.stroke.centerlineD);
      assert.ok(got.length > 25, 'rendered connector path too short: ' + item.name + ' ' + got.length);
      assert.equal(got.render, item.plan.stroke.render);
      assert.deepEqual(got.markerKinds, item.plan.marker.items.map((m) => m.role + ':' + m.kind));
      assert.equal(got.markerInfo.length, item.plan.marker.items.length);
      for (const marker of got.markerInfo) {
        assert.equal(marker.parent, 'g', 'marker path must be a direct group child: ' + JSON.stringify(marker));
        assert.ok(marker.length > 0, 'marker must have path geometry: ' + marker.kind);
        assert.ok(marker.bbox[2] + marker.bbox[3] > 0, 'marker must actually render with a non-empty bbox: ' + JSON.stringify(marker));
      }
      assert.equal(got.groupBorder, '0px');
      if (item.plan.stroke.render === 'perfect-freehand') {
        assert.equal(got.pathFill, item.plan.stroke.color);
        assert.equal(got.pathStroke, 'none');
        assert.equal(got.dash, 'none');
      } else {
        assert.equal(got.pathFill, 'none');
        assert.notEqual(got.pathStroke, 'none');
        assert.notEqual(got.pathStroke, '');
        if (item.plan.stroke.style === 'solid') assert.equal(got.dash, 'none');
        else assert.notEqual(got.dash, 'none', 'dash pattern missing for ' + item.name);
      }
      const content = contentByName.get(item.name);
      assert.ok(content, 'missing rendered content ' + item.name);
      assert.equal(content.text, item.plan.content.text);
      assert.equal(content.attribute, '1');
      assert.equal(content.ariaHidden, 'true');
      assert.equal(content.border, '0px');
      assert.equal(content.borderRight, '0px');
      assert.equal(content.borderBottom, '0px');
      assert.equal(content.borderLeft, '0px');
      assert.equal(content.boxShadow, 'none');
      assert.ok(isTransparent(content.backgroundColor));
      assert.equal(content.backgroundImage, 'none');
      assert.equal(content.outlineStyle, 'none');
      assert.equal(content.borderRadius, '0px');
      assert.equal(content.pointerEvents, 'none');
      assert.deepEqual(content.rect, item.plan.content.rect, 'content slot may occupy target landing rect only');
    }

    if (args.screenshot) {
      const shot = await pageCdp.send('Page.captureScreenshot', { format: 'png' });
      const screenshotPath = resolve(args.screenshot);
      writeFileSync(screenshotPath, Buffer.from(shot.data, 'base64'));
      summary = { ...buildPlanSummary(cases, browserProduct, 'headless-edge'), screenshot: screenshotPath };
    } else {
      summary = buildPlanSummary(cases, browserProduct, 'headless-edge');
    }
    summary.browser = browserPath;
    summary.focus = { before: focusMount.before, after: focusMount.after, stillFocused: state.probeStillFocused };
    summary.chrome = { chromeOffenders: state.chromeOffenders.length, forbiddenEls: state.forbiddenEls, dialogs: state.dialogs, interactiveInContent: state.interactiveInContent };
    summary.render = { cases: state.caseStates.length, contentSlots: state.contentStates.length, pathKinds: [...new Set(state.caseStates.map((s) => s.pathKind))].sort(), strokeStyles: [...new Set(cases.map((c) => c.plan.stroke.style))].sort() };
    summary.rendered = state.caseStates;
    summary.contents = state.contentStates;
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
    cleanup = { browserExited, profileRemoved, tempKept: args.keepTemp, fixtureServerClosed };
    if (summary) summary.cleanup = cleanup;
  }

  console.log('cleanup: ' + JSON.stringify(cleanup));
  if (summary) console.log('CONNECTOR_PRIMITIVE_EDGE_E2E_RESULT=' + JSON.stringify(summary));
  if (failure) throw failure;
  assert.equal(cleanup.browserExited, true, 'browser must exit');
  assert.equal(cleanup.fixtureServerClosed, true, 'fixture HTTP server must be closed');
  if (!args.keepTemp) assert.equal(cleanup.profileRemoved, true, 'temporary Edge profile must be removed');
}

main().catch((error) => {
  console.error('CONNECTOR_PRIMITIVE_EDGE_E2E_FAILED: ' + (error && error.stack ? error.stack : error));
  process.exitCode = 1;
});
