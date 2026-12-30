"""One-shot interactive final gaze validation through the live MCP runtime.

This is intentionally NOT part of the non-interactive acceptance suite: it is the
single human terminal pass requested only after every automated gate is green. It
uses the already-running MCP runtime and therefore tests the real end-to-end chain
(EyeTrax sidecar -> attention adapter -> MCP observe), without opening the camera a
second time.

The script paints one target at a time, asks the human to look at it, records every
observation to a JSONL log, and exits non-zero when mapping error, stability, or
sample count fails the gate.
"""
import argparse
import json
import math
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

URL = 'http://127.0.0.1:39271/mcp'
TARGET_ID = 'final-gaze-validation-target'
next_id = 1

def _json_excepthook(exc_type, exc, _tb):
    print(json.dumps({'pass': False, 'error': f'{exc_type.__name__}: {exc}'[:400]}), flush=True)
    raise SystemExit(1)
sys.excepthook = _json_excepthook


def enable_per_monitor_v2_dpi_awareness() -> None:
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


def screen_size():
    if sys.platform == 'win32':
        try:
            import ctypes
            return int(ctypes.windll.user32.GetSystemMetrics(0)), int(ctypes.windll.user32.GetSystemMetrics(1))
        except Exception:
            pass
    return 1920, 1080


def rpc(method, params=None, timeout=4):
    global next_id
    body = json.dumps({'jsonrpc': '2.0', 'id': next_id, 'method': method, 'params': params or {}}).encode()
    next_id += 1
    req = urllib.request.Request(
        URL,
        data=body,
        headers={'content-type': 'application/json', 'accept': 'application/json, text/event-stream'},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            text = res.read().decode()
    except urllib.error.HTTPError as err:
        text = err.read().decode()
    lines = [line[5:].strip() for line in text.splitlines() if line.startswith('data:')]
    payload = json.loads(lines[-1] if lines else text)
    if payload.get('error'):
        raise RuntimeError(payload['error'])
    return payload.get('result')


def tool(name, args, timeout=4):
    result = rpc('tools/call', {'name': name, 'arguments': args}, timeout)
    if isinstance(result, dict) and result.get('isError'):
        raise RuntimeError(result)
    return (result or {}).get('structuredContent', result)


def paint_target(x, y):
    return tool('inframe.paint', {'op': {
        'op': 'upsert',
        'id': TARGET_ID,
        'kind': 'glint',
        'content': '',
        'rect': {'x': int(x) - 28, 'y': int(y) - 28, 'width': 56, 'height': 56},
        'ttlMs': 15000,
        'zIndex': 30000,
        'style': {'accentRgb': [255, 235, 80]},
    }})


def remove_target():
    try:
        tool('inframe.paint', {'op': {'op': 'remove', 'id': TARGET_ID}})
    except Exception:
        pass


def target_points(width, height):
    return [
        ('center', width * 0.50, height * 0.50),
        ('left-mid', width * 0.20, height * 0.50),
        ('right-mid', width * 0.80, height * 0.50),
        ('top-center', width * 0.50, height * 0.20),
        ('bottom-center', width * 0.50, height * 0.80),
    ]


def percentile(values, fraction):
    if not values:
        return None
    ordered = sorted(values)
    index = min(len(ordered) - 1, max(0, math.ceil(len(ordered) * fraction) - 1))
    return ordered[index]


def summarize(target_name, tx, ty, samples):
    xs = [s['x'] for s in samples]
    ys = [s['y'] for s in samples]
    mx = sum(xs) / len(xs)
    my = sum(ys) / len(ys)
    radial = [math.hypot(s['x'] - mx, s['y'] - my) for s in samples]
    target_errors = [math.hypot(s['x'] - tx, s['y'] - ty) for s in samples]
    return {
        'target': target_name,
        'targetX': round(tx, 1),
        'targetY': round(ty, 1),
        'samples': len(samples),
        'meanX': round(mx, 1),
        'meanY': round(my, 1),
        'centroidErrorPx': round(math.hypot(mx - tx, my - ty), 1),
        'meanRadialErrorPx': round(sum(target_errors) / len(target_errors), 1),
        'p90RadialErrorPx': round(percentile(target_errors, 0.9), 1),
        'spreadPx': round(math.sqrt(sum(d * d for d in radial) / len(radial)), 1),
        'meanConfidence': round(sum(s['confidence'] for s in samples) / len(samples), 3),
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--settle-ms', type=int, default=1000)
    parser.add_argument('--collect-ms', type=int, default=1800)
    parser.add_argument('--poll-ms', type=int, default=90)
    parser.add_argument('--min-samples', type=int, default=8)
    # Error gates derive from the calibration CV gate (120px strict interior / 220px edge);
    # these five targets sit inside the calibration convex hull, so the maximum terminal
    # error is stricter than the edge extrapolation allowance. Spread gates mirror the
    # documented webcam uncertainty envelope (sigmaPx ~60–90px): a final model must at
    # least be stable inside that envelope before control-hit accuracy can be trusted.
    # Every value is overrideable for hardware-specific passes.
    parser.add_argument('--mean-error-gate-px', type=float, default=120.0)
    parser.add_argument('--max-error-gate-px', type=float, default=180.0)
    parser.add_argument('--mean-spread-gate-px', type=float, default=90.0)
    parser.add_argument('--max-spread-gate-px', type=float, default=120.0)
    parser.add_argument('--log', default=None, help='JSONL evidence log path')
    args = parser.parse_args()

    enable_per_monitor_v2_dpi_awareness()
    width, height = screen_size()
    log_path = Path(args.log) if args.log else Path.home() / '.inframe' / f'final-gaze-validation-{int(time.time())}.jsonl'
    log_path.parent.mkdir(parents=True, exist_ok=True)
    log = log_path.open('a', encoding='utf-8')

    def emit(obj):
        line = json.dumps(obj, ensure_ascii=False)
        print(line, flush=True)
        log.write(line + '\n')
        log.flush()

    emit({'type': 'status', 'state': 'instructions', 'message': '保持自然坐姿；只看黄色光点，不要移动鼠标。每个光点约3秒。'})
    rpc('initialize', {'protocolVersion': '2025-03-26', 'capabilities': {}, 'clientInfo': {'name': 'final-gaze-validation', 'version': '1'}})

    summaries = []
    failure = None
    try:
        for index, (name, tx, ty) in enumerate(target_points(width, height)):
            paint_target(tx, ty)
            emit({'type': 'target', 'index': index, 'target': name, 'x': round(tx, 1), 'y': round(ty, 1), 'state': 'look-here'})
            settle_until = time.monotonic() + args.settle_ms / 1000.0
            while time.monotonic() < settle_until:
                time.sleep(0.05)

            samples = []
            duplicate_samples = 0
            last_key = None
            collect_until = time.monotonic() + args.collect_ms / 1000.0
            while time.monotonic() < collect_until:
                try:
                    obs = tool('inframe.observe', {}, timeout=2.5)
                except Exception as exc:
                    emit({'type': 'warning', 'target': name, 'reason': 'observe-error', 'error': str(exc)[:200]})
                    time.sleep(args.poll_ms / 1000.0)
                    continue
                focus = obs.get('focus') or {}
                gaze = focus.get('gaze')
                if gaze:
                    sample = {
                        'observationTs': obs.get('ts'),
                        'x': float(gaze.get('x')),
                        'y': float(gaze.get('y')),
                        'confidence': float(gaze.get('confidence') or 0),
                        'dwellMs': float(gaze.get('dwellMs') or 0),
                    }
                    key = (sample['x'], sample['y'], sample['confidence'], sample['dwellMs'])
                    if key == last_key:
                        duplicate_samples += 1
                    else:
                        last_key = key
                        samples.append(sample)
                        emit({'type': 'sample', 'target': name, **sample})
                time.sleep(args.poll_ms / 1000.0)

            if samples:
                summary = summarize(name, tx, ty, samples)
                summary['duplicateSamplesSkipped'] = duplicate_samples
            else:
                summary = {'target': name, 'targetX': round(tx, 1), 'targetY': round(ty, 1), 'samples': 0}
            summaries.append(summary)
            emit({'type': 'target-summary', **summary})
    except Exception as exc:
        failure = str(exc)
    finally:
        remove_target()
        log.close()

    valid = [s for s in summaries if s.get('samples', 0) >= args.min_samples]
    errors = [s['centroidErrorPx'] for s in valid]
    spreads = [s['spreadPx'] for s in valid]
    checks = {
        'allFiveTargetsHaveEnoughSamples': len(valid) == 5,
        'meanCentroidErrorWithinGate': bool(errors) and sum(errors) / len(errors) <= args.mean_error_gate_px,
        'maxCentroidErrorWithinGate': bool(errors) and max(errors) <= args.max_error_gate_px,
        'meanSpreadWithinGate': bool(spreads) and sum(spreads) / len(spreads) <= args.mean_spread_gate_px,
        'maxSpreadWithinGate': bool(spreads) and max(spreads) <= args.max_spread_gate_px,
        'noHarnessError': failure is None,
    }
    result = {
        'pass': all(checks.values()),
        'checks': checks,
        'screen': {'width': width, 'height': height},
        'gates': {
            'minSamplesPerTarget': args.min_samples,
            'meanErrorPx': args.mean_error_gate_px,
            'maxErrorPx': args.max_error_gate_px,
            'meanSpreadPx': args.mean_spread_gate_px,
            'maxSpreadPx': args.max_spread_gate_px,
        },
        'aggregate': {
            'meanCentroidErrorPx': round(sum(errors) / len(errors), 1) if errors else None,
            'maxCentroidErrorPx': round(max(errors), 1) if errors else None,
            'meanSpreadPx': round(sum(spreads) / len(spreads), 1) if spreads else None,
            'maxSpreadPx': round(max(spreads), 1) if spreads else None,
        },
        'summaries': summaries,
        'harnessError': failure,
        'log': str(log_path),
    }
    print(json.dumps(result, ensure_ascii=False, indent=2), flush=True)
    with log_path.open('a', encoding='utf-8') as tail:
        tail.write(json.dumps({'type': 'final', **result}, ensure_ascii=False) + '\n')
    return 0 if result['pass'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
