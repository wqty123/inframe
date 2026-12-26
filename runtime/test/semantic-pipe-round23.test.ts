import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SemanticPipeBuffer,
  getSemanticPipeDiagnostics,
  resetSemanticPipeDiagnostics,
  toOverlayPatch,
  toStructuredJson,
} from '../src/semantic-pipe.js';
import type { SemanticPipePayload } from '../src/semantic-pipe.js';
import type { Rect } from '../src/types.js';

const SOURCE_BOUNDS: Rect = { x: 10, y: 20, width: 300, height: 120 };

function makePayload(overrides: Partial<SemanticPipePayload> = {}): SemanticPipePayload {
  return {
    pipeId: 'p1',
    sourceHwnd: 101,
    sourceBounds: SOURCE_BOUNDS,
    schemaKind: 'text',
    data: 'hello',
    provenance: { observer: 'ocr', confidence: 0.9 },
    qpcTick: 1234,
    ...overrides,
  };
}

function makeLargeTable(pipeId: string, rowCount: number): SemanticPipePayload {
  const columns = ['zeta', 'alpha', 'mid', 'id', 'score', 'empty'];
  const rows: unknown[][] = [];
  for (let i = 0; i < rowCount; i += 1) {
    rows.push([
      `row-${i}`,
      i % 7,
      { z: i, a: { y: i % 5, x: `n-${i}`, flag: i % 2 === 0 } },
      [i, i + 1, { deep: { z: i, a: 'value' } }],
      i * 0.5,
      null,
    ]);
  }
  return makePayload({
    pipeId,
    sourceHwnd: 101,
    schemaKind: 'table',
    data: { columns, rows },
    provenance: { zed: true, alpha: null, extra: { z: 1, a: 2 } },
    qpcTick: 77,
  });
}

test('round23 canonicalJson WeakMap cache skips repeated serialization of frozen table payloads', () => {
  resetSemanticPipeDiagnostics();
  const buffer = new SemanticPipeBuffer({ capacity: 4, ttlMs: 60_000, now: () => 10 });
  const stored = buffer.write(makeLargeTable('big-table', 240));

  // Lazy: writing validates and deep-freezes, but sorts no keys until someone asks.
  let stats = getSemanticPipeDiagnostics();
  assert.equal(stats.canonicalJsonCacheHits, 0);
  assert.equal(stats.canonicalJsonCacheMisses, 0);

  const patch1 = buffer.toOverlayPatch('big-table');
  assert.ok(patch1);
  const afterFirst = getSemanticPipeDiagnostics();
  assert.ok(afterFirst.canonicalJsonCacheMisses > 100, 'first projection memoises nested frozen objects');
  assert.ok(afterFirst.canonicalJsonCacheHits > 0, 'nested objects reused inside the first projection hit the cache');

  const patch2 = buffer.toOverlayPatch('big-table');
  assert.ok(patch2);
  const afterSecond = getSemanticPipeDiagnostics();
  assert.equal(afterSecond.canonicalJsonCacheMisses, afterFirst.canonicalJsonCacheMisses,
    'repeated toOverlayPatch sorts no keys again');
  assert.ok(afterSecond.canonicalJsonCacheHits > afterFirst.canonicalJsonCacheHits);
  assert.deepEqual(patch2, patch1);

  const structured = buffer.toStructuredJson('big-table');
  assert.ok(structured);
  assert.deepEqual(JSON.parse(structured), stored, 'cached JSON stays a lossless payload projection');
  assert.equal(String(patch1.semantics.parameters?.structuredJson), structured);

  const afterRead = getSemanticPipeDiagnostics();
  assert.equal(toStructuredJson(stored), structured);
  const afterStandalone = getSemanticPipeDiagnostics();
  assert.equal(afterStandalone.canonicalJsonCacheMisses, afterRead.canonicalJsonCacheMisses);
  assert.ok(afterStandalone.canonicalJsonCacheHits > afterRead.canonicalJsonCacheHits);
  assert.equal(buffer.read('big-table'), stored, 'Map lookup returns the same immutable payload object');

  // IPC compatibility: the embedded structuredJson is still ordinary JSON text.
  const wire = JSON.parse(JSON.stringify(patch1)) as typeof patch1;
  assert.deepEqual(wire, patch1);
  assert.equal(typeof wire.semantics.parameters?.structuredJson, 'string');
  assert.deepEqual(JSON.parse(String(wire.semantics.parameters?.structuredJson)), stored);
});

test('round23 canonicalJson cache never aliases mutable caller payloads', () => {
  const data = { z: [1, 2], a: { note: 'first' } };
  const payload = makePayload({ pipeId: 'mutable', data });
  const first = toStructuredJson(payload);
  data.a.note = 'second';
  data.z.push(3);
  const second = toStructuredJson(payload);
  assert.notEqual(first, second, 'a mutable caller payload is serialised fresh every time');
  assert.match(second, /second/);
  assert.match(second, /3/);

  // A shallow-frozen wrapper around mutable nested data must not enter the cache either.
  const wrapped: SemanticPipePayload = Object.freeze({ ...payload, data });
  const third = toStructuredJson(wrapped);
  data.a.note = 'third';
  const fourth = toStructuredJson(wrapped);
  assert.notEqual(third, fourth);
  assert.match(fourth, /third/);

  // The buffer's own deep-frozen copy is immune to later input mutation.
  const buffer = new SemanticPipeBuffer({ capacity: 2, ttlMs: 1_000, now: () => 0 });
  const stored = buffer.write(makePayload({ pipeId: 'owned', data }));
  const before = buffer.toStructuredJson('owned');
  data.a.note = 'after-write';
  assert.equal(buffer.toStructuredJson('owned'), before);
  assert.equal(buffer.read('owned'), stored);
});

test('round23 nextExpiryMs short-circuits expiry scans and evicts exactly at the deadline', () => {
  resetSemanticPipeDiagnostics();
  const buffer = new SemanticPipeBuffer({ capacity: 4, ttlMs: 100 });
  const a = buffer.write(makePayload({ pipeId: 'a', data: 'A' }), 1_000);
  const b = buffer.write(makePayload({ pipeId: 'b', data: 'B' }), 1_050);
  assert.equal(buffer.diagnostics.nextExpiryMs, 1_100);
  const binding = buffer.bindDropTarget('a', 202, { nowMs: 1_000 });
  assert.equal(binding.expiresAtMs, 1_100);
  assert.equal(buffer.diagnostics.nextExpiryMs, 1_100);

  const baseline = getSemanticPipeDiagnostics();
  for (let i = 0; i < 500; i += 1) assert.equal(buffer.evictExpired(1_099), 0);
  const afterShortCircuit = getSemanticPipeDiagnostics();
  assert.equal(afterShortCircuit.expiryPruneScans, baseline.expiryPruneScans, 'no entry walk before the deadline');
  assert.equal(afterShortCircuit.expiryPruneShortCircuits - baseline.expiryPruneShortCircuits, 500);
  assert.equal(afterShortCircuit.expiryPruneCalls - baseline.expiryPruneCalls, 500);
  assert.equal(buffer.read('a', 1_099), a);
  assert.equal(buffer.diagnostics.nextExpiryMs, 1_100);

  // Exact boundary: now === expiresAtMs expires (same rule as round20).
  assert.equal(buffer.evictExpired(1_100), 1, 'only a expires at 1100');
  const afterFirstExpiry = getSemanticPipeDiagnostics();
  assert.equal(afterFirstExpiry.expiryPruneScans, afterShortCircuit.expiryPruneScans + 1);
  assert.equal(buffer.read('a', 1_100), undefined);
  assert.equal(buffer.read('b', 1_100), b, 'b expires later at 1150');
  assert.equal(buffer.readDropTarget(202, 1_100), undefined);
  assert.equal(buffer.diagnostics.nextExpiryMs, 1_150);
  assert.equal(buffer.size, 1);

  const beforeSecondShortCircuit = getSemanticPipeDiagnostics();
  for (let i = 0; i < 50; i += 1) assert.equal(buffer.evictExpired(1_149), 0);
  const afterSecondShortCircuit = getSemanticPipeDiagnostics();
  assert.equal(afterSecondShortCircuit.expiryPruneScans, beforeSecondShortCircuit.expiryPruneScans);
  assert.equal(buffer.diagnostics.nextExpiryMs, 1_150);
  assert.equal(buffer.evictExpired(1_150), 1, 'b evicted exactly at its deadline');
  assert.equal(buffer.read('b', 1_150), undefined);
  assert.equal(buffer.diagnostics.nextExpiryMs, Number.POSITIVE_INFINITY);
  const final = getSemanticPipeDiagnostics();
  assert.equal(final.expiryPruneScans, afterSecondShortCircuit.expiryPruneScans + 1);
  assert.deepEqual(buffer.pipeIds(1_150), []);
  assert.equal(buffer.evictExpired(1_150), 0);
  assert.equal(getSemanticPipeDiagnostics().expiryPruneScans, final.expiryPruneScans,
    'an empty buffer short-circuits at Infinity');
});

test('round23 nextExpiryMs also tracks the earliest drop-binding deadline', () => {
  resetSemanticPipeDiagnostics();
  const buffer = new SemanticPipeBuffer({ capacity: 2, ttlMs: 100 });
  buffer.write(makePayload({ pipeId: 'a' }), 1_000);
  const binding = buffer.bindDropTarget('a', 202, { nowMs: 950 });
  assert.equal(binding.boundAtMs, 950);
  assert.equal(binding.expiresAtMs, 1_050);
  assert.equal(buffer.diagnostics.nextExpiryMs, 1_050);

  const baseline = getSemanticPipeDiagnostics();
  assert.equal(buffer.evictExpired(1_049), 0);
  assert.equal(getSemanticPipeDiagnostics().expiryPruneScans, baseline.expiryPruneScans);
  assert.equal(buffer.evictExpired(1_050), 0, 'the binding expires but its payload survives');
  assert.equal(getSemanticPipeDiagnostics().expiryPruneScans, baseline.expiryPruneScans + 1);
  assert.equal(buffer.read('a', 1_050)?.pipeId, 'a');
  assert.equal(buffer.readDropTarget(202, 1_050), undefined);
  assert.equal(buffer.diagnostics.nextExpiryMs, 1_100);
  assert.equal(buffer.evictExpired(1_100), 1);
  assert.equal(buffer.diagnostics.nextExpiryMs, Number.POSITIVE_INFINITY);
});

test('round23 pipeId and hwnd indexes answer reads and window eviction without entry scans', () => {
  const buffer = new SemanticPipeBuffer({ capacity: 512, ttlMs: 60_000, now: () => 5 });
  const payloads: SemanticPipePayload[] = [];
  for (let i = 0; i < 400; i += 1) {
    payloads.push(buffer.write(makePayload({ pipeId: 'p-' + i, data: 'd' + i })));
  }
  type Internals = {
    entries: Map<string, unknown>;
    entryIdsByHwnd: Map<number, Set<string>>;
  };
  const internals = buffer as unknown as Internals;
  assert.ok(internals.entries instanceof Map, 'entries are indexed by pipeId');
  assert.equal(internals.entries.size, 400);
  assert.equal(internals.entryIdsByHwnd.get(101)?.size, 400);

  // Any walk over the entry Map during a read would trip this iterator spy.
  const originalIterator = internals.entries[Symbol.iterator];
  Object.defineProperty(internals.entries, Symbol.iterator, {
    configurable: true,
    value: () => { throw new Error('entries iterated during read'); },
  });
  try {
    assert.equal(buffer.read('p-250'), payloads[250]);
    assert.equal(buffer.read('missing'), undefined);
    assert.equal(buffer.readDropTarget(999), undefined);
  } finally {
    delete (internals.entries as unknown as Record<PropertyKey, unknown>)[Symbol.iterator];
  }
  assert.equal(internals.entries[Symbol.iterator], originalIterator);
  assert.equal(buffer.list().length, 400);

  // The hwnd index keeps evictHwnd targeted at the closed window's own entries.
  assert.equal(buffer.evictHwnd(101), 400);
  assert.equal(internals.entries.size, 0);
  assert.equal(internals.entryIdsByHwnd.get(101), undefined);
  assert.equal(buffer.read('p-250'), undefined);
});
