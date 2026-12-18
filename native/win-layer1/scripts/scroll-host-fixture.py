"""Scrollable host fixture for validate-scroll-follow.py: a Tk window with a Scrollbar
and enough text to scroll. Prints its own hwnd as `hwnd=<n>` once visible."""
import ctypes, time, tkinter as tk

try:
    ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
except Exception:
    pass

import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fixtureutil import prepare_zero_focus_window, make_noactivate

root = tk.Tk()
root.title('inframe scroll host fixture')
root.geometry('420x300+900+200')
# Zero-focus contract: withdrawn before first map; NOACTIVATE applied while unmapped.
root.withdraw()
text = tk.Text(root, wrap='none')
text.pack(side='left', fill='both', expand=True)
scroll = tk.Scrollbar(root, command=text.yview)
scroll.pack(side='right', fill='y')
text.config(yscrollcommand=scroll.set)
for i in range(400):
    text.insert('end', f'line {i:03d} scroll fixture content for inframe validation\n' )
import win32gui, win32con

hwnd = prepare_zero_focus_window(root, 'inframe scroll host fixture')
if not hwnd:
    hwnd = ctypes.windll.user32.GetParent(root.winfo_id()) or root.winfo_id()
print(f"hwnd={hwnd}", flush=True)
root.mainloop()
