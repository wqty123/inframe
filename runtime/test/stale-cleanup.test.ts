import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  STALE_OVERLAY_SELECTOR,
  clearStaleOverlays,
  createStaleOverlayCleanup,
  type StaleCleanupDocumentLike,
  type StaleCleanupWindowLike,
} from '../src/index.js';

class FakeEventTarget {
  readonly listeners = new Map<string, Set<(...args: any[]) => void>>();
  addEventListener(type: string, listener: (...args: any[]) => void, _options?: unknown): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: (...args: any[]) => void, _options?: unknown): void {
    this.listeners.get(type)?.delete(listener);
  }
  dispatch(type: string): void {
    for (const listener of [...(this.listeners.get(type) ?? new Set())]) listener({ type });
  }
  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

interface FakeOverlayNode {
  readonly id: string;
  remove(): void;
}

class FakeDocument extends FakeEventTarget {
  visibilityState = 'visible';
  nodes = new Set<FakeOverlayNode>();
  addOverlay(id: string): FakeOverlayNode {
    const node: FakeOverlayNode = {
      id,
      remove: () => { this.nodes.delete(node); },
    };
    this.nodes.add(node);
    return node;
  }
  querySelectorAll(selector: string): FakeOverlayNode[] {
    return selector === STALE_OVERLAY_SELECTOR ? [...this.nodes] : [];
  }
}

class FakeWindow extends FakeEventTarget {
  innerWidth = 1000;
  innerHeight = 600;
  scrollX = 0;
  scrollY = 0;
  navigation: FakeEventTarget | null = new FakeEventTarget();
}

test('stale overlay cleanup is synchronous on all event paths, timed, and stops without ghost nodes', () => {
  const win = new FakeWindow();
  const doc = new FakeDocument();
  let clock = 0;
  const evidence: any[] = [];
  const cleanup = createStaleOverlayCleanup({
    window: win as unknown as StaleCleanupWindowLike,
    document: doc as unknown as StaleCleanupDocumentLike,
    now: () => { clock += 0.25; return clock; },
    onClear: (entry) => { evidence.push(entry); },
  });
  cleanup.start();
  cleanup.start();
  assert.equal(cleanup.started, true);
  assert.equal(win.listenerCount('scroll'), 1, 'start is idempotent');
  for (const type of ['scroll', 'blur', 'resize', 'popstate', 'hashchange', 'pagehide']) {
    assert.ok(win.listenerCount(type) >= 1, 'missing window listener: ' + type);
  }
  assert.equal(win.navigation!.listenerCount('navigate'), 1);
  assert.equal(doc.listenerCount('visibilitychange'), 1);

  doc.addOverlay('scroll-a');
  doc.addOverlay('scroll-b');
  win.dispatch('scroll');
  assert.equal(doc.nodes.size, 0);
  assert.equal(cleanup.lastClear?.reason, 'scroll');
  assert.equal(cleanup.lastClear?.cleared, 2);
  assert.equal(cleanup.lastClear?.elapsedMs, 0.25);
  assert.equal(cleanup.totalCleared, 2);
  assert.equal(evidence.at(-1)?.cleared, 2);

  doc.addOverlay('blur-a'); win.dispatch('blur');
  assert.equal(doc.nodes.size, 0);
  assert.equal(cleanup.lastClear?.reason, 'blur');
  doc.addOverlay('vis-a'); doc.dispatch('visibilitychange');
  assert.equal(doc.nodes.size, 0);
  assert.equal(cleanup.lastClear?.reason, 'visibilitychange');
  doc.addOverlay('resize-a'); win.dispatch('resize');
  assert.equal(doc.nodes.size, 0);
  assert.equal(cleanup.lastClear?.reason, 'resize');
  doc.addOverlay('context-a'); win.dispatch('popstate');
  assert.equal(doc.nodes.size, 0);
  assert.equal(cleanup.lastClear?.reason, 'context-switch');
  doc.addOverlay('context-b'); win.navigation!.dispatch('navigate');
  assert.equal(doc.nodes.size, 0);
  assert.equal(cleanup.lastClear?.reason, 'context-switch');
  assert.ok(evidence.length >= 6);

  doc.addOverlay('teardown-a');
  cleanup.stop();
  assert.equal(cleanup.started, false);
  assert.equal(doc.nodes.size, 0);
  assert.equal(cleanup.lastClear?.reason, 'teardown');
  for (const type of ['scroll', 'blur', 'resize', 'popstate', 'hashchange', 'pagehide']) {
    assert.equal(win.listenerCount(type), 0, 'window listener unbound: ' + type);
  }
  assert.equal(win.navigation!.listenerCount('navigate'), 0);
  assert.equal(doc.listenerCount('visibilitychange'), 0);
  doc.addOverlay('after-stop');
  win.dispatch('scroll');
  assert.equal(doc.nodes.size, 1, 'stopped listeners must not clear later nodes');
  assert.equal(clearStaleOverlays(doc as unknown as StaleCleanupDocumentLike), 1);
});

test('content runtime wires stale cleanup on start, URL context switch, and stop', async () => {
  const { WebMv3ContentRuntime } = (await import(pathToFileURL(fileURLToPath(new URL('../../../extensions/web-mv3/content.js', import.meta.url))).href)) as any;
  const target = new FakeEventTarget();
  const nodes = new Set<FakeOverlayNode>();
  const doc: any = {
    title: 'Stale cleanup fixture',
    location: { href: 'https://example.test/stale-cleanup' },
    documentElement: { clientWidth: 1000, clientHeight: 500, getAttribute: (name: string) => (name === 'lang' ? 'en' : null) },
    body: {},
    visibilityState: 'visible',
    querySelectorAll: (selector: string) => selector === STALE_OVERLAY_SELECTOR ? [...nodes] : [],
    addEventListener: (type: string, fn: (...args: any[]) => void, options?: unknown) => target.addEventListener(type, fn, options),
    removeEventListener: (type: string, fn: (...args: any[]) => void, options?: unknown) => target.removeEventListener(type, fn, options),
    dispatch: (type: string) => target.dispatch(type),
    addOverlay: (id: string) => { const node = { id, remove: () => { nodes.delete(node); } }; nodes.add(node); return node; },
  };
  const win: any = {
    innerWidth: 1000, innerHeight: 500, scrollX: 0, scrollY: 0, location: doc.location,
    addEventListener: (type: string, fn: (...args: any[]) => void, options?: unknown) => target.addEventListener(type, fn, options),
    removeEventListener: (type: string, fn: (...args: any[]) => void, options?: unknown) => target.removeEventListener(type, fn, options),
    dispatch: (type: string) => target.dispatch(type),
  };
  const runtime = new WebMv3ContentRuntime({ document: doc, window: win, tabId: 7, documentKey: 'web:7:doc-test', debounceMs: 100000 });
  await runtime.start();
  try {
    assert.equal(runtime.started, true);
    assert.ok(runtime.overlayCleanup, 'content runtime must install the cleanup controller');
    for (const type of ['scroll', 'blur', 'resize']) assert.ok(target.listenerCount(type) >= 1);
    assert.ok(target.listenerCount('visibilitychange') >= 1);
    doc.addOverlay('content-a');
    win.dispatch('scroll');
    assert.equal(nodes.size, 0);
    assert.equal(runtime.lastOverlayClear?.reason, 'scroll');
    doc.addOverlay('content-b');
    doc.dispatch('visibilitychange');
    assert.equal(nodes.size, 0);
    assert.equal(runtime.lastOverlayClear?.reason, 'visibilitychange');
    doc.addOverlay('content-url');
    doc.location.href = 'https://example.test/stale-cleanup/next';
    await runtime.capture();
    assert.equal(nodes.size, 0);
    assert.equal(runtime.lastOverlayClear?.reason, 'context-switch');
  } finally {
    runtime.stop();
  }
  assert.equal(target.listenerCount('scroll'), 0);
  assert.equal(target.listenerCount('visibilitychange'), 0);
});

test('the extension browser mirror matches the compiled runtime cleanup module', () => {
  const compiled = readFileSync(new URL('../src/web-mv3/stale-cleanup.js', import.meta.url), 'utf8')
    .replace(/\n?\/\/# sourceMappingURL=[^\n]*\s*$/, '').trim();
  const mirrored = readFileSync(new URL('../../../extensions/web-mv3/stale-cleanup.js', import.meta.url), 'utf8').trim();
  assert.equal(mirrored, compiled);
  const content = readFileSync(new URL('../../../extensions/web-mv3/content.js', import.meta.url), 'utf8');
  assert.ok(content.includes("from './stale-cleanup.js'"));
  const manifest = JSON.parse(readFileSync(new URL('../../../extensions/web-mv3/manifest.json', import.meta.url), 'utf8'));
  assert.ok((manifest.web_accessible_resources?.[0]?.resources ?? []).includes('stale-cleanup.js'));
});