import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ConsistencyLens,
  consistencyHoverEvidencePaintOps,
  consistencyPaintOps,
  consistencyUnderlinePaintOps,
  isWithinConsistencyTolerance,
  normalizeConsistencyText,
  validateConsistency,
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

test('numeric deviation is deterministic, tolerant, and includes baseline evidence', () => {
  const low = claim({
    claimId: 'claim:total:a',
    hwnd: 11,
    subjectKey: 'invoice.total',
    numericValue: 100,
    unit: 'USD',
    normalizedText: '100',
    sourceRef: 'panel:total',
    qpcTick: 10,
  });
  const high = claim({
    claimId: 'claim:total:b',
    hwnd: 12,
    subjectKey: 'invoice.total',
    numericValue: 120,
    unit: 'usd',
    normalizedText: '120',
    sourceRef: 'summary:total',
    qpcTick: 11,
  });
  const unrelated = claim({
    claimId: 'claim:other:c',
    hwnd: 12,
    subjectKey: 'invoice.tax',
    numericValue: 999,
    unit: 'USD',
    normalizedText: '999',
    qpcTick: 12,
  });
  const lens = new ConsistencyLens({ absoluteTolerance: 0.5, relativeTolerance: 0.01, claims: [low, high, unrelated] });

  const discrepancies = lens.validate();
  assert.equal(discrepancies.length, 1);
  const discrepancy = discrepancies[0] as ConsistencyDiscrepancy;
  assert.equal(discrepancy.kind, 'numeric-deviation');
  assert.equal(discrepancy.subjectKey, 'invoice.total');
  assert.equal(discrepancy.id, discrepancy.discrepancyId);
  assert.deepEqual(discrepancy.claimIds, ['claim:total:a', 'claim:total:b']);
  assert.deepEqual(discrepancy.numericValues, [100, 120]);
  assert.deepEqual(discrepancy.units, ['usd'], 'units are canonicalized before comparison');
  assert.equal(discrepancy.baselineClaimId, 'claim:total:a');
  assert.equal(discrepancy.baselineValue, 100);
  assert.equal(discrepancy.maxAbsoluteDeviation, 20);
  assert.ok(Math.abs((discrepancy.maxRelativeDeviation as number) - 20 / 120) < 1e-12);
  assert.deepEqual(discrepancy.tolerance, { absolute: 0.5, relative: 0.01 });
  assert.equal(discrepancy.hoverEvidence.claims.length, 2);
  assert.deepEqual(discrepancy.hoverEvidence.claims.map((item) => item.sourceRef), ['panel:total', 'summary:total']);
  assert.match(discrepancy.message, /Numeric deviation/);

  // Per-call tolerance overrides make the same snapshot pass (relative 20/120 = 16.7%).
  assert.equal(lens.validate({ relativeTolerance: 0.2 }).length, 0);
  assert.equal(validateConsistency([low, high], { absoluteTolerance: 25 }).length, 0);
  assert.equal(validateConsistency([low, high], { relativeTolerance: 0.2 }).length, 0);
  assert.equal(validateConsistency([low, high], { absoluteTolerance: 19.9 }).length, 1);
});

test('unit mismatch is a unit-conflict and does not invent a numeric-deviation', () => {
  const milliseconds = claim({
    claimId: 'claim:latency:ms',
    subjectKey: 'render.latency',
    numericValue: 5,
    unit: 'ms',
    normalizedText: '5 ms',
  });
  const seconds = claim({
    claimId: 'claim:latency:s',
    subjectKey: 'render.latency',
    numericValue: 5,
    unit: 'S',
    normalizedText: '5 s',
  });
  const lens = new ConsistencyLens({ absoluteTolerance: 0, relativeTolerance: 0 });
  lens.addClaim(milliseconds);
  lens.addClaim(seconds);

  const discrepancies = lens.validate();
  assert.equal(discrepancies.length, 1);
  const discrepancy = discrepancies[0] as ConsistencyDiscrepancy;
  assert.equal(discrepancy.kind, 'unit-conflict');
  assert.deepEqual(discrepancy.units, ['ms', 's']);
  assert.deepEqual(discrepancy.claimIds, ['claim:latency:ms', 'claim:latency:s']);
  assert.match(discrepancy.message, /Unit conflict/);

  // Case/whitespace-only unit spellings are the same unit, not a conflict.
  const same = new ConsistencyLens();
  same.addClaim({ ...milliseconds, claimId: 'claim:latency:ms2', unit: ' MS ' });
  same.addClaim(milliseconds);
  assert.equal(same.validate().length, 0);
});

test('within-tolerance numeric values and equivalent text never produce false positives', () => {
  const a = claim({ claimId: 'claim:close:a', subjectKey: 'chart.y', numericValue: 1000, unit: 'ms', normalizedText: '1000' });
  const b = claim({ claimId: 'claim:close:b', subjectKey: 'chart.y', numericValue: 1000.5, unit: 'ms', normalizedText: '1000.5' });

  // Diff 0.5 is accepted at the inclusive absolute boundary.
  assert.equal(isWithinConsistencyTolerance(1000, 1000.5, { absolute: 0.5 }), true);
  assert.equal(isWithinConsistencyTolerance(1000, 1000.6, { absolute: 0.5 }), false);
  const lens = new ConsistencyLens({ absoluteTolerance: 0.5, relativeTolerance: 0 });
  lens.addClaim(a);
  lens.addClaim(b);
  assert.deepEqual(lens.validate(), []);

  // Relative-only tolerance: 1000 -> 1010 is 0.9901% (within 1%), not a conflict.
  assert.equal(isWithinConsistencyTolerance(1000, 1009.9, { relative: 0.01 }), true);
  assert.equal(isWithinConsistencyTolerance(1000, 1011, { relative: 0.01 }), false);
  const relative = new ConsistencyLens({ relativeTolerance: 0.01 });
  relative.addClaim(a);
  relative.addClaim({ ...b, claimId: 'claim:close:c', numericValue: 1009.9, normalizedText: '1009.9' });
  assert.equal(relative.validate().length, 0);

  // Default tolerance is exact, and differing text alone never overrides numeric checks.
  const exact = new ConsistencyLens();
  exact.addClaim(a);
  exact.addClaim({ ...b, normalizedText: 'a completely different label' });
  assert.equal(exact.validate().length, 1);
});

test('explicit text values conflict after deterministic normalization and agree when equivalent', () => {
  const paid = claim({
    claimId: 'claim:status:a',
    subjectKey: 'order.status',
    normalizedText: 'Paid',
    hwnd: 21,
    qpcTick: 1,
  });
  const paidAgain = claim({
    claimId: 'claim:status:b',
    subjectKey: 'order.status',
    normalizedText: '  paid. ',
    hwnd: 22,
    qpcTick: 2,
  });
  assert.equal(normalizeConsistencyText('  PAID. '), 'paid');

  const lens = new ConsistencyLens({ claims: [paid, paidAgain] });
  assert.equal(lens.validate().length, 0, 'case, whitespace and trailing punctuation are equivalent');

  const unpaid = claim({
    claimId: 'claim:status:c',
    subjectKey: 'order.status',
    normalizedText: 'UNPAID',
    hwnd: 23,
    qpcTick: 3,
  });
  lens.addClaim(unpaid);
  const discrepancies = lens.validate();
  assert.equal(discrepancies.length, 1);
  const discrepancy = discrepancies[0] as ConsistencyDiscrepancy;
  assert.equal(discrepancy.kind, 'value-conflict');
  assert.deepEqual(discrepancy.normalizedTexts, ['paid', 'unpaid']);
  assert.deepEqual(discrepancy.claimIds, ['claim:status:a', 'claim:status:b', 'claim:status:c']);
  assert.deepEqual(discrepancy.numericValues, []);
  assert.match(discrepancy.message, /Explicit value conflict/);
});

test('discrepancy projects to frameless ink underline and hover-evidence PaintOps only', () => {
  const left = claim({ claimId: 'claim:amount:a', subjectKey: 'amount.total', numericValue: 10, unit: 'USD', normalizedText: '10', hwnd: 31 });
  const right = claim({
    claimId: 'claim:amount:b', subjectKey: 'amount.total', numericValue: 20, unit: 'USD', normalizedText: '20', hwnd: 32,
    bounds: { x: 10, y: 80, width: 160, height: 30 }, sourceRef: 'summary:amount', qpcTick: 4,
  });
  const lens = new ConsistencyLens({ claims: [left, right] });
  const discrepancy = lens.validate()[0] as ConsistencyDiscrepancy;

  const opts = { underlineThicknessPx: 3, inkRgb: [10, 20, 30] as const, ttlMs: 5000, zIndex: 777, opacity: 0.9 };
  const underlines = consistencyUnderlinePaintOps(discrepancy, opts);
  assert.equal(underlines.length, 2);
  assert.equal(underlines.every((op) => op.semantics?.parameters?.consistency === 'underline'), true);
  assert.equal(consistencyHoverEvidencePaintOps(discrepancy, opts).length, 1);

  const ops = consistencyPaintOps(discrepancy, opts);
  assert.equal(ops.length, 3, 'two claim underlines plus one hover-evidence text');

  for (const op of underlines) {
    assert.equal(op.op, 'upsert');
    assert.equal(op.kind, 'outline', 'a thin underline strip, not a card');
    assert.equal(op.rect.height, 3);
    assert.equal(op.rect.width, op.semantics?.sourceRect?.width);
    const sourceClaimId = op.semantics?.sourceObjectId as string;
    const sourceClaim = sourceClaimId === left.claimId ? left : right;
    assert.equal(op.rect.y, sourceClaim.bounds.y + sourceClaim.bounds.height - 3);
    assert.equal(op.rect.x, sourceClaim.bounds.x);
    assert.equal(op.style?.backgroundRgb, undefined, 'no default card background');
    assert.equal(Object.hasOwn(op.style ?? {}, 'backgroundRgb'), false);
    assert.equal(op.surfaceMode, undefined, 'no paper backdrop surface mode');
    assert.equal(op.anchor, undefined);
    assert.deepEqual(op.style?.accentRgb, [10, 20, 30]);
    assert.equal(op.opacity, 0.9);
    assert.equal(op.zIndex, 777);
    assert.equal(op.ttlMs, 5000);
    assert.equal(op.semantics?.role, 'annotation');
    assert.equal(op.semantics?.parameters?.hoverOnly, true);
    const evidence = JSON.parse(String(op.semantics?.parameters?.hoverEvidence));
    assert.equal(evidence.discrepancyId, discrepancy.discrepancyId);
    assert.equal(evidence.claims.length, 2);
  }

  const [evidenceOp] = consistencyHoverEvidencePaintOps(discrepancy, opts);
  assert.ok(evidenceOp);
  assert.equal(evidenceOp.kind, 'text', 'frameless ink text is the default for kind text');
  assert.equal(evidenceOp.style?.backgroundRgb, undefined);
  assert.equal(Object.hasOwn(evidenceOp.style ?? {}, 'backgroundRgb'), false);
  assert.equal(evidenceOp.surfaceMode, undefined);
  assert.equal(evidenceOp.anchor, undefined);
  assert.equal(evidenceOp.semantics?.role, 'hint');
  assert.equal(evidenceOp.semantics?.parameters?.consistency, 'hover-evidence');
  assert.equal(evidenceOp.semantics?.parameters?.hoverOnly, true);
  assert.match(evidenceOp.content, /Numeric deviation/);
  assert.match(evidenceOp.content, /Evidence:/);
  assert.equal(evidenceOp.style?.textRgb?.[0], 10);
  assert.equal(evidenceOp.rect.width >= 160, true);
  assert.equal(evidenceOp.zIndex, 778);

  // No popup/focus-stealing fields anywhere in the projected evidence surface.
  for (const op of ops) {
    assert.equal(Object.hasOwn(op, 'focus'), false);
    assert.equal(Object.hasOwn(op, 'autoFocus'), false);
    assert.equal(Object.hasOwn(op, 'modal'), false);
    assert.equal(Object.hasOwn(op, 'popup'), false);
    assert.notEqual(op.semantics?.role, 'portal');
    assert.equal(op.op, 'upsert');
  }
});

test('evictHwnd cleans only that hwnd bucket and both indexes stay coherent', () => {
  const closedAlpha = claim({ claimId: 'claim:a:101', hwnd: 101, subjectKey: 'alpha', numericValue: 10, unit: 'ms', normalizedText: '10' });
  const closedBeta = claim({ claimId: 'claim:b:101', hwnd: 101, subjectKey: 'beta', numericValue: 5, unit: 'ms', normalizedText: '5' });
  const liveAlpha = claim({ claimId: 'claim:a:102', hwnd: 102, subjectKey: 'alpha', numericValue: 20, unit: 'ms', normalizedText: '20' });
  const liveGamma = claim({ claimId: 'claim:g:102', hwnd: 102, subjectKey: 'gamma', numericValue: 99, unit: 'ms', normalizedText: '99' });
  const untouched: ClaimRecord[] = [];
  for (let i = 0; i < 40; i += 1) {
    untouched.push(claim({ claimId: 'claim:u:' + i, hwnd: 103, subjectKey: 'u' + i, numericValue: i, normalizedText: String(i) }));
  }
  const lens = new ConsistencyLens({ claims: [closedAlpha, closedBeta, liveAlpha, liveGamma, ...untouched] });
  const survivorBefore = lens.claimsForHwnd(102);
  assert.equal(lens.validate().length, 1, 'the same subject across windows initially flags alpha');

  assert.equal(lens.evictHwnd(101), 2);
  assert.equal(lens.size, 42);
  assert.deepEqual(lens.claimsForHwnd(101), []);
  assert.deepEqual(lens.hwnds(), [102, 103]);
  assert.equal(lens.claimsForHwnd(102).length, 2);
  assert.equal(lens.claimsForHwnd(102)[0], survivorBefore[0], 'other windows keep reference identity');
  assert.equal(lens.claimsForHwnd(102)[1], survivorBefore[1]);
  assert.deepEqual(lens.claimsForSubject('alpha').map((item) => item.claimId), ['claim:a:102']);
  assert.equal(lens.claimsForSubject('beta').length, 0);
  assert.equal(lens.subjectKeys().includes('beta'), false);
  assert.equal(lens.subjectKeys().includes('alpha'), true);
  assert.equal(lens.validate().length, 0, 'no ghost alpha claim remains after window close');
  assert.equal(lens.evictHwnd(101), 0, 'repeated eviction is idempotent');
  assert.equal(lens.removeClaim('claim:a:102'), true);
  assert.equal(lens.claimsForSubject('alpha').length, 0);
});

test('2,000 claims validate locally in under 50 ms', (t) => {
  const claims: ClaimRecord[] = [];
  for (let i = 0; i < 2000; i += 1) {
    const subject = 'bench.subject.' + Math.floor(i / 4);
    const slot = i % 4;
    let kind = Math.floor(i / 4) % 4;
    // Keep most subjects clean so the benchmark remains a 2,000-claim scan even when the test runner is CPU-starved.
    if (Math.floor(i / 4) >= 24) kind = 1;
    const bounds: Rect = { x: i % 97, y: i % 61, width: 40, height: 18 };
    if (kind === 0) {
      claims.push(claim({
        claimId: 'bench:' + i, hwnd: 500 + slot, subjectKey: subject, bounds,
        numericValue: 100 + slot * 10, unit: 'ms', normalizedText: String(100 + slot * 10), qpcTick: i,
      }));
    } else if (kind === 1) {
      claims.push(claim({
        claimId: 'bench:' + i, hwnd: 500 + slot, subjectKey: subject, bounds,
        numericValue: 1000 + slot, unit: 'ms', normalizedText: String(1000 + slot), qpcTick: i,
      }));
    } else if (kind === 2) {
      claims.push(claim({
        claimId: 'bench:' + i, hwnd: 500 + slot, subjectKey: subject, bounds,
        numericValue: 5, unit: slot % 2 === 0 ? 'ms' : 's', normalizedText: '5', qpcTick: i,
      }));
    } else {
      claims.push(claim({
        claimId: 'bench:' + i, hwnd: 500 + slot, subjectKey: subject, bounds,
        normalizedText: slot % 2 === 0 ? 'paid' : 'unpaid', sourceRef: 'bench:source', qpcTick: i,
      }));
    }
  }

  const lens = new ConsistencyLens({ absoluteTolerance: 0, relativeTolerance: 0.01 });
  const ingestStarted = performance.now();
  for (const item of claims) lens.addClaim(item);
  const ingestMs = performance.now() - ingestStarted;
  assert.equal(lens.size, 2000);

  const started = performance.now();
  const discrepancies = lens.validate();
  const elapsedMs = performance.now() - started;
  t.diagnostic('2,000-claim validate: ' + elapsedMs.toFixed(2) + ' ms (ingest ' + ingestMs.toFixed(2) + ' ms); discrepancies ' + discrepancies.length);
  assert.equal(discrepancies.length, 18, '6 numeric, 6 unit and 6 value conflicts remain among the 2,000 claims');
  assert.equal(discrepancies.filter((item) => item.kind === 'numeric-deviation').length, 6);
  assert.equal(discrepancies.filter((item) => item.kind === 'unit-conflict').length, 6);
  assert.equal(discrepancies.filter((item) => item.kind === 'value-conflict').length, 6);
  assert.ok(elapsedMs < 50, 'local validation took ' + elapsedMs.toFixed(2) + ' ms (expected < 50 ms)');
});
