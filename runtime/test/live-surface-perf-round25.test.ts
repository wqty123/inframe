import assert from 'node:assert/strict';
import test from 'node:test';
import { performance } from 'node:perf_hooks';
import {
  applyLiveSurfaceState,
  applyLiveSurfaceStateDelta,
  getLiveSurfaceDependencyDiagnostics,
  resetLiveSurfaceDependencyDiagnostics,
  resolveLiveSurfaceDependencies,
} from '../src/live-surface-state.js';
import type { PaintUpsertOp } from '../src/types.js';

function opWith(liveSurface: Record<string, unknown>): PaintUpsertOp {
  return {
    op: 'upsert',
    id: 'live-r25',
    rect: { x: 10, y: 20, width: 400, height: 280 },
    kind: 'diagram',
    content: 'live',
    liveSurface,
    semantics: { role: 'live_surface' },
  } as unknown as PaintUpsertOp;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

test('round25 no-op state event returns the identical op and an undefined delta patch', () => {
  const op = opWith({
    sliders: [
      { id: 'a', min: 0, max: 10, value: 1 },
      { id: 'twice', min: 0, max: 20, value: 2 },
    ],
    nodes: [{ id: 'n1', x: 0.2, y: 0.3 }],
    dependencies: { twice: 'a * 2' },
    links: [{ sliderId: 'a', nodeId: 'n1', axis: 'x' }],
  });
  const update = { id: 'live-r25', type: 'state' as const, params: { a: 4 } };
  const first = applyLiveSurfaceState(op, update);
  assert.notEqual(first, op);
  assert.equal(first.liveSurface?.sliders?.[0]?.value, 4);
  assert.equal(first.liveSurface?.sliders?.[1]?.value, 8, 'derived slider written');
  assert.equal(first.liveSurface?.nodes?.[0]?.x, 0.4, 'linked node follows the slider');

  // The real L1 host repeats params AND nodes on release. Re-delivering the same
  // snapshot is a no-op: no slice is cloned and the identical op object comes back.
  const noopUpdate = {
    id: 'live-r25',
    type: 'state' as const,
    params: { a: 4 },
    nodes: [{ id: 'n1', x: 0.4, y: 0.3 }],
  };
  const frozen = deepFreeze(first);
  assert.equal(applyLiveSurfaceState(frozen, noopUpdate), frozen);
  const delta = applyLiveSurfaceStateDelta(frozen, noopUpdate);
  assert.equal(delta.nextOp, frozen);
  assert.equal(delta.patch, undefined);
  assert.equal(frozen.liveSurface?.sliders?.[0]?.value, 4);

  // Re-delivering the very first snapshot is also a no-op when semantics.parameters
  // already mirrors the initial slider / dependency state.
  const consistent = {
    ...op,
    semantics: { role: 'live_surface', parameters: { a: 1, twice: 2 } },
  } as PaintUpsertOp;
  assert.equal(applyLiveSurfaceState(consistent, { id: 'live-r25', type: 'state' as const, params: { a: 1 } }), consistent);
});

test('round25 lazy copy-on-write shares untouched slices and never mutates the previous op', () => {
  const sliders = [
    { id: 'a', min: 0, max: 10, value: 1 },
    { id: 'b', min: 0, max: 10, value: 2 },
  ];
  const nodes = [
    { id: 'n1', x: 0.1, y: 0.2 },
    { id: 'n2', x: 0.3, y: 0.4 },
  ];
  const op = opWith({ sliders, nodes });
  const changed = applyLiveSurfaceState(op, { id: 'live-r25', type: 'state' as const, params: { a: 5 } });
  assert.notEqual(changed, op);
  assert.notEqual(changed.liveSurface?.sliders, sliders, 'changed slider slice is copied once');
  assert.equal(changed.liveSurface?.sliders?.[0]?.value, 5);
  assert.equal(changed.liveSurface?.sliders?.[1], sliders[1], 'untouched slider object is shared');
  assert.equal(changed.liveSurface?.nodes, nodes, 'untouched node slice is shared');
  assert.equal(sliders[0]?.value, 1, 'input slider array untouched');
  assert.equal(op.liveSurface?.sliders?.[0]?.value, 1, 'input op untouched');
  assert.deepEqual(changed.semantics?.parameters, { a: 5 });
  const changedParams: Readonly<Record<string, number | string | boolean>> | undefined = changed.semantics?.parameters;

  const moved = applyLiveSurfaceState(changed, {
    id: 'live-r25',
    type: 'state' as const,
    nodes: [{ id: 'n2', x: 0.7, y: 0.8 }],
  });
  assert.equal(moved.liveSurface?.sliders, changed.liveSurface?.sliders, 'node-only change reuses slider slice');
  assert.notEqual(moved.liveSurface?.nodes, changed.liveSurface?.nodes, 'changed node slice is copied');
  assert.equal(moved.liveSurface?.nodes?.[0], changed.liveSurface?.nodes?.[0], 'untouched node object is shared');
  assert.equal(changed.liveSurface?.nodes?.[1]?.x, 0.3, 'previous node slice untouched');
  assert.equal(moved.semantics, changed.semantics, 'no parameter change reuses semantics');
  assert.equal(moved.liveSurface?.nodes?.[1]?.x, 0.7);

  const movedParams = applyLiveSurfaceState(moved, { id: 'live-r25', type: 'state' as const, params: { b: 9 } });
  assert.notEqual(movedParams.semantics?.parameters, changedParams, 'changed parameters get a fresh object');
  assert.equal(changedParams?.b, undefined, 'previous parameters object untouched');
  assert.equal(changedParams?.a, 5);
  assert.equal(movedParams.semantics?.parameters?.b, 9);
  assert.equal(movedParams.semantics?.parameters?.a, 5);
  assert.equal(movedParams.liveSurface?.nodes, moved.liveSurface?.nodes, 'param-only change reuses node slice');
  assert.equal(movedParams.liveSurface?.sliders?.[0], moved.liveSurface?.sliders?.[0], 'untouched slider still shared');
});

test('round25 dependency graph cache recompiles when an unfrozen dependencies object mutates in place', () => {
  resetLiveSurfaceDependencyDiagnostics();
  const dependencies: Record<string, string> = { d: 'a + 1', e: 'd + 1' };
  const first = resolveLiveSurfaceDependencies({ a: 2 }, dependencies);
  assert.equal(first.ok, true);
  assert.deepEqual(first.values, { d: 3, e: 4 });
  assert.deepEqual(getLiveSurfaceDependencyDiagnostics(), { compilations: 1, cacheHits: 0, cacheMisses: 1 });

  const second = resolveLiveSurfaceDependencies({ a: 10 }, dependencies);
  assert.deepEqual(second.values, { d: 11, e: 12 });
  let stats = getLiveSurfaceDependencyDiagnostics();
  assert.equal(stats.compilations, 1, 'unchanged dependencies object reuses the compiled graph');
  assert.equal(stats.cacheHits, 1);

  dependencies.d = 'a * 10';
  const third = resolveLiveSurfaceDependencies({ a: 3 }, dependencies);
  assert.equal(third.ok, true);
  assert.deepEqual(third.values, { d: 30, e: 31 });
  stats = getLiveSurfaceDependencyDiagnostics();
  assert.equal(stats.compilations, 2, 'in-place expression mutation recompiles');
  assert.equal(stats.cacheMisses, 2);

  dependencies.extra = 'e + a';
  assert.deepEqual(resolveLiveSurfaceDependencies({ a: 1 }, dependencies).values, { d: 10, e: 11, extra: 12 });
  assert.equal(getLiveSurfaceDependencyDiagnostics().compilations, 3, 'an added key recompiles');

  delete dependencies.extra;
  dependencies.d = 'a * 100';
  const afterDelete = resolveLiveSurfaceDependencies({ a: 2 }, dependencies);
  assert.equal(afterDelete.ok, true);
  assert.equal(afterDelete.values.d, 200);
  assert.equal(afterDelete.values.e, 201);
  assert.equal(getLiveSurfaceDependencyDiagnostics().compilations, 4, 'a removed key recompiles');

  // applyLiveSurfaceState uses the same cache, keyed by spec.dependencies identity.
  const mutable = { d: 'a + 1' };
  const op = opWith({
    sliders: [
      { id: 'a', min: 0, max: 10, value: 1 },
      { id: 'd', min: -1000, max: 1000, value: 2 },
    ],
    dependencies: mutable,
  });
  const update = { id: 'live-r25', type: 'state' as const, params: { a: 2 } };
  assert.equal(applyLiveSurfaceState(op, update).liveSurface?.sliders?.[1]?.value, 3);
  mutable.d = 'a * 5';
  assert.equal(applyLiveSurfaceState(op, update).liveSurface?.sliders?.[1]?.value, 10, 'apply sees the mutated graph');
  mutable.d = 'sin(a)';
  assert.equal(applyLiveSurfaceState(op, update), op, 'a mutated invalid graph rejects the whole update');
});

test('round25 compiled dependency path keeps illegal-syntax, cycle and non-finite guards', () => {
  const rejected = [
    'globalThis.__round25_live_pwned = 1',
    'a.constructor',
    'Math.max(a, 1)',
    'sin(a)',
    'a % 2',
    'a ** 2',
    '(() => 1)()',
    'clamp(a, 1)',
    'min()',
  ];
  for (const expression of rejected) {
    const result = resolveLiveSurfaceDependencies({ a: 2 }, { pwn: expression });
    assert.equal(result.ok, false, expression);
    assert.ok(result.error, expression);
  }
  assert.equal((globalThis as Record<string, unknown>).__round25_live_pwned, undefined);

  for (const expression of ['1e999', '1e308 * 10', 'a / 0', 'max(a, 1e308) * 10']) {
    const result = resolveLiveSurfaceDependencies({ a: 2 }, { value: expression });
    assert.equal(result.ok, false, 'non-finite: ' + expression);
  }
  assert.equal(resolveLiveSurfaceDependencies({ a: 2 }, { missing: 'nope + 1' }).ok, false);

  const cyclic = resolveLiveSurfaceDependencies({ a: 1 }, { x: 'y + 1', y: 'x + 1' });
  assert.equal(cyclic.ok, false);
  assert.match(cyclic.error ?? '', /cycle/i);

  // A cached valid graph that is mutated into a cycle must be recompiled, not reused.
  const mutable: Record<string, string> = { x: 'a + 1' };
  assert.equal(resolveLiveSurfaceDependencies({ a: 1 }, mutable).ok, true);
  mutable.x = 'x + 1';
  const stale = resolveLiveSurfaceDependencies({ a: 1 }, mutable);
  assert.equal(stale.ok, false);
  assert.match(stale.error ?? '', /cycle/i);

  const chain = { b: 'a + 1', c: 'b + 1', d: 'c + 1' };
  assert.equal(resolveLiveSurfaceDependencies({ a: 1 }, chain).ok, true);
  assert.equal(resolveLiveSurfaceDependencies({ a: 1 }, chain, { maxSteps: 2 }).ok, false);
  assert.equal(resolveLiveSurfaceDependencies({ a: 1 }, chain, { maxSteps: 64 }).ok, true);

  const op = opWith({ dependencies: { d: 'a / 0' }, sliders: [{ id: 'a', min: 0, max: 10, value: 1 }] });
  assert.equal(applyLiveSurfaceState(op, { id: 'live-r25', type: 'state' as const, params: { a: 2 } }), op);
});

test('round25 compiled DAG + lazy CoW: 32 chained dependencies x 1,000 slider updates, 100 nodes, 50 links', (t) => {
  resetLiveSurfaceDependencyDiagnostics();
  const sliders: Array<{ id: string; min: number; max: number; value: number }> = [
    { id: 'a', min: 0, max: 1000, value: 0 },
  ];
  for (let i = 0; i < 49; i += 1) sliders.push({ id: 's' + i, min: 0, max: 1, value: 0.5 });
  const nodes = Array.from({ length: 100 }, (_, i) => ({ id: 'n' + i, x: 0.5, y: 0.5 }));
  const links: Array<{ sliderId: string; nodeId: string; axis: 'x' }> = [
    { sliderId: 'a', nodeId: 'n0', axis: 'x' },
  ];
  for (let i = 0; i < 49; i += 1) links.push({ sliderId: 's' + i, nodeId: 'n' + (i + 1), axis: 'x' });
  const dependencies: Record<string, string> = { d0: 'a * 2' };
  for (let i = 1; i < 32; i += 1) dependencies['d' + i] = 'd' + (i - 1) + ' + 1';
  const op = opWith({ sliders, nodes, links, dependencies });

  const run = (): PaintUpsertOp => {
    let current = op;
    for (let tick = 1; tick <= 1000; tick += 1) {
      current = applyLiveSurfaceState(current, { id: 'live-r25', type: 'state' as const, params: { a: tick } });
    }
    return current;
  };
  const started = performance.now();
  const finalOp = run();
  const elapsed = performance.now() - started;
  const replayStarted = performance.now();
  const replayOp = run();
  const replayElapsed = performance.now() - replayStarted;

  assert.equal(finalOp.liveSurface?.sliders?.[0]?.value, 1000);
  assert.equal(finalOp.semantics?.parameters?.d0, 2000);
  assert.equal(finalOp.semantics?.parameters?.d31, 2031, 'the last link of the 32 dependency chain is derived');
  assert.equal(finalOp.liveSurface?.nodes?.[0]?.x, 1, 'the linked node follows the slider');
  assert.equal(finalOp.liveSurface?.nodes?.length, 100);
  assert.equal(finalOp.liveSurface?.links?.length, 50, 'links stay in the original spec shape');
  assert.deepEqual(finalOp, replayOp, 'replaying the 1,000 update sequence is deterministic');

  const stats = getLiveSurfaceDependencyDiagnostics();
  assert.equal(stats.compilations, 1, 'one compiled graph for 2,000 updates');
  assert.equal(stats.cacheHits, 1999);
  assert.equal(stats.cacheMisses, 1);
  t.diagnostic(
    'round25 live-surface 32 deps x 1000 updates (100 nodes/50 links): '
    + elapsed.toFixed(2) + 'ms first run, ' + replayElapsed.toFixed(2) + 'ms replay',
  );
  assert.ok(elapsed < 5000, 'generous CI ceiling; local expectation is <50ms (got ' + elapsed.toFixed(2) + 'ms)');
});
