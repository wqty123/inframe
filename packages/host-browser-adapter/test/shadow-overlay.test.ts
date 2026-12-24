import test from 'node:test';
import assert from 'node:assert/strict';
import type { IReversibleAction } from '@inframe/core-types';
import { TransactionCoordinator, type LedgerEntry, type LedgerStore } from '@inframe/ledger-store';
import {
  BrowserShadowOverlayAdapter,
  DEFAULT_OVERLAY_THEME,
  OVERLAY_BASE_Z_INDEX,
  OVERLAY_FRAME_ATTRIBUTE,
  OVERLAY_HOST_ATTRIBUTE,
  OVERLAY_HOST_ID,
  ShadowOverlayError,
  ShadowOverlayRenderer,
  buildOverlayFrameMarkup,
  buildOverlayFrameStyle,
  createOverlayFrameAction,
  escapeOverlayText,
  normalizeOverlayFrame,
  validateOverlayRect,
  type BrowserOverlayDocumentLike,
  type NormalizedOverlayFrame,
  type OverlayFrame,
  type ShadowOverlayPort,
  type ShadowOverlayShadowRoot,
  type ShadowOverlayErrorCode,
  type ShadowRootMode,
} from '../src/index.js';

// ------------------------------------------------------------------ fake DOM port

class FakeOverlayNode {
  readonly attributes = new Map<string, string>();
  readonly styles = new Map<string, string>();
  markup: string | null = null;
  readonly children: FakeOverlayNode[] = [];
  parent: FakeOverlayNode | FakeShadowRoot | null = null;
  shadow: FakeShadowRoot | null = null;
  shadowInit: { readonly mode: ShadowRootMode } | null = null;
  removed = false;

  constructor(readonly tagName: string) {}

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  appendChild(child: FakeOverlayNode): FakeOverlayNode {
    child.parent = this;
    child.removed = false;
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeOverlayNode): FakeOverlayNode {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parent = null;
    return child;
  }

  remove(): void {
    if (this.parent !== null) this.parent.removeChild(this);
    this.removed = true;
  }

  attachShadow(init: { readonly mode: ShadowRootMode }): FakeShadowRoot {
    this.shadowInit = { mode: init.mode };
    this.shadow = new FakeShadowRoot(init.mode);
    return this.shadow;
  }
}

class FakeShadowRoot {
  readonly children: FakeOverlayNode[] = [];

  constructor(readonly mode: ShadowRootMode) {}

  appendChild(child: FakeOverlayNode): FakeOverlayNode {
    child.parent = this;
    child.removed = false;
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeOverlayNode): FakeOverlayNode {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parent = null;
    return child;
  }
}

class FakeOverlayPort implements ShadowOverlayPort<FakeOverlayNode> {
  readonly mountParent = new FakeOverlayNode('div');
  readonly createdElements: FakeOverlayNode[] = [];
  readonly attachShadowCalls: { host: FakeOverlayNode; init: { mode: ShadowRootMode } }[] = [];
  readonly mountedHosts: FakeOverlayNode[] = [];
  readonly unmountedHosts: FakeOverlayNode[] = [];
  readonly removedElements: FakeOverlayNode[] = [];
  failAttachShadow = false;
  failMountHost = false;
  failMarkupContaining: string | null = null;
  readonly failRemoveFrameIds = new Set<string>();
  failUnmountHost = false;

  createElement(tagName: 'div' | 'span'): FakeOverlayNode {
    const node = new FakeOverlayNode(tagName);
    this.createdElements.push(node);
    return node;
  }

  attachShadow(host: FakeOverlayNode, init: { readonly mode: ShadowRootMode }): ShadowOverlayShadowRoot<FakeOverlayNode> {
    this.attachShadowCalls.push({ host, init: { mode: init.mode } });
    if (this.failAttachShadow) {
      this.failAttachShadow = false;
      throw new Error('attachShadow refused');
    }
    return host.attachShadow(init);
  }

  mountHost(host: FakeOverlayNode): void {
    if (this.failMountHost) {
      this.failMountHost = false;
      throw new Error('mount refused');
    }
    this.mountParent.appendChild(host);
    this.mountedHosts.push(host);
  }

  unmountHost(host: FakeOverlayNode): void {
    if (this.failUnmountHost) {
      this.failUnmountHost = false;
      throw new Error('unmount refused');
    }
    if (host.parent === this.mountParent) this.mountParent.removeChild(host);
    host.removed = true;
    this.unmountedHosts.push(host);
  }

  setAttribute(element: FakeOverlayNode, name: string, value: string): void {
    element.setAttribute(name, value);
  }

  setStyle(element: FakeOverlayNode, property: string, value: string): void {
    element.styles.set(property, value);
  }

  setMarkup(element: FakeOverlayNode, markup: string): void {
    if (this.failMarkupContaining !== null && markup.includes(this.failMarkupContaining)) {
      throw new Error('markup refused');
    }
    element.markup = markup;
  }

  removeElement(element: FakeOverlayNode): void {
    const frameId = element.getAttribute(OVERLAY_FRAME_ATTRIBUTE);
    if (frameId !== null && this.failRemoveFrameIds.has(frameId)) {
      this.failRemoveFrameIds.delete(frameId);
      throw new Error('remove refused');
    }
    if (element.parent !== null) element.parent.removeChild(element);
    element.removed = true;
    this.removedElements.push(element);
  }

  hostNode(): FakeOverlayNode {
    const host = this.mountedHosts[this.mountedHosts.length - 1] ?? this.createdElements[0];
    if (!host) throw new Error('no host was created');
    return host;
  }

  shadow(): FakeShadowRoot {
    const shadow = this.hostNode().shadow;
    if (!shadow) throw new Error('host has no shadow root');
    return shadow;
  }

  resetRecorded(): void {
    this.createdElements.length = 0;
    this.attachShadowCalls.length = 0;
    this.mountedHosts.length = 0;
    this.unmountedHosts.length = 0;
    this.removedElements.length = 0;
    this.failAttachShadow = false;
    this.failMountHost = false;
    this.failUnmountHost = false;
    this.failMarkupContaining = null;
    this.failRemoveFrameIds.clear();
  }
}

function frame(overrides: Partial<OverlayFrame> = {}): OverlayFrame {
  return {
    id: 'f1',
    rect: { x: 120, y: 80, width: 320, height: 40 },
    content: '翻译文本',
    ...overrides,
  };
}

function expectOverlayError(code: ShadowOverlayErrorCode, pattern?: RegExp): (err: unknown) => boolean {
  return (err: unknown) => err instanceof ShadowOverlayError && err.code === code && (pattern === undefined || pattern.test(err.message));
}

// ------------------------------------------------------------------ renderer

test('ShadowOverlayRenderer mounts a closed shadow host lazily and renders zero-reflow fixed frames', () => {
  const port = new FakeOverlayPort();
  const renderer = new ShadowOverlayRenderer(port);
  assert.equal(renderer.shadowMode, 'closed');
  assert.equal(renderer.isMounted, false);
  assert.equal(renderer.size, 0);
  assert.equal(renderer.revision, 0);
  assert.equal(port.createdElements.length, 0, 'nothing is created before the first frame');

  const node = renderer.render(frame());
  assert.equal(renderer.isMounted, true);
  assert.equal(renderer.size, 1);
  assert.deepEqual(renderer.frameIds, ['f1']);
  assert.equal(renderer.revision, 1);

  assert.equal(port.createdElements.length, 2, 'one host + one frame element');
  const host = port.hostNode();
  assert.equal(host.tagName, 'div');
  assert.equal(host.getAttribute(OVERLAY_HOST_ATTRIBUTE), 'root');
  assert.equal(host.getAttribute('id'), OVERLAY_HOST_ID);
  assert.equal(host.getAttribute('aria-hidden'), 'true');
  assert.deepEqual(host.shadowInit, { mode: 'closed' });
  assert.equal(port.attachShadowCalls.length, 1);
  assert.equal(port.attachShadowCalls[0].host, host);
  assert.deepEqual(port.attachShadowCalls[0].init, { mode: 'closed' });
  assert.deepEqual(port.mountedHosts, [host]);
  assert.equal(host.parent, port.mountParent);

  // host itself is out-of-flow, zero-sized and transparent to pointer input
  assert.equal(host.styles.get('position'), 'fixed');
  assert.equal(host.styles.get('pointer-events'), 'none');
  assert.equal(host.styles.get('z-index'), String(OVERLAY_BASE_Z_INDEX));
  assert.equal(host.styles.get('left'), '0px');
  assert.equal(host.styles.get('top'), '0px');
  assert.equal(host.styles.get('width'), '0px');
  assert.equal(host.styles.get('height'), '0px');
  assert.equal(host.styles.get('overflow'), 'visible');
  assert.equal(host.styles.get('contain'), undefined, 'contain: layout/paint would clip or re-anchor fixed frames');

  // frame lives inside the shadow root, never in page light DOM
  const shadow = port.shadow();
  assert.equal(shadow.mode, 'closed');
  assert.deepEqual(shadow.children, [node]);
  assert.equal(node.parent, shadow);
  assert.equal(port.mountParent.children.includes(node), false);
  assert.equal(node, port.createdElements[1]);
  assert.equal(node.getAttribute(OVERLAY_FRAME_ATTRIBUTE), 'f1');

  // zero-reflow style contract
  assert.equal(node.styles.get('position'), 'fixed');
  assert.equal(node.styles.get('pointer-events'), 'none');
  assert.equal(node.styles.get('left'), '120px');
  assert.equal(node.styles.get('top'), '80px');
  assert.equal(node.styles.get('width'), '320px');
  assert.equal(node.styles.get('height'), '40px');
  assert.equal(node.styles.get('margin'), '0px');
  assert.equal(node.styles.get('box-sizing'), 'border-box');
  assert.equal(node.styles.get('z-index'), String(OVERLAY_BASE_Z_INDEX));
  assert.equal(node.styles.get('display'), 'flex');
  assert.equal(node.styles.get('background'), DEFAULT_OVERLAY_THEME.background);
  assert.equal(node.styles.get('color'), DEFAULT_OVERLAY_THEME.foreground);
  assert.equal(node.styles.get('border'), `1px solid ${DEFAULT_OVERLAY_THEME.border}`);
  assert.equal(node.styles.get('font-size'), `${DEFAULT_OVERLAY_THEME.fontSizePx}px`);
  assert.equal(node.styles.get('border-radius'), `${DEFAULT_OVERLAY_THEME.borderRadiusPx}px`);
  assert.ok(node.markup?.includes('翻译文本'));

  assert.deepEqual(renderer.getFrame('f1'), normalizeOverlayFrame(frame()));
  assert.equal(renderer.getFrame('missing'), null);

  // returned copies are defensive
  const snapshot = renderer.getFrame('f1');
  assert.ok(snapshot);
  (snapshot.rect as { x: number }).x = 999;
  assert.equal(renderer.getFrame('f1')?.rect.x, 120);
});

test('ShadowOverlayRenderer updates an existing frame in place without creating new nodes', () => {
  const port = new FakeOverlayPort();
  const renderer = new ShadowOverlayRenderer(port);
  const original = renderer.render(frame({ content: 'first' }));
  const updated = renderer.render(
    frame({
      rect: { x: 200, y: 300, width: 400, height: 80 },
      content: 'second',
      theme: { background: '#112233', foreground: 'rgb(240, 240, 240)', fontSizePx: 18, borderRadiusPx: 4 },
      zIndex: 3,
    }),
  );
  assert.equal(updated, original, 'same node is reused for the same id');
  assert.equal(port.createdElements.length, 2, 'no additional element was created');
  assert.equal(port.shadow().children.length, 1);
  assert.equal(renderer.size, 1);

  assert.equal(updated.styles.get('left'), '200px');
  assert.equal(updated.styles.get('top'), '300px');
  assert.equal(updated.styles.get('width'), '400px');
  assert.equal(updated.styles.get('height'), '80px');
  assert.equal(updated.styles.get('background'), '#112233');
  assert.equal(updated.styles.get('color'), 'rgb(240, 240, 240)');
  assert.equal(updated.styles.get('font-size'), '18px');
  assert.equal(updated.styles.get('border-radius'), '4px');
  assert.equal(updated.styles.get('z-index'), String(OVERLAY_BASE_Z_INDEX + 3));
  assert.ok(updated.markup?.includes('second'));
  assert.equal(updated.markup?.includes('first'), false);
  assert.equal(updated.getAttribute(OVERLAY_FRAME_ATTRIBUTE), 'f1');

  // hide / show in place flips display without touching DOM structure
  renderer.render(frame({ content: 'second', visible: false }));
  assert.equal(updated.styles.get('display'), 'none');
  renderer.render(frame({ content: 'second', visible: true }));
  assert.equal(updated.styles.get('display'), 'flex');

  assert.deepEqual(renderer.getFrame('f1')?.rect, { x: 120, y: 80, width: 320, height: 40 }, 'default frame rect restored');
  assert.equal(renderer.revision, 4, 'each accepted render bumps the revision once');
});

test('ShadowOverlayRenderer renders multiple frames, removes them and rolls back idempotently', () => {
  const port = new FakeOverlayPort();
  const renderer = new ShadowOverlayRenderer(port, { mode: 'open' });
  const n1 = renderer.render(frame({ id: 'f1', content: 'one' }));
  const n2 = renderer.render(frame({ id: 'f2', content: 'two', rect: { x: 0, y: 0, width: 100, height: 20 } }));
  const n3 = renderer.render(frame({ id: 'f3', content: 'three', theme: { fontFamily: 'Georgia, serif' } }));
  assert.deepEqual(renderer.frameIds, ['f1', 'f2', 'f3']);
  assert.deepEqual(port.shadow().children, [n1, n2, n3]);
  assert.equal(port.shadow().mode, 'open');
  assert.deepEqual(port.attachShadowCalls[0].init, { mode: 'open' });
  assert.equal(n3.styles.get('font-family'), 'Georgia, serif');

  assert.equal(renderer.remove('f2'), true);
  assert.equal(n2.removed, true);
  assert.equal(n2.parent, null);
  assert.deepEqual(port.shadow().children, [n1, n3]);
  assert.equal(renderer.remove('f2'), false, 'removing a missing frame is a no-op');
  assert.equal(renderer.remove('nope'), false);

  const revisionBeforeRollback = renderer.revision;
  assert.equal(renderer.rollbackAll(), 2);
  assert.equal(renderer.size, 0);
  assert.deepEqual(renderer.frameIds, []);
  assert.deepEqual(port.shadow().children, []);
  assert.equal(n1.removed, true);
  assert.equal(n3.removed, true);
  assert.equal(renderer.revision, revisionBeforeRollback + 1, 'one revision bump for the whole rollback');
  assert.equal(renderer.isMounted, true, 'rollbackAll keeps the host mounted');
  assert.deepEqual(port.unmountedHosts, []);
  assert.equal(renderer.rollbackAll(), 0, 'second rollback is a no-op');
  assert.equal(renderer.revision, revisionBeforeRollback + 1);

  // rendering again reuses the mounted host and its shadow root
  const n4 = renderer.render(frame({ id: 'f4', content: 'four' }));
  assert.equal(port.attachShadowCalls.length, 1);
  assert.equal(port.createdElements.length, 5);
  assert.deepEqual(port.shadow().children, [n4]);

  assert.equal(renderer.destroy(), undefined);
  assert.equal(renderer.isMounted, false);
  assert.equal(renderer.size, 0);
  assert.equal(n4.removed, true);
  assert.deepEqual(port.unmountedHosts, [port.hostNode()]);
  assert.equal(port.hostNode().removed, true);
  const revisionAfterDestroy = renderer.revision;
  renderer.destroy();
  renderer.destroy();
  assert.deepEqual(port.unmountedHosts.length, 1, 'repeated destroy is idempotent');
  assert.equal(renderer.revision, revisionAfterDestroy);

  // a destroyed renderer can mount again with a fresh host
  const n5 = renderer.render(frame({ id: 'f5', content: 'five' }));
  assert.equal(renderer.isMounted, true);
  assert.equal(port.attachShadowCalls.length, 2);
  assert.deepEqual(port.mountedHosts.length, 2);
  assert.deepEqual(port.shadow().children, [n5]);
  renderer.destroy();
  assert.deepEqual(port.unmountedHosts.length, 2);
  assert.equal(renderer.isMounted, false);
});

test('ShadowOverlayRenderer escapes frame content and never emits raw markup', () => {
  assert.equal(
    escapeOverlayText(`<img src=x onerror="alert('x')"> & <script>alert(1)</script>`),
    '&lt;img src=x onerror=&quot;alert(&#39;x&#39;)&quot;&gt; &amp; &lt;script&gt;alert(1)&lt;/script&gt;',
  );
  assert.equal(escapeOverlayText('a\u0000b\u0007c\u001Fd'), 'abcd', 'control characters are stripped');
  assert.equal(escapeOverlayText('plain &amp; already'), 'plain &amp;amp; already', 'existing entities are double-escaped, not trusted');
  assert.equal(buildOverlayFrameMarkup({ content: '<b>x</b>' }), '<span class="inframe-overlay-label">&lt;b&gt;x&lt;/b&gt;</span>');

  const port = new FakeOverlayPort();
  const renderer = new ShadowOverlayRenderer(port);
  const node = renderer.render(frame({ content: `</span><script>steal()</script><img src=x onerror="boom()">` }));
  assert.ok(node.markup);
  assert.equal(node.markup.includes('<script'), false);
  assert.equal(node.markup.includes('<img'), false);
  assert.equal(node.markup.includes('</span><'), false);
  assert.ok(node.markup.includes('&lt;script&gt;steal()&lt;/script&gt;'));
  assert.ok(node.markup.startsWith('<span class="inframe-overlay-label">'));
  assert.ok(node.markup.endsWith('</span>'));

  // update path escapes as well
  renderer.render(frame({ content: '\'"&<>' }));
  assert.ok(node.markup?.includes('&#39;&quot;&amp;&lt;&gt;'));
});

test('ShadowOverlayRenderer rejects invalid rects, frames and themes with typed errors and no side effects', () => {
  const port = new FakeOverlayPort();
  const renderer = new ShadowOverlayRenderer(port);

  const badRects: unknown[] = [
    null,
    'rect',
    { x: 0, y: 0, width: 10 },
    { x: Number.NaN, y: 0, width: 10, height: 10 },
    { x: 0, y: Number.POSITIVE_INFINITY, width: 10, height: 10 },
    { x: 0, y: 0, width: -1, height: 10 },
    { x: 0, y: 0, width: 10, height: -0.5 },
    { x: '0', y: 0, width: 10, height: 10 },
  ];
  for (const rect of badRects) {
    assert.throws(
      () => renderer.render(frame({ rect: rect as OverlayFrame['rect'] })),
      expectOverlayError('OVERLAY_INVALID_RECT'),
      `rect ${JSON.stringify(rect)} must be rejected`,
    );
    assert.throws(() => validateOverlayRect(rect), expectOverlayError('OVERLAY_INVALID_RECT'));
  }

  const badFrames: OverlayFrame[] = [
    frame({ id: '' }),
    frame({ id: 'has space' }),
    frame({ id: '.leading-dot' }),
    frame({ id: 'x'.repeat(129) }),
    frame({ content: 42 as unknown as string }),
    frame({ content: 'x'.repeat(4097) }),
    frame({ visible: 'yes' as unknown as boolean }),
    frame({ zIndex: 1.5 }),
    frame({ zIndex: -1 }),
    frame({ zIndex: 10001 }),
    frame({ theme: { background: 'red; background-image: url(javascript:alert(1))' } }),
    frame({ theme: { foreground: 'expression(alert(1))' } }),
    frame({ theme: { border: '#12' } }),
    frame({ theme: { fontFamily: 'Arial; color: red' } }),
    frame({ theme: { fontSizePx: 2 } }),
    frame({ theme: { fontSizePx: 200 } }),
    frame({ theme: { fontSizePx: Number.NaN } }),
    frame({ theme: { borderRadiusPx: -1 } }),
    frame({ theme: { borderRadiusPx: 65 } }),
    frame({ theme: 'dark' as unknown as OverlayFrame['theme'] }),
  ];
  for (const bad of badFrames) {
    assert.throws(
      () => renderer.render(bad),
      (err: unknown) => err instanceof ShadowOverlayError && (err.code === 'OVERLAY_INVALID_FRAME' || err.code === 'OVERLAY_INVALID_THEME'),
      `frame ${JSON.stringify(bad).slice(0, 80)} must be rejected`,
    );
  }

  // nothing was mounted or created by any rejected frame
  assert.equal(renderer.isMounted, false);
  assert.equal(renderer.size, 0);
  assert.equal(renderer.revision, 0);
  assert.equal(port.createdElements.length, 0);

  // zero-sized rects and valid CSS colors are accepted
  const zero = renderer.render(frame({ id: 'zero', rect: { x: 0, y: 0, width: 0, height: 0 }, theme: { background: 'hsl(200, 50%, 50%)', foreground: '#ff0', border: 'rgba(10, 20, 30, 0.25)' } }));
  assert.equal(zero.styles.get('width'), '0px');
  assert.equal(zero.styles.get('background'), 'hsl(200, 50%, 50%)');
  assert.equal(zero.styles.get('color'), '#ff0');
  assert.equal(zero.styles.get('border'), '1px solid rgba(10, 20, 30, 0.25)');
  assert.equal(renderer.size, 1);

  const style = buildOverlayFrameStyle(normalizeOverlayFrame(frame()), { position: 'absolute', baseZIndex: 10 });
  assert.equal(style.position, 'absolute');
  assert.equal(style['pointer-events'], 'none');
  assert.equal(style['z-index'], '10');
});

test('ShadowOverlayRenderer validates port and options fail-closed', () => {
  const badPorts: unknown[] = [null, {}, { createElement: () => ({}) }];
  for (const bad of badPorts) {
    assert.throws(() => new ShadowOverlayRenderer(bad as ShadowOverlayPort<unknown>), expectOverlayError('OVERLAY_INVALID_PORT'));
  }
  const port = new FakeOverlayPort();
  assert.throws(() => new ShadowOverlayRenderer(port, { mode: 'shadow' as unknown as ShadowRootMode }), expectOverlayError('OVERLAY_INVALID_SHADOW_MODE'));
  assert.throws(() => new ShadowOverlayRenderer(port, { position: 'sticky' as unknown as 'fixed' }), expectOverlayError('OVERLAY_INVALID_OPTIONS'));
  assert.throws(() => new ShadowOverlayRenderer(port, { baseZIndex: -1 }), expectOverlayError('OVERLAY_INVALID_OPTIONS'));
  assert.throws(() => new ShadowOverlayRenderer(port, { baseZIndex: 1.5 }), expectOverlayError('OVERLAY_INVALID_OPTIONS'));
  assert.throws(() => new ShadowOverlayRenderer(port, null as unknown as undefined), expectOverlayError('OVERLAY_INVALID_OPTIONS'));

  const absolute = new ShadowOverlayRenderer(port, { position: 'absolute', baseZIndex: 42 });
  const node = absolute.render(frame());
  assert.equal(node.styles.get('position'), 'absolute');
  assert.equal(node.styles.get('z-index'), '42');
  assert.equal(port.hostNode().styles.get('z-index'), '42');
});

test('ShadowOverlayRenderer wraps port failures as typed errors and stays retryable', () => {
  // attachShadow failure: nothing is mounted, a retry succeeds
  const port = new FakeOverlayPort();
  const renderer = new ShadowOverlayRenderer(port);
  port.failAttachShadow = true;
  assert.throws(() => renderer.render(frame()), expectOverlayError('OVERLAY_PORT_ERROR', /attachShadow refused/));
  assert.equal(renderer.isMounted, false);
  assert.equal(renderer.size, 0);
  assert.equal(port.mountedHosts.length, 0);
  const recovered = renderer.render(frame());
  assert.equal(renderer.isMounted, true);
  assert.deepEqual(port.shadow().children, [recovered]);

  // markup failure on a new frame: error is typed, the frame is not registered, retry works
  const port2 = new FakeOverlayPort();
  const renderer2 = new ShadowOverlayRenderer(port2);
  port2.failMarkupContaining = 'BOOM';
  assert.throws(() => renderer2.render(frame({ id: 'bad', content: 'BOOM' })), expectOverlayError('OVERLAY_PORT_ERROR', /markup refused/));
  assert.equal(renderer2.size, 0);
  assert.equal(renderer2.getFrame('bad'), null);
  const good = renderer2.render(frame({ id: 'bad', content: 'fine now' }));
  assert.equal(renderer2.size, 1);
  assert.deepEqual(port2.shadow().children, [good]);

  // mount failure
  const port3 = new FakeOverlayPort();
  const renderer3 = new ShadowOverlayRenderer(port3);
  port3.failMountHost = true;
  assert.throws(() => renderer3.render(frame()), expectOverlayError('OVERLAY_PORT_ERROR', /mount refused/));
  assert.equal(renderer3.isMounted, false);
  renderer3.render(frame());
  assert.equal(renderer3.isMounted, true);

  // removeElement failure during rollbackAll: failing frame stays tracked so a retry can finish the job
  const port4 = new FakeOverlayPort();
  const renderer4 = new ShadowOverlayRenderer(port4);
  renderer4.render(frame({ id: 'a', content: 'a' }));
  renderer4.render(frame({ id: 'b', content: 'b' }));
  port4.failRemoveFrameIds.add('a');
  assert.throws(() => renderer4.rollbackAll(), expectOverlayError('OVERLAY_PORT_ERROR', /remove refused/));
  assert.deepEqual(renderer4.frameIds, ['a'], 'b was removed, a failed and stays tracked');
  assert.equal(renderer4.rollbackAll(), 1);
  assert.equal(renderer4.size, 0);

  // unmount failure during destroy keeps the host tracked so destroy can be retried
  port4.failUnmountHost = true;
  assert.throws(() => renderer4.destroy(), expectOverlayError('OVERLAY_PORT_ERROR', /unmount refused/));
  assert.equal(renderer4.isMounted, true);
  renderer4.destroy();
  assert.equal(renderer4.isMounted, false);
});

// ------------------------------------------------------------------ reversible overlay action

test('createOverlayFrameAction commits a new frame and rollback removes it', async () => {
  const port = new FakeOverlayPort();
  const renderer = new ShadowOverlayRenderer(port);
  const action = createOverlayFrameAction(renderer, frame({ content: '新译文' }), {
    sessionId: 'sess_1',
    actionId: 'ov_1',
    anchorFingerprint: 'fp_f1',
  });
  assert.equal(action.metadata.actionId, 'ov_1');
  assert.equal(action.metadata.kind, 'overlay_frame');
  assert.equal(action.metadata.sessionId, 'sess_1');
  assert.equal(action.metadata.anchorFingerprint, 'fp_f1');
  assert.equal(action.metadata.description, 'Render overlay frame f1');

  await assert.rejects(() => action.commit(), expectOverlayError('OVERLAY_ACTION_NOT_PREPARED'));
  await assert.rejects(
    () => (action.preview ? action.preview() : Promise.resolve()),
    expectOverlayError('OVERLAY_ACTION_NOT_PREPARED'),
  );
  assert.equal(renderer.isMounted, false, 'unprepared action never touches the overlay');

  await action.prepare();
  assert.equal(renderer.isMounted, false, 'prepare only validates and captures prior state');
  const payload = await action.commit();
  assert.equal(payload.id, 'f1');
  assert.deepEqual(payload.rect, { x: 120, y: 80, width: 320, height: 40 });
  assert.equal(payload.replaced, false);
  assert.equal(payload.visible, true);
  assert.equal(payload.revision, renderer.revision);
  assert.equal(renderer.getFrame('f1')?.content, '新译文');
  assert.equal(renderer.size, 1);

  await action.rollback();
  assert.equal(renderer.getFrame('f1'), null);
  assert.equal(renderer.size, 0);
  assert.equal(renderer.isMounted, true, 'rollback removes the frame but leaves the overlay host mounted');
  const revisionAfterRollback = renderer.revision;
  await action.rollback();
  assert.equal(renderer.revision, revisionAfterRollback, 'second rollback is a no-op');
});

test('createOverlayFrameAction restores a pre-existing frame on rollback and supports preview', async () => {
  const port = new FakeOverlayPort();
  const renderer = new ShadowOverlayRenderer(port);
  const original = frame({ content: '原始文本', rect: { x: 10, y: 10, width: 200, height: 30 }, theme: { background: '#000000' } });
  const priorNode = renderer.render(original);

  const action = createOverlayFrameAction(renderer, frame({ content: '预览译文', rect: { x: 50, y: 60, width: 300, height: 50 } }), {
    sessionId: 's',
  });
  assert.match(action.metadata.actionId, /^overlay_frame:f1:/);

  await action.prepare();
  await action.preview?.();
  assert.equal(renderer.getFrame('f1')?.content, '预览译文');
  assert.equal(renderer.getFrame('f1')?.rect.x, 50);
  assert.equal(port.createdElements.length, 2, 'preview updated the existing frame node in place');
  assert.equal(port.shadow().children[0], priorNode);

  await action.rollback();
  const restored = renderer.getFrame('f1');
  assert.deepEqual(restored, normalizeOverlayFrame(original));
  assert.equal(priorNode.getAttribute(OVERLAY_FRAME_ATTRIBUTE), 'f1');
  assert.equal(priorNode.styles.get('left'), '10px');
  assert.equal(priorNode.styles.get('background'), '#000000');
  assert.ok(priorNode.markup?.includes('原始文本'));

  // hide-style action: visible false is applied, rollback restores visible prior
  const hideAction = createOverlayFrameAction(renderer, { ...original, visible: false }, { sessionId: 's' });
  await hideAction.prepare();
  const payload = await hideAction.commit();
  assert.equal(payload.visible, false);
  assert.equal(payload.replaced, true);
  assert.equal(renderer.getFrame('f1')?.visible, false);
  assert.equal(priorNode.styles.get('display'), 'none');
  await hideAction.rollback();
  assert.equal(renderer.getFrame('f1')?.visible, true);
  assert.equal(priorNode.styles.get('display'), 'flex');
});

test('createOverlayFrameAction fails closed on stale revisions and never clobbers newer overlay state', async () => {
  const port = new FakeOverlayPort();
  const renderer = new ShadowOverlayRenderer(port);

  // commit without preview after somebody else changed the overlay -> stale, nothing written
  const stale1 = createOverlayFrameAction(renderer, frame({ id: 'f1', content: 'old plan' }), { sessionId: 's' });
  await stale1.prepare();
  renderer.render(frame({ id: 'other', content: 'someone else' }));
  await assert.rejects(() => stale1.commit(), expectOverlayError('OVERLAY_ACTION_STALE', /expected \d+/));
  assert.equal(renderer.getFrame('f1'), null);
  await stale1.rollback();
  assert.equal(renderer.getFrame('f1'), null, 'rollback of a never-applied action is a no-op');

  // preview applied, then a stale commit: the frame is not re-written and rollback cleans up via equality check
  const stale2 = createOverlayFrameAction(renderer, frame({ id: 'f2', content: 'previewed' }), { sessionId: 's' });
  await stale2.prepare();
  await stale2.preview?.();
  assert.equal(renderer.getFrame('f2')?.content, 'previewed');
  renderer.render(frame({ id: 'other', content: 'updated by someone else' }));
  await assert.rejects(() => stale2.commit(), expectOverlayError('OVERLAY_ACTION_STALE'));
  assert.equal(renderer.getFrame('f2')?.content, 'previewed', 'the failed commit did not write');
  await stale2.rollback();
  assert.equal(renderer.getFrame('f2'), null, 'rollback removed our previewed frame even after the stale commit');
  assert.equal(renderer.getFrame('other')?.content, 'updated by someone else', 'the newer frame was never touched');
  const revisionAfterCleanup = renderer.revision;
  await stale2.rollback();
  assert.equal(renderer.revision, revisionAfterCleanup);

  // after a commit, an external edit of the same frame makes rollback a safe no-op
  const action = createOverlayFrameAction(renderer, frame({ id: 'f3', content: 'ours' }), { sessionId: 's' });
  await action.prepare();
  await action.commit();
  assert.equal(renderer.getFrame('f3')?.content, 'ours');
  renderer.render(frame({ id: 'f3', content: 'external override', rect: { x: 1, y: 2, width: 30, height: 40 } }));
  await action.rollback();
  assert.equal(renderer.getFrame('f3')?.content, 'external override', 'newer overlay content is preserved');
  assert.deepEqual(renderer.getFrame('f3')?.rect, { x: 1, y: 2, width: 30, height: 40 });
  const revisionAfterNoop = renderer.revision;
  await action.rollback();
  assert.equal(renderer.revision, revisionAfterNoop, 'state was cleared, later rollbacks do nothing');

  // a frame removed externally after commit is not resurrected on rollback
  const removedExternally = createOverlayFrameAction(renderer, frame({ id: 'f4', content: 'temp' }), { sessionId: 's' });
  await removedExternally.prepare();
  await removedExternally.commit();
  renderer.remove('f4');
  await removedExternally.rollback();
  assert.equal(renderer.getFrame('f4'), null);
});

test('createOverlayFrameAction: preview write failure stays clean and rollbacks safely', async () => {
  const port = new FakeOverlayPort();
  const renderer = new ShadowOverlayRenderer(port);
  const action = createOverlayFrameAction(renderer, frame({ content: 'FAIL_MARK' }), { sessionId: 's' });
  await action.prepare();
  port.failMarkupContaining = 'FAIL_MARK';
  await assert.rejects(async () => {
    await action.preview?.();
  }, expectOverlayError('OVERLAY_PORT_ERROR', /markup refused/));
  assert.equal(renderer.getFrame('f1'), null);
  await action.rollback();
  assert.equal(renderer.getFrame('f1'), null);
  assert.equal(renderer.size, 0);

  // commit failure before any write: rollback is a no-op
  const failing = createOverlayFrameAction(renderer, frame({ id: 'f9', content: 'FAIL_MARK' }), { sessionId: 's' });
  await failing.prepare();
  port.failMarkupContaining = 'FAIL_MARK';
  await assert.rejects(() => failing.commit(), expectOverlayError('OVERLAY_PORT_ERROR'));
  assert.equal(renderer.getFrame('f9'), null);
  await failing.rollback();
  assert.equal(renderer.getFrame('f9'), null);
});

test('createOverlayFrameAction validates frames and options fail-closed', async () => {
  const port = new FakeOverlayPort();
  const renderer = new ShadowOverlayRenderer(port);

  const invalid = createOverlayFrameAction(renderer, frame({ rect: { x: 0, y: 0, width: -5, height: 10 } }), { sessionId: 's' });
  await assert.rejects(() => invalid.prepare(), expectOverlayError('OVERLAY_INVALID_RECT'));
  await assert.rejects(() => invalid.commit(), expectOverlayError('OVERLAY_ACTION_NOT_PREPARED'));
  assert.equal(renderer.size, 0);

  assert.throws(
    () => createOverlayFrameAction(renderer, frame(), { sessionId: '' }),
    expectOverlayError('OVERLAY_ACTION_INVALID_OPTIONS', /sessionId/),
  );
  assert.throws(
    () => createOverlayFrameAction(renderer, frame(), { sessionId: 's', actionId: '' }),
    expectOverlayError('OVERLAY_ACTION_INVALID_OPTIONS', /actionId/),
  );
  assert.throws(
    () => createOverlayFrameAction(renderer, frame(), null as unknown as { sessionId: string }),
    expectOverlayError('OVERLAY_ACTION_INVALID_OPTIONS'),
  );
  assert.throws(
    () => createOverlayFrameAction({} as unknown as ShadowOverlayRenderer<FakeOverlayNode>, frame(), { sessionId: 's' }),
    expectOverlayError('OVERLAY_ACTION_INVALID_OPTIONS', /renderer/),
  );

  // re-preparing re-captures the prior state of the frame
  renderer.render(frame({ content: 'before' }));
  const reprepared = createOverlayFrameAction(renderer, frame({ content: 'after' }), { sessionId: 's' });
  await reprepared.prepare();
  await reprepared.prepare();
  const payload = await reprepared.commit();
  assert.equal(payload.replaced, true);
  await reprepared.rollback();
  assert.equal(renderer.getFrame('f1')?.content, 'before');
});

test('overlay frame actions integrate with TransactionCoordinator and roll back LIFO', async () => {
  const port = new FakeOverlayPort();
  const renderer = new ShadowOverlayRenderer(port);
  const entries: LedgerEntry[] = [];
  const ledger: LedgerStore = {
    appendEvent(entry) {
      const saved = { ...entry, id: entries.length + 1 };
      entries.push(saved);
      return saved;
    },
    upsertSpatialRecall() {},
    lookupSpatialRecall() {
      return null;
    },
    getCachedTransform() {
      return null;
    },
    putCachedTransform() {},
    clearAll() {
      entries.length = 0;
    },
  };
  const coordinator = new TransactionCoordinator(ledger);
  const first: IReversibleAction = createOverlayFrameAction(renderer, frame({ id: 'f1', content: '第一帧' }), {
    sessionId: 's1',
    actionId: 'ov_1',
    anchorFingerprint: 'fp_f1',
  });
  const second: IReversibleAction = createOverlayFrameAction(renderer, frame({ id: 'f2', content: '第二帧', rect: { x: 0, y: 0, width: 80, height: 24 } }), {
    sessionId: 's1',
    actionId: 'ov_2',
  });

  const record1 = await coordinator.execute(first, true);
  const record2 = await coordinator.execute(second);
  assert.equal(record1.state, 'committed');
  assert.equal(record2.state, 'committed');
  assert.deepEqual(renderer.frameIds, ['f1', 'f2']);
  assert.equal(renderer.getFrame('f1')?.content, '第一帧');
  assert.equal(entries.filter((e) => e.kind === 'action_exec').length, 2);
  assert.equal(entries[0].payload.kind, 'overlay_frame');
  assert.equal(entries[0].anchorFingerprint, 'fp_f1');

  const report = await coordinator.rollbackAll();
  assert.deepEqual(report.succeededIds, ['ov_2', 'ov_1']);
  assert.equal(report.failed.length, 0);
  assert.equal(renderer.size, 0);
  assert.equal(renderer.getFrame('f1'), null);
  assert.equal(renderer.getFrame('f2'), null);
  assert.equal(renderer.isMounted, true, 'host stays mounted after coordinator rollback');
});

// ------------------------------------------------------------------ browser overlay adapter

type FakeParent = { removeChild(child: FakeBrowserElement): unknown };

class FakeBrowserShadowRoot implements FakeParent {
  readonly children: FakeBrowserElement[] = [];

  constructor(readonly mode: string) {}

  appendChild(child: FakeBrowserElement): FakeBrowserElement {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeBrowserElement): FakeBrowserElement {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parentNode = null;
    child.removedBy = 'removeChild';
    return child;
  }
}

class FakeBrowserElement {
  attrs = new Map<string, string>();
  styles = new Map<string, string>();
  innerHTMLValue = '';
  children: FakeBrowserElement[] = [];
  parentNode: FakeParent | null = null;
  shadow: FakeBrowserShadowRoot | null = null;
  removedBy: 'remove' | 'removeChild' | null = null;

  constructor(readonly tagName: string) {}

  readonly style = {
    setProperty: (property: string, value: string): void => {
      this.styles.set(property, value);
    },
  };

  get innerHTML(): string {
    return this.innerHTMLValue;
  }

  set innerHTML(value: string) {
    this.innerHTMLValue = value;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  appendChild(child: FakeBrowserElement): FakeBrowserElement {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeBrowserElement): FakeBrowserElement {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parentNode = null;
    child.removedBy = 'removeChild';
    return child;
  }

  remove(): void {
    if (this.parentNode !== null) this.parentNode.removeChild(this);
    this.removedBy = 'remove';
  }

  attachShadow(init: { readonly mode: 'open' | 'closed' }): FakeBrowserShadowRoot {
    const shadow = new FakeBrowserShadowRoot(init.mode);
    this.shadow = shadow;
    return shadow;
  }
}

function createFakeBrowserOverlayDocument(): { document: BrowserOverlayDocumentLike; body: FakeBrowserElement; created: FakeBrowserElement[] } {
  const body = new FakeBrowserElement('body');
  const created: FakeBrowserElement[] = [];
  const document: BrowserOverlayDocumentLike = {
    body,
    documentElement: body,
    createElement: (tagName: string) => {
      const element = new FakeBrowserElement(tagName);
      created.push(element);
      return element;
    },
  };
  return { document, body, created };
}

test('BrowserShadowOverlayAdapter renders zero-reflow frames through a browser-like document', () => {
  const { document, body, created } = createFakeBrowserOverlayDocument();
  const adapter = new BrowserShadowOverlayAdapter({ document });
  const renderer = new ShadowOverlayRenderer(adapter);

  const node = renderer.render(frame({ content: '译文 <safe>' })) as unknown as FakeBrowserElement;
  assert.equal(created.length, 2);
  const host = created[0];
  assert.equal(created[1], node);
  assert.deepEqual(body.children, [host]);
  assert.equal(host.tagName, 'div');
  assert.equal(host.attrs.get(OVERLAY_HOST_ATTRIBUTE), 'root');
  assert.equal(host.attrs.get('id'), OVERLAY_HOST_ID);
  assert.equal(host.attrs.get('aria-hidden'), 'true');
  assert.equal(host.styles.get('position'), 'fixed');
  assert.equal(host.styles.get('pointer-events'), 'none');
  assert.equal(host.shadow?.mode, 'closed');
  assert.deepEqual(host.shadow?.children, [node]);

  assert.equal(node.attrs.get(OVERLAY_FRAME_ATTRIBUTE), 'f1');
  assert.equal(node.styles.get('position'), 'fixed');
  assert.equal(node.styles.get('pointer-events'), 'none');
  assert.equal(node.styles.get('left'), '120px');
  assert.equal(node.styles.get('top'), '80px');
  assert.equal(node.styles.get('width'), '320px');
  assert.equal(node.styles.get('height'), '40px');
  assert.equal(node.styles.get('z-index'), String(OVERLAY_BASE_Z_INDEX));
  assert.equal(node.innerHTML, '<span class="inframe-overlay-label">译文 &lt;safe&gt;</span>');

  // update in place through the adapter reuses the node
  const updated = renderer.render(frame({ id: 'f1', content: '改后', rect: { x: 1, y: 2, width: 30, height: 4 } }));
  assert.equal(updated, node);
  assert.equal(created.length, 2);
  assert.equal(host.shadow?.children.length, 1);
  assert.equal(node.styles.get('left'), '1px');
  assert.equal(node.innerHTML, '<span class="inframe-overlay-label">改后</span>');

  // remove detaches the frame from the shadow root
  assert.equal(renderer.remove('f1'), true);
  assert.deepEqual(host.shadow?.children, []);
  assert.equal(node.parentNode, null);

  // destroy unmounts the host from the document body
  renderer.render(frame({ id: 'f2', content: 'again' }));
  renderer.destroy();
  assert.deepEqual(body.children, []);
  assert.equal(host.parentNode, null);
  assert.equal(renderer.isMounted, false);
});

test('BrowserShadowOverlayAdapter fails closed on invalid documents and missing node capabilities', () => {
  assert.throws(
    () => new BrowserShadowOverlayAdapter({ document: {} as unknown as BrowserOverlayDocumentLike }),
    expectOverlayError('OVERLAY_INVALID_PORT'),
  );
  assert.throws(
    () => new BrowserShadowOverlayAdapter(null as unknown as { document: BrowserOverlayDocumentLike }),
    expectOverlayError('OVERLAY_INVALID_PORT'),
  );

  // document without body/documentElement mount point
  const orphanDocument: BrowserOverlayDocumentLike = {
    createElement: () => new FakeBrowserElement('div'),
  };
  const renderer = new ShadowOverlayRenderer(new BrowserShadowOverlayAdapter({ document: orphanDocument }));
  assert.throws(() => renderer.render(frame()), expectOverlayError('OVERLAY_PORT_ERROR', /no body\/documentElement|document has no/));
  assert.equal(renderer.isMounted, false);

  // element that cannot attach a shadow root / lacks style support
  const plainElement = { id: 'x' };
  const crippledDocument: BrowserOverlayDocumentLike = {
    body: new FakeBrowserElement('body'),
    createElement: () => plainElement,
  };
  const crippledRenderer = new ShadowOverlayRenderer(new BrowserShadowOverlayAdapter({ document: crippledDocument }));
  assert.throws(() => crippledRenderer.render(frame()), expectOverlayError('OVERLAY_PORT_ERROR', /setAttribute\/appendChild|attachShadow/));
});
