#!/usr/bin/env python3
"""CPU-only ONNX segmentation benchmark harness (Refs #374).

Measures p50/p95 latency (ms) and peak process RSS (MB) on real local weights.
Never fabricates results: missing weights or missing onnxruntime are recorded
honestly as status="missing_weights"/"missing_runtime" with null metrics.
"""

from __future__ import annotations

import argparse
import ctypes
import json
import os
import statistics
import time
from pathlib import Path
from typing import Any

MIN_AVAILABLE_RAM_MB_FOR_FASTSAM = 1200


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


def process_rss_mb() -> float | None:
    try:
        import psutil  # type: ignore

        return round(psutil.Process(os.getpid()).memory_info().rss / (1024 * 1024), 2)
    except Exception:
        return None


def percentile(values: list[float], p: float) -> float:
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, int(round((len(ordered) - 1) * p))))
    return round(ordered[idx], 3)


def bench_model(
    model_path: Path,
    name: str,
    runs: int,
    warmup: int,
    fastsam_gate: bool,
) -> dict[str, Any]:
    threads = recommended_intra_op_threads()
    avail_mb = available_ram_mb()
    base: dict[str, Any] = {
        "name": name,
        "modelPath": str(model_path),
        "provider": "CPUExecutionProvider",
        "intraOpThreads": threads,
        "availableRamMbBefore": avail_mb,
        "terminateNote": "RunOptions::terminate() only takes effect between operators, not mid-op.",
        "p50Ms": None,
        "p95Ms": None,
        "peakRssMb": None,
    }
    if not model_path.is_file():
        return {**base, "status": "missing_weights", "label": "待实测"}
    if fastsam_gate and avail_mb is not None and avail_mb < MIN_AVAILABLE_RAM_MB_FOR_FASTSAM:
        return {**base, "status": "skipped_low_memory", "label": "待实测"}
    try:
        import numpy as np  # type: ignore
        import onnxruntime as ort  # type: ignore
    except Exception as exc:
        return {**base, "status": "missing_runtime", "error": str(exc), "label": "待实测"}

    sess_opts = ort.SessionOptions()
    sess_opts.intra_op_num_threads = threads
    sess_opts.inter_op_num_threads = 1
    session = ort.InferenceSession(str(model_path), sess_options=sess_opts, providers=["CPUExecutionProvider"])

    feeds: dict[str, Any] = {}
    for inp in session.get_inputs():
        shape = [d if isinstance(d, int) and d > 0 else 1 for d in inp.shape]
        dtype = np.float32 if "float" in inp.type else np.int64
        feeds[inp.name] = np.zeros(shape, dtype=dtype)

    for _ in range(max(0, warmup)):
        session.run(None, feeds)

    latencies_ms: list[float] = []
    peak_rss = process_rss_mb() or 0.0
    for _ in range(max(1, runs)):
        t0 = time.perf_counter()
        session.run(None, feeds)
        latencies_ms.append((time.perf_counter() - t0) * 1000.0)
        rss = process_rss_mb()
        if rss is not None and rss > peak_rss:
            peak_rss = rss

    return {
        **base,
        "status": "measured",
        "runs": len(latencies_ms),
        "p50Ms": round(statistics.median(latencies_ms), 3),
        "p95Ms": percentile(latencies_ms, 0.95),
        "peakRssMb": round(peak_rss, 2) if peak_rss > 0 else None,
        "label": "实测",
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="CPU-only ONNX segmentation benchmark harness")
    parser.add_argument("--model", type=Path, required=True, help="Path to ONNX model file")
    parser.add_argument("--name", type=str, default="unnamed-model")
    parser.add_argument("--runs", type=int, default=10)
    parser.add_argument("--warmup", type=int, default=2)
    parser.add_argument("--fastsam-gate", action="store_true", help="Require >1.2 GB free RAM")
    parser.add_argument("--out", type=Path, default=None, help="Optional JSON output path")
    args = parser.parse_args()

    result = bench_model(args.model, args.name, args.runs, args.warmup, args.fastsam_gate)
    rendered = json.dumps(result, ensure_ascii=False, indent=2)
    if args.out is not None:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(rendered + "\n", encoding="utf-8")
    print(rendered)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
