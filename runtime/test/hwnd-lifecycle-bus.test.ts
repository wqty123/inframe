import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  HWND_LIFECYCLE_EVENT_TYPES,
  HwndLifecycleBus,
  hwndLifecycleEventFingerprint,
  normalizeHwndLifecycleEvent,
  type HwndCloseLifecycleEvent,
  type HwndFocusLifecycleEvent,
  type HwndLifecycleEvent,
  type HwndMoveLifecycleEvent,
  type HwndTabSwitchLifecycleEvent,
} from '../src/hwnd-lifecycle-bus.js';

function move(hwnd: number, x = 10, y = 20, width = 800, height = 600, tsMs?: number): Record<string, unknown> {
  return { type: 'move', hwnd, bounds: { x, y, width, height }, ...(tsMs === undefined ? {} : { tsMs }) };
}

test('typed focus/move/tab-switch/close subscriptions receive only their event type and normalize payloads', () => {
  const bus = new HwndLifecycleBus();
  const focus: HwndFocusLifecycleEvent[] = [];
  const moves: HwndMoveLifecycleEvent[] = [];
  const tabs: HwndTabSwitchLifecycleEvent[] = [];
  const closes: HwndCloseLifecycleEvent[] = [];
  const all: HwndLifecycleEvent[] = [];

  bus.onFocus((event) => focus.push(event));
  bus.onMove((event) => moves.push(event));
  bus.subscribe('tab-switch', (event) => tabs.push(event));
  bus.onClose((event) => closes.push(event));
  bus.onAll((event) => all.push(event));

  assert.equal(bus.emit({ type: 'focus', hwnd: 10, previousHwnd: 9, tsMs: 1 }), true);
  assert.equal(bus.emit({ type: 'move', hwnd: 10, bounds: { x: 1, y: 2, width: 100, height: 50 }, tsMs: 2 }), true);
  assert.equal(bus.emit('tab-switch', { hwnd: 10, tabId: 'tab-b', title: ' B ', documentKey: ' doc:10 ', tsMs: 3 }), true);
  assert.equal(bus.emit({ type: 'close', hwnd: 10, reason: 'window_closed', tsMs: 4 }), true);

  assert.equal(focus.length, 1);
  assert.equal(focus[0]?.previousHwnd, 9);
  assert.equal(moves.length, 1);
  assert.deepEqual(moves[0]?.bounds, { x: 1, y: 2, width: 100, height: 50 });
  assert.equal(tabs.length, 1);
  assert.equal(tabs[0]?.tabId, 'tab-b');
  assert.equal(tabs[0]?.title, 'B');
  assert.equal(tabs[0]?.documentKey, 'doc:10');
  assert.equal(closes.length, 1);
  assert.equal(closes[0]?.reason, 'window_closed');
  assert.deepEqual(all.map((event) => event.type), ['focus', 'move', 'tab-switch', 'close']);
  assert.equal(Object.isFrozen(focus[0]), true, 'normalized lifecycle events are immutable');
  assert.equal(Object.isFrozen((moves[0] as HwndMoveLifecycleEvent).bounds), true);
  assert.equal(bus.listenerCount('focus'), 2, 'focus listener + wildcard listener');
  assert.equal(bus.listenerCount(), 5);
});

test('window-scoped subscriptions filter by HWND and are auto-removed after a delivered close', () => {
  const bus = new HwndLifecycleBus();
  const for10: string[] = [];
  const globalClose: string[] = [];
  bus.onWindow(10, (event) => for10.push(event.type));
  bus.onClose((event) => globalClose.push(String(event.hwnd)));

  assert.equal(bus.windowSubscriberCount(10), 1);
  assert.equal(bus.windowSubscriberCount(), 1);
  assert.equal(bus.emit({ type: 'focus', hwnd: 11 }), true);
  assert.equal(bus.emit(move(10)), true);
  assert.deepEqual(for10, ['move']);
  assert.equal(bus.emit({ type: 'tab-switch', hwnd: 10, tabId: 'x' }), true);
  assert.deepEqual(for10, ['move', 'tab-switch']);
  assert.equal(bus.emit({ type: 'close', hwnd: 10 }), true);
  assert.deepEqual(for10, ['move', 'tab-switch', 'close']);
  assert.deepEqual(globalClose, ['10']);
  assert.equal(bus.windowSubscriberCount(10), 0, 'window scoped listener is removed after close');
  assert.equal(bus.windowSubscriberCount(), 0);
  assert.equal(bus.listenerCount('close'), 1, 'unscoped close listener survives window cleanup');
  assert.equal(bus.emit({ type: 'close', hwnd: 10 }), false, 'duplicate close is deduplicated');
  assert.equal(bus.emit({ type: 'move', hwnd: 10, bounds: { x: 0, y: 0, width: 1, height: 1 } }), true);
  assert.deepEqual(for10, ['move', 'tab-switch', 'close'], 'closed window scoped subscriber no longer receives events');
});

test('dedupe collapses content-identical events but delivers focus switches, changed geometry and tab changes', () => {
  const bus = new HwndLifecycleBus();
  const seen: string[] = [];
  bus.onFocus((event) => seen.push(String(event.hwnd)));
  bus.onMove((event) => seen.push('move:' + event.bounds.x + 'x' + event.bounds.width));
  bus.onTabSwitch((event) => seen.push('tab:' + String(event.tabId ?? '') + ':' + String(event.title ?? '')));
  bus.onClose((event) => seen.push('close:' + String(event.hwnd)));

  assert.equal(bus.emit({ type: 'focus', hwnd: 1, tsMs: 10 }), true);
  assert.equal(bus.emit({ type: 'focus', hwnd: 1, tsMs: 11 }), false, 'tsMs is excluded from dedupe fingerprint');
  assert.equal(bus.emit({ type: 'focus', hwnd: 1, previousHwnd: 3 }), true, 'changed previous focus is a new edge');
  assert.equal(bus.emit({ type: 'focus', hwnd: 2 }), true);
  assert.equal(bus.emit({ type: 'focus', hwnd: 1 }), true, 'focus is globally sequenced, not per-hwnd suppressed');
  assert.equal(bus.emit(move(1, 0, 0, 100, 100)), true);
  assert.equal(bus.emit(move(1, 0, 0, 100, 100, 20)), false);
  assert.equal(bus.emit(move(1, 0, 0, 101, 100)), true);
  assert.equal(bus.emit({ type: 'tab-switch', hwnd: 1, tabId: 't1', title: 'same', documentKey: 'doc:a' }), true);
  assert.equal(bus.emit({ type: 'tab-switch', hwnd: 1, tabId: 't1', title: 'same', documentKey: 'doc:a', tsMs: 22 }), false);
  assert.equal(bus.emit({ type: 'tab-switch', hwnd: 1, tabId: 't1', title: 'same', documentKey: 'doc:b' }), true, 'changed documentKey is a tab-switch edge');
  assert.equal(bus.emit({ type: 'tab-switch', hwnd: 1, tabId: 't2', title: 'same', documentKey: 'doc:b' }), true);
  assert.equal(bus.emit({ type: 'close', hwnd: 1 }), true);
  assert.equal(bus.emit({ type: 'close', hwnd: 1, tsMs: 30 }), false);

  assert.deepEqual(seen, ['1', '1', '2', '1', 'move:0x100', 'move:0x101', 'tab:t1:same', 'tab:t1:same', 'tab:t2:same', 'close:1']);
  const stats = bus.stats();
  assert.equal(stats.acceptedEvents, 10);
  assert.equal(stats.deduplicatedEvents, 4);
  assert.equal(stats.invalidEvents, 0);
  assert.equal(stats.closedWindows, 1);

  const noDedupe = new HwndLifecycleBus({ dedupe: false });
  let count = 0;
  noDedupe.onFocus(() => { count += 1; });
  assert.equal(noDedupe.emit({ type: 'focus', hwnd: 1 }), true);
  assert.equal(noDedupe.emit({ type: 'focus', hwnd: 1 }), true);
  assert.equal(count, 2);
});

test('a reopened HWND can close again after a fresh lifecycle edge while immediate duplicate closes stay collapsed', () => {
  const bus = new HwndLifecycleBus();
  const closes: number[] = [];
  bus.onClose((event) => closes.push(event.hwnd));

  assert.equal(bus.emit({ type: 'close', hwnd: 31 }), true);
  assert.equal(bus.emit({ type: 'close', hwnd: 31 }), false, 'immediate duplicate close is deduplicated');
  assert.equal(bus.emit({ type: 'focus', hwnd: 31 }), true, 'reopened HWND can publish a fresh focus edge');
  assert.equal(bus.emit({ type: 'close', hwnd: 31 }), true, 'second close after reuse cleans the reopened window');
  assert.deepEqual(closes, [31, 31]);
});

test('malformed inputs are rejected without throwing and without listener delivery', () => {
  const bus = new HwndLifecycleBus();
  let calls = 0;
  bus.onAll(() => { calls += 1; });
  const invalid: unknown[] = [
    null, 42, 'focus', [], {},
    { type: 'focus', hwnd: 0 },
    { type: 'focus', hwnd: -1 },
    { type: 'focus', hwnd: 1.5 },
    { type: 'focus', hwnd: Number.MAX_SAFE_INTEGER + 1 },
    { type: 'focus', hwnd: 2, previousHwnd: -3 },
    { type: 'focus', hwnd: 2, tsMs: -1 },
    { type: 'move', hwnd: 2 },
    { type: 'move', hwnd: 2, bounds: { x: 0, y: 0, width: -1, height: 1 } },
    { type: 'move', hwnd: 2, bounds: { x: Number.NaN, y: 0, width: 1, height: 1 } },
    { type: 'tab-switch', hwnd: 2, tabId: 7 },
    { type: 'tab-switch', hwnd: 2, documentKey: 7 },
    { type: 'close', hwnd: 2, reason: 12 },
    { type: 'bogus', hwnd: 2 },
  ];
  for (const payload of invalid) assert.equal(bus.emit(payload), false, JSON.stringify(payload));
  assert.equal(calls, 0);
  assert.equal(bus.stats().invalidEvents, invalid.length);
  assert.equal(bus.stats().acceptedEvents, 0);
  assert.equal(normalizeHwndLifecycleEvent({ type: 'focus', hwnd: 0 }), null);
  assert.equal(normalizeHwndLifecycleEvent({ type: 'move', hwnd: 2, bounds: { x: 1, y: 2, width: 0, height: 0 } })?.type, 'move');

  const rectAlias = normalizeHwndLifecycleEvent({ type: 'move', hwnd: 79, rect: { x: 1, y: 2, width: 3, height: 4 } });
  assert.deepEqual(rectAlias, { type: 'move', hwnd: 79, bounds: { x: 1, y: 2, width: 3, height: 4 } });
  assert.equal(hwndLifecycleEventFingerprint(rectAlias as HwndLifecycleEvent).includes('79'), true);
  assert.deepEqual([...HWND_LIFECYCLE_EVENT_TYPES], ['focus', 'move', 'tab-switch', 'close']);
});

test('unsubscribe, off, once, AbortSignal and pre-aborted subscriptions are leak-free', () => {
  const bus = new HwndLifecycleBus();
  const counts = { manual: 0, off: 0, once: 0, abort: 0, preAborted: 0 };
  const manual = () => { counts.manual += 1; };
  const unsub = bus.subscribe('focus', manual);
  assert.equal(bus.listenerCount(), 1);
  unsub();
  unsub();
  assert.equal(bus.listenerCount(), 0);
  assert.equal(bus.emit({ type: 'focus', hwnd: 1 }), true);
  assert.equal(counts.manual, 0);

  const offListener = () => { counts.off += 1; };
  bus.onFocus(offListener);
  assert.equal(bus.off('focus', offListener), true);
  assert.equal(bus.off('focus', offListener), false);
  assert.equal(bus.listenerCount(), 0);

  bus.once('move', () => { counts.once += 1; });
  assert.equal(bus.listenerCount('move'), 1);
  assert.equal(bus.emit(move(2, 1, 1, 10, 10)), true);
  assert.equal(bus.listenerCount('move'), 0);
  assert.equal(bus.emit(move(2, 1, 1, 10, 10)), false, 'duplicate after a once subscription is still deduped');
  assert.equal(counts.once, 1);

  const signalListeners = new Set<() => void>();
  const fakeSignal = {
    aborted: false,
    addEventListener(_type: string, listener: () => void) { signalListeners.add(listener); },
    removeEventListener(_type: string, listener: () => void) { signalListeners.delete(listener); },
  } as unknown as AbortSignal;
  bus.onFocus(() => { counts.abort += 1; }, { signal: fakeSignal });
  assert.equal(signalListeners.size, 1);
  assert.equal(bus.listenerCount(), 1);
  for (const listener of [...signalListeners]) listener();
  assert.equal(signalListeners.size, 0, 'abort removes registered listener from the signal');
  assert.equal(bus.listenerCount(), 0);
  assert.equal(bus.emit({ type: 'focus', hwnd: 3 }), true);
  assert.equal(counts.abort, 0);

  const preAborted = { aborted: true, addEventListener() { throw new Error('must not subscribe'); } } as unknown as AbortSignal;
  bus.onClose(() => { counts.preAborted += 1; }, { signal: preAborted });
  assert.equal(bus.listenerCount(), 0);
});

test('unsubscribe removes the abort listener when the manual unsubscriber wins', () => {
  const bus = new HwndLifecycleBus();
  const listeners = new Set<() => void>();
  const signal = {
    aborted: false,
    addEventListener(_type: string, listener: () => void) { listeners.add(listener); },
    removeEventListener(_type: string, listener: () => void) { listeners.delete(listener); },
  } as unknown as AbortSignal;
  let calls = 0;
  const unsub = bus.onTabSwitch(() => { calls += 1; }, { signal });
  assert.equal(listeners.size, 1);
  unsub();
  assert.equal(listeners.size, 0, 'manual unsubscribe detaches the signal callback');
  assert.equal(bus.listenerCount(), 0);
  for (const listener of [...listeners]) listener();
  assert.equal(calls, 0);
});

test('listener errors are isolated, counted, reported and never stop later listeners', () => {
  const bus = new HwndLifecycleBus();
  const seen: string[] = [];
  const errors: string[] = [];
  const throwing = new HwndLifecycleBus({
    onListenerError(error) { errors.push(error instanceof Error ? error.message : String(error)); },
  });
  throwing.onFocus(() => { throw new Error('boom'); });
  throwing.onFocus((event) => seen.push('later:' + String(event.hwnd)));
  throwing.onAll(() => { seen.push('all'); });

  assert.equal(throwing.emit({ type: 'focus', hwnd: 44 }), true);
  assert.deepEqual(seen, ['later:44', 'all']);
  assert.deepEqual(errors, ['boom']);
  assert.equal(throwing.stats().listenerErrors, 1);

  bus.onFocus(() => { throw new Error('ignored'); });
  bus.onFocus((event) => seen.push('second:' + String(event.hwnd)));
  assert.doesNotThrow(() => bus.emit({ type: 'focus', hwnd: 45 }));
  assert.equal(seen.at(-1), 'second:45');
  assert.equal(bus.stats().listenerErrors, 1);
});

test('clear() resets listeners/dedupe/stats but remains usable; teardown/dispose is terminal and idempotent', () => {
  const bus = new HwndLifecycleBus();
  let calls = 0;
  bus.onFocus(() => { calls += 1; });
  bus.onWindow(8, () => { calls += 1; });
  assert.equal(bus.emit({ type: 'focus', hwnd: 8 }), true);
  assert.equal(bus.emit({ type: 'focus', hwnd: 8 }), false);
  assert.equal(bus.stats().deduplicatedEvents, 1);

  bus.clear();
  assert.equal(bus.listenerCount(), 0);
  assert.equal(bus.windowSubscriberCount(), 0);
  assert.equal(bus.stats().acceptedEvents, 0);
  assert.equal(bus.stats().deduplicatedEvents, 0);
  assert.equal(bus.emit({ type: 'focus', hwnd: 8 }), true, 'clear resets dedupe state');
  assert.equal(calls, 2, 'clear removes listeners without invoking them');

  bus.onFocus(() => { calls += 1; });
  bus.onWindow(8, () => { calls += 100; });
  assert.equal(bus.listenerCount(), 2);
  bus.teardown();
  assert.equal(bus.isDisposed, true);
  assert.equal(bus.stats().disposed, true);
  assert.equal(bus.listenerCount(), 0);
  assert.equal(bus.windowSubscriberCount(), 0);
  const before = calls;
  assert.equal(bus.emit({ type: 'focus', hwnd: 8 }), false);
  bus.dispose();
  const noop = bus.subscribe('focus', () => { calls += 1000; });
  noop();
  assert.equal(bus.listenerCount(), 0);
  assert.equal(calls, before);
  assert.equal(bus.emit({ type: 'close', hwnd: 8 }), false);
});
