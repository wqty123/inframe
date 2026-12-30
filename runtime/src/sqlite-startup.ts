/**
 * Parallel startup for the two SQLite-backed Layer1 stores.
 *
 * `layer1-mcp-main.ts` used to await `openSqliteRecallLedger` and then
 * `openSqliteSpatialLayerFS`; the files are independent, so that serialized
 * their setup. This helper starts both concurrently and still guarantees that
 * a failed startup cannot leak the connection that did open.
 */

/** Minimal handle shape needed to roll back a partially successful open. */
export interface ClosableSqliteStore {
  close(): void;
}

export interface SqliteStartupStores<L extends ClosableSqliteStore, S extends ClosableSqliteStore> {
  readonly ledger: L;
  readonly spatialLayerFS: S;
}

type SqliteStoreName = 'recall ledger' | 'spatial LayerFS';

interface StoreFailure {
  readonly store: SqliteStoreName;
  readonly error: unknown;
}

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Invoke an opener immediately, normalizing a synchronous throw to a rejection. */
const startOpen = <T>(open: () => Promise<T>): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    try {
      resolve(open());
    } catch (error) {
      reject(error);
    }
  });

/**
 * Open the recall ledger and the spatial LayerFS concurrently.
 *
 * Both openers are called synchronously before this function suspends, and
 * `Promise.allSettled` is deliberate: if one opener rejects quickly, the other
 * may still be mid-open, so we wait for it to settle and close any handle it
 * produced before propagating the failure. On success the pair is returned
 * unchanged (the caller still owns and closes both handles).
 */
export async function openSqliteStoresInParallel<
  L extends ClosableSqliteStore,
  S extends ClosableSqliteStore,
>(
  openLedger: () => Promise<L>,
  openSpatialLayerFS: () => Promise<S>,
): Promise<SqliteStartupStores<L, S>> {
  const [ledgerResult, spatialResult] = await Promise.allSettled([
    startOpen(openLedger),
    startOpen(openSpatialLayerFS),
  ]);

  if (ledgerResult.status === 'fulfilled' && spatialResult.status === 'fulfilled') {
    return { ledger: ledgerResult.value, spatialLayerFS: spatialResult.value };
  }

  const failures: StoreFailure[] = [];
  if (ledgerResult.status === 'rejected') failures.push({ store: 'recall ledger', error: ledgerResult.reason });
  if (spatialResult.status === 'rejected') failures.push({ store: 'spatial LayerFS', error: spatialResult.reason });

  // allSettled above guarantees that the other opener has finished, so every
  // fulfilled result owns a live handle that must now be closed.
  const closeFailures: StoreFailure[] = [];
  const opened: Array<{ store: SqliteStoreName; handle: ClosableSqliteStore }> = [];
  if (ledgerResult.status === 'fulfilled') opened.push({ store: 'recall ledger', handle: ledgerResult.value });
  if (spatialResult.status === 'fulfilled') opened.push({ store: 'spatial LayerFS', handle: spatialResult.value });
  for (const { store, handle } of opened) {
    try {
      await handle.close();
    } catch (error) {
      closeFailures.push({ store, error });
    }
  }

  if (failures.length === 1 && closeFailures.length === 0) {
    const failure = failures[0]!;
    throw new Error(`failed to open the SQLite ${failure.store}: ${describeError(failure.error)}`, {
      cause: failure.error,
    });
  }

  const parts = [
    ...failures.map(({ store, error }) => `failed to open the SQLite ${store}: ${describeError(error)}`),
    ...closeFailures.map(({ store, error }) => `failed to close the SQLite ${store}: ${describeError(error)}`),
  ];
  throw new AggregateError(
    [...failures, ...closeFailures].map(({ error }) => error),
    `SQLite store startup failed: ${parts.join('; ')}`,
  );
}
