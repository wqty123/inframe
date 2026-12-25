import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openSqliteRecallLedger, type RecallLedger } from '../src/ledger.js';
import { openSqliteSpatialLayerFS, type InMemorySpatialLayerFS } from '../src/spatial-layerfs.js';
import { openSqliteStoresInParallel, type ClosableSqliteStore } from '../src/sqlite-startup.js';

interface FakeStore extends ClosableSqliteStore {
  readonly label: string;
  closes: number;
}

const fakeStore = (label: string): FakeStore => ({
  label,
  closes: 0,
  close() {
    this.closes += 1;
  },
});

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test('openSqliteStoresInParallel starts both store openers before either settles', async () => {
  const started: string[] = [];
  let releaseLedger!: () => void;
  let releaseSpatial!: () => void;
  const ledgerGate = new Promise<void>((resolve) => { releaseLedger = resolve; });
  const spatialGate = new Promise<void>((resolve) => { releaseSpatial = resolve; });
  const ledger = fakeStore('ledger');
  const spatial = fakeStore('spatial');
  let settled = false;

  const opening = openSqliteStoresInParallel(
    async () => { started.push('ledger'); await ledgerGate; return ledger; },
    async () => { started.push('spatial'); await spatialGate; return spatial; },
  ).then((stores) => { settled = true; return stores; });

  // Both openers were called synchronously and neither gate has been released.
  assert.deepEqual(started, ['ledger', 'spatial']);
  assert.equal(settled, false);

  releaseLedger();
  await tick();
  assert.equal(settled, false, 'the pair resolves only when both stores are ready');

  releaseSpatial();
  const stores = await opening;
  assert.equal(stores.ledger, ledger);
  assert.equal(stores.spatialLayerFS, spatial);
  assert.equal(settled, true);
  assert.equal(ledger.closes, 0);
  assert.equal(spatial.closes, 0);
});

test('openSqliteStoresInParallel waits for the in-flight spatial open before rejecting and closes it', async () => {
  let releaseSpatial!: () => void;
  const spatialGate = new Promise<void>((resolve) => { releaseSpatial = resolve; });
  const spatial = fakeStore('spatial');
  const ledgerError = new Error('recall ledger open exploded');
  let outcome: 'pending' | 'fulfilled' | 'rejected' = 'pending';

  const opening = openSqliteStoresInParallel(
    async () => { throw ledgerError; },
    async () => { await spatialGate; return spatial; },
  ).then(
    () => { outcome = 'fulfilled'; return undefined; },
    (error: unknown) => { outcome = 'rejected'; return error; },
  );

  await tick();
  assert.equal(outcome, 'pending', 'no early rejection while the spatial opener is in flight');
  assert.equal(spatial.closes, 0);

  releaseSpatial();
  const error = await opening;
  assert.equal(outcome, 'rejected');
  assert.ok(error instanceof Error);
  assert.equal(error.message, 'failed to open the SQLite recall ledger: recall ledger open exploded');
  assert.equal(error.cause, ledgerError);
  assert.equal(spatial.closes, 1);
});

test('openSqliteStoresInParallel closes the opened ledger when the spatial open fails', async () => {
  const ledger = fakeStore('ledger');
  const spatialError = new Error('spatial open exploded');

  await assert.rejects(
    openSqliteStoresInParallel(
      async () => ledger,
      async () => { throw spatialError; },
    ),
    (error: unknown) =>
      error instanceof Error
      && error.message === 'failed to open the SQLite spatial LayerFS: spatial open exploded'
      && error.cause === spatialError,
  );
  assert.equal(ledger.closes, 1);
});

test('openSqliteStoresInParallel still starts the other opener when one throws synchronously', async () => {
  let spatialStarted = false;
  const spatial = fakeStore('spatial');
  const syncError = new Error('ledger ctor exploded');

  await assert.rejects(
    openSqliteStoresInParallel(
      () => { throw syncError; },
      async () => { spatialStarted = true; return spatial; },
    ),
    (error: unknown) => error instanceof Error && error.cause === syncError,
  );
  assert.equal(spatialStarted, true);
  assert.equal(spatial.closes, 1);
});

test('openSqliteStoresInParallel reports both open failures in one AggregateError', async () => {
  const ledgerError = new Error('ledger down');
  const spatialError = new Error('spatial down');

  await assert.rejects(
    openSqliteStoresInParallel(
      async () => { throw ledgerError; },
      async () => { throw spatialError; },
    ),
    (error: unknown) =>
      error instanceof AggregateError
      && error.errors.length === 2
      && error.errors.includes(ledgerError)
      && error.errors.includes(spatialError)
      && /failed to open the SQLite recall ledger: ledger down/.test(error.message)
      && /failed to open the SQLite spatial LayerFS: spatial down/.test(error.message),
  );
});

test('openSqliteStoresInParallel surfaces a close failure alongside the original open failure', async () => {
  const ledger = fakeStore('ledger');
  ledger.close = () => { throw new Error('ledger close exploded'); };
  const spatialError = new Error('spatial open exploded');

  await assert.rejects(
    openSqliteStoresInParallel(async () => ledger, async () => { throw spatialError; }),
    (error: unknown) =>
      error instanceof AggregateError
      && error.errors.length === 2
      && error.errors.includes(spatialError)
      && /failed to close the SQLite recall ledger: ledger close exploded/.test(error.message)
      && /failed to open the SQLite spatial LayerFS: spatial open exploded/.test(error.message),
  );
});

test('openSqliteStoresInParallel opens both real SQLite stores and returns usable handles', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'inframe-startup-'));
  try {
    const stores = await openSqliteStoresInParallel(
      () => openSqliteRecallLedger(path.join(dir, 'recall.sqlite')),
      () => openSqliteSpatialLayerFS(path.join(dir, 'spatial-layerfs.sqlite')),
    );
    try {
      const entry = stores.ledger.append({ ts: 1_000, kind: 'note', text: 'parallel startup' });
      assert.ok(stores.ledger.query({ text: 'parallel' }).some((e) => e.id === entry.id));
      assert.deepEqual(stores.spatialLayerFS.listHistoryBlobs().entries, []);
    } finally {
      stores.ledger.close();
      stores.spatialLayerFS.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('openSqliteStoresInParallel closes the real ledger when the spatial DB cannot open', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'inframe-startup-fail-'));
  try {
    let ledger: RecallLedger | undefined;
    await assert.rejects(
      openSqliteStoresInParallel(
        async () => (ledger = await openSqliteRecallLedger(path.join(dir, 'recall.sqlite'))),
        () => openSqliteSpatialLayerFS(path.join(dir, 'missing-dir', 'spatial-layerfs.sqlite')),
      ),
      (error: unknown) =>
        error instanceof Error
        && /failed to open the SQLite spatial LayerFS: unable to open database file/.test(error.message),
    );
    const openedLedger = ledger;
    assert.ok(openedLedger);
    assert.throws(() => openedLedger.query({}), /SqliteRecallLedger is closed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('openSqliteStoresInParallel closes the real spatial LayerFS when the ledger DB cannot open', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'inframe-startup-fail-'));
  try {
    let spatial: InMemorySpatialLayerFS | undefined;
    await assert.rejects(
      openSqliteStoresInParallel(
        () => openSqliteRecallLedger(path.join(dir, 'missing-dir', 'recall.sqlite')),
        async () => (spatial = await openSqliteSpatialLayerFS(path.join(dir, 'spatial-layerfs.sqlite'))),
      ),
      (error: unknown) =>
        error instanceof Error
        && /failed to open the SQLite recall ledger: unable to open database file/.test(error.message),
    );
    const openedSpatial = spatial;
    assert.ok(openedSpatial);
    assert.throws(() => openedSpatial.listHistoryBlobs(), /database is not open/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
