import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  TRANSFORM_INTERLAYER_PROTOCOL_VERSION,
  TRANSFORM_INTERLAYER_ROLLBACK_BUDGET_MS,
  TRANSFORM_INTERLAYER_SKELETON_BUDGET_MS,
  TransformInterlayerSession,
  createTransformInterlayerSession,
  normalizeTransformComplexity,
  normalizeTransformRemapLocale,
  projectTransformContent,
  transformSkeletonLabel,
} from '../src/index.js';
import { SpatialSnapshotStore } from '../src/spatial-patch.js';
import { OverlaySurfaceManager } from '../src/overlay.js';
import type { OverlayObjectSnapshot } from '../src/spatial-patch.js';
import type { PaintOp, Rect } from '../src/types.js';

const BOUNDS: Rect = { x: 100, y: 200, width: 300, height: 120 };
const TARGET = { elementId: 'element:alpha', bounds: BOUNDS, sourceHwnd: 41 } as const;

function applyOps(surface: OverlaySurfaceManager, ops: readonly PaintOp[], ts: number): void {
  for (const op of ops) surface.applyFast(op, ts);
}

test('complexity is a continuous [0,1] scalar and remapLocale is a canonical BCP 47 tag', () => {
  assert.equal(normalizeTransformComplexity(0), 0);
  assert.equal(normalizeTransformComplexity(0.5), 0.5);
  assert.equal(normalizeTransformComplexity(1), 1);
  for (const bad of [-0.001, 1.001, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => normalizeTransformComplexity(bad), RangeError);
  }
  assert.equal(normalizeTransformRemapLocale('zh-cn'), 'zh-CN');
  assert.equal(normalizeTransformRemapLocale(undefined), undefined);
  assert.throws(() => normalizeTransformRemapLocale('not a locale'), RangeError);
  assert.throws(() => normalizeTransformRemapLocale(''), RangeError);
  assert.equal(projectTransformContent('abcdefghij', 0), '');
  assert.equal(projectTransformContent('abcdefghij', 0.25), 'abc');
  assert.equal(projectTransformContent('abcdefghij', 0.5), 'abcde');
  assert.equal(projectTransformContent('abcdefghij', 1), 'abcdefghij');
  assert.equal(projectTransformContent('😀😀😀', 0.5), '😀😀');
  assert.throws(() => new TransformInterlayerSession({ target: { elementId: 'x', bounds: BOUNDS, sourceHwnd: 0 } }), RangeError);
  assert.throws(() => new TransformInterlayerSession({ target: { elementId: ' ', bounds: BOUNDS, sourceHwnd: 5 } }), TypeError);
  assert.throws(() => new TransformInterlayerSession({ target: TARGET, complexity: 1.5 }), RangeError);
});

test('enter() emits a frameless skeleton begin op synchronously', () => {
  const session = new TransformInterlayerSession({ target: TARGET });
  assert.equal(session.phase, 'idle');
  assert.equal(session.store.version, 0);
  const started = performance.now();
  const ops = session.enter();
  const elapsed = performance.now() - started;
  assert.ok(elapsed < TRANSFORM_INTERLAYER_SKELETON_BUDGET_MS, 'skeleton took ' + elapsed + 'ms');
  assert.ok(session.lastEnterMs < TRANSFORM_INTERLAYER_SKELETON_BUDGET_MS);
  assert.equal(ops.length, 1);
  const op = ops[0]!;
  assert.equal(op.op, 'begin');
  if (op.op !== 'begin') return;
  assert.equal(op.streamId, 'transform:element:alpha');
  assert.equal(session.streamId, op.streamId);
  assert.deepEqual(op.rect, BOUNDS);
  assert.equal(op.kind, 'text');
  assert.equal(op.content, '⋯');
  assert.equal('style' in op, false);
  assert.equal(op.style?.backgroundRgb, undefined);
  assert.equal(op.semantics?.role, 'hint');
  assert.equal(op.semantics?.targetHostKey, 'hwnd:41');
  assert.equal(op.semantics?.sourceHostKey, 'hwnd:41');
  assert.equal(op.semantics?.sourceObjectId, 'element:alpha');
  assert.deepEqual(op.semantics?.sourceRect, BOUNDS);
  assert.equal(op.semantics?.parameters?.complexity, 1);
  assert.equal(op.semantics?.parameters?.sourceHwnd, 41);
  assert.equal(op.semantics?.parameters?.phase, 'skeleton');
  assert.equal(session.phase, 'skeleton');
  assert.equal(session.snapshotPayload?.phase, 'skeleton');
  assert.equal(session.snapshotPayload?.protocolVersion, TRANSFORM_INTERLAYER_PROTOCOL_VERSION);
  assert.equal(session.snapshotPayload?.chunkCount, 0);
  assert.equal(session.store.version, 1);
  assert.equal(session.store.branches.some((branch) => branch.id === session.branchId), true);
  assert.throws(() => session.enter(), /already entered/);
});

test('complexity 1.0 -> 0.5 -> 0.0 -> 1.0 continuously damps projected content in place', () => {
  const surface = new OverlaySurfaceManager();
  const session = new TransformInterlayerSession({ target: TARGET });
  const sid = session.streamId;
  applyOps(surface, session.enter(), 1);
  for (const part of ['abc', 'defg', 'hij']) applyOps(surface, session.pushChunk(part), 2);
  assert.equal(surface.get(sid)?.content, 'abcdefghij');
  assert.equal(session.chunkCount, 3);

  let ops = session.adjustComplexity(0);
  assert.equal(ops.length, 1);
  assert.equal(ops[0]?.op, 'delta');
  applyOps(surface, ops, 3);
  assert.equal(surface.get(sid)?.content, transformSkeletonLabel());
  assert.equal(session.projectedContent, transformSkeletonLabel());
  assert.equal(session.snapshotPayload?.complexity, 0);

  ops = session.adjustComplexity(0.5);
  assert.equal(ops[0]?.op, 'delta');
  if (ops[0]?.op !== 'delta') return;
  assert.equal(ops[0].semantics?.parameters?.complexity, 0.5);
  assert.equal(ops[0].semantics?.parameters?.phase, 'streaming');
  applyOps(surface, ops, 4);
  assert.equal(surface.get(sid)?.content, 'abcde');

  ops = session.adjustComplexity(1);
  applyOps(surface, ops, 5);
  assert.equal(surface.get(sid)?.content, 'abcdefghij');
  assert.equal(session.snapshotPayload?.complexity, 1);
  assert.equal(session.snapshotPayload?.content, 'abcdefghij');
  assert.equal(session.snapshotPayload?.projectedContent, 'abcdefghij');

  // arbitrary continuous values are legal: not tiered to fixed levels.
  ops = session.adjustComplexity(0.25);
  applyOps(surface, ops, 6);
  assert.equal(surface.get(sid)?.content, 'abc');
  assert.equal(session.complexity, 0.25);
  assert.equal(session.projectedContent, 'abc');
  assert.equal(surface.activeStreams().includes(sid), true);
  assert.equal(surface.listActive(6).filter((op) => op.id === sid).length, 1);

  const version = session.store.version;
  assert.deepEqual(session.adjustComplexity(0.25), []);
  assert.equal(session.store.version, version);
});

test('streaming chunks compose through in-place delta ops and ready closes the stream', () => {
  const surface = new OverlaySurfaceManager();
  const session = new TransformInterlayerSession({
    target: { elementId: 'note:1', bounds: BOUNDS, sourceHwnd: 12 },
    ttlMs: 5_000,
  });
  const sid = session.streamId;
  assert.equal(sid, 'transform:note:1');
  applyOps(surface, session.enter(), 100);
  assert.equal(surface.activeStreams().includes(sid), true);
  assert.equal(surface.get(sid)?.content, '⋯');

  const first = session.pushChunk('Hello ');
  assert.equal(first.length, 1);
  const firstOp = first[0]!;
  assert.equal(firstOp.op, 'delta');
  if (firstOp.op !== 'delta') return;
  assert.equal(firstOp.streamId, sid);
  assert.equal(firstOp.content, '');
  assert.equal(firstOp.contentDelta, 'Hello ');
  applyOps(surface, first, 110);
  assert.equal(surface.get(sid)?.content, 'Hello ');

  const second = session.pushChunk({ contentDelta: 'world' });
  const secondOp = second[0]!;
  assert.equal(secondOp.op, 'delta');
  if (secondOp.op !== 'delta') return;
  assert.equal(secondOp.streamId, sid);
  assert.equal(secondOp.contentDelta, 'world');
  assert.equal('content' in secondOp, false);
  applyOps(surface, second, 120);
  assert.equal(surface.get(sid)?.content, 'Hello world');

  const third = session.pushChunk({ text: '!' });
  applyOps(surface, third, 130);
  assert.equal(surface.get(sid)?.content, 'Hello world!');
  assert.equal(session.chunkCount, 3);
  assert.equal(session.phase, 'streaming');
  assert.equal(surface.activeStreams().includes(sid), true);

  const readyOps = session.ready();
  assert.equal(readyOps.length, 1);
  const ready = readyOps[0]!;
  assert.equal(ready.op, 'ready');
  if (ready.op !== 'ready') return;
  assert.equal(ready.streamId, sid);
  assert.equal(ready.content, 'Hello world!');
  assert.equal(ready.ttlMs, 5_000);
  applyOps(surface, readyOps, 200);
  assert.equal(surface.get(sid)?.content, 'Hello world!');
  assert.equal(surface.activeStreams().includes(sid), false);
  assert.equal(session.phase, 'ready');
  assert.equal(session.snapshotPayload?.phase, 'ready');
  assert.equal(session.snapshotPayload?.chunkCount, 3);
  assert.equal(surface.listActive(200).filter((op) => op.id === sid).length, 1);

  assert.throws(() => session.pushChunk('late'), /not streaming/);
  assert.throws(() => session.ready(), /cannot be readied/);

  // After ready the in-place surface id is reused for semantic adjustments.
  const shrunk = session.adjustComplexity(0.5);
  assert.equal(shrunk[0]?.op, 'upsert');
  applyOps(surface, shrunk, 210);
  assert.equal(surface.get(sid)?.content, 'Hello ');
  assert.equal(surface.listActive(210).filter((op) => op.id === sid).length, 1);
  const full = session.adjustComplexity(1);
  applyOps(surface, full, 220);
  assert.equal(surface.get(sid)?.content, 'Hello world!');
  assert.equal(session.content, 'Hello world!');
});

test('local one-click CoW rollback restores the original snapshot object identity under 50 ms', () => {
  const original: OverlayObjectSnapshot = {
    elementId: 'element:alpha',
    bounds: BOUNDS,
    kind: 'text',
    payload: { original: true },
  };
  const neighbour: OverlayObjectSnapshot = {
    elementId: 'element:beta',
    bounds: { x: 0, y: 0, width: 10, height: 10 },
    kind: 'text',
    payload: { untouched: true },
  };
  const store = new SpatialSnapshotStore([original, neighbour]);
  const session = new TransformInterlayerSession({ target: TARGET, store });
  assert.equal(store.version, 0);
  assert.equal(session.originalVersion, 0);
  assert.equal(session.originalObject, original);

  applyOps(new OverlaySurfaceManager(), session.enter(), 1);
  assert.equal(store.getObject('element:beta'), neighbour);
  assert.equal(store.snapshotAt(0)?.objects[0], original);
  assert.equal(session.snapshotPayload?.phase, 'skeleton');
  session.pushChunk('alpha beta');
  applyOps(new OverlaySurfaceManager(), session.ready(), 2);
  assert.ok(store.version > 0);
  assert.notEqual(store.getObject('element:alpha'), original);
  assert.equal(store.getObject('element:beta'), neighbour);
  assert.equal((store.getObject('element:alpha')?.payload as { kind: string }).kind, 'newtype.transform-interlayer');

  const started = performance.now();
  const ops = session.rollback();
  const elapsed = performance.now() - started;
  assert.ok(elapsed < TRANSFORM_INTERLAYER_ROLLBACK_BUDGET_MS, 'rollback took ' + elapsed + 'ms');
  assert.ok(session.lastRollbackMs < TRANSFORM_INTERLAYER_ROLLBACK_BUDGET_MS);
  assert.equal(ops.length, 1);
  assert.equal(ops[0]?.op, 'remove');
  if (ops[0]?.op !== 'remove') return;
  assert.equal(ops[0].id, session.streamId);

  assert.equal(session.phase, 'rolled_back');
  assert.equal(store.version, 0);
  assert.equal(store.getObject('element:alpha'), original);
  assert.equal(store.getObject('element:beta'), neighbour);
  assert.deepEqual(store.getObject('element:alpha')?.payload, { original: true });
  assert.equal(session.snapshotPayload, undefined);
  assert.equal(store.objects.length, 2);
  assert.equal(session.projectedContent, '');
  assert.equal(store.branches.some((branch) => branch.id === session.branchId), true);

  // Idempotent: a second click does not recommit or change the pointer.
  assert.deepEqual(session.rollback(), []);
  assert.equal(store.version, 0);

  // The reversible branch can be entered again from the restored original state.
  const again = session.enter();
  assert.equal(again[0]?.op, 'begin');
  assert.equal(session.phase, 'skeleton');
  assert.ok(store.version > 0);
  assert.equal(store.getObject('element:beta'), neighbour);
});

test('rollback during streaming discards the partial projection and restores the original', () => {
  const session = new TransformInterlayerSession({ target: TARGET });
  session.enter();
  session.pushChunk('partial ');
  assert.equal(session.phase, 'streaming');
  assert.equal(session.store.version > 0, true);
  const ops = session.rollback();
  assert.equal(ops[0]?.op, 'remove');
  assert.equal(session.store.version, 0);
  assert.equal(session.store.getObject('element:alpha'), session.originalObject);
  assert.equal(session.phase, 'rolled_back');
  assert.equal(session.lastRollbackMs < TRANSFORM_INTERLAYER_ROLLBACK_BUDGET_MS, true);
});

test('remapLocale is carried on every op and localises the skeleton label', () => {
  const session = new TransformInterlayerSession({ target: TARGET, remapLocale: 'de-de' });
  assert.equal(session.remapLocale, 'de-DE');
  const begin = session.enter()[0]!;
  assert.equal(begin.op, 'begin');
  if (begin.op !== 'begin') return;
  assert.equal(begin.content, transformSkeletonLabel('de-DE'));
  assert.notEqual(begin.content, transformSkeletonLabel());
  assert.equal(begin.semantics?.parameters?.remapLocale, 'de-DE');

  const delta = session.pushChunk('hello world')[0]!;
  assert.equal(delta.op, 'delta');
  if (delta.op !== 'delta') return;
  assert.equal(delta.semantics?.parameters?.remapLocale, 'de-DE');

  const localeOps = session.setRemapLocale('ja-jp');
  assert.equal(localeOps[0]?.op, 'delta');
  if (localeOps[0]?.op !== 'delta') return;
  assert.equal(localeOps[0].semantics?.parameters?.remapLocale, 'ja-JP');
  assert.equal(localeOps[0].content, 'hello world');
  assert.equal(session.remapLocale, 'ja-JP');

  session.ready();
  const cleared = session.setRemapLocale(undefined);
  assert.equal(cleared[0]?.op, 'upsert');
  if (cleared[0]?.op !== 'upsert') return;
  assert.equal(cleared[0].semantics?.parameters?.remapLocale, undefined);
  assert.equal(session.remapLocale, undefined);
  assert.equal(session.projectedContent, 'hello world');
  assert.throws(() => session.setRemapLocale('bad locale'), RangeError);
  assert.equal(session.remapLocale, undefined);
});

test('chunk-level complexity and locale adjustments are applied atomically', () => {
  const session = new TransformInterlayerSession({ target: TARGET });
  session.enter();
  session.pushChunk('abcdefghij');
  const ops = session.pushChunk({ text: 'klmnopqrst', complexity: 0.5, remapLocale: 'fr-fr' });
  assert.equal(ops.length, 1);
  const op = ops[0]!;
  assert.equal(op.op, 'delta');
  if (op.op !== 'delta') return;
  assert.equal(op.content, 'abcdefghij');
  assert.equal(op.semantics?.parameters?.complexity, 0.5);
  assert.equal(op.semantics?.parameters?.remapLocale, 'fr-FR');
  assert.equal(session.content, 'abcdefghijklmnopqrst');
  assert.equal(session.complexity, 0.5);
  assert.equal(session.remapLocale, 'fr-FR');

  const coalesced = session.adjustSemantics({ complexity: 1, remapLocale: undefined });
  assert.equal(coalesced.length, 1);
  assert.equal(coalesced[0]?.op, 'delta');
  assert.equal(session.projectedContent, 'abcdefghijklmnopqrst');
  assert.equal(session.remapLocale, undefined);
  assert.throws(() => session.pushChunk({}), /must carry/);
  assert.throws(() => session.pushChunk({ complexity: 2 }), RangeError);
});

test('session construction is local metadata only: it commits no snapshot until enter()', () => {
  const store = new SpatialSnapshotStore([{ elementId: 'element:alpha', bounds: BOUNDS, kind: 'text' }]);
  const before = store.getObject('element:alpha');
  const session = createTransformInterlayerSession({ target: TARGET, store, complexity: 0.5 });
  assert.equal(session.store, store);
  assert.equal(store.version, 0);
  assert.equal(store.getObject('element:alpha'), before);
  assert.equal(session.complexity, 0.5);
  assert.deepEqual(session.rollback(), []);
  assert.equal(session.phase, 'idle');
  assert.equal(session.projectedContent, '');
  assert.equal(store.version, 0);
  // A shared store keeps an unrelated session's branch and both original objects intact.
  const second = new TransformInterlayerSession({
    target: { elementId: 'element:gamma', bounds: { x: 1, y: 2, width: 3, height: 4 }, sourceHwnd: 41 },
    store: new SpatialSnapshotStore([{ elementId: 'element:gamma', bounds: { x: 1, y: 2, width: 3, height: 4 }, kind: 'text' }]),
  });
  assert.equal(second.sourceHwnd, 41);
  assert.notEqual(second.branchId, session.branchId);
});

test('interlayer source stays generic: no scenario-specific branches, network waits or timers', () => {
  const source = readFileSync(fileURLToPath(new URL('../../src/transform-interlayer.ts', import.meta.url)), 'utf8');
  const lower = source.toLowerCase();
  const forbidden = ['pdf', 'galgame', 'wechat', 'weixin', 'excel', 'powerpoint', 'chrome', 'vscode', 'bilibili', 'douyin'];
  for (const term of forbidden) {
    assert.equal(lower.includes(term), false, 'forbidden scenario term in generic interlayer: ' + term);
  }
  for (const wait of ['settimeout', 'setinterval', 'fetch(', 'http://', 'https://', 'math.random', 'date.now', 'mcp']) {
    assert.equal(lower.includes(wait), false, 'interlayer must stay local/synchronous, found: ' + wait);
  }
  assert.equal(source.includes('SpatialSnapshotStore'), true);
  assert.equal(source.includes('complexity'), true);
  assert.equal(source.includes('remapLocale'), true);
  assert.equal(source.includes('sourceHwnd'), true);
  assert.equal(source.includes('rollbackTo'), true);

  const indexSource = readFileSync(fileURLToPath(new URL('../../src/index.ts', import.meta.url)), 'utf8');
  assert.equal(indexSource.includes("export * from './semantic-pipe.js';"), true);
  assert.equal(indexSource.includes("export * from './transform-interlayer.js';"), true);
  // No new top-level MCP tool: the transport still registers exactly four.
  const transportSource = readFileSync(fileURLToPath(new URL('../../src/mcp-transport.ts', import.meta.url)), 'utf8');
  assert.equal(transportSource.split('server.registerTool(').length - 1, 4);
});
