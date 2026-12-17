"""Gaze accuracy validation: paint a center target, collect sidecar gaze, measure error."""
import json
import os
import subprocess
import sys
import time
from pathlib import Path

PIPE = r'\\.\pipe\inframe-layer1-v2'
REPO_ROOT = Path(__file__).resolve().parents[4]
SIDECAR_SCRIPT = REPO_ROOT / 'native' / 'win-layer1' / 'scripts' / 'eyetrax_sidecar.py'


def eyetrax_python() -> str:
    if os.environ.get('INFRAME_GAZE_PYTHON'):
        return os.environ['INFRAME_GAZE_PYTHON']
    venv_python = REPO_ROOT.parent / 'eyetrax-venv' / 'Scripts' / 'python.exe'
    return str(venv_python) if venv_python.is_file() else 'python'


def rpc(pipe, method, params, rid):
    req = json.dumps({'jsonrpc': '2.0', 'id': rid, 'method': method, 'params': params}) + '\n'
    pipe.write(req.encode())
    pipe.flush()
    while True:
        line = pipe.readline()
        if not line:
            raise RuntimeError('pipe closed')
        resp = json.loads(line)
        if resp.get('id') == rid:
            return resp


def main():
    pipe = open(PIPE, 'r+b', buffering=0)
    sidecar = subprocess.Popen([eyetrax_python(), str(SIDECAR_SCRIPT)], cwd=str(REPO_ROOT),
                               stdin=subprocess.PIPE,
                               stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, bufsize=1)

    # wait for sidecar tracking status
    events = []
    deadline = time.time() + 5
    while time.time() < deadline:
        line = sidecar.stdout.readline()
        if not line:
            break
        ev = json.loads(line)
        events.append(ev)
        if ev.get('type') == 'status' and ev.get('state') == 'tracking':
            break

    try:
        import ctypes
        cx = int(ctypes.windll.user32.GetSystemMetrics(0) // 2)
        cy = int(ctypes.windll.user32.GetSystemMetrics(1) // 2)
    except Exception:
        cx, cy = 1280, 800
    rpc(pipe, 'layer1.paint', {'op': 'upsert', 'id': 'gaze-verify-target', 'kind': 'glint', 'content': '',
        'rect': {'x': cx - 24, 'y': cy - 24, 'width': 48, 'height': 48}, 'ttlMs': 9000, 'zIndex': 20000,
        'style': {'accentRgb': [255, 235, 80]}}, 1)
    print('TARGET PAINTED - stare at it now', flush=True)

    gaze = []
    t0 = time.time()
    # read with timeout via thread-free polling: use readline but count wall time
    start = time.time()
    while time.time() - start < 6.0:
        line = sidecar.stdout.readline()
        if not line:
            break
        try:
            ev = json.loads(line)
        except Exception:
            continue
        if ev['type'] == 'gaze' and time.time() - start > 1.0:  # skip first second (saccade to target)
            gaze.append((ev['x'], ev['y']))

    rpc(pipe, 'layer1.paint', {'op': 'remove', 'id': 'gaze-verify-target'}, 2)
    sidecar.kill()

    if not gaze:
        print('NO GAZE SAMPLES', flush=True)
        return 1
    xs = [g[0] for g in gaze]
    ys = [g[1] for g in gaze]
    mx = sum(xs) / len(xs)
    my = sum(ys) / len(ys)
    spread = (sum((g[0] - mx) ** 2 + (g[1] - my) ** 2 for g in gaze) / len(gaze)) ** 0.5
    err = ((mx - cx) ** 2 + (my - cy) ** 2) ** 0.5
    print(f'samples={len(gaze)} mean=({mx:.0f},{my:.0f}) target=({cx},{cy})', flush=True)
    print(f'ERROR={err:.0f}px SPREAD={spread:.0f}px', flush=True)
    return 0


sys.exit(main())
