/**
 * Incremental DOM observation drivers for the browser/DSH host adapter.
 *
 * `MutationObserver` and `IntersectionObserver` batches are normalized into
 * `DomMutationRecord` / `DomIntersectionEntry` values and fed through the
 * existing `DomSnapshotState` / `applyDomSnapshotDelta` pipeline:
 * - mutation bursts are coalesced per ref (added / dirty / removed sets) and
 *   flushed once after `debounceMs` through an injectable scheduler (tests use
 *   a manual scheduler; no real timers are needed), or immediately via `flush()`;
 * - only refs touched by the burst are re-read through `port.readBlocks()`;
 *   untouched blocks are preserved, vanished refs become `removed`, brand-new
 *   refs become `added`, changed refs become shallow `updated` patches;
 * - a URL change triggers a full `replaceAll` delta on the next generation
 *   (dropping stale blocks, matching the navigation semantics of
 *   `applyDomSnapshotDelta`);
 * - every applied delta must be exactly one generation ahead of the state it
 *   is applied to, so a batch computed against a superseded snapshot is
 *   dropped instead of resurrecting stale content;
 * - intersection entries update visibility metadata: refs reported as not
 *   intersecting (or with zero ratio) are treated as hidden / occluded and can
 *   be excluded from scene extraction through `hiddenRefs` / `visibleBlocks`;
 * - malformed records are ignored (and reported) without throwing out of an
 *   observer callback; port and callback failures are surfaced through the
 *   `onError` sink; `pause()` disconnects both observers, `resume()` re-reads
 *   the document and emits a catch-up delta when it changed, `stop()` is
 *   terminal for the current run and makes late callbacks no-ops.
 *
 * `ObserverDomPort` is the only DOM surface the driver needs.
 * `BrowserDomObserverAdapter` implements it for real browser globals passed in
 * explicitly (no DOM globals are referenced at module top level), while tests
 * drive the driver with an in-memory fake port.
 */
import type { Ref } from '@inframe/core-types';
import { OVERLAY_HOST_ATTRIBUTE, OVERLAY_HOST_ID } from './shadow-overlay.js';
import type { DomBlockNode, DomSnapshot } from './index.js';
import {
  DomDeltaError,
  DomSnapshotState,
  type DomBlockPatch,
  type DomSnapshotDelta,
} from './snapshot-delta.js';

// ------------------------------------------------------------------ errors

export type DomObserverErrorCode =
  | 'DOM_OBSERVER_INVALID_OPTIONS'
  | 'DOM_OBSERVER_ALREADY_STARTED'
  | 'DOM_OBSERVER_INVALID_RECORD'
  | 'DOM_OBSERVER_BACKEND_MISSING'
  | 'DOM_OBSERVER_PORT_ERROR'
  | 'DOM_OBSERVER_CALLBACK_ERROR';

export class DomObserverError extends Error {
  readonly code: DomObserverErrorCode;

  constructor(code: DomObserverErrorCode, message: string, cause?: unknown) {
    super(`${code}: ${message}`);
    this.name = 'DomObserverError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

// ------------------------------------------------------------------ port contract

export type ObserverRect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

export type DomObserverLocation = {
  readonly url: string;
  readonly title: string;
  readonly viewport: { readonly width: number; readonly height: number };
};

export type DomMutationRecordType = 'childList' | 'attributes' | 'characterData';

/**
 * Normalized mutation record understood by `DomObserverDriver`.
 * - `addedRefs`: refs that must be read and inserted/upserted
 * - `dirtyRefs`: existing refs that must be re-read and patched
 * - `removedRefs`: refs whose nodes left the document
 * - `targetRef`: ref of the mutated node/parent, treated as dirty
 */
export type DomMutationRecord = {
  readonly type: DomMutationRecordType;
  readonly targetRef?: Ref | null;
  readonly addedRefs?: readonly Ref[];
  readonly removedRefs?: readonly Ref[];
  readonly dirtyRefs?: readonly Ref[];
  readonly attributeName?: string | null;
};

export type DomIntersectionEntry = {
  readonly ref: Ref;
  readonly isIntersecting: boolean;
  /** Normalized to [0, 1]; defaults to 1 when intersecting, 0 otherwise. */
  readonly intersectionRatio?: number;
};

export type MutationObserverInitLike = {
  readonly subtree: boolean;
  readonly childList: boolean;
  readonly characterData: boolean;
  readonly attributes: boolean;
  readonly attributeFilter?: readonly string[];
  readonly attributeOldValue?: boolean;
  readonly characterDataOldValue?: boolean;
};

export type IntersectionObserverOptions = {
  readonly rootMargin?: string;
  readonly threshold?: number | readonly number[];
};

export interface ObserverHandle {
  observe(target: unknown, options: MutationObserverInitLike): void;
  disconnect(): void;
}

export interface IntersectionObserverHandle {
  observe(refs: readonly Ref[]): void;
  unobserve(refs: readonly Ref[]): void;
  disconnect(): void;
}

export type DomMutationCallback = (records: readonly DomMutationRecord[]) => void;
export type DomIntersectionCallback = (entries: readonly DomIntersectionEntry[]) => void;

/**
 * Everything the driver needs from the DOM. `root` is an opaque target passed
 * straight to `MutationObserverHandle.observe`.
 */
export interface ObserverDomPort {
  readonly root: unknown;
  createMutationObserver(callback: DomMutationCallback): ObserverHandle;
  createIntersectionObserver(callback: DomIntersectionCallback, options: IntersectionObserverOptions): IntersectionObserverHandle;
  /** Reads the whole document as a snapshot with the given generation. */
  readFullSnapshot(generation: number): DomSnapshot;
  /** Re-reads only the listed refs; refs that no longer exist are omitted from the result. */
  readBlocks(refs: readonly Ref[]): readonly DomBlockNode[];
  /** Current url/title/viewport; compared on flush to detect navigation or layout changes. */
  readLocation(): DomObserverLocation;
}

// ------------------------------------------------------------------ scheduler

export type ObserverScheduleHandle = { cancel(): void };

/** Injectable debounce scheduler (the default uses `setTimeout` / `queueMicrotask`). */
export type ObserverScheduler = {
  schedule(task: () => void, delayMs: number): ObserverScheduleHandle;
};

export const defaultObserverScheduler: ObserverScheduler = {
  schedule(task, delayMs) {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = (): void => {
      if (cancelled) return;
      cancelled = true;
      task();
    };
    if (delayMs > 0) {
      timer = setTimeout(run, delayMs);
    } else {
      queueMicrotask(run);
    }
    return {
      cancel() {
        cancelled = true;
        if (timer !== undefined) clearTimeout(timer);
      },
    };
  },
};

/** Attributes observed by default; anything else is filtered out by the MutationObserver and the driver. */
export const DEFAULT_OBSERVED_ATTRIBUTES: readonly string[] = Object.freeze([
  'id',
  'class',
  'style',
  'hidden',
  'aria-hidden',
  'open',
  'disabled',
  'contenteditable',
  'type',
  'data-inframe-ref',
]);

// ------------------------------------------------------------------ driver types

export type DomObserverStatus = 'idle' | 'running' | 'paused' | 'stopped';

export type DomVisibilityRecord = {
  readonly ref: Ref;
  readonly isIntersecting: boolean;
  readonly intersectionRatio: number;
  /** True when the element is reported as not intersecting or fully clipped/occluded. */
  readonly hidden: boolean;
  readonly generation: number;
};

export type DomIntersectionUpdate = {
  readonly entries: readonly DomVisibilityRecord[];
  /** All currently hidden refs after applying this batch (not only the changed ones). */
  readonly hiddenRefs: ReadonlySet<Ref>;
  readonly generation: number;
};

export type DomObserverIntersectionOptions = {
  readonly enabled?: boolean;
  readonly rootMargin?: string;
  readonly threshold?: number | readonly number[];
};

export type DomObserverDriverOptions = {
  readonly port: ObserverDomPort;
  /** Attribute whitelist. Default `DEFAULT_OBSERVED_ATTRIBUTES`. */
  readonly attributeFilter?: readonly string[];
  /** Coalescing window in ms passed to the scheduler. Default 0. */
  readonly debounceMs?: number;
  readonly scheduler?: ObserverScheduler;
  /** Intersection observation for visibility/occlusion metadata. Enabled by default; pass `false` to disable. */
  readonly intersection?: DomObserverIntersectionOptions | false;
  readonly onDelta?: (delta: DomSnapshotDelta, snapshot: DomSnapshot) => void;
  readonly onIntersections?: (update: DomIntersectionUpdate) => void;
  readonly onError?: (error: DomObserverError) => void;
};

// ------------------------------------------------------------------ validation helpers

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isValidRect(value: unknown): value is ObserverRect {
  return (
    isRecord(value) &&
    isFiniteNumber(value.x) &&
    isFiniteNumber(value.y) &&
    isFiniteNumber(value.width) &&
    isFiniteNumber(value.height) &&
    value.width >= 0 &&
    value.height >= 0
  );
}

function isValidViewport(value: unknown): value is { width: number; height: number } {
  return isRecord(value) && isFiniteNumber(value.width) && isFiniteNumber(value.height) && value.width >= 0 && value.height >= 0;
}

function sanitizeBlock(value: unknown): DomBlockNode | null {
  if (!isRecord(value)) return null;
  const { ref, selector, tagName, text, rect } = value;
  if (!isNonEmptyString(ref) || typeof selector !== 'string' || !isNonEmptyString(tagName) || typeof text !== 'string') return null;
  if (!isValidRect(rect)) return null;
  const block: DomBlockNode = {
    ref,
    selector,
    tagName,
    text,
    rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
  };
  if (typeof value.isEditable === 'boolean') block.isEditable = value.isEditable;
  if (typeof value.isCode === 'boolean') block.isCode = value.isCode;
  if (typeof value.isPassword === 'boolean') block.isPassword = value.isPassword;
  return block;
}

/** Validates a snapshot; malformed individual blocks are dropped, malformed envelopes reject the snapshot. */
function sanitizeSnapshot(value: unknown, generation: number): DomSnapshot | null {
  if (!isRecord(value)) return null;
  const { surfaceId, url, title, viewport, blocks } = value;
  if (!isNonEmptyString(surfaceId) || typeof url !== 'string' || typeof title !== 'string') return null;
  if (!isValidViewport(viewport) || !Array.isArray(blocks)) return null;
  const seen = new Set<Ref>();
  const cleanBlocks: DomBlockNode[] = [];
  for (const raw of blocks) {
    const block = sanitizeBlock(raw);
    if (!block || seen.has(block.ref)) continue;
    seen.add(block.ref);
    cleanBlocks.push(block);
  }
  return {
    surfaceId,
    url,
    title,
    generation,
    viewport: { width: viewport.width, height: viewport.height },
    blocks: cleanBlocks,
  };
}

function sanitizeLocation(value: unknown): DomObserverLocation | null {
  if (!isRecord(value)) return null;
  const { url, title, viewport } = value;
  if (typeof url !== 'string' || typeof title !== 'string' || !isValidViewport(viewport)) return null;
  return { url, title, viewport: { width: viewport.width, height: viewport.height } };
}

/** Reads a ref list; returns null when the field is present but not an array. Invalid entries are skipped. */
function readRefList(value: unknown): Ref[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return null;
  const refs: Ref[] = [];
  for (const item of value) {
    if (isNonEmptyString(item)) refs.push(item);
  }
  return refs;
}

function diffDomBlock(prev: Readonly<DomBlockNode>, next: Readonly<DomBlockNode>): DomBlockPatch | null {
  const patch: DomBlockPatch = {};
  if (next.selector !== prev.selector) patch.selector = next.selector;
  if (next.tagName !== prev.tagName) patch.tagName = next.tagName;
  if (next.text !== prev.text) patch.text = next.text;
  if (
    next.rect.x !== prev.rect.x ||
    next.rect.y !== prev.rect.y ||
    next.rect.width !== prev.rect.width ||
    next.rect.height !== prev.rect.height
  ) {
    patch.rect = { x: next.rect.x, y: next.rect.y, width: next.rect.width, height: next.rect.height };
  }
  if (next.isEditable !== prev.isEditable) patch.isEditable = next.isEditable;
  if (next.isCode !== prev.isCode) patch.isCode = next.isCode;
  if (next.isPassword !== prev.isPassword) patch.isPassword = next.isPassword;
  return Object.keys(patch).length > 0 ? patch : null;
}

function sameBlockContent(a: Readonly<DomBlockNode>, b: Readonly<DomBlockNode>): boolean {
  return diffDomBlock(a, b) === null && a.ref === b.ref;
}

function cloneSnapshot(snapshot: DomSnapshot): DomSnapshot {
  return {
    ...snapshot,
    viewport: { ...snapshot.viewport },
    blocks: snapshot.blocks.map((block) => ({ ...block, rect: { ...block.rect } })),
  };
}

function sameSnapshotContent(a: DomSnapshot, b: DomSnapshot): boolean {
  if (a.url !== b.url || a.title !== b.title) return false;
  if (a.viewport.width !== b.viewport.width || a.viewport.height !== b.viewport.height) return false;
  if (a.blocks.length !== b.blocks.length) return false;
  for (let i = 0; i < a.blocks.length; i += 1) {
    if (!sameBlockContent(a.blocks[i], b.blocks[i])) return false;
  }
  return true;
}

function isObserverDomPort(value: unknown): value is ObserverDomPort {
  if (!isRecord(value)) return false;
  return (
    typeof value.createMutationObserver === 'function' &&
    typeof value.createIntersectionObserver === 'function' &&
    typeof value.readFullSnapshot === 'function' &&
    typeof value.readBlocks === 'function' &&
    typeof value.readLocation === 'function'
  );
}

function isObserverHandle(value: unknown): value is ObserverHandle {
  return isRecord(value) && typeof value.observe === 'function' && typeof value.disconnect === 'function';
}

function isIntersectionHandle(value: unknown): value is IntersectionObserverHandle {
  return isRecord(value) && typeof value.observe === 'function' && typeof value.disconnect === 'function';
}

function asObserverError(error: unknown, message: string): DomObserverError {
  if (error instanceof DomObserverError) return error;
  return new DomObserverError('DOM_OBSERVER_PORT_ERROR', `${message}: ${errorMessage(error)}`, error);
}

// ------------------------------------------------------------------ driver

type PendingBatch = {
  readonly added: Set<Ref>;
  readonly dirty: Set<Ref>;
  readonly removed: Set<Ref>;
};

type ResolvedIntersectionOptions = {
  readonly enabled: boolean;
  readonly rootMargin?: string;
  readonly threshold?: number | readonly number[];
};

function createBatch(): PendingBatch {
  return { added: new Set<Ref>(), dirty: new Set<Ref>(), removed: new Set<Ref>() };
}

function hasPending(batch: PendingBatch): boolean {
  return batch.added.size > 0 || batch.dirty.size > 0 || batch.removed.size > 0;
}

/**
 * Stateful incremental observer driver. One instance drives one document at a
 * time; `start()` snapshots it, `stop()` disconnects everything, and a stopped
 * driver may be started again (a fresh session ignores callbacks from old
 * observer instances).
 */
export class DomObserverDriver {
  private readonly port: ObserverDomPort;
  private readonly attributeFilter: readonly string[];
  private readonly attributeFilterSet: ReadonlySet<string>;
  private readonly debounceMs: number;
  private readonly scheduler: ObserverScheduler;
  private readonly intersectionOptions: ResolvedIntersectionOptions;
  private readonly onDelta: DomObserverDriverOptions['onDelta'];
  private readonly onIntersections: DomObserverDriverOptions['onIntersections'];
  private readonly onError: DomObserverDriverOptions['onError'];

  private phase: DomObserverStatus = 'idle';
  /** Monotonic session token; callbacks carrying an older token are ignored. */
  private session = 0;
  private state: DomSnapshotState | null = null;
  private mutationHandle: ObserverHandle | null = null;
  private intersectionHandle: IntersectionObserverHandle | null = null;
  private scheduleHandle: ObserverScheduleHandle | null = null;
  private pending: PendingBatch | null = null;
  private readonly visibility = new Map<Ref, DomVisibilityRecord>();

  constructor(options: DomObserverDriverOptions) {
    if (!isRecord(options) || !isObserverDomPort(options.port)) {
      throw new DomObserverError(
        'DOM_OBSERVER_INVALID_OPTIONS',
        'options.port must implement createMutationObserver, createIntersectionObserver, readFullSnapshot, readBlocks and readLocation',
      );
    }
    this.port = options.port;

    const filter = options.attributeFilter ?? DEFAULT_OBSERVED_ATTRIBUTES;
    if (!Array.isArray(filter) || filter.some((name) => !isNonEmptyString(name))) {
      throw new DomObserverError('DOM_OBSERVER_INVALID_OPTIONS', 'attributeFilter must be an array of non-empty attribute names');
    }
    this.attributeFilter = [...filter];
    this.attributeFilterSet = new Set(this.attributeFilter);

    const debounceMs = options.debounceMs ?? 0;
    if (!isFiniteNumber(debounceMs) || debounceMs < 0) {
      throw new DomObserverError('DOM_OBSERVER_INVALID_OPTIONS', 'debounceMs must be a finite non-negative number');
    }
    this.debounceMs = debounceMs;

    const scheduler = options.scheduler ?? defaultObserverScheduler;
    if (!isRecord(scheduler) || typeof scheduler.schedule !== 'function') {
      throw new DomObserverError('DOM_OBSERVER_INVALID_OPTIONS', 'scheduler must provide schedule(task, delayMs)');
    }
    this.scheduler = scheduler;

    const intersection = options.intersection;
    if (intersection === false) {
      this.intersectionOptions = { enabled: false };
    } else if (intersection === undefined) {
      this.intersectionOptions = { enabled: true };
    } else if (!isRecord(intersection)) {
      throw new DomObserverError('DOM_OBSERVER_INVALID_OPTIONS', 'intersection must be an options object or false');
    } else {
      if (intersection.enabled !== undefined && typeof intersection.enabled !== 'boolean') {
        throw new DomObserverError('DOM_OBSERVER_INVALID_OPTIONS', 'intersection.enabled must be a boolean');
      }
      if (intersection.rootMargin !== undefined && typeof intersection.rootMargin !== 'string') {
        throw new DomObserverError('DOM_OBSERVER_INVALID_OPTIONS', 'intersection.rootMargin must be a string');
      }
      if (intersection.threshold !== undefined) {
        const threshold = intersection.threshold;
        const validThreshold =
          (isFiniteNumber(threshold) && threshold >= 0 && threshold <= 1) ||
          (Array.isArray(threshold) && threshold.length > 0 && threshold.every((t) => isFiniteNumber(t) && t >= 0 && t <= 1));
        if (!validThreshold) {
          throw new DomObserverError('DOM_OBSERVER_INVALID_OPTIONS', 'intersection.threshold must be a number or a non-empty array in [0, 1]');
        }
      }
      this.intersectionOptions = {
        enabled: intersection.enabled ?? true,
        ...(intersection.rootMargin === undefined ? {} : { rootMargin: intersection.rootMargin }),
        ...(intersection.threshold === undefined ? {} : { threshold: intersection.threshold }),
      };
    }

    for (const key of ['onDelta', 'onIntersections', 'onError'] as const) {
      const callback = options[key];
      if (callback !== undefined && typeof callback !== 'function') {
        throw new DomObserverError('DOM_OBSERVER_INVALID_OPTIONS', `${key} must be a function when provided`);
      }
    }
    this.onDelta = options.onDelta;
    this.onIntersections = options.onIntersections;
    this.onError = options.onError;
  }

  get status(): DomObserverStatus {
    return this.phase;
  }

  /** Latest applied snapshot, or null before the first successful `start()`. */
  get snapshot(): DomSnapshot | null {
    return this.state ? this.state.snapshot : null;
  }

  get generation(): number | null {
    return this.state ? this.state.generation : null;
  }

  /** Tracked refs currently considered hidden / occluded by intersection observation. */
  get hiddenRefs(): ReadonlySet<Ref> {
    const hidden = new Set<Ref>();
    const snapshot = this.snapshot;
    if (!snapshot) return hidden;
    for (const block of snapshot.blocks) {
      const record = this.visibility.get(block.ref);
      if (record && record.hidden) hidden.add(block.ref);
    }
    return hidden;
  }

  getVisibility(ref: Ref): DomVisibilityRecord | null {
    return this.visibility.get(ref) ?? null;
  }

  /** True only when intersection observation positively reported the ref as hidden. */
  isHidden(ref: Ref): boolean {
    const record = this.visibility.get(ref);
    return record !== undefined && record.hidden;
  }

  /** Blocks of the latest snapshot minus the refs known to be hidden. */
  visibleBlocks(): readonly DomBlockNode[] {
    const snapshot = this.snapshot;
    if (!snapshot) return [];
    return snapshot.blocks.filter((block) => !this.isHidden(block.ref));
  }

  /**
   * Takes the initial snapshot and starts observing mutations (and
   * intersections). Throws `DOM_OBSERVER_ALREADY_STARTED` while running/paused
   * and typed `DomObserverError`s when the port cannot be read or observed.
   */
  start(root?: unknown): DomSnapshot {
    if (this.phase === 'running' || this.phase === 'paused') {
      throw new DomObserverError('DOM_OBSERVER_ALREADY_STARTED', `observer driver is already ${this.phase}`);
    }

    const previousSession = this.session;
    this.session += 1;
    this.cancelScheduled();
    this.pending = null;
    this.visibility.clear();

    let initial: DomSnapshot | null;
    try {
      initial = sanitizeSnapshot(this.port.readFullSnapshot(1), 1);
    } catch (err) {
      throw asObserverError(err, 'initial readFullSnapshot failed');
    }
    if (initial === null) {
      throw new DomObserverError('DOM_OBSERVER_PORT_ERROR', 'initial readFullSnapshot returned a malformed snapshot');
    }

    const session = this.session;
    let mutation: ObserverHandle;
    try {
      mutation = this.createAndObserveMutation(session, root ?? this.port.root);
    } catch (err) {
      this.session = previousSession + 1;
      throw asObserverError(err, 'MutationObserver setup failed');
    }

    let intersection: IntersectionObserverHandle | null = null;
    if (this.intersectionOptions.enabled) {
      try {
        intersection = this.createAndObserveIntersection(session, initial.blocks.map((block) => block.ref));
      } catch (err) {
        intersection = null;
        this.reportError(asObserverError(err, 'IntersectionObserver setup failed'));
      }
    }

    this.state = new DomSnapshotState(initial);
    this.mutationHandle = mutation;
    this.intersectionHandle = intersection;
    this.phase = 'running';
    return cloneSnapshot(this.state.snapshot);
  }

  /**
   * Synchronously applies the coalesced pending batch (cancelling a scheduled
   * flush). Returns true when a delta was applied. Never throws; port/callback
   * failures go to `onError`.
   */
  flush(): boolean {
    if (this.phase !== 'running' || !this.state) return false;
    this.cancelScheduled();
    return this.flushInternal();
  }

  /** Disconnects both observers and drops pending work. Callbacks arriving while paused are ignored. */
  pause(): void {
    if (this.phase !== 'running') return;
    this.phase = 'paused';
    this.session += 1;
    this.cancelScheduled();
    this.pending = null;
    this.disconnectObservers();
  }

  /**
   * Re-observes the document and catches up with changes made while paused
   * (emitted as one `replaceAll` delta when the document differs). Returns
   * true when the driver is running again; failures are reported and leave the
   * driver paused.
   */
  resume(): boolean {
    if (this.phase !== 'paused' || !this.state) return this.phase === 'running';
    const state = this.state;
    const prev = state.snapshot;
    const nextGeneration = prev.generation + 1;

    let fresh: DomSnapshot | null;
    try {
      fresh = sanitizeSnapshot(this.port.readFullSnapshot(nextGeneration), nextGeneration);
    } catch (err) {
      this.reportError(asObserverError(err, 'resume: readFullSnapshot failed'));
      return false;
    }
    if (fresh === null) {
      this.reportError(new DomObserverError('DOM_OBSERVER_PORT_ERROR', 'resume: readFullSnapshot returned a malformed snapshot'));
      return false;
    }

    const session = this.session + 1;
    let mutation: ObserverHandle;
    try {
      mutation = this.createAndObserveMutation(session, this.port.root);
    } catch (err) {
      this.reportError(asObserverError(err, 'resume: MutationObserver setup failed'));
      return false;
    }
    let intersection: IntersectionObserverHandle | null = null;
    if (this.intersectionOptions.enabled) {
      try {
        intersection = this.createAndObserveIntersection(session, []);
      } catch (err) {
        intersection = null;
        this.reportError(asObserverError(err, 'resume: IntersectionObserver setup failed'));
      }
    }

    this.session = session;
    this.mutationHandle = mutation;
    this.intersectionHandle = intersection;
    this.phase = 'running';
    this.pending = null;

    const newRefs = fresh.blocks.map((block) => block.ref);
    this.retainVisibility(new Set(newRefs));
    // The fresh IntersectionObserver has not seen any target yet, so every surviving/new ref is observed.
    if (intersection && newRefs.length > 0) {
      try {
        intersection.observe(newRefs);
      } catch (err) {
        this.reportError(asObserverError(err, 'resume: IntersectionObserver.observe failed'));
      }
    }

    if (!sameSnapshotContent(prev, fresh) && state.generation === prev.generation) {
      const delta: DomSnapshotDelta = {
        generation: nextGeneration,
        replaceAll: true,
        url: fresh.url,
        title: fresh.title,
        viewport: fresh.viewport,
        added: fresh.blocks,
      };
      if (this.applyDeltaToState(state, delta, prev.generation)) {
        this.emitDelta(delta, state.snapshot);
      }
    }
    return true;
  }

  /** Disconnects both observers, cancels scheduled work and invalidates late callbacks. Idempotent. */
  stop(): void {
    this.phase = 'stopped';
    this.session += 1;
    this.cancelScheduled();
    this.pending = null;
    this.disconnectObservers();
    this.visibility.clear();
  }

  // ------------------------------------------------------------------ internals: observer setup

  private createAndObserveMutation(session: number, target: unknown): ObserverHandle {
    let handle: ObserverHandle;
    try {
      handle = this.port.createMutationObserver((records) => this.handleMutationRecords(session, records));
    } catch (err) {
      throw asObserverError(err, 'createMutationObserver failed');
    }
    if (!isObserverHandle(handle)) {
      throw new DomObserverError('DOM_OBSERVER_PORT_ERROR', 'createMutationObserver returned an invalid handle');
    }
    const init: MutationObserverInitLike = {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: [...this.attributeFilter],
      attributeOldValue: false,
      characterDataOldValue: false,
    };
    try {
      handle.observe(target, init);
    } catch (err) {
      try {
        handle.disconnect();
      } catch {
        // The observe failure is the error worth reporting.
      }
      throw asObserverError(err, 'MutationObserver.observe failed');
    }
    return handle;
  }

  private createAndObserveIntersection(session: number, refs: readonly Ref[]): IntersectionObserverHandle {
    const options: IntersectionObserverOptions = {
      ...(this.intersectionOptions.rootMargin === undefined ? {} : { rootMargin: this.intersectionOptions.rootMargin }),
      ...(this.intersectionOptions.threshold === undefined ? {} : { threshold: this.intersectionOptions.threshold }),
    };
    let handle: IntersectionObserverHandle;
    try {
      handle = this.port.createIntersectionObserver((entries) => this.handleIntersectionEntries(session, entries), options);
    } catch (err) {
      throw asObserverError(err, 'createIntersectionObserver failed');
    }
    if (!isIntersectionHandle(handle)) {
      throw new DomObserverError('DOM_OBSERVER_PORT_ERROR', 'createIntersectionObserver returned an invalid handle');
    }
    if (refs.length > 0) {
      try {
        handle.observe(refs);
      } catch (err) {
        try {
          handle.disconnect();
        } catch {
          // The observe failure is the error worth reporting.
        }
        throw asObserverError(err, 'IntersectionObserver.observe failed');
      }
    }
    return handle;
  }

  private disconnectObservers(): void {
    const mutation = this.mutationHandle;
    this.mutationHandle = null;
    if (mutation) {
      try {
        mutation.disconnect();
      } catch (err) {
        this.reportError(asObserverError(err, 'MutationObserver.disconnect failed'));
      }
    }
    const intersection = this.intersectionHandle;
    this.intersectionHandle = null;
    if (intersection) {
      try {
        intersection.disconnect();
      } catch (err) {
        this.reportError(asObserverError(err, 'IntersectionObserver.disconnect failed'));
      }
    }
  }

  private syncIntersectionRefs(oldRefs: readonly Ref[], newRefs: readonly Ref[], handle = this.intersectionHandle): void {
    if (!handle) return;
    const oldSet = new Set(oldRefs);
    const newSet = new Set(newRefs);
    const toUnobserve = oldRefs.filter((ref) => !newSet.has(ref));
    const toObserve = newRefs.filter((ref) => !oldSet.has(ref));
    if (toUnobserve.length > 0) {
      try {
        handle.unobserve(toUnobserve);
      } catch (err) {
        this.reportError(asObserverError(err, 'IntersectionObserver.unobserve failed'));
      }
    }
    if (toObserve.length > 0) {
      try {
        handle.observe(toObserve);
      } catch (err) {
        this.reportError(asObserverError(err, 'IntersectionObserver.observe failed'));
      }
    }
  }

  private retainVisibility(keep: ReadonlySet<Ref>): void {
    for (const ref of [...this.visibility.keys()]) {
      if (!keep.has(ref)) this.visibility.delete(ref);
    }
  }

  // ------------------------------------------------------------------ internals: mutation handling

  private handleMutationRecords(session: number, records: readonly DomMutationRecord[]): void {
    if (session !== this.session || this.phase !== 'running' || !this.state) return;
    try {
      if (!Array.isArray(records)) {
        this.reportError(new DomObserverError('DOM_OBSERVER_INVALID_RECORD', 'observer delivered a non-array record batch'));
        return;
      }
      const batch = this.pending ?? createBatch();
      for (const record of records) {
        const outcome = this.mergeRecord(batch, record);
        if (outcome === 'invalid') {
          this.reportError(new DomObserverError('DOM_OBSERVER_INVALID_RECORD', 'ignored a malformed mutation record'));
        }
      }
      if (hasPending(batch)) {
        this.pending = batch;
        this.scheduleFlush(session);
      } else if (this.pending !== null) {
        this.pending = hasPending(this.pending) ? this.pending : null;
      }
    } catch (err) {
      this.reportError(new DomObserverError('DOM_OBSERVER_CALLBACK_ERROR', `mutation batch handling failed: ${errorMessage(err)}`, err));
    }
  }

  private mergeRecord(batch: PendingBatch, record: unknown): 'merged' | 'ignored' | 'invalid' {
    if (!isRecord(record)) return 'invalid';
    const type = record.type;
    if (type !== 'childList' && type !== 'attributes' && type !== 'characterData') return 'invalid';
    if (type === 'attributes') {
      const attributeName = record.attributeName;
      if (!isNonEmptyString(attributeName)) return 'invalid';
      if (!this.attributeFilterSet.has(attributeName)) return 'ignored';
    }
    const added = readRefList(record.addedRefs);
    const dirty = readRefList(record.dirtyRefs);
    const removed = readRefList(record.removedRefs);
    if (added === null || dirty === null || removed === null) return 'invalid';
    const targetRef = record.targetRef;
    if (targetRef !== undefined && targetRef !== null && typeof targetRef !== 'string') return 'invalid';
    const target = isNonEmptyString(targetRef) ? targetRef : null;

    for (const ref of added) {
      batch.removed.delete(ref);
      batch.dirty.delete(ref);
      batch.added.add(ref);
    }
    for (const ref of dirty) {
      if (!batch.added.has(ref) && !batch.removed.has(ref)) batch.dirty.add(ref);
    }
    for (const ref of removed) {
      batch.added.delete(ref);
      batch.dirty.delete(ref);
      batch.removed.add(ref);
    }
    if (target !== null && !batch.added.has(target) && !batch.removed.has(target)) {
      batch.dirty.add(target);
    }
    return hasPending(batch) ? 'merged' : 'ignored';
  }

  private scheduleFlush(session: number): void {
    if (this.scheduleHandle) return;
    let ran = false;
    let handle: ObserverScheduleHandle | null = null;
    try {
      handle = this.scheduler.schedule(() => {
        ran = true;
        this.scheduleHandle = null;
        if (session !== this.session || this.phase !== 'running') return;
        try {
          this.flushInternal();
        } catch (err) {
          this.reportError(new DomObserverError('DOM_OBSERVER_CALLBACK_ERROR', `scheduled flush failed: ${errorMessage(err)}`, err));
        }
      }, this.debounceMs);
    } catch (err) {
      this.reportError(new DomObserverError('DOM_OBSERVER_PORT_ERROR', `scheduler.schedule failed: ${errorMessage(err)}`, err));
      return;
    }
    if (ran) return;
    if (!isRecord(handle) || typeof handle.cancel !== 'function') {
      this.reportError(new DomObserverError('DOM_OBSERVER_PORT_ERROR', 'scheduler.schedule returned an invalid handle'));
      return;
    }
    this.scheduleHandle = handle;
  }

  private cancelScheduled(): void {
    const handle = this.scheduleHandle;
    this.scheduleHandle = null;
    if (!handle) return;
    try {
      handle.cancel();
    } catch (err) {
      this.reportError(asObserverError(err, 'scheduler cancel failed'));
    }
  }

  // ------------------------------------------------------------------ internals: flushing

  private flushInternal(): boolean {
    const state = this.state;
    if (!state || this.phase !== 'running') return false;
    const batch = this.pending;
    this.pending = null;
    const prev = state.snapshot;
    const prevGeneration = prev.generation;

    let location: DomObserverLocation | null = null;
    try {
      const rawLocation: unknown = this.port.readLocation();
      location = sanitizeLocation(rawLocation);
      if (location === null) {
        this.reportError(new DomObserverError('DOM_OBSERVER_PORT_ERROR', 'readLocation returned a malformed location'));
      }
    } catch (err) {
      this.reportError(asObserverError(err, 'readLocation failed'));
    }

    if (location === null && batch === null) return false;

    if (location !== null && location.url !== prev.url) {
      return this.rebuildForNavigation(state, location);
    }

    const added: DomBlockNode[] = [];
    const updated: { ref: Ref; patch: DomBlockPatch }[] = [];
    const removed: Ref[] = [];
    const existing = new Map<Ref, DomBlockNode>();
    for (const block of prev.blocks) existing.set(block.ref, block);

    if (batch !== null) {
      const readRefs: Ref[] = [];
      const readRefSet = new Set<Ref>();
      for (const ref of [...batch.added, ...batch.dirty]) {
        if (batch.removed.has(ref) || readRefSet.has(ref)) continue;
        readRefSet.add(ref);
        readRefs.push(ref);
      }

      let read: DomBlockNode[] = [];
      if (readRefs.length > 0) {
        try {
          const rawBlocks: unknown = this.port.readBlocks(readRefs);
          if (Array.isArray(rawBlocks)) {
            for (const raw of rawBlocks) {
              const block = sanitizeBlock(raw);
              if (block && readRefSet.has(block.ref)) read.push(block);
            }
          } else {
            this.reportError(new DomObserverError('DOM_OBSERVER_PORT_ERROR', 'readBlocks returned a non-array result'));
          }
        } catch (err) {
          this.reportError(asObserverError(err, 'readBlocks failed'));
          return false;
        }
      }
      const readByRef = new Map<Ref, DomBlockNode>();
      for (const block of read) {
        if (!readByRef.has(block.ref)) readByRef.set(block.ref, block);
      }

      for (const ref of readRefs) {
        const block = readByRef.get(ref);
        const before = existing.get(ref);
        if (!block) {
          // The element disappeared between the mutation and the re-read.
          if (before && !removed.includes(ref)) removed.push(ref);
          continue;
        }
        if (!before) {
          added.push(block);
        } else {
          const patch = diffDomBlock(before, block);
          if (patch) updated.push({ ref, patch });
        }
      }
      for (const ref of batch.removed) {
        if (existing.has(ref) && !removed.includes(ref)) removed.push(ref);
      }
    }

    const titleChanged = location !== null && location.title !== prev.title;
    const viewportChanged =
      location !== null &&
      (location.viewport.width !== prev.viewport.width || location.viewport.height !== prev.viewport.height);
    if (added.length === 0 && updated.length === 0 && removed.length === 0 && !titleChanged && !viewportChanged) {
      return false;
    }

    const delta: DomSnapshotDelta = {
      generation: prevGeneration + 1,
      ...(titleChanged && location !== null ? { title: location.title } : {}),
      ...(viewportChanged && location !== null ? { viewport: { width: location.viewport.width, height: location.viewport.height } } : {}),
      ...(added.length > 0 ? { added } : {}),
      ...(updated.length > 0 ? { updated } : {}),
      ...(removed.length > 0 ? { removed } : {}),
    };

    if (!this.applyDeltaToState(state, delta, prevGeneration)) return false;

    const removedSet = new Set(removed);
    for (const ref of removedSet) this.visibility.delete(ref);
    const addedRefs = added.map((block) => block.ref);
    this.syncIntersectionRefs(removed, addedRefs);

    this.emitDelta(delta, state.snapshot);
    return true;
  }

  private rebuildForNavigation(state: DomSnapshotState, location: DomObserverLocation): boolean {
    const prev = state.snapshot;
    const prevGeneration = prev.generation;
    const nextGeneration = prevGeneration + 1;
    let fresh: DomSnapshot | null;
    try {
      fresh = sanitizeSnapshot(this.port.readFullSnapshot(nextGeneration), nextGeneration);
    } catch (err) {
      this.reportError(asObserverError(err, 'navigation readFullSnapshot failed'));
      return false;
    }
    if (fresh === null) {
      this.reportError(new DomObserverError('DOM_OBSERVER_PORT_ERROR', 'navigation readFullSnapshot returned a malformed snapshot'));
      return false;
    }
    const delta: DomSnapshotDelta = {
      generation: nextGeneration,
      replaceAll: true,
      url: location.url,
      title: location.title,
      viewport: { width: location.viewport.width, height: location.viewport.height },
      added: fresh.blocks,
    };
    if (!this.applyDeltaToState(state, delta, prevGeneration)) return false;

    const newRefs = fresh.blocks.map((block) => block.ref);
    this.retainVisibility(new Set(newRefs));
    this.syncIntersectionRefs(prev.blocks.map((block) => block.ref), newRefs);
    this.emitDelta(delta, state.snapshot);
    return true;
  }

  /**
   * Applies `delta` only when `state` is still at `expectedGeneration`; a
   * stale batch (the document moved on mid-flush) or a generation-guard
   * rejection is ignored rather than thrown.
   */
  private applyDeltaToState(state: DomSnapshotState, delta: DomSnapshotDelta, expectedGeneration: number): boolean {
    if (state.generation !== expectedGeneration) return false;
    try {
      state.apply(delta);
      return true;
    } catch (err) {
      if (err instanceof DomDeltaError && err.code === 'DOM_DELTA_STALE_GENERATION') return false;
      this.reportError(
        new DomObserverError('DOM_OBSERVER_PORT_ERROR', `applying snapshot delta failed: ${errorMessage(err)}`, err),
      );
      return false;
    }
  }

  private emitDelta(delta: DomSnapshotDelta, snapshot: DomSnapshot): void {
    if (!this.onDelta) return;
    try {
      this.onDelta(delta, snapshot);
    } catch (err) {
      this.reportError(new DomObserverError('DOM_OBSERVER_CALLBACK_ERROR', `onDelta callback failed: ${errorMessage(err)}`, err));
    }
  }

  // ------------------------------------------------------------------ internals: intersection handling

  private handleIntersectionEntries(session: number, entries: readonly DomIntersectionEntry[]): void {
    if (session !== this.session || this.phase !== 'running' || !this.state) return;
    try {
      if (!Array.isArray(entries)) {
        this.reportError(new DomObserverError('DOM_OBSERVER_INVALID_RECORD', 'intersection observer delivered a non-array entry batch'));
        return;
      }
      const snapshot = this.state.snapshot;
      const tracked = new Set<Ref>();
      for (const block of snapshot.blocks) tracked.add(block.ref);
      const changed: DomVisibilityRecord[] = [];

      for (const entry of entries) {
        if (!isRecord(entry)) continue;
        const ref = entry.ref;
        if (!isNonEmptyString(ref) || !tracked.has(ref)) continue;
        const intersecting = entry.isIntersecting === true;
        let ratio: number;
        if (isFiniteNumber(entry.intersectionRatio)) {
          ratio = Math.min(1, Math.max(0, entry.intersectionRatio));
        } else {
          ratio = intersecting ? 1 : 0;
        }
        const hidden = !intersecting || ratio <= 0;
        const record: DomVisibilityRecord = {
          ref,
          isIntersecting: intersecting,
          intersectionRatio: ratio,
          hidden,
          generation: this.state.generation,
        };
        const before = this.visibility.get(ref);
        this.visibility.set(ref, record);
        if (
          !before ||
          before.hidden !== record.hidden ||
          before.isIntersecting !== record.isIntersecting ||
          before.intersectionRatio !== record.intersectionRatio
        ) {
          changed.push(record);
        }
      }

      if (changed.length === 0) return;
      const update: DomIntersectionUpdate = {
        entries: changed,
        hiddenRefs: this.hiddenRefs,
        generation: this.state.generation,
      };
      if (this.onIntersections) {
        try {
          this.onIntersections(update);
        } catch (err) {
          this.reportError(
            new DomObserverError('DOM_OBSERVER_CALLBACK_ERROR', `onIntersections callback failed: ${errorMessage(err)}`, err),
          );
        }
      }
    } catch (err) {
      this.reportError(new DomObserverError('DOM_OBSERVER_CALLBACK_ERROR', `intersection batch handling failed: ${errorMessage(err)}`, err));
    }
  }

  private reportError(error: DomObserverError): void {
    if (!this.onError) return;
    try {
      this.onError(error);
    } catch {
      // A failing error sink must never take the driver down or escape an observer callback.
    }
  }
}

// ------------------------------------------------------------------ browser adapter

export type BrowserRawMutationRecord = {
  readonly type?: string;
  readonly target?: unknown;
  readonly addedNodes?: ArrayLike<unknown> | null;
  readonly removedNodes?: ArrayLike<unknown> | null;
  readonly attributeName?: string | null;
};

export type BrowserRawIntersectionEntry = {
  readonly target?: unknown;
  readonly isIntersecting?: boolean;
  readonly intersectionRatio?: number;
};

export type BrowserMutationObserverLike = {
  observe(target: unknown, options?: MutationObserverInitLike): void;
  disconnect(): void;
  takeRecords?(): readonly BrowserRawMutationRecord[];
};

export type BrowserMutationObserverCtor = new (
  callback: (records: readonly BrowserRawMutationRecord[], observer: unknown) => void,
) => BrowserMutationObserverLike;

export type BrowserIntersectionObserverLike = {
  observe(target: unknown): void;
  unobserve?(target: unknown): void;
  disconnect(): void;
};

export type BrowserIntersectionObserverCtor = new (
  callback: (entries: readonly BrowserRawIntersectionEntry[], observer: unknown) => void,
  options?: { readonly rootMargin?: string; readonly threshold?: number | number[] },
) => BrowserIntersectionObserverLike;

export type BrowserDomElementLike = {
  readonly tagName?: string;
  readonly id?: string;
  readonly textContent?: string | null;
  readonly isConnected?: boolean;
  readonly parentElement?: BrowserDomElementLike | null;
  getAttribute?(name: string): string | null;
  getBoundingClientRect?(): {
    readonly x?: number;
    readonly y?: number;
    readonly left?: number;
    readonly top?: number;
    readonly width?: number;
    readonly height?: number;
  };
  closest?(selector: string): BrowserDomElementLike | null;
  querySelectorAll?(selector: string): ArrayLike<BrowserDomElementLike>;
  matches?(selector: string): boolean;
};

export type BrowserObserverDocumentLike = {
  readonly title?: string;
  readonly location?: { readonly href?: string } | null;
  readonly defaultView?: { readonly innerWidth?: number; readonly innerHeight?: number } | null;
  readonly documentElement?: BrowserDomElementLike | null;
  readonly body?: BrowserDomElementLike | null;
  querySelectorAll(selector: string): ArrayLike<BrowserDomElementLike>;
};

export type BrowserObserverGlobals = {
  readonly document: BrowserObserverDocumentLike;
  readonly MutationObserver?: BrowserMutationObserverCtor;
  readonly IntersectionObserver?: BrowserIntersectionObserverCtor;
  readonly innerWidth?: number;
  readonly innerHeight?: number;
};

export type BrowserDomObserverAdapterOptions = {
  /** Elements matching this selector are tracked as blocks. Default `DEFAULT_DOM_BLOCK_SELECTOR`. */
  readonly blockSelector?: string;
  /** Snapshot surface id. Default `'browser-dom'`. */
  readonly surfaceId?: string;
};

export const DEFAULT_DOM_BLOCK_SELECTOR =
  '[data-inframe-block], [data-inframe-ref], h1, h2, h3, h4, h5, h6, p, li, a, button, input, textarea, select, img, code, pre, blockquote, [id]';

const NON_EDITABLE_INPUT_TYPES = new Set([
  'button',
  'submit',
  'reset',
  'checkbox',
  'radio',
  'image',
  'file',
  'hidden',
  'range',
  'color',
]);

function isArrayLike(value: unknown): value is ArrayLike<unknown> {
  return (typeof value === 'object' || typeof value === 'function') && value !== null && isFiniteNumber((value as { length?: unknown }).length);
}

function toArrayLike(value: unknown): readonly unknown[] {
  if (Array.isArray(value)) return value;
  if (!isArrayLike(value)) return [];
  const out: unknown[] = [];
  for (let i = 0; i < value.length; i += 1) out.push((value as ArrayLike<unknown>)[i]);
  return out;
}

function isElementLike(value: unknown): value is BrowserDomElementLike {
  return isRecord(value) && isNonEmptyString(value.tagName);
}

function finiteOrUndefined(value: unknown): number | undefined {
  return isFiniteNumber(value) ? value : undefined;
}

function escapeCssAttributeValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function cssIdentOrAttribute(id: string): string {
  return /^[A-Za-z_][A-Za-z0-9_-]*$/.test(id) ? `#${id}` : `[id="${escapeCssAttributeValue(id)}"]`;
}

/**
 * `ObserverDomPort` implementation over browser globals supplied by the
 * caller (in a preload: `window`). Keeps a ref registry binding tracked
 * elements to `DomBlockNode.ref` so raw MutationObserver records can be
 * translated into normalized records and re-reads stay incremental.
 */
export class BrowserDomObserverAdapter implements ObserverDomPort {
  private readonly globals: BrowserObserverGlobals;
  private readonly document: BrowserObserverDocumentLike;
  private readonly blockSelector: string;
  private readonly surfaceId: string;
  private readonly rootTarget: unknown;
  private readonly refByElement = new Map<BrowserDomElementLike, Ref>();
  private readonly elementByRef = new Map<Ref, BrowserDomElementLike>();
  private refCounter = 0;

  constructor(globals: BrowserObserverGlobals, options: BrowserDomObserverAdapterOptions = {}) {
    if (!isRecord(globals) || !isRecord(globals.document) || typeof globals.document.querySelectorAll !== 'function') {
      throw new DomObserverError(
        'DOM_OBSERVER_INVALID_OPTIONS',
        'browser globals must provide a document with querySelectorAll()',
      );
    }
    if (!isRecord(options)) {
      throw new DomObserverError('DOM_OBSERVER_INVALID_OPTIONS', 'adapter options must be an object');
    }
    if (options.blockSelector !== undefined && !isNonEmptyString(options.blockSelector)) {
      throw new DomObserverError('DOM_OBSERVER_INVALID_OPTIONS', 'blockSelector must be a non-empty string');
    }
    if (options.surfaceId !== undefined && !isNonEmptyString(options.surfaceId)) {
      throw new DomObserverError('DOM_OBSERVER_INVALID_OPTIONS', 'surfaceId must be a non-empty string');
    }
    this.globals = globals;
    this.document = globals.document;
    this.blockSelector = options.blockSelector ?? DEFAULT_DOM_BLOCK_SELECTOR;
    this.surfaceId = options.surfaceId ?? 'browser-dom';
    this.rootTarget = this.document.documentElement ?? this.document.body ?? this.document;
  }

  get root(): unknown {
    return this.rootTarget;
  }

  // ------------------------------------------------------------------ ObserverDomPort

  readFullSnapshot(generation: number): DomSnapshot {
    let nodes: ArrayLike<BrowserDomElementLike>;
    try {
      nodes = this.document.querySelectorAll(this.blockSelector);
    } catch (err) {
      throw new DomObserverError('DOM_OBSERVER_PORT_ERROR', `document.querySelectorAll failed: ${errorMessage(err)}`, err);
    }
    this.refByElement.clear();
    this.elementByRef.clear();

    const blocks: DomBlockNode[] = [];
    const seen = new Set<Ref>();
    const length = isFiniteNumber(nodes.length) ? nodes.length : 0;
    for (let i = 0; i < length; i += 1) {
      const el: unknown = nodes[i];
      if (!this.isTrackedElement(el)) continue;
      const ref = this.registerElement(el);
      if (seen.has(ref)) continue;
      const block = this.readBlock(el, ref);
      if (!block) continue;
      seen.add(ref);
      blocks.push(block);
    }
    const location = this.readLocation();
    return {
      surfaceId: this.surfaceId,
      url: location.url,
      title: location.title,
      generation,
      viewport: location.viewport,
      blocks,
    };
  }

  readBlocks(refs: readonly Ref[]): readonly DomBlockNode[] {
    const blocks: DomBlockNode[] = [];
    const seen = new Set<Ref>();
    for (const ref of refs) {
      if (!isNonEmptyString(ref) || seen.has(ref)) continue;
      seen.add(ref);
      const el = this.elementByRef.get(ref);
      if (!el) continue;
      if (el.isConnected === false) {
        this.unregisterElement(el, ref);
        continue;
      }
      const block = this.readBlock(el, ref);
      if (block) blocks.push(block);
    }
    return blocks;
  }

  readLocation(): DomObserverLocation {
    const doc = this.document;
    const view = doc.defaultView ?? undefined;
    const url = typeof doc.location?.href === 'string' ? doc.location.href : '';
    const title = typeof doc.title === 'string' ? doc.title : '';
    const width = finiteOrUndefined(this.globals.innerWidth) ?? finiteOrUndefined(view?.innerWidth) ?? 0;
    const height = finiteOrUndefined(this.globals.innerHeight) ?? finiteOrUndefined(view?.innerHeight) ?? 0;
    return { url, title, viewport: { width: Math.max(0, width), height: Math.max(0, height) } };
  }

  createMutationObserver(callback: DomMutationCallback): ObserverHandle {
    const Ctor = this.globals.MutationObserver;
    if (typeof Ctor !== 'function') {
      throw new DomObserverError('DOM_OBSERVER_BACKEND_MISSING', 'MutationObserver is not available in the supplied browser globals');
    }
    let native: BrowserMutationObserverLike;
    try {
      native = new Ctor((records) => {
        callback(this.mapMutationRecords(records));
      });
    } catch (err) {
      throw new DomObserverError('DOM_OBSERVER_PORT_ERROR', `cannot construct MutationObserver: ${errorMessage(err)}`, err);
    }
    if (!isRecord(native) || typeof native.observe !== 'function' || typeof native.disconnect !== 'function') {
      throw new DomObserverError('DOM_OBSERVER_PORT_ERROR', 'MutationObserver constructor returned an invalid instance');
    }
    return {
      observe: (target, options) => {
        try {
          native.observe(target, { ...options, attributeFilter: options.attributeFilter ? [...options.attributeFilter] : undefined });
        } catch (err) {
          throw new DomObserverError('DOM_OBSERVER_PORT_ERROR', `MutationObserver.observe failed: ${errorMessage(err)}`, err);
        }
      },
      disconnect: () => {
        try {
          native.disconnect();
        } catch (err) {
          throw new DomObserverError('DOM_OBSERVER_PORT_ERROR', `MutationObserver.disconnect failed: ${errorMessage(err)}`, err);
        }
      },
    };
  }

  createIntersectionObserver(callback: DomIntersectionCallback, options: IntersectionObserverOptions): IntersectionObserverHandle {
    const Ctor = this.globals.IntersectionObserver;
    if (typeof Ctor !== 'function') {
      throw new DomObserverError(
        'DOM_OBSERVER_BACKEND_MISSING',
        'IntersectionObserver is not available in the supplied browser globals',
      );
    }
    const rawThreshold = options.threshold;
    let threshold: number | number[] = 0;
    if (typeof rawThreshold === 'number') threshold = rawThreshold;
    else if (Array.isArray(rawThreshold)) threshold = [...(rawThreshold as readonly number[])];
    let native: BrowserIntersectionObserverLike;
    try {
      native = new Ctor(
        (entries) => {
          const mapped: DomIntersectionEntry[] = [];
          for (const raw of toArrayLike(entries)) {
            const entry = this.mapIntersectionEntry(raw);
            if (entry) mapped.push(entry);
          }
          callback(mapped);
        },
        { rootMargin: options.rootMargin ?? '0px', threshold },
      );
    } catch (err) {
      throw new DomObserverError('DOM_OBSERVER_PORT_ERROR', `cannot construct IntersectionObserver: ${errorMessage(err)}`, err);
    }
    if (!isRecord(native) || typeof native.observe !== 'function' || typeof native.disconnect !== 'function') {
      throw new DomObserverError('DOM_OBSERVER_PORT_ERROR', 'IntersectionObserver constructor returned an invalid instance');
    }
    return {
      observe: (refs) => {
        for (const ref of refs) {
          const el = this.elementByRef.get(ref);
          if (!el) continue;
          try {
            native.observe(el);
          } catch (err) {
            throw new DomObserverError('DOM_OBSERVER_PORT_ERROR', `IntersectionObserver.observe failed: ${errorMessage(err)}`, err);
          }
        }
      },
      unobserve: (refs) => {
        if (typeof native.unobserve !== 'function') return;
        for (const ref of refs) {
          const el = this.elementByRef.get(ref);
          if (!el) continue;
          try {
            native.unobserve(el);
          } catch (err) {
            throw new DomObserverError('DOM_OBSERVER_PORT_ERROR', `IntersectionObserver.unobserve failed: ${errorMessage(err)}`, err);
          }
        }
      },
      disconnect: () => {
        try {
          native.disconnect();
        } catch (err) {
          throw new DomObserverError('DOM_OBSERVER_PORT_ERROR', `IntersectionObserver.disconnect failed: ${errorMessage(err)}`, err);
        }
      },
    };
  }

  // ------------------------------------------------------------------ element registry

  private isTrackedElement(value: unknown): value is BrowserDomElementLike {
    if (!isElementLike(value)) return false;
    if (this.readAttribute(value, OVERLAY_HOST_ATTRIBUTE) !== null) return false;
    if (value.id === OVERLAY_HOST_ID) return false;
    if (typeof value.matches === 'function') {
      try {
        return value.matches(this.blockSelector);
      } catch {
        return false;
      }
    }
    return true;
  }

  private readAttribute(el: BrowserDomElementLike, name: string): string | null {
    if (typeof el.getAttribute !== 'function') return null;
    try {
      const value = el.getAttribute(name);
      return typeof value === 'string' ? value : null;
    } catch {
      return null;
    }
  }

  private registerElement(el: BrowserDomElementLike): Ref {
    const existing = this.refByElement.get(el);
    if (existing !== undefined) return existing;
    let ref: Ref | null = null;
    const explicit = this.readAttribute(el, 'data-inframe-ref');
    if (explicit !== null && explicit.length > 0 && !this.elementByRef.has(explicit)) {
      ref = explicit;
    } else if (isNonEmptyString(el.id) && !this.elementByRef.has(el.id)) {
      ref = el.id;
    }
    while (ref === null || this.elementByRef.has(ref)) {
      this.refCounter += 1;
      ref = `dom-${this.refCounter}`;
    }
    this.refByElement.set(el, ref);
    this.elementByRef.set(ref, el);
    return ref;
  }

  private unregisterElement(el: BrowserDomElementLike, ref: Ref): void {
    if (this.elementByRef.get(ref) === el) this.elementByRef.delete(ref);
    if (this.refByElement.get(el) === ref) this.refByElement.delete(el);
  }

  private selectorFor(el: BrowserDomElementLike, ref: Ref): string {
    const explicit = this.readAttribute(el, 'data-inframe-ref');
    if (explicit !== null && explicit.length > 0 && explicit === ref) {
      return `[data-inframe-ref="${escapeCssAttributeValue(explicit)}"]`;
    }
    const id = isNonEmptyString(el.id) ? el.id : '';
    if (id.length > 0 && id === ref) return cssIdentOrAttribute(id);
    return (el.tagName ?? 'div').toLowerCase();
  }

  private readBlock(el: BrowserDomElementLike, ref: Ref): DomBlockNode | null {
    const tagName = (el.tagName ?? '').trim().toLowerCase();
    if (tagName.length === 0) return null;
    if (typeof el.getBoundingClientRect !== 'function') return null;
    let box: ReturnType<NonNullable<BrowserDomElementLike['getBoundingClientRect']>>;
    try {
      box = el.getBoundingClientRect();
    } catch {
      return null;
    }
    if (!isRecord(box)) return null;
    const x = finiteOrUndefined(box.x) ?? finiteOrUndefined(box.left);
    const y = finiteOrUndefined(box.y) ?? finiteOrUndefined(box.top);
    const width = finiteOrUndefined(box.width);
    const height = finiteOrUndefined(box.height);
    if (x === undefined || y === undefined || width === undefined || height === undefined) return null;

    const rawText = typeof el.textContent === 'string' ? el.textContent : '';
    const text = rawText.replace(/\s+/g, ' ').trim();
    const block: DomBlockNode = {
      ref,
      selector: this.selectorFor(el, ref),
      tagName,
      text,
      rect: { x, y, width: Math.max(0, width), height: Math.max(0, height) },
    };

    const inputType = (this.readAttribute(el, 'type') ?? '').trim().toLowerCase();
    const contentEditable = this.readAttribute(el, 'contenteditable');
    if (tagName === 'input') {
      const type = inputType.length > 0 ? inputType : 'text';
      if (type === 'password') block.isPassword = true;
      else if (!NON_EDITABLE_INPUT_TYPES.has(type)) block.isEditable = true;
    } else if (tagName === 'textarea') {
      block.isEditable = true;
    } else if (contentEditable !== null && contentEditable.toLowerCase() !== 'false') {
      block.isEditable = true;
    }
    if (tagName === 'code' || tagName === 'pre') block.isCode = true;
    return block;
  }

  // ------------------------------------------------------------------ raw record normalization

  private mapIntersectionEntry(raw: unknown): DomIntersectionEntry | null {
    if (!isRecord(raw) || !isElementLike(raw.target)) return null;
    const ref = this.refByElement.get(raw.target);
    if (ref === undefined) return null;
    const intersecting = raw.isIntersecting === true;
    const ratio = finiteOrUndefined(raw.intersectionRatio);
    return {
      ref,
      isIntersecting: intersecting,
      ...(ratio === undefined ? {} : { intersectionRatio: Math.min(1, Math.max(0, ratio)) }),
    };
  }

  private mapMutationRecords(raw: unknown): DomMutationRecord[] {
    const mapped: DomMutationRecord[] = [];
    for (const item of toArrayLike(raw)) {
      try {
        const record = this.mapRawMutationRecord(item);
        if (record) mapped.push(record);
      } catch {
        // A malformed record must never break the observer callback; skip it.
      }
    }
    return mapped;
  }

  private mapRawMutationRecord(raw: unknown): DomMutationRecord | null {
    if (!isRecord(raw)) return null;
    const type = raw.type;
    if (type === 'attributes') {
      const attributeName = isNonEmptyString(raw.attributeName) ? raw.attributeName : null;
      if (attributeName === null) return null;
      const owner = this.findTrackedRef(raw.target);
      return owner === null ? null : { type, attributeName, targetRef: owner, dirtyRefs: [owner] };
    }
    if (type === 'characterData') {
      const owner = this.findTrackedRef(raw.target);
      return owner === null ? null : { type, targetRef: owner, dirtyRefs: [owner] };
    }
    if (type !== 'childList') return null;

    const removedRefs: Ref[] = [];
    for (const node of toArrayLike(raw.removedNodes)) {
      if (!isElementLike(node)) continue;
      for (const ref of this.collectRegisteredSubtree(node)) {
        if (!removedRefs.includes(ref)) removedRefs.push(ref);
      }
    }

    const addedRefs: Ref[] = [];
    for (const node of toArrayLike(raw.addedNodes)) {
      if (!isElementLike(node)) continue;
      if (this.isInsideOverlay(node)) continue;
      const candidates: BrowserDomElementLike[] = [];
      if (this.isTrackedElement(node)) candidates.push(node);
      for (const descendant of this.querySelectorAllSafe(node, this.blockSelector)) {
        if (this.isInsideOverlay(descendant)) continue;
        if (this.isTrackedElement(descendant)) candidates.push(descendant);
      }
      for (const el of candidates) {
        const ref = this.registerElement(el);
        if (!addedRefs.includes(ref)) addedRefs.push(ref);
      }
    }

    const parentRef = this.findTrackedRef(raw.target);
    const dirtyRefs: Ref[] = parentRef === null ? [] : [parentRef];
    if (dirtyRefs.length === 0 && addedRefs.length === 0 && removedRefs.length === 0) return null;
    return {
      type,
      ...(parentRef === null ? {} : { targetRef: parentRef }),
      ...(addedRefs.length > 0 ? { addedRefs } : {}),
      ...(removedRefs.length > 0 ? { removedRefs } : {}),
      ...(dirtyRefs.length > 0 ? { dirtyRefs } : {}),
    };
  }

  private isInsideOverlay(el: BrowserDomElementLike): boolean {
    if (this.readAttribute(el, OVERLAY_HOST_ATTRIBUTE) !== null || el.id === OVERLAY_HOST_ID) return true;
    if (typeof el.closest === 'function') {
      try {
        return el.closest(`[${OVERLAY_HOST_ATTRIBUTE}]`) !== null;
      } catch {
        return false;
      }
    }
    return false;
  }

  private querySelectorAllSafe(el: BrowserDomElementLike, selector: string): BrowserDomElementLike[] {
    if (typeof el.querySelectorAll !== 'function') return [];
    try {
      const nodes = el.querySelectorAll(selector);
      const out: BrowserDomElementLike[] = [];
      for (const node of toArrayLike(nodes)) {
        if (isElementLike(node)) out.push(node);
      }
      return out;
    } catch {
      return [];
    }
  }

  /** Collects and unregisters every registered element in `root`'s subtree (including `root`). */
  private collectRegisteredSubtree(root: BrowserDomElementLike): Ref[] {
    const refs: Ref[] = [];
    const own = this.refByElement.get(root);
    if (own !== undefined) {
      this.unregisterElement(root, own);
      refs.push(own);
    }
    for (const descendant of this.querySelectorAllSafe(root, this.blockSelector)) {
      const ref = this.refByElement.get(descendant);
      if (ref === undefined || refs.includes(ref)) continue;
      this.unregisterElement(descendant, ref);
      refs.push(ref);
    }
    return refs;
  }

  /** Resolves the tracked block ref owning `node` (the node itself, its closest tracked ancestor, or null). */
  private findTrackedRef(node: unknown): Ref | null {
    let current: unknown = node;
    let depth = 0;
    while (current !== null && current !== undefined && depth < 64) {
      if (isElementLike(current)) {
        const direct = this.refByElement.get(current);
        if (direct !== undefined) return direct;
        if (typeof current.closest === 'function') {
          try {
            const found = current.closest(this.blockSelector);
            if (isElementLike(found)) {
              const ref = this.refByElement.get(found);
              if (ref !== undefined) return ref;
            }
          } catch {
            // Fall through to parent traversal.
          }
        }
        const parent: unknown = current.parentElement;
        if (parent === null || parent === undefined || parent === current) return null;
        current = parent;
        depth += 1;
        continue;
      }
      if (isRecord(current) && 'parentElement' in current) {
        const parent: unknown = current.parentElement;
        if (parent === null || parent === undefined) return null;
        current = parent;
        depth += 1;
        continue;
      }
      return null;
    }
    return null;
  }
}
