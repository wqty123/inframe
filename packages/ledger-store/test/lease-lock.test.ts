import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DATA_DIR_LOCK_FILENAME,
  DataDirLeaseError,
  DataDirLeaseManager,
  SqliteLedgerStore,
} from '../src/index.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Absolute file URL of the built module the child processes import. */
const STORE_ENTRY = pathToFileURL(join(import.meta.dirname, '..', 'src', 'index.js')).href;

function makeDataDir(): { dataDir: string; cleanup: () => void } {
  const dataDir = mkdtempSync(join(tmpdir(), 'inframe-lease-'));
  return { dataDir, cleanup: () => rmSync(dataDir, { recursive: true, force: true }) };
}

function lockPathIn(dataDir: string): string {
  return join(dataDir, DATA_DIR_LOCK_FILENAME);
}

function listDir(dataDir: string): string[] {
  return readdirSync(dataDir).sort();
}

function isLeaseConflict(err: unknown, lockPath?: string): err is DataDirLeaseError {
  if (!(err instanceof DataDirLeaseError)) return false;
  if (err.code !== 'DATA_DIR_LEASE_CONFLICT') return false;
  if (!err.message.startsWith('DATA_DIR_LEASE_CONFLICT')) return false;
  if (lockPath !== undefined && err.lockPath !== lockPath) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Multi-process harness: children import the built module, optionally wait on
// a shared "go" file so they race `acquire()` at the same moment, and report a
// single JSON line on stdout.
// ---------------------------------------------------------------------------

const CHILD_SCRIPT = `
import { existsSync } from 'node:fs';
import { DataDirLeaseManager } from ${JSON.stringify(STORE_ENTRY)};

const mode = process.argv[2];
const dataDir = process.argv[3];
const goPath = process.argv[4];
const manager = new DataDirLeaseManager();
const waiter = new Int32Array(new SharedArrayBuffer(4));

function emit(value) {
  process.stdout.write(JSON.stringify(value) + '\\n');
}

process.stdout.write('READY\\n');
const deadline = Date.now() + 15000;
while (goPath && goPath !== '-' && !existsSync(goPath)) {
  if (Date.now() > deadline) {
    emit({ ok: false, pid: process.pid, code: 'TIMEOUT', message: 'barrier timeout' });
    process.exit(3);
  }
  Atomics.wait(waiter, 0, 0, 2);
}

let lease;
try {
  lease = manager.acquire(process.pid, dataDir);
} catch (err) {
  emit({
    ok: false,
    pid: process.pid,
    code: err && typeof err === 'object' && 'code' in err ? String(err.code) : null,
    message: err instanceof Error ? err.message : String(err),
  });
  process.exit(0);
}

emit({ ok: true, pid: process.pid, token: lease.leaseToken });
if (mode === 'hold') {
  process.stdin.resume();
  process.stdin.on('end', () => {
    manager.release(lease.leaseToken);
    process.exit(0);
  });
} else {
  manager.release(lease.leaseToken);
  process.exit(0);
}
`;

const LEDGER_HOLDER_SCRIPT = `
import { SqliteLedgerStore } from ${JSON.stringify(STORE_ENTRY)};

const store = new SqliteLedgerStore({ dataDir: process.argv[2] });
process.stdout.write('LOCKED\\n');
process.stdin.resume();
process.stdin.on('end', () => {
  store.close();
  process.exit(0);
});
`;

type ChildResult =
  | { ok: true; pid: number; token: string }
  | { ok: false; pid: number; code: string | null; message: string };

type LeaseChild = {
  readonly child: ChildProcess;
  readonly ready: Promise<void>;
  readonly result: Promise<ChildResult>;
  readonly exited: Promise<void>;
};

function spawnLeaseChild(scriptPath: string, args: string[]): LeaseChild {
  const child = spawn(process.execPath, [scriptPath, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  let pending = '';
  let stdout = '';
  let stderr = '';
  let resultSettled = false;
  let readyResolved = false;
  let resolveReady!: () => void;
  let resolveResult!: (value: ChildResult) => void;
  let rejectResult!: (reason: Error) => void;

  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  const result = new Promise<ChildResult>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  // Mark as handled so an early child exit never triggers an unhandled rejection.
  result.catch(() => {});

  const timer = setTimeout(() => {
    if (resultSettled) return;
    resultSettled = true;
    rejectResult(new Error(`child ${String(child.pid)} timed out; stdout=${stdout} stderr=${stderr}`));
  }, 15_000);
  timer.unref?.();

  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    stderr += chunk;
  });
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdout += chunk;
    pending += chunk;
    let newline = pending.indexOf('\n');
    while (newline !== -1) {
      const line = pending.slice(0, newline).trim();
      pending = pending.slice(newline + 1);
      if (line === 'READY' && !readyResolved) {
        readyResolved = true;
        resolveReady();
      } else if (line.startsWith('{') && !resultSettled) {
        try {
          const parsed = JSON.parse(line) as ChildResult;
          resultSettled = true;
          clearTimeout(timer);
          resolveResult(parsed);
        } catch {
          // ignore non-JSON output
        }
      }
      newline = pending.indexOf('\n');
    }
  });
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => {
      clearTimeout(timer);
      if (!resultSettled) {
        resultSettled = true;
        if (!readyResolved) {
          readyResolved = true;
          resolveReady();
        }
        rejectResult(
          new Error(`child ${String(child.pid)} exited without a result; stdout=${stdout} stderr=${stderr}`),
        );
      }
      resolve();
    });
  });

  return { child, ready, result, exited };
}

async function stopChild(entry: LeaseChild, graceful: boolean): Promise<void> {
  const { child } = entry;
  if (child.exitCode === null && child.signalCode === null) {
    if (graceful) {
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
    } else {
      child.kill('SIGKILL');
    }
  }
  let timedOut = false;
  await Promise.race([
    entry.exited,
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        timedOut = true;
        resolve();
      }, 5_000);
      timer.unref?.();
    }),
  ]);
  if (timedOut && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await entry.exited;
  }
}

type RaceOutcome = {
  readonly results: ChildResult[];
  readonly children: LeaseChild[];
  readonly graceStop: () => Promise<void>;
};

async function raceAcquire(scriptPath: string, dataDir: string, count: number): Promise<RaceOutcome> {
  const goDir = mkdtempSync(join(tmpdir(), 'inframe-lease-go-'));
  const goPath = join(goDir, 'go');
  const children = Array.from({ length: count }, () => spawnLeaseChild(scriptPath, ['hold', dataDir, goPath]));
  const cleanupGo = (): void => {
    rmSync(goDir, { recursive: true, force: true });
  };
  try {
    await Promise.all(children.map((c) => c.ready));
    writeFileSync(goPath, 'go', 'utf8');
    const results = await Promise.all(children.map((c) => c.result));
    const graceStop = async (): Promise<void> => {
      await Promise.all(children.map((c) => stopChild(c, true)));
      cleanupGo();
    };
    return { results, children, graceStop };
  } catch (err) {
    await Promise.all(children.map((c) => stopChild(c, false)));
    cleanupGo();
    throw err;
  }
}

function makeScript(source: string): { scriptPath: string; cleanup: () => void } {
  const scriptDir = mkdtempSync(join(tmpdir(), 'inframe-lease-child-'));
  const scriptPath = join(scriptDir, 'child.mjs');
  writeFileSync(scriptPath, source, 'utf8');
  return { scriptPath, cleanup: () => rmSync(scriptDir, { recursive: true, force: true }) };
}

/** Starts a child holding the lease and waits until its JSON result is in. */
async function startHolder(scriptPath: string, dataDir: string): Promise<{ entry: LeaseChild; held: Extract<ChildResult, { ok: true }> }> {
  const entry = spawnLeaseChild(scriptPath, ['hold', dataDir, '-']);
  const held = await entry.result;
  assert.equal(held.ok, true, `holder failed: ${JSON.stringify(held)}`);
  if (!held.ok) throw new Error('unreachable');
  return { entry, held };
}

describe('@inframe/ledger-store — SQLite-native cross-process data-dir lease lock', () => {
  it('acquires an exclusive SQLite lock DB, rejects a second holder, and releases idempotently', () => {
    const { dataDir, cleanup } = makeDataDir();
    try {
      const manager = new DataDirLeaseManager();
      const lockPath = lockPathIn(dataDir);
      assert.equal(DATA_DIR_LOCK_FILENAME, 'inframe.lock.sqlite');
      assert.equal(manager.lockPathFor(dataDir), lockPath);

      const lease = manager.acquire(4242, dataDir, 1000);
      assert.equal(lease.ownerPid, 4242);
      assert.equal(lease.dataDir, dataDir);
      assert.equal(lease.acquiredAt, 1000);
      assert.match(lease.leaseToken, UUID_RE);
      assert.equal(existsSync(lockPath), true);
      assert.equal(manager.verify(lease.leaseToken), true);
      // No journal/WAL side files are created next to the lock DB.
      assert.deepEqual(listDir(dataDir), [DATA_DIR_LOCK_FILENAME]);

      // A second manager (separate SQLite connection) is rejected with SQLITE_BUSY.
      const contender = new DataDirLeaseManager();
      assert.throws(
        () => contender.acquire(4242, dataDir, 1001),
        (err: unknown) => {
          assert.ok(err instanceof DataDirLeaseError);
          assert.ok(err instanceof Error);
          assert.equal(err.name, 'DataDirLeaseError');
          assert.ok(isLeaseConflict(err, lockPath));
          assert.equal(err.sqliteCode, 5); // SQLITE_BUSY
          assert.equal(err.errno, 'SQLITE_BUSY');
          assert.equal(err.holderPid, undefined);
          return true;
        },
      );

      // The failed acquire neither released nor replaced the holder's lock.
      assert.equal(manager.verify(lease.leaseToken), true);
      assert.throws(() => contender.acquire(4242, dataDir, 1002), (err: unknown) => isLeaseConflict(err, lockPath));

      // Unknown / mismatched tokens must never release the lock.
      manager.release('bogus-token');
      assert.equal(manager.verify(lease.leaseToken), true);
      assert.throws(() => contender.acquire(4242, dataDir, 1003), (err: unknown) => isLeaseConflict(err, lockPath));

      manager.release(lease.leaseToken);
      assert.equal(manager.verify(lease.leaseToken), false);
      // The lock DB file is intentionally persistent (never unlinked).
      assert.equal(existsSync(lockPath), true);
      assert.deepEqual(listDir(dataDir), [DATA_DIR_LOCK_FILENAME]);

      // Releasing again is an idempotent no-op.
      manager.release(lease.leaseToken);
      assert.equal(manager.verify(lease.leaseToken), false);

      // Another owner can now acquire; every acquire mints a fresh UUID token.
      const second = contender.acquire(4242, dataDir, 1004);
      assert.match(second.leaseToken, UUID_RE);
      assert.notEqual(second.leaseToken, lease.leaseToken);
      assert.equal(contender.verify(second.leaseToken), true);
      assert.throws(() => manager.acquire(4242, dataDir, 1005), (err: unknown) => isLeaseConflict(err, lockPath));
      contender.release(second.leaseToken);
      assert.equal(contender.verify(second.leaseToken), false);

      const third = manager.acquire(4242, dataDir, 1006);
      manager.release(third.leaseToken);
      assert.equal(manager.verify(third.leaseToken), false);
      assert.deepEqual(listDir(dataDir), [DATA_DIR_LOCK_FILENAME]);
    } finally {
      cleanup();
    }
  });

  it('same-manager reentry mints a fresh token; superseded handles and foreign owners cannot release it', () => {
    const { dataDir, cleanup } = makeDataDir();
    try {
      const manager = new DataDirLeaseManager();
      const lockPath = lockPathIn(dataDir);
      const leases = [manager.acquire(process.pid, dataDir, 5000)];
      for (let i = 1; i < 6; i += 1) {
        leases.push(manager.acquire(process.pid, dataDir, 5000 + i));
      }
      const tokens = leases.map((l) => l.leaseToken);
      assert.equal(new Set(tokens).size, tokens.length);
      for (const token of tokens) assert.match(token, UUID_RE);

      // Only the newest token verifies; the lock stays held on the same connection.
      for (const old of tokens.slice(0, -1)) {
        assert.equal(manager.verify(old), false);
        manager.release(old);
      }
      assert.equal(manager.verify(tokens.at(-1)!), true);
      assert.deepEqual(listDir(dataDir), [DATA_DIR_LOCK_FILENAME]);
      assert.throws(
        () => new DataDirLeaseManager().acquire(process.pid, dataDir, 1),
        (err: unknown) => isLeaseConflict(err, lockPath),
      );

      // A different owner on the same manager is rejected with the known holder PID.
      assert.throws(
        () => manager.acquire(process.pid + 1, dataDir, 5100),
        (err: unknown) => {
          assert.ok(err instanceof DataDirLeaseError);
          assert.equal(err.code, 'DATA_DIR_LEASE_CONFLICT');
          assert.equal(err.holderPid, process.pid);
          assert.equal(err.lockPath, lockPath);
          assert.ok(err.message.startsWith('DATA_DIR_LEASE_CONFLICT'));
          assert.ok(err.message.includes(`PID ${process.pid}`));
          return true;
        },
      );
      assert.equal(manager.verify(tokens.at(-1)!), true);

      // A different owner on a different manager gets the SQLite-level conflict.
      assert.throws(
        () => new DataDirLeaseManager().acquire(process.pid + 1, dataDir, 5200),
        (err: unknown) => isLeaseConflict(err, lockPath) && err.holderPid === undefined,
      );

      manager.release(tokens.at(-1)!);
      assert.equal(manager.verify(tokens.at(-1)!), false);
      const other = new DataDirLeaseManager();
      const next = other.acquire(process.pid + 1, dataDir, 5300);
      assert.equal(other.verify(next.leaseToken), true);
      other.release(next.leaseToken);
      assert.equal(other.verify(next.leaseToken), false);
    } finally {
      cleanup();
    }
  });

  it('one manager holds independent leases for distinct data dirs', () => {
    const a = makeDataDir();
    const b = makeDataDir();
    try {
      const manager = new DataDirLeaseManager();
      const leaseA = manager.acquire(11, a.dataDir, 1);
      const leaseB = manager.acquire(22, b.dataDir, 2);
      assert.equal(manager.verify(leaseA.leaseToken), true);
      assert.equal(manager.verify(leaseB.leaseToken), true);
      assert.throws(
        () => new DataDirLeaseManager().acquire(33, a.dataDir, 3),
        (err: unknown) => isLeaseConflict(err, lockPathIn(a.dataDir)),
      );
      assert.throws(
        () => new DataDirLeaseManager().acquire(33, b.dataDir, 4),
        (err: unknown) => isLeaseConflict(err, lockPathIn(b.dataDir)),
      );

      // Releasing A leaves B locked.
      manager.release(leaseA.leaseToken);
      assert.equal(manager.verify(leaseA.leaseToken), false);
      assert.equal(manager.verify(leaseB.leaseToken), true);
      const other = new DataDirLeaseManager();
      const reacquiredA = other.acquire(33, a.dataDir, 5);
      assert.throws(
        () => other.acquire(44, b.dataDir, 6),
        (err: unknown) => isLeaseConflict(err, lockPathIn(b.dataDir)),
      );
      other.release(reacquiredA.leaseToken);
      manager.release(leaseB.leaseToken);
      assert.equal(manager.verify(leaseB.leaseToken), false);
    } finally {
      a.cleanup();
      b.cleanup();
    }
  });

  it('maps an unusable lock path to DATA_DIR_LEASE_IO_ERROR without deleting it', () => {
    const { dataDir, cleanup } = makeDataDir();
    try {
      const lockPath = lockPathIn(dataDir);
      mkdirSync(lockPath); // a directory cannot be opened as the lock database
      const manager = new DataDirLeaseManager();

      assert.throws(
        () => manager.acquire(900, dataDir, 7000),
        (err: unknown) => {
          assert.ok(err instanceof DataDirLeaseError);
          assert.equal(err.code, 'DATA_DIR_LEASE_IO_ERROR');
          assert.equal(err.lockPath, lockPath);
          assert.ok(err.message.startsWith('DATA_DIR_LEASE_IO_ERROR'));
          assert.equal(typeof err.errno, 'string');
          assert.ok((err.errno ?? '').length > 0);
          assert.ok(err.message.includes(err.errno!));
          assert.equal(typeof err.sqliteCode, 'number');
          return true;
        },
      );
      // The directory was not deleted and nothing was created inside it.
      assert.equal(statSync(lockPath).isDirectory(), true);
      assert.deepEqual(listDir(dataDir), [DATA_DIR_LOCK_FILENAME]);
      assert.deepEqual(listDir(lockPath), []);

      // A failed acquire leaves no stale in-process state behind.
      rmSync(lockPath, { recursive: true, force: true });
      const lease = manager.acquire(900, dataDir, 7001);
      assert.equal(manager.verify(lease.leaseToken), true);
      manager.release(lease.leaseToken);
      assert.equal(manager.verify(lease.leaseToken), false);
    } finally {
      cleanup();
    }
  });

  it('busyTimeoutMs bounds the wait for a concurrent holder before failing with a typed conflict', async () => {
    const { dataDir, cleanup } = makeDataDir();
    const script = makeScript(CHILD_SCRIPT);
    let holder: LeaseChild | undefined;
    try {
      const started = await startHolder(script.scriptPath, dataDir);
      holder = started.entry;
      const lockPath = lockPathIn(dataDir);

      // Fail-fast (default 0 ms) is immediate.
      const fastStart = Date.now();
      assert.throws(
        () => new DataDirLeaseManager().acquire(process.pid, dataDir, 1),
        (err: unknown) => isLeaseConflict(err, lockPath) && err.sqliteCode === 5,
      );
      assert.ok(Date.now() - fastStart < 3_000, 'fail-fast acquire must not block');

      // With a short busy timeout the contender waits a bounded time, then fails the same way.
      const waiting = new DataDirLeaseManager({ busyTimeoutMs: 120 });
      const start = Date.now();
      assert.throws(
        () => waiting.acquire(process.pid, dataDir, 2),
        (err: unknown) => isLeaseConflict(err, lockPath) && err.sqliteCode === 5,
      );
      const elapsed = Date.now() - start;
      assert.ok(elapsed >= 80, `expected the busy timeout to be honoured, waited ${elapsed} ms`);
      assert.ok(elapsed < 5_000, `busy timeout must stay bounded, waited ${elapsed} ms`);

      // The holder is unaffected and still owns the lock.
      assert.equal(existsSync(lockPath), true);
      assert.throws(
        () => new DataDirLeaseManager().acquire(process.pid, dataDir, 3),
        (err: unknown) => isLeaseConflict(err, lockPath),
      );

      await stopChild(holder, true);
      holder = undefined;
      const after = new DataDirLeaseManager();
      const lease = after.acquire(process.pid, dataDir, 4);
      assert.equal(after.verify(lease.leaseToken), true);
      after.release(lease.leaseToken);
      assert.equal(after.verify(lease.leaseToken), false);
    } finally {
      if (holder) await stopChild(holder, false).catch(() => {});
      cleanup();
      script.cleanup();
    }
  });

  it('blocks a real second process opening SqliteLedgerStore and frees the lock on graceful exit', async () => {
    const { dataDir, cleanup } = makeDataDir();
    const script = makeScript(LEDGER_HOLDER_SCRIPT);
    const lockPath = lockPathIn(dataDir);

    const child = spawn(process.execPath, [script.scriptPath, dataDir], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));

    try {
      await new Promise<void>((resolve, reject) => {
        let out = '';
        const timer = setTimeout(
          () => reject(new Error(`child did not lock in time; output=${JSON.stringify(out)} stderr=${stderr}`)),
          10_000,
        );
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

      assert.equal(existsSync(lockPath), true);
      assert.equal(listDir(dataDir).includes(`${DATA_DIR_LOCK_FILENAME}-journal`), false);

      // The child's ledger DB runs in WAL mode; the separate SQLite lock DB still excludes us.
      assert.throws(
        () => new SqliteLedgerStore({ dataDir }),
        (err: unknown) => isLeaseConflict(err, lockPath) && err.sqliteCode === 5,
      );

      // Graceful release in the child frees the directory for the parent.
      child.stdin?.end();
      await exited;

      const store = new SqliteLedgerStore({ dataDir });
      try {
        const entry = store.appendEvent({ ts: 5000, sessionId: 's1', kind: 'frame_open', payload: { ok: true } });
        assert.equal(entry.id, 1);
      } finally {
        store.close();
      }
      assert.equal(existsSync(lockPath), true);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await exited;
      }
      cleanup();
      script.cleanup();
    }
  });

  it('immediately re-acquires after the holder process is hard-killed (kernel drops the SQLite lock)', async () => {
    const { dataDir, cleanup } = makeDataDir();
    const script = makeScript(CHILD_SCRIPT);
    let holder: LeaseChild | undefined;
    try {
      const started = await startHolder(script.scriptPath, dataDir);
      holder = started.entry;
      const lockPath = lockPathIn(dataDir);
      assert.equal(existsSync(lockPath), true);
      assert.throws(
        () => new DataDirLeaseManager().acquire(process.pid, dataDir, 1),
        (err: unknown) => isLeaseConflict(err, lockPath),
      );

      // Hard-kill the holder: no release() / close() / cleanup handler runs.
      const exited = holder.exited;
      holder.child.kill('SIGKILL');
      await exited;
      holder = undefined;

      // No stale-lock heuristics: the very next acquire succeeds immediately.
      const store = new SqliteLedgerStore({ dataDir });
      try {
        const entry = store.appendEvent({ ts: 5000, sessionId: 's1', kind: 'frame_open', payload: { ok: true } });
        assert.equal(entry.id, 1);
      } finally {
        store.close();
      }
      assert.equal(listDir(dataDir).includes(`${DATA_DIR_LOCK_FILENAME}-journal`), false);
      assert.equal(existsSync(lockPath), true);

      const manager = new DataDirLeaseManager();
      const lease = manager.acquire(process.pid, dataDir, 2);
      manager.release(lease.leaseToken);
      assert.equal(manager.verify(lease.leaseToken), false);
    } finally {
      if (holder) await stopChild(holder, false).catch(() => {});
      cleanup();
      script.cleanup();
    }
  });

  it('N processes racing for an empty data dir: exactly one wins, the rest get DATA_DIR_LEASE_CONFLICT', async () => {
    const { dataDir, cleanup } = makeDataDir();
    const script = makeScript(CHILD_SCRIPT);
    let race: RaceOutcome | undefined;
    try {
      race = await raceAcquire(script.scriptPath, dataDir, 4);
      const { results, children } = race;
      const winners = results.filter((r): r is Extract<ChildResult, { ok: true }> => r.ok);
      assert.equal(winners.length, 1, `expected exactly one winner, got ${JSON.stringify(results)}`);
      const winner = winners[0]!;
      assert.match(winner.token, UUID_RE);
      const losers = results.filter((r): r is Extract<ChildResult, { ok: false }> => !r.ok);
      assert.equal(losers.length, 3);
      for (const loser of losers) {
        assert.equal(loser.code, 'DATA_DIR_LEASE_CONFLICT', JSON.stringify(loser));
        assert.ok(loser.message.startsWith('DATA_DIR_LEASE_CONFLICT'), loser.message);
      }

      // Disk holds exactly the persistent lock DB; no journal/WAL/helper leftovers.
      assert.deepEqual(listDir(dataDir), [DATA_DIR_LOCK_FILENAME]);

      // The directory stays locked while the winner is alive.
      assert.throws(
        () => new DataDirLeaseManager().acquire(process.pid, dataDir, 1),
        (err: unknown) => isLeaseConflict(err, lockPathIn(dataDir)),
      );

      // Releasing the winner frees the directory.
      const winnerIndex = results.findIndex((r) => r.ok);
      await stopChild(children[winnerIndex]!, true);
      assert.deepEqual(listDir(dataDir), [DATA_DIR_LOCK_FILENAME]);

      await race.graceStop();
      race = undefined;

      const after = new DataDirLeaseManager();
      const lease = after.acquire(process.pid, dataDir, 1234);
      assert.equal(after.verify(lease.leaseToken), true);
      after.release(lease.leaseToken);
      assert.equal(after.verify(lease.leaseToken), false);
      assert.deepEqual(listDir(dataDir), [DATA_DIR_LOCK_FILENAME]);
    } finally {
      if (race) await race.graceStop().catch(() => {});
      cleanup();
      script.cleanup();
    }
  });

  it('N processes racing after a hard-killed holder: exactly one wins', async () => {
    const { dataDir, cleanup } = makeDataDir();
    const script = makeScript(CHILD_SCRIPT);
    let race: RaceOutcome | undefined;
    let holder: LeaseChild | undefined;
    try {
      // A real child takes the lock and is hard-killed without any cleanup.
      const started = await startHolder(script.scriptPath, dataDir);
      holder = started.entry;
      const held = started.held;
      holder.child.kill('SIGKILL');
      await holder.exited;
      holder = undefined;

      race = await raceAcquire(script.scriptPath, dataDir, 4);
      const { results, children } = race;
      const winners = results.filter((r): r is Extract<ChildResult, { ok: true }> => r.ok);
      assert.equal(winners.length, 1, `expected exactly one winner, got ${JSON.stringify(results)}`);
      const winner = winners[0]!;
      assert.notEqual(winner.token, held.token);
      assert.notEqual(winner.pid, held.pid);
      const losers = results.filter((r): r is Extract<ChildResult, { ok: false }> => !r.ok);
      assert.equal(losers.length, 3);
      for (const loser of losers) {
        assert.equal(loser.code, 'DATA_DIR_LEASE_CONFLICT', JSON.stringify(loser));
        assert.ok(loser.message.startsWith('DATA_DIR_LEASE_CONFLICT'), loser.message);
      }
      assert.deepEqual(listDir(dataDir), [DATA_DIR_LOCK_FILENAME]);

      // The winner keeps exclusive ownership until it releases.
      assert.throws(
        () => new DataDirLeaseManager().acquire(process.pid, dataDir, 1),
        (err: unknown) => isLeaseConflict(err, lockPathIn(dataDir)),
      );

      const winnerIndex = results.findIndex((r) => r.ok);
      await stopChild(children[winnerIndex]!, true);
      await race.graceStop();
      race = undefined;

      const manager = new DataDirLeaseManager();
      const lease = manager.acquire(process.pid, dataDir, 2);
      manager.release(lease.leaseToken);
      assert.equal(manager.verify(lease.leaseToken), false);
      assert.deepEqual(listDir(dataDir), [DATA_DIR_LOCK_FILENAME]);
    } finally {
      if (holder) await stopChild(holder, false).catch(() => {});
      if (race) await race.graceStop().catch(() => {});
      cleanup();
      script.cleanup();
    }
  });
});
