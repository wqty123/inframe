#!/usr/bin/env python3
"""Live closure for native `layer1.documentVectors` using real PDFium.

This script deliberately never invokes cargo/rustc.  It starts the supplied
win-layer1.exe only when no other win-layer1/pipe is present, injects the pinned
PDFium DLL through NEWTYPE_PDFIUM_LIBRARY, calls layer1.documentVectors over the
named pipe, asserts the PR #392 PdfVectorPageSource shape and fixture geometry,
then asks the daemon to shut down and waits for its own PID to exit.

Run:
  py -3 native/win-layer1/scripts/validate-pdfium-live-closure.py
"""
from __future__ import annotations

import argparse
import csv
import ctypes
import hashlib
import json
import math
import os
import struct
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from pipe_client import PipeClient, PipeError

SCRIPT_DIR = Path(__file__).resolve().parent
DEFAULT_PDF = SCRIPT_DIR / "fixtures" / "pdfium-live-closure.pdf"
DEFAULT_REPORT = SCRIPT_DIR / "fixtures" / "pdfium-live-closure-report.json"
DEFAULT_EXE = Path(os.environ.get("NEWTYPE_WIN_LAYER1_EXE", r"D:\newtype-cache\cargo-target\release\win-layer1.exe"))
DEFAULT_DLL = Path(os.environ.get("NEWTYPE_PDFIUM_DLL", r"D:\newtype-cache\pdfium\pdfium.dll"))
EXPECTED_PDF_SHA256 = "f6deffb9e1d13f8ba53eb3b6cfb83bf375848305f071e45b9ec4566dde2405b0"
EXPECTED_DLL_SHA256 = "f8cea576810eeec19bb58c26a9119759c50d9e418d6be39057e6b1437ef7f760"
EXPECTED_PDFIUM_BUILD = "8244"
EXPECTED_PAGE_COUNT = 2
REQUIRED_EXPORTS = (
    "FPDF_InitLibrary",
    "FPDF_DestroyLibrary",
    "FPDF_LoadDocument",
    "FPDF_LoadMemDocument64",
    "FPDFPage_CountObjects",
    "FPDFPage_GetObject",
    "FPDFPageObj_GetType",
    "FPDFPageObj_GetBounds",
    "FPDFPageObj_GetMatrix",
    "FPDFPageObj_GetClipPath",
    "FPDFClipPath_CountPaths",
    "FPDFPath_CountSegments",
    "FPDFPath_GetPathSegment",
    "FPDFPathSegment_GetType",
    "FPDFPathSegment_GetPoint",
    "FPDFPathSegment_GetClose",
    "FPDFPageObj_GetFillColor",
    "FPDFPageObj_GetStrokeColor",
    "FPDFPageObj_GetStrokeWidth",
    "FPDFPath_GetDrawMode",
    "FPDFPage_GetMediaBox",
    "FPDFPage_GetCropBox",
    "FPDFPage_GetRotation",
    "FPDFTextObj_GetText",
)
CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


class LiveClosureError(RuntimeError):
    pass


class Checks:
    def __init__(self) -> None:
        self.passed = 0
        self.failures: list[dict[str, str]] = []

    def check(self, name: str, condition: bool, detail: str = "") -> bool:
        if condition:
            self.passed += 1
        else:
            self.failures.append({"check": name, "detail": detail[:2000]})
        return condition


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def file_info(path: Path) -> dict[str, Any]:
    stat = path.stat()
    return {
        "path": str(path.resolve()),
        "bytes": stat.st_size,
        "sha256": sha256_file(path),
        "mtimeUtc": datetime.fromtimestamp(stat.st_mtime, timezone.utc).isoformat(),
    }


def _num_close(actual: Any, expected: Any, tolerance: float) -> bool:
    if isinstance(actual, bool) or not isinstance(actual, (int, float)):
        return False
    return math.isfinite(float(actual)) and abs(float(actual) - float(expected)) <= tolerance


def approx_subset(actual: Any, expected: Any, tolerance: float = 1e-4) -> bool:
    """Recursively compare expected leaves, allowing extra keys in actual."""
    if isinstance(expected, dict):
        if not isinstance(actual, dict):
            return False
        return all(key in actual and approx_subset(actual[key], value, tolerance)
                   for key, value in expected.items())
    if isinstance(expected, list):
        return (isinstance(actual, list) and len(actual) == len(expected)
                and all(approx_subset(a, e, tolerance) for a, e in zip(actual, expected)))
    if isinstance(expected, bool) or expected is None or isinstance(expected, str):
        return actual == expected
    if isinstance(expected, (int, float)):
        return _num_close(actual, expected, tolerance)
    return actual == expected


def all_numbers_finite(value: Any) -> bool:
    if isinstance(value, bool) or value is None or isinstance(value, str):
        return True
    if isinstance(value, (int, float)):
        return math.isfinite(float(value))
    if isinstance(value, list):
        return all(all_numbers_finite(item) for item in value)
    if isinstance(value, dict):
        return all(all_numbers_finite(item) for item in value.values())
    return True


def rect(left: float, bottom: float, right: float, top: float) -> dict[str, float]:
    return {"left": left, "bottom": bottom, "right": right, "top": top}


def _read_version(dll: Path) -> dict[str, Any]:
    result: dict[str, Any] = {}
    version_path = dll.parent / "VERSION"
    if version_path.is_file():
        fields: dict[str, str] = {}
        for line in version_path.read_text(encoding="utf-8", errors="replace").splitlines():
            if "=" in line:
                key, value = line.split("=", 1)
                fields[key.strip()] = value.strip()
        build = fields.get("BUILD")
        result["versionFile"] = fields
        result["version"] = ".".join(fields.get(k, "") for k in ("MAJOR", "MINOR", "BUILD", "PATCH"))
        result["build"] = build
        if build is not None and build != EXPECTED_PDFIUM_BUILD:
            raise LiveClosureError(
                f"PDFium build mismatch: expected {EXPECTED_PDFIUM_BUILD}, VERSION says {build}"
            )
    revinfo_path = dll.parent / "revinfo.json"
    if revinfo_path.is_file():
        try:
            revinfo = json.loads(revinfo_path.read_text(encoding="utf-8"))
            result["pdfiumRevision"] = revinfo.get("pdfium", {}).get("rev")
        except Exception as exc:
            result["revinfoError"] = str(exc)
    return result


def verify_pdfium_dll(path: Path) -> dict[str, Any]:
    if not path.is_file():
        raise LiveClosureError(f"PDFium DLL missing: {path}")
    data = path.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    if digest.lower() != EXPECTED_DLL_SHA256:
        raise LiveClosureError(
            f"PDFium DLL SHA-256 mismatch: got {digest}, expected {EXPECTED_DLL_SHA256}"
        )
    pe_offset = struct.unpack_from("<I", data, 0x3C)[0]
    if data[pe_offset:pe_offset + 4] != b"PE\0\0":
        raise LiveClosureError("PDFium DLL has no PE signature")
    machine = struct.unpack_from("<H", data, pe_offset + 4)[0]
    if machine != 0x8664:
        raise LiveClosureError(f"PDFium DLL is not x64 (machine=0x{machine:04x})")
    try:
        library = ctypes.WinDLL(str(path))
        missing = [name for name in REQUIRED_EXPORTS if not hasattr(library, name)]
    except OSError as exc:
        raise LiveClosureError(f"PDFium DLL could not be loaded: {exc}") from exc
    if missing:
        raise LiveClosureError(f"PDFium DLL missing required exports: {missing}")
    library.FPDF_InitLibrary()
    library.FPDF_DestroyLibrary()
    info = file_info(path)
    info.update({
        "machine": "x64",
        "verifiedExports": list(REQUIRED_EXPORTS),
        "license": "PDFium BSD-3-Clause; bblanchon wrapper MIT; third-party licenses in licenses/",
    })
    info.update(_read_version(path))
    return info


def verify_fixture(path: Path) -> dict[str, Any]:
    if not path.is_file():
        raise LiveClosureError(f"fixture missing: {path}")
    info = file_info(path)
    if info["sha256"].lower() != EXPECTED_PDF_SHA256:
        raise LiveClosureError(
            f"fixture SHA-256 mismatch: got {info['sha256']}, expected {EXPECTED_PDF_SHA256}"
        )
    try:
        import make_pdfium_vector_fixture as fixture_builder
        regenerated = fixture_builder.build_pdf()
    except Exception as exc:
        raise LiveClosureError(f"fixture generator unavailable: {exc}") from exc
    if regenerated != path.read_bytes():
        raise LiveClosureError("checked-in fixture differs from deterministic generator output")
    info["generator"] = "make_pdfium_vector_fixture.py"
    info["regeneratedSha256"] = hashlib.sha256(regenerated).hexdigest()
    return info


def win_layer1_pids() -> list[int]:
    try:
        completed = subprocess.run(
            ["tasklist", "/FI", "IMAGENAME eq win-layer1.exe", "/FO", "CSV", "/NH"],
            capture_output=True, text=True, errors="replace",
            creationflags=CREATE_NO_WINDOW, timeout=15,
        )
    except Exception:
        return []
    pids: list[int] = []
    for row in csv.reader(completed.stdout.splitlines()):
        if len(row) >= 2 and row[0].strip().lower() == "win-layer1.exe":
            try:
                pids.append(int(row[1].strip()))
            except ValueError:
                pass
    return sorted(pids)


def pipe_present() -> bool:
    try:
        with PipeClient(connect_timeout=0.2):
            return True
    except Exception:
        return False


def wait_for_quiet(seconds: float) -> tuple[list[int], bool]:
    deadline = time.monotonic() + seconds
    while True:
        pids = win_layer1_pids()
        # Do not even connect to an existing daemon while it is running: that
        # could consume a pipe instance or look like a client session.
        pipe = pipe_present() if not pids else False
        if not pids and not pipe:
            return pids, pipe
        if time.monotonic() >= deadline:
            return pids, pipe
        time.sleep(1.0)


def child_environment(dll: Path, data_dir: Path) -> dict[str, str]:
    env = {k: v for k, v in os.environ.items()
           if not k.upper().startswith(("NEWTYPE_", "INFRAME_"))}
    env.update({
        "NEWTYPE_PDFIUM_LIBRARY": str(dll.resolve()),
        "NEWTYPE_DATA_DIR": str(data_dir),
        "NEWTYPE_TRAY_DISABLED": "1",
        "NEWTYPE_TSF_HOST": "0",
        "NEWTYPE_AMBIENT_TYPING_ENABLED": "0",
        "NEWTYPE_ASR_ENABLED": "0",
        "NEWTYPE_VISION_ENABLED": "0",
        "NEWTYPE_VAD_ENABLED": "0",
        "NEWTYPE_DISABLE_LL_HOOK_SWALLOW": "1",
        "RUST_LOG": "warn",
        "NO_COLOR": "1",
    })
    return env


def exercise_daemon(exe: Path, dll: Path, pdf: Path, startup_timeout: float, rpc_timeout: float) -> dict[str, Any]:
    session: dict[str, Any] = {}
    tempdir = tempfile.TemporaryDirectory(prefix="newtype-pdfium-live-")
    data_dir = Path(tempdir.name) / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    stdout_path = Path(tempdir.name) / "stdout.log"
    stderr_path = Path(tempdir.name) / "stderr.log"
    out_handle = open(stdout_path, "wb")
    err_handle = open(stderr_path, "wb")
    child: subprocess.Popen[bytes] | None = None
    pipe: PipeClient | None = None
    try:
        env = child_environment(dll, data_dir)
        session["environment"] = {key: value for key, value in env.items()
                                   if key.startswith("NEWTYPE_") or key in ("RUST_LOG", "NO_COLOR")}
        spawn_started = time.perf_counter()
        child = subprocess.Popen(
            [str(exe)], cwd=str(exe.parent), env=env,
            stdin=subprocess.DEVNULL, stdout=out_handle, stderr=err_handle,
            creationflags=CREATE_NO_WINDOW,
        )
        session["pid"] = child.pid
        deadline = time.monotonic() + startup_timeout
        while True:
            if child.poll() is not None:
                raise LiveClosureError(f"win-layer1 exited before opening the pipe (exit {child.returncode})")
            try:
                pipe = PipeClient(connect_timeout=0.25)
                break
            except PipeError:
                if time.monotonic() >= deadline:
                    raise LiveClosureError(f"win-layer1 pipe did not become ready within {startup_timeout}s")
                time.sleep(0.1)
        session["startupMs"] = round((time.perf_counter() - spawn_started) * 1000.0, 1)
        session["rpc"] = []

        def call(label: str, params: dict[str, Any]) -> dict[str, Any]:
            started = time.perf_counter()
            envelope = pipe.request("layer1.documentVectors", params, timeout=rpc_timeout)
            session["rpc"].append({
                "label": label,
                "request": params,
                "elapsedMs": round((time.perf_counter() - started) * 1000.0, 1),
                "response": envelope,
            })
            return envelope

        session["responses"] = {
            "page0": call("page0", {"path": str(pdf), "pageIndex": 0}),
            "page1": call("page1", {"path": str(pdf), "pageIndex": 1}),
            "missing_page_index": call("missing_page_index", {"path": str(pdf)}),
            "out_of_range_page": call("out_of_range_page", {"path": str(pdf), "pageIndex": 2}),
            "object_budget": call("object_budget", {"path": str(pdf), "pageIndex": 0, "maxObjects": 1}),
        }
        shutdown_started = time.perf_counter()
        try:
            session["shutdownEnvelope"] = pipe.request("layer1.shutdown", {}, timeout=10)
        except Exception as exc:
            session["shutdownError"] = f"{type(exc).__name__}: {exc}"
        session["shutdownElapsedMs"] = round((time.perf_counter() - shutdown_started) * 1000.0, 1)
    finally:
        if pipe is not None:
            try:
                pipe.request("layer1.shutdown", {}, timeout=5)
            except Exception:
                pass
            try:
                pipe.close()
            except Exception:
                pass
        if child is not None:
            try:
                code = child.wait(timeout=15)
                session["exitCode"] = code
            except subprocess.TimeoutExpired:
                session["forcedTerminate"] = True
                try:
                    child.terminate()
                except Exception:
                    pass
                try:
                    session["exitCode"] = child.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    try:
                        child.kill()
                    except Exception:
                        pass
                    session["exitCode"] = child.wait(timeout=5)
        out_handle.close()
        err_handle.close()
        try:
            session["stdoutTail"] = stdout_path.read_bytes().decode("utf-8", "replace")[-4000:]
            session["stderrTail"] = stderr_path.read_bytes().decode("utf-8", "replace")[-4000:]
        except Exception:
            pass
        session["afterPids"] = win_layer1_pids()
        tempdir.cleanup()
    return session


def _validate_envelope(checks: Checks, label: str, envelope: Any) -> dict[str, Any] | None:
    checks.check(f"{label}: response is an object", isinstance(envelope, dict))
    if not isinstance(envelope, dict):
        return None
    checks.check(f"{label}: jsonrpc 2.0", envelope.get("jsonrpc") == "2.0")
    checks.check(f"{label}: numeric id", isinstance(envelope.get("id"), int) and not isinstance(envelope.get("id"), bool))
    ok = checks.check(f"{label}: result without error", "result" in envelope and "error" not in envelope,
                      json.dumps(envelope.get("error"), ensure_ascii=False)[:1000])
    return envelope.get("result") if ok else None


def _expect_error(checks: Checks, label: str, envelope: Any, code: int, message_part: str) -> None:
    if not isinstance(envelope, dict):
        checks.check(f"{label}: structured error", False, "response is not an object")
        return
    err = envelope.get("error")
    checks.check(f"{label}: code {code}", isinstance(err, dict) and err.get("code") == code,
                 json.dumps(err, ensure_ascii=False)[:1000])
    message = err.get("message", "") if isinstance(err, dict) else ""
    checks.check(f"{label}: message mentions {message_part}", message_part in message, message[:1000])
    checks.check(f"{label}: no result on error", "result" not in envelope)


def _validate_text_object(checks: Checks, label: str, obj: Any, text: str, fill: tuple[float, float, float]) -> None:
    checks.check(f"{label}: kind text", isinstance(obj, dict) and obj.get("kind") == "text")
    if not isinstance(obj, dict):
        return
    checks.check(f"{label}: text matches", obj.get("text") == text, repr(obj.get("text"))[:500])
    color = obj.get("fillColor")
    expected = {"r": fill[0], "g": fill[1], "b": fill[2]}
    checks.check(f"{label}: text fillColor", approx_subset(color, expected, 1e-6), json.dumps(color)[:500])
    bounds = obj.get("bounds")
    checks.check(f"{label}: finite text bounds", isinstance(bounds, dict) and all_numbers_finite(bounds)
                 and bounds.get("right", 0) > bounds.get("left", 0) and bounds.get("top", 0) > bounds.get("bottom", 0),
                 json.dumps(bounds)[:500])


def validate_page0(checks: Checks, source: dict[str, Any]) -> None:
    checks.check("page0: pageIndex", source.get("pageIndex") == 0)
    checks.check("page0: pageCount", source.get("pageCount") == EXPECTED_PAGE_COUNT)
    checks.check("page0: rotation 90", source.get("rotation") == 90)
    checks.check("page0: mediaBox", approx_subset(source.get("mediaBox"), rect(0, 0, 300, 400)))
    checks.check("page0: cropBox", approx_subset(source.get("cropBox"), rect(20, 30, 280, 380)))
    objects = source.get("objects")
    if not checks.check("page0: objects list", isinstance(objects, list)):
        return
    checks.check("page0: object count 9", len(objects) == 9, str(len(objects)))
    checks.check("page0: objectIndex sequence", [o.get("objectIndex") for o in objects if isinstance(o, dict)] == list(range(9)))
    kinds = [o.get("kind") if isinstance(o, dict) else None for o in objects]
    checks.check("page0: kinds preserve object order",
                 kinds == ["text", "text", "text", "text", "path", "path", "path", "unsupported", "image"],
                 repr(kinds))
    checks.check("page0: all numbers finite", all_numbers_finite(source))
    if len(objects) != 9 or not all(isinstance(o, dict) for o in objects):
        return
    _validate_text_object(checks, "page0 object0", objects[0], "Vector live closure", (31 / 255, 31 / 255, 31 / 255))
    _validate_text_object(checks, "page0 object1", objects[1], "Left column alpha", (1.0, 0.0, 0.0))
    _validate_text_object(checks, "page0 object2", objects[2], "Right column beta", (0.0, 0.0, 1.0))
    _validate_text_object(checks, "page0 object3", objects[3], "formula: f(x) = x^2", (26 / 255, 51 / 255, 77 / 255))

    path4 = {
        "kind": "path", "objectIndex": 4,
        "bounds": rect(28.5, 38.5, 111.5, 91.5),
        "segments": [
            {"type": "move", "x": 30.0, "y": 40.0},
            {"type": "line", "x": 110.0, "y": 40.0},
            {"type": "line", "x": 110.0, "y": 90.0},
            {"type": "line", "x": 30.0, "y": 90.0},
            {"type": "line", "x": 30.0, "y": 40.0},
            {"type": "close"},
        ],
        "fillColor": {"r": 1.0, "g": 0.0, "b": 0.0},
        "fillRule": "nonzero",
        "strokeColor": {"r": 0.0, "g": 0.0, "b": 1.0},
        "strokeWidthPt": 1.5,
    }
    checks.check("page0 object4: translated rectangle path geometry and styles",
                 approx_subset(objects[4], path4, 5e-4), json.dumps(objects[4], ensure_ascii=False)[:1800])
    checks.check("page0 object4: no alpha key",
                 "alpha" not in objects[4].get("fillColor", {}) and "alpha" not in objects[4].get("strokeColor", {}))

    path5 = {
        "kind": "path", "objectIndex": 5,
        "bounds": rect(120.0, 20.0, 230.0, 80.0),
        "segments": [
            {"type": "move", "x": 120.0, "y": 50.0},
            {"type": "cubic", "x1": 140.0, "y1": 80.0, "x2": 160.0, "y2": 20.0, "x": 180.0, "y": 60.0},
            {"type": "cubic", "x1": 200.0, "y1": 70.0, "x2": 210.0, "y2": 50.0, "x": 230.0, "y": 80.0},
            {"type": "line", "x": 120.0, "y": 50.0},
            {"type": "close"},
        ],
        "fillColor": {"r": 51 / 255, "g": 179 / 255, "b": 77 / 255},
        "fillRule": "evenodd",
    }
    checks.check("page0 object5: cubic runs grouped and even-odd fill",
                 approx_subset(objects[5], path5, 5e-4), json.dumps(objects[5], ensure_ascii=False)[:1800])
    checks.check("page0 object5: fill-only path omits stroke style",
                 "strokeColor" not in objects[5] and "strokeWidthPt" not in objects[5],
                 json.dumps(objects[5], ensure_ascii=False)[:1000])

    path6 = {
        "kind": "path", "objectIndex": 6,
        "bounds": rect(118.65836334228516, 108.65836334228516, 231.34164428710938, 136.0298309326172),
        "segments": [
            {"type": "move", "x": 120.0, "y": 110.0},
            {"type": "line", "x": 160.0, "y": 130.0},
            {"type": "line", "x": 200.0, "y": 135.0},
            {"type": "line", "x": 230.0, "y": 120.0},
        ],
        "strokeColor": {"r": 128 / 255, "g": 128 / 255, "b": 128 / 255},
        "strokeWidthPt": 1.0,
    }
    checks.check("page0 object6: stroke-only polyline",
                 approx_subset(objects[6], path6, 5e-4), json.dumps(objects[6], ensure_ascii=False)[:1800])
    checks.check("page0 object6: no fill style",
                 "fillColor" not in objects[6] and "fillRule" not in objects[6])

    unsupported7 = {
        "kind": "unsupported", "objectIndex": 7,
        "bounds": rect(40.0, 220.0, 120.0, 280.0),
        "sourceKind": "path",
    }
    checks.check("page0 object7: real non-empty clip stays explicit unsupported",
                 approx_subset(objects[7], unsupported7), json.dumps(objects[7], ensure_ascii=False)[:1000])
    checks.check("page0 object7: clip reason explained",
                 "clipping path" in objects[7].get("reason", ""), objects[7].get("reason", "")[:500])

    image8 = {"kind": "image", "objectIndex": 8, "bounds": rect(190.0, 150.0, 210.0, 170.0)}
    checks.check("page0 object8: image fallback bounds",
                 approx_subset(objects[8], image8), json.dumps(objects[8], ensure_ascii=False)[:1000])


def validate_page1(checks: Checks, source: dict[str, Any]) -> None:
    checks.check("page1: pageIndex", source.get("pageIndex") == 1)
    checks.check("page1: pageCount", source.get("pageCount") == EXPECTED_PAGE_COUNT)
    checks.check("page1: rotation 0", source.get("rotation") == 0)
    checks.check("page1: mediaBox", approx_subset(source.get("mediaBox"), rect(0, 0, 240, 320)))
    checks.check("page1: absent cropBox defaults to mediaBox", source.get("cropBox") is None,
                 "cropBox present: " + str(source.get("cropBox"))[:500])
    objects = source.get("objects")
    if not checks.check("page1: objects list", isinstance(objects, list)):
        return
    checks.check("page1: object count 4", len(objects) == 4, str(len(objects)))
    checks.check("page1: objectIndex sequence", [o.get("objectIndex") for o in objects if isinstance(o, dict)] == [0, 1, 2, 3])
    kinds = [o.get("kind") if isinstance(o, dict) else None for o in objects]
    checks.check("page1: kinds preserve object order", kinds == ["text", "text", "path", "path"], repr(kinds))
    checks.check("page1: all numbers finite", all_numbers_finite(source))
    if len(objects) != 4 or not all(isinstance(o, dict) for o in objects):
        return
    _validate_text_object(checks, "page1 object0", objects[0], "Page two: integral x^2 dx", (51 / 255, 51 / 255, 128 / 255))
    _validate_text_object(checks, "page1 object1", objects[1], "second page", (51 / 255, 51 / 255, 128 / 255))

    path2 = {
        "kind": "path", "objectIndex": 2,
        "bounds": rect(40.0, 50.0, 140.0, 140.0),
        "segments": [
            {"type": "move", "x": 40.0, "y": 50.0},
            {"type": "line", "x": 90.0, "y": 140.0},
            {"type": "line", "x": 140.0, "y": 50.0},
            {"type": "line", "x": 90.0, "y": 80.0},
            {"type": "line", "x": 40.0, "y": 50.0},
            {"type": "close"},
        ],
        "fillColor": {"r": 0.0, "g": 153 / 255, "b": 51 / 255},
        "fillRule": "evenodd",
    }
    checks.check("page1 object2: star path even-odd fill",
                 approx_subset(objects[2], path2, 5e-4), json.dumps(objects[2], ensure_ascii=False)[:1800])

    path3 = {
        "kind": "path", "objectIndex": 3,
        "bounds": rect(37.6657, 187.6657, 202.3343, 222.3343),
        "segments": [
            {"type": "move", "x": 40.0, "y": 190.0},
            {"type": "line", "x": 200.0, "y": 220.0},
        ],
        "strokeColor": {"r": 179 / 255, "g": 0.0, "b": 179 / 255},
        "strokeWidthPt": 2.0,
    }
    checks.check("page1 object3: stroke-only line",
                 approx_subset(objects[3], path3, 0.002), json.dumps(objects[3], ensure_ascii=False)[:1500])
    checks.check("page1 object3: no fill style", "fillColor" not in objects[3] and "fillRule" not in objects[3])


def validate_responses(checks: Checks, session: dict[str, Any], pdf_hash: str) -> None:
    responses = session.get("responses")
    if not checks.check("session: responses captured", isinstance(responses, dict)):
        return
    p0 = _validate_envelope(checks, "page0", responses.get("page0"))
    p1 = _validate_envelope(checks, "page1", responses.get("page1"))
    expected_hash = "sha256:" + pdf_hash
    if isinstance(p0, dict):
        checks.check("page0: documentHash is raw file SHA-256", p0.get("documentHash") == expected_hash,
                     f"got {p0.get('documentHash')!r}, expected {expected_hash!r}")
        validate_page0(checks, p0)
    if isinstance(p1, dict):
        checks.check("page1: documentHash is raw file SHA-256", p1.get("documentHash") == expected_hash,
                     f"got {p1.get('documentHash')!r}, expected {expected_hash!r}")
        validate_page1(checks, p1)
    _expect_error(checks, "missing pageIndex", responses.get("missing_page_index"), -32602, "pageIndex")
    _expect_error(checks, "out-of-range pageIndex", responses.get("out_of_range_page"), -32050, "out of range")
    _expect_error(checks, "lowered object budget", responses.get("object_budget"), -32050, "maxObjects")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Live PDFium documentVectors closure using no Cargo")
    parser.add_argument("--exe", type=Path, default=DEFAULT_EXE)
    parser.add_argument("--dll", type=Path, default=DEFAULT_DLL)
    parser.add_argument("--pdf", type=Path, default=DEFAULT_PDF)
    parser.add_argument("--report", type=Path, default=DEFAULT_REPORT)
    parser.add_argument("--startup-timeout", type=float, default=45.0)
    parser.add_argument("--rpc-timeout", type=float, default=60.0)
    parser.add_argument("--wait-for-quiet", type=float, default=0.0,
                        help="seconds to wait for a pre-existing win-layer1/pipe before refusing")
    args = parser.parse_args(argv)

    checks = Checks()
    report: dict[str, Any] = {
        "tool": "validate-pdfium-live-closure.py",
        "startedAt": datetime.now(timezone.utc).isoformat(),
        "constraints": {"cargoInvoked": False, "forbiddenPortsTouched": [],
                        "pdfiumDllCommitted": False},
    }
    started = time.perf_counter()
    exit_code = 1
    try:
        exe_info = file_info(args.exe)
        report["exe"] = exe_info
        report["fixture"] = verify_fixture(args.pdf)
        report["dll"] = verify_pdfium_dll(args.dll)
        report["pdfiumCacheNote"] = "pdfium.dll stays in D:\\newtype-cache\\pdfium and is not in the repository"

        pids, pipe_exists = wait_for_quiet(args.wait_for_quiet)
        report["preflight"] = {"winLayer1Pids": pids, "pipeExists": pipe_exists,
                              "beforeExeSha256": exe_info["sha256"]}
        if pids or pipe_exists:
            raise LiveClosureError(
                f"pre-existing win-layer1 daemon/pipe detected (pids={pids}, pipe={pipe_exists}); refusing to collide"
            )

        session = exercise_daemon(args.exe, args.dll, args.pdf, args.startup_timeout, args.rpc_timeout)
        report["session"] = session
        if session.get("exitCode") == 0:
            checks.check("cleanup: daemon exited with code 0", True)
        else:
            checks.check("cleanup: daemon exit code", False, str(session.get("exitCode")))
        checks.check("cleanup: no lingering win-layer1 after shutdown", session.get("afterPids") == [],
                     str(session.get("afterPids")))
        checks.check("cleanup: no forced process termination", not session.get("forcedTerminate", False))
        validate_responses(checks, session, report["fixture"]["sha256"])
    except Exception as exc:
        report["error"] = f"{type(exc).__name__}: {exc}"
    finally:
        report["elapsedMs"] = round((time.perf_counter() - started) * 1000.0, 1)
        report["checks"] = {"passed": checks.passed, "failed": len(checks.failures), "failures": checks.failures}
        report["pass"] = not checks.failures and "error" not in report
        report["finishedAt"] = datetime.now(timezone.utc).isoformat()
        try:
            args.report.parent.mkdir(parents=True, exist_ok=True)
            args.report.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            report["reportPath"] = str(args.report.resolve())
        except Exception as exc:
            report["reportWriteError"] = f"{type(exc).__name__}: {exc}"

        summary = {
            "pass": report["pass"],
            "checksPassed": checks.passed,
            "checksFailed": len(checks.failures),
            "failures": checks.failures[:10],
            "report": str(args.report.resolve()),
            "reportPath": str(args.report.resolve()),
            "error": report.get("error"),
            "exitCode": report.get("session", {}).get("exitCode"),
            "afterPids": report.get("session", {}).get("afterPids"),
        }
        print(json.dumps(summary, ensure_ascii=False, indent=2))
        exit_code = 0 if report["pass"] else 1
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
