import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUiaDiffSnapshot, diffUiaSnapshots, estimateTokens } from '../src/index.js';
import type { SceneCandidate } from '../src/index.js';

function candidate(id: string, label: string, overrides: Partial<SceneCandidate> = {}): SceneCandidate {
  return {
    id,
    kind: 'uia.Button',
    label,
    text: label,
    box: { x: 0, y: 0, width: 10, height: 10 },
    prior: 0.5,
    ...overrides,
  };
}

test('round44 estimateTokens keeps CJK, surrogate-pair and lone-surrogate weights exact', () => {
  assert.equal(estimateTokens('中文'), 2);
  assert.equal(estimateTokens('abc中文'), 3);
  assert.equal(estimateTokens('😀'), 1); // one non-ASCII code point = 4 units
  assert.equal(estimateTokens('😀😀'), 2);
  assert.equal(estimateTokens('a😀'), 2); // 1 ASCII unit + 4 units -> ceil(5 / 4)
  assert.equal(estimateTokens('\ud800'), 1); // lone surrogates still cost 4 units each
  assert.equal(estimateTokens('\ud800\ud800'), 2);
  assert.equal(estimateTokens('\udc00\ud800'), 2);
  assert.equal(estimateTokens('a\ud800b'), 2);
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens({ v: '中文' }), 4);
  assert.equal(estimateTokens({ v: '中文' }), estimateTokens(JSON.stringify({ v: '中文' })));
});

test('round44 UIA diff byte and token accounting is exact for non-ASCII snapshots', () => {
  const before = [
    candidate('uia:1:2', '旧标题 A'),
    candidate('uia:1:10', 'plain ascii'),
    candidate('uia:1:3', 'keep'),
  ];
  const after = before.map((item) => (item.id === 'uia:1:2' ? { ...item, label: '新标题 B 😀' } : item));
  const diff = diffUiaSnapshots(before, after);

  assert.equal(diff.changeCount, 1);
  assert.deepEqual(diff.changes.map((change) => change.handle), ['uia:1:2']);
  assert.deepEqual(diff.changes[0]?.fields, [{ field: 'label', before: '旧标题 A', after: '新标题 B 😀' }]);

  const snapshot = buildUiaDiffSnapshot(after);
  const snapshotJson = JSON.stringify(snapshot);
  assert.deepEqual(snapshot.map((node) => node.handle), ['uia:1:10', 'uia:1:2', 'uia:1:3']);
  assert.equal(diff.fullBytes, Buffer.byteLength(snapshotJson, 'utf8'));
  assert.equal(diff.fullTokens, estimateTokens(snapshot));
  assert.equal(diff.fullTokens, estimateTokens(snapshotJson));
  assert.equal(diff.diffBytes, Buffer.byteLength(JSON.stringify(diff), 'utf8'));
  assert.equal(diff.diffTokens, estimateTokens(diff.changes));
  assert.equal(diff.nodeCount, 3);
  assert.equal(diff.unchangedCount, 2);
  assert.ok(diff.fullBytes > snapshotJson.length, 'non-ASCII snapshot bytes must not use UTF-16 length');
  assert.equal(JSON.stringify(diffUiaSnapshots(before, after)), JSON.stringify(diff), 'round44 diff is deterministic');
});

test('round44 UIA diff merge keeps last duplicate handle and raw snapshot accounting', () => {
  const fixed = { text: 'fixed' };
  const before = [
    candidate('uia:1:2', 'first', fixed),
    candidate('uia:1:2', 'second', fixed),
    candidate('uia:1:10', 'ten', fixed),
  ];
  const after = [
    candidate('uia:1:2', 'second', fixed),
    candidate('uia:1:2', 'third', fixed),
    candidate('uia:1:10', 'ten', fixed),
  ];
  const diff = diffUiaSnapshots(before, after);
  assert.equal(diff.changeCount, 1);
  assert.deepEqual(diff.changes, [
    { handle: 'uia:1:2', kind: 'changed', fields: [{ field: 'label', before: 'second', after: 'third' }] },
  ]);
  assert.equal(diff.nodeCount, 3);
  assert.equal(diff.unchangedCount, 1);
  const snapshot = buildUiaDiffSnapshot(after);
  assert.equal(snapshot.length, 3, 'raw snapshot retains duplicate handles');
  assert.equal(diff.fullBytes, Buffer.byteLength(JSON.stringify(snapshot), 'utf8'));
  assert.equal(diff.fullTokens, estimateTokens(snapshot));

  // Merged snapshot order stays lexicographic by handle for added and removed nodes too.
  const mixed = diffUiaSnapshots(
    [candidate('uia:1:9', 'gone'), candidate('uia:1:2', 'same')],
    [candidate('uia:1:2', 'same'), candidate('uia:1:10', 'new')],
  );
  assert.deepEqual(mixed.changes.map((change) => change.kind + ':' + change.handle), ['added:uia:1:10', 'removed:uia:1:9']);
});