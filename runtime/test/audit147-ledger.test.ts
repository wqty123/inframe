import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openSqliteRecallLedger, type RecallLedger } from '../src/ledger.js';
import type { RecallEntry, RecallQuery } from '../src/types.js';

function closeQuietly(resource: { close(): void } | null | undefined): void {
  try { resource?.close(); } catch { /* keep the original assertion error visible */ }
}

function removeTempDir(dir: string): void {
  // Windows can hold a just-closed SQLite/WAL file briefly under full-suite load.
  // maxRetries/retryDelay is the explicit retry/backoff for EBUSY/EPERM/ENOTEMPTY.
  rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
}

const ZH_TERMS = ['微信', '公式', '定理', '误差', '桌面', '截图', '注意力', '内存'];
const EN_TERMS = ['recall', 'ledger', 'formula', 'theorem', 'error', 'wechat', 'spatial', 'window'];
const KINDS = ['observe', 'paint', 'act', 'recall'];

const mixedText = (i: number): string =>
  [`${ZH_TERMS[i % ZH_TERMS.length]} note ${i}: ${EN_TERMS[(i * 3 + 1) % EN_TERMS.length]}`,
    i % 7 === 0 ? '微信' : 'screen', i % 11 === 0 ? '公式' : '', i % 13 === 0 ? 'AI API' : '']
    .join(' ').trim();

const ordered = (entries: readonly RecallEntry[]): RecallEntry[] =>
  [...entries].sort((a, b) => b.ts - a.ts || b.id - a.id);

const oracle = (entries: readonly RecallEntry[], q: RecallQuery): RecallEntry[] => {
  const needle = q.text?.trim().toLowerCase();
  const offset = Math.max(0, q.offset ?? 0);
  const limit = q.limit ?? 50;
  return ordered(entries).filter((entry) =>
    (!q.kind || entry.kind === q.kind) &&
    (q.sinceTs === undefined || entry.ts >= q.sinceTs) &&
    (q.untilTs === undefined || entry.ts <= q.untilTs) &&
    (!needle || entry.text.toLowerCase().includes(needle)),
  ).slice(offset, offset + limit);
};

const assertQuery = (ledger: RecallLedger, entries: readonly RecallEntry[], q: RecallQuery): void => {
  assert.deepEqual(
    ledger.query(q).map((entry) => entry.id),
    oracle(entries, q).map((entry) => entry.id),
    `query ${JSON.stringify(q)} must match the sorted full-table oracle`,
  );
};

test('#147: 5,000 mixed entries, 1-2 char Chinese gram queries and hot ring memory hits', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'newtype-ledger147-big-'));
  const dbPath = path.join(dir, 'recall.sqlite');
  let ledgerForCleanup: RecallLedger | null = null;
  try {
    const ledger = await openSqliteRecallLedger(dbPath);
    ledgerForCleanup = ledger;
    const entries: RecallEntry[] = [];
    for (let i = 0; i < 5_000; i += 1) {
      entries.push(ledger.append({ ts: i * 10, kind: KINDS[i % 4]!, text: mixedText(i) }));
    }

    const queries: RecallQuery[] = [
      { text: '公', limit: 50 }, { text: '公式', limit: 50 }, { text: '公式', limit: 50, offset: 20 },
      { text: '定', limit: 25, kind: 'paint' }, { text: '定理', limit: 30, kind: 'observe' },
      { text: '误', limit: 50, offset: 2 }, { text: '误差', limit: 200 },
      { text: '微', limit: 200 }, { text: '微信', limit: 40, sinceTs: 20_000, untilTs: 45_000, offset: 3 },
      { text: '公式', limit: 200, offset: 100 },
      // short non-Han query keeps the old parameterized LIKE semantics
      { text: 'ai', limit: 50 }, { text: 'AI', limit: 50, offset: 5 },
      { text: 'theorem', limit: 25 },
      { limit: 50, offset: 10 }, { limit: 384 }, { limit: 400 }, { limit: 50, offset: 400 },
      { sinceTs: 48_000, limit: 50 }, { sinceTs: 48_000, kind: 'observe', limit: 50 },
      { sinceTs: 48_000, text: '微信', limit: 50, offset: 7 },
    ];
    for (const q of queries) assertQuery(ledger, entries, q);
    for (const text of ['公', '公式', '定', '定理', '误', '误差', '微', '微信']) {
      assert.ok(ledger.query({ text, limit: 10 }).length > 0, `short query ${text} should match`);
    }

    // Prove the hot-window queries never reach SQLite: wrap StatementSync.all
    // and require zero executions while replaying the memory-only window.
    const sqlite = await import('node:sqlite');
    const proto = sqlite.StatementSync.prototype as unknown as { all: (...args: any[]) => unknown };
    const originalAll = proto.all;
    let allCalls = 0;
    proto.all = function patchedAll(this: unknown, ...args: any[]): unknown {
      allCalls += 1;
      return originalAll.apply(this, args);
    };
    const hotQueries: RecallQuery[] = [
      { sinceTs: 48_000, limit: 50 },
      { limit: 50, offset: 20 },
      { sinceTs: 48_000, kind: 'observe', limit: 50 },
      { sinceTs: 48_000, text: '微信', limit: 50 },
    ];
    try {
      for (const q of hotQueries) for (let i = 0; i < 20; i += 1) ledger.query(q);
      assert.equal(allCalls, 0, 'hot-ring queries must be served without any SQLite statement');
    } finally {
      proto.all = originalAll;
    }

    const medianMs = (q: RecallQuery): number => {
      for (let i = 0; i < 20; i += 1) ledger.query(q);
      const samples: number[] = [];
      // Full-suite concurrency preempts wall time while the real query cost stays
      // tiny. Measure this thread's CPU time in 1000-query batches so Windows'
      // ~15.6ms CPU clock granularity averages out; the 0.05ms production SLA is
      // deliberately unchanged.
      for (let round = 0; round < 9; round += 1) {
        const cpuStart = process.threadCpuUsage();
        for (let i = 0; i < 1000; i += 1) ledger.query(q);
        const cpu = process.threadCpuUsage(cpuStart);
        samples.push((cpu.user + cpu.system) / 1000 / 1000);
      }
      samples.sort((a, b) => a - b);
      return samples[samples.length >> 1]!;
    };
    for (const q of hotQueries) {
      const median = medianMs(q);
      assert.ok(median < 0.05, `hot ring ${JSON.stringify(q)} median ${median.toFixed(4)}ms must stay under 0.05ms`);
    }
    ledger.close();
    ledgerForCleanup = null;
  } finally {
    closeQuietly(ledgerForCleanup);
    removeTempDir(dir);
  }
});

test('#147: auto-migrates an old database and backfills the Chinese gram index', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'newtype-ledger147-migrate-'));
  const dbPath = path.join(dir, 'recall.sqlite');
  let ledgerForCleanup: RecallLedger | null = null;
  let rawForCleanup: { close(): void } | null = null;
  let verifyForCleanup: { close(): void } | null = null;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const old = new DatabaseSync(dbPath);
    rawForCleanup = old;
    old.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE recall_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, kind TEXT NOT NULL,
        text TEXT NOT NULL, region_json TEXT, metadata_json TEXT
      );
      CREATE INDEX recall_entries_kind_ts_id ON recall_entries(kind, ts DESC, id DESC);
      CREATE INDEX recall_entries_ts_id ON recall_entries(ts DESC, id DESC);
      CREATE VIRTUAL TABLE recall_entries_fts USING fts5(
        text, content='recall_entries', content_rowid='id', tokenize='trigram'
      );
      CREATE TRIGGER recall_entries_ai AFTER INSERT ON recall_entries BEGIN
        INSERT INTO recall_entries_fts(rowid, text) VALUES (new.id, new.text);
      END;
      CREATE TRIGGER recall_entries_ad AFTER DELETE ON recall_entries BEGIN
        INSERT INTO recall_entries_fts(recall_entries_fts, rowid, text) VALUES ('delete', old.id, old.text);
      END;
    `);
    const insertOld = old.prepare('INSERT INTO recall_entries (ts, kind, text) VALUES (?, ?, ?)');
    old.exec('BEGIN');
    for (let i = 0; i < 500; i += 1) {
      insertOld.run(i, 'observe', i === 0 ? '旧库 公式 定理' : `旧库 ${i} 普通 文本`);
    }
    old.exec('COMMIT');
    old.exec("INSERT INTO recall_entries_fts(recall_entries_fts) VALUES('rebuild');");
    assert.equal(
      old.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='recall_entries_grams'").get(),
      undefined,
    );
    old.close();
    rawForCleanup = null;

    const ledger = await openSqliteRecallLedger(dbPath);
    ledgerForCleanup = ledger;
    // The only matching row is 500 rows old, outside the 384-entry hot ring:
    // the answer must come from the backfilled gram index.
    assert.deepEqual(ledger.query({ text: '公式', limit: 50 }).map((entry) => entry.ts), [0]);
    assert.deepEqual(ledger.query({ text: '公', limit: 50 }).map((entry) => entry.ts), [0]);
    ledger.append({ ts: 10_000, kind: 'observe', text: '新 数据 公式' });
    assert.equal(ledger.query({ text: '公式', limit: 50, sinceTs: 0 }).length, 2);
    ledger.close();
    ledgerForCleanup = null;

    const check = new DatabaseSync(dbPath);
    verifyForCleanup = check;
    assert.ok(check.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='recall_entries_grams'").get());
    const gram = check.prepare("SELECT COUNT(*) AS n FROM recall_entries_grams WHERE gram = '公式'").get() as { n: number };
    assert.equal(gram.n, 2);
    check.close();
    verifyForCleanup = null;
  } finally {
    closeQuietly(verifyForCleanup);
    closeQuietly(ledgerForCleanup);
    closeQuietly(rawForCleanup);
    removeTempDir(dir);
  }
});

test('#147: sliding ring preserves SQL order across timestamp ties and reopens', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'newtype-ledger147-ring-'));
  const dbPath = path.join(dir, 'recall.sqlite');
  let ledgerForCleanup: RecallLedger | null = null;
  let reopenedForCleanup: RecallLedger | null = null;
  const queries: RecallQuery[] = [
    { limit: 50 }, { limit: 50, offset: 10 }, { limit: 50, offset: 334 }, { limit: 50, offset: 350 },
    { limit: 30, offset: 400 }, { limit: 384 }, { limit: 400 },
    { sinceTs: 0, limit: 1000 }, { sinceTs: 890, limit: 1000 }, { sinceTs: 900, limit: 50 },
    { sinceTs: 1000, limit: 50 }, { sinceTs: 1000, kind: 'observe', limit: 50 },
    { text: '公式', limit: 30 }, { text: '微信', limit: 20, offset: 4 }, { text: '定', limit: 20 },
    { sinceTs: 950, text: '公式', limit: 20 },
  ];
  try {
    const ledger = await openSqliteRecallLedger(dbPath);
    ledgerForCleanup = ledger;
    const entries: RecallEntry[] = [];
    for (let i = 0; i < 450; i += 1) {
      const ts = 1000 + ((i * 37) % 23) - (i % 5 === 0 ? 100 : 0);
      entries.push(ledger.append({
        ts, kind: i % 3 === 0 ? 'observe' : 'paint',
        text: `${ZH_TERMS[i % ZH_TERMS.length]} mix ${i} ${i % 4 === 0 ? '公式' : 'screen'}`,
      }));
    }
    for (const q of queries) assertQuery(ledger, entries, q);

    ledger.close();
    ledgerForCleanup = null;
    const reopened = await openSqliteRecallLedger(dbPath);
    reopenedForCleanup = reopened;
    for (const q of queries) assertQuery(reopened, entries, q);
    // Appending an old-ts row must not enter the newest-N ring, but must still
    // be visible through the SQLite fallback.
    entries.push(reopened.append({ ts: 0, kind: 'observe', text: '追加 旧 公式' }));
    assertQuery(reopened, entries, { text: '旧', limit: 10 });
    assertQuery(reopened, entries, { sinceTs: 0, limit: 1000 });
    assertQuery(reopened, entries, { limit: 50 });
    assertQuery(reopened, entries, { sinceTs: 1000, limit: 100 });
    reopened.close();
    reopenedForCleanup = null;
  } finally {
    closeQuietly(reopenedForCleanup);
    closeQuietly(ledgerForCleanup);
    removeTempDir(dir);
  }
});
