import ctypes, json, time, tkinter as tk
import win32gui
import os as _os, sys as _sys
_sys.path.insert(0, _os.path.dirname(_os.path.abspath(__file__)))
from fixtureutil import prepare_zero_focus_window, make_noactivate
from pipe_client import PipeClient, install_json_excepthook
install_json_excepthook('validate-target-nack.py')

try:
    ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
except Exception:
    pass

root=tk.Tk()
title=f'newtype-nack-host-{int(time.time()*1000)}'
root.title(title)
root.geometry('320x220+520+320')
root.withdraw()
prepare_zero_focus_window(root, title)
time.sleep(0.2)
hwnd=win32gui.FindWindow(None,title)
if not hwnd: raise RuntimeError('host not found')
# Zero-intrusion fixture: never allow activation even if the initial map already raced us.
make_noactivate(root)
rect=win32gui.GetClientRect(hwnd)
x0,y0=win32gui.ClientToScreen(hwnd,(0,0))
x=x0+(rect[2]-rect[0])//2
y=y0+(rect[3]-rect[1])//2
result={'pass': False}
try:
    with PipeClient() as pipe:
        pipe.request('layer1.observe',{'includeUia':False,'includeOcr':False,'includeCaptureMeta':False})
        op={
          'id':'target-invalid-test','kind':'pointer.click','summary':'click test target','irreversible':True,
          'payload':{'x':x,'y':y,'button':'left','targetHwnd':hwnd}
        }
        prepared=pipe.request('layer1.act.prepare',op)
        if 'error' in prepared: raise RuntimeError(prepared['error'])
        token=prepared['result']['token']
        root.destroy()
        time.sleep(0.2)
        commit=pipe.request('layer1.act.commit',{'token':token})
        observed=pipe.request('layer1.observe',{'includeUia':False,'includeOcr':False,'includeCaptureMeta':False})
        nacks=observed.get('result',{}).get('inputNacks',[])
        err=commit.get('error') or {}
        result={
          'commitError':err,
          'inputNacks':nacks[-3:],
          'pass': err.get('code')==-32014 and err.get('message')=='input.nack' and any(n.get('kind')=='target_invalid' for n in nacks)
        }
finally:
    try: root.destroy()
    except Exception: pass
print(json.dumps(result,indent=2))
raise SystemExit(0 if result.get('pass') else 1)
