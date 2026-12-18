"""Real Windows validation that anchored document ink follows host scrolling.

Usage: start the daemon with INFRAME_OVERLAY_CAPTURE_VISIBLE=1, pass a visible scrollable
host HWND, then run `python validate-scroll-follow.py --hwnd <hwnd>`. The script temporarily
scrolls the host by one percent and restores the original position.
"""
import argparse, ctypes, json, os, subprocess, time
import win32con, win32file, win32gui
from PIL import ImageGrab

try:
    ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
except Exception:
    pass
ctypes.windll.user32.FindWindowExW.restype = ctypes.c_void_p
ctypes.windll.user32.FindWindowExW.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_wchar_p]
ctypes.windll.user32.SendMessageW.restype = ctypes.c_ssize_t
ctypes.windll.user32.SendMessageW.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_size_t, ctypes.c_ssize_t]

parser = argparse.ArgumentParser()
parser.add_argument('--hwnd', type=int, required=True)
args = parser.parse_args()
hwnd = args.hwnd

bs = chr(92)
PIPE = bs * 2 + '.' + bs + 'pipe' + bs + 'inframe-layer1-v2'

class Pipe:
    def __init__(self):
        self.h = win32file.CreateFile(PIPE, win32con.GENERIC_READ | win32con.GENERIC_WRITE, 0, None, win32con.OPEN_EXISTING, 0, None)
        self.buf = b''
        self.next_id = 0
    def rpc(self, method, params=None, timeout=4):
        self.next_id += 1
        win32file.WriteFile(self.h, (json.dumps({'jsonrpc':'2.0','id':self.next_id,'method':method,'params':params or {}}) + '\n').encode())
        deadline = time.time() + timeout
        while time.time() < deadline:
            if b'\n' in self.buf:
                line, self.buf = self.buf.split(b'\n', 1)
                msg = json.loads(line)
                if msg.get('id') == self.next_id:
                    if 'error' in msg: raise RuntimeError(msg['error'])
                    return msg.get('result')
            else:
                hr, data = win32file.ReadFile(self.h, 65536)
                if hr: raise RuntimeError(f'pipe read failed: {hr}')
                self.buf += data
        raise TimeoutError(method)
    def close(self): win32file.CloseHandle(self.h)

def magenta_count(box):
    # tobytes avoids Pillow's deprecated getdata API and keeps machine-readable stderr clean.
    data = ImageGrab.grab(box).convert('RGB').tobytes()
    return sum(
        1 for i in range(0, len(data), 3)
        if data[i] > 170 and data[i + 2] > 150 and data[i + 1] < 140
    )

def pin_below_overlay():
    """Keep the topmost fixture beneath the topmost overlay without activation.

    GW_HWNDNEXT is not a reliable adjacency oracle here because the topmost band can
    contain invisible helper windows owned by the shell/input services. EnumWindows is
    z-ordered, so verifying overlay-before-fixture is the observable contract that
    matters: overlay ink is above the host while the host remains above normal windows.
    """
    deadline = time.time() + 4
    overlay = 0
    while time.time() < deadline and not overlay:
        overlay = win32gui.FindWindow('inframe.layer1.overlay', 'inframe layer1 overlay')
        if not overlay:
            time.sleep(0.1)
    if not overlay:
        return False
    # SW_SHOWNOACTIVATE also restores a minimized fixture without stealing foreground.
    ctypes.windll.user32.ShowWindow(hwnd, 4)
    win32gui.SetWindowPos(hwnd, overlay, 0, 0, 0, 0,
                          win32con.SWP_NOMOVE | win32con.SWP_NOSIZE |
                          win32con.SWP_NOACTIVATE | win32con.SWP_SHOWWINDOW)
    try:
        ordered = []
        def collect(window, _):
            ordered.append(window)
            return True
        win32gui.EnumWindows(collect, None)
        return ordered.index(overlay) < ordered.index(hwnd)
    except Exception:
        return False

def set_scroll(percent, view_percent=None):
    """Drive the fixture's native EDIT scrollbar through win32 messages.

    Zero-intrusion contract: UIA SetScrollPercent is unavailable because classic controls
    do not populate UIA without activation — and activation is forbidden. EM_LINESCROLL
    repositioning works on any EDIT regardless of focus state. The daemon observes the
    resulting scroll info through its own win32 fast path, so end-to-end fidelity of the
    product feature (scroll tracking) is preserved."""
    user32 = ctypes.windll.user32
    EM_GETLINECOUNT = 0x00BA
    EM_GETFIRSTVISIBLELINE = 0x00CE
    EM_LINESCROLL = 0x00B6
    edit = user32.FindWindowExW(hwnd, None, 'EDIT', None)
    if not edit:
        raise RuntimeError('fixture EDIT control not found')
    total = user32.SendMessageW(edit, EM_GETLINECOUNT, 0, 0)
    first_visible = user32.SendMessageW(edit, EM_GETFIRSTVISIBLELINE, 0, 0)
    # Translate the daemon-reported UIA view size into EDIT lines. A fixed approximation
    # is not sufficient: word wrapping, DPI/font metrics, and control height all change
    # how many logical rows are visible, and a wrong denominator desynchronizes the test
    # from the daemon's ratio-to-pixel scroll model.
    if isinstance(view_percent, (int, float)) and 0 < view_percent < 100:
        visible = max(1, int(round(total * float(view_percent) / 100.0)))
    else:
        visible = max(1, int(round(total * 0.025)))
    scrollable = max(1, total - visible)
    target = int(round(float(percent) / 100.0 * scrollable))
    target = max(0, min(scrollable, target))
    delta = target - first_visible
    if delta != 0:
        user32.SendMessageW(edit, EM_LINESCROLL, 0, delta)
    time.sleep(0.15)

pipe = Pipe()
result = None
initial_ratio = None
z_pinned = None
# The daemon keeps per-patch scroll baselines by (id, hwnd). A fixed id makes repeated
# validation against a long-lived fixture inherit stale baselines; each validation run
# is a fresh document-anchoring experiment and therefore uses a fresh patch identity.
patch_id = f'validate-scroll-follow-{os.getpid()}-{time.time_ns()}'

def foreground(hwnd):
    kernel32 = ctypes.windll.kernel32
    user32 = ctypes.windll.user32
    current = kernel32.GetCurrentThreadId()
    fg = user32.GetForegroundWindow()
    fg_thread = user32.GetWindowThreadProcessId(fg, None)
    attached = False
    if fg_thread and fg_thread != current:
        attached = bool(user32.AttachThreadInput(current, fg_thread, True))
    try:
        user32.BringWindowToTop(hwnd)
        user32.SetForegroundWindow(hwnd)
    finally:
        if attached:
            user32.AttachThreadInput(current, fg_thread, False)

try:
    # Anchored ink intentionally hides while the host is not the foreground window (issue
    # #35 focus-tracking behavior). Zero-intrusion: the daemon-view foreground override
    # supplies that state without ever touching the user's real foreground.
    pipe.rpc('layer1.debugSetForegroundOverride', {'hwnd': hwnd})
    z_pinned = pin_below_overlay()
    time.sleep(0.3)
    # First windowInfo intentionally starts the asynchronous cross-process UIA probe. The
    # probe scans the full UIA subtree and can take several seconds on dense trees (the
    # fixture hosts 400 text blocks), so poll the cache instead of assuming a fixed delay.
    pipe.rpc('layer1.windowInfo', {'hwnd': hwnd})
    info = {}
    initial_ratio = None
    view_percent = None
    deadline = time.time() + 12
    while time.time() < deadline:
        time.sleep(0.75)
        info = pipe.rpc('layer1.windowInfo', {'hwnd': hwnd})
        initial_ratio = info.get('scrollYRatio')
        view_percent = info.get('scrollYViewPercent')
        if initial_ratio is not None and view_percent and view_percent < 100:
            break
    if initial_ratio is None or not view_percent or view_percent >= 100:
        raise RuntimeError(f'host does not expose a usable vertical scroll ratio: {info}')

    pipe.rpc('layer1.paint', {'op':'clear_all'})
    time.sleep(0.15)
    pipe.rpc('layer1.paint', {
        'op':'upsert','id':patch_id,'kind':'callout','content':'scroll',
        'rect':{'x':0,'y':0,'width':1,'height':1},'ttlMs':10000,
        'anchor':{'hwnd':hwnd,'coordinateSpace':'clientNormalized','rect':{'x':.45,'y':.45,'width':.1,'height':.05}},
        'style':{'backgroundRgb':[255,0,255],'textRgb':[255,255,255],'accentRgb':[255,0,255]},
    })
    # UIA probing can take several seconds; re-pin immediately before the pixel oracle
    # in case another topmost window reordered itself while the probe was running.
    z_pinned = pin_below_overlay()
    cr = win32gui.GetClientRect(hwnd)
    left, top = win32gui.ClientToScreen(hwnd, (0, 0))
    cw, ch = cr[2] - cr[0], cr[3] - cr[1]
    cx, cy = left + int(cw * .5), top + int(ch * .475)

    # Anchored ink is rendered asynchronously through the native overlay after UIA
    # registration and paint propagation. Poll the pixel oracle briefly instead of
    # requiring the first fixed-time capture to include the already-composited frame.
    before = 0
    deadline = time.time() + 4
    while time.time() < deadline:
        before = magenta_count((cx-20, cy-20, cx+20, cy+20))
        if before > 100:
            break
        time.sleep(0.15)

    direction = -0.01 if initial_ratio >= 0.01 else 0.01
    target_ratio = min(1.0, max(0.0, initial_ratio + direction))
    set_scroll(str(target_ratio * 100.0), view_percent)

    scrollable_px = (ch / (view_percent / 100.0) - ch)
    expected_dy = int((initial_ratio - target_ratio) * scrollable_px)
    after_original = 0
    moved = 0
    deadline = time.time() + 4
    while time.time() < deadline:
        after_original = magenta_count((cx-20, cy-20, cx+20, cy+20))
        moved = magenta_count((cx-20, cy+expected_dy-25, cx+20, cy+expected_dy+25))
        if after_original < before * 0.35 and moved > 100:
            break
        time.sleep(0.15)
    result = {
        'pass': before > 100 and after_original < before * 0.35 and moved > 100,
        'before': before,
        'afterOriginal': after_original,
        'movedAtExpected': moved,
        'initialRatio': initial_ratio,
        'targetRatio': target_ratio,
        'expectedDy': expected_dy,
        'center': [cx, cy],
        'client': [left, top, cw, ch],
        'zPinnedBelowOverlay': z_pinned,
    }
finally:
    try:
        pipe.rpc('layer1.debugSetForegroundOverride', {}, timeout=1.0)
    except Exception:
        pass
    try:
        pipe.rpc('layer1.paint', {'op':'clear_all'})
    except Exception:
        pass
    pipe.close()
    if initial_ratio is not None:
        try:
            set_scroll(str(initial_ratio * 100.0), view_percent)
        except Exception:
            pass

print(json.dumps(result, indent=2))
raise SystemExit(0 if result and result['pass'] else 1)
