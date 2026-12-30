import test from 'node:test';
import assert from 'node:assert/strict';
import { NewtypeRuntime } from '../src/bridge.js';
import type { PaintOp, PaintUpsertOp, UiEvent } from '../src/types.js';

const HOST_KEY = 'pdf:sha256:live-doc-91';
const HWND = 4242;

function liveOp(): PaintUpsertOp {
  return {
    op: 'upsert', id: 'live-1',
    rect: { x: 100, y: 120, width: 400, height: 260 },
    kind: 'callout', content: 'live surface',
    anchor: { hwnd: HWND, rect: { x: 40, y: 60, width: 400, height: 260 }, coordinateSpace: 'clientPixels', hostKey: HOST_KEY },
    semantics: { role: 'live_surface' },
    liveSurface: {
      expression: 'a*x+b', xRange: [0, 10],
      sliders: [
        { id: 'a', min: 0, max: 1, step: 0.01, value: 0.5 },
        { id: 'b', min: 0, max: 2, value: 1 },
      ],
      nodes: [{ id: 'n1', x: 0.2, y: 0.3 }, { id: 'n2', x: 0.7, y: 0.6 }],
    },
  };
}

function stateEvent(params: Record<string, number>, nodes: Array<{ id: string; x: number; y: number }>, tsMs = 2_000): UiEvent {
  return {
    cardId: 'live-1',
    action: 'liveSurface.state',
    tsMs,
    data: { event: 'liveSurface.state', id: 'live-1', params, nodes },
  };
}

function dissolvedEvent(dissolved: boolean, tsMs = 3_000): UiEvent {
  return {
    cardId: 'live-1',
    action: 'liveSurface.dissolved',
    tsMs,
    data: { event: 'liveSurface.dissolved', id: 'live-1', dissolved },
  };
}

function entryOp(runtime: NewtypeRuntime) {
  const entry = runtime.spatialLayerFS.status(HOST_KEY, 'main')?.entries.find((item) => item.entryId === 'live-1');
  assert.ok(entry && entry.op.op === 'upsert');
  return entry.op;
}

test('liveSurface.state persists params/nodes into overlay, Spatial LayerFS and native sink', async () => {
  const runtime = new NewtypeRuntime();
  await runtime.start();
  const sent: PaintOp[] = [];
  runtime.setSpatialOverlayListener((op) => { sent.push(op); });
  try {
    runtime.paint(liveOp(), 1_000);
    assert.equal(runtime.overlay.get('live-1')?.liveSurface?.sliders?.[0]?.value, 0.5);
    assert.equal(entryOp(runtime).liveSurface?.sliders?.[0]?.value, 0.5);
    runtime.ingestUiEvents([stateEvent({ a: 0.75, b: 1.5 }, [{ id: 'n1', x: 0.4, y: 0.45 }])]);
    const updated = runtime.overlay.get('live-1');
    assert.ok(updated);
    assert.equal(updated.liveSurface?.sliders?.[0]?.value, 0.75);
    assert.equal(updated.liveSurface?.sliders?.[1]?.value, 1.5);
    assert.deepEqual(updated.liveSurface?.nodes, [{ id: 'n1', x: 0.4, y: 0.45 }, { id: 'n2', x: 0.7, y: 0.6 }]);
    assert.equal(updated.liveSurface?.expression, 'a*x+b', 'spec fields survive');
    assert.equal(updated.semantics?.parameters?.a, 0.75);
    const persisted = entryOp(runtime);
    assert.equal(persisted.liveSurface?.sliders?.[0]?.value, 0.75);
    assert.deepEqual(persisted.liveSurface?.nodes, updated.liveSurface?.nodes);
    await runtime.flushSpatialOverlaySync();
    const pushed = sent.at(-1);
    assert.ok(pushed && pushed.op === 'upsert');
    assert.equal(pushed.liveSurface?.sliders?.[0]?.value, 0.75);
    // Observe's lightweight overlay handle reflects the changed state hash/rev.
    const observed = runtime.observe({}, 2_100);
    const handle = observed.activeOverlays?.find((item) => 'stateHash' in item && item.id === 'live-1');
    assert.ok(handle && 'stateHash' in handle);
    assert.equal(handle.kind, 'callout');
  } finally {
    await runtime.stop();
  }
});

test('liveSurface state/dissolved survive Spatial LayerFS remount and rewind restores prior state', async () => {
  const runtime = new NewtypeRuntime();
  await runtime.start();
  try {
    runtime.paint(liveOp(), 1_000);
    runtime.ingestUiEvents([stateEvent({ a: 0.9 }, [{ id: 'n1', x: 0.6, y: 0.7 }], 2_000)]);
    runtime.ingestUiEvents([dissolvedEvent(true, 3_000)]);
    assert.equal(runtime.overlay.get('live-1')?.liveSurface?.dissolved, true);
    assert.equal(entryOp(runtime).liveSurface?.dissolved, true);

    // Simulate a host remount: clear the in-memory overlay, then replay the persisted workspace.
    runtime.overlay.applyFast({ op: 'clear_all' }, 3_100);
    assert.equal(runtime.overlay.get('live-1'), undefined);
    runtime.mountSpatialWorkspace({ hostKey: HOST_KEY, hwnd: HWND }, 'main', 3_200);
    const remounted = runtime.overlay.get('live-1');
    assert.ok(remounted);
    assert.equal(remounted.liveSurface?.sliders?.[0]?.value, 0.9);
    assert.equal(remounted.liveSurface?.nodes?.[0]?.x, 0.6);
    assert.equal(remounted.liveSurface?.dissolved, true);
    assert.equal(remounted.anchor?.hwnd, HWND);

    // One rewind step returns to the pre-dissolve (state-persisted) live surface.
    assert.equal(runtime.rewindSpatialWorkspace(HOST_KEY, 'main', 1, 3_300), true);
    const rewound = runtime.overlay.get('live-1');
    assert.equal(rewound?.liveSurface?.sliders?.[0]?.value, 0.9);
    assert.equal(rewound?.liveSurface?.dissolved, undefined);
    // And a second rewind returns to the original slider/node values.
    assert.equal(runtime.rewindSpatialWorkspace(HOST_KEY, 'main', 1, 3_400), true);
    const original = runtime.overlay.get('live-1');
    assert.equal(original?.liveSurface?.sliders?.[0]?.value, 0.5);
    assert.equal(original?.liveSurface?.nodes?.[0]?.x, 0.2);
  } finally {
    await runtime.stop();
  }
});

test('resetLiveSurface restores the initial spec and persists the reset; malformed events are ignored', async () => {
  const runtime = new NewtypeRuntime();
  await runtime.start();
  try {
    runtime.paint(liveOp(), 1_000);
    runtime.ingestUiEvents([stateEvent({ a: 0.8 }, [{ id: 'n1', x: 0.55, y: 0.66 }], 2_000)]);
    runtime.ingestUiEvents([dissolvedEvent(true, 3_000)]);
    assert.equal(runtime.resetLiveSurface('live-1', 4_000), true);
    const reset = runtime.overlay.get('live-1');
    assert.equal(reset?.liveSurface?.sliders?.[0]?.value, 0.5);
    assert.equal(reset?.liveSurface?.sliders?.[1]?.value, 1);
    assert.equal(reset?.liveSurface?.nodes?.[0]?.x, 0.2);
    assert.equal(reset?.liveSurface?.dissolved, undefined);
    assert.equal(reset?.semantics?.parameters?.a, 0.5);
    assert.equal(entryOp(runtime).liveSurface?.sliders?.[0]?.value, 0.5);
    assert.equal(runtime.resetLiveSurface('missing', 4_100), false);

    // A malformed event must not corrupt the active live surface.
    runtime.ingestUiEvents([{
      cardId: 'live-1', action: 'liveSurface.state', tsMs: 4_200,
      data: { event: 'liveSurface.state', id: 'live-1', params: { a: 'not-a-number' }, nodes: [{ id: 'n1', x: 0.99 }] },
    } as UiEvent]);
    assert.equal(runtime.overlay.get('live-1')?.liveSurface?.sliders?.[0]?.value, 0.5);
  } finally {
    await runtime.stop();
  }
});