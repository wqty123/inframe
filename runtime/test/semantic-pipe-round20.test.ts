import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SEMANTIC_PIPE_SCHEMA_KINDS,
  SemanticPipeBuffer,
  toOverlayPatch,
  toPlainText,
  toStructuredJson,
} from '../src/semantic-pipe.js';
import type { SemanticPipePayload, SemanticPipeSchemaKind } from '../src/semantic-pipe.js';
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

test('SemanticPipeBuffer writes deep-frozen payloads with CoW snapshot structural sharing', () => {
  const buffer = new SemanticPipeBuffer({ capacity: 4, ttlMs: 1_000, now: () => 0 });
  const input = makePayload({
    pipeId: 'table-1',
    sourceHwnd: 101,
    schemaKind: 'table',
    data: { columns: ['Name', 'Score'], rows: [['Ada', '10']] },
    provenance: { observer: 'uia', confidence: 1 },
  });
  const stored = buffer.write(input);
  assert.notEqual(stored, input);
  assert.deepEqual(stored, input);
  assert.ok(Object.isFrozen(stored));
  assert.ok(Object.isFrozen(stored.sourceBounds));
  assert.ok(Object.isFrozen(stored.data));
  assert.ok(Object.isFrozen(stored.provenance));

  // Stored payloads cannot be mutated, and mutating the caller's input never leaks in.
  assert.throws(() => {
    (stored.data as { rows: string[][] }).rows[0]![0] = 'MUTATED';
  }, TypeError);
  (input.data as { rows: string[][] }).rows[0]![0] = 'MUTATED-INPUT';
  assert.equal((stored.data as { rows: string[][] }).rows[0]![0], 'Ada');

  const snap1 = buffer.snapshot();
  assert.equal(buffer.snapshot(), snap1);
  assert.equal(snap1.version, 1);
  assert.equal(snap1.entries.length, 1);
  assert.equal(snap1.entries[0], stored);
  assert.ok(Object.isFrozen(snap1));
  assert.ok(Object.isFrozen(snap1.entries));
  assert.throws(() => { (snap1.entries as SemanticPipePayload[]).push(stored); }, TypeError);

  const second = buffer.write(makePayload({ pipeId: 'p2', sourceHwnd: 202, data: 'second' }), 0);
  const snap2 = buffer.snapshot();
  assert.notEqual(snap2, snap1);
  assert.equal(snap2.version, 2);
  assert.equal(snap2.entries.length, 2);
  assert.equal(snap2.entries[0], stored, 'untouched payload keeps its exact reference (CoW)');
  assert.equal(snap2.entries[1], second);
  assert.equal(snap1.entries.length, 1, 'older snapshot stays untouched');
  assert.equal(snap1.entries[0], stored);
  assert.equal(buffer.read('table-1'), stored);
});

test('schema projections roundtrip every schemaKind and project losslessly onto a Paint upsert', () => {
  const cases: {
    kind: SemanticPipeSchemaKind;
    pipeId: string;
    hwnd: number;
    data: unknown;
    expectedText: string;
  }[] = [
    {
      kind: 'table',
      pipeId: 't1',
      hwnd: 101,
      data: { columns: ['Name', 'Score'], rows: [['Ada', '10'], ['Lin', '20']] },
      expectedText: 'Name\tScore\nAda\t10\nLin\t20',
    },
    {
      kind: 'series',
      pipeId: 's1',
      hwnd: 202,
      data: { chartType: 'line', series: [{ label: 'cpu', values: [1, 2.5] }, { label: 'mem', values: [3, 4] }], xCategories: ['a', 'b'] },
      expectedText: 'cpu: 1, 2.5\nmem: 3, 4\n{"chartType":"line","xCategories":["a","b"]}',
    },
    {
      kind: 'formula',
      pipeId: 'f1',
      hwnd: 303,
      data: { expression: 'x^2 + 1', variables: ['x'] },
      expectedText: 'x^2 + 1\n{"variables":["x"]}',
    },
    {
      kind: 'tree',
      pipeId: 'r1',
      hwnd: 404,
      data: { label: 'root', children: [{ label: 'left', children: [{ label: 'leaf' }] }, { label: 'right' }] },
      expectedText: 'root\n  left\n    leaf\n  right',
    },
    { kind: 'text', pipeId: 'x1', hwnd: 505, data: 'Hello world', expectedText: 'Hello world' },
    {
      kind: 'region',
      pipeId: 'g1',
      hwnd: 606,
      data: { x: 1, y: 2, w: 3, h: 4, label: 'target' },
      expectedText: '{"h":4,"label":"target","w":3,"x":1,"y":2}',
    },
  ];
  assert.deepEqual([...SEMANTIC_PIPE_SCHEMA_KINDS], ['table', 'series', 'formula', 'tree', 'text', 'region']);

  const buffer = new SemanticPipeBuffer({ capacity: 20, ttlMs: 5_000, now: () => 0 });
  for (const item of cases) {
    const payload = makePayload({
      pipeId: item.pipeId,
      sourceHwnd: item.hwnd,
      schemaKind: item.kind,
      data: item.data,
    });
    const stored = buffer.write(payload);

    const structured = toStructuredJson(payload);
    assert.equal(structured, toStructuredJson(payload), 'structured JSON is deterministic');
    assert.deepEqual(JSON.parse(structured), payload);
    assert.equal(buffer.toStructuredJson(item.pipeId), structured);

    assert.equal(toPlainText(payload), item.expectedText, 'plain text for ' + item.kind);
    assert.equal(buffer.toPlainText(item.pipeId), item.expectedText);

    const patch = toOverlayPatch(payload);
    assert.equal(patch.op, 'upsert');
    assert.equal(patch.id, 'semantic-pipe:' + item.pipeId);
    assert.deepEqual(patch.rect, payload.sourceBounds);
    assert.equal(patch.kind, 'text');
    assert.equal(patch.content, item.expectedText);
    assert.equal(patch.semantics.role, 'annotation');
    const parameters = patch.semantics.parameters!;
    assert.equal(parameters.pipeId, item.pipeId);
    assert.equal(parameters.schemaKind, item.kind);
    assert.equal(parameters.sourceHwnd, item.hwnd);
    assert.equal(parameters.qpcTick, payload.qpcTick);
    assert.deepEqual(JSON.parse(String(parameters.structuredJson)), stored, 'overlay edge is lossless');
    assert.deepEqual(buffer.toOverlayPatch(item.pipeId), patch);

    if (item.kind === 'table') {
      assert.deepEqual(patch.table, { columns: ['Name', 'Score'], rows: [['Ada', '10'], ['Lin', '20']] });
    } else {
      assert.equal(patch.table, undefined);
    }
    if (item.kind === 'series') {
      assert.equal(patch.chart?.chartType, 'line');
      assert.deepEqual(patch.chart?.series, [
        { label: 'cpu', values: [1, 2.5] },
        { label: 'mem', values: [3, 4] },
      ]);
      assert.deepEqual(patch.chart?.xCategories, ['a', 'b']);
    } else {
      assert.equal(patch.chart, undefined);
    }
  }

  // Non-standard data shapes still yield deterministic text via the canonical JSON fallback.
  const odd = makePayload({ pipeId: 'odd', schemaKind: 'table', data: { custom: [1, 2] } });
  assert.equal(toPlainText(odd), '{"custom":[1,2]}');
  const plainRegion = makePayload({ pipeId: 'plain-region', schemaKind: 'region', data: [1, 'a'] });
  assert.equal(toPlainText(plainRegion), '[1,"a"]');

  // Record rows and series groups keep fields outside the primary column/value list.
  const wideTable = makePayload({ pipeId: 'wide-table', schemaKind: 'table', data: { columns: ['Name'], rows: [{ Name: 'Ada', Score: 10 }] } });
  assert.equal(toPlainText(wideTable), 'Name\tScore\nAda\t10');
  const bothSeries = makePayload({ pipeId: 'both-series', schemaKind: 'series', data: { series: [{ label: 'a', values: [1], data: [2] }] } });
  assert.equal(toPlainText(bothSeries), 'a: 1 {"data":[2]}');

  // Overrides keep the payload lossless and only change presentation.
  const overridden = toOverlayPatch(makePayload({ pipeId: 'override' }), {
    id: 'custom-id',
    rect: { x: 1, y: 2, width: 3, height: 4 },
    ttlMs: 250,
    zIndex: 7,
    opacity: 0.5,
    createdAt: 99,
    targetHwnd: 202,
  });
  assert.equal(overridden.id, 'custom-id');
  assert.deepEqual(overridden.rect, { x: 1, y: 2, width: 3, height: 4 });
  assert.equal(overridden.ttlMs, 250);
  assert.equal(overridden.zIndex, 7);
  assert.equal(overridden.opacity, 0.5);
  assert.equal(overridden.createdAt, 99);
  assert.equal(overridden.semantics.parameters?.targetHwnd, 202);
  assert.deepEqual(JSON.parse(String(overridden.semantics.parameters?.structuredJson)), makePayload({ pipeId: 'override' }));
  assert.throws(() => toOverlayPatch(makePayload(), { rect: { x: 0, y: 0, width: -1, height: 1 } }), RangeError);
});

test('TTL expiry evicts payloads and drop bindings lazily and rewrites refresh the clock', () => {
  let now = 1_000;
  const buffer = new SemanticPipeBuffer({ capacity: 3, ttlMs: 100, now: () => now });
  buffer.write(makePayload({ pipeId: 'a', data: 'A' }));
  now = 1_099;
  assert.equal(buffer.read('a')?.pipeId, 'a');
  now = 1_100;
  assert.equal(buffer.read('a'), undefined, 'age === ttlMs expires (boundary)');
  assert.equal(buffer.size, 0);
  assert.deepEqual(buffer.pipeIds(), []);
  assert.equal(buffer.snapshot().entries.length, 0);

  now = 2_000;
  buffer.write(makePayload({ pipeId: 'b', data: 'B' }));
  const binding = buffer.bindDropTarget('b', 202, { targetBounds: { x: 0, y: 0, width: 50, height: 50 } });
  assert.equal(binding.boundAtMs, 2_000);
  assert.equal(binding.expiresAtMs, 2_100);
  assert.equal(buffer.readDrop(202, 2_099)?.payload.pipeId, 'b');
  now = 2_100;
  assert.equal(buffer.readDropTarget(202), undefined);
  assert.equal(buffer.dropBindings().length, 0);

  // A binding never outlives the payload it points at, even when bound late.
  now = 3_000;
  buffer.write(makePayload({ pipeId: 'c', data: 'C' }));
  const late = buffer.bindDropTarget('c', 303, { nowMs: 3_050 });
  assert.equal(late.boundAtMs, 3_050);
  assert.equal(late.expiresAtMs, 3_100, 'binding expiry is clamped to payload expiry');
  assert.equal(buffer.readDropTarget(303, 3_099)?.payload.pipeId, 'c');
  assert.equal(buffer.readDropTarget(303, 3_100), undefined);

  // Rewriting refreshes TTL; expired entries stop occupying capacity before the next write.
  now = 4_000;
  buffer.write(makePayload({ pipeId: 'd', data: 'D' }));
  now = 4_050;
  buffer.write(makePayload({ pipeId: 'd', data: 'D2' }));
  now = 4_101;
  assert.equal(buffer.read('d')?.data, 'D2');
  now = 4_150;
  assert.equal(buffer.read('d'), undefined);
  assert.equal(buffer.evictExpired(), 0, 'already pruned by read');
  assert.equal(buffer.toStructuredJson('d'), undefined);
  assert.equal(buffer.toPlainText('d'), undefined);
  assert.equal(buffer.toOverlayPatch('d'), undefined);

  // Expired entries free capacity: two expired payloads cannot block fresh writes.
  now = 5_000;
  const small = new SemanticPipeBuffer({ capacity: 2, ttlMs: 50, now: () => now });
  small.write(makePayload({ pipeId: 'one', data: '1' }));
  small.write(makePayload({ pipeId: 'two', data: '2' }));
  now = 5_051;
  small.write(makePayload({ pipeId: 'three', data: '3' }));
  assert.deepEqual(small.pipeIds(), ['three']);
});

test('capacity is bounded oldest-write-first and evicted payloads lose their bindings', () => {
  const buffer = new SemanticPipeBuffer({ capacity: 2, ttlMs: 5_000, now: () => 0 });
  const p1 = buffer.write(makePayload({ pipeId: 'p1', data: 'one' }));
  const p2 = buffer.write(makePayload({ pipeId: 'p2', sourceHwnd: 202, data: 'two' }));
  buffer.bindDropTarget('p1', 303, { targetBounds: { x: 1, y: 2, width: 3, height: 4 } });
  assert.equal(buffer.readDropTarget(303)?.payload, p1);
  const before = buffer.snapshot();

  const p3 = buffer.write(makePayload({ pipeId: 'p3', sourceHwnd: 303, data: 'three' }));
  assert.equal(buffer.size, 2);
  assert.deepEqual(buffer.pipeIds(), ['p2', 'p3']);
  assert.equal(buffer.read('p1'), undefined);
  assert.equal(buffer.readDropTarget(303), undefined, 'evicted payload cleans its drop binding');
  assert.equal(buffer.read('p2'), p2, 'surviving payload reference is unchanged');
  assert.equal(before.entries.length, 2);
  assert.equal(before.entries[0], p1);
  assert.equal(before.entries[1], p2);
  const after = buffer.snapshot();
  assert.notEqual(after, before);
  assert.equal(after.entries[0], p2, 'CoW snapshots share the untouched payload reference');
  assert.equal(after.entries[1], p3);

  // Rewriting a payload makes it newest; the next overflow evicts the old middle entry.
  buffer.write(p2);
  assert.deepEqual(buffer.pipeIds(), ['p3', 'p2']);
  buffer.write(makePayload({ pipeId: 'p4', sourceHwnd: 404, data: 'four' }));
  assert.deepEqual(buffer.pipeIds(), ['p2', 'p4']);
  assert.equal(buffer.read('p3'), undefined);

  assert.throws(() => new SemanticPipeBuffer(0), RangeError);
  assert.throws(() => new SemanticPipeBuffer({ capacity: 1.5 }), RangeError);
  assert.throws(() => new SemanticPipeBuffer({ ttlMs: 0 }), RangeError);
  assert.throws(() => new SemanticPipeBuffer({ ttlMs: Number.POSITIVE_INFINITY }), RangeError);

  const defaults = new SemanticPipeBuffer();
  assert.ok(defaults.capacity >= 1);
  assert.ok(defaults.ttlMs > 0);
});

test('generic cross-window drop target binding binds and reads the payload for a target hwnd', () => {
  const buffer = new SemanticPipeBuffer({ capacity: 4, ttlMs: 1_000, now: () => 50 });
  const tablePayload = buffer.write(makePayload({
    pipeId: 'table-1',
    sourceHwnd: 101,
    schemaKind: 'table',
    data: { columns: ['k'], rows: [['v']] },
  }));
  const textPayload = buffer.write(makePayload({ pipeId: 'text-2', sourceHwnd: 202, data: 'hello' }));

  const bounds: Rect = { x: 5, y: 6, width: 70, height: 80 };
  const binding = buffer.bindDropTarget('table-1', 202, { targetBounds: bounds });
  assert.equal(binding.pipeId, 'table-1');
  assert.equal(binding.sourceHwnd, 101);
  assert.equal(binding.targetHwnd, 202);
  assert.deepEqual(binding.targetBounds, bounds);
  assert.equal(binding.boundAtMs, 50);
  assert.equal(binding.expiresAtMs, 1_050);
  assert.ok(Object.isFrozen(binding));
  assert.ok(Object.isFrozen(binding.targetBounds));
  (bounds as { x: number }).x = 999;
  assert.equal(buffer.readDropTarget(202)?.targetBounds?.x, 5, 'binding keeps a frozen copy of the geometry');

  const drop = buffer.readDropTarget(202);
  assert.ok(drop);
  assert.equal(drop.payload, tablePayload);
  assert.equal(drop.targetHwnd, 202);
  assert.equal(drop.sourceHwnd, 101);
  assert.equal(buffer.readDrop(202)?.payload.pipeId, 'table-1');
  assert.ok(Object.isFrozen(drop));
  assert.equal(buffer.readDropTarget(999), undefined);

  // Rebinding the same target replaces its previous drop; binding a payload elsewhere moves it.
  buffer.bindDrop('text-2', 202);
  assert.equal(buffer.readDropTarget(202)?.payload, textPayload);
  assert.equal(buffer.dropBindings().length, 1);
  buffer.bindDropTarget('text-2', 303);
  assert.equal(buffer.readDropTarget(202), undefined);
  assert.equal(buffer.readDropTarget(303)?.sourceHwnd, 202);
  buffer.bindDropTarget('text-2', 202, { targetBounds: { x: 7, y: 8, width: 90, height: 100 } });
  assert.equal(buffer.readDropTarget(303), undefined);

  const patch = buffer.toDropOverlayPatch(202);
  assert.ok(patch);
  assert.equal(patch.content, 'hello');
  assert.deepEqual(patch.rect, { x: 7, y: 8, width: 90, height: 100 });
  assert.equal(patch.semantics.parameters?.targetHwnd, 202);
  assert.deepEqual(JSON.parse(String(patch.semantics.parameters?.structuredJson)), textPayload);
  assert.equal(buffer.toDropOverlayPatch(999), undefined);

  assert.throws(() => buffer.bindDropTarget('missing', 404), /unknown or expired/);
  assert.throws(() => buffer.bindDropTarget('text-2', -1), RangeError);
  assert.throws(() => buffer.bindDropTarget('text-2', 404, { targetBounds: { x: 0, y: 0, width: -5, height: 1 } }), RangeError);
  assert.equal(buffer.readDropTarget(202)?.payload, textPayload, 'failed binds leave state untouched');

  assert.equal(buffer.unbindDropTarget(202), true);
  assert.equal(buffer.readDropTarget(202), undefined);
  assert.equal(buffer.unbindDropTarget(202), false);
});

test('evictHwnd cleans only the closed window and keeps other windows immutable and reference-stable', () => {
  const buffer = new SemanticPipeBuffer({ capacity: 5, ttlMs: 10_000, now: () => 0 });
  const a1 = buffer.write(makePayload({ pipeId: 'a1', sourceHwnd: 101, data: 'A1' }));
  const a2 = buffer.write(makePayload({ pipeId: 'a2', sourceHwnd: 101, data: 'A2' }));
  const b1 = buffer.write(makePayload({ pipeId: 'b1', sourceHwnd: 202, data: 'B1' }));
  const c1 = buffer.write(makePayload({ pipeId: 'c1', sourceHwnd: 303, data: 'C1' }));
  buffer.bindDropTarget('a1', 202);
  buffer.bindDropTarget('b1', 303);
  buffer.bindDropTarget('c1', 404);
  const before = buffer.snapshot();

  assert.equal(buffer.evictHwnd(101), 2);
  assert.equal(buffer.read('a1'), undefined);
  assert.equal(buffer.read('a2'), undefined);
  assert.equal(buffer.read('b1'), b1);
  assert.equal(buffer.read('c1'), c1);
  assert.equal(buffer.readDropTarget(202), undefined, 'binding sourced by the closed window is gone');
  assert.equal(buffer.readDropTarget(303)?.payload, b1, 'other window binding is unchanged');
  assert.equal(buffer.readDropTarget(404)?.payload, c1);
  assert.deepEqual(buffer.pipeIds(), ['b1', 'c1']);
  assert.equal(before.entries.length, 4, 'previous CoW snapshot keeps evicted payloads');
  assert.deepEqual(before.entries.map((entry) => entry.pipeId), ['a1', 'a2', 'b1', 'c1']);
  assert.equal(before.entries[2], b1);
  const after = buffer.snapshot();
  assert.equal(after.entries[0], b1, 'untouched window payload keeps its exact reference');
  assert.equal(after.entries[1], c1);
  assert.equal(after.entries.length, 2);

  // Closing a source hwnd also removes its outgoing drop bindings.
  assert.equal(buffer.evictHwnd(202), 1);
  assert.equal(buffer.read('b1'), undefined);
  assert.equal(buffer.readDropTarget(303), undefined);
  assert.equal(buffer.read('c1'), c1);
  assert.equal(buffer.readDropTarget(404)?.payload, c1);

  // Closing a target hwnd removes its drop binding only; the source payload is untouched.
  assert.equal(buffer.evictHwnd(404), 0);
  assert.equal(buffer.readDropTarget(404), undefined);
  assert.equal(buffer.read('c1'), c1);
  assert.deepEqual(buffer.dropBindings(), []);

  // A re-opened window can publish the same pipeId again without resurrecting old state.
  const reopened = buffer.write(makePayload({ pipeId: 'a1', sourceHwnd: 101, data: 'A1-new' }));
  assert.equal(buffer.read('a1'), reopened);
  assert.equal(buffer.read('a1')?.data, 'A1-new');
  assert.equal(buffer.evictHwnd(999), 0);
  assert.throws(() => buffer.evictHwnd(-1), RangeError);
});

test('writes reject malformed payloads and failed writes do not alter buffered state', () => {
  const buffer = new SemanticPipeBuffer({ capacity: 3, ttlMs: 1_000, now: () => 0 });
  const baseline = buffer.write(makePayload({ pipeId: 'ok' }));
  const version = buffer.version;
  const snapshot = buffer.snapshot();

  assert.throws(() => buffer.write(makePayload({ pipeId: '' })), TypeError);
  assert.throws(() => buffer.write(makePayload({ sourceHwnd: 1.2 })), RangeError);
  assert.throws(() => buffer.write(makePayload({ sourceBounds: { x: 0, y: 0, width: -1, height: 10 } })), RangeError);
  assert.throws(() => buffer.write(makePayload({ schemaKind: 'spreadsheet' as SemanticPipeSchemaKind })), TypeError);
  assert.throws(() => buffer.write(makePayload({ qpcTick: Number.NaN })), RangeError);
  assert.throws(() => buffer.write(makePayload({ data: undefined })), TypeError);
  assert.throws(() => buffer.write(makePayload({ provenance: undefined })), TypeError);
  assert.throws(() => buffer.write(makePayload({ data: Number.POSITIVE_INFINITY })), RangeError);
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.throws(() => buffer.write(makePayload({ data: cyclic })), /cycle|cyclic/i);
  assert.throws(() => buffer.write({ ...makePayload(), extra: true } as unknown as SemanticPipePayload), /unknown semantic pipe payload field/);
  assert.throws(() => buffer.write(makePayload({ data: new Date() })), TypeError);

  assert.equal(buffer.version, version, 'failed validation never bumps the version');
  assert.equal(buffer.snapshot(), snapshot, 'failed validation never invalidates the snapshot cache');
  assert.equal(buffer.read('ok'), baseline);
  assert.deepEqual(buffer.pipeIds(), ['ok']);
});
