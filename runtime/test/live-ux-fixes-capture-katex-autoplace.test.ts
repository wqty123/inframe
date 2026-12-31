import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import test from 'node:test';
import {
  DEFAULT_NEWTYPE_SETTINGS,
  NewtypeRuntime,
  NewtypeSettingsStore,
  WindowsLayer1IpcClient,
  chooseAutoPlacementRect,
  computePlacementHints,
  startLayer1McpRuntime,
  startNewtypeMcpHttpServer,
  type ObserveResult,
  type PaintOp,
  type SceneCandidate,
} from '../src/index.js';

function parseSseJson(text: string): any {
  const line = text.split('\n').find((entry) => entry.startsWith('data: '));
  assert.ok(line, text.slice(0, 120));
  return JSON.parse(line.slice('data: '.length));
}

async function postMcp(url: string, body: unknown): Promise<{ isError: boolean; structured?: any; text: string }> {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(body) });
  const text = await res.text();
  assert.equal(res.status, 200, text.slice(0, 200));
  const msg = parseSseJson(text);
  assert.ifError(msg.error);
  return { isError: msg.result?.isError === true, structured: msg.result?.structuredContent, text: msg.result?.content?.[0]?.text ?? '' };
}

test('#323 settings: overlayCaptureVisible defaults false, persists hot, and old files stay readable', async () => {
  assert.equal(DEFAULT_NEWTYPE_SETTINGS.overlayCaptureVisible, false);
  const dir = mkdtempSync(join(tmpdir(), 'newtype-capture-settings-'));
  try {
    const file = join(dir, 'settings.json');
    const store = new NewtypeSettingsStore({ filePath: file, env: {} });
    assert.equal(store.snapshot().settings.overlayCaptureVisible, false);
    const updated = await store.update({ overlayCaptureVisible: true });
    assert.equal(updated.settings.overlayCaptureVisible, true);
    assert.equal(updated.persisted.overlayCaptureVisible, true);
    assert.equal(updated.restartRequiredFields.includes('overlayCaptureVisible'), true, 'no live applier means explicit restart-required fallback');
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(raw.overlayCaptureVisible, true);
    // Pre-existing files from before this setting was added must not become invalid_fallback.
    const legacy = { version: 1, ...DEFAULT_NEWTYPE_SETTINGS } as any;
    delete legacy.overlayCaptureVisible;
    writeFileSync(file, JSON.stringify(legacy), 'utf8');
    const reopened = new NewtypeSettingsStore({ filePath: file, env: {} });
    assert.equal(reopened.snapshot().loadStatus, 'loaded');
    assert.equal(reopened.snapshot().settings.overlayCaptureVisible, false);
    const page = readFileSync(new URL('../../assets/settings-page.html', import.meta.url), 'utf8');
    assert.ok(page.includes('id="overlayCaptureVisible"'));
    assert.ok(page.includes('WDA_EXCLUDEFROMCAPTURE'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#323 runtime IPC client: overlayCaptureVisible setter/status contract fails closed', async () => {
  const calls: Array<{ method: string; params: unknown }> = [];
  const client = Object.create(WindowsLayer1IpcClient.prototype) as WindowsLayer1IpcClient;
  (client as any).call = async (method: string, params: unknown) => {
    calls.push({ method, params });
    if (method.endsWith('.status')) return { enabled: true };
    if ((params as any)?.enabled === true) return { enabled: true };
    if ((params as any)?.enabled === false) return { enabled: false };
    return {};
  };
  assert.equal(await client.setOverlayCaptureVisible('true'), null);
  assert.equal(calls.length, 0);
  assert.equal(await client.setOverlayCaptureVisible(true), true);
  assert.deepEqual(calls[0], { method: 'layer1.overlayCaptureVisible.setEnabled', params: { enabled: true } });
  assert.equal(await client.setOverlayCaptureVisible(false), false);
  assert.equal(await client.getOverlayCaptureVisible(), true);
  assert.deepEqual(calls[1], { method: 'layer1.overlayCaptureVisible.setEnabled', params: { enabled: false } });
  assert.equal(calls[2]?.method, 'layer1.overlayCaptureVisible.status');
});

test('#323 placement hints: free margins and occupied window/content rects are shared with paint auto', () => {
  const candidates: SceneCandidate[] = [
    { id: 'win', kind: 'uia.window', label: 'Document', box: { x: 0, y: 0, width: 1200, height: 800 } },
    { id: 'text', kind: 'uia.text', label: 'Body', box: { x: 100, y: 100, width: 300, height: 200 } },
  ];
  const hints = computePlacementHints(candidates, []);
  assert.deepEqual(hints.windowBox, { x: 0, y: 0, width: 1200, height: 800 });
  assert.ok(hints.freeMargins.some((margin) => margin.side === 'left' && margin.width === 100));
  assert.ok(hints.freeMargins.some((margin) => margin.side === 'right' && margin.width === 800));
  assert.ok(hints.occupiedRects.some((rect) => rect.x === 100 && rect.width === 300));
});

test('#323 auto placement: prefers free margin, avoids active overlay obstacle, and supports corner fallback', async () => {
  const screen = { x: 0, y: 0, width: 1200, height: 800 };
  const preferredRect = { x: 100, y: 100, width: 150, height: 50 };
  const freeMargins = [
    { side: 'right' as const, x: 400, y: 0, width: 800, height: 800, px: 800 },
  ];
  const chosen = await chooseAutoPlacementRect({ preferredRect, size: { width: 160, height: 44 }, screen, freeMargins, occupiedRects: [preferredRect] });
  assert.equal(chosen.source, 'free-margin');
  assert.equal(chosen.overlapArea, 0);
  assert.ok(chosen.rect.x >= 400, 'chosen placement stays in the blank margin');
  assert.equal(chosen.rect.width, 160); assert.equal(chosen.rect.height, 44);
  const blocked = { x: chosen.rect.x, y: 0, width: 800, height: 800 };
  const alternative = await chooseAutoPlacementRect({ preferredRect, size: { width: 160, height: 44 }, screen, freeMargins, occupiedRects: [preferredRect, blocked] });
  assert.notEqual(alternative.rect.x, chosen.rect.x, 'occupied overlay cannot win the placement');
  assert.equal(alternative.overlapArea, 0);
  const fallback = await chooseAutoPlacementRect({ anchorRect: { x: 0, y: 0, width: 1200, height: 800 }, size: { width: 160, height: 44 }, screen, occupiedRects: [{ x: 0, y: 0, width: 1200, height: 800 }] });
  assert.ok(fallback.source === 'fallback-corner' || fallback.source === 'whitespace');
  assert.ok(fallback.rect.x >= 0 && fallback.rect.y >= 0 && fallback.rect.x + fallback.rect.width <= 1200 && fallback.rect.y + fallback.rect.height <= 800);
});

test('#323 newtype.paint: direct math/katex kinds and diagram.content-without-content are accepted', async () => {
  const rt = new NewtypeRuntime(); await rt.start();
  const handle = await startNewtypeMcpHttpServer(rt);
  try {
    const rect = { x: 20, y: 30, width: 400, height: 120 };
    for (const [kind, field] of [['math', 'content'], ['katex', 'math']] as const) {
      const args: any = { op: { op: 'upsert', id: `direct-${kind}`, rect, kind, content: 'x^2' } };
      if (field === 'math') delete args.op.content; args.op.math = 'y^2';
      const result = await postMcp(handle.url, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'newtype.paint', arguments: args } });
      assert.equal(result.isError, false, result.text);
      assert.equal(result.structured.ok, true);
      const active = rt.overlay.listActive().find((op) => op.op === 'upsert' && op.id === `direct-${kind}`);
      assert.equal(active?.op === 'upsert' ? active.kind : undefined, kind);
      assert.equal(active?.op === 'upsert' ? active.content : undefined, field === 'math' ? 'y^2' : 'x^2');
    }
    const wrapped = await postMcp(handle.url, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'newtype.paint', arguments: { op: { op: 'upsert', id: 'diagram-no-content', rect, kind: 'diagram', diagram: { format: 'katex', content: 'z^2' } } } } });
    assert.equal(wrapped.isError, false, wrapped.text);
    const diag = rt.overlay.listActive().find((op) => op.op === 'upsert' && op.id === 'diagram-no-content');
    assert.equal(diag?.op === 'upsert' ? diag.content : undefined, 'z^2');
  } finally { await handle.close(); }
});

test('#323 newtype.paint auto placement fills missing rect, avoids overlays, keeps explicit rect unchanged and rejects missing rect otherwise', async () => {
  const rt = new NewtypeRuntime(); await rt.start();
  rt.ingestSceneCandidates([
    { id: 'win', kind: 'uia.window', label: 'Document', box: { x: 0, y: 0, width: 1200, height: 800 } },
    { id: 'body', kind: 'uia.text', label: 'Body', box: { x: 100, y: 100, width: 300, height: 200 } },
  ]);
  const handle = await startNewtypeMcpHttpServer(rt);
  try {
    const now = 1000;
    rt.paint({ op: 'upsert', id: 'occupied', rect: { x: 100, y: 100, width: 300, height: 200 }, kind: 'text', content: 'occupied' }, now);
    rt.paint({ op: 'upsert', id: 'active-block', rect: { x: 850, y: 0, width: 350, height: 800 }, kind: 'text', content: 'active obstacle' }, now);
    const auto = await postMcp(handle.url, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'newtype.paint', arguments: { op: { op: 'upsert', id: 'auto-placed', kind: 'text', content: 'auto', placement: 'auto', width: 160, height: 44 } } } });
    assert.equal(auto.isError, false, auto.text);
    const active = rt.overlay.listActive();
    const placed = active.find((op) => op.op === 'upsert' && op.id === 'auto-placed');
    assert.ok(placed?.op === 'upsert');
    const placedRect = placed!.rect;
    assert.equal(placedRect.width, 160); assert.equal(placedRect.height, 44);
    const occupies = (a: any, b: any) => Math.min(a.x + a.width, b.x + b.width) > Math.max(a.x, b.x) && Math.min(a.y + a.height, b.y + b.height) > Math.max(a.y, b.y);
    assert.equal(occupies(placedRect, { x: 100, y: 100, width: 300, height: 200 }), false, 'does not cover occupied content');
    assert.equal(occupies(placedRect, { x: 850, y: 0, width: 350, height: 800 }), false, 'does not cover active overlay');
    assert.ok(placedRect.x >= 0 && placedRect.y >= 0 && placedRect.x + placedRect.width <= 1200 && placedRect.y + placedRect.height <= 800);
    const explicit = await postMcp(handle.url, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'newtype.paint', arguments: { op: { op: 'upsert', id: 'explicit-rect', rect: { x: 700, y: 700, width: 160, height: 44 }, kind: 'text', content: 'explicit' } } } });
    assert.equal(explicit.isError, false, explicit.text);
    assert.deepEqual(rt.overlay.listActive().find((op) => op.op === 'upsert' && op.id === 'explicit-rect')?.op === 'upsert' ? rt.overlay.listActive().find((op) => op.op === 'upsert' && op.id === 'explicit-rect')!.rect : null, { x: 700, y: 700, width: 160, height: 44 });
    const invalid = await postMcp(handle.url, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'newtype.paint', arguments: { op: { op: 'upsert', id: 'no-rect', kind: 'text', content: 'invalid' } } } });
    assert.equal(invalid.isError, true);
    const noSize = await postMcp(handle.url, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'newtype.paint', arguments: { op: { op: 'upsert', id: 'no-size', kind: 'text', content: 'invalid', placement: 'auto' } } } });
    assert.equal(noSize.isError, true);
    const full = rt.observe({ viewMode: 'full', includePlacementHints: true }, now + 1) as ObserveResult;
    assert.ok(full.placementHints, 'full observe surfaces safe/free-region hints');
    assert.ok(full.placementHints!.overlayRects.length >= 2);
    assert.ok(full.placementHints!.freeMargins.length >= 1);
    const spot = rt.observe({}, now + 1) as ObserveResult;
    assert.equal(spot.placementHints, undefined, 'spotlight stays lightweight');
  } finally { await handle.close(); }
});

function duplexPair(): [Duplex, Duplex] {
  let firstPeer: Duplex | null = null; let secondPeer: Duplex | null = null;
  const make = (getPeer: () => Duplex | null) => new Duplex({
    write(chunk, _encoding, callback) { getPeer()?.push(chunk); callback(); }, read() {},
  });
  const first = make(() => secondPeer); const second = make(() => firstPeer);
  firstPeer = first; secondPeer = second;
  return [first, second];
}
function rpcPipe(handler: (method: string, params: any) => unknown): Duplex {
  const [clientSide, serverSide] = duplexPair(); let buffer = '';
  serverSide.on('data', (chunk: Buffer | string) => {
    buffer += chunk.toString();
    for (;;) { const newline = buffer.indexOf('\n'); if (newline < 0) break;
      const line = buffer.slice(0, newline).trim(); buffer = buffer.slice(newline + 1); if (!line) continue;
      const request = JSON.parse(line) as { id: number; method: string; params?: any };
      const out = handler(request.method, request.params);
      serverSide.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: out }) + '\n');
    }
  });
  return clientSide;
}

test('#323 live settings: overlayCaptureVisible startup syncs and hot-toggles through layer1 control RPC', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'newtype-capture-live-'));
  const store = new NewtypeSettingsStore({ filePath: join(dir, 'settings.json'), env: {} });
  const captureCalls: boolean[] = [];
  const handler = (method: string, params: any): unknown => {
    if (method === 'layer1.ai.status') return { onnxLoaded: false, asrEnabled: false, asrRunning: false, visionEnabled: false, bufferedAsrEvents: 0 };
    if (method === 'layer1.observe') return { tsMs: Date.now(), ocrWords: [], uia: [], hotkeyEvents: [], asrWordEvents: [], gazeSamples: [], visualSamples: [], inputNacks: [] };
    if (method === 'layer1.ambientTyping.setEnabled') { const enabled = params?.enabled === true; return { enabled, armed: enabled, focusKind: null, imeComposing: false, capturing: false, bufferedChars: 0 }; }
    if (method === 'layer1.overlayCaptureVisible.setEnabled') { const enabled = params?.enabled === true; captureCalls.push(enabled); return { enabled }; }
    if (method === 'layer1.overlayCaptureVisible.status') return { enabled: captureCalls.at(-1) ?? false };
    return {};
  };
  const control = rpcPipe(handler); const background = rpcPipe(handler); const transports: Duplex[] = [control, background];
  let handle: Awaited<ReturnType<typeof startLayer1McpRuntime>> | null = null;
  try {
    handle = await startLayer1McpRuntime({
      transport: 'http', host: '127.0.0.1', port: 0, pollMs: 60_000, settingsStore: store,
      gazeSidecarEnabled: false, client: { connectTransport: () => transports.shift()!, timeoutMs: 400 },
    });
    assert.deepEqual(captureCalls, [false], 'startup sync applies fail-closed false to the daemon');
    const base = new URL(handle.url!).origin;
    const response = await fetch(base + '/api/settings', { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ overlayCaptureVisible: true }) });
    const json = await response.json() as any;
    assert.equal(response.status, 200); assert.equal(json.settings.overlayCaptureVisible, true);
    assert.equal(json.appliedLive.includes('overlayCaptureVisible'), true, 'hot enable acknowledged');
    assert.equal(json.restartRequiredFields.includes('overlayCaptureVisible'), false);
    assert.deepEqual(captureCalls, [false, true]);
    const off = await fetch(base + '/api/settings', { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ overlayCaptureVisible: false }) });
    const offJson = await off.json() as any;
    assert.equal(offJson.settings.overlayCaptureVisible, false);
    assert.deepEqual(captureCalls, [false, true, false], 'hot disable acknowledges WDA_EXCLUDEFROMCAPTURE restoration');
  } finally { if (handle) await handle.close(); control.destroy(); background.destroy(); rmSync(dir, { recursive: true, force: true }); }
});
