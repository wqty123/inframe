/**
 * Zero-reflow Shadow DOM overlay renderer for the browser/DSH host adapter.
 *
 * Visual overlays (translated text frames, highlight boxes) are rendered
 * inside a shadow root attached to a single fixed-position host element:
 * - page CSS cannot leak into the overlay (shadow boundary) and page layout is
 *   not touched: every frame is `position: fixed|absolute`, `pointer-events: none`
 *   with a high z-index, so drawing a frame triggers no page reflow;
 * - frame content is plain text that is always HTML-escaped before it is handed
 *   to the DOM port (`setMarkup`), raw SVG/HTML strings are never interpolated;
 * - frames are updated in place (same id -> same node) and can be rolled back
 *   either all at once (`rollbackAll` / `destroy`) or through
 *   `createOverlayFrameAction`, which follows the same fail-closed
 *   prepare/preview/commit/rollback lifecycle as `createDomTextReplaceAction`.
 *
 * The module is dependency-injectable via `ShadowOverlayPort` and never touches
 * DOM globals at import time, so it runs in a Chromium preload (through
 * `BrowserShadowOverlayAdapter`) and under `node --test` with a fake port.
 */
import type { IReversibleAction } from '@inframe/core-types';

/** Host attribute + id used so DOM observers / snapshot readers can skip the overlay. */
export const OVERLAY_HOST_ATTRIBUTE = 'data-inframe-overlay';
export const OVERLAY_HOST_ID = 'inframe-overlay-root';
export const OVERLAY_FRAME_ATTRIBUTE = 'data-inframe-frame';
export const OVERLAY_BASE_Z_INDEX = 2147483646;

export type ShadowOverlayErrorCode =
  | 'OVERLAY_INVALID_PORT'
  | 'OVERLAY_INVALID_OPTIONS'
  | 'OVERLAY_INVALID_FRAME'
  | 'OVERLAY_INVALID_RECT'
  | 'OVERLAY_INVALID_THEME'
  | 'OVERLAY_INVALID_SHADOW_MODE'
  | 'OVERLAY_PORT_ERROR'
  | 'OVERLAY_ACTION_NOT_PREPARED'
  | 'OVERLAY_ACTION_STALE'
  | 'OVERLAY_ACTION_INVALID_OPTIONS';

export class ShadowOverlayError extends Error {
  readonly code: ShadowOverlayErrorCode;

  constructor(code: ShadowOverlayErrorCode, message: string, cause?: unknown) {
    super(`${code}: ${message}`);
    this.name = 'ShadowOverlayError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

export type ShadowRootMode = 'open' | 'closed';

/** Minimal shadow-root handle the renderer appends frame elements to. */
export type ShadowOverlayShadowRoot<TNode> = {
  appendChild(child: TNode): void;
  removeChild?(child: TNode): void;
};

/**
 * DOM port for the overlay renderer. The browser implementation is
 * `BrowserShadowOverlayAdapter`; tests use an in-memory fake.
 */
export type ShadowOverlayPort<TNode> = {
  createElement(tagName: 'div' | 'span'): TNode;
  attachShadow(host: TNode, init: { readonly mode: ShadowRootMode }): ShadowOverlayShadowRoot<TNode>;
  mountHost(host: TNode): void;
  unmountHost(host: TNode): void;
  setAttribute(element: TNode, name: string, value: string): void;
  setStyle(element: TNode, property: string, value: string): void;
  /** Receives renderer-generated markup only; caller-supplied strings are escaped first. */
  setMarkup(element: TNode, markup: string): void;
  removeElement(element: TNode): void;
};

export type OverlayRect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

export type OverlayFrameTheme = {
  readonly background?: string;
  readonly foreground?: string;
  readonly border?: string;
  readonly fontFamily?: string;
  readonly fontSizePx?: number;
  readonly borderRadiusPx?: number;
};

export type NormalizedOverlayTheme = {
  readonly background: string;
  readonly foreground: string;
  readonly border: string;
  readonly fontFamily: string;
  readonly fontSizePx: number;
  readonly borderRadiusPx: number;
};

export type OverlayFrame = {
  readonly id: string;
  readonly rect: OverlayRect;
  /** Untrusted plain text; escaped by the renderer before it reaches the DOM port. */
  readonly content: string;
  readonly theme?: OverlayFrameTheme;
  /** Default true. Hidden frames are still tracked and updated in place. */
  readonly visible?: boolean;
  /** Optional non-negative stacking offset added to the renderer base z-index (0..10000). */
  readonly zIndex?: number;
};

export type NormalizedOverlayFrame = {
  readonly id: string;
  readonly rect: OverlayRect;
  readonly content: string;
  readonly theme: NormalizedOverlayTheme;
  readonly visible: boolean;
  readonly zIndex: number;
};

export const DEFAULT_OVERLAY_THEME: NormalizedOverlayTheme = Object.freeze({
  background: 'rgba(20, 20, 24, 0.92)',
  foreground: '#ffffff',
  border: 'rgba(255, 255, 255, 0.16)',
  fontFamily: 'system-ui, sans-serif',
  fontSizePx: 14,
  borderRadiusPx: 8,
});

const MAX_OVERLAY_CONTENT_LENGTH = 4096;
const FRAME_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const CSS_COLOR_PATTERN = /^(#[0-9a-fA-F]{3,8}|(?:rgb|rgba|hsl|hsla)\(\s*[0-9a-zA-Z.,%\s/+-]{1,64}\)|[a-zA-Z]{3,24})$/;
const FONT_FAMILY_PATTERN = /^[A-Za-z0-9 _,"'-]{1,120}$/;

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Escapes text for HTML text content and strips control characters that could break markup. */
export function escapeOverlayText(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch] ?? ch);
}

/** Markup placed inside a frame element. Only escaped, renderer-owned markup is produced. */
export function buildOverlayFrameMarkup(frame: Pick<OverlayFrame, 'content'>): string {
  return `<span class="inframe-overlay-label">${escapeOverlayText(frame.content)}</span>`;
}

export type OverlayFrameStyleOptions = {
  readonly position: 'fixed' | 'absolute';
  readonly baseZIndex: number;
};

/**
 * Inline zero-reflow style table for a frame (kebab-case CSS properties so it
 * can be applied verbatim through `CSSStyleDeclaration.setProperty`).
 */
export function buildOverlayFrameStyle(
  frame: NormalizedOverlayFrame,
  options: OverlayFrameStyleOptions,
): Record<string, string> {
  return {
    position: options.position,
    left: `${frame.rect.x}px`,
    top: `${frame.rect.y}px`,
    width: `${frame.rect.width}px`,
    height: `${frame.rect.height}px`,
    margin: '0px',
    padding: '4px 8px',
    border: `1px solid ${frame.theme.border}`,
    'box-sizing': 'border-box',
    display: frame.visible ? 'flex' : 'none',
    'align-items': 'center',
    'justify-content': 'flex-start',
    overflow: 'hidden',
    background: frame.theme.background,
    color: frame.theme.foreground,
    'font-family': frame.theme.fontFamily,
    'font-size': `${frame.theme.fontSizePx}px`,
    'line-height': '1.35',
    'border-radius': `${frame.theme.borderRadiusPx}px`,
    'pointer-events': 'none',
    'user-select': 'none',
    'white-space': 'nowrap',
    'text-overflow': 'ellipsis',
    'z-index': String(options.baseZIndex + frame.zIndex),
  };
}

/** Validates a rect; non-finite or negative dimensions are rejected with `OVERLAY_INVALID_RECT`. */
export function validateOverlayRect(rect: unknown): OverlayRect {
  if (!isRecord(rect)) {
    throw new ShadowOverlayError('OVERLAY_INVALID_RECT', 'rect must be an object with x, y, width and height');
  }
  const { x, y, width, height } = rect;
  if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(width) || !isFiniteNumber(height)) {
    throw new ShadowOverlayError('OVERLAY_INVALID_RECT', 'rect x, y, width and height must be finite numbers');
  }
  if (width < 0 || height < 0) {
    throw new ShadowOverlayError('OVERLAY_INVALID_RECT', `rect width (${width}) and height (${height}) must not be negative`);
  }
  return { x, y, width, height };
}

function normalizeTheme(theme: unknown): NormalizedOverlayTheme {
  if (theme === undefined) return { ...DEFAULT_OVERLAY_THEME };
  if (!isRecord(theme)) {
    throw new ShadowOverlayError('OVERLAY_INVALID_THEME', 'theme must be an object');
  }
  const readColor = (key: 'background' | 'foreground' | 'border'): string => {
    const value = theme[key];
    if (value === undefined) return DEFAULT_OVERLAY_THEME[key];
    if (typeof value !== 'string' || !CSS_COLOR_PATTERN.test(value)) {
      throw new ShadowOverlayError('OVERLAY_INVALID_THEME', `theme.${key} is not a supported CSS color`);
    }
    return value;
  };
  const fontFamily = theme.fontFamily;
  if (fontFamily !== undefined && (typeof fontFamily !== 'string' || !FONT_FAMILY_PATTERN.test(fontFamily))) {
    throw new ShadowOverlayError('OVERLAY_INVALID_THEME', 'theme.fontFamily contains unsupported characters');
  }
  const fontSizePx = theme.fontSizePx;
  if (fontSizePx !== undefined && (!isFiniteNumber(fontSizePx) || fontSizePx < 6 || fontSizePx > 96)) {
    throw new ShadowOverlayError('OVERLAY_INVALID_THEME', 'theme.fontSizePx must be a finite number in [6, 96]');
  }
  const borderRadiusPx = theme.borderRadiusPx;
  if (borderRadiusPx !== undefined && (!isFiniteNumber(borderRadiusPx) || borderRadiusPx < 0 || borderRadiusPx > 64)) {
    throw new ShadowOverlayError('OVERLAY_INVALID_THEME', 'theme.borderRadiusPx must be a finite number in [0, 64]');
  }
  return {
    background: readColor('background'),
    foreground: readColor('foreground'),
    border: readColor('border'),
    fontFamily: fontFamily ?? DEFAULT_OVERLAY_THEME.fontFamily,
    fontSizePx: fontSizePx ?? DEFAULT_OVERLAY_THEME.fontSizePx,
    borderRadiusPx: borderRadiusPx ?? DEFAULT_OVERLAY_THEME.borderRadiusPx,
  };
}

/** Validates and normalizes a frame (defaults applied, copies made). Throws typed `ShadowOverlayError`. */
export function normalizeOverlayFrame(frame: OverlayFrame): NormalizedOverlayFrame {
  if (!isRecord(frame)) {
    throw new ShadowOverlayError('OVERLAY_INVALID_FRAME', 'frame must be an object');
  }
  const id = frame.id;
  if (typeof id !== 'string' || !FRAME_ID_PATTERN.test(id)) {
    throw new ShadowOverlayError('OVERLAY_INVALID_FRAME', 'frame id must match [A-Za-z0-9][A-Za-z0-9_.:-]{0,127}');
  }
  const rect = validateOverlayRect(frame.rect);
  const content = frame.content;
  if (typeof content !== 'string') {
    throw new ShadowOverlayError('OVERLAY_INVALID_FRAME', `frame "${id}" content must be a plain string`);
  }
  if (content.length > MAX_OVERLAY_CONTENT_LENGTH) {
    throw new ShadowOverlayError('OVERLAY_INVALID_FRAME', `frame "${id}" content exceeds ${MAX_OVERLAY_CONTENT_LENGTH} characters`);
  }
  const visible = frame.visible === undefined ? true : frame.visible;
  if (typeof visible !== 'boolean') {
    throw new ShadowOverlayError('OVERLAY_INVALID_FRAME', `frame "${id}" visible must be a boolean`);
  }
  const zIndex = frame.zIndex === undefined ? 0 : frame.zIndex;
  if (!Number.isInteger(zIndex) || zIndex < 0 || zIndex > 10000) {
    throw new ShadowOverlayError('OVERLAY_INVALID_FRAME', `frame "${id}" zIndex must be an integer in [0, 10000]`);
  }
  return { id, rect, content, theme: normalizeTheme(frame.theme), visible, zIndex };
}

function sameNormalizedFrame(a: NormalizedOverlayFrame, b: NormalizedOverlayFrame): boolean {
  return (
    a.id === b.id &&
    a.rect.x === b.rect.x &&
    a.rect.y === b.rect.y &&
    a.rect.width === b.rect.width &&
    a.rect.height === b.rect.height &&
    a.content === b.content &&
    a.visible === b.visible &&
    a.zIndex === b.zIndex &&
    a.theme.background === b.theme.background &&
    a.theme.foreground === b.theme.foreground &&
    a.theme.border === b.theme.border &&
    a.theme.fontFamily === b.theme.fontFamily &&
    a.theme.fontSizePx === b.theme.fontSizePx &&
    a.theme.borderRadiusPx === b.theme.borderRadiusPx
  );
}

function cloneNormalizedFrame(frame: NormalizedOverlayFrame): NormalizedOverlayFrame {
  return { ...frame, rect: { ...frame.rect }, theme: { ...frame.theme } };
}

export type ShadowOverlayRendererOptions = {
  /** Shadow root mode. Default `'closed'` so page scripts cannot reach the overlay tree. */
  readonly mode?: ShadowRootMode;
  /** Positioning used for frame elements. Default `'fixed'` (out of flow, no page reflow). */
  readonly position?: 'fixed' | 'absolute';
  /** Stacking base applied to the host and frames. Default `OVERLAY_BASE_Z_INDEX`. */
  readonly baseZIndex?: number;
};

function isShadowOverlayPort<TNode>(port: unknown): port is ShadowOverlayPort<TNode> {
  if (!isRecord(port)) return false;
  return (
    typeof port.createElement === 'function' &&
    typeof port.attachShadow === 'function' &&
    typeof port.mountHost === 'function' &&
    typeof port.unmountHost === 'function' &&
    typeof port.setAttribute === 'function' &&
    typeof port.setStyle === 'function' &&
    typeof port.setMarkup === 'function' &&
    typeof port.removeElement === 'function'
  );
}

type RenderedOverlayFrame<TNode> = {
  frame: NormalizedOverlayFrame;
  node: TNode;
};

/**
 * Renders `OverlayFrame`s into one shadow root attached to a fixed, empty host
 * element. Every mutation bumps `revision`, which reversible actions use to
 * detect that somebody else changed the overlay in between their steps.
 */
export class ShadowOverlayRenderer<TNode = unknown> {
  private readonly port: ShadowOverlayPort<TNode>;
  private readonly mode: ShadowRootMode;
  private readonly position: 'fixed' | 'absolute';
  private readonly baseZIndex: number;
  private readonly frames = new Map<string, RenderedOverlayFrame<TNode>>();
  private host: TNode | null = null;
  private shadowRoot: ShadowOverlayShadowRoot<TNode> | null = null;
  private revisionCounter = 0;

  constructor(port: ShadowOverlayPort<TNode>, options: ShadowOverlayRendererOptions = {}) {
    if (!isShadowOverlayPort<TNode>(port)) {
      throw new ShadowOverlayError(
        'OVERLAY_INVALID_PORT',
        'port must implement createElement, attachShadow, mountHost, unmountHost, setAttribute, setStyle, setMarkup and removeElement',
      );
    }
    if (!isRecord(options)) {
      throw new ShadowOverlayError('OVERLAY_INVALID_OPTIONS', 'renderer options must be an object');
    }
    const mode = options.mode ?? 'closed';
    if (mode !== 'open' && mode !== 'closed') {
      throw new ShadowOverlayError('OVERLAY_INVALID_SHADOW_MODE', `shadow root mode must be "open" or "closed", got ${String(mode)}`);
    }
    const position = options.position ?? 'fixed';
    if (position !== 'fixed' && position !== 'absolute') {
      throw new ShadowOverlayError('OVERLAY_INVALID_OPTIONS', 'position must be "fixed" or "absolute"');
    }
    const baseZIndex = options.baseZIndex ?? OVERLAY_BASE_Z_INDEX;
    if (!Number.isInteger(baseZIndex) || baseZIndex < 0 || baseZIndex > OVERLAY_BASE_Z_INDEX) {
      throw new ShadowOverlayError('OVERLAY_INVALID_OPTIONS', `baseZIndex must be an integer in [0, ${OVERLAY_BASE_Z_INDEX}]`);
    }
    this.port = port;
    this.mode = mode;
    this.position = position;
    this.baseZIndex = baseZIndex;
  }

  /** Monotonic revision bumped on every successful overlay mutation. */
  get revision(): number {
    return this.revisionCounter;
  }

  get isMounted(): boolean {
    return this.host !== null && this.shadowRoot !== null;
  }

  get shadowMode(): ShadowRootMode {
    return this.mode;
  }

  get frameIds(): readonly string[] {
    return [...this.frames.keys()];
  }

  get size(): number {
    return this.frames.size;
  }

  /**
   * Renders `frame` (creating it) or updates the existing frame with the same
   * id in place. Returns the stable frame node for that id.
   */
  render(frame: OverlayFrame): TNode {
    const normalized = normalizeOverlayFrame(frame);
    const shadowRoot = this.ensureMounted();
    const existing = this.frames.get(normalized.id);
    if (existing) {
      this.applyFrame(existing.node, normalized);
      existing.frame = normalized;
      this.revisionCounter += 1;
      return existing.node;
    }
    const node = this.portCall(() => this.port.createElement('div'), 'createElement');
    this.portCall(() => this.port.setAttribute(node, OVERLAY_FRAME_ATTRIBUTE, normalized.id), 'setAttribute');
    this.applyFrame(node, normalized);
    this.portCall(() => shadowRoot.appendChild(node), 'appendChild');
    this.frames.set(normalized.id, { frame: normalized, node });
    this.revisionCounter += 1;
    return node;
  }

  /** Removes one frame element. Returns false when the id is not rendered. */
  remove(id: string): boolean {
    const rendered = this.frames.get(id);
    if (!rendered) return false;
    this.portCall(() => this.port.removeElement(rendered.node), 'removeElement');
    this.frames.delete(id);
    this.revisionCounter += 1;
    return true;
  }

  /** Returns a defensive copy of the currently rendered state of `id`. */
  getFrame(id: string): NormalizedOverlayFrame | null {
    const rendered = this.frames.get(id);
    return rendered ? cloneNormalizedFrame(rendered.frame) : null;
  }

  /** Removes every rendered frame (host stays mounted). Returns the number of frames removed. */
  rollbackAll(): number {
    let removed = 0;
    let firstError: unknown;
    for (const [id, rendered] of [...this.frames.entries()]) {
      try {
        this.port.removeElement(rendered.node);
        this.frames.delete(id);
        removed += 1;
      } catch (err) {
        if (firstError === undefined) firstError = err;
      }
    }
    if (removed > 0) this.revisionCounter += 1;
    if (firstError !== undefined) {
      throw firstError instanceof ShadowOverlayError
        ? firstError
        : new ShadowOverlayError('OVERLAY_PORT_ERROR', `removeElement failed: ${errorMessage(firstError)}`, firstError);
    }
    return removed;
  }

  /** Removes every frame and unmounts the host element. Idempotent. */
  destroy(): void {
    let changed = false;
    let firstError: unknown;
    for (const [id, rendered] of [...this.frames.entries()]) {
      try {
        this.port.removeElement(rendered.node);
        this.frames.delete(id);
        changed = true;
      } catch (err) {
        if (firstError === undefined) firstError = err;
      }
    }
    const host = this.host;
    if (host !== null) {
      try {
        this.port.unmountHost(host);
        this.host = null;
        this.shadowRoot = null;
        changed = true;
      } catch (err) {
        if (firstError === undefined) firstError = err;
      }
    }
    if (changed) this.revisionCounter += 1;
    if (firstError !== undefined) {
      throw firstError instanceof ShadowOverlayError
        ? firstError
        : new ShadowOverlayError('OVERLAY_PORT_ERROR', `destroy failed: ${errorMessage(firstError)}`, firstError);
    }
  }

  private ensureMounted(): ShadowOverlayShadowRoot<TNode> {
    if (this.host !== null && this.shadowRoot !== null) return this.shadowRoot;

    const host = this.portCall(() => this.port.createElement('div'), 'createElement');
    this.portCall(() => this.port.setAttribute(host, OVERLAY_HOST_ATTRIBUTE, 'root'), 'setAttribute');
    this.portCall(() => this.port.setAttribute(host, 'id', OVERLAY_HOST_ID), 'setAttribute');
    this.portCall(() => this.port.setAttribute(host, 'aria-hidden', 'true'), 'setAttribute');

    const hostStyle: Record<string, string> = {
      position: 'fixed',
      left: '0px',
      top: '0px',
      width: '0px',
      height: '0px',
      margin: '0px',
      padding: '0px',
      border: '0px none transparent',
      'box-sizing': 'border-box',
      overflow: 'visible',
      'pointer-events': 'none',
      'z-index': String(this.baseZIndex),
    };
    for (const [property, value] of Object.entries(hostStyle)) {
      this.portCall(() => this.port.setStyle(host, property, value), 'setAttribute(style)');
    }

    const shadowRoot = this.portCall(() => this.port.attachShadow(host, { mode: this.mode }), 'attachShadow');
    if (!isRecord(shadowRoot) || typeof shadowRoot.appendChild !== 'function') {
      throw new ShadowOverlayError('OVERLAY_PORT_ERROR', 'attachShadow returned an invalid shadow root handle');
    }
    this.portCall(() => this.port.mountHost(host), 'mountHost');

    this.host = host;
    this.shadowRoot = shadowRoot;
    return shadowRoot;
  }

  private applyFrame(node: TNode, frame: NormalizedOverlayFrame): void {
    const style = buildOverlayFrameStyle(frame, { position: this.position, baseZIndex: this.baseZIndex });
    for (const [property, value] of Object.entries(style)) {
      this.portCall(() => this.port.setStyle(node, property, value), 'setStyle');
    }
    const markup = buildOverlayFrameMarkup(frame);
    this.portCall(() => this.port.setMarkup(node, markup), 'setMarkup');
  }

  private portCall<T>(operation: () => T, name: string): T {
    try {
      return operation();
    } catch (err) {
      throw err instanceof ShadowOverlayError
        ? err
        : new ShadowOverlayError('OVERLAY_PORT_ERROR', `${name} failed: ${errorMessage(err)}`, err);
    }
  }
}

// ------------------------------------------------------------------ browser DOM adapter for the overlay port

/** Structural node type used by `BrowserShadowOverlayAdapter` (satisfied by real DOM elements). */
type OverlayDomNode = {
  style?: { setProperty(property: string, value: string): void };
  innerHTML?: string;
  setAttribute(name: string, value: string): void;
  appendChild(child: object): unknown;
  removeChild?(child: object): unknown;
  remove?(): void;
  attachShadow?(init: { readonly mode: 'open' | 'closed' }): { appendChild(child: object): unknown };
};

/**
 * Document surface needed by the overlay adapter. `object` is used for nodes
 * so real `Document` / `HTMLElement` objects are accepted without importing
 * DOM globals; the adapter validates capabilities at call time.
 */
export type BrowserOverlayDocumentLike = {
  createElement(tagName: string): object;
  readonly body?: object | null;
  readonly documentElement?: object | null;
};

export type BrowserShadowOverlayAdapterOptions = {
  /** Capability check failures throw instead of silently mounting nothing. */
  readonly document: BrowserOverlayDocumentLike;
};

function isOverlayDomNode(value: unknown): value is OverlayDomNode {
  return isRecord(value) && typeof value.setAttribute === 'function' && typeof value.appendChild === 'function';
}

function nodeFrom(value: object, operation: string): OverlayDomNode {
  if (!isOverlayDomNode(value)) {
    throw new ShadowOverlayError('OVERLAY_PORT_ERROR', `${operation}: node does not support setAttribute/appendChild`);
  }
  return value;
}

/** Adapts a real browser `document` to `ShadowOverlayPort<object>`. */
export class BrowserShadowOverlayAdapter implements ShadowOverlayPort<object> {
  private readonly document: BrowserOverlayDocumentLike;

  constructor(options: BrowserShadowOverlayAdapterOptions) {
    if (!isRecord(options) || !isRecord(options.document) || typeof options.document.createElement !== 'function') {
      throw new ShadowOverlayError('OVERLAY_INVALID_PORT', 'BrowserShadowOverlayAdapter requires a document with createElement()');
    }
    this.document = options.document;
  }

  createElement(tagName: 'div' | 'span'): object {
    const node = this.document.createElement(tagName);
    if (!isOverlayDomNode(node)) {
      throw new ShadowOverlayError('OVERLAY_PORT_ERROR', `createElement("${tagName}") returned a node without setAttribute/appendChild`);
    }
    return node;
  }

  attachShadow(host: object, init: { readonly mode: ShadowRootMode }): ShadowOverlayShadowRoot<object> {
    const node = nodeFrom(host, 'attachShadow');
    if (typeof node.attachShadow !== 'function') {
      throw new ShadowOverlayError('OVERLAY_PORT_ERROR', 'host element does not support attachShadow');
    }
    const root = node.attachShadow.call(node, { mode: init.mode });
    if (!isRecord(root) || typeof root.appendChild !== 'function') {
      throw new ShadowOverlayError('OVERLAY_PORT_ERROR', 'attachShadow returned an invalid shadow root');
    }
    return {
      appendChild: (child: object) => {
        root.appendChild(child);
      },
    };
  }

  mountHost(host: object): void {
    const parent = this.document.body ?? this.document.documentElement;
    if (!isRecord(parent) || typeof parent.appendChild !== 'function') {
      throw new ShadowOverlayError('OVERLAY_PORT_ERROR', 'document has no body/documentElement to mount the overlay host into');
    }
    try {
      parent.appendChild(host);
    } catch (err) {
      throw new ShadowOverlayError('OVERLAY_PORT_ERROR', `mountHost failed: ${errorMessage(err)}`, err);
    }
  }

  unmountHost(host: object): void {
    const node = nodeFrom(host, 'unmountHost');
    if (typeof node.remove === 'function') {
      node.remove();
      return;
    }
    if (typeof node.removeChild === 'function') {
      this.removeFromParent(node, node);
    }
  }

  setAttribute(element: object, name: string, value: string): void {
    nodeFrom(element, 'setAttribute').setAttribute(name, value);
  }

  setStyle(element: object, property: string, value: string): void {
    const style = nodeFrom(element, 'setStyle').style;
    if (!style || typeof style.setProperty !== 'function') {
      throw new ShadowOverlayError('OVERLAY_PORT_ERROR', 'element has no style.setProperty');
    }
    style.setProperty(property, value);
  }

  setMarkup(element: object, markup: string): void {
    const node = nodeFrom(element, 'setMarkup');
    node.innerHTML = markup;
  }

  removeElement(element: object): void {
    const node = nodeFrom(element, 'removeElement');
    if (typeof node.remove === 'function') {
      node.remove();
      return;
    }
    const parent = (node as { parentNode?: unknown }).parentNode;
    if (isRecord(parent) && typeof parent.removeChild === 'function') {
      parent.removeChild(element);
      return;
    }
    throw new ShadowOverlayError('OVERLAY_PORT_ERROR', 'cannot remove overlay frame: node is not attached to a parent');
  }

  private removeFromParent(node: OverlayDomNode, child: object): void {
    const parent = (node as { parentNode?: unknown }).parentNode;
    if (isRecord(parent) && typeof parent.removeChild === 'function') {
      parent.removeChild(child);
      return;
    }
    if (typeof node.remove === 'function') node.remove();
  }
}

// ------------------------------------------------------------------ reversible overlay frame action

export type OverlayFrameActionOptions = {
  readonly sessionId: string;
  readonly actionId?: string;
  readonly anchorFingerprint?: string;
  readonly description?: string;
};

let overlayActionCounter = 0;

function actionOptionsError(message: string): ShadowOverlayError {
  return new ShadowOverlayError('OVERLAY_ACTION_INVALID_OPTIONS', message);
}

/**
 * Creates an `IReversibleAction` (kind `overlay_frame`) that renders `frame`
 * on `renderer`. `prepare()` validates the frame and captures any frame that
 * already exists under the same id; `commit()` refuses to write when the
 * renderer revision moved on since `prepare()`/`preview()` (`OVERLAY_ACTION_STALE`);
 * `rollback()` restores the captured frame (or removes the frame element when
 * there was none) only while the overlay still holds what this action wrote.
 */
export function createOverlayFrameAction<TNode>(
  renderer: ShadowOverlayRenderer<TNode>,
  frame: OverlayFrame,
  options: OverlayFrameActionOptions,
): IReversibleAction {
  if (!(renderer instanceof ShadowOverlayRenderer)) {
    throw actionOptionsError('renderer must be a ShadowOverlayRenderer instance');
  }
  if (!isRecord(options) || typeof options.sessionId !== 'string' || options.sessionId.length === 0) {
    throw actionOptionsError('options.sessionId must be a non-empty string');
  }
  if (options.actionId !== undefined && (typeof options.actionId !== 'string' || options.actionId.length === 0)) {
    throw actionOptionsError('options.actionId must be a non-empty string when provided');
  }
  if (options.anchorFingerprint !== undefined && typeof options.anchorFingerprint !== 'string') {
    throw actionOptionsError('options.anchorFingerprint must be a string when provided');
  }
  if (options.description !== undefined && typeof options.description !== 'string') {
    throw actionOptionsError('options.description must be a string when provided');
  }

  const frameIdHint = isRecord(frame) && typeof frame.id === 'string' && frame.id.length > 0 ? frame.id : 'invalid';
  const actionId = options.actionId ?? `overlay_frame:${frameIdHint}:${(overlayActionCounter += 1).toString(36)}`;
  const description = options.description ?? `Render overlay frame ${frameIdHint}`;

  let prepared = false;
  let previewed = false;
  let committed = false;
  let applied = false;
  let target: NormalizedOverlayFrame | null = null;
  let prior: NormalizedOverlayFrame | null = null;
  let preparedRevision: number | null = null;
  /** Renderer revision right after this action's last write; null when the outcome of a write is unknown. */
  let revisionAfterWrite: number | null = null;

  const clearApplied = (): void => {
    prepared = false;
    previewed = false;
    committed = false;
    applied = false;
    target = null;
    prior = null;
    preparedRevision = null;
    revisionAfterWrite = null;
  };

  const writeTarget = (value: NormalizedOverlayFrame): void => {
    applied = true;
    try {
      renderer.render(value);
    } catch (err) {
      // The port may have been mutated before it threw: mark the revision unknown
      // so rollback falls back to comparing the rendered frame with the target.
      revisionAfterWrite = null;
      throw err;
    }
    revisionAfterWrite = renderer.revision;
  };

  return {
    metadata: {
      actionId,
      kind: 'overlay_frame',
      description,
      sessionId: options.sessionId,
      ...(options.anchorFingerprint === undefined ? {} : { anchorFingerprint: options.anchorFingerprint }),
    },

    async prepare(): Promise<void> {
      const normalized = normalizeOverlayFrame(frame);
      target = normalized;
      prior = renderer.getFrame(normalized.id);
      prepared = true;
      previewed = false;
      committed = false;
      applied = false;
      preparedRevision = renderer.revision;
      revisionAfterWrite = null;
    },

    async preview(): Promise<void> {
      if (!prepared || target === null) {
        throw new ShadowOverlayError('OVERLAY_ACTION_NOT_PREPARED', 'preview() called before prepare()');
      }
      previewed = true;
      writeTarget(target);
    },

    async commit(): Promise<Record<string, unknown>> {
      if (!prepared || target === null) {
        throw new ShadowOverlayError('OVERLAY_ACTION_NOT_PREPARED', 'commit() called before prepare()');
      }
      const expectedRevision = previewed ? revisionAfterWrite : preparedRevision;
      if (expectedRevision === null || renderer.revision !== expectedRevision) {
        throw new ShadowOverlayError(
          'OVERLAY_ACTION_STALE',
          `overlay revision is ${renderer.revision} but the action expected ${String(expectedRevision)}; refusing to write frame "${target.id}"`,
        );
      }
      committed = true;
      writeTarget(target);
      return {
        id: target.id,
        rect: { ...target.rect },
        revision: renderer.revision,
        visible: target.visible,
        replaced: prior !== null,
      };
    },

    async rollback(): Promise<void> {
      if (!applied && !committed && !previewed) return;
      if (target === null) {
        clearApplied();
        return;
      }
      const id = target.id;
      const expected = target;
      const current = renderer.getFrame(id);
      const revisionUnchanged = revisionAfterWrite !== null && renderer.revision === revisionAfterWrite;
      const stillOurFrame = current !== null && sameNormalizedFrame(current, expected);
      if (!revisionUnchanged && !stillOurFrame) {
        // Somebody else changed or removed the frame after our write: never clobber newer overlay state.
        clearApplied();
        return;
      }
      if (current === null) {
        clearApplied();
        return;
      }
      if (prior === null) {
        renderer.remove(id);
      } else {
        renderer.render(prior);
      }
      clearApplied();
    },
  };
}
