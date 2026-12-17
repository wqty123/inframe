import time
import cv2
import numpy as np
from eyetrax import GazeEstimator

est = GazeEstimator()
cap = cv2.VideoCapture(0, cv2.CAP_DSHOW)
cap.set(cv2.CAP_PROP_FRAME_WIDTH, 640)
cap.set(cv2.CAP_PROP_FRAME_HEIGHT, 480)
ok, frame = cap.read()
print('capture ok', ok, flush=True)
lat = []
faces = 0
blinks = 0
first = None
last = None
for i in range(90):
    ok, frame = cap.read()
    if not ok:
        continue
    # no flip for probing; upstream examples flip only for mirror display
    t0 = time.time()
    feats, blink = est.extract_features(frame)
    lat.append((time.time() - t0) * 1000)
    if feats is not None:
        faces += 1
        v = np.array(feats, dtype=np.float32)
        if first is None:
            first = v.copy()
        last = v.copy()
        if blink:
            blinks += 1
cap.release()
lat = lat[3:]
print(f'frames with face: {faces}/90 blinks {blinks}', flush=True)
print(f'extract latency mean {np.mean(lat):.1f}ms p95 {np.percentile(lat, 95):.1f}ms', flush=True)
if first is not None and last is not None:
    delta = float(np.abs(last - first).mean())
    print(f'feature mean abs delta over window: {delta:.5f}', flush=True)
print('feature dims', len(first) if first is not None else 0, flush=True)
