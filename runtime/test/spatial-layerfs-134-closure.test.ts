import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { InMemorySpatialLayerFS, openSqliteSpatialLayerFS } from '../src/spatial-layerfs.js';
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
  keys(): string[] {
    return [...this.historyBlobs.keys()];
  }
  sizes(): number[] {
    return [...this.historyBlobs.values()].map((blob) => blob.sizeBytes);
  }
}

function liveHistoryBlobBytes(store: InMemorySpatialLayerFS): number {
  const cache = (store as unknown as { historyBlobs: Map<string, { sizeBytes: number }> }).historyBlobs;
  return [...cache.values()].reduce((sum, blob) => sum + blob.sizeBytes, 0);
}

function blobPayload(n: number, padChars: number): { n: number; pad: string } {
  return { n, pad: 'x'.repeat(padChars) };
}

function payloadBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

test('LayerFS merge covers both-deleted, both-added and delete/modify with branch-independent conflict order', () => {
  const store = new InMemorySpatialLayerFS();
  const hostKey = 'merge-kinds-host';
  const host = { hostKey };
  store.apply(host, upsert('m', 'M0'), 'main', 100);
  store.apply(host, upsert('sd', 'SD0'), 'main', 101);
  store.apply(host, upsert('td', 'TD0'), 'main', 102);
  store.apply(host, upsert('bothdel', 'BD0'), 'main', 103);
  store.commit(hostKey, 'main', 'base', 110);
  store.branch(hostKey, 'main', 'feature');

  store.apply(host, upsert('m', 'M-main'), 'main', 200);
  store.apply(host, upsert('sd', 'SD-main'), 'main', 201);
  store.apply(host, { op: 'remove', id: 'td' }, 'main', 202);
  store.apply(host, { op: 'remove', id: 'bothdel' }, 'main', 203);
  store.apply(host, upsert('both-added-conflict', 'T-conflict'), 'main', 204);
  store.apply(host, upsert('both-added-same', 'same'), 'main', 205);
  store.apply(host, upsert('target-added-only', 'T-only'), 'main', 206);
  const mainHead = store.commit(hostKey, 'main', 'main changes', 210).commit;

  store.apply(host, upsert('m', 'M-feature'), 'feature', 300);
  store.apply(host, { op: 'remove', id: 'sd' }, 'feature', 301);
  store.apply(host, upsert('td', 'TD-feature'), 'feature', 302);
  store.apply(host, { op: 'remove', id: 'bothdel' }, 'feature', 303);
  store.apply(host, upsert('both-added-conflict', 'S-conflict'), 'feature', 304);
  store.apply(host, upsert('both-added-same', 'same'), 'feature', 305);
  store.apply(host, upsert('source-added-only', 'S-only'), 'feature', 306);
  const featureHead = store.commit(hostKey, 'feature', 'feature changes', 310).commit;

  const forward = store.merge(hostKey, 'feature', 'main');
  assert.equal(forward.ok, false);
  assert.equal(forward.reason, 'conflicts');
  assert.equal(forward.targetCommitId, mainHead.commitId);
  assert.deepEqual(
    forward.conflicts.map((conflict) => conflict.entryId),
    ['both-added-conflict', 'm', 'sd', 'td'],
  );
  assert.deepEqual(
    Object.fromEntries(forward.conflicts.map((conflict) => [conflict.entryId, conflict.kind])),
    {
      'both-added-conflict': 'both-added',
      m: 'both-modified',
      sd: 'source-deleted',
      td: 'target-deleted',
    },
  );
  assert.equal(forward.conflicts.some((conflict) => conflict.entryId === 'bothdel'), false);
  assert.equal(forward.conflicts.some((conflict) => conflict.entryId === 'both-added-same'), false);

  // Swapping the argument order must not change conflict ordering; sides and kinds invert.
  const backward = store.merge(hostKey, 'main', 'feature');
  assert.equal(backward.ok, false);
  assert.deepEqual(
    backward.conflicts.map((conflict) => conflict.entryId),
    forward.conflicts.map((conflict) => conflict.entryId),
  );
  assert.equal(backward.conflicts.find((conflict) => conflict.entryId === 'sd')?.kind, 'target-deleted');
  assert.equal(backward.conflicts.find((conflict) => conflict.entryId === 'td')?.kind, 'source-deleted');
  assert.equal(store.status(hostKey, 'main')!.baseCommitId, mainHead.commitId);

  // defaultResolution is a deterministic tie-break; per-entry choices win over it.
  const resolved = store.merge(hostKey, 'feature', 'main', {
    defaultResolution: 'source',
    resolutions: { td: 'target' },
    nowTs: 400,
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.conflicts.length, 0);
  assert.equal(resolved.mergeCommit?.mergedSourceCommitId, featureHead.commitId);
  const entries = store.status(hostKey, 'main')!.entries;
  assert.equal(contentOf(entries, 'm'), 'M-feature');
  assert.equal(contentOf(entries, 'sd'), undefined);
  assert.equal(contentOf(entries, 'td'), undefined);
  assert.equal(contentOf(entries, 'bothdel'), undefined);
  assert.equal(contentOf(entries, 'both-added-conflict'), 'S-conflict');
  assert.equal(contentOf(entries, 'both-added-same'), 'same');
  assert.equal(contentOf(entries, 'source-added-only'), 'S-only');
  assert.equal(contentOf(entries, 'target-added-only'), 'T-only');

  const repeated = store.merge(hostKey, 'feature', 'main');
  assert.equal(repeated.ok, true);
  assert.equal(repeated.alreadyUpToDate, true);
  assert.deepEqual(repeated.conflicts, []);
  assert.equal(store.listCommits(hostKey).length, 4);
});

test('LayerFS merge defaultResolution applies only where no explicit resolution exists', () => {
  const store = new InMemorySpatialLayerFS();
  const hostKey = 'merge-default-resolution-host';
  const host = { hostKey };
  store.apply(host, upsert('a', 'A0'), 'main', 100);
  store.apply(host, upsert('b', 'B0'), 'main', 101);
  store.commit(hostKey, 'main', 'base', 110);
  store.branch(hostKey, 'main', 'feature');
  store.apply(host, upsert('a', 'A-main'), 'main', 200);
  store.apply(host, upsert('b', 'B-main'), 'main', 201);
  store.commit(hostKey, 'main', 'main edits', 210);
  store.apply(host, upsert('a', 'A-feature'), 'feature', 300);
  store.apply(host, upsert('b', 'B-feature'), 'feature', 301);
  store.commit(hostKey, 'feature', 'feature edits', 310);

  const merged = store.merge(hostKey, 'feature', 'main', {
    defaultResolution: 'target',
    resolutions: { a: 'source' },
  });
  assert.equal(merged.ok, true);
  const entries = store.status(hostKey, 'main')!.entries;
  assert.equal(contentOf(entries, 'a'), 'A-feature');
  assert.equal(contentOf(entries, 'b'), 'B-main');
  assert.equal(store.merge(hostKey, 'feature', 'main').alreadyUpToDate, true);
});

test('LayerFS merge compares semantic entry JSON so timestamp-only rewrites are not conflicts', () => {
  const store = new InMemorySpatialLayerFS();
  const hostKey = 'merge-semantic-host';
  const host = { hostKey };
  store.apply(host, upsert('a', 'A0'), 'main', 100);
  store.apply(host, upsert('b', 'B0'), 'main', 101);
  store.apply(host, upsert('c', 'C0'), 'main', 102);
  store.commit(hostKey, 'main', 'base', 110);
  store.branch(hostKey, 'main', 'feature');

  // Re-saving identical content gives a new updatedTs/entry hash but the same semantic JSON.
  store.apply(host, upsert('a', 'A0'), 'feature', 200);
  store.apply(host, upsert('b', 'B-feature'), 'feature', 201);
  store.apply(host, upsert('c', 'C-same'), 'feature', 202);
  store.commit(hostKey, 'feature', 'feature edits', 210);
  store.apply(host, upsert('a', 'A-main'), 'main', 300);
  store.apply(host, upsert('c', 'C-same'), 'main', 301);
  store.commit(hostKey, 'main', 'main edits', 310);

  const merged = store.merge(hostKey, 'feature', 'main');
  assert.equal(merged.ok, true);
  assert.equal(merged.conflicts.length, 0);
  const entries = store.status(hostKey, 'main')!.entries;
  assert.equal(contentOf(entries, 'a'), 'A-main');
  assert.equal(contentOf(entries, 'b'), 'B-feature');
  assert.equal(contentOf(entries, 'c'), 'C-same');
});

test('LayerFS merge base follows merged-source ancestry so a later merge does not false-conflict', () => {
  const store = new InMemorySpatialLayerFS();
  const hostKey = 'merge-ancestry-host';
  const host = { hostKey };
  store.apply(host, upsert('a', 'A0'), 'main', 100);
  store.apply(host, upsert('b', 'B0'), 'main', 101);
  store.commit(hostKey, 'main', 'base', 110);
  store.branch(hostKey, 'main', 'feature');
  store.apply(host, upsert('a', 'A1'), 'feature', 200);
  const f1 = store.commit(hostKey, 'feature', 'f1', 210).commit;
  store.apply(host, upsert('b', 'B1'), 'main', 300);
  store.commit(hostKey, 'main', 'm1', 310);

  const first = store.merge(hostKey, 'feature', 'main', { nowTs: 400 });
  assert.equal(first.ok, true);
  assert.equal(first.mergeCommit?.mergedSourceCommitId, f1.commitId);
  assert.equal(contentOf(store.status(hostKey, 'main')!.entries, 'a'), 'A1');
  assert.equal(contentOf(store.status(hostKey, 'main')!.entries, 'b'), 'B1');

  store.apply(host, upsert('a', 'A2'), 'feature', 500);
  const f2 = store.commit(hostKey, 'feature', 'f2', 510).commit;
  const second = store.merge(hostKey, 'feature', 'main', { nowTs: 600 });
  assert.equal(second.ok, true);
  assert.equal(second.conflicts.length, 0);
  assert.equal(second.baseCommitId, f1.commitId);
  assert.equal(second.mergeCommit?.mergedSourceCommitId, f2.commitId);
  assert.equal(contentOf(store.status(hostKey, 'main')!.entries, 'a'), 'A2');
  assert.equal(contentOf(store.status(hostKey, 'main')!.entries, 'b'), 'B1');
  assert.equal(store.merge(hostKey, 'feature', 'main').alreadyUpToDate, true);
});

test('SQLite persists merged-source ancestry and reuses it as the next merge base after reopen', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'inframe-layerfs-merge-ancestry-'));
  const dbPath = path.join(dir, 'spatial.sqlite');
  const hostKey = 'sqlite-merge-ancestry-host';
  const host = { hostKey };
  try {
    const store = await openSqliteSpatialLayerFS(dbPath);
    store.apply(host, upsert('a', 'A0'), 'main', 100);
    store.apply(host, upsert('b', 'B0'), 'main', 101);
    store.commit(hostKey, 'main', 'base', 110);
    store.branch(hostKey, 'main', 'feature');
    store.apply(host, upsert('a', 'A1'), 'feature', 200);
    const f1 = store.commit(hostKey, 'feature', 'f1', 210).commit;
    store.apply(host, upsert('b', 'B1'), 'main', 300);
    store.commit(hostKey, 'main', 'm1', 310);
    const first = store.merge(hostKey, 'feature', 'main', { nowTs: 400 });
    assert.equal(first.ok, true);
    assert.equal(first.mergeCommit?.mergedSourceCommitId, f1.commitId);
    store.close();

    const reopened = await openSqliteSpatialLayerFS(dbPath);
    const merged = reopened.listCommits(hostKey).find((commit) => commit.commitId === first.mergeCommit?.commitId);
    assert.equal(merged?.mergedSourceCommitId, f1.commitId);
    reopened.apply(host, upsert('a', 'A2'), 'feature', 500);
    const f2 = reopened.commit(hostKey, 'feature', 'f2', 510).commit;
    const second = reopened.merge(hostKey, 'feature', 'main', { nowTs: 600 });
    assert.equal(second.ok, true);
    assert.equal(second.conflicts.length, 0);
    assert.equal(second.baseCommitId, f1.commitId);
    assert.equal(second.mergeCommit?.mergedSourceCommitId, f2.commitId);
    assert.equal(contentOf(reopened.status(hostKey, 'main')!.entries, 'a'), 'A2');
    assert.equal(contentOf(reopened.status(hostKey, 'main')!.entries, 'b'), 'B1');
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('history blob LRU enforces the byte budget with exact accounting and repeated-hash reuse', () => {
  assert.throws(() => new InMemorySpatialLayerFS(32, 10, 0), /maxHistoryBlobBytes/);
  const p1 = blobPayload(1, 96);
  const p2 = blobPayload(2, 96);
  const p3 = blobPayload(3, 96);
  const size = payloadBytes(p1);
  assert.equal(payloadBytes(p2), size);
  const probe = new ProbeSpatialLayerFS(32, 10, size * 2);
  const r1 = probe.putHistoryBlob('roi', p1, 1);
  const r2 = probe.putHistoryBlob('roi', p2, 2);
  assert.equal(probe.historyBlobCacheStats().bytes, size * 2);
  assert.deepEqual(probe.keys(), [r1.blobHash, r2.blobHash]);

  // A repeated content-addressed put must not double-charge bytes; it just refreshes recency.
  probe.putHistoryBlob('roi', p1, 3);
  assert.equal(probe.historyBlobCacheStats().bytes, size * 2);
  assert.deepEqual(probe.keys(), [r2.blobHash, r1.blobHash]);
  probe.getHistoryBlob(r2.blobHash);
  const r3 = probe.putHistoryBlob('roi', p3, 4);
  assert.deepEqual(probe.keys(), [r2.blobHash, r3.blobHash]); // r1 was the LRU at the byte boundary
  assert.equal(probe.historyBlobCacheStats().bytes, size * 2);
  assert.equal(probe.historyBlobCacheStats().count, 2);
  assert.equal(probe.sizes().reduce((sum, value) => sum + value, 0), size * 2);

  // Evicted content can be put again under the same ref and evicts the then-LRU entry.
  const r1Again = probe.putHistoryBlob('roi', p1, 5);
  assert.equal(r1Again.blobHash, r1.blobHash);
  assert.deepEqual(probe.keys(), [r3.blobHash, r1.blobHash]);

  // Churn of unique large blobs never drifts the byte counter or exceeds either limit.
  for (let i = 0; i < 60; i += 1) {
    probe.putHistoryBlob('roi', blobPayload(100 + i, 96), 100 + i);
    const stats = probe.historyBlobCacheStats();
    assert.ok(stats.count <= 10);
    assert.ok(stats.bytes <= stats.maxBytes);
    assert.equal(stats.bytes, probe.sizes().reduce((sum, value) => sum + value, 0));
  }

  // The count limit still applies independently when the byte budget is large.
  const countOnly = new ProbeSpatialLayerFS(32, 2, 1024 * 1024);
  const c1 = countOnly.putHistoryBlob('roi', blobPayload(1, 8), 1);
  const c2 = countOnly.putHistoryBlob('roi', blobPayload(2, 8), 2);
  const c3 = countOnly.putHistoryBlob('roi', blobPayload(3, 8), 3);
  assert.deepEqual(countOnly.keys(), [c2.blobHash, c3.blobHash]);
  assert.equal(countOnly.historyBlobCacheStats().count, 2);
  assert.equal(countOnly.historyBlobCacheStats().bytes, countOnly.sizes().reduce((sum, value) => sum + value, 0));
  assert.notEqual(c1.blobHash, c3.blobHash);
});

test('SQLite history blob LRU evicts by bytes and reloads evicted payloads within budget', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'inframe-layerfs-blob-bytes-'));
  const dbPath = path.join(dir, 'spatial.sqlite');
  const p1 = blobPayload(1, 110);
  const p2 = blobPayload(2, 110);
  const p3 = blobPayload(3, 110);
  const size = payloadBytes(p1);
  try {
    const store = await openSqliteSpatialLayerFS(dbPath, { maxHistoryBlobCache: 10, maxHistoryBlobBytes: size * 2 });
    const r1 = store.putHistoryBlob('roi', p1, 1);
    store.putHistoryBlob('roi', p2, 2);
    store.putHistoryBlob('roi', p3, 3);
    let stats = store.historyBlobCacheStats();
    assert.equal(stats.count, 2);
    assert.equal(stats.bytes, size * 2);
    assert.equal(liveHistoryBlobBytes(store), stats.bytes);

    // r1 was evicted by the byte budget and is reloaded from SQLite on demand.
    assert.deepEqual(store.getHistoryBlob(r1.blobHash), p1);
    stats = store.historyBlobCacheStats();
    assert.ok(stats.count <= stats.maxCount);
    assert.ok(stats.bytes <= stats.maxBytes);
    assert.equal(liveHistoryBlobBytes(store), stats.bytes);
    const r2Hash = store.putHistoryBlob('roi', p2, 4).blobHash;
    assert.deepEqual(store.getHistoryBlob(r2Hash), p2);
    assert.ok(store.historyBlobCacheStats().bytes <= stats.maxBytes);

    for (let i = 0; i < 50; i += 1) {
      store.putHistoryBlob('roi', blobPayload(1000 + i, 110), 1000 + i);
      stats = store.historyBlobCacheStats();
      assert.ok(stats.bytes <= stats.maxBytes);
      assert.ok(stats.count <= stats.maxCount);
      assert.equal(liveHistoryBlobBytes(store), stats.bytes);
    }
    store.close();

    const reopened = await openSqliteSpatialLayerFS(dbPath, { maxHistoryBlobCache: 10, maxHistoryBlobBytes: size * 2 });
    assert.deepEqual(reopened.getHistoryBlob(r1.blobHash), p1);
    assert.ok(reopened.historyBlobCacheStats().bytes <= reopened.historyBlobCacheStats().maxBytes);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('oversized history blobs bypass the cache without evicting entries and SQLite reloads them on demand', async () => {
  const small1 = blobPayload(1, 20);
  const small2 = blobPayload(2, 20);
  const huge = blobPayload(9, 4000);
  const budget = payloadBytes(small1) * 2;
  const probe = new ProbeSpatialLayerFS(32, 10, budget);
  const s1 = probe.putHistoryBlob('roi', small1, 1);
  const s2 = probe.putHistoryBlob('roi', small2, 2);
  const before = probe.historyBlobCacheStats();
  const h = probe.putHistoryBlob('roi', huge, 3);
  assert.ok(h.sizeBytes > budget);
  assert.deepEqual(probe.keys(), [s1.blobHash, s2.blobHash]); // no eviction of the working set
  assert.deepEqual(probe.historyBlobCacheStats(), before);
  assert.equal(probe.getHistoryBlob(h.blobHash), undefined); // no durable backing in memory
  assert.deepEqual(probe.historyBlobCacheStats(), before);

  const dir = mkdtempSync(path.join(tmpdir(), 'inframe-layerfs-blob-oversize-'));
  const dbPath = path.join(dir, 'spatial.sqlite');
  try {
    const store = await openSqliteSpatialLayerFS(dbPath, { maxHistoryBlobCache: 10, maxHistoryBlobBytes: budget });
    const a = store.putHistoryBlob('roi', small1, 10);
    const b = store.putHistoryBlob('roi', small2, 11);
    const hugeRef = store.putHistoryBlob('roi', huge, 12);
    assert.equal(store.historyBlobCacheStats().count, 2);
    assert.equal(store.historyBlobCacheStats().bytes, budget);
    assert.deepEqual(store.getHistoryBlob(hugeRef.blobHash), huge); // served from SQLite, never cached
    assert.equal(store.historyBlobCacheStats().count, 2);
    assert.ok(store.historyBlobCacheStats().bytes <= budget);
    assert.deepEqual(store.getHistoryBlob(a.blobHash), small1);
    assert.deepEqual(store.getHistoryBlob(b.blobHash), small2);
    store.close();

    const reopened = await openSqliteSpatialLayerFS(dbPath, { maxHistoryBlobCache: 10, maxHistoryBlobBytes: budget });
    assert.deepEqual(reopened.getHistoryBlob(hugeRef.blobHash), huge);
    assert.deepEqual(reopened.getHistoryBlob(a.blobHash), small1);
    assert.ok(reopened.historyBlobCacheStats().bytes <= budget);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
