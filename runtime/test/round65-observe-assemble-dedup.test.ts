import test from 'node:test';
import assert from 'node:assert/strict';
import { NewtypeRuntime, overlayStateHash } from '../src/index.js';
import type { ObserveResult, ObserveViewMode, OverlayHandle, PaintUpsertOp, Rect } from '../src/index.js';

const RECT_A: Rect = { x: 10, y: 20, width: 30, height: 40 };
const RECT_B: Rect = { x: 50, y: 60, width: 70, height: 80 };

function upsert(id: string, content: string, rect: Rect, ttlMs?: number): PaintUpsertOp {
  return { op: 'upsert', id, rect, kind: 'callout', content, ...(ttlMs !== undefined ? { ttlMs } : {}) };
}

const ALPHA = upsert('alpha', 'A', RECT_A);
const BETA = upsert('beta', 'B', RECT_B);
const ALPHA_CHANGED = upsert('alpha', 'A changed', RECT_A);

function makeRuntime(): { rt: NewtypeRuntime; hashes: string[]; handles: string[]; reset: () => void } {
  const hashes: string[] = [];
  const handles: string[] = [];
  const rt = new NewtypeRuntime({
    observeDigestProbe: {
      onOverlayStateHash: (op) => hashes.push(op.id),
      onOverlayHandle: (op) => handles.push(op.id),
    },
  });
  return { rt, hashes, handles, reset: () => { hashes.length = 0; handles.length = 0; } };
}

function handleList(result: ObserveResult): OverlayHandle[] {
  return result.activeOverlays as OverlayHandle[];
}

function assertHandleFields(handle: OverlayHandle, op: PaintUpsertOp, observeRev: number): void {
  assert.deepEqual(Object.keys(handle).sort(), ['id', 'kind', 'rect', 'rev', 'stateHash']);
  assert.equal(handle.id, op.id);
  assert.equal(handle.kind, op.kind);
  assert.deepEqual(handle.rect, op.rect);
  assert.equal(handle.stateHash, overlayStateHash(op));
  assert.ok(Number.isInteger(handle.rev) && handle.rev >= 1 && handle.rev <= observeRev);
}

function assertHashAtMostOncePerActive(hashes: readonly string[], activeIds: readonly string[], label: string): void {
  const counts = new Map<string, number>();
  for (const id of hashes) counts.set(id, (counts.get(id) ?? 0) + 1);
  for (const [id, count] of counts) {
    assert.ok(count <= 1, label + ': overlayStateHash computed ' + count + ' times for ' + id);
    assert.ok(activeIds.includes(id), label + ': hashed non-active overlay id ' + id);
  }
  assert.ok(hashes.length <= activeIds.length, label + ': hash calls exceed active overlay count');
}

test('round65 full/delta/spotlight and sinceRev unchanged/changed activeOverlays stay field-exact', async () => {
  const modes: ObserveViewMode[] = ['spotlight', 'delta', 'full'];
  const initialHandles: Partial<Record<ObserveViewMode, readonly OverlayHandle[]>> = {};
  const changedHandles: Partial<Record<ObserveViewMode, readonly OverlayHandle[]>> = {};
  for (const mode of modes) {
    const { rt, hashes, handles, reset } = makeRuntime();
    await rt.start();
    try {
      rt.paintFast(ALPHA, 1000);
      rt.paintFast(BETA, 1000);
      reset();
      const initial = rt.observe({ viewMode: mode }, 1001);
      assert.equal(initial.viewMode, mode);
      assert.equal(initial.activeOverlays?.length, 2);
      assertHashAtMostOncePerActive(hashes, ['alpha', 'beta'], mode + ' initial');
      if (mode === 'full') {
        const raw = initial.activeOverlays as PaintUpsertOp[];
        assert.equal(raw[0]?.op, 'upsert');
        assert.deepEqual(raw.map((op) => op.id), ['alpha', 'beta']);
        assert.deepEqual(raw.map((op) => op.content), ['A', 'B']);
        assert.deepEqual(raw.map((op) => op.rect), [RECT_A, RECT_B]);
        assert.equal(handles.length, 0, 'full view must not map overlayHandles');
      } else {
        const hs = handleList(initial);
        assert.deepEqual(hs.map((handle) => handle.id), ['alpha', 'beta']);
        assertHandleFields(hs[0] as OverlayHandle, ALPHA, initial.rev);
        assertHandleFields(hs[1] as OverlayHandle, BETA, initial.rev);
        assert.deepEqual(handles, ['alpha', 'beta']);
        initialHandles[mode] = hs;
      }

      reset();
      const quiet = rt.observe({ viewMode: mode, sinceRev: initial.rev }, 1002);
      assert.deepEqual(Object.keys(quiet).sort(), ['rev', 'ts', 'viewMode']);
      assert.equal(quiet.activeOverlays, undefined);
      assert.equal(handles.length, 0, mode + ' quiet sinceRev must not map overlayHandles');
      assertHashAtMostOncePerActive(hashes, ['alpha', 'beta'], mode + ' quiet');

      reset();
      rt.paintFast(ALPHA_CHANGED, 1003);
      const changed = rt.observe({ viewMode: mode, sinceRev: initial.rev }, 1004);
      assert.ok(changed.rev > initial.rev);
      assert.equal(changed.activeOverlays?.length, 2);
      assertHashAtMostOncePerActive(hashes, ['alpha', 'beta'], mode + ' changed');
      if (mode === 'full') {
        const raw = changed.activeOverlays as PaintUpsertOp[];
        assert.equal(raw[0]?.content, 'A changed');
        assert.equal(raw[1]?.content, 'B');
        assert.equal(handles.length, 0, 'full view must not map overlayHandles even when changed');
      } else {
        const hs = handleList(changed);
        assert.deepEqual(hs.map((handle) => handle.id), ['alpha', 'beta']);
        assertHandleFields(hs[0] as OverlayHandle, ALPHA_CHANGED, changed.rev);
        assertHandleFields(hs[1] as OverlayHandle, BETA, changed.rev);
        assert.notEqual(hs[0]?.stateHash, (initialHandles[mode] as readonly OverlayHandle[])[0]?.stateHash);
        assert.ok((hs[0]?.rev ?? 0) > ((initialHandles[mode] as readonly OverlayHandle[])[0]?.rev ?? 0));
        assert.deepEqual(handles, ['alpha', 'beta']);
        changedHandles[mode] = hs;
      }
    } finally {
      await rt.stop();
    }
  }
  assert.deepEqual(initialHandles.spotlight, initialHandles.delta);
  assert.deepEqual(changedHandles.spotlight, changedHandles.delta);
});

interface OverlayRevsInternals {
  overlayStateRevs: Map<string, { hash: string; rev: number }>;
}

test('round65 overlay remove/expiry clears overlayStateRevs ghosts and empty-list observe fast-returns cleanly', async () => {
  const { rt, hashes, handles, reset } = makeRuntime();
  const internals = rt as unknown as OverlayRevsInternals;
  await rt.start();
  try {
    rt.paintFast(upsert('ttl', 'expires', RECT_A, 1000), 1000);
    rt.paintFast(upsert('gone', 'removed', RECT_B), 1000);
    const first = rt.observe({}, 1001);
    assert.deepEqual((first.activeOverlays as OverlayHandle[]).map((handle) => handle.id).sort(), ['gone', 'ttl']);
    assert.deepEqual([...internals.overlayStateRevs.keys()].sort(), ['gone', 'ttl']);

    rt.paintFast({ op: 'remove', id: 'gone' }, 1002);
    const afterRemove = rt.observe({}, 1003);
    assert.deepEqual((afterRemove.activeOverlays as OverlayHandle[]).map((handle) => handle.id), ['ttl']);
    assert.deepEqual([...internals.overlayStateRevs.keys()], ['ttl'], 'removed overlay must not leave a ghost rev');

    const afterExpire = rt.observe({}, 2500);
    assert.deepEqual(afterExpire.activeOverlays, []);
    assert.equal(internals.overlayStateRevs.size, 0, 'expired overlay must be pruned from overlayStateRevs');

    reset();
    const emptySpot = rt.observe({}, 2501);
    assert.deepEqual(emptySpot.activeOverlays, []);
    assert.equal(internals.overlayStateRevs.size, 0);
    assert.deepEqual(hashes, []);
    assert.deepEqual(handles, []);
    const emptyFull = rt.observe({ viewMode: 'full' }, 2502);
    assert.deepEqual(emptyFull.activeOverlays, []);
    assert.equal(internals.overlayStateRevs.size, 0);
    assert.deepEqual(handles, []);

    rt.paintFast(upsert('fresh', 'fresh content', RECT_A), 2503);
    const fresh = rt.observe({}, 2504);
    assert.deepEqual((fresh.activeOverlays as OverlayHandle[]).map((handle) => handle.id), ['fresh']);
    assert.deepEqual([...internals.overlayStateRevs.keys()], ['fresh']);
  } finally {
    await rt.stop();
  }
});

test('round65 steady no-subscriber observe hashes each active op at most once and skips redundant handles when suppressed', async () => {
  const { rt, hashes, handles, reset } = makeRuntime();
  await rt.start();
  try {
    rt.paintFast(ALPHA, 1000);
    rt.paintFast(BETA, 1000);
    reset();
    const baseline = rt.observe({}, 1001);
    assertHashAtMostOncePerActive(hashes, ['alpha', 'beta'], 'no-subscriber baseline');
    assert.deepEqual(hashes.sort(), ['alpha', 'beta']);
    assert.equal(handles.length, 2);

    reset();
    const steady = rt.observe({}, 1002);
    assert.equal(steady.rev, baseline.rev);
    assertHashAtMostOncePerActive(hashes, ['alpha', 'beta'], 'no-subscriber steady');
    assert.equal(hashes.length, 0, 'unchanged identity reuses no new hash on steady no-subscriber observe');
    assert.equal(handles.length, 2);

    reset();
    rt.paintFast(ALPHA_CHANGED, 1003);
    const changed = rt.observe({}, 1004);
    assert.ok(changed.rev > baseline.rev);
    assertHashAtMostOncePerActive(hashes, ['alpha', 'beta'], 'no-subscriber changed');
    assert.deepEqual([...hashes].sort(), ['alpha', 'beta']);
    assert.equal(handles.length, 2);

    reset();
    const noOverlays = rt.observe({ includeOverlays: false }, 1005);
    assert.equal('activeOverlays' in noOverlays, false);
    assert.equal(handles.length, 0, 'includeOverlays:false must not map handles');

    reset();
    const full = rt.observe({ viewMode: 'full' }, 1006);
    assert.equal(full.viewMode, 'full');
    assert.equal(handles.length, 0, 'full returns raw ops and must not map handles');
    const afterFullRev = full.rev;
    reset();
    const quiet = rt.observe({ viewMode: 'full', sinceRev: afterFullRev }, 1007);
    assert.deepEqual(Object.keys(quiet).sort(), ['rev', 'ts', 'viewMode']);
    assert.equal(handles.length, 0);
  } finally {
    await rt.stop();
  }
});
