"""Guided gaze calibration for the vendored OpenSeeFace sidecar (integration glue).

Shows 5 overlay targets through the running win-layer1 daemon, samples upstream pupil
positions for each, and fits the affine camera-frame -> screen mapping written to
gaze-calibration-v4.json. Contains no tracking math: pupil positions come entirely from
the vendored upstream tracker (issue #62).

Usage: python calibrate-gaze-v4.py [rounds]   (run with the osf venv python)
"""
import json
import os
import socket
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
OSF_DIR = os.path.join(HERE, '..', '..', 'third_party', 'openseeface')
sys.path.insert(0, os.path.abspath(OSF_DIR))

PIPE = r'\\.\pipe\inframe-layer1-v2'
CALIBRATION_OUT = os.path.expanduser(os.path.join('~', '.inframe', 'gaze-calibration-v4.json'))
TARGETS = [
    (0.5, 0.5, 'center'),
    (0.08, 0.08, 'top-left'),
    (0.92, 0.08, 'top-right'),
    (0.08, 0.92, 'bottom-left'),
    (0.92, 0.92, 'bottom-right'),
]


def rpc(sock_file, counter, method, params):
    sock_file.write(json.dumps({'jsonrpc': '2.0', 'id': counter[0], 'method': method, 'params': params}) + '\n')
    sock_file.flush()
    counter[0] += 1
    while True:
        line = sock_file.readline()
        if not line:
            raise RuntimeError('daemon pipe closed')
        msg = json.loads(line)
        if msg.get('id') == counter[0] - 1:
            return msg


def paint_target(sock_file, counter, x, y, visible=True):
    patch = {
        'id': 'gaze-calib-target', 'layer': 'L0_glint',
        'rect': {'x': x - 16, 'y': y - 16, 'width': 32, 'height': 32},
        'style': {'color': '#FFEB50', 'opacity': 1.0},
    } if visible else {'id': 'gaze-calib-target', 'layer': 'L0_glint',
                       'rect': {'x': -100, 'y': -100, 'width': 1, 'height': 1},
                       'style': {'color': '#FFEB50', 'opacity': 0.0}}
    return rpc(sock_file, counter, 'layer1.paint', {'patches': [patch]})


def screen_size(sock_file, counter):
    res = rpc(sock_file, counter, 'layer1.observe', {'includeScene': False, 'waitEventsMs': 0})
    cap = (res.get('result') or {}).get('capture') or {}
    return int(cap.get('width') or 1920), int(cap.get('height') or 1080)


def main():
    rounds = int(sys.argv[1]) if len(sys.argv) > 1 else 3
    import cv2  # venv dependency
    import tracker as osf

    sock = socket.socket(socket.AF_UNIX if hasattr(socket, 'AF_UNIX') else -1, socket.SOCK_STREAM)
    raise SystemExit('use the pipe client below')


if __name__ == '__main__':
    # Windows named pipes are not unix sockets; use a minimal pipe client.
    import ctypes

    GENERIC_READ_WRITE = 0xC0000000
    OPEN_EXISTING = 3
    handle = ctypes.windll.kernel32.CreateFileW(
        PIPE, GENERIC_READ_WRITE, 0, None, OPEN_EXISTING, 0, None)
    if handle == -1 or handle == ctypes.c_void_p(-1).value:
        print(json.dumps({'error': 'daemon-pipe-open-failed'}))
        sys.exit(2)
    fd = os.msvcrt.open_osfhandle(handle, os.O_RDWR | os.O_TEXT if hasattr(os, 'O_TEXT') else os.O_RDWR)
    sock_file = os.fdopen(fd, 'w', encoding='utf-8', newline='\n')
    read_fd = os.dup(fd)
    read_file = os.fdopen(read_fd, 'r', encoding='utf-8')
    # NOTE: sharing one pipe handle between read/write FILE objects is fragile; simpler
    # to use a dedicated reader thread, but for the short calibration session sequential
    # request/response on one stream object pair works because the daemon answers
    # synchronously.
    counter = [1]
    rounds = int(sys.argv[1]) if len(sys.argv) > 1 else 3

    class PipeIO:
        def write(self, text):
            sock_file.write(text)
            sock_file.flush()
        def readline(self):
            return read_file.readline()
        def flush(self):
            sock_file.flush()
    pipe = PipeIO()

    import cv2
    import tracker as osf

    cap = cv2.VideoCapture(0, cv2.CAP_DSHOW)
    cap.set(cv2.CAP_PROP_FRAME_WIDTH, 640)
    cap.set(cv2.CAP_PROP_FRAME_HEIGHT, 480)
    ok, frame = cap.read()
    if not ok:
        print(json.dumps({'error': 'webcam-open-failed'}))
        sys.exit(2)
    h, w = frame.shape[:2]
    tracker = osf.Tracker(
        w, h, threshold=0.6, max_threads=2, max_faces=1, discard_after=10, scan_every=3,
        silent=True, model_type=3, model_dir='D:/projects/inframe-models', no_gaze=False,
        detection_threshold=0.6, use_retinaface=0, max_feature_updates=900,
        static_model=True, try_hard=False,
    )
    screen_w, screen_h = screen_size(pipe, counter)
    print(json.dumps({'status': 'starting', 'screen': [screen_w, screen_h], 'rounds': rounds}), flush=True)

    samples = {name: [] for _, _, name in TARGETS}
    try:
        for round_index in range(rounds):
            for fx, fy, name in TARGETS:
                px, py = int(fx * screen_w), int(fy * screen_h)
                paint_target(pipe, counter, px, py, visible=True)
                deadline = time.time() + 2.2
                collected = []
                while time.time() < deadline:
                    ok, frame = cap.read()
                    if not ok:
                        continue
                    faces = tracker.predict(frame)
                    face = None
                    for candidate in faces or []:
                        if candidate is not None and getattr(candidate, 'eye_state', None) is not None:
                            face = candidate
                            break
                    if face is None:
                        continue
                    right, left = face.eye_state[0], face.eye_state[1]
                    conf = min(float(right[3]), float(left[3]))
                    if conf < 0.3:
                        continue
                    px_n = (float(right[2]) + float(left[2])) / 2.0 / w
                    py_n = (float(right[1]) + float(left[1])) / 2.0 / h
                    collected.append((px_n, py_n, conf))
                paint_target(pipe, counter, px, py, visible=False)
                if len(collected) >= 3:
                    best = sorted(collected, key=lambda item: -item[2])[: max(3, len(collected) // 2)]
                    mx = sum(item[0] for item in best) / len(best)
                    my = sum(item[1] for item in best) / len(best)
                    samples[name].append((mx, my))
                print(json.dumps({'target': name, 'round': round_index, 'samples': len(collected)}), flush=True)
    finally:
        paint_target(pipe, counter, -100, -100, visible=False)
        cap.release()

    # Least-squares affine fit: camera-normalized -> screen-normalized.
    import numpy as np
    rows, xs, ys = [], [], []
    for fx, fy, name in TARGETS:
        for mx, my in samples[name]:
            rows.append([mx, my, 1.0])
            xs.append(fx)
            ys.append(fy)
    if len(rows) < 4:
        print(json.dumps({'error': 'insufficient-samples', 'count': len(rows)}))
        sys.exit(3)
    a_mat = np.array(rows)
    coef_x, *_ = np.linalg.lstsq(a_mat, np.array(xs), rcond=None)
    coef_y, *_ = np.linalg.lstsq(a_mat, np.array(ys), rcond=None)
    # Residual quality estimate in screen pixels.
    pred_x = a_mat.dot(coef_x)
    pred_y = a_mat.dot(coef_y)
    err = np.sqrt((pred_x - np.array(xs)) ** 2 + (pred_y - np.array(ys)) ** 2)
    os.makedirs(os.path.dirname(CALIBRATION_OUT), exist_ok=True)
    payload = {
        'version': 4,
        'source': 'openseeface-vendored-sidecar',
        'a': [float(v) for v in coef_x],
        'b': [float(v) for v in coef_y],
        'samplesPerTarget': {name: len(values) for _, _, name in TARGETS},
        'meanResidualNorm': float(err.mean()),
        'tsMs': int(time.time() * 1000),
    }
    with open(CALIBRATION_OUT, 'w', encoding='utf-8') as fh:
        json.dump(payload, fh, indent=2)
    print(json.dumps({'status': 'written', 'path': CALIBRATION_OUT,
                      'meanResidualPx': round(float(err.mean()) * screen_w, 1)}), flush=True)
