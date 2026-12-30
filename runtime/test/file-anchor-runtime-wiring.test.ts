import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { NewtypeRuntime } from '../src/bridge.js';
import { FileAnchorStore, resolveFileAnchorKey } from '../src/file-anchor-store.js';
import { compileSpatialPatch } from '../src/spatial-patch.js';
import type { Rect } from '../src/types.js';

const BOUNDS: Rect = { x: 100, y: 100, width: 160, height: 80 };

test('file-anchor hooks are inert by default and allocate no store or snapshot state', async () => {
  const runtime = new NewtypeRuntime();
  assert.equal(runtime.fileAnchorStore, null);
  const anchor = resolveFileAnchorKey('/docs/default-off.pdf');
  const internals = runtime as unknown as { spatialSnapshotValue: unknown };
  assert.equal(internals.spatialSnapshotValue, null);
  assert.equal(runtime.loadFileAnchorState(anchor), undefined);
  assert.equal(runtime.saveFileAnchorState(anchor, { activeCowBranchRef: 'review' }), undefined);
  assert.equal(runtime.rebindFileAnchorState(anchor), undefined);
  assert.equal(runtime.snapshotFileAnchorState(anchor), undefined);
  assert.equal(internals.spatialSnapshotValue, null, 'inert snapshot hook must not lazily initialize CoW state');
  await runtime.start();
  runtime.paint({ op: 'upsert', id: 'default-off-card', rect: BOUNDS, kind: 'text', content: 'safe' });
  assert.equal(runtime.fileAnchorStore, null);
  await runtime.stop();
});

test('reopening the same document anchor restores the CoW branch ref and annotation snapshot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'newtype-file-anchor-wiring-'));
  const filePath = join(dir, 'file-anchors.json');
  try {
    const runtime = new NewtypeRuntime({ fileAnchorStore: new FileAnchorStore({ filePath }) });
    await runtime.start();
    runtime.paint({ op: 'upsert', id: 'chart', rect: BOUNDS, kind: 'diagram', content: '<svg/>' });
    const patch = compileSpatialPatch({
      elementId: 'chart',
      originalBounds: BOUNDS,
      targetBounds: { ...BOUNDS, x: BOUNDS.x + 20 },
      annotations: [{ nx: 0.5, ny: 0.5, label: 'peak' }],
    });
    runtime.ingestUiEvents([{ cardId: 'chart', action: 'spatial_patch', data: patch, tsMs: Date.now() }]);
    runtime.spatialSnapshots.createBranch('review');
    const anchor = resolveFileAnchorKey('/docs/manual.pdf');
    const saved = runtime.snapshotFileAnchorState(anchor, 'pdf:manual');
    assert.ok(saved);
    assert.equal(saved.state.activeCowBranchRef, 'review@' + runtime.spatialSnapshots.version);
    const notes = saved.state.spatialNotes as unknown as Array<{
      elementId: string;
      bounds: Rect;
      annotations: Array<{ label?: string; nx: number; ny: number }>;
    }>;
    assert.equal(notes.length, 1);
    assert.equal(notes[0]?.elementId, 'chart');
    assert.equal(notes[0]?.annotations[0]?.label, 'peak');
    assert.equal(saved.state.overlayPatchRecords.length > 0, true);
    await runtime.stop();

    const reopenedStore = new FileAnchorStore({ filePath });
    assert.equal(reopenedStore.loadStatus, 'loaded');
    const reopened = new NewtypeRuntime({ fileAnchorStore: reopenedStore });
    const restored = reopened.loadFileAnchorState(anchor);
    assert.ok(restored);
    assert.deepEqual(restored.state, saved.state);
    assert.equal(restored.anchor.canonicalPath, anchor.canonicalPath);
    await reopened.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a renamed/moved document rebinds through content-hash fallback and preserves its anchored state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'newtype-file-anchor-wiring-'));
  const filePath = join(dir, 'file-anchors.json');
  try {
    const oldAnchor = resolveFileAnchorKey({ path: '/docs/old-name.pdf', contentHash: 'sha256:deadbeef' });
    const newAnchor = resolveFileAnchorKey({ path: '/docs/new-name.pdf', contentHash: 'sha256:deadbeef' });
    const runtime = new NewtypeRuntime({ fileAnchorStore: new FileAnchorStore({ filePath }) });
    const saved = runtime.saveFileAnchorState(oldAnchor, {
      overlayPatchRecords: [{ id: 'patch-1' }],
      spatialNotes: [{ id: 'note-1', text: 'keep me' }],
      activeCowBranchRef: 'review@3',
    });
    assert.ok(saved);
    await runtime.stop();

    const reopened = new NewtypeRuntime({ fileAnchorStore: new FileAnchorStore({ filePath }) });
    const rebound = reopened.rebindFileAnchorState('/docs/old/missing-location.pdf', newAnchor);
    assert.ok(rebound);
    assert.equal(rebound.key, newAnchor.key);
    assert.equal(rebound.state.activeCowBranchRef, 'review@3');
    assert.deepEqual(rebound.state.spatialNotes, saved.state.spatialNotes);
    assert.equal(reopened.loadFileAnchorState(oldAnchor), undefined);
    assert.deepEqual(reopened.loadFileAnchorState(newAnchor), rebound);
    await reopened.stop();

    const persisted = new FileAnchorStore({ filePath });
    assert.ok(persisted.load(newAnchor));
    assert.equal(persisted.load(oldAnchor), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a corrupt file-anchor store fails open so the runtime and hooks still work', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'newtype-file-anchor-wiring-'));
  const filePath = join(dir, 'file-anchors.json');
  try {
    writeFileSync(filePath, '{ definitely not valid json', 'utf8');
    const store = new FileAnchorStore({ filePath });
    assert.equal(store.loadStatus, 'corrupt');
    const runtime = new NewtypeRuntime({ fileAnchorStore: store });
    const anchor = resolveFileAnchorKey('/docs/recovered.pdf');
    assert.equal(runtime.loadFileAnchorState(anchor), undefined);
    await runtime.start();
    runtime.paint({ op: 'upsert', id: 'recovered-card', rect: BOUNDS, kind: 'text', content: 'still alive' });
    const saved = runtime.saveFileAnchorState(anchor, {
      activeCowBranchRef: 'review@1',
      spatialNotes: [{ id: 'note-recovered', text: 'recovered' }],
    });
    assert.ok(saved);
    assert.equal(store.loadStatus, 'loaded');
    const persisted = new FileAnchorStore({ filePath });
    assert.equal(persisted.loadStatus, 'loaded');
    assert.deepEqual(persisted.load(anchor), saved);
    await runtime.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
