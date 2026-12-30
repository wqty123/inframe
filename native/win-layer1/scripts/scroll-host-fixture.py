"""Scrollable host fixture for validate-scroll-follow.py — zero-intrusion rewrite.

A raw Win32 window hosting a native multiline EDIT control with a vertical scrollbar.
Native controls expose UIA ScrollPattern immediately upon creation — unlike Tk, which
only populates its UIA tree after activation — so the fixture never needs focus.
The overlapped window itself is created with WS_EX_NOACTIVATE and shown with
SW_SHOWNOACTIVATE: it cannot steal foreground at any point in its lifecycle.
Prints its own hwnd as `hwnd=<n>` once visible."""
import ctypes, os, sys, time
from ctypes import wintypes
from pathlib import Path

user32 = ctypes.windll.user32
kernel32 = ctypes.windll.kernel32

try:
    user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
except Exception:
    pass

WS_EX_NOACTIVATE = 0x08000000
WS_EX_TOPMOST = 0x00000008
WS_OVERLAPPEDWINDOW = 0x00CF0000
WS_VISIBLE = 0x10000000
WS_CHILD = 0x40000000
WS_VSCROLL = 0x00200000
WS_TABSTOP = 0x00010000
ES_MULTILINE = 0x0004
ES_AUTOVSCROLL = 0x0040
ES_READONLY = 0x0800
SW_SHOWNOACTIVATE = 4
HWND_TOP = 0
SWP_NOACTIVATE = 0x0010
SWP_SHOWWINDOW = 0x0040

# Pointer-sized message parameters on 64-bit Windows: without this the callback overflows.
WPARAM64 = ctypes.c_size_t
LPARAM64 = ctypes.c_ssize_t
WNDPROC = ctypes.WINFUNCTYPE(ctypes.c_ssize_t, wintypes.HWND, wintypes.UINT, WPARAM64, LPARAM64)
user32.DefWindowProcW.restype = ctypes.c_ssize_t
user32.DefWindowProcW.argtypes = [wintypes.HWND, wintypes.UINT, WPARAM64, LPARAM64]
kernel32.GetModuleHandleW.restype = ctypes.c_void_p
kernel32.GetModuleHandleW.argtypes = [ctypes.c_wchar_p]
user32.CreateWindowExW.restype = ctypes.c_void_p
user32.CreateWindowExW.argtypes = [
    ctypes.c_ulong, ctypes.c_wchar_p, ctypes.c_wchar_p, ctypes.c_ulong,
    ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
    ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p,
]
user32.SendMessageW.restype = ctypes.c_ssize_t
user32.SendMessageW.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_size_t, ctypes.c_ssize_t]
user32.ShowWindow.argtypes = [ctypes.c_void_p, ctypes.c_int]
user32.UpdateWindow.argtypes = [ctypes.c_void_p]

def loword(v): return v & 0xFFFF

class WNDCLASSW(ctypes.Structure):
    _fields_ = [
        ('style', wintypes.UINT), ('lpfnWndProc', ctypes.c_void_p),
        ('cbClsExtra', ctypes.c_int), ('cbWndExtra', ctypes.c_int),
        ('hInstance', wintypes.HINSTANCE), ('hIcon', wintypes.HANDLE),
        ('hCursor', wintypes.HANDLE), ('hbrBackground', wintypes.HANDLE),
        ('lpszMenuName', wintypes.LPCWSTR), ('lpszClassName', wintypes.LPCWSTR),
    ]

def wnd_proc(hwnd, msg, wparam, lparam):
    if msg == 0x0002:  # WM_DESTROY
        user32.PostQuitMessage(0)
        return 0
    if msg == 0x000F or msg == 0x0111 or msg == 0x0005:  # WM_PAINT/COMMAND/SIZE passthrough
        pass
    return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

proc_ref = WNDPROC(wnd_proc)

hinst = kernel32.GetModuleHandleW(None)
cls = WNDCLASSW()
cls.style = 0
cls.lpfnWndProc = ctypes.cast(proc_ref, ctypes.c_void_p)
cls.hInstance = hinst
cls.hbrBackground = 6  # COLOR_WINDOW+1
cls.lpszClassName = 'inframe.scroll.fixture'
cls.hCursor = user32.LoadCursorW(None, ctypes.c_void_p(32512))
user32.RegisterClassW(ctypes.byref(cls))

title = 'inframe scroll host fixture'
hwnd = user32.CreateWindowExW(
    WS_EX_NOACTIVATE | WS_EX_TOPMOST, 'inframe.scroll.fixture', title,
    WS_OVERLAPPEDWINDOW & ~WS_VISIBLE,
    900, 200, 420, 300,
    None, None, hinst, None,
)
if not hwnd:
    raise RuntimeError('fixture window creation failed')

# Keep lines short: multiline EDIT controls word-wrap by default, and wrapped rows make
# EM_GETLINECOUNT diverge from the fixture's logical line count.
lines = ''.join(f'line {i:03d} scroll fixture\r\n' for i in range(400))
edit = user32.CreateWindowExW(
    0, 'EDIT', lines,
    WS_CHILD | WS_VISIBLE | WS_VSCROLL | ES_MULTILINE | ES_AUTOVSCROLL | ES_READONLY,
    0, 0, 404, 259,
    hwnd, None, hinst, None,
)
if not edit:
    raise RuntimeError('edit control creation failed')

# Multiline EDITs auto-scroll to the end while text is inserted; pin to the top so the
# fixture starts at a deterministic 0% scroll ratio.
EM_LINESCROLL = 0x00B6
user32.SendMessageW(edit, EM_LINESCROLL, 0, -100000)

# Z-order contract: the fixture must sit directly BELOW the inframe overlay but above
# the user's normal windows. Windows keeps topmost and non-topmost windows in separate
# z-order bands, so a non-topmost fixture cannot actually be inserted beneath the
# topmost overlay: it lands at the top of the normal band, still below unrelated
# topmost windows, and those windows occlude the very pixels this test measures.
# The fixture therefore joins the topmost band but is inserted immediately after the
# overlay, which keeps overlay ink visible while putting the fixture above normal
# desktop windows. This is z-order manipulation only — activation is never involved.
# NOTE: raw ctypes windll calls truncate 64-bit hwnds (c_int restype); pywin32 handles
# pointer-sized handles correctly.
import win32gui, win32con
user32.ShowWindow(hwnd, SW_SHOWNOACTIVATE)
overlay = 0
overlay_deadline = time.time() + 5
while time.time() < overlay_deadline and not overlay:
    overlay = win32gui.FindWindow('inframe.layer1.overlay', 'inframe layer1 overlay')
    if not overlay:
        time.sleep(0.1)
insert_after = overlay if overlay else win32con.HWND_TOPMOST
win32gui.SetWindowPos(hwnd, insert_after, 900, 200, 420, 300,
                      win32con.SWP_NOACTIVATE | win32con.SWP_SHOWWINDOW)
user32.UpdateWindow(hwnd)
hwnd_file = os.environ.get('INFRAME_SCROLL_HWND_FILE')
if hwnd_file:
    Path(hwnd_file).write_text(str(hwnd))
print(f'hwnd={hwnd}', flush=True)

# Keep the edit control fitted to the client area and service the message loop.
class POINT(ctypes.Structure):
    _fields_ = [('x', ctypes.c_long), ('y', ctypes.c_long)]
class MSG(ctypes.Structure):
    _fields_ = [('hwnd', wintypes.HWND), ('message', wintypes.UINT),
                ('wParam', wintypes.WPARAM), ('lParam', wintypes.LPARAM),
                ('time', wintypes.DWORD), ('pt', POINT)]

msg = MSG()
while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
    user32.TranslateMessage(ctypes.byref(msg))
    user32.DispatchMessageW(ctypes.byref(msg))
