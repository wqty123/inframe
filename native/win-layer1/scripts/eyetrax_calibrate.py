r"""Zero-window gaze calibration (issue #67 P0-3).

Calibration targets are painted through the layer1 daemon pipe on Newtype's
hot-reloadable WebView2 host layer as high-contrast CSS bullseyes — no OpenCV
window, no title bar, no taskbar entry, no focus stealing at any point (the
"zero system window" red line). WebView2 is the presentation transport so target
visibility is independent of the native DComp glint state path.
Feature extraction reuses the upstream EyeTrax pipeline unchanged; only the
target presentation transport differs from upstream's cv2 fullscreen loop.
Training is the upstream ridge regression closure (GazeEstimator.train) and
persistence is upstream save_model().

Usage: py -3 eyetrax_calibrate.py [--points 9] [--daemon-pipe \\.\pipe\newtype-layer1-v2]
Requires: daemon running, user looking at the WebView2 bullseye targets as they appear.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path

import numpy as np

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

PIPE_NAME = r'\\.\pipe\newtype-layer1-v2'
# Camera arbitration with eyetrax_sidecar.py (issue #119). The sidecar serves this
# NDJSON control pipe; calibrate pauses it before opening the webcam and always
# resumes it in finally. See SidecarCameraControl for the exact protocol.
SIDECAR_CONTROL_PIPE = r'\\.\pipe\newtype-eyetrax-camera'
SIDECAR_CONTROL_ENV = 'NEWTYPE_EYETRAX_CAMERA_PIPE'
GA_ROOT_SCREEN_FALLBACK = (0, 0, 1920, 1080)

# WebView2-host calibration target (see host.js/host.css diagram.format). The
# target is a circular CSS bullseye; this format token selects the host renderer
# without adding a Rust paint kind. Keep target state in one upserted id so
# consecutive points move in place instead of hide/remount flickering.
CALIBRATION_TARGET_FORMAT = 'calibration_target'
CALIBRATION_TARGET_SIZE_PX = 72
CALIBRATION_TARGET_TTL_MS = 120_000
CALIBRATION_TARGET_ID = 'gaze-cal-target'


def calibration_target_paint_payload(x: int, y: int, target_id: str = CALIBRATION_TARGET_ID,
                                     label: str = '') -> dict:
    """Build one WebView2-owned bullseye upsert payload for a calibration point."""
    half = CALIBRATION_TARGET_SIZE_PX // 2
    return {
        'op': 'upsert',
        'id': target_id,
        'kind': 'diagram',
        'content': str(label).strip(),
        'rect': {
            'x': int(x) - half, 'y': int(y) - half,
            'width': CALIBRATION_TARGET_SIZE_PX, 'height': CALIBRATION_TARGET_SIZE_PX,
        },
        'ttlMs': CALIBRATION_TARGET_TTL_MS,
        'zIndex': 30_000,
        'diagram': {'format': CALIBRATION_TARGET_FORMAT, 'content': ''},
    }


def _pipe_client():
    """Import the Windows-only shared pipe client lazily so offline quality-gate
    validation can import this module on non-Windows hosts."""
    from pipe_client import PipeClient
    return PipeClient


def enable_per_monitor_v2_dpi_awareness() -> None:
    """Use physical screen pixels for calibration targets and EyeTrax coordinates.
    Must run before any screen-size query; otherwise Windows DPI virtualizes the
    coordinate space on 125%/150%/200% displays (issue #68)."""
    if sys.platform != 'win32':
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


class OverlayTargets:
    """Paints WebView2-layer calibration bullseyes through the layer1 daemon.

    Each show() upserts the same target id (no hide between points), letting the
    host reuse its DOM node and animate smooth target-to-target movement. close()
    removes the target on both normal completion and every error path. Uses the
    shared bounded-timeout pipe_client.PipeClient and always closes its handle.
    """

    def __init__(self, pipe_path: str, rpc_timeout_s: float = 2.0):
        PipeClient = _pipe_client()
        self.client = PipeClient(pipe_path, connect_timeout=3.0)
        self.rpc_timeout_s = max(0.1, rpc_timeout_s)

    def __enter__(self):
        return self

    def __exit__(self, *exc_info):
        self.close()

    def rpc(self, method: str, params: dict) -> dict:
        try:
            return self.client.rpc(method, params, timeout=self.rpc_timeout_s) or {}
        except Exception as exc:
            raise RuntimeError(f'daemon RPC {method} failed: {exc}') from exc

    def show(self, x: int, y: int, target_id: str = CALIBRATION_TARGET_ID, label: str = '') -> None:
        self.rpc('layer1.paint', calibration_target_paint_payload(x, y, target_id, label))

    def hide(self, target_id: str = CALIBRATION_TARGET_ID) -> None:
        try:
            self.rpc('layer1.paint', {'op': 'remove', 'id': target_id})
        except Exception:
            pass

    def close(self) -> None:
        try:
            self.hide()
        finally:
            try:
                self.client.close()
            except Exception:
                pass


class SidecarCameraControl:
    r"""Pause/resume handshake that releases the webcam held by eyetrax_sidecar.py.

    Control channel: Windows named pipe \\.\pipe\newtype-eyetrax-camera (override
    with --sidecar-control-pipe or NEWTYPE_EYETRAX_CAMERA_PIPE). The sidecar is the
    pipe server; this process is the client. Wire format is newline-delimited JSON,
    one request/reply object per line:

      -> {"id": <int>, "cmd": "pause_camera"}
      <- {"id": <same>, "type": "control", "cmd": "pause_camera", "ok": true,
          "state": "paused", "cameraOpen": false}
      -> {"id": <int>, "cmd": "resume_camera"}
      <- {"id": <same>, "type": "control", "cmd": "resume_camera", "ok": true,
          "state": "tracking"|"needs-calibration", "cameraOpen": true|false}

    Contract for the sidecar: on pause_camera it must synchronously release the
    cv2.VideoCapture and acknowledge only after release; while paused it must not
    reopen the camera. On resume_camera it reopens the camera (when calibrated) and
    acknowledges; if reopening fails it replies ok=false with an error string. The
    sidecar should resume automatically if the control pipe disconnects (crash safety).
    """

    def __init__(self, pipe_name: str, timeout_s: float = 2.5):
        self.pipe_name = pipe_name
        self.timeout_s = max(0.1, timeout_s)
        self.client = None
        self.paused = False

    def connect(self, connect_timeout_s: float = 2.0) -> bool:
        try:
            self.client = _pipe_client()(self.pipe_name, connect_timeout=connect_timeout_s)
            return True
        except Exception:
            self.client = None
            return False

    def _command(self, cmd: str, timeout_s: float | None = None) -> dict:
        if self.client is None:
            raise RuntimeError('sidecar control pipe is not connected')
        rid = int(time.monotonic() * 1000) & 0x7FFFFFFF
        self.client.write_line(json.dumps({'id': rid, 'cmd': cmd}).encode('utf-8'))
        deadline = time.monotonic() + (timeout_s or self.timeout_s)
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(f'sidecar control {cmd} timed out after {self.timeout_s:.1f}s')
            line = self.client.read_line(remaining)
            try:
                message = json.loads(line)
            except Exception:
                continue
            if isinstance(message, dict) and message.get('id') == rid:
                return message

    def pause_camera(self) -> dict:
        message = self._command('pause_camera')
        if not message.get('ok'):
            raise RuntimeError(f'sidecar refused pause_camera: {message}')
        self.paused = True
        return message

    def resume_camera(self) -> dict | None:
        if self.client is None:
            return None
        try:
            message = self._command('resume_camera')
        finally:
            self.paused = False
        if not message.get('ok'):
            raise RuntimeError(f'sidecar refused resume_camera: {message}')
        return message

    def close(self) -> None:
        try:
            if self.client is not None and self.paused:
                try:
                    self.resume_camera()
                except Exception:
                    pass
        finally:
            self.paused = False
            if self.client is not None:
                try:
                    self.client.close()
                except Exception:
                    pass
                self.client = None


def collect_samples(estimator, cap, duration_s: float):
    """Sample upstream features while the user fixates a target. Blink frames are dropped
    by upstream returning features=None or blink=True, exactly like upstream's own loop."""
    import cv2  # noqa: F401 — capture object is owned by caller
    samples = []
    # Monotonic clock (issue #119): wall-clock jumps must never extend or truncate
    # a sampling window.
    end = time.monotonic() + duration_s
    while time.monotonic() < end:
        ok, frame = cap.read()
        if not ok:
            time.sleep(0.02)
            continue
        features, blink = estimator.extract_features(frame)
        if features is None or blink:
            continue
        samples.append(features)
    return samples


def evaluate_calibration_quality(probe_factory, X, y, screen_width: float, screen_height: float,
                                 interior_threshold_px: float = 120.0,
                                 edge_threshold_px: float = 220.0,
                                 origin_x: float = 0.0, origin_y: float = 0.0):
    """Per-point leave-one-out cross-validation for the gaze regression closure.

    Holding out every sample of one target point tests actual spatial generalisation:
    a model that merely memorises interpolated camera features, or one fed corrupted
    point correspondences, must fail before it is persisted. ``probe_factory`` is
    injectable so the gate is covered by deterministic non-interactive validation.
    Corner/edge folds are convex-hull extrapolation by construction, so they use the
    wider issue #69 tolerance while interior points keep the stricter 120px gate.
    """
    fold_errors = []
    point_labels = [tuple(v) for v in y]
    unique_points = sorted(set(point_labels))
    sw_half, sh_half = screen_width / 2.0, screen_height / 2.0
    for held in unique_points:
        train_idx = [i for i, lab in enumerate(point_labels) if lab != held]
        test_idx = [i for i, lab in enumerate(point_labels) if lab == held]
        is_edge = abs((held[0] - origin_x) - sw_half) > sw_half * 0.5 or abs((held[1] - origin_y) - sh_half) > sh_half * 0.5
        if not test_idx:
            continue
        if len(train_idx) < 6:
            # Fail closed (issue #119): an under-sampled point must not be silently
            # skipped, otherwise a missing corner can never fail the edge gate.
            fold_errors.append({
                'point': [int(held[0]), int(held[1])],
                'edge': bool(is_edge),
                'meanErrorPx': 9999.0,
                'maxErrorPx': 9999.0,
                'samples': len(test_idx),
                'insufficientTrainingSamples': len(train_idx),
            })
            continue
        probe = probe_factory()
        probe.train(X[train_idx], y[train_idx])
        preds = np.array([probe.predict(np.array([X[i]]))[0] for i in test_idx])
        truth = y[test_idx].astype(float)
        errs = np.linalg.norm(preds - truth, axis=1)
        fold_errors.append({
            'point': [int(held[0]), int(held[1])],
            'edge': bool(is_edge),
            'meanErrorPx': round(float(np.mean(errs)), 1),
            'maxErrorPx': round(float(np.max(errs)), 1),
            'samples': len(test_idx),
        })
    interior = [f['meanErrorPx'] for f in fold_errors if not f.get('edge')]
    edge = [f['meanErrorPx'] for f in fold_errors if f.get('edge')]
    mean_cv_error = float(np.mean([f['meanErrorPx'] for f in fold_errors])) if fold_errors else float('inf')
    interior_mean = float(np.mean(interior)) if interior else mean_cv_error
    edge_mean = float(np.mean(edge)) if edge else 0.0
    poor_interior = interior_mean > interior_threshold_px
    poor_edge = edge_mean > edge_threshold_px
    return {
        'meanErrorPx': round(mean_cv_error, 1),
        'interiorMeanErrorPx': round(interior_mean, 1),
        'edgeMeanErrorPx': round(edge_mean, 1),
        'folds': fold_errors,
        'interiorThresholdPx': float(interior_threshold_px),
        'edgeThresholdPx': float(edge_threshold_px),
        'rejected': bool(poor_interior or poor_edge),
    }


def train_and_save_if_quality_passes(estimator, probe_factory, X, y, model_path: Path,
                                     screen_width: float, screen_height: float,
                                     interior_threshold_px: float = 120.0,
                                     edge_threshold_px: float = 220.0,
                                     origin_x: float = 0.0, origin_y: float = 0.0):
    """Train and persist only when the quality gate passes.

    Returns ``(saved, evaluation)``. On rejection no model write is attempted at all,
    which is the fail-closed invariant validated by validate-eyetrax-quality-gate.py.
    """
    evaluation = evaluate_calibration_quality(
        probe_factory,
        X,
        y,
        screen_width,
        screen_height,
        interior_threshold_px,
        edge_threshold_px,
        origin_x,
        origin_y,
    )
    if evaluation['rejected']:
        return False, evaluation
    estimator.train(X, y)
    tmp_path = model_path.with_name(model_path.name + '.tmp')
    try:
        estimator.save_model(str(tmp_path))
        os.replace(tmp_path, model_path)
    finally:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
    return True, evaluation


def virtual_screen_geometry():
    """Return (origin_x, origin_y, width, height) of the Windows virtual desktop.

    Issue #119: calibration targets must span every monitor at its real physical
    origin/size. get_screen_size() reports only the primary display, which puts
    negative-origin secondary screens out of reach.
    """
    if sys.platform == 'win32':
        try:
            import ctypes
            user32 = ctypes.windll.user32
            # SM_XVIRTUALSCREEN=76, SM_YVIRTUALSCREEN=77, SM_CXVIRTUALSCREEN=78, SM_CYVIRTUALSCREEN=79
            x0 = int(user32.GetSystemMetrics(76))
            y0 = int(user32.GetSystemMetrics(77))
            width = int(user32.GetSystemMetrics(78))
            height = int(user32.GetSystemMetrics(79))
            if width > 0 and height > 0:
                return x0, y0, width, height
        except Exception:
            pass
    from eyetrax.utils.screen import get_screen_size
    width, height = get_screen_size()
    return 0, 0, int(width), int(height)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--model', default=str(Path.home() / '.newtype' / 'eyetrax-model.pkl'))
    parser.add_argument('--camera', type=int, default=0)
    parser.add_argument('--points', type=int, default=9, choices=[5, 9])
    parser.add_argument('--daemon-pipe', default=PIPE_NAME)
    parser.add_argument('--sidecar-control-pipe', default=os.environ.get(SIDECAR_CONTROL_ENV, SIDECAR_CONTROL_PIPE),
                        help='named pipe served by eyetrax_sidecar.py for pause/resume camera handshake')
    parser.add_argument('--sidecar-connect-timeout-ms', type=int, default=2000, help='bounded wait to connect the sidecar control pipe')
    parser.add_argument('--settle-ms', type=int, default=900, help='gaze settle time per point before sampling')
    parser.add_argument('--sample-ms', type=int, default=1100, help='sampling duration per point')
    parser.add_argument('--min-point-samples', type=int, default=3, help='minimum samples per point; below this calibration fails')
    parser.add_argument('--rpc-timeout-ms', type=int, default=2000, help='bounded wait for each daemon pipe response')
    args = parser.parse_args()
    enable_per_monitor_v2_dpi_awareness()

    from eyetrax import GazeEstimator
    from eyetrax.calibration import compute_grid_points
    import cv2

    origin_x, origin_y, sw, sh = virtual_screen_geometry()
    if args.points == 9:
        order = [(r, c) for r in range(3) for c in range(3)]
    else:
        order = [(0, 0), (0, 2), (1, 1), (2, 0), (2, 2)]
        # 5-point on a 3x3 grid: four corners + center
    # Upstream ordering starts center-out for nine_point; center first helps users settle.
    order.sort(key=lambda rc: (abs(rc[0] - 1) + abs(rc[1] - 1)))
    local_points = compute_grid_points(order, sw, sh, margin_ratio=0.1)
    points = [(float(px) + origin_x, float(py) + origin_y) for (px, py) in local_points]

    # Camera arbitration (issue #119): pause the gaze sidecar before touching the webcam.
    sidecar = SidecarCameraControl(args.sidecar_control_pipe)
    sidecar_connected = sidecar.connect(connect_timeout_s=args.sidecar_connect_timeout_ms / 1000.0)
    sidecar_status = {'pipe': args.sidecar_control_pipe, 'connected': sidecar_connected}
    if sidecar_connected:
        try:
            sidecar_status['pauseAck'] = sidecar.pause_camera()
        except Exception as exc:
            sidecar.close()
            print(json.dumps({'type': 'status', 'state': 'sidecar-pause-failed', 'error': str(exc)[:200], 'sidecar': sidecar_status}), flush=True)
            return 2
    else:
        print(json.dumps({'type': 'warning', 'reason': 'sidecar-control-unavailable', 'sidecar': sidecar_status}), flush=True)

    estimator = GazeEstimator()
    cap = cv2.VideoCapture(args.camera, cv2.CAP_DSHOW)
    if not cap.isOpened():
        sidecar.close()
        print('camera-error', file=sys.stderr, flush=True)
        return 2

    targets = None
    try:
        try:
            targets = OverlayTargets(args.daemon_pipe, args.rpc_timeout_ms / 1000.0)
        except Exception as exc:
            print(json.dumps({'type': 'status', 'state': 'daemon-unavailable', 'error': str(exc)[:200]}), flush=True)
            return 2
        print(json.dumps({
            'type': 'status', 'state': 'calibrating', 'points': len(points),
            'screen': {'originX': origin_x, 'originY': origin_y, 'width': sw, 'height': sh},
            'sidecar': sidecar_status,
        }), flush=True)
        all_X, all_y = [], []
        for index, (px, py) in enumerate(points):
            # Same target id + Host DOM reuse: moving to the next point is a smooth
            # upsert, not remove/recreate. close() removes it on completion/error.
            targets.show(px, py, label=f'{index + 1}/{len(points)}')
            time.sleep(args.settle_ms / 1000.0)
            samples = collect_samples(estimator, cap, args.sample_ms / 1000.0)
            print(json.dumps({'type': 'point', 'index': index, 'x': px, 'y': py, 'samples': len(samples)}), flush=True)
            if len(samples) < args.min_point_samples:
                # Fail closed (issue #119): an under-sampled point (notably a corner)
                # must fail calibration instead of silently continuing and letting the
                # remaining points persist a model that cannot cover the screen.
                print(json.dumps({
                    'type': 'status', 'state': 'insufficient-point-samples',
                    'index': index, 'x': px, 'y': py,
                    'samples': len(samples), 'required': args.min_point_samples,
                }), flush=True)
                return 5
            for feat in samples:
                all_X.append(feat)
                all_y.append([px, py])
            time.sleep(0.25)
    finally:
        if targets is not None:
            targets.close()
        cap.release()
        sidecar.close()

    if len(all_X) < args.points * args.min_point_samples:
        print(json.dumps({'type': 'status', 'state': 'insufficient-samples', 'samples': len(all_X)}), flush=True)
        return 3

    X = np.array(all_X)
    y = np.array(all_y)

    # Instrumented quality gate (issue #65: one calibration round must either verifiably
    # succeed or fail loudly with diagnostics — never silently persist a garbage model).
    # The implementation is shared with validate-eyetrax-quality-gate.py so the rejection
    # invariant is continuously tested without requiring a human calibration pass.
    # Deepcopy only the lightweight regression model, never the MediaPipe face
    # landmarker object graph (which wraps native runtime objects). Cross-validation
    # trains/predicts screen coordinates only, so feature extraction is not needed.
    import copy
    model_path = Path(args.model)
    model_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        saved, evaluation = train_and_save_if_quality_passes(
            estimator,
            lambda: copy.deepcopy(estimator.model),
            X,
            y,
            model_path,
            sw,
            sh,
            origin_x=origin_x,
            origin_y=origin_y,
        )
    except Exception as exc:
        print(f'train/save failed: {exc}', file=sys.stderr)
        return 2

    print(json.dumps({
        'type': 'status', 'state': 'cv-report',
        'meanErrorPx': evaluation['meanErrorPx'],
        'interiorMeanErrorPx': evaluation['interiorMeanErrorPx'],
        'edgeMeanErrorPx': evaluation['edgeMeanErrorPx'],
        'folds': evaluation['folds'],
    }), flush=True)
    if not saved:
        # Persisting a model this bad guarantees a broken gaze session and a confusing
        # user experience; refuse loudly instead. The user can simply re-run calibration.
        print(json.dumps({
            'type': 'status', 'state': 'rejected-poor-model',
            'meanErrorPx': evaluation['meanErrorPx'],
            'interiorMeanErrorPx': evaluation['interiorMeanErrorPx'],
            'edgeMeanErrorPx': evaluation['edgeMeanErrorPx'],
            'hint': 'cross-validation error too high (interior >120px or edge >220px); model NOT saved — please re-run calibration looking straight at each target',
        }), flush=True)
        return 4

    print(json.dumps({'type': 'status', 'state': 'saved', 'model': str(model_path), 'samples': len(all_X)}), flush=True)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
