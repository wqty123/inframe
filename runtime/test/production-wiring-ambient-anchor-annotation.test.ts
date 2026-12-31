import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import test from 'node:test';
import { NewtypeSettingsStore, startLayer1McpRuntime } from '../src/index.js';
import { fileAnchorSidecarDirectory } from '../src/file-anchor-store.js';

interface RpcRequest { readonly id: number; readonly method: string; readonly params?: any }
type RpcHandler = (method: string, params: any) => unknown;
function tempDir(): string { return mkdtempSync(join(tmpdir(), 'inframe-production-wiring-')); }
function duplexPair(): [Duplex, Duplex] {
  let firstPeer: Duplex | null = null; let secondPeer: Duplex | null = null;
  const make = (getPeer: () => Duplex | null) => new Duplex({
    write(chunk, _encoding, callback) { getPeer()?.push(chunk); callback(); }, read() {},
  });
  const first = make(() => secondPeer); const second = make(() => firstPeer);
  firstPeer = first; secondPeer = second; return [first, second];
}
function rpcPipe(handler: RpcHandler): Duplex {
  const [clientSide, serverSide] = duplexPair(); let buffer = '';
  serverSide.on('data', (chunk: Buffer | string) => {
    buffer += chunk.toString();
    for (;;) {
      const newline = buffer.indexOf('\n'); if (newline < 0) break;
      const line = buffer.slice(0, newline).trim(); buffer = buffer.slice(newline + 1); if (!line) continue;
      const request = JSON.parse(line) as RpcRequest; let out: unknown;
      try { out = handler(request.method, request.params); }
      catch (error) { serverSide.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } }) + '\n'); continue; }
      serverSide.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: out }) + '\n');
    }
  });
  return clientSide;
}
function layer1Handler(ambientCalls: boolean[]): RpcHandler {
  return (method, params) => {
    if (method === 'layer1.ai.status') return { onnxLoaded: false, asrEnabled: false, asrRunning: false, visionEnabled: false, bufferedAsrEvents: 0 };
    if (method === 'layer1.observe') return { tsMs: Date.now(), ocrWords: [], uia: [], hotkeyEvents: [], asrWordEvents: [], gazeSamples: [], visualSamples: [], inputNacks: [], foregroundWindow: undefined };
    if (method === 'layer1.ambientTyping.setEnabled') {
      const enabled = (params as { enabled?: unknown } | undefined)?.enabled === true; ambientCalls.push(enabled);
      return { enabled, armed: enabled, focusKind: enabled ? 'blank_desktop' : null, imeComposing: false, capturing: false, bufferedChars: 0 };
    }
    return {};
  };
}
async function start(store: NewtypeSettingsStore, ambientCalls: boolean[]) {
  const control = rpcPipe(layer1Handler(ambientCalls)); const background = rpcPipe(layer1Handler(ambientCalls));
  const transports: Duplex[] = [control, background];
  const handle = await startLayer1McpRuntime({
    transport: 'http', host: '127.0.0.1', port: 0, pollMs: 60_000, settingsStore: store,
    gazeSidecarEnabled: false, client: { connectTransport: () => transports.shift()!, timeoutMs: 400 },
  });
  const base = new URL(handle.url!).origin;
  return { handle, control, background, base, mcpUrl: base + '/mcp' };
}
function parseMcp(text: string): any {
  try { return JSON.parse(text); } catch {
    const line = text.split('\n').find((entry) => entry.startsWith('data: ')); assert.ok(line, text.slice(0, 200)); return JSON.parse(line.slice(6));
  }
}
let nextId = 1;
async function callMcp(url: string, name: string, args: unknown): Promise<any> {
  const response = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await response.text(); assert.equal(response.status, 200, text.slice(0, 300));
  const payload = parseMcp(text);
  if (payload.error) throw new Error(JSON.stringify(payload.error));
  assert.equal(payload.result?.isError === true, false, JSON.stringify(payload.result));
  return payload.result?.structuredContent ?? JSON.parse(payload.result?.content?.[0]?.text ?? '{}');
}

test('production start wires FileAnchorStore, Annotation builder and ambient launcher + initial ambient sync', async () => {
  const dir = tempDir(); const settingsPath = join(dir, 'settings.json');
  const store = new NewtypeSettingsStore({ filePath: settingsPath, env: {} }); const ambientCalls: boolean[] = [];
  const started = await start(store, ambientCalls);
  try {
    assert.deepEqual(ambientCalls, [true], 'initial ambientTyping=true is applied through validated wire client');
    assert.ok(started.handle.fileAnchorStore, 'production runtime owns a file anchor store');
    assert.equal(existsSync(join(dir, 'file-anchors.json')), false, 'store is lazy on disk until a snapshot/save');
    assert.ok(started.handle.ambientDesktopLauncher, 'setting true creates a production launcher');
    assert.ok(started.handle.developerAnnotationBuilder, 'production runtime owns an annotation builder');
    assert.equal(started.handle.runtime.developerAnnotationBuilder, started.handle.developerAnnotationBuilder);
    started.handle.runtime.dispatchAmbientDesktopEvent({ type: 'focus', focus: { kind: 'blank_desktop', focusKey: 'desk' }, tsMs: 10 });
    started.handle.runtime.dispatchAmbientDesktopEvent({ type: 'key', key: 'x', text: 'x', tsMs: 11 });
    const outcome = started.handle.runtime.dispatchAmbientDesktopEvent({ type: 'key', key: 'Enter', tsMs: 12 });
    assert.equal(outcome?.intent?.data.text, 'x');
    assert.equal(outcome?.intent?.action, 'intent');
  } finally { await started.handle.close(); started.control.destroy(); started.background.destroy(); rmSync(dir, { recursive: true, force: true }); }
});

test('newtype.act + newtype.observe round-trip a file-anchored state record and persist across reopen', async () => {
  const dir = tempDir(); const settingsPath = join(dir, 'settings.json');
  const store = new NewtypeSettingsStore({ filePath: settingsPath, env: {} }); const ambientCalls: boolean[] = [];
  const started = await start(store, ambientCalls);
  try {
    const anchor = { path: '/docs/notes.pdf', page: 3, locator: 'section-2', contentHash: 'sha256:notes-v1' };
    const saved = await callMcp(started.mcpUrl, 'newtype.act', { action: {
      id: 'anchor-save-1', kind: 'fileAnchor.save', summary: 'save file anchored state',
      payload: { anchor, state: { overlayPatchRecords: [{ id: 'card-1' }], spatialNotes: [{ id: 'note-1', text: 'remember' }], activeCowBranchRef: 'review@2' } },
    } });
    assert.equal(saved.ok, true); assert.equal(saved.details.record.anchor.canonicalPath, '/docs/notes.pdf');
    assert.equal(saved.details.record.state.activeCowBranchRef, 'review@2');
    assert.equal(existsSync(join(dir, 'file-anchors.json')), true, 'act wrote the durable store beside settings.json');
    const observed = await callMcp(started.mcpUrl, 'newtype.observe', { fileAnchor: anchor });
    assert.deepEqual(observed.fileAnchor, saved.details.record);
    const missing = await callMcp(started.mcpUrl, 'newtype.observe', { fileAnchor: '/docs/absent.pdf' });
    assert.equal(missing.fileAnchor, null);
    const rebound = await callMcp(started.mcpUrl, 'newtype.act', { action: {
      id: 'anchor-rebind-1', kind: 'fileAnchor.rebind', summary: 'rebind renamed file',
      payload: { anchor, to: { path: '/docs/notes-renamed.pdf', page: 3, locator: 'section-2', contentHash: 'sha256:notes-v1' } },
    } });
    assert.equal(rebound.details.record.anchor.canonicalPath, '/docs/notes-renamed.pdf');
    assert.deepEqual(rebound.details.record.state, saved.details.record.state);
    assert.equal(rebound.details.record.key === saved.details.record.key, false);
    const manifestText = readFileSync(join(dir, 'file-anchors.json'), 'utf8');
    assert.equal(manifestText.includes('"activeCowBranchRef": "review@2"'), false);
    const manifest = JSON.parse(manifestText) as { records: Array<{ sidecar: string }> };
    const sidecar = join(fileAnchorSidecarDirectory(join(dir, 'file-anchors.json')), ...(manifest.records[0]?.sidecar ?? '').split('/'));
    assert.equal(readFileSync(sidecar, 'utf8').includes('"activeCowBranchRef": "review@2"'), true);
  } finally { await started.handle.close(); started.control.destroy(); started.background.destroy(); rmSync(dir, { recursive: true, force: true }); }
});

test('developerAnnotation.* act operations build and commit a real bundle consumed by observe/recall', async () => {
  const dir = tempDir(); const store = new NewtypeSettingsStore({ filePath: join(dir, 'settings.json'), env: {} }); const calls: boolean[] = [];
  const started = await start(store, calls);
  try {
    const act = (id: string, kind: string, payload: Record<string, unknown>) => callMcp(started.mcpUrl, 'newtype.act', { action: { id, kind, summary: kind, payload } });
    await act('a1', 'developerAnnotation.trackElement', { elementId: 'el-1', bounds: { x: 20, y: 30, width: 120, height: 60 } });
    await act('a2', 'developerAnnotation.translateElement', { elementId: 'el-1', dx: 10, dy: -5 });
    await act('a3', 'developerAnnotation.setColorEdit', { elementId: 'el-1', property: 'text', rgb: [255, 40, 20] });
    await act('a4', 'developerAnnotation.addSpatialNote', { elementId: 'el-1', nx: 0.5, ny: 0.25, text: 'move this heading' });
    const committed = await act('a5', 'developerAnnotation.commit', {});
    const bundle = committed.details.bundle;
    assert.equal(bundle.kind, 'newtype.developer-annotation-bundle');
    assert.deepEqual(bundle.elementIds, ['el-1']);
    assert.equal(bundle.elements[0].targetBounds.x, 30); assert.equal(bundle.elements[0].targetBounds.y, 25);
    assert.deepEqual(bundle.elements[0].colorEdits, [{ property: 'text', rgb: [255, 40, 20] }]);
    assert.equal(bundle.notes[0].text, 'move this heading');
    assert.deepEqual(started.handle.runtime.getLatestDeveloperAnnotationBundle(), bundle);
    assert.equal(started.handle.developerAnnotationBuilder.elementCount, 0, 'Enter commits and clears pending builder state');
    const observed = await callMcp(started.mcpUrl, 'newtype.observe', { includeDeveloperAnnotation: true });
    assert.deepEqual(observed.developerAnnotation, bundle);
    assert.ok((observed.uiEvents ?? []).some((event: any) => event.action === 'developer_annotation_bundle'));
  } finally { await started.handle.close(); started.control.destroy(); started.background.destroy(); rmSync(dir, { recursive: true, force: true }); }
});

test('settings ambientTyping hot-toggle applies native control and creates/clears the production launcher', async () => {
  const dir = tempDir(); const store = new NewtypeSettingsStore({ filePath: join(dir, 'settings.json'), env: {} }); const calls: boolean[] = [];
  const started = await start(store, calls);
  try {
    const post = (body: unknown) => fetch(started.base + '/api/settings', { method: 'POST', headers: { 'content-type': 'application/json', origin: started.base }, body: JSON.stringify(body) });
    assert.ok(started.handle.ambientDesktopLauncher);
    const off = await post({ ambientTyping: false }); assert.equal(off.status, 200);
    assert.equal(started.handle.runtime.ambientDesktopLauncher, null);
    assert.deepEqual(calls, [true, false]);
    const on = await post({ ambientTyping: true }); assert.equal(on.status, 200);
    assert.ok(started.handle.ambientDesktopLauncher);
    assert.deepEqual(calls, [true, false, true]);
    assert.equal((JSON.parse((await on.text())).appliedLive ?? []).includes('ambientTyping'), true);
  } finally { await started.handle.close(); started.control.destroy(); started.background.destroy(); rmSync(dir, { recursive: true, force: true }); }
});

test('startup ambientTyping=false stays native-disabled and does not allocate launcher until hot-enabled', async () => {
  const dir = tempDir(); const settingsPath = join(dir, 'settings.json');
  await new NewtypeSettingsStore({ filePath: settingsPath, env: {} }).update({ ambientTyping: false });
  const store = new NewtypeSettingsStore({ filePath: settingsPath, env: {} }); const calls: boolean[] = [];
  const started = await start(store, calls);
  try {
    assert.deepEqual(calls, [false]); assert.equal(started.handle.runtime.ambientDesktopLauncher, null);
    const res = await fetch(started.base + '/api/settings', { method: 'POST', headers: { 'content-type': 'application/json', origin: started.base }, body: JSON.stringify({ ambientTyping: true }) });
    assert.equal(res.status, 200); assert.ok(started.handle.runtime.ambientDesktopLauncher); assert.deepEqual(calls, [false, true]);
  } finally { await started.handle.close(); started.control.destroy(); started.background.destroy(); rmSync(dir, { recursive: true, force: true }); }
});
