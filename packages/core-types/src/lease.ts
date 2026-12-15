import type { TimestampMs } from './primitives.js';

/**
 * Single-owner lease over the local inframe data directory (SQLite Ledger,
 * transform cache). Only the holder of the active `leaseToken` may open the
 * database for writing; a second instance must fail fast instead of risking
 * WAL corruption.
 */
export type DaemonOwnerLease = {
  ownerPid: number;
  dataDir: string;
  acquiredAt: TimestampMs;
  leaseToken: string;
};

export interface DataDirLeasePort {
  acquire(ownerPid: number, dataDir: string, nowTs?: TimestampMs): DaemonOwnerLease;
  verify(leaseToken: string): boolean;
  release(leaseToken: string): void;
}
