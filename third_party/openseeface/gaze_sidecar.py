"""Headless OpenSeeFace gaze sidecar (in-frame integration file, not upstream code).

Drives the vendored upstream `Tracker` with webcam frames and streams normalized pupil
positions as NDJSON on stdout, one sample per line:

    {"tsMs": 1797488271304, "xNorm": 0.51, "yNorm": 0.42, "confidence": 0.83,
     "sourceSigmaPx": 18.0, "right": [x, y], "left": [x, y]}

`xNorm`/`yNorm` are the mean pupil position normalized into the camera frame (0..1).
Screen-space mapping is calibration glue applied downstream by the runtime; this process
intentionally contains no tracking, pose, or landmark logic beyond upstream `Tracker`.

Usage: python gaze_sidecar.py [--models DIR] [--camera INDEX] [--width W] [--height H]
"""
import argparse
import importlib.util
import json
import os
import sys
import time

def load_upstream_tracker():
    here = os.path.dirname(os.path.abspath(__file__))
    spec = importlib.util.spec_from_file_location("osf_upstream_tracker", os.path.join(here, "tracker.py"))
    module = importlib.util.module_from_spec(spec)
    sys.modules.setdefault("osf_upstream_tracker", module)
    spec.loader.exec_module(module)
    return module

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--models", required=True)
    parser.add_argument("--camera", type=int, default=0)
    parser.add_argument("--width", type=int, default=640)
    parser.add_argument("--height", type=int, default=480)
    parser.add_argument("--max-threads", type=int, default=2)
    args = parser.parse_args()

    import cv2  # localized dependency; upstream uses its own capture backends

    osf = load_upstream_tracker()
    cap = cv2.VideoCapture(args.camera, cv2.CAP_DSHOW)
    cap.set(cv2.CAP_PROP_FRAME_WIDTH, args.width)
    cap.set(cv2.CAP_PROP_FRAME_HEIGHT, args.height)
    ok, frame = cap.read()
    if not ok:
        print(json.dumps({"error": "webcam-open-failed"}), flush=True)
        return 2
    height, width = frame.shape[:2]
    # Construction mirrors upstream facetracker.py exactly (thresholds, static_model,
    # retinaface scanning disabled): the upstream pipeline is sensitive to these and
    # "simpler" ad-hoc construction breaks its 3D model adaptation.
    tracker = osf.Tracker(
        width, height, threshold=0.6, max_threads=args.max_threads, max_faces=1,
        discard_after=10, scan_every=3, silent=True, model_type=3,
        model_dir=args.models, no_gaze=False, detection_threshold=0.6,
        use_retinaface=0, max_feature_updates=900, static_model=True, try_hard=False,
    )
    print(json.dumps({"ready": True, "width": width, "height": height}), flush=True)
    while True:
        ok, frame = cap.read()
        if not ok:
            time.sleep(0.01)
            continue
        try:
            faces = tracker.predict(frame)
        except Exception as err:  # upstream inference hiccups must not kill the stream
            print(json.dumps({"error": f"infer: {err}"}), flush=True)
            continue
        face = None
        for candidate in faces or []:
            if candidate is not None and getattr(candidate, "eye_state", None) is not None:
                face = candidate
                break
        if face is None:
            continue
        ts_ms = int(time.time() * 1000)
        try:
            right = face.eye_state[0]
            left = face.eye_state[1]
            rx, ry = float(right[2]), float(right[1])
            lx, ly = float(left[2]), float(left[1])
            conf = float(min(float(right[3]), float(left[3])))
            if conf <= 0.0:
                continue
            mean_x = (rx + lx) * 0.5
            mean_y = (ry + ly) * 0.5
            sample = {
                "tsMs": ts_ms,
                "xNorm": mean_x / max(width, 1),
                "yNorm": mean_y / max(height, 1),
                "confidence": conf,
                # Pupil spread is a cheap self-consistency signal for downstream filtering.
                "sourceSigmaPx": abs(rx - lx) * 0.5 + abs(ry - ly) * 0.5,
                "right": [rx, ry],
                "left": [lx, ly],
            }
            print(json.dumps(sample), flush=True)
        except Exception:
            continue

if __name__ == "__main__":
    sys.exit(main() or 0)
