import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  FILE_ANCHOR_STORE_DEFAULT_MAX_RECORDS,
  FILE_ANCHOR_STORE_MAX_FILE_BYTES,
  FILE_ANCHOR_STORE_MAX_STATE_BYTES,
  FILE_ANCHOR_STORE_SCHEMA_VERSION,
  FileAnchorStore,
  FileAnchorValidationError,
  canonicalFileAnchorKey,
  fileAnchorSidecarDirectory,
  resolveFileAnchorKey,
} from '../src/file-anchor-store.js';

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'newtype-file-anchor-store-'));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('canonical POSIX path and file URI resolve to the same anchor key', () => {
  const fromPath = resolveFileAnchorKey('/home/user/docs/../notes//A B.md');
  assert.equal(fromPath.platform, 'posix');
  assert.equal(fromPath.canonicalPath, '/home/user/notes/A B.md');
  assert.equal(fromPath.pathKey, '/home/user/notes/A B.md');
  assert.equal(fromPath.key, 'posix:/home/user/notes/A B.md');
  assert.equal(fromPath.fileUri, 'file:///home/user/notes/A%20B.md');
  const fromUri = resolveFileAnchorKey('file:///home/user/notes/A%20B.md');
  assert.equal(fromUri.key, fromPath.key);
  assert.equal(fromUri.platform, 'posix');
  assert.equal(canonicalFileAnchorKey('/home/user/notes/A B.md'), fromPath.key);
  assert.equal(resolveFileAnchorKey(fromPath).key, fromPath.key, 'resolved anchors are accepted again');
});

test('normalizes Windows drive and UNC paths case-insensitively and accepts file URIs', () => {
  const fromPath = resolveFileAnchorKey('C:\\Users\\Me\\Docs\\..\\Docs\\Report.PDF');
  assert.equal(fromPath.platform, 'win32');
  assert.equal(fromPath.canonicalPath, 'C:/Users/Me/Docs/Report.PDF');
  assert.equal(fromPath.pathKey, 'c:/users/me/docs/report.pdf');
  assert.equal(fromPath.key, 'win32:c:/users/me/docs/report.pdf');
  const fromUri = resolveFileAnchorKey('file:///c:/users/me/docs/report.pdf');
  assert.equal(fromUri.key, fromPath.key);
  assert.equal(fromUri.platform, 'win32');
  assert.equal(resolveFileAnchorKey('c:/USERS/me/docs/report.pdf').key, fromPath.key);

  const unc = resolveFileAnchorKey('\\\\Server\\Share\\Docs\\File.md');
  assert.equal(unc.platform, 'win32');
  assert.equal(unc.canonicalPath, '//Server/Share/Docs/File.md');
  assert.equal(unc.key, 'win32://server/share/docs/file.md');
  assert.equal(resolveFileAnchorKey('file://server/share/docs/file.md').key, unc.key);
});

test('page/locator metadata participates in the key while content hash is fallback-only', () => {
  const base = resolveFileAnchorKey('/docs/a.md');
  const withMeta = resolveFileAnchorKey({
    path: '/docs/a.md', page: 3, locator: 'heading-Intro', contentHash: ' ABC123 ',
  });
  assert.equal(withMeta.page, 3);
  assert.equal(withMeta.locator, 'heading-Intro');
  assert.equal(withMeta.contentHash, 'abc123');
  assert.equal(withMeta.key, 'posix:/docs/a.md#page=3&locator=heading-Intro');
  assert.notEqual(withMeta.key, base.key);
  assert.equal(resolveFileAnchorKey({ path: '/docs/a.md', contentHash: 'abc123' }).key, base.key);
  const fromPageHash = resolveFileAnchorKey('file:///docs/a.md#page=3');
  assert.equal(fromPageHash.page, 3);
  assert.equal(fromPageHash.key, 'posix:/docs/a.md#page=3');
  assert.equal(resolveFileAnchorKey({ uri: 'file:///docs/a.md#page=3' }).key, fromPageHash.key);
  assert.equal(resolveFileAnchorKey('file:///docs/a.md#section-2').locator, 'section-2');
});

test('strict anchor validation fails closed on malformed inputs', () => {
  const badValues: unknown[] = [
    null, 42, {}, [], 'relative/x.md', 'https://x/a.pdf', '','                    ',
    '/', 'file:///docs/a.md?x=1', 'file:///docs/a.md#page=0', 'file:///docs/a.md#%20%20',
    { path: '/docs/a.md', page: 0 },
    { path: '/docs/a.md', page: 1.5 },
    { path: '/docs/a.md', locator: '   ' },
    { path: '/docs/a.md', contentHash: 'not a hash' },
    { path: '/docs/a.md', uri: 'file:///docs/b.md' },
    { path: '/docs/a.md', page: 2, uri: 'file:///docs/a.md#page=3' },
    { path: '/docs/a.md', locator: 'a', uri: 'file:///docs/a.md#b' },
    { path: '/docs/a.md', page: '3' },
    { path: 'C:' },
    { path: '\\\\server' },
    { path: '/docs/a\u0000.md' },
    { path: '/docs/a.md', uri: 12 },
  ];
  for (const bad of badValues) {
    assert.throws(() => resolveFileAnchorKey(bad as never), FileAnchorValidationError, JSON.stringify(bad));
  }
  // Agreeing path + URI is accepted; conflicting page metadata is rejected above.
  assert.equal(
    resolveFileAnchorKey({ path: '/docs/a.md', uri: 'file:///docs/a.md' }).key,
    resolveFileAnchorKey('/docs/a.md').key,
  );
});

test('save writes a schema-versioned atomic JSON file and reload preserves state across reopen', () => {
  withTempDir((dir) => {
    const filePath = join(dir, 'anchors.json');
    let now = 1_000;
    const store = new FileAnchorStore({ filePath, maxRecords: 8, now: () => now });
    assert.equal(store.loadStatus, 'missing');
    const anchor = resolveFileAnchorKey({ path: '/docs/resume.md', page: 2 });
    const state = {
      overlayPatchRecords: [{ id: 'ov-1', opacity: 0.5, patch: { x: 1 } }],
      spatialNotes: [{ id: 'note-1', text: 'check this', bounds: { x: 1, y: 2 } }],
      activeCowBranchRef: 'cow:branch:42',
    };
    const saved = store.save(anchor, state);
    assert.equal(saved.key, anchor.key);
    assert.equal(saved.createdAt, 1_000);
    assert.equal(saved.updatedAt, 1_000);
    assert.deepEqual(saved.state, state);
    assert.deepEqual(store.load(anchor), saved);

    const disk = JSON.parse(readFileSync(filePath, 'utf8')) as {
      schemaVersion: number;
      records: Array<Record<string, unknown>>;
    };
    assert.equal(disk.schemaVersion, FILE_ANCHOR_STORE_SCHEMA_VERSION);
    assert.equal(disk.records.length, 1);
    const diskSummary = disk.records[0];
    assert.ok(diskSummary);
    assert.equal('state' in diskSummary, false, 'manifest stores only a lightweight summary');
    assert.ok(existsSync(fileAnchorSidecarDirectory(filePath)), 'sharded sidecar directory exists');
    assert.deepEqual(readdirSync(dir).sort(), ['anchors.json', 'anchors.json.sidecars'], 'atomic temp file is renamed away');

    const reopened = new FileAnchorStore({ filePath, maxRecords: 8, now: () => now });
    assert.equal(reopened.loadStatus, 'loaded');
    assert.deepEqual(reopened.load(anchor), saved);
  });
});

test('update merges supplied state fields, preserves createdAt, and delete persists', () => {
  withTempDir((dir) => {
    const filePath = join(dir, 'anchors.json');
    let now = 100;
    const store = new FileAnchorStore({ filePath, maxRecords: 8, now: () => now });
    const anchor = resolveFileAnchorKey('/docs/a.md');
    const first = store.save(anchor, {
      overlayPatchRecords: [{ id: 'ov-1' }],
      spatialNotes: [{ id: 'note-1', text: 'first' }],
      activeCowBranchRef: 'cow:1',
    });
    now = 200;
    const updated = store.update(anchor, (state) => ({
      spatialNotes: [...state.spatialNotes, { id: 'note-2', text: 'second' }],
      activeCowBranchRef: null,
    }));
    assert.ok(updated);
    assert.equal(updated.createdAt, 100);
    assert.equal(updated.updatedAt, 200);
    assert.deepEqual(updated.state.overlayPatchRecords, first.state.overlayPatchRecords);
    assert.deepEqual(updated.state.spatialNotes, [
      { id: 'note-1', text: 'first' },
      { id: 'note-2', text: 'second' },
    ]);
    assert.equal(updated.state.activeCowBranchRef, null);
    assert.equal(store.update('/docs/missing.md', {}), undefined);

    now = 250;
    const patched = store.update(anchor, { activeCowBranchRef: 'cow:2' });
    assert.ok(patched);
    assert.equal(patched.state.activeCowBranchRef, 'cow:2');
    assert.equal(patched.state.spatialNotes.length, 2);

    now = 300;
    assert.equal(store.delete(anchor), true);
    assert.equal(store.delete(anchor), false);
    const reopened = new FileAnchorStore({ filePath, maxRecords: 8 });
    assert.equal(reopened.load(anchor), undefined);
    assert.equal(reopened.size, 0);
    assert.deepEqual(JSON.parse(readFileSync(filePath, 'utf8')).records, []);
  });
});

test('rebind moves state to a new path after a rename, preserving hash and timestamps', () => {
  withTempDir((dir) => {
    const filePath = join(dir, 'anchors.json');
    let now = 100;
    const store = new FileAnchorStore({ filePath, maxRecords: 8, now: () => now });
    const oldAnchor = resolveFileAnchorKey({
      path: '/docs/project/old.md', contentHash: 'sha256:abcdef0123456789', page: 2,
    });
    const saved = store.save(oldAnchor, {
      overlayPatchRecords: [{ id: 'patch-1' }],
      spatialNotes: [{ id: 'note-1', text: 'kept' }],
      activeCowBranchRef: 'cow:branch:old',
    });
    now = 200;
    const newAnchor = resolveFileAnchorKey({
      path: '/docs/project/renamed.md', contentHash: 'sha256:abcdef0123456789', page: 2,
    });
    const rebound = store.rebind(oldAnchor, newAnchor);
    assert.ok(rebound);
    assert.equal(rebound.key, newAnchor.key);
    assert.deepEqual(rebound.anchor, newAnchor);
    assert.deepEqual(rebound.state, saved.state);
    assert.equal(rebound.createdAt, 100);
    assert.equal(rebound.updatedAt, 200);
    assert.equal(store.load(oldAnchor), undefined);
    assert.deepEqual(store.load(newAnchor), rebound);

    const reopened = new FileAnchorStore({ filePath, maxRecords: 8 });
    assert.deepEqual(reopened.load(newAnchor), rebound);
    assert.equal(reopened.load(oldAnchor), undefined);
  });
});

test('rebind falls back to a unique content hash when the previous path no longer matches', () => {
  withTempDir((dir) => {
    const filePath = join(dir, 'anchors.json');
    let now = 1;
    const store = new FileAnchorStore({ filePath, maxRecords: 8, now: () => now });
    const original = resolveFileAnchorKey({ path: '/docs/original.md', contentHash: 'hash-fallback-1' });
    const saved = store.save(original, { spatialNotes: [{ id: 'note-1' }] });
    const stale = resolveFileAnchorKey('/docs/stale/old-location.md');
    const target = resolveFileAnchorKey({ path: '/docs/moved/new-location.md', contentHash: 'hash-fallback-1' });
    now = 2;
    const rebound = store.rebind(stale, target);
    assert.ok(rebound);
    assert.equal(rebound.key, target.key);
    assert.equal(rebound.anchor.contentHash, 'hash-fallback-1');
    assert.deepEqual(rebound.state, saved.state);
    assert.equal(store.load(original), undefined);
    assert.ok(store.load(target));

    // One-argument form: the new anchor itself supplies the fallback hash.
    const originalTwo = resolveFileAnchorKey({ path: '/docs/original-two.md', contentHash: 'hash-fallback-2' });
    store.save(originalTwo, { spatialNotes: [{ id: 'note-2' }] });
    const targetTwo = resolveFileAnchorKey({ path: '/docs/moved/new-two.md', contentHash: 'hash-fallback-2' });
    const reboundTwo = store.rebind(targetTwo);
    assert.ok(reboundTwo);
    assert.equal(reboundTwo.key, targetTwo.key);
    assert.ok(store.load(targetTwo));
    assert.equal(store.load(originalTwo), undefined);
  });
});

test('rebind content-hash fallback fails closed when the hash is ambiguous or unknown', () => {
  withTempDir((dir) => {
    const filePath = join(dir, 'anchors.json');
    let now = 1;
    const store = new FileAnchorStore({ filePath, maxRecords: 8, now: () => now });
    const copyA = resolveFileAnchorKey({ path: '/docs/copy-a.md', contentHash: 'same-hash' });
    const copyB = resolveFileAnchorKey({ path: '/docs/copy-b.md', contentHash: 'same-hash' });
    store.save(copyA, { spatialNotes: [{ id: 'a' }] });
    store.save(copyB, { spatialNotes: [{ id: 'b' }] });
    const target = resolveFileAnchorKey({ path: '/docs/copy-c.md', contentHash: 'same-hash' });
    assert.equal(store.rebind('/docs/unknown.md', target), undefined, 'ambiguous hash is not guessed');
    assert.ok(store.load(copyA));
    assert.ok(store.load(copyB));
    assert.equal(store.load(target), undefined);
    assert.equal(store.rebind('/docs/unknown.md', '/docs/other.md'), undefined);
    assert.equal(store.findByContentHash('same-hash').length, 2);
  });
});

test('missing and corrupt files recover fail-open and later saves write a clean store', () => {
  withTempDir((dir) => {
    const filePath = join(dir, 'store.json');
    const missing = new FileAnchorStore({ filePath });
    assert.equal(missing.loadStatus, 'missing');
    assert.equal(missing.loadError, null);
    assert.equal(missing.size, 0);
    assert.equal(missing.load('/docs/missing.md'), undefined);

    writeFileSync(filePath, '{ not valid json', 'utf8');
    const corrupt = new FileAnchorStore({ filePath });
    assert.equal(corrupt.loadStatus, 'corrupt');
    assert.equal(corrupt.size, 0);
    assert.equal(typeof corrupt.loadError, 'string');
    const anchor = resolveFileAnchorKey('/docs/recovered.md');
    corrupt.save(anchor, { spatialNotes: [{ id: 'recovered' }] });
    assert.equal(JSON.parse(readFileSync(filePath, 'utf8')).schemaVersion, FILE_ANCHOR_STORE_SCHEMA_VERSION);
    const reopened = new FileAnchorStore({ filePath });
    assert.equal(reopened.loadStatus, 'loaded');
    assert.ok(reopened.load(anchor));

    writeFileSync(filePath, JSON.stringify({ schemaVersion: 999, records: [] }), 'utf8');
    const wrongVersion = new FileAnchorStore({ filePath });
    assert.equal(wrongVersion.loadStatus, 'corrupt');
    assert.equal(wrongVersion.size, 0);

    writeFileSync(filePath, JSON.stringify({ schemaVersion: 1, records: [{ key: 'bad' }] }), 'utf8');
    const malformed = new FileAnchorStore({ filePath });
    assert.equal(malformed.loadStatus, 'corrupt');
    assert.equal(malformed.size, 0);
  });
});

test('bounded capacity evicts the least-recently-updated record and bounds reopened state', () => {
  withTempDir((dir) => {
    const filePath = join(dir, 'anchors.json');
    let now = 10;
    const store = new FileAnchorStore({ filePath, maxRecords: 2, now: () => now });
    store.save('/docs/a.md', { spatialNotes: [{ id: 'a' }] });
    now = 20;
    store.save('/docs/b.md', { spatialNotes: [{ id: 'b' }] });
    now = 30;
    store.update('/docs/a.md', { activeCowBranchRef: 'cow:a' });
    now = 40;
    store.save('/docs/c.md', { spatialNotes: [{ id: 'c' }] });
    assert.equal(store.size, 2);
    assert.equal(store.load('/docs/b.md'), undefined, 'least recently updated record is evicted');
    assert.ok(store.load('/docs/a.md'));
    assert.ok(store.load('/docs/c.md'));

    const reopened = new FileAnchorStore({ filePath, maxRecords: 2 });
    assert.equal(reopened.size, 2);
    assert.equal(reopened.load('/docs/b.md'), undefined);

    const tighter = new FileAnchorStore({ filePath, maxRecords: 1 });
    assert.equal(tighter.size, 1);
    assert.ok(tighter.load('/docs/c.md'));
    assert.equal(tighter.load('/docs/a.md'), undefined);
  });
});

test('state and option validation fails closed without mutating persisted state', () => {
  withTempDir((dir) => {
    const filePath = join(dir, 'anchors.json');
    assert.throws(() => new FileAnchorStore({ filePath: '' }), FileAnchorValidationError);
    assert.throws(() => new FileAnchorStore({ filePath, maxRecords: 0 }), FileAnchorValidationError);
    assert.throws(() => new FileAnchorStore({ filePath, maxRecords: 1.5 }), FileAnchorValidationError);

    let now = 1;
    const store = new FileAnchorStore({ filePath, maxRecords: 2, now: () => now });
    const anchor = resolveFileAnchorKey('/docs/validation.md');
    const invalidStates: unknown[] = [
      null, [], 'state',
      { overlayPatchRecords: 'nope' },
      { spatialNotes: [{ bad: Number.NaN }] },
      { activeCowBranchRef: 42 },
      { activeCowBranchRef: '' },
      { unknownField: true },
    ];
    for (const bad of invalidStates) {
      assert.throws(() => store.save(anchor, bad as never), FileAnchorValidationError, String(bad));
    }
    assert.equal(store.size, 0);
    assert.equal(existsSync(filePath), false);

    const saved = store.save(anchor, { spatialNotes: [{ id: 'note-1' }] });
    const before = readFileSync(filePath, 'utf8');
    assert.throws(() => store.save(anchor, { overlayPatchRecords: 'bad' as never }), FileAnchorValidationError);
    assert.equal(readFileSync(filePath, 'utf8'), before);
    assert.deepEqual(store.load(anchor), saved);
  });
});

function sidecarPathFor(filePath: string, sidecar: string): string {
  return join(fileAnchorSidecarDirectory(filePath), ...sidecar.split('/'));
}

test('migrates legacy v1 flat file-anchors.json into a summary manifest with sharded sidecars', () => {
  withTempDir((dir) => {
    const filePath = join(dir, 'file-anchors.json');
    const oldA = resolveFileAnchorKey({ path: '/docs/legacy/a.md', page: 2, contentHash: 'legacyhash-a' });
    const oldB = resolveFileAnchorKey('/docs/legacy/b.md');
    const stateA = {
      overlayPatchRecords: [{ id: 'legacy-overlay', payload: { x: 1 } }],
      spatialNotes: [{ id: 'legacy-note', text: 'from the flat file' }],
      activeCowBranchRef: 'cow:legacy:7',
    };
    const stateB = { spatialNotes: [{ id: 'legacy-b' }], activeCowBranchRef: null };
    const normalizedStateB = { overlayPatchRecords: [], ...stateB };
    writeFileSync(filePath, JSON.stringify({
      schemaVersion: 1,
      savedAt: 111,
      records: [
        { key: oldA.key, anchor: oldA, state: stateA, createdAt: 10, updatedAt: 20 },
        { key: oldB.key, anchor: oldB, state: stateB, createdAt: 30, updatedAt: 40 },
      ],
    }, null, 2) + '\n', 'utf8');

    const store = new FileAnchorStore({ filePath });
    assert.equal(store.loadStatus, 'loaded');
    assert.equal(store.size, 2);
    assert.deepEqual(store.load(oldA)?.state, stateA);
    assert.deepEqual(store.load(oldB)?.state, normalizedStateB);
    assert.equal(store.load(oldA)?.createdAt, 10);
    assert.equal(store.load(oldA)?.updatedAt, 20);

    const migratedRaw = readFileSync(filePath, 'utf8');
    const manifest = JSON.parse(migratedRaw) as { schemaVersion: number; records: Array<Record<string, unknown>> };
    assert.equal(manifest.schemaVersion, FILE_ANCHOR_STORE_SCHEMA_VERSION);
    assert.equal(manifest.records.length, 2);
    const migratedSummaryA = manifest.records[0];
    const migratedSummaryB = manifest.records[1];
    assert.ok(migratedSummaryA);
    assert.ok(migratedSummaryB);
    assert.equal('state' in migratedSummaryA, false);
    assert.equal('state' in migratedSummaryB, false);
    assert.equal(migratedRaw.includes('legacy-overlay'), false, 'manifest must not retain full overlay state');
    assert.equal(migratedRaw.includes('from the flat file'), false, 'manifest must not retain full note state');
    for (const summary of manifest.records) {
      assert.equal(typeof summary.sidecar, 'string');
      assert.ok(existsSync(sidecarPathFor(filePath, summary.sidecar as string)), 'sidecar exists after migration');
      assert.ok(existsSync(fileAnchorSidecarDirectory(filePath)));
    }

    const reopened = new FileAnchorStore({ filePath });
    assert.equal(reopened.loadStatus, 'loaded');
    assert.equal(reopened.size, 2);
    assert.deepEqual(reopened.load(oldA)?.state, stateA);
    assert.deepEqual(reopened.load(oldB)?.state, normalizedStateB);
    assert.deepEqual(reopened.loadSummary(oldA), store.loadSummary(oldA));
  });
});

test('default load reads only the summary manifest and hydrates full state per file on demand', () => {
  withTempDir((dir) => {
    const filePath = join(dir, 'anchors.json');
    let now = 1_000;
    const store = new FileAnchorStore({ filePath, now: () => now });
    const anchorA = resolveFileAnchorKey('/docs/a.md');
    const anchorB = resolveFileAnchorKey('/docs/b.md');
    const savedA = store.save(anchorA, {
      overlayPatchRecords: [{ id: 'overlay-a-private', text: 'not in manifest' }],
      spatialNotes: [{ id: 'note-a-private' }],
      activeCowBranchRef: 'cow:a@1',
    });
    now = 2_000;
    const savedB = store.save(anchorB, {
      spatialNotes: [{ id: 'note-b-private' }],
      activeCowBranchRef: null,
    });

    const manifestText = readFileSync(filePath, 'utf8');
    assert.equal(manifestText.includes('overlay-a-private'), false);
    assert.equal(manifestText.includes('note-a-private'), false);
    const manifest = JSON.parse(manifestText) as { records: Array<Record<string, unknown>> };
    for (const summary of manifest.records) assert.equal('state' in summary, false);

    const reopened = new FileAnchorStore({ filePath });
    assert.equal(reopened.loadStatus, 'loaded');
    assert.equal(reopened.size, 2);
    const summaries = reopened.listSummaries();
    assert.equal(summaries.length, 2);
    for (const summary of summaries) {
      assert.equal('state' in summary, false);
      assert.equal(summary.stateBytes > 0, true);
      assert.match(summary.stateSha256, /^[0-9a-f]{64}$/);
    }
    const summaryA = reopened.loadSummary(anchorA);
    assert.ok(summaryA);
    assert.equal(summaryA.key, anchorA.key);
    const sidecarA = sidecarPathFor(filePath, summaryA.sidecar);
    const sidecarText = readFileSync(sidecarA, 'utf8');

    // Prove the constructor did not parse sidecars: corrupt A's state file and reopen.
    writeFileSync(sidecarA, '{ not valid sidecar json', 'utf8');
    const lazy = new FileAnchorStore({ filePath });
    assert.equal(lazy.loadStatus, 'loaded');
    assert.equal(lazy.size, 2);
    assert.equal(lazy.listSummaries().length, 2, 'summary index still loads without reading sidecar state');
    assert.equal(lazy.loadSummary(anchorA)?.stateSha256, summaryA.stateSha256);
    assert.throws(() => lazy.load(anchorA), /invalid JSON/);
    assert.deepEqual(lazy.load(anchorB), savedB, 'other files remain independently loadable');

    writeFileSync(sidecarA, sidecarText, 'utf8');
    assert.deepEqual(lazy.load(anchorA), savedA, 'on-demand load returns the full original state');
    assert.equal(lazy.loadSummary(anchorA)?.stateBytes, summaryA.stateBytes);
  });
});

test('summary-only reopen preserves contentHash move/rename rebind and swaps sidecar ownership', () => {
  withTempDir((dir) => {
    const filePath = join(dir, 'anchors.json');
    let now = 100;
    const store = new FileAnchorStore({ filePath, now: () => now });
    const oldAnchor = resolveFileAnchorKey({
      path: '/docs/project/old.md', contentHash: 'sha256:abcdef0123456789', page: 2,
    });
    const state = {
      overlayPatchRecords: [{ id: 'patch-1' }],
      spatialNotes: [{ id: 'note-1', text: 'kept through sidecar rebind' }],
      activeCowBranchRef: 'cow:branch:old',
    };
    const saved = store.save(oldAnchor, state);
    const oldSidecar = store.loadSummary(oldAnchor)!.sidecar;

    const reopened = new FileAnchorStore({ filePath, now: () => 200 });
    assert.equal(reopened.loadStatus, 'loaded');
    const newAnchor = resolveFileAnchorKey({
      path: '/docs/project/renamed.md', contentHash: 'sha256:abcdef0123456789', page: 2,
    });
    const rebound = reopened.rebind(oldAnchor, newAnchor);
    assert.ok(rebound);
    assert.equal(rebound.key, newAnchor.key);
    assert.deepEqual(rebound.state, saved.state);
    assert.equal(rebound.createdAt, 100);
    assert.equal(rebound.updatedAt, 200);
    assert.equal(reopened.load(oldAnchor), undefined);
    assert.deepEqual(reopened.load(newAnchor), rebound);
    assert.notEqual(reopened.loadSummary(newAnchor)?.sidecar, oldSidecar);
    assert.equal(existsSync(sidecarPathFor(filePath, oldSidecar)), false, 'old sidecar is cleaned after rebind');

    const after = new FileAnchorStore({ filePath });
    assert.deepEqual(after.load(newAnchor), rebound);
    assert.equal(after.load(oldAnchor), undefined);
  });
});

test('default store keeps 257 anchored files without hitting the old 256-record or 512 KiB ceilings', () => {
  withTempDir((dir) => {
    const filePath = join(dir, 'file-anchors.json');
    assert.equal(FILE_ANCHOR_STORE_DEFAULT_MAX_RECORDS > 256, true);
    const store = new FileAnchorStore({ filePath });
    for (let index = 0; index < 257; index += 1) {
      store.save('/docs/bulk/' + String(index).padStart(3, '0') + '.md', {
        spatialNotes: [{ id: 'bulk-' + index, text: 'x'.repeat(2048) }],
        activeCowBranchRef: null,
      });
    }
    assert.equal(store.size, 257);
    const reopened = new FileAnchorStore({ filePath });
    assert.equal(reopened.loadStatus, 'loaded');
    assert.equal(reopened.size, 257);
    assert.equal(reopened.listSummaries().length, 257);
    assert.deepEqual(reopened.load('/docs/bulk/000.md')?.state.spatialNotes, [
      { id: 'bulk-0', text: 'x'.repeat(2048) },
    ]);
    assert.deepEqual(reopened.load('/docs/bulk/256.md')?.state.spatialNotes, [
      { id: 'bulk-256', text: 'x'.repeat(2048) },
    ]);
    assert.equal(reopened.load('/docs/bulk/257.md'), undefined);
  });
});

test('per-file sidecar accepts a state larger than the legacy 512 KiB and 8 MiB flat limits', () => {
  withTempDir((dir) => {
    const filePath = join(dir, 'file-anchors.json');
    const bigText = 'x'.repeat(FILE_ANCHOR_STORE_MAX_FILE_BYTES + 1024);
    const store = new FileAnchorStore({ filePath });
    const anchor = resolveFileAnchorKey('/docs/giant.md');
    const saved = store.save(anchor, { overlayPatchRecords: [{ id: 'giant', payload: bigText }] });
    assert.equal(saved.state.overlayPatchRecords.length, 1);
    assert.equal(Buffer.byteLength(JSON.stringify(saved.state), 'utf8') > FILE_ANCHOR_STORE_MAX_STATE_BYTES, true);
    assert.equal(Buffer.byteLength(JSON.stringify(saved.state), 'utf8') > FILE_ANCHOR_STORE_MAX_FILE_BYTES, true);

    const manifestText = readFileSync(filePath, 'utf8');
    assert.equal(manifestText.includes(bigText.slice(0, 64)), false);
    const reopened = new FileAnchorStore({ filePath });
    assert.equal(reopened.loadStatus, 'loaded');
    assert.equal(reopened.loadSummary(anchor)?.stateBytes, Buffer.byteLength(JSON.stringify(saved.state), 'utf8'));
    assert.deepEqual(reopened.load(anchor)?.state, saved.state);
  });
});
