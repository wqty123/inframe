/**
 * Universal HWND lifecycle bus (Issue #156 / Proposal 68B).
 *
 * Normalizes and fans out window focus/move/tab-switch/close lifecycle edges
 * to runtime subsystems, replacing per-subsystem HWND teardown listeners.
 * The bus is deliberately UI-agnostic: it works on HWND integers only and has
 * no app-specific logic.
 *
 * Delivery rules:
 * - Malformed events are rejected without throwing (hwnd must be a positive
 *   safe integer; move bounds must be finite and non-negative).
 * - Content-identical events of the same type are deduplicated. Timestamps are
 *   not part of the fingerprint; one changed bound/title/tab/previous focus
 *   produces a new event. Focus is globally sequenced because only one HWND
 *   can own it at a time.
 * - close delivers to every matching subscriber, then automatically removes
 *   window-scoped subscribers and clears per-window stale dedupe state.
 * - unsubscribe/AbortSignal/once/clear/teardown are leak-free and idempotent.
 */

export const HWND_LIFECYCLE_EVENT_TYPES = ['focus', 'move', 'tab-switch', 'close'] as const;
export type HwndLifecycleEventType = (typeof HWND_LIFECYCLE_EVENT_TYPES)[number];

const HWND_LIFECYCLE_EVENT_TYPE_SET: ReadonlySet<string> = new Set(HWND_LIFECYCLE_EVENT_TYPES);
const MAX_LIFECYCLE_TEXT = 512;

export interface HwndLifecycleRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface HwndLifecycleEventBase {
  readonly hwnd: number;
  readonly tsMs?: number;
}

export interface HwndFocusLifecycleEvent extends HwndLifecycleEventBase {
  readonly type: 'focus';
  /** Previous foreground HWND, when known. */
  readonly previousHwnd?: number;
}

export interface HwndMoveLifecycleEvent extends HwndLifecycleEventBase {
  readonly type: 'move';
  readonly bounds: HwndLifecycleRect;
}

export interface HwndTabSwitchLifecycleEvent extends HwndLifecycleEventBase {
  readonly type: 'tab-switch';
  readonly tabId?: string;
  readonly title?: string;
  /** Opaque live document identity (hash when available, otherwise URI). */
  readonly documentKey?: string;
}

export interface HwndCloseLifecycleEvent extends HwndLifecycleEventBase {
  readonly type: 'close';
  readonly reason?: string;
}

export type HwndLifecycleEvent =
  | HwndFocusLifecycleEvent
  | HwndMoveLifecycleEvent
  | HwndTabSwitchLifecycleEvent
  | HwndCloseLifecycleEvent;

export type HwndLifecycleEventOfType<T extends HwndLifecycleEventType> =
  Extract<HwndLifecycleEvent, { type: T }>;

export type HwndLifecycleListener = (event: HwndLifecycleEvent) => void;
export type HwndLifecycleTypedListener<T extends HwndLifecycleEventType> =
  (event: HwndLifecycleEventOfType<T>) => void;

export interface HwndLifecycleSubscriptionOptions {
  /** Remove the subscription after its first accepted delivery. */
  readonly once?: boolean;
  /** Abort removes the subscription without requiring the caller to unsubscribe. */
  readonly signal?: AbortSignal;
}

export interface HwndLifecycleBusOptions {
  /** Set false only when the producer is known to be edge-exact. Default true. */
  readonly dedupe?: boolean;
  /** Optional observer for listener exceptions; delivery still continues to other listeners. */
  readonly onListenerError?: (error: unknown, event: HwndLifecycleEvent) => void;
}

export interface HwndLifecycleBusStats {
  readonly subscriberCount: number;
  readonly windowSubscriberCount: number;
  readonly acceptedEvents: number;
  readonly deduplicatedEvents: number;
  readonly invalidEvents: number;
  readonly listenerErrors: number;
  readonly closedWindows: number;
  readonly disposed: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function optionalText(value: unknown): { readonly ok: boolean; readonly value?: string } {
  if (value === undefined) return { ok: true };
  if (typeof value !== 'string') return { ok: false };
  const text = value.trim();
  if (text.length === 0) return { ok: true };
  if (text.length > MAX_LIFECYCLE_TEXT) return { ok: false };
  return { ok: true, value: text };
}

/**
 * Validate and canonicalize untrusted lifecycle input. Returns null for any
 * malformed shape; never throws. Optional fields stay omitted when absent.
 */
export function normalizeHwndLifecycleEvent(input: unknown): HwndLifecycleEvent | null {
  if (!isRecord(input)) return null;
  const typeValue = input.type;
  if (typeof typeValue !== 'string' || !HWND_LIFECYCLE_EVENT_TYPE_SET.has(typeValue)) return null;
  const type = typeValue as HwndLifecycleEventType;
  if (!isPositiveSafeInteger(input.hwnd)) return null;

  let tsMs: number | undefined;
  if (input.tsMs !== undefined) {
    if (typeof input.tsMs !== 'number' || !Number.isFinite(input.tsMs) || input.tsMs < 0) return null;
    tsMs = input.tsMs;
  }
  const base = tsMs === undefined ? { hwnd: input.hwnd } : { hwnd: input.hwnd, tsMs };

  if (type === 'focus') {
    const previous = input.previousHwnd;
    if (previous !== undefined && previous !== null && !isPositiveSafeInteger(previous)) return null;
    return Object.freeze({
      ...base,
      type,
      ...(previous === undefined || previous === null ? {} : { previousHwnd: previous }),
    });
  }

  if (type === 'move') {
    const rect = input.bounds ?? input.rect;
    if (!isRecord(rect)) return null;
    const x = finiteNumber(rect.x);
    const y = finiteNumber(rect.y);
    const width = finiteNumber(rect.width);
    const height = finiteNumber(rect.height);
    if (x === null || y === null || width === null || height === null) return null;
    if (width < 0 || height < 0) return null;
    return Object.freeze({
      ...base,
      type,
      bounds: Object.freeze({ x, y, width, height }),
    });
  }

  if (type === 'tab-switch') {
    const tabId = optionalText(input.tabId);
    const title = optionalText(input.title);
    const documentKey = optionalText(input.documentKey);
    if (!tabId.ok || !title.ok || !documentKey.ok) return null;
    return Object.freeze({
      ...base,
      type,
      ...(tabId.value === undefined ? {} : { tabId: tabId.value }),
      ...(title.value === undefined ? {} : { title: title.value }),
      ...(documentKey.value === undefined ? {} : { documentKey: documentKey.value }),
    });
  }

  const reason = optionalText(input.reason);
  if (!reason.ok) return null;
  return Object.freeze({
    ...base,
    type,
    ...(reason.value === undefined ? {} : { reason: reason.value }),
  });
}

/**
 * Dedupe fingerprint for a normalized lifecycle event. Deliberately excludes
 * tsMs so a duplicate delivery with a fresher observation timestamp collapses.
 */
export function hwndLifecycleEventFingerprint(event: HwndLifecycleEvent): string {
  switch (event.type) {
    case 'focus':
      return JSON.stringify([event.type, event.hwnd, event.previousHwnd ?? null]);
    case 'move':
      return JSON.stringify([event.type, event.hwnd, event.bounds.x, event.bounds.y, event.bounds.width, event.bounds.height]);
    case 'tab-switch':
      return JSON.stringify([event.type, event.hwnd, event.documentKey ?? null, event.tabId ?? null, event.title ?? null]);
    case 'close':
      return JSON.stringify([event.type, event.hwnd]);
  }
}

type HwndLifecycleSubscriptionKind = HwndLifecycleEventType | '*';
type HwndLifecycleAnyListener = (event: HwndLifecycleEvent) => void;

interface ListenerRecord {
  readonly listener: HwndLifecycleAnyListener;
  readonly kind: HwndLifecycleSubscriptionKind;
  readonly hwnd: number | undefined;
  readonly once: boolean;
  readonly signal: AbortSignal | undefined;
  onAbort: (() => void) | undefined;
}

const NOOP_UNSUBSCRIBE = (): void => {};

/**
 * In-process deduplicating callback fan-out for HWND lifecycle edges.
 * on()/subscribe() return idempotent unsubscribe functions; subscribeWindow
 * automatically tears down on a delivered close for that HWND.
 */
export class HwndLifecycleBus {
  private readonly records = new Set<ListenerRecord>();
  private readonly lastAcceptedByType = new Map<HwndLifecycleEventType, { readonly hwnd: number; readonly fingerprint: string }>();
  private readonly dedupe: boolean;
  private readonly onListenerError: ((error: unknown, event: HwndLifecycleEvent) => void) | undefined;
  private disposed = false;
  private acceptedEvents = 0;
  private deduplicatedEvents = 0;
  private invalidEvents = 0;
  private listenerErrors = 0;
  private closedWindows = 0;

  constructor(options: HwndLifecycleBusOptions = {}) {
    this.dedupe = options.dedupe !== false;
    this.onListenerError = options.onListenerError;
  }

  get isDisposed(): boolean { return this.disposed; }

  /** Subscribe to one lifecycle event type. Returns an idempotent unsubscribe. */
  subscribe<T extends HwndLifecycleEventType>(
    type: T,
    listener: HwndLifecycleTypedListener<T>,
    options: HwndLifecycleSubscriptionOptions = {},
  ): () => void {
    if (!HWND_LIFECYCLE_EVENT_TYPE_SET.has(type)) throw new TypeError('unknown HWND lifecycle event type: ' + String(type));
    return this.addRecord(type, undefined, listener as HwndLifecycleAnyListener, options);
  }

  /** Alias for subscribe(). */
  on<T extends HwndLifecycleEventType>(
    type: T,
    listener: HwndLifecycleTypedListener<T>,
    options: HwndLifecycleSubscriptionOptions = {},
  ): () => void {
    return this.subscribe(type, listener, options);
  }

  /** Remove all matching subscriptions for one type and listener. */
  off<T extends HwndLifecycleEventType>(type: T, listener: HwndLifecycleTypedListener<T>): boolean {
    let removed = false;
    for (const record of [...this.records]) {
      if (record.kind === type && record.listener === (listener as HwndLifecycleAnyListener)) {
        this.removeRecord(record);
        removed = true;
      }
    }
    return removed;
  }

  once<T extends HwndLifecycleEventType>(
    type: T,
    listener: HwndLifecycleTypedListener<T>,
    options: Omit<HwndLifecycleSubscriptionOptions, 'once'> = {},
  ): () => void {
    return this.subscribe(type, listener, { ...options, once: true });
  }

  onFocus(listener: HwndLifecycleTypedListener<'focus'>, options: HwndLifecycleSubscriptionOptions = {}): () => void {
    return this.subscribe('focus', listener, options);
  }
  onMove(listener: HwndLifecycleTypedListener<'move'>, options: HwndLifecycleSubscriptionOptions = {}): () => void {
    return this.subscribe('move', listener, options);
  }
  onTabSwitch(listener: HwndLifecycleTypedListener<'tab-switch'>, options: HwndLifecycleSubscriptionOptions = {}): () => void {
    return this.subscribe('tab-switch', listener, options);
  }
  onClose(listener: HwndLifecycleTypedListener<'close'>, options: HwndLifecycleSubscriptionOptions = {}): () => void {
    return this.subscribe('close', listener, options);
  }

  /** Subscribe to every lifecycle event regardless of type. */
  subscribeAll(listener: HwndLifecycleListener, options: HwndLifecycleSubscriptionOptions = {}): () => void {
    return this.addRecord('*', undefined, listener, options);
  }

  /** Alias for subscribeAll(). */
  onAll(listener: HwndLifecycleListener, options: HwndLifecycleSubscriptionOptions = {}): () => void {
    return this.subscribeAll(listener, options);
  }

  /** Subscribe to all lifecycle types for one HWND; auto-cleaned on close. */
  subscribeWindow(hwnd: number, listener: HwndLifecycleListener, options: HwndLifecycleSubscriptionOptions = {}): () => void {
    if (!isPositiveSafeInteger(hwnd)) throw new RangeError('HWND must be a positive safe integer');
    return this.addRecord('*', hwnd, listener, options);
  }

  /** Alias for subscribeWindow(). */
  onWindow(hwnd: number, listener: HwndLifecycleListener, options: HwndLifecycleSubscriptionOptions = {}): () => void {
    return this.subscribeWindow(hwnd, listener, options);
  }

  /**
   * Fan out one lifecycle event. Returns true only when the event was valid,
   * not a duplicate, and accepted (even if it had zero listeners).
   */
  emit(event: unknown): boolean;
  emit(type: HwndLifecycleEventType, fields: Record<string, unknown>): boolean;
  emit(typeOrEvent: unknown, fields?: unknown): boolean {
    if (this.disposed) return false;
    const candidate = typeof typeOrEvent === 'string'
      ? { ...(isRecord(fields) ? fields : {}), type: typeOrEvent }
      : typeOrEvent;
    const event = normalizeHwndLifecycleEvent(candidate);
    if (event === null) {
      this.invalidEvents += 1;
      return false;
    }
    if (this.dedupe) {
      const fingerprint = hwndLifecycleEventFingerprint(event);
      const last = this.lastAcceptedByType.get(event.type);
      if (last !== undefined && last.fingerprint === fingerprint) {
        this.deduplicatedEvents += 1;
        return false;
      }
      if (event.type !== 'close') {
        // A new edge for a HWND after its close means the OS handle was reopened/
        // reused: drop the close dedupe entry so a later close cleans it again.
        const lastClose = this.lastAcceptedByType.get('close');
        if (lastClose !== undefined && lastClose.hwnd === event.hwnd) this.lastAcceptedByType.delete('close');
      }
      this.lastAcceptedByType.set(event.type, { hwnd: event.hwnd, fingerprint });
    }
    this.acceptedEvents += 1;
    this.deliver(event);
    if (event.type === 'close') this.cleanupClosedWindow(event.hwnd);
    return true;
  }

  /** Alias for emit(). */
  dispatch(event: unknown): boolean;
  dispatch(type: HwndLifecycleEventType, fields: Record<string, unknown>): boolean;
  dispatch(typeOrEvent: unknown, fields?: unknown): boolean {
    return typeof typeOrEvent === 'string'
      ? this.emit(typeOrEvent as HwndLifecycleEventType, isRecord(fields) ? fields : {})
      : this.emit(typeOrEvent);
  }

  /** Count listeners that would receive a given type (all when omitted). */
  listenerCount(type?: HwndLifecycleEventType): number {
    if (type === undefined) return this.records.size;
    let count = 0;
    for (const record of this.records) {
      if (record.kind === '*' || record.kind === type) count += 1;
    }
    return count;
  }

  /** Count active window-scoped subscriptions (optionally for one HWND). */
  windowSubscriberCount(hwnd?: number): number {
    let count = 0;
    for (const record of this.records) {
      if (record.hwnd !== undefined && (hwnd === undefined || record.hwnd === hwnd)) count += 1;
    }
    return count;
  }

  stats(): HwndLifecycleBusStats {
    let windowSubscribers = 0;
    for (const record of this.records) {
      if (record.hwnd !== undefined) windowSubscribers += 1;
    }
    return {
      subscriberCount: this.records.size,
      windowSubscriberCount: windowSubscribers,
      acceptedEvents: this.acceptedEvents,
      deduplicatedEvents: this.deduplicatedEvents,
      invalidEvents: this.invalidEvents,
      listenerErrors: this.listenerErrors,
      closedWindows: this.closedWindows,
      disposed: this.disposed,
    };
  }

  /** Drop every listener and dedupe state, but keep the bus usable. */
  clear(): void {
    for (const record of [...this.records]) this.removeRecord(record);
    this.lastAcceptedByType.clear();
    this.acceptedEvents = 0;
    this.deduplicatedEvents = 0;
    this.invalidEvents = 0;
    this.listenerErrors = 0;
    this.closedWindows = 0;
  }

  /** Terminal idempotent teardown: all listeners and dedupe state are released. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const record of [...this.records]) this.removeRecord(record);
    this.lastAcceptedByType.clear();
  }

  /** Alias for dispose(). */
  teardown(): void { this.dispose(); }

  private addRecord(
    kind: HwndLifecycleSubscriptionKind,
    hwnd: number | undefined,
    listener: HwndLifecycleAnyListener,
    options: HwndLifecycleSubscriptionOptions,
  ): () => void {
    if (this.disposed || options.signal?.aborted === true) return NOOP_UNSUBSCRIBE;
    const record: ListenerRecord = {
      listener,
      kind,
      hwnd,
      once: options.once === true,
      signal: options.signal,
      onAbort: undefined,
    };
    this.records.add(record);
    if (options.signal !== undefined) {
      const onAbort = (): void => { this.removeRecord(record); };
      record.onAbort = onAbort;
      options.signal.addEventListener('abort', onAbort, { once: true });
    }
    return (): void => { this.removeRecord(record); };
  }

  private removeRecord(record: ListenerRecord): void {
    if (!this.records.delete(record)) return;
    if (record.signal !== undefined && record.onAbort !== undefined) {
      record.signal.removeEventListener('abort', record.onAbort);
    }
    record.onAbort = undefined;
  }

  private deliver(event: HwndLifecycleEvent): void {
    for (const record of [...this.records]) {
      if (!this.records.has(record)) continue;
      if (record.kind !== '*' && record.kind !== event.type) continue;
      if (record.hwnd !== undefined && record.hwnd !== event.hwnd) continue;
      if (record.once) this.removeRecord(record);
      try {
        record.listener(event);
      } catch (error) {
        this.listenerErrors += 1;
        if (this.onListenerError !== undefined) {
          try { this.onListenerError(error, event); } catch { /* observer errors never break delivery */ }
        }
      }
    }
  }

  private cleanupClosedWindow(hwnd: number): void {
    this.closedWindows += 1;
    for (const record of [...this.records]) {
      if (record.hwnd === hwnd) this.removeRecord(record);
    }
    // A re-created HWND may reuse the integer; clear per-window cached edges so
    // a new focus/move/tab-switch is delivered after the previous window closed.
    for (const [type, last] of [...this.lastAcceptedByType]) {
      if (type !== 'close' && last.hwnd === hwnd) this.lastAcceptedByType.delete(type);
    }
  }
}
