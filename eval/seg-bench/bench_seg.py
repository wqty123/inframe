#!/usr/bin/env python3
"""CPU-only ONNX segmentation benchmark harness (Refs #374).

Measures p50/p95 latency (ms) and whole-process peak working-set memory (MB)
on real local weights. Never fabricates results: missing weights, missing
runtime, or an unresolved dynamic input spec is recorded honestly with null
metrics.
"""

from __future__ import annotations

import argparse
import ctypes
import hashlib
import json
import os
import platform
import statistics
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

SCHEMA_VERSION = 2
MIN_AVAILABLE_RAM_MB_FOR_FASTSAM = 1200
BELOW_NORMAL_PRIORITY_CLASS = 0x00004000

ONNX_TYPE_TO_DTYPE = {
    "tensor(float)": "float32",
    "tensor(double)": "float64",
    "tensor(float16)": "float16",
    "tensor(int64)": "int64",
    "tensor(int32)": "int32",
    "tensor(int16)": "int16",
    "tensor(int8)": "int8",
    "tensor(uint64)": "uint64",
    "tensor(uint32)": "uint32",
    "tensor(uint16)": "uint16",
    "tensor(uint8)": "uint8",
    "tensor(bool)": "bool",
}


def recommended_intra_op_threads(logical_cores: int | None = None) -> int:
    cores = logical_cores if logical_cores is not None else (os.cpu_count() or 1)
    return max(1, cores - 2)


def available_ram_mb() -> float | None:
    if os.name == "nt":
        class MEMORYSTATUSEX(ctypes.Structure):
            _fields_ = [
                ("dwLength", ctypes.c_ulong),
                ("dwMemoryLoad", ctypes.c_ulong),
                ("ullTotalPhys", ctypes.c_ulonglong),
                ("ullAvailPhys", ctypes.c_ulonglong),
                ("ullTotalPageFile", ctypes.c_ulonglong),
                ("ullAvailPageFile", ctypes.c_ulonglong),
                ("ullTotalVirtual", ctypes.c_ulonglong),
                ("ullAvailVirtual", ctypes.c_ulonglong),
                ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
            ]

        stat = MEMORYSTATUSEX()
        stat.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):
            return round(stat.ullAvailPhys / (1024 * 1024), 2)
    try:
        with open("/proc/meminfo", "r", encoding="utf-8") as fh:
            for line in fh:
                if line.startswith("MemAvailable:"):
                    return round(int(line.split()[1]) / 1024.0, 2)
    except OSError:
        return None
    return None


def fastsam_memory_gate_blocks(available_mb: float | None) -> bool:
    """Fail closed: unknown memory blocks; 1.2 GB itself is not enough."""
    return available_mb is None or available_mb <= MIN_AVAILABLE_RAM_MB_FOR_FASTSAM


def process_peak_rss_mb() -> float | None:
    """Whole-process lifetime peak working set (Windows) / VmHWM (Linux), MB.

    Returns None when the platform cannot report it; callers must label that
    explicitly instead of silently treating a sampled RSS as a peak.
    """
    if os.name == "nt":
        class PROCESS_MEMORY_COUNTERS(ctypes.Structure):
            _fields_ = [
                ("cb", ctypes.c_uint32),
                ("PageFaultCount", ctypes.c_uint32),
                ("PeakWorkingSetSize", ctypes.c_size_t),
                ("WorkingSetSize", ctypes.c_size_t),
                ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
                ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                ("PagefileUsage", ctypes.c_size_t),
                ("PeakPagefileUsage", ctypes.c_size_t),
            ]

        counters = PROCESS_MEMORY_COUNTERS()
        counters.cb = ctypes.sizeof(counters)
        try:
            kernel32 = ctypes.windll.kernel32
            psapi = ctypes.windll.psapi
            kernel32.GetCurrentProcess.restype = ctypes.c_void_p
            psapi.GetProcessMemoryInfo.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32]
            psapi.GetProcessMemoryInfo.restype = ctypes.c_int
            handle = kernel32.GetCurrentProcess()
            ok = psapi.GetProcessMemoryInfo(handle, ctypes.byref(counters), counters.cb)
        except Exception:
            return None
        if ok:
            return round(counters.PeakWorkingSetSize / (1024 * 1024), 2)
        return None
    try:
        with open("/proc/self/status", "r", encoding="utf-8") as fh:
            for line in fh:
                if line.startswith("VmHWM:"):
                    return round(int(line.split()[1]) / 1024.0, 2)
    except (OSError, ValueError, IndexError):
        return None
    return None


def request_below_normal_priority() -> bool:
    """Best-effort Windows BELOW_NORMAL_PRIORITY_CLASS; False elsewhere."""
    if os.name != "nt":
        return False
    try:
        kernel32 = ctypes.windll.kernel32
        kernel32.GetCurrentProcess.restype = ctypes.c_void_p
        kernel32.SetPriorityClass.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
        kernel32.SetPriorityClass.restype = ctypes.c_int
        return bool(kernel32.SetPriorityClass(kernel32.GetCurrentProcess(), BELOW_NORMAL_PRIORITY_CLASS))
    except Exception:
        return False


def percentile(values: list[float], p: float) -> float:
    if not values:
        raise ValueError("percentile requires at least one value")
    if not 0.0 <= p <= 1.0:
        raise ValueError("percentile must be in [0, 1]")
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, int(round((len(ordered) - 1) * p))))
    return round(ordered[idx], 3)


def onnx_type_to_dtype_name(onnx_type: str) -> str:
    dtype = ONNX_TYPE_TO_DTYPE.get(str(onnx_type))
    if dtype is None:
        raise ValueError(f"unsupported ONNX input dtype {onnx_type!r}; refusing to guess")
    return dtype


def parse_input_shapes(values: list[str] | None) -> dict[str, list[int]]:
    """Parse repeated --input-shape NAME=D1,D2,... overrides."""
    overrides: dict[str, list[int]] = {}
    for raw in values or []:
        if "=" not in raw:
            raise ValueError(f"--input-shape must be NAME=D1,D2,... (got {raw!r})")
        name, raw_dims = raw.split("=", 1)
        name = name.strip()
        if not name:
            raise ValueError(f"--input-shape is missing an input name (got {raw!r})")
        try:
            dims = [int(part.strip()) for part in raw_dims.split(",") if part.strip()]
        except ValueError as exc:
            raise ValueError(f"--input-shape for {name!r} has a non-integer dimension: {raw_dims!r}") from exc
        if not dims or any(dim <= 0 for dim in dims):
            raise ValueError(f"--input-shape for {name!r} needs positive dimensions (got {raw_dims!r})")
        overrides[name] = dims
    return overrides


def resolve_input_shape(
    name: str, shape: list[Any], overrides: dict[str, list[int]] | None
) -> tuple[list[int], str]:
    """Resolve symbolic/zero dims from explicit overrides or fail closed."""
    override = overrides.get(name) if overrides else None
    if override is not None:
        if len(override) != len(shape):
            raise ValueError(
                f"--input-shape for {name!r} has {len(override)} dims, model declares {len(shape)}"
            )
        return list(override), "override"
    dims: list[int] = []
    for dim in shape:
        if isinstance(dim, int) and not isinstance(dim, bool) and dim > 0:
            dims.append(dim)
        else:
            raise ValueError(
                f"input {name!r} has unresolved dynamic dimension {dim!r}; "
                f"pass --input-shape {name}=D1,D2,..."
            )
    return dims, "model"


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def bench_model(
    model_path: Path,
    name: str,
    runs: int,
    warmup: int,
    fastsam_gate: bool,
    *,
    input_shapes: dict[str, list[int]] | None = None,
) -> dict[str, Any]:
    if runs < 1:
        raise ValueError("runs must be >= 1")
    if warmup < 0:
        raise ValueError("warmup must be >= 0")
    threads = recommended_intra_op_threads()
    avail_mb = available_ram_mb()
    base: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "name": name,
        "modelPath": str(model_path),
        "modelSha256": None,
        "provider": "CPUExecutionProvider",
        "intraOpThreads": threads,
        "interOpThreads": 1,
        "availableRamMbBefore": avail_mb,
        "fastsamMemoryGate": bool(fastsam_gate),
        "terminateNote": "RunOptions::terminate() only takes effect between operators, not mid-op.",
        "inputFill": "zeros",
        "p50Ms": None,
        "p95Ms": None,
        "minMs": None,
        "maxMs": None,
        "latenciesMs": [],
        "peakRssMb": None,
        "rssMeasurement": "unavailable",
        "label": "待实测",
    }
    if not model_path.is_file():
        return {**base, "status": "missing_weights"}
    base["modelSha256"] = sha256_file(model_path)
    if fastsam_gate and fastsam_memory_gate_blocks(avail_mb):
        detail = "available memory unavailable (fail-closed)" if avail_mb is None else f"{avail_mb} MB <= {MIN_AVAILABLE_RAM_MB_FOR_FASTSAM} MB"
        return {
            **base,
            "status": "skipped_low_memory",
            "memoryGate": {
                "thresholdMb": MIN_AVAILABLE_RAM_MB_FOR_FASTSAM,
                "availableMbBefore": avail_mb,
                "blocked": True,
            },
            "skipReason": detail,
        }
    try:
        import numpy as np  # type: ignore
        import onnxruntime as ort  # type: ignore
    except Exception as exc:
        return {**base, "status": "missing_runtime", "error": str(exc)}

    sess_opts = ort.SessionOptions()
    sess_opts.intra_op_num_threads = threads
    sess_opts.inter_op_num_threads = 1
    session = ort.InferenceSession(str(model_path), sess_options=sess_opts, providers=["CPUExecutionProvider"])

    feeds: dict[str, Any] = {}
    input_spec: list[dict[str, Any]] = []
    try:
        for inp in session.get_inputs():
            shape, shape_source = resolve_input_shape(inp.name, list(inp.shape), input_shapes)
            dtype_name = onnx_type_to_dtype_name(inp.type)
            feeds[inp.name] = np.zeros(shape, dtype=getattr(np, dtype_name))
            input_spec.append({
                "name": inp.name,
                "shape": shape,
                "dtype": dtype_name,
                "fill": "zeros",
                "shapeSource": shape_source,
            })
    except ValueError as exc:
        return {**base, "status": "invalid_input_spec", "error": str(exc)}

    for _ in range(warmup):
        session.run(None, feeds)

    peak_before_runs = process_peak_rss_mb()
    latencies_ms: list[float] = []
    for _ in range(runs):
        t0 = time.perf_counter()
        session.run(None, feeds)
        latencies_ms.append((time.perf_counter() - t0) * 1000.0)
    peak_after_runs = process_peak_rss_mb()
    peak_rss = peak_after_runs if peak_after_runs is not None else peak_before_runs

    return {
        **base,
        "status": "measured",
        "runs": len(latencies_ms),
        "warmupRuns": warmup,
        "p50Ms": round(statistics.median(latencies_ms), 3),
        "p95Ms": percentile(latencies_ms, 0.95),
        "minMs": round(min(latencies_ms), 3),
        "maxMs": round(max(latencies_ms), 3),
        "latenciesMs": [round(value, 3) for value in latencies_ms],
        "peakRssMb": round(peak_rss, 2) if peak_rss is not None else None,
        "peakRssMbBeforeRuns": peak_before_runs,
        "peakRssMbAfterRuns": peak_after_runs,
        "rssMeasurement": "peak_working_set" if peak_rss is not None else "unavailable",
        "inputSpec": input_spec,
        "versions": {
            "python": sys.version.split()[0],
            "numpy": getattr(np, "__version__", "unknown"),
            "onnxruntime": getattr(ort, "__version__", "unknown"),
        },
        "host": {
            "platform": platform.platform(),
            "machine": platform.machine(),
            "processor": platform.processor(),
            "logicalCores": os.cpu_count(),
        },
        "label": "实测",
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="CPU-only ONNX segmentation benchmark harness")
    parser.add_argument("--model", type=Path, required=True, help="Path to ONNX model file")
    parser.add_argument("--name", type=str, default="unnamed-model")
    parser.add_argument("--runs", type=int, default=10)
    parser.add_argument("--warmup", type=int, default=2)
    parser.add_argument("--fastsam-gate", action="store_true", help="Require >1.2 GB free RAM (fail-closed on unknown memory)")
    parser.add_argument("--input-shape", action="append", default=[], metavar="NAME=D1,D2,...", help="Explicit input shape override for a symbolic model input")
    parser.add_argument("--out", type=Path, default=None, help="Optional JSON output path")
    args = parser.parse_args()
    if args.runs < 1:
        parser.error("--runs must be >= 1")
    if args.warmup < 0:
        parser.error("--warmup must be >= 0")
    try:
        input_shapes = parse_input_shapes(args.input_shape)
    except ValueError as exc:
        parser.error(str(exc))

    priority_applied = request_below_normal_priority()
    result = bench_model(args.model, args.name, args.runs, args.warmup, args.fastsam_gate, input_shapes=input_shapes)
    result["priorityClass"] = "below_normal" if priority_applied else "unchanged"
    rendered = json.dumps(result, ensure_ascii=False, indent=2)
    if args.out is not None:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(rendered + chr(10), encoding="utf-8")
    print(rendered)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
