import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ExecutorError, ReversibleExecutor, type ReversibleAction } from '../src/index.js';

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => { resolve = res; });
  return { promise, resolve };
}

async function deadline<T>(label: string, promise: Promise<T>, ms = 2000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms);
  });
  try {
    return await Promise.race([promise, expired]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface Hooks {
  readonly prepare?: () => void | Promise<void>;
  readonly commit?: () => void | Promise<void>;
  readonly rollback?: () => void | Promise<void>;
}

function action(id: string, hooks: Hooks = {}): ReversibleAction {
  return {
    op: { id, kind: 'desktop_op', summary: id },
    prepare: async () => { await hooks.prepare?.(); },
    commit: async () => { await hooks.commit?.(); },
    rollback: async () => { await hooks.rollback?.(); },
  };
}

function expectPreempted(err: unknown): boolean {
  return err instanceof ExecutorError && err.code === 'PREEMPTED';
}

const settle = (promise: Promise<void>): Promise<unknown> => promise.then(() => undefined, (err: unknown) => err);

describe('ReversibleExecutor — per-lane async FIFO queue (#156)', () => {
  it('serializes concurrent execute() calls on one lane in strict FIFO order without interleaving', async () => {
    const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
    const events: string[] = [];
    let active = 0;
    let maxActive = 0;
    const make = (id: string): ReversibleAction => action(id, {
      prepare: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        events.push(`${id}:prepare:start`);
        await Promise.resolve();
        events.push(`${id}:prepare:end`);
      },
      commit: async () => {
        events.push(`${id}:commit:start`);
        await new Promise<void>((resolve) => setImmediate(resolve));
        events.push(`${id}:commit:end`);
        active -= 1;
      },
      rollback: async () => {
        active -= 1;
        events.push(`${id}:rollback`);
      },
    });

    await Promise.all([
      executor.execute(make('a'), false, 'hwnd:1'),
      executor.execute(make('b'), false, 'hwnd:1'),
      executor.execute(make('c'), { laneId: 'hwnd:1' }),
    ]);

    assert.equal(maxActive, 1, 'same-lane executions must never overlap');
    assert.deepEqual(events, [
      'a:prepare:start', 'a:prepare:end', 'a:commit:start', 'a:commit:end',
      'b:prepare:start', 'b:prepare:end', 'b:commit:start', 'b:commit:end',
      'c:prepare:start', 'c:prepare:end', 'c:commit:start', 'c:commit:end',
    ]);
    assert.equal(executor.committedCountFor('hwnd:1'), 3);
  });

  it('a queued same-lane call cannot start while the prior commit is in flight', async () => {
    const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
    const events: string[] = [];
    const commitEntered = deferred();
    const commitGate = deferred();
    const first = action('first', {
      prepare: () => { events.push('first:prepare'); },
      commit: async () => {
        events.push('first:commit:start');
        commitEntered.resolve();
        await commitGate.promise;
        events.push('first:commit:end');
      },
    });
    const second = action('second', {
      prepare: () => { events.push('second:prepare'); },
      commit: () => { events.push('second:commit'); },
    });

    const runFirst = executor.execute(first, false, 'lane-serial');
    await deadline('first commit to start', commitEntered.promise);
    const runSecond = executor.execute(second, false, 'lane-serial');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(events, ['first:prepare', 'first:commit:start']);
    assert.equal(executor.committedCountFor('lane-serial'), 0);

    commitGate.resolve();
    await Promise.all([runFirst, runSecond]);
    assert.deepEqual(events, [
      'first:prepare', 'first:commit:start', 'first:commit:end',
      'second:prepare', 'second:commit',
    ]);
    assert.equal(executor.committedCountFor('lane-serial'), 2);
  });

  it('keeps different lanes fully concurrent (no shared global lock)', async () => {
    const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
    const events: string[] = [];
    const enteredA = deferred();
    const enteredB = deferred();
    const gateA = deferred();
    const gateB = deferred();
    const a = action('a', {
      prepare: async () => {
        events.push('a:prepare:start');
        enteredA.resolve();
        await gateA.promise;
        events.push('a:prepare:end');
      },
      commit: () => { events.push('a:commit'); },
    });
    const b = action('b', {
      prepare: async () => {
        events.push('b:prepare:start');
        enteredB.resolve();
        await gateB.promise;
        events.push('b:prepare:end');
      },
      commit: () => { events.push('b:commit'); },
    });

    const runA = executor.execute(a, false, 'hwnd:1');
    const runB = executor.execute(b, false, 'childSession:2');
    try {
      await deadline('both lanes to enter prepare concurrently', Promise.all([enteredA.promise, enteredB.promise]));
      // Lane B commits end-to-end while lane A is still gated inside prepare.
      gateB.resolve();
      await deadline('lane B to finish while lane A is gated', runB);
      assert.equal(executor.committedCountFor('childSession:2'), 1);
      assert.equal(executor.committedCountFor('hwnd:1'), 0);
      assert.deepEqual(events, ['a:prepare:start', 'b:prepare:start', 'b:prepare:end', 'b:commit']);
      gateA.resolve();
      await deadline('lane A to finish', runA);
      assert.equal(executor.committedCountFor('hwnd:1'), 1);
    } finally {
      gateA.resolve();
      gateB.resolve();
    }
  });

  it('preemptLane rejects its queued calls promptly, rolls back its in-flight call, and leaves another lane running', async () => {
    const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
    const events: string[] = [];
    const a1Entered = deferred();
    const a1Gate = deferred();
    const b1Entered = deferred();
    const b1Gate = deferred();
    const a1 = action('a1', {
      prepare: async () => {
        events.push('a1:prepare:start');
        a1Entered.resolve();
        await a1Gate.promise;
        events.push('a1:prepare:end');
      },
      commit: () => { events.push('a1:commit'); },
      rollback: () => { events.push('a1:rollback'); },
    });
    const a2 = action('a2', {
      prepare: () => { events.push('a2:prepare'); },
      commit: () => { events.push('a2:commit'); },
      rollback: () => { events.push('a2:rollback'); },
    });
    const b1 = action('b1', {
      prepare: async () => {
        events.push('b1:prepare:start');
        b1Entered.resolve();
        await b1Gate.promise;
        events.push('b1:prepare:end');
      },
      commit: () => { events.push('b1:commit'); },
    });

    const runA1 = executor.execute(a1, false, 'hwnd:1');
    await deadline('a1 to enter prepare', a1Entered.promise);
    const runA2 = executor.execute(a2, false, 'hwnd:1');
    const runB1 = executor.execute(b1, false, 'childSession:2');
    await deadline('b1 to enter prepare', b1Entered.promise);
    const a1Result = settle(runA1);
    const a2Result = settle(runA2);

    assert.equal(await executor.preemptLane('hwnd:1'), 0);
    // The queued same-lane call rejects immediately, without waiting for the gated a1.
    const a2Err = await deadline('queued a2 to reject after preemptLane', a2Result);
    assert.equal(expectPreempted(a2Err), true, 'queued call must reject PREEMPTED');
    assert.equal(events.includes('a2:prepare'), false, 'queued call must never prepare');
    assert.equal(events.includes('a2:rollback'), false, 'queued call never acquired a prepared token');
    assert.deepEqual(events, ['a1:prepare:start', 'b1:prepare:start']);

    // The in-flight action aborts at its next checkpoint with exactly one rollback.
    a1Gate.resolve();
    const a1Err = await deadline('in-flight a1 to reject', a1Result);
    assert.equal(expectPreempted(a1Err), true, 'in-flight call must reject PREEMPTED');
    assert.deepEqual(events, ['a1:prepare:start', 'b1:prepare:start', 'a1:prepare:end', 'a1:rollback']);

    // Lane B was not preempted: opening its gate lets it finish and commit.
    b1Gate.resolve();
    await deadline('lane B to finish after lane A preemption', runB1);
    assert.equal(executor.committedCountFor('childSession:2'), 1);
    assert.equal(executor.committedCountFor('hwnd:1'), 0);
    assert.deepEqual(events.slice(-2), ['b1:prepare:end', 'b1:commit']);
  });

  it('a fresh call queued after preemption waits for the preempted in-flight call and then runs normally', async () => {
    const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
    const events: string[] = [];
    const a1Entered = deferred();
    const a1Gate = deferred();
    const a1 = action('a1', {
      prepare: async () => {
        events.push('a1:prepare:start');
        a1Entered.resolve();
        await a1Gate.promise;
      },
      rollback: () => { events.push('a1:rollback'); },
    });
    const a3 = action('a3', {
      prepare: () => { events.push('a3:prepare'); },
      commit: () => { events.push('a3:commit'); },
    });

    const runA1 = executor.execute(a1, false, 'hwnd:1');
    await deadline('a1 to enter prepare', a1Entered.promise);
    assert.equal(await executor.preemptLane('hwnd:1'), 0);
    const a3Result = settle(executor.execute(a3, false, 'hwnd:1'));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(events.includes('a3:prepare'), false, 'fresh call must wait for the preempted slot holder');

    a1Gate.resolve();
    await deadline('preempted a1 to reject', settle(runA1));
    await deadline('fresh a3 to finish', a3Result);
    assert.deepEqual(events, ['a1:prepare:start', 'a1:rollback', 'a3:prepare', 'a3:commit']);
    assert.equal(executor.committedCountFor('hwnd:1'), 1);
  });

  it('preemptAndRollbackAll also cancels queued calls in every lane', async () => {
    const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
    const events: string[] = [];
    const aEntered = deferred();
    const bEntered = deferred();
    const gateA = deferred();
    const gateB = deferred();
    const gated = (id: string, entered: Deferred, gate: Deferred): ReversibleAction => action(id, {
      prepare: async () => {
        events.push(`${id}:prepare:start`);
        entered.resolve();
        await gate.promise;
      },
      rollback: () => { events.push(`${id}:rollback`); },
    });
    const queued = (id: string): ReversibleAction => action(id, {
      prepare: () => { events.push(`${id}:prepare`); },
      commit: () => { events.push(`${id}:commit`); },
    });

    const runA1 = executor.execute(gated('a1', aEntered, gateA), false, 'hwnd:1');
    const runB1 = executor.execute(gated('b1', bEntered, gateB), false, 'childSession:2');
    await deadline('both in-flight lanes in prepare', Promise.all([aEntered.promise, bEntered.promise]));
    const a2Result = settle(executor.execute(queued('a2'), false, 'hwnd:1'));
    const b2Result = settle(executor.execute(queued('b2'), false, 'childSession:2'));
    const a1Result = settle(runA1);
    const b1Result = settle(runB1);

    assert.equal(await executor.preemptAndRollbackAll(), 0);
    assert.equal(expectPreempted(await deadline('queued a2 to reject', a2Result)), true);
    assert.equal(expectPreempted(await deadline('queued b2 to reject', b2Result)), true);
    assert.deepEqual(events, ['a1:prepare:start', 'b1:prepare:start']);

    gateA.resolve();
    gateB.resolve();
    assert.equal(expectPreempted(await deadline('in-flight a1 to reject', a1Result)), true);
    assert.equal(expectPreempted(await deadline('in-flight b1 to reject', b1Result)), true);
    assert.deepEqual(events.filter((event) => event.endsWith(':rollback')).sort(), ['a1:rollback', 'b1:rollback']);
    assert.equal(events.includes('a2:prepare') || events.includes('b2:prepare'), false);
    assert.equal(executor.committedCount, 0);
  });

  it('keeps draining the lane queue after one action fails', async () => {
    const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
    const events: string[] = [];
    const bad = action('bad', {
      prepare: () => { events.push('bad:prepare'); },
      commit: () => { events.push('bad:commit'); throw new Error('boom'); },
      rollback: () => { events.push('bad:rollback'); },
    });
    const good = action('good', {
      prepare: () => { events.push('good:prepare'); },
      commit: () => { events.push('good:commit'); },
    });

    const badPromise = executor.execute(bad, false, 'hwnd:1');
    const goodPromise = executor.execute(good, false, 'hwnd:1');
    await assert.rejects(badPromise, /boom/);
    await goodPromise;
    assert.deepEqual(events, ['bad:prepare', 'bad:commit', 'bad:rollback', 'good:prepare', 'good:commit']);
    assert.equal(executor.committedCountFor('hwnd:1'), 1);
  });
});
