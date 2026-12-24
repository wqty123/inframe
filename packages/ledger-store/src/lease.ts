import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { DaemonOwnerLease } from '@inframe/core-types';

/**
 * SQLite database file inside the data directory whose OS file lock claims the
 * directory across processes. It is created on first acquire and intentionally
 * never deleted: unlinking a lock file that another process may already have
 * open re-introduces the classic lock/inode TOCTOU race.
 */
export const DATA_DIR_LOCK_FILENAME = 'inframe.lock.sqlite';

export type DataDirLeaseErrorCode = 'DATA_DIR_LEASE_CONFLICT' | 'DATA_DIR_LEASE_IO_ERROR';

export interface DataDirLeaseErrorDetails {
  /** Lock database involved in the failure. */
  readonly lockPath?: string;
  /** PID of the in-process lease holder (only known for same-manager conflicts). */
  readonly holderPid?: number;
  /** SQLite result code (e.g. `5` = `SQLITE_BUSY`) when the failure came from SQLite. */
  readonly sqliteCode?: number;
  /** OS errno (`EPERM`, `EACCES`, ...) or SQLite symbolic code (`SQLITE_BUSY`, `SQLITE_CANTOPEN`, ...). */
  readonly errno?: string;
}

/**
 * Typed failure raised by {@link DataDirLeaseManager}. `message` always starts
 * with `code` so string matching on the `DATA_DIR_LEASE_*` prefixes keeps
 * working alongside `err.code`.
 */
export class DataDirLeaseError extends Error {
  readonly code: DataDirLeaseErrorCode;
  readonly lockPath?: string;
  readonly holderPid?: number;
  readonly sqliteCode?: number;
  readonly errno?: string;

  constructor(code: DataDirLeaseErrorCode, message: string, details: DataDirLeaseErrorDetails = {}) {
    super(message);
    this.name = 'DataDirLeaseError';
    this.code = code;
    if (details.lockPath !== undefined) this.lockPath = details.lockPath;
    if (details.holderPid !== undefined) this.holderPid = details.holderPid;
    if (details.sqliteCode !== undefined) this.sqliteCode = details.sqliteCode;
    if (details.errno !== undefined) this.errno = details.errno;
  }
}

export interface DataDirLeaseManagerOptions {
  /** Lock database file name inside `dataDir`. Defaults to `inframe.lock.sqlite`. */
  readonly lockFileName?: string;
  /**
   * How long (ms) SQLite waits for a concurrent holder before the acquire fails
   * with `DATA_DIR_LEASE_CONFLICT`. Defaults to `0` (fail fast). Keep this short:
   * a lease conflict is a terminal condition, not a queue.
   */
  readonly busyTimeoutMs?: number;
}

/** SQLite primary result codes we map to typed lease failures. */
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

const SQLITE_CODE_NAMES: Readonly<Record<number, string>> = {
  5: 'SQLITE_BUSY',
  6: 'SQLITE_LOCKED',
  10: 'SQLITE_IOERR',
  11: 'SQLITE_CORRUPT',
  13: 'SQLITE_FULL',
  14: 'SQLITE_CANTOPEN',
  26: 'SQLITE_NOTADB',
};

function sqliteCodeName(code: number): string {
  const base = code & 0xff;
  return SQLITE_CODE_NAMES[base] ?? `SQLITE_${base}`;
}

interface SqliteFailureInfo {
  readonly busy: boolean;
  readonly sqliteCode?: number;
  readonly errno: string;
  readonly message: string;
}

/**
 * Normalises a `node:sqlite` error (`{ code: 'ERR_SQLITE_ERROR', errcode,
 * errstr, message }`) into what the lease error mapping needs.
 */
function describeSqliteFailure(err: unknown): SqliteFailureInfo {
  const record = (typeof err === 'object' && err !== null ? err : {}) as {
    code?: unknown;
    errcode?: unknown;
    errstr?: unknown;
    message?: unknown;
  };
  const message = typeof record.message === 'string' ? record.message : String(err);
  if (typeof record.errcode === 'number' && Number.isInteger(record.errcode)) {
    const base = record.errcode & 0xff;
    const busy = base === SQLITE_BUSY || base === SQLITE_LOCKED;
    return {
      busy,
      sqliteCode: record.errcode,
      errno: sqliteCodeName(record.errcode),
      message: typeof record.errstr === 'string' && record.errstr.length > 0 ? record.errstr : message,
    };
  }
  const errno = typeof record.code === 'string' && record.code.length > 0 ? record.code : 'EUNKNOWN';
  return { busy: false, errno, message };
}

interface HeldLock {
  /** Normalised map key (`resolve(dataDir)`). */
  readonly key: string;
  readonly dataDir: string;
  readonly lockPath: string;
  readonly ownerPid: number;
  /** Current token; replaced on same-owner reentry. */
  leaseToken: string;
  /** Open connection that owns the SQLite exclusive lock. */
  readonly db: DatabaseSync;
}

/**
 * Single-owner data-dir lease manager (prevents concurrent inframe instances
 * from corrupting the local SQLite Ledger database).
 *
 * The lease is a SQLite-native cross-process lock, not a hand-written lock
 * file: there is no PID probing, no reclaim guard and no stale-lock takeover
 * logic, hence no TOCTOU window. Every acquire opens
 * `<dataDir>/inframe.lock.sqlite` and runs:
 *
 *   PRAGMA busy_timeout = <busyTimeoutMs>;
 *   PRAGMA journal_mode = MEMORY;
 *   PRAGMA locking_mode = EXCLUSIVE;
 *   BEGIN IMMEDIATE;
 *
 * and keeps that connection + transaction open for the lifetime of the lease.
 * The OS kernel owns the file lock: a second process (or a second connection)
 * attempting the same sequence gets `SQLITE_BUSY`/`SQLITE_LOCKED`, mapped to
 * `DATA_DIR_LEASE_CONFLICT`. If the holder dies for any reason — including
 * `SIGKILL` / `TerminateProcess` — the kernel closes its handles and drops the
 * lock immediately, so the next acquire succeeds without any stale-lock
 * heuristic. `release(token)` rolls the transaction back and closes the
 * connection; it is idempotent and ignores unknown or superseded tokens.
 *
 * The lock database is never written, so it cannot be corrupted by a crash; the
 * in-memory journal keeps the data directory free of `-journal` leftovers.
 */
export class DataDirLeaseManager {
  private readonly held = new Map<string, HeldLock>();
  private readonly lockFileName: string;
  private readonly busyTimeoutMs: number;

  constructor(options: DataDirLeaseManagerOptions = {}) {
    this.lockFileName = options.lockFileName ?? DATA_DIR_LOCK_FILENAME;
    const timeout = options.busyTimeoutMs;
    this.busyTimeoutMs = typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0 ? Math.trunc(timeout) : 0;
  }

  lockPathFor(dataDir: string): string {
    return join(dataDir, this.lockFileName);
  }

  acquire(ownerPid: number, dataDir: string, nowTs = Date.now()): DaemonOwnerLease {
    const key = resolve(dataDir);
    const existing = this.held.get(key);
    if (existing !== undefined) {
      if (existing.ownerPid !== ownerPid) {
        throw new DataDirLeaseError(
          'DATA_DIR_LEASE_CONFLICT',
          `DATA_DIR_LEASE_CONFLICT: ${dataDir} already owned by PID ${existing.ownerPid}`,
          { lockPath: existing.lockPath, holderPid: existing.ownerPid },
        );
      }
      // Same-owner reentry on this manager: supersede the token while the same
      // connection keeps holding the SQLite lock. The old handle becomes inert.
      const token = randomUUID();
      existing.leaseToken = token;
      return { ownerPid, dataDir, acquiredAt: nowTs, leaseToken: token };
    }

    const lockPath = this.lockPathFor(dataDir);
    try {
      mkdirSync(dataDir, { recursive: true });
    } catch (err) {
      throw this.ioError(`cannot create data directory ${dataDir}`, lockPath, err);
    }

    const db = this.openLockDatabase(dataDir, lockPath);
    const token = randomUUID();
    this.held.set(key, { key, dataDir, lockPath, ownerPid, leaseToken: token, db });
    return { ownerPid, dataDir, acquiredAt: nowTs, leaseToken: token };
  }

  verify(leaseToken: string): boolean {
    for (const held of this.held.values()) {
      if (held.leaseToken === leaseToken) return true;
    }
    return false;
  }

  /**
   * Releases the lease that owns `leaseToken`. Unknown or superseded tokens are
   * ignored (they can never release another handle's lock). Idempotent.
   */
  release(leaseToken: string): void {
    let target: HeldLock | undefined;
    for (const held of this.held.values()) {
      if (held.leaseToken === leaseToken) {
        target = held;
        break;
      }
    }
    if (target === undefined) return;
    this.held.delete(target.key);

    // End the write transaction first (the lock is only dropped on close in
    // EXCLUSIVE locking mode), then close the connection. Both steps are
    // best-effort: if close fails the kernel still releases the lock when the
    // process exits.
    try {
      if (target.db.isOpen) target.db.exec('ROLLBACK');
    } catch {
      // Transaction already aborted; closing below is what matters.
    }
    try {
      if (target.db.isOpen) target.db.close();
    } catch {
      // Leave the connection to process teardown; never throw from release().
    }
  }

  // ---------------------------------------------------------------- Internals

  private openLockDatabase(dataDir: string, lockPath: string): DatabaseSync {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(lockPath);
      db.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`);
      // The lock DB is never written; an in-memory journal keeps the directory
      // clean (no `-journal` file left behind if the holder is hard-killed).
      db.exec('PRAGMA journal_mode = MEMORY');
      // EXCLUSIVE locking mode: once the connection acquires a file lock it
      // keeps it until closed. BEGIN IMMEDIATE then takes the RESERVED write
      // lock, which only one connection can hold at a time.
      db.exec('PRAGMA locking_mode = EXCLUSIVE');
      db.exec('BEGIN IMMEDIATE');
      return db;
    } catch (err) {
      if (db !== null) {
        try {
          db.close();
        } catch {
          // Keep the original failure.
        }
      }
      throw this.mapSqliteFailure(err, dataDir, lockPath);
    }
  }

  private mapSqliteFailure(err: unknown, dataDir: string, lockPath: string): DataDirLeaseError {
    const info = describeSqliteFailure(err);
    const details: DataDirLeaseErrorDetails = {
      lockPath,
      errno: info.errno,
      ...(info.sqliteCode !== undefined ? { sqliteCode: info.sqliteCode } : {}),
    };
    if (info.busy) {
      return new DataDirLeaseError(
        'DATA_DIR_LEASE_CONFLICT',
        `DATA_DIR_LEASE_CONFLICT: ${dataDir} is locked by another process ` +
          `(lock db ${lockPath}: ${info.message})`,
        details,
      );
    }
    return new DataDirLeaseError(
      'DATA_DIR_LEASE_IO_ERROR',
      `DATA_DIR_LEASE_IO_ERROR: cannot acquire lock ${lockPath} (${info.errno}: ${info.message})`,
      details,
    );
  }

  private ioError(what: string, filePath: string, err: unknown): DataDirLeaseError {
    const e = err as NodeJS.ErrnoException | undefined;
    const errno = typeof e?.code === 'string' ? e.code : 'EUNKNOWN';
    const detail = e instanceof Error ? e.message : String(err);
    return new DataDirLeaseError(
      'DATA_DIR_LEASE_IO_ERROR',
      `DATA_DIR_LEASE_IO_ERROR: ${what} (${errno}: ${detail})`,
      { lockPath: filePath, errno },
    );
  }
}
