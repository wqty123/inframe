import assert from 'node:assert/strict';
import test from 'node:test';
import { InframeRuntime, OverlaySurfaceManager } from '../src/index.js';
import type { PaintOp, Rect } from '../src/index.js';

const RECT: Rect = { x: 10, y: 20, width: 40, height: 20 };
const upsert = (id: string, content: string, zIndex = 0, ttlMs?: number): PaintOp => ({
  op: 'upsert', id, rect: RECT, kind: 'callout', content, zIndex,
  ...(ttlMs !== undefined ? { ttlMs } : {}),
});

interface OverlayInternals {
  streamChunks: Map<string, string[]>;
  diagramChunks: Map<string, string[]>;
}

function internals(overlay: OverlaySurfaceManager): OverlayInternals {
  return overlay as unknown as OverlayInternals;
}

test('round68 activeCount matches listActive length across insert/update/remove/TTL and pending stream materialization', () => {
  const overlay = new OverlaySurfaceManager();
  const expect = (nowTs: number, expected: number, label: string): void => {
    assert.equal(overlay.activeCount(nowTs), expected, label + ': activeCount');
    assert.equal(overlay.listActive(nowTs).length, expected, label + ': listActive.length');
  };
  expect(1, 0, 'empty');
  overlay.applyFast(upsert('z', 'z', 10), 100);
  expect(101, 1, 'first insert');
  overlay.applyFast(upsert('a', 'a', 0), 102);
  overlay.applyFast(upsert('m', 'm', 5), 103);
  expect(104, 3, 'multiple inserts');
  assert.deepEqual(overlay.listActive(104).map((layer) => layer.id), ['a', 'm', 'z'], 'listActive order stays zIndex-sorted');
  // Calling activeCount must not disturb listActive's ordering contract.
  assert.equal(overlay.activeCount(105), 3);
  assert.deepEqual(overlay.listActive(105).map((layer) => layer.id), ['a', 'm', 'z']);

  overlay.applyFast(upsert('a', 'a-updated', 20), 106);
  expect(107, 3, 'update existing');
  assert.deepEqual(overlay.listActive(107).map((layer) => layer.id), ['m', 'z', 'a']);
  overlay.applyFast({ op: 'remove', id: 'm' }, 108);
  expect(109, 2, 'remove');
  overlay.applyFast(upsert('ttl', 'expires', 1, 100), 1_000);
  expect(1_000, 3, 'ttl inserted');
  expect(1_099, 3, 'ttl just before deadline');
  expect(1_100, 2, 'ttl exactly at deadline');
  assert.equal(overlay.listActive(1_100).some((layer) => layer.id === 'ttl'), false);
  overlay.applyFast(upsert('z', 'z-final', 10), 1_101);
  expect(1_102, 2, 'update after expiry');
  overlay.applyFast({ op: 'clear_all' }, 1_103);
  expect(1_104, 0, 'clear_all');

  // Pending streaming chunks are joined by activeCount just like listActive.
  const streaming = new OverlaySurfaceManager();
  const state = internals(streaming);
  streaming.applyFast({ op: 'begin', streamId: 'stream:1', rect: RECT, kind: 'text', content: 'a' }, 200);
  streaming.applyFast({ op: 'delta', streamId: 'stream:1', contentDelta: 'b', diagram: { format: 'mermaid', contentDelta: 'B' } }, 210);
  streaming.applyFast({ op: 'delta', streamId: 'stream:1', contentDelta: 'c', diagram: { format: 'mermaid', contentDelta: 'C' } }, 220);
  assert.equal(state.streamChunks.has('stream:1'), true);
  assert.equal(state.diagramChunks.has('stream:1'), true);
  assert.equal(streaming.activeCount(230), 1);
  assert.equal(state.streamChunks.has('stream:1'), false, 'activeCount must materialize text chunks');
  assert.equal(state.diagramChunks.has('stream:1'), false, 'activeCount must materialize diagram chunks');
  assert.equal(streaming.get('stream:1')?.content, 'abc');
  assert.equal(streaming.get('stream:1')?.diagram?.content, 'BC');
  assert.equal(streaming.listActive(230).length, 1);
  streaming.applyFast({ op: 'ready', streamId: 'stream:1' } as unknown as PaintOp, 240);
  assert.equal(streaming.activeCount(250), 1);
  assert.equal(streaming.listActive(250).length, 1);
  streaming.applyFast({ op: 'cancelled', streamId: 'stream:1' }, 260);
  assert.equal(streaming.activeCount(270), 0);
  assert.equal(streaming.listActive(270).length, 0);
});

test('round68 paintFast ack is field-exact and never uses listActive for the active count', async () => {
  const rt = new InframeRuntime({ permissionMode: 'full_access' });
  await rt.start();
  const originalListActive = rt.overlay.listActive;
  let listActiveCalls = 0;
  try {
    // Seed through normal paints before instrumenting listActive.
    rt.paintFast(upsert('a', 'a', 5), 1000);
    rt.paintFast(upsert('b', 'b', 1), 1001);
    rt.paintFast(upsert('c', 'c', 9), 1002);
    assert.equal(rt.overlay.listActive(1003).length, 3);
    const beforeSeed: Array<[string, number]> = [['b', 1], ['a', 5], ['c', 9]];
    assert.deepEqual(rt.overlay.listActive(1003).map((op) => [op.id, op.zIndex]), beforeSeed);

    rt.overlay.listActive = (nowTs?: number) => {
      listActiveCalls += 1;
      return originalListActive.call(rt.overlay, nowTs);
    };

    let revBefore = rt.stateRevision;
    let ack = rt.paintFast(upsert('d', 'd', 2), 1100);
    assert.deepEqual(Object.keys(ack), ['ok', 'id', 'rev', 'activeCount']);
    assert.deepEqual(ack, { ok: true, id: 'd', rev: revBefore + 1, activeCount: 4 });
    assert.equal(listActiveCalls, 0, 'upsert ack must not call listActive');

    revBefore = rt.stateRevision;
    ack = rt.paintFast(upsert('b', 'b2', 7), 1101);
    assert.deepEqual(ack, { ok: true, id: 'b', rev: revBefore + 1, activeCount: 4 });
    assert.equal(listActiveCalls, 0, 'update ack must not call listActive');

    revBefore = rt.stateRevision;
    ack = rt.paintFast({ op: 'remove', id: 'a' }, 1102);
    assert.deepEqual(ack, { ok: true, id: 'a', rev: revBefore + 1, activeCount: 3 });
    assert.equal(listActiveCalls, 0, 'remove ack must not call listActive');

    revBefore = rt.stateRevision;
    ack = rt.paintFast(upsert('ttl', 'ttl', 4, 100), 2000);
    assert.deepEqual(ack, { ok: true, id: 'ttl', rev: revBefore + 1, activeCount: 4 });
    assert.equal(listActiveCalls, 0, 'ttl insert ack must not call listActive');

    revBefore = rt.stateRevision;
    ack = rt.paintFast(upsert('d', 'd2', 2), 2100);
    assert.deepEqual(ack, { ok: true, id: 'd', rev: revBefore + 1, activeCount: 3 }, 'expired ttl counted out before ack');
    assert.equal(listActiveCalls, 0, 'expired ttl count must not call listActive');

    revBefore = rt.stateRevision;
    ack = rt.paintFast({ op: 'clear_all' }, 2101);
    assert.deepEqual(Object.keys(ack), ['ok', 'rev', 'activeCount']);
    assert.deepEqual(ack, { ok: true, rev: revBefore + 1, activeCount: 0 });
    assert.equal(listActiveCalls, 0, 'clear_all ack must not call listActive');
  } finally {
    rt.overlay.listActive = originalListActive;
    await rt.stop();
  }
});
