import test from 'node:test';
import assert from 'node:assert/strict';
import { NewtypeRuntime, startNewtypeMcpHttpServer } from '../src/index.js';
import type { ActionOp, PipelineStep, RuntimeActionDriver } from '../src/index.js';
import {
  actionLaneId,
  buildActInputSchema,
  childSessionLaneId,
  hwndLaneId,
  pipelineStepLaneId,
  runActionPipeline,
} from '../src/mcp-transport.js';

class LaneRecorder implements RuntimeActionDriver {
  readonly commits: string[] = [];
  readonly rollbacks: string[] = [];
  async prepare(op: ActionOp): Promise<string> { return `token:${op.id}`; }
  async commit(op: ActionOp): Promise<void> { this.commits.push(op.id); }
  async rollback(op: ActionOp): Promise<void> { this.rollbacks.push(op.id); }
}

const act = (id: string, payload: Record<string, unknown> = { keys: 'a' }): ActionOp => ({
  id, kind: 'keyboard.press', summary: `step ${id}`, payload,
});
const step = (id: string, extra: Omit<PipelineStep, 'action'> = {}, payload?: Record<string, unknown>): PipelineStep => ({
  action: act(id, payload), ...extra,
});
const missing = { expect: { uiaNameContains: 'definitely-missing-target', timeoutMs: 0 } };

test('#156 pipeline commits to its explicit lane and expectation abort rolls back only that lane', async () => {
  const rt = new NewtypeRuntime({ permissionMode: 'full_access' });
  await rt.start();
  try {
    const driver = new LaneRecorder();
    const ok = await runActionPipeline(rt, driver, [step('a1'), step('a2')], { laneId: 'hwnd:101', nowTs: 10 });
    assert.equal(ok.ok, true);
    assert.equal(rt.executor.committedCountFor('hwnd:101'), 2);
    assert.equal(rt.executor.committedCountFor('hwnd:202'), 0);
    assert.equal(rt.executor.committedCountFor('default'), 0);
    assert.equal(rt.executor.committedCountFor(), 0);

    const failed = await runActionPipeline(rt, driver, [step('b1', missing)], { laneId: 'hwnd:202', nowTs: 20 });
    assert.equal(failed.ok, false);
    if (failed.ok) assert.fail('expected expectation failure');
    assert.equal(failed.code, 'EXPECTATION_FAILED');
    assert.equal(failed.completedSteps, 0);
    assert.equal(rt.executor.committedCountFor('hwnd:202'), 0);
    assert.equal(rt.executor.committedCountFor('hwnd:101'), 2);
    assert.deepEqual(driver.rollbacks, ['b1']);
    assert.deepEqual(driver.commits, ['a1', 'a2', 'b1']);

    // Per-lane preemption still unwinds only the other lane's stack.
    assert.equal(await rt.executor.preemptLane('hwnd:101'), 2);
    assert.equal(rt.executor.committedCountFor('hwnd:101'), 0);
    assert.deepEqual([...driver.rollbacks].sort(), ['a1', 'a2', 'b1']);
  } finally { await rt.stop(); }
});

test('#156 concurrent pipelines on different lanes roll back independently', async () => {
  const rt = new NewtypeRuntime({ permissionMode: 'full_access' });
  await rt.start();
  try {
    const driver = new LaneRecorder();
    let a2Reached!: () => void;
    let releaseA2!: () => void;
    const a2Ready = new Promise<void>((resolve) => { a2Reached = resolve; });
    const a2Gate = new Promise<void>((resolve) => { releaseA2 = resolve; });
    const prepare = driver.prepare.bind(driver);
    driver.prepare = async (op: ActionOp): Promise<string> => {
      if (op.id === 'a2') { a2Reached(); await a2Gate; }
      return prepare(op);
    };

    const laneA = 'hwnd:301';
    const laneB = 'hwnd:402';
    const pipelineA = runActionPipeline(rt, driver, [step('a1'), step('a2')], { laneId: laneA, nowTs: 1 });
    await a2Ready;
    assert.equal(rt.executor.committedCountFor(laneA), 1);
    assert.equal(rt.executor.committedCountFor(laneB), 0);

    let resultA;
    try {
      const resultB = await runActionPipeline(rt, driver, [step('b1', missing)], { laneId: laneB, nowTs: 2 });
      assert.equal(resultB.ok, false);
      if (resultB.ok) assert.fail('expected expectation failure');
      assert.equal(resultB.code, 'EXPECTATION_FAILED');
      // Lane B rolls back while lane A is still in flight (a1 committed, a2 gated).
      assert.equal(rt.executor.committedCountFor(laneB), 0);
      assert.equal(rt.executor.committedCountFor(laneA), 1);
      assert.equal(rt.executor.committedCountFor('default'), 0);
      assert.deepEqual(driver.rollbacks, ['b1']);
      releaseA2();
      resultA = await pipelineA;
    } finally {
      releaseA2();
    }
    assert.equal(resultA.ok, true);
    assert.equal(rt.executor.committedCountFor(laneA), 2);
    assert.equal(rt.executor.committedCountFor(laneB), 0);
    assert.equal(rt.executor.committedCountFor('default'), 0);
    assert.deepEqual(driver.commits, ['a1', 'b1', 'a2']);
    assert.deepEqual(driver.rollbacks, ['b1']);
  } finally { await rt.stop(); }
});

test('#156 lane ids derive from target hwnd, childSessionId and payload laneId', () => {
  assert.equal(hwndLaneId(101), 'hwnd:101');
  assert.equal(hwndLaneId(' 202 '), 'hwnd:202');
  assert.equal(hwndLaneId(0), undefined);
  assert.equal(childSessionLaneId('cs-7'), 'childSession:cs-7');
  assert.equal(childSessionLaneId(7), 'childSession:7');
  assert.equal(actionLaneId(act('h', { hwnd: 101 })), 'hwnd:101');
  assert.equal(actionLaneId(act('t', { targetHwnd: 202 })), 'hwnd:202');
  assert.equal(actionLaneId(act('c', { childSessionId: 7 })), 'childSession:7');
  assert.equal(actionLaneId(act('s', { child_session_id: 'cs-9' })), 'childSession:cs-9');
  assert.equal(actionLaneId(act('l', { laneId: 'flow-9', hwnd: 101 })), 'flow-9');
  assert.equal(actionLaneId(act('d')), undefined);
  assert.equal(pipelineStepLaneId(step('x'), 0), 'default');
  assert.equal(pipelineStepLaneId(step('x'), 0, { laneId: 'flow-1' }), 'flow-1');
  assert.equal(pipelineStepLaneId(step('x', {}, { hwnd: 101 }), 0, {
    laneIdForStep: (_step, index) => index === 0 ? 'lane-x' : undefined,
  }), 'lane-x');
  assert.equal(pipelineStepLaneId(step('x', {}, { hwnd: 101 }), 0, { hwnd: 202 }), 'hwnd:202');
});

test('#156 pipeline routes payload target lanes; requests with no lane stay on the default lane', async () => {
  const rt = new NewtypeRuntime({ permissionMode: 'full_access' });
  await rt.start();
  try {
    const driver = new LaneRecorder();
    assert.equal((await runActionPipeline(rt, driver, [step('w', {}, { hwnd: 501 })])).ok, true);
    assert.equal((await runActionPipeline(rt, driver, [step('c', {}, { childSessionId: 'cs-7' })])).ok, true);
    assert.equal((await runActionPipeline(rt, driver, [step('d')])).ok, true);
    assert.equal(rt.executor.committedCountFor('hwnd:501'), 1);
    assert.equal(rt.executor.committedCountFor('childSession:cs-7'), 1);
    assert.equal(rt.executor.committedCountFor('default'), 1);
    assert.equal(rt.executor.committedCount, 3);

    // An explicit pipeline lane wins over the payload target hwnd.
    assert.equal((await runActionPipeline(rt, driver, [step('flow', {}, { hwnd: 501 })], { laneId: 'flow-1' })).ok, true);
    assert.equal(rt.executor.committedCountFor('flow-1'), 1);
    assert.equal(rt.executor.committedCountFor('hwnd:501'), 1);

    assert.equal((await runActionPipeline(rt, driver, [step('s', {}, { hwnd: 601 })], {
      laneIdForStep: () => 'lane-x',
    })).ok, true);
    assert.equal(rt.executor.committedCountFor('lane-x'), 1);
    assert.equal(rt.executor.committedCountFor('hwnd:601'), 0);

    assert.equal((await runActionPipeline(rt, driver, [step('r')], { hwnd: 602 })).ok, true);
    assert.equal(rt.executor.committedCountFor('hwnd:602'), 1);
    assert.equal(rt.executor.committedCount, 6);
  } finally { await rt.stop(); }
});

test('#156 expectation abort does not roll back earlier commits already held by the same lane', async () => {
  const rt = new NewtypeRuntime({ permissionMode: 'full_access' });
  await rt.start();
  try {
    const driver = new LaneRecorder();
    assert.equal((await runActionPipeline(rt, driver, [step('keep')], { laneId: 'hwnd:777' })).ok, true);
    const failed = await runActionPipeline(rt, driver, [step('drop', missing)], { laneId: 'hwnd:777' });
    assert.equal(failed.ok, false);
    if (failed.ok) assert.fail('expected expectation failure');
    assert.equal(rt.executor.committedCountFor('hwnd:777'), 1);
    assert.deepEqual(driver.rollbacks, ['drop']);
    assert.equal(await rt.executor.rollbackLane('hwnd:777'), 1);
    assert.equal(rt.executor.committedCountFor('hwnd:777'), 0);
    assert.deepEqual(driver.rollbacks, ['drop', 'keep']);
  } finally { await rt.stop(); }
});

test('#156 act schema accepts optional lane selectors only as string or numeric ids', () => {
  const schema = buildActInputSchema();
  assert.equal(schema.safeParse({ action: act('a'), laneId: 'hwnd:1' }).success, true);
  assert.equal(schema.safeParse({ pipeline: [step('p')], laneId: 101 }).success, true);
  assert.equal(schema.safeParse({ action: act('a'), hwnd: 101 }).success, true);
  assert.equal(schema.safeParse({ action: act('a'), childSessionId: 'cs-1' }).success, true);
  assert.equal(schema.safeParse({ action: act('a'), laneId: '' }).success, false);
  assert.equal(schema.safeParse({ action: act('a'), laneId: true }).success, false);
  assert.equal(schema.safeParse({ action: act('a'), hwnd: 0 }).success, false);
});

function parseSseJson(text: string): any {
  const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
  return JSON.parse(dataLine ? dataLine.slice('data: '.length) : text);
}

test('#156 newtype.act routes single actions to the requested lane', async () => {
  const rt = new NewtypeRuntime({ permissionMode: 'full_access' });
  const driver = new LaneRecorder();
  const handle = await startNewtypeMcpHttpServer(rt, { actionDriver: driver });
  try {
    const call = async (id: number, args: unknown) => {
      const res = await fetch(handle.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'newtype.act', arguments: args } }),
      });
      const text = await res.text();
      assert.equal(res.status, 200, text.slice(0, 200));
      return parseSseJson(text).result.structuredContent;
    };
    const single = await call(1, {
      action: { id: 'm1', kind: 'test_op', summary: 'single action', payload: { keys: 'a' } },
      laneId: 'hwnd:9001',
    });
    assert.equal(single.ok, true);
    assert.equal(rt.executor.committedCountFor('hwnd:9001'), 1);
    assert.equal(rt.executor.committedCountFor('default'), 0);

    const byHwnd = await call(2, {
      action: { id: 'm2', kind: 'test_op', summary: 'single action by hwnd', payload: { keys: 'a' } },
      hwnd: 9002,
    });
    assert.equal(byHwnd.ok, true);
    assert.equal(rt.executor.committedCountFor('hwnd:9002'), 1);

    const derived = await call(3, {
      action: { id: 'm3', kind: 'test_op', summary: 'single action by payload hwnd', payload: { hwnd: 9003 } },
    });
    assert.equal(derived.ok, true);
    assert.equal(rt.executor.committedCountFor('hwnd:9003'), 1);

    const piped = await call(4, {
      pipeline: [{ action: { id: 'm4', kind: 'test_op', summary: 'pipeline action', payload: { keys: 'a' } } }],
      laneId: 'hwnd:9004',
    });
    assert.equal(piped.ok, true);
    assert.equal(piped.completedSteps, 1);
    assert.equal(rt.executor.committedCountFor('hwnd:9004'), 1);
    assert.equal(rt.executor.committedCount, 4);
  } finally { await handle.close(); }
});
