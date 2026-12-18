"""Samples GetForegroundWindow at 10Hz for --seconds and reports every change.
Proof harness for the zero-intrusion contract: while acceptance tests run, the user's
foreground must NEVER change unless the user themselves switched windows."""
import sys, time
import win32gui

seconds = 60.0
for i, a in enumerate(sys.argv):
    if a == '--seconds' and i + 1 < len(sys.argv):
        seconds = float(sys.argv[i + 1])

initial = win32gui.GetForegroundWindow()
initial_title = win32gui.GetWindowText(initial)
changes = []
last = initial
deadline = time.time() + seconds
while time.time() < deadline:
    current = win32gui.GetForegroundWindow()
    if current != last:
        changes.append({
            't': round(time.time() - (deadline - seconds), 2),
            'from': win32gui.GetWindowText(last) or str(last),
            'to': win32gui.GetWindowText(current) or str(current),
        })
        last = current
    time.sleep(0.1)

import json
print(json.dumps({
    'initialForeground': initial_title or str(initial),
    'foregroundChanges': changes,
    'zeroIntrusion': len(changes) == 0,
}, indent=2))
