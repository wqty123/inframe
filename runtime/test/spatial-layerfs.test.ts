import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { InMemorySpatialLayerFS, openSqliteSpatialLayerFS } from '../src/spatial-layerfs.js';
import type { PaintOp } from '../src/types.js';

const host = { hostKey: 'pdf:sha256:test', fingerprint: 'test' };
const patch: PaintOp = {
  op: 'upsert',
  id: 'note-1',
  rect: { x: 10, y: 20, width: 100, height: 40 },
  kind: 'callout',
  content: 'first note',
};

test('Spatial LayerFS keeps ephemeral edits rewindable without rewriting commits', () => {
  const store = new InMemorySpatialLayerFS();
  store.mount(host);
  store.apply(host, patch, 'main', 1000);
  const first = store.commit(host.hostKey, 'main', 'first', 1100);
  assert.equal(first.alreadyExisted, false);
  store.apply(host, { ...patch, content: 'draft edit' }, 'main', 1200);
  assert.equal(store.status(host.hostKey)?.entries[0]?.op.op === 'upsert' && (store.status(host.hostKey)?.entries[0]?.op as PaintOp & { content?: string }).content, 'draft edit');
  assert.equal(store.rewind(host.hostKey), true);
  const restored = store.status(host.hostKey)?.entries[0]?.op;
  assert.equal(restored?.op === 'upsert' && restored.content, 'first note');
  assert.equal(store.listCommits(host.hostKey).length, 1);
});

test('Spatial LayerFS branches and deduplicates identical content commits', () => {
  const store = new InMemorySpatialLayerFS();
  store.apply(host, patch, 'main', 1000);
  const first = store.commit(host.hostKey, 'main', 'base', 1100);
  assert.equal(store.branch(host.hostKey, 'main', 'reading'), true);
  store.mount(host, 'reading');
  const duplicate = store.commit(host.hostKey, 'reading', 'same content', 1200);
  assert.equal(duplicate.commit.commitId, first.commit.commitId);
  assert.equal(duplicate.alreadyExisted, true);
});

test('SQLite Spatial LayerFS durably remounts committed branches', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'newtype-layerfs-'));
  const dbPath = path.join(dir, 'spatial.sqlite');
  try {
    const firstStore = await openSqliteSpatialLayerFS(dbPath);
    firstStore.apply(host, patch, 'main', 1000);
    const { commit } = firstStore.commit(host.hostKey, 'main', 'durable', 1100);
    firstStore.close();

    const reopened = await openSqliteSpatialLayerFS(dbPath);
    const mounted = reopened.mount(host, 'main', 2000);
    assert.equal(mounted.baseCommitId, commit.commitId);
    assert.equal(mounted.entries.length, 1);
    assert.equal(mounted.entries[0]?.op.op === 'upsert' && mounted.entries[0]?.op.content, 'first note');
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('Spatial LayerFS content addressing dedupes unchanged snapshots across time', () => {
  const store = new InMemorySpatialLayerFS();
  store.apply(host, patch, 'main', 1000);
  const first = store.commit(host.hostKey, 'main', 'first', 1100);
  store.apply(host, patch, 'main', 1200);
  const second = store.commit(host.hostKey, 'main', 'same semantic content', 1300);
  assert.equal(second.commit.commitId, first.commit.commitId);
  assert.equal(second.alreadyExisted, true);
});

test('mounting a spatial branch replaces visible overlays from the prior branch', async () => {
  const { NewtypeRuntime } = await import('../src/bridge.js');
  const runtime = new NewtypeRuntime();
  await runtime.start();
  try {
    runtime.paint({
      ...patch,
      semantics: { role: 'annotation', targetHostKey: host.hostKey },
    }, 1000);
    runtime.commitSpatialWorkspace(host.hostKey, 'main', 'base', 1100);
    runtime.branchSpatialWorkspace(host.hostKey, 'main', 'experiment');
    runtime.paint({
      ...patch,
      id: 'experiment-note',
      content: 'experiment',
      semantics: { role: 'annotation', targetHostKey: host.hostKey },
    }, 1200);
    assert.equal(runtime.overlay.listActive(1300).some((op) => op.op === 'upsert' && op.id === 'experiment-note'), true);
    runtime.mountSpatialWorkspace(host, 'main', 1400);
    const active = runtime.overlay.listActive(1500);
    assert.equal(active.some((op) => op.op === 'upsert' && op.id === 'experiment-note'), false);
    assert.equal(active.some((op) => op.op === 'upsert' && op.id === patch.id), true);
  } finally {
    await runtime.stop();
  }
});

test('NewtypeRuntime tracks paint in Spatial LayerFS and rewinds visible overlay state', async () => {
  const { NewtypeRuntime } = await import('../src/bridge.js');
  const runtime = new NewtypeRuntime();
  await runtime.start();
  try {
    runtime.paint({
      ...patch,
      anchor: {
        hwnd: 42,
        rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 },
        hostKey: host.hostKey,
      },
    }, 1000);
    assert.equal(runtime.spatialLayerFS.status(host.hostKey)?.uncommittedCount, 1);
    runtime.commitSpatialWorkspace(host.hostKey, 'main', 'note', 1100);
    runtime.paint({ ...patch, content: 'second note' }, 1200);
    assert.equal(runtime.rewindSpatialWorkspace(host.hostKey, 'main', 1, 1300), true);
    const active = runtime.overlay.listActive(1400);
    assert.equal(active[0]?.op === 'upsert' && active[0].content, 'first note');
    const commits = runtime.recall({ kind: 'spatial_commit' });
    assert.equal(commits.length, 1);
  } finally {
    await runtime.stop();
  }
});

test('Spatial LayerFS restoration notifies the platform overlay sink in order', async () => {
  const { NewtypeRuntime } = await import('../src/bridge.js');
  const runtime = new NewtypeRuntime();
  const forwarded: PaintOp[] = [];
  runtime.setSpatialOverlayListener(async (op) => {
    forwarded.push(op);
  });
  await runtime.start();
  try {
    runtime.paint({
      ...patch,
      semantics: { role: 'annotation', targetHostKey: host.hostKey },
    }, 1000);
    runtime.commitSpatialWorkspace(host.hostKey, 'main', 'note', 1100);
    runtime.paint({
      ...patch,
      content: 'second note',
      semantics: { role: 'annotation', targetHostKey: host.hostKey },
    }, 1200);
    assert.equal(runtime.rewindSpatialWorkspace(host.hostKey, 'main', 1, 1300), true);
    await runtime.flushSpatialOverlaySync();
    const restored = forwarded.at(-1);
    assert.equal(restored?.op, 'upsert');
    assert.equal(restored?.op === 'upsert' && restored.id, patch.id);
    assert.equal(restored?.op === 'upsert' && restored.content, 'first note');
  } finally {
    await runtime.stop();
  }
});

test('SQLite LayerFS enforces optimistic state versions and paginates deduped history blobs', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'newtype-layerfs-state-'));
  const dbPath = path.join(dir, 'spatial.sqlite');
  const first = await openSqliteSpatialLayerFS(dbPath);
  const created = first.updateStateOptimistic('pdf:test', 'main', { summary: 'v1', roiHash: 'a' }, 0, 100);
  assert.equal(created?.version, 1);
  assert.equal(first.updateStateOptimistic('pdf:test', 'main', { summary: 'stale' }, 0, 101), null);
  assert.equal(first.updateStateOptimistic('pdf:test', 'main', { summary: 'v2', roiHash: 'b' }, 1, 102)?.version, 2);
  const payload = { largeArtifact: 'x'.repeat(2048) };
  const refA = first.putHistoryBlob('roi', payload, 110);
  const refB = first.putHistoryBlob('roi', payload, 111);
  assert.equal(refA.blobHash, refB.blobHash);
  first.putHistoryBlob('roi', { other: true }, 112);
  const page = first.listHistoryBlobs('roi', 0, 1);
  assert.equal(page.entries.length, 1);
  assert.equal(page.nextOffset, 1);
  assert.equal(first.listHistoryBlobs('roi', 1, 1).entries.length, 1);
  first.close();

  const reopened = await openSqliteSpatialLayerFS(dbPath);
  assert.equal(reopened.readState<{ summary: string }>('pdf:test', 'main')?.state.summary, 'v2');
  assert.equal(reopened.updateStateOptimistic('pdf:test', 'main', { summary: 'v3' }, 2, 200)?.version, 3);
  assert.deepEqual(reopened.getHistoryBlob(refA.blobHash), payload);
  reopened.close();
});


test('document fingerprints take precedence over title-derived host keys', async () => {
  const { NewtypeRuntime } = await import('../src/bridge.js');
  const runtime = new NewtypeRuntime();
  await runtime.start();
  try {
    runtime.paint({
      ...patch,
      anchor: {
        hwnd: 42,
        rect: { x: 10, y: 20, width: 100, height: 40 },
        hostKey: 'uia-host:PdfFrame:paper.pdf',
        documentHash: 'sha256:paper',
      },
    }, 1000);
    assert.equal(runtime.spatialLayerFS.status('hash:sha256:paper')?.entries.length, 1);
    assert.equal(runtime.spatialLayerFS.status('uia-host:PdfFrame:paper.pdf'), undefined);
  } finally {
    await runtime.stop();
  }
});
