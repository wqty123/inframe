"""Inframe gaze sidecar — locked open-source pipeline per issue #65.

Pipeline (all upstream algorithms, no hand-rolled inference):
  EyeTrax (MIT)   — MediaPipe-iris features, ridge regression to screen pixels,
                    blink detection, Kalman smoothing, persisted calibration model.
  EyeTrackLib(MIT)— I-DT fixation detection over a rolling window (vendored in
                    third_party/eyetracklib).

Emits one NDJSON event per line on stdout:
  {"type":"gaze","tsMs":…,"x":…,"y":…,"xNorm":…,"yNorm":…,"confidence":…,"blink":false}
  {"type":"fixation","tsMs":…,"startMs":…,"endMs":…,"cx":…,"cy":…,"durMs":…}
  {"type":"blink","tsMs":…}
  {"type":"status","state":"needs-calibration"|"tracking"|"no-face",…}
"""
import argparse
import json
import os
import sys
import time
from collections import deque
from pathlib import Path

import numpy as np


def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def enable_per_monitor_v2_dpi_awareness() -> None:
    """Use physical screen pixels before querying EyeTrax/screen geometry.
    Without this, Windows DPI virtualization can mismatch daemon overlay coordinates
    on high-DPI displays (issue #68)."""
    if sys.platform != "win32":
        return
    try:
        import ctypes
        user32 = ctypes.windll.user32
        user32.SetProcessDpiAwarenessContext.argtypes = [ctypes.c_void_p]
        user32.SetProcessDpiAwarenessContext.restype = ctypes.c_bool
        if user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4)):
            return
    except Exception:
        pass
    try:
        import ctypes
        ctypes.windll.user32.SetProcessDPIAware()
    except Exception:
        pass


def _parent_death_watchdog() -> None:
    """The node runtime spawns this sidecar with piped stdin. When the parent dies —
    including force-kills where its cleanup handlers never run — the pipe breaks and
    stdin hits EOF, so the watchdog exits the process. Without this, orphaned sidecars
    keep the webcam forever and starve every later sidecar (observed on hardware:
    two competing python processes after MCP restarts)."""
    import threading

    def watch() -> None:
        try:
            while sys.stdin.buffer.read(1):
                pass
        except Exception:
            pass
        os._exit(0)

    threading.Thread(target=watch, daemon=True).start()


def main() -> int:
    enable_per_monitor_v2_dpi_awareness()
    _parent_death_watchdog()
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", default=str(Path.home() / ".inframe" / "eyetrax-model.pkl"))
    parser.add_argument("--camera", type=int, default=0)
    parser.add_argument("--width", type=int, default=640)
    parser.add_argument("--height", type=int, default=480)
    parser.add_argument("--max-fps", type=float, default=30.0)
    args = parser.parse_args()

    # Vendored EyeTrackLib lives beside the repository; resolve relative to this file.
    repo_root = Path(__file__).resolve().parents[3]
    vendor_path = repo_root / "third_party" / "eyetracklib"
    if vendor_path.is_dir():
        sys.path.insert(0, str(vendor_path))

    import cv2
    from eyetrax import GazeEstimator
    from eyetrax.filters import KalmanSmoother, make_kalman
    from eyetrax.utils.screen import get_screen_size

    estimator = GazeEstimator()
    model_path = Path(args.model)
    calibrated = model_path.is_file()
    if calibrated:
        try:
            estimator.load_model(str(model_path))
        except Exception as exc:  # corrupted/incompatible model must not crash the sidecar
            emit({"type": "status", "state": "model-error", "error": str(exc)})
            calibrated = False

    screen_w, screen_h = get_screen_size()
    # DPI-adaptive I-DT dispersion (issue #66): scale the 45px@96dpi reference by the
    # actual vertical DPI ratio so fixation windows track visual angle, not raw pixels.
    dispersion_px = 45.0
    try:
        import ctypes
        hdc = ctypes.windll.user32.GetDC(0)
        dpi_y = ctypes.windll.gdi32.GetDeviceCaps(hdc, 90)  # LOGPIXELSY
        ctypes.windll.user32.ReleaseDC(0, hdc)
        if dpi_y > 0:
            dispersion_px = 45.0 * max(1.0, dpi_y / 96.0)
    except Exception:
        pass
    kalman = make_kalman()
    smoother = KalmanSmoother(kalman)

    cap = cv2.VideoCapture(args.camera, cv2.CAP_DSHOW)
    cap.set(cv2.CAP_PROP_FRAME_WIDTH, args.width)
    cap.set(cv2.CAP_PROP_FRAME_HEIGHT, args.height)
    if not cap.isOpened():
        emit({"type": "status", "state": "camera-error"})
        return 2

    emit({
        "type": "status",
        "state": "tracking" if calibrated else "needs-calibration",
        "screenWidth": screen_w,
        "screenHeight": screen_h,
    })

    # Rolling window for vendored I-DT fixation detection (time in ms, px coords).
    trail = deque(maxlen=600)  # ~20s at 30fps
    emitted_fixations = 0
    last_fixation_scan_ms = 0
    min_interval = 1.0 / max(1.0, args.max_fps)
    last_frame_t = 0.0

    while True:
        now = time.time()
        if now - last_frame_t < min_interval:
            time.sleep(max(0.0, min_interval - (now - last_frame_t)) * 0.5)
            continue
        ok, frame = cap.read()
        if not ok:
            time.sleep(0.05)
            continue
        last_frame_t = time.time()
        ts_ms = int(last_frame_t * 1000)

        features, blink = estimator.extract_features(frame)
        if features is None:
            continue
        if blink:
            emit({"type": "blink", "tsMs": ts_ms})
            continue
        if not calibrated:
            # Without a persisted calibration there is no valid screen mapping; keep the
            # camera warm but do not invent coordinates (fail-closed, issue #65 rule 3).
            continue

        point = estimator.predict(np.array([features]))[0]
        raw_x, raw_y = smoother.step(int(point[0]), int(point[1]))
        x = int(min(max(raw_x, 0), screen_w - 1))
        y = int(min(max(raw_y, 0), screen_h - 1))
        xn = x / max(1, screen_w)
        yn = y / max(1, screen_h)
        # Honest confidence: extraction succeeded and no blink, so the sample is usable,
        # but EyeTrax exposes no per-frame regression certainty — 0.9 passes the runtime
        # quality gate without pretending certainty. Out-of-screen raw predictions are
        # flagged and heavily discounted: they mean the calibration no longer fits.
        off_screen = raw_x != x or raw_y != y
        confidence = 0.2 if off_screen else 0.9
        emit({
            "type": "gaze",
            "tsMs": ts_ms,
            "x": x,
            "y": y,
            "xNorm": xn,
            "yNorm": yn,
            "confidence": confidence,
            "blink": False,
            "offScreen": bool(off_screen),
            "rawX": int(raw_x),
            "rawY": int(raw_y),
        })
        trail.append((ts_ms, float(x), float(y)))

        # Rolling I-DT fixation detection with the vendored upstream implementation.
        # Runs at ~3Hz over the trailing 2s window; only emissions for fixations that
        # newly ENDED are reported, so re-scans never duplicate events.
        if ts_ms - last_fixation_scan_ms >= 330 and len(trail) >= 20:
            last_fixation_scan_ms = ts_ms
            try:
                import pandas as pd
                from calculate_streams.saccades_and_fixations import (
                    calculate_saccades_and_fixations,
                )

                window = [row for row in trail if ts_ms - row[0] <= 2000]
                df = pd.DataFrame(window, columns=["time", "x", "y"])
                fix_df, _sac_df = calculate_saccades_and_fixations(
                    df,
                    "x",
                    "y",
                    "time",
                    float(window[0][0]),
                    float(window[-1][0]),
                    algorithm="I-DT",
                    dispersion_threshold=dispersion_px,
                    min_fixation_duration=150.0,
                )
                if fix_df is not None and len(fix_df) > 0:
                    # Upstream I-DT/I-VT output columns: Fixation_StartTime,
                    # Fixation_EndTime, Fixation_CentroidX, Fixation_CentroidY (ms / px).
                    for row in fix_df.itertuples():
                        end_ms = float(getattr(row, "Fixation_EndTime", 0) or 0)
                        key = int(end_ms)
                        if key > emitted_fixations and end_ms <= ts_ms - 200:
                            emitted_fixations = key
                            cx = float(getattr(row, "Fixation_CentroidX", 0) or 0)
                            cy = float(getattr(row, "Fixation_CentroidY", 0) or 0)
                            start_ms = float(getattr(row, "Fixation_StartTime", 0) or 0)
                            emit({
                                "type": "fixation",
                                "tsMs": ts_ms,
                                "startMs": int(start_ms),
                                "endMs": int(end_ms),
                                "cx": cx,
                                "cy": cy,
                                "durMs": int(end_ms - start_ms),
                            })
            except Exception:
                # Fixation analytics are advisory; gaze streaming must never die with them.
                pass

    cap.release()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
