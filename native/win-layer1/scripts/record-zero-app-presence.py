"""Record a short zero-app-presence evidence video on Windows.

The daemon must be running with INFRAME_OVERLAY_CAPTURE_VISIBLE=1 for this diagnostic so
screen capture can see overlay ink (production keeps WDA_EXCLUDEFROMCAPTURE). The probe
paints a callout/glint/leader line, lets them expire, and records the desktop throughout;
validate-zero-app-presence.py supplies the matching Win32 style/focus proof.

Usage:
  py -3 native/win-layer1/scripts/record-zero-app-presence.py [--output path.mp4]
"""
import argparse
import json
import os
import time
from pathlib import Path

import win32con
import win32file

PIPE = r'\\.\pipe\inframe-layer1-v2'
REPO_ROOT = Path(__file__).resolve().parents[3]
WORK_ROOT = Path(os.environ.get('INFRAME_WORK_ROOT', str(REPO_ROOT.parent)))


class Pipe:
    def __init__(self):
        self.handle = None
        for _ in range(40):
            try:
                self.handle = win32file.CreateFile(
                    PIPE,
                    win32con.GENERIC_READ | win32con.GENERIC_WRITE,
                    0,
                    None,
                    win32con.OPEN_EXISTING,
                    0,
                    None,
                )
                break
            except Exception:
                time.sleep(0.1)
        if self.handle is None:
            raise RuntimeError('layer1 pipe unavailable')
        self.buffer = b''
        self.next_id = 1

    def read_line(self, timeout=3):
        deadline = time.time() + timeout
        while time.time() < deadline:
            if b'\n' in self.buffer:
                line, self.buffer = self.buffer.split(b'\n', 1)
                return line
            hr, data = win32file.ReadFile(self.handle, 65536)
            if hr:
                raise RuntimeError(f'pipe read error {hr}')
            self.buffer += data
        raise TimeoutError('layer1 pipe timeout')

    def rpc(self, method, params=None, timeout=3):
        ident = self.next_id
        self.next_id += 1
        payload = json.dumps({'jsonrpc': '2.0', 'id': ident, 'method': method, 'params': params or {}}) + '\n'
        win32file.WriteFile(self.handle, payload.encode())
        while True:
            msg = json.loads(self.read_line(timeout))
            if msg.get('id') == ident:
                if 'error' in msg:
                    raise RuntimeError(msg['error'])
                return msg.get('result')

    def close(self):
        win32file.CloseHandle(self.handle)


def paint_probe(pipe: Pipe, ttl_ms: int) -> None:
    pipe.rpc('layer1.paint', {'op': 'clear_all'})
    pipe.rpc('layer1.paint', {
        'op': 'upsert',
        'id': 'zero-presence-video-callout',
        'kind': 'callout',
        'content': 'zero-window evidence',
        'rect': {'x': 520, 'y': 390, 'width': 220, 'height': 72},
        'ttlMs': ttl_ms,
        'leaderTo': {'x': 460, 'y': 340},
        'style': {'backgroundRgb': [242, 238, 226], 'textRgb': [30, 30, 28], 'accentRgb': [70, 120, 180]},
    })
    pipe.rpc('layer1.paint', {
        'op': 'upsert',
        'id': 'zero-presence-video-glint',
        'kind': 'glint',
        'content': '',
        'rect': {'x': 432, 'y': 312, 'width': 56, 'height': 56},
        'ttlMs': ttl_ms,
        'style': {'accentRgb': [255, 235, 80]},
    })


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', default=str(WORK_ROOT / 'inframe-zero-presence.mp4'))
    parser.add_argument('--seconds', type=float, default=7.0)
    parser.add_argument('--fps', type=float, default=5.0)
    args = parser.parse_args()

    import cv2
    import numpy as np
    from PIL import ImageGrab

    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    pipe = Pipe()
    writer = None
    frames = 0
    started = time.perf_counter()
    painted = False
    cleared = False
    try:
        first = ImageGrab.grab(all_screens=True)
        width, height = first.size
        writer = cv2.VideoWriter(
            str(output),
            cv2.VideoWriter_fourcc(*'mp4v'),
            max(1.0, args.fps),
            (width, height),
        )
        if not writer.isOpened():
            raise RuntimeError('cv2 VideoWriter could not open output mp4')
        frame_interval = 1.0 / max(1.0, args.fps)
        next_frame = started
        while time.perf_counter() - started < args.seconds:
            elapsed = time.perf_counter() - started
            if not painted and elapsed >= 0.8:
                paint_probe(pipe, int((args.seconds - elapsed + 1.0) * 1000))
                painted = True
            if not cleared and elapsed >= max(2.0, args.seconds - 1.2):
                pipe.rpc('layer1.paint', {'op': 'clear_all'})
                cleared = True
            now = time.perf_counter()
            if now < next_frame:
                time.sleep(min(0.01, next_frame - now))
                continue
            img = ImageGrab.grab(all_screens=True)
            if img.size != (width, height):
                img = img.resize((width, height))
            writer.write(cv2.cvtColor(np.array(img), cv2.COLOR_RGB2BGR))
            frames += 1
            next_frame += frame_interval
    finally:
        try:
            pipe.rpc('layer1.paint', {'op': 'clear_all'})
        except Exception:
            pass
        pipe.close()
        if writer is not None:
            writer.release()

    duration = time.perf_counter() - started
    size_bytes = output.stat().st_size if output.is_file() else 0
    result = {
        'pass': frames >= int(args.seconds * args.fps * 0.65) and size_bytes > 10_000 and painted,
        'output': str(output),
        'frames': frames,
        'durationSeconds': round(duration, 2),
        'sizeBytes': size_bytes,
        'note': 'diagnostic capture-visible recording; pair with validate-zero-app-presence.py for style/focus proof',
    }
    print(json.dumps(result, indent=2))
    return 0 if result['pass'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
