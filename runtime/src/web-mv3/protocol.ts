/**
 * Web MV3 adapter wire protocol (Refs #374).
 *
 * This is the pure, DOM-free contract shared by the MV3 extension
 * (content script -> service worker) and the Newtype runtime bridge:
 *  - a full document WebPageSnapshot (one epoch per content generation),
 *  - incremental WebSnapshotDelta batches produced by MutationObserver, and
 *  - generation-safe applyWebSnapshotDelta() that never lets a delayed
 *    mutation batch resurrect stale DOM content.
 *
 * No DOM globals, timers, fetch or mutation of caller inputs happens here.
 * The top-level MCP surface is unchanged (still exactly four primitives);
 * web nodes are ordinary substrate 'dom' LivingNode wires built by the
 * sibling structure.ts / bridge.ts modules.
 */

/** Wire protocol discriminator (shared by Chrome MV3 scripts and runtime). */
export const WEB_MV3_PROTOCOL = 'newtype.web-mv3' as const;
export const WEB_MV3_PROTOCOL_VERSION = 1 as const;

/** Bounds: one page snapshot carries at most this many blocks and text chars per block. */
export const WEB_MV3_MAX_BLOCKS = 4096;
export const WEB_MV3_MAX_TEXT_CHARS = 32_768;
export const WEB_MV3_MAX_SELECTOR_CHARS = 2_048;
export const WEB_MV3_MAX_URL_CHARS = 4_096;
export const WEB_MV3_MAX_TITLE_CHARS = 512;
export const WEB_MV3_MAX_DOCUMENT_KEY_CHARS = 256;
export const WEB_MV3_MAX_EPOCH = 0xffff_ffff_ffff;

export type WebMv3ProtocolErrorCode =
  | 'WEB_MV3_UNSUPPORTED_PROTOCOL'
  | 'WEB_MV3_INVALID_SNAPSHOT'
  | 'WEB_MV3_INVALID_DELTA'
  | 'WEB_MV3_INVALID_MESSAGE'
  | 'WEB_MV3_STALE_EPOCH'
  | 'WEB_MV3_DOCUMENT_MISMATCH'
  | 'WEB_MV3_DOCUMENT_CHANGED'
  | 'WEB_MV3_DUPLICATE_REF'
  | 'WEB_MV3_TOO_MANY_BLOCKS';

export class WebMv3ProtocolError extends Error {
  readonly code: WebMv3ProtocolErrorCode;

  constructor(code: WebMv3ProtocolErrorCode, message: string) {
    super(code + ': ' + message);
    this.name = 'WebMv3ProtocolError';
    this.code = code;
  }
}

/** Viewport-relative CSS-pixel rectangle (same unit as DOMRect). */
export interface WebRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface WebViewport {
  readonly width: number;
  readonly height: number;
}

/** One extracted DOM text block (a stable structural unit of the page). */
export interface WebBlock {
  /** Stable within one document epoch; used as LivingNode suffix. */
  readonly ref: string;
  /** CSS selector that resolves back to the same DOM element. */
  readonly selector: string;
  /** Lower-cased HTML tag name. */
  readonly tagName: string;
  /** ARIA role, if present (explicit role attribute or native landmark role). */
  readonly role?: string;
  /** Collapsed visible text (untrusted page content). */
  readonly text: string;
  /** Viewport-relative CSS pixels from Element.getBoundingClientRect(). */
  readonly rect: WebRect;
  readonly visible: boolean;
  readonly editable?: boolean;
  readonly password?: boolean;
  readonly code?: boolean;
  /** Heading level 1..6 for h1..h6. */
  readonly heading?: number;
  readonly href?: string;
  readonly lang?: string;
  /** Baseline offset in CSS px from the block's top edge. */
  readonly baseline?: number;
  /** Computed font size in CSS px. */
  readonly fontPx?: number;
  /** Opaque sampled block background in sRGB 0..255 (perceptual contrast input). */
  readonly backgroundRgb?: readonly [number, number, number];
}

/** Full DOM structure capture for one document generation. */
export interface WebPageSnapshot {
  readonly kind: 'snapshot';
  readonly protocol: typeof WEB_MV3_PROTOCOL;
  readonly version: typeof WEB_MV3_PROTOCOL_VERSION;
  readonly tabId: number;
  /** Runtime document identity, e.g. 'web:tab-7:6f2c...'. */
  readonly documentKey: string;
  readonly url: string;
  readonly title: string;
  /** Monotonic content generation. Maps 1:1 to LivingNodeWire.epoch. */
  readonly epoch: number;
  readonly viewport: WebViewport;
  readonly scrollX: number;
  readonly scrollY: number;
  readonly focusedRef?: string;
  readonly blocks: readonly WebBlock[];
  /** Client-side capture time (ms since epoch); informational only. */
  readonly capturedAt?: number;
}

/** MutationObserver-driven incremental update to a snapshot. */
export interface WebBlockPatch {
  readonly selector?: string;
  readonly tagName?: string;
  readonly role?: string;
  readonly text?: string;
  readonly rect?: WebRect;
  readonly visible?: boolean;
  readonly editable?: boolean;
  readonly password?: boolean;
  readonly code?: boolean;
  readonly heading?: number;
  readonly href?: string;
  readonly lang?: string;
  readonly baseline?: number;
  readonly fontPx?: number;
  readonly backgroundRgb?: readonly [number, number, number];
}

export interface WebSnapshotDelta {
  readonly kind: 'delta';
  readonly protocol: typeof WEB_MV3_PROTOCOL;
  readonly version: typeof WEB_MV3_PROTOCOL_VERSION;
  readonly tabId: number;
  readonly documentKey: string;
  /** Must be strictly greater than the previous snapshot epoch. */
  readonly epoch: number;
  readonly url?: string;
  readonly title?: string;
  readonly viewport?: WebViewport;
  readonly scrollX?: number;
  readonly scrollY?: number;
  /** undefined = unchanged; null = clear; string = set (must exist after merge). */
  readonly focusedRef?: string | null;
  readonly replaceAll?: boolean;
  readonly added?: readonly WebBlock[];
  readonly updated?: readonly WebDeltaUpdate[];
  readonly removed?: readonly string[];
  readonly capturedAt?: number;
}

export interface WebDeltaUpdate {
  readonly ref: string;
  readonly patch: WebBlockPatch;
}

export type WebMv3DataMessage = WebPageSnapshot | WebSnapshotDelta;

/**
 * Runtime -> content script injection command. Only nodes projected with
 * writable: 'native' may be targeted. expectedEpoch is the same optimistic
 * concurrency guard as NodeTargetRef (E_STALE_NODE).
 */
export interface WebTextInjectionCommand {
  readonly kind: 'applyText';
  readonly protocol: typeof WEB_MV3_PROTOCOL;
  readonly version: typeof WEB_MV3_PROTOCOL_VERSION;
  readonly requestId: string;
  readonly tabId: number;
  readonly documentKey: string;
  readonly epoch: number;
  readonly nodeId: string;
  readonly ref: string;
  readonly selector: string;
  /** Original block text the content script must observe before replacing. */
  readonly expectedText: string;
  /** Replacement text (untrusted; content script writes textContent only). */
  readonly text: string;
}

/** Content script -> runtime acknowledgement of one injection command. */
export interface WebTextInjectionResult {
  readonly kind: 'applyTextResult';
  readonly protocol: typeof WEB_MV3_PROTOCOL;
  readonly version: typeof WEB_MV3_PROTOCOL_VERSION;
  readonly requestId: string;
  readonly ok: boolean;
  /** Structured refusal code (e.g. E_WEB_TEXT_MISMATCH) when ok is false. */
  readonly code?: string;
  readonly message?: string;
}

export type WebMv3Command = WebTextInjectionCommand;
export type WebMv3CommandResult = WebTextInjectionResult;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fail(code: WebMv3ProtocolErrorCode, message: string): never {
  throw new WebMv3ProtocolError(code, message);
}

function isSafeIntegerInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function assertBoundedString(
  value: unknown,
  label: string,
  maxChars: number,
  code: WebMv3ProtocolErrorCode,
  allowEmpty = true,
): string {
  if (typeof value !== 'string') fail(code, label + ' must be a string');
  if (!allowEmpty && value.length === 0) fail(code, label + ' must not be empty');
  if (value.length > maxChars) fail(code, label + ' exceeds ' + maxChars + ' chars');
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value)) {
    fail(code, label + ' contains control characters');
  }
  return value;
}

function assertFiniteNumber(value: unknown, label: string, code: WebMv3ProtocolErrorCode): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(code, label + ' must be a finite number');
  }
  return value;
}

function assertNonNegativeFinite(
  value: unknown,
  label: string,
  code: WebMv3ProtocolErrorCode,
): number {
  const n = assertFiniteNumber(value, label, code);
  if (n < 0) fail(code, label + ' must be non-negative');
  return n;
}

/** Validate one viewport-relative WebRect (finite; non-negative width/height). */
export function validateWebRect(value: unknown, label = 'rect'): WebRect {
  if (!isRecord(value)) fail('WEB_MV3_INVALID_SNAPSHOT', label + ' must be an object');
  const x = assertFiniteNumber(value.x, label + '.x', 'WEB_MV3_INVALID_SNAPSHOT');
  const y = assertFiniteNumber(value.y, label + '.y', 'WEB_MV3_INVALID_SNAPSHOT');
  const width = assertNonNegativeFinite(value.width, label + '.width', 'WEB_MV3_INVALID_SNAPSHOT');
  const height = assertNonNegativeFinite(value.height, label + '.height', 'WEB_MV3_INVALID_SNAPSHOT');
  return { x: x === 0 ? 0 : x, y: y === 0 ? 0 : y, width, height };
}

export function validateWebViewport(value: unknown, label = 'viewport'): WebViewport {
  if (!isRecord(value)) fail('WEB_MV3_INVALID_SNAPSHOT', label + ' must be an object');
  const width = assertFiniteNumber(value.width, label + '.width', 'WEB_MV3_INVALID_SNAPSHOT');
  const height = assertFiniteNumber(value.height, label + '.height', 'WEB_MV3_INVALID_SNAPSHOT');
  if (width <= 0 || height <= 0) {
    fail('WEB_MV3_INVALID_SNAPSHOT', label + ' must have positive dimensions');
  }
  return { width, height };
}

function assertOptionalBoolean(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') fail('WEB_MV3_INVALID_SNAPSHOT', label + ' must be a boolean');
  return value;
}

function assertOptionalFinite(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  return assertFiniteNumber(value, label, 'WEB_MV3_INVALID_SNAPSHOT');
}

function assertOptionalRgb(
  value: unknown,
  label: string,
  code: WebMv3ProtocolErrorCode,
): readonly [number, number, number] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length !== 3) fail(code, label + ' must be an sRGB [r,g,b] tuple');
  const out: number[] = [];
  for (let i = 0; i < 3; i += 1) {
    const channel = value[i];
    if (typeof channel !== 'number' || !Number.isFinite(channel) || channel < 0 || channel > 255) {
      fail(code, label + ' channels must be finite numbers in 0..255');
    }
    out.push(channel);
  }
  return out as [number, number, number];
}

function assertOptionalHeading(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 6) {
    fail('WEB_MV3_INVALID_SNAPSHOT', 'block.heading must be an integer 1..6');
  }
  return value as number;
}

/** Validate and copy one WebBlock (strict: unknown bad fields reject the block). */
export function validateWebBlock(value: unknown, label = 'block'): WebBlock {
  if (!isRecord(value)) fail('WEB_MV3_INVALID_SNAPSHOT', label + ' must be an object');
  const ref = assertBoundedString(value.ref, label + '.ref', 256, 'WEB_MV3_INVALID_SNAPSHOT', false);
  const selector = assertBoundedString(
    value.selector,
    label + '.selector',
    WEB_MV3_MAX_SELECTOR_CHARS,
    'WEB_MV3_INVALID_SNAPSHOT',
    false,
  );
  const rawTag = assertBoundedString(
    value.tagName,
    label + '.tagName',
    64,
    'WEB_MV3_INVALID_SNAPSHOT',
    false,
  );
  const tagName = rawTag.toLowerCase();
  const text = assertBoundedString(
    value.text,
    label + '.text',
    WEB_MV3_MAX_TEXT_CHARS,
    'WEB_MV3_INVALID_SNAPSHOT',
  );
  if (value.password === true && text.length > 0) {
    fail('WEB_MV3_INVALID_SNAPSHOT', label + ' is a password block and must not carry text');
  }
  const rect = validateWebRect(value.rect, label + '.rect');
  if (typeof value.visible !== 'boolean') {
    fail('WEB_MV3_INVALID_SNAPSHOT', label + '.visible must be a boolean');
  }
  // Normalize optional fields only when present, preserving exactOptionalPropertyTypes.
  const out: {
    ref: string;
    selector: string;
    tagName: string;
    role?: string;
    text: string;
    rect: WebRect;
    visible: boolean;
    editable?: boolean;
    password?: boolean;
    code?: boolean;
    heading?: number;
    href?: string;
    lang?: string;
    baseline?: number;
    fontPx?: number;
    backgroundRgb?: readonly [number, number, number];
  } = { ref, selector, tagName, text, rect, visible: value.visible };
  if (value.role !== undefined) out.role = assertBoundedString(value.role, label + '.role', 64, 'WEB_MV3_INVALID_SNAPSHOT');
  const editable = assertOptionalBoolean(value.editable, label + '.editable');
  if (editable !== undefined) out.editable = editable;
  const password = assertOptionalBoolean(value.password, label + '.password');
  if (password !== undefined) out.password = password;
  const code = assertOptionalBoolean(value.code, label + '.code');
  if (code !== undefined) out.code = code;
  const heading = assertOptionalHeading(value.heading);
  if (heading !== undefined) out.heading = heading;
  if (value.href !== undefined) out.href = assertBoundedString(value.href, label + '.href', WEB_MV3_MAX_URL_CHARS, 'WEB_MV3_INVALID_SNAPSHOT');
  if (value.lang !== undefined) out.lang = assertBoundedString(value.lang, label + '.lang', 64, 'WEB_MV3_INVALID_SNAPSHOT');
  const baseline = assertOptionalFinite(value.baseline, label + '.baseline');
  if (baseline !== undefined) out.baseline = baseline;
  const fontPx = assertOptionalFinite(value.fontPx, label + '.fontPx');
  if (fontPx !== undefined) {
    if (fontPx <= 0) fail('WEB_MV3_INVALID_SNAPSHOT', label + '.fontPx must be positive');
    out.fontPx = fontPx;
  }
  const backgroundRgb = assertOptionalRgb(value.backgroundRgb, label + '.backgroundRgb', 'WEB_MV3_INVALID_SNAPSHOT');
  if (backgroundRgb !== undefined) out.backgroundRgb = backgroundRgb;
  return out;
}

function assertProtocolAndVersion(
  value: Record<string, unknown>,
  code: WebMv3ProtocolErrorCode,
): void {
  if (value.protocol !== WEB_MV3_PROTOCOL || value.version !== WEB_MV3_PROTOCOL_VERSION) {
    fail(code, 'unsupported protocol/version (expected ' + WEB_MV3_PROTOCOL + ' v' + WEB_MV3_PROTOCOL_VERSION + ')');
  }
}

function assertDocumentIdentity(
  value: Record<string, unknown>,
  code: WebMv3ProtocolErrorCode,
): { tabId: number; documentKey: string; url: string; title: string; epoch: number; viewport: WebViewport; scrollX: number; scrollY: number } {
  const tabId = value.tabId;
  if (!isSafeIntegerInRange(tabId, 0, Number.MAX_SAFE_INTEGER)) {
    fail(code, 'tabId must be a non-negative safe integer');
  }
  const documentKey = assertBoundedString(
    value.documentKey,
    'documentKey',
    WEB_MV3_MAX_DOCUMENT_KEY_CHARS,
    code,
    false,
  );
  const url = assertBoundedString(value.url, 'url', WEB_MV3_MAX_URL_CHARS, code, false);
  const title = assertBoundedString(value.title, 'title', WEB_MV3_MAX_TITLE_CHARS, code);
  if (!isSafeIntegerInRange(value.epoch, 0, WEB_MV3_MAX_EPOCH)) {
    fail(code, 'epoch must be a safe integer in [0, ' + WEB_MV3_MAX_EPOCH + ']');
  }
  const viewport = validateWebViewport(value.viewport, 'viewport');
  const scrollX = assertFiniteNumber(value.scrollX, 'scrollX', code);
  const scrollY = assertFiniteNumber(value.scrollY, 'scrollY', code);
  return { tabId, documentKey, url, title, epoch: value.epoch, viewport, scrollX, scrollY };
}

function validateBlockList(value: unknown, code: WebMv3ProtocolErrorCode, label: string): WebBlock[] {
  if (!Array.isArray(value)) fail(code, label + ' must be an array');
  if (value.length > WEB_MV3_MAX_BLOCKS) {
    fail('WEB_MV3_TOO_MANY_BLOCKS', label + ' exceeds ' + WEB_MV3_MAX_BLOCKS + ' blocks');
  }
  const blocks = value.map((entry, index) => validateWebBlock(entry, label + '[' + index + ']'));
  const seen = new Set<string>();
  for (const block of blocks) {
    if (seen.has(block.ref)) fail('WEB_MV3_DUPLICATE_REF', 'duplicate block ref: ' + block.ref);
    seen.add(block.ref);
  }
  return blocks;
}

/** Validate a full WebPageSnapshot (strict, fail-closed, returns a defensive copy). */
export function validateWebPageSnapshot(value: unknown): WebPageSnapshot {
  if (!isRecord(value)) fail('WEB_MV3_INVALID_SNAPSHOT', 'snapshot must be an object');
  if (value.kind !== 'snapshot') fail('WEB_MV3_INVALID_SNAPSHOT', 'kind must be "snapshot"');
  assertProtocolAndVersion(value, 'WEB_MV3_UNSUPPORTED_PROTOCOL');
  const id = assertDocumentIdentity(value, 'WEB_MV3_INVALID_SNAPSHOT');
  const blocks = validateBlockList(value.blocks, 'WEB_MV3_INVALID_SNAPSHOT', 'blocks');
  const refs = new Set(blocks.map((block) => block.ref));
  if (value.focusedRef !== undefined) {
    assertBoundedString(value.focusedRef, 'focusedRef', 256, 'WEB_MV3_INVALID_SNAPSHOT');
    if (!refs.has(value.focusedRef as string)) {
      fail('WEB_MV3_INVALID_SNAPSHOT', 'focusedRef must reference an existing block ref');
    }
  }
  const capturedAt = assertOptionalFinite(value.capturedAt, 'capturedAt');
  return {
    kind: 'snapshot',
    protocol: WEB_MV3_PROTOCOL,
    version: WEB_MV3_PROTOCOL_VERSION,
    ...id,
    ...(value.focusedRef !== undefined ? { focusedRef: value.focusedRef as string } : {}),
    blocks,
    ...(capturedAt !== undefined ? { capturedAt } : {}),
  };
}

function validateBlockPatch(value: unknown, index: number): WebBlockPatch {
  const label = 'updated[' + index + '].patch';
  if (!isRecord(value)) fail('WEB_MV3_INVALID_DELTA', label + ' must be an object');
  const out: Record<string, unknown> = {};
  if (value.selector !== undefined) out.selector = assertBoundedString(value.selector, label + '.selector', WEB_MV3_MAX_SELECTOR_CHARS, 'WEB_MV3_INVALID_DELTA', false);
  if (value.tagName !== undefined) {
    out.tagName = assertBoundedString(value.tagName, label + '.tagName', 64, 'WEB_MV3_INVALID_DELTA', false).toLowerCase();
  }
  if (value.role !== undefined) out.role = assertBoundedString(value.role, label + '.role', 64, 'WEB_MV3_INVALID_DELTA');
  if (value.text !== undefined) out.text = assertBoundedString(value.text, label + '.text', WEB_MV3_MAX_TEXT_CHARS, 'WEB_MV3_INVALID_DELTA');
  if (value.rect !== undefined) out.rect = validateWebRect(value.rect, label + '.rect');
  if (value.visible !== undefined) {
    if (typeof value.visible !== 'boolean') fail('WEB_MV3_INVALID_DELTA', label + '.visible must be a boolean');
    out.visible = value.visible;
  }
  for (const key of ['editable', 'password', 'code'] as const) {
    if (value[key] !== undefined) {
      if (typeof value[key] !== 'boolean') fail('WEB_MV3_INVALID_DELTA', label + '.' + key + ' must be a boolean');
      out[key] = value[key];
    }
  }
  if (value.heading !== undefined) {
    const heading = assertOptionalHeading(value.heading);
    if (heading !== undefined) out.heading = heading;
  }
  if (value.href !== undefined) out.href = assertBoundedString(value.href, label + '.href', WEB_MV3_MAX_URL_CHARS, 'WEB_MV3_INVALID_DELTA');
  if (value.lang !== undefined) out.lang = assertBoundedString(value.lang, label + '.lang', 64, 'WEB_MV3_INVALID_DELTA');
  for (const key of ['baseline', 'fontPx'] as const) {
    if (value[key] !== undefined) {
      const n = assertFiniteNumber(value[key], label + '.' + key, 'WEB_MV3_INVALID_DELTA');
      if (key === 'fontPx' && n <= 0) fail('WEB_MV3_INVALID_DELTA', label + '.fontPx must be positive');
      out[key] = n;
    }
  }
  const backgroundRgb = assertOptionalRgb(value.backgroundRgb, label + '.backgroundRgb', 'WEB_MV3_INVALID_DELTA');
  if (backgroundRgb !== undefined) out.backgroundRgb = backgroundRgb;
  return out as WebBlockPatch;
}

/** Validate an incremental WebSnapshotDelta (strict, fail-closed). */
export function validateWebSnapshotDelta(value: unknown): WebSnapshotDelta {
  if (!isRecord(value)) fail('WEB_MV3_INVALID_DELTA', 'delta must be an object');
  if (value.kind !== 'delta') fail('WEB_MV3_INVALID_DELTA', 'kind must be "delta"');
  assertProtocolAndVersion(value, 'WEB_MV3_UNSUPPORTED_PROTOCOL');
  if (!isSafeIntegerInRange(value.tabId, 0, Number.MAX_SAFE_INTEGER)) {
    fail('WEB_MV3_INVALID_DELTA', 'tabId must be a non-negative safe integer');
  }
  const documentKey = assertBoundedString(value.documentKey, 'documentKey', WEB_MV3_MAX_DOCUMENT_KEY_CHARS, 'WEB_MV3_INVALID_DELTA', false);
  if (!isSafeIntegerInRange(value.epoch, 0, WEB_MV3_MAX_EPOCH)) {
    fail('WEB_MV3_INVALID_DELTA', 'epoch must be a safe integer in [0, ' + WEB_MV3_MAX_EPOCH + ']');
  }
  const out: Record<string, unknown> = {
    kind: 'delta',
    protocol: WEB_MV3_PROTOCOL,
    version: WEB_MV3_PROTOCOL_VERSION,
    tabId: value.tabId,
    documentKey,
    epoch: value.epoch,
  };
  if (value.url !== undefined) out.url = assertBoundedString(value.url, 'url', WEB_MV3_MAX_URL_CHARS, 'WEB_MV3_INVALID_DELTA', false);
  if (value.title !== undefined) out.title = assertBoundedString(value.title, 'title', WEB_MV3_MAX_TITLE_CHARS, 'WEB_MV3_INVALID_DELTA');
  if (value.viewport !== undefined) out.viewport = validateWebViewport(value.viewport, 'viewport');
  if (value.scrollX !== undefined) out.scrollX = assertFiniteNumber(value.scrollX, 'scrollX', 'WEB_MV3_INVALID_DELTA');
  if (value.scrollY !== undefined) out.scrollY = assertFiniteNumber(value.scrollY, 'scrollY', 'WEB_MV3_INVALID_DELTA');
  if (value.focusedRef !== undefined && value.focusedRef !== null) {
    out.focusedRef = assertBoundedString(value.focusedRef, 'focusedRef', 256, 'WEB_MV3_INVALID_DELTA');
  } else if (value.focusedRef === null) {
    out.focusedRef = null;
  }
  if (value.replaceAll !== undefined) {
    if (typeof value.replaceAll !== 'boolean') fail('WEB_MV3_INVALID_DELTA', 'replaceAll must be a boolean');
    out.replaceAll = value.replaceAll;
  }
  if (value.added !== undefined) out.added = validateBlockList(value.added, 'WEB_MV3_INVALID_DELTA', 'added');
  if (value.updated !== undefined) {
    if (!Array.isArray(value.updated)) fail('WEB_MV3_INVALID_DELTA', 'updated must be an array');
    const updated: WebDeltaUpdate[] = value.updated.map((entry, index) => {
      if (!isRecord(entry)) fail('WEB_MV3_INVALID_DELTA', 'updated[' + index + '] must be an object');
      const ref = assertBoundedString(entry.ref, 'updated[' + index + '].ref', 256, 'WEB_MV3_INVALID_DELTA', false);
      return { ref, patch: validateBlockPatch(entry.patch, index) };
    });
    out.updated = updated;
  }
  if (value.removed !== undefined) {
    if (!Array.isArray(value.removed)) fail('WEB_MV3_INVALID_DELTA', 'removed must be an array');
    if (value.removed.length > WEB_MV3_MAX_BLOCKS) fail('WEB_MV3_TOO_MANY_BLOCKS', 'removed array too large');
    out.removed = value.removed.map((ref, index) => assertBoundedString(ref, 'removed[' + index + ']', 256, 'WEB_MV3_INVALID_DELTA', false));
  }
  if (value.capturedAt !== undefined) out.capturedAt = assertFiniteNumber(value.capturedAt, 'capturedAt', 'WEB_MV3_INVALID_DELTA');
  return out as unknown as WebSnapshotDelta;
}

function cloneBlock(block: WebBlock): WebBlock {
  return { ...block, rect: { ...block.rect } };
}

function applyPatch(existing: WebBlock, patch: WebBlockPatch): WebBlock {
  // Spread optional fields only when the validated patch actually carries them;
  // required fields always fall back to the existing block (undefined never deletes).
  const merged: WebBlock = {
    ...existing,
    ...(patch.selector !== undefined ? { selector: patch.selector } : {}),
    ...(patch.tagName !== undefined ? { tagName: patch.tagName } : {}),
    ...(patch.role !== undefined ? { role: patch.role } : {}),
    ...(patch.text !== undefined ? { text: patch.text } : {}),
    ...(patch.rect !== undefined ? { rect: { ...patch.rect } } : {}),
    ...(patch.visible !== undefined ? { visible: patch.visible } : {}),
    ...(patch.editable !== undefined ? { editable: patch.editable } : {}),
    ...(patch.password !== undefined ? { password: patch.password } : {}),
    ...(patch.code !== undefined ? { code: patch.code } : {}),
    ...(patch.heading !== undefined ? { heading: patch.heading } : {}),
    ...(patch.href !== undefined ? { href: patch.href } : {}),
    ...(patch.lang !== undefined ? { lang: patch.lang } : {}),
    ...(patch.baseline !== undefined ? { baseline: patch.baseline } : {}),
    ...(patch.fontPx !== undefined ? { fontPx: patch.fontPx } : {}),
    ...(patch.backgroundRgb !== undefined ? { backgroundRgb: patch.backgroundRgb } : {}),
  };
  return merged;
}

/**
 * Apply a validated delta to a validated snapshot.
 *
 * - delta.epoch must be strictly greater than prev.epoch (stale batches throw
 *   WEB_MV3_STALE_EPOCH, so a delayed mutation batch cannot resurrect old text);
 * - tabId / documentKey must match exactly;
 * - a URL change without replaceAll: true is rejected
 *   (WEB_MV3_DOCUMENT_CHANGED) - navigation requires a fresh structure;
 * - updates for unknown refs are ignored, added blocks replace same-ref blocks;
 * - callers' objects are never mutated.
 */
export function applyWebSnapshotDelta(prev: WebPageSnapshot, deltaInput: WebSnapshotDelta): WebPageSnapshot {
  const delta = validateWebSnapshotDelta(deltaInput);
  if (delta.tabId !== prev.tabId || delta.documentKey !== prev.documentKey) {
    fail('WEB_MV3_DOCUMENT_MISMATCH', 'delta document identity does not match the current snapshot');
  }
  if (delta.epoch <= prev.epoch) {
    fail('WEB_MV3_STALE_EPOCH', 'delta epoch ' + delta.epoch + ' must be greater than current epoch ' + prev.epoch);
  }
  if (delta.url !== undefined && delta.url !== prev.url && delta.replaceAll !== true) {
    fail('WEB_MV3_DOCUMENT_CHANGED', 'URL changed; navigation must send a replaceAll delta or a new snapshot');
  }
  const blocks = new Map<string, WebBlock>();
  if (delta.replaceAll !== true) {
    for (const block of prev.blocks) blocks.set(block.ref, cloneBlock(block));
  }
  for (const ref of delta.removed ?? []) blocks.delete(ref);
  for (const update of delta.updated ?? []) {
    const existing = blocks.get(update.ref);
    if (!existing) continue;
    blocks.set(update.ref, applyPatch(existing, update.patch));
  }
  for (const block of delta.added ?? []) blocks.set(block.ref, cloneBlock(block));

  const nextBlocks = [...blocks.values()];
  if (nextBlocks.length > WEB_MV3_MAX_BLOCKS) {
    fail('WEB_MV3_TOO_MANY_BLOCKS', 'merged snapshot exceeds ' + WEB_MV3_MAX_BLOCKS + ' blocks');
  }
  let focusedRef: string | undefined;
  if (delta.focusedRef === null) {
    focusedRef = undefined;
  } else if (delta.focusedRef !== undefined) {
    focusedRef = delta.focusedRef;
  } else {
    focusedRef = prev.focusedRef;
  }
  if (focusedRef !== undefined && !blocks.has(focusedRef)) focusedRef = undefined;

  return {
    kind: 'snapshot',
    protocol: WEB_MV3_PROTOCOL,
    version: WEB_MV3_PROTOCOL_VERSION,
    tabId: prev.tabId,
    documentKey: prev.documentKey,
    url: delta.url ?? prev.url,
    title: delta.title ?? prev.title,
    epoch: delta.epoch,
    viewport: delta.viewport ? { ...delta.viewport } : { ...prev.viewport },
    scrollX: delta.scrollX ?? prev.scrollX,
    scrollY: delta.scrollY ?? prev.scrollY,
    ...(focusedRef !== undefined ? { focusedRef } : {}),
    blocks: nextBlocks,
    ...(delta.capturedAt !== undefined
      ? { capturedAt: delta.capturedAt }
      : prev.capturedAt !== undefined ? { capturedAt: prev.capturedAt } : {}),
  };
}

/** Validate either a snapshot or a delta frame and return its kind. */
export function detectWebMv3DataMessage(value: unknown): WebMv3DataMessage {
  if (!isRecord(value)) fail('WEB_MV3_INVALID_MESSAGE', 'message must be an object');
  if (value.kind === 'snapshot') return validateWebPageSnapshot(value);
  if (value.kind === 'delta') return validateWebSnapshotDelta(value);
  fail('WEB_MV3_INVALID_MESSAGE', 'unknown web-mv3 message kind: ' + String(value.kind));
}

/** Parse a JSON frame (string or object) into a validated snapshot/delta. */
export function parseWebMv3DataMessage(input: string | unknown): WebMv3DataMessage {
  if (typeof input === 'string') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(input);
    } catch (error) {
      fail('WEB_MV3_INVALID_MESSAGE', 'invalid JSON frame: ' + (error instanceof Error ? error.message : String(error)));
    }
    return detectWebMv3DataMessage(parsed);
  }
  return detectWebMv3DataMessage(input);
}

/** Validate a runtime -> content text injection command (strict, fail-closed). */
export function validateWebTextInjectionCommand(value: unknown): WebTextInjectionCommand {
  const code = 'WEB_MV3_INVALID_MESSAGE';
  if (!isRecord(value)) fail(code, 'command must be an object');
  if (value.kind !== 'applyText') fail(code, 'command kind must be "applyText"');
  assertProtocolAndVersion(value, code);
  const requestId = assertBoundedString(value.requestId, 'requestId', 128, code, false);
  if (!isSafeIntegerInRange(value.tabId, 0, Number.MAX_SAFE_INTEGER)) fail(code, 'tabId must be a non-negative safe integer');
  const documentKey = assertBoundedString(value.documentKey, 'documentKey', WEB_MV3_MAX_DOCUMENT_KEY_CHARS, code, false);
  if (!isSafeIntegerInRange(value.epoch, 0, WEB_MV3_MAX_EPOCH)) fail(code, 'epoch must be a safe integer in [0, ' + WEB_MV3_MAX_EPOCH + ']');
  const nodeId = assertBoundedString(value.nodeId, 'nodeId', 512, code, false);
  const ref = assertBoundedString(value.ref, 'ref', 256, code, false);
  const selector = assertBoundedString(value.selector, 'selector', WEB_MV3_MAX_SELECTOR_CHARS, code, false);
  const expectedText = assertBoundedString(value.expectedText, 'expectedText', WEB_MV3_MAX_TEXT_CHARS, code);
  const text = assertBoundedString(value.text, 'text', WEB_MV3_MAX_TEXT_CHARS, code);
  return { kind: 'applyText', protocol: WEB_MV3_PROTOCOL, version: WEB_MV3_PROTOCOL_VERSION, requestId, tabId: value.tabId, documentKey, epoch: value.epoch, nodeId, ref, selector, expectedText, text };
}

/** Validate a content -> runtime text injection acknowledgement. */
export function validateWebTextInjectionResult(value: unknown): WebTextInjectionResult {
  const code = 'WEB_MV3_INVALID_MESSAGE';
  if (!isRecord(value)) fail(code, 'command result must be an object');
  if (value.kind !== 'applyTextResult') fail(code, 'command result kind must be "applyTextResult"');
  assertProtocolAndVersion(value, code);
  const requestId = assertBoundedString(value.requestId, 'requestId', 128, code, false);
  if (typeof value.ok !== 'boolean') fail(code, 'ok must be a boolean');
  const out: { kind: 'applyTextResult'; protocol: typeof WEB_MV3_PROTOCOL; version: typeof WEB_MV3_PROTOCOL_VERSION; requestId: string; ok: boolean; code?: string; message?: string } = { kind: 'applyTextResult', protocol: WEB_MV3_PROTOCOL, version: WEB_MV3_PROTOCOL_VERSION, requestId, ok: value.ok };
  if (value.code !== undefined) out.code = assertBoundedString(value.code, 'code', 64, code, false);
  if (value.message !== undefined) out.message = assertBoundedString(value.message, 'message', 512, code);
  return out;
}
