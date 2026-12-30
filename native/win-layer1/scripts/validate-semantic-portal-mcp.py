import os as _os, sys as _sys
_sys.path.insert(0, _os.path.dirname(_os.path.abspath(__file__)))
from fixtureutil import prepare_zero_focus_window, make_noactivate
"""End-to-end MCP validation that spatial.portal materializes a real zero-copy image slice.

Run the daemon with INFRAME_OVERLAY_CAPTURE_VISIBLE=1. The script creates a controlled
two-color host surface, captures it through layer1.capture.roi shared memory inside the
portal action, then verifies that the rendered destination patch contains the same pixels.
"""
import ctypes, json, sys, time, tkinter as tk, urllib.request, urllib.error
import win32gui, win32con
from PIL import ImageGrab

def _json_excepthook(exc_type, exc, _tb):
    print(json.dumps({'pass': False, 'error': f'{exc_type.__name__}: {exc}'[:400]}), flush=True)
    raise SystemExit(1)
sys.excepthook = _json_excepthook

try:
    ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
except Exception:
    pass

URL = 'http://127.0.0.1:39271/mcp'
next_id = 1

def rpc(method, params=None, timeout=8):
    global next_id
    body = json.dumps({'jsonrpc':'2.0','id':next_id,'method':method,'params':params or {}}).encode()
    next_id += 1
    req = urllib.request.Request(URL, data=body, headers={'content-type':'application/json','accept':'application/json, text/event-stream'})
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

def tool(name, args, timeout=8):
    result = rpc('tools/call', {'name':name,'arguments':args}, timeout)
    if isinstance(result, dict) and result.get('isError'):
        raise RuntimeError(result)
    return (result or {}).get('structuredContent', result)

def region_mean(box, xy, radius=4):
    """Mean RGB over a small screen-space region (multi-monitor aware, noise-resistant)."""
    x = box[0] + xy[0]
    y = box[1] + xy[1]
    data = ImageGrab.grab((x - radius, y - radius, x + radius + 1, y + radius + 1), all_screens=True).convert('RGB').tobytes()
    n = max(1, len(data) // 3)
    return tuple(round(sum(data[i + c] for i in range(0, len(data), 3)) / n, 1) for c in range(3))
def redish(c): return c[0] > 150 and c[0] > c[1] + 60 and c[0] > c[2] + 60
def blueish(c): return c[2] > 150 and c[2] > c[0] + 60 and c[2] > c[1] + 60

root = tk.Tk()
root.title('inframe semantic portal source')
root.geometry('220x140+360+260')
root.withdraw()
root.attributes('-topmost', True)
canvas = tk.Canvas(root, width=220, height=140, highlightthickness=0, bd=0)
canvas.pack(fill='both', expand=True)
canvas.create_rectangle(0, 0, 110, 140, fill='#ff0000', outline='')
canvas.create_rectangle(110, 0, 220, 140, fill='#0000ff', outline='')
prepare_zero_focus_window(root, 'inframe semantic portal source', topmost=True)
time.sleep(0.25)
root.update()

result = None
try:
    hwnd = win32gui.FindWindow(None, 'inframe semantic portal source')
    if not hwnd:
        raise RuntimeError('controlled source window not found')
    # Zero-intrusion fixture: visible via topmost, never activated.
    make_noactivate(root)
    left, top = win32gui.ClientToScreen(hwnd, (0, 0))
    cr = win32gui.GetClientRect(hwnd)
    cw, ch = cr[2] - cr[0], cr[3] - cr[1]
    source = {'x': left + 20, 'y': top + 20, 'width': 160, 'height': 80}
    target = {'x': left + 360, 'y': top + 20, 'width': 160, 'height': 80}
    bbox = (target['x'] - 4, target['y'] - 4, target['x'] + target['width'] + 4, target['y'] + target['height'] + 4)
    before_left = region_mean(bbox, (24, 24))
    before_right = region_mean(bbox, (124, 24))

    rpc('initialize', {'protocolVersion':'2025-03-26','capabilities':{},'clientInfo':{'name':'portal-validation','version':'1'}})
    tool('inframe.paint', {'op':{'op':'clear_all'}})
    details = tool('inframe.act', {'action':{
        'id':'portal-visual-validation',
        'kind':'spatial.portal',
        'summary':'copy the controlled red-blue reference surface',
        'irreversible':False,
        'payload':{
            'hostKey':'portal-visual-validation',
            'sourceRect':source,
            'rect':target,
            'ttlMs':10000,
        },
    }}, timeout=10)
    time.sleep(0.25)
    after_left = region_mean(bbox, (24, 24))
    after_right = region_mean(bbox, (124, 24))
    result = {
        'pass': redish(after_left) and blueish(after_right) and not (redish(before_left) and blueish(before_right)),
        'before': {'left': before_left, 'right': before_right},
        'after': {'left': after_left, 'right': after_right},
        'source': source,
        'target': target,
        'details': details,
        'client': {'x': left, 'y': top, 'width': cw, 'height': ch},
    }
finally:
    try:
        tool('inframe.paint', {'op':{'op':'clear_all'}})
    except Exception:
        pass
    try:
        root.destroy()
    except Exception:
        pass
print(json.dumps(result, indent=2))
raise SystemExit(0 if result and result['pass'] else 1)
