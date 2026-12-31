import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

function repoRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(resolve(dir, 'docs', 'roadmap.md'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error('repo root not found');
    dir = parent;
  }
}
const ROOT = repoRoot();
const BENCH = resolve(ROOT, 'eval', 'arxiv-pdf-benchmark');
const read = (relative: string): string => readFileSync(resolve(ROOT, relative), 'utf8');

test('#323 arXiv benchmark: five real arXiv samples, thresholds and report schema are present', () => {
  const dataset = JSON.parse(read('eval/arxiv-pdf-benchmark/dataset.json'));
  assert.equal(dataset.schemaVersion, 1);
  assert.equal(dataset.benchmark, 'arxiv-pdf-5-double-column');
  assert.equal(dataset.papers.length, 5);
  assert.deepEqual(dataset.papers.map((p: any) => p.arxivId), ['1706.03762','1810.04805','1512.03385','1406.2661','1503.02531']);
  assert.equal(new Set(dataset.papers.map((p: any) => p.id)).size, 5);
  for (const paper of dataset.papers) {
    assert.ok(paper.readingOrder.length >= 3); assert.ok(paper.math.length >= 1); assert.ok(paper.tables.length >= 1);
    assert.ok(paper.url.startsWith('https://arxiv.org/pdf/'));
  }
  for (const key of ['readingOrderAccuracy','mathFidelity','tableStructureAccuracy','tableCellAccuracy','p95LatencyMs']) assert.equal(typeof dataset.thresholds[key], 'number');
  const schema = JSON.parse(read('eval/arxiv-pdf-benchmark/report.schema.json'));
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(schema.properties.benchmark.const, 'arxiv-pdf-5-double-column');
  assert.equal(schema.properties.papers.minItems, 5);
});

test('#323 arXiv benchmark: harness implements real metrics and fail-loud non-zero paths (no stub pass)', () => {
  const src = read('eval/arxiv-pdf-benchmark/benchmark.py');
  for (const token of ['def validate_dataset(', 'def page_reading_order(', 'def math_fidelity(', 'def table_structure_accuracy(', 'def table_cell_accuracy(', 'def load_pdf_dependencies(', 'def validate_sample_pdfs(', 'def evaluate_dataset(', 'def validate_report(', 'def _percentile(']) assert.ok(src.includes(token), token);
  assert.match(src, /missing sample PDFs/); assert.match(src, /missing PDF parser dependencies/); assert.match(src, /return 2/); assert.match(src, /return 1/);
  assert.match(src, /"pass": len\(failures\) == 0/);
  assert.ok(src.includes('PeekNamedPipe') === false); // not a live-pipe validator
  assert.ok(existsSync(resolve(BENCH, 'pdfs', 'README.md')));
  assert.ok(read('eval/arxiv-pdf-benchmark/README.md').includes('fail-loud'));
  const tests = read('eval/arxiv-pdf-benchmark/test_benchmark.py');
  for (const token of ['test_dataset_validation_rejects', 'test_math_fidelity', 'test_table_structure', 'test_dependency_loader_fails_loud', 'test_cli_fails_loud_exit_2']) assert.ok(tests.includes(token), token);
});

test('#323 roadmap audit: checkmarks distinguish offline code claims from live acceptance', () => {
  const roadmap = read('docs/roadmap.md');
  assert.match(roadmap, /Audit note.*main @ [0-9a-f]{7,}.*Issue #323/);
  assert.match(roadmap, /offline\/unit\/source contract tests/);
  for (const item of ['P2-1', 'P2-2', 'P2-3']) {
    const line = roadmap.split('\n').find((l) => l.includes('**' + item + ' '));
    assert.ok(line, item); assert.ok(line.startsWith('- [ ]'), `${item} must be downgraded to unchecked`);
    assert.match(line, /not live-verified|never verified|not bundled/i);
  }
  for (const item of ['P3-5', 'P4-6', 'P5-5']) {
    const line = roadmap.split('\n').find((l) => l.includes('**' + item + ' '));
    assert.ok(line?.startsWith('- [ ]'), `${item} remains unchecked`);
  }
  assert.match(roadmap, /sample PDFs are not vendored/i);
  assert.match(roadmap, /eval\/arxiv-pdf-benchmark/);
});
