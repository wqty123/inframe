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
}

export interface SpatialPatchDraft {
  readonly elementId: string;
  readonly originalBounds: Rect;
  /** Final geometry. When present it wins over translate/scale in transformDelta. */
  readonly targetBounds?: Rect;
  /** When targetBounds is absent, target bounds are derived from this delta. */
  readonly transformDelta?: SpatialTransformDelta;
  readonly annotations?: readonly SpatialAnnotationDraft[];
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
// Copy-on-write versioned snapshot store
// ---------------------------------------------------------------------------

function validateObjectList(objects: readonly OverlayObjectSnapshot[]): void {
  const seen = new Set<string>();
  for (const object of objects) {
    if (!object || typeof object.elementId !== 'string' || object.elementId.length === 0) {
      throw new TypeError('overlay snapshot requires a non-empty elementId');
    }
    if (seen.has(object.elementId)) {
      throw new Error(`duplicate overlay elementId: ${object.elementId}`);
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

export interface SpatialSnapshotStoreOptions {
  /** Total snapshots kept (the current snapshot included); oldest snapshots are trimmed first. */
  readonly maxSnapshots?: number;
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

/**
 * Versioned snapshot history over an ordered overlay object list.
 *
 * Every apply/commit constructs a new snapshot array and replaces only the
 * touched element objects; every untouched snapshot keeps the same object
 * reference (structural sharing). Old versions stay immutable and reachable
 * through snapshotAt(), undo()/redo() and rollbackTo(). Applying after an undo
 * or rollback truncates the redo tail, exactly like an editor history.
 */
export class SpatialSnapshotStore {
  /** Bounded history capacity (current snapshot included); oldest entries are evicted first. */
  readonly maxSnapshots: number;
  private readonly history: SpatialSnapshot[] = [];
  private cursor = 0;

  constructor(objects: readonly OverlayObjectSnapshot[] = [], options: SpatialSnapshotStoreOptions | number = {}) {
    validateObjectList(objects);
    this.maxSnapshots = resolveMaxSnapshots(options);
    this.history.push({ version: 0, parentVersion: null, objects: [...objects] });
  }

  get snapshot(): SpatialSnapshot {
    const snapshot = this.history[this.cursor];
    if (!snapshot) throw new Error('spatial snapshot history is empty');
    return snapshot;
  }

  get version(): number {
    return this.snapshot.version;
  }

  get objects(): readonly OverlayObjectSnapshot[] {
    return this.snapshot.objects;
  }

  get canUndo(): boolean {
    return this.cursor > 0;
  }

  get canRedo(): boolean {
    return this.cursor < this.history.length - 1;
  }

  get historyVersions(): readonly number[] {
    return this.history.map((snapshot) => snapshot.version);
  }

  getObject(elementId: string): OverlayObjectSnapshot | undefined {
    return this.snapshot.objects.find((object) => object.elementId === elementId);
  }

  snapshotAt(version: number): SpatialSnapshot | undefined {
    return this.history.find((snapshot) => snapshot.version === version);
  }

  private push(objects: readonly OverlayObjectSnapshot[]): SpatialSnapshot {
    const previous = this.snapshot;
    if (this.cursor < this.history.length - 1) this.history.length = this.cursor + 1;
    const next: SpatialSnapshot = {
      version: previous.version + 1,
      parentVersion: previous.version,
      objects,
    };
    this.history.push(next);
    // Bounded history (issue #156 wiring): drop the oldest snapshots that fall
    // outside the retained window. Versions stay monotonic; evicted versions are
    // no longer reachable through snapshotAt/undo/rollbackTo.
    const overflow = this.history.length - this.maxSnapshots;
    if (overflow > 0) this.history.splice(0, overflow);
    this.cursor = this.history.length - 1;
    return next;
  }

  /** True when a version is still inside the retained snapshot window. */
  hasVersion(version: number): boolean {
    return this.history.some((snapshot) => snapshot.version === version);
  }

  /** Commits a caller-supplied object list as the next CoW version. */
  commit(objects: readonly OverlayObjectSnapshot[]): SpatialSnapshot {
    validateObjectList(objects);
    return this.push([...objects]);
  }

  /** Applies one compiled transform + annotation patch atomically. */
  applyPatch(patch: CompiledSpatialPatch): SpatialSnapshot {
    const before = this.snapshot;
    const index = before.objects.findIndex((object) => object.elementId === patch.elementId);
    if (index < 0) throw new Error(`unknown spatial element: ${patch.elementId}`);
    const previous = before.objects[index];
    if (!previous) throw new Error(`unknown spatial element: ${patch.elementId}`);
    if (!rectsEqual(previous.bounds, patch.originalBounds)) {
      throw new Error(`stale spatial patch for ${patch.elementId}: originalBounds no longer match the current snapshot`);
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
   * Applies a `spatial_transform` wire patch (one or more resize handles) atomically
   * in a single CoW snapshot. Each item's originalBounds must still match the current
   * snapshot; existing annotations stay attached to the transformed element.
   */
  applyTransformPatch(patch: SpatialTransformPatch): SpatialSnapshot {
    const before = this.snapshot;
    const indexById = new Map<string, number>();
    before.objects.forEach((object, index) => indexById.set(object.elementId, index));
    const seen = new Set<string>();
    const objects = [...before.objects];
    for (const item of patch.items) {
      if (seen.has(item.elementId)) throw new Error(`duplicate spatial transform item: ${item.elementId}`);
      seen.add(item.elementId);
      const index = indexById.get(item.elementId);
      if (index === undefined) throw new Error(`unknown spatial element: ${item.elementId}`);
      const previous = before.objects[index];
      if (!previous) throw new Error(`unknown spatial element: ${item.elementId}`);
      if (!rectsEqual(previous.bounds, normalizeRect(item.originalBounds))) {
        throw new Error(`stale spatial patch for ${item.elementId}: originalBounds no longer match the current snapshot`);
      }
      objects[index] = { ...previous, bounds: normalizeRect(item.targetBounds) };
    }
    return this.push(objects);
  }

  /** Applies a compiled delete, preserving references for surviving objects. */
  applyDelete(patch: SpatialDeletePatch): SpatialSnapshot {
    const before = this.snapshot;
    const present = new Set(before.objects.map((object) => object.elementId));
    for (const elementId of patch.elementIds) {
      if (!present.has(elementId)) throw new Error(`unknown spatial element: ${elementId}`);
    }
    const removed = new Set(patch.elementIds);
    return this.push(before.objects.filter((object) => !removed.has(object.elementId)));
  }

  /** Dispatch for either patch shape. */
  apply(patch: CompiledSpatialPatch | SpatialDeletePatch): SpatialSnapshot {
    return 'elementIds' in patch ? this.applyDelete(patch) : this.applyPatch(patch);
  }

  undo(): SpatialSnapshot | undefined {
    if (this.cursor === 0) return undefined;
    this.cursor -= 1;
    return this.snapshot;
  }

  redo(): SpatialSnapshot | undefined {
    if (this.cursor >= this.history.length - 1) return undefined;
    this.cursor += 1;
    return this.snapshot;
  }

  /** Moves the current pointer to a retained version without discarding it. */
  rollbackTo(version: number): boolean {
    const index = this.history.findIndex((snapshot) => snapshot.version === version);
    if (index < 0) return false;
    this.cursor = index;
    return true;
  }
}
