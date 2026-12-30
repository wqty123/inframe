import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { NewtypeRuntime, digestCanonicalValue, overlayStateHash } from '../src/index.js';
import type { PaintUpsertOp } from '../src/index.js';

/** Verbatim pre-ADR-10 oracle: recursive sorted-key JSON + SHA-256. */
function legacyStableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map(legacyStableJson).join(',') + ']';
  const record = value as Record<string, unknown>;
  return '{' + Object.keys(record).sort().map((key) => JSON.stringify(key) + ':' + legacyStableJson(record[key])).join(',') + '}';
}

function legacyDigest(value: unknown): string {
  return createHash('sha256').update(legacyStableJson(value)).digest('hex');
}

function show(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

type ObserveDigestAccess = { observeFieldDigest(name: string, value: unknown): string };

function fieldDigest(rt: NewtypeRuntime, name: string, value: unknown): string {
  return (rt as unknown as ObserveDigestAccess).observeFieldDigest(name, value);
}

test('round41 ADR-10 digestCanonicalValue matches the legacy stableJson+SHA oracle on boundary values', () => {
  const sparse: unknown[] = [];
  sparse[2] = 'x';
  const nullProto = Object.create(null) as Record<string, unknown>;
  nullProto.b = 2;
  nullProto.a = 1;
  const cases: unknown[] = [
    undefined, null, true, false,
    0, -0, 1, -1, 1.5, NaN, Infinity, -Infinity,
    1e21, 1e-7, 5e-324, Number.MAX_VALUE, Number.MIN_VALUE, Number.MAX_SAFE_INTEGER, 0.1 + 0.2, 123.456e-10,
    '', 'plain', 'quote " escape', 'back\\slash', 'line\nbreak\t\r\b\f', '\u0000\u001f', '😀', '\ud800', '\udfff', 'é',
    Symbol('symbol'), () => 1,
    [], [1, 2, 3], [null, undefined, NaN, 'x'], [undefined, null], [1, , 3], sparse,
    {}, { a: 1 }, { b: 2, a: 1 },
    { a: undefined, b: null, c: [undefined, , null] },
    { 'a"b': 'x', '\\': 1, 'é': 2, '10': 'ten', '2': 'two' },
    { nested: { z: [1, { b: 2, a: 1 }], a: null } },
    nullProto,
    new Date(0), new Number(3),
  ];
  for (const value of cases) {
    assert.equal(digestCanonicalValue(value), legacyDigest(value), 'oracle mismatch for ' + show(value));
  }
  // Legacy's JSON.stringify(undefined) ?? 'null' equivalence classes.
  assert.equal(digestCanonicalValue(undefined), legacyDigest(null));
  assert.equal(digestCanonicalValue({ a: undefined }), digestCanonicalValue({ a: null }));
  assert.equal(digestCanonicalValue([undefined]), digestCanonicalValue([null]));
  // Sparse holes stay holes (they do not become null entries).
  assert.notEqual(digestCanonicalValue(sparse), digestCanonicalValue([undefined, undefined, 'x']));
  assert.equal(legacyStableJson(sparse), '[,,"x"]');
  // Every UTF-16 code unit: string escaping fast path must equal JSON.stringify.
  const allCodeUnits = Array.from({ length: 0x10000 }, (_, i) => String.fromCharCode(i));
  assert.equal(digestCanonicalValue(allCodeUnits), legacyDigest(allCodeUnits));
});

test('round41 ADR-10 canonical digest fuzz matches the legacy oracle across nested shapes', () => {
  let seed = 0x9e3779b9;
  const rand = (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const keys = ['a', 'b', 'z', '10', '2', 'a"b', 'back\\slash', 'é', '😀', '', ' '];
  const primitives: unknown[] = [
    null, undefined, true, false, 0, -0, 1, -1, 1.5, NaN, Infinity, -Infinity,
    '', 'plain', 'a"b', 'line\nbreak', '\u0000', '😀', '\ud800',
  ];
  const makeValue = (depth: number): unknown => {
    const pick = rand();
    if (depth <= 0 || pick < 0.45) return primitives[Math.floor(rand() * primitives.length)];
    if (pick < 0.72) {
      const length = Math.floor(rand() * 4);
      const array: unknown[] = [];
      for (let i = 0; i < length; i += 1) array.push(rand() < 0.15 ? undefined : makeValue(depth - 1));
      if (rand() < 0.2) {
        const hole: unknown[] = [];
        hole[length + 1] = makeValue(depth - 1);
        return hole;
      }
      return array;
    }
    const object: Record<string, unknown> = rand() < 0.1 ? Object.create(null) as Record<string, unknown> : {};
    const count = Math.floor(rand() * 5);
    for (let i = 0; i < count; i += 1) {
      object[keys[Math.floor(rand() * keys.length)]!] = makeValue(depth - 1);
    }
    return object;
  };
  for (let i = 0; i < 200; i += 1) {
    const value = makeValue(4);
    assert.equal(digestCanonicalValue(value), legacyDigest(value), 'fuzz oracle mismatch at sample ' + i);
  }
});

test('round41 ADR-10 canonical digest is independent of object key insertion order at every depth', () => {
  const first = { z: 1, a: { y: [{ b: 2, a: 1 }], x: null }, m: 'text', q: { d: 4, c: 3 } };
  const second = { q: { c: 3, d: 4 }, m: 'text', a: { x: null, y: [{ a: 1, b: 2 }] }, z: 1 };
  assert.equal(digestCanonicalValue(first), digestCanonicalValue(second));
  assert.equal(digestCanonicalValue(first), legacyDigest(first));
  // Arrays are ordered sequences, so reordering them does change the digest.
  assert.notEqual(digestCanonicalValue([1, 2]), digestCanonicalValue([2, 1]));
});

test('round41 ADR-10 canonical digest changes for leaf, key, and array-order edits', () => {
  const base = { a: 1, b: { c: [1, 2, { d: 'x' }], e: true }, f: null };
  const baseDigest = digestCanonicalValue(base);
  const mutations: unknown[] = [
    { ...base, a: 2 },
    { ...base, a: '1' },
    { ...base, g: 0 },
    { a: 1, b: { c: [1, 2, { d: 'x' }], e: true } },
    { ...base, b: { ...base.b, c: [1, 2, { d: 'y' }] } },
    { ...base, b: { ...base.b, c: [2, 1, { d: 'x' }] } },
    { ...base, b: { ...base.b, c: [1, 2, { d: 'x' }, null] } },
    { ...base, b: { ...base.b, e: false } },
    { ...base, b: { ...base.b, c: [1, 2, { e: 'x' }] } },
    { ...base, f: 0 },
    { ...base, f: false },
  ];
  for (const mutation of mutations) {
    assert.notEqual(digestCanonicalValue(mutation), baseDigest, 'digest did not change for ' + show(mutation));
  }
});

test('round41 ADR-10 observe field digests keep volatile normalization and react to nonvolatile edits', () => {
  const rt = new NewtypeRuntime();

  const focus = { ts: 1000, pointer: { x: 1, y: 2 }, selection: null, gaze: null, resolvedCandidate: null, deicticRefs: [] };
  assert.equal(fieldDigest(rt, 'focus', focus), fieldDigest(rt, 'focus', { ...focus, ts: 5000 }));
  assert.notEqual(fieldDigest(rt, 'focus', focus), fieldDigest(rt, 'focus', { ...focus, pointer: { x: 9, y: 9 } }));

  const blockage = { detected: true, regressionSaccades: 2, dwellMs: 50, hint: 'hint', expiresTs: 1000 };
  assert.equal(fieldDigest(rt, 'cognitiveBlockage', blockage), fieldDigest(rt, 'cognitiveBlockage', { ...blockage, expiresTs: 99999 }));
  assert.notEqual(fieldDigest(rt, 'cognitiveBlockage', blockage), fieldDigest(rt, 'cognitiveBlockage', { ...blockage, detected: false }));
  assert.notEqual(fieldDigest(rt, 'cognitiveBlockage', blockage), fieldDigest(rt, 'cognitiveBlockage', { ...blockage, hint: 'different' }));

  const objects = [
    { objectId: 'o1', lastSeenTs: 10, label: 'A', box: { x: 0, y: 0, width: 10, height: 10 } },
    { objectId: 'o2', lastSeenTs: 11, label: 'B', box: { x: 20, y: 0, width: 10, height: 10 } },
  ];
  assert.equal(
    fieldDigest(rt, 'spatialObjects', objects),
    fieldDigest(rt, 'spatialObjects', objects.map((object) => ({ ...object, lastSeenTs: 9999 }))),
  );
  assert.notEqual(
    fieldDigest(rt, 'spatialObjects', objects),
    fieldDigest(rt, 'spatialObjects', [{ ...objects[0]!, label: 'Z' }, objects[1]!]),
  );

  const jobs = [{ jobId: 'j1', status: 'running', elapsedMs: 5, progress: { done: 1, total: 4 } }];
  assert.equal(fieldDigest(rt, 'backgroundJobs', jobs), fieldDigest(rt, 'backgroundJobs', [{ ...jobs[0]!, elapsedMs: 9999 }]));
  assert.notEqual(fieldDigest(rt, 'backgroundJobs', jobs), fieldDigest(rt, 'backgroundJobs', [{ ...jobs[0]!, status: 'done' }]));

  const overlay: PaintUpsertOp = {
    op: 'upsert', id: 'card-1', kind: 'callout',
    rect: { x: 0, y: 0, width: 100, height: 40 },
    content: 'hello', createdAt: 1,
  };
  assert.equal(fieldDigest(rt, 'activeOverlays', [overlay]), fieldDigest(rt, 'activeOverlays', [{ ...overlay, createdAt: 9999 }]));
  assert.equal(fieldDigest(rt, 'activeOverlays', [overlay]), [overlay].map((op) => overlayStateHash(op)).join('|'));
  assert.notEqual(fieldDigest(rt, 'activeOverlays', [overlay]), fieldDigest(rt, 'activeOverlays', [{ ...overlay, content: 'changed' }]));
  assert.equal(fieldDigest(rt, 'activeOverlays', []), '');

  const { createdAt: _createdAt, ...overlayRest } = overlay;
  assert.equal(overlayStateHash(overlay), legacyDigest(overlayRest).slice(0, 16));
  assert.equal(overlayStateHash(overlay), overlayStateHash({ ...overlay, createdAt: 42 }));
  assert.equal(fieldDigest(rt, 'recentSignalsCount', 3), legacyDigest(3).slice(0, 32));
  assert.match(fieldDigest(rt, 'focus', focus), /^[0-9a-f]{32}$/);
});

test('round41 ADR-10 observe rev/sinceRev stays unchanged for volatile timestamps and changes on real content', async () => {
  const rt = new NewtypeRuntime();
  await rt.start();
  try {
    rt.ingestSceneCandidates([
      { id: 'win', kind: 'uia.Window', label: 'Doc', box: { x: 0, y: 0, width: 1000, height: 800 } },
      { id: 'btn-save', kind: 'uia.Button', label: 'Save', box: { x: 450, y: 320, width: 60, height: 24 } },
    ], 101);
    rt.attention.ingest({ kind: 'pointer', x: 470, y: 330, ts: 990 });
    const first = rt.observe({ viewMode: 'full' }, 1000);
    const quiet = rt.observe({ viewMode: 'full', sinceRev: first.rev }, 1001);
    assert.deepEqual(Object.keys(quiet).sort(), ['rev', 'ts', 'viewMode']);
    assert.equal(quiet.rev, first.rev);

    rt.ingestUiEvents([{ cardId: 'quiz-1', action: 'quiz_submit', selectedIds: ['a'], tsMs: 1002 }]);
    const changed = rt.observe({ viewMode: 'full', sinceRev: first.rev }, 1003);
    assert.ok(changed.rev > first.rev);
    assert.equal(changed.uiEvents?.length, 1);
    assert.equal(changed.uiEvents?.[0]?.action, 'quiz_submit');
    assert.equal('activeOverlays' in changed, false);
  } finally {
    await rt.stop();
  }
});

/** 512-node synthetic observe payload: nested boxes/metadata + a 512-key byId map. */
function synthetic512NodePayload(): unknown {
  const nodes = Array.from({ length: 512 }, (_, i) => ({
    id: `uia:4242:${i}`,
    kind: i % 5 === 0 ? 'uia.Button' : i % 5 === 1 ? 'uia.Text' : 'ocr.word',
    label: `Control ${i} — résumé`,
    text: `Control ${i} — résumé`,
    box: { x: (i % 20) * 30, y: Math.floor(i / 20) * 24, width: 28 + (i % 7), height: 22 + (i % 3) },
    prior: (i % 11) / 11,
    flags: { visible: i % 2 === 0, enabled: i % 3 !== 0, selected: i % 13 === 0, focused: i === 256 },
    tags: ['uia', `bucket-${i % 8}`, null, undefined],
    relations: { parent: i > 0 ? `uia:4242:${i - 1}` : null, depth: i % 5, children: [] },
    meta: { hwnd: 101, confidence: i % 4 === 0 ? null : 0.5, patterns: ['Invoke', 'Value'], extra: { note: 'alpha beta', n: i } },
  }));
  const byId: Record<string, unknown> = {};
  for (const [i, node] of nodes.entries()) byId[node.id] = { index: i, label: node.label };
  return { ts: 1_700_000_000_000, hwnd: 101, view: 'delta', nodes, byId, summary: { total: 512, changed: 3, windowTitle: 'Round41 — observe digest' } };
}

test('round41 ADR-10 512-node synthetic payload: streaming canonical SHA beats legacy stableJson+SHA', (t) => {
  const payload = synthetic512NodePayload();
  assert.equal((payload as { nodes: unknown[] }).nodes.length, 512);
  assert.equal(digestCanonicalValue(payload), legacyDigest(payload));

  const legacy = (value: unknown): string => createHash('sha256').update(legacyStableJson(value)).digest('hex');
  const streaming = digestCanonicalValue;
  const iterations = 3;
  const rounds = 7;
  for (let i = 0; i < 3; i += 1) {
    legacy(payload);
    streaming(payload);
  }
  const legacyTimes: number[] = [];
  const streamingTimes: number[] = [];
  const measure = (fn: (value: unknown) => string): number => {
    const start = performance.now();
    for (let i = 0; i < iterations; i += 1) fn(payload);
    return (performance.now() - start) / iterations;
  };
  for (let round = 0; round < rounds; round += 1) {
    if (round % 2 === 0) {
      legacyTimes.push(measure(legacy));
      streamingTimes.push(measure(streaming));
    } else {
      streamingTimes.push(measure(streaming));
      legacyTimes.push(measure(legacy));
    }
  }
  const median = (times: number[]): number => [...times].sort((a, b) => a - b)[Math.floor(times.length / 2)]!;
  const legacyBest = Math.min(...legacyTimes);
  const streamingBest = Math.min(...streamingTimes);
  const speedup = legacyBest / streamingBest;
  const message = '[round41-adr10] 512-node synthetic payload: before (legacy stableJson+SHA) ' + legacyBest.toFixed(2)
    + ' ms best / ' + median(legacyTimes).toFixed(2) + ' ms median; after (streaming SHA-256) '
    + streamingBest.toFixed(2) + ' ms best / ' + median(streamingTimes).toFixed(2) + ' ms median; ' + speedup.toFixed(2) + 'x faster';
  t.diagnostic(message);
  console.log(message);

  // Assert the relative win only while the timings are stable; otherwise correctness
  // above is the gate and the measurements stay diagnostic only (no hard wall clock).
  const timingStable = legacyBest >= 1
    && Math.max(...legacyTimes) <= legacyBest * 1.6
    && Math.max(...streamingTimes) <= streamingBest * 1.6;
  if (timingStable) {
    assert.ok(
      streamingBest <= legacyBest * 0.8,
      `streaming ${streamingBest.toFixed(2)} ms was not >=20% faster than legacy ${legacyBest.toFixed(2)} ms`,
    );
  }
});
