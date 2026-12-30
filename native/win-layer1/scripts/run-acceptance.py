"""Newtype v2 acceptance orchestrator (Windows, run with py -3).

Runs every non-interactive validation script against a live daemon + MCP server and
writes a machine-readable report. Interactive cases (guided gaze calibration, physical
mouse/Esc preemption, microphone deictic) are listed separately for the human pass.

Prerequisites:
  - win-layer1 built at native/win-layer1/target/debug/win-layer1.exe
  - MCP server on http://127.0.0.1:39271/mcp
  - for visual-blending only: daemon started with NEWTYPE_OVERLAY_CAPTURE_VISIBLE=1

Usage: py -3 native/win-layer1/scripts/run-acceptance.py [--report path/to/acceptance-report.json]
"""
import json, os, re, subprocess, sys, time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
REPO_ROOT = Path(__file__).resolve().parents[3]
WORK_ROOT = Path(os.environ.get('NEWTYPE_WORK_ROOT', str(REPO_ROOT.parent)))
WORK_ROOT.mkdir(parents=True, exist_ok=True)
PYTHON = sys.executable or 'py'
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
from pipe_client import PipeClient

# --- Multi-agent mutex (self-enforcing) -----------------------------------------
# Several Devin sessions validate on this one Windows machine in parallel. Every
# interfering failure mode traced back to two orchestrators restarting the daemon
# and MCP out from under each other's runs — not to product defects. Because every
# agent runs THIS SAME SCRIPT, embedding the mutex here is the only coordination
# mechanism that cannot be bypassed by a messaging permission gap.
LOCK_PATH = WORK_ROOT / 'newtype-acceptance.lock'
LOCK_STALE_S = 15 * 60


def _lock_fresh() -> bool:
    try:
        return (time.time() - LOCK_PATH.stat().st_mtime) < LOCK_STALE_S
    except OSError:
        return False


# --- User-activity idle gate (hard red line) -------------------------------------
# The fixture windows and SetForegroundWindow/SetCursorPos probes in this suite steal
# focus and move the physical cursor BY DESIGN. Running them while the user is at the
# machine is forbidden. Every agent runs this same script, so the gate is enforced
# here structurally: refuse to start unless the user has been idle for 5 minutes.
# Override only for fully unattended machines: --ignore-user-presence.
import ctypes


def user_idle_ms() -> int:
    class LASTINPUTINFO(ctypes.Structure):
        _fields_ = [('cbSize', ctypes.c_uint), ('dwTime', ctypes.c_ulong)]
    lii = LASTINPUTINFO()
    lii.cbSize = ctypes.sizeof(LASTINPUTINFO)
    if not ctypes.windll.user32.GetLastInputInfo(ctypes.byref(lii)):
        return 0
    # GetTickCount wraps at 49.7 days; mask to 32 bits so idle time stays non-negative.
    return (ctypes.windll.kernel32.GetTickCount() - lii.dwTime) & 0xFFFFFFFF


def enforce_idle_gate(argv, threshold_ms: int = 5 * 60 * 1000) -> None:
    if '--ignore-user-presence' in argv or os.environ.get('NEWTYPE_ACCEPTANCE_UNATTENDED') == '1':
        return
    idle = user_idle_ms()
    if idle < threshold_ms:
        print(json.dumps({
            'error': 'user-active',
            'detail': f'user input seen {idle/1000:.0f}s ago; acceptance tests steal focus and move the cursor, so they only run after {threshold_ms//60000}min of idle. Retry later or pass --ignore-user-presence on unattended machines.',
        }))
        sys.exit(3)


def acquire_suite_lock(max_wait_s: float = 20 * 60) -> None:
    """Atomically take the suite lock with O_CREAT|O_EXCL.
    A stale lock (holder crashed without finally) is removed only after LOCK_STALE_S.
    The holder refreshes the lock mtime continuously while running."""
    deadline = time.time() + max_wait_s
    while True:
        try:
            fd = os.open(str(LOCK_PATH), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
            try:
                os.write(fd, str(os.getpid()).encode('ascii'))
            finally:
                os.close(fd)
            return
        except FileExistsError:
            if not _lock_fresh():
                try:
                    LOCK_PATH.unlink(missing_ok=True)
                except OSError:
                    pass
                continue
            if time.time() > deadline:
                raise TimeoutError('acceptance suite lock stayed busy; another orchestrator is running')
            print('[setup] another orchestrator holds the suite lock; waiting', flush=True)
            time.sleep(15)


def refresh_suite_lock() -> None:
    try:
        LOCK_PATH.write_text(str(os.getpid()))
    except OSError:
        pass


def release_suite_lock() -> None:
    try:
        LOCK_PATH.unlink(missing_ok=True)
    except OSError:
        pass

PY_SCRIPTS = [
    'validate-l1-host.py',                 # offline L1 host page contract + lazy vendor load
    'validate-eyetrax-quality-gate.py',   # #65 calibration quality gate fail-closed invariant
    'validate-anchor-region.py',          # #35 anchor follow/occlusion/minimize/restore
    'validate-foreground-switch.py',      # #35 Alt+Tab hide/restore within one frame
    'validate-adaptive-paint-mcp.py',     # #35 paper-adaptive style white/dark/sepia
    'validate-visual-blending.py',        # borderless background blending (needs capture-visible daemon)
    'validate-zero-app-presence.py',      # #67 zero shell chrome/taskbar/Alt+Tab/focus theft
    'record-zero-app-presence.py',        # #67 diagnostic capture-visible evidence video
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
    'eyetrax_calibrate.py --points 9  (only after all automated gates pass)',
    'validate-final-gaze-mcp.py  (single logged human terminal validation through live MCP)',
    'physical mouse-move/Esc preemption -> input.nack positive path',
    'microphone deictic: say "这里没看懂" while gazing at a paragraph/formula',
]

def settle_between_tests():
    try:
        # best-effort overlay clear through the bounded shared client; ignore all failures
        with PipeClient(connect_timeout=1.0) as pipe:
            try:
                pipe.request('layer1.paint', {'op': 'clear_all'}, timeout=1.0)
            except Exception:
                pass
    except Exception:
        pass
    time.sleep(1.2)

def run_once(cmd, timeout):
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

def run(cmd, timeout=120, settle=True):
    # Retry once after an extended cooldown when a test fails: consistent failure
    # means a real product regression, while pass-on-retry exposes suite interference
    # (shared desktop state, WGC/UIA scheduling contention) rather than a defect.
    if settle:
        settle_between_tests()
    first = run_once(cmd, timeout)
    if first['pass']:
        return first
    time.sleep(2.5)
    second = run_once(cmd, timeout)
    if second['pass']:
        second['interference_retry'] = True
        second['first_output_tail'] = first['output_tail']
        return second
    second['first_output_tail'] = first['output_tail']
    return second

def popen_detached(args, **kwargs):
    """Spawn a validation helper outside the orchestrator lifetime when Windows permits it.
    CREATE_BREAKAWAY_FROM_JOB is denied with WinError 5 both outside eligible jobs and in
    jobs without the breakaway limit; that must not make the entire acceptance harness
    unrunnable, so fall back to a normal hidden detached child."""
    base_flags = getattr(subprocess, 'CREATE_NO_WINDOW', 0)
    breakaway = getattr(subprocess, 'CREATE_BREAKAWAY_FROM_JOB', 0x01000000)
    try:
        return subprocess.Popen(args, creationflags=base_flags | breakaway, **kwargs)
    except PermissionError:
        print('[setup] CREATE_BREAKAWAY_FROM_JOB denied; using normal detached spawn', flush=True)
        return subprocess.Popen(args, creationflags=base_flags, **kwargs)


def ensure_capture_visible_daemon():
    """Restart the daemon with NEWTYPE_OVERLAY_CAPTURE_VISIBLE=1 so pixel-based
    validations can see the overlay (production startup omits the variable and keeps
    WDA_EXCLUDEFROMCAPTURE). Waits for the pipe before returning."""
    subprocess.run(['taskkill', '/F', '/IM', 'win-layer1.exe'], capture_output=True)
    time.sleep(1.0)
    env = dict(os.environ)
    env['NEWTYPE_OVERLAY_CAPTURE_VISIBLE'] = '1'
    exe = REPO_ROOT / 'native' / 'win-layer1' / 'target' / 'debug' / 'win-layer1.exe'
    with open(WORK_ROOT / 'win-layer1-daemon.log', 'ab') as log:
        popen_detached([str(exe)], env=env, stdout=log, stderr=log)
    deadline = time.time() + 25
    while time.time() < deadline:
        try:
            with PipeClient(connect_timeout=0.5):
                return True
        except Exception:
            time.sleep(0.5)
    return False

def main():
    # Hard red line: never start focus/cursor-stealing probes while the user is active.
    enforce_idle_gate(sys.argv)
    report_path = Path(sys.argv[sys.argv.index('--report') + 1]) if '--report' in sys.argv else WORK_ROOT / 'newtype-acceptance-report.json'
    acquire_suite_lock()
    try:
        return _run_suite(report_path)
    finally:
        release_suite_lock()


def _run_suite(report_path: Path):
    results = {}
    if '--no-daemon-restart' not in sys.argv:
        print('[setup] restarting daemon with NEWTYPE_OVERLAY_CAPTURE_VISIBLE=1', flush=True)
        if not ensure_capture_visible_daemon():
            print('[setup] WARNING: daemon pipe did not come up in time', flush=True)
        # MCP holds a pipe handle to the daemon; after a daemon restart the MCP must
        # restart too or every MCP-mediated validation fails on a dead handle.
        print('[setup] restarting MCP server', flush=True)
        subprocess.run(['powershell', '-NoProfile', '-Command',
                        "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'layer1-mcp' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"],
                       capture_output=True)
        time.sleep(1.0)
        with open(WORK_ROOT / 'newtype-mcp.log', 'ab') as mcp_log:
            popen_detached(['node', str(REPO_ROOT / 'runtime' / 'dist' / 'src' / 'layer1-mcp-main.js')],
                           cwd=str(REPO_ROOT / 'runtime'),
                           stdout=mcp_log, stderr=mcp_log)
        import urllib.request
        deadline = time.time() + 20
        while time.time() < deadline:
            try:
                urllib.request.urlopen('http://127.0.0.1:39271/mcp', timeout=1)
                break
            except Exception as err:
                if 'HTTP Error' in str(err):
                    break  # any HTTP response means the server is listening
                time.sleep(0.5)
        time.sleep(2.0)
    for name in PY_SCRIPTS:
        print(f'[run] {name}', flush=True)
        refresh_suite_lock()
        try:
            results[name] = run([PYTHON, str(ROOT / name)])
        except Exception as err:
            results[name] = {'ok': False, 'pass': False, 'error': str(err)[:300]}
    # Scroll-follow needs a live scrollable host window with a real UIA ScrollPattern.
    # The native win32 EDIT fixture is zero-intrusion and writes its hwnd file itself;
    # the legacy WPF fixture stays in the normal z-order band and does not expose the
    # EDIT control this validator drives through EM_LINESCROLL.
    print('[run] validate-scroll-follow.py', flush=True)
    hwnd_file = WORK_ROOT / 'scroll-host-hwnd.txt'
    try:
        hwnd_file.unlink(missing_ok=True)
    except Exception:
        pass
    fixture_env = dict(os.environ)
    fixture_env['NEWTYPE_SCROLL_HWND_FILE'] = str(hwnd_file)
    fixture = subprocess.Popen(
        [PYTHON, str(ROOT / 'scroll-host-fixture.py')],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        env=fixture_env,
        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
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
    # JSON evidence must remain machine-readable off Windows too; cp936 is the locale
    # default on the validation host and would otherwise make the report invalid UTF-8.
    report_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding='utf-8')
    print(json.dumps({'pass': report['pass'], 'passed': len(passed), 'failed': failed, 'report': str(report_path)}, indent=2))
    return 0 if report['pass'] else 1

if __name__ == '__main__':
    raise SystemExit(main())
