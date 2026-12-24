import test from 'node:test';
import assert from 'node:assert/strict';
import { applyLiveSurfaceState, applyLiveSurfaceDissolved, parseLiveSurfaceEvent } from '../src/live-surface-state.js';
import type { PaintUpsertOp, UiEvent } from '../src/types.js';

function liveOp(): PaintUpsertOp {
  return {
    op: 'upsert', id: 'live-1', rect: { x: 10, y: 20, width: 400, height: 280 }, kind: 'callout', content: 'live',
    liveSurface: {
      expression: 'a*x+b', xRange: [0, 10],
      sliders: [
        { id: 'a', label: 'alpha', min: 0, max: 1, step: 0.01, value: 0.5 },
        { id: 'b', label: 'beta', min: 0, max: 2, value: 1 },
      ],
      nodes: [{ id: 'n1', x: 0.2, y: 0.3, label: 'n1' }, { id: 'n2', x: 0.7, y: 0.6 }],
    },
    semantics: { role: 'live_surface' },
  };
}

test('parseLiveSurfaceEvent reads native data envelope and top-level fallback', () => {
  const fromData = parseLiveSurfaceEvent({
    cardId: 'live-1', action: 'liveSurface.state', tsMs: 1,
    data: { event: 'liveSurface.state', id: 'live-1', params: { a: 0.8 }, nodes: [{ id: 'n1', x: 0.4, y: 0.5 }] },
  });
  assert.deepEqual(fromData, { id: 'live-1', type: 'state', params: { a: 0.8 }, nodes: [{ id: 'n1', x: 0.4, y: 0.5 }] });
  const topLevel = parseLiveSurfaceEvent({
    cardId: 'live-1', action: 'liveSurface.state', event: 'liveSurface.state', params: { b: 1.5 },
    tsMs: 2,
  } as UiEvent);
  assert.deepEqual(topLevel, { id: 'live-1', type: 'state', params: { b: 1.5 } });
  const dissolved = parseLiveSurfaceEvent({
    cardId: 'live-1', action: 'liveSurface.dissolved', data: { event: 'liveSurface.dissolved', id: 'live-1', dissolved: true }, tsMs: 3,
  });
  assert.deepEqual(dissolved, { id: 'live-1', type: 'dissolved', dissolved: true });
  assert.equal(parseLiveSurfaceEvent({ cardId: 'live-1', action: 'other', tsMs: 1 }), undefined);
  assert.equal(parseLiveSurfaceEvent({ cardId: 'live-1', action: 'liveSurface.state', data: { params: {} }, tsMs: 1 }), undefined);
});

test('applyLiveSurfaceState persists slider values and node positions immutably', () => {
  const original = liveOp();
  const updated = applyLiveSurfaceState(original, { id: 'live-1', type: 'state', params: { a: 5, b: 1.25 }, nodes: [{ id: 'n1', x: 0.11, y: 0.22 }] });
  assert.notEqual(updated, original);
  assert.equal(original.liveSurface?.sliders?.[0]?.value, 0.5, 'original untouched');
  assert.equal(updated.liveSurface?.sliders?.[0]?.value, 1, 'slider a clamped to max 1');
  assert.equal(updated.liveSurface?.sliders?.[1]?.value, 1.25);
  assert.deepEqual(updated.liveSurface?.nodes, [{ id: 'n1', x: 0.11, y: 0.22, label: 'n1' }, { id: 'n2', x: 0.7, y: 0.6 }]);
  assert.equal(updated.liveSurface?.expression, 'a*x+b');
  assert.deepEqual(updated.liveSurface?.xRange, [0, 10]);
  assert.equal(updated.semantics?.parameters?.a, 1);
  const noChange = applyLiveSurfaceState(updated, { id: 'live-1', type: 'state', params: { a: 1 } });
  assert.equal(noChange, updated, 'no-op update keeps identity');
});

test('applyLiveSurfaceDissolved sets the persistent render state', () => {
  const original = liveOp();
  const dissolved = applyLiveSurfaceDissolved(original, true);
  assert.notEqual(dissolved, original);
  assert.equal((dissolved.liveSurface as { dissolved?: boolean } | undefined)?.dissolved, true);
  assert.equal((original.liveSurface as { dissolved?: boolean } | undefined)?.dissolved, undefined);
  assert.equal(applyLiveSurfaceDissolved(dissolved, true), dissolved);
  const restored = applyLiveSurfaceDissolved(dissolved, false);
  assert.equal((restored.liveSurface as { dissolved?: boolean } | undefined)?.dissolved, false);
});