/**
 * Cross-substrate LivingNode 7-field contract, Client Area [0,1] coordinate helpers,
 * and E_STALE_NODE / NodeTargetRef wire types (Refs #374, Refs #373).
 *
 * Mirrored in Rust: `native/win-layer1/src/protocol.rs` (`LivingNodeWire`).
 * Does NOT add any MCP primitive — the control plane stays strictly at 4 tools
 * (`newtype.observe`, `newtype.paint`, `newtype.act`, `newtype.recall`).
 */
import type { SpatialObject } from './spatial.js';
import type { PaintAnchor, Rect } from './types.js';

/**
 * Maximum frame epoch aligned with Rust `capture_stream::GENERATION_EPOCH_MAX`
 * (`(1u64 << 48) - 1 = 281_474_976_710_655`). Fits losslessly in an IEEE-754
 * double / JS safe integer (`< Number.MAX_SAFE_INTEGER`).
 */
export const LIVING_NODE_MAX_EPOCH = 0xffff_ffff_ffff;

/** Structured rejection code emitted when a target node's epoch or tile hash is stale. */
export const E_STALE_NODE = 'E_STALE_NODE' as const;

export const SUBSTRATES = ['dom', 'pdf', 'uia', 'dwrite', 'ocr', 'pixel'] as const;
export type Substrate = (typeof SUBSTRATES)[number];

export const WRITABILITIES = ['native', 'overlay', 'readonly'] as const;
export type Writability = (typeof WRITABILITIES)[number];

export const OPACITY_REASONS = ['drm', 'protected', 'sandboxed'] as const;
export type OpacityReason = (typeof OPACITY_REASONS)[number];

export type LivingNodeTier = 0 | 1 | 2;

/** Tolerance for IEEE-754 `f32` sum checks such as `x + w <= 1.0`. */
const NORM_RECT_EDGE_EPSILON = 1e-5;
const MAX_U32 = 0xffff_ffff;

const SUBSTRATE_SET: ReadonlySet<string> = new Set(SUBSTRATES);
const WRITABILITY_SET: ReadonlySet<string> = new Set(WRITABILITIES);
const OPACITY_REASON_SET: ReadonlySet<string> = new Set(OPACITY_REASONS);

/**
 * Client-area normalized rectangle in `[0.0, 1.0]` (excluding DWM shadow and
 * title bar, computed via `GetClientRect` + `ClientToScreen`).
 */
export interface NormRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly baseline?: number;
  readonly fontPx?: number;
}

/**
 * W3C Web Annotation Data Model selector subset used for durable document
 * re-anchoring across edits/reopens (`TextQuoteSelector` -> `TextPositionSelector`
 * -> `normFallback`).
 */
export interface PinnedSpan {
  readonly quoteExact: string;
  readonly prefix?: string;
  readonly suffix?: string;
  readonly startOffset?: number;
  readonly endOffset?: number;
  readonly pageIndex?: number;
  readonly normFallback?: NormRect;
}

/** Wire shape mirrored identically by Rust `LivingNodeWire` (camelCase JSON). */
export interface LivingNodeWire {
  readonly nodeId: string;
  readonly epoch: number;
  readonly substrate: Substrate;
  readonly normRect: NormRect;
  readonly anchor: PaintAnchor;
  readonly writable: Writability;
  readonly pinnedSpans?: readonly PinnedSpan[];
  readonly tier: LivingNodeTier;
  readonly opacity?: OpacityReason;
}

/** Runtime `LivingNode` extending the existing `SpatialObject` graph entry. */
export interface LivingNode extends SpatialObject, LivingNodeWire {
  /** Stable identifier equal to `objectId` across frame epochs. */
  readonly nodeId: string;
}

/** Optimistic concurrency guard carried by `paint` / `act` writes targeting a node. */
export interface NodeTargetRef {
  readonly nodeId: string;
  readonly expectedEpoch: number;
}

/** Structured `E_STALE_NODE` error payload returned by Rust / runtime guards. */
export interface StaleNodeErrorPayload {
  readonly code: typeof E_STALE_NODE;
  readonly nodeId: string;
  readonly expectedEpoch: number;
  readonly currentEpoch: number;
  readonly latestRev: number;
}

export class StaleNodeError extends Error {
  readonly code: typeof E_STALE_NODE = E_STALE_NODE;
  readonly nodeId: string;
  readonly expectedEpoch: number;
  readonly currentEpoch: number;
  readonly latestRev: number;

  constructor(payload: Omit<StaleNodeErrorPayload, 'code'>, message?: string) {
    super(
      message ??
        `${E_STALE_NODE}: node "${payload.nodeId}" expected epoch ${payload.expectedEpoch}, current is ${payload.currentEpoch} (latestRev=${payload.latestRev})`,
    );
    this.name = 'StaleNodeError';
    this.nodeId = payload.nodeId;
    this.expectedEpoch = payload.expectedEpoch;
    this.currentEpoch = payload.currentEpoch;
    this.latestRev = payload.latestRev;
  }

  toPayload(): StaleNodeErrorPayload {
    return {
      code: this.code,
      nodeId: this.nodeId,
      expectedEpoch: this.expectedEpoch,
      currentEpoch: this.currentEpoch,
      latestRev: this.latestRev,
    };
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function assertFinitePositive(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${label} must be a finite positive number, got ${String(value)}`);
  }
  return value;
}

function assertFiniteNonNegative(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a finite non-negative number, got ${String(value)}`);
  }
  return value;
}

/** Validate a 48-bit frame epoch stored as a JS safe integer. */
export function isValidLivingNodeEpoch(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= LIVING_NODE_MAX_EPOCH
  );
}

export function assertValidLivingNodeEpoch(value: unknown, label = 'epoch'): number {
  if (!isValidLivingNodeEpoch(value)) {
    throw new RangeError(
      `${label} must be a safe integer in [0, ${LIVING_NODE_MAX_EPOCH}], got ${String(value)}`,
    );
  }
  return value;
}

export function isSubstrate(value: unknown): value is Substrate {
  return typeof value === 'string' && SUBSTRATE_SET.has(value);
}

export function isWritability(value: unknown): value is Writability {
  return typeof value === 'string' && WRITABILITY_SET.has(value);
}

export function isOpacityReason(value: unknown): value is OpacityReason {
  return typeof value === 'string' && OPACITY_REASON_SET.has(value);
}

export function isLivingNodeTier(value: unknown): value is LivingNodeTier {
  return value === 0 || value === 1 || value === 2;
}

/** Validate a normalized client-area rectangle `[0.0, 1.0]` (fail closed on NaN/Infinity/OOB). */
export function validateNormRect(value: unknown): NormRect {
  if (!isPlainRecord(value)) {
    throw new TypeError('normRect must be an object');
  }
  const { x, y, w, h, baseline, fontPx } = value;
  for (const [key, field] of [
    ['x', x],
    ['y', y],
    ['w', w],
    ['h', h],
  ] as const) {
    if (typeof field !== 'number' || !Number.isFinite(field)) {
      throw new RangeError(`normRect.${key} must be a finite number, got ${String(field)}`);
    }
    if (field < 0 || field > 1) {
      throw new RangeError(`normRect.${key} must be within [0, 1], got ${field}`);
    }
  }
  const nx = x as number;
  const ny = y as number;
  const nw = w as number;
  const nh = h as number;
  if (nx + nw > 1 + NORM_RECT_EDGE_EPSILON) {
    throw new RangeError(`normRect x + w exceeds 1.0 (${nx} + ${nw} = ${nx + nw})`);
  }
  if (ny + nh > 1 + NORM_RECT_EDGE_EPSILON) {
    throw new RangeError(`normRect y + h exceeds 1.0 (${ny} + ${nh} = ${ny + nh})`);
  }
  const out: {
    x: number;
    y: number;
    w: number;
    h: number;
    baseline?: number;
    fontPx?: number;
  } = {
    x: normalizeZero(nx),
    y: normalizeZero(ny),
    w: normalizeZero(nw),
    h: normalizeZero(nh),
  };
  if (baseline !== undefined) {
    out.baseline = normalizeZero(assertFiniteNonNegative(baseline, 'normRect.baseline'));
  }
  if (fontPx !== undefined) {
    out.fontPx = assertFinitePositive(fontPx, 'normRect.fontPx');
  }
  return out;
}

/** Validate a W3C-style `PinnedSpan` selector record. */
export function validatePinnedSpan(value: unknown): PinnedSpan {
  if (!isPlainRecord(value)) {
    throw new TypeError('pinnedSpan must be an object');
  }
  if (typeof value.quoteExact !== 'string' || value.quoteExact.length === 0) {
    throw new TypeError('pinnedSpan.quoteExact must be a non-empty string');
  }
  const out: {
    quoteExact: string;
    prefix?: string;
    suffix?: string;
    startOffset?: number;
    endOffset?: number;
    pageIndex?: number;
    normFallback?: NormRect;
  } = { quoteExact: value.quoteExact };

  if (value.prefix !== undefined) {
    if (typeof value.prefix !== 'string') throw new TypeError('pinnedSpan.prefix must be a string');
    out.prefix = value.prefix;
  }
  if (value.suffix !== undefined) {
    if (typeof value.suffix !== 'string') throw new TypeError('pinnedSpan.suffix must be a string');
    out.suffix = value.suffix;
  }
  if (value.startOffset !== undefined) {
    if (typeof value.startOffset !== 'number' || !Number.isSafeInteger(value.startOffset) || value.startOffset < 0) {
      throw new RangeError(`pinnedSpan.startOffset must be a non-negative safe integer, got ${String(value.startOffset)}`);
    }
    out.startOffset = value.startOffset;
  }
  if (value.endOffset !== undefined) {
    if (typeof value.endOffset !== 'number' || !Number.isSafeInteger(value.endOffset) || value.endOffset < 0) {
      throw new RangeError(`pinnedSpan.endOffset must be a non-negative safe integer, got ${String(value.endOffset)}`);
    }
    out.endOffset = value.endOffset;
  }
  if (out.startOffset !== undefined && out.endOffset !== undefined && out.endOffset < out.startOffset) {
    throw new RangeError(`pinnedSpan.endOffset (${out.endOffset}) must be >= startOffset (${out.startOffset})`);
  }
  if (value.pageIndex !== undefined) {
    if (
      typeof value.pageIndex !== 'number' ||
      !Number.isSafeInteger(value.pageIndex) ||
      value.pageIndex < 0 ||
      value.pageIndex > MAX_U32
    ) {
      throw new RangeError(`pinnedSpan.pageIndex must be a u32 safe integer, got ${String(value.pageIndex)}`);
    }
    out.pageIndex = value.pageIndex;
  }
  if (value.normFallback !== undefined) {
    out.normFallback = validateNormRect(value.normFallback);
  }
  return out;
}

function validatePaintAnchorWire(value: unknown): PaintAnchor {
  if (!isPlainRecord(value)) {
    throw new TypeError('anchor must be an object');
  }
  if (typeof value.hwnd !== 'number' || !Number.isSafeInteger(value.hwnd)) {
    throw new RangeError(`anchor.hwnd must be a safe integer, got ${String(value.hwnd)}`);
  }
  if (!isPlainRecord(value.rect)) {
    throw new TypeError('anchor.rect must be an object');
  }
  const rect = value.rect;
  for (const key of ['x', 'y', 'width', 'height'] as const) {
    const field = rect[key];
    if (typeof field !== 'number' || !Number.isFinite(field)) {
      throw new RangeError(`anchor.rect.${key} must be a finite number, got ${String(field)}`);
    }
  }
  if ((rect.width as number) < 0 || (rect.height as number) < 0) {
    throw new RangeError('anchor.rect width/height must be non-negative');
  }
  const coordinateSpace = value.coordinateSpace;
  if (
    coordinateSpace !== undefined &&
    coordinateSpace !== 'clientPixels' &&
    coordinateSpace !== 'clientNormalized'
  ) {
    throw new TypeError(`anchor.coordinateSpace is invalid: ${String(coordinateSpace)}`);
  }
  if (value.scrollXRatio !== undefined && (typeof value.scrollXRatio !== 'number' || !Number.isFinite(value.scrollXRatio))) {
    throw new RangeError(`anchor.scrollXRatio must be finite, got ${String(value.scrollXRatio)}`);
  }
  if (value.scrollYRatio !== undefined && (typeof value.scrollYRatio !== 'number' || !Number.isFinite(value.scrollYRatio))) {
    throw new RangeError(`anchor.scrollYRatio must be finite, got ${String(value.scrollYRatio)}`);
  }
  if (value.documentKey !== undefined && typeof value.documentKey !== 'string') {
    throw new TypeError('anchor.documentKey must be a string');
  }
  return {
    hwnd: value.hwnd,
    rect: {
      x: normalizeZero(rect.x as number),
      y: normalizeZero(rect.y as number),
      width: normalizeZero(rect.width as number),
      height: normalizeZero(rect.height as number),
    },
    ...(coordinateSpace !== undefined ? { coordinateSpace } : {}),
    ...(value.scrollXRatio !== undefined ? { scrollXRatio: normalizeZero(value.scrollXRatio as number) } : {}),
    ...(value.scrollYRatio !== undefined ? { scrollYRatio: normalizeZero(value.scrollYRatio as number) } : {}),
    ...(value.documentKey !== undefined ? { documentKey: value.documentKey } : {}),
  };
}

/** Validate a `NodeTargetRef` optimistic concurrency guard. */
export function validateNodeTargetRef(value: unknown): NodeTargetRef {
  if (!isPlainRecord(value)) {
    throw new TypeError('target must be an object');
  }
  if (typeof value.nodeId !== 'string' || value.nodeId.length === 0) {
    throw new TypeError('target.nodeId must be a non-empty string');
  }
  const expectedEpoch = assertValidLivingNodeEpoch(value.expectedEpoch, 'target.expectedEpoch');
  return { nodeId: value.nodeId, expectedEpoch };
}

/** Runtime type guard for structured `E_STALE_NODE` error payloads from Rust/IPC. */
export function isStaleNodeErrorPayload(value: unknown): value is StaleNodeErrorPayload {
  return (
    isPlainRecord(value) &&
    value.code === E_STALE_NODE &&
    typeof value.nodeId === 'string' &&
    value.nodeId.length > 0 &&
    isValidLivingNodeEpoch(value.expectedEpoch) &&
    isValidLivingNodeEpoch(value.currentEpoch) &&
    typeof value.latestRev === 'number' &&
    Number.isSafeInteger(value.latestRev) &&
    value.latestRev >= 0
  );
}

/** Validate a wire-format `LivingNodeWire` object (strict fail-closed). */
export function validateLivingNodeWire(value: unknown): LivingNodeWire {
  if (!isPlainRecord(value)) {
    throw new TypeError('livingNode must be an object');
  }
  if (typeof value.nodeId !== 'string' || value.nodeId.length === 0) {
    throw new TypeError('livingNode.nodeId must be a non-empty string');
  }
  const epoch = assertValidLivingNodeEpoch(value.epoch, 'livingNode.epoch');
  if (!isSubstrate(value.substrate)) {
    throw new TypeError(`livingNode.substrate is invalid: ${String(value.substrate)}`);
  }
  const normRect = validateNormRect(value.normRect);
  const anchor = validatePaintAnchorWire(value.anchor);
  if (!isWritability(value.writable)) {
    throw new TypeError(`livingNode.writable is invalid: ${String(value.writable)}`);
  }
  if (!isLivingNodeTier(value.tier)) {
    throw new RangeError(`livingNode.tier must be 0, 1, or 2, got ${String(value.tier)}`);
  }
  let pinnedSpans: PinnedSpan[] | undefined;
  if (value.pinnedSpans !== undefined) {
    if (!Array.isArray(value.pinnedSpans)) {
      throw new TypeError('livingNode.pinnedSpans must be an array');
    }
    if (value.pinnedSpans.length > 0) {
      pinnedSpans = value.pinnedSpans.map(validatePinnedSpan);
    }
  }
  if (value.opacity !== undefined && !isOpacityReason(value.opacity)) {
    throw new TypeError(`livingNode.opacity is invalid: ${String(value.opacity)}`);
  }
  return {
    nodeId: value.nodeId,
    epoch,
    substrate: value.substrate,
    normRect,
    anchor,
    writable: value.writable,
    ...(pinnedSpans !== undefined ? { pinnedSpans } : {}),
    tier: value.tier,
    ...(value.opacity !== undefined ? { opacity: value.opacity } : {}),
  };
}

/** Construct a validated `LivingNode` extending an existing `SpatialObject`. */
export function createLivingNode(spatial: SpatialObject, wire: LivingNodeWire): LivingNode {
  const validated = validateLivingNodeWire(wire);
  if (validated.nodeId !== spatial.objectId) {
    throw new Error(
      `livingNode.nodeId ("${validated.nodeId}") must match spatial.objectId ("${spatial.objectId}")`,
    );
  }
  return {
    ...spatial,
    ...validated,
  };
}

/** Project a `LivingNode` to the exact Rust-mirrored `LivingNodeWire` JSON shape. */
export function livingNodeToWire(node: LivingNodeWire): LivingNodeWire {
  return validateLivingNodeWire(node);
}

/**
 * Convert logical DIP pixels to physical pixels using `Math.round()`
 * (avoids blurry 1px hairlines under fractional DPI such as `125%`).
 */
export function logicalToPhysicalPx(logicalPx: number, dpiScale: number): number {
  if (typeof logicalPx !== 'number' || !Number.isFinite(logicalPx)) {
    throw new RangeError(`logicalPx must be finite, got ${String(logicalPx)}`);
  }
  assertFinitePositive(dpiScale, 'dpiScale');
  return normalizeZero(Math.round(logicalPx * dpiScale));
}

/**
 * Convert a client-area normalized `[0, 1]` rectangle into physical client
 * pixels using edge `Math.round()`, guaranteeing crisp alignment and zero
 * 1px seams/overlaps for adjacent tiles at fractional DPI (e.g. `2560x1600 @ 125%`).
 */
export function normRectToPhysicalRect(
  norm: NormRect,
  clientWidth: number,
  clientHeight: number,
): Rect {
  const validated = validateNormRect(norm);
  const cw = assertFinitePositive(clientWidth, 'clientWidth');
  const ch = assertFinitePositive(clientHeight, 'clientHeight');
  const left = Math.round(validated.x * cw);
  const top = Math.round(validated.y * ch);
  const right = Math.round((validated.x + validated.w) * cw);
  const bottom = Math.round((validated.y + validated.h) * ch);
  return {
    x: normalizeZero(left),
    y: normalizeZero(top),
    width: normalizeZero(Math.max(0, right - left)),
    height: normalizeZero(Math.max(0, bottom - top)),
  };
}

/**
 * Convert a physical client-area pixel rectangle into normalized `[0, 1]`
 * coordinates (fail closed on NaN/Infinity, empty client area, or out-of-bounds rect).
 */
export function physicalRectToNormRect(
  rect: Rect,
  clientWidth: number,
  clientHeight: number,
): NormRect {
  const cw = assertFinitePositive(clientWidth, 'clientWidth');
  const ch = assertFinitePositive(clientHeight, 'clientHeight');
  if (!isPlainRecord(rect)) {
    throw new TypeError('rect must be an object');
  }
  const rx = assertFiniteNonNegative(rect.x, 'rect.x');
  const ry = assertFiniteNonNegative(rect.y, 'rect.y');
  const rw = assertFiniteNonNegative(rect.width, 'rect.width');
  const rh = assertFiniteNonNegative(rect.height, 'rect.height');
  if (rx + rw > cw || ry + rh > ch) {
    throw new RangeError(
      `rect (${rx},${ry},${rw},${rh}) exceeds client area (${cw}x${ch})`,
    );
  }
  return validateNormRect({
    x: rx / cw,
    y: ry / ch,
    w: rw / cw,
    h: rh / ch,
  });
}

// ---- #374 P-1b: E_STALE_NODE freshness guard, single retry, & local router ----

/**
 * Verify that a write target's `expectedEpoch` is not older than `currentEpoch`
 * and its underlying tile hash has not changed. Throws `StaleNodeError` on mismatch
 * so stale coordinates are never silently applied.
 */
export function checkNodeTargetFreshness(
  target: NodeTargetRef,
  currentEpoch: number,
  tileHashChanged: boolean,
  latestRev: number,
): void {
  const validTarget = validateNodeTargetRef(target);
  const validCurrent = assertValidLivingNodeEpoch(currentEpoch, 'currentEpoch');
  if (typeof latestRev !== 'number' || !Number.isSafeInteger(latestRev) || latestRev < 0) {
    throw new RangeError(`latestRev must be a non-negative safe integer, got ${String(latestRev)}`);
  }
  if (validTarget.expectedEpoch < validCurrent || tileHashChanged) {
    throw new StaleNodeError({
      nodeId: validTarget.nodeId,
      expectedEpoch: validTarget.expectedEpoch,
      currentEpoch: validCurrent,
      latestRev,
    });
  }
}

export interface StaleNodeRetryOptions<T> {
  readonly target: NodeTargetRef;
  readonly attempt: (target: NodeTargetRef) => Promise<T> | T;
  /** Called once with the stale error's `latestRev` to fetch an updated target via `observe({ sinceRev })`. */
  readonly refreshTarget: (err: StaleNodeError) => Promise<NodeTargetRef | null> | NodeTargetRef | null;
}

/**
 * Execute a node-targeted operation with at most ONE automatic retry on `E_STALE_NODE`.
 * If the refresh returns `null` or the retry also fails with `E_STALE_NODE`, throws.
 */
export async function withStaleNodeRetryOnce<T>(options: StaleNodeRetryOptions<T>): Promise<T> {
  try {
    return await options.attempt(options.target);
  } catch (err) {
    if (!(err instanceof StaleNodeError)) throw err;
    const refreshed = await options.refreshTarget(err);
    if (refreshed === null) throw err;
    const validRefreshed = validateNodeTargetRef(refreshed);
    return await options.attempt(validRefreshed);
  }
}

export type LocalDeterministicCommandWord = '撤销' | '关闭' | '剥离' | '恢复';

export interface LocalDeterministicCommandRoute {
  readonly tool: 'newtype.act';
  readonly kind: 'history.undo' | 'overlay.close' | 'node.peel' | 'node.restore';
  readonly command: LocalDeterministicCommandWord;
}

const LOCAL_COMMAND_ROUTES: ReadonlyMap<string, LocalDeterministicCommandRoute> = new Map([
  ['撤销', { tool: 'newtype.act', kind: 'history.undo', command: '撤销' }],
  ['关闭', { tool: 'newtype.act', kind: 'overlay.close', command: '关闭' }],
  ['剥离', { tool: 'newtype.act', kind: 'node.peel', command: '剥离' }],
  ['恢复', { tool: 'newtype.act', kind: 'node.restore', command: '恢复' }],
]);

export interface RoutedNodeEntry {
  readonly nodeId: string;
  readonly epoch: number;
  readonly normRect: NormRect;
  readonly anchor: PaintAnchor;
  readonly tileHash?: string;
}

/**
 * Zero-inference local deterministic router (design target `<0.5ms`, benchmarked
 * separately — do not claim unmeasured timings):
 * 1) `nodeId -> normRect/anchor` lookup with optional `epoch` freshness guard.
 * 2) Exact command words (`撤销` / `关闭` / `剥离` / `恢复`) mapped directly to primitives.
 */
export class LocalDeterministicRouter {
  private readonly nodes = new Map<string, RoutedNodeEntry>();

  get size(): number {
    return this.nodes.size;
  }

  register(entry: RoutedNodeEntry): void {
    const validEpoch = assertValidLivingNodeEpoch(entry.epoch, 'epoch');
    const validNormRect = validateNormRect(entry.normRect);
    const validAnchor = validatePaintAnchorWire(entry.anchor);
    if (typeof entry.nodeId !== 'string' || entry.nodeId.length === 0) {
      throw new TypeError('entry.nodeId must be a non-empty string');
    }
    this.nodes.set(entry.nodeId, {
      nodeId: entry.nodeId,
      epoch: validEpoch,
      normRect: validNormRect,
      anchor: validAnchor,
      ...(entry.tileHash !== undefined ? { tileHash: entry.tileHash } : {}),
    });
  }

  remove(nodeId: string): boolean {
    return this.nodes.delete(nodeId);
  }

  clear(): void {
    this.nodes.clear();
  }

  lookupNode(
    nodeId: string,
    expectedEpoch?: number,
    latestRev = 0,
    currentTileHash?: string,
  ): RoutedNodeEntry | undefined {
    const entry = this.nodes.get(nodeId);
    if (entry === undefined) return undefined;
    if (expectedEpoch !== undefined) {
      const tileHashChanged =
        entry.tileHash !== undefined &&
        currentTileHash !== undefined &&
        entry.tileHash !== currentTileHash;
      checkNodeTargetFreshness({ nodeId, expectedEpoch }, entry.epoch, tileHashChanged, latestRev);
    }
    return entry;
  }

  routeCommandWord(rawInput: string): LocalDeterministicCommandRoute | null {
    if (typeof rawInput !== 'string') return null;
    return LOCAL_COMMAND_ROUTES.get(rawInput.trim()) ?? null;
  }
}
