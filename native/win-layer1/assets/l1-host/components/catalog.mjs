/**
 * Newtype Universal UI Component Catalog (issue #342, A2/A3 L1 foundation).
 *
 * A dependency-free, hot-reloadable ES module catalog: model payloads are compact
 * structured JSON props, never hand-written HTML/CSS/SVG. It offers a minimal
 * schema DSL, a typed component registry, an A2UI-style action boundary, and an
 * Idiomorph-inspired zero-flicker patchElement() that preserves DOM node identity
 * and mutates only changed attributes/text/children.
 *
 * This module is intentionally standalone: host.js does not import it yet, so the
 * catalog can ship without colliding with host-wiring work.
 */

export const COMPONENT_CATALOG_VERSION = 1;
export const COMPONENT_ACTION_TYPE = 'newtype.ui-action';
export const COMPONENT_ACTION_EVENT = 'newtype:ui-action';
export const PATCH_KEY_ATTRIBUTE = 'data-ui-key';
export const COMPONENT_ROOT_ATTRIBUTE = 'data-l1-ui-component';

const COMPONENT_TYPE_RE = /^[a-z][a-z0-9_-]*$/;
const ACTION_NAME_RE = /^[a-z][a-z0-9_.-]*$/i;
const COLOR_HEX_RE = /^#[0-9a-fA-F]{3,8}$/;
const COLOR_FUNC_RE = /^(?:rgb|rgba|hsl|hsla)\([0-9a-zA-Z.%+\s,/()-]+\)$/i;
const COLOR_VAR_RE = /^var\(--[a-z0-9-]+\)$/i;
const COLOR_KEYWORD_RE = /^[a-z][a-z0-9-]*$/i;
const CSS_LENGTH_RE = /^(?:0|\d+(?:\.\d+)?(?:px|em|rem))$/i;

export function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function joinPath(base, key) {
  return base + (typeof key === 'number' ? '[' + key + ']' : '.' + key);
}

/** A safe CSS colour: hex, rgb()/hsl() functions, a var() token, or a keyword. */
export function isSafeCssColor(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 80) return false;
  return COLOR_HEX_RE.test(trimmed) || COLOR_FUNC_RE.test(trimmed)
    || COLOR_VAR_RE.test(trimmed) || COLOR_KEYWORD_RE.test(trimmed);
}

export function isSafeCssLengthOrNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 && value <= 512;
  return typeof value === 'string' && CSS_LENGTH_RE.test(value.trim());
}

/**
 * Lightweight schema builders. They are deliberately not JSON Schema: only type,
 * required/optional membership, bounds, enumerations and nested arrays/objects are
 * needed for untrusted structured UI props. Every validation result is JSON-safe.
 */
function withKind(kind, options = {}) {
  return Object.freeze({ ...options, kind });
}

export const schema = Object.freeze({
  any: (options = {}) => withKind('any', options),
  string: (options = {}) => withKind('string', options),
  color: (options = {}) => withKind('color', options),
  number: (options = {}) => withKind('number', options),
  integer: (options = {}) => withKind('integer', options),
  boolean: (options = {}) => withKind('boolean', options),
  literal: (value, options = {}) => withKind('literal', { ...options, value }),
  enum: (values, options = {}) => {
    if (!Array.isArray(values) || values.length === 0) throw new TypeError('schema.enum needs a non-empty values array');
    return withKind('enum', { ...options, values: Object.freeze([...values]) });
  },
  array: (items, options = {}) => withKind('array', { ...options, items }),
  object: (fields, options = {}) => {
    if (!isPlainObject(fields)) throw new TypeError('schema.object needs a fields object');
    return withKind('object', { ...options, fields });
  },
  union: (choices, options = {}) => {
    if (!Array.isArray(choices) || choices.length === 0) throw new TypeError('schema.union needs non-empty choices');
    return withKind('union', { ...options, choices: Object.freeze([...choices]) });
  },
  nullable: (inner, options = {}) => withKind('nullable', { ...options, inner }),
  optional: (inner) => Object.freeze({ ...inner, optional: true }),
});
export const s = schema;

function pushIssue(errors, path, message) {
  errors.push({ path, message });
}

function validateNode(value, schemaNode, path, errors) {
  if (!schemaNode || typeof schemaNode !== 'object' || typeof schemaNode.kind !== 'string') {
    pushIssue(errors, path, 'has an invalid schema definition');
    return;
  }
  if (schemaNode.kind === 'nullable' && value === null) return;

  if (value === undefined) {
    pushIssue(errors, path, 'is required');
    return;
  }

  switch (schemaNode.kind) {
    case 'any':
      return;
    case 'nullable':
      validateNode(value, schemaNode.inner, path, errors);
      return;
    case 'literal':
      if (value !== schemaNode.value) pushIssue(errors, path, 'must equal ' + String(schemaNode.value));
      return;
    case 'enum':
      if (!schemaNode.values.includes(value)) {
        pushIssue(errors, path, 'must be one of: ' + schemaNode.values.map(String).join(', '));
      }
      return;
    case 'string':
      if (typeof value !== 'string') {
        pushIssue(errors, path, 'must be a string');
        return;
      }
      if (schemaNode.minLength !== undefined && value.length < schemaNode.minLength) {
        pushIssue(errors, path, 'must be at least ' + schemaNode.minLength + ' characters');
      }
      if (schemaNode.maxLength !== undefined && value.length > schemaNode.maxLength) {
        pushIssue(errors, path, 'must be at most ' + schemaNode.maxLength + ' characters');
      }
      if (schemaNode.pattern !== undefined && !(schemaNode.pattern instanceof RegExp ? schemaNode.pattern : new RegExp(schemaNode.pattern)).test(value)) {
        pushIssue(errors, path, 'has an invalid format');
      }
      return;
    case 'color':
      if (typeof value !== 'string') {
        pushIssue(errors, path, 'must be a CSS colour string');
        return;
      }
      if (!isSafeCssColor(value)) pushIssue(errors, path, 'must be a safe CSS colour (hex, rgb/hsl function, var token, or keyword)');
      return;
    case 'number':
    case 'integer': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        pushIssue(errors, path, 'must be a finite number');
        return;
      }
      if (schemaNode.kind === 'integer' && !Number.isSafeInteger(value)) {
        pushIssue(errors, path, 'must be a safe integer');
        return;
      }
      if (schemaNode.min !== undefined && value < schemaNode.min) pushIssue(errors, path, 'must be >= ' + schemaNode.min);
      if (schemaNode.max !== undefined && value > schemaNode.max) pushIssue(errors, path, 'must be <= ' + schemaNode.max);
      return;
    }
    case 'boolean':
      if (typeof value !== 'boolean') pushIssue(errors, path, 'must be a boolean');
      return;
    case 'array': {
      if (!Array.isArray(value)) {
        pushIssue(errors, path, 'must be an array');
        return;
      }
      if (schemaNode.minItems !== undefined && value.length < schemaNode.minItems) {
        pushIssue(errors, path, 'must contain at least ' + schemaNode.minItems + ' items');
      }
      if (schemaNode.maxItems !== undefined && value.length > schemaNode.maxItems) {
        pushIssue(errors, path, 'must contain at most ' + schemaNode.maxItems + ' items');
      }
      for (let index = 0; index < value.length; index += 1) {
        validateNode(value[index], schemaNode.items || schema.any(), joinPath(path, index), errors);
      }
      return;
    }
    case 'object': {
      if (!isPlainObject(value)) {
        pushIssue(errors, path, 'must be an object');
        return;
      }
      const fields = schemaNode.fields || {};
      for (const fieldName of Object.keys(fields)) {
        const fieldSchema = fields[fieldName];
        const present = Object.prototype.hasOwnProperty.call(value, fieldName) && value[fieldName] !== undefined;
        if (!present) {
          if (fieldSchema && fieldSchema.optional !== true) pushIssue(errors, joinPath(path, fieldName), 'is required');
          continue;
        }
        validateNode(value[fieldName], fieldSchema, joinPath(path, fieldName), errors);
      }
      if (schemaNode.additionalProperties !== true) {
        for (const key of Object.keys(value)) {
          if (!Object.prototype.hasOwnProperty.call(fields, key)) pushIssue(errors, joinPath(path, key), 'is not an allowed prop');
        }
      }
      return;
    }
    case 'union': {
      const alternatives = schemaNode.choices || [];
      for (const choice of alternatives) {
        const trial = [];
        validateNode(value, choice, path, trial);
        if (trial.length === 0) return;
      }
      pushIssue(errors, path, 'does not match any allowed schema');
      return;
    }
    default:
      pushIssue(errors, path, 'uses unsupported schema kind: ' + schemaNode.kind);
  }
}

/** Validate a value against a schema and return JSON-safe {path,message} issues. */
export function validateValue(value, schemaNode, path = '$') {
  const errors = [];
  validateNode(value, schemaNode, path, errors);
  return errors;
}

export function formatValidationIssues(issues) {
  return issues.map((issue) => issue.path + ': ' + issue.message).join('; ');
}

/** Validate a props object against a definition or directly against a schema. */
export function validateProps(schemaOrDefinition, props) {
  const schemaNode = schemaOrDefinition && schemaOrDefinition.schema ? schemaOrDefinition.schema : schemaOrDefinition;
  const errors = validateValue(props === undefined ? {} : props, schemaNode, 'props');
  return { ok: errors.length === 0, errors };
}

export class CatalogValidationError extends Error {
  constructor(type, errors) {
    super('Invalid props for component ' + type + ': ' + formatValidationIssues(errors));
    this.name = 'CatalogValidationError';
    this.type = type;
    this.errors = errors;
  }
}

export function defineComponent(definition) {
  if (!isPlainObject(definition)) throw new TypeError('component definition must be a plain object');
  if (typeof definition.type !== 'string' || !COMPONENT_TYPE_RE.test(definition.type)) {
    throw new TypeError('component type must be a lowercase identifier');
  }
  if (!isPlainObject(definition.schema)) throw new TypeError('component ' + definition.type + ' needs a schema');
  if (typeof definition.render !== 'function') throw new TypeError('component ' + definition.type + ' needs a render function');
  if (definition.validate !== undefined && typeof definition.validate !== 'function') {
    throw new TypeError('component ' + definition.type + ' validate must be a function');
  }
  return Object.freeze({ summary: '', ...definition });
}

/**
 * Registry + lightweight schema validator. Definitions are immutable and explicitly
 * registered (no global side effects); the same instance can render any surface.
 */
export class ComponentCatalog {
  constructor(definitions = []) {
    this.definitions = new Map();
    for (const definition of definitions) this.register(definition);
  }

  register(definition) {
    const normalized = defineComponent(definition);
    if (this.definitions.has(normalized.type)) throw new TypeError('duplicate component type: ' + normalized.type);
    this.definitions.set(normalized.type, normalized);
    return normalized;
  }

  has(type) {
    return this.definitions.has(type);
  }

  get(type) {
    return this.definitions.get(type);
  }

  list() {
    return [...this.definitions.values()].sort((a, b) => a.type.localeCompare(b.type));
  }

  validate(type, props) {
    const definition = this.definitions.get(type);
    if (!definition) {
      return { ok: false, errors: [{ path: 'type', message: 'unknown component type: ' + String(type) }] };
    }
    const base = validateProps(definition, props === undefined ? {} : props);
    if (!base.ok) return base;
    const extraErrors = [];
    if (typeof definition.validate === 'function') {
      const refined = definition.validate(props);
      if (Array.isArray(refined)) {
        for (const issue of refined) {
          if (typeof issue === 'string') extraErrors.push({ path: 'props', message: issue });
          else if (issue && typeof issue === 'object') {
            extraErrors.push({ path: typeof issue.path === 'string' ? issue.path : 'props', message: String(issue.message ?? 'is invalid') });
          }
        }
      }
    }
    return { ok: extraErrors.length === 0, errors: extraErrors };
  }

  /**
   * Validate and render one component into a fresh DOM subtree. Context is the
   * A2UI-style boundary: surfaceId/componentId identify the host surface and
   * onAction receives every widget action as a unified detail object.
   */
  render(spec, context = {}) {
    if (!isPlainObject(spec) || typeof spec.type !== 'string') {
      throw new TypeError('component spec must be an object with a string type');
    }
    const props = spec.props === undefined ? {} : spec.props;
    const result = this.validate(spec.type, props);
    if (!result.ok) throw new CatalogValidationError(spec.type, result.errors);
    const definition = this.definitions.get(spec.type);
    const document = context.document || globalThis.document;
    if (!document || typeof document.createElement !== 'function') {
      throw new TypeError('a document with createElement is required to render components');
    }
    const componentId = spec.id !== undefined ? String(spec.id) : (context.componentId !== undefined ? String(context.componentId) : null);
    const surfaceId = context.surfaceId !== undefined ? String(context.surfaceId) : (spec.surfaceId !== undefined ? String(spec.surfaceId) : null);
    const renderContext = Object.freeze({
      ...context,
      document,
      componentType: definition.type,
      componentId,
      surfaceId,
    });
    const node = definition.render(props, renderContext);
    if (!node || typeof node !== 'object' || node.nodeType !== 1) {
      throw new TypeError('component ' + definition.type + ' render must return one DOM element');
    }
    node.setAttribute(COMPONENT_ROOT_ATTRIBUTE, definition.type);
    if (componentId !== null) node.setAttribute('data-l1-ui-id', componentId);
    if (surfaceId !== null) node.setAttribute('data-l1-ui-surface', surfaceId);
    return node;
  }

  /** Call an optional lifecycle hook after the caller has appended the node. */
  afterMount(node, spec, context = {}) {
    const definition = this.definitions.get(spec.type);
    if (definition && typeof definition.afterMount === 'function') {
      const props = spec.props === undefined ? {} : spec.props;
      const renderContext = Object.freeze({
        ...context,
        document: context.document || globalThis.document,
        componentType: spec.type,
        componentId: spec.id !== undefined ? String(spec.id) : (context.componentId !== undefined ? String(context.componentId) : null),
        surfaceId: context.surfaceId !== undefined ? String(context.surfaceId) : (spec.surfaceId !== undefined ? String(spec.surfaceId) : null),
      });
      return definition.afterMount(node, props, renderContext);
    }
    return undefined;
  }

  /** Render the next spec and morph it into the existing root element. */
  patch(element, spec, context = {}) {
    const next = this.render(spec, context);
    return patchElement(element, next);
  }
}

export function createCatalog(definitions = []) {
  return new ComponentCatalog(definitions);
}

/**
 * Create the unified action detail sent from a widget to the host. The shape is
 * intentionally small and identical for every widget and surface.
 */
export function createComponentAction(context = {}, action, payload) {
  if (typeof action !== 'string' || !ACTION_NAME_RE.test(action)) {
    throw new TypeError('component action must be a non-empty identifier');
  }
  const componentId = context.componentId === undefined || context.componentId === null ? null : String(context.componentId);
  const surfaceId = context.surfaceId === undefined || context.surfaceId === null ? null : String(context.surfaceId);
  const componentType = context.componentType === undefined || context.componentType === null ? null : String(context.componentType);
  return Object.freeze({
    type: COMPONENT_ACTION_TYPE,
    version: 1,
    surfaceId,
    componentId,
    componentType,
    action,
    payload: payload === undefined ? null : payload,
  });
}

/**
 * Emit one widget action. The injected onAction callback is the direct host
 * transport; when absent we dispatch a bubbling DOM CustomEvent as a fallback.
 */
export function emitComponentAction(node, context = {}, action, payload) {
  const detail = createComponentAction(context, action, payload);
  if (context && typeof context.onAction === 'function') {
    context.onAction(detail);
    return detail;
  }
  if (node && typeof node.dispatchEvent === 'function') {
    const view = node.ownerDocument && node.ownerDocument.defaultView;
    const EventCtor = (view && view.CustomEvent) || globalThis.CustomEvent;
    if (typeof EventCtor === 'function') {
      node.dispatchEvent(new EventCtor(COMPONENT_ACTION_EVENT, { bubbles: true, composed: true, detail }));
    }
  }
  return detail;
}

/* ------------------------------------------------------------------------- *
 * Zero-flicker DOM patching (Idiomorph-inspired)
 * ------------------------------------------------------------------------- */

const EVENT_HANDLER_PROPERTIES = Object.freeze([
  'onclick', 'ondblclick', 'onmousedown', 'onmouseup', 'onpointerdown', 'onpointerup',
  'onpointermove', 'onpointerover', 'onpointerout', 'onpointercancel',
  'onfocus', 'onblur', 'oninput', 'onchange', 'onkeydown', 'onkeyup', 'onkeypress',
]);

function nodeChildren(node) {
  return Array.from(node.childNodes || []);
}

function patchKind(node) {
  if (!node || typeof node !== 'object') return 'invalid';
  if (node.nodeType === 1) return 'element:' + String(node.tagName || '').toUpperCase();
  return 'node:' + String(node.nodeType);
}

function patchKey(node) {
  if (!node || node.nodeType !== 1 || typeof node.getAttribute !== 'function') return null;
  return node.getAttribute(PATCH_KEY_ATTRIBUTE) || null;
}

function copyEventHandlers(target, next) {
  for (const property of EVENT_HANDLER_PROPERTIES) {
    const handler = next[property];
    if (typeof handler === 'function') {
      if (target[property] !== handler) target[property] = handler;
    } else if (typeof target[property] === 'function') {
      target[property] = null;
    }
  }
}

function patchAttributes(target, next) {
  const nextNames = typeof next.getAttributeNames === 'function'
    ? Array.from(next.getAttributeNames()) : [];
  const nextSet = new Set(nextNames);
  const targetNames = typeof target.getAttributeNames === 'function'
    ? Array.from(target.getAttributeNames()) : [];
  for (const name of targetNames) {
    if (!nextSet.has(name)) target.removeAttribute(name);
  }
  for (const name of nextNames) {
    const desired = next.getAttribute(name);
    if (target.getAttribute(name) !== desired) target.setAttribute(name, desired);
  }
}

function compatibleNode(target, next) {
  if (!target || !next) return false;
  if (target.nodeType !== next.nodeType) return false;
  if (target.nodeType === 1) return String(target.tagName).toUpperCase() === String(next.tagName).toUpperCase();
  return true;
}

function findChildCandidate(oldChildren, used, wanted, index) {
  const key = patchKey(wanted);
  if (key) {
    for (const old of oldChildren) {
      if (used.has(old) || !compatibleNode(old, wanted)) continue;
      if (patchKey(old) === key) return old;
    }
  }
  const sameIndex = oldChildren[index];
  if (sameIndex && !used.has(sameIndex) && compatibleNode(sameIndex, wanted)) return sameIndex;
  for (const old of oldChildren) {
    if (!used.has(old) && compatibleNode(old, wanted)) return old;
  }
  return undefined;
}

function patchChildren(target, next) {
  const wantedChildren = nodeChildren(next);
  const oldChildren = nodeChildren(target);
  const used = new Set();
  for (let index = 0; index < wantedChildren.length; index += 1) {
    const wanted = wantedChildren[index];
    const candidate = findChildCandidate(oldChildren, used, wanted, index);
    if (candidate === undefined) {
      const reference = target.childNodes[index] || null;
      target.insertBefore(wanted, reference);
    } else {
      patchNode(candidate, wanted);
      used.add(candidate);
      const atIndex = target.childNodes[index] || null;
      if (atIndex !== candidate) target.insertBefore(candidate, atIndex);
    }
  }
  while (target.childNodes.length > wantedChildren.length) {
    target.removeChild(target.childNodes[target.childNodes.length - 1]);
  }
}

function patchNode(target, next) {
  if (target.nodeType === 1) {
    patchAttributes(target, next);
    copyEventHandlers(target, next);
    patchChildren(target, next);
    return;
  }
  if (target.nodeType === 3 || target.nodeType === 8) {
    if (target.nodeValue !== next.nodeValue) target.nodeValue = next.nodeValue;
  }
}

/**
 * Morph the desired next subtree into target without replacing target itself.
 * Matching is keyed by data-ui-key (when present) and otherwise by compatible
 * position/tag. Text leaf nodes keep identity while only nodeValue is updated, so
 * token-by-token streaming does not recreate nodes or flicker the host surface.
 * Returns the original target element for chaining.
 */
export function patchElement(target, next) {
  if (!target || !next || target.nodeType !== 1 || next.nodeType !== 1) {
    throw new TypeError('patchElement requires two DOM element roots');
  }
  if (target === next) return target;
  if (!compatibleNode(target, next)) {
    throw new TypeError('patchElement cannot morph between different root element types');
  }
  patchNode(target, next);
  return target;
}
