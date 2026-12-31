/**
 * Minimal dependency-free DOM used only by catalog unit tests.
 * Supports exactly the standard APIs the catalog/widgets consume:
 * createElement/createTextNode, attributes, textContent, child insertion/removal,
 * compatibility nodeValue updates, event-handler properties and bubbling events.
 */
class FakeNode {
  constructor(ownerDocument) {
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
  }
  get firstChild() { return this.childNodes[0] || null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
  get nextSibling() {
    if (!this.parentNode) return null;
    const index = this.parentNode.childNodes.indexOf(this);
    return index >= 0 ? this.parentNode.childNodes[index + 1] || null : null;
  }
  appendChild(child) { return this.insertBefore(child, null); }
  insertBefore(child, reference = null) {
    if (!child || !(child instanceof FakeNode)) throw new TypeError('insertBefore needs a fake DOM node');
    if (reference !== null && reference.parentNode !== this) throw new Error('insertBefore reference is not a child');
    if (child === reference) return child;
    if (child.parentNode) child.parentNode.removeChild(child);
    const index = reference === null ? this.childNodes.length : this.childNodes.indexOf(reference);
    if (index < 0) throw new Error('insertBefore reference missing');
    this.childNodes.splice(index, 0, child);
    child.parentNode = this;
    return child;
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
    if (newChild === oldChild) return oldChild;
    if (newChild.parentNode) newChild.parentNode.removeChild(newChild);
    oldChild.parentNode = null;
    this.childNodes.splice(index, 1, newChild);
    newChild.parentNode = this;
    return oldChild;
  }
  get textContent() {
    if (this.nodeType === 3 || this.nodeType === 8) return this.nodeValue ?? '';
    let value = '';
    for (const child of this.childNodes) value += child.textContent;
    return value;
  }
  set textContent(value) {
    if (this.nodeType === 3 || this.nodeType === 8) { this.nodeValue = String(value ?? ''); return; }
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    const text = String(value ?? '');
    if (text.length > 0) this.appendChild(this.ownerDocument.createTextNode(text));
  }
  get children() { return this.childNodes.filter((child) => child.nodeType === 1); }
}

export class FakeText extends FakeNode {
  constructor(ownerDocument, value) {
    super(ownerDocument);
    this.nodeType = 3;
    this.nodeName = '#text';
    this.nodeValue = String(value ?? '');
  }
}

export class FakeElement extends FakeNode {
  constructor(ownerDocument, tagName) {
    super(ownerDocument);
    this.nodeType = 1;
    this.tagName = String(tagName).toUpperCase();
    this.nodeName = this.tagName;
    this.attributes = new Map();
    this.listeners = new Map();
  }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  setAttribute(name, value) { this.attributes.set(String(name), String(value)); }
  removeAttribute(name) { this.attributes.delete(String(name)); }
  hasAttribute(name) { return this.attributes.has(name); }
  getAttributeNames() { return [...this.attributes.keys()]; }
  get className() { return this.getAttribute('class') || ''; }
  set className(value) { this.setAttribute('class', String(value)); }
  get id() { return this.getAttribute('id') || ''; }
  set id(value) { this.setAttribute('id', String(value)); }
  click() {
    if (this.hasAttribute('disabled')) return undefined;
    if (typeof this.onclick !== 'function') return undefined;
    const event = createEvent('click', this);
    let prevented = false;
    event.preventDefault = () => { prevented = true; };
    const result = this.onclick.call(this, event);
    return prevented ? false : result;
  }
  addEventListener(type, handler) {
    if (typeof handler !== 'function') return;
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }
  removeEventListener(type, handler) {
    const list = this.listeners.get(type);
    if (!list) return;
    const index = list.indexOf(handler);
    if (index >= 0) list.splice(index, 1);
  }
  dispatchEvent(event) {
    if (event && !event.target) event.target = this;
    let node = this;
    while (node) {
      if (event) event.currentTarget = node;
      if (node.listeners) {
        for (const handler of [...(node.listeners.get(event.type) || [])]) {
          handler.call(node, event);
          if (event.cancelBubble) return !event.defaultPrevented;
        }
      }
      const propertyHandler = node['on' + event.type];
      if (typeof propertyHandler === 'function') propertyHandler.call(node, event);
      if (!event.bubbles || event.cancelBubble) break;
      node = node.parentNode;
    }
    return !event.defaultPrevented;
  }
  cloneNode(deep = false) {
    const copy = new FakeElement(this.ownerDocument, this.tagName);
    for (const [name, value] of this.attributes) copy.setAttribute(name, value);
    for (const prop of ['onclick', 'ondblclick', 'onchange', 'oninput', 'onkeydown']) {
      if (typeof this[prop] === 'function') copy[prop] = this[prop];
    }
    if (deep) for (const child of this.childNodes) copy.appendChild(child.cloneNode(true));
    return copy;
  }
}

class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = init.bubbles === true;
    this.composed = init.composed === true;
    this.detail = init.detail;
    this.target = null;
    this.currentTarget = null;
    this.defaultPrevented = false;
    this.cancelBubble = false;
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.cancelBubble = true; }
}
FakeEvent.prototype.constructor = FakeEvent;

function createEvent(type, target) {
  const event = new FakeEvent(type, { bubbles: true });
  event.target = target;
  return event;
}

export class FakeDocument {
  constructor() {
    this.defaultView = { CustomEvent: FakeEvent };
  }
  createElement(tagName) { return new FakeElement(this, tagName); }
  createTextNode(value) { return new FakeText(this, value); }
}

export function createFakeDocument() { return new FakeDocument(); }

export function allNodes(root) {
  const nodes = [];
  const walk = (node) => {
    for (const child of node.childNodes) {
      nodes.push(child);
      if (child.nodeType === 1) walk(child);
    }
  };
  walk(root);
  return nodes;
}

export function allElements(root) {
  return allNodes(root).filter((node) => node.nodeType === 1);
}

export function findByPart(root, part) {
  return allElements(root).filter((node) => node.getAttribute('data-ui-part') === part);
}

export function findByAttr(root, name, value) {
  return allElements(root).filter((node) => node.getAttribute(name) === value);
}

export function styleMap(element) {
  const out = {};
  for (const declaration of (element.getAttribute('style') || '').split(';')) {
    const colon = declaration.indexOf(':');
    if (colon < 0) continue;
    out[declaration.slice(0, colon).trim()] = declaration.slice(colon + 1).trim();
  }
  return out;
}
