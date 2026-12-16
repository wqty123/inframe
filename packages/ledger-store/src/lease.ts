import type { DaemonOwnerLease } from '@inframe/core-types';

/**
 * Single-owner data-dir lease manager (prevents concurrent inframe instances
 * from corrupting the local SQLite Ledger database).
 */
export class DataDirLeaseManager {
  private activeLease: DaemonOwnerLease | null = null;

  acquire(ownerPid: number, dataDir: string, nowTs = Date.now()): DaemonOwnerLease {
    if (this.activeLease && this.activeLease.dataDir === dataDir && this.activeLease.ownerPid !== ownerPid) {
      throw new Error(
        `DATA_DIR_LEASE_CONFLICT: ${dataDir} already owned by PID ${this.activeLease.ownerPid}`,
      );
    }
    this.activeLease = {
      ownerPid,
      dataDir,
      acquiredAt: nowTs,
      leaseToken: `lease_${ownerPid}_${nowTs}`,
    };
    return this.activeLease;
  }

  verify(leaseToken: string): boolean {
    return this.activeLease !== null && this.activeLease.leaseToken === leaseToken;
  }

  release(leaseToken: string): void {
    if (this.activeLease?.leaseToken === leaseToken) {
      this.activeLease = null;
    }
  }
}
