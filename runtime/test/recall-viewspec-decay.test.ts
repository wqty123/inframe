import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_RECALL_VIEW_SPEC,
  InMemoryRecallLedger,
  RECALL_VIEW_DEFAULT_HALF_LIFE_MS,
  RECALL_VIEW_DEFAULT_IMPORTANCE,
  computeEffectiveImportance,
  createViewSpec,
  evaluateRecallView,
  normalizeViewSpec,
  openSqliteRecallLedger,
  queryRecallView,
  rankRecallEntriesByEffectiveImportance,
} from '../src/index.js';
import type { RecallEntry, RecallQuery, ViewSpec } from '../src/index.js';

const DAY_MS = 24 * 60 * 60 * 1000;

function record(
  id: number,
  ts: number,
  kind: string,
  text: string,
  metadata?: Record<string, unknown>,
  region?: { x: number; y: number; width: number; height: number },
): RecallEntry {
  return {
    id,
    ts,
    kind,
    text,
    ...(metadata !== undefined ? { metadata } : {}),
    ...(region !== undefined ? { region } : {}),
  };
}

function approx(actual: number, expected: number, message = ''): void {
  assert.ok(Math.abs(actual - expected) <= 1e-12, message + ': expected ' + expected + ', got ' + actual);
}

test('ViewSpec is a pure Core/Source/Strategy contract with legacy-safe defaults and fail-closed normalization', () => {
  const defaults = normalizeViewSpec({});
  assert.deepEqual(defaults, {
    version: 1,
    core: { query: { limit: 50, offset: 0 }, candidateLimit: 1000 },
    source: { kinds: [], includeMetadata: true, includeRegion: true },
    strategy: {
      ranking: 'recency',
      halfLifeMs: RECALL_VIEW_DEFAULT_HALF_LIFE_MS,
      defaultImportance: RECALL_VIEW_DEFAULT_IMPORTANCE,
      salienceWeight: 1,
      accessWeight: 1,
      accessReinforcement: true,
      decay: true,
      edgeWeight: 0.1,
      edgeReinforcement: true,
    },
  });
  assert.deepEqual(DEFAULT_RECALL_VIEW_SPEC, defaults);
  assert.notEqual(normalizeViewSpec({}), defaults, 'normalization returns a fresh pure value');
  assert.deepEqual(normalizeViewSpec({ core: { query: { kind: ' observe ' } } })?.core.query, {
    kind: 'observe', limit: 50, offset: 0,
  });

  const composed = createViewSpec({
    version: 1,
    core: { query: { text: '  Needle ', kind: ' observe ', sinceTs: 1, untilTs: 9, limit: 2, offset: 3 }, candidateLimit: 12 },
    source: { kinds: ['observe', ' paint ', 'observe', ''], includeMetadata: false, includeRegion: false },
    strategy: {
      ranking: 'effective-importance', halfLifeMs: 1000, nowTs: 5000,
      defaultImportance: 4, salienceWeight: 2, accessWeight: 1.5,
      accessReinforcement: false, decay: false, edgeWeight: 0.2, edgeReinforcement: false,
    },
  });
  assert.deepEqual(composed.core, {
    query: { text: 'Needle', kind: 'observe', sinceTs: 1, untilTs: 9, limit: 2, offset: 3 },
    candidateLimit: 12,
  });
  assert.deepEqual(composed.source, { kinds: ['observe', 'paint'], includeMetadata: false, includeRegion: false });
  assert.deepEqual(composed.strategy, {
    ranking: 'effective-importance', halfLifeMs: 1000, nowTs: 5000,
    defaultImportance: 4, salienceWeight: 2, accessWeight: 1.5,
    accessReinforcement: false, decay: false, edgeWeight: 0.2, edgeReinforcement: false,
  });
  assert.deepEqual(normalizeViewSpec(composed), composed, 'normalization is idempotent');

  for (const bad of [
    null, { version: 2 }, { core: { candidateLimit: 0 } }, { core: { query: { text: '' } } },
    { core: { query: { sinceTs: 10, untilTs: 1 } } }, { source: { kinds: 'observe' } },
    { source: { kinds: ['x', 7] } }, { source: { includeMetadata: 'no' } },
    { strategy: { ranking: 'magic' } }, { strategy: { halfLifeMs: 0 } },
    { strategy: { halfLifeMs: Number.POSITIVE_INFINITY } }, { strategy: { nowTs: Number.NaN } },
    { strategy: { defaultImportance: 6 } }, { strategy: { salienceWeight: -1 } },
    { strategy: { accessWeight: Number.NaN } }, { strategy: { edgeWeight: -0.1 } },
    { strategy: { decay: 'yes' } }, { strategy: { accessReinforcement: 1 } },
  ]) {
    assert.equal(normalizeViewSpec(bad as unknown as ViewSpec), null, JSON.stringify(bad));
  }
  assert.equal(normalizeViewSpec(null), null);
  assert.throws(() => createViewSpec({ strategy: { ranking: 'magic' as unknown as 'recency' } }), RangeError);
  assert.equal(normalizeViewSpec({ core: { candidateLimit: Number.POSITIVE_INFINITY } })?.core.candidateLimit, 1000);
  assert.equal(normalizeViewSpec({ core: { candidateLimit: 1.9 } })?.core.candidateLimit, 1);
});

test('effectiveImportance matches salience, log access reinforcement, half-life decay and edge bonus formulas', () => {
  const now = 2_000_000_000_000;
  const high = record(1, now, 'observe', 'high', { importance: 5, accessCount: 3, lastAccessedAt: now, edgeCount: 0 });
  const highEi = computeEffectiveImportance(high, { nowTs: now });
  approx(highEi.baseImportanceWeight, 1);
  approx(highEi.baseSalience, 1);
  approx(highEi.salience, 1);
  approx(highEi.accessFactor, Math.log1p(3));
  approx(highEi.decayFactor, 1);
  approx(highEi.edgeFactor, 1);
  approx(highEi.effectiveImportance, Math.log(4));
  assert.equal(highEi.referenceTs, now);
  assert.equal(highEi.ageMs, 0);

  const plain = record(2, now, 'observe', 'plain');
  const plainEi = computeEffectiveImportance(plain, { nowTs: now });
  assert.equal(plainEi.importance, 3);
  approx(plainEi.baseImportanceWeight, 0.5);
  approx(plainEi.salience, 0.5);
  approx(plainEi.accessFactor, 1);
  approx(plainEi.decayFactor, 1);
  approx(plainEi.edgeFactor, 1);
  approx(plainEi.effectiveImportance, 0.5);

  const old = record(3, now - 30 * DAY_MS, 'observe', 'old', { importance: 5 });
  const oldEi = computeEffectiveImportance(old, { nowTs: now });
  approx(oldEi.ageMs, 30 * DAY_MS);
  approx(oldEi.decayFactor, 0.5);
  approx(oldEi.effectiveImportance, 0.5, '30-day default half-life halves a base-1 record');
  const oldEiNoDecay = computeEffectiveImportance(old, { nowTs: now, decay: false });
  approx(oldEiNoDecay.decayFactor, 1);
  approx(oldEiNoDecay.effectiveImportance, 1);
  const oldEiCustomHalfLife = computeEffectiveImportance(old, { nowTs: now, halfLifeMs: 60 * DAY_MS });
  approx(oldEiCustomHalfLife.decayFactor, Math.pow(0.5, 0.5), 'configurable half-life changes the decay factor');

  const access = record(4, now, 'observe', 'access', { importance: 3, accessCount: 8, lastAccessedAt: now });
  const accessEi = computeEffectiveImportance(access, { nowTs: now });
  approx(accessEi.baseImportanceWeight, 0.5);
  approx(accessEi.accessFactor, Math.log1p(8));
  approx(accessEi.effectiveImportance, 0.5 * Math.log1p(8));
  const weightedAccess = computeEffectiveImportance(access, { nowTs: now, accessWeight: 2 });
  approx(weightedAccess.accessFactor, Math.log1p(8) * 2);
  const oneAccess = computeEffectiveImportance(record(5, now, 'observe', 'one', { accessCount: 1 }), { nowTs: now });
  approx(oneAccess.accessFactor, 1, 'max(1, log1p(1)) leaves one access unreinforced');
  const noReinforcement = computeEffectiveImportance(access, { nowTs: now, accessReinforcement: false });
  approx(noReinforcement.accessFactor, 1);

  const salienceOverride = record(6, now, 'observe', 'salience', { importance: 1, salience: 0.9, lastAccessedAt: now });
  const salienceEi = computeEffectiveImportance(salienceOverride, { nowTs: now });
  approx(salienceEi.baseImportanceWeight, 0.15);
  approx(salienceEi.baseSalience, 0.9);
  approx(salienceEi.salience, 0.9);
  approx(salienceEi.effectiveImportance, 0.9);
  const weightedSalience = computeEffectiveImportance(salienceOverride, { nowTs: now, salienceWeight: 2 });
  approx(weightedSalience.salience, 1.8);
  approx(weightedSalience.effectiveImportance, 1.8);

  const edge = computeEffectiveImportance(
    record(7, now, 'observe', 'edges', { importance: 5, lastAccessedAt: now, edgeCount: 99 }),
    { nowTs: now },
  );
  assert.equal(edge.edgeCount, 5);
  approx(edge.edgeFactor, 1.5);
  approx(edge.effectiveImportance, 1.5);
  const edgeWeighted = computeEffectiveImportance(
    record(8, now, 'observe', 'edges', { importance: 5, lastAccessedAt: now, edgeCount: 2 }),
    { nowTs: now, edgeWeight: 0.25 },
  );
  approx(edgeWeighted.edgeFactor, 1.5);

  const future = computeEffectiveImportance(
    record(9, now - 1000, 'observe', 'future', { lastAccessedAt: now + 60_000 }),
    { nowTs: now },
  );
  assert.equal(future.ageMs, 0, 'future access timestamp never yields decay above 1');
  approx(future.decayFactor, 1);
  const iso = computeEffectiveImportance(
    record(10, now - 30 * DAY_MS, 'observe', 'iso', {
      importance: 3,
      lastAccessedAt: new Date(now - 30 * DAY_MS).toISOString(),
      accessCount: 0,
    }),
    { nowTs: now },
  );
  approx(iso.ageMs, 30 * DAY_MS);
  approx(iso.decayFactor, 0.5);
});

test('effective-importance ranking is deterministic, access/salience sensitive and half-life ordered', () => {
  const now = 10_000;
  const entries = [
    record(1, now - 3000, 'observe', 'old strong', { importance: 5, accessCount: 0, lastAccessedAt: now - 3000 }),
    record(2, now, 'observe', 'recent normal', { importance: 3, accessCount: 0, lastAccessedAt: now }),
    record(3, now - 1000, 'observe', 'medium', { importance: 4, accessCount: 1, lastAccessedAt: now - 1000 }),
    record(4, now, 'observe', 'recent access', { importance: 3, accessCount: 3, lastAccessedAt: now }),
    record(5, now - 1000, 'observe', 'tie old high', { importance: 5, accessCount: 0, lastAccessedAt: now - 1000 }),
  ];
  const order = rankRecallEntriesByEffectiveImportance(entries, { nowTs: now, halfLifeMs: 1000 }).map((entry) => entry.id);
  assert.deepEqual(order, [4, 2, 5, 3, 1]);
  assert.deepEqual(
    rankRecallEntriesByEffectiveImportance([...entries].reverse(), { nowTs: now, halfLifeMs: 1000 }).map((entry) => entry.id),
    order,
    'input order does not affect a scored ranking',
  );
  assert.deepEqual(entries.map((entry) => entry.id), [1, 2, 3, 4, 5], 'ranking must not mutate its input');
  assert.deepEqual(rankRecallEntriesByEffectiveImportance(entries, { nowTs: now, halfLifeMs: 1000 }).map((entry) => entry.id), order);

  const longHalfLife = rankRecallEntriesByEffectiveImportance(entries.slice(0, 2), { nowTs: now, halfLifeMs: 1000 }).map((entry) => entry.id);
  assert.deepEqual(longHalfLife, [2, 1], 'short half-life lets recency win');
  const weakDecay = rankRecallEntriesByEffectiveImportance(entries.slice(0, 2), { nowTs: now, halfLifeMs: 1_000_000_000 }).map((entry) => entry.id);
  assert.deepEqual(weakDecay, [1, 2], 'longer half-life preserves the high-salience old record');
  const newestReference = rankRecallEntriesByEffectiveImportance(entries.slice(0, 2), { halfLifeMs: 1000 }).map((entry) => entry.id);
  assert.deepEqual(newestReference, [2, 1], 'omitted nowTs defaults deterministically to newest candidate ts');
  assert.deepEqual(rankRecallEntriesByEffectiveImportance([], { nowTs: now }), []);
});

test('ViewSpec Core/Source/Strategy composition filters, projects, pages and ranks raw records deterministically', () => {
  const entries = [
    record(1, 1000, 'observe', 'needle alpha', { importance: 5, accessCount: 2, lastAccessedAt: 1000 }, { x: 1, y: 2, width: 3, height: 4 }),
    record(2, 2000, 'observe', 'needle beta', { importance: 3, accessCount: 0, lastAccessedAt: 2000 }),
    record(3, 3000, 'paint', 'needle gamma', { importance: 5, accessCount: 9, lastAccessedAt: 3000 }),
    record(4, 4000, 'observe', 'other delta', { importance: 5, accessCount: 9, lastAccessedAt: 4000 }),
    record(5, 500, 'observe', 'needle old', { importance: 5, accessCount: 0, lastAccessedAt: 500 }),
    record(6, 1500, 'observe', 'needle gamma', { importance: 1, accessCount: 0, lastAccessedAt: 1500 }),
  ];
  const effectiveSpec: ViewSpec = {
    core: { query: { text: ' NEEDLE ', sinceTs: 800, limit: 2, offset: 0 }, candidateLimit: 100 },
    source: { kinds: ['observe'] },
    strategy: { ranking: 'effective-importance', nowTs: 2000, halfLifeMs: 1000 },
  };
  const effective = evaluateRecallView(entries, effectiveSpec);
  assert.deepEqual(effective.map((entry) => entry.id), [1, 2]);
  assert.deepEqual(evaluateRecallView([...entries].reverse(), effectiveSpec), effective, 'evaluation is deterministic regardless of input order');
  assert.deepEqual(evaluateRecallView(entries, effectiveSpec), effective);
  assert.deepEqual(
    evaluateRecallView(entries, { ...effectiveSpec, core: { ...effectiveSpec.core, query: { ...effectiveSpec.core!.query, offset: 1, limit: 1 } } }).map((entry) => entry.id),
    [2],
  );
  const recency = evaluateRecallView(entries, {
    core: { query: { text: 'needle', sinceTs: 800, limit: 3 } },
    source: { kinds: ['observe'] },
    strategy: { ranking: 'recency' },
  });
  assert.deepEqual(recency.map((entry) => entry.id), [2, 6, 1]);
  const capped = evaluateRecallView(entries, {
    core: { query: { text: 'needle', sinceTs: 800, limit: 3 }, candidateLimit: 2 },
    source: { kinds: ['observe'] },
    strategy: { ranking: 'effective-importance', nowTs: 2000, halfLifeMs: 1000 },
  });
  assert.deepEqual(capped.map((entry) => entry.id), [2, 6], 'candidateLimit caps the recency-ordered candidate set before ranking');
  assert.equal(evaluateRecallView(entries, { core: { query: { text: 'needle' } }, source: { kinds: ['paint'] } }).length, 1);
  assert.deepEqual(evaluateRecallView(entries, { core: { query: { text: 'nope' } } }), []);
  assert.deepEqual(evaluateRecallView(entries, { strategy: { ranking: 'magic' as unknown as 'recency' } }), []);

  const projected = evaluateRecallView(entries, {
    core: { query: { text: 'needle', limit: 3 } },
    source: { kinds: ['observe'], includeMetadata: false, includeRegion: false },
    strategy: { ranking: 'recency' },
  });
  assert.deepEqual(projected.map((entry) => entry.id), [2, 6, 1]);
  for (const entry of projected) {
    assert.equal('metadata' in entry, false);
    assert.equal('region' in entry, false);
  }
  const regionOnly = evaluateRecallView(entries, {
    core: { query: { text: 'needle alpha' } },
    source: { kinds: ['observe'], includeMetadata: false, includeRegion: true },
  });
  assert.equal(regionOnly[0]!.id, 1);
  assert.deepEqual(regionOnly[0]!.region, { x: 1, y: 2, width: 3, height: 4 });
  assert.equal('metadata' in regionOnly[0]!, false);
});

test('queryView/queryRecallView preserves existing raw query semantics while adding effective-importance view ordering', async () => {
  const nowTs = 2000;
  const populate = (ledger: { append(input: { ts: number; kind: string; text: string; metadata?: Record<string, unknown> }): RecallEntry }) => {
    ledger.append({ ts: 500, kind: 'observe', text: 'needle old' });
    ledger.append({ ts: 1000, kind: 'observe', text: 'needle alpha', metadata: { importance: 5, accessCount: 2, lastAccessedAt: 1000 } });
    ledger.append({ ts: 2000, kind: 'observe', text: 'needle beta', metadata: { importance: 3, accessCount: 0, lastAccessedAt: 2000 } });
    ledger.append({ ts: 3000, kind: 'paint', text: 'needle gamma', metadata: { importance: 5, accessCount: 9, lastAccessedAt: 3000 } });
  };
  const view = createViewSpec({
    core: { query: { text: 'needle', sinceTs: 800, limit: 2 } },
    source: { kinds: ['observe'] },
    strategy: { ranking: 'effective-importance', nowTs, halfLifeMs: 1000 },
  });

  const memory = new InMemoryRecallLedger();
  populate(memory);
  const beforeDirect = memory.query({ text: 'needle', limit: 2 }).map((entry) => entry.text);
  assert.deepEqual(beforeDirect, ['needle gamma', 'needle beta'], 'existing query stays recency ordered');
  assert.deepEqual(memory.query({ text: 'needle', sinceTs: 800, kind: 'observe', limit: 5 }).map((entry) => entry.text), [
    'needle beta', 'needle alpha',
  ]);
  const memoryView = queryRecallView(memory, view);
  assert.deepEqual(memoryView.map((entry) => entry.text), ['needle alpha', 'needle beta']);
  assert.deepEqual(memory.queryView(view), memoryView);
  const memoryViewAgain = memory.queryView(view);
  assert.notEqual(memoryViewAgain, memoryView, 'view evaluation returns a fresh deterministic array');
  assert.deepEqual(memoryViewAgain, memoryView);
  assert.deepEqual(memory.query({ text: 'needle', limit: 2 }).map((entry) => entry.text), beforeDirect);

  const defaultViewSpec: ViewSpec = { core: { query: { text: 'needle', limit: 2 } } };
  assert.deepEqual(queryRecallView(memory, defaultViewSpec), memory.query({ text: 'needle', limit: 2 }));
  const legacyQuery: RecallQuery = { text: 'needle', limit: 2 };
  assert.deepEqual(memory.query(legacyQuery), memory.query(legacyQuery), 'query signature/semantics are untouched');

  const dir = mkdtempSync(path.join(tmpdir(), 'newtype-recall-view-'));
  const sqlite = await openSqliteRecallLedger(path.join(dir, 'recall.sqlite'));
  try {
    populate(sqlite);
    assert.deepEqual(sqlite.query({ text: 'needle', limit: 2 }).map((entry) => entry.text), ['needle gamma', 'needle beta']);
    assert.equal(typeof sqlite.queryView, 'function');
    const sqliteView = sqlite.queryView!(view);
    assert.deepEqual(sqliteView.map((entry) => entry.text), ['needle alpha', 'needle beta']);
    assert.deepEqual(queryRecallView(sqlite, view), sqliteView);
    assert.deepEqual(queryRecallView(sqlite, defaultViewSpec), sqlite.query({ text: 'needle', limit: 2 }));
    assert.deepEqual(sqlite.queryView!(createViewSpec({ core: { query: { text: 'needle', limit: 2 } } })), sqlite.query({ text: 'needle', limit: 2 }));
  } finally {
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
