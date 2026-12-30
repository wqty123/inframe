import assert from 'node:assert/strict';
import test from 'node:test';
import {
  InMemorySpatialLayerFS,
  InframeRuntime,
  SPATIAL_BRANCH_NAME_MAX_CHARS,
  UNIVERSAL_MCP_TOOL_NAMES,
  isValidSpatialBranchName,
  type PaintOp,
} from '../src/index.js';

const HOST = 'doc:cow-guard';
const HOST_REF = { hostKey: HOST };

function upsert(id: string, content: string): PaintOp {
  return { op: 'upsert', id, rect: { x: 1, y: 2, width: 30, height: 12 }, kind: 'text', content };
}

function annotated(id: string, content: string): PaintOp {
  return {
    op: 'upsert', id, rect: { x: 1, y: 2, width: 30, height: 12 }, kind: 'text', content,
    semantics: { role: 'annotation', targetHostKey: HOST },
  };
}

function snapshot(store: InMemorySpatialLayerFS, hostKey = HOST, branch = 'main'): string {
  return JSON.stringify(store.status(hostKey, branch));
}

test('invalid/empty/malformed branch names are rejected fail-closed before any mutation', () => {
  const store = new InMemorySpatialLayerFS();
  store.apply(HOST_REF, upsert('a', 'A'), 'main', 1);
  store.commit(HOST, 'main', 'base', 2);
  const before = snapshot(store);
  const workspaceCount = store.listStatuses().length;
  const invalidNames: unknown[] = [
    '', '   ', '\t', ' main', 'main ', 'ma\nin', 'ma\u0000in', 'main\u0085',
    'k'.repeat(SPATIAL_BRANCH_NAME_MAX_CHARS + 1), 5, null, {}, ['main'],
  ];
  for (const name of invalidNames) {
    assert.equal(isValidSpatialBranchName(name), false, JSON.stringify(name));
    assert.equal(store.branch(HOST, 'main', name as string), false);
    assert.equal(store.branch(HOST, name as string, 'newkid'), false);
    assert.equal(store.rewind(HOST, name as string, 1), false);
    assert.equal(store.status(HOST, name as string), undefined);
    assert.equal(store.readState(HOST, name as string), undefined);
  }
  assert.equal(snapshot(store), before, 'main workspace must be untouched by invalid names');
  assert.equal(store.listStatuses().length, workspaceCount, 'no invalid workspace may be allocated');

  // Low-level mount/commit reject malformed names defensively too (no workspace created).
  assert.throws(() => store.mount(HOST_REF, ''), /invalid spatial branch name/);
  assert.throws(() => store.commit(HOST, '  ', 'nope', 3), /invalid spatial branch name/);
  assert.equal(snapshot(store), before);
  assert.equal(store.listStatuses().length, workspaceCount);

  // The maximum valid name is accepted; there is no NUL-based key alias collision.
  const maxName = 'k'.repeat(SPATIAL_BRANCH_NAME_MAX_CHARS);
  assert.equal(isValidSpatialBranchName(maxName), true);
  assert.equal(store.branch(HOST, 'main', maxName), true);
  assert.equal(store.status(HOST, maxName)?.entries.length, 1);
});

test('rewind rejects invalid and out-of-bounds cursors without partial mutation', () => {
  const store = new InMemorySpatialLayerFS();
  store.apply(HOST_REF, upsert('a', 'v0'), 'main', 1);
  store.apply(HOST_REF, upsert('a', 'v1'), 'main', 2);
  store.apply(HOST_REF, upsert('a', 'v2'), 'main', 3);
  assert.equal(store.status(HOST, 'main')?.rewindDepth, 3);
  const before = snapshot(store);
  const invalidSteps: unknown[] = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '2', null];
  for (const steps of invalidSteps) {
    assert.equal(store.rewind(HOST, 'main', steps as number), false, String(steps));
    assert.equal(snapshot(store), before, String(steps));
  }
  // One past the undo cursor is rejected as a whole; no partial pop is performed.
  assert.equal(store.rewind(HOST, 'main', 4), false);
  assert.equal(snapshot(store), before);
  assert.equal(store.rewind(HOST, 'main', 3), true);
  assert.equal(store.status(HOST, 'main')?.entries.length, 0, 'full in-bounds rewind reaches the initial empty state');
  assert.equal(store.rewind(HOST, 'main', 1), false, 'empty cursor rejects any further rewind');
});

test('fork and rewind CoW snapshots are isolated: child changes never leak back to the parent', () => {
  const store = new InMemorySpatialLayerFS();
  store.apply(HOST_REF, upsert('a', 'A'), 'main', 10);
  store.commit(HOST, 'main', 'base', 11);
  assert.equal(store.branch(HOST, 'main', 'feature'), true);

  store.apply(HOST_REF, upsert('b', 'B'), 'feature', 20);
  store.apply(HOST_REF, upsert('a', 'A-child'), 'feature', 21);
  const featureIds = store.status(HOST, 'feature')?.entries.map((entry) => entry.entryId).sort();
  assert.deepEqual(featureIds, ['a', 'b']);
  const mainAfterChildEdit = store.status(HOST, 'main')!;
  assert.deepEqual(mainAfterChildEdit.entries.map((entry) => entry.entryId), ['a']);
  assert.equal((mainAfterChildEdit.entries[0]!.op as { content?: string }).content, 'A', 'child edit must not reach the parent');

  store.apply(HOST_REF, upsert('c', 'C'), 'main', 30);
  assert.equal(store.status(HOST, 'feature')?.entries.some((entry) => entry.entryId === 'c'), false, 'parent edit must not reach the child');
  const featureBeforeRewind = snapshot(store, HOST, 'feature');
  assert.equal(store.rewind(HOST, 'feature', 1), true);
  assert.equal((store.status(HOST, 'feature')?.entries.find((entry) => entry.entryId === 'a')?.op as { content?: string }).content, 'A');
  assert.equal(store.status(HOST, 'feature')?.entries.some((entry) => entry.entryId === 'b'), true, 'child rewind restores only the last child edit');
  assert.equal(snapshot(store, HOST, 'main').includes('A-child'), false);
  assert.equal(store.status(HOST, 'main')?.entries.some((entry) => entry.entryId === 'b'), false);

  // Parent rewind must not disturb the child snapshot either.
  const featureAfterRewind = snapshot(store, HOST, 'feature');
  assert.equal(store.rewind(HOST, 'main', 1), true);
  assert.equal(store.status(HOST, 'main')?.entries.some((entry) => entry.entryId === 'c'), false);
  assert.equal(snapshot(store, HOST, 'feature'), featureAfterRewind);

  // Forked branches get an empty undo stack: they cannot replay the parent's undo cursor.
  store.apply(HOST_REF, upsert('pending', 'P'), 'main', 40);
  assert.equal(store.branch(HOST, 'main', 'no-history'), true);
  assert.equal(store.rewind(HOST, 'no-history', 1), false);
  assert.equal(store.status(HOST, 'no-history')?.rewindDepth, 0);
  assert.equal(store.rewind(HOST, 'main', 1), true, 'the parent undo cursor still belongs to the parent only');
  assert.equal(store.status(HOST, 'main')?.entries.some((entry) => entry.entryId === 'pending'), false);

  // Mutating a status() clone must never mutate stored CoW entries.
  const clone = store.status(HOST, 'feature')!;
  (clone.entries[0]!.op as { content?: string }).content = 'MUTATED-CLONE';
  assert.equal(snapshot(store, HOST, 'feature'), featureAfterRewind);
});

test('branch() refuses an existing destination so a fork cannot clobber main or another branch', () => {
  const store = new InMemorySpatialLayerFS();
  store.apply(HOST_REF, upsert('a', 'A'), 'main', 10);
  store.commit(HOST, 'main', 'base', 11);
  assert.equal(store.branch(HOST, 'main', 'feature'), true);
  store.apply(HOST_REF, upsert('feature-only', 'F'), 'feature', 20);
  store.commit(HOST, 'feature', 'feature commit', 21);
  const mainBefore = snapshot(store, HOST, 'main');
  const featureBefore = snapshot(store, HOST, 'feature');
  assert.equal(store.branch(HOST, 'main', 'feature'), false, 'cannot overwrite an existing branch');
  assert.equal(store.branch(HOST, 'feature', 'main'), false, 'cannot overwrite main with a fork head');
  assert.equal(snapshot(store, HOST, 'main'), mainBefore);
  assert.equal(snapshot(store, HOST, 'feature'), featureBefore);
  assert.equal(store.branch(HOST, 'main', 'main'), false);
  // A workspace-only destination (no commit yet) is still protected.
  assert.equal(store.branch(HOST, 'main', 'wip'), true);
  store.apply(HOST_REF, upsert('wip-note', 'W'), 'wip', 30);
  const wipBefore = snapshot(store, HOST, 'wip');
  assert.equal(store.branch(HOST, 'main', 'wip'), false);
  assert.equal(snapshot(store, HOST, 'wip'), wipBefore);
});

test('runtime branch/mount/rewind reject malformed names and cursors without touching the active branch or overlay', async () => {
  const runtime = new InframeRuntime();
  await runtime.start();
  try {
    runtime.paint(annotated('seed', 'S'), 1000);
    runtime.commitSpatialWorkspace(HOST, 'main', 'base', 1100);
    const overlayBefore = runtime.overlay.listActive(1200).map((entry) => entry.op === 'upsert' ? entry.id : 'other').sort();
    const statusBefore = snapshot(runtime.spatialLayerFS);
    assert.equal(runtime.activeSpatialBranch(HOST), 'main');

    for (const bad of ['', '   ', 'a\u0000b', ' leading', 'k'.repeat(SPATIAL_BRANCH_NAME_MAX_CHARS + 1)]) {
      assert.equal(runtime.branchSpatialWorkspace(HOST, 'main', bad), false);
      assert.equal(runtime.branchSpatialWorkspace(HOST, bad, 'child-two'), false);
    }
    assert.equal(runtime.branchSpatialWorkspace(HOST, 'main', 'main'), false);
    // Invalid mount must not switch active branch or clear visible overlays.
    assert.equal(runtime.mountSpatialWorkspace({ hostKey: HOST }, '   '), null);
    assert.equal(runtime.activeSpatialBranch(HOST), 'main');
    assert.deepEqual(runtime.overlay.listActive(1200).map((entry) => entry.op === 'upsert' ? entry.id : 'other').sort(), overlayBefore);
    assert.equal(snapshot(runtime.spatialLayerFS), statusBefore);

    // Establish real undo depth before exercising out-of-bounds cursor rejection.
    runtime.paint(annotated('undoable', 'U'), 1250);
    assert.equal(runtime.spatialLayerFS.status(HOST, 'main')?.rewindDepth, 1);
    const beforeRewind = snapshot(runtime.spatialLayerFS);
    const idsBeforeRewind = runtime.overlay.listActive(1300).map((entry) => entry.op === 'upsert' ? entry.id : 'other').sort();
    for (const badSteps of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(runtime.rewindSpatialWorkspace(HOST, 'main', badSteps), false);
    }
    assert.equal(runtime.rewindSpatialWorkspace(HOST, 'main', 9), false, 'cursor beyond undo depth is rejected whole');
    assert.equal(runtime.rewindSpatialWorkspace(HOST, '', 1), false);
    assert.equal(runtime.activeSpatialBranch(HOST), 'main');
    assert.equal(snapshot(runtime.spatialLayerFS), beforeRewind);
    assert.deepEqual(runtime.overlay.listActive(1300).map((entry) => entry.op === 'upsert' ? entry.id : 'other').sort(), idsBeforeRewind);
    assert.equal(runtime.commitSpatialWorkspace(HOST, '', 'bad-commit', 1350), null);
    assert.equal(snapshot(runtime.spatialLayerFS), beforeRewind);

    // A valid fork still works and the child's edit does not leak to main.
    assert.equal(runtime.branchSpatialWorkspace(HOST, 'main', 'child'), true);
    assert.equal(runtime.activeSpatialBranch(HOST), 'child');
    runtime.paint(annotated('child-only', 'C'), 2000);
    assert.equal(runtime.spatialLayerFS.status(HOST, 'main')?.entries.some((entry) => entry.entryId === 'child-only'), false);
    assert.equal(runtime.spatialLayerFS.status(HOST, 'child')?.entries.some((entry) => entry.entryId === 'child-only'), true);
    assert.deepEqual([...UNIVERSAL_MCP_TOOL_NAMES], [
      'inframe.observe', 'inframe.paint', 'inframe.act', 'inframe.recall',
    ]);
  } finally {
    await runtime.stop();
  }
});

test('idle and invalid branch/rewind paths allocate no workspace and schedule no timers', () => {
  const store = new InMemorySpatialLayerFS();
  const originalSetTimeout = globalThis.setTimeout;
  const originalSetInterval = globalThis.setInterval;
  let timers = 0;
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    timers += 1;
    return originalSetTimeout(...args);
  }) as typeof setTimeout;
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    timers += 1;
    return originalSetInterval(...args);
  }) as typeof setInterval;
  try {
    for (let i = 0; i < 25; i += 1) {
      assert.equal(store.rewind('idle-host', 'main', 1), false);
      assert.equal(store.rewind('idle-host', '', 1), false);
      assert.equal(store.branch('idle-host', 'main', ''), false);
      assert.equal(store.status('idle-host', ''), undefined);
    }
    assert.equal(timers, 0, 'idle branch/rewind paths schedule no timer');
    assert.equal(store.listStatuses().length, 0, 'invalid/idle paths allocate no workspace');
    assert.equal(store.listCommits().length, 0);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.setInterval = originalSetInterval;
  }
});
