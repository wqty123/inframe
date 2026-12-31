#!/usr/bin/env python3
"""Non-invasive healthcheck harness for the EyeTrax gaze sidecar (issue #323).

The harness verifies:
  * Python module availability (numpy / cv2 / eyetrax / pandas)
  * vendored EyeTrackLib presence + sidecar script syntax
  * calibrated model weights exist, are non-empty, and load through EyeTrax
  * optionally (--probe-camera) a camera opens and yields one frame
  * NDJSON protocol shape via validate_sidecar_event / --validate-ndjson

It never opens the camera unless --probe-camera is passed, never writes model
or calibration files, and never reports ready unless every required check was
actually verified. Missing weights/dependencies/camera produce structured
non-zero failures.
"""
from __future__ import annotations

import argparse
import importlib
import json
import math
import sys
from pathlib import Path
from typing import Any, Callable

PROTOCOL_VERSION = 1
REQUIRED_MODULES = ("numpy", "cv2", "eyetrax", "pandas")
SIDECAR_EVENT_TYPES = ("status", "gaze", "fixation", "blink")
SIDECAR_STATUS_STATES = (
    "needs-calibration",
    "tracking",
    "no-face",
    "camera-error",
    "model-error",
    "unknown",
)


def _is_finite_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(float(value))


def _is_positive_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


def validate_sidecar_event(event: Any) -> list[str]:
    """Return a list of protocol-shape errors (empty means structurally valid)."""
    if not isinstance(event, dict):
        return ["event must be a JSON object"]
    errors: list[str] = []
    event_type = event.get("type")
    if event_type not in SIDECAR_EVENT_TYPES:
        return ["type must be one of: " + ", ".join(SIDECAR_EVENT_TYPES)]
    if event_type == "status":
        state = event.get("state")
        if not isinstance(state, str) or state not in SIDECAR_STATUS_STATES:
            errors.append("status.state must be a known sidecar state")
        if state in ("tracking", "needs-calibration"):
            for field in ("screenWidth", "screenHeight"):
                if not _is_positive_int(event.get(field)):
                    errors.append("status." + field + " must be a positive integer")
            for field in ("screenOriginX", "screenOriginY"):
                value = event.get(field)
                if not isinstance(value, int) or isinstance(value, bool):
                    errors.append("status." + field + " must be an integer")
        if state == "model-error":
            if not isinstance(event.get("error"), str) or not event.get("error"):
                errors.append("status.error must describe a model-error")
        return errors
    if event_type == "gaze":
        for field in ("tsMs", "x", "y"):
            if not _is_finite_number(event.get(field)):
                errors.append("gaze." + field + " must be a finite number")
        for field in ("xNorm", "yNorm", "confidence"):
            value = event.get(field)
            if not _is_finite_number(value) or float(value) < 0.0 or float(value) > 1.0:
                errors.append("gaze." + field + " must be normalized in [0,1]")
        if not isinstance(event.get("blink"), bool):
            errors.append("gaze.blink must be a boolean")
        for field in ("offScreen",):
            if field in event and not isinstance(event[field], bool):
                errors.append("gaze." + field + " must be a boolean when present")
        for field in ("rawX", "rawY"):
            if field in event and not _is_finite_number(event[field]):
                errors.append("gaze." + field + " must be a finite number when present")
        return errors
    if event_type == "blink":
        if not _is_finite_number(event.get("tsMs")) or float(event["tsMs"]) < 0:
            errors.append("blink.tsMs must be a non-negative finite number")
        return errors
    # fixation
    for field in ("tsMs", "startMs", "endMs", "cx", "cy", "durMs"):
        if not _is_finite_number(event.get(field)):
            errors.append("fixation." + field + " must be a finite number")
    if not errors:
        start_ms = float(event["startMs"])
        end_ms = float(event["endMs"])
        ts_ms = float(event["tsMs"])
        dur_ms = float(event["durMs"])
        if start_ms < 0 or end_ms < start_ms or dur_ms < 0 or ts_ms < end_ms:
            errors.append("fixation timestamps must be ordered and non-negative")
    return errors


def validate_ndjson_text(text: str) -> dict:
    """Validate sidecar NDJSON event shape without executing anything."""
    errors: list[dict] = []
    counts: dict[str, int] = {}
    events = 0
    for line_number, raw_line in enumerate(text.splitlines(), 1):
        line = raw_line.strip()
        if not line:
            continue
        try:
            event = json.loads(line)
        except Exception as exc:
            errors.append({"line": line_number, "errors": ["invalid JSON: " + str(exc)]})
            continue
        line_errors = validate_sidecar_event(event)
        if line_errors:
            errors.append({"line": line_number, "errors": line_errors})
            continue
        events += 1
        counts[event["type"]] = counts.get(event["type"], 0) + 1
    if events == 0 and not errors:
        errors.append({"line": 0, "errors": ["no sidecar events found in NDJSON input"]})
    return {"ok": len(errors) == 0, "protocolVersion": PROTOCOL_VERSION, "events": events, "counts": counts, "errors": errors}


def _error(code: str, message: str, **details: Any) -> dict:
    return {"code": code, "message": message, **({"details": details} if details else {})}


def check_dependencies(importer: Callable[[str], Any] = importlib.import_module) -> tuple[dict, list[dict]]:
    modules: dict[str, dict] = {}
    errors: list[dict] = []
    for name in REQUIRED_MODULES:
        try:
            module = importer(name)
            version = getattr(module, "__version__", None)
            modules[name] = {"state": "available", **({"version": str(version)} if version is not None else {})}
        except Exception as exc:
            modules[name] = {"state": "missing", "error": str(exc)}
            errors.append(_error("DEPENDENCY_MISSING", "required EyeTrax dependency is missing: " + name, module=name, error=str(exc)))
    return {"ok": len(errors) == 0, "modules": modules}, errors


def check_vendor(vendor_dir: Path) -> tuple[dict, list[dict]]:
    marker = vendor_dir / "calculate_streams" / "saccades_and_fixations.py"
    ok = vendor_dir.is_dir() and marker.is_file()
    result = {"path": str(vendor_dir), "ok": ok, "marker": str(marker)}
    errors = [] if ok else [_error("VENDOR_DEPENDENCY_MISSING", "vendored EyeTrackLib is missing: " + str(vendor_dir))]
    return result, errors


def check_sidecar_script(sidecar_path: Path) -> tuple[dict, list[dict]]:
    try:
        source = sidecar_path.read_text(encoding="utf-8")
    except Exception as exc:
        return {"path": str(sidecar_path), "ok": False, "state": "missing"}, [
            _error("SIDECAR_SCRIPT_MISSING", "eyetrax_sidecar.py is missing or unreadable: " + str(sidecar_path), error=str(exc))
        ]
    try:
        compile(source, str(sidecar_path), "exec")
    except SyntaxError as exc:
        return {"path": str(sidecar_path), "ok": False, "state": "syntax_error"}, [
            _error("SIDECAR_SYNTAX_ERROR", "eyetrax_sidecar.py failed Python syntax validation: " + str(exc), line=exc.lineno)
        ]
    return {"path": str(sidecar_path), "ok": True, "state": "syntax_ok", "bytes": len(source.encode("utf-8"))}, []


def _default_model_loader(model_path: Path) -> None:
    from eyetrax import GazeEstimator  # type: ignore

    estimator = GazeEstimator()
    estimator.load_model(str(model_path))


def check_model_weights(
    model_path: Path,
    model_loader: Callable[[Path], None] | None = None,
    allow_load: bool = True,
) -> tuple[dict, list[dict]]:
    """Check weights existence/non-empty and optional EyeTrax load (no writes)."""
    path = Path(model_path)
    try:
        stat = path.stat()
    except Exception as exc:
        return {"path": str(path), "state": "missing", "exists": False}, [
            _error("MODEL_WEIGHTS_MISSING", "EyeTrax calibration model weights are missing: " + str(path), error=str(exc))
        ]
    if not path.is_file() or stat.st_size <= 0:
        return {"path": str(path), "state": "missing", "exists": False, "bytes": int(stat.st_size)}, [
            _error("MODEL_WEIGHTS_MISSING", "EyeTrax calibration model weights must be a non-empty file: " + str(path))
        ]
    result = {"path": str(path), "state": "file_ok", "exists": True, "bytes": int(stat.st_size)}
    if not allow_load:
        result["state"] = "load_blocked_missing_dependency"
        return result, []
    loader = model_loader or _default_model_loader
    try:
        loader(path)
    except Exception as exc:
        result["state"] = "load_failed"
        return result, [
            _error("MODEL_LOAD_FAILED", "EyeTrax model weights failed to load through GazeEstimator: " + str(exc), path=str(path))
        ]
    result["state"] = "ready"
    return result, []


def _default_camera_opener(index: int, width: int, height: int) -> Any:
    import cv2  # type: ignore

    capture = cv2.VideoCapture(index, getattr(cv2, "CAP_DSHOW", 0))
    capture.set(getattr(cv2, "CAP_PROP_FRAME_WIDTH", 3), width)
    capture.set(getattr(cv2, "CAP_PROP_FRAME_HEIGHT", 4), height)
    return capture


def check_camera(
    camera_index: int,
    width: int,
    height: int,
    probe: bool,
    opener: Callable[[int, int, int], Any] | None = None,
) -> tuple[dict, list[dict]]:
    """Only opens the camera when probe=True; always releases it."""
    base = {"index": camera_index, "width": width, "height": height, "probed": bool(probe)}
    if not probe:
        return {**base, "state": "not_probed"}, [
            _error("CAMERA_PROBE_REQUIRED", "camera readiness was not verified; pass --probe-camera to open and test one frame")
        ]
    try:
        capture = (opener or _default_camera_opener)(camera_index, width, height)
    except Exception as exc:
        return {**base, "state": "camera_error"}, [
            _error("CAMERA_UNAVAILABLE", "could not create the camera capture backend: " + str(exc), camera=camera_index)
        ]
    try:
        opened = bool(capture.isOpened())
        if not opened:
            return {**base, "state": "unavailable"}, [
                _error("CAMERA_UNAVAILABLE", "camera did not open: index " + str(camera_index), camera=camera_index)
            ]
        ok, _frame = capture.read()
        if not ok:
            return {**base, "state": "read_failed"}, [
                _error("CAMERA_READ_FAILED", "camera opened but produced no readable frame: index " + str(camera_index), camera=camera_index)
            ]
        return {**base, "state": "ready", "frameRead": True}, []
    except Exception as exc:
        return {**base, "state": "read_failed"}, [
            _error("CAMERA_READ_FAILED", "camera probe failed: " + str(exc), camera=camera_index)
        ]
    finally:
        try:
            capture.release()
        except Exception:
            pass


PROTOCOL_SAMPLES = (
    {
        "type": "status", "state": "tracking", "screenWidth": 1920, "screenHeight": 1080,
        "screenOriginX": 0, "screenOriginY": 0,
    },
    {
        "type": "gaze", "tsMs": 1700000000000, "x": 100, "y": 200, "xNorm": 0.25,
        "yNorm": 0.5, "confidence": 0.9, "blink": False, "offScreen": False,
    },
    {"type": "blink", "tsMs": 1700000000100},
    {"type": "fixation", "tsMs": 1700000000200, "startMs": 1700000000000, "endMs": 1700000000200,
     "cx": 100, "cy": 200, "durMs": 200},
)


def protocol_self_check() -> dict:
    failures = [(index, validate_sidecar_event(sample)) for index, sample in enumerate(PROTOCOL_SAMPLES)]
    failures = [(index, error) for index, error in failures if error]
    return {
        "version": PROTOCOL_VERSION,
        "eventTypes": list(SIDECAR_EVENT_TYPES),
        "statusStates": list(SIDECAR_STATUS_STATES),
        "ndjson": True,
        "selfCheckOk": len(failures) == 0,
    }


def build_health_report(
    model_path: str | Path,
    *,
    camera_index: int = 0,
    width: int = 640,
    height: int = 480,
    probe_camera: bool = False,
    importer: Callable[[str], Any] = importlib.import_module,
    model_loader: Callable[[Path], None] | None = None,
    camera_opener: Callable[[int, int, int], Any] | None = None,
    sidecar_path: Path | None = None,
    vendor_dir: Path | None = None,
) -> dict:
    """Build the structured, honest sidecar readiness report."""
    script_dir = Path(__file__).resolve().parent
    sidecar_file = Path(sidecar_path) if sidecar_path is not None else script_dir / "eyetrax_sidecar.py"
    vendor_path = Path(vendor_dir) if vendor_dir is not None else script_dir.parents[2] / "third_party" / "eyetracklib"

    dependency_check, dependency_errors = check_dependencies(importer)
    vendor_check, vendor_errors = check_vendor(vendor_path)
    script_check, script_errors = check_sidecar_script(sidecar_file)
    allow_model_load = dependency_check["modules"].get("eyetrax", {}).get("state") == "available"
    model_check, model_errors = check_model_weights(model_path, model_loader, allow_load=allow_model_load)
    camera_check, camera_errors = check_camera(camera_index, width, height, probe_camera, camera_opener)
    protocol = protocol_self_check()
    errors = dependency_errors + vendor_errors + script_errors + model_errors + camera_errors
    if not protocol["selfCheckOk"]:
        errors.append(_error("PROTOCOL_SELF_CHECK_FAILED", "sidecar NDJSON protocol samples failed validation"))
    ok = (
        not errors
        and dependency_check["ok"]
        and vendor_check["ok"]
        and script_check["ok"]
        and model_check["state"] == "ready"
        and camera_check["state"] == "ready"
        and protocol["selfCheckOk"]
    )
    return {
        "ok": ok,
        "status": "ready" if ok else "not_ready",
        "protocolVersion": PROTOCOL_VERSION,
        "sidecar": script_check,
        "dependencies": dependency_check,
        "vendor": vendor_check,
        "model": model_check,
        "camera": camera_check,
        "protocol": protocol,
        "errors": errors,
    }


def exit_code_for_report(report: dict) -> int:
    if report.get("ok") is True and report.get("status") == "ready":
        return 0
    codes = {error.get("code") for error in report.get("errors", []) if isinstance(error, dict)}
    if "SIDECAR_SCRIPT_MISSING" in codes or "SIDECAR_SYNTAX_ERROR" in codes:
        return 3
    if "DEPENDENCY_MISSING" in codes or "VENDOR_DEPENDENCY_MISSING" in codes:
        return 3
    if "MODEL_WEIGHTS_MISSING" in codes or "MODEL_LOAD_FAILED" in codes:
        return 4
    if any(code in codes for code in ("CAMERA_PROBE_REQUIRED", "CAMERA_UNAVAILABLE", "CAMERA_READ_FAILED")):
        return 5
    return 6


def default_model_path(home: Path | None = None) -> Path:
    """Default EyeTrax model path: ~/.newtype, with legacy ~/.inframe read fallback.

    A fresh install/write target is ~/.newtype/eyetrax-model.pkl. If that file does
    not exist yet but a previous ~/.inframe installation left weights behind, keep
    reading the legacy weights until the user migrates them.
    """
    root = Path.home() if home is None else Path(home)
    new_path = root / ".newtype" / "eyetrax-model.pkl"
    legacy_path = root / ".inframe" / "eyetrax-model.pkl"
    if not new_path.exists() and legacy_path.exists():
        return legacy_path
    return new_path


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Non-invasive EyeTrax sidecar readiness/protocol healthcheck")
    parser.add_argument("--model", default=str(default_model_path()))
    parser.add_argument("--camera", type=int, default=0)
    parser.add_argument("--width", type=int, default=640)
    parser.add_argument("--height", type=int, default=480)
    parser.add_argument("--probe-camera", action="store_true", help="open and read one frame (otherwise readiness stays unverified)")
    parser.add_argument("--validate-ndjson", metavar="FILE", help="validate captured sidecar NDJSON (- for stdin)")
    parser.add_argument("--pretty", action="store_true")
    args = parser.parse_args(argv)

    if args.validate_ndjson is not None:
        if args.validate_ndjson == "-":
            text = sys.stdin.read()
        else:
            text = Path(args.validate_ndjson).read_text(encoding="utf-8")
        result = validate_ndjson_text(text)
        print(json.dumps(result, ensure_ascii=False, indent=2 if args.pretty else None))
        return 0 if result["ok"] else 1

    report = build_health_report(
        args.model,
        camera_index=args.camera,
        width=args.width,
        height=args.height,
        probe_camera=bool(args.probe_camera),
    )
    print(json.dumps(report, ensure_ascii=False, indent=2 if args.pretty else None))
    return exit_code_for_report(report)


if __name__ == "__main__":
    raise SystemExit(main())
