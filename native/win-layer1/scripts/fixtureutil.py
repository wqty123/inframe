"""Zero-intrusion fixture helpers (user red line: never steal focus or the cursor).

Pattern: create the Tk window withdrawn so it never maps active, apply WS_EX_NOACTIVATE
while unmapped, then deiconify — the window becomes visible without ever taking focus.
Combined with the daemon-view foreground override (layer1.debugSetForegroundOverride),
validation exercises foreground-dependent logic with zero real focus participation.
"""
import time
import win32gui, win32con

WS_EX_NOACTIVATE = 0x08000000


def make_noactivate(hwnd):
    """Apply WS_EX_NOACTIVATE and re-show without activation. Safe post-map too."""
    try:
        exstyle = win32gui.GetWindowLong(hwnd, win32con.GWL_EXSTYLE)
        win32gui.SetWindowLong(hwnd, win32con.GWL_EXSTYLE, exstyle | WS_EX_NOACTIVATE)
        win32gui.ShowWindow(hwnd, win32con.SW_SHOWNOACTIVATE)
    except Exception:
        pass


def prepare_zero_focus_window(root, title, topmost=False):
    """Withdraw a freshly created Tk window, apply NOACTIVATE, then show it.

    Call immediately after constructing/configuring the window but BEFORE the first
    update() that would map it. Returns the hwnd once found.
    """
    try:
        root.withdraw()
    except Exception:
        pass
    if topmost:
        try:
            root.attributes('-topmost', True)
        except Exception:
            pass
    # Force window object creation while still unmapped.
    try:
        root.update_idletasks()
    except Exception:
        pass
    hwnd = win32gui.FindWindow(None, title)
    if hwnd:
        try:
            exstyle = win32gui.GetWindowLong(hwnd, win32con.GWL_EXSTYLE)
            win32gui.SetWindowLong(hwnd, win32con.GWL_EXSTYLE, exstyle | WS_EX_NOACTIVATE)
        except Exception:
            pass
    try:
        root.deiconify()
        root.update()
    except Exception:
        pass
    if hwnd:
        make_noactivate(hwnd)
    return hwnd
