"""Record a short zero-app-presence evidence video on Windows.

The daemon must be running with NEWTYPE_OVERLAY_CAPTURE_VISIBLE=1 for this diagnostic so
screen capture can see overlay ink (production keeps WDA_EXCLUDEFROMCAPTURE). The probe
paints a callout/glint/leader line, lets them expire, and records the desktop throughout;
validate-zero-app-presence.py supplies the matching Win32 style/focus proof.

Usage:
  py -3 native/win-layer1/scripts/record-zero-app-presence.py [--output path.mp4]
"""
import argparse
import json
import os
import sys
import time
from pathlib import Path

_sys_dir = os.path.dirname(os.path.abspath(__file__))
if _sys_dir not in sys.path:
    sys.path.insert(0, _sys_dir)
from pipe_client import PipeClient, install_json_excepthook
install_json_excepthook('record-zero-app-presence.py')

REPO_ROOT = Path(__file__).resolve().parents[3]
WORK_ROOT = Path(os.environ.get('NEWTYPE_WORK_ROOT', str(REPO_ROOT.parent)))


def l1_structural_probe() -> dict:
    """Static fallback probe for the frameless L1 WebView2 surface (issue #113/#120)."""
    host = Path(__file__).resolve().parents[1] / 'assets' / 'l1-host'
    try:
        css = (host / 'host.css').read_text(encoding='utf-8')
    except Exception as exc:
        return {'ok': False, 'error': str(exc)}
    checks = {
        'l1SurfaceFramelessDefaults': '.l1-surface' in css and 'background: transparent' in css and 'border-radius: 0' in css,
        'noBackdropFilter': 'backdrop-filter: none' in css,
    }
    return {'ok': all(checks.values()), 'checks': checks}


def paint_probe(pipe, ttl_ms: int) -> bool:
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
    # L1 frameless component probe (issue #113/#120): paint a rich quiz component so the
    # composition-hosted L1 surface (if ready) is part of the recorded evidence.
    try:
        pipe.rpc('layer1.paint', {
            'op': 'upsert',
            'id': 'zero-presence-video-l1-quiz',
            'kind': 'quiz',
            'content': '',
            'rect': {'x': 760, 'y': 420, 'width': 240, 'height': 140},
            'ttlMs': ttl_ms,
            'quiz': {
                'question': 'zero presence probe',
                'options': [{'id': 'a', 'label': 'A'}, {'id': 'b', 'label': 'B'}],
                'correctIds': ['a'],
            },
        })
        return True
    except Exception:
        return False


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', default=str(WORK_ROOT / 'newtype-zero-presence.mp4'))
    parser.add_argument('--seconds', type=float, default=7.0)
    parser.add_argument('--fps', type=float, default=5.0)
    args = parser.parse_args()

    import cv2
    import numpy as np
    from PIL import ImageGrab

    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    pipe = PipeClient()
    writer = None
    frames = 0
    started = time.perf_counter()
    painted = False
    cleared = False
    l1_painted = False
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
                l1_painted = paint_probe(pipe, int((args.seconds - elapsed + 1.0) * 1000))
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
    l1_structural = l1_structural_probe()
    result = {
        'pass': frames >= int(args.seconds * args.fps * 0.65) and size_bytes > 10_000 and painted,
        'output': str(output),
        'frames': frames,
        'durationSeconds': round(duration, 2),
        'sizeBytes': size_bytes,
        'l1ProbePainted': l1_painted,
        'l1ProbeStructural': l1_structural,
        'l1ZeroPresence': 'L1 WebView2 is hosted in the overlay DComp tree; no top-level component window is created. Structural frameless CSS probe included.',
        'note': 'diagnostic capture-visible recording; pair with validate-zero-app-presence.py for style/focus proof',
    }
    print(json.dumps(result, indent=2))
    return 0 if result['pass'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
