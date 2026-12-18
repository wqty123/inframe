r"""Zero-window gaze calibration (issue #67 P0-3).

Calibration targets are painted on Inframe's own borderless transparent overlay through
the layer1 daemon pipe — no OpenCV window, no title bar, no taskbar entry, no focus
stealing at any point (the "zero system window" red line). Feature extraction reuses the
upstream EyeTrax pipeline unchanged; only the target presentation transport differs from
upstream's cv2 fullscreen loop. Training is the upstream ridge regression closure
(GazeEstimator.train) and persistence is upstream save_model().

Usage: py -3 eyetrax_calibrate.py [--points 9] [--daemon-pipe \\.\pipe\inframe-layer1-v2]
Requires: daemon running, user looking at the pulsing glints as they appear.
"""
import argparse
import json
import os
import sys
import time
from pathlib import Path

import numpy as np

PIPE_NAME = r'\\.\pipe\inframe-layer1-v2'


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
    """Paints calibration targets through the layer1 daemon's borderless overlay."""

    def __init__(self, pipe_path: str, rpc_timeout_s: float = 2.0):
        # pywin32 synchronous handles do not support a read timeout, while Python's
        # blocking FileIO object serializes concurrent read/write operations and can
        # deadlock a reader-thread design. PeekNamedPipe is deliberately polled here:
        # calibration RPCs are rare and tiny, and every response wait remains bounded.
        import win32con
        import win32file
        self.win32file = win32file
        self.pipe = win32file.CreateFile(
            pipe_path,
            win32con.GENERIC_READ | win32con.GENERIC_WRITE,
            0,
            None,
            win32con.OPEN_EXISTING,
            0,
            None,
        )
        self.next_id = 1
        self.rpc_timeout_s = max(0.1, rpc_timeout_s)

    def rpc(self, method: str, params: dict) -> dict:
        import win32pipe

        rid = self.next_id
        self.next_id += 1
        payload = (json.dumps({'jsonrpc': '2.0', 'id': rid, 'method': method, 'params': params}) + '\n').encode()
        self.win32file.WriteFile(self.pipe, payload)
        deadline = time.monotonic() + self.rpc_timeout_s
        buf = b''
        while True:
            if b'\n' in buf:
                line, buf = buf.split(b'\n', 1)
                try:
                    resp = json.loads(line)
                except Exception:
                    resp = None
                if isinstance(resp, dict) and resp.get('id') == rid:
                    if resp.get('error'):
                        raise RuntimeError(resp['error'])
                    return resp.get('result') or {}
            try:
                _data, available, _left = win32pipe.PeekNamedPipe(self.pipe, 0)
            except Exception as exc:
                raise RuntimeError(f'daemon pipe peek failed: {exc}') from exc
            if available:
                try:
                    hr, chunk = self.win32file.ReadFile(self.pipe, available)
                except Exception as exc:
                    raise RuntimeError(f'daemon pipe read failed: {exc}') from exc
                if hr:
                    raise RuntimeError(f'daemon pipe read error {hr}')
                if not chunk:
                    raise RuntimeError('daemon pipe closed')
                buf += chunk
                continue
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(f'daemon pipe RPC {method} timed out after {self.rpc_timeout_s:.1f}s')
            time.sleep(min(0.02, remaining))

    def show(self, x: int, y: int, target_id: str = 'gaze-cal-target') -> None:
        self.rpc('layer1.paint', {
            'op': 'upsert',
            'id': target_id,
            'kind': 'glint',
            'content': '',
            'rect': {'x': int(x) - 28, 'y': int(y) - 28, 'width': 56, 'height': 56},
            'ttlMs': 60_000,
            'zIndex': 30_000,
            'style': {'accentRgb': [255, 235, 80]},
        })

    def hide(self, target_id: str = 'gaze-cal-target') -> None:
        try:
            self.rpc('layer1.paint', {'op': 'remove', 'id': target_id})
        except Exception:
            pass

    def close(self) -> None:
        self.hide()
        try:
            self.win32file.CloseHandle(self.pipe)
        except Exception:
            pass


def collect_samples(estimator, cap, duration_s: float):
    """Sample upstream features while the user fixates a target. Blink frames are dropped
    by upstream returning features=None or blink=True, exactly like upstream's own loop."""
    import cv2  # noqa: F401 — capture object is owned by caller
    samples = []
    end = time.time() + duration_s
    while time.time() < end:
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
                                 edge_threshold_px: float = 220.0):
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
        if len(train_idx) < 6 or not test_idx:
            continue
        probe = probe_factory()
        probe.train(X[train_idx], y[train_idx])
        preds = np.array([probe.predict(np.array([X[i]]))[0] for i in test_idx])
        truth = y[test_idx].astype(float)
        errs = np.linalg.norm(preds - truth, axis=1)
        is_edge = abs(held[0] - sw_half) > sw_half * 0.5 or abs(held[1] - sh_half) > sh_half * 0.5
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
                                     edge_threshold_px: float = 220.0):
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


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--model', default=str(Path.home() / '.inframe' / 'eyetrax-model.pkl'))
    parser.add_argument('--camera', type=int, default=0)
    parser.add_argument('--points', type=int, default=9, choices=[5, 9])
    parser.add_argument('--daemon-pipe', default=PIPE_NAME)
    parser.add_argument('--settle-ms', type=int, default=900, help='gaze settle time per point before sampling')
    parser.add_argument('--sample-ms', type=int, default=1100, help='sampling duration per point')
    parser.add_argument('--rpc-timeout-ms', type=int, default=2000, help='bounded wait for each daemon pipe response')
    args = parser.parse_args()
    enable_per_monitor_v2_dpi_awareness()

    from eyetrax import GazeEstimator
    from eyetrax.calibration import compute_grid_points
    from eyetrax.utils.screen import get_screen_size
    import cv2

    sw, sh = get_screen_size()
    if args.points == 9:
        order = [(r, c) for r in range(3) for c in range(3)]
    else:
        order = [(0, 0), (0, 2), (1, 1), (2, 0), (2, 2)]
        # 5-point on a 3x3 grid: four corners + center
    # Upstream ordering starts center-out for nine_point; center first helps users settle.
    order.sort(key=lambda rc: (abs(rc[0] - 1) + abs(rc[1] - 1)))
    points = compute_grid_points(order, sw, sh, margin_ratio=0.1)

    estimator = GazeEstimator()
    cap = cv2.VideoCapture(args.camera, cv2.CAP_DSHOW)
    if not cap.isOpened():
        print('camera-error', file=sys.stderr)
        return 2

    targets = OverlayTargets(args.daemon_pipe, args.rpc_timeout_ms / 1000.0)
    print(json.dumps({'type': 'status', 'state': 'calibrating', 'points': len(points)}), flush=True)
    all_X, all_y = [], []
    try:
        for index, (px, py) in enumerate(points):
            targets.show(px, py)
            time.sleep(args.settle_ms / 1000.0)
            samples = collect_samples(estimator, cap, args.sample_ms / 1000.0)
            targets.hide()
            print(json.dumps({'type': 'point', 'index': index, 'x': px, 'y': py, 'samples': len(samples)}), flush=True)
            if len(samples) < 3:
                print(json.dumps({'type': 'warning', 'reason': 'few-samples', 'index': index, 'samples': len(samples)}), flush=True)
            for feat in samples:
                all_X.append(feat)
                all_y.append([px, py])
            time.sleep(0.25)
    finally:
        targets.close()
        cap.release()

    if len(all_X) < args.points * 3:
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
