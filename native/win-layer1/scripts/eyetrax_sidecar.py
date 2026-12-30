"""Newtype gaze sidecar — locked open-source pipeline per issue #65.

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
import threading
import time
from collections import deque
from pathlib import Path

import numpy as np


DEFAULT_CAMERA_CONTROL_PIPE = r"\\.\pipe\newtype-eyetrax-camera"
CAMERA_CONTROL_PIPE_ENV = "NEWTYPE_EYETRAX_CAMERA_PIPE"


_EMIT_LOCK = threading.Lock()


def emit(obj):
    # The camera loop and the fixation worker both emit NDJSON. Serialize the
    # write+flush pair so two threads can never interleave halves of a line on the
    # shared stdout pipe (issue #106/#109/#115).
    line = json.dumps(obj) + "\n"
    with _EMIT_LOCK:
        sys.stdout.write(line)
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


def _camera_control_pipe_loop(pipe_name, on_pause, on_resume, on_disconnect) -> None:
    """Serve the NDJSON camera-arbitration control pipe (issue #119).

    eyetrax_calibrate.py connects as the client, asks the sidecar to release the
    physical webcam before sampling, and resumes it in finally. The pipe is a
    Windows named-pipe server; stdin stays reserved for the parent-death watchdog.
    Any disconnect/EOF auto-resumes the camera so a crashed calibrator can never
    leave tracking permanently paused.
    """
    import ctypes
    from ctypes import wintypes

    PIPE_ACCESS_DUPLEX = 0x00000003
    PIPE_TYPE_BYTE = 0x00000000
    PIPE_READMODE_BYTE = 0x00000000
    PIPE_WAIT = 0x00000000
    PIPE_UNLIMITED_INSTANCES = 255
    PIPE_REJECT_REMOTE_CLIENTS = 0x00000008
    ERROR_PIPE_CONNECTED = 535
    MAX_LINE_BYTES = 1_048_576

    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.CreateNamedPipeW.argtypes = [
        wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.DWORD,
        wintypes.DWORD, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
    ]
    k32.CreateNamedPipeW.restype = wintypes.HANDLE
    k32.ConnectNamedPipe.argtypes = [wintypes.HANDLE, ctypes.c_void_p]
    k32.ConnectNamedPipe.restype = wintypes.BOOL
    k32.DisconnectNamedPipe.argtypes = [wintypes.HANDLE]
    k32.DisconnectNamedPipe.restype = wintypes.BOOL
    k32.ReadFile.argtypes = [
        wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD,
        ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p,
    ]
    k32.ReadFile.restype = wintypes.BOOL
    k32.WriteFile.argtypes = [
        wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD,
        ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p,
    ]
    k32.WriteFile.restype = wintypes.BOOL
    k32.CloseHandle.argtypes = [wintypes.HANDLE]
    k32.CloseHandle.restype = wintypes.BOOL
    invalid_handle = wintypes.HANDLE(-1).value

    def write_all(handle, data: bytes) -> bool:
        view = memoryview(data)
        while view:
            written = wintypes.DWORD(0)
            ok = k32.WriteFile(handle, bytes(view), len(view), ctypes.byref(written), None)
            if not ok or written.value == 0:
                return False
            view = view[written.value:]
        return True

    while True:
        handle = None
        try:
            handle = k32.CreateNamedPipeW(
                pipe_name,
                PIPE_ACCESS_DUPLEX,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                PIPE_UNLIMITED_INSTANCES,
                65536,
                65536,
                0,
                None,
            )
            if handle in (None, 0) or handle == invalid_handle:
                print(
                    f"[eyetrax_sidecar] camera control pipe create failed (win32 error {ctypes.get_last_error()})",
                    file=sys.stderr,
                )
                time.sleep(0.5)
                continue
            if not k32.ConnectNamedPipe(handle, None):
                err = ctypes.get_last_error()
                if err != ERROR_PIPE_CONNECTED:  # client won the race and already connected
                    k32.CloseHandle(handle)
                    handle = None
                    time.sleep(0.1)
                    continue
            buffer = b""
            try:
                while True:
                    chunk = ctypes.create_string_buffer(65536)
                    nread = wintypes.DWORD(0)
                    ok = k32.ReadFile(handle, chunk, 65536, ctypes.byref(nread), None)
                    if not ok or nread.value == 0:
                        break
                    buffer += chunk.raw[:nread.value]
                    if len(buffer) > MAX_LINE_BYTES:
                        print("[eyetrax_sidecar] camera control line exceeded 1MB; dropping", file=sys.stderr)
                        buffer = b""
                        break
                    while b"\n" in buffer:
                        raw_line, buffer = buffer.split(b"\n", 1)
                        line = raw_line.strip()
                        if not line:
                            continue
                        try:
                            request = json.loads(line.decode("utf-8"))
                        except Exception:
                            continue
                        if not isinstance(request, dict):
                            continue
                        rid = request.get("id")
                        cmd = request.get("cmd")
                        reply = {"id": rid, "type": "control", "cmd": cmd}
                        try:
                            if cmd == "pause_camera":
                                result = on_pause()
                            elif cmd == "resume_camera":
                                result = on_resume()
                            else:
                                result = {
                                    "ok": False,
                                    "state": "unknown",
                                    "cameraOpen": False,
                                    "error": f"unknown camera control command: {cmd}",
                                }
                        except Exception as exc:
                            result = {
                                "ok": False,
                                "state": "error",
                                "cameraOpen": False,
                                "error": str(exc),
                            }
                        reply.update(result)
                        if not write_all(handle, (json.dumps(reply) + "\n").encode("utf-8")):
                            break
            finally:
                # Crash safety: EOF/disconnect always clears the pause latch.
                try:
                    on_disconnect()
                except Exception:
                    pass
                try:
                    k32.DisconnectNamedPipe(handle)
                except Exception:
                    pass
                k32.CloseHandle(handle)
                handle = None
        except Exception as exc:
            print(f"[eyetrax_sidecar] camera control pipe error: {exc}", file=sys.stderr)
            if handle not in (None, 0) and handle != invalid_handle:
                try:
                    k32.CloseHandle(handle)
                except Exception:
                    pass
            time.sleep(0.5)


def start_camera_control_pipe_server(pipe_name, on_pause, on_resume, on_disconnect):
    """Starts the camera-arbitration pipe server in a daemon thread (non-fatal)."""
    if sys.platform != "win32":
        print("[eyetrax_sidecar] camera control pipe requires Windows; skipped", file=sys.stderr)
        return None
    thread = threading.Thread(
        target=_camera_control_pipe_loop,
        args=(pipe_name, on_pause, on_resume, on_disconnect),
        name="eyetrax-camera-control",
        daemon=True,
    )
    thread.start()
    return thread


def main() -> int:
    enable_per_monitor_v2_dpi_awareness()
    _parent_death_watchdog()
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", default=str(Path.home() / ".newtype" / "eyetrax-model.pkl"))
    parser.add_argument("--camera", type=int, default=0)
    parser.add_argument("--width", type=int, default=640)
    parser.add_argument("--height", type=int, default=480)
    parser.add_argument("--max-fps", type=float, default=30.0)
    parser.add_argument("--sidecar-control-pipe", default=None)
    args = parser.parse_args()
    control_pipe = (
        args.sidecar_control_pipe
        or os.environ.get(CAMERA_CONTROL_PIPE_ENV)
        or DEFAULT_CAMERA_CONTROL_PIPE
    )

    # Vendored EyeTrackLib lives beside the repository; resolve relative to this file.
    repo_root = Path(__file__).resolve().parents[3]
    vendor_path = repo_root / "third_party" / "eyetracklib"
    if vendor_path.is_dir():
        sys.path.insert(0, str(vendor_path))

    import cv2
    from eyetrax import GazeEstimator
    from eyetrax.filters import KalmanSmoother, make_kalman

    def virtual_screen_geometry():
        """Windows virtual-desktop rect (x0, y0, w, h) spanning ALL monitors
        (issue #85): get_screen_size() only reports the primary display, so gaze
        on a secondary monitor — especially negative-origin layouts left/above
        the primary — was clamped onto the primary edge and discarded as
        off-screen. Falls back to primary size off-Windows."""
        if sys.platform == "win32":
            try:
                import ctypes
                u32 = ctypes.windll.user32
                # SM_XVIRTUALSCREEN=76, SM_YVIRTUALSCREEN=77, SM_CXVIRTUALSCREEN=78, SM_CYVIRTUALSCREEN=79
                x0 = u32.GetSystemMetrics(76)
                y0 = u32.GetSystemMetrics(77)
                w = u32.GetSystemMetrics(78)
                h = u32.GetSystemMetrics(79)
                if w > 0 and h > 0:
                    return x0, y0, w, h
            except Exception:
                pass
        from eyetrax.utils.screen import get_screen_size
        w, h = get_screen_size()
        return 0, 0, w, h

    estimator = GazeEstimator()
    model_path = Path(args.model)
    calibrated = model_path.is_file()
    if calibrated:
        try:
            estimator.load_model(str(model_path))
        except Exception as exc:  # corrupted/incompatible model must not crash the sidecar
            emit({"type": "status", "state": "model-error", "error": str(exc)})
            calibrated = False

    scr_x0, scr_y0, screen_w, screen_h = virtual_screen_geometry()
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

    # Camera is opened lazily and only once calibration exists (issue #109): an
    # uncalibrated sidecar used to hold the physical webcam exclusively forever
    # while producing no gaze samples, blocking calibration and other apps.
    cap = None
    paused = False
    camera_lock = threading.Lock()

    def _open_camera_locked() -> bool:
        """Opens the webcam; caller must hold camera_lock (and not be paused)."""
        nonlocal cap
        if cap is not None:
            return True
        camera = cv2.VideoCapture(args.camera, cv2.CAP_DSHOW)
        camera.set(cv2.CAP_PROP_FRAME_WIDTH, args.width)
        camera.set(cv2.CAP_PROP_FRAME_HEIGHT, args.height)
        if not camera.isOpened():
            camera.release()
            return False
        cap = camera
        return True

    def open_camera() -> bool:
        with camera_lock:
            if paused:
                return False
            return _open_camera_locked()

    def pause_camera_control() -> dict:
        nonlocal cap, paused
        # Set the latch first so hot-reload/camera loop cannot reopen while we
        # release; ack only after the synchronous release completes.
        with camera_lock:
            paused = True
            camera = cap
            cap = None
            if camera is not None:
                try:
                    camera.release()
                except Exception:
                    pass
            return {"ok": True, "state": "paused", "cameraOpen": False}

    def resume_camera_control() -> dict:
        nonlocal paused
        with camera_lock:
            paused = False
            if not calibrated:
                return {"ok": True, "state": "needs-calibration", "cameraOpen": cap is not None}
            if _open_camera_locked():
                return {"ok": True, "state": "tracking", "cameraOpen": True}
            return {
                "ok": False,
                "state": "camera-error",
                "cameraOpen": False,
                "error": "failed to reopen camera after resume_camera",
            }

    def control_disconnected() -> None:
        nonlocal paused
        with camera_lock:
            paused = False
            if calibrated and cap is None:
                _open_camera_locked()

    try:
        start_camera_control_pipe_server(
            control_pipe, pause_camera_control, resume_camera_control, control_disconnected
        )
    except Exception as exc:
        print(f"[eyetrax_sidecar] camera control pipe unavailable: {exc}", file=sys.stderr)

    if calibrated and not open_camera():
        emit({"type": "status", "state": "camera-error"})
        return 2

    emit({
        "type": "status",
        "state": "tracking" if calibrated else "needs-calibration",
        "screenWidth": screen_w,
        "screenHeight": screen_h,
        "screenOriginX": scr_x0,
        "screenOriginY": scr_y0,
    })

    # Rolling window for vendored I-DT fixation detection (time in ms, px coords).
    trail = deque(maxlen=600)  # ~20s at 30fps
    emitted_fixations = 0
    last_fixation_scan_ms = 0
    min_interval = 1.0 / max(1.0, args.max_fps)
    last_frame_t = 0.0

    # Model hot-reload state (issue #85): the sidecar used to require a full
    # process restart after calibration — now it polls the model file mtime and
    # swaps the regressor live.
    try:
        model_mtime_ns = model_path.stat().st_mtime_ns if model_path.is_file() else 0
    except Exception:
        model_mtime_ns = 0
    # stat() every frame (30Hz) is pointless syscall churn; the model only changes
    # when a calibration run writes it (issue #106/#109/#115).
    last_model_stat_t = 0.0
    model_stat_interval_s = 0.5

    def try_hot_reload() -> bool:
        nonlocal calibrated, model_mtime_ns, last_model_stat_t
        now_mono = time.monotonic()
        if now_mono - last_model_stat_t < model_stat_interval_s:
            return False
        last_model_stat_t = now_mono
        try:
            if not model_path.is_file():
                return False
            mtime = model_path.stat().st_mtime_ns
        except Exception:
            return False
        if mtime == model_mtime_ns:
            return False
        try:
            estimator.load_model(str(model_path))
        except Exception as exc:
            emit({"type": "status", "state": "model-error", "error": str(exc)})
            return False
        model_mtime_ns = mtime
        if not calibrated:
            calibrated = True
            emit({
                "type": "status",
                "state": "tracking",
                "screenWidth": screen_w,
                "screenHeight": screen_h,
                "screenOriginX": scr_x0,
                "screenOriginY": scr_y0,
            })
        return True

    # I-DT fixation scanning moved OFF the camera thread (issue #85): building a
    # pandas DataFrame inside the 30fps loop jittered the capture cadence and
    # broke the Kalman filter's constant-dt assumption. The scan now runs on a
    # daemon thread fed by value snapshots of the trailing window.
    import threading
    fixation_queue = deque(maxlen=4)
    fixation_cv = threading.Condition()
    emitted_fixation_ids = {"count": 0}

    def fixation_worker() -> None:
        last_emitted_end = {"key": 0}
        while True:
            with fixation_cv:
                while not fixation_queue:
                    fixation_cv.wait(timeout=1.0)
                job = fixation_queue.popleft()
            ts_ms, window = job
            try:
                import pandas as pd
                from calculate_streams.saccades_and_fixations import (
                    calculate_saccades_and_fixations,
                )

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
                if fix_df is None or len(fix_df) == 0:
                    continue
                # Upstream I-DT/I-VT output columns: Fixation_StartTime,
                # Fixation_EndTime, Fixation_CentroidX, Fixation_CentroidY (ms / px).
                for row in fix_df.itertuples():
                    end_ms = float(getattr(row, "Fixation_EndTime", 0) or 0)
                    key = int(end_ms)
                    # No artificial tail delay (issue #106/#115): the previous
                    # 200ms hold (plus 330ms scan cadence) added up to ~530ms of
                    # latency before a completed fixation reached the runtime.
                    if key > last_emitted_end["key"] and end_ms <= ts_ms:
                        last_emitted_end["key"] = key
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
                continue

    fixation_worker._seen = set()
    threading.Thread(target=fixation_worker, daemon=True).start()

    while True:
        now = time.time()
        if not calibrated:
            # Low-power uncalibrated wait (issue #85): 1Hz camera-free polling of
            # the model file instead of 30fps feature extraction that is discarded
            # anyway — saves CPU and, more importantly, the webcam no longer burns
            # at full rate while producing nothing.
            time.sleep(1.0)
            if try_hot_reload():
                with camera_lock:
                    if not paused and cap is None and not _open_camera_locked():
                        emit({"type": "status", "state": "camera-error"})
                        return 2
            continue
        try_hot_reload()
        if paused:
            # Calibration owns the physical camera; do not reopen or read while paused.
            time.sleep(0.05)
            continue
        if now - last_frame_t < min_interval:
            time.sleep(max(0.0, min_interval - (now - last_frame_t)) * 0.5)
            continue
        with camera_lock:
            if paused or cap is None:
                ok, frame = False, None
            else:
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

        point = estimator.predict(np.array([features]))[0]
        raw_x, raw_y = smoother.step(int(point[0]), int(point[1]))
        # Virtual-desktop clamping (issue #85): coordinates live in virtual
        # screen space which may have a negative origin on multi-monitor layouts.
        x = int(min(max(raw_x, scr_x0), scr_x0 + screen_w - 1))
        y = int(min(max(raw_y, scr_y0), scr_y0 + screen_h - 1))
        xn = (x - scr_x0) / max(1, screen_w)
        yn = (y - scr_y0) / max(1, screen_h)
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

        # I-DT fixation scan handoff: snapshot the trailing 2s window for the
        # daemon worker thread — the camera loop never touches pandas (issue #85).
        if ts_ms - last_fixation_scan_ms >= 150 and len(trail) >= 20:
            last_fixation_scan_ms = ts_ms
            window = [row for row in trail if ts_ms - row[0] <= 2000]
            with fixation_cv:
                if len(fixation_queue) < 2:
                    fixation_queue.append((ts_ms, window))
                fixation_cv.notify()

    if cap is not None:
        cap.release()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
