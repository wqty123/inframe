import test from 'node:test';
import assert from 'node:assert/strict';
import { InframeRuntime, startInframeMcpHttpServer } from '../src/index.js';
import type { LocalSlaObservation } from '../src/index.js';
import type { ExternalWindowActivity, SceneCandidate, UiEvent } from '../src/types.js';

type Counter = Map<string, number>;
interface ObserveInternals {
  fieldRevs: Map<string, number>;
  fieldDigests: Map<string, number>;
  lastFieldJson: Map<string, string>;
}

function count(map: Counter, field: string): void {
  map.set(field, (map.get(field) ?? 0) + 1);
}

function nonOverlayTotal(map: Counter): number {
  let total = 0;
  for (const [field, n] of map) if (field !== 'activeOverlays') total += n;
  return total;
}

function makeRuntime(): {
  rt: InframeRuntime;
  digest: Counter;
  canonical: Counter;
  internals: ObserveInternals;
} {
  const digest: Counter = new Map();
  const canonical: Counter = new Map();
  const rt = new InframeRuntime({
    observeDigestProbe: {
      onDigest: (field) => count(digest, field),
      onCanonicalValue: (field) => count(canonical, field),
    },
  });
  return { rt, digest, canonical, internals: rt as unknown as ObserveInternals };
}

function largeFixture(): { candidates: SceneCandidate[]; events: UiEvent[]; now: number } {
  const candidates: SceneCandidate[] = Array.from({ length: 512 }, (_, i) => ({
    id: 'round55-node-' + i,
    kind: i % 2 === 0 ? 'uia.button' : 'uia.text',
    label: 'round55 node ' + i,
    text: 'round55 payload text ' + i,
    box: { x: (i % 32) * 80, y: Math.floor(i / 32) * 40, width: 70, height: 24 },
    prior: (i % 10) / 10,
  }));
  const stamp = Date.now();
  const events: UiEvent[] = Array.from({ length: 60 }, (_, i) => ({
    cardId: 'round55-card-' + (i % 6),
    action: 'chip_expand',
    selectedIds: [],
    tsMs: stamp - 15_000 + i,
  }));
  return { candidates, events, now: stamp + 100 };
}

function parseSseJson(text: string): any {
  const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
  assert.ok(dataLine, 'missing SSE data line in ' + text.slice(0, 200));
  return JSON.parse(dataLine.slice('data: '.length));
}

async function callObserve(url: string): Promise<any> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'inframe.observe', arguments: { viewMode: 'spotlight' } },
    }),
  });
  const text = await res.text();
  assert.equal(res.status, 200, text.slice(0, 300));
  const json = parseSseJson(text);
  assert.equal(json.error, undefined, JSON.stringify(json.error));
  assert.equal(json.result?.isError, undefined, JSON.stringify(json.result).slice(0, 300));
  return json.result?.structuredContent;
}

test('round55 observe JSON prefilter skips unchanged 512-object payload work and preserves revision semantics', async () => {
  const { rt, digest, canonical, internals } = makeRuntime();
  await rt.start();
  const { candidates, events, now } = largeFixture();
  try {
    const hwnd = 0x55aa;
    rt.ingestSceneCandidates(candidates, hwnd);
    rt.ingestUiEvents(events);
    assert.equal(rt.spatialObjects.listActive(now).length, 512);

    // Cold baseline hashes all fields once.
    const baseline = rt.observe({ viewMode: 'spotlight' }, now);
    assert.ok(baseline.rev >= 1);
    assert.equal(baseline.uiEvents?.length, 60);
    assert.ok((digest.get('spatialObjects') ?? 0) > 0, 'cold baseline must compute canonical work');
    assert.ok((digest.get('spotlight') ?? 0) > 0);

    // Consecutive no-sinceRev spotlight observes with only wall-clock advances.
    digest.clear();
    canonical.clear();
    const second = rt.observe({ viewMode: 'spotlight' }, now + 1);
    assert.equal(second.rev, baseline.rev, 'volatile timestamps must not bump stateRev');
    assert.equal(nonOverlayTotal(digest), 0, 'unchanged fields must not call canonical digest');
    assert.equal(canonical.size, 0, 'unchanged fields must not allocate canonical copies');

    // First sinceRev observe reconciles the lazily stored raw snapshot; still unchanged.
    digest.clear();
    canonical.clear();
    const sinceRevQuiet = rt.observe({ viewMode: 'spotlight', sinceRev: baseline.rev }, now + 2);
    assert.equal(sinceRevQuiet.rev, baseline.rev);
    assert.deepEqual(Object.keys(sinceRevQuiet).sort(), ['rev', 'ts', 'viewMode']);
    assert.equal(nonOverlayTotal(digest), 0, 'sinceRev reconciliation also uses JSON prefilter');
    assert.equal(canonical.size, 0);

    // Wall-clock changes remain normalized when a delta subscriber is active.
    const revsBefore = new Map(internals.fieldRevs);
    digest.clear();
    canonical.clear();
    rt.ingestUiEvents([{ cardId: 'round55-late', action: 'chip_expand', selectedIds: [], tsMs: now + 2 }]);
    const afterUi = rt.observe({ viewMode: 'spotlight', sinceRev: baseline.rev }, now + 3);
    assert.equal(afterUi.rev, baseline.rev + 1, 'one real uiEvents change bumps stateRev once');
    assert.equal(afterUi.uiEvents?.length, 61);
    assert.equal(internals.fieldRevs.get('uiEvents'), afterUi.rev);
    for (const [field, rev] of revsBefore) {
      if (field !== 'uiEvents') assert.equal(internals.fieldRevs.get(field), rev, 'unrelated field rev changed: ' + field);
    }
    assert.equal(nonOverlayTotal(digest), 1, 'only uiEvents may fall back to canonical digest');
    assert.ok((digest.get('uiEvents') ?? 0) > 0);
    assert.equal(canonical.size, 1);

    digest.clear();
    canonical.clear();
    const afterUiQuiet = rt.observe({ viewMode: 'spotlight', sinceRev: afterUi.rev }, now + 4);
    assert.equal(afterUiQuiet.rev, afterUi.rev);
    assert.deepEqual(Object.keys(afterUiQuiet).sort(), ['rev', 'ts', 'viewMode']);
    assert.equal(nonOverlayTotal(digest), 0);
    assert.equal(canonical.size, 0);

    // Re-ingesting identical candidates advances only lastSeenTs (volatile) and must not bump rev.
    digest.clear();
    canonical.clear();
    rt.ingestSceneCandidates(candidates, hwnd);
    const afterReingest = rt.observe({ viewMode: 'spotlight', sinceRev: afterUi.rev }, now + 5);
    assert.equal(afterReingest.rev, afterUi.rev, 'spatial lastSeenTs is normalized out');
    assert.deepEqual(Object.keys(afterReingest).sort(), ['rev', 'ts', 'viewMode']);
    assert.equal(nonOverlayTotal(digest), 0);
    assert.equal(canonical.size, 0);

    // Same externalWindowActivity content but reordered object keys: JSON text differs,
    // so the canonical digest fallback runs and proves it unchanged (stateRev stays put).
    const activityA: ExternalWindowActivity = { hwnd: 0x55bb, reason: 'round55 reorder', tsMs: now + 6 };
    digest.clear();
    canonical.clear();
    rt.ingestExternalWindowActivity([activityA]);
    const withActivity = rt.observe({ viewMode: 'spotlight', sinceRev: afterUi.rev }, now + 6);
    assert.equal(withActivity.rev, afterUi.rev + 1);
    assert.equal(withActivity.externalWindowActivity?.length, 1);
    assert.ok((digest.get('externalWindowActivity') ?? 0) > 0);

    digest.clear();
    canonical.clear();
    const activityB: ExternalWindowActivity = { tsMs: now + 6, reason: 'round55 reorder', hwnd: 0x55bb };
    rt.ingestExternalWindowActivity([activityB]);
    const reordered = rt.observe({ viewMode: 'spotlight', sinceRev: withActivity.rev }, now + 7);
    assert.equal(reordered.rev, withActivity.rev, 'key-only reorder must not bump stateRev');
    assert.deepEqual(Object.keys(reordered).sort(), ['rev', 'ts', 'viewMode']);
    assert.ok((digest.get('externalWindowActivity') ?? 0) > 0, 'key reorder falls back to canonical digest');
    assert.ok((canonical.get('externalWindowActivity') ?? 0) > 0);

    await rt.stop();
    assert.equal(internals.fieldDigests.size, 0);
    assert.equal(internals.lastFieldJson.size, 0, 'resetTransientState clears the JSON prefilter cache');
  } finally {
    await rt.stop();
  }
});

test('round55 INFRAME_OBSERVE_PROFILE attaches stage timings to the existing SLA sample only', async () => {
  const previous = process.env.INFRAME_OBSERVE_PROFILE;
  process.env.INFRAME_OBSERVE_PROFILE = '1';
  const rt = new InframeRuntime();
  let handle: Awaited<ReturnType<typeof startInframeMcpHttpServer>> | undefined;
  try {
    await rt.start();
    const observations: LocalSlaObservation[] = [];
    handle = await startInframeMcpHttpServer(rt, {
      onLocalSlaObservation: (observation) => observations.push(observation),
    });
    await callObserve(handle.url);
    assert.equal(observations.length, 1);
    const sample = observations[0]!;
    assert.equal(sample.tool, 'inframe.observe');
    for (const key of ['spotlightMs', 'revisionsMs', 'assembleMs', 'clampMs', 'jsonToolResultMs'] as const) {
      const value = sample[key]!;
      assert.equal(typeof value, 'number', key + ' must be recorded when profiling is on');
      assert.ok(Number.isFinite(value) && value >= 0, key + ' must be a non-negative finite millisecond value');
    }
    assert.equal(rt.takeObserveProfileTimings(), null, 'profiling timings are consumed by the MCP tail');
    assert.equal(observations.length, 1, 'no separate fifth primitive or extra ring entry is added');
  } finally {
    if (handle) await handle.close();
    await rt.stop();
    if (previous === undefined) delete process.env.INFRAME_OBSERVE_PROFILE;
    else process.env.INFRAME_OBSERVE_PROFILE = previous;
  }

  // Profile off: the same runtime.observe path produces no timing observations.
  const plain = new InframeRuntime();
  await plain.start();
  try {
    plain.observe({ viewMode: 'spotlight' }, Date.now());
    assert.equal(plain.takeObserveProfileTimings(), null);
  } finally {
    await plain.stop();
  }
});
