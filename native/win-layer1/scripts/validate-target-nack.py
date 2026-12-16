import ctypes, json, time, tkinter as tk
import win32file, win32con, win32gui

try:
    ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
except Exception:
    pass
bs = chr(92)
PIPE = bs * 2 + '.' + bs + 'pipe' + bs + 'inframe-layer1-v2'

class Pipe:
    def __init__(self):
        self.h = None
        for _ in range(30):
            try:
                self.h = win32file.CreateFile(PIPE, win32con.GENERIC_READ | win32con.GENERIC_WRITE, 0, None, win32con.OPEN_EXISTING, 0, None)
                break
            except Exception:
                time.sleep(0.1)
        if self.h is None: raise RuntimeError('pipe unavailable')
        self.buf=b''; self.next_id=1
    def read_line(self, timeout=3):
        deadline=time.time()+timeout
        while time.time()<deadline:
            if b'\n' in self.buf:
                line,self.buf=self.buf.split(b'\n',1); return line
            hr,data=win32file.ReadFile(self.h,65536)
            if hr: raise RuntimeError(f'read error {hr}')
            self.buf+=data
        raise TimeoutError('pipe timeout')
    def rpc(self,method,params=None,timeout=3):
        ident=self.next_id; self.next_id+=1
        win32file.WriteFile(self.h,(json.dumps({'jsonrpc':'2.0','id':ident,'method':method,'params':params or {}})+'\n').encode())
        while True:
            msg=json.loads(self.read_line(timeout))
            if msg.get('id')==ident: return msg
    def close(self):
        win32file.CloseHandle(self.h)

root=tk.Tk()
title=f'inframe-nack-host-{int(time.time()*1000)}'
root.title(title)
root.geometry('320x220+520+320')
root.update()
time.sleep(0.2)
hwnd=win32gui.FindWindow(None,title)
if not hwnd: raise RuntimeError('host not found')
rect=win32gui.GetClientRect(hwnd)
x0,y0=win32gui.ClientToScreen(hwnd,(0,0))
x=x0+(rect[2]-rect[0])//2
y=y0+(rect[3]-rect[1])//2
pipe=Pipe()
try:
    pipe.rpc('layer1.observe',{'includeUia':False,'includeOcr':False,'includeCaptureMeta':False})
    op={
      'id':'target-invalid-test','kind':'pointer.click','summary':'click test target','irreversible':True,
      'payload':{'x':x,'y':y,'button':'left','targetHwnd':hwnd}
    }
    prepared=pipe.rpc('layer1.act.prepare',op)
    if 'error' in prepared: raise RuntimeError(prepared['error'])
    token=prepared['result']['token']
    root.destroy()
    time.sleep(0.2)
    commit=pipe.rpc('layer1.act.commit',{'token':token})
    observed=pipe.rpc('layer1.observe',{'includeUia':False,'includeOcr':False,'includeCaptureMeta':False})
    nacks=observed.get('result',{}).get('inputNacks',[])
    err=commit.get('error') or {}
    result={
      'commitError':err,
      'inputNacks':nacks[-3:],
      'pass': err.get('code')==-32014 and err.get('message')=='input.nack' and any(n.get('kind')=='target_invalid' for n in nacks)
    }
finally:
    pipe.close()
    try: root.destroy()
    except Exception: pass
print(json.dumps(result,indent=2))
