import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyLiveSurfaceState,
  applyLiveSurfaceStateDelta,
  applyLiveSurfaceStatePatch,
  resolveLiveSurfaceDependencies,
} from '../src/live-surface-state.js';
import type { PaintUpsertOp } from '../src/types.js';

function opWith(liveSurface: Record<string, unknown>): PaintUpsertOp {
  return {
    op: 'upsert',
    id: 'live-dag',
    rect: { x: 10, y: 20, width: 400, height: 280 },
    kind: 'diagram',
    content: 'live',
    liveSurface,
    semantics: { role: 'live_surface' },
  } as unknown as PaintUpsertOp;
}

function sliderValue(op: PaintUpsertOp, id: string): number | undefined {
  return op.liveSurface?.sliders?.find((slider) => slider.id === id)?.value;
}

test('safe dependency DAG evaluates arithmetic, min/max, clamp and p.<name> refs', () => {
  const op = opWith({
    expression: 'capped * x',
    sliders: [
      { id: 'a', min: 0, max: 10, value: 2 },
      { id: 'b', min: 0, max: 5, value: 1 },
      { id: 'sum', min: 0, max: 20, value: 11 },
      { id: 'capped', min: 0, max: 10, value: 99 },
    ],
    dependencies: {
      // Deliberately not topologically ordered: recursive memoised resolution handles it.
      capped: 'clamp(sum * 2, 0, 10)',
      after: 'capped + 1',
      sum: 'a + b',
      lower: 'min(a, b)',
      upper: 'max(a, b)',
      half: '(a - b) / 2',
      neg: '-a + +b',
      qual: 'p.a * p.b',
    },
  });

  const next = applyLiveSurfaceState(op, { id: 'live-dag', type: 'state' as const, params: { a: 4 } });

  assert.notEqual(next, op);
  assert.equal(sliderValue(next, 'a'), 4, 'explicit param applied and clamped');
  assert.equal(sliderValue(next, 'sum'), 5, 'derived slider written');
  assert.equal(sliderValue(next, 'capped'), 10, 'derived slider clamped to declared range');
  assert.equal(next.semantics?.parameters?.sum, 5);
  assert.equal(next.semantics?.parameters?.capped, 10);
  assert.equal(next.semantics?.parameters?.after, 11, 'dependents read the clamped derived value');
  assert.equal(next.semantics?.parameters?.lower, 1);
  assert.equal(next.semantics?.parameters?.upper, 4);
  assert.equal(next.semantics?.parameters?.half, 1.5);
  assert.equal(next.semantics?.parameters?.neg, -3);
  assert.equal(next.semantics?.parameters?.qual, 4);
  // Inputs never mutate and the DAG stays attached for remount/rewind.
  assert.equal(sliderValue(op, 'a'), 2);
  assert.deepEqual((next.liveSurface as { dependencies?: unknown } | undefined)?.dependencies, (op.liveSurface as { dependencies?: unknown } | undefined)?.dependencies);
  const noop = applyLiveSurfaceState(next, { id: 'live-dag', type: 'state' as const, params: { a: 4 } });
  assert.equal(noop, next, 'recomputed derived values are stable/no-op on repeat');
});

test('dependency parser rejects dynamic-code escapes and non-whitelisted syntax', () => {
  const inputs = { a: 2 };
  const rejected = [
    'globalThis.__live_dag_pwned = 1',
    'a.constructor',
    'Math.max(a, 1)',
    'sin(a)',
    'a ^ 2',
    'a % 2',
    'a ** 2',
    'a; a',
    '(() => 1)()',
    'clamp(a, 1)',
    'min()',
    'while (true) {}',
  ];
  for (const expression of rejected) {
    const result = resolveLiveSurfaceDependencies(inputs, { pwn: expression });
    assert.equal(result.ok, false, 'rejected: ' + expression);
    assert.ok(result.error, 'has error text for: ' + expression);
  }
  assert.equal((globalThis as Record<string, unknown>).__live_dag_pwned, undefined);
  assert.equal(resolveLiveSurfaceDependencies(inputs, { pwn: 'a / 0' }).ok, false);
  assert.equal(resolveLiveSurfaceDependencies(inputs, { pwn: 'missing + 1' }).ok, false);
  assert.equal(resolveLiveSurfaceDependencies(inputs, { pwn: 42 as unknown as string }).ok, false);

  const op = opWith({ sliders: [{ id: 'a', min: 0, max: 10, value: 1 }], dependencies: { pwn: 'sin(a)' } });
  assert.equal(applyLiveSurfaceState(op, { id: 'live-dag', type: 'state' as const, params: { a: 3 } }), op);
});

test('dependency cycles are rejected (self, pair, three-node) without partial updates', () => {
  const inputs = { a: 1, b: 2, c: 3 };
  const cycleCases: ReadonlyArray<Record<string, string>> = [
    { a: 'a + 1' },
    { a: 'b + 1', b: 'a + 1' },
    { a: 'b + 1', b: 'c + 1', c: 'a + 1' },
  ];
  for (const dependencies of cycleCases) {
    const result = resolveLiveSurfaceDependencies(inputs, dependencies);
    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /cycle/i);
    assert.deepEqual(result.values, {});
  }
  const op = opWith({
    sliders: [{ id: 'a', min: 0, max: 10, value: 1 }, { id: 'b', min: 0, max: 10, value: 2 }],
    dependencies: { a: 'b + 1', b: 'a + 1' },
  });
  const update = { id: 'live-dag', type: 'state' as const, params: { a: 5 } };
  assert.equal(applyLiveSurfaceState(op, update), op, 'cycle rejects the whole state update');
  assert.equal(applyLiveSurfaceStateDelta(op, update).nextOp, op);
  assert.equal(applyLiveSurfaceStateDelta(op, update).patch, undefined);
});

test('dependency step bound rejects oversized evaluation and is configurable', () => {
  const inputs = { a: 1 };
  const dependencies = { b: 'a + 1', c: 'b + 1', d: 'c + 1' };
  const ok = resolveLiveSurfaceDependencies(inputs, dependencies);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.values, { b: 2, c: 3, d: 4 });
  const limited = resolveLiveSurfaceDependencies(inputs, dependencies, { maxSteps: 2 });
  assert.equal(limited.ok, false);
  assert.match(limited.error ?? '', /step limit/i);

  const op = opWith({ dependencies });
  const update = { id: 'live-dag', type: 'state' as const, params: { a: 1 } };
  assert.equal(applyLiveSurfaceState(op, update, { maxDependencySteps: 2 }), op);
  const applied = applyLiveSurfaceState(op, update, { maxDependencySteps: 64 });
  assert.equal(applied.semantics?.parameters?.d, 4);
  assert.equal(applied.semantics?.parameters?.c, 3);
});

test('bidirectional node-slider links move both ways and a changed node wins over stale params', () => {
  const op = opWith({
    sliders: [
      { id: 'a', min: 0, max: 10, value: 5 },
      { id: 'b', min: 0, max: 1, value: 0.25 },
    ],
    nodes: [{ id: 'n1', x: 0.5, y: 0.25, label: 'peak' }],
    links: [
      { sliderId: 'a', nodeId: 'n1', axis: 'x' },
      { sliderId: 'b', nodeId: 'n1', axis: 'y' },
    ],
  });

  // Slider -> node.
  const fromSlider = applyLiveSurfaceState(op, { id: 'live-dag', type: 'state' as const, params: { a: 8 } });
  assert.equal(fromSlider.liveSurface?.nodes?.[0]?.x, 0.8);
  assert.equal(fromSlider.liveSurface?.nodes?.[0]?.y, 0.25);
  assert.equal(fromSlider.liveSurface?.nodes?.[0]?.label, 'peak');

  // Node -> slider.
  const fromNode = applyLiveSurfaceState(op, {
    id: 'live-dag', type: 'state' as const, nodes: [{ id: 'n1', x: 0.3, y: 0.75 }],
  });
  assert.equal(sliderValue(fromNode, 'a'), 3);
  assert.equal(sliderValue(fromNode, 'b'), 0.75);
  assert.equal(fromNode.semantics?.parameters?.a, 3);
  assert.equal(fromNode.semantics?.parameters?.b, 0.75);
  assert.equal(fromNode.liveSurface?.nodes?.[0]?.label, 'peak');
  assert.equal(op.liveSurface?.nodes?.[0]?.x, 0.5, 'original untouched');

  // The real L1 host reports both a params snapshot and nodes on release. The moved
  // node must win over the stale a=8 param (otherwise a drag would snap back).
  const both = applyLiveSurfaceState(op, {
    id: 'live-dag',
    type: 'state' as const,
    params: { a: 8, b: 0.25 },
    nodes: [{ id: 'n1', x: 0.3, y: 0.75 }],
  });
  assert.equal(sliderValue(both, 'a'), 3);
  assert.equal(sliderValue(both, 'b'), 0.75);
  assert.equal(both.liveSurface?.nodes?.[0]?.x, 0.3);
  assert.equal(both.liveSurface?.nodes?.[0]?.y, 0.75);

  // Inverted links reverse the min..max -> 0..1 mapping.
  const inverted = opWith({
    sliders: [{ id: 'b', min: 0, max: 1, value: 0.25 }],
    nodes: [{ id: 'n1', x: 0.5, y: 0.25 }],
    links: [{ sliderId: 'b', nodeId: 'n1', axis: 'y', invert: true }],
  });
  const invertedSlider = applyLiveSurfaceState(inverted, { id: 'live-dag', type: 'state' as const, params: { b: 0.6 } });
  assert.equal(invertedSlider.liveSurface?.nodes?.[0]?.y, 0.4);
  const invertedNode = applyLiveSurfaceState(inverted, { id: 'live-dag', type: 'state' as const, nodes: [{ id: 'n1', x: 0.5, y: 0.4 }] });
  assert.equal(sliderValue(invertedNode, 'b'), 0.6);
});

test('allowDynamicNodes accepts newly added nodes; the default ignores them', () => {
  const op = opWith({ sliders: [{ id: 'a', min: 0, max: 10, value: 1 }], nodes: [{ id: 'n1', x: 0.1, y: 0.2 }] });
  const update = { id: 'live-dag', type: 'state' as const, nodes: [{ id: 'n2', x: 0.6, y: 0.7 }] };
  assert.equal(applyLiveSurfaceState(op, update), op, 'default keeps ignoring unknown node ids');
  const next = applyLiveSurfaceState(op, update, { allowDynamicNodes: true });
  assert.notEqual(next, op);
  assert.deepEqual(next.liveSurface?.nodes, [
    { id: 'n1', x: 0.1, y: 0.2 },
    { id: 'n2', x: 0.6, y: 0.7 },
  ]);
  assert.deepEqual(op.liveSurface?.nodes, [{ id: 'n1', x: 0.1, y: 0.2 }], 'original untouched');

  // The spec itself can opt in as well (the explicit option remains the override).
  const specOptIn = opWith({ sliders: [{ id: 'a', min: 0, max: 10, value: 1 }], nodes: [{ id: 'n1', x: 0.1, y: 0.2 }], allowDynamicNodes: true });
  const specNext = applyLiveSurfaceState(specOptIn, update);
  assert.deepEqual(specNext.liveSurface?.nodes?.map((node) => node.id), ['n1', 'n2']);
  assert.equal(applyLiveSurfaceState(specOptIn, update, { allowDynamicNodes: false }), specOptIn);

  // A dynamic node can be linked to a slider too.
  const linked = opWith({
    sliders: [{ id: 'a', min: 0, max: 10, value: 1 }],
    nodes: [{ id: 'n1', x: 0.1, y: 0.2 }],
    links: [{ sliderId: 'a', nodeId: 'n2', axis: 'x' }],
  });
  const moved = applyLiveSurfaceState(linked, update, { allowDynamicNodes: true });
  assert.equal(moved.liveSurface?.nodes?.[1]?.x, 0.6);
  assert.equal(sliderValue(moved, 'a'), 6);
  assert.equal(moved.semantics?.parameters?.a, 6);

  // Dynamic nodes also work when the spec had no nodes array at all.
  const emptyNodes = opWith({ sliders: [{ id: 'a', min: 0, max: 10, value: 1 }] });
  const first = applyLiveSurfaceState(emptyNodes, update, { allowDynamicNodes: true });
  assert.deepEqual(first.liveSurface?.nodes, [{ id: 'n2', x: 0.6, y: 0.7 }]);
});

test('incremental delta API returns only changed slices and reconstructs the next op', () => {
  const op = opWith({
    expression: 'capped * x',
    sliders: [
      { id: 'a', min: 0, max: 10, value: 5 },
      { id: 'b', min: 0, max: 1, value: 0.25 },
    ],
    nodes: [{ id: 'n1', x: 0.5, y: 0.25, label: 'peak' }],
    links: [
      { sliderId: 'a', nodeId: 'n1', axis: 'x' },
      { sliderId: 'b', nodeId: 'n1', axis: 'y' },
    ],
    dependencies: { twice: 'a * 2', capped: 'clamp(twice, 0, 8)' },
  });
  const update = { id: 'live-dag', type: 'state' as const, params: { a: 7 } };
  const delta = applyLiveSurfaceStateDelta(op, update);
  const expected = applyLiveSurfaceState(op, update);

  assert.deepEqual(delta.nextOp, expected);
  assert.ok(delta.patch, 'patch present when state changed');
  assert.deepEqual(delta.patch.sliders, [{ id: 'a', value: 7 }], 'only the changed slider is included');
  assert.deepEqual(delta.patch.nodes, [{ id: 'n1', x: 0.7, y: 0.25 }]);
  assert.deepEqual(delta.patch.parameters, { a: 7, twice: 14, capped: 8 });
  assert.equal(delta.patch.role, undefined, 'existing semantics role is not re-sent');
  assert.equal('content' in delta.patch, false);
  assert.equal('rect' in delta.patch, false);
  assert.ok(JSON.stringify(delta.patch).length < JSON.stringify(delta.nextOp).length, 'patch is smaller than the full op');
  assert.deepEqual(applyLiveSurfaceStatePatch(op, delta.patch), delta.nextOp, 'patch re-applies to the exact next state');

  const noop = applyLiveSurfaceStateDelta(delta.nextOp, update);
  assert.equal(noop.nextOp, delta.nextOp);
  assert.equal(noop.patch, undefined);

  const nodeUpdate = { id: 'live-dag', type: 'state' as const, nodes: [{ id: 'n1', x: 0.3, y: 0.25 }] };
  const nodeDelta = applyLiveSurfaceStateDelta(op, nodeUpdate);
  assert.deepEqual(nodeDelta.patch?.sliders, [{ id: 'a', value: 3 }]);
  assert.deepEqual(nodeDelta.patch?.parameters, { a: 3, twice: 6, capped: 6 });
  assert.deepEqual(applyLiveSurfaceStatePatch(op, nodeDelta.patch!), nodeDelta.nextOp);

  const dynamic = applyLiveSurfaceStateDelta(op, { id: 'live-dag', type: 'state' as const, nodes: [{ id: 'n9', x: 0.4, y: 0.6 }] }, { allowDynamicNodes: true });
  assert.deepEqual(dynamic.patch?.nodes?.map((node) => node.id), ['n9']);
  assert.deepEqual(applyLiveSurfaceStatePatch(op, dynamic.patch!), dynamic.nextOp);
});
