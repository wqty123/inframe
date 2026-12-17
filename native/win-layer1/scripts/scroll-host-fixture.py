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
root.update()
hwnd = ctypes.windll.user32.GetParent(root.winfo_id()) or root.winfo_id()
# winfo_id is the Tk child; find the top-level window handle through the title lookup instead.
import win32gui
found = []

def enum(h, _):
    if win32gui.IsWindowVisible(h) and win32gui.GetWindowText(h) == 'inframe scroll host fixture':
        found.append(h)

win32gui.EnumWindows(enum, None)
print(f"hwnd={found[0] if found else hwnd}", flush=True)
root.mainloop()
