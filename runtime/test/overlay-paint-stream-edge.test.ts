import assert from 'node:assert/strict';
import test from 'node:test';
import {
  OVERLAY_MAX_ACTIVE_LAYERS,
  OVERLAY_MAX_CONTENT_CHARS,
  OVERLAY_MAX_STREAM_CHUNKS,
  OverlaySurfaceManager,
  UNIVERSAL_MCP_TOOL_NAMES,
} from '../src/index.js';
import type { PaintOp, Rect } from '../src/index.js';

const RECT: Rect = { x: 10, y: 10, width: 40, height: 20 };

function upsert(id: string, content: string, ttlMs?: number): PaintOp {
  return { op: 'upsert', id, rect: RECT, kind: 'callout', content, ...(ttlMs !== undefined ? { ttlMs } : {}) };
}

interface OverlayInternals {
  nextExpiryTs: number;
  streams: Map<string, string>;
  streamChunks: Map<string, string[]>;
  diagramChunks: Map<string, string[]>;
  evictedIds: string[];
}
function internals(overlay: OverlaySurfaceManager): OverlayInternals {
  return overlay as unknown as OverlayInternals;
}

test('malformed ids, rects, content, ttl and createdAt are rejected fail-closed without mutation', () => {
  const overlay = new OverlaySurfaceManager();
  overlay.applyFast(upsert('good', 'good'), 1_000);
  const state = internals(overlay);
  const before = JSON.stringify(overlay.listActive(1_000));
  const countBefore = overlay.activeCount(1_000);
  const expiryBefore = state.nextExpiryTs;

  for (const bad of [null, undefined, 7, [], 'nope'] as unknown as PaintOp[]) {
    assert.doesNotThrow(() => overlay.applyFast(bad, 1_000));
  }
  for (const id of ['', '   ', 'x'.repeat(1_025)]) {
    overlay.applyFast(upsert(id, 'x'), 1_000);
    assert.equal(overlay.get(id), undefined, JSON.stringify(id));
  }
  const badRects: unknown[] = [
    undefined, null, { ...RECT, x: Number.NaN }, { ...RECT, y: Number.POSITIVE_INFINITY },
    { ...RECT, width: -1 }, { ...RECT, height: -1 }, { ...RECT, width: Number.NaN },
  ];
  for (let i = 0; i < badRects.length; i += 1) {
    overlay.applyFast({ op: 'upsert', id: 'bad-rect-' + i, rect: badRects[i] as Rect, kind: 'text', content: 'x' }, 1_000);
    assert.equal(overlay.get('bad-rect-' + i), undefined, 'bad rect ' + i);
  }
  overlay.applyFast({ op: 'upsert', id: 'bad-content', rect: RECT, kind: 'text', content: 7 as unknown as string }, 1_000);
  overlay.applyFast({ op: 'upsert', id: 'bad-content', rect: RECT, kind: 'text', content: undefined as unknown as string }, 1_000);
  overlay.applyFast({ op: 'upsert', id: 'long-content', rect: RECT, kind: 'text', content: 'x'.repeat(OVERLAY_MAX_CONTENT_CHARS + 1) }, 1_000);
  assert.equal(overlay.get('bad-content'), undefined);
  assert.equal(overlay.get('long-content'), undefined);
  for (const ttlMs of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
    overlay.applyFast(upsert('bad-ttl-' + String(ttlMs), 'x', ttlMs), 1_000);
    assert.equal(overlay.get('bad-ttl-' + String(ttlMs)), undefined, 'ttl ' + String(ttlMs));
  }
  overlay.applyFast({ ...upsert('bad-created', 'x'), createdAt: Number.NaN } as PaintOp, 1_000);
  overlay.applyFast({ ...upsert('bad-z', 'x'), zIndex: Number.POSITIVE_INFINITY } as PaintOp, 1_000);
  assert.equal(overlay.get('bad-created'), undefined);
  assert.equal(overlay.get('bad-z'), undefined);

  assert.equal(overlay.activeCount(1_000), countBefore);
  assert.equal(JSON.stringify(overlay.listActive(1_000)), before);
  assert.equal(state.nextExpiryTs, expiryBefore);

  // Invalid begin/delta payloads are equally fail-closed and do not allocate stream state.
  overlay.applyFast({ op: 'begin', streamId: '', rect: RECT, kind: 'text', content: 'a' }, 1_000);
  overlay.applyFast({ op: 'begin', streamId: 'bad-begin', rect: { ...RECT, width: -2 }, kind: 'text', content: 'a' }, 1_000);
  overlay.applyFast({ op: 'begin', streamId: 'bad-begin2', rect: RECT, kind: 'text', content: 7 as unknown as string }, 1_000);
  assert.equal(overlay.get('bad-begin'), undefined);
  assert.equal(state.streams.has('bad-begin'), false);
  overlay.applyFast({ op: 'begin', streamId: 'good-stream', rect: RECT, kind: 'text', content: 'a' }, 1_000);
  overlay.applyFast({ op: 'delta', streamId: 'good-stream', contentDelta: 'x'.repeat(OVERLAY_MAX_CONTENT_CHARS + 1) }, 1_001);
  overlay.applyFast({ op: 'delta', streamId: 'good-stream', contentDelta: 7 as unknown as string }, 1_001);
  overlay.applyFast({ op: 'delta', streamId: 'good-stream', contentDelta: 'x', rect: { ...RECT, width: Number.NaN } }, 1_001);
  assert.equal(overlay.get('good-stream')?.content, 'a');
});

test('non-finite nowTs fails closed: no inserts, no eviction scans, valid expiry still works', () => {
  const overlay = new OverlaySurfaceManager();
  overlay.applyFast(upsert('ttl', 'ttl', 100), 1_000);
  const state = internals(overlay);
  assert.equal(state.nextExpiryTs, 1_100);
  for (const nowTs of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    overlay.applyFast(upsert('bad-now', 'x'), nowTs);
    assert.equal(overlay.get('bad-now'), undefined);
    assert.deepEqual(overlay.apply(upsert('bad-now-2', 'x'), nowTs), []);
    assert.equal(overlay.get('bad-now-2'), undefined);
    assert.equal(overlay.listActive(nowTs).some((layer) => layer.id === 'ttl'), true, 'non-finite now must not evict');
  }
  assert.equal(overlay.listActive(1_099).some((layer) => layer.id === 'ttl'), true);
  assert.equal(overlay.listActive(1_100).some((layer) => layer.id === 'ttl'), false);
  assert.deepEqual(overlay.drainEvictions(), ['ttl']);
  assert.equal(state.nextExpiryTs, Infinity);
});

test('active layer count is bounded and an existing id can still be updated at the cap', () => {
  const overlay = new OverlaySurfaceManager();
  for (let i = 0; i < OVERLAY_MAX_ACTIVE_LAYERS; i += 1) overlay.applyFast(upsert('cap-' + i, 'v'), 2_000);
  assert.equal(overlay.activeCount(2_000), OVERLAY_MAX_ACTIVE_LAYERS);
  overlay.applyFast(upsert('overflow', 'x'), 2_000);
  assert.equal(overlay.get('overflow'), undefined, 'new id beyond the active-layer cap is rejected');
  assert.equal(overlay.activeCount(2_000), OVERLAY_MAX_ACTIVE_LAYERS);
  overlay.applyFast(upsert('cap-0', 'updated'), 2_000);
  assert.equal(overlay.get('cap-0')?.content, 'updated');
  overlay.applyFast({ op: 'remove', id: 'cap-2500' }, 2_000);
  overlay.applyFast(upsert('after-remove', 'yes'), 2_000);
  assert.equal(overlay.get('after-remove')?.content, 'yes');
  assert.equal(overlay.activeCount(2_000), OVERLAY_MAX_ACTIVE_LAYERS);
});

test('stream lifecycle: delta/ready require an open begin, are terminal after ready and chunk buffering is bounded', () => {
  const overlay = new OverlaySurfaceManager();
  const state = internals(overlay);
  overlay.applyFast({ op: 'delta', streamId: 'never-begun', contentDelta: 'x' }, 100);
  overlay.applyFast({ op: 'ready', streamId: 'never-begun' }, 100);
  assert.equal(overlay.get('never-begun'), undefined, 'streaming ops without begin fail closed');
  assert.equal(state.streams.size, 0);

  overlay.applyFast({ op: 'begin', streamId: 's', rect: RECT, kind: 'text', content: '' }, 100);
  assert.deepEqual(overlay.activeStreams(), ['s']);
  for (let i = 0; i < OVERLAY_MAX_STREAM_CHUNKS; i += 1) {
    overlay.applyFast({ op: 'delta', streamId: 's', contentDelta: 'a' }, 101);
  }
  assert.equal(state.streamChunks.get('s')?.length, OVERLAY_MAX_STREAM_CHUNKS);
  overlay.applyFast({ op: 'delta', streamId: 's', contentDelta: 'z' }, 102);
  assert.equal(state.streamChunks.get('s')?.length, OVERLAY_MAX_STREAM_CHUNKS, 'chunk cap rejects without partial append');
  assert.equal(overlay.get('s')?.content.length, OVERLAY_MAX_STREAM_CHUNKS);
  assert.equal(overlay.get('s')?.content.includes('z'), false);
  // A full content overwrite clears the capped chunk buffer and resumes streaming.
  overlay.applyFast({ op: 'delta', streamId: 's', content: 'reset' }, 103);
  assert.equal(overlay.get('s')?.content, 'reset');
  overlay.applyFast({ op: 'delta', streamId: 's', contentDelta: '+' }, 104);
  assert.equal(overlay.get('s')?.content, 'reset+');

  overlay.applyFast({ op: 'ready', streamId: 's', contentDelta: '!' }, 105);
  assert.equal(overlay.get('s')?.content, 'reset+!');
  overlay.applyFast({ op: 'delta', streamId: 's', contentDelta: 'late' }, 106);
  overlay.applyFast({ op: 'ready', streamId: 's' }, 106);
  assert.equal(overlay.get('s')?.content, 'reset+!', 'ready is terminal for delta and duplicate ready');
  assert.deepEqual(overlay.activeStreams(), []);
  overlay.applyFast({ op: 'clear_all' }, 107);
  assert.equal(state.streams.size, 0);
  assert.equal(state.streamChunks.size, 0);
  assert.equal(state.diagramChunks.size, 0);
});

test('combined content growth is bounded and malformed moveComponent rects fail closed without geometry change', () => {
  const overlay = new OverlaySurfaceManager();
  overlay.applyFast({ op: 'begin', streamId: 'big', rect: RECT, kind: 'text', content: 'x'.repeat(OVERLAY_MAX_CONTENT_CHARS - 1) }, 100);
  overlay.applyFast({ op: 'delta', streamId: 'big', contentDelta: 'x' }, 101);
  overlay.applyFast({ op: 'delta', streamId: 'big', contentDelta: 'overflow' }, 102);
  assert.equal(overlay.get('big')?.content.length, OVERLAY_MAX_CONTENT_CHARS);

  overlay.applyFast(upsert('move', 'orig'), 200);
  const before = overlay.get('move')!;
  assert.equal(overlay.moveComponent('move', 1, 1, { x: 0, y: 0, width: Number.NaN, height: 1 }), undefined);
  assert.deepEqual(overlay.get('move')?.rect, before.rect);
  assert.equal(overlay.moveComponent('move', 1, 1)?.rect.width, before.rect.width);
});

test('the universal four MCP primitives stay unchanged', () => {
  assert.deepEqual([...UNIVERSAL_MCP_TOOL_NAMES], [
    'inframe.observe', 'inframe.paint', 'inframe.act', 'inframe.recall',
  ]);
});
