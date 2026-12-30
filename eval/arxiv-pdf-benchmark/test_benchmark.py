from __future__ import annotations
import copy, importlib.util, json, subprocess, sys, tempfile, unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("arxiv_pdf_benchmark", HERE / "benchmark.py")
bm = importlib.util.module_from_spec(spec); spec.loader.exec_module(bm)

class BenchmarkUnitTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dataset = bm.load_dataset(HERE / "dataset.json")
    def test_default_dataset_schema_and_five_samples(self):
        self.assertEqual(len(self.dataset["papers"]), 5)
        self.assertEqual([p["arxivId"] for p in self.dataset["papers"]],
                         ["1706.03762", "1810.04805", "1512.03385", "1406.2661", "1503.02531"])
        self.assertEqual(len({p["id"] for p in self.dataset["papers"]}), 5)
        self.assertTrue(all(p["math"] and p["tables"] and len(p["readingOrder"]) >= 3 for p in self.dataset["papers"]))
    def test_dataset_validation_rejects_short_duplicate_bad_rows_and_thresholds(self):
        short = copy.deepcopy(self.dataset); short["papers"].pop()
        with self.assertRaisesRegex(bm.BenchmarkInputError, "exactly 5"): bm.validate_dataset(short)
        dup = copy.deepcopy(self.dataset); dup["papers"][1]["id"] = dup["papers"][0]["id"]
        with self.assertRaisesRegex(bm.BenchmarkInputError, "duplicates"): bm.validate_dataset(dup)
        badrows = copy.deepcopy(self.dataset); badrows["papers"][0]["tables"][0]["rows"][0].pop()
        with self.assertRaisesRegex(bm.BenchmarkInputError, "string cells"): bm.validate_dataset(badrows)
        th = copy.deepcopy(self.dataset); th["thresholds"]["mathFidelity"] = 1.5
        with self.assertRaisesRegex(bm.BenchmarkInputError, "<= 1"): bm.validate_dataset(th)
        badurl = copy.deepcopy(self.dataset); badurl["papers"][0]["url"] = "https://example.com/x.pdf"
        with self.assertRaisesRegex(bm.BenchmarkInputError, "arXiv PDF URL"): bm.validate_dataset(badurl)
    def test_double_column_reading_order_is_column_aware_with_full_width_break(self):
        blocks = [
            {"text": "LEFT-1", "x0": 50, "y0": 100, "x1": 280, "y1": 150},
            {"text": "RIGHT-2", "x0": 320, "y0": 150, "x1": 560, "y1": 200},
            {"text": "LEFT-2", "x0": 50, "y0": 250, "x1": 280, "y1": 300},
            {"text": "RIGHT-1", "x0": 320, "y0": 100, "x1": 560, "y1": 150},
            {"text": "TITLE", "x0": 50, "y0": 30, "x1": 550, "y1": 80},
        ]
        got = [b["text"] for b in bm.page_reading_order(blocks, 600)]
        self.assertEqual(got, ["TITLE", "LEFT-1", "LEFT-2", "RIGHT-1", "RIGHT-2"])
    def test_reading_order_accuracy_penalizes_reversed_columns(self):
        gold = ["Alpha", "Beta", "Gamma"]
        self.assertEqual(bm.reading_order_accuracy(gold, ["Alpha", "Beta", "Gamma"]), 1.0)
        reversed_score = bm.reading_order_accuracy(gold, ["Gamma", "Beta", "Alpha"])
        self.assertLess(reversed_score, 0.5, "bag-of-words order must not pass")
        self.assertEqual(bm.reading_order_accuracy(gold, ["Alpha", "Gamma"]), 2/3)
    def test_math_fidelity_normalizes_latex_and_uses_best_candidate(self):
        latex = r"\frac{a}{b} + \sqrt{x}"
        self.assertEqual(bm.math_fidelity(latex, [r"\frac{a}{b} + \sqrt{x}"]), 1.0)
        self.assertGreater(bm.math_fidelity(latex, ["noise", "a b x"]), 0.8)
        self.assertLess(bm.math_fidelity(latex, ["unrelated words"]), 0.25)
    def test_table_structure_and_cell_alignment_metrics(self):
        gold = {"columns": ["Name", "Score"], "rows": [["Ada", "95"], ["Bob", "88"]]}
        exact = {"columns": ["Name", "Score"], "rows": [["Ada", "95"], ["Bob", "88"]]}
        self.assertEqual(bm.table_structure_accuracy(gold, exact), 1.0)
        self.assertEqual(bm.table_cell_accuracy(gold, exact), 1.0)
        swapped = {"columns": ["Score", "Name"], "rows": [["88", "Bob"], ["95", "Ada"]]}
        self.assertEqual(bm.table_structure_accuracy(gold, swapped), 1.0)
        self.assertEqual(bm.table_cell_accuracy(gold, swapped), 1.0)
        partial = {"columns": ["Name", "Score"], "rows": [["Ada", "95"], ["Bob", "wrong"]]}
        self.assertEqual(bm.table_cell_accuracy(gold, partial), 0.75)
        missing = {"columns": ["Name"], "rows": [["Ada"]]}
        self.assertLess(bm.table_structure_accuracy(gold, missing), 0.8)
        self.assertIsNone(bm.table_cell_accuracy({"columns": ["A"], "rows": []}, exact))
        self.assertEqual(bm.table_structure_accuracy(gold, None), 0.0)
        self.assertEqual(bm.table_cell_accuracy(gold, None), 0.0)
    def test_latency_percentiles_and_report_schema_validation(self):
        self.assertEqual(bm._percentile([1, 2, 3, 4, 100], 0.5), 3)
        self.assertEqual(bm._percentile([1, 2, 3, 4, 100], 0.95), 100)
        self.assertIsNone(bm._percentile([], 0.95))
        report = {"schemaVersion": 1, "benchmark": bm.BENCHMARK_NAME, "generatedAt": "x",
                  "dependencies": ["pymupdf", "pdfplumber"], "thresholds": self.dataset["thresholds"],
                  "papers": [{"id": p["id"], "arxivId": p["arxivId"], "totalMs": 10.0} for p in self.dataset["papers"]],
                  "aggregate": {"readingOrderAccuracy": 1, "mathFidelity": 1, "tableStructureAccuracy": 1, "tableCellAccuracy": 1,
                                "p50Ms": 10, "p95Ms": 10, "maxMs": 10, "errorCount": 0, "errorRate": 0, "sampleCount": 5},
                  "errors": [], "failures": [], "pass": True}
        self.assertIs(bm.validate_report(report), report)
        report["failures"] = ["metric"]
        with self.assertRaisesRegex(bm.BenchmarkInputError, "cannot coexist"): bm.validate_report(report)
    def _fake_extraction(self, paper):
        return {"readingTexts": list(paper["readingOrder"]), "stages": {"totalMs": 10.0},
                "tables": [{"columns": t["columns"], "rows": t["rows"]} for t in paper["tables"]],
                "mathTexts": None}
    def test_evaluate_dataset_end_to_end_with_injected_parser_and_failure_report(self):
        papers = {p["pdf"]: p for p in self.dataset["papers"]}
        def extract(path, deps):
            paper = papers[Path(path).name]
            out = self._fake_extraction(paper)
            # The math score compares LaTeX against extracted reading text; use the expected LaTeX as the candidate.
            out["readingTexts"] = list(paper["readingOrder"]) + [m["latex"] for m in paper["math"]]
            return out
        report = bm.evaluate_dataset(self.dataset, HERE / "pdfs", deps={}, extractor=extract)
        self.assertIs(report["pass"], True, report["failures"])
        self.assertEqual(report["aggregate"]["errorCount"], 0)
        self.assertEqual(report["aggregate"]["readingOrderAccuracy"], 1.0)
        self.assertEqual(report["aggregate"]["mathFidelity"], 1.0)
        def explode(path, deps): raise RuntimeError("parser exploded")
        bad = bm.evaluate_dataset(self.dataset, HERE / "pdfs", deps={}, extractor=explode)
        self.assertIs(bad["pass"], False)
        self.assertEqual(bad["aggregate"]["errorCount"], 5)
        self.assertTrue(all("parser exploded" in e for e in bad["errors"]))
    def test_dependency_loader_fails_loud_when_imports_missing(self):
        def missing(name): raise ImportError("not installed")
        with self.assertRaisesRegex(bm.MissingDependencyError, "missing PDF parser dependencies.*pymupdf.*pdfplumber.*pip install"):
            bm.load_pdf_dependencies(missing)
    def test_sample_pdf_validator_lists_every_missing_file_and_rejects_bad_signature(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(bm.BenchmarkInputError) as missing:
                bm.validate_sample_pdfs(self.dataset, tmp)
            text = str(missing.exception)
            self.assertIn("missing sample PDFs", text)
            for paper in self.dataset["papers"]: self.assertIn(paper["pdf"], text)
            for paper in self.dataset["papers"]: (Path(tmp) / paper["pdf"]).write_bytes(b"not a pdf")
            with self.assertRaisesRegex(bm.BenchmarkInputError, "invalid sample PDF signature"):
                bm.validate_sample_pdfs(self.dataset, tmp)
    def test_cli_fails_loud_exit_2_when_samples_absent(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc = subprocess.run([sys.executable, str(HERE / "benchmark.py"), "--pdf-dir", tmp],
                                  capture_output=True, text=True, timeout=30)
        self.assertEqual(proc.returncode, 2, proc.stderr)
        self.assertIn("missing sample PDFs", proc.stderr)
        self.assertNotIn('"pass": true', proc.stdout)

if __name__ == "__main__":
    unittest.main()
