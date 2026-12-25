import assert from 'node:assert/strict';
import test from 'node:test';
import { OverlaySurfaceManager } from '../src/overlay.js';
import type { PaintOp } from '../src/types.js';

const rect = { x: 10, y: 10, width: 40, height: 20 };
const upsert = (id: string, content: string, ttlMs?: number): PaintOp => ({
  op: 'upsert', id, rect, kind: 'callout', content,
  ...(ttlMs !== undefined ? { ttlMs } : {}),
});

type OverlayInternals = {
  layers: Map<string, unknown>;
  streamChunks: Map<string, string[]>;
  diagramChunks: Map<string, string[]>;
  nextExpiryTs: number;
};

function internals(overlay: OverlaySurfaceManager): OverlayInternals {
  return overlay as unknown as OverlayInternals;
}

test('overlay buffers 2,000 streaming deltas with 50 non-TTL residents and skips eviction scans', () => {
  const overlay = new OverlaySurfaceManager();
  const state = internals(overlay);
  for (let i = 0; i < 50; i += 1) overlay.applyFast(upsert(`resident-${i}`, `r${i}`), 100);
  overlay.applyFast({ op: 'begin', streamId: 'stream:long', rect, kind: 'text', content: '' }, 100);
  assert.equal(state.nextExpiryTs, Infinity);

  // Count any walk over the layer map. All 50 residents have no TTL, so every
  // delta must short-circuit evictExpired instead of scanning them again.
  let scans = 0;
  const entries = state.layers.entries;
  Object.defineProperty(state.layers, 'entries', {
    configurable: true,
    value: () => { scans += 1; return entries.call(state.layers); },
  });

  const tokens = Array.from({ length: 2_000 }, (_, i) => `<${i}>`);
  for (let i = 0; i < tokens.length; i += 1) {
    overlay.applyFast({ op: 'delta', streamId: 'stream:long', contentDelta: tokens[i]! }, 101 + i);
  }

  assert.equal(scans, 0);
  assert.equal(state.streamChunks.get('stream:long')?.length, 2_000);
  Object.defineProperty(state.layers, 'entries', { configurable: true, value: entries });

  const expected = tokens.join('');
  assert.equal(overlay.get('stream:long')?.content, expected);
  assert.equal(state.streamChunks.has('stream:long'), false);
  const active = overlay.listActive(10_000);
  assert.equal(active.length, 51);
  assert.equal(active.filter((layer) => layer.id.startsWith('resident-')).length, 50);
  assert.equal(active.find((layer) => layer.id === 'stream:long')?.content, expected);
  assert.equal(state.nextExpiryTs, Infinity);
});

test('overlay lazily joins content and diagram chunks and clears them on overwrite/move', () => {
  const overlay = new OverlaySurfaceManager();
  const state = internals(overlay);
  overlay.applyFast({ op: 'begin', streamId: 's1', rect, kind: 'diagram', content: 'a', diagram: { format: 'mermaid', content: 'A' } }, 100);
  overlay.applyFast({ op: 'delta', streamId: 's1', contentDelta: 'b', diagram: { format: 'mermaid', contentDelta: 'B' } }, 110);
  overlay.applyFast({ op: 'delta', streamId: 's1', contentDelta: 'c', diagram: { format: 'mermaid', contentDelta: 'C' } }, 120);

  // Deltas stay buffered until a reader (or ready) asks for the joined value.
  assert.deepEqual(state.streamChunks.get('s1'), ['b', 'c']);
  assert.deepEqual(state.diagramChunks.get('s1'), ['B', 'C']);
  assert.equal(overlay.get('s1')?.content, 'abc');
  assert.equal(overlay.get('s1')?.diagram?.content, 'ABC');
  assert.equal(state.streamChunks.has('s1'), false);
  assert.equal(state.diagramChunks.has('s1'), false);

  // More deltas after a join continue from the materialized text without double-joining.
  overlay.applyFast({ op: 'delta', streamId: 's1', contentDelta: 'd', diagram: { format: 'mermaid', contentDelta: 'D' } }, 130);
  assert.equal(overlay.get('s1')?.content, 'abcd');
  assert.equal(overlay.get('s1')?.diagram?.content, 'ABCD');
  assert.equal(overlay.get('s1')?.content, 'abcd');

  // A geometry move must join pending chunks first, then clear both buffers.
  overlay.applyFast({ op: 'delta', streamId: 's1', contentDelta: 'e', diagram: { format: 'mermaid', contentDelta: 'E' } }, 140);
  const moved = overlay.moveComponent('s1', 5, 6);
  assert.equal(moved?.content, 'abcde');
  assert.equal(moved?.diagram?.content, 'ABCDE');
  assert.deepEqual(moved?.rect, { x: 15, y: 16, width: 40, height: 20 });
  assert.equal(state.streamChunks.has('s1'), false);
  assert.equal(state.diagramChunks.has('s1'), false);
  overlay.applyFast({ op: 'delta', streamId: 's1', contentDelta: 'f', diagram: { format: 'mermaid', contentDelta: 'F' } }, 150);
  assert.equal(overlay.get('s1')?.content, 'abcdef');
  assert.equal(overlay.get('s1')?.diagram?.content, 'ABCDEF');

  // Full content/diagram overwrites discard every stale pending chunk for that field.
  overlay.applyFast({ op: 'delta', streamId: 's1', contentDelta: 'STALE', diagram: { format: 'mermaid', contentDelta: 'STALE' } }, 160);
  overlay.applyFast({
    op: 'delta', streamId: 's1', content: 'new', contentDelta: '!',
    diagram: { format: 'mermaid', content: 'X', contentDelta: 'Y' },
  }, 170);
  assert.equal(overlay.get('s1')?.content, 'new!');
  assert.equal(overlay.get('s1')?.diagram?.content, 'XY');
  overlay.applyFast({ op: 'delta', streamId: 's1', contentDelta: '?', diagram: { format: 'mermaid', contentDelta: '?' } }, 180);
  assert.equal(overlay.get('s1')?.content, 'new!?');
  assert.equal(overlay.get('s1')?.diagram?.content, 'XY?');

  // A full upsert also clears whatever was pending before replacing the layer.
  overlay.applyFast({ op: 'delta', streamId: 's1', contentDelta: 'PENDING', diagram: { format: 'mermaid', contentDelta: 'PENDING' } }, 190);
  overlay.applyFast(upsert('s1', 'reset'), 200);
  assert.equal(state.streamChunks.has('s1'), false);
  assert.equal(state.diagramChunks.has('s1'), false);
  overlay.applyFast({ op: 'delta', streamId: 's1', contentDelta: '+', diagram: { format: 'mermaid', contentDelta: '+' } }, 210);
  assert.equal(overlay.get('s1')?.content, 'reset+');
  assert.equal(overlay.get('s1')?.diagram?.content, '+');
});

test('ready joins buffered chunks once and finalizes them', () => {
  const overlay = new OverlaySurfaceManager();
  const state = internals(overlay);
  overlay.applyFast({ op: 'begin', streamId: 'done', rect, kind: 'text', content: 'a' }, 100);
  overlay.applyFast({ op: 'delta', streamId: 'done', contentDelta: 'b' }, 110);
  overlay.applyFast({ op: 'delta', streamId: 'done', contentDelta: 'c', diagram: { format: 'mermaid', contentDelta: 'd' } }, 120);
  overlay.applyFast({ op: 'delta', streamId: 'done', diagram: { format: 'mermaid', contentDelta: 'e' } }, 130);
  overlay.applyFast({ op: 'ready', streamId: 'done', contentDelta: '!', diagram: { format: 'mermaid', contentDelta: '!' } } as unknown as PaintOp, 140);
  assert.equal(state.streamChunks.has('done'), false);
  assert.equal(state.diagramChunks.has('done'), false);
  assert.equal(overlay.get('done')?.content, 'abc!');
  assert.equal(overlay.get('done')?.diagram?.content, 'de!');
  // Ready is terminal for further deltas.
  overlay.applyFast({ op: 'delta', streamId: 'done', contentDelta: 'late' }, 150);
  assert.equal(overlay.get('done')?.content, 'abc!');
});

test('remove, cancelled and clear_all drop pending chunk buffers', () => {
  const overlay = new OverlaySurfaceManager();
  const state = internals(overlay);
  overlay.applyFast({ op: 'begin', streamId: 'r', rect, kind: 'text', content: 'a', diagram: { format: 'mermaid', content: 'A' } }, 100);
  overlay.applyFast({ op: 'delta', streamId: 'r', contentDelta: 'b', diagram: { format: 'mermaid', contentDelta: 'B' } }, 110);
  overlay.applyFast({ op: 'remove', id: 'r' }, 120);
  assert.equal(state.streamChunks.has('r'), false);
  assert.equal(state.diagramChunks.has('r'), false);
  assert.equal(overlay.get('r'), undefined);

  overlay.applyFast({ op: 'begin', streamId: 'c', rect, kind: 'text', content: 'a', diagram: { format: 'mermaid', content: 'A' } }, 200);
  overlay.applyFast({ op: 'delta', streamId: 'c', contentDelta: 'b', diagram: { format: 'mermaid', contentDelta: 'B' } }, 210);
  assert.deepEqual(overlay.activeStreams(), ['c']);
  overlay.applyFast({ op: 'cancelled', streamId: 'c' }, 220);
  assert.equal(state.streamChunks.has('c'), false);
  assert.equal(state.diagramChunks.has('c'), false);
  assert.equal(overlay.activeStreams().length, 0);
  assert.equal(overlay.get('c'), undefined);

  overlay.applyFast({ op: 'begin', streamId: 'k', rect, kind: 'text', content: 'a' }, 300);
  overlay.applyFast({ op: 'delta', streamId: 'k', contentDelta: 'b' }, 310);
  overlay.applyFast({ op: 'clear_all' }, 320);
  assert.equal(state.streamChunks.size, 0);
  assert.equal(state.diagramChunks.size, 0);
  assert.equal(overlay.get('k'), undefined);
  assert.equal(state.nextExpiryTs, Infinity);
});

test('nextExpiryTs short-circuits eviction and evicts exactly at the TTL boundary', () => {
  const overlay = new OverlaySurfaceManager();
  const state = internals(overlay);
  assert.equal(state.nextExpiryTs, Infinity);
  overlay.applyFast(upsert('ttl-late', 'late', 100), 1_000);
  overlay.applyFast(upsert('ttl-early', 'early', 50), 1_000);
  assert.equal(state.nextExpiryTs, 1_050);

  let scans = 0;
  const entries = state.layers.entries;
  Object.defineProperty(state.layers, 'entries', {
    configurable: true,
    value: () => { scans += 1; return entries.call(state.layers); },
  });
  overlay.listActive(1_049);
  assert.equal(scans, 0);
  Object.defineProperty(state.layers, 'entries', { configurable: true, value: entries });
  assert.ok(overlay.get('ttl-early'));
  assert.ok(overlay.get('ttl-late'));

  // At now === createdAt + ttlMs the earlier layer expires; the next deadline
  // becomes the later layer's expiry rather than Infinity.
  assert.equal(overlay.listActive(1_050).length, 1);
  assert.equal(overlay.get('ttl-early'), undefined);
  assert.equal(overlay.get('ttl-late')?.content, 'late');
  assert.equal(state.nextExpiryTs, 1_100);
  overlay.listActive(1_099);
  assert.ok(overlay.get('ttl-late'));
  overlay.listActive(1_100);
  assert.equal(overlay.get('ttl-late'), undefined);
  assert.equal(state.nextExpiryTs, Infinity);
});

test('nextExpiryTs stays accurate across TTL overwrite, earliest removal, and ready-time TTL', () => {
  const overlay = new OverlaySurfaceManager();
  const state = internals(overlay);
  overlay.applyFast(upsert('a', 'a', 100), 1_000);
  overlay.applyFast(upsert('b', 'b', 1_000), 1_000);
  overlay.applyFast(upsert('c', 'c', 500), 1_000);
  assert.equal(state.nextExpiryTs, 1_100);

  // Removing the earliest layer advances the next expiry to the next one.
  overlay.applyFast({ op: 'remove', id: 'a' }, 1_010);
  assert.equal(state.nextExpiryTs, 1_500);
  assert.equal(overlay.listActive(1_100).some((layer) => layer.id === 'b'), true);

  // Replacing a TTL layer with one sans TTL must not leave a phantom deadline.
  overlay.applyFast(upsert('c', 'c2'), 1_020);
  assert.equal(state.nextExpiryTs, 2_000);
  overlay.applyFast(upsert('c', 'c3', 1_000), 1_030);
  assert.equal(state.nextExpiryTs, 2_000);
  overlay.applyFast(upsert('c', 'c4', 10), 1_030);
  assert.equal(state.nextExpiryTs, 1_040);
  overlay.applyFast(upsert('c', 'c5', 1_000), 1_030);
  assert.equal(state.nextExpiryTs, 2_000);

  // TTL freshness for ready starts at the ready timestamp when ttlMs is supplied.
  overlay.applyFast({ op: 'begin', streamId: 'ready-ttl', rect, kind: 'text', content: 'x' }, 2_500);
  overlay.applyFast({ op: 'delta', streamId: 'ready-ttl', contentDelta: 'y' }, 2_600);
  overlay.applyFast({ op: 'ready', streamId: 'ready-ttl', ttlMs: 50 } as unknown as PaintOp, 3_000);
  assert.equal(state.nextExpiryTs, 3_050);
  assert.equal(overlay.listActive(3_049).some((layer) => layer.id === 'ready-ttl'), true);
  assert.equal(overlay.listActive(3_050).some((layer) => layer.id === 'ready-ttl'), false);
});
