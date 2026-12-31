import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { InMemorySpatialLayerFS, openSqliteSpatialLayerFS, spatialEntryHash } from '../src/spatial-layerfs.js';
import type { PaintOp } from '../src/types.js';

const rect = { x: 0, y: 0, width: 40, height: 20 };

function upsert(id: string, content: string): PaintOp {
  return { op: 'upsert', id, rect, kind: 'callout', content };
}

function contentOf(entries: readonly { entryId: string; op: PaintOp }[], id: string): string | undefined {
  const op = entries.find((entry) => entry.entryId === id)?.op;
  return op?.op === 'upsert' ? op.content : undefined;
}

class ProbeSpatialLayerFS extends InMemorySpatialLayerFS {
  cacheKeys(): string[] {
    return [...this.historyBlobs.keys()];
  }
}

test('SQLite entry-level dedupe: 50 large cards, 100 single-card commits', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'newtype-layerfs-dedupe-'));
  const dbPath = path.join(dir, 'spatial.sqlite');
  const hostKey = 'dedupe-host';
  const host = { hostKey };
  const card = (i: number, revision: number): PaintOp => ({
    op: 'upsert',
    id: 'card-' + i,
    rect,
    kind: 'callout',
    content: JSON.stringify({ card: i, revision, payload: 'x'.repeat(6000) }),
  });
  try {
    const store = await openSqliteSpatialLayerFS(dbPath);
    for (let i = 0; i < 50; i += 1) store.applyFast(host, card(i, 0), 'main', 1000 + i);
    store.commit(hostKey, 'main', 'base', 1100);
    for (let n = 0; n < 100; n += 1) {
      const i = n % 50;
      const ts = 2000 + n * 2;
      store.applyFast(host, card(i, n + 1), 'main', ts);
      store.commit(hostKey, 'main', 'edit-' + i + '-' + n, ts + 1);
    }
    assert.equal(store.listCommits(hostKey).length, 101);
    const before = store.status(hostKey, 'main')!.entries;
    const beforeBase = store.status(hostKey, 'main')!.baseCommitId;
    assert.equal(before.length, 50);
    for (let i = 0; i < 50; i += 1) {
      const entry = before.find((candidate) => candidate.entryId === 'card-' + i)!;
      assert.equal(
        entry.op.op === 'upsert' && entry.op.content,
        JSON.stringify({ card: i, revision: i + 51, payload: 'x'.repeat(6000) }),
      );
    }
    store.close();

    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    const objects = db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(LENGTH(op_json)), 0) AS bytes FROM spatial_objects').get() as { count: number; bytes: number };
    const commits = db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(LENGTH(entries_json)), 0) AS bytes FROM spatial_commits').get() as { count: number; bytes: number };
    assert.equal(Number(objects.count), 150); // 50 base entries + 100 modified entries
    assert.equal(Number(commits.count), 101);
    const naiveBytes = 101 * 50 * 6000;
    assert.ok(Number(objects.bytes) + Number(commits.bytes) < naiveBytes / 10);
    assert.ok(Number(commits.bytes) < 1_000_000); // lightweight manifests, no card payloads
    const row = db.prepare('SELECT entries_json FROM spatial_commits ORDER BY created_ts DESC LIMIT 1').get() as { entries_json: string };
    const manifest = JSON.parse(row.entries_json) as Record<string, string>;
    assert.equal(Object.keys(manifest).length, 50);
    assert.equal(JSON.stringify(manifest).includes('xxxx'), false);
    assert.equal(Object.values(manifest).every((hash) => /^[0-9a-f]{64}$/.test(hash)), true);
    const card0 = before.find((entry) => entry.entryId === 'card-0')!;
    assert.equal(manifest['card-0'], spatialEntryHash(card0));
    const lookup = db.prepare('SELECT op_json FROM spatial_objects WHERE entry_hash = ?');
    for (const hash of Object.values(manifest)) {
      assert.ok(lookup.get(hash) as { op_json: string } | undefined);
    }
    db.close();

    const reopened = await openSqliteSpatialLayerFS(dbPath);
    const mounted = reopened.mount(host, 'main', 9000);
    assert.equal(mounted.baseCommitId, beforeBase);
    assert.deepEqual(mounted.entries, before);
    for (const commit of reopened.listCommits(hostKey)) assert.equal(commit.entries.length, 50);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('Spatial LayerFS merge reports delete/modify conflicts without losing data', () => {
  const store = new InMemorySpatialLayerFS();
  const hostKey = 'merge-delete-host';
  const host = { hostKey };
  store.apply(host, upsert('a', 'A0'), 'main', 100);
  store.apply(host, upsert('b', 'B0'), 'main', 101);
  store.commit(hostKey, 'main', 'base', 110);
  store.branch(hostKey, 'main', 'other');
  store.apply(host, { op: 'remove', id: 'a' }, 'main', 200);
  store.commit(hostKey, 'main', 'delete a', 210);
  store.apply(host, upsert('a', 'A-other'), 'other', 220);
  store.commit(hostKey, 'other', 'edit a', 230);
  const blocked = store.merge(hostKey, 'other', 'main');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.conflicts.length, 1);
  const conflict = blocked.conflicts[0]!;
  assert.equal(conflict.entryId, 'a');
  assert.equal(conflict.kind, 'target-deleted');
  assert.equal(conflict.base?.entryId, 'a');
  assert.equal(conflict.source?.entryId, 'a');
  assert.equal(conflict.target, undefined);
  assert.equal(contentOf(store.status(hostKey, 'main')!.entries, 'a'), undefined); // untouched
  const resolved = store.merge(hostKey, 'other', 'main', { resolutions: { a: 'source' } });
  assert.equal(resolved.ok, true);
  assert.equal(contentOf(store.status(hostKey, 'main')!.entries, 'a'), 'A-other');
  assert.equal(contentOf(store.status(hostKey, 'main')!.entries, 'b'), 'B0');
});
test('SQLite 3-way merge commit persists entry manifests and reloads', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'newtype-layerfs-merge-'));
  const dbPath = path.join(dir, 'spatial.sqlite');
  const hostKey = 'sqlite-merge-host';
  const host = { hostKey };
  try {
    const store = await openSqliteSpatialLayerFS(dbPath);
    store.apply(host, upsert('a', 'A0'), 'main', 100);
    store.apply(host, upsert('b', 'B0'), 'main', 101);
    store.commit(hostKey, 'main', 'base', 110);
    store.branch(hostKey, 'main', 'feature');
    store.apply(host, upsert('a', 'A1'), 'feature', 200);
    store.commit(hostKey, 'feature', 'feature edit', 210);
    store.apply(host, upsert('b', 'B1'), 'main', 300);
    store.commit(hostKey, 'main', 'main edit', 310);
    const merged = store.merge(hostKey, 'feature', 'main', { nowTs: 400 });
    assert.equal(merged.ok, true);
    assert.equal(merged.mergeCommit?.entries.length, 2);
    store.close();
    const reopened = await openSqliteSpatialLayerFS(dbPath);
    const mounted = reopened.mount(host, 'main', 500);
    assert.equal(mounted.baseCommitId, merged.mergeCommit?.commitId);
    assert.equal(contentOf(mounted.entries, 'a'), 'A1');
    assert.equal(contentOf(mounted.entries, 'b'), 'B1');
    assert.equal(reopened.listCommits(hostKey).length, 4);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite Spatial LayerFS keeps reading legacy entries_json commits and migrates spatial_objects', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'newtype-layerfs-legacy-'));
  const dbPath = path.join(dir, 'spatial.sqlite');
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE spatial_objects (content_hash TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE spatial_commits (
        commit_id TEXT PRIMARY KEY,
        host_key TEXT NOT NULL,
        branch TEXT NOT NULL,
        parent_commit_id TEXT,
        label TEXT NOT NULL,
        entries_hash TEXT NOT NULL,
        entries_json TEXT NOT NULL,
        created_ts INTEGER NOT NULL
      );
      CREATE TABLE spatial_heads (
        host_key TEXT NOT NULL,
        branch TEXT NOT NULL,
        commit_id TEXT NOT NULL,
        PRIMARY KEY (host_key, branch)
      );
    `);
    const legacyEntry: { entryId: string; op: PaintOp; createdTs: number; updatedTs: number } = {
      entryId: 'legacy-1',
      op: { op: 'upsert', id: 'legacy-1', rect, kind: 'callout', content: 'legacy note' },
      createdTs: 100,
      updatedTs: 100,
    };
    const legacyJson = JSON.stringify([legacyEntry]);
    db.prepare('INSERT INTO spatial_commits (commit_id, host_key, branch, parent_commit_id, label, entries_hash, entries_json, created_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('legacy-commit', 'legacy-host', 'main', null, 'legacy snapshot', 'legacy-entries-hash', legacyJson, 500);
    db.prepare('INSERT INTO spatial_heads (host_key, branch, commit_id) VALUES (?, ?, ?)')
      .run('legacy-host', 'main', 'legacy-commit');
    db.prepare('INSERT INTO spatial_objects (content_hash, json) VALUES (?, ?)')
      .run('legacy-entries-hash', legacyJson);
    db.close();

    const store = await openSqliteSpatialLayerFS(dbPath);
    const mounted = store.mount({ hostKey: 'legacy-host' }, 'main', 600);
    assert.equal(mounted.baseCommitId, 'legacy-commit');
    assert.equal(mounted.entries.length, 1);
    assert.equal(contentOf(mounted.entries, 'legacy-1'), 'legacy note');
    const legacyCommit = store.listCommits('legacy-host').find((commit) => commit.commitId === 'legacy-commit');
    assert.equal(legacyCommit?.entries.length, 1);
    assert.equal(legacyCommit?.entries[0]?.entryId, 'legacy-1');
    store.close();

    const raw = new DatabaseSync(dbPath);
    const columns = raw.prepare('PRAGMA table_info(spatial_objects)').all() as Array<{ name: string }>;
    assert.equal(columns.some((column) => column.name === 'entry_hash'), true);
    const migrated = raw.prepare('SELECT op_json FROM spatial_objects WHERE entry_hash = ?').get(spatialEntryHash(legacyEntry)) as { op_json: string } | undefined;
    assert.ok(migrated);
    assert.equal(JSON.parse(migrated.op_json).entryId, 'legacy-1');
    raw.close();

    const again = await openSqliteSpatialLayerFS(dbPath);
    again.mount({ hostKey: 'legacy-host' }, 'main', 700);
    again.apply({ hostKey: 'legacy-host' }, upsert('legacy-1', 'legacy edited'), 'main', 800);
    const committed = again.commit('legacy-host', 'main', 'legacy follow-up', 810);
    assert.equal(committed.alreadyExisted, false);
    assert.equal(committed.commit.parentCommitId, 'legacy-commit');
    again.close();

    const reopened = await openSqliteSpatialLayerFS(dbPath);
    const after = reopened.mount({ hostKey: 'legacy-host' }, 'main', 900);
    assert.equal(contentOf(after.entries, 'legacy-1'), 'legacy edited');
    assert.equal(reopened.listCommits('legacy-host').length, 2);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Spatial LayerFS 3-way merge auto-merges non-overlapping edits', () => {
  const store = new InMemorySpatialLayerFS();
  const hostKey = 'merge-host';
  const host = { hostKey };
  store.apply(host, upsert('a', 'A0'), 'main', 100);
  store.apply(host, upsert('b', 'B0'), 'main', 101);
  const base = store.commit(hostKey, 'main', 'base', 110).commit;

  assert.equal(store.branch(hostKey, 'main', 'feature'), true);
  store.apply(host, upsert('a', 'A1'), 'feature', 200);
  const feature = store.commit(hostKey, 'feature', 'feature edit', 210).commit;

  store.apply(host, upsert('b', 'B1'), 'main', 300);
  const main = store.commit(hostKey, 'main', 'main edit', 310).commit;

  const merged = store.merge(hostKey, 'feature', 'main', { nowTs: 400 });
  assert.equal(merged.ok, true);
  assert.equal(merged.alreadyUpToDate, false);
  assert.equal(merged.conflicts.length, 0);
  assert.equal(merged.baseCommitId, base.commitId);
  assert.equal(merged.sourceCommitId, feature.commitId);
  assert.equal(merged.targetCommitId, main.commitId);
  assert.ok(merged.mergeCommit);
  assert.equal(merged.mergeCommit.parentCommitId, main.commitId);
  assert.equal(merged.mergeCommit.branch, 'main');
  const status = store.status(hostKey, 'main')!;
  assert.equal(status.baseCommitId, merged.mergeCommit.commitId);
  assert.equal(contentOf(status.entries, 'a'), 'A1');
  assert.equal(contentOf(status.entries, 'b'), 'B1');
  assert.equal(status.uncommittedCount, 0);
  assert.equal(contentOf(store.status(hostKey, 'feature')!.entries, 'b'), 'B0'); // source untouched
  assert.equal(store.listCommits(hostKey).length, 4);
  // A second merge sees the source already contained in the target.
  assert.equal(store.merge(hostKey, 'feature', 'main').alreadyUpToDate, true);
  // Applying after merge continues from the merge commit.
  store.apply(host, upsert('a', 'A2'), 'main', 500);
  const next = store.commit(hostKey, 'main', 'after merge', 510).commit;
  assert.equal(next.parentCommitId, merged.mergeCommit.commitId);
});

test('Spatial LayerFS 3-way merge returns structured conflicts and honors explicit resolutions', () => {
  const store = new InMemorySpatialLayerFS();
  const hostKey = 'merge-conflict-host';
  const host = { hostKey };
  store.apply(host, upsert('a', 'A0'), 'main', 100);
  store.apply(host, upsert('b', 'B0'), 'main', 101);
  const base = store.commit(hostKey, 'main', 'base', 110).commit;
  store.branch(hostKey, 'main', 'other');

  store.apply(host, upsert('a', 'A-main'), 'main', 200);
  const main = store.commit(hostKey, 'main', 'main edit', 210).commit;
  store.apply(host, upsert('a', 'A-other'), 'other', 220);
  const other = store.commit(hostKey, 'other', 'other edit', 230).commit;

  const blocked = store.merge(hostKey, 'other', 'main', { nowTs: 300 });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'conflicts');
  assert.equal(blocked.conflicts.length, 1);
  const conflict = blocked.conflicts[0]!;
  assert.equal(conflict.entryId, 'a');
  assert.equal(conflict.kind, 'both-modified');
  assert.equal(conflict.baseHash, spatialEntryHash(base.entries.find((entry) => entry.entryId === 'a')!));
  assert.equal(conflict.source?.entryId, 'a');
  assert.equal(contentOf([conflict.source!], 'a'), 'A-other');
  assert.equal(contentOf([conflict.target!], 'a'), 'A-main');
  // Blocked merge never overwrites the target workspace or head.
  assert.equal(store.status(hostKey, 'main')!.baseCommitId, main.commitId);
  assert.equal(contentOf(store.status(hostKey, 'main')!.entries, 'a'), 'A-main');
  assert.equal(blocked.targetCommitId, main.commitId);

  // Choosing target keeps the target content and creates no extra commit.
  const chooseTarget = store.merge(hostKey, 'other', 'main', { nowTs: 350, resolutions: { a: 'target' } });
  assert.equal(chooseTarget.ok, true);
  assert.equal(chooseTarget.alreadyUpToDate, true);
  assert.equal(contentOf(store.status(hostKey, 'main')!.entries, 'a'), 'A-main');

  // Choosing source applies the source entry and commits on the target branch.
  const resolved = store.merge(hostKey, 'other', 'main', { nowTs: 400, resolutions: { a: 'source' } });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.alreadyUpToDate, false);
  assert.equal(resolved.conflicts.length, 0);
  assert.equal(contentOf(store.status(hostKey, 'main')!.entries, 'a'), 'A-other');
  assert.equal(contentOf(store.status(hostKey, 'main')!.entries, 'b'), 'B0');
  assert.equal(resolved.mergeCommit?.parentCommitId, main.commitId);
  assert.equal(resolved.baseCommitId, base.commitId);
  assert.equal(other.parentCommitId, base.commitId);
});
test('Spatial LayerFS merge converges identical semantic edits made at different times', () => {
  const store = new InMemorySpatialLayerFS();
  const hostKey = 'merge-same-content-host';
  const host = { hostKey };
  store.apply(host, upsert('a', 'A0'), 'main', 100);
  store.commit(hostKey, 'main', 'base', 110);
  store.branch(hostKey, 'main', 'other');
  store.apply(host, upsert('a', 'A1'), 'main', 200);
  store.commit(hostKey, 'main', 'main edit', 210);
  store.apply(host, upsert('a', 'A1'), 'other', 300);
  store.commit(hostKey, 'other', 'same edit', 310);
  const merged = store.merge(hostKey, 'other', 'main');
  assert.equal(merged.ok, true);
  assert.equal(merged.conflicts.length, 0);
  assert.equal(contentOf(store.status(hostKey, 'main')!.entries, 'a'), 'A1');
});

test('historyBlobs LRU evicts cold payloads and SQLite reloads them on demand', async () => {
  const memory = new ProbeSpatialLayerFS(256, 2);
  const a = memory.putHistoryBlob('roi', { n: 1 }, 100);
  const b = memory.putHistoryBlob('roi', { n: 2 }, 101);
  assert.deepEqual(memory.cacheKeys(), [a.blobHash, b.blobHash]);
  assert.deepEqual(memory.getHistoryBlob(a.blobHash), { n: 1 }); // refresh A to MRU
  const c = memory.putHistoryBlob('roi', { n: 3 }, 102);
  assert.deepEqual(memory.cacheKeys(), [a.blobHash, c.blobHash]); // B evicted, not A
  assert.equal(memory.getHistoryBlob(b.blobHash), undefined); // no durable backing store in memory
  assert.equal(memory.cacheKeys().length, 2);

  const dir = mkdtempSync(path.join(tmpdir(), 'newtype-layerfs-lru-'));
  const dbPath = path.join(dir, 'spatial.sqlite');
  try {
    const store = await openSqliteSpatialLayerFS(dbPath, { maxHistoryBlobCache: 2 });
    const ra = store.putHistoryBlob('roi', { n: 1 }, 100);
    store.putHistoryBlob('roi', { n: 2 }, 101);
    const rc = store.putHistoryBlob('roi', { n: 3 }, 102); // ra is the LRU entry and is evicted
    assert.deepEqual(store.getHistoryBlob(ra.blobHash), { n: 1 }); // reloaded from SQLite
    assert.deepEqual(store.getHistoryBlob(rc.blobHash), { n: 3 });
    assert.equal(store.putHistoryBlob('roi', { n: 1 }, 103).blobHash, ra.blobHash);
    store.close();

    const reopened = await openSqliteSpatialLayerFS(dbPath, { maxHistoryBlobCache: 2 });
    assert.deepEqual(reopened.getHistoryBlob(ra.blobHash), { n: 1 }); // cold cache after reopen
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
