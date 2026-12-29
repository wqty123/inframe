import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TRANSFORM_INTERLAYER_MAX_CONTENT_CHARS,
  TRANSFORM_SKELETON_LABEL_CACHE_LIMIT,
  TransformInterlayerSession,
  UNIVERSAL_MCP_TOOL_NAMES,
  getTransformSkeletonLabelCacheStats,
  resetTransformSkeletonLabelCacheForTests,
  transformSkeletonLabel,
} from '../src/index.js';
import type { Rect } from '../src/index.js';

const BOUNDS: Rect = { x: 10, y: 20, width: 300, height: 120 };
const TARGET = { elementId: 'element:stream-edge', bounds: BOUNDS, sourceHwnd: 71 } as const;

test('repeated terminal lifecycle calls fail closed without changing buffers or snapshot state', () => {
  const session = new TransformInterlayerSession({ target: TARGET });
  session.enter();
  session.pushChunk('hello');
  const ready = session.ready();
  assert.equal(ready[0]?.op, 'ready');
  assert.equal(session.phase, 'ready');
  const readySnapshot = JSON.stringify(session.snapshotPayload);
  const versionReady = session.store.version;
  assert.throws(() => session.pushChunk('late'), /not streaming/);
  assert.throws(() => session.ready(), /cannot be readied/);
  assert.equal(session.content, 'hello');
  assert.equal(session.chunkCount, 1);
  assert.equal(JSON.stringify(session.snapshotPayload), readySnapshot);
  assert.equal(session.store.version, versionReady);

  // rollback from ready is the supported terminal action; repeated rollback is a no-op.
  assert.deepEqual(session.rollback().map((op) => op.op), ['remove']);
  assert.equal(session.phase, 'rolled_back');
  assert.equal(session.content, '');
  assert.equal(session.chunkCount, 0);
  assert.equal(session.snapshotPayload, undefined);
  assert.deepEqual(session.rollback(), []);
  assert.throws(() => session.pushChunk('late'), /not streaming/);
  assert.throws(() => session.ready(), /cannot be readied from rolled_back/);
  assert.equal(session.phase, 'rolled_back');
  assert.equal(session.content, '');

  // A fresh enter from rolled_back resets any prior pending-surrogate state.
  session.enter();
  session.pushChunk('\uD83D');
  session.rollback();
  assert.equal(session.content, '');
  session.enter();
  session.pushChunk('ok');
  assert.equal(session.content, 'ok');
});

test('empty, conflicting, malformed or overlong chunks fail closed before mutating the buffer', () => {
  const session = new TransformInterlayerSession({ target: TARGET, complexity: 0.5 });
  session.enter();
  const snapshotAtEnter = JSON.stringify(session.snapshotPayload);
  assert.throws(() => session.pushChunk(''), /must carry/);
  assert.throws(() => session.pushChunk({ contentDelta: '' }), /must carry/);
  assert.throws(() => session.pushChunk(null as unknown as string), TypeError);
  assert.throws(() => session.pushChunk(3 as unknown as string), TypeError);
  assert.throws(() => session.pushChunk([] as unknown as string), TypeError);
  assert.throws(() => session.pushChunk({ contentDelta: 7 as unknown as string }), TypeError);
  assert.throws(() => session.pushChunk({ contentDelta: 'a', text: 'b' }), /disagree/);
  assert.equal(session.phase, 'skeleton');
  assert.equal(session.content, '');
  assert.equal(session.chunkCount, 0);
  assert.equal(JSON.stringify(session.snapshotPayload), snapshotAtEnter);

  session.pushChunk('abc');
  const beforeLimit = JSON.stringify(session.snapshotPayload);
  assert.throws(() => session.pushChunk('x'.repeat(TRANSFORM_INTERLAYER_MAX_CONTENT_CHARS)), RangeError);
  assert.equal(session.content, 'abc');
  assert.equal(session.chunkCount, 1);
  assert.equal(session.phase, 'streaming');
  assert.equal(JSON.stringify(session.snapshotPayload), beforeLimit);
  session.pushChunk('d');
  assert.equal(session.content, 'abcd');

  // Exact boundary succeeds; one more code unit is rejected without partial append.
  const boundary = new TransformInterlayerSession({ target: TARGET });
  boundary.enter();
  boundary.pushChunk('x'.repeat(TRANSFORM_INTERLAYER_MAX_CONTENT_CHARS));
  assert.equal(boundary.content.length, TRANSFORM_INTERLAYER_MAX_CONTENT_CHARS);
  assert.throws(() => boundary.pushChunk('y'), RangeError);
  assert.equal(boundary.content.length, TRANSFORM_INTERLAYER_MAX_CONTENT_CHARS);
});

test('malformed inline complexity/locale never half-applies; valid controls still apply', () => {
  const session = new TransformInterlayerSession({ target: TARGET, complexity: 1 });
  session.enter();
  assert.throws(() => session.pushChunk({ text: 'a', complexity: 0.5, remapLocale: 'not a locale' }), RangeError);
  assert.equal(session.complexity, 1, 'complexity must not be applied when another control is invalid');
  assert.equal(session.remapLocale, undefined);
  assert.equal(session.content, '');
  assert.equal(session.chunkCount, 0);
  assert.equal(session.phase, 'skeleton');

  assert.throws(() => session.pushChunk({ text: 'a', complexity: Number.NaN }), RangeError);
  assert.throws(() => session.pushChunk({ text: 'a', complexity: 2 }), RangeError);
  assert.throws(() => session.pushChunk({ remapLocale: '' }), RangeError);
  assert.equal(session.content, '');
  assert.equal(session.complexity, 1);
  assert.equal(session.phase, 'skeleton');

  const ok = session.pushChunk({ text: 'a', complexity: 0.5, remapLocale: 'de-de' });
  assert.equal(ok[0]?.op, 'delta');
  assert.equal(session.complexity, 0.5);
  assert.equal(session.remapLocale, 'de-DE');
  assert.equal(session.content, 'a');
  assert.equal(session.phase, 'streaming');
});

test('non-finite or throwing clocks fail closed at enter/rollback and never leak NaN into snapshots', () => {
  const nanClock = new TransformInterlayerSession({ target: TARGET, now: () => Number.NaN });
  assert.throws(() => nanClock.enter(), /non-finite/);
  assert.equal(nanClock.phase, 'idle');
  assert.equal(nanClock.content, '');
  assert.equal(nanClock.snapshotPayload, undefined);
  assert.equal(nanClock.lastEnterMs, 0);

  const throwingClock = new TransformInterlayerSession({ target: TARGET, now: () => { throw new Error('clock down'); } });
  assert.throws(() => throwingClock.enter(), /non-finite/);
  assert.equal(throwingClock.phase, 'idle');

  let now = 100;
  const session = new TransformInterlayerSession({ target: TARGET, now: () => now });
  session.enter();
  session.pushChunk('alpha');
  const versionBefore = session.store.version;
  now = Number.NaN;
  assert.throws(() => session.rollback(), /non-finite/);
  assert.equal(session.phase, 'streaming');
  assert.equal(session.content, 'alpha');
  assert.equal(session.store.version, versionBefore);

  // A non-finite clock during a semantic commit falls back to the last finite value.
  const beforeCommit = session.snapshotPayload?.updatedAtMs;
  now = Number.NaN;
  session.pushChunk({ complexity: 0.25 });
  const payload = session.snapshotPayload;
  assert.ok(payload !== undefined);
  assert.equal(Number.isFinite(payload.updatedAtMs), true);
  assert.equal(payload.updatedAtMs, beforeCommit);
  assert.equal(Number.isFinite(session.lastEnterMs), true);
  now = 200;
  assert.equal(session.rollback()[0]?.op, 'remove');
  assert.equal(Number.isFinite(session.lastRollbackMs), true);
});

test('skeleton label cache key canonicalization is bounded and malformed locales do not pollute it', () => {
  resetTransformSkeletonLabelCacheForTests();
  const initial = getTransformSkeletonLabelCacheStats();
  assert.throws(() => transformSkeletonLabel('not a locale'), RangeError);
  assert.throws(() => transformSkeletonLabel('en-x-' + 'a'.repeat(100)), RangeError);
  assert.throws(() => transformSkeletonLabel(''), RangeError);

  const afterInvalid = getTransformSkeletonLabelCacheStats();
  assert.equal(afterInvalid.size, initial.size);
  assert.equal(afterInvalid.misses, initial.misses);
  assert.equal(afterInvalid.hits, initial.hits);
  assert.equal(afterInvalid.evictions, initial.evictions);

  const first = transformSkeletonLabel('de-de');
  assert.equal(transformSkeletonLabel('de-DE'), first);
  assert.equal(transformSkeletonLabel('  de-DE  '), first, 'key normalization trims and canonicalizes');
  assert.equal(getTransformSkeletonLabelCacheStats().size, 1);

  const originalSetTimeout = globalThis.setTimeout;
  let timers = 0;
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => { timers += 1; return originalSetTimeout(...args); }) as typeof setTimeout;
  try {
    for (let i = 0; i < TRANSFORM_SKELETON_LABEL_CACHE_LIMIT; i += 1) transformSkeletonLabel('en-x-edge-' + i);
    assert.ok(getTransformSkeletonLabelCacheStats().size <= TRANSFORM_SKELETON_LABEL_CACHE_LIMIT);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
  assert.equal(timers, 0, 'skeleton label cache paths schedule no timers');
  resetTransformSkeletonLabelCacheForTests();
});

test('top-level MCP surface remains the four universal primitives', () => {
  assert.deepEqual([...UNIVERSAL_MCP_TOOL_NAMES], [
    'inframe.observe', 'inframe.paint', 'inframe.act', 'inframe.recall',
  ]);
});
