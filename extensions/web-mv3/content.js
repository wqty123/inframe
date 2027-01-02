/**
 * Newtype Web MV3 adapter - content script module (Refs #374).
 *
 * Loaded as an ES module from the classic content-loader.js via a
 * web-accessible dynamic import. Performs generic DOM structure capture:
 * text blocks with stable refs, unique CSS selectors, viewport rects and
 * semantic flags; observes mutations, scroll and resize; streams full
 * snapshots and incremental deltas to the service worker; and applies
 * generation-guarded text injections.
 *
 * Exports pure helpers so Node tests can exercise extraction without Chrome.
 * It does not auto-start when imported in Node (no document / chrome globals).
 */

import { createStaleOverlayCleanup } from './stale-cleanup.js';

export const WEB_MV3_EXTENSION_PROTOCOL = 'newtype.web-mv3';
export const WEB_MV3_EXTENSION_VERSION = 1;
export const WEB_MV3_MAX_BLOCKS = 4096;
export const WEB_MV3_MAX_TEXT_CHARS = 32768;

/** One selector list for the generic text-block structure we capture. */
export const WEB_MV3_CAPTURE_SELECTOR = [
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'p', 'li', 'blockquote', 'pre', 'code', 'td', 'th', 'caption', 'summary',
  'figcaption', 'label', 'button',
  'a[href]', '[role="button"]', '[role="link"]', '[role="heading"]', '[role="textbox"]', '[role="paragraph"]',
  'input:not([type="hidden"])', 'textarea', 'select',
  '[contenteditable="true"]', '[contenteditable=""]', '[contenteditable="plaintext-only"]',
].join(', ');

const HEADING_RE = /^h([1-6])$/;
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK']);
const INPUT_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const CODE_TAGS = new Set(['PRE', 'CODE', 'KBD', 'SAMP']);

function attr(el, name) {
  if (!el || typeof el.getAttribute !== 'function') return null;
  const value = el.getAttribute(name);
  return typeof value === 'string' ? value : null;
}

/** Collapse whitespace / zero-width controls and bound untrusted text. */
export function normalizeText(text, maxChars = WEB_MV3_MAX_TEXT_CHARS) {
  if (typeof text !== 'string') return '';
  const collapsed = text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/[\u00A0\u1680\u2000-\u200D\u2028\u2029\u202F\u205F\u3000\uFEFF]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (maxChars > 0 && collapsed.length > maxChars) return collapsed.slice(0, maxChars).trimEnd();
  return collapsed;
}

function safeIdSelector(id) {
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) return null;
  return /^[A-Za-z][A-Za-z0-9_-]*$/.test(id) ? '#' + id : null;
}

/**
 * Build a reasonably stable CSS selector for an element: id when it is a
 * simple identifier, otherwise an nth-of-type path of at most five ancestors.
 */
export function buildSelector(element) {
  if (!element) return '';
  const idSelector = safeIdSelector(typeof element.id === 'string' ? element.id : '');
  if (idSelector !== null) return idSelector;
  const parts = [];
  let node = element;
  let depth = 0;
  while (node && depth < 5) {
    const tag = String(node.tagName || '').toLowerCase();
    if (tag.length === 0) break;
    if (tag === 'body' || tag === 'html') {
      parts.unshift(tag);
      break;
    }
    let index = 1;
    const parent = node.parentElement || null;
    if (parent && parent.children) {
      const siblings = Array.from(parent.children).filter(
        (child) => String(child.tagName || '').toLowerCase() === tag,
      );
      const found = siblings.indexOf(node);
      index = found >= 0 ? found + 1 : 1;
    }
    parts.unshift(tag + ':nth-of-type(' + index + ')');
    node = parent;
    depth += 1;
  }
  const joined = parts.join(' > ');
  return joined.length > 0 ? joined : String(element.tagName || '').toLowerCase();
}

function readViewport(doc, win) {
  const docEl = doc.documentElement || {};
  const width = Number(win.innerWidth || docEl.clientWidth || 0);
  const height = Number(win.innerHeight || docEl.clientHeight || 0);
  return { width: width > 0 ? width : 0, height: height > 0 ? height : 0 };
}

function readElementText(el, tag) {
  if (tag === 'INPUT' || tag === 'TEXTAREA') {
    return typeof el.value === 'string' ? el.value : '';
  }
  if (typeof el.textContent === 'string') return el.textContent;
  if (typeof el.innerText === 'string') return el.innerText;
  return '';
}

function elementIsEditable(el, tag) {
  if (el.isContentEditable === true) return true;
  const contentEditable = attr(el, 'contenteditable');
  if (contentEditable !== null && contentEditable.toLowerCase() !== 'false') return true;
  if (tag === 'TEXTAREA') return el.readOnly !== true && el.disabled !== true;
  if (tag === 'INPUT') return el.readOnly !== true && el.disabled !== true;
  if (tag === 'SELECT') return el.disabled !== true;
  return false;
}

function readBackgroundRgb(el, win) {
  if (!win || typeof win.getComputedStyle !== 'function') return undefined;
  let node = el;
  for (let depth = 0; node && depth < 32; depth += 1) {
    let style = null;
    try { style = win.getComputedStyle(node); } catch { style = null; }
    const css = style && typeof style.backgroundColor === 'string' ? style.backgroundColor.trim() : '';
    const match = /^rgba?\(\s*([0-9.]+)[,\s]+([0-9.]+)[,\s]+([0-9.]+)(?:[,\s/]+([0-9.]+%?))?\s*\)$/i.exec(css);
    if (match) {
      const alphaText = match[4];
      const alpha = alphaText === undefined ? 1 : (alphaText.endsWith('%') ? Number.parseFloat(alphaText) / 100 : Number.parseFloat(alphaText));
      if (Number.isFinite(alpha) && alpha >= 0.99) {
        const channels = [match[1], match[2], match[3]].map((part) => Math.round(Number.parseFloat(part)));
        if (channels.every((channel) => Number.isFinite(channel) && channel >= 0 && channel <= 255)) {
          return channels;
        }
      }
    }
    node = node.parentElement || node.parentNode || null;
  }
  return undefined;
}

function readFontPx(el, win) {
  if (!win || typeof win.getComputedStyle !== 'function') return undefined;
  let style = null;
  try {
    style = win.getComputedStyle(el);
  } catch {
    return undefined;
  }
  const px = Number.parseFloat(style && style.fontSize ? style.fontSize : '');
  return Number.isFinite(px) && px > 0 ? px : undefined;
}

/**
 * Convert a document-like object into the runtime WebBlock list.
 * options.refFor(element) may supply stable refs across snapshots; otherwise
 * refs are sequential ('w1', 'w2', ...) in this capture.
 */
export function collectBlocks(doc, win, options = {}) {
  const viewport = readViewport(doc, win);
  if (viewport.width <= 0 || viewport.height <= 0) {
    return { viewport, blocks: [] };
  }
  let elements = [];
  if (doc && typeof doc.querySelectorAll === 'function') {
    try {
      elements = Array.from(doc.querySelectorAll(WEB_MV3_CAPTURE_SELECTOR));
    } catch {
      elements = [];
    }
  }
  const maxBlocks = options.maxBlocks > 0 ? Math.min(options.maxBlocks, WEB_MV3_MAX_BLOCKS) : WEB_MV3_MAX_BLOCKS;
  const defaultRef = (() => { let n = 0; return () => 'w' + (++n); })();
  const refFor = typeof options.refFor === 'function' ? options.refFor : defaultRef;
  const docLang = doc && doc.documentElement ? attr(doc.documentElement, 'lang') || '' : '';
  const blocks = [];
  const seen = new Set();
  for (const el of elements) {
    if (!el) continue;
    const tag = String(el.tagName || '').toUpperCase();
    if (tag.length === 0 || SKIP_TAGS.has(tag)) continue;
    if (el.hidden === true) continue;
    if (attr(el, 'aria-hidden') === 'true') continue;
    if (typeof el.getBoundingClientRect !== 'function') continue;
    let rect;
    try {
      rect = el.getBoundingClientRect();
    } catch {
      continue;
    }
    if (!rect) continue;
    const x = Number(rect.x !== undefined ? rect.x : rect.left);
    const y = Number(rect.y !== undefined ? rect.y : rect.top);
    const width = Number(rect.width);
    const height = Number(rect.height);
    if (![x, y, width, height].every(Number.isFinite)) continue;
    if (!(width > 0) || !(height > 0)) continue;
    const visible = x < viewport.width && y < viewport.height && x + width > 0 && y + height > 0;
    if (!visible) continue;
    const password = tag === 'INPUT' && String(attr(el, 'type') || '').toLowerCase() === 'password';
    const rawText = password ? '' : readElementText(el, tag);
    const text = normalizeText(rawText, WEB_MV3_MAX_TEXT_CHARS);
    if (text.length === 0 && !password) continue;
    const key = text + '|' + Math.round(x) + '|' + Math.round(y) + '|' + Math.round(width) + '|' + Math.round(height);
    if (seen.has(key)) continue;
    seen.add(key);
    const heading = tag.toLowerCase().match(HEADING_RE);
    const role = attr(el, 'role');
    const href = tag === 'A' ? attr(el, 'href') : null;
    const lang = attr(el, 'lang') || docLang;
    const fontPx = readFontPx(el, win);
    const backgroundRgb = readBackgroundRgb(el, win);
    const block = {
      ref: String(refFor(el)),
      selector: buildSelector(el),
      tagName: tag.toLowerCase(),
      ...(role ? { role: role.slice(0, 64) } : {}),
      text,
      rect: { x, y, width, height },
      visible: true,
      ...(elementIsEditable(el, tag) ? { editable: true } : {}),
      ...(password ? { password: true } : {}),
      ...(CODE_TAGS.has(tag) ? { code: true } : {}),
      ...(heading ? { heading: Number(heading[1]) } : {}),
      ...(href ? { href } : {}),
      ...(lang ? { lang: lang.slice(0, 64) } : {}),
      ...(fontPx !== undefined ? { fontPx } : {}),
      ...(backgroundRgb !== undefined ? { backgroundRgb } : {}),
    };
    blocks.push(block);
    if (blocks.length >= maxBlocks) break;
  }
  return { viewport, blocks };
}

/** Compare two WebBlock records for structural equality. */
export function blocksEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Compute MutationObserver-style added / updated / removed sets between two
 * block lists. updated patches only the fields that changed; an absent optional
 * field in the patch leaves the previous value intact (runtime merge semantics).
 */
export function diffBlockLists(prevBlocks, nextBlocks) {
  const prev = new Map(prevBlocks.map((b) => [b.ref, b]));
  const next = new Map(nextBlocks.map((b) => [b.ref, b]));
  const added = [];
  const updated = [];
  const removed = [];
  for (const block of nextBlocks) {
    const before = prev.get(block.ref);
    if (!before) { added.push(block); continue; }
    if (blocksEqual(before, block)) continue;
    const patch = {};
    let mustReplace = false;
    for (const key of ['selector', 'tagName', 'role', 'text', 'visible', 'editable', 'password', 'code', 'heading', 'href', 'lang', 'baseline', 'fontPx', 'backgroundRgb']) {
      if (JSON.stringify(before[key]) === JSON.stringify(block[key])) continue;
      // A vanished optional field cannot be expressed as a patch (patch fields
      // are never null); replace the whole block via added instead.
      if (block[key] === undefined) { mustReplace = true; break; }
      patch[key] = block[key];
    }
    const ar = before.rect, br = block.rect;
    if (!mustReplace && (!ar || !br || ar.x !== br.x || ar.y !== br.y || ar.width !== br.width || ar.height !== br.height)) patch.rect = block.rect;
    if (mustReplace) added.push(block);
    else if (Object.keys(patch).length > 0) updated.push({ ref: block.ref, patch });
  }
  for (const block of prevBlocks) {
    if (!next.has(block.ref)) removed.push(block.ref);
  }
  return { added, updated, removed };
}

function makeDocumentKey(tabId) {
  const cryptoObj = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  const uuid = cryptoObj && typeof cryptoObj.randomUUID === 'function'
    ? cryptoObj.randomUUID()
    : (Date.now().toString(36) + '-' + Math.random().toString(36).slice(2));
  return 'web:' + tabId + ':' + uuid;
}

/** Stateful per-document capture runtime (one content script instance). */
export class WebMv3ContentRuntime {
  constructor(env = {}) {
    if (!env.document) throw new Error('WebMv3ContentRuntime requires env.document');
    this.document = env.document;
    this.window = env.window || (typeof globalThis !== 'undefined' ? globalThis : {});
    this.chrome = env.chrome || (typeof globalThis !== 'undefined' ? globalThis.chrome : null) || null;
    this.tabId = Number.isInteger(env.tabId) ? env.tabId : 0;
    this.documentKey = typeof env.documentKey === 'string' && env.documentKey
      ? env.documentKey
      : makeDocumentKey(this.tabId);
    this.now = typeof env.now === 'function' ? env.now : () => Date.now();
    this.debounceMs = Number.isFinite(env.debounceMs) ? env.debounceMs : 80;
    this.epoch = 0;
    this.lastSnapshot = null;
    this.lastError = null;
    this.started = false;
    this.timer = null;
    this.observer = null;
    this.intersectionObserver = null;
    this.refs = new WeakMap();
    this.elementsByRef = new Map();
    this.nextRefNumber = 0;
    this.listener = null;
    this.onScroll = null;
    this.onResize = null;
    this.onPageShow = null;
    this.overlayCleanup = null;
    this.lastOverlayClear = null;
  }

  readUrl() {
    if (typeof this.url === 'string') return this.url;
    const loc = this.document.location || this.window.location;
    return loc && typeof loc.href === 'string' ? loc.href : '';
  }

  readTitle() {
    return typeof this.document.title === 'string' ? this.document.title : '';
  }

  refFor(el) {
    let ref = this.refs.get(el);
    if (typeof ref === 'string') return ref;
    ref = 'w' + (++this.nextRefNumber);
    this.refs.set(el, ref);
    this.elementsByRef.set(ref, el);
    return ref;
  }

  focusRef(blocks) {
    const active = this.document.activeElement;
    if (!active) return undefined;
    let ref = this.refs.get(active);
    if (typeof ref !== 'string') {
      for (const [candidateRef, element] of this.elementsByRef) {
        if (element === active) { ref = candidateRef; break; }
        if (element && typeof element.contains === 'function') {
          try { if (element.contains(active)) { ref = candidateRef; break; } } catch { /* ignore */ }
        }
      }
    }
    if (typeof ref !== 'string') return undefined;
    return blocks.some((b) => b.ref === ref) ? ref : undefined;
  }

  collect() {
    return collectBlocks(this.document, this.window, { refFor: (el) => this.refFor(el) });
  }

  resetDocument() {
    this.documentKey = makeDocumentKey(this.tabId);
    this.epoch = 0;
    this.lastSnapshot = null;
    this.refs = new WeakMap();
    this.elementsByRef = new Map();
    this.nextRefNumber = 0;
  }

  buildSnapshot() {
    const { viewport, blocks } = this.collect();
    const scrollX = Number(this.window.scrollX || 0);
    const scrollY = Number(this.window.scrollY || 0);
    const focusedRef = this.focusRef(blocks);
    this.epoch += 1;
    return {
      kind: 'snapshot',
      protocol: WEB_MV3_EXTENSION_PROTOCOL,
      version: WEB_MV3_EXTENSION_VERSION,
      tabId: this.tabId,
      documentKey: this.documentKey,
      url: this.readUrl(),
      title: this.readTitle().slice(0, 512),
      epoch: this.epoch,
      viewport,
      scrollX: Number.isFinite(scrollX) ? scrollX : 0,
      scrollY: Number.isFinite(scrollY) ? scrollY : 0,
      ...(focusedRef !== undefined ? { focusedRef } : {}),
      blocks,
      capturedAt: this.now(),
    };
  }

  /**
   * Capture the current DOM and produce either a full snapshot (first run or
   * URL change) or a minimal delta. Returns null when nothing changed.
   */
  capture() {
    const url = this.readUrl();
    if (this.lastSnapshot !== null && this.lastSnapshot.url !== url) {
      // SPA context switch: even when no history event reaches this isolated
      // world, discard transient overlay state before the new document epoch.
      if (this.overlayCleanup) this.overlayCleanup.clear('context-switch');
      this.resetDocument();
    }
    const next = this.buildSnapshot();
    const prev = this.lastSnapshot;
    if (prev === null) {
      this.lastSnapshot = next;
      return next;
    }
    const diff = diffBlockLists(prev.blocks, next.blocks);
    let focusedChanged = false;
    if (next.focusedRef !== prev.focusedRef) focusedChanged = true;
    const viewportChanged = prev.viewport.width !== next.viewport.width
      || prev.viewport.height !== next.viewport.height;
    if (diff.added.length === 0 && diff.updated.length === 0 && diff.removed.length === 0
      && !focusedChanged && !viewportChanged
      && prev.title === next.title
      && prev.scrollX === next.scrollX && prev.scrollY === next.scrollY) {
      this.epoch -= 1;
      return null;
    }
    const delta = {
      kind: 'delta',
      protocol: WEB_MV3_EXTENSION_PROTOCOL,
      version: WEB_MV3_EXTENSION_VERSION,
      tabId: this.tabId,
      documentKey: this.documentKey,
      epoch: next.epoch,
      title: next.title,
      viewport: next.viewport,
      scrollX: next.scrollX,
      scrollY: next.scrollY,
      ...(focusedChanged
        ? { focusedRef: next.focusedRef === undefined ? null : next.focusedRef }
        : {}),
      ...(diff.added.length > 0 ? { added: diff.added } : {}),
      ...(diff.updated.length > 0 ? { updated: diff.updated } : {}),
      ...(diff.removed.length > 0 ? { removed: diff.removed } : {}),
      capturedAt: next.capturedAt,
    };
    this.lastSnapshot = next;
    return delta;
  }

  async sendData(message) {
    const runtime = this.chrome && this.chrome.runtime;
    if (!runtime || typeof runtime.sendMessage !== 'function') return false;
    try {
      await runtime.sendMessage({ type: 'newtype-web-mv3:data', message });
      return true;
    } catch (error) {
      this.lastError = error;
      return false;
    }
  }

  async flush() {
    const message = this.capture();
    if (message === null) return null;
    await this.sendData(message);
    return message;
  }

  schedule() {
    if (!this.started) return;
    if (this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush().catch((error) => { this.lastError = error; });
    }, this.debounceMs);
  }

  /**
   * Apply a runtime -> content text injection command. Validates
   * documentKey/epoch/ref/expectedText before writing textContent / value.
   */
  applyTextCommand(command) {
    const fail = (code, message) => ({
      kind: 'applyTextResult',
      protocol: WEB_MV3_EXTENSION_PROTOCOL,
      version: WEB_MV3_EXTENSION_VERSION,
      requestId: typeof command?.requestId === 'string' ? command.requestId : '',
      ok: false,
      code,
      message,
    });
    if (!command || command.kind !== 'applyText') return fail('E_WEB_BAD_COMMAND', 'unsupported command');
    if (command.protocol !== WEB_MV3_EXTENSION_PROTOCOL || command.version !== WEB_MV3_EXTENSION_VERSION) {
      return fail('E_WEB_BAD_PROTOCOL', 'protocol/version mismatch');
    }
    if (command.documentKey !== this.documentKey) return fail('E_WEB_DOCUMENT_MISMATCH', 'document changed');
    if (command.epoch !== this.epoch) return fail('E_STALE_NODE', 'stale document epoch');
    const el = this.elementsByRef.get(command.ref);
    if (!el) return fail('E_WEB_TARGET_NOT_FOUND', 'target ref not found');
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'INPUT' && String(attr(el, 'type') || '').toLowerCase() === 'password') {
      return fail('E_WEB_NOT_WRITABLE', 'password fields are read-only');
    }
    const editable = elementIsEditable(el, tag);
    if (!editable) return fail('E_WEB_NOT_WRITABLE', 'target is not editable');
    const before = normalizeText(readElementText(el, tag), WEB_MV3_MAX_TEXT_CHARS);
    if (before !== command.expectedText) return fail('E_WEB_TEXT_MISMATCH', 'target text changed since capture');
    if (typeof command.text !== 'string' || command.text.length === 0) return fail('E_WEB_BAD_TEXT', 'empty replacement text');
    if (command.text.length > WEB_MV3_MAX_TEXT_CHARS) return fail('E_WEB_BAD_TEXT', 'replacement text too long');
    try {
      if (tag === 'INPUT' || tag === 'TEXTAREA') {
        el.value = command.text;
        if (typeof el.dispatchEvent === 'function' && typeof Event === 'function') {
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }
      } else {
        el.textContent = command.text;
      }
    } catch (error) {
      return fail('E_WEB_APPLY_FAILED', error instanceof Error ? error.message : String(error));
    }
    this.schedule();
    return {
      kind: 'applyTextResult',
      protocol: WEB_MV3_EXTENSION_PROTOCOL,
      version: WEB_MV3_EXTENSION_VERSION,
      requestId: command.requestId,
      ok: true,
    };
  }

  handleCommandMessage(message) {
    if (!message || message.type !== 'newtype-web-mv3:command') return null;
    return this.applyTextCommand(message.command);
  }

  async start() {
    if (this.started) return;
    this.started = true;
    const runtime = this.chrome && this.chrome.runtime;
    if (runtime && runtime.onMessage && typeof runtime.onMessage.addListener === 'function') {
      this.listener = (message, _sender, sendResponse) => {
        const result = this.handleCommandMessage(message);
        if (result === null) return undefined;
        sendResponse({ type: 'newtype-web-mv3:commandResult', result });
        return undefined;
      };
      runtime.onMessage.addListener(this.listener);
    }
    const MutationObserverCtor = this.window.MutationObserver || globalThis.MutationObserver;
    if (typeof MutationObserverCtor === 'function' && this.document.documentElement) {
      this.observer = new MutationObserverCtor(() => this.schedule());
      try {
        this.observer.observe(this.document.documentElement, {
          subtree: true, childList: true, characterData: true,
          attributes: true, attributeFilter: ['role', 'class', 'style', 'hidden', 'aria-hidden', 'disabled', 'readonly', 'href'],
        });
      } catch { /* invalid fake document in tests */ }
    }
    const IntersectionObserverCtor = this.window.IntersectionObserver || globalThis.IntersectionObserver;
    if (typeof IntersectionObserverCtor === 'function' && this.document.body) {
      this.intersectionObserver = new IntersectionObserverCtor(() => this.schedule(), { threshold: [0, 0.01, 1] });
      try { this.intersectionObserver.observe(this.document.body); } catch { /* ignore */ }
    }
    this.onScroll = () => this.schedule();
    this.onResize = () => this.schedule();
    if (typeof this.window.addEventListener === 'function') {
      this.window.addEventListener('scroll', this.onScroll, { passive: true });
      this.window.addEventListener('resize', this.onResize, { passive: true });
      // #374 continuity: a page restored from back/forward cache keeps the
      // content-script heap (and its lastSnapshot). Force a full snapshot on
      // persisted pageshow; otherwise capture() would see no diff and the
      // runtime bridge would keep showing the intervening page forever.
      this.onPageShow = (event) => {
        if (!this.started || !event || event.persisted !== true) return;
        if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
        this.lastSnapshot = null;
        this.schedule();
      };
      this.window.addEventListener('pageshow', this.onPageShow);
    }
    // #374: transient overlays must disappear synchronously when their context
    // disappears. Capture scroll (it does not bubble), blur, visibilitychange,
    // resize and history/navigation transitions; no timer or rAF is involved.
    if (typeof this.window.addEventListener === 'function'
      && typeof this.document.addEventListener === 'function'
      && typeof this.document.querySelectorAll === 'function') {
      this.overlayCleanup = createStaleOverlayCleanup({
        window: this.window,
        document: this.document,
        onClear: (evidence) => { this.lastOverlayClear = evidence; },
      });
      this.overlayCleanup.start();
    }
    await this.flush();
  }

  stop() {
    this.started = false;
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
    if (this.overlayCleanup) {
      try { this.overlayCleanup.stop(); } catch { /* teardown is best effort */ }
      this.overlayCleanup = null;
    }
    if (this.observer && typeof this.observer.disconnect === 'function') this.observer.disconnect();
    if (this.intersectionObserver && typeof this.intersectionObserver.disconnect === 'function') this.intersectionObserver.disconnect();
    if (this.listener && this.chrome && this.chrome.runtime && this.chrome.runtime.onMessage) {
      try { this.chrome.runtime.onMessage.removeListener(this.listener); } catch { /* ignore */ }
    }
    if (this.window && typeof this.window.removeEventListener === 'function') {
      if (this.onScroll) this.window.removeEventListener('scroll', this.onScroll);
      if (this.onResize) this.window.removeEventListener('resize', this.onResize);
      if (this.onPageShow) this.window.removeEventListener('pageshow', this.onPageShow);
    }
  }
}

/** Boot hook used by content-loader.js (never runs in Node tests). */
export async function bootWebMv3ContentScript(env) {
  const documentRef = env && env.document ? env.document : globalThis.document;
  const chromeRef = env && env.chrome ? env.chrome : globalThis.chrome;
  if (!documentRef || !chromeRef || !chromeRef.runtime || !chromeRef.runtime.id) return null;
  let tabId = 0;
  try {
    const hello = await chromeRef.runtime.sendMessage({ type: 'newtype-web-mv3:hello' });
    if (hello && Number.isInteger(hello.tabId)) tabId = hello.tabId;
  } catch {
    return null;
  }
  const runtime = new WebMv3ContentRuntime({
    document: documentRef,
    window: globalThis,
    chrome: chromeRef,
    tabId,
  });
  await runtime.start();
  return runtime;
}

// Auto-start only in a real content-script context (Chrome runtime available).
// content-loader.js sets __newtypeWebMv3LoaderStarted before importing this
// module and then calls bootWebMv3ContentScript() itself; auto-starting here too
// would create two runtimes (two documentKeys) per page on the real browser.
if (
  globalThis.__newtypeWebMv3LoaderStarted !== true &&
  typeof document !== 'undefined' &&
  typeof chrome !== 'undefined' &&
  chrome && chrome.runtime && chrome.runtime.id
) {
  bootWebMv3ContentScript().catch(() => {});
}
