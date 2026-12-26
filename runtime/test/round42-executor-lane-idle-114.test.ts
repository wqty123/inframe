import test from 'node:test';
import assert from 'node:assert/strict';
import { ExecutorError, ReversibleExecutor, type ReversibleAction } from '../src/index.js';
import { InframeRuntime, startInframeMcpHttpServer, type ActionOp, type RuntimeActionDriver } from '../src/index.js';

function makeAction(calls: string[], id: string, overrides: Partial<ReversibleAction> = {}): ReversibleAction {
  return {
    op: { id, kind: 'desktop_op', summary: id },
    prepare: () => { calls.push(`prepare:${id}`); },
    preview: () => { calls.push(`preview:${id}`); },
    commit: () => { calls.push(`commit:${id}`); },
    rollback: () => { calls.push(`rollback:${id}`); },
    ...overrides,
  };
}

function expectPreempted(err: unknown): boolean {
  return err instanceof ExecutorError && err.code === 'PREEMPTED';
}

test('isLaneIdle is false for missing lanes and true only after committed work clears', async () => {
  const calls: string[] = [];
  const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
  assert.equal(executor.isLaneIdle(), false);
  assert.equal(executor.pruneLaneIfIdle(), false);
  await executor.execute(makeAction(calls, 'a'), false, 'lane-a');
  assert.equal(executor.isLaneIdle('lane-a'), false);
  assert.equal(executor.pruneLaneIfIdle('lane-a'), false);
  assert.equal(executor.laneCount, 1);
  assert.equal(await executor.rollbackAll('lane-a'), 1);
  assert.equal(executor.isLaneIdle('lane-a'), true);
  assert.equal(executor.pruneLaneIfIdle('lane-a'), true);
  assert.equal(executor.isLaneIdle('lane-a'), false);
  assert.equal(executor.laneCount, 0);
  assert.equal(executor.pruneLaneIfIdle('lane-a'), false);
});

test('pruneLaneIfIdle removes only the idle lane and never disturbs other lanes', async () => {
  const calls: string[] = [];
  const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
  await executor.execute(makeAction(calls, 'a'), false, 'lane-a');
  await executor.execute(makeAction(calls, 'b'), false, 'lane-b');
  await executor.execute(makeAction(calls, 'c'), false, 101); // numeric lane ids normalize to strings
  assert.equal(await executor.rollbackAll('lane-a'), 1);
  assert.equal(executor.isLaneIdle('lane-a'), true);
  assert.equal(executor.pruneLaneIfIdle('lane-a'), true);
  assert.equal(executor.committedCountFor('lane-b'), 1);
  assert.equal(executor.committedCountFor(101), 1);
  assert.equal(executor.isLaneIdle('lane-b'), false);
  assert.equal(executor.laneCount, 2);
  assert.equal(await executor.preemptLane('lane-b'), 1);
  assert.equal(executor.isLaneIdle('lane-b'), true);
  assert.equal(executor.pruneLaneIfIdle('lane-b'), true);
  assert.equal(executor.committedCountFor(101), 1);
  assert.equal(executor.laneCount, 1);
});

test('a running prepared-token lifecycle and queued calls both make a lane non-idle', async () => {
  const calls: string[] = [];
  const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const a = makeAction(calls, 'a', {
    prepare: async () => { calls.push('prepare:a'); await gate; },
  });
  const runA = executor.execute(a, false, 'lane-a');
  // prepare() runs synchronously up to the gate, so the prepared token is now live.
  assert.equal(executor.isLaneIdle('lane-a'), false);
  assert.equal(executor.pruneLaneIfIdle('lane-a'), false);
  const runB = executor.execute(makeAction(calls, 'b'), false, 'lane-a');
  assert.equal(executor.isLaneIdle('lane-a'), false);
  assert.equal(executor.pruneLaneIfIdle('lane-a'), false);
  release();
  await runA;
  await runB;
  assert.equal(executor.committedCountFor('lane-a'), 2);
  assert.equal(executor.isLaneIdle('lane-a'), false);
  assert.equal(executor.pruneLaneIfIdle('lane-a'), false);
  await executor.rollbackAll('lane-a');
  assert.equal(executor.isLaneIdle('lane-a'), true);
  assert.equal(executor.pruneLaneIfIdle('lane-a'), true);
  assert.equal(executor.laneCount, 0);
});

test('a preemption generation bump alone is idle; pruning it keeps later execution safe', async () => {
  const calls: string[] = [];
  const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
  await executor.execute(makeAction(calls, 'a'), false, 'lane-x');
  assert.equal(await executor.preemptLane('lane-x'), 1);
  assert.equal(executor.isLaneIdle('lane-x'), true);
  assert.equal(executor.pruneLaneIfIdle('lane-x'), true);
  await executor.execute(makeAction(calls, 'b'), false, 'lane-x');
  assert.equal(executor.committedCountFor('lane-x'), 1);
  assert.equal(await executor.rollbackAll('lane-x'), 1);
  assert.deepEqual(calls, ['prepare:a', 'commit:a', 'rollback:a', 'prepare:b', 'commit:b', 'rollback:b']);
});

test('evictLane rolls back its committed stack LIFO and leaves other lanes untouched', async () => {
  const calls: string[] = [];
  const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
  await executor.execute(makeAction(calls, 'a'), false, 'lane-a');
  await executor.execute(makeAction(calls, 'b'), false, 'lane-a');
  await executor.execute(makeAction(calls, 'c'), false, 'lane-b');
  assert.equal(await executor.evictLane('lane-a'), true);
  assert.deepEqual(calls.filter((call) => call.startsWith('rollback:')), ['rollback:b', 'rollback:a']);
  assert.equal(executor.committedCountFor('lane-a'), 0);
  assert.equal(executor.laneCount, 1);
  assert.equal(executor.committedCountFor('lane-b'), 1);
  assert.equal(executor.isLaneIdle('lane-b'), false);
  assert.equal(await executor.evictLane('lane-a'), false);
  assert.equal(await executor.evictLane('lane-b'), true);
  assert.equal(executor.laneCount, 0);
  assert.equal(calls.filter((call) => call.startsWith('rollback:')).at(-1), 'rollback:c');
});

test('evictLane bumps the generation, rejects queued calls and unwinds an in-flight prepared token once', async () => {
  const calls: string[] = [];
  const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const a = makeAction(calls, 'a', {
    prepare: async () => { calls.push('prepare:a'); await gate; },
  });
  const runA = executor.execute(a, false, 'lane-a');
  const runB = executor.execute(makeAction(calls, 'b'), false, 'lane-a');
  assert.equal(executor.isLaneIdle('lane-a'), false);
  assert.equal(await executor.evictLane('lane-a'), true);
  // The lane entry is gone before the in-flight prepare returns.
  assert.equal(executor.laneCount, 0);
  await assert.rejects(runB, expectPreempted);
  release();
  await assert.rejects(runA, expectPreempted);
  assert.deepEqual(calls, ['prepare:a', 'rollback:a']);
  assert.equal(executor.laneCount, 0);
  assert.equal(executor.committedCount, 0);
  await executor.execute(makeAction(calls, 'c'), false, 'lane-a');
  assert.equal(executor.committedCountFor('lane-a'), 1);
  assert.equal(executor.isLaneIdle('lane-a'), false);
});

test('evictLane during commit refuses the late commit exactly once and leaves no lane behind', async () => {
  const calls: string[] = [];
  const executor = new ReversibleExecutor({ permissionMode: 'full_access' });
  const a = makeAction(calls, 'a', {
    commit: async () => {
      calls.push('commit:a');
      await executor.evictLane('lane-commit');
    },
  });
  await assert.rejects(() => executor.execute(a, false, 'lane-commit'), expectPreempted);
  assert.deepEqual(calls, ['prepare:a', 'commit:a', 'rollback:a']);
  assert.equal(executor.laneCount, 0);
  assert.equal(executor.committedCount, 0);
});

class PayloadRecorder implements RuntimeActionDriver {
  readonly prepared: ActionOp[] = [];
  readonly committed: ActionOp[] = [];
  async prepare(op: ActionOp): Promise<string> { this.prepared.push(op); return `token:${op.id}`; }
  async preview(): Promise<void> {}
  async commit(op: ActionOp): Promise<void> { this.committed.push(op); }
  async rollback(): Promise<void> {}
}

function mcpRequest(id: number, method: string, params: unknown = {}) {
  return { jsonrpc: '2.0', id, method, params };
}

async function postMcp(url: string, body: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (res.status !== 200) return { status: res.status, json: null };
  const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
  return { status: res.status, json: JSON.parse(dataLine ? dataLine.slice('data: '.length) : text) };
}

test('#114 windowThousandths act payload passes MCP/runtime to the driver unchanged (single + pipeline)', async () => {
  const rt = new InframeRuntime({ permissionMode: 'full_access' });
  const driver = new PayloadRecorder();
  const handle = await startInframeMcpHttpServer(rt, { actionDriver: driver });
  try {
    const listed = await postMcp(handle.url, mcpRequest(1, 'tools/list'));
    const names = listed.json.result.tools.map((tool: { name: string }) => tool.name);
    assert.deepEqual(names, ['inframe.observe', 'inframe.paint', 'inframe.act', 'inframe.recall']);

    const clickAction = {
      id: 'wt-click-1',
      kind: 'pointer.click',
      summary: 'click the bottom-left corner in window coordinates',
      payload: { targetHwnd: 42, coordinateSpace: 'windowThousandths', x: 0, y: 999 },
    };
    const acted = await postMcp(handle.url, mcpRequest(2, 'tools/call', {
      name: 'inframe.act',
      arguments: { action: clickAction },
    }));
    assert.equal(acted.json.result.isError, undefined);
    assert.equal(acted.json.result.structuredContent.ok, true);
    assert.equal(driver.prepared.length, 1);
    assert.deepEqual(driver.prepared[0], clickAction);
    assert.deepEqual(driver.committed[0], clickAction);
    assert.equal(driver.committed[0]?.payload?.coordinateSpace, 'windowThousandths');
    assert.equal(driver.committed[0]?.payload?.x, 0);
    assert.equal(driver.committed[0]?.payload?.y, 999);
    assert.equal(rt.executor.committedCountFor('hwnd:42'), 1);
    assert.equal(await rt.executor.rollbackAll('hwnd:42'), 1);
    assert.equal(rt.executor.isLaneIdle('hwnd:42'), true);
    assert.equal(rt.executor.pruneLaneIfIdle('hwnd:42'), true);

    const dragAction = {
      id: 'wt-drag-1',
      kind: 'pointer.drag',
      summary: 'drag across the client rect in window coordinates',
      payload: { targetHwnd: 42, coordinateSpace: 'windowThousandths', fromX: 0, fromY: 500, toX: 999, toY: 500 },
    };
    const piped = await postMcp(handle.url, mcpRequest(3, 'tools/call', {
      name: 'inframe.act',
      arguments: { pipeline: [{ action: dragAction }] },
    }));
    assert.equal(piped.json.result.isError, undefined);
    assert.equal(piped.json.result.structuredContent.ok, true);
    assert.equal(piped.json.result.structuredContent.completedSteps, 1);
    assert.deepEqual(driver.prepared[1], dragAction);
    assert.deepEqual(driver.committed[1], dragAction);
    assert.equal(rt.executor.committedCountFor('hwnd:42'), 1);
    assert.equal(await rt.executor.rollbackAll('hwnd:42'), 1);
    assert.equal(rt.executor.isLaneIdle('hwnd:42'), true);
    assert.equal(rt.executor.pruneLaneIfIdle('hwnd:42'), true);
    assert.equal(rt.executor.laneCount, 0);
  } finally {
    await handle.close();
  }
});
