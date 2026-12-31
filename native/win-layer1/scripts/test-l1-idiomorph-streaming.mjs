import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const hostJs = readFileSync(new URL('../assets/l1-host/host.js', import.meta.url), 'utf8');
const indexHtml = readFileSync(new URL('../assets/l1-host/index.html', import.meta.url), 'utf8');
const vendorJs = readFileSync(new URL('../assets/l1-host/vendor/idiomorph.min.js', import.meta.url), 'utf8');
const vendorLicense = readFileSync(new URL('../assets/l1-host/vendor/idiomorph.LICENSE', import.meta.url), 'utf8');
const vendorVersions = JSON.parse(readFileSync(new URL('../assets/l1-host/vendor/versions.json', import.meta.url), 'utf8'));
const protocol = readFileSync(new URL('../assets/l1-host/protocol.md', import.meta.url), 'utf8');

function functionBody(name) {
  const start = hostJs.indexOf('function ' + name + '(');
  assert.ok(start >= 0, 'missing function ' + name);
  let depth = 0;
  let open = -1;
  for (let i = hostJs.indexOf('(', start); i < hostJs.length; i += 1) {
    if (hostJs[i] === '(') depth += 1;
    else if (hostJs[i] === ')') {
      depth -= 1;
      if (depth === 0) { open = hostJs.indexOf('{', i); break; }
    }
  }
  assert.ok(open >= 0, 'missing body for ' + name);
  depth = 0;
  for (let i = open; i < hostJs.length; i += 1) {
    if (hostJs[i] === '{') depth += 1;
    else if (hostJs[i] === '}') {
      depth -= 1;
      if (depth === 0) return hostJs.slice(start, i + 1);
    }
  }
  throw new Error('unterminated function ' + name);
}

// ---------------------------------------------------------------------------
// Dependency-free MiniDOM. Idiomorph needs a small but real subset of DOM:
// node types, attributes/Attr.setAttributeNode, child matching, [id] lookup,
// activeElement, focus, and selection; the rest of these classes only supports
// the two host-shaped stream trees this test morphs.
// ---------------------------------------------------------------------------
const XHTML_NS = 'http://www.w3.org/1999/xhtml';

class MiniAttr {
  constructor(name, value) {
    this.name = String(name);
    this.value = String(value);
    this.nodeType = 2;
  }
  cloneNode() { return new MiniAttr(this.name, this.value); }
}

function miniMatchesSimple(element, raw) {
  let rest = raw.trim();
  if (!rest) return false;
  if (rest[0] === '*') rest = rest.slice(1);
  else {
    const tag = /^[a-zA-Z][\w-]*/.exec(rest);
    if (tag) {
      if (element.localName !== tag[0].toLowerCase()) return false;
      rest = rest.slice(tag[0].length);
    }
  }
  while (rest.length > 0) {
    if (rest[0] === '.') {
      const match = /^\.([\w-]+)/.exec(rest);
      if (!match) return false;
      const classes = (element.getAttribute('class') || '').split(/\s+/).filter(Boolean);
      if (!classes.includes(match[1])) return false;
      rest = rest.slice(match[0].length);
    } else if (rest[0] === '#') {
      const match = /^#([\w-]+)/.exec(rest);
      if (!match || element.getAttribute('id') !== match[1]) return false;
      rest = rest.slice(match[0].length);
    } else if (rest[0] === '[') {
      const close = rest.indexOf(']');
      if (close < 0) return false;
      const body = rest.slice(1, close);
      rest = rest.slice(close + 1);
      const attr = /^\s*([^=\s]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\]]+)))?\s*$/.exec(body);
      if (!attr) return false;
      const name = attr[1];
      const expected = attr[2] !== undefined ? attr[2] : attr[3] !== undefined ? attr[3] : attr[4];
      if (expected === undefined) {
        if (!element.hasAttribute(name)) return false;
      } else if (element.getAttribute(name) !== String(expected).trim()) return false;
    } else {
      return false;
    }
  }
  return true;
}

function miniMatches(element, selector) {
  if (!element || element.nodeType !== 1) return false;
  return String(selector).split(',').some((part) => miniMatchesSimple(element, part));
}

class MiniNode {
  constructor(ownerDocument, nodeType, nodeName) {
    this.ownerDocument = ownerDocument;
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.nodeValue = null;
    this.parentNode = null;
    this.childNodes = [];
  }
  get parentElement() {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }
  get firstChild() { return this.childNodes[0] || null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
  get nextSibling() {
    if (!this.parentNode) return null;
    const index = this.parentNode.childNodes.indexOf(this);
    return index >= 0 ? this.parentNode.childNodes[index + 1] || null : null;
  }
  get previousSibling() {
    if (!this.parentNode) return null;
    const index = this.parentNode.childNodes.indexOf(this);
    return index > 0 ? this.parentNode.childNodes[index - 1] || null : null;
  }
  get children() { return this.childNodes.filter((child) => child.nodeType === 1); }
  get isConnected() {
    let node = this;
    while (node.parentNode) node = node.parentNode;
    return node.nodeType === 9;
  }
  getRootNode() { return this.ownerDocument || this; }
  appendChild(node) { return this.insertBefore(node, null); }
  insertBefore(node, reference) {
    if (!(node instanceof MiniNode)) throw new TypeError('insertBefore needs a mini DOM node');
    if (reference !== null && reference !== undefined && reference.parentNode !== this) {
      throw new Error('insertBefore reference is not a child');
    }
    if (node === reference) return node;
    if (node.parentNode) node.parentNode.removeChild(node);
    const index = reference === null || reference === undefined
      ? this.childNodes.length : this.childNodes.indexOf(reference);
    if (index < 0) throw new Error('insertBefore reference missing');
    this.childNodes.splice(index, 0, node);
    node.parentNode = this;
    return node;
  }
  append(...nodes) {
    for (let node of nodes) {
      if (typeof node === 'string') node = this.ownerDocument.createTextNode(node);
      this.appendChild(node);
    }
  }
  removeChild(child) {
    const index = this.childNodes.indexOf(child);
    if (index < 0) throw new Error('removeChild: node not found');
    this.childNodes.splice(index, 1);
    child.parentNode = null;
    return child;
  }
  replaceChild(newChild, oldChild) {
    const index = this.childNodes.indexOf(oldChild);
    if (index < 0) throw new Error('replaceChild: node not found');
    if (newChild !== oldChild) {
      if (newChild.parentNode) newChild.parentNode.removeChild(newChild);
      oldChild.parentNode = null;
      this.childNodes.splice(index, 1, newChild);
      newChild.parentNode = this;
    }
    return oldChild;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  contains(other) {
    for (let node = other; node; node = node.parentNode) if (node === this) return true;
    return false;
  }
  get textContent() {
    if (this.nodeType === 3 || this.nodeType === 8) return this.nodeValue || '';
    let value = '';
    for (const child of this.childNodes) value += child.textContent;
    return value;
  }
  set textContent(value) {
    if (this.nodeType === 3 || this.nodeType === 8) { this.nodeValue = String(value === undefined || value === null ? '' : value); return; }
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    const text = String(value === undefined || value === null ? '' : value);
    if (text.length > 0) this.appendChild(this.ownerDocument.createTextNode(text));
  }
  querySelectorAll(selector) {
    const found = [];
    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 1) {
          if (miniMatches(child, selector)) found.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}
MiniNode.ELEMENT_NODE = 1;
MiniNode.TEXT_NODE = 3;
MiniNode.COMMENT_NODE = 8;
MiniNode.DOCUMENT_NODE = 9;
MiniNode.DOCUMENT_FRAGMENT_NODE = 11;

class MiniText extends MiniNode {
  constructor(ownerDocument, value) {
    super(ownerDocument, 3, '#text');
    this.nodeValue = String(value === undefined || value === null ? '' : value);
  }
  cloneNode() { return new MiniText(this.ownerDocument, this.nodeValue); }
}

class MiniElement extends MiniNode {
  constructor(ownerDocument, tagName) {
    super(ownerDocument, 1, String(tagName).toUpperCase());
    this.tagName = this.nodeName;
    this.localName = String(tagName).toLowerCase();
    this.namespaceURI = XHTML_NS;
    this._attrs = new Map();
    this.dataset = {};
    this.style = {};
  }
  get attributes() {
    return Array.from(this._attrs.entries(), ([name, value]) => new MiniAttr(name, value));
  }
  getAttribute(name) {
    const key = String(name).toLowerCase();
    return this._attrs.has(key) ? this._attrs.get(key) : null;
  }
  setAttribute(name, value) {
    this._attrs.set(String(name).toLowerCase(), String(value));
  }
  setAttributeNode(attr) {
    this._attrs.set(String(attr.name).toLowerCase(), String(attr.value));
  }
  hasAttribute(name) { return this._attrs.has(String(name).toLowerCase()); }
  removeAttribute(name) { this._attrs.delete(String(name).toLowerCase()); }
  getAttributeNames() { return [...this._attrs.keys()]; }
  get id() { return this.getAttribute('id') || ''; }
  set id(value) { this.setAttribute('id', value); }
  get className() { return this.getAttribute('class') || ''; }
  set className(value) { this.setAttribute('class', value); }
  get type() { return this.getAttribute('type') || (this.localName === 'input' ? 'text' : ''); }
  get value() { return this._value !== undefined ? this._value : (this.getAttribute('value') || ''); }
  set value(value) { this._value = String(value); }
  setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
  focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  matches(selector) { return miniMatches(this, selector); }
  cloneNode(deep = false) {
    const copy = new MiniElement(this.ownerDocument, this.localName);
    for (const [name, value] of this._attrs) copy._attrs.set(name, value);
    if (deep) for (const child of this.childNodes) copy.appendChild(child.cloneNode(true));
    return copy;
  }
}

class MiniDocument extends MiniNode {
  constructor() {
    super(null, 9, '#document');
    this.ownerDocument = this;
    const html = new MiniElement(this, 'html');
    const body = new MiniElement(this, 'body');
    this.documentElement = html;
    this.body = body;
    html.appendChild(body);
    this.appendChild(html);
    this.activeElement = body;
  }
  createElement(tagName) { return new MiniElement(this, tagName); }
  createTextNode(value) { return new MiniText(this, value); }
  getElementById(id) {
    for (const element of this.querySelectorAll('[id]')) {
      if (element.getAttribute('id') === id) return element;
    }
    return null;
  }
}

function streamTree(doc, text, options = {}) {
  const section = doc.createElement('section');
  section.setAttribute('class', 'l1-component l1-type-text l1-frameless');
  section.setAttribute('data-component-id', 'stream-1');
  section.setAttribute('data-component-type', 'text');
  const content = doc.createElement('div');
  content.setAttribute('class', 'l1-body-text l1-surface' + (options.settled ? ' l1-stream-settled' : ''));
  const textNode = doc.createTextNode(text);
  content.appendChild(textNode);
  section.appendChild(content);
  const focus = doc.createElement('span');
  focus.setAttribute('class', 'l1-focus-anchor');
  focus.tabIndex = 0;
  section.appendChild(focus);
  const handle = doc.createElement('span');
  handle.setAttribute('class', 'l1-drag-handle');
  handle.setAttribute('aria-hidden', 'true');
  section.appendChild(handle);
  return { section, content, textNode, focus, handle };
}

function loadIdiomorphApi(doc) {
  const context = vm.createContext({
    document: doc, console, Node: MiniNode, Element: MiniElement, Document: MiniDocument,
  });
  vm.runInContext(vendorJs + '\n;globalThis.Idiomorph = Idiomorph;', context, { filename: 'idiomorph.min.js' });
  const start = hostJs.indexOf('// <l1-idiomorph-stream-pure>');
  const end = hostJs.indexOf('// </l1-idiomorph-stream-pure>');
  assert.ok(start >= 0 && end > start, 'missing l1-idiomorph-stream-pure block');
  vm.runInContext(
    hostJs.slice(start, end)
      + '\n;globalThis.__morphApi = { streamMorphAllowed, streamMorphSafe, morphStreamingSection };',
    context,
    { filename: 'host.js#l1-idiomorph-stream' },
  );
  return { api: context.__morphApi, context, Idiomorph: context.Idiomorph };
}

test('vendor: Idiomorph 0.9.0 is a local zero-dependency 0BSD min bundle with license and provenance', () => {
  assert.ok(vendorJs.startsWith('/*! Idiomorph v0.9.0 | 0BSD (Zero-Clause BSD) | https://github.com/bigskysoftware/idiomorph'));
  assert.ok(vendorJs.includes('var Idiomorph='));
  assert.equal(/\beval\s*\(|new Function|Function\s*\(/.test(vendorJs), false, 'Idiomorph must stay CSP-safe (no eval)');
  assert.match(vendorLicense, /Zero-Clause BSD/);
  const digest = createHash('sha256').update(vendorJs).digest('hex');
  assert.equal(digest, vendorVersions.idiomorph.sha256);
  assert.equal(vendorVersions.idiomorph.version, '0.9.0');
  assert.equal(vendorVersions.idiomorph.license, '0BSD');
  assert.equal(vendorVersions.idiomorph.path, 'vendor/idiomorph.min.js');
  assert.match(vendorVersions.idiomorph.upstream, /github\.com\/bigskysoftware\/idiomorph$/);
  assert.ok(indexHtml.includes('<script src="./vendor/idiomorph.min.js" defer></script>'));
  assert.ok(indexHtml.indexOf('./vendor/idiomorph.min.js') < indexHtml.indexOf('./host.js'));
  assert.ok(indexHtml.includes("script-src 'self'"));
  assert.ok(protocol.includes('Idiomorph'));
});

test('wiring: host marks begin/delta/ready and morphs only body-to-body streaming safely', () => {
  const mount = functionBody('mountComponent');
  const render = functionBody('renderIncoming');
  for (const token of [
    "typeof Idiomorph !== 'undefined'",
    'Idiomorph.morph(existing, nextNode, {',
    'morphStyle: \'outerHTML\'',
    'restoreFocus: true',
    'ignoreActiveValue: true',
    'component.__l1StreamMorph === true',
    'component.__l1StreamSkeleton !== true',
    "existing.dataset.streamState === 'skeleton'",
  ]) assert.ok(hostJs.includes(token), 'host missing Idiomorph wiring token: ' + token);
  assert.ok(mount.includes('morphStreamingSection(existing, node)'));
  assert.ok(mount.includes("typeof Idiomorph !== 'undefined'"));
  assert.ok(render.includes("merged.__l1StreamMorph = op === 'begin' || op === 'delta' || op === 'ready'"));
  assert.equal(hostJs.includes('.focus('), false, 'host must not call focus itself; Idiomorph restoreFocus owns it');
});

test('guard: stream morph helpers return false without Idiomorph (legacy partial-extraction VM path)', () => {
  const doc = new MiniDocument();
  const context = vm.createContext({ document: doc, console, Node: MiniNode, Element: MiniElement, Document: MiniDocument });
  const start = hostJs.indexOf('// <l1-idiomorph-stream-pure>');
  const end = hostJs.indexOf('// </l1-idiomorph-stream-pure>');
  vm.runInContext(hostJs.slice(start, end)
    + '\n;globalThis.__morphApi = { streamMorphAllowed, streamMorphSafe, morphStreamingSection };', context);
  const oldTree = streamTree(doc, 'Hel');
  const newTree = streamTree(doc, 'Hello');
  assert.equal(context.__morphApi.streamMorphAllowed({ __l1StreamMorph: true, __l1StreamSkeleton: false }), true);
  assert.equal(context.__morphApi.streamMorphAllowed({ __l1StreamMorph: true, __l1StreamSkeleton: true }), false);
  assert.equal(context.__morphApi.streamMorphAllowed({ __l1StreamMorph: false }), false);
  assert.equal(context.__morphApi.morphStreamingSection(oldTree.section, newTree.section), false);
  assert.equal(context.__morphApi.streamMorphSafe(oldTree.section, newTree.section), true);
});

test('Idiomorph passes restoreFocus/ignoreActiveValue and preserves root + text identity and focus', () => {
  const doc = new MiniDocument();
  const { api, context, Idiomorph } = loadIdiomorphApi(doc);
  const oldTree = streamTree(doc, 'Hel');
  doc.body.appendChild(oldTree.section);
  oldTree.focus.focus();
  assert.equal(doc.activeElement, oldTree.focus);
  const newTree = streamTree(doc, 'Hello world');
  assert.equal(api.streamMorphSafe(oldTree.section, newTree.section), true);

  let captured = null;
  const original = Idiomorph.morph;
  Idiomorph.morph = function (target, replacement, config) {
    captured = config;
    return original.call(Idiomorph, target, replacement, config);
  };
  assert.equal(api.morphStreamingSection(oldTree.section, newTree.section), true);
  assert.equal(captured.restoreFocus, true);
  assert.equal(captured.ignoreActiveValue, true);
  assert.equal(captured.morphStyle, 'outerHTML');

  assert.equal(doc.body.firstChild, oldTree.section, 'morph keeps the host section root');
  assert.equal(oldTree.section.querySelector('.l1-body-text'), oldTree.content, 'category content node identity survives');
  assert.equal(oldTree.content.firstChild, oldTree.textNode, 'token text node identity survives');
  assert.equal(oldTree.textNode.nodeValue, 'Hello world', 'the leaf text value is updated in place');
  assert.equal(doc.activeElement, oldTree.focus, 'focused sibling stays focused after a token delta');
  assert.equal(oldTree.section.querySelector('.l1-focus-anchor'), oldTree.focus, 'the focused sibling identity also survives');
  assert.equal(oldTree.section.parentNode, doc.body);
  assert.equal(doc.documentElement.childNodes.length, 1, 'Idiomorph pantry is removed after morph');
  assert.equal(context.Idiomorph.morph, Idiomorph.morph);
});

test('active input focus, selection and value are protected by ignoreActiveValue during a morph', () => {
  const doc = new MiniDocument();
  const { api } = loadIdiomorphApi(doc);
  const oldSection = doc.createElement('section');
  oldSection.setAttribute('data-component-id', 'stream-input');
  const oldContent = doc.createElement('div');
  oldContent.setAttribute('class', 'l1-body-text l1-surface');
  const oldInput = doc.createElement('input');
  oldInput.setAttribute('id', 'token-input');
  oldInput.setAttribute('value', 'ab');
  oldInput.value = 'ab';
  oldContent.appendChild(oldInput);
  oldSection.appendChild(oldContent);
  doc.body.appendChild(oldSection);
  oldInput.selectionStart = 1;
  oldInput.selectionEnd = 2;
  oldInput.focus();
  assert.equal(doc.activeElement, oldInput);

  const newSection = doc.createElement('section');
  newSection.setAttribute('data-component-id', 'stream-input');
  const newContent = doc.createElement('div');
  newContent.setAttribute('class', 'l1-body-text l1-surface');
  const newInput = doc.createElement('input');
  newInput.setAttribute('id', 'token-input');
  newInput.setAttribute('value', 'abcdef');
  newInput.setAttribute('aria-label', 'Token input');
  newContent.appendChild(newInput);
  newSection.appendChild(newContent);

  assert.equal(api.streamMorphSafe(oldSection, newSection), false, 'interactive nodes keep their lifecycle-safe remount path');
  assert.equal(api.morphStreamingSection(oldSection, newSection), true);
  assert.equal(doc.activeElement, oldInput, 'restoreFocus keeps the active input');
  assert.equal(oldInput.selectionStart, 1);
  assert.equal(oldInput.selectionEnd, 2);
  assert.equal(oldInput.value, 'ab', 'ignoreActiveValue leaves the active input value alone');
  assert.equal(oldInput.getAttribute('aria-label'), 'Token input', 'non-active-value attributes still morph');
});
