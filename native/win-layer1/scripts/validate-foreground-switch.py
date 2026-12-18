import ctypes, json, time, tkinter as tk
import win32file, win32con, win32gui, win32api
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.dirname(_os.path.abspath(__file__)))
from fixtureutil import prepare_zero_focus_window, make_noactivate

# Match the daemon's per-monitor physical pixel coordinate space before creating windows.
try:
    ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
except Exception:
    try:
        ctypes.windll.user32.SetProcessDPIAware()
    except Exception:
        pass

bs = chr(92)
PIPE = bs * 2 + '.' + bs + 'pipe' + bs + 'inframe-layer1-v2'
user32 = ctypes.windll.user32
gdi32 = ctypes.windll.gdi32

class RECT(ctypes.Structure):
    _fields_ = [('left', ctypes.c_long), ('top', ctypes.c_long), ('right', ctypes.c_long), ('bottom', ctypes.c_long)]

class Pipe:
    def __init__(self):
        self.h = None
        for _ in range(30):
            try:
                self.h = win32file.CreateFile(PIPE, win32con.GENERIC_READ | win32con.GENERIC_WRITE, 0, None, win32con.OPEN_EXISTING, 0, None)
                break
            except Exception:
                time.sleep(0.1)
        if self.h is None:
            raise RuntimeError('pipe unavailable')
        self.buf = b''
        self.next_id = 1
    def close(self):
        if self.h is not None:
            win32file.CloseHandle(self.h)
    def read_line(self, timeout=3.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            if b'\n' in self.buf:
                line, self.buf = self.buf.split(b'\n', 1)
                return line
            hr, data = win32file.ReadFile(self.h, 65536)
            if hr != 0:
                raise RuntimeError(f'pipe read error {hr}')
            self.buf += data
        raise TimeoutError('pipe timeout')
    def rpc(self, method, params=None, timeout=3.0):
        ident = self.next_id
        self.next_id += 1
        win32file.WriteFile(self.h, (json.dumps({'jsonrpc':'2.0','id':ident,'method':method,'params':params or {}})+'\n').encode())
        while True:
            msg = json.loads(self.read_line(timeout))
            if msg.get('id') == ident:
                if msg.get('error'):
                    raise RuntimeError(f"{msg['error'].get('code')}: {msg['error'].get('message')}")
                return msg.get('result')

def overlay_hwnd():
    return win32gui.FindWindow('inframe.layer1.overlay', 'inframe layer1 overlay')

def window_rect_tuple(hwnd):
    return win32gui.GetWindowRect(hwnd)

def dwm_extended_rect_tuple(hwnd):
    rect = RECT()
    hr = ctypes.windll.dwmapi.DwmGetWindowAttribute(ctypes.c_void_p(hwnd), ctypes.c_uint(9), ctypes.byref(rect), ctypes.sizeof(rect))
    if hr != 0:
        return None
    return (rect.left, rect.top, rect.right, rect.bottom)

def region_rects(hwnd):
    empty = gdi32.CreateRectRgn(0, 0, 0, 0)
    if not empty:
        raise RuntimeError('CreateRectRgn failed')
    copied = user32.GetWindowRgn(hwnd, empty)
    if copied == 0:
        gdi32.DeleteObject(empty)
        return {'bbox': None, 'rects': []}
    size = gdi32.GetRegionData(empty, 0, None)
    if size == 0:
        gdi32.DeleteObject(empty)
        return {'bbox': None, 'rects': []}
    buf = (ctypes.c_byte * size)()
    got = gdi32.GetRegionData(empty, size, buf)
    gdi32.DeleteObject(empty)
    if got == 0:
        return {'bbox': None, 'rects': []}
    header = ctypes.cast(buf, ctypes.POINTER(ctypes.c_uint32 * 8)).contents
    count = header[2]
    rect_array = ctypes.cast(ctypes.byref(buf, 32), ctypes.POINTER(RECT * count)).contents
    rects = [{'x': r.left, 'y': r.top, 'width': r.right - r.left, 'height': r.bottom - r.top} for r in rect_array]
    bbox = {'x': header[4], 'y': header[5], 'width': header[6] - header[4], 'height': header[7] - header[5]}
    if count == 0:
        bbox = None
    return {'bbox': bbox, 'rects': rects}

def client_screen_rect(hwnd):
    left, top, right, bottom = win32gui.GetClientRect(hwnd)
    x, y = win32gui.ClientToScreen(hwnd, (left, top))
    return {'x': x, 'y': y, 'width': right - left, 'height': bottom - top}

def approx_rect(expected, actual, tolerance=5):
    if actual is None:
        return False
    return all(abs(actual[key] - expected[key]) <= tolerance for key in ('x', 'y', 'width', 'height'))

def region_bbox(hwnd, delay=0.16):
    time.sleep(delay)
    return region_rects(hwnd).get('bbox')

def wait_region_bbox(hwnd, predicate, timeout=1.5):
    """Poll the asynchronously updated WinEvent region instead of sampling one fixed
    instant. Desktop foreground changes are delivered asynchronously and can legitimately
    take more than one frame under acceptance-suite load."""
    deadline = time.time() + timeout
    latest = None
    while time.time() < deadline:
        latest = region_rects(hwnd).get('bbox')
        if predicate(latest):
            break
        time.sleep(0.06)
    return latest

def set_foreground(hwnd):
    """Best-effort foreground activation from a non-interactive automation process."""
    win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
    try:
        kernel32 = ctypes.windll.kernel32
        current_thread = kernel32.GetCurrentThreadId()
        foreground = user32.GetForegroundWindow()
        foreground_thread = user32.GetWindowThreadProcessId(foreground, None)
        attached = False
        if foreground_thread and foreground_thread != current_thread:
            attached = bool(user32.AttachThreadInput(current_thread, foreground_thread, True))
        try:
            user32.BringWindowToTop(hwnd)
            user32.SetForegroundWindow(hwnd)
        finally:
            if attached:
                user32.AttachThreadInput(current_thread, foreground_thread, False)
    except Exception:
        try:
            win32gui.SetForegroundWindow(hwnd)
        except Exception:
            pass

def make_noactivate(hwnd):
    """Zero-intrusion fixture contract: visible without EVER taking foreground focus."""
    try:
        exstyle = win32gui.GetWindowLong(hwnd, win32con.GWL_EXSTYLE)
        win32gui.SetWindowLong(hwnd, win32con.GWL_EXSTYLE, exstyle | 0x08000000)  # WS_EX_NOACTIVATE
        win32gui.ShowWindow(hwnd, win32con.SW_SHOWNOACTIVATE)
    except Exception:
        pass

root = tk.Tk()
title = f'inframe-foreground-host-{int(time.time() * 1000)}'
root.title(title)
root.geometry('560x420+240+160')
root.withdraw()
root.configure(bg='white')
tk.Label(root, text='Inframe foreground validation host', bg='white', fg='black', font=('Segoe UI', 14)).place(x=40, y=40)
prepare_zero_focus_window(root, title)
time.sleep(0.25)
host = win32gui.FindWindow(None, title)
if not host:
    raise RuntimeError('host hwnd not found')
make_noactivate(host)
root.update()

other = tk.Toplevel(root)
other_title = title + '-other-app'
other.title(other_title)
other.geometry('500x360+980+220')
other.withdraw()
other.configure(bg='#202020')
tk.Label(other, text='foreground switch target', bg='#202020', fg='white').pack(pady=30)
prepare_zero_focus_window(other, other_title)
time.sleep(0.2)
other_hwnd = win32gui.FindWindow(None, other_title)
if not other_hwnd:
    raise RuntimeError('other hwnd not found')
make_noactivate(other_hwnd)

pipe = Pipe()
result = {'host': host, 'other': other_hwnd}
try:
    # Establish the daemon-view foreground BEFORE painting: the initial visibility check
    # requires the host to read as foreground, and the real user focus never participates.
    pipe.rpc('layer1.debugSetForegroundOverride', {'hwnd': host})
    pipe.rpc('layer1.paint', {'op': 'clear_all'})
    pipe.rpc('layer1.paint', {
        'op': 'upsert',
        'id': 'foreground-switch-test',
        'rect': {'x': 0, 'y': 0, 'width': 10, 'height': 10},
        'kind': 'callout',
        'content': 'foreground anchored',
        'ttlMs': 30000,
        'anchor': {
            'hwnd': host,
            'rect': {'x': 0.1, 'y': 0.1, 'width': 0.5, 'height': 0.2},
            'coordinateSpace': 'clientNormalized',
        },
    })
    overlay = overlay_hwnd()
    initial = wait_region_bbox(overlay, lambda rect: rect is not None and rect.get('width', 0) > 0 and rect.get('height', 0) > 0)
    result['initialVisible'] = {'actual': initial, 'pass': initial is not None and initial.get('width', 0) > 0 and initial.get('height', 0) > 0}

    # Alt+Tab acceptance: the host loses foreground, even if the new application does not
    # geometrically cover it. Surface ink must disappear instead of floating over the new task.
    # Zero-intrusion: the foreground TRANSITION is synthesized inside the daemon's view only;
    # the user's real foreground never moves (debug-build override channel).
    pipe.rpc('layer1.debugSetForegroundOverride', {'hwnd': other_hwnd})
    other.update()
    root.update()
    hidden = wait_region_bbox(overlay, lambda rect: rect is None or rect.get('width', 0) == 0 or rect.get('height', 0) == 0)
    result['foregroundSwitchHide'] = {'actual': hidden, 'pass': hidden is None or hidden.get('width', 0) == 0 or hidden.get('height', 0) == 0}

    pipe.rpc('layer1.debugSetForegroundOverride', {'hwnd': host})
    root.update()
    restored = wait_region_bbox(overlay, lambda rect: rect is not None and rect.get('width', 0) > 0 and rect.get('height', 0) > 0)
    result['restoreToHost'] = {'actual': restored, 'pass': restored is not None and restored.get('width', 0) > 0 and restored.get('height', 0) > 0}
    result['pass'] = all(item.get('pass') for item in (result['initialVisible'], result['foregroundSwitchHide'], result['restoreToHost']))
finally:
    try:
        pipe.rpc('layer1.debugSetForegroundOverride', {}, timeout=1.0)
    except Exception:
        pass
    try:
        pipe.rpc('layer1.paint', {'op': 'clear_all'}, timeout=1.0)
    except Exception:
        pass
    pipe.close()
    try:
        root.destroy()
    except Exception:
        pass
print(json.dumps(result, indent=2))
