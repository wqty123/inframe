from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

SCRIPTS = Path(__file__).resolve().parent
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))
import eyetrax_healthcheck as hc


def good_importer(name):
    if name == "eyetrax":
        return SimpleNamespace(__version__="test-eyetrax")
    if name == "cv2":
        return SimpleNamespace(__version__="test-cv2")
    return SimpleNamespace(__version__="test")


def missing_eyetrax_importer(name):
    if name == "eyetrax":
        raise ImportError("No module named 'eyetrax'")
    return SimpleNamespace(__version__="test")


class FakeCapture:
    def __init__(self, opened=True, read_ok=True):
        self.opened = opened
        self.read_ok = read_ok
        self.read_count = 0
        self.released = False
        self.sets = []

    def isOpened(self):
        return self.opened

    def set(self, *args):
        self.sets.append(args)
        return True

    def read(self):
        self.read_count += 1
        return self.read_ok, b"frame"

    def release(self):
        self.released = True


def make_vendor(root: Path) -> Path:
    vendor = root / "eyetracklib"
    target = vendor / "calculate_streams"
    target.mkdir(parents=True, exist_ok=True)
    (target / "saccades_and_fixations.py").write_text("# stub vendor marker\n", encoding="utf-8")
    return vendor


class ProtocolShapeTests(unittest.TestCase):
    def test_valid_sidecar_events_pass_shape_validation(self):
        for event in hc.PROTOCOL_SAMPLES:
            self.assertEqual([], hc.validate_sidecar_event(event), event)
        self.assertTrue(hc.protocol_self_check()["selfCheckOk"])

    def test_invalid_events_fail_loudly_with_field_errors(self):
        invalid = [
            (None, "event must be a JSON object"),
            ({}, "type must be one of"),
            ({"type": "status", "state": "mystery"}, "status.state"),
            ({"type": "status", "state": "tracking", "screenWidth": 0, "screenHeight": 1080, "screenOriginX": 0, "screenOriginY": 0}, "screenWidth"),
            ({"type": "gaze", "tsMs": 1, "x": 1, "y": 2, "xNorm": 1.5, "yNorm": 0.5, "confidence": 0.9, "blink": False}, "xNorm"),
            ({"type": "gaze", "tsMs": 1, "x": 1, "y": 2, "xNorm": 0.2, "yNorm": 0.5, "confidence": 0.9, "blink": "no"}, "blink"),
            ({"type": "blink"}, "tsMs"),
            ({"type": "fixation", "tsMs": 200, "startMs": 100, "endMs": 300, "cx": 1, "cy": 2, "durMs": 200}, "timestamps"),
            ({"type": "fixation", "tsMs": 200, "startMs": 100, "endMs": 150, "cx": 1, "cy": 2}, "durMs"),
        ]
        for event, needle in invalid:
            errors = hc.validate_sidecar_event(event)
            self.assertTrue(errors, event)
            self.assertTrue(any(needle in error for error in errors), (needle, errors))

    def test_ndjson_validation_reports_counts_and_bad_lines(self):
        good = "\n".join(json.dumps(event) for event in hc.PROTOCOL_SAMPLES) + "\n"
        result = hc.validate_ndjson_text(good)
        self.assertTrue(result["ok"])
        self.assertEqual(result["events"], 4)
        self.assertEqual(result["counts"]["gaze"], 1)
        bad = json.dumps(hc.PROTOCOL_SAMPLES[0]) + "\nnot-json\n" + json.dumps({"type": "blink"}) + "\n"
        result = hc.validate_ndjson_text(bad)
        self.assertFalse(result["ok"])
        self.assertEqual([entry["line"] for entry in result["errors"]], [2, 3])
        self.assertFalse(hc.validate_ndjson_text("")["ok"])


class ReadinessTests(unittest.TestCase):
    def _report(self, root: Path, **overrides):
        model = root / "model.pkl"
        model.write_bytes(b"model weights")
        vendor = make_vendor(root)
        requested_model = overrides.pop("model_path", model)
        kwargs = {
            "probe_camera": True,
            "importer": good_importer,
            "model_loader": lambda _path: None,
            "camera_opener": lambda _i, _w, _h: FakeCapture(),
            "vendor_dir": vendor,
        }
        kwargs.update(overrides)
        return hc.build_health_report(requested_model, **kwargs)

    def test_ready_requires_verified_model_dependencies_camera_protocol_and_vendor(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            loaded = []
            capture = FakeCapture()
            report = hc.build_health_report(
                root / "model.pkl",
                probe_camera=True,
                importer=good_importer,
                model_loader=loaded.append,
                camera_opener=lambda _i, _w, _h: capture,
                vendor_dir=make_vendor(root),
            )
            # model was not created in this test -> must not be ready
            self.assertFalse(report["ok"])
            self.assertEqual(report["status"], "not_ready")
            self.assertIn("MODEL_WEIGHTS_MISSING", [e["code"] for e in report["errors"]])
            self.assertEqual(loaded, [])
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            model = root / "model.pkl"
            model.write_bytes(b"model weights")
            loaded = []
            capture = FakeCapture()
            report = hc.build_health_report(
                model,
                probe_camera=True,
                importer=good_importer,
                model_loader=loaded.append,
                camera_opener=lambda _i, _w, _h: capture,
                vendor_dir=make_vendor(root),
            )
            self.assertTrue(report["ok"], report)
            self.assertEqual(report["status"], "ready")
            self.assertEqual(report["errors"], [])
            self.assertEqual(report["model"]["state"], "ready")
            self.assertEqual(report["camera"]["state"], "ready")
            self.assertTrue(report["camera"]["probed"])
            self.assertEqual(loaded, [model])
            self.assertTrue(capture.released)

    def test_unprobed_camera_is_never_reported_ready(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            report = self._report(root, probe_camera=False)
            self.assertFalse(report["ok"])
            self.assertEqual(report["status"], "not_ready")
            self.assertEqual(report["camera"]["state"], "not_probed")
            self.assertIn("CAMERA_PROBE_REQUIRED", [e["code"] for e in report["errors"]])

    def test_missing_model_weights_fail_loud(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            report = self._report(root, model_path=root / "missing-model.pkl")
            self.assertFalse(report["ok"])
            self.assertEqual(report["model"]["state"], "missing")
            self.assertIn("MODEL_WEIGHTS_MISSING", [e["code"] for e in report["errors"]])
            self.assertNotEqual(hc.exit_code_for_report(report), 0)

    def test_corrupt_model_load_fails_loud(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)

            def failing_loader(_path):
                raise RuntimeError("bad pickle shape")

            report = self._report(root, model_loader=failing_loader)
            self.assertFalse(report["ok"])
            self.assertEqual(report["model"]["state"], "load_failed")
            self.assertIn("MODEL_LOAD_FAILED", [e["code"] for e in report["errors"]])

    def test_camera_unavailable_and_read_failure_fail_loud_and_release(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            closed = FakeCapture(opened=False)
            report = self._report(root, camera_opener=lambda _i, _w, _h: closed)
            self.assertFalse(report["ok"])
            self.assertEqual(report["camera"]["state"], "unavailable")
            self.assertIn("CAMERA_UNAVAILABLE", [e["code"] for e in report["errors"]])
            self.assertTrue(closed.released)

            no_frames = FakeCapture(read_ok=False)
            report = self._report(root, camera_opener=lambda _i, _w, _h: no_frames)
            self.assertFalse(report["ok"])
            self.assertEqual(report["camera"]["state"], "read_failed")
            self.assertIn("CAMERA_READ_FAILED", [e["code"] for e in report["errors"]])
            self.assertTrue(no_frames.released)

    def test_missing_dependency_vendor_or_script_reports_explicit_errors(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            report = self._report(root, importer=missing_eyetrax_importer)
            self.assertFalse(report["ok"])
            self.assertIn("DEPENDENCY_MISSING", [e["code"] for e in report["errors"]])
            self.assertEqual(report["model"]["state"], "load_blocked_missing_dependency")

            report = self._report(root, vendor_dir=root / "absent-vendor")
            self.assertFalse(report["ok"])
            self.assertIn("VENDOR_DEPENDENCY_MISSING", [e["code"] for e in report["errors"]])

            report = self._report(root, sidecar_path=root / "absent-sidecar.py")
            self.assertFalse(report["ok"])
            self.assertIn("SIDECAR_SCRIPT_MISSING", [e["code"] for e in report["errors"]])


class DefaultPathTests(unittest.TestCase):
    def test_default_model_path_is_newtype_with_legacy_read_fallback(self):
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            next_path = home / ".newtype" / "eyetrax-model.pkl"
            legacy_path = home / ".inframe" / "eyetrax-model.pkl"
            self.assertEqual(hc.default_model_path(home), next_path)
            legacy_path.parent.mkdir(parents=True)
            legacy_path.write_bytes(b"legacy weights")
            self.assertEqual(hc.default_model_path(home), legacy_path)
            next_path.parent.mkdir(parents=True)
            next_path.write_bytes(b"new weights")
            self.assertEqual(hc.default_model_path(home), next_path)


class CliTests(unittest.TestCase):
    def test_cli_missing_model_is_nonzero_json_failure_and_does_not_probe_camera(self):
        with tempfile.TemporaryDirectory() as td:
            missing = Path(td) / "missing-model.pkl"
            proc = subprocess.run(
                [sys.executable, str(SCRIPTS / "eyetrax_healthcheck.py"), "--model", str(missing)],
                capture_output=True, text=True, timeout=30,
            )
            self.assertNotEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            report = json.loads(proc.stdout)
            self.assertFalse(report["ok"])
            self.assertEqual(report["status"], "not_ready")
            self.assertEqual(report["camera"]["state"], "not_probed")
            self.assertIn("MODEL_WEIGHTS_MISSING", [e["code"] for e in report["errors"]])
            # non-invasive default: no camera was opened, report is honest
            self.assertFalse(report["camera"]["probed"])

    def test_cli_validate_ndjson_exit_codes(self):
        with tempfile.TemporaryDirectory() as td:
            good_file = Path(td) / "good.ndjson"
            bad_file = Path(td) / "bad.ndjson"
            good_file.write_text("\n".join(json.dumps(e) for e in hc.PROTOCOL_SAMPLES) + "\n", encoding="utf-8")
            bad_file.write_text("{not-json}\n", encoding="utf-8")
            good = subprocess.run(
                [sys.executable, str(SCRIPTS / "eyetrax_healthcheck.py"), "--validate-ndjson", str(good_file)],
                capture_output=True, text=True, timeout=30,
            )
            self.assertEqual(good.returncode, 0, good.stdout + good.stderr)
            self.assertTrue(json.loads(good.stdout)["ok"])
            bad = subprocess.run(
                [sys.executable, str(SCRIPTS / "eyetrax_healthcheck.py"), "--validate-ndjson", str(bad_file)],
                capture_output=True, text=True, timeout=30,
            )
            self.assertEqual(bad.returncode, 1)
            self.assertFalse(json.loads(bad.stdout)["ok"])


if __name__ == "__main__":
    unittest.main()
