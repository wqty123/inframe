import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HybridRecallVectorError,
  InMemoryRecallLedger,
  computeEffectiveImportance,
  evaluateHybridRecallView,
  evaluateRecallView,
  fuseHybridRecallRankings,
  openSqliteVecRecallIndex,
  scoreHybridRecallCandidates,
  searchHybridRecall,
  type HybridRecallVectorIndex,
  type RecallEntry,
  type ViewSpec,
} from '../src/index.js';

function note(id: number, ts: number, text: string, metadata?: Record<string, unknown>): RecallEntry {
  return { id, ts, kind: 'note', text, ...(metadata !== undefined ? { metadata } : {}) };
}

test('RRF fusion: reciprocal rank scores, dedupe, deterministic tie-breaks and validation', () => {
  const fused = fuseHybridRecallRankings([1, 2, 3], [3, 4]);
  assert.deepEqual(fused.map((hit) => hit.entryId), [3, 1, 2, 4]);
  const k = 60;
  assert.ok(Math.abs(fused[0]!.rrfScore - (1 / (k + 3) + 1 / (k + 1))) < 1e-12);
  assert.equal(fused[0]!.lexicalRank, 3);
  assert.equal(fused[0]!.vectorRank, 1);
  assert.ok(Math.abs(fused[1]!.rrfScore - 1 / (k + 1)) < 1e-12);
  assert.equal(fused[1]!.vectorRank, undefined, 'lexical-only hit has no vector rank');

  // Duplicate ids keep only their best (first) rank; a two-channel id beats a single-channel id.
  const deduped = fuseHybridRecallRankings([1, 1, 2], [2]);
  assert.deepEqual(deduped.map((hit) => hit.entryId), [2, 1]);
  assert.equal(deduped[0]!.lexicalRank, 2);
  assert.equal(deduped[0]!.vectorRank, 1);

  // Weights favour the heavier channel.
  const weighted = fuseHybridRecallRankings([7], [8], { lexicalWeight: 100, vectorWeight: 0.01 });
  assert.equal(weighted[0]!.entryId, 7);

  // Invalid ids are skipped rather than poisoning the fusion.
  assert.deepEqual(fuseHybridRecallRankings([1, Number.NaN, -2, 1.5, 1], [1]).map((hit) => hit.entryId), [1]);

  assert.throws(() => fuseHybridRecallRankings([1], [], { rrfK: 0 }), RangeError);
  assert.throws(() => fuseHybridRecallRankings([1], [], { lexicalWeight: -1 }), RangeError);
  assert.throws(() => fuseHybridRecallRankings([1], [], { limit: -1 }), RangeError);
  assert.deepEqual(fuseHybridRecallRankings([1], [], { limit: 0 }), []);
});

test('hybrid RRF scores multiply the exact effective-importance half-life decay factor', () => {
  const nowTs = 1_000_000;
  const fresh = note(1, 1_000, 'fresh', { lastAccessedAt: nowTs, importance: 5 });
  const old = note(2, 900, 'old', { lastAccessedAt: nowTs - 10_000, importance: 5 });
  // Both get the same RRF score (rank 1 + rank 2 in opposite channels).
  const scored = scoreHybridRecallCandidates(
    [fresh, old],
    { lexical: [1, 2], vector: [2, 1] },
    { halfLifeMs: 10_000, nowTs },
  );
  assert.ok(Math.abs(scored[0]!.rrfScore - scored[1]!.rrfScore) < 1e-12);
  assert.equal(scored[0]!.entry.id, 1, 'the decayed (fresher) entry outranks the stale one');
  assert.equal(scored[0]!.decayFactor, 1);
  assert.equal(scored[1]!.decayFactor, 0.5);
  for (const candidate of scored) {
    const expected = computeEffectiveImportance(candidate.entry, { halfLifeMs: 10_000, nowTs, decay: true }).decayFactor;
    assert.equal(candidate.decayFactor, expected, 'decayFactor must come from computeEffectiveImportance');
    assert.equal(candidate.finalScore, candidate.rrfScore * expected);
  }

  // decay:false leaves pure RRF scores (factor 1).
  const noDecay = scoreHybridRecallCandidates(
    [fresh, old],
    { lexical: [1, 2], vector: [2, 1] },
    { halfLifeMs: 10_000, nowTs, decay: false },
  );
  assert.equal(noDecay[0]!.decayFactor, 1);
  assert.equal(noDecay[1]!.decayFactor, 1);
  assert.ok(Math.abs(noDecay[0]!.finalScore - noDecay[0]!.rrfScore) < 1e-12);

  assert.throws(
    () => scoreHybridRecallCandidates([fresh], { lexical: [1] }, { halfLifeMs: 0 }),
    RangeError,
  );
  assert.deepEqual(scoreHybridRecallCandidates([], { lexical: [1] }), []);
});

test('evaluateHybridRecallView honours ViewSpec filters/paging and is exact evaluateRecallView without a vector channel', () => {
  const entries: RecallEntry[] = [
    { id: 1, ts: 10, kind: 'note', text: 'alpha' },
    { id: 2, ts: 20, kind: 'note', text: 'beta' },
    { id: 3, ts: 30, kind: 'chat', text: 'gamma' },
    { id: 4, ts: 40, kind: 'note', text: 'delta' },
  ];
  const spec: ViewSpec = {
    core: { query: { kind: 'note', limit: 2 } },
    source: { kinds: ['note'] },
    strategy: { decay: false },
  };
  assert.deepEqual(
    evaluateHybridRecallView(entries, { lexical: [4, 2, 1] }, spec),
    evaluateRecallView(entries, spec),
    'lexical-only channels must equal the existing pure-FTS5 view',
  );

  // lexical [4,1] + vector [2,4]: id4 (both channels) first, then id2 (vector 1), then id1; chat id3 filtered out.
  const hybrid = evaluateHybridRecallView(entries, { lexical: [4, 1], vector: [2, 4] }, spec);
  assert.deepEqual(hybrid.map((entry) => entry.id), [4, 2]);
  assert.ok(hybrid.every((entry) => entry.kind === 'note'));
  assert.deepEqual(evaluateHybridRecallView(entries, { lexical: [1] }, { core: { query: { limit: 1 } } }).map((e) => e.id), [4],
    'without vector channel the existing recency ViewSpec order applies');

  assert.deepEqual(evaluateHybridRecallView(entries, { lexical: [1], vector: [2] }, { version: 99 } as unknown as ViewSpec), []);
  assert.deepEqual(evaluateHybridRecallView([], { lexical: [1], vector: [2] }), []);
});

test('sqlite-vec vec0 path: nearest-neighbour search, replace/remove and loud dimension errors', async (t) => {
  const index = await openSqliteVecRecallIndex({ dimension: 4 });
  try {
    if (!index.available) {
      t.skip('sqlite-vec extension unavailable in this environment: ' + (index.reason ?? 'unknown'));
      return;
    }
    assert.equal(index.available, true);
    assert.equal(index.upsert(1, [1, 0, 0, 0]), undefined);
    index.upsert(2, [0, 1, 0, 0]);
    index.upsert(3, [0.9, 0.1, 0, 0]);
    assert.equal(index.count(), 3);

    const hits = index.search([1, 0, 0, 0], 2);
    assert.deepEqual(hits.map((hit) => hit.entryId), [1, 3]);
    assert.ok(hits[0]!.distance < hits[1]!.distance, 'nearest vector first');

    index.upsert(1, [0, 1, 0, 0]); // replace by rowid, no duplicate
    assert.equal(index.count(), 3);
    index.remove(3);
    assert.equal(index.count(), 2);
    assert.ok(index.search([1, 0, 0, 0], 4).every((hit) => hit.entryId !== 3));

    assert.throws(
      () => index.search([1, 0, 0], 2),
      (error: unknown) => error instanceof HybridRecallVectorError && error.code === 'DIMENSION_MISMATCH',
    );
    assert.throws(
      () => index.upsert(4, [1, 2]),
      (error: unknown) => error instanceof HybridRecallVectorError && error.code === 'DIMENSION_MISMATCH',
    );
    assert.throws(
      () => index.search([1, 0, 0, 0], 0),
      (error: unknown) => error instanceof HybridRecallVectorError && error.code === 'INVALID_K',
    );
    index.close();
    index.close(); // idempotent
    assert.equal(index.available, false);
    assert.deepEqual(index.search([1, 0, 0, 0], 2), []);
  } finally {
    index.close();
  }
});

test('sqlite-vec absence degrades gracefully and searchHybridRecall returns the pure-FTS5 fallback page', async () => {
  const ledger = new InMemoryRecallLedger();
  ledger.append({ ts: 1, kind: 'note', text: 'alpha project' });
  ledger.append({ ts: 2, kind: 'note', text: 'beta alpha' });
  ledger.append({ ts: 3, kind: 'chat', text: 'gamma' });

  const unavailable = await openSqliteVecRecallIndex({ dimension: 3, sqliteVec: null });
  assert.equal(unavailable.available, false);
  assert.match(unavailable.reason ?? '', /sqlite-vec unavailable/);
  assert.deepEqual(unavailable.search([1, 0, 0], 2), []);
  unavailable.upsert(1, [1, 0, 0]); // no-op, never throws
  unavailable.remove(1);
  unavailable.close();

  const expected = ledger.query({ text: 'alpha', limit: 10 });

  const noIndex = searchHybridRecall({ ledger, index: null, query: { text: 'alpha' }, embedding: [1, 0, 0] });
  assert.equal(noIndex.mode, 'lexical-fallback');
  assert.equal(noIndex.degraded, true);
  assert.match(noIndex.degradedReason ?? '', /no vector index configured/);
  assert.deepEqual(noIndex.entries, expected);

  const absentIndex = await openSqliteVecRecallIndex({ dimension: 3, sqliteVec: null });
  try {
    const fallback = searchHybridRecall({ ledger, index: absentIndex, query: { text: 'alpha' }, embedding: [1, 0, 0] });
    assert.equal(fallback.mode, 'lexical-fallback');
    assert.equal(fallback.degraded, true);
    assert.match(fallback.degradedReason ?? '', /sqlite-vec unavailable/);
    assert.deepEqual(fallback.entries, expected, 'pure-FTS5 fallback must match ledger.query exactly');
    assert.equal(fallback.vectorCount, 0);
  } finally {
    absentIndex.close();
  }

  // No embedding -> genuinely lexical usage, not a degradation.
  const lexicalOnly = searchHybridRecall({ ledger, query: { text: 'alpha' } });
  assert.equal(lexicalOnly.mode, 'lexical-fallback');
  assert.equal(lexicalOnly.degraded, false);
  assert.deepEqual(lexicalOnly.entries, expected);
});

test('searchHybridRecall fuses lexical + vector ranks, admits vector-only entries and degrades on vector errors', () => {
  const ledger = new InMemoryRecallLedger();
  const first = ledger.append({ ts: 100, kind: 'note', text: 'alpha project' });
  const second = ledger.append({ ts: 200, kind: 'note', text: 'alpha roadmap' });
  const semantic = ledger.append({ ts: 300, kind: 'note', text: 'gamma notes' });

  const fakeIndex: HybridRecallVectorIndex = {
    dimension: 3,
    search() {
      return [
        { entryId: semantic.id, distance: 0.1 },
        { entryId: second.id, distance: 0.2 },
      ];
    },
  };

  // lexical order is the ledger's FTS5 order: second, then first.
  const lexical = ledger.query({ text: 'alpha', limit: 50 });
  assert.deepEqual(lexical.map((entry) => entry.id), [second.id, first.id]);

  const hybrid = searchHybridRecall({
    ledger, index: fakeIndex, query: { text: 'alpha' }, embedding: [0.1, 0.2, 0.3], decay: false, vectorK: 2,
  });
  assert.equal(hybrid.mode, 'hybrid');
  assert.equal(hybrid.degraded, false);
  assert.deepEqual(hybrid.entries.map((entry) => entry.id), [second.id, semantic.id, first.id]);
  assert.equal(hybrid.lexicalCount, 2);
  assert.equal(hybrid.vectorCount, 2);

  const page = searchHybridRecall({
    ledger, index: fakeIndex, query: { text: 'alpha', limit: 1, offset: 1 }, embedding: [0.1, 0.2, 0.3], decay: false, vectorK: 2,
  });
  assert.deepEqual(page.entries.map((entry) => entry.id), [semantic.id]);

  // Empty/blank lexical text is the existing fail-closed empty result.
  assert.deepEqual(searchHybridRecall({ ledger, index: fakeIndex, query: { text: '  ' }, embedding: [1, 0, 0] }).entries, []);
  assert.equal(searchHybridRecall({ ledger, index: fakeIndex, query: { text: '' } }).lexicalCount, 0);

  const mismatched: HybridRecallVectorIndex = {
    dimension: 999,
    search() {
      throw new HybridRecallVectorError('DIMENSION_MISMATCH', 'embedding dimension 3 does not match index dimension 999');
    },
  };
  const degraded = searchHybridRecall({ ledger, index: mismatched, query: { text: 'alpha' }, embedding: [0.1, 0.2, 0.3] });
  assert.equal(degraded.mode, 'lexical-fallback');
  assert.equal(degraded.degraded, true);
  assert.match(degraded.degradedReason ?? '', /dimension/i);
  assert.deepEqual(degraded.entries, ledger.query({ text: 'alpha', limit: 50 }));

  assert.throws(
    () => searchHybridRecall({ ledger, query: { text: 'alpha' }, limit: 0 }),
    RangeError,
  );
});
