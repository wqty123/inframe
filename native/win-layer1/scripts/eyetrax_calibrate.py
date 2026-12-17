"""Zero-window gaze calibration (issue #67 P0-3).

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
import sys
import time
from pathlib import Path

import numpy as np

PIPE_NAME = r'\\.\pipe\inframe-layer1-v2'


class OverlayTargets:
    """Paints calibration targets through the layer1 daemon's borderless overlay."""

    def __init__(self, pipe_path: str):
        self.pipe = open(pipe_path, 'r+b', buffering=0)
        self.next_id = 1

    def rpc(self, method: str, params: dict) -> dict:
        rid = self.next_id
        self.next_id += 1
        self.pipe.write((json.dumps({'jsonrpc': '2.0', 'id': rid, 'method': method, 'params': params}) + '\n').encode())
        self.pipe.flush()
        while True:
            line = self.pipe.readline()
            if not line:
                raise RuntimeError('daemon pipe closed')
            resp = json.loads(line)
            if resp.get('id') == rid:
                if resp.get('error'):
                    raise RuntimeError(resp['error'])
                return resp.get('result') or {}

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
            self.pipe.close()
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


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--model', default=str(Path.home() / '.inframe' / 'eyetrax-model.pkl'))
    parser.add_argument('--camera', type=int, default=0)
    parser.add_argument('--points', type=int, default=9, choices=[5, 9])
    parser.add_argument('--daemon-pipe', default=PIPE_NAME)
    parser.add_argument('--settle-ms', type=int, default=900, help='gaze settle time per point before sampling')
    parser.add_argument('--sample-ms', type=int, default=1100, help='sampling duration per point')
    args = parser.parse_args()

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

    targets = OverlayTargets(args.daemon_pipe)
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
    # Upstream training closure: ridge regression with per-feature scaling, unchanged.
    estimator.train(X, y)

    model_path = Path(args.model)
    model_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        estimator.save_model(str(model_path))
    except Exception as exc:
        print(f'save failed: {exc}', file=sys.stderr)
        return 2
    print(json.dumps({'type': 'status', 'state': 'saved', 'model': str(model_path), 'samples': len(all_X)}), flush=True)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
