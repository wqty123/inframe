"""Scrollable host fixture for validate-scroll-follow.py: a Tk window with a Scrollbar
and enough text to scroll. Prints its own hwnd as `hwnd=<n>` once visible."""
import ctypes, time, tkinter as tk

try:
    ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
except Exception:
    pass

root = tk.Tk()
root.title('inframe scroll host fixture')
root.geometry('420x300+900+200')
text = tk.Text(root, wrap='none')
text.pack(side='left', fill='both', expand=True)
scroll = tk.Scrollbar(root, command=text.yview)
scroll.pack(side='right', fill='y')
text.config(yscrollcommand=scroll.set)
for i in range(400):
    text.insert('end', f'line {i:03d} scroll fixture content for inframe validation\n' )
# Zero-focus-fixture contract (user red line): the window must NEVER steal activation.
# WS_EX_NOACTIVATE is applied before the first update()/map so even the initial show
# cannot take focus; SW_SHOWNOACTIVATE reinforces it for every later restore.
import win32gui, win32con

WS_EX_NOACTIVATE = 0x08000000
GWL_EXSTYLE = -20

def _deactivate(hwnd):
    try:
        style = ctypes.windll.user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
        ctypes.windll.user32.SetWindowLongW(hwnd, GWL_EXSTYLE, style | WS_EX_NOACTIVATE)
    except Exception:
        pass

found = []

def enum(h, _):
    if win32gui.GetWindowText(h) == 'inframe scroll host fixture':
        found.append(h)

win32gui.EnumWindows(enum, None)
for h in found:
    _deactivate(h)

root.update()

# The initial map may precede the style bit on some Tk versions; reapply post-map and
# strip activation again defensively. Never call SetForegroundWindow anywhere here.
win32gui.EnumWindows(enum, None)
for h in found:
    _deactivate(h)
    try:
        win32gui.ShowWindow(h, win32con.SW_SHOWNOACTIVATE)
    except Exception:
        pass

hwnd = found[0] if found else (ctypes.windll.user32.GetParent(root.winfo_id()) or root.winfo_id())
print(f"hwnd={hwnd}", flush=True)
root.mainloop()
