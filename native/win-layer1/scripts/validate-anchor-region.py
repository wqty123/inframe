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

def region_all(hwnd, delay=0.16):
    time.sleep(delay)
    return region_rects(hwnd).get('rects', [])

def region_has_rect(hwnd, expected, tolerance=7, delay=0.16):
    """True when any single overlay region rect matches the expected patch rect.

    The overlay legitimately carries other ink during live validation (L0 focus glints or
    cognitive hints driven by the operator's real gaze), so the whole-region union bbox is
    not a meaningful oracle. Anchoring/clipping correctness is per-patch: a matching rect
    must exist, which union-based comparison cannot express anyway.
    """
    return any(approx_rect(expected, rect, tolerance) for rect in region_all(hwnd, delay))

def wait_region_has_rect(hwnd, expected, tolerance=7, timeout=1.5):
    """Poll for the asynchronous WinEvent/geometry update instead of requiring it at
    one fixed sampling instant."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        if region_has_rect(hwnd, expected, tolerance, delay=0):
            return True
        time.sleep(0.06)
    return False

def region_intersects(hwnd, area, delay=0.16):
    """True when any region rect overlaps the given screen area (used for hide checks)."""
    for rect in region_all(hwnd, delay):
        overlap_w = min(rect['x'] + rect['width'], area['x'] + area['width']) - max(rect['x'], area['x'])
        overlap_h = min(rect['y'] + rect['height'], area['y'] + area['height']) - max(rect['y'], area['y'])
        if overlap_w > 2 and overlap_h > 2:
            return True
    return False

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

root = tk.Tk()
title = f'inframe-anchor-host-{int(time.time() * 1000)}'
root.title(title)
root.geometry('560x420+240+160')
root.withdraw()
root.configure(bg='white')
label = tk.Label(root, text='Inframe anchor validation host', bg='white', fg='black', font=('Segoe UI', 14))
label.place(x=40, y=40)
prepare_zero_focus_window(root, title)
time.sleep(0.3)
host = win32gui.FindWindow(None, title)
if not host:
    raise RuntimeError('host hwnd not found')
win32gui.MoveWindow(host, 240, 160, 560, 420, True)
# Zero-intrusion fixture contract: NOACTIVATE so the window never takes focus, and the
# daemon-view foreground override supplies what the visibility logic needs.
try:
    exstyle = win32gui.GetWindowLong(host, win32con.GWL_EXSTYLE)
    win32gui.SetWindowLong(host, win32con.GWL_EXSTYLE, exstyle | 0x08000000)
    win32gui.ShowWindow(host, win32con.SW_SHOWNOACTIVATE)
except Exception:
    pass
root.update()

pipe = Pipe()
pipe.rpc('layer1.debugSetForegroundOverride', {'hwnd': host})
result = {'host': host}
try:
    pipe.rpc('layer1.paint', {'op': 'clear_all'})
    pipe.rpc('layer1.paint', {
        'op': 'upsert',
        'id': 'anchor-region-test',
        'rect': {'x': 0, 'y': 0, 'width': 10, 'height': 10},
        'kind': 'callout',
        'content': 'anchored',
        'ttlMs': 30000,
        'anchor': {
            'hwnd': host,
            'rect': {'x': 0.1, 'y': 0.1, 'width': 0.5, 'height': 0.2},
            'coordinateSpace': 'clientNormalized',
        },
    })
    overlay = overlay_hwnd()
    client = client_screen_rect(host)
    expected = {
        'x': round(client['x'] + client['width'] * 0.1),
        'y': round(client['y'] + client['height'] * 0.1),
        'width': round(client['width'] * 0.5),
        'height': round(client['height'] * 0.2),
    }
    initial_rects = region_all(overlay)
    initial = next((rect for rect in initial_rects if approx_rect(expected, rect)), region_rects(overlay).get('bbox'))
    result['initial'] = {'expected': expected, 'actual': initial, 'pass': wait_region_has_rect(overlay, expected)}

    win32gui.MoveWindow(host, 360, 240, 560, 420, True)
    root.update()
    moved_expected = dict(expected, x=expected['x'] + 120, y=expected['y'] + 80)
    moved_pass = wait_region_has_rect(overlay, moved_expected, tolerance=7)
    moved = next((rect for rect in region_all(overlay, 0) if approx_rect(moved_expected, rect, 7)), region_rects(overlay).get('bbox'))
    result['move'] = {'expected': moved_expected, 'actual': moved, 'pass': moved_pass}

    popup = tk.Toplevel(root)
    popup_title = title + '-occluder'
    popup.title(popup_title)
    # Borderless tool surface: caption windows enforce a minimum width and would make the
    # intended occlusion geometry differ from the test rectangle.
    popup.overrideredirect(True)
    popup.configure(bg='gray')
    popup.update()
    popup_hwnd = win32gui.FindWindow(None, popup_title)
    # Cover the left portion of the anchored patch and raise the popup above the host.
    cover_width = max(20, moved_expected['width'] // 2)
    win32gui.MoveWindow(popup_hwnd, moved_expected['x'] - 10, moved_expected['y'] - 10, cover_width + 10, moved_expected['height'] + 20, True)
    # Keep the PDF host foreground while making the popup an always-on-top occluder. This
    # exercises true partial clipping rather than the separate foreground-hide acceptance path.
    win32gui.SetWindowPos(popup_hwnd, win32con.HWND_TOPMOST, moved_expected['x'] - 10, moved_expected['y'] - 10, cover_width + 10, moved_expected['height'] + 20, win32con.SWP_NOACTIVATE | win32con.SWP_SHOWWINDOW)
    root.update()
    result['popupGeometry'] = {
        'windowRect': window_rect_tuple(popup_hwnd),
        'extendedFrameBounds': dwm_extended_rect_tuple(popup_hwnd),
        'intended': (moved_expected['x'] - 10, moved_expected['y'] - 10, moved_expected['x'] - 10 + cover_width + 10, moved_expected['y'] - 10 + moved_expected['height'] + 20),
    }
    clip_left = moved_expected['x'] - 10 + cover_width + 10
    occluded_expected = {
        'x': clip_left,
        'y': moved_expected['y'],
        'width': moved_expected['x'] + moved_expected['width'] - clip_left,
        'height': moved_expected['height'],
    }
    occluded_pass = wait_region_has_rect(overlay, occluded_expected, tolerance=8)
    occluded = next((rect for rect in region_all(overlay, 0) if approx_rect(occluded_expected, rect, 8)), region_rects(overlay).get('bbox'))
    result['partialOcclusion'] = {'expected': occluded_expected, 'actual': occluded, 'pass': occluded_pass}

    popup.destroy()
    root.update()
    win32gui.ShowWindow(host, win32con.SW_MINIMIZE)
    root.update()
    host_area = dict(moved_expected)
    hidden_intersects = region_intersects(overlay, host_area, 0.25)
    hidden = region_rects(overlay).get('bbox')
    result['minimizeHide'] = {'actual': hidden, 'pass': not hidden_intersects}

    win32gui.ShowWindow(host, win32con.SW_SHOWNOACTIVATE)
    pipe.rpc('layer1.debugSetForegroundOverride', {'hwnd': host})
    root.update()
    restored_pass = wait_region_has_rect(overlay, moved_expected, tolerance=7)
    restored = next((rect for rect in region_all(overlay, 0) if approx_rect(moved_expected, rect, 7)), region_rects(overlay).get('bbox'))
    result['restore'] = {'expected': moved_expected, 'actual': restored, 'pass': restored_pass}
    result['pass'] = all(item.get('pass') for item in (result['initial'], result['move'], result['partialOcclusion'], result['minimizeHide'], result['restore']))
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
