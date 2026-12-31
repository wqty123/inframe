import assert from 'node:assert/strict';
import test from 'node:test';
import { NewtypeRuntime } from '../src/bridge.js';
import { Layer1RuntimeConnector } from '../src/layer1-client.js';
import type { HwndLifecycleEvent } from '../src/hwnd-lifecycle-bus.js';
import type { Layer1Rpc, NativeObserveResult } from '../src/native-layer1.js';
import type { PaintUpsertOp, SceneCandidate, WindowLifecycleSnapshot } from '../src/types.js';

function anchoredCard(id: string, hwnd: number, hostKey?: string): PaintUpsertOp {
  return {
    op: 'upsert', id,
    rect: { x: 20, y: 20, width: 200, height: 60 },
    kind: 'callout', content: id,
    anchor: {
      hwnd,
      rect: { x: 10, y: 10, width: 200, height: 60 },
      coordinateSpace: 'clientPixels',
      ...(hostKey !== undefined ? { hostKey } : {}),
    },
  };
}

function candidates(hwnd: number): SceneCandidate[] {
  const prefix = 'w' + hwnd + ':';
  return [
    { id: prefix + 'root', kind: 'uia.Window', label: 'Window ' + hwnd, box: { x: 0, y: 0, width: 800, height: 600 } },
    { id: prefix + 'button', kind: 'uia.Button', label: 'Button ' + hwnd, box: { x: 40, y: 40, width: 120, height: 32 } },
  ];
}

function snapshot(hwnd: number, overrides: Partial<WindowLifecycleSnapshot> = {}): WindowLifecycleSnapshot {
  return {
    hwnd, title: 'Doc A',
    clientX: 10, clientY: 20, clientWidth: 800, clientHeight: 600,
    documentKey: 'doc:a',
    ...overrides,
  };
}

test('bridge reuses one HwndLifecycleBus for snapshot-derived focus, move, and documentKey-associated tab-switch edges', async () => {
  const runtime = new NewtypeRuntime();
  await runtime.start();
  try {
    const bus = runtime.hwndLifecycleBus;
    assert.equal(runtime.hwndLifecycleBus, bus, 'same bus instance is reused');
    const events: HwndLifecycleEvent[] = [];
    const unsubscribe = bus.onAll((event) => events.push(event));

    runtime.ingestForegroundWindow(snapshot(101), 100);
    assert.deepEqual(events, [{ type: 'focus', hwnd: 101, tsMs: 100 }]);
    runtime.ingestForegroundWindow(snapshot(101), 110);
    assert.equal(events.length, 1, 'unchanged snapshot does not duplicate focus/move/tab-switch');

    runtime.ingestForegroundWindow(snapshot(101, { clientX: 12, clientWidth: 820 }), 200);
    assert.deepEqual(events.at(-1), {
      type: 'move', hwnd: 101,
      bounds: { x: 12, y: 20, width: 820, height: 600 },
      tsMs: 200,
    });
    runtime.ingestForegroundWindow(snapshot(101, { clientX: 12, clientWidth: 820 }), 210);
    assert.equal(events.length, 2, 'same bounds are deduplicated by the bus');

    runtime.ingestForegroundWindow(snapshot(101, {
      clientX: 12, clientWidth: 820, title: 'Doc B', documentKey: 'doc:b',
    }), 300);
    assert.deepEqual(events.at(-1), {
      type: 'tab-switch', hwnd: 101, documentKey: 'doc:b', title: 'Doc B', tsMs: 300,
    });

    runtime.ingestForegroundWindow(snapshot(202, {
      title: 'Doc C', documentKey: 'doc:c', clientX: 30, clientWidth: 640,
    }), 400);
    assert.deepEqual(events.at(-1), { type: 'focus', hwnd: 202, previousHwnd: 101, tsMs: 400 });

    // Returning to the old HWND with a different documentKey yields both edges.
    runtime.ingestForegroundWindow(snapshot(101, {
      clientX: 12, clientWidth: 820, title: 'Doc C', documentKey: 'doc:c',
    }), 500);
    assert.deepEqual(events.slice(-2), [
      { type: 'focus', hwnd: 101, previousHwnd: 202, tsMs: 500 },
      { type: 'tab-switch', hwnd: 101, documentKey: 'doc:c', title: 'Doc C', tsMs: 500 },
    ]);

    // Native foreground activity shares the same focus baseline: unchanged HWND is a no-op.
    const beforeActivity = events.length;
    runtime.ingestExternalWindowActivity([{ hwnd: 101, reason: 'foreground_changed', tsMs: 600 }]);
    assert.equal(events.length, beforeActivity, 'foreground_changed for current HWND does not duplicate focus');
    runtime.ingestExternalWindowActivity([{ hwnd: 303, reason: 'foreground_changed', tsMs: 700 }]);
    assert.deepEqual(events.at(-1), { type: 'focus', hwnd: 303, previousHwnd: 101, tsMs: 700 });
    assert.equal(bus.stats().acceptedEvents, events.length);
    unsubscribe();
  } finally {
    await runtime.stop();
  }
});

test('close through the bus performs idempotent anchored-state cleanup and supports reopened HWND cleanup', async () => {
  const runtime = new NewtypeRuntime();
  await runtime.start();
  try {
    const now = 5_000;
    runtime.ingestForegroundWindow(snapshot(11, { documentKey: 'doc:a', title: 'Doc A' }), now - 10);
    runtime.ingestSceneCandidates(candidates(11), 11);
    runtime.paint(anchoredCard('card11', 11, 'doc:a'), now - 5);
    assert.ok(runtime.overlay.get('card11'));
    assert.ok(runtime.spatialLayerFS.status('doc:a', 'main')?.entries.some((entry) => entry.entryId === 'card11'));
    assert.equal(runtime.spatialObjects.listActive(now - 1).some((object) => object.hwnd === 11), true);

    const closed: HwndLifecycleEvent[] = [];
    const offClose = runtime.hwndLifecycleBus.onClose((event) => closed.push(event));
    let windowEvents = 0;
    runtime.hwndLifecycleBus.onWindow(11, () => { windowEvents += 1; });
    assert.equal(runtime.hwndLifecycleBus.windowSubscriberCount(11), 1);

    runtime.ingestExternalWindowActivity([{ hwnd: 11, reason: 'window_closed', tsMs: now }]);
    assert.deepEqual(closed, [{ type: 'close', hwnd: 11, reason: 'window_closed', tsMs: now }]);
    assert.equal(runtime.overlay.get('card11'), undefined);
    assert.equal(runtime.spatialObjects.listActive(now).some((object) => object.hwnd === 11), false);
    assert.equal(runtime.spatialLayerFS.status('doc:a', 'main')?.entries.some((entry) => entry.entryId === 'card11'), false);
    assert.equal(runtime.hwndLifecycleBus.windowSubscriberCount(11), 0, 'window subscription is torn down on close');
    assert.equal(windowEvents, 1, 'window subscriber saw the close edge before teardown');

    // Immediate duplicate close is deduplicated and does not run teardown twice.
    runtime.ingestExternalWindowActivity([{ hwnd: 11, reason: 'window_closed', tsMs: now + 1 }]);
    assert.equal(closed.length, 1);
    assert.equal(runtime.hwndLifecycleBus.stats().closedWindows, 1);

    // Reopen the same OS handle: a fresh lifecycle edge clears close dedupe and allows a second close cleanup.
    runtime.ingestForegroundWindow(snapshot(11, { documentKey: 'doc:reborn', title: 'Reborn' }), now + 10);
    runtime.ingestSceneCandidates(candidates(11), 11);
    runtime.paint(anchoredCard('card11b', 11, 'doc:a'), now + 11);
    assert.ok(runtime.overlay.get('card11b'));
    runtime.ingestExternalWindowActivity([{ hwnd: 11, reason: 'window_closed', tsMs: now + 20 }]);
    assert.equal(closed.length, 2, 'reopened HWND close is delivered again');
    assert.equal(runtime.overlay.get('card11b'), undefined);
    assert.equal(runtime.spatialObjects.listActive(now + 30).some((object) => object.hwnd === 11), false);

    offClose();
  } finally {
    await runtime.stop();
  }
});

test('stop/dispose release the bus and subscribers; restart creates and reuses a fresh subscribed bus', async () => {
  const runtime = new NewtypeRuntime();
  await runtime.start();
  const first = runtime.hwndLifecycleBus;
  let firstFocus = 0;
  let firstClose = 0;
  first.onFocus(() => { firstFocus += 1; });
  first.onClose(() => { firstClose += 1; });
  assert.equal(first.listenerCount('close'), 2, 'internal cleanup close subscription plus caller subscription');
  runtime.ingestForegroundWindow(snapshot(41), 1_000);
  runtime.ingestExternalWindowActivity([{ hwnd: 41, reason: 'window_closed', tsMs: 1_001 }]);
  assert.equal(firstFocus, 1);
  assert.equal(firstClose, 1);

  await runtime.stop();
  assert.equal(first.isDisposed, true);
  assert.equal(first.listenerCount(), 0);
  assert.equal(first.windowSubscriberCount(), 0);
  assert.equal(first.stats().subscriberCount, 0);
  assert.equal(first.stats().disposed, true);

  // Reusing the disposed bus is refused; a fresh start owns a fresh subscribed bus.
  assert.equal(first.emit({ type: 'focus', hwnd: 99 }), false);
  await runtime.start();
  const second = runtime.hwndLifecycleBus;
  assert.notEqual(second, first);
  assert.equal(second.isDisposed, false);
  assert.equal(second.listenerCount('close'), 1, 'fresh bus carries the internal close cleanup subscription');
  let secondFocus = 0;
  second.onFocus(() => { secondFocus += 1; });
  runtime.ingestForegroundWindow(snapshot(51), 2_000);
  assert.equal(secondFocus, 1);

  await runtime.dispose();
  assert.equal(second.isDisposed, true);
  assert.equal(second.listenerCount(), 0);
  assert.equal(second.stats().subscriberCount, 0);
  await runtime.dispose(); // alias/idempotent teardown
  assert.equal(second.isDisposed, true);
});

test('Layer1Client syncOnce publishes foreground WindowInfo focus/move/documentKey tab-switch through the bridge bus', async () => {
  const runtime = new NewtypeRuntime();
  await runtime.start();
  try {
    const foreground = (documentKey: string, clientWidth = 800): NativeObserveResult['foregroundWindow'] => ({
      hwnd: 77, title: 'Observed Doc', className: 'AppWindow', processId: 42,
      clientX: 5, clientY: 6, clientWidth, clientHeight: 400, documentKey,
    });
    let native: NativeObserveResult = {
      tsMs: 111, foregroundWindow: foreground('doc:first'),
      ocrWords: [], uia: [], hotkeyEvents: [], gazeSamples: [], asrWordEvents: [],
    };
    const rpc = {
      observe: async () => native,
      close: () => {},
    } as unknown as Layer1Rpc;
    const events: HwndLifecycleEvent[] = [];
    runtime.hwndLifecycleBus.onAll((event) => events.push(event));
    const connector = new Layer1RuntimeConnector(runtime, rpc);

    await connector.syncOnce(false);
    assert.deepEqual(events, [{ type: 'focus', hwnd: 77, tsMs: 111 }]);

    native = {
      ...native,
      tsMs: 222,
      foregroundWindow: foreground('doc:second', 840),
    };
    await connector.syncOnce(false);
    assert.deepEqual(events.slice(-2), [
      { type: 'move', hwnd: 77, tsMs: 222, bounds: { x: 5, y: 6, width: 840, height: 400 } },
      { type: 'tab-switch', hwnd: 77, documentKey: 'doc:second', title: 'Observed Doc', tsMs: 222 },
    ]);

    await connector.syncOnce(false);
    assert.equal(events.length, 3, 'unchanged foreground snapshot yields no duplicate bus edges');
  } finally {
    await runtime.stop();
  }
});
