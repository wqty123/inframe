import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TransformInterlayerSession,
  projectTransformContent,
  transformSkeletonLabel,
} from '../src/index.js';
import { SpatialSnapshotStore } from '../src/spatial-patch.js';
import type { OverlayObjectSnapshot } from '../src/spatial-patch.js';
import type { Rect } from '../src/types.js';

const BOUNDS: Rect = { x: 10, y: 20, width: 300, height: 120 };
const TARGET = { elementId: 'element:alpha', bounds: BOUNDS, sourceHwnd: 77 } as const;

/** Independent reference: Array.from splits content into the same code points. */
function codePointOracle(content: string, complexity: number): string {
  if (content.length === 0 || complexity <= 0) return '';
  if (complexity >= 1) return content;
  const codePoints = Array.from(content);
  return codePoints.slice(0, Math.round(codePoints.length * complexity)).join('');
}

function displayValue(content: string, complexity: number): string {
  const projected = codePointOracle(content, complexity);
  return projected.length > 0 ? projected : transformSkeletonLabel();
}

test('100 streaming chunks never flood a maxSnapshots:32 store; originalVersion survives and rollback restores the exact object', () => {
  const original: OverlayObjectSnapshot = {
    elementId: 'element:alpha',
    bounds: BOUNDS,
    kind: 'text',
    payload: { original: true },
  };
  const neighbour: OverlayObjectSnapshot = {
    elementId: 'element:beta',
    bounds: { x: 0, y: 0, width: 5, height: 5 },
    kind: 'text',
  };
  const store = new SpatialSnapshotStore([original, neighbour], { maxSnapshots: 32 });
  const session = new TransformInterlayerSession({ target: TARGET, store });
  assert.equal(store.isPinned(session.originalVersion), true);
  assert.deepEqual(store.pinnedVersions, [0]);

  session.enter();
  assert.equal(store.version, 1);
  const committedAtEnter = store.version;
  let expected = '';
  for (let i = 0; i < 100; i++) {
    const part = i % 3 === 0 ? '😀' : '中' + i + ';';
    expected += part;
    const ops = session.pushChunk(part);
    assert.equal(ops.length, 1);
    assert.equal(session.phase, 'streaming');
  }
  assert.equal(session.chunkCount, 100);
  assert.equal(session.content, expected);
  assert.equal(store.version, committedAtEnter, 'streaming chunks must not commit one CoW snapshot each');
  assert.equal(store.retainedVersions.length, 2);
  assert.ok(store.retainedVersions.length <= store.maxSnapshots);
  assert.ok(store.compressionStats.nodes <= store.maxSnapshots);
  assert.equal(store.hasVersion(session.originalVersion), true);
  assert.equal(store.snapshotAt(0)?.objects[0], original);
  assert.equal(session.snapshotPayload?.phase, 'skeleton', 'the committed payload is the last lifecycle boundary');

  assert.equal(session.ready()[0]?.op, 'ready');
  assert.equal(store.version, 2);
  assert.equal(session.snapshotPayload?.phase, 'ready');
  assert.equal(session.snapshotPayload?.chunkCount, 100);
  assert.equal(session.snapshotPayload?.content, expected);
  assert.ok(store.retainedVersions.length <= store.maxSnapshots);

  assert.equal(session.rollback()[0]?.op, 'remove');
  assert.equal(store.version, 0);
  assert.equal(store.getObject('element:alpha'), original);
  assert.deepEqual(store.getObject('element:alpha')?.payload, { original: true });
  assert.equal(store.getObject('element:beta'), neighbour);

  // A second pass rolls back directly from streaming, after another 100 chunks.
  session.enter();
  for (let i = 0; i < 100; i++) session.pushChunk('x');
  assert.equal(store.version, 3);
  assert.equal(store.retainedVersions.includes(0), true);
  assert.equal(session.rollback()[0]?.op, 'remove');
  assert.equal(store.version, 0);
  assert.equal(store.getObject('element:alpha'), original);

  // Re-enter resets the incremental code-point index along with the content buffer.
  session.enter();
  session.pushChunk('😀x');
  session.adjustComplexity(0.5);
  assert.equal(session.content, '😀x');
  assert.equal(session.projectedContent, '😀');
});

test('snapshotEveryNChunks commits only at the configured cadence and ready always commits the final state', () => {
  assert.equal(new TransformInterlayerSession({ target: TARGET }).snapshotEveryNChunks, undefined);
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => new TransformInterlayerSession({ target: TARGET, snapshotEveryNChunks: bad }),
      /snapshotEveryNChunks must be a positive integer/,
    );
  }
  const session = new TransformInterlayerSession({
    target: TARGET,
    snapshotEveryNChunks: 5,
    storeOptions: { maxSnapshots: 32 },
  });
  assert.equal(session.snapshotEveryNChunks, 5);
  session.enter();
  assert.equal(session.store.version, 1);
  const parts: string[] = [];
  for (let i = 1; i <= 4; i++) {
    parts.push('a');
    session.pushChunk('a');
    assert.equal(session.store.version, 1);
  }
  parts.push('b');
  session.pushChunk('b'); // chunk 5 -> cadence commit
  assert.equal(session.store.version, 2);
  assert.equal(session.snapshotPayload?.phase, 'streaming');
  assert.equal(session.snapshotPayload?.chunkCount, 5);
  assert.equal(session.snapshotPayload?.content, parts.join(''));
  for (let i = 6; i <= 9; i++) {
    parts.push('c');
    session.pushChunk('c');
    assert.equal(session.store.version, 2);
  }
  parts.push('d');
  session.pushChunk('d'); // chunk 10 -> cadence commit
  assert.equal(session.store.version, 3);
  assert.equal(session.snapshotPayload?.chunkCount, 10);
  parts.push('e');
  session.pushChunk('e'); // chunk 11 -> in memory only
  assert.equal(session.store.version, 3);
  session.ready();
  assert.equal(session.store.version, 4);
  assert.equal(session.snapshotPayload?.phase, 'ready');
  assert.equal(session.snapshotPayload?.chunkCount, 11);
  assert.equal(session.snapshotPayload?.content, parts.join(''));
  assert.ok(session.store.retainedVersions.length <= 32);

  // snapshotEveryNChunks: 1 restores the old commit-per-chunk cadence exactly.
  const every = new TransformInterlayerSession({ target: TARGET, snapshotEveryNChunks: 1 });
  every.enter();
  every.pushChunk('x');
  assert.equal(every.store.version, 2);
  every.pushChunk('y');
  assert.equal(every.store.version, 3);
});

test('inline chunk-sourced complexity/locale changes still commit an explicit semantic boundary', () => {
  const session = new TransformInterlayerSession({ target: TARGET, storeOptions: { maxSnapshots: 32 } });
  session.enter();
  assert.equal(session.store.version, 1);
  session.pushChunk('abcdef');
  assert.equal(session.store.version, 1, 'plain text chunk stays in memory');
  session.pushChunk({ text: 'gh', complexity: 0.5 });
  assert.equal(session.store.version, 2);
  assert.equal(session.snapshotPayload?.chunkCount, 2);
  assert.equal(session.snapshotPayload?.complexity, 0.5);
  assert.equal(session.snapshotPayload?.projectedContent, 'abcd');
  session.pushChunk('ij');
  assert.equal(session.store.version, 2, 'plain text chunk stays in memory');
  session.pushChunk({ text: 'k', remapLocale: 'fr-fr' });
  assert.equal(session.store.version, 3);
  assert.equal(session.snapshotPayload?.remapLocale, 'fr-FR');
  assert.equal(session.snapshotPayload?.chunkCount, 4);
});


test('emoji/CJK complexity slices match the Array.from oracle at 101 steps, including a surrogate pair split across chunks', () => {
  const content = 'A😀中𠮷b👩‍👩‍👧‍👦𠮷CJK終';
  assert.ok(Array.from(content).length < content.length, 'fixture must contain surrogate pairs');
  const pieces = ['A', '\uD83D', '\uDE00中', '\uD842\uDFB7', 'b', '👩‍👩‍👧‍👦', '𠮷', 'CJK終'];
  assert.equal(pieces.join(''), content);
  const session = new TransformInterlayerSession({ target: TARGET });
  session.enter();
  for (const piece of pieces) session.pushChunk(piece);
  assert.equal(session.content, content);
  assert.equal(session.chunkCount, pieces.length);

  for (let step = 0; step <= 100; step++) {
    const complexity = step / 100;
    const ops = session.adjustComplexity(complexity);
    assert.equal(
      session.projectedContent,
      displayValue(content, complexity),
      'projected prefix differs at complexity ' + complexity,
    );
    assert.equal(ops.length, 1);
    const op = ops[0]!;
    if (op.op === 'delta') assert.equal(op.content, session.projectedContent);
    assert.equal(projectTransformContent(content, complexity), codePointOracle(content, complexity));
  }

  for (const complexity of [0, 0.001, 0.01, 0.1, 0.25, 1 / 3, 0.5, 0.75, 0.9, 0.99, 0.999, 1]) {
    const ops = session.adjustComplexity(complexity);
    assert.equal(session.projectedContent, displayValue(content, complexity));
    assert.equal(ops.length, 1);
    const op = ops[0]!;
    assert.equal(op.op, 'delta');
    if (op.op === 'delta') assert.equal(op.content, session.projectedContent);
  }
  // Code-point boundaries never emit a lone surrogate half.
  for (const complexity of [0.01, 0.1, 1 / 3, 0.5, 0.75, 0.99]) {
    const projected = projectTransformContent(content, complexity);
    assert.equal(projected, Array.from(projected).join(''));
    for (let i = 0; i < projected.length; i++) {
      const unit = projected.charCodeAt(i);
      if (unit >= 0xd800 && unit <= 0xdbff) {
        const next = projected.charCodeAt(i + 1);
        assert.ok(next >= 0xdc00 && next <= 0xdfff, 'high surrogate must be followed by its low half');
        i += 1;
      }
    }
  }
});

test('SpatialSnapshotStore.pin protects an old delta version from bounded GC and unpin releases it', () => {
  const original: OverlayObjectSnapshot = { elementId: 'element:alpha', bounds: BOUNDS, kind: 'text', payload: { rev: 0 } };
  const store = new SpatialSnapshotStore([original], { maxSnapshots: 3, checkpointInterval: 100 });
  assert.deepEqual(store.pinnedVersions, []);
  assert.equal(store.isPinned(0), false);
  assert.equal(store.pin(999), false);
  assert.equal(store.unpin(999), false);
  store.commit([{ ...original, payload: { rev: 1 } }]);
  store.commit([{ ...original, payload: { rev: 2 } }]);
  assert.deepEqual(store.retainedVersions, [0, 1, 2]);
  assert.equal(store.pin(1), true);
  assert.equal(store.pin(1), true, 'pin is idempotent');
  assert.equal(store.isPinned(1), true);
  assert.deepEqual(store.pinnedVersions, [1]);
  store.commit([{ ...original, payload: { rev: 3 } }]);
  store.commit([{ ...original, payload: { rev: 4 } }]);
  store.commit([{ ...original, payload: { rev: 5 } }]);
  assert.equal(store.hasVersion(1), true, 'pinned version must outlive the bounded window');
  assert.equal(store.hasVersion(0), false);
  assert.deepEqual(store.snapshotAt(1)?.objects[0]?.payload, { rev: 1 });
  assert.deepEqual(store.retainedVersions.filter((v) => v !== 1), [3, 4, 5]);
  assert.equal(store.unpin(1), true);
  assert.equal(store.unpin(1), false);
  assert.equal(store.hasVersion(1), true, 'unpin waits for the next GC pass');
  store.gc();
  assert.equal(store.hasVersion(1), false);
  assert.deepEqual(store.retainedVersions, [3, 4, 5]);

  // Default unpinned bounded behaviour is unchanged.
  const plain = new SpatialSnapshotStore([original], { maxSnapshots: 3, checkpointInterval: 100 });
  for (let rev = 1; rev <= 5; rev++) plain.commit([{ ...original, payload: { rev } }]);
  assert.deepEqual(plain.retainedVersions, [3, 4, 5]);
  assert.deepEqual(plain.pinnedVersions, []);
});

