from __future__ import annotations

import importlib.util
import io
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("seg_bench", HERE / "bench_seg.py")
bm = importlib.util.module_from_spec(spec)
assert spec.loader is not None
spec.loader.exec_module(bm)


class SegBenchUnitTests(unittest.TestCase):
    def test_thread_cap(self):
        self.assertEqual(bm.recommended_intra_op_threads(1), 1)
        self.assertEqual(bm.recommended_intra_op_threads(2), 1)
        self.assertEqual(bm.recommended_intra_op_threads(16), 14)
        self.assertEqual(bm.recommended_intra_op_threads(20), 18)

    def test_percentile_and_empty_guard(self):
        self.assertEqual(bm.percentile([1, 2, 3, 4, 100], 0.5), 3)
        self.assertEqual(bm.percentile([1, 2, 3, 4, 100], 0.95), 100)
        with self.assertRaises(ValueError):
            bm.percentile([], 0.95)
        with self.assertRaises(ValueError):
            bm.percentile([1.0], 1.5)

    def test_dtype_mapping_does_not_guess(self):
        self.assertEqual(bm.onnx_type_to_dtype_name("tensor(float)"), "float32")
        self.assertEqual(bm.onnx_type_to_dtype_name("tensor(float16)"), "float16")
        self.assertEqual(bm.onnx_type_to_dtype_name("tensor(uint8)"), "uint8")
        self.assertEqual(bm.onnx_type_to_dtype_name("tensor(int32)"), "int32")
        self.assertEqual(bm.onnx_type_to_dtype_name("tensor(bool)"), "bool")
        with self.assertRaises(ValueError):
            bm.onnx_type_to_dtype_name("tensor(string)")

    def test_dynamic_shape_is_rejected_without_override(self):
        with self.assertRaisesRegex(ValueError, "dynamic dimension"):
            bm.resolve_input_shape("image", [1, 3, "height", "width"], {})
        dims, source = bm.resolve_input_shape("image", [1, 3, "height", "width"], {"image": [1, 3, 64, 64]})
        self.assertEqual(dims, [1, 3, 64, 64])
        self.assertEqual(source, "override")
        dims2, source2 = bm.resolve_input_shape("mask", [1, 2, 224, 224], {})
        self.assertEqual((dims2, source2), ([1, 2, 224, 224], "model"))
        with self.assertRaises(ValueError):
            bm.resolve_input_shape("image", [1, 3, 64, 64], {"image": [1, 3, 64]})

    def test_parse_input_shapes(self):
        self.assertEqual(bm.parse_input_shapes(["image=1,3,1024,1024"]), {"image": [1, 3, 1024, 1024]})
        self.assertEqual(bm.parse_input_shapes([]), {})
        for bad in ("image", "=1,3", "image=0,3", "image=a,3", "image=1,-3"):
            with self.assertRaises(ValueError):
                bm.parse_input_shapes([bad])

    def test_fastsam_memory_gate_fails_closed(self):
        self.assertTrue(bm.fastsam_memory_gate_blocks(None))
        self.assertTrue(bm.fastsam_memory_gate_blocks(1199.99))
        self.assertTrue(bm.fastsam_memory_gate_blocks(1200.0))
        self.assertFalse(bm.fastsam_memory_gate_blocks(1200.01))
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "mini.onnx"
            path.write_bytes(b"")
            for value in (None, 1200.0, 1199.0):
                with mock.patch.object(bm, "available_ram_mb", return_value=value):
                    result = bm.bench_model(path, "FastSAM-s", 2, 1, True)
                self.assertEqual(result["status"], "skipped_low_memory")
                self.assertIsNone(result["p50Ms"])
                self.assertTrue(result["memoryGate"]["blocked"])

    def test_missing_weights_is_honest(self):
        with tempfile.TemporaryDirectory() as tmp:
            missing = Path(tmp) / "does-not-exist.onnx"
            result = bm.bench_model(missing, "MobileSAM", 3, 1, False)
        self.assertEqual(result["status"], "missing_weights")
        self.assertIsNone(result["p50Ms"])
        self.assertIsNone(result["p95Ms"])
        self.assertIsNone(result["peakRssMb"])
        self.assertEqual(result["label"], "待实测")
        self.assertEqual(result["latenciesMs"], [])
        self.assertIn("schemaVersion", result)
        self.assertIn("generatedAt", result)

    def test_invalid_runs_and_warmup_raise(self):
        with tempfile.TemporaryDirectory() as tmp:
            missing = Path(tmp) / "missing.onnx"
            with self.assertRaisesRegex(ValueError, "runs"):
                bm.bench_model(missing, "x", 0, 1, False)
            with self.assertRaisesRegex(ValueError, "warmup"):
                bm.bench_model(missing, "x", 1, -1, False)

    def test_cli_rejects_silent_clamps(self):
        with mock.patch("sys.argv", ["bench_seg.py", "--model", "x.onnx", "--runs", "0"]):
            with redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit):
                    bm.main()

    def test_peak_rss_reporter_returns_a_number(self):
        value = bm.process_peak_rss_mb()
        self.assertIsNotNone(value)
        self.assertGreater(value, 0.0)


if __name__ == "__main__":
    unittest.main()