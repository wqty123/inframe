import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ConsistencyLens,
  consistencyHoverEvidencePaintOps,
  consistencyPaintOps,
  consistencyUnderlinePaintOps,
} from '../src/index.js';
import type { ClaimRecord, ConsistencyDiscrepancy, Rect } from '../src/index.js';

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

function discrepancyFixture(): ConsistencyDiscrepancy {
  const left = claim({
    claimId: 'claim:amount:a',
    subjectKey: 'amount.total',
    numericValue: 10,
    unit: 'USD',
    normalizedText: '10',
    hwnd: 31,
  });
  const right = claim({
    claimId: 'claim:amount:b',
    subjectKey: 'amount.total',
    numericValue: 20,
    unit: 'USD',
    normalizedText: '20',
    hwnd: 32,
    bounds: { x: 10, y: 80, width: 160, height: 30 },
    sourceRef: 'summary:amount',
    qpcTick: 4,
  });
  const lens = new ConsistencyLens({ claims: [left, right] });
  const discrepancy = lens.validate()[0];
  assert.ok(discrepancy, 'fixture must produce a consistency discrepancy');
  return discrepancy;
}

test('proposal67: pre-serialized hoverEvidenceJson yields identical PaintOps to the fallback path', () => {
  const discrepancy = discrepancyFixture();
  const hoverEvidenceJson = JSON.stringify(discrepancy.hoverEvidence);
  const options = {
    underlineThicknessPx: 3,
    inkRgb: [10, 20, 30] as const,
    ttlMs: 5000,
    zIndex: 777,
    opacity: 0.9,
  };

  assert.deepEqual(
    consistencyUnderlinePaintOps(discrepancy, options, hoverEvidenceJson),
    consistencyUnderlinePaintOps(discrepancy, options),
    'underline PaintOps must not depend on who serialized the evidence',
  );
  assert.deepEqual(
    consistencyHoverEvidencePaintOps(discrepancy, options, hoverEvidenceJson),
    consistencyHoverEvidencePaintOps(discrepancy, options),
    'hover-evidence PaintOps must not depend on who serialized the evidence',
  );
  assert.deepEqual(consistencyPaintOps(discrepancy, options), [
    ...consistencyUnderlinePaintOps(discrepancy, options),
    ...consistencyHoverEvidencePaintOps(discrepancy, options),
  ]);
  assert.equal(
    consistencyPaintOps(discrepancy, options).every(
      (op) => String(op.semantics?.parameters?.hoverEvidence) === hoverEvidenceJson,
    ),
    true,
  );
});

test('proposal67: a supplied hoverEvidenceJson is used verbatim by both paint lanes', () => {
  const discrepancy = discrepancyFixture();
  const sentinel = '{"sentinel":"pre-serialized"}';
  const underlines = consistencyUnderlinePaintOps(discrepancy, {}, sentinel);
  assert.equal(underlines.length, 2);
  assert.equal(
    underlines.every((op) => op.semantics?.parameters?.hoverEvidence === sentinel),
    true,
    'underline lane must reuse the supplied serialized evidence',
  );
  const [hover] = consistencyHoverEvidencePaintOps(discrepancy, {}, sentinel);
  assert.ok(hover);
  assert.equal(hover.semantics?.parameters?.hoverEvidence, sentinel);
});

test('proposal67: consistencyPaintOps stringifies discrepancy.hoverEvidence exactly once', () => {
  const discrepancy = discrepancyFixture();
  const originalStringify = JSON.stringify as unknown as (...args: unknown[]) => string;
  const json = JSON as unknown as { stringify: (...args: unknown[]) => string };
  let hoverSerializations = 0;
  json.stringify = (...args: unknown[]) => {
    if (args[0] === discrepancy.hoverEvidence) hoverSerializations += 1;
    return Reflect.apply(originalStringify, JSON, args) as string;
  };
  let ops;
  try {
    ops = consistencyPaintOps(discrepancy);
  } finally {
    json.stringify = originalStringify;
  }

  assert.equal(hoverSerializations, 1, 'underline and hover lanes must share one serialization');
  assert.ok(ops);
  assert.equal(ops.length, discrepancy.claims.length + 1);
  assert.equal(
    ops.every((op) => String(op.semantics?.parameters?.hoverEvidence) === JSON.stringify(discrepancy.hoverEvidence)),
    true,
  );
});

test('proposal67: each discrepancy in a batch is serialized once', () => {
  const first = discrepancyFixture();
  const second = discrepancyFixture();
  const originalStringify = JSON.stringify as unknown as (...args: unknown[]) => string;
  const json = JSON as unknown as { stringify: (...args: unknown[]) => string };
  let serializations = 0;
  json.stringify = (...args: unknown[]) => {
    if (args[0] === first.hoverEvidence || args[0] === second.hoverEvidence) serializations += 1;
    return Reflect.apply(originalStringify, JSON, args) as string;
  };
  try {
    consistencyPaintOps(first);
    consistencyPaintOps(second);
  } finally {
    json.stringify = originalStringify;
  }
  assert.equal(serializations, 2);
});
