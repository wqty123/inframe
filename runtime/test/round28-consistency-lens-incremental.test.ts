import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ConsistencyLens,
  consistencyUnderlinePaintOps,
  normalizeConsistencyText,
  normalizeConsistencyUnit,
} from '../src/index.js';
import type { ClaimRecord, ConsistencyDiscrepancy, PaintUpsertOp, Rect } from '../src/index.js';

const BOUNDS: Rect = { x: 10, y: 20, width: 120, height: 24 };

function claim(overrides: Partial<ClaimRecord> & Pick<ClaimRecord, 'claimId' | 'subjectKey'>): ClaimRecord {
  return {
    hwnd: 101,
    bounds: BOUNDS,
    normalizedText: '100',
    sourceRef: 'panel:' + overrides.claimId,
    qpcTick: 1,
    ...overrides,
  };
}

function plain(discrepancies: readonly ConsistencyDiscrepancy[]): unknown[] {
  return discrepancies.map((item) => ({
    id: item.id,
    discrepancyId: item.discrepancyId,
    kind: item.kind,
    subjectKey: item.subjectKey,
    claimIds: [...item.claimIds],
    claims: item.claims,
    normalizedTexts: [...item.normalizedTexts],
    numericValues: [...item.numericValues],
    units: [...item.units],
    baselineClaimId: item.baselineClaimId,
    baselineValue: item.baselineValue,
    maxAbsoluteDeviation: item.maxAbsoluteDeviation,
    maxRelativeDeviation: item.maxRelativeDeviation,
    tolerance: item.tolerance,
    absoluteTolerance: item.absoluteTolerance,
    relativeTolerance: item.relativeTolerance,
    message: item.message,
    hoverEvidence: item.hoverEvidence,
  }));
}

/** Default (cached) validation must always equal a full override recomputation. */
function assertIncrementalMatchesFull(lens: ConsistencyLens): readonly ConsistencyDiscrepancy[] {
  const incremental = lens.validate();
  const full = lens.validate({});
  assert.deepEqual(plain(incremental), plain(full), 'cached default validation equals full recomputation');
  assert.deepEqual(plain(lens.validate()), plain(incremental), 'default cache stays stable after the override call');
  return incremental;
}

test('normalization no longer deletes a trailing s and collapses real whitespace', () => {
  assert.equal(normalizeConsistencyText('passes'), 'passes');
  assert.equal(normalizeConsistencyText('yes'), 'yes');
  assert.equal(normalizeConsistencyText('this'), 'this');
  assert.equal(normalizeConsistencyText('passes.'), 'passes', 'trailing punctuation is stripped without touching the s');
  assert.equal(normalizeConsistencyText('  YES!  '), 'yes');
  assert.equal(normalizeConsistencyText('this;'), 'this');
  assert.equal(normalizeConsistencyText('a   b\t'), 'a b');
  assert.equal(normalizeConsistencyText('a\t\tB'), 'a b');
  assert.equal(normalizeConsistencyUnit('m   s'), 'm s');
  assert.equal(normalizeConsistencyUnit('  M   S  '), 'm s');

  const equivalent = new ConsistencyLens({ claims: [
    claim({ claimId: 'trail:a', subjectKey: 'trailing', normalizedText: 'passes' }),
    claim({ claimId: 'trail:b', subjectKey: 'trailing', normalizedText: '  PASSES. ' }),
  ] });
  assert.equal(equivalent.validate().length, 0);
  const distinct = new ConsistencyLens({ claims: [
    claim({ claimId: 'trail:c', subjectKey: 'trailing', normalizedText: 'passes' }),
    claim({ claimId: 'trail:d', subjectKey: 'trailing', normalizedText: 'passe' }),
  ] });
  const conflicts = distinct.validate();
  assert.equal(conflicts.length, 1);
  assert.deepEqual(conflicts[0]?.normalizedTexts, ['passe', 'passes']);
});

test('incremental validation matches full recomputation after insert, replace and subject move', () => {
  const lens = new ConsistencyLens();
  lens.addClaim(claim({ claimId: 'alpha:1', subjectKey: 'alpha', numericValue: 10, unit: 'ms', normalizedText: '10' }));
  lens.addClaim(claim({ claimId: 'alpha:2', subjectKey: 'alpha', numericValue: 20, unit: 'ms', normalizedText: '20' }));
  lens.addClaim(claim({ claimId: 'omega:1', subjectKey: 'omega', numericValue: 5, unit: 'ms', normalizedText: '5' }));
  lens.addClaim(claim({ claimId: 'omega:2', subjectKey: 'omega', numericValue: 6, unit: 'ms', normalizedText: '6' }));
  const baseline = assertIncrementalMatchesFull(lens);
  assert.deepEqual(baseline.map((item) => item.subjectKey), ['alpha', 'omega']);

  // Insert a brand new subject: still-clean buckets keep their cached objects.
  lens.addClaim(claim({ claimId: 'aa:1', subjectKey: 'aa', normalizedText: 'open' }));
  lens.addClaim(claim({ claimId: 'aa:2', subjectKey: 'aa', normalizedText: 'closed' }));
  const afterInsert = assertIncrementalMatchesFull(lens);
  assert.deepEqual(afterInsert.map((item) => item.subjectKey), ['aa', 'alpha', 'omega']);
  assert.equal(
    afterInsert.find((item) => item.subjectKey === 'alpha'),
    baseline.find((item) => item.subjectKey === 'alpha'),
    'clean buckets are reused',
  );

  // Replace a claim inside alpha: alpha is dirty and is recomputed.
  lens.addClaim(claim({ claimId: 'alpha:2', subjectKey: 'alpha', numericValue: 30, unit: 'ms', normalizedText: '30' }));
  const afterReplace = assertIncrementalMatchesFull(lens);
  const alphaAfterReplace = afterReplace.find((item) => item.subjectKey === 'alpha');
  assert.notEqual(alphaAfterReplace, baseline.find((item) => item.subjectKey === 'alpha'), 'dirty bucket is recomputed');
  assert.equal(alphaAfterReplace?.maxAbsoluteDeviation, 20);
  assert.deepEqual(alphaAfterReplace?.claimIds, ['alpha:1', 'alpha:2']);

  // Same claimId, new subjectKey: BOTH the old and new subject must refresh.
  lens.addClaim(claim({ claimId: 'alpha:2', subjectKey: 'omega', numericValue: 7, unit: 'ms', normalizedText: '7' }));
  const afterMove = assertIncrementalMatchesFull(lens);
  assert.deepEqual(afterMove.map((item) => item.subjectKey), ['aa', 'omega']);
  assert.deepEqual(afterMove.find((item) => item.subjectKey === 'omega')?.claimIds, ['alpha:2', 'omega:1', 'omega:2']);
  assert.equal(lens.claimsForSubject('alpha').length, 1);
  assert.equal(lens.validate().some((item) => item.subjectKey === 'alpha'), false, 'old subject bucket is invalidated');

  // Moving back re-dirties both buckets and still matches a full recomputation.
  lens.addClaim(claim({ claimId: 'alpha:2', subjectKey: 'alpha', numericValue: 7, unit: 'ms', normalizedText: '7' }));
  const afterMoveBack = assertIncrementalMatchesFull(lens);
  assert.deepEqual(afterMoveBack.map((item) => item.subjectKey), ['aa', 'alpha', 'omega']);
  assert.deepEqual(afterMoveBack.find((item) => item.subjectKey === 'alpha')?.claimIds, ['alpha:1', 'alpha:2']);
  assert.deepEqual(afterMoveBack.find((item) => item.subjectKey === 'omega')?.claimIds, ['omega:1', 'omega:2']);
});

test('incremental validation stays exact after removeClaim, evictHwnd and clear', () => {
  const lens = new ConsistencyLens({ claims: [
    claim({ claimId: 'evict:1', subjectKey: 'evict', hwnd: 501, numericValue: 10, unit: 'ms', normalizedText: '10' }),
    claim({ claimId: 'evict:2', subjectKey: 'evict', hwnd: 502, numericValue: 30, unit: 'ms', normalizedText: '30' }),
    claim({ claimId: 'keep:1', subjectKey: 'keep', hwnd: 502, numericValue: 1, unit: 'ms', normalizedText: '1' }),
    claim({ claimId: 'keep:2', subjectKey: 'keep', hwnd: 502, numericValue: 2, unit: 'ms', normalizedText: '2' }),
    claim({ claimId: 'zeta:1', subjectKey: 'zeta', hwnd: 502, numericValue: 7, unit: 'ms', normalizedText: '7' }),
    claim({ claimId: 'zeta:2', subjectKey: 'zeta', hwnd: 502, numericValue: 8, unit: 'ms', normalizedText: '8' }),
  ] });
  const initial = assertIncrementalMatchesFull(lens);
  assert.deepEqual(initial.map((item) => item.subjectKey), ['evict', 'keep', 'zeta']);
  const keepBefore = initial.find((item) => item.subjectKey === 'keep');

  assert.equal(lens.removeClaim('zeta:2'), true);
  const afterRemoveOne = assertIncrementalMatchesFull(lens);
  assert.deepEqual(afterRemoveOne.map((item) => item.subjectKey), ['evict', 'keep']);
  assert.equal(lens.removeClaim('zeta:1'), true);
  assert.equal(lens.removeClaim('zeta:1'), false);
  assert.deepEqual(assertIncrementalMatchesFull(lens).map((item) => item.subjectKey), ['evict', 'keep']);

  // Window close dirties only subjects that lost claims.
  assert.equal(lens.evictHwnd(501), 1);
  const afterEvict = assertIncrementalMatchesFull(lens);
  assert.deepEqual(afterEvict.map((item) => item.subjectKey), ['keep']);
  assert.equal(afterEvict.find((item) => item.subjectKey === 'keep'), keepBefore, 'untouched subject bucket is reused');
  assert.equal(lens.evictHwnd(999), 0);
  assert.deepEqual(assertIncrementalMatchesFull(lens).map((item) => item.subjectKey), ['keep']);

  assert.equal(lens.removeClaim('keep:2'), true);
  assert.deepEqual(lens.validate(), []);
  assert.deepEqual(lens.validate({}), []);
  assert.equal(lens.claimsForSubject('keep').length, 1);
  lens.addClaim(claim({ claimId: 'keep:2', subjectKey: 'keep', hwnd: 502, numericValue: 25, unit: 'ms', normalizedText: '25' }));
  assert.deepEqual(assertIncrementalMatchesFull(lens).map((item) => item.subjectKey), ['keep']);

  assert.equal(lens.size, 3);
  assert.equal(lens.clear(), 3);
  assert.equal(lens.size, 0);
  assert.deepEqual(lens.validate(), []);
  assert.deepEqual(lens.validate({}), []);
  assert.deepEqual(lens.subjectKeys(), []);
  assert.deepEqual(lens.hwnds(), []);

  // The dirty/cache bookkeeping restarts cleanly after clear().
  lens.addClaim(claim({ claimId: 'after:1', subjectKey: 'after', numericValue: 1, unit: 'ms', normalizedText: '1' }));
  lens.addClaim(claim({ claimId: 'after:2', subjectKey: 'after', numericValue: 2, unit: 'ms', normalizedText: '2' }));
  const afterClear = assertIncrementalMatchesFull(lens);
  assert.deepEqual(afterClear.map((item) => item.subjectKey), ['after']);
  assert.equal(afterClear.length, 1);
});

test('temporary tolerance overrides bypass the cache without polluting default results', () => {
  const lens = new ConsistencyLens();
  lens.addClaim(claim({ claimId: 'ov:a', subjectKey: 'ov', numericValue: 100, unit: 'ms', normalizedText: '100' }));
  lens.addClaim(claim({ claimId: 'ov:b', subjectKey: 'ov', numericValue: 120, unit: 'ms', normalizedText: '120' }));
  const baseline = lens.validate();
  assert.equal(baseline.length, 1);

  assert.equal(lens.validate({ absoluteTolerance: 25 }).length, 0);
  const strict = lens.validate({ absoluteTolerance: 19 });
  assert.equal(strict.length, 1);
  assert.deepEqual(strict[0]?.tolerance, { absolute: 19, relative: 0 });
  assert.notEqual(strict[0], baseline[0], 'override results are recomputed, not cached objects');
  assert.deepEqual(lens.validate(), baseline, 'override calls do not mutate the default cache');
  assert.deepEqual(lens.validate()[0]?.tolerance, { absolute: 0, relative: 0 });

  // A pending dirty bucket is not consumed by an override call.
  lens.addClaim(claim({ claimId: 'late:a', subjectKey: 'late', numericValue: 1, unit: 'ms', normalizedText: '1' }));
  lens.addClaim(claim({ claimId: 'late:b', subjectKey: 'late', numericValue: 2, unit: 'ms', normalizedText: '2' }));
  assert.equal(lens.validate({ absoluteTolerance: 1000 }).length, 0);
  const incremental = lens.validate();
  const full = lens.validate({});
  assert.equal(incremental.length, 2);
  assert.deepEqual(plain(incremental), plain(full));
  assert.deepEqual(incremental.map((item) => item.subjectKey), ['late', 'ov']);
  assert.deepEqual(incremental.find((item) => item.subjectKey === 'ov')?.tolerance, { absolute: 0, relative: 0 });
});

test('consistencyUnderlinePaintOps serializes hoverEvidence once for a 20-claim discrepancy', () => {
  const claims: ClaimRecord[] = [];
  for (let i = 0; i < 20; i += 1) {
    claims.push(claim({
      claimId: 'twenty:' + String(i).padStart(2, '0'),
      subjectKey: 'twenty',
      numericValue: i,
      unit: 'ms',
      normalizedText: String(i),
      qpcTick: i,
    }));
  }
  const lens = new ConsistencyLens({ claims });
  const discrepancies = lens.validate();
  assert.equal(discrepancies.length, 1);
  const discrepancy = discrepancies[0] as ConsistencyDiscrepancy;
  assert.equal(discrepancy.claims.length, 20);

  const original = JSON.stringify;
  let calls = 0;
  let ops: readonly PaintUpsertOp[] = [];
  try {
    JSON.stringify = ((value: unknown) => {
      calls += 1;
      return original(value);
    }) as unknown as typeof JSON.stringify;
    ops = consistencyUnderlinePaintOps(discrepancy);
  } finally {
    JSON.stringify = original;
  }

  assert.equal(ops.length, 20);
  assert.equal(calls, 1, 'hoverEvidence is serialized once for all 20 underline ops');
  const serialized = ops.map((op) => String(op.semantics?.parameters?.hoverEvidence));
  assert.equal(new Set(serialized).size, 1);
  const evidence = JSON.parse(serialized[0] as string) as { discrepancyId: string; claims: unknown[] };
  assert.equal(evidence.discrepancyId, discrepancy.discrepancyId);
  assert.equal(evidence.claims.length, 20);
});
