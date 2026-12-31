import test from 'node:test';
import assert from 'node:assert/strict';
import { NewtypeRuntime } from '../src/index.js';
import type { SceneCandidate, UiEvent } from '../src/types.js';

type CountMap = Map<string, number>;
interface ObserveProbe {
  digest: CountMap;
  canonical: CountMap;
  fieldJson: CountMap;
}
interface ObserveInternals {
  lastFieldJson: Map<string, string>;
  lastFieldValue: Map<string, unknown>;
}

function bump(map: CountMap, field: string): void {
  map.set(field, (map.get(field) ?? 0) + 1);
}

function makeRuntime(): { rt: NewtypeRuntime; probe: ObserveProbe } {
  const probe: ObserveProbe = { digest: new Map(), canonical: new Map(), fieldJson: new Map() };
  const rt = new NewtypeRuntime({
    observeDigestProbe: {
      onDigest: (field) => bump(probe.digest, field),
      onCanonicalValue: (field) => bump(probe.canonical, field),
      onFieldJson: (field) => bump(probe.fieldJson, field),
    },
  });
  return { rt, probe };
}

function resetProbe(probe: ObserveProbe): void {
  probe.digest.clear();
  probe.canonical.clear();
  probe.fieldJson.clear();
}

function count(map: CountMap, field: string): number {
  return map.get(field) ?? 0;
}

function buildFixture(): { candidates: SceneCandidate[]; events: UiEvent[] } {
  const stamp = Date.now() + 1_000;
  const candidates: SceneCandidate[] = Array.from({ length: 512 }, (_, i) => ({
    id: 'round59-node-' + i,
    kind: i % 2 === 0 ? 'uia.button' : 'uia.text',
    label: 'round59 node ' + i,
    text: 'round59 payload ' + i,
    box: { x: (i % 32) * 80, y: Math.floor(i / 32) * 40, width: 70, height: 24 },
    prior: (i % 9) / 10,
  }));
  const events: UiEvent[] = Array.from({ length: 60 }, (_, i) => ({
    cardId: 'round59-card-' + (i % 6),
    action: 'chip_expand',
    selectedIds: [],
    tsMs: stamp + 3_600_000 + i,
  }));
  return { candidates, events };
}

test('round59 unchanged spatialObjects skips JSON/digest/canonical work in no-sinceRev steady observe', async () => {
  const { rt, probe } = makeRuntime();
  await rt.start();
  const { candidates, events } = buildFixture();
  const hwnd = 0x59a1;
  const now = Date.now() + 500;
  try {
    rt.ingestSceneCandidates(candidates, hwnd);
    rt.ingestUiEvents(events);
    const baseline = rt.observe({ viewMode: 'spotlight' }, now);
    assert.ok(baseline.rev >= 1);
    assert.ok(count(probe.fieldJson, 'spatialObjects') > 0, 'cold baseline must serialize spatialObjects once');
    assert.ok(count(probe.digest, 'spatialObjects') > 0);

    resetProbe(probe);
    const steady = rt.observe({ viewMode: 'spotlight' }, now + 1);
    assert.equal(steady.rev, baseline.rev, 'unchanged spatialObjects must not bump rev');
    assert.equal(count(probe.fieldJson, 'spatialObjects'), 0,
      'unchanged spatialObjects must bypass JSON.stringify fast prefilter');
    assert.equal(count(probe.digest, 'spatialObjects'), 0);
    assert.equal(count(probe.canonical, 'spatialObjects'), 0);
    assert.ok(probe.fieldJson.size > 0, 'the JSON prefilter remains active for smaller fields');

    // Re-ingest identical candidates: only lastSeenTs advances. The fast comparator
    // normalizes it exactly like observeFieldCanonicalValue and keeps revision stable.
    resetProbe(probe);
    rt.ingestSceneCandidates(candidates, hwnd);
    const clockOnly = rt.observe({ viewMode: 'spotlight' }, now + 2);
    assert.equal(clockOnly.rev, baseline.rev, 'lastSeenTs-only change must remain normalized out');
    assert.equal(count(probe.fieldJson, 'spatialObjects'), 0);
    assert.equal(count(probe.digest, 'spatialObjects'), 0);
    assert.equal(count(probe.canonical, 'spatialObjects'), 0);

    const internals = rt as unknown as ObserveInternals;
    await rt.stop();
    assert.equal(internals.lastFieldJson.size, 0);
    assert.equal(internals.lastFieldValue.size, 0, 'resetTransientState clears the new raw field-value cache');
  } finally {
    await rt.stop();
  }
});

test('round59 sinceRev quiet reuses spatial fast path and a real spatial change still bumps once', async () => {
  const { rt, probe } = makeRuntime();
  await rt.start();
  const { candidates, events } = buildFixture();
  const hwnd = 0x59a2;
  const now = Date.now() + 500;
  try {
    rt.ingestSceneCandidates(candidates, hwnd);
    rt.ingestUiEvents(events);
    const baseline = rt.observe({ viewMode: 'full' }, now);
    assert.equal(baseline.spatialObjects?.length, 512);
    const firstDelta = rt.observe({ viewMode: 'full', sinceRev: baseline.rev }, now + 1);
    assert.equal(firstDelta.rev, baseline.rev);
    assert.deepEqual(Object.keys(firstDelta).sort(), ['rev', 'ts', 'viewMode']);

    resetProbe(probe);
    const quiet = rt.observe({ viewMode: 'full', sinceRev: baseline.rev }, now + 2);
    assert.equal(quiet.rev, baseline.rev);
    assert.deepEqual(Object.keys(quiet).sort(), ['rev', 'ts', 'viewMode']);
    assert.equal(count(probe.fieldJson, 'spatialObjects'), 0,
      'sinceRev quiet must not re-stringify unchanged spatialObjects');
    assert.equal(count(probe.digest, 'spatialObjects'), 0);
    assert.equal(count(probe.canonical, 'spatialObjects'), 0);

    // Change only the graph (not sceneCandidates/spotlight): one spatial edit.
    const mutated = candidates.map((candidate, index) => index === 123
      ? { ...candidate, label: 'round59 changed label' }
      : candidate);
    rt.spatialObjects.updateFromCandidates(mutated, Date.now(), hwnd);
    resetProbe(probe);
    const changed = rt.observe({ viewMode: 'full', sinceRev: baseline.rev }, now + 3);
    assert.equal(changed.rev, baseline.rev + 1);
    assert.equal(changed.spatialObjects?.length, 512);
    assert.equal((changed.spatialObjects as Array<{ label: string }>)[123]?.label, 'round59 changed label');
    assert.ok(count(probe.fieldJson, 'spatialObjects') > 0, 'changed field must fall back to ordered JSON check');
    assert.ok(count(probe.digest, 'spatialObjects') > 0, 'changed field must compute canonical digest');
    assert.ok(count(probe.canonical, 'spatialObjects') > 0);

    resetProbe(probe);
    const quietAgain = rt.observe({ viewMode: 'full', sinceRev: changed.rev }, now + 4);
    assert.equal(quietAgain.rev, changed.rev);
    assert.deepEqual(Object.keys(quietAgain).sort(), ['rev', 'ts', 'viewMode']);
    assert.equal(count(probe.fieldJson, 'spatialObjects'), 0);
    assert.equal(count(probe.digest, 'spatialObjects'), 0);
    assert.equal(count(probe.canonical, 'spatialObjects'), 0);
  } finally {
    await rt.stop();
  }
});

test('round59 spatial key-order-only reorder falls back to canonical digest and never bumps rev', async () => {
  const { rt, probe } = makeRuntime();
  await rt.start();
  const { candidates, events } = buildFixture();
  const hwnd = 0x59a3;
  const now = Date.now() + 500;
  const graph = rt.spatialObjects as unknown as {
    listActive(nowTs?: number): readonly Record<string, unknown>[];
  };
  const originalListActive = graph.listActive.bind(graph);
  let reverseKeys = false;
  graph.listActive = (nowTs?: number) => {
    const list = originalListActive(nowTs);
    if (!reverseKeys) return list;
    return list.map((object) => Object.fromEntries(Object.entries(object).reverse()));
  };
  try {
    rt.ingestSceneCandidates(candidates, hwnd);
    rt.ingestUiEvents(events);
    const baseline = rt.observe({ viewMode: 'full' }, now);
    const firstDelta = rt.observe({ viewMode: 'full', sinceRev: baseline.rev }, now + 1);
    assert.equal(firstDelta.rev, baseline.rev);

    reverseKeys = true;
    resetProbe(probe);
    const reordered = rt.observe({ viewMode: 'full', sinceRev: baseline.rev }, now + 2);
    assert.equal(reordered.rev, baseline.rev, 'key-order-only reorder must not bump rev');
    assert.deepEqual(Object.keys(reordered).sort(), ['rev', 'ts', 'viewMode']);
    assert.ok(count(probe.fieldJson, 'spatialObjects') > 0,
      'fast comparator must return false on key-order difference');
    assert.ok(count(probe.digest, 'spatialObjects') > 0, 'fallback canonical digest must run');
    assert.ok(count(probe.canonical, 'spatialObjects') > 0);

    // After the canonical check adopts the reordered snapshot, the next identical
    // reorder is a fast-path hit again (key order unchanged relative to last value).
    resetProbe(probe);
    const reorderedAgain = rt.observe({ viewMode: 'full', sinceRev: baseline.rev }, now + 3);
    assert.equal(reorderedAgain.rev, baseline.rev);
    assert.deepEqual(Object.keys(reorderedAgain).sort(), ['rev', 'ts', 'viewMode']);
    assert.equal(count(probe.fieldJson, 'spatialObjects'), 0);
    assert.equal(count(probe.digest, 'spatialObjects'), 0);
    assert.equal(count(probe.canonical, 'spatialObjects'), 0);
  } finally {
    graph.listActive = originalListActive;
    await rt.stop();
  }
});
