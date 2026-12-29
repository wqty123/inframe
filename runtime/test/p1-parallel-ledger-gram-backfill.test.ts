import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openSqliteRecallLedger } from '../src/ledger.js';

/** Count StatementSync.all() calls that received no bind arguments. The removed
 * legacy backfill was the only zero-argument .all() during ledger startup; the
 * hot-ring load always passes HOT_CAPACITY explicitly. */
async function countZeroArgAllCalls(run: () => Promise<void>): Promise<number> {
  const sqlite = await import('node:sqlite');
  const proto = sqlite.StatementSync.prototype as unknown as { all: (...args: unknown[]) => unknown };
  const originalAll = proto.all;
  let zeroArgAllCalls = 0;
  proto.all = function patchedAll(this: unknown, ...args: unknown[]): unknown {
    if (args.length === 0) zeroArgAllCalls += 1;
    return originalAll.apply(this, args);
  };
  try {
    await run();
  } finally {
    proto.all = originalAll;
  }
  return zeroArgAllCalls;
}

test('P1 ledger: 1,000 English + 100 Chinese rows restart skips the gram backfill scan', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'inframe-p1-ledger-restart-'));
  const dbPath = path.join(dir, 'recall.sqlite');
  try {
    let ledger = await openSqliteRecallLedger(dbPath);
    // Chinese first so these rows fall outside the 384-entry hot ring after the
    // 1,000 English rows; the short recall below must then use the gram index.
    for (let i = 0; i < 100; i += 1) {
      ledger.append({ ts: 1_000 + i, kind: 'recall', text: `中文条目 ${i} 公式 定理` });
    }
    for (let i = 0; i < 1_000; i += 1) {
      ledger.append({ ts: 10_000 + i, kind: 'observe', text: `English note ${i} ledger` });
    }
    ledger.close();

    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(dbPath);
    assert.equal(
      (raw.prepare(
        'SELECT COUNT(*) AS n FROM recall_entries_grams g JOIN recall_entries e ON e.id = g.entry_id WHERE e.text LIKE ?',
      ).get('English note%') as { n: number }).n,
      0,
      'non-Chinese appends must not insert empty gram rows',
    );
    // Simulate a database written before recall_meta existed: one backfill
    // scan is expected, then the marker makes every later restart O(1).
    raw.exec("DELETE FROM recall_meta WHERE key = 'grams_backfill_v1'");
    raw.close();

    ledger = await openSqliteRecallLedger(dbPath);
    ledger.close();
    const rawAfterBackfill = new DatabaseSync(dbPath);
    assert.equal(
      (rawAfterBackfill.prepare("SELECT value FROM recall_meta WHERE key = 'grams_backfill_v1'").get() as { value?: string }).value,
      'done',
      'a successful backfill persists the O(1) marker',
    );
    rawAfterBackfill.close();

    let shortRecallIds: number[] = [];
    const zeroArgCalls = await countZeroArgAllCalls(async () => {
      ledger = await openSqliteRecallLedger(dbPath);
      shortRecallIds = ledger.query({ text: '公式', limit: 200 }).map((entry) => entry.id);
    });
    ledger.close();
    assert.equal(zeroArgCalls, 0, 'restart after the marker must not run the NOT EXISTS backfill scan');
    assert.equal(shortRecallIds.length, 100, 'short Chinese recall stays complete after restart');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1 ledger: short Chinese terms still recall after restart', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'inframe-p1-ledger-short-'));
  const dbPath = path.join(dir, 'recall.sqlite');
  try {
    let ledger = await openSqliteRecallLedger(dbPath);
    ledger.append({ ts: 1, kind: 'observe', text: '微信 新消息 明天见' });
    ledger.append({ ts: 2, kind: 'paint', text: '公式 定理 误差' });
    for (let i = 0; i < 400; i += 1) {
      ledger.append({ ts: 100 + i, kind: 'observe', text: `filler ${i} english` });
    }
    ledger.close();

    ledger = await openSqliteRecallLedger(dbPath);
    assert.deepEqual(ledger.query({ text: '微信', limit: 50 }).map((entry) => entry.ts), [1]);
    assert.deepEqual(ledger.query({ text: '公式', limit: 50 }).map((entry) => entry.ts), [2]);
    assert.deepEqual(ledger.query({ text: '定理', limit: 50 }).map((entry) => entry.ts), [2]);
    ledger.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1 ledger: shortIndexReady=false fails open to LIKE and skips gram writes', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'inframe-p1-ledger-failopen-'));
  const dbPath = path.join(dir, 'recall.sqlite');
  try {
    let ledger = await openSqliteRecallLedger(dbPath);
    ledger.append({ ts: 1, kind: 'recall', text: '公式 定理 微信' });
    for (let i = 0; i < 400; i += 1) {
      ledger.append({ ts: 100 + i, kind: 'observe', text: `filler ${i} english` });
    }
    ledger.close();

    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(dbPath);
    // Break only the metadata read: opening must continue with the LIKE fallback.
    raw.exec('DROP TABLE recall_meta; CREATE TABLE recall_meta (oops TEXT);');
    raw.exec('DELETE FROM recall_entries_grams;');
    raw.close();

    ledger = await openSqliteRecallLedger(dbPath);
    assert.deepEqual(
      ledger.query({ text: '公式', limit: 50 }).map((entry) => entry.ts),
      [1],
      'LIKE fallback still finds short Chinese terms when the short index is unavailable',
    );
    const appended = ledger.append({ ts: 999, kind: 'recall', text: '新增 微信 消息' });
    assert.equal(
      ledger.query({ text: '微信', limit: 50 }).some((entry) => entry.id === appended.id),
      true,
      'appends remain queryable while shortIndexReady is false',
    );
    ledger.close();

    const after = new DatabaseSync(dbPath);
    const gramsForAppended = after.prepare(
      'SELECT COUNT(*) AS n FROM recall_entries_grams WHERE entry_id = ?',
    ).get(appended.id) as { n: number };
    assert.equal(gramsForAppended.n, 0, 'shortIndexReady=false appends must not write ignored gram rows');
    after.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
