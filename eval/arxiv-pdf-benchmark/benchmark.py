#!/usr/bin/env python3
"""Offline benchmark for five arXiv double-column PDFs (issue #132 / #323).

The harness is deliberately fail-loud: all five sample PDFs must exist and the
PyMuPDF + pdfplumber extraction dependencies must be importable. It never creates
a synthetic pass. A report is written and exits 1 when metric targets are missed.
"""
from __future__ import annotations

import argparse
import difflib
import importlib
import json
import math
import re
import sys
import time
import unicodedata
from pathlib import Path
from statistics import median

SCHEMA_VERSION = 1
BENCHMARK_NAME = "arxiv-pdf-5-double-column"
HERE = Path(__file__).resolve().parent
DEFAULT_DATASET = HERE / "dataset.json"
DEFAULT_PDF_DIR = HERE / "pdfs"
THRESHOLD_KEYS = ("readingOrderAccuracy", "mathFidelity", "tableStructureAccuracy", "tableCellAccuracy", "p95LatencyMs")
METRIC_KEYS = ("readingOrderAccuracy", "mathFidelity", "tableStructureAccuracy", "tableCellAccuracy")


class BenchmarkInputError(RuntimeError):
    pass


class MissingDependencyError(BenchmarkInputError):
    pass


def _is_num(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(float(value))


def _norm(value):
    text = unicodedata.normalize("NFKC", str(value or ""))
    return re.sub(r"\s+", " ", text).strip().lower()


def validate_dataset(data):
    """Validate the annotation contract before touching PDFs or model weights."""
    if not isinstance(data, dict):
        raise BenchmarkInputError("dataset must be a JSON object")
    if data.get("schemaVersion") != SCHEMA_VERSION:
        raise BenchmarkInputError(f"dataset.schemaVersion must be {SCHEMA_VERSION}")
    if data.get("benchmark") != BENCHMARK_NAME:
        raise BenchmarkInputError(f"dataset.benchmark must be {BENCHMARK_NAME}")
    thresholds = data.get("thresholds")
    if not isinstance(thresholds, dict):
        raise BenchmarkInputError("dataset.thresholds must be an object")
    for key in THRESHOLD_KEYS:
        if not _is_num(thresholds.get(key)) or thresholds[key] <= 0:
            raise BenchmarkInputError(f"dataset.thresholds.{key} must be a positive finite number")
    for key in METRIC_KEYS:
        if thresholds[key] > 1:
            raise BenchmarkInputError(f"dataset.thresholds.{key} must be <= 1")
    papers = data.get("papers")
    if not isinstance(papers, list) or len(papers) != 5:
        raise BenchmarkInputError("dataset.papers must contain exactly 5 arXiv samples")
    seen = set()
    for index, paper in enumerate(papers):
        where = f"dataset.papers[{index}]"
        if not isinstance(paper, dict): raise BenchmarkInputError(f"{where} must be an object")
        for key in ("id", "arxivId", "title", "pdf", "url"):
            if not isinstance(paper.get(key), str) or not paper[key].strip():
                raise BenchmarkInputError(f"{where}.{key} must be a non-empty string")
        if paper["id"] in seen: raise BenchmarkInputError(f"{where}.id duplicates {paper['id']!r}")
        seen.add(paper["id"])
        if not paper["pdf"].lower().endswith(".pdf"): raise BenchmarkInputError(f"{where}.pdf must end in .pdf")
        if not paper["url"].startswith("https://arxiv.org/pdf/"): raise BenchmarkInputError(f"{where}.url must be an arXiv PDF URL")
        anchors = paper.get("readingOrder")
        if not isinstance(anchors, list) or len(anchors) < 3 or not all(isinstance(a, str) and a.strip() for a in anchors):
            raise BenchmarkInputError(f"{where}.readingOrder must contain at least 3 non-empty anchor strings")
        maths = paper.get("math")
        if not isinstance(maths, list) or not maths: raise BenchmarkInputError(f"{where}.math must contain at least one LaTeX item")
        for mi, item in enumerate(maths):
            if not isinstance(item, dict) or not isinstance(item.get("id"), str) or not item["id"].strip() or not isinstance(item.get("latex"), str) or not item["latex"].strip():
                raise BenchmarkInputError(f"{where}.math[{mi}] must have id and latex strings")
        tables = paper.get("tables")
        if not isinstance(tables, list) or not tables: raise BenchmarkInputError(f"{where}.tables must contain at least one table schema")
        for ti, table in enumerate(tables):
            tw = f"{where}.tables[{ti}]"
            if not isinstance(table, dict) or not isinstance(table.get("id"), str) or not isinstance(table.get("columns"), list):
                raise BenchmarkInputError(f"{tw} must have id and columns")
            if not table["columns"] or not all(isinstance(c, str) for c in table["columns"]) or not any(c.strip() for c in table["columns"]):
                raise BenchmarkInputError(f"{tw}.columns must be strings with at least one non-empty header")
            rows = table.get("rows", [])
            if not isinstance(rows, list): raise BenchmarkInputError(f"{tw}.rows must be an array")
            for ri, row in enumerate(rows):
                if not isinstance(row, list) or len(row) != len(table["columns"]) or not all(isinstance(c, str) for c in row):
                    raise BenchmarkInputError(f"{tw}.rows[{ri}] must have {len(table['columns'])} string cells")
    return data


def load_dataset(path=DEFAULT_DATASET):
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise BenchmarkInputError(f"cannot read dataset {path}: {exc}") from exc
    return validate_dataset(data)


def validate_sample_pdfs(dataset, pdf_dir):
    pdf_dir = Path(pdf_dir)
    missing = [paper["pdf"] for paper in dataset["papers"] if not (pdf_dir / paper["pdf"]).is_file()]
    if missing:
        raise BenchmarkInputError("missing sample PDFs in " + str(pdf_dir) + ": " + ", ".join(missing))
    invalid = []
    for paper in dataset["papers"]:
        path = pdf_dir / paper["pdf"]
        if path.stat().st_size < 5 or path.read_bytes()[:5] != b"%PDF-":
            invalid.append(str(path))
    if invalid:
        raise BenchmarkInputError("invalid sample PDF signature/empty file: " + ", ".join(invalid))


def load_pdf_dependencies(importer=None):
    import_fn = importer or importlib.import_module
    deps = {}
    missing = []
    for name, package in (("fitz", "pymupdf"), ("pdfplumber", "pdfplumber")):
        try: deps[name] = import_fn(name)
        except Exception as exc: missing.append(f"{package} ({exc})")
    if missing:
        raise MissingDependencyError("missing PDF parser dependencies: " + ", ".join(missing) + ". Install with: python -m pip install pymupdf pdfplumber")
    return deps


def _is_full_width(block, width):
    x0, x1 = float(block["x0"]), float(block["x1"])
    mid = width / 2.0
    return (x1 - x0) >= width * 0.55 or (x0 < mid - 10 and x1 > mid + 10 and (x1 - x0) >= width * 0.25)


def page_reading_order(blocks, width):
    """Column-aware reading order for one double-column page."""
    ordered = []
    region = []
    def flush():
        if not region: return
        mid = width / 2.0
        left = sorted((b for b in region if (b["x0"] + b["x1"]) / 2.0 < mid), key=lambda b: (b["y0"], b["x0"]))
        right = sorted((b for b in region if (b["x0"] + b["x1"]) / 2.0 >= mid), key=lambda b: (b["y0"], b["x0"]))
        ordered.extend(left)
        ordered.extend(right)
        region.clear()
    for block in sorted(blocks, key=lambda b: (b["y0"], b["x0"])):
        if _is_full_width(block, width):
            flush(); ordered.append(block)
        else:
            region.append(block)
    flush()
    return ordered


def extract_pdf(path, deps):
    """Extract text blocks in reading order and candidate tables with a real PDF parser."""
    t0 = time.perf_counter()
    fitz = deps["fitz"]; pdfplumber = deps["pdfplumber"]
    ordered = []
    stages = {}
    try:
        doc = fitz.open(str(path))
    except Exception as exc:
        raise BenchmarkInputError(f"cannot open PDF {path}: {exc}") from exc
    try:
        t1 = time.perf_counter()
        for pno, page in enumerate(doc, start=1):
            width = float(page.rect.width)
            blocks = []
            for raw in page.get_text("blocks"):
                if len(raw) < 5: continue
                text = " ".join(str(raw[4]).split()).strip()
                if not text: continue
                blocks.append({"page": pno, "x0": float(raw[0]), "y0": float(raw[1]), "x1": float(raw[2]), "y1": float(raw[3]), "text": text})
            ordered.extend({"page": b["page"], "text": b["text"]} for b in page_reading_order(blocks, width))
        stages["textExtractMs"] = (time.perf_counter() - t1) * 1000.0
    finally: doc.close()
    t2 = time.perf_counter()
    tables = []
    try:
        with pdfplumber.open(str(path)) as plumber:
            for pno, page in enumerate(plumber.pages, start=1):
                for raw in (page.extract_tables() or []):
                    rows = [[" ".join((cell or "").split()).strip() for cell in row] for row in raw]
                    rows = [row for row in rows if any(cell for cell in row)]
                    if len(rows) < 2: continue
                    tables.append({"page": pno, "columns": rows[0], "rows": rows[1:]})
    except Exception as exc:
        raise BenchmarkInputError(f"table extraction failed for {path}: {exc}") from exc
    stages["tableExtractMs"] = (time.perf_counter() - t2) * 1000.0
    stages["totalMs"] = (time.perf_counter() - t0) * 1000.0
    return {"readingTexts": [b["text"] for b in ordered], "tables": tables, "stages": stages}


def reading_order_accuracy(gold_anchors, ordered_texts):
    """Sequential-anchor accuracy: presence and correct column order, no bag-of-words escape."""
    haystack = _norm(" ".join(str(t) for t in ordered_texts))
    cursor = 0; matched = 0
    for anchor in gold_anchors:
        needle = _norm(anchor)
        if not needle: continue
        at = haystack.find(needle, cursor)
        if at >= 0:
            matched += 1; cursor = at + len(needle)
    return matched / max(1, len(gold_anchors))


def _norm_math(value):
    text = unicodedata.normalize("NFKC", str(value or "")).lower()
    for token in ("\\left", "\\right", "\\mathrm", "\\mathbb", "\\mathbf", "\\text", "\\frac", "\\sqrt"):
        text = text.replace(token, " ")
    text = text.replace("{", " ").replace("}", " ").replace("\\", " ")
    return re.sub(r"\s+", "", text)


def math_fidelity(gold_latex, candidate_texts):
    """Best normalized-sequence similarity between expected LaTeX and parser math text."""
    expected = _norm_math(gold_latex)
    if not expected or not candidate_texts: return 0.0
    best = 0.0
    for candidate in candidate_texts:
        got = _norm_math(candidate)
        if got: best = max(best, difflib.SequenceMatcher(None, expected, got).ratio())
    return best


def table_structure_accuracy(gold, candidate):
    """Header-column recall plus required row-count coverage; extra parser rows are allowed."""
    if not candidate: return 0.0
    gold_cols = [_norm(c) for c in gold.get("columns", [])]
    got_cols = {_norm(c) for c in candidate.get("columns", [])}
    header = sum(1 for c in gold_cols if c and c in got_cols) / max(1, len(gold_cols))
    gold_rows = gold.get("rows", [])
    got_rows = candidate.get("rows", [])
    row_cov = 1.0 if not gold_rows else min(len(gold_rows), len(got_rows)) / len(gold_rows)
    return (header + row_cov) / 2.0


def table_cell_accuracy(gold, candidate):
    """Greedy one-to-one row alignment with column-name mapping; null if no cells annotated."""
    gold_rows = gold.get("rows", [])
    if not gold_rows: return None
    if not candidate: return 0.0
    got_cols = [_norm(c) for c in candidate.get("columns", [])]
    mapping = []
    for gcol in gold.get("columns", []):
        mapping.append(next((i for i, name in enumerate(got_cols) if name == _norm(gcol)), None))
    got_rows = list(candidate.get("rows", []))
    matched_cells = 0; total_cells = 0
    for grow in gold_rows:
        for gi, cell in enumerate(grow):
            if not _norm(cell): continue
            total_cells += 1
        best = None; best_score = -1
        for ri, prow in enumerate(got_rows):
            score = 0
            for gi, cell in enumerate(grow):
                if not _norm(cell): continue
                ci = mapping[gi] if gi < len(mapping) else None
                if ci is not None and ci < len(prow) and _norm(prow[ci]) == _norm(cell): score += 1
            if score > best_score: best_score = score; best = ri
        if best is not None:
            matched_cells += max(0, best_score); got_rows.pop(best)
    return 0.0 if total_cells == 0 else matched_cells / total_cells


def _best_table_scores(gold_tables, candidate_tables):
    if not candidate_tables: return 0.0, (0.0 if any(t.get("rows") for t in gold_tables) else None)
    structure_best = 0.0; cell_values = []
    for gold in gold_tables:
        scored = []
        for cand in candidate_tables:
            s = table_structure_accuracy(gold, cand); c = table_cell_accuracy(gold, cand)
            scored.append((s + (c or 0.0), s, c))
        best = max(scored, key=lambda x: x[0])
        structure_best = max(structure_best, best[1])
        if best[2] is not None: cell_values.append(best[2])
    cell_best = None if not cell_values else sum(cell_values) / len(cell_values)
    return structure_best, cell_best


def evaluate_document(paper, extraction):
    order = reading_order_accuracy(paper["readingOrder"], extraction.get("readingTexts", []))
    math_scores = [math_fidelity(item["latex"], extraction.get("readingTexts", [])) for item in paper["math"]]
    table_structure, table_cell = _best_table_scores(paper["tables"], extraction.get("tables", []))
    return {"readingOrderAccuracy": order, "mathFidelity": sum(math_scores) / max(1, len(math_scores)),
            "tableStructureAccuracy": table_structure, "tableCellAccuracy": table_cell,
            "stages": extraction.get("stages", {})}


def _percentile(values, q):
    if not values: return None
    ordered = sorted(float(v) for v in values)
    idx = max(0, min(len(ordered) - 1, math.ceil(len(ordered) * q) - 1))
    return ordered[idx]


def evaluate_dataset(dataset, pdf_dir, deps=None, extractor=None):
    dataset = validate_dataset(dataset)
    pdf_dir = Path(pdf_dir)
    if extractor is None: validate_sample_pdfs(dataset, pdf_dir)
    if deps is None and extractor is None: deps = load_pdf_dependencies()
    extract = extractor or extract_pdf
    papers = []
    errors = []
    for paper in dataset["papers"]:
        started = time.perf_counter()
        try:
            extraction = extract(pdf_dir / paper["pdf"], deps)
            metrics = evaluate_document(paper, extraction)
            entry = {"id": paper["id"], "arxivId": paper["arxivId"], **metrics,
                     "totalMs": round(float(extraction.get("stages", {}).get("totalMs", (time.perf_counter() - started) * 1000.0)), 3)}
            papers.append(entry)
        except Exception as exc:
            message = f"{paper['id']}: {type(exc).__name__}: {exc}"
            errors.append(message)
            papers.append({"id": paper["id"], "arxivId": paper["arxivId"], "readingOrderAccuracy": 0.0,
                           "mathFidelity": 0.0, "tableStructureAccuracy": 0.0, "tableCellAccuracy": None,
                           "totalMs": round((time.perf_counter() - started) * 1000.0, 3), "error": message})
    def mean(key):
        vals = [p[key] for p in papers if isinstance(p.get(key), (int, float))]
        return sum(vals) / len(vals) if vals else 0.0
    aggregate = {key: mean(key) for key in METRIC_KEYS}
    total_ms = [float(p.get("totalMs", 0.0)) for p in papers]
    aggregate.update({"p50Ms": _percentile(total_ms, 0.5), "p95Ms": _percentile(total_ms, 0.95),
                      "maxMs": max(total_ms) if total_ms else None, "errorCount": len(errors),
                      "errorRate": len(errors) / len(papers), "sampleCount": len(papers)})
    failures = []
    if errors: failures.append(f"{len(errors)} sample(s) failed extraction")
    thresholds = dataset["thresholds"]
    for key in METRIC_KEYS:
        if aggregate[key] < thresholds[key]: failures.append(f"{key} {aggregate[key]:.4f} < {thresholds[key]}")
    if aggregate["p95Ms"] is not None and aggregate["p95Ms"] > thresholds["p95LatencyMs"]:
        failures.append(f"p95Ms {aggregate['p95Ms']:.3f} > {thresholds['p95LatencyMs']}")
    report = {"schemaVersion": SCHEMA_VERSION, "benchmark": BENCHMARK_NAME,
              "dataset": "dataset.json", "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
              "dependencies": ["pymupdf", "pdfplumber"], "thresholds": thresholds,
              "papers": papers, "aggregate": aggregate, "errors": errors, "failures": failures,
              "pass": len(failures) == 0}
    validate_report(report)
    return report


def validate_report(report):
    if not isinstance(report, dict): raise BenchmarkInputError("report must be an object")
    for key in ("schemaVersion", "benchmark", "generatedAt", "dependencies", "thresholds", "papers", "aggregate", "errors", "failures", "pass"):
        if key not in report: raise BenchmarkInputError(f"report missing {key}")
    if report["schemaVersion"] != SCHEMA_VERSION or report["benchmark"] != BENCHMARK_NAME: raise BenchmarkInputError("report identity mismatch")
    if not isinstance(report["papers"], list) or len(report["papers"]) != 5: raise BenchmarkInputError("report.papers must contain 5 results")
    if not isinstance(report["pass"], bool): raise BenchmarkInputError("report.pass must be boolean")
    for i, paper in enumerate(report["papers"]):
        for key in ("id", "arxivId", "totalMs"):
            if key not in paper: raise BenchmarkInputError(f"report.papers[{i}].{key} missing")
    agg = report["aggregate"]
    for key in (*METRIC_KEYS, "p50Ms", "p95Ms", "errorCount", "errorRate", "sampleCount"):
        if key not in agg or not _is_num(agg[key]): raise BenchmarkInputError(f"report.aggregate.{key} missing/non-numeric")
    if report["pass"] and report["failures"]: raise BenchmarkInputError("report pass cannot coexist with failures")
    return report


def main(argv=None):
    parser = argparse.ArgumentParser(description="Five-paper arXiv PDF double-column math/table benchmark")
    parser.add_argument("--dataset", default=str(DEFAULT_DATASET))
    parser.add_argument("--pdf-dir", default=str(DEFAULT_PDF_DIR))
    parser.add_argument("--report", default=None)
    args = parser.parse_args(argv)
    try:
        dataset = load_dataset(args.dataset)
    except BenchmarkInputError as exc:
        print(f"arxiv-pdf-benchmark: FAIL: {exc}", file=sys.stderr); return 2
    try:
        validate_sample_pdfs(dataset, args.pdf_dir)
        deps = load_pdf_dependencies()
    except MissingDependencyError as exc:
        print(f"arxiv-pdf-benchmark: FAIL: {exc}", file=sys.stderr); return 2
    except BenchmarkInputError as exc:
        print(f"arxiv-pdf-benchmark: FAIL: {exc}", file=sys.stderr); return 2
    try: report = evaluate_dataset(dataset, args.pdf_dir, deps=deps)
    except BenchmarkInputError as exc:
        print(f"arxiv-pdf-benchmark: FAIL: {exc}", file=sys.stderr); return 2
    if args.report:
        out = Path(args.report); out.parent.mkdir(parents=True, exist_ok=True); out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, indent=2, ensure_ascii=False))
    if not report["pass"]:
        print("arxiv-pdf-benchmark: FAIL: " + "; ".join(report["failures"]), file=sys.stderr)
        return 1
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
