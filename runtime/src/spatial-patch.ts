import type { Point, Rect } from './types.js';

/**
 * Scene-independent spatial edit / annotation patch protocol and a
 * copy-on-write versioned snapshot store.
 *
 * Nothing in this module knows about a particular overlay kind (chart, text,
 * formula, card, UI). Callers supply immutable overlay object snapshots and
 * geometry; the module derives the same structured patch for every kind:
 *
 *   { elementId, originalBounds, targetBounds, transformDelta, annotations }
 *
 * That single object is what one Enter press emits after a multi-pin
 * annotation gesture, so a consumer can apply the transform and all pins
 * atomically without a full-page redraw. Field names mirror the L1 host
 * interaction events (spatial_delete / targeted_regenerate / spatial_patch /
 * spatial_transform / spatial_adjust).
 */

/** Wire-format revision for the spatial patch contract. */
export const SPATIAL_PATCH_PROTOCOL_VERSION = 1 as const;

/** A generic overlay element snapshot. `kind` and `payload` stay opaque. */
export interface OverlayObjectSnapshot {
  readonly elementId: string;
  readonly bounds: Rect;
  readonly kind: string;
  readonly payload?: unknown;
  readonly zIndex?: number;
  /** Locked objects are skipped by box selection unless explicitly included. */
  readonly locked?: boolean;
  readonly parentId?: string | null;
  /** Compiled spatial annotations already attached to the element. */
  readonly annotations?: readonly SpatialAnnotation[];
}

/** Affine delta in the same coordinate space as the object bounds. */
export interface SpatialTransformDelta {
  readonly dx: number;
  readonly dy: number;
  readonly dw: number;
  readonly dh: number;
  readonly scaleX: number;
  readonly scaleY: number;
}

// ---------------------------------------------------------------------------
// F12 / PPT-style live property edits (issue #156): original -> target.
// ---------------------------------------------------------------------------

/**
 * Whitelisted per-element visual fields supported by the F12 in-place style
 * editor. The list is intentionally closed: only semantic properties travel
 * in styleDiff; no arbitrary CSS text, selectors, URLs or expressions do.
 */
export const SPATIAL_STYLE_FIELDS = [
  'color',
  'accent',
  'fontSize',
  'padding',
  'spacing',
  'width',
  'height',
  'radius',
] as const;
export type SpatialStyleField = (typeof SPATIAL_STYLE_FIELDS)[number];

/** Bounds for numeric style values (all CSS px). */
export const SPATIAL_STYLE_LIMITS = {
  fontSize: { min: 4, max: 512 },
  padding: { min: 0, max: 512 },
  spacing: { min: -512, max: 512 },
  width: { min: 1, max: 8192 },
  height: { min: 1, max: 8192 },
  radius: { min: 0, max: 4096 },
} as const;

/** Canonical color strings are lowercase #rrggbb; numeric fields stay numbers. */
export type SpatialStyleValue = string | number;

/**
 * One exact property difference source agents can apply directly:
 * { field: 'fontSize', original: 14, target: 18 }.
 * Color values are canonical lowercase '#rrggbb'.
 */
export interface SpatialStyleDiffEntry {
  readonly field: SpatialStyleField;
  readonly original: SpatialStyleValue;
  readonly target: SpatialStyleValue;
}

/** Loose pre-validation draft accepted by compileSpatialPatch.styleDiff. */
export interface SpatialStyleDiffDraft {
  readonly field: unknown;
  readonly original: unknown;
  readonly target: unknown;
}

export type SpatialStyleDiff = readonly SpatialStyleDiffEntry[];
/** Alias for the one-shot Enter patch type used by the host style editor. */
export type SpatialPatch = CompiledSpatialPatch;

/** One compiled pin: normalized, target-local and page-space coordinates. */
export interface SpatialAnnotation {
  readonly id: string;
  readonly index: number;
  readonly label: string;
  readonly nx: number;
  readonly ny: number;
  /** Target-local physical pixels. */
  readonly x: number;
  readonly y: number;
  /** Page-space physical pixels. */
  readonly px: number;
  readonly py: number;
}

/** A pin as the interaction layer queues it (ids are assigned on compile). */
export interface SpatialAnnotationDraft {
  readonly id?: string;
  readonly label?: string;
  /** Normalized position in [0,1] relative to the element target bounds. */
  readonly nx: number;
  readonly ny: number;
}

/** A queued pin after the queue assigns its id but before Enter compiles bounds. */
export interface QueuedSpatialAnnotation {
  readonly id: string;
  readonly label?: string;
  readonly nx: number;
  readonly ny: number;
}

/** The one-and-only package produced by Enter for a multi-pin annotation. */
export interface CompiledSpatialPatch {
  readonly elementId: string;
  readonly originalBounds: Rect;
  readonly targetBounds: Rect;
  readonly transformDelta: SpatialTransformDelta;
  readonly annotations: readonly SpatialAnnotation[];
  /** Exact field-level visual differences from the F12 style editor (empty when untouched). */
  readonly styleDiff: readonly SpatialStyleDiffEntry[];
}

export interface SpatialPatchDraft {
  readonly elementId: string;
  readonly originalBounds: Rect;
  /** Final geometry. When present it wins over translate/scale in transformDelta. */
  readonly targetBounds?: Rect;
  /** When targetBounds is absent, target bounds are derived from this delta. */
  readonly transformDelta?: SpatialTransformDelta;
  readonly annotations?: readonly SpatialAnnotationDraft[];
  /** F12/PPT-style live field edits compiled with this Enter patch. */
  readonly styleDiff?: readonly (SpatialStyleDiffEntry | SpatialStyleDiffDraft)[];
}

export interface DeletedSpatialElement {
  readonly elementId: string;
  readonly bounds: Rect;
  readonly kind: string;
}

/** Wire data for `spatial_delete` (feedback is one shared optional string). */
export interface SpatialDeletePatch {
  readonly elementIds: readonly string[];
  readonly items: readonly DeletedSpatialElement[];
  readonly feedback?: string;
}

/** Wire data for `targeted_regenerate`, exactly three fields. */
export interface TargetedRegenerateRequest {
  readonly elementId: string;
  readonly bounds: Rect;
  readonly feedback: string;
}

export interface DeletePatchOptions {
  /** Inline feedback such as 'not satisfied with this part'. */
  readonly feedback?: string;
}

export interface SpatialTransformItem {
  readonly elementId: string;
  readonly originalBounds: Rect;
  readonly targetBounds: Rect;
  readonly transformDelta: SpatialTransformDelta;
}

/** Wire data for `spatial_transform` (resize handle commit). */
export interface SpatialTransformPatch {
  readonly elementIds: readonly string[];
  readonly items: readonly SpatialTransformItem[];
  readonly handle: string;
  readonly bounds: Rect;
}

export interface SpatialTransformDraft {
  readonly elementId: string;
  readonly originalBounds: Rect;
  readonly targetBounds: Rect;
}

/** Wire data for `spatial_adjust` (generic curve / layout handle callback). */
export interface SpatialAdjustRequest {
  readonly elementId: string;
  readonly handle: string;
  readonly phase: 'move' | 'commit';
  readonly dx: number;
  readonly dy: number;
  readonly bounds: Rect;
  readonly originalBounds: Rect;
  readonly targetBounds: Rect;
}

export interface BoxSelectOptions {
  /** 'intersect' (default): any overlap. 'contain': fully enclosed elements only. */
  readonly mode?: 'intersect' | 'contain';
  /** Locked snapshots are skipped unless this is true. */
  readonly includeLocked?: boolean;
}

export interface SpatialSnapshot {
  readonly version: number;
  readonly parentVersion: number | null;
  readonly objects: readonly OverlayObjectSnapshot[];
}

export interface SpatialAnnotationQueueTarget {
  readonly elementId: string;
  readonly originalBounds: Rect;
  readonly targetBounds?: Rect;
}

// ---------------------------------------------------------------------------
// Geometry primitives
// ---------------------------------------------------------------------------

function finiteNumber(value: number, name: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`spatial ${name} must be a finite number`);
  }
}

// ---------------------------------------------------------------------------
// Style diff validation
// ---------------------------------------------------------------------------

function isSpatialStyleField(value: unknown): value is SpatialStyleField {
  return typeof value === 'string' && (SPATIAL_STYLE_FIELDS as readonly string[]).includes(value);
}

function normalizeSpatialStyleColor(value: unknown, label: string): string {
  if (Array.isArray(value)) {
    if (value.length !== 3) throw new TypeError(`${label} must be a #rrggbb color or RGB triple`);
    const channels = value.map((channel, index) => {
      if (typeof channel !== 'number' || !Number.isFinite(channel) || channel < 0 || channel > 255) {
        throw new RangeError(`${label}[${index}] must be a finite channel in [0, 255]`);
      }
      return Math.round(channel);
    });
    return '#' + channels.map((channel) => channel.toString(16).padStart(2, '0')).join('');
  }
  if (typeof value !== 'string') throw new TypeError(`${label} must be a #rrggbb color string`);
  const trimmed = value.trim();
  if (!/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(trimmed)) {
    throw new RangeError(`${label} must be a #rgb or #rrggbb color`);
  }
  if (trimmed.length === 4) {
    return '#' + trimmed.slice(1).split('').map((part) => part + part).join('').toLowerCase();
  }
  return trimmed.toLowerCase();
}

function normalizeSpatialStyleValue(field: SpatialStyleField, value: unknown, label: string): SpatialStyleValue {
  if (field === 'color' || field === 'accent') return normalizeSpatialStyleColor(value, label);
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
  const limit = SPATIAL_STYLE_LIMITS[field];
  if (value < limit.min || value > limit.max) {
    throw new RangeError(`${label} must be between ${limit.min} and ${limit.max}`);
  }
  return Math.round(value * 1000) / 1000;
}

/**
 * Validates, canonicalizes and sorts a styleDiff. Unknown fields, duplicate
 * fields, CSS-text injection and non-finite/out-of-range numbers fail closed.
 * Entries whose normalized original === target are omitted (they are not a diff).
 */
export function normalizeSpatialStyleDiff(value: unknown): SpatialStyleDiffEntry[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new TypeError('spatial styleDiff must be an array');
  if (value.length > SPATIAL_STYLE_FIELDS.length * 2) {
    throw new RangeError('spatial styleDiff has too many entries');
  }
  const normalized = new Map<SpatialStyleField, SpatialStyleDiffEntry>();
  for (let index = 0; index < value.length; index += 1) {
    const raw = value[index];
    const label = `styleDiff[${index}]`;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new TypeError(`${label} must be an object`);
    }
    const entry = raw as Record<string, unknown>;
    if (!isSpatialStyleField(entry.field)) {
      throw new RangeError(`${label}.field must be one of ${SPATIAL_STYLE_FIELDS.join(', ')}: ${String(entry.field)}`);
    }
    if (normalized.has(entry.field)) throw new Error(`duplicate spatial styleDiff field: ${entry.field}`);
    const field = entry.field;
    const original = normalizeSpatialStyleValue(field, entry.original, `${label}.original`);
    const target = normalizeSpatialStyleValue(field, entry.target, `${label}.target`);
    if (original === target) continue;
    normalized.set(field, { field, original, target });
  }
  // Schema order (not caller insertion order) keeps the agent-facing diff deterministic.
  return SPATIAL_STYLE_FIELDS
    .filter((field) => normalized.has(field))
    .map((field) => normalized.get(field)!);
}

/** Normalizes a possibly reversed marquee (negative width/height) into a Rect. */
export function normalizeRect(rect: Rect): Rect {
  const { x, y, width, height } = rect;
  finiteNumber(x, 'x');
  finiteNumber(y, 'y');
  finiteNumber(width, 'width');
  finiteNumber(height, 'height');
  return {
    x: width < 0 ? x + width : x,
    y: height < 0 ? y + height : y,
    width: Math.abs(width),
    height: Math.abs(height),
  };
}

export function rectsIntersect(a: Rect, b: Rect): boolean {
  const left = normalizeRect(a);
  const right = normalizeRect(b);
  return left.x < right.x + right.width &&
    right.x < left.x + left.width &&
    left.y < right.y + right.height &&
    right.y < left.y + left.height;
}

export function rectContainsRect(outer: Rect, inner: Rect): boolean {
  const box = normalizeRect(outer);
  const target = normalizeRect(inner);
  return target.x >= box.x &&
    target.y >= box.y &&
    target.x + target.width <= box.x + box.width &&
    target.y + target.height <= box.y + box.height;
}

export function pointInRect(point: Point, rect: Rect): boolean {
  finiteNumber(point.x, 'point.x');
  finiteNumber(point.y, 'point.y');
  const box = normalizeRect(rect);
  return point.x >= box.x && point.y >= box.y &&
    point.x <= box.x + box.width && point.y <= box.y + box.height;
}

export function rectUnion(a: Rect, b: Rect): Rect {
  const left = normalizeRect(a);
  const right = normalizeRect(b);
  const x = Math.min(left.x, right.x);
  const y = Math.min(left.y, right.y);
  return {
    x,
    y,
    width: Math.max(left.x + left.width, right.x + right.width) - x,
    height: Math.max(left.y + left.height, right.y + right.height) - y,
  };
}

export function rectsEqual(a: Rect, b: Rect, epsilon = 1e-6): boolean {
  const left = normalizeRect(a);
  const right = normalizeRect(b);
  return Math.abs(left.x - right.x) <= epsilon &&
    Math.abs(left.y - right.y) <= epsilon &&
    Math.abs(left.width - right.width) <= epsilon &&
    Math.abs(left.height - right.height) <= epsilon;
}

// ---------------------------------------------------------------------------
// Transform delta
// ---------------------------------------------------------------------------

export function identityTransformDelta(): SpatialTransformDelta {
  return { dx: 0, dy: 0, dw: 0, dh: 0, scaleX: 1, scaleY: 1 };
}

function validateTransformDelta(delta: SpatialTransformDelta): void {
  finiteNumber(delta.dx, 'dx');
  finiteNumber(delta.dy, 'dy');
  finiteNumber(delta.dw, 'dw');
  finiteNumber(delta.dh, 'dh');
  finiteNumber(delta.scaleX, 'scaleX');
  finiteNumber(delta.scaleY, 'scaleY');
}

/** Applies translate+size delta around the top-left bounds origin. */
export function applyTransformDelta(bounds: Rect, delta: SpatialTransformDelta): Rect {
  validateTransformDelta(delta);
  const base = normalizeRect(bounds);
  return normalizeRect({
    x: base.x + delta.dx,
    y: base.y + delta.dy,
    width: base.width + delta.dw,
    height: base.height + delta.dh,
  });
}

/** Expresses a bounds change as the shared { dx, dy, dw, dh, scaleX, scaleY } delta. */
export function deriveTransformDelta(originalBounds: Rect, targetBounds: Rect): SpatialTransformDelta {
  const original = normalizeRect(originalBounds);
  const target = normalizeRect(targetBounds);
  return {
    dx: target.x - original.x,
    dy: target.y - original.y,
    dw: target.width - original.width,
    dh: target.height - original.height,
    scaleX: original.width === 0 ? 1 : target.width / original.width,
    scaleY: original.height === 0 ? 1 : target.height / original.height,
  };
}

/** Compiles the `spatial_transform` wire payload from per-element drafts. */
export function compileTransformPatch(
  drafts: readonly SpatialTransformDraft[],
  handle: string,
  bounds: Rect,
): SpatialTransformPatch {
  const items: SpatialTransformItem[] = drafts.map((draft) => {
    const originalBounds = normalizeRect(draft.originalBounds);
    const targetBounds = normalizeRect(draft.targetBounds);
    return {
      elementId: draft.elementId,
      originalBounds,
      targetBounds,
      transformDelta: deriveTransformDelta(originalBounds, targetBounds),
    };
  });
  return { elementIds: items.map((item) => item.elementId), items, handle, bounds: normalizeRect(bounds) };
}

// ---------------------------------------------------------------------------
// Box selection
// ---------------------------------------------------------------------------

/** Returns the snapshots intersecting (or contained by) a marquee box. */
export function selectObjectsInBox(
  objects: readonly OverlayObjectSnapshot[],
  marquee: Rect,
  options: BoxSelectOptions = {},
): OverlayObjectSnapshot[] {
  const box = normalizeRect(marquee);
  const mode = options.mode ?? 'intersect';
  return objects.filter((object) => {
    if (object.locked && options.includeLocked !== true) return false;
    const bounds = normalizeRect(object.bounds);
    return mode === 'contain' ? rectContainsRect(box, bounds) : rectsIntersect(box, bounds);
  });
}

// ---------------------------------------------------------------------------
// Delete + targeted regenerate
// ---------------------------------------------------------------------------

/** Builds the exact `targeted_regenerate` payload for inline feedback, if any. */
export function compileTargetedRegenerateRequest(
  element: Pick<OverlayObjectSnapshot, 'elementId' | 'bounds'>,
  feedback: string | undefined,
): TargetedRegenerateRequest | undefined {
  if (typeof feedback !== 'string') return undefined;
  const text = feedback.trim();
  if (text.length === 0) return undefined;
  return { elementId: element.elementId, bounds: normalizeRect(element.bounds), feedback: text };
}

/**
 * Compiles the `spatial_delete` wire data for a box selection.
 * `feedback` stays one shared optional string; targeted regenerate payloads are
 * produced separately by compileTargetedRegenerateRequests so consumers only
 * regenerate the affected element(s).
 */
export function compileDeletePatch(
  objects: readonly OverlayObjectSnapshot[],
  elementIds: readonly string[],
  options: DeletePatchOptions = {},
): SpatialDeletePatch {
  const byId = new Map(objects.map((object) => [object.elementId, object]));
  const seen = new Set<string>();
  const items: DeletedSpatialElement[] = [];
  for (const elementId of elementIds) {
    if (seen.has(elementId)) continue;
    seen.add(elementId);
    const object = byId.get(elementId);
    if (!object) throw new Error(`unknown spatial element: ${elementId}`);
    items.push({ elementId, bounds: normalizeRect(object.bounds), kind: object.kind });
  }
  const feedback = typeof options.feedback === 'string' ? options.feedback.trim() : '';
  return {
    elementIds: items.map((item) => item.elementId),
    items,
    ...(feedback.length > 0 ? { feedback } : {}),
  };
}

/** One `targeted_regenerate` payload per deleted element, if feedback is non-empty. */
export function compileTargetedRegenerateRequests(
  objects: readonly OverlayObjectSnapshot[],
  elementIds: readonly string[],
  feedback: string | undefined,
): TargetedRegenerateRequest[] {
  const byId = new Map(objects.map((object) => [object.elementId, object]));
  const seen = new Set<string>();
  const requests: TargetedRegenerateRequest[] = [];
  for (const elementId of elementIds) {
    if (seen.has(elementId)) continue;
    seen.add(elementId);
    const object = byId.get(elementId);
    if (!object) throw new Error(`unknown spatial element: ${elementId}`);
    const request = compileTargetedRegenerateRequest(object, feedback);
    if (request) requests.push(request);
  }
  return requests;
}

// ---------------------------------------------------------------------------
// Annotation patch compilation
// ---------------------------------------------------------------------------

function unitNumber(value: number, name: string): number {
  finiteNumber(value, name);
  return Math.min(1, Math.max(0, value));
}

function compileAnnotations(
  drafts: readonly SpatialAnnotationDraft[],
  targetBounds: Rect,
): SpatialAnnotation[] {
  const seen = new Set<string>();
  return drafts.map((draft, index) => {
    if (!draft) throw new TypeError('spatial annotation draft is required');
    const nx = unitNumber(draft.nx, 'annotation.nx');
    const ny = unitNumber(draft.ny, 'annotation.ny');
    const id = draft.id ?? `pin-${index + 1}`;
    if (seen.has(id)) {
      throw new Error(`duplicate spatial annotation id: ${id}`);
    }
    seen.add(id);
    const x = nx * targetBounds.width;
    const y = ny * targetBounds.height;
    return {
      id,
      index,
      label: draft.label ?? '',
      nx,
      ny,
      x,
      y,
      px: targetBounds.x + x,
      py: targetBounds.y + y,
    };
  });
}

/**
 * Compiles one element's pending transform + every queued annotation into the
 * single structured patch emitted by Enter.
 */
export function compileSpatialPatch(draft: SpatialPatchDraft): CompiledSpatialPatch {
  if (typeof draft.elementId !== 'string' || draft.elementId.length === 0) {
    throw new TypeError('spatial patch requires a non-empty elementId');
  }
  if (draft.transformDelta !== undefined) validateTransformDelta(draft.transformDelta);
  const originalBounds = normalizeRect(draft.originalBounds);
  let targetBounds: Rect;
  if (draft.targetBounds !== undefined) {
    targetBounds = normalizeRect(draft.targetBounds);
  } else if (draft.transformDelta !== undefined) {
    targetBounds = applyTransformDelta(originalBounds, draft.transformDelta);
  } else {
    targetBounds = { ...originalBounds };
  }
  return {
    elementId: draft.elementId,
    originalBounds,
    targetBounds,
    transformDelta: deriveTransformDelta(originalBounds, targetBounds),
    annotations: compileAnnotations(draft.annotations ?? [], targetBounds),
    styleDiff: normalizeSpatialStyleDiff(draft.styleDiff),
  };
}

// ---------------------------------------------------------------------------
// Annotation queue
// ---------------------------------------------------------------------------

/**
 * Multi-point annotation queue bound to one overlay element. Pins accumulate
 * until one Enter compiles them together; the queue can also be cleared.
 */
export class SpatialAnnotationQueue {
  readonly elementId: string;
  readonly originalBounds: Rect;
  private pendingBounds: Rect;
  private pins: QueuedSpatialAnnotation[] = [];
  private serial = 0;

  constructor(target: SpatialAnnotationQueueTarget) {
    if (typeof target.elementId !== 'string' || target.elementId.length === 0) {
      throw new TypeError('spatial annotation queue requires a non-empty elementId');
    }
    this.elementId = target.elementId;
    this.originalBounds = normalizeRect(target.originalBounds);
    this.pendingBounds = normalizeRect(target.targetBounds ?? target.originalBounds);
  }

  get size(): number {
    return this.pins.length;
  }

  get annotations(): readonly QueuedSpatialAnnotation[] {
    return [...this.pins];
  }

  get targetBounds(): Rect {
    return { ...this.pendingBounds };
  }

  /** Updates the element's pending geometry for this annotation gesture. */
  setTargetBounds(bounds: Rect): void {
    this.pendingBounds = normalizeRect(bounds);
  }

  addPin(draft: SpatialAnnotationDraft): QueuedSpatialAnnotation {
    if (!draft) throw new TypeError('spatial annotation draft is required');
    finiteNumber(draft.nx, 'annotation.nx');
    finiteNumber(draft.ny, 'annotation.ny');
    let id = draft.id;
    if (id === undefined) {
      do {
        this.serial += 1;
        id = `pin-${this.serial}`;
      } while (this.pins.some((pin) => pin.id === id));
    } else if (this.pins.some((pin) => pin.id === id)) {
      throw new Error(`duplicate spatial annotation id: ${id}`);
    }
    const pin: QueuedSpatialAnnotation = {
      id,
      nx: draft.nx,
      ny: draft.ny,
      ...(draft.label === undefined ? {} : { label: draft.label }),
    };
    this.pins.push(pin);
    return pin;
  }

  removePin(id: string): boolean {
    const index = this.pins.findIndex((pin) => pin.id === id);
    if (index < 0) return false;
    this.pins.splice(index, 1);
    return true;
  }

  clear(): void {
    this.pins = [];
  }

  /** Compiles all queued pins into one patch without consuming the queue. */
  compile(): CompiledSpatialPatch {
    return compileSpatialPatch({
      elementId: this.elementId,
      originalBounds: this.originalBounds,
      targetBounds: this.pendingBounds,
      annotations: this.pins,
    });
  }

  /** One Enter press: compiles the whole queue once, then empties it. */
  compileOnEnter(): CompiledSpatialPatch {
    const patch = this.compile();
    this.clear();
    return patch;
  }
}

// ---------------------------------------------------------------------------
// Copy-on-write versioned snapshot store (lossless DAG + delta compression)
// ---------------------------------------------------------------------------

function validateObjectList(objects: readonly OverlayObjectSnapshot[]): void {
  const seen = new Set<string>();
  for (const object of objects) {
    if (!object || typeof object.elementId !== 'string' || object.elementId.length === 0) {
      throw new TypeError('overlay snapshot requires a non-empty elementId');
    }
    if (seen.has(object.elementId)) {
      throw new Error('duplicate overlay elementId: ' + object.elementId);
    }
    seen.add(object.elementId);
    normalizeRect(object.bounds);
  }
}

function cloneAnnotation(annotation: SpatialAnnotation): SpatialAnnotation {
  return { ...annotation };
}

/** Default retained snapshot count for the CoW spatial history (issue #156 wiring). */
export const DEFAULT_MAX_SNAPSHOTS = 128;
/** Full-object checkpoint cadence inside the snapshot DAG. */
export const DEFAULT_CHECKPOINT_INTERVAL = 16;
/** Hard cap on tracked branches; the oldest recyclable branches are dropped first. */
export const MAX_SNAPSHOT_BRANCHES = 32;

export interface SpatialSnapshotStoreOptions {
  /**
   * Retained mainline window (the current snapshot included). Older mainline
   * nodes are trimmed first. Active branch heads keep their own bounded window
   * and fork root so parallel branches survive (see branches/switchBranch).
   */
  readonly maxSnapshots?: number;
  /** Store one full-object checkpoint every N nodes; other nodes hold deltas. */
  readonly checkpointInterval?: number;
}

/** Accept either the options object or a bare maxSnapshots number for ergonomic callers. */
function resolveMaxSnapshots(options: SpatialSnapshotStoreOptions | number | undefined): number {
  const raw = typeof options === 'number' ? options : options?.maxSnapshots;
  if (raw === undefined) return DEFAULT_MAX_SNAPSHOTS;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 1) {
    throw new RangeError('spatial snapshot maxSnapshots must be a positive integer');
  }
  return raw;
}

function resolveCheckpointInterval(options: SpatialSnapshotStoreOptions | number | undefined): number {
  const raw = typeof options === 'number' ? undefined : options?.checkpointInterval;
  if (raw === undefined) return DEFAULT_CHECKPOINT_INTERVAL;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 1) {
    throw new RangeError('spatial snapshot checkpointInterval must be a positive integer');
  }
  return raw;
}

/** Named pointer into the snapshot DAG (accepted by switchBranch/diffBranches). */
export interface SpatialSnapshotBranch {
  readonly id: string;
  readonly name: string;
  readonly headVersion: number;
  /** Version the branch forked from; null for the root main branch. */
  readonly baseVersion: number | null;
  /** True when created automatically to preserve an abandoned head. */
  readonly auto: boolean;
}

/** One object changed between two snapshot points. */
export interface SpatialObjectDiff {
  readonly elementId: string;
  readonly before: OverlayObjectSnapshot | null;
  readonly after: OverlayObjectSnapshot | null;
  readonly fields: readonly string[];
}

export interface SpatialBranchDiff {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly added: readonly OverlayObjectSnapshot[];
  readonly removed: readonly OverlayObjectSnapshot[];
  readonly changed: readonly SpatialObjectDiff[];
  readonly identical: boolean;
}

export interface SpatialSnapshotCompressionStats {
  readonly nodes: number;
  readonly checkpoints: number;
  readonly deltas: number;
}

interface SnapshotDelta {
  readonly start: number;
  readonly removed: number;
  readonly inserted: readonly OverlayObjectSnapshot[];
}

/** A DAG node doubles as the stable public SpatialSnapshot view. */
class SnapshotNode implements SpatialSnapshot {
  checkpoint: readonly OverlayObjectSnapshot[] | null = null;
  delta: SnapshotDelta | null = null;
  cache: readonly OverlayObjectSnapshot[] | null = null;

  constructor(
    readonly version: number,
    readonly parentVersion: number | null,
    public branchId: string,
    public depth: number,
    private readonly readObjects: (node: SnapshotNode) => readonly OverlayObjectSnapshot[],
  ) {}

  get objects(): readonly OverlayObjectSnapshot[] {
    return this.readObjects(this);
  }
}

interface BranchRecord {
  readonly id: string;
  readonly name: string;
  headVersion: number;
  readonly baseVersion: number | null;
  readonly auto: boolean;
}

const OBJECT_DIFF_FIELDS = ['bounds', 'kind', 'payload', 'zIndex', 'locked', 'parentId', 'annotations'] as const;

function sameSnapshotValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/** Structural object diff between two snapshot points (matched by elementId). */
export function diffSpatialSnapshots(before: SpatialSnapshot, after: SpatialSnapshot): SpatialBranchDiff {
  const beforeById = new Map(before.objects.map((object) => [object.elementId, object]));
  const afterById = new Map(after.objects.map((object) => [object.elementId, object]));
  const added: OverlayObjectSnapshot[] = [];
  const removed: OverlayObjectSnapshot[] = [];
  const changed: SpatialObjectDiff[] = [];
  for (const object of after.objects) {
    const previous = beforeById.get(object.elementId);
    if (!previous) {
      added.push(object);
      continue;
    }
    if (previous === object) continue;
    const fields = OBJECT_DIFF_FIELDS.filter((field) => !sameSnapshotValue(previous[field], object[field]));
    if (fields.length > 0) changed.push({ elementId: object.elementId, before: previous, after: object, fields });
  }
  for (const object of before.objects) {
    if (!afterById.has(object.elementId)) removed.push(object);
  }
  return {
    fromVersion: before.version,
    toVersion: after.version,
    added,
    removed,
    changed,
    identical: added.length === 0 && removed.length === 0 && changed.length === 0,
  };
}

/**
 * Derives a single contiguous splice (prefix/suffix shared by reference) that
 * turns the parent object list into the child list.
 */
function computeSnapshotDelta(
  parent: readonly OverlayObjectSnapshot[],
  child: readonly OverlayObjectSnapshot[],
): SnapshotDelta {
  let prefix = 0;
  while (prefix < parent.length && prefix < child.length && parent[prefix] === child[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < parent.length - prefix &&
    suffix < child.length - prefix &&
    parent[parent.length - 1 - suffix] === child[child.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return {
    start: prefix,
    removed: parent.length - prefix - suffix,
    inserted: child.slice(prefix, child.length - suffix),
  };
}

/**
 * Versioned snapshot DAG over an ordered overlay object list.
 *
 * Every commit is a new immutable node whose parent is the snapshot that was
 * current when the commit happened. Undo/redo/rollback move the checkout
 * pointer instead of truncating history: committing after an undo or rollback
 * forks the DAG and preserves the abandoned head as an auto branch. Untouched
 * overlay objects keep the same object reference (structural sharing).
 *
 * Nodes hold either a full-object checkpoint (every checkpointInterval nodes)
 * or a compact splice delta against their parent. GC keeps the most recent
 * maxSnapshots nodes of the mainline plus each active branch's bounded window
 * and fork root; retained deltas whose base is collected are promoted to
 * checkpoints before eviction so choose-a-branch remains lossless.
 */
export class SpatialSnapshotStore {
  /** Bounded mainline window (current snapshot included); oldest entries are evicted first. */
  readonly maxSnapshots: number;
  /** Full-object checkpoint cadence; nodes between checkpoints store deltas. */
  readonly checkpointInterval: number;
  private readonly nodes = new Map<number, SnapshotNode>();
  private readonly branchMap = new Map<string, BranchRecord>();
  private currentVersionId = 0;
  private currentBranchId = 'main';
  private redoStack: number[] = [];
  private nextVersionId = 1;
  private branchSerial = 0;
  private readonly pinnedVersionSet = new Set<number>();

  constructor(objects: readonly OverlayObjectSnapshot[] = [], options: SpatialSnapshotStoreOptions | number = {}) {
    validateObjectList(objects);
    this.maxSnapshots = resolveMaxSnapshots(options);
    this.checkpointInterval = resolveCheckpointInterval(options);
    const root = new SnapshotNode(0, null, 'main', 0, (node) => this.materializeNode(node));
    root.checkpoint = [...objects];
    root.cache = root.checkpoint;
    this.nodes.set(0, root);
    this.branchMap.set('main', { id: 'main', name: 'main', headVersion: 0, baseVersion: null, auto: false });
  }

  get snapshot(): SpatialSnapshot {
    const snapshot = this.nodes.get(this.currentVersionId);
    if (!snapshot) throw new Error('spatial snapshot history is empty');
    return snapshot;
  }

  get version(): number {
    return this.currentVersionId;
  }

  get objects(): readonly OverlayObjectSnapshot[] {
    return this.snapshot.objects;
  }

  get canUndo(): boolean {
    const node = this.nodes.get(this.currentVersionId);
    return node !== undefined && node.parentVersion !== null && this.nodes.has(node.parentVersion);
  }

  get canRedo(): boolean {
    const next = this.redoStack[this.redoStack.length - 1];
    if (next === undefined) return false;
    const node = this.nodes.get(next);
    const current = this.nodes.get(this.currentVersionId);
    return node !== undefined && current !== undefined && node.parentVersion === current.version;
  }

  /** All retained versions in ascending order (mainline window + branch points). */
  get historyVersions(): readonly number[] {
    return [...this.nodes.keys()].sort((a, b) => a - b);
  }

  /** Alias for historyVersions, named after the DAG retention window. */
  get retainedVersions(): readonly number[] {
    return this.historyVersions;
  }

  /** Sizes of the delta/checkpoint representation (useful for bounded-memory checks). */
  get compressionStats(): SpatialSnapshotCompressionStats {
    let checkpoints = 0;
    let deltas = 0;
    for (const node of this.nodes.values()) {
      if (node.checkpoint !== null) checkpoints += 1;
      else if (node.delta !== null) deltas += 1;
    }
    return { nodes: this.nodes.size, checkpoints, deltas };
  }

  /** Snapshot of every branch pointer (id/name are both accepted by switchBranch). */
  get branches(): readonly SpatialSnapshotBranch[] {
    return [...this.branchMap.values()].map((branch) => ({ ...branch }));
  }

  get currentBranch(): SpatialSnapshotBranch | undefined {
    const branch = this.branchMap.get(this.currentBranchId);
    return branch ? { ...branch } : undefined;
  }

  /** Looks up an object on the active checkout, or on `branchId` without switching to it. */
  getObject(elementId: string, branchId?: string): OverlayObjectSnapshot | undefined {
    const objects = branchId === undefined ? this.snapshot.objects : this.objectsAtBranch(branchId);
    return objects?.find((object) => object.elementId === elementId);
  }

  snapshotAt(version: number): SpatialSnapshot | undefined {
    return this.nodes.get(version);
  }

  /** Snapshot at a branch head without moving the active checkout. */
  snapshotAtBranch(branchId: string): SpatialSnapshot | undefined {
    const branch = this.branchMap.get(branchId);
    if (branch === undefined) return undefined;
    return this.nodes.get(branch.headVersion);
  }

  /** Objects at a branch head without moving the active checkout. */
  objectsAtBranch(branchId: string): readonly OverlayObjectSnapshot[] | undefined {
    return this.snapshotAtBranch(branchId)?.objects;
  }

  hasVersion(version: number): boolean {
    return this.nodes.has(version);
  }

  /** Versions explicitly protected from bounded GC, ascending. */
  get pinnedVersions(): readonly number[] {
    return [...this.pinnedVersionSet].sort((a, b) => a - b);
  }

  /**
   * Pins a retained version so bounded GC keeps it even when it falls outside
   * the recent window (a pinned delta node is promoted to a checkpoint when
   * its base would be collected). Returns false when the version is unknown.
   */
  pin(version: number): boolean {
    if (!this.nodes.has(version)) return false;
    this.pinnedVersionSet.add(version);
    return true;
  }

  /** Releases a pin; the version is collected by the next GC pass. */
  unpin(version: number): boolean {
    return this.pinnedVersionSet.delete(version);
  }

  isPinned(version: number): boolean {
    return this.pinnedVersionSet.has(version);
  }

  /** True when an ancestor version can still be reached by walking parent links. */
  private isAncestor(ancestor: number, descendant: number): boolean {
    let cursor: number | null = descendant;
    while (cursor !== null) {
      if (cursor === ancestor) return true;
      const node = this.nodes.get(cursor);
      if (!node) return false;
      cursor = node.parentVersion;
    }
    return false;
  }

  /** Child-to-ancestor path used to repopulate the redo stack. */
  private redoPathFrom(ancestor: number, descendant: number): number[] {
    const path: number[] = [];
    let cursor = descendant;
    while (cursor !== ancestor) {
      const node = this.nodes.get(cursor);
      if (!node || node.parentVersion === null) return [];
      path.push(cursor);
      cursor = node.parentVersion;
    }
    return path;
  }

  private materializeNode(node: SnapshotNode): readonly OverlayObjectSnapshot[] {
    if (node.checkpoint !== null) return node.checkpoint;
    if (node.cache !== null) return node.cache;
    const parent = node.parentVersion === null ? undefined : this.nodes.get(node.parentVersion);
    const delta = node.delta;
    if (!parent || delta === null) {
      throw new Error('spatial snapshot ' + node.version + ' lost its delta base');
    }
    const parentObjects = this.materializeNode(parent);
    const objects: OverlayObjectSnapshot[] = [
      ...parentObjects.slice(0, delta.start),
      ...delta.inserted,
      ...parentObjects.slice(delta.start + delta.removed),
    ];
    node.cache = objects;
    return objects;
  }

  private push(objects: readonly OverlayObjectSnapshot[]): SpatialSnapshot {
    const parent = this.nodes.get(this.currentVersionId);
    if (!parent) throw new Error('spatial snapshot history is empty');
    const version = this.nextVersionId;
    this.nextVersionId += 1;
    const node = new SnapshotNode(
      version,
      parent.version,
      this.currentBranchId,
      parent.depth + 1,
      (item) => this.materializeNode(item),
    );
    if (node.depth % this.checkpointInterval === 0) {
      node.checkpoint = objects;
    } else {
      const delta = computeSnapshotDelta(this.materializeNode(parent), objects);
      if (delta.inserted.length + delta.removed >= objects.length) node.checkpoint = objects;
      else node.delta = delta;
    }
    this.nodes.set(version, node);
    this.currentVersionId = version;
    this.redoStack = [];
    this.advanceBranchAfterCommit(version, parent.version);
    this.collectGarbage();
    return node;
  }

  /** Moves the active branch head / forks it to keep the abandoned head reachable. */
  private advanceBranchAfterCommit(version: number, parentVersion: number): void {
    const branch = this.branchMap.get(this.currentBranchId);
    if (!branch) {
      this.currentBranchId = this.createAutoBranch(version, parentVersion).id;
      this.enforceBranchLimit();
      return;
    }
    if (branch.headVersion === parentVersion) {
      branch.headVersion = version;
      this.enforceBranchLimit();
      return;
    }
    if (this.isAncestor(parentVersion, branch.headVersion)) {
      // Committed from inside this branch's history: keep the old head as its own branch.
      this.createAutoBranch(branch.headVersion, parentVersion);
      branch.headVersion = version;
      this.enforceBranchLimit();
      return;
    }
    if (this.isAncestor(branch.headVersion, parentVersion)) {
      branch.headVersion = version;
      this.enforceBranchLimit();
      return;
    }
    // Committed from a node this branch does not own: detach into a new branch.
    this.currentBranchId = this.createAutoBranch(version, parentVersion).id;
    this.enforceBranchLimit();
  }

  private createAutoBranch(headVersion: number, baseVersion: number): BranchRecord {
    let id = '';
    do {
      this.branchSerial += 1;
      id = 'branch-' + this.branchSerial;
    } while (this.branchMap.has(id));
    const branch: BranchRecord = { id, name: id, headVersion, baseVersion, auto: true };
    this.branchMap.set(id, branch);
    return branch;
  }

  private enforceBranchLimit(): void {
    if (this.branchMap.size <= MAX_SNAPSHOT_BRANCHES) return;
    const candidates = [...this.branchMap.values()]
      .filter((branch) => branch.id !== 'main' && branch.id !== this.currentBranchId)
      .sort((a, b) => Number(b.auto) - Number(a.auto));
    for (const branch of candidates) {
      if (this.branchMap.size <= MAX_SNAPSHOT_BRANCHES) break;
      this.branchMap.delete(branch.id);
    }
  }

  /**
   * Bounded GC: keep the recent maxSnapshots of the mainline, the bounded
   * window of every active branch and its fork root, plus the current path.
   * Retained delta nodes whose base is about to be collected are materialized
   * into checkpoints first. Returns the number of evicted nodes.
   */
  private collectGarbage(): number {
    const keep = new Set<number>();
    this.addPathWindow(this.branchMap.get('main')?.headVersion, keep);
    for (const branch of this.branchMap.values()) {
      this.addPathWindow(branch.headVersion, keep);
      if (branch.baseVersion !== null && this.nodes.has(branch.baseVersion)) keep.add(branch.baseVersion);
    }
    this.addPathWindow(this.currentVersionId, keep);
    for (const version of this.pinnedVersionSet) {
      if (this.nodes.has(version)) keep.add(version);
    }

    for (const [version, node] of this.nodes) {
      if (!keep.has(version)) continue;
      if (node.delta !== null && (node.parentVersion === null || !keep.has(node.parentVersion))) {
        const objects = this.materializeNode(node);
        node.checkpoint = objects;
        node.cache = objects;
        node.delta = null;
        node.depth = 0;
      }
    }
    let evicted = 0;
    for (const version of [...this.nodes.keys()]) {
      if (keep.has(version)) continue;
      this.nodes.delete(version);
      evicted += 1;
    }
    if (evicted > 0) this.redoStack = this.redoStack.filter((version) => this.nodes.has(version));
    return evicted;
  }

  private addPathWindow(startVersion: number | undefined, keep: Set<number>): void {
    let cursor = startVersion;
    let count = 0;
    while (cursor !== undefined && count < this.maxSnapshots) {
      const node = this.nodes.get(cursor);
      if (!node) break;
      keep.add(cursor);
      count += 1;
      cursor = node.parentVersion ?? undefined;
    }
  }

  /** Runs the bounded GC immediately; returns the number of evicted nodes. */
  gc(): number {
    return this.collectGarbage();
  }

  /**
   * Runs a branch-scoped operation against the branch head while preserving
   * the caller-visible checkout, active branch and redo stack. Used by shared
   * stores so a mainline sync cannot land on (or disturb) a transform branch.
   */
  private withBranch<T>(branchId: string, run: () => T): T {
    const branch = this.branchMap.get(branchId);
    if (branch === undefined || !this.nodes.has(branch.headVersion)) {
      throw new Error('unknown spatial branch: ' + branchId);
    }
    if (this.currentBranchId === branchId && this.currentVersionId === branch.headVersion) return run();
    const previousBranchId = this.currentBranchId;
    const previousVersionId = this.currentVersionId;
    const previousRedoStack = this.redoStack;
    this.currentBranchId = branchId;
    this.currentVersionId = branch.headVersion;
    try {
      return run();
    } finally {
      this.currentBranchId = previousBranchId;
      this.currentVersionId = previousVersionId;
      this.redoStack = previousRedoStack;
      this.collectGarbage();
    }
  }

  /**
   * Commits a caller-supplied object list as the next CoW version. With
   * `branchId` the commit lands on that branch head and leaves the active
   * checkout untouched (default: the active branch, as before).
   */
  commit(objects: readonly OverlayObjectSnapshot[], branchId?: string): SpatialSnapshot {
    validateObjectList(objects);
    if (branchId === undefined) return this.push([...objects]);
    return this.withBranch(branchId, () => this.push([...objects]));
  }

  /** Applies one compiled transform + annotation patch atomically. */
  applyPatch(patch: CompiledSpatialPatch, branchId?: string): SpatialSnapshot {
    if (branchId !== undefined) return this.withBranch(branchId, () => this.applyPatch(patch));
    const before = this.snapshot;
    const index = before.objects.findIndex((object) => object.elementId === patch.elementId);
    if (index < 0) throw new Error('unknown spatial element: ' + patch.elementId);
    const previous = before.objects[index];
    if (!previous) throw new Error('unknown spatial element: ' + patch.elementId);
    if (!rectsEqual(previous.bounds, patch.originalBounds)) {
      throw new Error('stale spatial patch for ' + patch.elementId + ': originalBounds no longer match the current snapshot');
    }
    const annotations = patch.annotations.length > 0
      ? [...(previous.annotations ?? []), ...patch.annotations.map(cloneAnnotation)]
      : previous.annotations;
    const nextObject: OverlayObjectSnapshot = {
      ...previous,
      bounds: normalizeRect(patch.targetBounds),
      ...(annotations === undefined ? {} : { annotations }),
    };
    const objects = [...before.objects];
    objects[index] = nextObject;
    return this.push(objects);
  }

  /**
   * Applies a spatial_transform wire patch (one or more resize handles) atomically
   * in a single CoW snapshot. Each item's originalBounds must still match the current
   * snapshot; existing annotations stay attached to the transformed element.
   */
  applyTransformPatch(patch: SpatialTransformPatch, branchId?: string): SpatialSnapshot {
    if (branchId !== undefined) return this.withBranch(branchId, () => this.applyTransformPatch(patch));
    const before = this.snapshot;
    const indexById = new Map<string, number>();
    before.objects.forEach((object, index) => indexById.set(object.elementId, index));
    const seen = new Set<string>();
    const objects = [...before.objects];
    for (const item of patch.items) {
      if (seen.has(item.elementId)) throw new Error('duplicate spatial transform item: ' + item.elementId);
      seen.add(item.elementId);
      const index = indexById.get(item.elementId);
      if (index === undefined) throw new Error('unknown spatial element: ' + item.elementId);
      const previous = before.objects[index];
      if (!previous) throw new Error('unknown spatial element: ' + item.elementId);
      if (!rectsEqual(previous.bounds, normalizeRect(item.originalBounds))) {
        throw new Error('stale spatial patch for ' + item.elementId + ': originalBounds no longer match the current snapshot');
      }
      objects[index] = { ...previous, bounds: normalizeRect(item.targetBounds) };
    }
    return this.push(objects);
  }

  /** Applies a compiled delete, preserving references for surviving objects. */
  applyDelete(patch: SpatialDeletePatch, branchId?: string): SpatialSnapshot {
    if (branchId !== undefined) return this.withBranch(branchId, () => this.applyDelete(patch));
    const before = this.snapshot;
    const present = new Set(before.objects.map((object) => object.elementId));
    for (const elementId of patch.elementIds) {
      if (!present.has(elementId)) throw new Error('unknown spatial element: ' + elementId);
    }
    const removed = new Set(patch.elementIds);
    return this.push(before.objects.filter((object) => !removed.has(object.elementId)));
  }

  /** Dispatch for either patch shape. */
  apply(patch: CompiledSpatialPatch | SpatialDeletePatch, branchId?: string): SpatialSnapshot {
    return 'elementIds' in patch ? this.applyDelete(patch, branchId) : this.applyPatch(patch, branchId);
  }

  undo(): SpatialSnapshot | undefined {
    const node = this.nodes.get(this.currentVersionId);
    if (!node || node.parentVersion === null) return undefined;
    if (!this.nodes.has(node.parentVersion)) return undefined;
    this.redoStack.push(this.currentVersionId);
    this.currentVersionId = node.parentVersion;
    return this.snapshot;
  }

  redo(): SpatialSnapshot | undefined {
    const next = this.redoStack.pop();
    if (next === undefined) return undefined;
    const node = this.nodes.get(next);
    const current = this.nodes.get(this.currentVersionId);
    if (!node || !current || node.parentVersion !== current.version) return undefined;
    this.currentVersionId = next;
    return node;
  }

  /**
   * Moves the checkout pointer to any retained version without discarding it.
   * Redo re-walks the path toward the version that was current before the rollback.
   */
  rollbackTo(version: number): boolean {
    if (!this.nodes.has(version)) return false;
    const previous = this.currentVersionId;
    this.currentVersionId = version;
    this.redoStack = this.redoPathFrom(version, previous);
    for (const branch of this.branchMap.values()) {
      if (this.isAncestor(version, branch.headVersion)) {
        this.currentBranchId = branch.id;
        break;
      }
    }
    return true;
  }

  /**
   * Creates a named branch at fromVersion (default: current) and checks it out.
   * Future commits advance this branch; the fork point stays shared with the
   * source branch.
   */
  createBranch(name: string, fromVersion: number = this.currentVersionId): SpatialSnapshotBranch {
    if (typeof name !== 'string' || name.trim().length === 0) {
      throw new TypeError('spatial branch requires a non-empty name');
    }
    if (this.branchMap.has(name)) throw new Error('spatial branch already exists: ' + name);
    if (!this.nodes.has(fromVersion)) throw new Error('unknown spatial snapshot version: ' + fromVersion);
    const branch: BranchRecord = { id: name, name, headVersion: fromVersion, baseVersion: fromVersion, auto: false };
    this.branchMap.set(name, branch);
    this.currentBranchId = name;
    this.currentVersionId = fromVersion;
    this.redoStack = [];
    this.enforceBranchLimit();
    return { ...branch };
  }

  /**
   * Checks out a branch (by id/name) or any retained numeric version.
   * Returns false when the branch/version is not retained.
   */
  switchBranch(branchIdOrName: string | number): boolean {
    if (typeof branchIdOrName === 'number') return this.rollbackTo(branchIdOrName);
    const branch = this.branchMap.get(branchIdOrName);
    if (!branch || !this.nodes.has(branch.headVersion)) return false;
    this.currentBranchId = branch.id;
    this.currentVersionId = branch.headVersion;
    this.redoStack = [];
    return true;
  }

  /**
   * Releases a non-main branch record and its fork-base retention. If the
   * branch was current, the checkout returns to main. Returns whether a branch
   * record was removed. Branch-scoped owners (for example a disposed transform
   * session for a closed window) call this so bounded GC can reclaim the fork
   * base that was only kept alive by the branch record.
   */
  releaseBranch(branchId: string): boolean {
    if (branchId === 'main') return false;
    const branch = this.branchMap.get(branchId);
    if (branch === undefined) return false;
    this.branchMap.delete(branchId);
    if (this.currentBranchId === branchId) {
      const main = this.branchMap.get('main');
      if (main !== undefined && this.nodes.has(main.headVersion)) {
        this.currentBranchId = 'main';
        this.currentVersionId = main.headVersion;
        this.redoStack = [];
      }
    }
    this.collectGarbage();
    return true;
  }

  private resolveVersionRef(ref: string | number): number | undefined {
    if (typeof ref === 'number') return this.nodes.has(ref) ? ref : undefined;
    const branch = this.branchMap.get(ref);
    if (!branch || !this.nodes.has(branch.headVersion)) return undefined;
    return branch.headVersion;
  }

  /** Object-level diff between two branches (id/name) or retained versions. */
  diffBranches(from: string | number, to: string | number): SpatialBranchDiff {
    const fromVersion = this.resolveVersionRef(from);
    if (fromVersion === undefined) throw new Error('unknown spatial branch: ' + String(from));
    const toVersion = this.resolveVersionRef(to);
    if (toVersion === undefined) throw new Error('unknown spatial branch: ' + String(to));
    return diffSpatialSnapshots(this.nodes.get(fromVersion)!, this.nodes.get(toVersion)!);
  }
}

// ---------------------------------------------------------------------------
// Host-window move/resize -> annotation rebase (normalized nx/ny anchors)
// ---------------------------------------------------------------------------

/** Affine map implied by a host-window rect transition: p' = p * scale + offset. */
export interface HostRectAffine {
  readonly scaleX: number;
  readonly scaleY: number;
  readonly offsetX: number;
  readonly offsetY: number;
}

/** Old -> new host-window rect after a window move/resize. */
export interface HostWindowRebase {
  readonly from: Rect;
  readonly to: Rect;
  /** Only these overlay object ids belong to the host window; default: all annotated objects. */
  readonly elementIds?: readonly string[];
}

/** Derives the smooth affine map that carries from exactly onto to. */
export function deriveHostRectAffine(from: Rect, to: Rect): HostRectAffine {
  const before = normalizeRect(from);
  const after = normalizeRect(to);
  if (before.width <= 0 || before.height <= 0 || after.width <= 0 || after.height <= 0) {
    throw new RangeError('spatial host rect affine requires positive-area from/to rects');
  }
  const scaleX = after.width / before.width;
  const scaleY = after.height / before.height;
  const offsetX = after.x - before.x * scaleX;
  const offsetY = after.y - before.y * scaleY;
  if (!Number.isFinite(scaleX) || scaleX <= 0 || !Number.isFinite(scaleY) || scaleY <= 0
    || !Number.isFinite(offsetX) || !Number.isFinite(offsetY)) {
    throw new RangeError('spatial host rect affine must be finite and positive');
  }
  return {
    scaleX,
    scaleY,
    offsetX,
    offsetY,
  };
}

/** Maps a page-space point through the host-window rect transition. */
export function mapPointThroughHostRect(point: Point, from: Rect, to: Rect): Point {
  finiteNumber(point.x, 'point.x');
  finiteNumber(point.y, 'point.y');
  const affine = deriveHostRectAffine(from, to);
  const x = point.x * affine.scaleX + affine.offsetX;
  const y = point.y * affine.scaleY + affine.offsetY;
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new RangeError('spatial mapped point must be finite');
  }
  return { x, y };
}

/**
 * Rebases one object's annotations onto new bounds using their normalized
 * (nx, ny) anchors. Pins never accumulate pixel drift: local and page-space
 * coordinates are recomputed from the anchor and the target bounds.
 */
export function rebaseAnnotationsToBounds(object: OverlayObjectSnapshot, bounds: Rect): OverlayObjectSnapshot {
  const nextBounds = normalizeRect(bounds);
  if (nextBounds.width <= 0 || nextBounds.height <= 0) {
    throw new RangeError('spatial annotation rebase bounds must have positive area');
  }
  if (!object.annotations || object.annotations.length === 0) return { ...object, bounds: nextBounds };
  const annotations = object.annotations.map((annotation): SpatialAnnotation => {
    const x = annotation.nx * nextBounds.width;
    const y = annotation.ny * nextBounds.height;
    return { ...annotation, x, y, px: nextBounds.x + x, py: nextBounds.y + y };
  });
  return { ...object, bounds: nextBounds, annotations };
}

/**
 * Host-window move/resize annotation rebase. Matches hostWindow.elementIds
 * (default: every annotated object), applies the from -> to affine to each
 * matched object's bounds, then re-anchors its annotations via (nx, ny).
 * Unmatched or annotation-free objects keep their exact identity (CoW friendly).
 */
export function rebaseHostWindowAnnotations(
  objects: readonly OverlayObjectSnapshot[],
  hostWindow: HostWindowRebase,
): OverlayObjectSnapshot[] {
  const affine = deriveHostRectAffine(hostWindow.from, hostWindow.to);
  const only = hostWindow.elementIds === undefined ? null : new Set(hostWindow.elementIds);
  return objects.map((object) => {
    if (only !== null && !only.has(object.elementId)) return object;
    if (!object.annotations || object.annotations.length === 0) return object;
    const bounds = normalizeRect({
      x: object.bounds.x * affine.scaleX + affine.offsetX,
      y: object.bounds.y * affine.scaleY + affine.offsetY,
      width: object.bounds.width * affine.scaleX,
      height: object.bounds.height * affine.scaleY,
    });
    return rebaseAnnotationsToBounds(object, bounds);
  });
}
