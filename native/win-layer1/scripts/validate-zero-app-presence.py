"""Validate issue #67's zero-app-presence red line against the live Windows desktop.

This is intentionally independent of pixels: it proves the Inframe overlay is a borderless
click-through popup with no shell chrome, no taskbar/Alt+Tab exposure, and no foreground
focus theft, and it fails if Inframe-owned helper processes create console/OpenCV/cmd-like
visible windows while paint traffic is active.

Run with the daemon and MCP already up (the acceptance orchestrator does this):
  py -3 native/win-layer1/scripts/validate-zero-app-presence.py
"""
import json
import time

import win32con
import win32file
import win32gui
import win32process

PIPE = r'\\.\pipe\inframe-layer1-v2'
OVERLAY_CLASS = 'inframe.layer1.overlay'

WS_POPUP = 0x80000000
WS_BORDER = 0x00800000
WS_DLGFRAME = 0x00400000
WS_CAPTION = 0x00C00000
WS_THICKFRAME = 0x00040000
WS_EX_TOPMOST = 0x00000008
WS_EX_TRANSPARENT = 0x00000020
WS_EX_LAYERED = 0x00080000
WS_EX_NOREDIRECTIONBITMAP = 0x00200000
WS_EX_TOOLWINDOW = 0x00000080
WS_EX_APPWINDOW = 0x00040000
WS_EX_NOACTIVATE = 0x08000000

SHELL_CHROME_BITS = WS_BORDER | WS_DLGFRAME | WS_CAPTION | WS_THICKFRAME
REQUIRED_OVERLAY_EX = WS_EX_TOPMOST | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE
# OpenCV/HighGUI windows are forbidden whenever they exist: calibration must never open
# one. Console/terminal markers are only meaningful for windows newly created during the
# probe — a developer machine may legitimately already have a terminal open.
FORBIDDEN_WINDOW_MARKERS = (
    'opencv',
    'highgui',
)
NEW_SHELL_WINDOW_MARKERS = (
    'consolewindowclass',
    'opencv',
    'highgui',
    'cascadia_hosting_window_class',
    'pseudoconsole',
)


def unsigned(value: int) -> int:
    return int(value) & 0xFFFFFFFF


def process_cmdlines() -> dict:
    """Best-effort Win32_Process command-line map. WMI is present on every supported
    Windows host, but this remains advisory: process names/window classes still work if
    WMI is unavailable in a locked-down environment."""
    try:
        import win32com.client  # type: ignore

        wmi = win32com.client.GetObject('winmgmts:')
        result = {}
        for proc in wmi.InstancesOf('Win32_Process'):
            try:
                result[int(proc.ProcessId)] = {
                    'name': str(proc.Name or ''),
                    'cmdline': str(proc.CommandLine or ''),
                    'exe': str(proc.ExecutablePath or ''),
                }
            except Exception:
                continue
        return result
    except Exception:
        return {}


def is_inframe_process(info: dict) -> bool:
    haystack = f"{info.get('name', '')}\n{info.get('cmdline', '')}\n{info.get('exe', '')}".lower()
    return any(marker in haystack for marker in (
        'win-layer1.exe',
        'layer1-mcp',
        'eyetrax_sidecar',
        'eyetrax_calibrate',
        'inframe-integrated',
        '\\inframe\\',
    ))


def enum_visible_windows(processes: dict) -> list:
    windows = []

    def callback(hwnd, _extra):
        if not win32gui.IsWindowVisible(hwnd):
            return True
        try:
            _tid, pid = win32process.GetWindowThreadProcessId(hwnd)
            style = unsigned(win32gui.GetWindowLong(hwnd, win32con.GWL_STYLE))
            exstyle = unsigned(win32gui.GetWindowLong(hwnd, win32con.GWL_EXSTYLE))
            title = win32gui.GetWindowText(hwnd)
            class_name = win32gui.GetClassName(hwnd)
        except Exception:
            return True
        proc = processes.get(pid, {})
        windows.append({
            'hwnd': int(hwnd),
            'pid': int(pid),
            'title': title,
            'className': class_name,
            'style': style,
            'exStyle': exstyle,
            'processName': proc.get('name', ''),
            'inframeOwned': is_inframe_process(proc),
        })
        return True

    win32gui.EnumWindows(callback, None)
    return windows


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


def window_public_shape(window: dict) -> dict:
    return {
        'hwnd': window['hwnd'],
        'pid': window['pid'],
        'title': window['title'][:120],
        'className': window['className'],
        'processName': window['processName'],
        'style': hex(window['style']),
        'exStyle': hex(window['exStyle']),
    }


def main() -> int:
    pipe = Pipe()
    evidence = {}
    try:
        processes = process_cmdlines()
        before = enum_visible_windows(processes)
        before_hwnds = {w['hwnd'] for w in before}
        foreground_before = int(win32gui.GetForegroundWindow())

        pipe.rpc('layer1.paint', {'op': 'clear_all'})
        pipe.rpc('layer1.paint', {
            'op': 'upsert',
            'id': 'zero-presence-probe',
            'kind': 'callout',
            'content': 'presence probe',
            'rect': {'x': 420, 'y': 360, 'width': 150, 'height': 54},
            'ttlMs': 1200,
            'style': {'backgroundRgb': [242, 238, 226], 'textRgb': [30, 30, 28], 'accentRgb': [70, 120, 180]},
        })
        time.sleep(0.25)
        foreground_during = int(win32gui.GetForegroundWindow())
        during = enum_visible_windows(processes)
        time.sleep(1.4)
        foreground_after = int(win32gui.GetForegroundWindow())
        after = enum_visible_windows(processes)

        overlay_candidates = [w for w in during if w['className'] == OVERLAY_CLASS]
        overlay = overlay_candidates[0] if overlay_candidates else None
        overlay_checks = {}
        if overlay:
            overlay_checks = {
                'is_popup': bool(overlay['style'] & WS_POPUP),
                'no_shell_chrome_bits': (overlay['style'] & SHELL_CHROME_BITS) == 0,
                # WS_EX_LAYERED is required only on the legacy UpdateLayeredWindow path;
                # the DirectComposition pipeline strips it once the swapchain owns
                # composition (WS_EX_NOREDIRECTIONBITMAP present instead). Either
                # composition mode satisfies the red line; neither means broken overlay.
                'required_ex_styles': (overlay['exStyle'] & REQUIRED_OVERLAY_EX) == REQUIRED_OVERLAY_EX
                    and ((overlay['exStyle'] & WS_EX_LAYERED) or (overlay['exStyle'] & WS_EX_NOREDIRECTIONBITMAP)),
                'not_appwindow': (overlay['exStyle'] & WS_EX_APPWINDOW) == 0,
            }
        else:
            overlay_checks = {'overlay_window_present': False}

        current_windows = {w['hwnd']: w for w in [*before, *during, *after]}
        violations = []
        for window in current_windows.values():
            class_marker = window['className'].lower()
            title_marker = window['title'].lower()
            forbidden_class = any(marker in class_marker or marker in title_marker for marker in FORBIDDEN_WINDOW_MARKERS)
            inframe_chrome = window['inframeOwned'] and (window['style'] & SHELL_CHROME_BITS) != 0
            if forbidden_class or inframe_chrome:
                if window['className'] == OVERLAY_CLASS:
                    continue
                violations.append({
                    **window_public_shape(window),
                    'reason': 'forbidden helper/console window class' if forbidden_class else 'inframe-owned window has shell chrome',
                })

        new_shell_windows = []
        for window in [*during, *after]:
            if window['hwnd'] in before_hwnds or window['className'] == OVERLAY_CLASS:
                continue
            if window['inframeOwned'] or any(marker in window['className'].lower() for marker in NEW_SHELL_WINDOW_MARKERS):
                new_shell_windows.append(window_public_shape(window))

        checks = {
            **overlay_checks,
            'overlay_window_present': overlay is not None,
            'foreground_unchanged_during_paint': foreground_before == foreground_during,
            'foreground_unchanged_after_expiry': foreground_before == foreground_after,
            'no_forbidden_console_or_opencv_windows': not violations,
            'no_new_inframe_shell_windows': not new_shell_windows,
        }
        evidence = {
            'pass': all(checks.values()),
            'checks': checks,
            'overlay': window_public_shape(overlay) if overlay else None,
            'foreground': {
                'before': foreground_before,
                'duringPaint': foreground_during,
                'afterExpiry': foreground_after,
            },
            'violations': violations[:20],
            'newShellWindows': new_shell_windows[:20],
        }
    finally:
        try:
            pipe.rpc('layer1.paint', {'op': 'clear_all'})
        except Exception:
            pass
        pipe.close()
    print(json.dumps(evidence, indent=2, ensure_ascii=False))
    return 0 if evidence.get('pass') else 1


if __name__ == '__main__':
    raise SystemExit(main())
