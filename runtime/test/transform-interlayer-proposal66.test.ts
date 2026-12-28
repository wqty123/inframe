import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  TRANSFORM_SKELETON_LABEL_CACHE_LIMIT,
  TransformInterlayerSession,
  getTransformSkeletonLabelCacheStats,
  resetTransformSkeletonLabelCacheForTests,
  transformSkeletonLabel,
} from '../src/index.js';
import type { Rect } from '../src/types.js';

const BOUNDS: Rect = { x: 10, y: 20, width: 300, height: 120 };
const TARGET = { elementId: 'element:proposal66-buffer', bounds: BOUNDS, sourceHwnd: 66 } as const;

test('Proposal 66: enter() and rollback() reset every streaming text buffer', () => {
  const session = new TransformInterlayerSession({ target: TARGET });
  assert.equal(session.content, '');
  assert.equal(session.chunkCount, 0);

  session.enter();
  assert.equal(session.content, '');
  assert.equal(session.chunkCount, 0);
  assert.equal(session.snapshotPayload?.content, '');
  assert.equal(session.snapshotPayload?.chunkCount, 0);

  session.pushChunk('alpha');
  session.pushChunk('\uD83D'); // trailing high surrogate leaves pendingHighSurrogate set
  assert.equal(session.content, 'alpha\uD83D');
  assert.equal(session.chunkCount, 2);

  assert.deepEqual(session.rollback().map((op) => op.op), ['remove']);
  assert.equal(session.phase, 'rolled_back');
  assert.equal(session.content, '', 'rollback clears the streaming text buffer like enter()');
  assert.equal(session.chunkCount, 0, 'rollback also resets the streaming chunk count');
  assert.equal(session.projectedContent, '');
  assert.equal(session.snapshotPayload, undefined);

  // Re-entering from rolled_back starts with the same empty state as a fresh enter.
  session.enter();
  assert.equal(session.content, '');
  assert.equal(session.chunkCount, 0);
  session.pushChunk('\uDE00x');
  assert.equal(session.content, '\uDE00x');
  assert.equal(session.chunkCount, 1);
  session.adjustComplexity(0.5);
  assert.equal(session.projectedContent, '\uDE00', 'the code-point index reset left no stale surrogate state');
});

test('Proposal 66: skeleton label cache memoizes canonical locale labels and reports hits', () => {
  resetTransformSkeletonLabelCacheForTests();
  assert.equal(TRANSFORM_SKELETON_LABEL_CACHE_LIMIT, 32);
  assert.deepEqual(getTransformSkeletonLabelCacheStats(), {
    size: 0,
    limit: 32,
    hits: 0,
    misses: 0,
    evictions: 0,
  });

  const first = transformSkeletonLabel('de-de');
  const repeat = transformSkeletonLabel('de-DE');
  assert.equal(first, repeat, 'both spellings canonicalize to the same cache key');
  assert.equal(first, transformSkeletonLabel('de-DE'));

  let stats = getTransformSkeletonLabelCacheStats();
  assert.equal(stats.size, 1);
  assert.equal(stats.limit, 32);
  assert.equal(stats.misses, 1);
  assert.equal(stats.hits, 2);
  assert.equal(stats.evictions, 0);

  // The undefined locale keeps the cheap constant path and never consumes a slot.
  assert.equal(transformSkeletonLabel(undefined), '⋯');
  assert.equal(transformSkeletonLabel(undefined), '⋯');
  stats = getTransformSkeletonLabelCacheStats();
  assert.equal(stats.size, 1);
  assert.equal(stats.hits, 2);
  assert.equal(stats.misses, 1);
});

test('Proposal 66: skeleton label cache is bounded at 32 and evicts the oldest key deterministically', () => {
  resetTransformSkeletonLabelCacheForTests();
  const locales = Array.from(
    { length: TRANSFORM_SKELETON_LABEL_CACHE_LIMIT },
    (_, index) => 'en-x-p66-' + index,
  );
  for (const locale of locales) transformSkeletonLabel(locale);

  let stats = getTransformSkeletonLabelCacheStats();
  assert.equal(stats.size, 32);
  assert.equal(stats.misses, 32);
  assert.equal(stats.hits, 0);
  assert.equal(stats.evictions, 0);

  // A hit does not reorder the Map, so the oldest inserted key stays deterministic.
  assert.equal(transformSkeletonLabel(locales[0]!), transformSkeletonLabel(locales[0]!));
  stats = getTransformSkeletonLabelCacheStats();
  assert.equal(stats.hits, 2);
  assert.equal(stats.size, 32);
  assert.equal(stats.evictions, 0);

  const overflow = 'en-x-p66-32';
  transformSkeletonLabel(overflow);
  stats = getTransformSkeletonLabelCacheStats();
  assert.equal(stats.size, 32, 'the 33rd distinct locale must not grow the Map past 32 entries');
  assert.equal(stats.misses, 33);
  assert.equal(stats.evictions, 1);

  // The oldest key was evicted; the 33rd (newest) key is still a hit.
  transformSkeletonLabel(locales[0]!);
  stats = getTransformSkeletonLabelCacheStats();
  assert.equal(stats.misses, 34);
  assert.equal(stats.evictions, 2);
  assert.equal(stats.size, 32);
  transformSkeletonLabel(overflow);
  stats = getTransformSkeletonLabelCacheStats();
  assert.equal(stats.hits, 3);
  assert.equal(stats.evictions, 2);

  // Continuous overflow can never exceed the bound.
  for (let index = 0; index < 100; index += 1) {
    transformSkeletonLabel('en-x-p66-overflow-' + index);
    assert.ok(getTransformSkeletonLabelCacheStats().size <= TRANSFORM_SKELETON_LABEL_CACHE_LIMIT);
  }
  stats = getTransformSkeletonLabelCacheStats();
  assert.equal(stats.size, 32);
  assert.equal(stats.evictions, stats.misses - 32);
});

test('Proposal 66: enter() and rollback() both delegate buffer clearing to resetBuffer()', () => {
  const source = readFileSync(
    fileURLToPath(new URL('../../src/transform-interlayer.ts', import.meta.url)),
    'utf8',
  );
  assert.match(source, /private resetBuffer\(\): void \{/);
  assert.equal(
    (source.match(/this\.resetBuffer\(\);/g) ?? []).length,
    2,
    'enter() and rollback() are the two call sites sharing resetBuffer()',
  );
});
