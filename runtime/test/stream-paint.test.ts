import assert from 'node:assert/strict';
import test from 'node:test';
import { StreamPaintCoordinator } from '../src/stream-paint.js';
import type { PaintOp } from '../src/types.js';

const op = (id: string, content: string): PaintOp => ({
  op: 'upsert',
  id,
  rect: { x: 0, y: 0, width: 40, height: 20 },
  kind: 'callout',
  content,
});

test('first delta is handed off synchronously and ready closes the stream', () => {
  const coordinator = new StreamPaintCoordinator();
  assert.deepEqual(coordinator.handle({ streamId: 's1', phase: 'begin', tsMs: 10 }), {
    phase: 'begin',
    applied: [],
    active: true,
  });
  const delta = coordinator.handle({ streamId: 's1', phase: 'delta', op: op('a', '解'), tsMs: 11 });
  assert.deepEqual(delta.applied, [op('a', '解')], 'delta must be immediately paint-able');
  assert.equal(delta.active, true);
  assert.deepEqual(coordinator.handle({ streamId: 's1', phase: 'ready', tsMs: 12 }), {
    phase: 'ready',
    applied: [],
    active: false,
  });
  assert.deepEqual(coordinator.activeStreams(), []);
});

test('input.nack cancels open streams and later deltas fail closed', () => {
  const coordinator = new StreamPaintCoordinator();
  coordinator.handle({ streamId: 's1', phase: 'begin' });
  coordinator.handle({ streamId: 's2', phase: 'begin' });
  const cancelled = coordinator.cancelAll('physical_pointer_takeover');
  assert.equal(cancelled.length, 2);
  assert.ok(cancelled.every((result) => result.phase === 'cancelled' && !result.active));
  assert.deepEqual(coordinator.activeStreams(), []);
  const late = coordinator.handle({ streamId: 's1', phase: 'delta', op: op('a', 'late') });
  assert.equal(late.reason, 'STREAM_NOT_OPEN');
  assert.deepEqual(late.applied, []);
});

test('cancelled with an upsert emits its removal', () => {
  const coordinator = new StreamPaintCoordinator();
  coordinator.handle({ streamId: 's1', phase: 'begin' });
  const result = coordinator.handle({ streamId: 's1', phase: 'cancelled', op: op('a', 'x') });
  assert.deepEqual(result.applied, [{ op: 'remove', id: 'a' }]);
});
