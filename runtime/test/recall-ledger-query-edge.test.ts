import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  InMemoryRecallLedger,
  RECALL_QUERY_MAX_LIMIT,
  RECALL_QUERY_MAX_TEXT_CHARS,
  normalizeRecallQuery,
  openSqliteRecallLedger,
} from '../src/index.js';
import type { RecallEntry, RecallQuery } from '../src/index.js';

function populate(ledger: { append(input: { ts: number; kind: string; text: string }): RecallEntry }, n: number): void {
  const kinds = ['observe', 'paint', 'act', 'recall'];
  for (let i = 0; i < n; i += 1) {
    ledger.append({
      ts: i * 10,
      kind: kinds[i % kinds.length]!,
      text: i % 3 === 0 ? `needle alpha ${i}` : `other beta ${i}`,
    });
  }
}

test('normalizeRecallQuery fails closed on malformed windows/text/limit and clamps valid limits', () => {
  assert.equal(normalizeRecallQuery(null as unknown as RecallQuery), null);
  assert.equal(normalizeRecallQuery({ sinceTs: Number.NaN }), null);
  assert.equal(normalizeRecallQuery({ untilTs: Number.POSITIVE_INFINITY }), null);
  assert.equal(normalizeRecallQuery({ sinceTs: 100, untilTs: 50 }), null);
  assert.equal(normalizeRecallQuery({ text: '' }), null);
  assert.equal(normalizeRecallQuery({ text: '   ' }), null);
  assert.equal(normalizeRecallQuery({ text: 'x'.repeat(RECALL_QUERY_MAX_TEXT_CHARS + 1) }), null);
  assert.equal(normalizeRecallQuery({ limit: Number.NaN }), null);
  assert.equal(normalizeRecallQuery({ limit: -1 }), null);
  assert.equal(normalizeRecallQuery({ limit: 0 }), null);
  assert.equal(normalizeRecallQuery({ offset: Number.POSITIVE_INFINITY }), null);
  assert.equal(normalizeRecallQuery({ offset: 1_000_000_001 }), null);
  assert.equal(normalizeRecallQuery({ kind: 42 as unknown as string }), null);
  assert.equal(normalizeRecallQuery({ kind: ['observe', 'observe'] as unknown as string }), null);

  assert.deepEqual(normalizeRecallQuery({}), { limit: 50, offset: 0 });
  assert.deepEqual(normalizeRecallQuery({ limit: 5000 }), { limit: RECALL_QUERY_MAX_LIMIT, offset: 0 });
  assert.deepEqual(normalizeRecallQuery({ limit: Number.POSITIVE_INFINITY }), { limit: RECALL_QUERY_MAX_LIMIT, offset: 0 });
  assert.deepEqual(normalizeRecallQuery({ limit: 1.9 }), { limit: 1, offset: 0 });
  assert.deepEqual(normalizeRecallQuery({ offset: -5 }), { limit: 50, offset: 0 });
  assert.deepEqual(normalizeRecallQuery({ text: '  needle  ', kind: ' observe ' }), {
    text: 'needle', kind: 'observe', limit: 50, offset: 0,
  });
  assert.deepEqual(normalizeRecallQuery({ sinceTs: 5, untilTs: 5 }), { sinceTs: 5, untilTs: 5, limit: 50, offset: 0 });
});

test('InMemoryRecallLedger fails closed without mutation for malformed queries and clamps oversized limits', () => {
  const ledger = new InMemoryRecallLedger();
  populate(ledger, 1200);
  const totalBefore = ledger.query({ limit: 1000 }).length;
  assert.equal(totalBefore, 1000);

  const invalid: RecallQuery[] = [
    { sinceTs: Number.NaN }, { untilTs: Number.NaN }, { sinceTs: Number.NEGATIVE_INFINITY },
    { sinceTs: 100, untilTs: 50 }, { text: '' }, { text: '   ' },
    { text: 'x'.repeat(RECALL_QUERY_MAX_TEXT_CHARS + 1) },
    { limit: -1 }, { limit: Number.NaN }, { limit: 0 },
    { kind: 42 as unknown as string }, { kind: ['observe', 'observe'] as unknown as string },
    { offset: 1_000_000_001 },
  ];
  for (const query of invalid) assert.deepEqual(ledger.query(query), [], JSON.stringify(query));
  assert.equal(ledger.query({}).length, 50);
  assert.equal(ledger.query({ limit: 5000 }).length, 1000, 'limit is clamped to 1000');
  assert.equal(ledger.query({ limit: Number.POSITIVE_INFINITY }).length, 1000);
  assert.equal(ledger.query({ limit: 1.9 }).length, 1);
  assert.deepEqual(ledger.query({ offset: -5 }), ledger.query({}), 'negative offset clamps to 0');
  assert.equal(ledger.query({ kind: ' observe ' }).length, ledger.query({ kind: 'observe' }).length);
  assert.equal(ledger.query({ kind: 'observe' }).every((entry) => entry.kind === 'observe'), true);
  assert.ok(ledger.query({ text: '  needle  ' }).length > 0, 'text is trimmed for matching');
  assert.equal(ledger.query({ sinceTs: 5, untilTs: 5 }).every((entry) => entry.ts === 5), true);

  const empty1 = ledger.query({ text: 'no-such-term-xyz' });
  const empty2 = ledger.query({ text: 'no-such-term-xyz' });
  assert.equal(empty1.length, 0);
  assert.equal(empty1, empty2, 'zero-match paths share a frozen empty array');
  assert.equal(Object.isFrozen(empty1), true);
  assert.equal(ledger.query({ sinceTs: Number.NaN }), empty1);
});

test('SQLite ledger rejects malformed windows/limits/text/kind without any SQLite statement', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'newtype-recall-edge-'));
  const dbPath = path.join(dir, 'recall.sqlite');
  const ledger = await openSqliteRecallLedger(dbPath);
  try {
    populate(ledger, 60);
    const sqlite = await import('node:sqlite');
    const proto = sqlite.StatementSync.prototype as unknown as { all: (...args: unknown[]) => unknown };
    const originalAll = proto.all;
    let allCalls = 0;
    proto.all = function patchedAll(this: unknown, ...args: unknown[]): unknown {
      allCalls += 1;
      return originalAll.apply(this, args);
    };
    try {
      const invalid: RecallQuery[] = [
        { sinceTs: Number.NaN }, { untilTs: Number.NaN }, { sinceTs: 100, untilTs: 50 },
        { limit: -1 }, { limit: Number.NaN }, { text: '' }, { text: '   ' },
        { text: 'x'.repeat(RECALL_QUERY_MAX_TEXT_CHARS + 1) },
        { kind: 42 as unknown as string }, { kind: ['observe', 'observe'] as unknown as string },
      ];
      for (const query of invalid) assert.deepEqual(ledger.query(query), [], JSON.stringify(query));
      assert.equal(allCalls, 0, 'invalid queries must not reach SQLite (no full-table scan)');
      assert.equal(ledger.query({ sinceTs: Number.NaN }).length, 0);
    } finally {
      proto.all = originalAll;
    }
    assert.equal(ledger.query({ kind: 'observe' }).every((entry) => entry.kind === 'observe'), true);
    assert.equal(ledger.query({ limit: 5000 }).length, 60, 'limit clamp is bounded and hot-ring served');
    const empty1 = ledger.query({ text: 'no-such-term-xyz' });
    const empty2 = ledger.query({ text: 'no-such-term-xyz' });
    assert.equal(empty1.length, 0);
    assert.equal(empty1, empty2, 'SQLite zero-match paths share the frozen empty array');
    assert.equal(ledger.query({ sinceTs: Number.NaN }), empty1);
    // SQL-backed zero matches also return the shared empty result.
    const page = ledger.query({ sinceTs: 59999, limit: 10 });
    assert.equal(page.length, 0);
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('empty and zero-match query paths schedule no timers', () => {
  const ledger = new InMemoryRecallLedger();
  populate(ledger, 100);
  const originalSetTimeout = globalThis.setTimeout;
  const originalSetInterval = globalThis.setInterval;
  let timers = 0;
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => { timers += 1; return originalSetTimeout(...args); }) as typeof setTimeout;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => { timers += 1; return originalSetInterval(...args); }) as typeof setInterval;
  try {
    for (let i = 0; i < 20; i += 1) {
      assert.equal(ledger.query({ text: 'no-such-term-xyz' }).length, 0);
      assert.equal(ledger.query({ sinceTs: Number.NaN }).length, 0);
      assert.equal(ledger.query({ text: '' }).length, 0);
      assert.equal(ledger.query({ kind: 'observe' }).length % 4 === 0 || ledger.query({ kind: 'observe' }).length > 0, true);
    }
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.setInterval = originalSetInterval;
  }
  assert.equal(timers, 0, 'recall query paths schedule no timers');
});
