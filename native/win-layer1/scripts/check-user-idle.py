"""Idle gate for focus-sensitive test runs (user red line: never steal focus).
Exit 0 when the user has been inactive for at least --threshold-ms (default 5 min),
exit 1 otherwise. Any test that opens windows or calls SetForegroundWindow MUST be
gated behind this check."""
import ctypes, sys, time

def idle_ms():
    class LASTINPUTINFO(ctypes.Structure):
        _fields_ = [('cbSize', ctypes.c_uint), ('dwTime', ctypes.c_ulong)]
    lii = LASTINPUTINFO()
    lii.cbSize = ctypes.sizeof(LASTINPUTINFO)
    if not ctypes.windll.user32.GetLastInputInfo(ctypes.byref(lii)):
        return 0
    # GetTickCount wraps at 49.7 days; mask to 32 bits so idle stays non-negative.
    return (ctypes.windll.kernel32.GetTickCount() - lii.dwTime) & 0xFFFFFFFF

threshold = 300_000
for i, a in enumerate(sys.argv):
    if a == '--threshold-ms' and i + 1 < len(sys.argv):
        threshold = int(sys.argv[i + 1])

idle = idle_ms()
print(f"idle_ms={idle} threshold={threshold}")
sys.exit(0 if idle >= threshold else 1)
