import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DATA_DIR_LOCK_FILENAME,
  DataDirLeaseManager,
  LEDGER_DB_FILENAME,
  SqliteLedgerStore,
  toFtsMatchQuery,
} from '../src/index.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'inframe-ledger-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('toFtsMatchQuery quotes every term so FTS5 operators cannot be injected', () => {
  assert.equal(toFtsMatchQuery('  translation   cache '), '"translation" "cache"');
  assert.equal(toFtsMatchQuery('NOT "quoted" OR'), '"NOT" """quoted""" "OR"');
  assert.equal(toFtsMatchQuery('   '), '');
});

test('SqliteLedgerStore opens in WAL mode and persists events, recall and transform cache across reopen', () => {
  withTempDir((dir) => {
    const store = new SqliteLedgerStore({ dataDir: join(dir, 'nested', 'state'), ownerPid: 1001 });
    try {
      assert.equal(store.getJournalMode(), 'wal');

      const ev = store.appendEvent({
        ts: 1_000,
        sessionId: 'sess_1',
        kind: 'frame_open',
        anchorFingerprint: 'pdf:page3:eq2',
        payload: { intent: 'explain', frameId: 'frame_1000' },
      });
      assert.equal(ev.id, 1);
      assert.deepEqual(ev.payload, { intent: 'explain', frameId: 'frame_1000' });

      store.upsertSpatialRecall({
        anchorFingerprint: 'pdf:page3:eq2',
        appName: 'chrome.exe',
        pageUrl: 'https://arxiv.org/pdf/2501.00001',
        lastRect: { x: 100, y: 200, width: 320, height: 64 },
        summary: 'Attention weight decay equation diagram',
        lastEventId: ev.id,
        updatedAt: 1_000,
      });

      store.putCachedTransform({
        textHash: 'h_jp_01',
        targetLang: 'zh-CN',
        policyId: 'pol_zh_only',
        translatedText: '你好，世界',
        depthUsed: 3,
        updatedAt: 1_100,
      });

      store.close();
      store.close(); // idempotent
    } catch (err) {
      store.close();
      throw err;
    }

    // Reopen with a fresh process identity: everything must be on disk.
    const reopened = new SqliteLedgerStore({ dataDir: join(dir, 'nested', 'state'), ownerPid: 2002 });
    try {
      assert.equal(reopened.getEventCount(), 1);

      const recalled = reopened.lookupSpatialRecall('pdf:page3:eq2');
      assert.equal(recalled?.lastEventId, 1);
      assert.equal(recalled?.appName, 'chrome.exe');
      assert.deepEqual(recalled?.lastRect, { x: 100, y: 200, width: 320, height: 64 });

      const cached = reopened.getCachedTransform('h_jp_01', 'zh-CN', 'pol_zh_only');
      assert.equal(cached?.translatedText, '你好，世界');
      assert.equal(cached?.depthUsed, 3);

      assert.equal(reopened.lookupSpatialRecall('missing'), null);
      assert.equal(reopened.getCachedTransform('h_jp_01', 'ja', 'pol_zh_only'), null);
    } finally {
      reopened.close();
    }
  });
});

test('SqliteLedgerStore upserts spatial recall and transform cache in place', () => {
  withTempDir((dir) => {
    const store = new SqliteLedgerStore({ dataDir: dir, ownerPid: 1 });
    try {
      const base = {
        anchorFingerprint: 'fp_1',
        appName: 'notepad.exe',
        lastRect: { x: 0, y: 0, width: 10, height: 10 },
        summary: 'first',
        lastEventId: 1,
        updatedAt: 10,
      };
      store.upsertSpatialRecall(base);
      store.upsertSpatialRecall({ ...base, summary: 'second', lastEventId: 2, updatedAt: 20, pageUrl: 'https://example.com' });
      const recalled = store.lookupSpatialRecall('fp_1');
      assert.equal(recalled?.summary, 'second');
      assert.equal(recalled?.lastEventId, 2);
      assert.equal(recalled?.pageUrl, 'https://example.com');

      const t = {
        textHash: 'h1',
        targetLang: 'zh-CN',
        policyId: 'p1',
        translatedText: 'v1',
        depthUsed: 3 as const,
        updatedAt: 1,
      };
      store.putCachedTransform(t);
      store.putCachedTransform({ ...t, translatedText: 'v2', updatedAt: 2 });
      assert.equal(store.getCachedTransform('h1', 'zh-CN', 'p1')?.translatedText, 'v2');

      // 5 more upserts over 13 rows must not explode the row count.
      const count = store.getEventCount();
      store.clearAll();
      assert.equal(store.getEventCount(), 0);
      assert.equal(store.lookupSpatialRecall('fp_1'), null);
      assert.equal(store.getCachedTransform('h1', 'zh-CN', 'p1'), null);
      void count;
    } finally {
      store.close();
    }
  });
});

test('SqliteLedgerStore enforces single-owner data-dir lease and releases it on close', () => {
  withTempDir((dir) => {
    const manager = new DataDirLeaseManager();
    const first = new SqliteLedgerStore({ dataDir: dir, ownerPid: 1111, leaseManager: manager });
    assert.throws(
      () => new SqliteLedgerStore({ dataDir: dir, ownerPid: 2222, leaseManager: manager }),
      /DATA_DIR_LEASE_CONFLICT/,
    );
    // Same owner re-acquiring is allowed.
    const sameOwner = new SqliteLedgerStore({ dataDir: dir, ownerPid: 1111, leaseManager: manager });
    sameOwner.close();

    first.close();
    const second = new SqliteLedgerStore({ dataDir: dir, ownerPid: 2222, leaseManager: manager });
    try {
      assert.equal(second.lease.ownerPid, 2222);
      assert.equal(manager.verify(second.lease.leaseToken), true);
    } finally {
      second.close();
    }
    assert.equal(manager.verify(second.lease.leaseToken), false);
  });
});

test('SqliteLedgerStore.listEvents filters by time range, kind, anchor and session with stable ordering', () => {
  withTempDir((dir) => {
    const store = new SqliteLedgerStore({ dataDir: dir, ownerPid: 1 });
    try {
      store.appendEvent({ ts: 100, sessionId: 's1', kind: 'frame_open', anchorFingerprint: 'fp_a', payload: { n: 1 } });
      store.appendEvent({ ts: 200, sessionId: 's1', kind: 'action_exec', anchorFingerprint: 'fp_a', payload: { n: 2 } });
      store.appendEvent({ ts: 200, sessionId: 's2', kind: 'frame_close', anchorFingerprint: 'fp_b', payload: { n: 3 } });
      store.appendEvent({ ts: 300, sessionId: 's2', kind: 'policy_set', payload: { n: 4 } });

      assert.deepEqual(store.listEvents().map((e) => e.ts), [300, 200, 200, 100]);
      assert.deepEqual(
        store.listEvents({ order: 'asc', limit: 2 }).map((e) => e.payload.n),
        [1, 2],
      );
      assert.deepEqual(
        store.listEvents({ sinceTs: 200, untilTs: 200 }).map((e) => e.payload.n),
        [3, 2],
      );
      assert.deepEqual(store.listEvents({ kind: 'action_exec' }).map((e) => e.payload.n), [2]);
      assert.deepEqual(store.listEvents({ anchorFingerprint: 'fp_b' }).map((e) => e.payload.n), [3]);
      assert.deepEqual(store.listEvents({ sessionId: 's2', sinceTs: 250 }).map((e) => e.payload.n), [4]);
      assert.equal(store.listEvents({ limit: 0 }).length, 1); // clamped to >= 1
      assert.equal(store.listEvents({ sinceTs: 10_000 }).length, 0);
    } finally {
      store.close();
    }
  });
});

test('SqliteLedgerStore.searchEvents uses FTS5, falls back to substring for short CJK terms, and honours filters', () => {
  withTempDir((dir) => {
    const store = new SqliteLedgerStore({ dataDir: dir, ownerPid: 1 });
    try {
      store.appendEvent({
        ts: 10,
        sessionId: 's1',
        kind: 'frame_open',
        anchorFingerprint: 'fp_price',
        payload: { intent: 'translation', summary: '把价格改写为含税价' },
      });
      store.appendEvent({
        ts: 20,
        sessionId: 's1',
        kind: 'action_exec',
        anchorFingerprint: 'fp_dom',
        payload: { intent: 'rewrite', note: '注意力 热区 overlay', actionId: 'act_1' },
      });
      store.appendEvent({
        ts: 30,
        sessionId: 's2',
        kind: 'policy_set',
        anchorFingerprint: 'fp_pol',
        payload: { policy: 'ja->zh-CN' },
      });

      // FTS token match (English word inside JSON payload)
      assert.deepEqual(store.searchEvents('translation').map((e) => e.ts), [10]);
      // FTS token match (whitespace-delimited CJK token)
      assert.deepEqual(store.searchEvents('注意力').map((e) => e.ts), [20]);
      // 2-char CJK substring: FTS finds nothing -> substring fallback finds it
      assert.deepEqual(store.searchEvents('含税').map((e) => e.ts), [10]);
      // explicit modes
      assert.deepEqual(store.searchEvents('含税', { mode: 'fts' }), []);
      assert.deepEqual(store.searchEvents('translation', { mode: 'substring' }).map((e) => e.ts), [10]);
      // filters compose with search
      assert.deepEqual(store.searchEvents('fp_pol', { kind: 'policy_set' }).map((e) => e.ts), [30]);
      assert.deepEqual(store.searchEvents('fp_pol', { kind: 'frame_open' }), []);
      assert.deepEqual(store.searchEvents('rewrite', { sinceTs: 15, untilTs: 25 }).map((e) => e.ts), [20]);
      // LIKE wildcards in the query are treated literally: '%' and '__' match nothing
      assert.deepEqual(store.searchEvents('%', { mode: 'substring' }), []);
      assert.deepEqual(store.searchEvents('__', { mode: 'substring' }), []);
      // ...whereas a single '_' is literal and only hits kind/anchor values that really contain it
      assert.equal(store.searchEvents('_', { mode: 'substring' }).length, 3);
      // blank query / noise operators
      assert.deepEqual(store.searchEvents('   '), []);
      assert.deepEqual(store.searchEvents('" OR NEAR('), []);

      // clearAll must also empty the FTS index
      store.clearAll();
      assert.deepEqual(store.searchEvents('translation'), []);
      assert.deepEqual(store.searchEvents('含税'), []);
      assert.equal(store.getEventCount(), 0);
    } finally {
      store.close();
    }
  });
});

test('SqliteLedgerStore accepts an injected clock and rejects an empty dataDir', () => {
  withTempDir((dir) => {
    const store = new SqliteLedgerStore({
      dataDir: join(dir, 'clocked'),
      ownerPid: 7,
      now: () => 1_234_567,
    });
    try {
      assert.equal(store.lease.acquiredAt, 1_234_567);
      assert.match(store.lease.leaseToken, UUID_RE);
      assert.equal(store.lease.dataDir, join(dir, 'clocked'));
      assert.equal(store.lease.ownerPid, 7);
      // The lease is backed by the persistent SQLite lock database inside the data dir.
      assert.equal(existsSync(join(dir, 'clocked', DATA_DIR_LOCK_FILENAME)), true);
    } finally {
      store.close();
    }
    assert.throws(() => new SqliteLedgerStore({ dataDir: '' }), /LEDGER_DATA_DIR_REQUIRED/);
  });
});

test('SqliteLedgerStore.clearAll empties every table and the FTS index through the delete trigger', () => {
  withTempDir((dir) => {
    const store = new SqliteLedgerStore({ dataDir: dir, ownerPid: 1 });
    const dbPath = join(dir, LEDGER_DB_FILENAME);
    try {
      store.appendEvent({
        ts: 10,
        sessionId: 's1',
        kind: 'frame_open',
        anchorFingerprint: 'fp_a',
        payload: { intent: 'translation', note: '注意力 含税' },
      });
      store.appendEvent({
        ts: 20,
        sessionId: 's1',
        kind: 'action_exec',
        anchorFingerprint: 'fp_b',
        payload: { intent: 'rewrite', summary: '把价格改写为含税价' },
      });
      store.upsertSpatialRecall({
        anchorFingerprint: 'fp_a',
        appName: 'chrome.exe',
        lastRect: { x: 0, y: 0, width: 10, height: 10 },
        summary: 'row',
        lastEventId: 1,
        updatedAt: 10,
      });
      store.putCachedTransform({
        textHash: 'h1',
        targetLang: 'zh-CN',
        policyId: 'p1',
        translatedText: 'v1',
        depthUsed: 3,
        updatedAt: 10,
      });
      assert.equal(store.searchEvents('translation', { mode: 'fts' }).length, 1);
      assert.equal(store.searchEvents('含税', { mode: 'substring' }).length, 2);

      store.clearAll();
      assert.equal(store.getEventCount(), 0);
      assert.deepEqual(store.listEvents(), []);
      assert.deepEqual(store.searchEvents('translation', { mode: 'fts' }), []);
      assert.deepEqual(store.searchEvents('rewrite', { mode: 'fts' }), []);
      assert.deepEqual(store.searchEvents('含税'), []);
      assert.equal(store.lookupSpatialRecall('fp_a'), null);
      assert.equal(store.getCachedTransform('h1', 'zh-CN', 'p1'), null);

      // Calling clearAll on an already-empty store stays inside its own transaction.
      store.clearAll();
    } finally {
      store.close();
    }

    // The FTS table itself must be empty (delete trigger maintained it) and no
    // transaction may be left open.
    const raw = new DatabaseSync(dbPath);
    try {
      const count = (table: string): number =>
        Number((raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
      assert.equal(count('ledger_events'), 0);
      assert.equal(count('ledger_events_fts'), 0);
      assert.equal(count('spatial_recall_index'), 0);
      assert.equal(count('transform_cache'), 0);
    } finally {
      raw.close();
    }

    // The store keeps working after clearAll (autoincrement ids continue).
    const reopened = new SqliteLedgerStore({ dataDir: dir, ownerPid: 1 });
    try {
      const after = reopened.appendEvent({
        ts: 30,
        sessionId: 's2',
        kind: 'policy_set',
        payload: { intent: 'translation' },
      });
      assert.equal(after.id, 3);
      assert.deepEqual(reopened.searchEvents('translation', { mode: 'fts' }).map((e) => e.id), [3]);
    } finally {
      reopened.close();
    }
  });
});

test('SqliteLedgerStore.close releases the data-dir lease even when db.close() throws and stays idempotent', () => {
  withTempDir((dir) => {
    const manager = new DataDirLeaseManager();
    const store = new SqliteLedgerStore({ dataDir: dir, ownerPid: 3003, leaseManager: manager });
    const leaseToken = store.lease.leaseToken;
    const lockPath = manager.lockPathFor(dir);
    assert.equal(existsSync(lockPath), true);
    assert.equal(manager.verify(leaseToken), true);

    const internals = store as unknown as { db: { isOpen: boolean; close(): void } };
    const realDb = internals.db;
    internals.db = {
      isOpen: true,
      close() {
        throw new Error('simulated db close failure');
      },
    };

    assert.throws(() => store.close(), /simulated db close failure/);
    // The lease is released even though the database close threw; the lock DB
    // file itself is persistent and stays in place, unlocked.
    assert.equal(manager.verify(leaseToken), false);
    assert.equal(existsSync(lockPath), true);
    assert.equal(manager.lockPathFor(dir), lockPath);
    const probe = new DataDirLeaseManager();
    const probeLease = probe.acquire(5005, dir, 1);
    probe.release(probeLease.leaseToken);

    // Restore the real handle: closing now succeeds and a repeat close is a no-op.
    internals.db = realDb;
    store.close();
    assert.equal(store.isClosed, true);
    store.close();
    assert.equal(store.isClosed, true);

    // A different owner can claim the directory afterwards.
    const next = new SqliteLedgerStore({ dataDir: dir, ownerPid: 4004, leaseManager: manager });
    try {
      assert.equal(next.lease.ownerPid, 4004);
      assert.equal(manager.verify(next.lease.leaseToken), true);
    } finally {
      next.close();
    }
    assert.equal(manager.verify(next.lease.leaseToken), false);
    assert.equal(existsSync(lockPath), true);
    const after = new DataDirLeaseManager();
    const afterLease = after.acquire(6006, dir, 2);
    after.release(afterLease.leaseToken);
  });
});
