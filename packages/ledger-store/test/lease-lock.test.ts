import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { DataDirLeaseManager, DATA_DIR_LOCK_FILENAME, SqliteLedgerStore } from '../src/index.js';

function makeDataDir(): { dataDir: string; cleanup: () => void } {
  const dataDir = mkdtempSync(join(tmpdir(), 'inframe-lease-'));
  return { dataDir, cleanup: () => rmSync(dataDir, { recursive: true, force: true }) };
}

describe('@inframe/ledger-store — cross-process data-dir lease lock file', () => {
  it('creates the lock file on acquire and removes it on release', () => {
    const { dataDir, cleanup } = makeDataDir();
    try {
      const manager = new DataDirLeaseManager();
      const lease = manager.acquire(4242, dataDir, 1000);
      const lockPath = join(dataDir, DATA_DIR_LOCK_FILENAME);
      assert.equal(manager.lockPathFor(dataDir), lockPath);
      assert.equal(existsSync(lockPath), true);
      const onDisk = JSON.parse(readFileSync(lockPath, 'utf8')) as Record<string, unknown>;
      assert.deepEqual(onDisk, { ownerPid: 4242, leaseToken: lease.leaseToken, acquiredAt: 1000 });
      assert.equal(manager.verify(lease.leaseToken), true);

      manager.release(lease.leaseToken);
      assert.equal(existsSync(lockPath), false);
      assert.equal(manager.verify(lease.leaseToken), false);

      // Releasing an unknown token is a no-op.
      const second = manager.acquire(4242, dataDir, 1001);
      manager.release('bogus-token');
      assert.equal(existsSync(lockPath), true);
      manager.release(second.leaseToken);
      assert.equal(existsSync(lockPath), false);
    } finally {
      cleanup();
    }
  });

  it('rejects a second owner while the lock is held by a live PID and allows it after release', () => {
    const { dataDir, cleanup } = makeDataDir();
    try {
      const alive = new Set([1111]);
      const first = new DataDirLeaseManager({ isProcessAlive: (pid) => alive.has(pid) });
      const second = new DataDirLeaseManager({ isProcessAlive: (pid) => alive.has(pid) });

      const lease = first.acquire(1111, dataDir, 2000);
      assert.throws(
        () => second.acquire(2222, dataDir, 2001),
        (err: unknown) => err instanceof Error && err.message.startsWith('DATA_DIR_LEASE_CONFLICT') && err.message.includes('PID 1111'),
      );

      // The failed acquire must not have clobbered the holder's lock file.
      const onDisk = JSON.parse(readFileSync(join(dataDir, DATA_DIR_LOCK_FILENAME), 'utf8')) as Record<string, unknown>;
      assert.equal(onDisk.ownerPid, 1111);
      assert.equal(onDisk.leaseToken, lease.leaseToken);

      first.release(lease.leaseToken);
      const lease2 = second.acquire(2222, dataDir, 2002);
      assert.equal(lease2.ownerPid, 2222);
      second.release(lease2.leaseToken);
    } finally {
      cleanup();
    }
  });

  it('is re-entrant for the same PID and reclaims a stale lock from a dead PID', () => {
    const { dataDir, cleanup } = makeDataDir();
    try {
      const alive = new Set<number>();
      const manager = new DataDirLeaseManager({ isProcessAlive: (pid) => alive.has(pid) });

      // Dead PID 9999 wrote the lock and crashed.
      const lockPath = join(dataDir, DATA_DIR_LOCK_FILENAME);
      writeFileSync(lockPath, JSON.stringify({ ownerPid: 9999, leaseToken: 'lease_9999_1', acquiredAt: 1 }), 'utf8');

      const reclaimed = manager.acquire(1234, dataDir, 3000);
      assert.equal(reclaimed.ownerPid, 1234);
      const onDisk = JSON.parse(readFileSync(lockPath, 'utf8')) as Record<string, unknown>;
      assert.equal(onDisk.ownerPid, 1234);
      assert.equal(onDisk.leaseToken, reclaimed.leaseToken);

      // Same PID re-opening the same data dir (second manager / second store) refreshes the lock.
      const manager2 = new DataDirLeaseManager({ isProcessAlive: (pid) => alive.has(pid) });
      const reentrant = manager2.acquire(1234, dataDir, 3005);
      const refreshed = JSON.parse(readFileSync(lockPath, 'utf8')) as Record<string, unknown>;
      assert.equal(refreshed.leaseToken, reentrant.leaseToken);
      assert.equal(refreshed.acquiredAt, 3005);

      // The first manager's stale token must not delete the refreshed lock.
      manager.release(reclaimed.leaseToken);
      assert.equal(existsSync(lockPath), true);
      manager2.release(reentrant.leaseToken);
      assert.equal(existsSync(lockPath), false);
    } finally {
      cleanup();
    }
  });

  it('reclaims corrupt or structurally invalid lock files instead of deadlocking', () => {
    const { dataDir, cleanup } = makeDataDir();
    try {
      const lockPath = join(dataDir, DATA_DIR_LOCK_FILENAME);
      const manager = new DataDirLeaseManager({ isProcessAlive: () => true });

      writeFileSync(lockPath, '{ not json', 'utf8');
      const lease = manager.acquire(777, dataDir, 4000);
      assert.equal(lease.ownerPid, 777);
      manager.release(lease.leaseToken);

      writeFileSync(lockPath, JSON.stringify({ ownerPid: -5, leaseToken: '' }), 'utf8');
      const lease2 = manager.acquire(778, dataDir, 4001);
      assert.equal(lease2.ownerPid, 778);
      manager.release(lease2.leaseToken);
      assert.equal(existsSync(lockPath), false);
    } finally {
      cleanup();
    }
  });

  it('blocks a real second process and reclaims the lock after that process dies', async () => {
    const { dataDir, cleanup } = makeDataDir();
    const scriptDir = mkdtempSync(join(tmpdir(), 'inframe-lease-child-'));
    const storeEntry = pathToFileURL(join(import.meta.dirname, '..', 'src', 'index.js')).href;
    const scriptPath = join(scriptDir, 'holder.mjs');
    writeFileSync(
      scriptPath,
      `import { SqliteLedgerStore } from ${JSON.stringify(storeEntry)};\n` +
        `const store = new SqliteLedgerStore({ dataDir: process.argv[2] });\n` +
        `process.stdout.write('LOCKED\\n');\n` +
        `process.stdin.resume();\n` +
        `process.stdin.on('end', () => { store.close(); process.exit(0); });\n`,
      'utf8',
    );

    const child = spawn(process.execPath, [scriptPath, dataDir], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    try {
      await new Promise<void>((resolve, reject) => {
        let out = '';
        const timer = setTimeout(() => reject(new Error(`child did not lock in time; output=${JSON.stringify(out)} stderr=${stderr}`)), 15_000);
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => {
          out += chunk;
          if (out.includes('LOCKED')) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`child exited early with code ${String(code)} stderr=${stderr}`));
        });
      });

      assert.equal(existsSync(join(dataDir, DATA_DIR_LOCK_FILENAME)), true);
      const holderPid = child.pid as number;
      assert.throws(
        () => new SqliteLedgerStore({ dataDir }),
        (err: unknown) => err instanceof Error && err.message.startsWith('DATA_DIR_LEASE_CONFLICT') && err.message.includes(`PID ${holderPid}`),
      );

      // Hard-kill the holder (no cleanup handler runs) -> stale lock must be reclaimed.
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      child.kill('SIGKILL');
      await exited;

      const store = new SqliteLedgerStore({ dataDir });
      try {
        const entry = store.appendEvent({ ts: 5000, sessionId: 's1', kind: 'frame_open', payload: { ok: true } });
        assert.equal(entry.id, 1);
      } finally {
        store.close();
      }
      assert.equal(existsSync(join(dataDir, DATA_DIR_LOCK_FILENAME)), false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      cleanup();
      rmSync(scriptDir, { recursive: true, force: true });
    }
  });
});
