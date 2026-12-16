import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ProcessWorkerTranslationEngine,
  runLocalTranslationBenchmark,
  type FastPathItem,
  type LocalTranslationEngine,
} from '../src/index.js';

const FAKE_WORKER_SOURCE = `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const translations = {};
  for (const item of req.items) {
    translations[item.id] = '[' + (item.sourceLang || 'auto') + '>' + item.targetLang + '] ' + item.text;
  }
  process.stdout.write(JSON.stringify({ id: req.id, type: 'result', translations }) + '\\n');
});
`;

function corpusForBenchmark(): FastPathItem[] {
  return [
    { id: 'j1', text: 'おはよう', sourceLang: 'ja', targetLang: 'zh-CN' },
    { id: 'j2', text: 'こんにちは', sourceLang: 'ja', targetLang: 'zh-CN' },
    { id: 'j3', text: 'ありがとう', sourceLang: 'ja', targetLang: 'zh-CN' },
    { id: 'j4', text: '次へ進む', sourceLang: 'ja', targetLang: 'zh-CN', domainHint: 'ui' },
    { id: 'j5', text: 'セーブ', sourceLang: 'ja', targetLang: 'zh-CN', domainHint: 'ui' },
    { id: 'j6', text: 'おやすみ', sourceLang: 'ja', targetLang: 'zh-CN' },
    { id: 'e1', text: 'Start game', sourceLang: 'en', targetLang: 'zh-CN', domainHint: 'ui' },
    { id: 'e2', text: 'Continue', sourceLang: 'en', targetLang: 'zh-CN', domainHint: 'ui' },
    { id: 'e3', text: 'Settings', sourceLang: 'en', targetLang: 'zh-CN', domainHint: 'ui' },
    { id: 'e4', text: 'Quit', sourceLang: 'en', targetLang: 'zh-CN', domainHint: 'ui' },
  ];
}

describe('local fast-path — runLocalTranslationBenchmark', () => {
  it('measures per-batch latency on an injected clock and enforces the 40ms budget', async () => {
    let clock = 1000;
    let calls = 0;
    const engine: LocalTranslationEngine = {
      modelId: 'bench-fake-ja-zh',
      async translateBatch(items) {
        calls += 1;
        clock += 5;
        const out = new Map<string, string>();
        for (const item of items) out.set(item.id, `[zh] ${item.text}`);
        return out;
      },
    };

    const report = await runLocalTranslationBenchmark({
      engine,
      corpus: corpusForBenchmark(),
      batchSize: 4,
      now: () => clock,
    });

    assert.equal(calls, 3);
    assert.equal(report.engineModelId, 'bench-fake-ja-zh');
    assert.equal(report.totalItems, 10);
    assert.equal(report.batchCount, 3);
    assert.deepEqual(report.perBatchMs, [5, 5, 5]);
    assert.equal(report.meanBatchMs, 5);
    assert.equal(report.p95BatchMs, 5);
    assert.equal(report.maxBatchMs, 5);
    assert.equal(report.targetMsPerBatch, 40);
    assert.equal(report.withinTarget, true);
    assert.equal(report.missingTranslations, 0);
    assert.equal(report.byPair['ja->zh-CN']?.items, 6);
    assert.equal(report.byPair['en->zh-CN']?.items, 4);
    assert.equal(report.byPair['ja->zh-CN']?.batches, 2);
    assert.equal(report.byPair['en->zh-CN']?.batches, 2);
    assert.equal(report.byPair['ja->zh-CN']?.maxBatchMs, 5);
  });

  it('flags budgets that are exceeded, counts missing translations and groups defaulted source languages', async () => {
    let clock = 0;
    const engine: LocalTranslationEngine = {
      modelId: 'bench-slow',
      async translateBatch(items) {
        clock += items.some((i) => i.id === 'slow') ? 60 : 10;
        const out = new Map<string, string>();
        for (const item of items) {
          if (item.id !== 'missing') out.set(item.id, `[zh] ${item.text}`);
        }
        return out;
      },
    };
    const corpus: FastPathItem[] = [
      { id: 'a', text: 'おはよう', targetLang: 'zh-CN' },
      { id: 'b', text: 'ありがとう', targetLang: 'zh-CN' },
      { id: 'slow', text: '重い', targetLang: 'zh-CN' },
      { id: 'missing', text: '欠落', targetLang: 'zh-CN' },
      { id: 'en', text: 'Settings', sourceLang: 'en', targetLang: 'zh-CN' },
    ];
    const report = await runLocalTranslationBenchmark({
      engine,
      corpus,
      batchSize: 3,
      now: () => clock,
      targetMsPerBatch: 40,
      defaultSourceLang: 'ja',
    });
    assert.deepEqual(report.perBatchMs, [60, 10]);
    assert.equal(report.meanBatchMs, 35);
    assert.equal(report.maxBatchMs, 60);
    assert.equal(report.p95BatchMs, 60);
    assert.equal(report.withinTarget, false);
    assert.equal(report.missingTranslations, 1);
    assert.deepEqual(report.byPair['ja->zh-CN'], { items: 4, batches: 2, meanBatchMs: 35, maxBatchMs: 60 });
    assert.deepEqual(report.byPair['en->zh-CN'], { items: 1, batches: 1, meanBatchMs: 10, maxBatchMs: 10 });
  });

  it('handles an empty corpus without calling the engine', async () => {
    let calls = 0;
    const engine: LocalTranslationEngine = {
      modelId: 'bench-empty',
      async translateBatch() {
        calls += 1;
        return new Map();
      },
    };
    const report = await runLocalTranslationBenchmark({ engine, corpus: [], now: () => 0 });
    assert.equal(calls, 0);
    assert.equal(report.batchCount, 0);
    assert.equal(report.totalItems, 0);
    assert.equal(report.meanBatchMs, 0);
    assert.equal(report.p95BatchMs, 0);
    assert.equal(report.maxBatchMs, 0);
    assert.equal(report.withinTarget, true);
    assert.deepEqual(report.byPair, {});
  });

  it('benchmarks a real spawned worker over the ja/en -> zh-CN corpus', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'inframe-bench-'));
    const scriptPath = join(dir, 'fake-worker.mjs');
    writeFileSync(scriptPath, FAKE_WORKER_SOURCE, 'utf8');
    const engine = new ProcessWorkerTranslationEngine({
      command: process.execPath,
      args: [scriptPath],
      modelId: 'local-nmt-ja-zh-q4',
      defaultSourceLang: 'ja',
      requestTimeoutMs: 5000,
    });
    try {
      const report = await runLocalTranslationBenchmark({ engine, corpus: corpusForBenchmark(), batchSize: 4 });
      assert.equal(report.batchCount, 3);
      assert.equal(report.totalItems, 10);
      assert.equal(report.missingTranslations, 0);
      assert.equal(report.batchCount, report.perBatchMs.length);
      assert.equal(report.maxBatchMs >= report.meanBatchMs, true);
    } finally {
      await engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
