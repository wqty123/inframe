import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildContextSummary,
  buildTurnContextPayload,
  measureHistoryReplayBytes,
  measureMultiTurnContext,
  type ContextFrameDescriptor,
} from '../src/context-budget.js';
import {
  immutableBase,
  InMemorySpatialStore,
  SpatialWorkspace,
} from '../src/layerfs.js';
import type { SpatialObject } from '../src/spatial.js';

const base = immutableBase({
  fileHash: 'pdf-sha256-issue40',
  pageHash: 'page-3',
  semanticAnchors: { paragraph: 'p3' },
});

const frame: ContextFrameDescriptor = {
  frameId: 'frame-7',
  handle: 4242,
  offset: 0,
  size: 512 * 512 * 4,
  width: 512,
  height: 512,
  stride: 512 * 4,
  encoding: 'bgra8',
};

function makeObject(index: number): SpatialObject {
  const col = index % 5;
  const row = Math.floor(index / 5);
  return {
    id: `obj-${String(index).padStart(2, '0')}`,
    kind: 'chart',
    label: `图表对象 ${String(index).padStart(2, '0')} 数据集`,
    text: `原始文本 ${index}`,
    box: { x: 100 + col * 260, y: 120 + row * 180, width: 220, height: 140 },
    style: {},
  };
}

test('multi-turn visual payload stays constant while workspace history grows', () => {
  const workspace = new SpatialWorkspace(base);
  const objects = Array.from({ length: 20 }, (_, i) => makeObject(i));
  for (const object of objects) workspace.mutate({ kind: 'upsert', object });
  const store = new InMemorySpatialStore();
  store.putCommit(workspace.commit('initial'));

  const focusRoi = { x: 700, y: 380, width: 512, height: 512 };
  const contexts = [];
  const historyBytes: number[] = [];
  let version = 0;

  for (let turn = 1; turn <= 6; turn += 1) {
    const target = objects[turn % objects.length]!;
    if (turn % 3 === 0) {
      workspace.mutate({ kind: 'recolor', id: target.id, fill: `#${turn}${turn}${turn}abc` });
    } else if (turn % 2 === 0) {
      workspace.mutate({ kind: 'move', id: target.id, box: { ...target.box, x: target.box.x + turn * 3 } });
    } else {
      workspace.mutate({ kind: 'rename', id: target.id, text: `第 ${turn} 轮重命名` });
    }
    const commit = workspace.commit(`turn-${turn}`);
    store.putCommit(commit);
    const written = store.writeState(base.baseId, { turn, textLen: target.text.length }, version);
    assert.equal(written.ok, true, 'optimistic lock must succeed on the latest version');
    version = written.version;

    historyBytes.push(measureHistoryReplayBytes(workspace));
    contexts.push(
      buildTurnContextPayload({
        turn,
        intent: '把这一块对齐到网格',
        stateVersion: version,
        objects: workspace.snapshot(),
        focusRoi,
        frame,
      }),
    );
  }

  const measured = measureMultiTurnContext(contexts);
  assert.equal(measured.constantVisualInput, true);
  assert.equal(measured.visualGrowthBytes, 0, 'visual bytes must not grow across turns');
  assert.equal(measured.maxVisualBytes, measured.minVisualBytes);
  assert.ok(measured.maxVisualBytes < 2048, `visual payload too large: ${measured.maxVisualBytes}B`);
  assert.equal(measured.turns.length, 6);
  assert.ok(measured.turns.every((t) => t.summaryObjects === 12), 'summary is capped at 12 objects');
  assert.ok(measured.maxEstimatedTokens < 700, `tokens too high: ${measured.maxEstimatedTokens}`);

  // Baseline contrast: replaying full workspace history grows every turn.
  assert.ok(historyBytes.every((b, i) => i === 0 || b > historyBytes[i - 1]!), `history must grow: ${historyBytes}`);
  assert.ok(historyBytes[5]! > historyBytes[0]!, 'later turns carry strictly more history');
  assert.ok(!JSON.stringify(contexts).toLowerCase().includes('base64'), 'no Base64 pixels in turn context');
  assert.equal(store.readState(base.baseId)?.version, version);
});

test('context summary is deterministic, nearest-first, bounded and truncates labels', () => {
  const near = makeObject(0);
  const far = { ...makeObject(1), id: 'obj-far', box: { x: 4000, y: 4000, width: 100, height: 100 } };
  const alsoNear = { ...makeObject(2), id: 'obj-00-b', box: { x: 110, y: 130, width: 210, height: 120 }, label: 'X'.repeat(80) };
  const summary = buildContextSummary([far, near, alsoNear], { x: 100, y: 120, width: 512, height: 512 }, 2, 16);
  assert.equal(summary.length, 2);
  assert.deepEqual(summary.map((s) => s.id), ['obj-00-b', 'obj-00']);
  assert.equal(summary[0]!.label.length, 16);
  assert.ok(summary[0]!.label.endsWith('…'));
  assert.deepEqual(summary[1]!.box, { x: 100, y: 120, width: 220, height: 140 });
  assert.throws(() => buildContextSummary([near], { x: 0, y: 0, width: 10, height: 10 }, 0), /CONTEXT_SUMMARY_LIMIT_INVALID/);
  assert.throws(() => buildContextSummary([near], { x: 0, y: 0, width: 10, height: 10 }, 2, 0), /CONTEXT_LABEL_LIMIT_INVALID/);
});

test('empty multi-turn context fails closed', () => {
  assert.throws(() => measureMultiTurnContext([]), /MULTI_TURN_CONTEXT_REQUIRES_TURNS/);
});
