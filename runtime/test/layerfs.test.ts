import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  immutableBase,
  InMemorySpatialStore,
  openSqliteSpatialStore,
  SpatialWorkspace,
} from '../src/layerfs.js';
import type { SpatialObject } from '../src/spatial.js';

const object = (id: string, text: string): SpatialObject => ({
  id,
  kind: 'chart',
  label: text,
  text,
  box: { x: 10, y: 20, width: 100, height: 60 },
  style: {},
});

const base = () => immutableBase({
  fileHash: 'pdf-sha256',
  pageHash: 'page-7',
  url: 'file:///papers/inframe.pdf',
  semanticAnchors: { formulaFeature: 'eq-3', paragraph: 'p12' },
});

test('Spatial LayerFS immutable base is canonical and content-addressed', () => {
  const left = immutableBase({
    fileHash: 'abc',
    semanticAnchors: { paragraph: 'p1', formulaFeature: 'f2' },
  }, 1);
  const right = immutableBase({
    semanticAnchors: { formulaFeature: 'f2', paragraph: 'p1' },
    fileHash: 'abc',
  }, 999);
  assert.equal(left.baseId, right.baseId, 'key order and createdAt must not change the base id');
  assert.equal(left.createdAt, 1);
  assert.throws(() => immutableBase({ fileHash: '  ' }), /SPATIAL_BASE_REQUIRES_FILE_HASH/);
});

test('Spatial Workspace branches, rewinds and keeps committed history isolated', () => {
  const ws = new SpatialWorkspace(base());
  ws.mutate({ kind: 'upsert', object: object('obj-1', '图一') });
  ws.mutate({ kind: 'upsert', object: object('obj-2', '图二') });
  ws.mutate({ kind: 'rename', id: 'obj-1', text: ' renamed ' });

  ws.branch('reading', 'main');
  ws.mutate({ kind: 'recolor', id: 'obj-1', fill: '#123456' });
  assert.equal(ws.snapshot().find((o) => o.id === 'obj-1')?.style.fill, '#123456');
  assert.equal(ws.rewind(1), 1);
  assert.equal(ws.snapshot().find((o) => o.id === 'obj-1')?.style.fill, undefined);

  ws.checkout('main');
  assert.equal(ws.snapshot().find((o) => o.id === 'obj-1')?.text, ' renamed ');
  assert.equal(ws.rewind(1), 1);
  assert.equal(ws.snapshot().find((o) => o.id === 'obj-1')?.text, '图一');
  assert.deepEqual([...ws.branchNames()].sort(), ['main', 'reading']);
  assert.throws(() => ws.branch('reading'), /SPATIAL_BRANCH_EXISTS/);
});

test('Spatial Commit round-trips through SQLite and restores semantic coordinates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inframe-layerfs-'));
  const dbPath = join(dir, 'spatial.db');
  const store = await openSqliteSpatialStore(dbPath);
  try {
    const root = base();
    const ws = new SpatialWorkspace(root);
    ws.mutate({ kind: 'upsert', object: object('obj-1', '图一') });
    ws.mutate({ kind: 'move', id: 'obj-1', box: { x: 240, y: 180, width: 100, height: 60 } });
    ws.mutate({ kind: 'recolor', id: 'obj-1', fill: '#ffffff' });
    const commit = ws.commit('first read', 1_700_000_000_000);

    store.putCommit(commit);
    const loaded = store.getCommit(commit.id);
    assert.deepEqual(loaded, commit);
    assert.equal(store.listCommits(root.baseId).length, 1);

    const reopened = new SpatialWorkspace(root);
    const started = performance.now();
    reopened.restore(loaded!);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 100, `restore took ${elapsed.toFixed(1)}ms`);
    assert.deepEqual(reopened.snapshot(), commit.objects);
    assert.equal(reopened.snapshot()[0]?.box.x, 240);

    assert.equal(store.putLww('gaze-hotspot', { x: 240, y: 180 }, 100), true);
    assert.equal(store.putLww('gaze-hotspot', { x: 1, y: 1 }, 90), false, 'stale writer must not win');
    assert.deepEqual(store.getLww('gaze-hotspot'), { value: { x: 240, y: 180 }, ts: 100 });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite commit survives store close/reopen and restores weeks-old branch under 100ms', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inframe-layerfs-reopen-'));
  const dbPath = join(dir, 'spatial.db');
  const root = base();
  try {
    const ws = new SpatialWorkspace(root);
    ws.mutate({ kind: 'upsert', object: { ...object('obj-1', '图一'), box: { x: 120, y: 64, width: 100, height: 60 } } });
    ws.mutate({ kind: 'upsert', object: { ...object('obj-2', '图二'), box: { x: 260, y: 64, width: 100, height: 60 } } });
    ws.branch('reading', 'main');
    ws.mutate({ kind: 'recolor', id: 'obj-1', fill: '#ffffff' });
    const commit = ws.commit('weeks-old reading branch', 1_700_000_000_000);

    const writer = await openSqliteSpatialStore(dbPath);
    writer.putCommit(commit);
    writer.close();

    // Simulate closing and reopening the host application against the same PDF.
    const reader = await openSqliteSpatialStore(dbPath);
    try {
      const loaded = reader.getCommit(commit.id);
      assert.ok(loaded, 'commit must be persisted across SQLite reopen');
      assert.equal(loaded.baseId, root.baseId);
      const reopenedBase = immutableBase({ ...root.identity });
      assert.equal(reopenedBase.baseId, root.baseId, 'same PDF + semantic anchors map to the same immutable base');
      const reopened = new SpatialWorkspace(reopenedBase);
      const started = performance.now();
      reopened.restore(loaded);
      const elapsed = performance.now() - started;
      assert.ok(elapsed < 100, `reopen restore took ${elapsed.toFixed(1)}ms`);
      assert.deepEqual(reopened.snapshot(), commit.objects);
      const chart = reopened.snapshot().find((o) => o.id === 'obj-1')!;
      assert.equal(chart.box.x, 120);
      assert.equal(chart.style.fill, '#ffffff');
    } finally {
      reader.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('InMemorySpatialStore mirrors the durable store contract', () => {
  const root = base();
  const ws = new SpatialWorkspace(root);
  for (let i = 0; i < 40; i += 1) {
    ws.mutate({ kind: 'upsert', object: object(`obj-${i}`, `图${i}`) });
  }
  const commit = ws.commit('bulk');
  const store = new InMemorySpatialStore();
  store.putCommit(commit);
  assert.deepEqual(store.getCommit(commit.id), commit);
  assert.equal(store.listCommits(root.baseId)[0]?.id, commit.id);
  assert.equal(store.putLww('branch', 'reading', 10), true);
  assert.equal(store.putLww('branch', 'stale', 9), false);
  assert.deepEqual(store.getLww('branch'), { value: 'reading', ts: 10 });
  store.close();
});

test('SQLite state uses optimistic versions and history blobs are paged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inframe-layerfs-lock-'));
  const store = await openSqliteSpatialStore(join(dir, 'state.db'));
  try {
    const baseId = base().baseId;
    const first = store.writeState(baseId, { summary: 'v1' }, 0);
    assert.deepEqual(first, { ok: true, version: 1 });
    const stale = store.writeState(baseId, { summary: 'stale' }, 0);
    assert.deepEqual(stale, { ok: false, version: 1 });
    const second = store.writeState(baseId, { summary: 'v2' }, 1);
    assert.deepEqual(second, { ok: true, version: 2 });
    assert.deepEqual(store.readState(baseId), { version: 2, value: { summary: 'v2' } });

    for (let i = 1; i <= 3; i += 1) {
      store.putHistoryBlob({
        id: `blob-${i}`,
        baseId,
        kind: 'roi',
        createdAt: i,
        payload: { i },
      });
    }
    const page1 = store.listHistoryBlobs(baseId, 0, 2);
    assert.deepEqual(page1.map((blob) => blob.id), ['blob-3', 'blob-2']);
    assert.deepEqual(store.listHistoryBlobs(baseId, 2, 2).map((blob) => blob.id), ['blob-1']);
    assert.deepEqual(store.getHistoryBlob('blob-2')?.payload, { i: 2 });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
