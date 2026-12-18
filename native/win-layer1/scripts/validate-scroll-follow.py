"""Real Windows validation that anchored document ink follows host scrolling.

Usage: start the daemon with INFRAME_OVERLAY_CAPTURE_VISIBLE=1, pass a visible scrollable
host HWND, then run `python validate-scroll-follow.py --hwnd <hwnd>`. The script temporarily
scrolls the host by one percent and restores the original position.
"""
import argparse, ctypes, json, subprocess, time
import win32con, win32file, win32gui
from PIL import ImageGrab

try:
    ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
except Exception:
    pass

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
    img = ImageGrab.grab(box)
    return sum(1 for r, g, b in img.getdata() if r > 170 and b > 150 and g < 140)

def set_scroll(percent):
    ps = """
Add-Type -AssemblyName UIAutomationClient
$el=[System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]%d)
$cond=New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::IsScrollPatternAvailableProperty,$true)
$all=$el.FindAll([System.Windows.Automation.TreeScope]::Subtree,$cond)
$best=$null; $bestArea=0
for($i=0;$i -lt $all.Count;$i++){
 $item=$all.Item($i); $p=$item.GetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern)
 if($p.Current.VerticallyScrollable){$r=$item.Current.BoundingRectangle; $area=$r.Width*$r.Height; if($area -gt $bestArea){$bestArea=$area; $best=$p}}
}
if(-not $best){throw 'no scrollable UIA provider'}
$best.SetScrollPercent(-1,%s)
""" % (hwnd, percent)
    # Cross-process UIA pattern calls intermittently throw COM errors while the target
    # application is busy in layout; they are transient, so retry before giving up.
    last_error = None
    for attempt in range(4):
        try:
            # A visible powershell console would steal foreground from the fixture and the
            # overlay would hide the anchored ink by design; spawn it windowless instead.
            subprocess.check_output(
                ['powershell','-NoProfile','-WindowStyle','Hidden','-Command',ps],
                stderr=subprocess.STDOUT,
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
            )
            return
        except subprocess.CalledProcessError as error:
            last_error = error
            time.sleep(0.6)
    raise RuntimeError(f'SetScrollPercent failed after retries: {last_error.output.decode(errors="replace") if last_error and last_error.output else last_error}')

pipe = Pipe()
result = None
initial_ratio = None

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
        'op':'upsert','id':'validate-scroll-follow','kind':'callout','content':'scroll',
        'rect':{'x':0,'y':0,'width':1,'height':1},'ttlMs':10000,
        'anchor':{'hwnd':hwnd,'coordinateSpace':'clientNormalized','rect':{'x':.45,'y':.45,'width':.1,'height':.05}},
        'style':{'backgroundRgb':[255,0,255],'textRgb':[255,255,255],'accentRgb':[255,0,255]},
    })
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
    set_scroll(str(target_ratio * 100.0))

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
            set_scroll(str(initial_ratio * 100.0))
        except Exception:
            pass

print(json.dumps(result, indent=2))
raise SystemExit(0 if result and result['pass'] else 1)
