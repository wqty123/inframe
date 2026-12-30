"""Zero-intrusion fixture helpers (user red line: never steal focus or the cursor).

Pattern: create the Tk window withdrawn so it never maps active, apply WS_EX_NOACTIVATE
while unmapped, then deiconify — the window becomes visible without ever taking focus.
Combined with the daemon-view foreground override (layer1.debugSetForegroundOverride),
validation exercises foreground-dependent logic with zero real focus participation.
"""
import time
import win32gui, win32con

WS_EX_NOACTIVATE = 0x08000000
GA_ROOT = 2


def resolve_root_hwnd(window):
    """Resolve the top-level HWND for either an HWND int or a Tk window/root.

    Tk's winfo_id() is the child wrapper HWND; transient focus loss happens when
    NOACTIVATE is applied to that child instead of its root ancestor. GetAncestor
    (GA_ROOT) always yields the real top-level window.
    """
    if hasattr(window, 'winfo_id'):
        try:
            child = int(window.winfo_id())
            root_hwnd = int(win32gui.GetAncestor(child, GA_ROOT) or 0)
            return root_hwnd or child
        except Exception:
            try:
                window.update_idletasks()
                child = int(window.winfo_id())
                return int(win32gui.GetAncestor(child, GA_ROOT) or child)
            except Exception:
                return 0
    return int(window or 0)


def make_noactivate(window):
    """Apply WS_EX_NOACTIVATE to the root window and re-show without activation.

    Accepts a Tk root/toplevel (preferred: resolves the real root via
    GetAncestor(winfo_id(), GA_ROOT)) or an existing HWND. Safe post-map too.
    """
    hwnd = resolve_root_hwnd(window)
    if not hwnd:
        return
    try:
        exstyle = win32gui.GetWindowLong(hwnd, win32con.GWL_EXSTYLE)
        win32gui.SetWindowLong(hwnd, win32con.GWL_EXSTYLE, exstyle | WS_EX_NOACTIVATE)
        win32gui.ShowWindow(hwnd, win32con.SW_SHOWNOACTIVATE)
    except Exception:
        pass


def pin_below_overlay(hwnd):
    """Place a validation host in the topmost band immediately below newtype's overlay.

    Ordinary user windows otherwise remain above a non-activating fixture and occlude it
    before the test even starts (especially with a maximized browser). Joining the
    topmost band is validation-only z-order manipulation: activation is never involved.
    The overlay stays above the fixture so anchored ink remains visible, while normal
    desktop windows stay below the fixture and cannot invalidate the visibility oracle.
    """
    try:
        overlay = win32gui.FindWindow('newtype.layer1.overlay', 'newtype layer1 overlay')
        insert_after = overlay if overlay else win32con.HWND_TOPMOST
        win32gui.ShowWindow(hwnd, 4)  # SW_SHOWNOACTIVATE; also restores a minimized fixture
        win32gui.SetWindowPos(
            hwnd, insert_after, 0, 0, 0, 0,
            win32con.SWP_NOMOVE | win32con.SWP_NOSIZE |
            win32con.SWP_NOACTIVATE | win32con.SWP_SHOWWINDOW,
        )
        if not overlay:
            return False
        ordered = []
        def collect(window, _):
            ordered.append(window)
            return True
        win32gui.EnumWindows(collect, None)
        return ordered.index(overlay) < ordered.index(hwnd)
    except Exception:
        return False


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
    resolved = resolve_root_hwnd(root) or hwnd
    if resolved:
        make_noactivate(resolved)
        pin_below_overlay(resolved)
    return hwnd
