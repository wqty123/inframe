import {
  linkSync,
  mkdirSync,
  openSync,
  closeSync,
  writeSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { DaemonOwnerLease } from '@inframe/core-types';

/** File written next to the SQLite database to claim the data directory across processes. */
export const DATA_DIR_LOCK_FILENAME = '.inframe-lease.json';

export interface DataDirLeaseManagerOptions {
  /** Lock file name inside `dataDir`. Defaults to `.inframe-lease.json`. */
  readonly lockFileName?: string;
  /** Liveness probe for a foreign owner PID. Defaults to `process.kill(pid, 0)`. */
  readonly isProcessAlive?: (pid: number) => boolean;
}

interface LockFileRecord {
  readonly ownerPid: number;
  readonly leaseToken: string;
  readonly acquiredAt: number;
}

function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user/elevation level.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function tryUnlink(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // already gone
  }
}

/**
 * Single-owner data-dir lease manager (prevents concurrent inframe instances
 * from corrupting the local SQLite Ledger database).
 *
 * Enforcement is two-layered:
 * 1. In-process bookkeeping (fast path, shared manager instance across stores).
 * 2. A cross-process lock file (`<dataDir>/.inframe-lease.json`) created
 *    atomically (temp file + hard link, falling back to `O_CREAT|O_EXCL`).
 *    A lock left behind by a dead PID (or an unreadable/corrupt lock file) is
 *    reclaimed; a lock held by a live PID raises `DATA_DIR_LEASE_CONFLICT`.
 */
export class DataDirLeaseManager {
  private activeLease: DaemonOwnerLease | null = null;
  private readonly lockFileName: string;
  private readonly isProcessAlive: (pid: number) => boolean;

  constructor(options: DataDirLeaseManagerOptions = {}) {
    this.lockFileName = options.lockFileName ?? DATA_DIR_LOCK_FILENAME;
    this.isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;
  }

  lockPathFor(dataDir: string): string {
    return join(dataDir, this.lockFileName);
  }

  acquire(ownerPid: number, dataDir: string, nowTs = Date.now()): DaemonOwnerLease {
    if (this.activeLease && this.activeLease.dataDir === dataDir && this.activeLease.ownerPid !== ownerPid) {
      throw new Error(
        `DATA_DIR_LEASE_CONFLICT: ${dataDir} already owned by PID ${this.activeLease.ownerPid}`,
      );
    }

    const lease: DaemonOwnerLease = {
      ownerPid,
      dataDir,
      acquiredAt: nowTs,
      leaseToken: `lease_${ownerPid}_${nowTs}`,
    };

    mkdirSync(dataDir, { recursive: true });
    this.writeLockFile(dataDir, lease);

    this.activeLease = lease;
    return lease;
  }

  verify(leaseToken: string): boolean {
    return this.activeLease !== null && this.activeLease.leaseToken === leaseToken;
  }

  release(leaseToken: string): void {
    const active = this.activeLease;
    if (!active || active.leaseToken !== leaseToken) {
      return;
    }
    const lockPath = this.lockPathFor(active.dataDir);
    const existing = this.readLockFile(lockPath);
    // Only delete the lock we own: if another process has replaced it in the
    // meantime, that lock belongs to the new owner.
    if (existing === null || existing.leaseToken === leaseToken) {
      tryUnlink(lockPath);
    }
    this.activeLease = null;
  }

  // ---------------------------------------------------------------- Internals

  private writeLockFile(dataDir: string, lease: DaemonOwnerLease): void {
    const lockPath = this.lockPathFor(dataDir);
    const record: LockFileRecord = {
      ownerPid: lease.ownerPid,
      leaseToken: lease.leaseToken,
      acquiredAt: lease.acquiredAt,
    };
    const payload = `${JSON.stringify(record)}\n`;

    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (this.tryCreateExclusive(lockPath, payload)) {
        return;
      }

      const existing = this.readLockFile(lockPath);
      if (existing !== null && existing.ownerPid === lease.ownerPid) {
        // Same process re-opening the same data dir (re-entrant, matching the
        // previous in-process semantics): refresh the lock with our token.
        writeFileSync(lockPath, payload, 'utf8');
        return;
      }

      if (existing === null) {
        // Unreadable/corrupt lock file left by a crashed writer: reclaim it.
        tryUnlink(lockPath);
        continue;
      }

      if (!this.isProcessAlive(existing.ownerPid)) {
        // Stale lock from a dead process: reclaim it.
        tryUnlink(lockPath);
        continue;
      }

      throw new Error(
        `DATA_DIR_LEASE_CONFLICT: ${dataDir} is locked by PID ${existing.ownerPid} ` +
          `(lock file ${lockPath}, acquiredAt=${existing.acquiredAt})`,
      );
    }

    throw new Error(`DATA_DIR_LEASE_CONFLICT: unable to claim data dir lock ${lockPath} after retries`);
  }

  private tryCreateExclusive(lockPath: string, payload: string): boolean {
    const tmpPath = `${lockPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    let linked = false;
    try {
      writeFileSync(tmpPath, payload, 'utf8');
      try {
        // link() is atomic and fails with EEXIST when the lock file exists, and
        // the lock file only ever becomes visible with its full content written.
        linkSync(tmpPath, lockPath);
        linked = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') {
          return false;
        }
        // Filesystems without hard-link support: fall back to O_CREAT|O_EXCL.
        try {
          const fd = openSync(lockPath, 'wx');
          try {
            writeSync(fd, payload);
          } finally {
            closeSync(fd);
          }
          linked = true;
        } catch (fallbackErr) {
          if ((fallbackErr as NodeJS.ErrnoException).code === 'EEXIST') {
            return false;
          }
          throw fallbackErr;
        }
      }
      return linked;
    } finally {
      tryUnlink(tmpPath);
    }
  }

  private readLockFile(lockPath: string): LockFileRecord | null {
    let raw: string;
    try {
      raw = readFileSync(lockPath, 'utf8');
    } catch {
      return null;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<LockFileRecord>;
      if (
        typeof parsed.ownerPid !== 'number' ||
        !Number.isInteger(parsed.ownerPid) ||
        parsed.ownerPid <= 0 ||
        typeof parsed.leaseToken !== 'string' ||
        parsed.leaseToken.length === 0
      ) {
        return null;
      }
      return {
        ownerPid: parsed.ownerPid,
        leaseToken: parsed.leaseToken,
        acquiredAt: typeof parsed.acquiredAt === 'number' ? parsed.acquiredAt : 0,
      };
    } catch {
      return null;
    }
  }
}
