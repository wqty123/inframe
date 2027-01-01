import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FileAnchorStore,
  UNIVERSAL_MCP_TOOL_NAMES,
  buildReopenGlintHintSummary,
  buildReopenGlintPaintOp,
  normalizeFileAnchorState,
  reanchorPinnedSpan,
  reanchorPinnedSpans,
  type PinnedSpan,
} from '../src/index.js';

test('#374 P-1c / P-6: W3C pinnedSpans re-anchor exact -> position+editDistance -> normFallback approximate -> unresolved', () => {
  // 1. Exact match with prefix/suffix disambiguates repeated quotes.
  const doc = 'alpha target beta ... gamma target delta';
  const exactRes = reanchorPinnedSpan(
    { quoteExact: 'target', prefix: 'gamma ', suffix: ' delta' },
    doc,
  );
  assert.equal(exactRes.reanchorStatus, 'exact');
  assert.equal(exactRes.startOffset, doc.indexOf('gamma target delta') + 'gamma '.length);
  assert.equal(exactRes.endOffset, exactRes.startOffset! + 'target'.length);
  assert.equal(exactRes.editDistance, 0);

  // 2. Quote slightly edited in place -> TextPositionSelector + Levenshtein distance.
  const edited = 'alpha Screen Awakenlng beta';
  const posRes = reanchorPinnedSpan(
    {
      quoteExact: 'Screen Awakening',
      startOffset: 6,
      endOffset: 22,
      normFallback: { x: 0.1, y: 0.2, w: 0.3, h: 0.05 },
    },
    edited,
  );
  assert.equal(posRes.reanchorStatus, 'position');
  assert.equal(posRes.editDistance, 1);

  // 3. Rewritten beyond edit tolerance -> normFallback marked approximate.
  const rewritten = 'completely different text without matching quote';
  const approxRes = reanchorPinnedSpan(
    {
      quoteExact: 'Screen Awakening',
      startOffset: 0,
      endOffset: 16,
      normFallback: { x: 0.1, y: 0.2, w: 0.3, h: 0.05 },
    },
    rewritten,
  );
  assert.equal(approxRes.reanchorStatus, 'approximate');
  assert.deepEqual(approxRes.normRect, { x: 0.1, y: 0.2, w: 0.3, h: 0.05 });

  // 4. No match and no fallback -> unresolved.
  const unresolved = reanchorPinnedSpan({ quoteExact: 'Missing phrase' }, rewritten);
  assert.equal(unresolved.reanchorStatus, 'unresolved');

  // Glint hint summary flags confirmation when approximate or unresolved exists.
  const summary = buildReopenGlintHintSummary([exactRes, posRes, approxRes, unresolved]);
  assert.deepEqual(summary, {
    count: 4,
    exactCount: 1,
    positionCount: 1,
    approximateCount: 1,
    unresolvedCount: 1,
    needsConfirmation: true,
  });

  const cleanSummary = buildReopenGlintHintSummary(reanchorPinnedSpans([exactRes.span], doc));
  assert.equal(cleanSummary.needsConfirmation, false);
});

test('#374 P-1c: FileAnchorStore persists and reloads pinnedSpans without breaking legacy state or 4-primitive MCP', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'newtype-p1c-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const store = new FileAnchorStore({ filePath: path.join(tmpDir, 'anchors.json') });
  const span: PinnedSpan = {
    quoteExact: 'Screen Awakening',
    prefix: 'the ',
    suffix: ' plan',
    startOffset: 4,
    endOffset: 20,
    pageIndex: 0,
    normFallback: { x: 0.2, y: 0.3, w: 0.4, h: 0.05 },
  };
  const saved = store.save('C:/docs/spec.md', { pinnedSpans: [span] });
  assert.equal(saved.state.pinnedSpans?.[0]?.quoteExact, 'Screen Awakening');

  const reloaded = new FileAnchorStore({ filePath: path.join(tmpDir, 'anchors.json') }).load('C:/docs/spec.md');
  assert.deepEqual(reloaded?.state.pinnedSpans, [span]);

  // Empty pinnedSpans stays omitted for backward-compatible state shape.
  const legacy = normalizeFileAnchorState({ overlayPatchRecords: [] });
  assert.equal('pinnedSpans' in legacy, false);
  assert.equal(UNIVERSAL_MCP_TOOL_NAMES.length, 4);
});

test('#374 P-6: reopen-file glint hint & document rewrite end-to-end re-anchoring', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'newtype-p6-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const store = new FileAnchorStore({ filePath: path.join(tmpDir, 'anchors.json') });

  const spans: PinnedSpan[] = [
    {
      quoteExact: 'low latency first',
      prefix: 'Principle: ',
      suffix: ' on CPU',
      startOffset: 11,
      endOffset: 28,
    },
    {
      quoteExact: 'clean backdrop',
      startOffset: 40,
      endOffset: 54,
      normFallback: { x: 0.125, y: 0.25, w: 0.25, h: 0.05 },
    },
    {
      quoteExact: 'removed section',
    },
  ];
  const saved = store.save('C:/notes/arch.md', { pinnedSpans: spans });

  // No spans -> no glint noise.
  assert.equal(buildReopenGlintPaintOp(saved.key, [], 2560, 1600), null);

  // Simulate reopening an edited document: paragraph inserted before span 1,
  // span 2 heavily rewritten, span 3 deleted.
  const reopenedText =
    'New preamble paragraph inserted here.\n' +
    'Principle: low latency first on CPU only!\n' +
    'Totally rewritten unrelated ending.\n';
  const reloaded = new FileAnchorStore({ filePath: path.join(tmpDir, 'anchors.json') }).load('C:/notes/arch.md');
  const results = reanchorPinnedSpans(reloaded?.state.pinnedSpans ?? [], reopenedText);
  assert.equal(results[0]?.reanchorStatus, 'exact');
  assert.ok((results[0]?.startOffset ?? 0) > 11, 'shifted cleanly after preamble insertion');
  assert.equal(results[1]?.reanchorStatus, 'approximate');
  assert.equal(results[2]?.reanchorStatus, 'unresolved');

  const glint = buildReopenGlintPaintOp(saved.key, results, 2560, 1600);
  assert.ok(glint !== null);
  assert.equal(glint.kind, 'glint');
  assert.equal(glint.id, `reopen-glint:${saved.key}`);
  assert.deepEqual(glint.rect, { x: 320, y: 400, width: 640, height: 80 });
  assert.match(glint.content ?? '', /1\/3/);
  assert.match(glint.content ?? '', /1 approx/);
  assert.match(glint.content ?? '', /1 missing/);

  // Clean reopen with all exact hits produces shorter confirmation-free glint.
  const cleanResults = reanchorPinnedSpans([spans[0]!], reopenedText);
  const cleanGlint = buildReopenGlintPaintOp(saved.key, cleanResults, 2560, 1600);
  assert.ok(cleanGlint !== null);
  assert.equal(cleanGlint.ttlMs, 3000);
  assert.equal(cleanGlint.content, 'Restored 1 pinned span(s)');
});
