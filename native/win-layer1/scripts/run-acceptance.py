"""Inframe v2 acceptance orchestrator (Windows, run with py -3).

Runs every non-interactive validation script against a live daemon + MCP server and
writes a machine-readable report. Interactive cases (guided gaze calibration, physical
mouse/Esc preemption, microphone deictic) are listed separately for the human pass.

Prerequisites:
  - daemon running:  /d/projects/start-win-layer1-ai.sh
  - MCP server on http://127.0.0.1:39271/mcp
  - for visual-blending only: daemon started with INFRAME_OVERLAY_CAPTURE_VISIBLE=1

Usage: py -3 native/win-layer1/scripts/run-acceptance.py [--report D:/projects/acceptance-report.json]
"""
import json, re, subprocess, sys, time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
PYTHON = sys.executable or 'py'

PY_SCRIPTS = [
    'validate-anchor-region.py',          # #35 anchor follow/occlusion/minimize/restore
    'validate-foreground-switch.py',      # #35 Alt+Tab hide/restore within one frame
    'validate-adaptive-paint-mcp.py',     # #35 paper-adaptive style white/dark/sepia
    'validate-visual-blending.py',        # borderless background blending (needs capture-visible daemon)
    'validate-spatial-editing-mcp.py',    # #35 three stateful spatial edit rounds
    'validate-semantic-portal-mcp.py',    # #37 semantic portal mount
    'validate-auto-reopen-restore-mcp.py',# #37 Spatial LayerFS reopen restore <100ms
    'validate-spatial-restore-mcp.py',    # #37 branch rewind without damaging commits
    'validate-target-nack.py',            # #40 input.nack target invalidation
    'validate-latency-trace-mcp.py',      # #40 capture_qpc_ms + 5-phase trace
]
JS_SCRIPTS = [
    'validate-shared-memory.mjs',         # #37 zero-copy shared memory descriptors
    'bench-ipc.mjs',                      # IPC/UIA/streaming paint latency bench
]
INTERACTIVE = [
    'guided-gaze-calibration.py  (needs a human looking at 5 calibration points)',
    'physical mouse-move/Esc preemption -> input.nack positive path',
    'microphone deictic: say "这里没看懂" while gazing at a paragraph/formula',
]

def run(cmd, timeout=120):
    started = time.time()
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    out = (proc.stdout or '').strip()
    parsed = None
    try:
        parsed = json.loads(out[out.index('{'):]) if '{' in out else None
    except Exception:
        parsed = None
    return {
        'ok': proc.returncode == 0,
        'ms': round((time.time() - started) * 1000, 1),
        'pass': parsed.get('pass') if isinstance(parsed, dict) and 'pass' in parsed else proc.returncode == 0,
        'output_tail': (out + '\n' + (proc.stderr or '')).strip()[-600:],
    }

def main():
    report_path = Path(sys.argv[sys.argv.index('--report') + 1]) if '--report' in sys.argv else Path('D:/projects/inframe-acceptance-report.json')
    results = {}
    for name in PY_SCRIPTS:
        print(f'[run] {name}', flush=True)
        try:
            results[name] = run([PYTHON, str(ROOT / name)])
        except Exception as err:
            results[name] = {'ok': False, 'pass': False, 'error': str(err)[:300]}
    # Scroll-follow needs a live scrollable host window with a real UIA ScrollPattern;
    # spawn the WPF fixture, read its hwnd file, validate, then close the fixture.
    print('[run] validate-scroll-follow.py', flush=True)
    hwnd_file = Path('D:/projects/scroll-host-hwnd.txt')
    try:
        hwnd_file.unlink(missing_ok=True)
    except Exception:
        pass
    fixture = subprocess.Popen(
        ['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', str(ROOT / 'scroll-host-fixture.ps1')],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    try:
        hwnd = None
        deadline = time.time() + 10
        while time.time() < deadline:
            try:
                hwnd = hwnd_file.read_text().strip() or None
            except Exception:
                hwnd = None
            if hwnd:
                break
            time.sleep(0.25)
        if hwnd:
            try:
                results['validate-scroll-follow.py'] = run([PYTHON, str(ROOT / 'validate-scroll-follow.py'), '--hwnd', hwnd])
            except Exception as err:
                results['validate-scroll-follow.py'] = {'ok': False, 'pass': False, 'error': str(err)[:300]}
        else:
            results['validate-scroll-follow.py'] = {'ok': False, 'pass': False, 'error': 'scroll host fixture did not report an hwnd'}
    finally:
        fixture.kill()
    for name in JS_SCRIPTS:
        print(f'[run] {name}', flush=True)
        try:
            results[name] = run(['node', str(ROOT / name)])
        except Exception as err:
            results[name] = {'ok': False, 'pass': False, 'error': str(err)[:300]}
    passed = [k for k, v in results.items() if v.get('pass')]
    failed = [k for k, v in results.items() if not v.get('pass')]
    report = {
        'pass': len(failed) == 0,
        'passed': passed,
        'failed': failed,
        'results': results,
        'interactive_pending': INTERACTIVE,
        'ts': time.time(),
    }
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text(json.dumps(report, indent=2, ensure_ascii=False))
    print(json.dumps({'pass': report['pass'], 'passed': len(passed), 'failed': failed, 'report': str(report_path)}, indent=2))
    return 0 if report['pass'] else 1

if __name__ == '__main__':
    raise SystemExit(main())
