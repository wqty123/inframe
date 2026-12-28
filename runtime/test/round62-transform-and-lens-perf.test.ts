import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ConsistencyLens,
  TRANSFORM_SKELETON_LABEL_CACHE_LIMIT,
  TransformInterlayerSession,
  consistencyHoverEvidencePaintOps,
  consistencyPaintOps,
  consistencyUnderlinePaintOps,
  transformSkeletonLabel,
  transformSkeletonLabelCacheSize,
} from '../src/index.js';
import type { ClaimRecord, ConsistencyDiscrepancy, PaintUpsertOp, Rect } from '../src/index.js';

const BOUNDS: Rect = { x: 100, y: 200, width: 300, height: 120 };
const TARGET = { elementId: 'round62:alpha', bounds: BOUNDS, sourceHwnd: 62 } as const;

test('round62 rollback clears buffered chunks/indexes, is idempotent, and re-enter projects fresh content', () => {
  const session = new TransformInterlayerSession({ target: TARGET });
  session.enter();
  session.pushChunk('stale 😀');
  assert.equal(session.content, 'stale 😀');
  assert.equal(session.chunkCount, 1);
  const firstRollback = session.rollback();
  assert.equal(firstRollback[0]?.op, 'remove');
  assert.equal(session.phase, 'rolled_back');
  assert.equal(session.content, '');
  assert.equal(session.chunkCount, 0);
  assert.equal(session.projectedContent, '');
  assert.deepEqual(session.rollback(), []);
  assert.equal(session.content, '');
  assert.equal(session.chunkCount, 0);
  session.enter();
  session.pushChunk('😀new');
  assert.equal(session.content, '😀new');
  assert.equal(session.chunkCount, 1);
  assert.equal(session.projectedContent, '😀new');
  session.adjustComplexity(0.5);
  assert.equal(session.projectedContent, '😀n');
});

test('round62 resetBuffer is idempotent and a following frame never sees old chunks or indexes', () => {
  const session = new TransformInterlayerSession({ target: TARGET });
  session.enter();
  session.pushChunk('a😀b');
  assert.equal(session.content, 'a😀b');
  const phaseBefore = session.phase;
  assert.equal(session.resetBuffer(), true);
  assert.equal(session.phase, phaseBefore);
  assert.equal(session.content, '');
  assert.equal(session.chunkCount, 0);
  assert.equal(session.resetBuffer(), false);
  session.pushChunk('c');
  assert.equal(session.content, 'c');
  assert.equal(session.chunkCount, 1);
  assert.equal(session.projectedContent, 'c');
  session.pushChunk('😀');
  assert.equal(session.content, 'c😀');
  session.adjustComplexity(0.5);
  assert.equal(session.projectedContent, 'c');
  session.dispose();
  assert.throws(() => session.resetBuffer(), /disposed/);
});

test('round62 skeletonLabelCache caches canonical locales, caps at 32, and evicts LRU entries', () => {
  const intl = Intl as unknown as { NumberFormat: typeof Intl.NumberFormat };
  const original = intl.NumberFormat;
  let calls = 0;
  intl.NumberFormat = function (...args: any[]): Intl.NumberFormat {
    calls += 1;
    return new (original as any)(...args);
  } as unknown as typeof Intl.NumberFormat;
  try {
    const victim = 'en-x-r62v0';
    const before = calls;
    const first = transformSkeletonLabel(victim);
    assert.equal(calls - before, 1, 'first canonical locale is computed once');
    assert.equal(transformSkeletonLabel(victim), first);
    assert.equal(calls - before, 1, 'second identical label reuses the cache');
    assert.equal(transformSkeletonLabel(victim.toUpperCase()), first);
    assert.equal(calls - before, 1, 'canonicalization shares the same cache entry');
    for (let index = 0; index < TRANSFORM_SKELETON_LABEL_CACHE_LIMIT; index += 1) {
      transformSkeletonLabel('en-x-r62b' + index.toString(36));
    }
    assert.equal(TRANSFORM_SKELETON_LABEL_CACHE_LIMIT, 32);
    assert.equal(transformSkeletonLabelCacheSize(), TRANSFORM_SKELETON_LABEL_CACHE_LIMIT);
    const afterFill = calls;
    assert.equal(transformSkeletonLabel(victim), first);
    assert.equal(calls, afterFill + 1, '32 newer labels evict the least-recently-used victim');
    const afterReload = calls;
    assert.equal(transformSkeletonLabel(victim), first);
    assert.equal(calls, afterReload, 'reloaded victim is a cache hit');
    assert.ok(transformSkeletonLabelCacheSize() <= 32);
  } finally {
    intl.NumberFormat = original;
  }
});

const CLAIM_BOUNDS: Rect = { x: 10, y: 20, width: 120, height: 24 };

function claim(overrides: Partial<ClaimRecord> & Pick<ClaimRecord, 'claimId' | 'subjectKey'>): ClaimRecord {
  return {
    hwnd: 62,
    bounds: CLAIM_BOUNDS,
    normalizedText: '100',
    sourceRef: 'round62:' + overrides.claimId,
    qpcTick: 1,
    ...overrides,
  };
}

function makeDiscrepancy(): ConsistencyDiscrepancy {
  const left = claim({
    claimId: 'round62:amount:a', subjectKey: 'round62.amount', numericValue: 10, unit: 'USD',
    normalizedText: '10', sourceRef: 'panel:amount', qpcTick: 10,
  });
  const right = claim({
    claimId: 'round62:amount:b', subjectKey: 'round62.amount', numericValue: 20, unit: 'USD',
    normalizedText: '20', sourceRef: 'summary:amount', qpcTick: 11,
    bounds: { x: 10, y: 80, width: 160, height: 30 }, hwnd: 63,
  });
  const found = new ConsistencyLens({ claims: [left, right] }).validate();
  assert.equal(found.length, 1);
  return found[0] as ConsistencyDiscrepancy;
}

function runCountingStringify<T>(fn: () => T): { value: T; calls: number } {
  const original = JSON.stringify;
  let calls = 0;
  let value: T;
  try {
    JSON.stringify = ((input: unknown, ...rest: unknown[]) => {
      calls += 1;
      return (original as (...args: unknown[]) => string)(input, ...rest);
    }) as unknown as typeof JSON.stringify;
    value = fn();
  } finally {
    JSON.stringify = original;
  }
  return { value: value!, calls };
}

test('round62 consistencyPaintOps serializes hoverEvidence once across underlines and hover op with identical output', () => {
  const discrepancy = makeDiscrepancy();
  const options = { underlineThicknessPx: 3, inkRgb: [10, 20, 30] as const, ttlMs: 5000, zIndex: 777, opacity: 0.9 };
  const baseline = consistencyPaintOps(discrepancy, options);
  assert.equal(baseline.length, 3);
  assert.equal(baseline[0]?.op, 'upsert');
  assert.equal(baseline[2]?.kind, 'text');
  const expectedEvidence = JSON.stringify(discrepancy.hoverEvidence);
  for (const op of baseline) assert.equal(op.semantics?.parameters?.hoverEvidence, expectedEvidence);

  const combined = runCountingStringify(() => consistencyPaintOps(discrepancy, options));
  assert.equal(combined.calls, 1, 'underlines + hover evidence share one serialization');
  assert.deepEqual(combined.value, baseline);
  assert.equal(JSON.stringify(combined.value), JSON.stringify(baseline));

  const underlines = runCountingStringify(() => consistencyUnderlinePaintOps(discrepancy, options));
  assert.equal(underlines.calls, 1);
  assert.deepEqual(underlines.value, baseline.slice(0, 2));
  const hover = runCountingStringify(() => consistencyHoverEvidencePaintOps(discrepancy, options));
  assert.equal(hover.calls, 1);
  assert.deepEqual(hover.value, baseline.slice(2));
  assert.equal(JSON.parse(String(hover.value[0]?.semantics?.parameters?.hoverEvidence)).claims.length, 2);
  assert.deepEqual(consistencyPaintOps(discrepancy, { ...options, opacity: 0.5 }).map((op) => op.opacity), [0.5, 0.5, 0.5]);
});
