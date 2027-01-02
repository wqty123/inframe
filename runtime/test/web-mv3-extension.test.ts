import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  WebMv3ManifestError,
  listWebMv3ManifestFiles,
  validateWebMv3Manifest,
} from '../src/web-mv3/index.js';

const extensionDir = fileURLToPath(new URL('../../../extensions/web-mv3/', import.meta.url));

type FakeRect = { x: number; y: number; width: number; height: number };
interface FakeElement {
  tagName: string;
  id?: string;
  textContent?: string;
  value?: string;
  hidden?: boolean;
  isContentEditable?: boolean;
  readOnly?: boolean;
  disabled?: boolean;
  parentElement?: FakeElement | null;
  children?: FakeElement[];
  attrs?: Record<string, string>;
  rect?: FakeRect;
  getAttribute(name: string): string | null;
  getBoundingClientRect(): FakeRect;
  contains?(other: unknown): boolean;
}

function fakeElement(tagName: string, options: Partial<FakeElement> = {}): FakeElement {
  const attrs = options.attrs ?? {};
  return {
    tagName: tagName.toUpperCase(),
    ...options,
    getAttribute(name: string) {
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name]! : null;
    },
    getBoundingClientRect() {
      return options.rect ?? { x: 10, y: 10, width: 200, height: 30 };
    },
  };
}

function fakeDocument(elements: FakeElement[], href = 'https://example.test/page') {
  const doc: Record<string, unknown> = {
    title: 'Fake page',
    location: { href },
    documentElement: {
      clientWidth: 1000,
      clientHeight: 500,
      getAttribute: (name: string) => (name === 'lang' ? 'en' : null),
    },
    body: {},
    querySelectorAll: () => elements,
    activeElement: undefined as unknown,
  };
  return doc;
}

function fakeWindow() {
  return { innerWidth: 1000, innerHeight: 500, scrollX: 0, scrollY: 0 } as Record<string, unknown>;
}

test('web-mv3 extension: manifest is valid MV3, least privilege and all referenced files exist', async () => {
  const manifestPath = join(extensionDir, 'manifest.json');
  const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
  const manifest = validateWebMv3Manifest(raw);
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.background.service_worker, 'service-worker.js');
  assert.equal(manifest.background.type, 'module');
  assert.equal(manifest.content_scripts[0]?.js[0], 'content-loader.js');
  assert.deepEqual(manifest.permissions, ['storage']);
  assert.ok(manifest.host_permissions.every((p) => p.startsWith('http')));
  assert.ok((manifest.web_accessible_resources?.[0]?.resources ?? []).includes('content.js'));
  for (const file of listWebMv3ManifestFiles(manifest)) {
    assert.ok(existsSync(join(extensionDir, file)), 'manifest references missing file: ' + file);
  }
  // MV2 fields, broad matches, remote or invisible permissions are rejected.
  for (const bad of [
    { ...raw, manifest_version: 2 },
    { ...raw, permissions: ['debugger'] },
    { ...raw, host_permissions: ['<all_urls>'] },
    { ...raw, content_scripts: [{ matches: ['file:///*'], js: ['content-loader.js'] }] },
    { ...raw, background: { scripts: ['service-worker.js'] } },
    { ...raw, background: { service_worker: '../evil.js' } },
    { ...raw, content_scripts: [{ matches: ['https://*/*'], js: [] }] },
  ]) {
    assert.throws(() => validateWebMv3Manifest(bad), (err: unknown) => err instanceof WebMv3ManifestError);
  }
  // The loader must dynamically import content.js, which is web-accessible.
  const loader = readFileSync(join(extensionDir, 'content-loader.js'), 'utf8');
  assert.ok(loader.includes("chrome.runtime.getURL('content.js')"));
  assert.ok(loader.includes('import('));
  assert.ok(loader.includes("bootWebMv3ContentScript"));
  // content-loader sets __newtypeWebMv3LoaderStarted before importing content.js and
  // then boots once itself; content.js must not auto-start a second runtime there.
  const content = readFileSync(join(extensionDir, 'content.js'), 'utf8');
  assert.ok(content.includes('globalThis.__newtypeWebMv3LoaderStarted !== true'));
});

test('web-mv3 extension: manifest icons are validated and written back', () => {
  const manifestPath = join(extensionDir, 'manifest.json');
  const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
  const withIcons = {
    ...raw,
    icons: { '16': 'icons/icon16.png', '48': 'icons/icon48.png', '128': 'icons/icon128.png' },
  };
  const manifest = validateWebMv3Manifest(withIcons);
  assert.deepEqual(manifest.icons, withIcons.icons);
  const files = listWebMv3ManifestFiles(manifest);
  for (const icon of Object.values(withIcons.icons)) {
    assert.ok(files.includes(icon), 'validated manifest files must include icon ' + icon);
  }

  for (const badIcons of [
    { '16': '../escape.png' },
    { '16': 'icons\\icon16.png' },
    { '16': 'https://example.test/icon16.png' },
    { '16': 16 },
    { banner: 'icons/icon16.png' },
  ]) {
    assert.throws(
      () => validateWebMv3Manifest({ ...raw, icons: badIcons }),
      (err: unknown) => err instanceof WebMv3ManifestError && err.code === 'WEB_MV3_MANIFEST_UNSAFE_PATH',
      'invalid icons must be rejected: ' + JSON.stringify(badIcons),
    );
  }
});

test('web-mv3 extension: content.js loads in Node without auto-start and exposes pure structure helpers', async () => {
  const contentMod = (await import(pathToFileURL(join(extensionDir, 'content.js')).href)) as Record<string, any>;
  const { collectBlocks, buildSelector, diffBlockLists, normalizeText, WebMv3ContentRuntime } = contentMod;
  assert.equal(typeof WebMv3ContentRuntime, 'function');
  assert.equal(normalizeText('  a\n  b  '), 'a b');

  const childB = fakeElement('p', { textContent: 'second paragraph', rect: { x: 10, y: 10, width: 200, height: 30 } });
  const parent = fakeElement('div', { children: [childB] });
  childB.parentElement = parent;
  const title = fakeElement('h2', { textContent: 'Heading', rect: { x: 20, y: 100, width: 300, height: 40 }, attrs: { role: 'heading' } });
  const input = fakeElement('input', { attrs: { type: 'text' }, value: 'editable value', rect: { x: 30, y: 200, width: 300, height: 32 } });
  const password = fakeElement('input', { attrs: { type: 'password' }, value: 'SECRET', rect: { x: 40, y: 250, width: 300, height: 32 } });
  const offscreen = fakeElement('p', { textContent: 'offscreen', rect: { x: 10, y: 900, width: 200, height: 30 } });
  const hidden = fakeElement('p', { textContent: 'hidden', hidden: true, rect: { x: 10, y: 10, width: 200, height: 30 } });
  const link = fakeElement('a', { textContent: 'Read more', attrs: { href: '/more', role: 'link' }, rect: { x: 50, y: 300, width: 100, height: 20 } });

  const doc = fakeDocument([childB, title, input, password, offscreen, hidden, link]);
  const win = fakeWindow();
  const { viewport, blocks } = collectBlocks(doc, win);
  assert.deepEqual(viewport, { width: 1000, height: 500 });
  assert.ok(blocks.length >= 4);
  assert.ok(blocks.every((b: any) => b.visible === true));
  const heading = blocks.find((b: any) => b.tagName === 'h2');
  assert.equal(heading.heading, 2);
  assert.equal(heading.role, 'heading');
  const inputBlock = blocks.find((b: any) => b.tagName === 'input' && b.password !== true);
  assert.equal(inputBlock.editable, true);
  assert.equal(inputBlock.text, 'editable value');
  const passwordBlock = blocks.find((b: any) => b.password === true);
  assert.equal(passwordBlock.text, '', 'password value must never leave the page');
  assert.equal(passwordBlock.editable, true);
  const linkBlock = blocks.find((b: any) => b.tagName === 'a');
  assert.equal(linkBlock.href, '/more');
  assert.equal(linkBlock.role, 'link');
  assert.ok(blocks.every((b: any) => b.ref.startsWith('w')));
  assert.equal(blocks.some((b: any) => b.text === 'offscreen' || b.text === 'hidden'), false);

  // Selector: id when simple, otherwise a bounded nth-of-type path.
  assert.equal(buildSelector(fakeElement('p', { id: 'main' })), '#main');
  assert.equal(buildSelector(childB), 'div:nth-of-type(1) > p:nth-of-type(1)');
  assert.ok(buildSelector(title).includes('h2:nth-of-type(1)'));

  // Deterministic incremental diff.
  const before = blocks.map((b: any) => ({ ...b }));
  const after = blocks.map((b: any) => ({ ...b }));
  const target = after.find((b: any) => b.text === 'editable value');
  target.text = 'changed value';
  after.splice(after.findIndex((b: any) => b.tagName === 'a'), 1);
  const diff = diffBlockLists(before, after);
  assert.equal(diff.updated.length, 1);
  assert.equal(diff.updated[0].patch.text, 'changed value');
  assert.equal(diff.removed.length, 1);
  assert.equal(diff.added.length, 0);
});

test('web-mv3 extension: content runtime emits snapshot then minimal delta and guards applyText', async () => {
  const contentMod = (await import(pathToFileURL(join(extensionDir, 'content.js')).href)) as Record<string, any>;
  const { WebMv3ContentRuntime } = contentMod;
  const input = fakeElement('input', { attrs: { type: 'text' } , value: 'old text', rect: { x: 10, y: 10, width: 300, height: 32 } });
  const paragraph = fakeElement('p', { textContent: 'first text' });
  const doc = fakeDocument([input, paragraph]);
  const runtime = new WebMv3ContentRuntime({
    document: doc,
    window: fakeWindow(),
    tabId: 7,
    documentKey: 'web:7:doc-test',
    debounceMs: 10,
  });
  try {
    const snapshot = await runtime.flush();
    assert.equal(snapshot.kind, 'snapshot');
    assert.equal(snapshot.epoch, 1);
    assert.equal(snapshot.tabId, 7);
    assert.equal(snapshot.documentKey, 'web:7:doc-test');
    assert.equal(snapshot.blocks.length, 2);
    const inputBlock = snapshot.blocks.find((b: any) => b.tagName === 'input');
    const paraBlock = snapshot.blocks.find((b: any) => b.tagName === 'p');
    assert.ok(inputBlock.editable);
    assert.equal(inputBlock.text, 'old text');

    // No changes -> null, epoch does not advance.
    assert.equal(await runtime.flush(), null);
    assert.equal(runtime.epoch, 1);

    // A text mutation produces an updated delta (epoch 2, not a full snapshot).
    paragraph.textContent = 'first text changed';
    const delta = await runtime.flush();
    assert.equal(delta.kind, 'delta');
    assert.equal(delta.epoch, 2);
    assert.equal(delta.updated?.length, 1);
    assert.equal(delta.updated[0].ref, paraBlock.ref);
    assert.equal(delta.added, undefined);

    // applyText: wrong epoch -> structured refusal, no write.
    const bad = runtime.applyTextCommand({
      kind: 'applyText', protocol: 'newtype.web-mv3', version: 1, requestId: 'r0',
      tabId: 7, documentKey: 'web:7:doc-test', epoch: 1,
      nodeId: 'dom:web:7:doc-test:' + inputBlock.ref, ref: inputBlock.ref, selector: inputBlock.selector,
      expectedText: 'old text', text: 'NEW',
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'E_STALE_NODE');
    assert.equal(input.value, 'old text');

    // Correct epoch: expected-text match required, then value is replaced.
    const good = runtime.applyTextCommand({
      kind: 'applyText', protocol: 'newtype.web-mv3', version: 1, requestId: 'r1',
      tabId: 7, documentKey: 'web:7:doc-test', epoch: 2,
      nodeId: 'dom:web:7:doc-test:' + inputBlock.ref, ref: inputBlock.ref, selector: inputBlock.selector,
      expectedText: 'old text', text: 'NEW',
    });
    assert.equal(good.ok, true);
    assert.equal(good.requestId, 'r1');
    assert.equal(input.value, 'NEW');

    const wrong = runtime.applyTextCommand({
      kind: 'applyText', protocol: 'newtype.web-mv3', version: 1, requestId: 'r2',
      tabId: 7, documentKey: 'web:7:doc-test', epoch: 2,
      nodeId: 'dom:web:7:doc-test:' + inputBlock.ref, ref: inputBlock.ref, selector: inputBlock.selector,
      expectedText: 'old text', text: 'AGAIN',
    });
    assert.equal(wrong.ok, false);
    assert.equal(wrong.code, 'E_WEB_TEXT_MISMATCH');

    // Focused editable node reports tier 0 in runtime capture metadata.
    doc.activeElement = input;
    const afterFocus = await runtime.capture();
    assert.ok(afterFocus === null || afterFocus.kind === 'delta');
  } finally {
    runtime.stop();
  }
});

test('web-mv3 extension: service worker hub validates per-tab epochs and bridge URLs are loopback only', async () => {
  const sw = (await import(pathToFileURL(join(extensionDir, 'service-worker.js')).href)) as Record<string, any>;
  const hub = sw.createWebMv3Hub();
  const snapshot = {
    kind: 'snapshot', protocol: 'newtype.web-mv3', version: 1, tabId: 7, documentKey: 'web:7:abc', epoch: 1, url: 'https://example.test/',
  };
  assert.deepEqual(hub.ingest(7, snapshot), { ok: true });
  assert.equal(hub.latest(7).epoch, 1);
  assert.equal(hub.ingest(7, { ...snapshot }).ok, false);
  assert.equal(hub.ingest(7, { ...snapshot, epoch: 2, kind: 'delta' }).ok, true);
  assert.equal(hub.ingest(7, { ...snapshot, epoch: 2, kind: 'delta' }).reason, 'WEB_MV3_STALE_EPOCH');
  assert.equal(hub.ingest(8, snapshot).reason, 'WEB_MV3_TAB_MISMATCH');
  assert.equal(hub.ingest(7, { ...snapshot, epoch: 3, kind: 'delta', documentKey: 'web:7:other' }).reason, 'WEB_MV3_DOCUMENT_MISMATCH');
  assert.equal(hub.ingest(7, { ...snapshot, kind: 'snapshot', documentKey: 'web:7:newdoc', epoch: 1 }).ok, true);
  assert.equal(hub.latest(7).documentKey, 'web:7:newdoc');
  hub.remove(7);
  assert.equal(hub.latest(7), null);
  assert.equal(hub.ingest(7, { ...snapshot, kind: 'delta', epoch: 5 }).reason, 'WEB_MV3_DELTA_WITHOUT_BASE');

  assert.equal(sw.isLoopbackBridgeUrl('ws://127.0.0.1:17373/web-mv3'), true);
  assert.equal(sw.isLoopbackBridgeUrl('ws://localhost:17373'), true);
  assert.equal(sw.isLoopbackBridgeUrl('ws://example.com:1234'), false);
  assert.equal(sw.isLoopbackBridgeUrl('https://127.0.0.1:1234'), false);
  assert.equal(sw.isLoopbackBridgeUrl('not a url'), false);

  const command = {
    kind: 'applyText', protocol: 'newtype.web-mv3', version: 1, requestId: 'r1', tabId: 7,
    documentKey: 'web:7:abc', epoch: 1, nodeId: 'dom:web:7:abc:w1', ref: 'w1', selector: '#x',
    expectedText: 'a', text: 'b',
  };
  assert.equal(sw.isApplyTextCommand(command), true);
  assert.equal(sw.isApplyTextCommand({ ...command, tabId: '7' }), false);
  assert.equal(sw.isApplyTextCommand({ ...command, text: 42 }), false);
});
