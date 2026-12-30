#!/usr/bin/env python3
"""Live inframe.act zero-focus / zero-mouse-steal automated harness (#323 P1).

Runs real inframe.act UIA-first actions against a temporary WS_EX_NOACTIVATE
Win32 checkbox/edit fixture (never WeChat and never a user application). It
verifies the target state actually changes while a 2ms sampler observes:
  * zero foreground-HWND changes (focus steals == 0), and
  * zero cursor displacement (max drift == 0 px).

Safety gates:
  * refuses to run without an interactive desktop session (JSON skipped=true, exit 2);
  * requires the user to be idle (GetLastInputInfo; default 300000ms; exit 3 otherwise);
  * with --manage-stack it only starts when NO win-layer1/pipe exists, launches the
    fresh Release executable and compiled MCP entry with test-only full_access
    (isolated temp data dir; no user settings mutated), and cleans both on exit;
  * never kills an existing user daemon or touches any real application.

Usage (managed fresh stack):
  python native/win-layer1/scripts/validate-act-zero-steal.py --manage-stack
Usage (already running MCP endpoint + daemon):
  python native/win-layer1/scripts/validate-act-zero-steal.py --url http://127.0.0.1:39271/mcp
"""
from __future__ import annotations

import argparse
import ctypes
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from ctypes import wintypes

import win32api
import win32con
import win32gui

SCRIPTS = os.path.dirname(os.path.abspath(__file__))
if SCRIPTS not in sys.path:
    sys.path.insert(0, SCRIPTS)
from pipe_client import PipeClient  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
RELEASE_EXE = os.path.join(ROOT, 'native', 'win-layer1', 'target', 'release', 'win-layer1.exe')
MCP_ENTRY = os.path.join(ROOT, 'runtime', 'dist', 'src', 'layer1-mcp-main.js')
CREATE_NO_WINDOW = 0x08000000


def json_excepthook(exc_type, exc, _tb):
    print(json.dumps({'pass': False, 'error': f'{exc_type.__name__}: {exc}'[:500]}, ensure_ascii=False), flush=True)
    raise SystemExit(1)


sys.excepthook = json_excepthook

class _POINT(ctypes.Structure):
    _fields_ = [('x', wintypes.LONG), ('y', wintypes.LONG)]


class _LASTINPUTINFO(ctypes.Structure):
    _fields_ = [('cbSize', wintypes.UINT), ('dwTime', wintypes.DWORD)]


try:
    ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
except Exception:
    pass

USER32 = ctypes.WinDLL('user32', use_last_error=True)
KERNEL32 = ctypes.WinDLL('kernel32', use_last_error=True)
USER32.GetForegroundWindow.restype = wintypes.HWND
USER32.OpenInputDesktop.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
USER32.OpenInputDesktop.restype = wintypes.HANDLE
USER32.CloseDesktop.argtypes = [wintypes.HANDLE]
USER32.CloseDesktop.restype = wintypes.BOOL
KERNEL32.GetTickCount.restype = wintypes.DWORD


def snapshot():
    hwnd = int(USER32.GetForegroundWindow() or 0)
    point = _POINT()
    if not USER32.GetCursorPos(ctypes.byref(point)):
        raise RuntimeError('GetCursorPos failed')
    return hwnd, (int(point.x), int(point.y))


def interactive_desktop_available() -> tuple[bool, str]:
    if sys.platform != 'win32':
        return False, 'not Windows; GetForegroundWindow/GetCursorPos unavailable'
    desktop = USER32.OpenInputDesktop(0, False, 0x0001)  # DESKTOP_READOBJECTS
    if not desktop:
        return False, f'OpenInputDesktop failed (win32={ctypes.get_last_error()}); no interactive input desktop'
    USER32.CloseDesktop(desktop)
    if int(USER32.GetForegroundWindow() or 0) == 0:
        return False, 'GetForegroundWindow returned null; no interactive desktop'
    try:
        snapshot()
    except Exception as exc:
        return False, str(exc)
    return True, 'interactive desktop available'


def user_idle_ms() -> int:
    info = _LASTINPUTINFO()
    info.cbSize = ctypes.sizeof(_LASTINPUTINFO)
    if not USER32.GetLastInputInfo(ctypes.byref(info)):
        return 0
    return (int(KERNEL32.GetTickCount()) - int(info.dwTime)) & 0xFFFFFFFF


def win_layer1_pids() -> list[int]:
    out = subprocess.check_output(['tasklist', '/FI', 'IMAGENAME eq win-layer1.exe', '/FO', 'CSV', '/NH'], creationflags=CREATE_NO_WINDOW, text=True, errors='replace')
    pids: list[int] = []
    for line in out.splitlines():
        if 'win-layer1.exe' not in line.lower():
            continue
        fields = [part.strip().strip('"') for part in line.split(',')]
        if len(fields) >= 2 and fields[1].isdigit():
            pids.append(int(fields[1]))
    return pids


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(('127.0.0.1', 0))
        return int(sock.getsockname()[1])


class McpHttp:
    def __init__(self, url: str):
        self.url = url
        self.next_id = 1

    def rpc(self, method: str, params=None, timeout=15):
        ident = self.next_id; self.next_id += 1
        body = json.dumps({'jsonrpc': '2.0', 'id': ident, 'method': method, 'params': params or {}}).encode()
        request = urllib.request.Request(self.url, data=body, headers={'content-type': 'application/json', 'accept': 'application/json, text/event-stream'})
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                text = response.read().decode()
        except urllib.error.HTTPError as error:
            text = error.read().decode()
        lines = [line[5:].strip() for line in text.splitlines() if line.startswith('data:')]
        payload = json.loads(lines[-1] if lines else text)
        if payload.get('error'):
            raise RuntimeError(payload['error'])
        return payload.get('result')

    def initialize(self):
        return self.rpc('initialize', {'protocolVersion': '2025-03-26', 'capabilities': {}, 'clientInfo': {'name': 'act-zero-steal-validation', 'version': '1'}})

    def tool(self, name: str, arguments: dict, timeout=15) -> dict:
        result = self.rpc('tools/call', {'name': name, 'arguments': arguments}, timeout)
        if isinstance(result, dict) and result.get('isError'):
            raise RuntimeError(json.dumps(result, ensure_ascii=False)[:4000])
        return (result or {}).get('structuredContent', result) or {}


class NativeNoActivateFixture(threading.Thread):
    """Pure Win32 WS_EX_NOACTIVATE topmost popup + checkbox/edit controls.
    It never deiconifies a Tk window (which can activate during map) and owns a
    dedicated message-pump thread so standard-control UIA patterns can execute."""
    def __init__(self, title: str):
        super().__init__(name='zero-steal-fixture', daemon=True)
        self.title = title
        self.ready = threading.Event()
        self.stop_event = threading.Event()
        self.hwnd = 0; self.button = 0; self.edit = 0
        self.cls = ''; self.error = None; self.hinst = 0
        self.start()
        if not self.ready.wait(8):
            raise RuntimeError('no-activate fixture did not become ready')
        if self.error is not None:
            raise RuntimeError(f'no-activate fixture failed: {self.error}')

    def wndproc(self, hwnd, msg, wparam, lparam):
        if msg == win32con.WM_CLOSE:
            win32gui.DestroyWindow(hwnd)
            return 0
        return win32gui.DefWindowProc(hwnd, msg, wparam, lparam)

    def run(self):
        try:
            self.hinst = win32api.GetModuleHandle(None)
            self.cls = 'InframeZeroStealFixture' + str(time.time_ns())
            wc = win32gui.WNDCLASS(); wc.lpszClassName = self.cls; wc.hInstance = self.hinst
            wc.lpfnWndProc = self.wndproc; wc.hCursor = win32gui.LoadCursor(0, win32con.IDC_ARROW)
            win32gui.RegisterClass(wc)
            self.hwnd = win32gui.CreateWindowEx(
                win32con.WS_EX_NOACTIVATE | win32con.WS_EX_TOOLWINDOW | win32con.WS_EX_TOPMOST,
                self.cls, self.title, win32con.WS_POPUP, 700, 360, 520, 320, 0, 0, self.hinst, None)
            if not self.hwnd: raise RuntimeError('CreateWindowEx returned null')
            self.button = win32gui.CreateWindow('BUTTON', 'zero-steal-checkbox', win32con.WS_CHILD | win32con.WS_VISIBLE | win32con.BS_AUTOCHECKBOX, 30, 30, 260, 42, self.hwnd, 1001, 0, None)
            self.edit = win32gui.CreateWindow('EDIT', '', win32con.WS_CHILD | win32con.WS_VISIBLE | win32con.ES_AUTOHSCROLL, 30, 95, 320, 32, self.hwnd, 1002, 0, None)
            if not self.button or not self.edit: raise RuntimeError('native child control creation failed')
            win32gui.ShowWindow(self.hwnd, win32con.SW_SHOWNOACTIVATE)
        except BaseException as exc:
            self.error = f'{type(exc).__name__}: {exc}'
        finally:
            self.ready.set()
        while not self.stop_event.is_set() and self.error is None:
            try: win32gui.PumpWaitingMessages()
            except Exception as exc: self.error = f'{type(exc).__name__}: {exc}'; break
            time.sleep(0.001)
        if self.hwnd:
            try: win32gui.DestroyWindow(self.hwnd)
            except Exception: pass
        if self.cls:
            try: win32gui.UnregisterClass(self.cls, self.hinst)
            except Exception: pass

    def close(self):
        if self.is_alive():
            if self.hwnd:
                try: win32gui.PostMessage(self.hwnd, win32con.WM_CLOSE, 0, 0)
                except Exception: pass
            self.stop_event.set()
            self.join(timeout=2)

class Sampler(threading.Thread):
    def __init__(self, baseline):
        super().__init__(name='zero-steal-sampler', daemon=True)
        self.baseline = baseline
        self.stop_flag = threading.Event()
        self.lock = threading.Lock()
        self.samples = 0
        self.foreground_changes = []
        self.cursor_changes = []
        self.max_drift = 0
        self.last = baseline

    def run(self):
        while not self.stop_flag.is_set():
            try:
                current = snapshot()
            except Exception:
                continue
            with self.lock:
                self.samples += 1
                if current[0] != self.baseline[0]:
                    self.foreground_changes.append({'t': time.time(), 'from': self.baseline[0], 'to': current[0]})
                dx = abs(current[1][0] - self.baseline[1][0])
                dy = abs(current[1][1] - self.baseline[1][1])
                drift = max(dx, dy)
                if drift > 0:
                    self.max_drift = max(self.max_drift, drift)
                    self.cursor_changes.append({'t': time.time(), 'from': self.baseline[1], 'to': current[1]})
            time.sleep(0.002)

    def stop(self):
        self.stop_flag.set()
        self.join(timeout=1.0)
        with self.lock:
            return {
                'samples': self.samples,
                'foregroundChanges': self.foreground_changes[:20],
                'cursorChanges': self.cursor_changes[:20],
                'maxCursorDriftPx': self.max_drift,
            }


def start_managed_stack(args):
    existing = win_layer1_pids()
    if existing:
        raise RuntimeError(f'pre-existing win-layer1.exe pid(s) {existing}; refusing to collide with them')
    try:
        with PipeClient(connect_timeout=0.3):
            raise RuntimeError('pre-existing inframe-layer1-v2 pipe; refusing to take it over')
    except Exception as exc:
        if 'pre-existing' in str(exc):
            raise
    exe = os.path.abspath(args.exe)
    mcp_entry = os.path.abspath(args.mcp_entry)
    if not os.path.isfile(exe):
        raise RuntimeError(f'release executable missing: {exe}')
    if not os.path.isfile(mcp_entry):
        raise RuntimeError(f'compiled MCP entry missing: {mcp_entry} (build runtime first)')
    env = os.environ.copy(); env['RUST_LOG'] = 'warn'
    daemon = subprocess.Popen([exe], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env, creationflags=CREATE_NO_WINDOW)
    pipe = None
    mcp = None; mcp_log = os.path.join(tempfile.gettempdir(), f'inframe-act-zero-steal-mcp-{os.getpid()}.log')
    data_dir = tempfile.mkdtemp(prefix='inframe-act-zero-steal-data-')
    stack = {'daemon': daemon, 'pipe': None, 'mcp': None, 'dataDir': data_dir, 'mcpLogPath': mcp_log}
    try:
        pipe = PipeClient(connect_timeout=12)
        stack['pipe'] = pipe
        pipe.rpc('layer1.ai.status', {}, timeout=8)
        port = free_port()
        mcp_env = os.environ.copy(); mcp_env['INFRAME_DATA_DIR'] = data_dir
        with open(mcp_log, 'wb') as log_file:
            mcp = subprocess.Popen(['node', mcp_entry, '--port', str(port), '--permission-mode', 'full_access'], cwd=os.path.dirname(os.path.dirname(os.path.dirname(mcp_entry))), env=mcp_env, stdout=log_file, stderr=log_file, creationflags=CREATE_NO_WINDOW)
        stack['mcp'] = mcp
        deadline = time.time() + 25
        last_error = None
        while time.time() < deadline:
            try:
                with socket.create_connection(('127.0.0.1', port), timeout=0.4):
                    break
            except OSError as exc:
                last_error = exc
                if mcp.poll() is not None:
                    raise RuntimeError(f'MCP entry exited early with {mcp.returncode}; see {mcp_log}')
                time.sleep(0.25)
        else:
            raise RuntimeError(f'MCP port {port} did not open: {last_error}')
        stack['url'] = f'http://127.0.0.1:{port}/mcp'
        stack['mcpPort'] = port
        return stack
    except Exception:
        cleanup_managed_stack(stack)
        raise


def cleanup_managed_stack(stack):
    result = {'daemonExited': None, 'mcpExited': None}
    pipe = stack.get('pipe')
    daemon = stack.get('daemon')
    mcp = stack.get('mcp')
    if pipe is not None:
        try:
            pipe.rpc('layer1.shutdown', {}, timeout=8)
        except Exception:
            pass
        try:
            pipe.close()
        except Exception:
            pass
    if daemon is not None:
        try:
            daemon.wait(timeout=15)
            result['daemonExited'] = daemon.poll() is not None
        except Exception:
            try:
                daemon.kill(); daemon.wait(timeout=8)
            except Exception:
                pass
            result['daemonExited'] = daemon.poll() is not None
            result['forcedDaemonKill'] = True
    if mcp is not None:
        try:
            mcp.terminate(); mcp.wait(timeout=5)
        except Exception:
            try: mcp.kill()
            except Exception: pass
        result['mcpExited'] = mcp.poll() is not None
    time.sleep(0.4)
    result['lingeringWinLayer1Pids'] = win_layer1_pids()
    data_dir = stack.get('dataDir')
    if data_dir:
        try:
            import shutil; shutil.rmtree(data_dir, ignore_errors=True)
        except Exception:
            pass
    cleanup_ok = bool(result.get('daemonExited')) and bool(result.get('mcpExited')) and not result['lingeringWinLayer1Pids'] and not result.get('forcedDaemonKill')
    result['pass'] = cleanup_ok
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description='inframe.act zero-focus/zero-cursor live harness')
    parser.add_argument('--url', default='http://127.0.0.1:39271/mcp')
    parser.add_argument('--manage-stack', action='store_true', help='start fresh Release daemon + MCP and clean both after the test')
    parser.add_argument('--exe', default=RELEASE_EXE)
    parser.add_argument('--mcp-entry', default=MCP_ENTRY)
    parser.add_argument('--min-idle-ms', type=int, default=300000)
    args = parser.parse_args()

    report = {'pass': False, 'interactiveDesktop': False}
    available, why = interactive_desktop_available()
    report['interactiveDesktop'] = available
    if not available:
        report.update({'pass': False, 'skipped': True, 'skipKind': 'NO_INTERACTIVE_DESKTOP', 'reason': why})
        print(json.dumps(report, indent=2), flush=True)
        return 2
    idle = user_idle_ms()
    report['userIdleMs'] = idle
    if idle < args.min_idle_ms:
        report.update({'pass': False, 'skipped': True, 'skipKind': 'USER_ACTIVE', 'reason': f'user idle {idle}ms < required {args.min_idle_ms}ms'})
        print(json.dumps(report, indent=2), flush=True)
        return 3

    stack = None; fixture = None; sampler = None
    try:
        if args.manage_stack:
            stack = start_managed_stack(args)
            report['managedStack'] = {'exe': args.exe, 'mcpPort': stack['mcpPort']}
            url = stack['url']
        else:
            url = args.url
        api = McpHttp(url)
        api.initialize()
        report['mcpUrl'] = url

        before_fixture = snapshot()
        title = f'inframe-act-zero-steal-{time.time_ns()}'
        fixture = NativeNoActivateFixture(title)
        time.sleep(0.25)
        root_hwnd = int(fixture.hwnd); button = int(fixture.button); edit = int(fixture.edit)
        bx, by = win32gui.ClientToScreen(button, (130, 21))
        ex, ey = win32gui.ClientToScreen(edit, (40, 16))
        hit_button = int(win32gui.WindowFromPoint((bx, by)))
        hit_edit = int(win32gui.WindowFromPoint((ex, ey)))
        after_fixture = snapshot()
        report['fixture'] = {'rootHwnd': root_hwnd, 'button': button, 'edit': edit, 'buttonCenter': [bx, by], 'editPoint': [ex, ey], 'buttonHit': hit_button, 'editHit': hit_edit, 'before': before_fixture, 'after': after_fixture, 'exStyleNoActivate': bool(win32gui.GetWindowLong(root_hwnd, win32con.GWL_EXSTYLE) & win32con.WS_EX_NOACTIVATE)}
        if hit_button != button or hit_edit != edit:
            raise RuntimeError(f'fixture controls are not at the hit-test points (button={hit_button}, edit={hit_edit})')
        if after_fixture != before_fixture:
            raise RuntimeError(f'no-activate fixture creation changed foreground/cursor: {before_fixture} -> {after_fixture}')

        def run_act(action):
            return api.tool('inframe.act', {'action': action}) or {}

        sampler = Sampler(before_fixture); sampler.start()
        nonce = time.time_ns()
        click_action = {'id': f'act-zero-click-{nonce}', 'kind': 'pointer.click', 'summary': 'zero-steal UIA checkbox toggle on no-activate fixture', 'irreversible': False, 'targetKind': 'button', 'payload': {'x': bx, 'y': by, 'button': 'left', 'targetHwnd': int(button)}}
        click_result = run_act(click_action)
        time.sleep(0.25)
        checkbox_after = int(win32gui.SendMessage(button, win32con.BM_GETCHECK, 0, 0))
        # keyboard.text requires its target to own foreground (deliberate fail-closed guard), so it is not a background lane on a never-activated fixture. The zero-focus proof is the UIA-first pointer.click TogglePattern path above.
        sampler_stats = sampler.stop(); sampler = None
        final_snapshot = snapshot()
        checks = {
            'clickActionOk': bool(click_result.get('ok')),
            'checkboxToggled': checkbox_after == 1,
            'foregroundNeverChanged': not sampler_stats['foregroundChanges'] and final_snapshot[0] == before_fixture[0],
            'cursorNeverMoved': sampler_stats['maxCursorDriftPx'] == 0 and final_snapshot[1] == before_fixture[1],
        }
        report.update({'pass': all(checks.values()), 'checks': checks, 'clickResult': click_result, 'checkboxAfter': checkbox_after, 'sampler': sampler_stats, 'finalSnapshot': final_snapshot})
    except BaseException as exc:
        report['error'] = f'{type(exc).__name__}: {exc}'
    finally:
        if sampler is not None:
            report['samplerOnExit'] = sampler.stop()
        if fixture is not None:
            fixture.close()
        if stack is not None:
            report['cleanup'] = cleanup_managed_stack(stack)
            if not report['cleanup'].get('pass'):
                report['pass'] = False
                report['checks'] = {**(report.get('checks') or {}), 'cleanup': False}

    print(json.dumps(report, indent=2, ensure_ascii=False), flush=True)
    return 0 if report.get('pass') else 1


if __name__ == '__main__':
    raise SystemExit(main())
