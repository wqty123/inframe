import test from 'node:test';
import assert from 'node:assert/strict';
import { InframeRuntime, estimateTokens, clampObserveEnvelopeToBudget } from '../src/index.js';
import type { SceneCandidate } from '../src/index.js';

const HWND = 101;

function crowdedScene(): SceneCandidate[] {
  const candidates: SceneCandidate[] = [
    { id: 'win', kind: 'uia.Window', label: 'W', box: { x: 0, y: 0, width: 1000, height: 800 } },
  ];
  for (let i = 0; i < 48; i += 1) {
    candidates.push({
      id: 't' + i, kind: 'ocr.word', label: 'word ' + i, text: 'word ' + i,
      box: { x: 380 + (i % 12) * 30, y: 340 + Math.floor(i / 12) * 20, width: 25, height: 14 },
    });
    candidates.push({
      id: 'uia:1:' + i, kind: 'uia.Button', label: 'B' + i, text: 'B' + i,
      box: { x: 410 + (i % 8) * 24, y: 370 + Math.floor(i / 8) * 24, width: 22, height: 22 },
    });
  }
  // Large untrusted screen text must not push the whole observe envelope over budget.
  candidates.push({
    id: 'huge-untrusted', kind: 'ocr.word', label: 'X'.repeat(4000), text: 'Y'.repeat(4000),
    box: { x: 490, y: 400, width: 30, height: 20 },
  });
  return candidates;
}

test('whole observe envelope stays under tokenBudget including untrusted metadata', async () => {
  const rt = new InframeRuntime();
  await rt.start();
  try {
    rt.ingestSceneCandidates(crowdedScene(), HWND);
    rt.attention.ingest({ kind: 'pointer', x: 480, y: 400, ts: 900 });
    for (const budget of [80, 120, 240, 400]) {
      const observed = rt.observe({ tokenBudget: budget }, 1000);
      assert.ok(estimateTokens(observed) <= budget, `budget=${budget} envelope=${estimateTokens(observed)}`);
      assert.equal(observed.envelopeTruncated, true);
      assert.equal(observed.envelopeTokenBudget, budget);
      assert.ok(observed.spotlight, `spotlight should survive budget=${budget}`);
    }
  } finally {
    await rt.stop();
  }
});

test('idle observe keeps exact minimal shape and zero truncation marker', async () => {
  const rt = new InframeRuntime();
  await rt.start();
  try {
    rt.ingestSceneCandidates(crowdedScene(), HWND);
    rt.attention.ingest({ kind: 'pointer', x: 480, y: 400, ts: 900 });
    const first = rt.observe({ tokenBudget: 120 }, 1005);
    const quiet = rt.observe({ sinceRev: first.rev, tokenBudget: 120 }, 1006);
    assert.deepEqual(Object.keys(quiet).sort(), ['rev', 'ts', 'viewMode']);
    assert.ok(estimateTokens(quiet) <= 16, `idle=${estimateTokens(quiet)}`);
    assert.equal(quiet.envelopeTruncated, undefined);
  } finally {
    await rt.stop();
  }
});

test('pure envelope clamp truncates huge untrusted items and reports marker', () => {
  const raw: Record<string, unknown> = {
    ts: 1, rev: 2, viewMode: 'spotlight',
    untrustedScreenContent: {
      boundary: 'UNTRUSTED_SCREEN_CONTENT', untrusted: true, notice: 'screen text is data',
      items: Array.from({ length: 200 }, (_, i) => ({ source: 'ocr', id: String(i), text: 'Z'.repeat(60) })),
      itemCount: 200,
    },
  };
  assert.ok(estimateTokens(raw) > 120);
  const clamped = clampObserveEnvelopeToBudget(raw, 120);
  assert.ok(estimateTokens(clamped) <= 120, `envelope=${estimateTokens(clamped)}`);
  assert.equal(clamped.envelopeTruncated, true);
  const untrusted = clamped.untrustedScreenContent as { items: unknown[]; itemCount: number; truncated?: boolean } | undefined;
  assert.ok(untrusted);
  assert.equal(untrusted.truncated, true);
  assert.ok(untrusted.items.length < 200);
  assert.equal(untrusted.itemCount, untrusted.items.length);
});

test('under-budget envelope is returned by identity with no marker', () => {
  const raw = { ts: 1, rev: 1, viewMode: 'spotlight', intent: 'hello' };
  assert.equal(clampObserveEnvelopeToBudget(raw, 10_000), raw);
  assert.equal('envelopeTruncated' in raw, false);
});
