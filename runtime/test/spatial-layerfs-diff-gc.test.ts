import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { InMemorySpatialLayerFS, openSqliteSpatialLayerFS, spatialEntryHash, type SpatialWorkspaceEntry } from '../src/spatial-layerfs.js';
import type { PaintOp } from '../src/types.js';

const rect = { x: 0, y: 0, width: 40, height: 20 };
function upsert(id: string, content: string): PaintOp {
  return { op: 'upsert', id, rect, kind: 'callout', content };
}
function contentOf(entries: readonly SpatialWorkspaceEntry[], id: string): string | undefined {
  const op = entries.find((entry) => entry.entryId === id)?.op;
  return op?.op === 'upsert' ? op.content : undefined;
}
class ProbeInMemorySpatialLayerFS extends InMemorySpatialLayerFS {
  addOrphanObject(entry: SpatialWorkspaceEntry): void { this.internEntry(entry); }
  hasObject(hash: string): boolean { return this.entryObjects.has(hash); }
}
function makingEntry(id: string, content: string): SpatialWorkspaceEntry {
  return { entryId: id, op: upsert(id, content), createdTs: 500, updatedTs: 500 };
}

test('durable diff compares committed snapshots: added/removed/modified/unchanged and reverse', () => {
  const store = new InMemorySpatialLayerFS();
  const hostKey = 'diff-host'; const host = { hostKey };
  store.apply(host, upsert('a', 'A0'), 'main', 100);
  store.apply(host, upsert('b', 'B0'), 'main', 101);
  store.apply(host, upsert('keep', 'S0'), 'main', 102);
  const base = store.commit(hostKey, 'main', 'base', 110).commit;
  store.apply(host, upsert('a', 'A1'), 'main', 200);
  store.apply(host, { op: 'remove', id: 'b' }, 'main', 201);
  store.apply(host, upsert('c', 'C0'), 'main', 202);
  const next = store.commit(hostKey, 'main', 'next', 210).commit;
  // Make an uncommitted edit: diff must stay a pure committed-snapshot comparison, not use undoStack.
  store.apply(host, upsert('a', 'UNCOMMITTED'), 'main', 250);
  const diff = store.diff(base.commitId, next.commitId)!;
  assert.ok(diff);
  assert.equal(diff.fromCommitId, base.commitId);
  assert.equal(diff.toCommitId, next.commitId);
  assert.deepEqual(diff.added.map((entry) => entry.entryId), ['c']);
  assert.deepEqual(diff.removed.map((entry) => entry.entryId), ['b']);
  assert.deepEqual(diff.modified.map((entry) => entry.entryId), ['a']);
  assert.equal(contentOf([diff.modified[0]!.before], 'a'), 'A0');
  assert.equal(contentOf([diff.modified[0]!.after], 'a'), 'A1');
  assert.equal(diff.unchangedCount, 1);
  const reverse = store.diff(next.commitId, base.commitId)!;
  assert.deepEqual(reverse.added.map((entry) => entry.entryId), ['b']);
  assert.deepEqual(reverse.removed.map((entry) => entry.entryId), ['c']);
  assert.equal(contentOf([reverse.modified[0]!.before], 'a'), 'A1');
  assert.equal(contentOf([reverse.modified[0]!.after], 'a'), 'A0');
  const same = store.diff(base.commitId, base.commitId)!;
  assert.equal(same.added.length + same.removed.length + same.modified.length, 0);
  assert.equal(same.unchangedCount, 3);
  assert.equal(store.diff('missing-a', next.commitId), undefined);
  assert.equal(store.diff(base.commitId, 'missing-b'), undefined);
});

test('SQLite diff survives close/reopen without any in-memory undoStack', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'newtype-diff-reopen-'));
  const dbPath = path.join(dir, 'spatial.sqlite'); const hostKey = 'reopen-diff-host'; const host = { hostKey };
  try {
    const store = await openSqliteSpatialLayerFS(dbPath);
    store.apply(host, upsert('a', 'A0'), 'main', 100);
    store.apply(host, upsert('stay', 'S0'), 'main', 101);
    const base = store.commit(hostKey, 'main', 'base', 110).commit;
    store.branch(hostKey, 'main', 'feature');
    store.apply(host, upsert('a', 'A1'), 'feature', 200);
    store.apply(host, upsert('added', 'NEW'), 'feature', 201);
    const feature = store.commit(hostKey, 'feature', 'feature', 210).commit;
    store.apply(host, { op: 'remove', id: 'stay' }, 'main', 220);
    const mainNext = store.commit(hostKey, 'main', 'delete stay', 230).commit;
    store.close();
    const reopened = await openSqliteSpatialLayerFS(dbPath);
    const diff = reopened.diff(base.commitId, feature.commitId)!;
    assert.ok(diff);
    assert.deepEqual(diff.added.map((entry) => entry.entryId), ['added']);
    assert.deepEqual(diff.removed, []);
    assert.deepEqual(diff.modified.map((entry) => entry.entryId), ['a']);
    assert.equal(contentOf([diff.modified[0]!.before], 'a'), 'A0');
    assert.equal(contentOf([diff.modified[0]!.after], 'a'), 'A1');
    assert.equal(diff.unchangedCount, 1);
    const mainDiff = reopened.diff(base.commitId, mainNext.commitId)!;
    assert.equal(mainDiff.removed.length, 1); assert.equal(mainDiff.removed[0]!.entryId, 'stay');
    reopened.applyFast(host, upsert('a', 'UNCOMMITTED'), 'feature', 300);
    assert.deepEqual(reopened.diff(base.commitId, feature.commitId)!.added.map((entry) => entry.entryId), ['added']);
    reopened.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('in-memory GC: dry-run leaves data intact, then reachable objects/blobs kept and unreachable reclaimed', () => {
  const store = new ProbeInMemorySpatialLayerFS(); const hostKey = 'gc-memory-host'; const host = { hostKey };
  const keepBlob = store.putHistoryBlob('keep', { title: 'root' }, 10);
  const childBlob = store.putHistoryBlob('child', { child: true }, 11);
  const containerBlob = store.putHistoryBlob('container', { childHash: childBlob.blobHash }, 12);
  store.updateStateOptimistic(hostKey, 'main', { artifact: keepBlob.blobHash, computed: containerBlob.blobHash }, 0, 20);
  store.apply(host, upsert('kept', `entry-ref:${keepBlob.blobHash}`), 'main', 30);
  store.commit(hostKey, 'main', 'root', 40);
  const orphanBlob = store.putHistoryBlob('orphan', { lost: true }, 50);
  const orphanEntry = makingEntry('orphan-entry', 'ORPHAN'); const orphanHash = spatialEntryHash(orphanEntry);
  store.addOrphanObject(orphanEntry);
  const dry = store.gc({ dryRun: true });
  assert.equal(dry.ok, true); assert.equal(dry.dryRun, true);
  assert.equal(dry.objects.unreachable, 1); assert.equal(dry.historyBlobs.unreachable, 1);
  assert.equal(dry.deletedObjects, 0); assert.equal(dry.deletedHistoryBlobs, 0);
  assert.equal(dry.wouldDeleteObjects, 1); assert.equal(dry.wouldDeleteHistoryBlobs, 1); assert.ok(dry.wouldReclaimBytes > 0);
  assert.equal(store.hasObject(orphanHash), true); assert.ok(store.getHistoryBlob(orphanBlob.blobHash));
  const actual = store.gc();
  assert.equal(actual.ok, true); assert.equal(actual.deletedObjects, 1); assert.equal(actual.deletedHistoryBlobs, 1);
  assert.ok(actual.reclaimedBytes > 0);
  assert.equal(store.hasObject(orphanHash), false); assert.equal(store.getHistoryBlob(orphanBlob.blobHash), undefined);
  assert.ok(store.getHistoryBlob(keepBlob.blobHash));
  assert.ok(store.getHistoryBlob(containerBlob.blobHash));
  assert.ok(store.getHistoryBlob(childBlob.blobHash), 'transitive blob reference is kept');
  assert.ok(store.listHistoryBlobs().entries.length >= 3);
  assert.equal(store.listHistoryBlobs().entries.some((entry) => entry.blobHash === orphanBlob.blobHash), false);
  const commits = store.listCommits(hostKey);
  assert.equal(contentOf(commits[0]!.entries, 'kept')?.includes(keepBlob.blobHash), true);
  assert.equal(store.gc().deletedObjects + store.gc().deletedHistoryBlobs, 0, 'second GC is idempotent');
});

test('SQLite GC is durable after reopen: keeps commit/branch objects and referenced/transitive blobs, removes orphans', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'newtype-gc-sqlite-')); const dbPath = path.join(dir, 'spatial.sqlite');
  const hostKey = 'gc-sqlite-host'; const host = { hostKey };
  try {
    const store = await openSqliteSpatialLayerFS(dbPath);
    const keepBlob = store.putHistoryBlob('keep', { title: 'root' }, 10);
    const childBlob = store.putHistoryBlob('child', { child: true }, 11);
    const containerBlob = store.putHistoryBlob('container', { childHash: childBlob.blobHash }, 12);
    store.updateStateOptimistic(hostKey, 'main', { artifact: keepBlob.blobHash, computed: containerBlob.blobHash }, 0, 20);
    store.apply(host, upsert('a', 'A0'), 'main', 30);
    const base = store.commit(hostKey, 'main', 'base', 40).commit;
    store.branch(hostKey, 'main', 'feature');
    store.apply(host, upsert('b', 'B0'), 'feature', 50);
    const feature = store.commit(hostKey, 'feature', 'feature', 60).commit;
    const orphanBlob = store.putHistoryBlob('orphan', { lost: true }, 70);
    const orphanEntry = makingEntry('orphan-entry', 'ORPHAN'); const orphanHash = spatialEntryHash(orphanEntry);
    store.close();
    const db = new DatabaseSync(dbPath);
    db.prepare('INSERT INTO spatial_objects (entry_hash, op_json) VALUES (?, ?)').run(orphanHash, JSON.stringify(orphanEntry));
    db.close();
    const reopened = await openSqliteSpatialLayerFS(dbPath);
    const dry = reopened.gc({ dryRun: true });
    assert.equal(dry.ok, true); assert.equal(dry.dryRun, true);
    assert.equal(dry.objects.unreachable, 1); assert.equal(dry.historyBlobs.unreachable, 1);
    assert.equal(dry.deletedObjects, 0); assert.equal(dry.deletedHistoryBlobs, 0);
    assert.ok(reopened.getHistoryBlob(orphanBlob.blobHash));
    const actual = reopened.gc();
    assert.equal(actual.ok, true); assert.equal(actual.deletedObjects, 1); assert.equal(actual.deletedHistoryBlobs, 1);
    assert.ok(actual.reclaimedBytes > 0);
    assert.equal(reopened.getHistoryBlob(orphanBlob.blobHash), undefined);
    assert.ok(reopened.getHistoryBlob(keepBlob.blobHash)); assert.ok(reopened.getHistoryBlob(childBlob.blobHash));
    const commits = reopened.listCommits(hostKey);
    assert.equal(commits.length, 2); assert.deepEqual(commits.map((commit) => commit.commitId).sort(), [base.commitId, feature.commitId].sort());
    assert.equal(contentOf(commits.find((commit) => commit.commitId === feature.commitId)!.entries, 'b'), 'B0');
    assert.equal(reopened.diff(base.commitId, feature.commitId)!.added[0]!.entryId, 'b');
    const compacted = reopened.compact();
    assert.equal(compacted.ok, true); assert.equal(compacted.compacted, true);
    reopened.close();
    const check = new DatabaseSync(dbPath);
    assert.equal(check.prepare('SELECT COUNT(*) AS n FROM spatial_objects WHERE entry_hash = ?').get(orphanHash)!.n, 0);
    assert.equal(check.prepare('SELECT COUNT(*) AS n FROM history_blobs WHERE blob_hash = ?').get(orphanBlob.blobHash)!.n, 0);
    check.close();
    const again = await openSqliteSpatialLayerFS(dbPath);
    assert.equal(again.diff(base.commitId, feature.commitId)!.added[0]!.entryId, 'b');
    assert.equal(again.gc().deletedObjects + again.gc().deletedHistoryBlobs, 0, 'GC is idempotent after reopen');
    again.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('SQLite GC fails closed without deleting when a reachable spatial object row is missing', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'newtype-gc-missing-')); const dbPath = path.join(dir, 'spatial.sqlite');
  const hostKey = 'gc-missing-host'; const host = { hostKey };
  try {
    const store = await openSqliteSpatialLayerFS(dbPath);
    store.apply(host, upsert('a', 'A0'), 'main', 100);
    const commit = store.commit(hostKey, 'main', 'base', 110).commit;
    store.close();
    const missingHash = 'f'.repeat(64);
    const db = new DatabaseSync(dbPath);
    const manifest = JSON.parse(db.prepare('SELECT entries_json FROM spatial_commits WHERE commit_id = ?').get(commit.commitId)!.entries_json as string) as Record<string, string>;
    manifest['missing'] = missingHash;
    db.prepare('UPDATE spatial_commits SET entries_json = ? WHERE commit_id = ?').run(JSON.stringify(manifest), commit.commitId);
    const orphanEntry = makingEntry('orphan-entry', 'ORPHAN');
    db.prepare('INSERT INTO spatial_objects (entry_hash, op_json) VALUES (?, ?)').run(spatialEntryHash(orphanEntry), JSON.stringify(orphanEntry));
    db.close();
    const reopened = await openSqliteSpatialLayerFS(dbPath);
    const result = reopened.gc();
    assert.equal(result.ok, false);
    assert.deepEqual(result.missingObjectHashes, [missingHash]);
    assert.equal(result.deletedObjects, 0); assert.equal(result.deletedHistoryBlobs, 0);
    assert.ok(result.errors.some((error) => error.includes('missing reachable spatial_objects')));
    const check = new DatabaseSync(dbPath);
    assert.equal(Number((check.prepare('SELECT COUNT(*) AS n FROM spatial_objects').get() as { n: number }).n), 2);
    check.close();
    assert.throws(() => reopened.listCommits(hostKey), /spatial_objects missing/);
    reopened.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
