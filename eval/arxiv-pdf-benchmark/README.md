# arXiv five-paper double-column benchmark

This directory is the runnable evaluation contract for the remaining #323 P0 item:
five real arXiv PDFs with double-column reading order, math/LaTeX fidelity, table
structure/cell alignment, and latency/error reporting.

It is intentionally fail-loud. PDFs are not vendored; the default run exits **2** and
lists all five missing files until they are downloaded. Missing `pymupdf` or
`pdfplumber` also exits **2** with an install hint. A run that evaluates all five and
misses any declared threshold exits **1**; only a complete threshold-passing run exits 0.

## Samples and setup

Download the five PDFs into `pdfs/` (exact filenames in `dataset.json`):

```powershell
$dir = "eval/arxiv-pdf-benchmark/pdfs"
New-Item -ItemType Directory -Force $dir | Out-Null
"1706.03762","1810.04805","1512.03385","1406.2661","1503.02531" | ForEach-Object {
  Invoke-WebRequest "https://arxiv.org/pdf/$_" -OutFile "$dir/$_.pdf"
}
python -m pip install pymupdf pdfplumber
python eval/arxiv-pdf-benchmark/benchmark.py --report eval/arxiv-pdf-benchmark/report.json
```

The dataset uses: Attention Is All You Need (1706.03762), BERT (1810.04805),
Deep Residual Learning (1512.03385), Generative Adversarial Nets (1406.2661), and
Distilling the Knowledge in a Neural Network (1503.02531). `dataset.json` carries the
manually curated reading-order anchors, expected LaTeX, table columns, and verified
cell rows (empty cell rows mean structure-only annotation for that sample).

## Metrics and schema

- `readingOrderAccuracy`: sequential anchor match. An anchor counts only when it is
  found after the previous anchor; reversed columns therefore cannot produce a bag-of-words pass.
- `mathFidelity`: best normalized LaTeX-vs-extracted-text SequenceMatcher ratio over
  expected equations.
- `tableStructureAccuracy`: mean of required header-column recall and required row coverage.
- `tableCellAccuracy`: greedy one-to-one row alignment with column-name mapping over
  annotated cell rows; null when a sample has no cell-row annotation.
- latency: per-stage extraction times (`textExtractMs`, `tableExtractMs`, `totalMs`) and
  aggregate p50/p95/max; any sample error is reported and contributes zero metrics.

`report.schema.json` documents the stable report envelope. Python runtime validation is
in `validate_report`; invalid datasets or reports raise before a pass can be emitted.

## Recorded baseline on the five real arXiv PDFs (2026-12-31)

Downloading the five arXiv PDFs listed above and running the harness with the installed PyMuPDF + pdfplumber dependencies produced a **failing baseline** (`exit 1`, `pass:false`), which is the expected honest result before a better parser:

| sample | readingOrder | mathFidelity | tableStructure | tableCell | totalMs |
|---|---:|---:|---:|---:|---:|
| attention 1706.03762 | 1.0000 | 0.9032 | 0.5000 | 0.0000 | 5304.5 |
| bert 1810.04805 | 1.0000 | 0.2979 | 0.5000 | n/a | 3673.2 |
| resnet 1512.03385 | 1.0000 | 0.8148 | 0.5000 | 0.0000 | 2949.4 |
| gan 1406.2661 | 1.0000 | 0.8507 | 0.5000 | n/a | 2178.3 |
| distilling 1503.02531 | 1.0000 | 0.8000 | 0.0000 | 0.0000 | 1614.2 |

Aggregate: p50 2949.397 ms, p95 5304.516 ms, 0 extraction errors; failures: mathFidelity 0.7333 < 0.8, tableStructureAccuracy 0.4000 < 0.9, tableCellAccuracy 0.0000 < 0.8. This is a measurement baseline, not an acceptance pass; the PDFs themselves are not committed.

## Automated tests

```powershell
python -m unittest eval/arxiv-pdf-benchmark/test_benchmark.py -v
```

The unit tests cover dataset/schema validation, pure column-aware reading order, math
and table metric calculations, percentile latency math, fake-parser end-to-end scoring,
and the real CLI fail-loud path for absent PDFs/dependencies.
